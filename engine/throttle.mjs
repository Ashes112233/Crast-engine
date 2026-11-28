// Throttle —— 使用者玩起来的时候，她退到一边。
//
// 判定「是不是在玩游戏 / 该不该暂停 Soul」用两条信号（2026-11-08 使用者敲定）：
//   1) 系统物理内存占用 ≥ soul.json 的 power.gamingMemPercent（默认 80%）
//   2) 同时存在一个铺满屏幕的全屏应用
//      （power.gamingRequireFullscreen=false 时省略这条，退化成纯内存判定）
// 下面的 PATH_HINT / NAME_HINT / visibleProcesses() 那套「游戏进程」识别仍留给
// 陪伴模式等模块判断使用者在玩什么，但暂停 Soul 不再靠它。
//
// 为什么不用「前台窗口是不是铺满屏幕」：那要 P/Invoke 拿 GetForegroundWindow，
// 一是在没有交互桌面的会话里（服务、被托管的进程）它直接返回空，二是每次都要编译
// 一段 C#（Add-Type），一秒多的开销扛不住几十秒一次的巡检。实测这条路在这台机器上拿不到值。
//
// 进入游戏态后她会：不做重活（截屏、跑视觉模型）、不主动找你说话、巡检放慢，
// 并把自己这个进程的优先级压到 Idle —— 让出 CPU，游戏不掉帧。
// 使用者也能手动开关：放 Gate/GAMING 强制进入，放 Gate/NOGAMING 永不进入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { ROOT, log, readJSON } from './store.mjs';
import { PS, psOut } from './env.mjs';
import { residentModelNames } from './llm.mjs';
import { clamp as clampCtx } from './modelctx.mjs';

const GAMING_FILE = path.join(ROOT, 'Gate', 'GAMING');
const NOGAMING_FILE = path.join(ROOT, 'Gate', 'NOGAMING');

/** exe 路径里出现这些，八成是游戏 */
const PATH_HINT = [
  /steamapps/i, /epic[ _]games/i, /riot[ _]games/i, /blizzard/i, /battlenet/i,
  /ubisoft/i, /gog[ _]galaxy/i, /xboxgames/i, /origin[ _]games/i,
  /[\\/](?:games?|游戏)[\\/]/i, /wuthering|genshin|honkai|star[ _]?rail/i, /seasunmechabreakcn/i, /三角洲行动/i,
  // ⚠️ 不要再把 /windowsapps/i 当游戏线索（2026-10-30 实测踩坑）：
  //    Win11 的**普通 UWP 应用**全装在 C:\Program Files\WindowsApps 下 —— 实测
  //    「Realtek Audio Console（RtkUWP）」开着窗口就让她判定「使用者在打游戏」，
  //    于是她把自己压到 Idle、把 Ollama 模型全卸了、巡航还停掉 QQ 接管。
  //    后果是「每句话都慢、要重新加载模型」，而且日志里只有一句「检测到使用者在玩」，
  //    极难往这条路上想。宁可漏判商店版游戏，也不能误判成永久游戏态。
];
/** 进程名一看就是游戏或游戏引擎 */
const NAME_HINT = [
  /^(?:steam|steamwebhelper)$/i, /unreal/i, /unity/i, /minecraft/i, /valorant/i,
  /league(?:client|oflegends)/i, /overwatch/i, /genshin|yuan[s]?hen/i, /wuthering/i,
  /honkai/i, /dota/i, /csgo|cs2/i, /eldenring/i, /nba2k/i, /fifa|fc2[4-9]/i, /mechabreak/i, /deltaforce|delta[ _-]?force/i,
  /game\.exe$|\.x64$|shipping\.exe$/i,
];
/** 有窗口也不算游戏的常见程序（避免误判成一直在玩） */
const NOT_GAME = /^(?:explorer|ShellExperienceHost|SearchApp|ApplicationFrameHost|TextInputHost|dwm|cmd|powershell|WindowsTerminal|node|python|msedge|chrome|firefox|qq|wechat|weixin|discord|steamwebhelper|GameBar|GameBarFTServer|NVIDIA.*|RadeonSoftware|msiafterburner|RTSS|wallpaper|Lively|Code|idea64|WeChatAppEx|RtkUWP|RealtekAudioControl|PhoneExperienceHost|YourPhone|SecHealthUI|SecurityHealth|StartMenuExperienceHost|LockApp|WidgetService|Widgets|Copilot|ms-teams|steam|UnityHub|Unity|UnrealEditor|unreal)$/i;
/**
 * 系统自带的小工具（记事本、计算器、截图、画图、设置……）。
 * Win11 把它们搬进了 WindowsApps 目录，而那个目录正好在游戏路径的线索里 ——
 * 于是「开着记事本」会被判成「使用者在打游戏」，巡航就白白停掉 QQ 接管。这里先排掉。
 */
const STORE_UTIL = /^(?:notepad|calculator|calc|photos|stickynotes|snippingtool|mspaint|paint|terminal|windows terminal|systemsettings|sechealthui|registryeditor|regedit|taskmgr|control|wscript|cscript|eventvwr|mmc|resmon|perfmon|devenv)$/i;

const PS_VISIBLE = `
$ErrorActionPreference='SilentlyContinue'
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } |
  ForEach-Object { ($_.Id.ToString() + "|" + $_.ProcessName + "|" + $_.Path + "|" + $_.MainWindowTitle) }
`.trim();

let cache = { at: 0, value: null, visAt: 0, vis: null };
const CACHE_MS = 20000;

/**
 * 游戏态的内存门槛（2026-11-08 需求：明确为「系统内存占用 80%」且可配置）。
 * 指标是 memoryPressure().usedPct =（总内存 − 可用内存）/ 总内存 × 100，
 * 不是显存、不是 CPU，也不是某个进程占了多少 MB。
 * 配置缺失或写坏一律退回 80，绝不因为配置问题把 Soul 误关或永不让路。
 */
function gamingMemPct() {
  const n = Number(readJSON('soul.json', {})?.power?.gamingMemPercent);
  return Number.isFinite(n) && n > 0 && n <= 100 ? Math.round(n) : 80;
}
/** 是否还要求「同时有全屏应用」；默认 true，设 false 就只按内存占用判定。 */
function gamingRequireFullscreen() {
  return readJSON('soul.json', {})?.power?.gamingRequireFullscreen !== false;
}

/** 当前有可见窗口的进程（只在「是不是在玩」这件事上用，缓存 20 秒） */
export function visibleProcesses(force = false) {
  if (!force && cache.vis && Date.now() - cache.visAt < CACHE_MS) return cache.vis;
  let list = [];
  try {
    const out = String(execFileSync(PS(), psOut(PS_VISIBLE, { bypass: true }),
      { timeout: 15000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '');
    list = out.split('\n').map((s) => s.trim()).filter(Boolean).map((ln) => {
      const [pid, name, exe, ...rest] = ln.split('|');
      // 窗口标题（陪伴模式靠它判断使用者在看什么/听什么；路径里也可能带 |，所以标题取剩下的整段）
      return { pid: Number(pid) || 0, name: name || '', exe: exe || '', title: rest.join('|') || '' };
    });
  } catch (e) {
    log('throttle', `枚举可见窗口进程失败：${String(e.message).slice(0, 120)}`);
  }
  cache.visAt = Date.now();
  cache.vis = list;
  return list;
}

function looksGame(p) {
  if (!p) return false;
  if (NOT_GAME.test(p.name || '')) return false;
  if (STORE_UTIL.test(String(p.name || '').replace(/\.exe$/i, ''))) return false;
  if (NAME_HINT.some((re) => re.test(p.name || ''))) return true;
  if (p.exe && PATH_HINT.some((re) => re.test(p.exe))) return true;
  return false;
}

/**
 * 当前是不是「使用者在玩」。
 * @returns {{gaming:boolean, reason:string, app:string, pid:number, forced:boolean, candidates:string[]}}
 */
export function state({ force = false } = {}) {
  if (!force && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;

  const forcedOn = fs.existsSync(GAMING_FILE);
  const forcedOff = fs.existsSync(NOGAMING_FILE);
  const memPct = gamingMemPct();
  const needFs = gamingRequireFullscreen();
  let gaming = false;
  let reason = `内存未超 ${memPct}%${needFs ? ' 或无全屏应用' : ''}（非游戏态）`;
  let app = '';
  let pid = 0;

  if (forcedOff) {
    reason = 'Gate/NOGAMING 存在 → 使用者指定永不进入游戏态';
  } else if (forcedOn) {
    gaming = true;
    reason = 'Gate/GAMING 存在 → 使用者手动指定';
  } else {
    // 游戏模式触发：系统内存占用 ≥ power.gamingMemPercent（默认 80%）。
    // 默认还要求同时有全屏应用，免得日常只是内存偏高就把 Soul 整个关掉；
    // power.gamingRequireFullscreen=false 时退化成纯内存判定。
    // 注意别用 fs 当局部变量名——它会遮蔽上面 import 的 node:fs。
    const full = needFs ? fullscreenApp(force) : null;
    const mem = memoryPressure(force);
    const hot = !!mem && mem.usedPct >= memPct;
    if (hot && (!needFs || full)) {
      gaming = true;
      app = full?.name || '';
      pid = Number(full?.pid) || 0;
      reason = needFs
        ? `全屏应用 ${full.name} 且内存 ${mem.usedPct}% ≥ ${memPct}% → 游戏模式`
        : `内存 ${mem.usedPct}% ≥ ${memPct}%（纯内存判定）→ 游戏模式`;
    } else if (hot) {
      reason = `内存 ${mem.usedPct}% ≥ ${memPct}%，但无全屏应用，暂不进入游戏模式`;
    } else if (full) {
      reason = `有全屏应用 ${full.name}，但内存 ${mem ? mem.usedPct : '?'}% < ${memPct}%，暂不进入游戏模式`;
    }
  }

  const value = {
    gaming, reason, app, pid, forced: forcedOn,
    candidates: [],
  };
  cache.at = Date.now();
  cache.value = value;
  return value;
}

/** 只问一句：能不能做重活（截屏、跑视觉模型、写大盘日志）。 */
export function heavyAllowed() {
  return !state().gaming;
}

// ---------------- 全屏应用 / 内存压力（2026-10-29 需求）----------------
//
// 使用者原话：「加一个应用全屏时释放显存，有其他程序同时跑且内存过高时释放内存加显存。」
//
// 为什么全屏要单独判：游戏那条路只认"游戏进程"，可使用者开着**别的**全屏应用
// （视频播放器、演示、远程桌面）时也一样吃显存 —— 那时她该把显存让出去。
//
// 为什么不用 GetForegroundWindow：文件头那段写了，在没有交互桌面的会话里它返回空。
// 这里改用「窗口矩形是否铺满屏幕」：枚举有窗口的进程，逐个取窗口矩形，
// 铺满整块屏幕的就算全屏。这条路不依赖前台焦点，漫游会话里也能用。

const FS_CACHE_MS = 30000;
const MEM_CACHE_MS = 20000;
/** 内存占用到这个百分比就算「过高」（Windows 开始狂写页面文件就是前兆） */
const MEM_HIGH_PCT = 88;
/** 别的程序占用这么大才算是「有别的程序在抢」（MB） */
const OTHER_HEAVY_MB = 1024;

const PS_FULLSCREEN = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;
public class SoulFs {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int nIndex);
}
'@
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$w = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
foreach ($p in Get-Process) {
  if ($p.MainWindowHandle -eq 0) { continue }
  $r = New-Object SoulFs+RECT
  if ([SoulFs]::GetWindowRect($p.MainWindowHandle, [ref]$r)) {
    $rw = $r.Right - $r.Left; $rh = $r.Bottom - $r.Top
    # 铺满整屏（真全屏/无边框窗口化）或铺满工作区（任务栏可见的窗口化全屏）都算全屏。
    $full = ([math]::Abs($rw - $b.Width) -le 8 -and [math]::Abs($rh - $b.Height) -le 8)
    $work = ([math]::Abs($rw - $w.Width) -le 8 -and [math]::Abs($rh - $w.Height) -le 8)
    if ($full -or $work) {
      # 排除最大化窗口：最大化窗口带 WS_CAPTION(0x00C00000) 标题栏；真全屏/无边框窗口化没有。
      $style = [SoulFs]::GetWindowLong($p.MainWindowHandle, -16)
      if (($style -band 0x00C00000) -eq 0) { ($p.Id.ToString() + "|" + $p.ProcessName) }
    }
  }
}
`.trim();

const PS_TOPMEM = `
$ErrorActionPreference='SilentlyContinue'
Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10 |
  ForEach-Object { ($_.Id.ToString() + "|" + $_.ProcessName + "|" + [math]::Round($_.WorkingSet64/1MB)) }
`.trim();

let fsCache = { at: 0, value: null };
// topAt 必须是独立时间戳（2026-10-30 修）：以前借用 memCache.at，而 adapt() 先调
// memoryPressure() 把 at 刷成 now，topMemory 于是永远认为「刚更新过」，
// 内存占用榜从第二轮起就再也没刷新过（pressed 判定/日志/状态页全是启动快照）。
let memCache = { at: 0, value: null, topAt: 0, top: null };

/**
 * 当前有没有铺满屏幕的应用（全屏播放器 / 演示 / 别的游戏）。
 * @returns {{name:string,pid:number}|null}
 */
export function fullscreenApp(force = false) {
  if (!force && fsCache.value && Date.now() - fsCache.at < FS_CACHE_MS) return fsCache.value;
  let hit = null;
  try {
    const out = String(execFileSync(PS(), psOut(PS_FULLSCREEN, { bypass: true }),
      { timeout: 20000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '');
    for (const ln of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
      const [pid, name] = ln.split('|');
      if (!name) continue;
      // 排除桌面外壳、覆盖层与自己的桌宠窗口（它们也可能铺满，但不算"应用全屏"）
      // —— NVIDIA 覆盖层是最常见的误报：它的窗口一直铺满全屏，
      //    不排掉的话她会把显存一直让出去、模型反复加载卸载。
      if (/^(explorer|dwm|ShellExperienceHost|SearchApp|ApplicationFrameHost|TextInputHost|Widgets)$/i.test(name)) continue;
      if (/(?:^| )(?:nvidia|nvcontainer|nvoverlay|overlay|gamebar|xboxgamebar|rtss|afterburner|widgets)/i.test(name)) continue;
      hit = { name, pid: Number(pid) || 0 };
      break;
    }
  } catch (e) {
    log('throttle', `全屏检测失败：${String(e.message).slice(0, 100)}`);
  }
  fsCache.at = Date.now();
  fsCache.value = hit;
  return hit;
}

/**
 * 这个「铺满屏幕的应用」是不是真的像游戏（2026-11-08 加）。
 *
 * 只用于「要不要把 Soul 整个关掉」这**一个**决策；轻量游戏态（让显存、降优先级、
 * 暂停重活）仍然按使用者 11-08 敲定的「内存 ≥ 门槛 + 有全屏应用」判据，一点不动。
 *
 * 为什么必须分开：改成纯几何+内存判据后，Windows 照片(Photos)全屏看图、B 站全屏
 * 这类窗口在这台常态 88%~99% 内存的机器上会被判成「使用者在打游戏」；
 * 而 power.shutdownOnGaming=true 会直接 process.exit(0) —— QQ 收发跑在 Soul 进程里，
 * Soul 一退 QQ 必然断联，恢复守护 16 秒后拉起、内存更高又立刻判游戏……
 * 实测 14:07–14:26 连着 6 轮、每轮约 2 分 22 秒，就是使用者说的「阶段性断联」。
 *
 * 这里把一直闲置的 looksGame()（NOT_GAME / STORE_UTIL / NAME_HINT / PATH_HINT）
 * 重新用起来：真游戏才允许完全退出，看照片/看视频只让资源、不关 Soul。
 * 拿不到 exe 路径时宁可漏判（只降优先级），绝不误关 —— 保守方向。
 */
export function gameLike() {
  const full = fullscreenApp();
  if (!full) return { yes: false, name: '', why: '没有全屏应用' };
  const power = readJSON('soul.json', {})?.power || {};
  // 排除名单可配：以后再遇到某个全屏应用被误判，往 soul.json 里加一条就行，不用改代码
  const exclude = Array.isArray(power.gamingExitExclude)
    ? power.gamingExitExclude
    : ['photos', 'photo', 'msedge', 'chrome', 'firefox', 'explorer', 'workbuddy',
        'potplayer', 'vlc', 'mpv', 'wmplayer', 'applicationframehost', 'screenclippinghost'];
  if (exclude.some((s) => new RegExp(`^(?:${String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?:\\.exe)?$`, 'i').test(full.name))) {
    return { yes: false, name: full.name, why: `全屏应用 ${full.name} 在「不当游戏」名单里` };
  }
  let proc = null;
  try { proc = visibleProcesses().find((p) => p.pid === full.pid); } catch { /* 读不到就只靠名字 */ }
  const hit = looksGame(proc || { name: full.name, exe: '', title: '' });
  return {
    yes: !!hit, name: full.name,
    why: hit ? `全屏应用 ${full.name} 命中游戏线索` : `全屏应用 ${full.name} 认不出游戏特征`,
  };
}

/** 系统内存占用 */
export function memoryPressure(force = false) {
  if (!force && memCache.value && Date.now() - memCache.at < MEM_CACHE_MS) return memCache.value;
  const total = os.totalmem() || 0;
  const free = os.freemem() || 0;
  const used = Math.max(0, total - free);
  const value = {
    totalGB: +(total / 1073741824).toFixed(1),
    freeGB: +(free / 1073741824).toFixed(1),
    usedPct: total ? Math.round((used / total) * 100) : 0,
    at: Date.now(),
  };
  memCache.at = Date.now();
  memCache.value = value;
  return value;
}

/**
 * 占用内存最多的进程（前 10）。
 * @returns {{name:string,pid:number,mb:number}[]}
 */
export function topMemory(force = false) {
  if (!force && memCache.top && Date.now() - memCache.topAt < MEM_CACHE_MS) return memCache.top;
  let list = [];
  try {
    const out = String(execFileSync(PS(), psOut(PS_TOPMEM, { bypass: true }),
      { timeout: 15000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '');
    list = out.split('\n').map((s) => s.trim()).filter(Boolean).map((ln) => {
      const [pid, name, mb] = ln.split('|');
      return { pid: Number(pid) || 0, name: name || '', mb: Number(mb) || 0 };
    }).filter((x) => x.name);
  } catch (e) {
    log('throttle', `取内存占用榜失败：${String(e.message).slice(0, 100)}`);
  }
  memCache.top = list;
  memCache.topAt = Date.now();
  return list;
}

/** 有没有「别的程序」在占一大块内存（她自己不算） */
export function othersHeavy(force = false) {
  const me = process.pid;
  // 她自己的常驻 worker（RVC/F5 的 python）也不能算「别人」：它们内存高是正常的，
  // 以前把 python 当外人 → 内存一到 89% 就卸 Ollama 模型 → 每句话都冷启动（2026-10-30 修）。
  const mine = globalThis.__soul_workers instanceof Set ? globalThis.__soul_workers : null;
  return topMemory(force).filter((p) => p.pid !== me && p.mb >= OTHER_HEAVY_MB
    // ollama / llama-server 是她自己（模型跑在那儿），不算"别人"。
    // 「ollama app」也要排掉 —— 那是 Ollama 的托盘程序（占 1.3G），
    // 模型同样跑在它身上。以前只排除了精确的 "ollama"，这个带空格的漏网，
    // 结果她把自己的模型当成「别人在抢内存」，可能白回收一次自己的内存。
    && !/^(?:ollama|ollama app|llama-server)$/i.test(p.name)
    && !(mine && mine.has(p.pid)));
}

// ---------------- 工作集回收：预编译 dll，巡检只调用 ----------------
//
// 【为什么要把编译移出巡检主路径】（2026-10-30，使用者 A2 条）
// 原来这段 C# 是**巡检的时候现场编译**的：
//   Add-Type -MemberDefinition '...EmptyWorkingSet...'
// 风险有三样：
//   1) 编译吃 CPU（第一次要几百毫秒到几秒），巡检本来是轻量动作；
//   2) 编译可能失败（杀软拦、策略限制、内存不足）；
//   3) **最要命的是它会拖住整轮巡检** —— 编译卡住，
//      这一轮巡检后面的步骤（让显存、看游戏状态…）全都跟着延迟。
//
// 改法（跟 hide-console.ps1 一样的思路）：
//   · 编译**提前做一次**，结果缓存成 dll（Tools/cache/EmptyWorkingSet.dll）；
//   · 巡检只做「加载 dll + 调一次」，不再现场编译；
//   · 编译失败是**可失败的子任务**：记一笔日志就跳过，绝不影响巡检其它步骤。
//
// dll 是 32/64 位无关的纯 P/Invoke 声明（小），缓存起来几乎不占地方；
// 版本变了（源码字符串改了）就重新编译 —— 用一个哈希做文件名的一部分。

const WS_CACHE_DIR = path.join(ROOT, 'Tools', 'cache');
const WS_MEMBERDEF = '[System.Runtime.InteropServices.DllImport("kernel32.dll")] '
  + 'public static extern bool EmptyWorkingSet(System.IntPtr hProcess);';

/** dll 的名字带上源码哈希：改了源码就自动换新文件，不会用到过期的 */
function wsDllPath() {
  let h = 0;
  const s = WS_MEMBERDEF;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  const tag = Math.abs(h).toString(36);
  return path.join(WS_CACHE_DIR, `EmptyWorkingSet.${tag}.dll`);
}

/**
 * 预编译 EmptyWorkingSet 成 dll（只编译一次，之后直接用）。
 * @returns {{ok:boolean, file?:string, reason?:string}}
 */
function ensureWorkingSetDll() {
  const file = wsDllPath();
  try {
    if (fs.existsSync(file)) return { ok: true, file, cached: true };
  } catch { /* 查不到就当没有 */ }
  try {
    fs.mkdirSync(WS_CACHE_DIR, { recursive: true });
    // Add-Type -OutputAssembly 把这段 C# 编成 dll 存下来；
    // -OutputType Library 保证它是程序集（能被 Add-Type -Path 加载）
    execFileSync(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `$ErrorActionPreference='Stop'
         Add-Type -Namespace Soul -Name Mem -MemberDefinition '${WS_MEMBERDEF.replace(/'/g, "''")}' `
        + `-OutputAssembly '${file.replace(/'/g, "''")}' -OutputType Library`],
      { timeout: 30000, windowsHide: true, stdio: 'ignore' });
    if (fs.existsSync(file)) {
      log('throttle', `已把内存回收用的 C# 预编译成 dll：${path.basename(file)}`);
      return { ok: true, file };
    }
    return { ok: false, reason: '编译完但没找到 dll' };
  } catch (e) {
    // 编译失败是可失败的子任务：只记一笔，不往上抛
    log('throttle', `预编译内存回收 dll 失败（不影响其它巡检步骤）：${String(e.message).slice(0, 120)}`);
    return { ok: false, reason: String(e.message).slice(0, 160) };
  }
}

/** 把内存还给系统：先让 V8 收一收自己的堆，再把工作集还给 Windows */
function releaseOwnMemory() {
  // ① V8 的堆：先让她自己把垃圾收了
  try {
    v8.setFlagsFromString('--expose-gc');
    vm.runInNewContext('gc');
    v8.setFlagsFromString('--no-expose-gc');
  } catch { /* 没开 expose-gc 就算了 */ }
  // ② 工作集：EmptyWorkingSet 把她的物理页还给系统。
  //    编译提前做（ensureWorkingSetDll），这里只加载 dll 调用 —— 巡检主路径上不再编译。
  const dll = ensureWorkingSetDll();
  if (!dll.ok) {
    log('throttle', `内存回收跳过工作集这一步：${dll.reason || 'dll 不可用'}（堆已回收，其余不受影响）`);
    return;
  }
  try {
    execFileSync(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `$ErrorActionPreference='SilentlyContinue'
         Add-Type -Path '${dll.file.replace(/'/g, "''")}'
         $p = Get-Process -Id ${process.pid} -ErrorAction Stop
         [Soul.Mem]::EmptyWorkingSet($p.Handle) | Out-Null`],
      { timeout: 15000, windowsHide: true, stdio: 'ignore' });
  } catch (e) {
    // 调用失败也只是少回收一点工作集，绝不能把整轮巡检带崩
    log('throttle', `调用内存回收 dll 失败（不影响其它巡检步骤）：${String(e.message).slice(0, 100)}`);
    return;
  }
  log('throttle', '内存吃紧：已回收自己的堆并把工作集还给系统');
}

/** 让显存：把 Ollama 里已加载的模型卸掉（VRAM 整块让出去） */
function releaseVram(reason = '') {
  unloadOllamaGpu();
  if (reason) log('throttle', `让显存（${reason}）`);
}

/** 内存回收的冷却：回收要编译一段 C#（EmptyWorkingSet），一分钟一次就够，别每轮都做 */
let lastMemoryRelease = 0;
const MEM_RELEASE_COOLDOWN = 10 * 60 * 1000;
/** 全屏让显存的冷却：全屏看视频时不能每 30 秒卸一次模型（2026-10-30 修） */
let lastVramRelease = 0;
const VRAM_RELEASE_COOLDOWN = 10 * 60 * 1000;
let wasFullscreen = false;

// ---------------- 自身优先级 ----------------
let lowered = false;
let unloadedModels = [];   // 游戏时卸载了哪些模型，退出游戏态时预热回来

/** 把自己压到 Idle，让出 CPU（游戏时不跟她抢） */
export function yieldCpu() {
  if (lowered) return { ok: true, already: true };
  try {
    execFileSync(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        setTreePriorityScript('Idle')],
      { timeout: 12000, windowsHide: true, stdio: 'ignore' });
    lowered = true;
    log('throttle', '进入游戏态：自身优先级已降到 Idle，把 CPU 让给游戏');
    unloadOllamaGpu();
    return { ok: true, lowered: true };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200) };
  }
}

/**
 * 生成「把本进程及其所有子进程（含 RVC 的 python worker）设为某优先级」的 PowerShell。
 * 子进程只在创建时继承优先级，之后父进程再改不会跟着变 —— 所以必须显式改整棵树，
 * 否则游戏态下 python worker 还按 Normal 跑、照样抢 CPU（2026-10-30 修）。
 */
function setTreePriorityScript(level) {
  return `$root=${process.pid}; $procs=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId; ` +
    `$ids=@($root); for ($i=0; $i -lt 4; $i++) { $new=@($procs | Where-Object { ($ids -contains $_.ParentProcessId) -and (-not ($ids -contains $_.ProcessId)) } | Select-Object -ExpandProperty ProcessId); if (-not $new) { break }; $ids += $new }; ` +
    `foreach ($id in $ids) { try { (Get-Process -Id $id -ErrorAction Stop).PriorityClass = '${level}' } catch { } }`;
}

/**
 * 永驻小脑模型名集合（companion/fast/judge/embed 对应的具体模型）。
 * 这些模型在 engine/llm.mjs 里被强制 keep_alive=-1，是端云协同的桥梁，每轮高频调用；
 * 卸载它们会触发每轮冷加载、造成严重卡顿 —— 所以游戏/全屏/内存压力下也绝不卸。
 */
function residentNameSet() {
  try { return residentModelNames(); } catch { return new Set(); }
}
function isResidentModelName(n) {
  const L = String(n || '').toLowerCase();
  if (!L) return false;
  for (const r of residentNameSet()) {
    if (L === r || L.startsWith(`${r}:`)) return true;
  }
  return false;
}

/** 让 Ollama 把「按需大脑」模型从显存卸了，把 VRAM 让给游戏。永驻小脑一律保留。 */
function unloadOllamaGpu() {
  // fire-and-forget：失败不影响任何功能，Ollama 不在就静默
  (async () => {
    try {
      const r = await fetch('http://127.0.0.1:11434/api/ps');
      if (!r.ok) return;
      const data = await r.json();
      // 只卸「按需大脑」（chat/reasoner/vision），永驻小脑（companion/fast/judge/embed）保留
      const names = (data.models || []).map(m => m.name).filter((n) => n && !isResidentModelName(n));
      if (!names.length) return;
      unloadedModels = names;
      // 对每个已加载模型发 keep_alive:0，让它立即卸载
      await Promise.all(names.map(name =>
        fetch('http://127.0.0.1:11434/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: name, messages: [], keep_alive: 0 }),
        }).catch(() => {})
      ));
      log('throttle', `已让 Ollama 卸载 ${names.length} 个按需模型（${names.join(', ')}），永驻小脑保留，VRAM 让给游戏`);
    } catch {}
  })();
}

/**
 * 语音合成（F5-TTS）要用显存时的让路：把 Ollama 里已加载的模型先卸掉，记下来，合成完再预热回去。
 * 8G 卡上 Ollama 常驻 5.6GB，F5 再要 ~1GB，不卸就是「聊天 OOM / 语音出不来」。
 * @returns {Promise<number>} 卸了几个模型
 */
export async function freeOllamaVramForTts() {
  try {
    const r = await fetch('http://127.0.0.1:11434/api/ps', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return 0;
    const d = await r.json();
    // 只卸「按需大脑」给 F5 让显存；永驻小脑（companion/fast/judge/embed）保留，
    // 否则语音合成前把高频模型卸掉，下一轮对话又要冷加载卡顿。
    const names = (d.models || []).map((m) => m.name).filter((n) => n && !isResidentModelName(n));
    if (!names.length) return 0;
    unloadedModels = names;
    await Promise.all(names.map((name) => fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, messages: [], keep_alive: 0 }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {})));
    // Ollama 卸模型是异步的，等显存真的释放出来（~0.8s 足够，实测）
    await new Promise((res) => setTimeout(res, 800));
    log('throttle', `语音合成前让显存：已卸 ${names.join(', ')}（永驻小脑保留）`);
    return names.length;
  } catch { return 0; }
}

/** 语音合成完，把刚才卸掉的模型预热回显存（延迟一点，避开模型搬回 CPU 的收尾） */
export function preloadOllamaAfterTts(delayMs = 1500) {
  if (!unloadedModels.length) return;
  setTimeout(() => preloadOllamaGpu(), delayMs).unref?.();
}

/** 退出游戏态：把之前卸载的模型预热回显存，避免冷启动 */
function preloadOllamaGpu() {
  if (!unloadedModels.length) return;
  const names = unloadedModels;
  unloadedModels = [];
  // ⚠️ 预热请求必须带 num_ctx（2026-10-30 修）：不带时 Ollama 按模型默认 4096 加载，
  // 之后所有 chat 请求都会沿用这个已加载实例（不改 num_ctx 除非重新加载）——
  // 系统提示词 ~6000 字符（≈4000+ token）会被截断，她就「只回半句 / 答非所问」。
  // 这类 bug 极难查：配置里明明写了 8192，ollama ps 却显示 4096。
  let numCtx = 8192;
  try {
    const l = readJSON('soul.json', {}).llm || {};
    numCtx = clampCtx(Number(l.options?.num_ctx) || Number(l.numCtx) || 8192);
  } catch { /* 读不到就用 8192 */ }
  (async () => {
    try {
      await Promise.all(names.map(name =>
        fetch('http://127.0.0.1:11434/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: name, messages: [], keep_alive: '30m', options: { num_ctx: numCtx } }),
        }).catch(() => {})
      ));
      log('throttle', `已预热 ${names.length} 个模型回显存（num_ctx=${numCtx}；${names.join(', ')}），回来聊天不用等冷启动`);
    } catch {}
  })();
}

/**
 * 启动时校准一次自身优先级（2026-10-30 实测加的）。
 * 计划任务默认把进程跑在 **BelowNormal**（Task Scheduler 的默认 priority=7）。
 * 实测代价很大：同一句 4.7 秒音频的 RVC 合成，直接跑的 node 3~5 秒，服务里要 14~22 秒；
 * 聊天回复也跟着慢。语音是实时交互，不该被系统降级。
 * 启动时：游戏态就让路（Idle），否则拉到 Normal —— 之后交给每轮巡检维护。
 */
export function applyStartupPriority() {
  try {
    const s = state();
    const want = s.gaming ? 'Idle' : 'Normal';
    execFileSync(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `$p = Get-Process -Id ${process.pid} -ErrorAction Stop; if ($p.PriorityClass -ne '${want}') { $p.PriorityClass = '${want}' }`],
      { timeout: 12000, windowsHide: true, stdio: 'ignore' });
    lowered = s.gaming;
    log('throttle', `启动校准优先级 → ${want}${s.gaming ? '（检测到游戏，让路）' : ''}`);
    return { ok: true, priority: want };
  } catch (e) {
    log('throttle', `启动校准优先级失败（继续跑，但可能被系统降级）：${String(e.message).slice(0, 160)}`);
    return { ok: false, error: String(e.message).slice(0, 200) };
  }
}
export function restoreCpu() {
  if (!lowered) return { ok: true, already: true };
  try {
    execFileSync(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        setTreePriorityScript('Normal')],
      { timeout: 12000, windowsHide: true, stdio: 'ignore' });
    lowered = false;
    log('throttle', '退出游戏态：自身（含语音 worker）优先级已恢复正常');
    preloadOllamaGpu();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200) };
  }
}

/**
 * 每轮巡检开头调一次：进入/退出游戏态时做该做的事，并告诉调用方这轮能干多少活。
 * 结果同时缓存下来给 /status 用（/status 以前直接调 status()，里面是同步 PowerShell 枚举，
 * 实测每次卡 1.3 秒 —— 2026-10-30 改成读缓存）。
 * @returns {{gaming:boolean, skipHeavy:boolean, skipProactive:boolean, tickScale:number}}
 */
let lastStatus = null;
export function adapt() {
  const s = state();
  if (s.gaming) {
    if (!lowered) yieldCpu();
    lastStatus = { gaming: true, skipHeavy: true, skipProactive: true, tickScale: 4, ...s, at: Date.now() };
    return lastStatus;
  }
  if (lowered) restoreCpu();

  // 全屏应用（播放器/演示/别的游戏）→ 把显存让出去。
  // 这条独立于游戏检测：游戏那条只认"游戏进程"，可使用者开着别的全屏应用时一样吃显存。
  // 2026-10-30：加冷却 + 恢复逻辑。以前每轮巡检（30s）都卸一次、全屏结束后又从不预热，
  // 使用者全屏看视频时聊天模型被反复卸载/加载，表现就是「每句话都慢」。
  const fs = fullscreenApp();
  if (fs) {
    if (Date.now() - lastVramRelease > VRAM_RELEASE_COOLDOWN) {
      lastVramRelease = Date.now();
      releaseVram(`全屏应用 ${fs.name}`);
    }
  } else if (wasFullscreen) {
    preloadOllamaGpu();   // 全屏结束：把模型预热回来，别让下一句吃冷启动
  }
  wasFullscreen = !!fs;

  // 别的程序在抢内存 + 内存已经过高 → 释放内存 + 显存。
  const mem = memoryPressure();
  const others = othersHeavy();
  const pressed = mem.usedPct >= MEM_HIGH_PCT && others.length > 0;
  if (pressed) {
    // 回收内存有冷却（那一步要编译 C#，不便宜）；冷却期内只让显存
    if (Date.now() - lastMemoryRelease > MEM_RELEASE_COOLDOWN) {
      lastMemoryRelease = Date.now();
      releaseOwnMemory();
    }
    releaseVram(`内存 ${mem.usedPct}%（${others[0].name} 占了 ${others[0].mb}MB）`);
  }

  lastStatus = {
    gaming: false,
    // 全屏时不截屏、不跑视觉模型、不主动打扰使用者
    skipHeavy: !!fs,
    skipProactive: !!fs,
    tickScale: 1,
    fullscreen: fs,
    memory: mem,
    others: others.map((o) => `${o.name}:${o.mb}MB`),
    cpuLowered: lowered,
    ...s,
    at: Date.now(),
  };
  return lastStatus;
}

/** /status 专用：读巡检缓存（不阻塞事件循环）。还没巡检过就返回 pending。 */
export function cachedStatus() {
  if (!lastStatus) return { pending: true, note: '开机巡检还没跑第一轮（30 秒内）' };
  return { ...lastStatus, ageMs: Date.now() - lastStatus.at };
}

/** 直接算一遍（会同步枚举窗口，慢；给 CLI/诊断用，别放进 HTTP 热路径） */
export const status = () => ({
  ...state(),
  cpuLowered: lowered,
  fullscreen: fullscreenApp(),
  memory: memoryPressure(),
  others: othersHeavy().map((o) => `${o.name}:${o.mb}MB`),
});

/** 使用者手动开关：on=true 强制游戏态，on=false 永不进入，null 恢复自动 */
export function force(on) {
  try {
    const dir = path.join(ROOT, 'Gate');
    fs.mkdirSync(dir, { recursive: true });
    if (on === null) {
      [GAMING_FILE, NOGAMING_FILE].forEach((f) => { if (fs.existsSync(f)) fs.unlinkSync(f); });
    } else {
      const f = on ? GAMING_FILE : NOGAMING_FILE;
      const other = on ? NOGAMING_FILE : GAMING_FILE;
      if (fs.existsSync(other)) fs.unlinkSync(other);
      fs.writeFileSync(f, `${new Date().toISOString()} 使用者手动${on ? '开启' : '关闭'}游戏模式\n`, 'utf8');
    }
  } catch { /* ignore */ }
  return state({ force: true });
}

export const clearForce = () => force(null);
