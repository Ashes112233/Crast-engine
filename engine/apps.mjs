// Apps —— 她认得哪些软件（一处登记，全局可用）。
//
// 背景：使用者这台电脑的软件主要装在 D:\软件，不是传统的 Program Files。
// 以前那条解析链只认「桌面快捷方式 + 开始菜单 + System32 + UWP」，
// 而且 homepage 目录写死在代码里 —— 使用者多装一个软件她就多不认识一个。
// 现在把「去哪儿找软件」变成配置项：
//   soul.json 的 apps.dirs     要额外扫的目录（可以填好几个，也可以留空）
//   soul.json 的 apps.aliases  手工登记的「名字 → 目标」（优先级最高）
//   soul.json 的 apps.scanDepth 每个目录往下看几层（默认 2）
// 路径一个都不写死在代码里，换台电脑改配置就行。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { soul, writeJSON, log, soulTracked } from './store.mjs';
import { PS, PS_UTF8 } from './env.mjs';

const CONFIG_REL = 'soul.json';

/** 名字归一化：去空格/符号/大小写，好让「网易云音乐」和「网易云 音乐」对上 */
export const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_（）()·！!、]/g, '');

export function cfg() {
  const a = soulTracked()?.apps || {};
  const depth = Number(a.scanDepth);
  return {
    dirs: Array.isArray(a.dirs) ? a.dirs.map((d) => String(d || '').trim()).filter(Boolean) : [],
    scanDepth: Number.isFinite(depth) ? Math.max(1, Math.min(4, depth)) : 2,
    aliases: (a.aliases && typeof a.aliases === 'object' && !Array.isArray(a.aliases)) ? { ...a.aliases } : {},
    // 自动扫出来的（autoScan 写的）。和 aliases 分开存：使用者手工登记的永远优先，
    // 重扫只会刷新这一块，绝不会盖掉使用者自己填的东西。
    auto: (a.auto && typeof a.auto === 'object' && !Array.isArray(a.auto)) ? { ...a.auto } : {},
    autoAt: Number(a.autoAt) || 0,
  };
}

/**
 * 把改动写回 soul.json（原子写）。
 * 只改 apps 这一小块，别的一律原样保留。
 */
function patchApps(patch) {
  const s = soulTracked();
  const next = { ...(s.apps || {}), ...patch };
  const full = { ...s, apps: next };
  writeJSON(CONFIG_REL, full);
  invalidate();
  return next;
}

// ---------------- 登记（给控制台用） ----------------

export function addDir(dir) {
  const d = String(dir || '').trim();
  if (!d) return { ok: false, error: '没给目录' };
  if (!fs.existsSync(d)) return { ok: false, error: `目录不存在：${d}` };
  const c = cfg();
  if (c.dirs.some((x) => x.toLowerCase() === d.toLowerCase())) return { ok: true, already: true, dirs: c.dirs };
  const dirs = [...c.dirs, d];
  patchApps({ dirs });
  return { ok: true, dirs };
}

export function rmDir(dir) {
  const d = String(dir || '').trim();
  const c = cfg();
  const keep = c.dirs.filter((x) => x.toLowerCase() !== d.toLowerCase());
  if (keep.length === c.dirs.length) return { ok: false, error: `没登记过这个目录：${d}` };
  patchApps({ dirs: keep });
  return { ok: true, dirs: keep };
}

/** 手工登记一个软件的别名（名字 → 目标路径 / shell:AppsFolder\xx） */
export function addAlias(name, target) {
  const n = String(name || '').trim();
  const t = String(target || '').trim();
  if (!n || !t) return { ok: false, error: '用法：app add <名字> <目标路径>' };
  const c = cfg();
  const aliases = { ...c.aliases, [n]: t };
  patchApps({ aliases });
  return { ok: true, name: n, target: t, count: Object.keys(aliases).length };
}

export function rmAlias(name) {
  const n = String(name || '').trim();
  const c = cfg();
  if (!(n in c.aliases)) return { ok: false, error: `没登记过「${n}」` };
  const aliases = { ...c.aliases };
  delete aliases[n];
  patchApps({ aliases });
  return { ok: true, name: n, count: Object.keys(aliases).length };
}

// ---------------- 扫描（才是真正「认得」的软件） ----------------

// 卸载/安装/崩溃上报/更新/运行库这类永远不算「软件」——防她手滑点出卸载向导。
// 注意别写成 (卸载|...|updater)$ 那种：$ 只粘在最后一个分支上，「卸载哔哩哔哩」就漏过去了。
const BAD_NAME = /(卸载|unins|uninstall|installer|^install|setup|修复|repair|crash|dump_?report|report|updater|^update|dotnet|vcredist|dxweb|dxsetup|help|readme|manual|手册|帮助|文档|版本说明)/i;
// 组件进程：不是给人直接点开的东西（代理、升级守护、托盘、网卡/host 进程…）
const ENGINE_PART = /(_renderer|_gpu|elevation_service|guard|tray|daemon|_helper|host\.exe|file_search_host|file_utils_host|push_detect|crashpad|notification_helper|elevate|launcher|updates|LinkRouter|_proxy|viewer|7za|toolbox|social|player_)/i;
const MAX_EXE = 600;

/** 在一棵目录里往下翻几层，翻出所有像样的 exe */
function scanDir(dir, depth, out) {
  if (depth < 0 || out.length >= MAX_EXE) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const dirLeaf = path.basename(dir);
  for (const e of entries) {
    if (out.length >= MAX_EXE) return;
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) scanDir(full, depth - 1, out);
      else if (e.isFile() && /\.exe$/i.test(e.name)) {
        const name = e.name.replace(/\.exe$/i, '');
        if (BAD_NAME.test(name) || ENGINE_PART.test(name)) continue;
        // 主程序多半和它所在的文件夹同名（douyin\douyin.exe、Kazumi\kazumi.exe）——
        // 排序时让它排前面，同名冲突时留它而不是某个子模块。
        const isMain = norm(name) === norm(dirLeaf);
        out.push({ name, target: full, source: 'scan', _rank: isMain ? 0 : 1 });
      }
    } catch { /* 单个文件读不到就算了 */ }
  }
}

/** 同名只留一份，优先留「和文件夹同名」的那个 */
function dedupe(items) {
  const seen = new Map();
  for (const it of items) {
    const k = norm(it.name);
    const prev = seen.get(k);
    if (!prev || (it._rank ?? 1) < (prev._rank ?? 1)) seen.set(k, it);
  }
  return [...seen.values()].sort((a, b) => (a._rank - b._rank) || String(a.name).localeCompare(String(b.name), 'zh'));
}

// ---------------- 自动搜索：把整机上装了什么找出来 ----------------
//
// 以前她只认得「使用者手工登记的 + 配置目录里翻出来的」，使用者多装一个软件她就多不认识一个，
// 还得手动 app-add。现在她自己能去问 Windows：注册表里「已安装程序」和「App Paths」
// 这两张清单基本覆盖了所有正常安装的软件。
// 扫出来的存进 apps.auto，和 apps.aliases 分开：使用者手工填的永远优先，重扫不会盖掉。
const AUTO_MAX = 200;
// 运行库/驱动/系统补丁这类不算「软件」
const SYS_NOISE = /^(Microsoft |Windows |Visual C\+\+|Windows SDK)|(\.NET|Redistributable|Runtime|Driver|Service Pack|Update for|KB\d{5,}|WebView|Edge |Desktop Runtime)/i;
// 硬件厂商的驱动/组件、反作弊、引擎子组件——装了不算「软件」，别让她拿来当谈资
// 注意：AntiCheatExpert 这种连写的，词边界 \b 卡在 "AntiCheat|Expert" 之间会漏掉，所以单独拎出来
const VENDOR_NOISE = /^(Intel|AMD|NVIDIA|Realtek|Qualcomm|Broadcom|Logitech|Corsair|Razer|SteelSeries|HP |Dell |Lenovo |ASUS |Acer |MSI |GIGABYTE |Samsung )|(\b(Drivers?|Components?|Utilities?|SDK|Runtime|Library|Modules?|Daemon|Agent|Bootstrapper|Redist)\b)|Anti-?Cheat/i;

const AUTO_PS = `${PS_UTF8}$out=@(); `
  + `$u=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',`
  + `'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',`
  + `'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); `
  + `Get-ItemProperty $u -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -and -not $_.SystemComponent } | `
  + `ForEach-Object { $out += [pscustomobject]@{ n=$_.DisplayName; i=$_.DisplayIcon; l=$_.InstallLocation } }; `
  + `Get-Item 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*' -ErrorAction SilentlyContinue | `
  + `ForEach-Object { $p=[string]$_.GetValue(''); `
  // 注册表里躺着不少带引号、带参数、甚至含非法字符的脏值（实测踩到过），先清一遍再取名字
  + `if($p){ $p=$p.Trim().Trim('"').Trim(); $n=''; `
  + `try { $n=[System.IO.Path]::GetFileNameWithoutExtension($p) } catch { $n='' }; `
  + `if($n){ $out += [pscustomobject]@{ n=$n; i=$p; l='' } } } }; `
  + `$out | ConvertTo-Json -Depth 4 -Compress`;

/** 注册表里的名字常带版本号和位数字样（「7-Zip 24.09」「xxx (64-bit)」），去掉更好认 */
function cleanName(s) {
  return String(s || '')
    .replace(/\s*\((x64|x86|64-bit|32-bit)\)/gi, '')
    .replace(/\s*v?\d+(\.\d+){0,3}\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** DisplayIcon 常是「C:\xx\app.exe,0」这种带图标索引的，砍掉后面的 */
function cleanTarget(s) {
  const t = String(s || '').trim().replace(/^"+|"+$/g, '');
  const m = t.match(/^(.*?\.(?:exe|lnk))/i);
  return m ? m[1] : t;
}

/**
 * 扫一遍整机已安装的软件并登记。
 * @param {{apply?:boolean, timeout?:number}} opt  apply=false 时只报告不落盘（先看看扫到什么）
 */
/**
 * 注册表里相当一部分软件没留 DisplayIcon，光靠注册表会漏。
 * 补一条很保守的启发式：常见安装目录下，**主程序多半和它所在的文件夹同名**
 * （Steam\Steam.exe、WeChat\WeChat.exe）。只认这种，不猜别的，几乎不会误伤。
 */
function scanNamedExe(root, out) {
  if (!root) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let inner;
    try { inner = fs.readdirSync(path.join(root, e.name), { withFileTypes: true }); } catch { continue; }
    for (const f of inner) {
      if (!f.isFile() || !/\.exe$/i.test(f.name)) continue;
      const name = f.name.replace(/\.exe$/i, '');
      if (norm(name) !== norm(e.name)) continue;
      out.push({ n: name, i: path.join(root, e.name, f.name), l: '' });
      break;
    }
  }
}

export function autoScan({ apply = true, timeout = 30000 } = {}) {
  let rows = [];
  try {
    const raw = execFileSync(PS(), ['-NoProfile', '-Command', AUTO_PS], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout, windowsHide: true,
    });
    const j = JSON.parse(raw);
    rows = Array.isArray(j) ? j : [j];
  } catch (e) {
    return { ok: false, error: `读已安装软件清单失败：${e.message}` };
  }
  // 注册表之外再补一层：常见安装目录里「和文件夹同名」的主程序
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localPf = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '';
  for (const root of [pf, pf86, localPf]) scanNamedExe(root, rows);

  const c = cfg();
  // 手工登记的名字先占座：自动扫到同名的不再写，永远让使用者的意愿说话
  const taken = new Set(Object.keys(c.aliases).map(norm));
  const out = [];
  for (const r of rows) {
    if (out.length >= AUTO_MAX) break;
    const name = cleanName(r && r.n);
    if (!name || name.length < 2) continue;
    if (BAD_NAME.test(name) || ENGINE_PART.test(name) || SYS_NOISE.test(name) || VENDOR_NOISE.test(name)) continue;
    const target = cleanTarget(r && (r.i || r.l));
    if (!/\.(exe|lnk)$/i.test(target)) continue;
    // 系统目录里的东西（notepad、calc…）走老链路就能开，不塞进这张表占名额
    if (/\\Windows\\|\\System32\\|\\WinSxS\\|node_modules/i.test(target)) continue;
    let exists = false;
    try { exists = fs.existsSync(target); } catch { exists = false; }
    if (!exists) continue; // 注册表里躺着一堆卸了没清干净的陈旧条目
    const k = norm(name);
    if (taken.has(k)) continue;
    taken.add(k);
    out.push({ name, target });
  }

  if (apply) {
    const auto = {};
    for (const it of out) auto[it.name] = it.target;
    patchApps({ auto, autoAt: Date.now() });
    log('apps', `自动登记 ${out.length} 个软件 → apps.auto`);
  }
  return { ok: true, found: out.length, sample: out.slice(0, 12).map((i) => i.name) };
}

let cache = { at: 0, items: [], signature: '' };
export function invalidate() { cache = { at: 0, items: [], signature: '' }; }

/**
 * 所有认得的软件（登记的名字也算，扫出来的也算）。
 * 结果按「配置签名」缓存：目录/别名一改签名就变，下一次查询自动重扫。
 */
export function appIndex({ force = false } = {}) {
  const c = cfg();
  const signature = JSON.stringify({
    dirs: c.dirs, depth: c.scanDepth,
    aliases: Object.keys(c.aliases).sort(), auto: Object.keys(c.auto).sort(),
  });
  if (!force && cache.signature === signature && Date.now() - cache.at < 300000) return cache.items;

  const items = [];
  // 1) 手工登记的优先
  for (const [name, target] of Object.entries(c.aliases)) {
    items.push({ name, target, source: 'alias', _rank: -1 });
  }
  // 2) 自动搜出来的（整机的已安装软件）
  for (const [name, target] of Object.entries(c.auto)) {
    items.push({ name, target, source: 'auto', _rank: 0 });
  }
  // 3) 配置的目录里逐个翻；同名只留最像主程序的那一个
  const scanned = [];
  for (const d of c.dirs) scanDir(d, c.scanDepth, scanned);
  items.push(...dedupe(scanned));

  const list = items.map(({ name, target, source }) => ({ name, target, source }));
  cache = { at: Date.now(), items: list, signature };
  log('apps', `软件清单更新：${list.length} 项（登记 ${Object.keys(c.aliases).length}，自动 ${Object.keys(c.auto).length}，目录扫出 ${scanned.length}）`);
  return list;
}

/**
 * 按名字找软件。命中顺序：手工登记 → 扫出来的 exe，先全等再包含。
 * @returns {{name:string, target:string, source:string}|null}
 */
export function find(name) {
  const n = norm(name);
  if (!n) return null;
  const items = appIndex();
  return items.find((a) => norm(a.name) === n)
    || items.find((a) => norm(a.name).includes(n))
    || items.find((a) => n.includes(norm(a.name)) && norm(a.name).length >= 2)
    || null;
}

/** 给控制台「apps」看的概览 */
export function overview() {
  const c = cfg();
  const items = appIndex();
  return {
    ok: true,
    dirs: c.dirs,
    scanDepth: c.scanDepth,
    aliases: c.aliases,
    autoCount: Object.keys(c.auto).length,
    autoAt: c.autoAt ? new Date(c.autoAt).toLocaleString('zh-CN') : '还没自动扫过（跑 app-autoscan）',
    scanned: items.filter((i) => i.source === 'scan').length,
    total: items.length,
  };
}
