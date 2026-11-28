// Cruise —— 巡航（原「后台守护 daemon」）。
//
// 2026-10-27 改造：从外部守护脚本迁进 Soul 成为内置模块，
// 随 Soul 一起启动、一起退出。好处是守护和意识核心不再是两个互不知情的进程，
// 也不用靠计划任务每 5 分钟拉一个新 node（那正是黑框一闪一闪的来源）。
//
// 它管的事（都在安全门的约束之下）：
//   1) NapCat 就绪（3000 通）而收发没连上 3001 → 启动内置 QQ 收发（engine/qqbot.mjs）
//   2) NapCat 没就绪 → 补注入（有节制，见下）
//   3) 保证 AI QQ 静音器活着
//   4) 使用者玩游戏时自动让路（engine/throttle.mjs）
//   5) 断网就静默松手，把 QQ 交还给使用者
//
// ── 关于「QQ 反复弹登录框」这个老毛病 ────────────────────────────
// 根因：AI 小号没登录时，NapCat 的 OneBot（3000）永远起不来。老代码判断
// 「QQ 在跑但没有 NapCat」就热注入，10 分钟一次，而每次注入都会再拉起一个
// QQ 进程 —— 于是登录框一个接一个地弹，QQ.exe 能堆到十几个。
// 修法是三道闸：
//   · 6099 通而 3000 不通 → 这已经是「QQ 停在登录页」了，一个字都不许再注入
//   · 连续热注入失败 → 熔断 6 小时，期间只保活本地服务，不再碰 QQ
//   · QQ 进程已经堆到 3 个以上 → 不许再拉（再拉只会更乱）
// 想手动暂停接管，放一个 Gate/QQPAUSE 文件即可。
// ────────────────────────────────────────────────────────────
import { spawn, execSync, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as gate from './gate.mjs';
import * as throttle from './throttle.mjs';
import { paths as envPaths, NODE, PY, PS, redetect, qqLogin, OLLAMA_EXE } from './env.mjs';
import * as nc from './napcat.mjs';
import * as qqbot from './qqbot.mjs';
import * as pet from './pet.mjs';
import * as chemical from './chemical.mjs';
import { ROOT, soul, log, soulTracked } from './store.mjs';

const P = envPaths();
const BRIDGE_DIR = P.bridgeDir || '';
const MUTER = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'mute_ai_qq.py') : '';
const MUTER_PID = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'muter.pid') : '';
const SOUL_PID = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'soul.pid') : '';
const NAPCAT_DIR = P.napcatDir || '';
const NAPMAIN = NAPCAT_DIR ? path.join(NAPCAT_DIR, 'napimain.exe') : '';
const NAPDLL = NAPCAT_DIR ? path.join(NAPCAT_DIR, 'napiloader.dll') : '';
const NAPJS = NAPCAT_DIR ? path.join(NAPCAT_DIR, 'nativeLoader.cjs').replace(/\\/g, '/') : '';
const MANUAL_STAMP = BRIDGE_DIR ? path.join(BRIDGE_DIR, '.manual-override') : '';
// 桌宠：她的身体（表情、气泡都走它）。以前靠一个旧计划任务拉，现在交给她自己看管。
const PET_DIR = path.join(process.env.USERPROFILE || '', '.dsh');
const PET_LAUNCH = path.join(PET_DIR, 'pet-launcher', 'start-pet.js');
const PET_RUNTIME = path.join(PET_DIR, 'dsh-pet', 'standalone-runtime.json');
// 桌宠状态检查脚本。原 \SoulEve-PetSwitch 计划任务每 5 分钟直接拉 node.exe，
// Task Scheduler 会给它一个可见的 ConsoleWindowClass 窗口（window-watch.log 实锤）。
// 现在改由巡航用 spawnHidden 派生：不经 cmd.exe、带 CREATE_NO_WINDOW，检查照跑但不产生窗口。
const PET_SWITCH_SCRIPT = path.join(ROOT, '..', 'pet-switch.mjs');
const PET_SWITCH_MS = 5 * 60_000;
let lastPetSwitchAt = 0;
let lastPetCheck = 0;

// （Live2D 形象已停用：按需求回退到 dsh Q版 桌宠，相关常量/看管逻辑已移除）

// 捉窗狗：Windows 给控制台程序配的 conhost 偶尔会短暂可见（Ollama 换模型起 llama-server、
// NapCat 重连、计划任务拉起时都可能）。每 60 秒巡一次，只藏「父进程是 Soul 这条链上的」那些。
const HIDE_CONSOLE_PS = path.join(ROOT, 'Tools', 'hide-console.ps1');
const HIDE_CONSOLE_MS = 1500;   // 1.5 秒扫一次：新冒的黑窗 1.5 秒内藏掉，基本看不见
let lastHideConsole = 0;

const GATE_DIR = path.join(ROOT, 'Gate');
const QQ_PAUSE_FILE = path.join(GATE_DIR, 'QQPAUSE');
const QQ_RESTART_OK = path.join(GATE_DIR, 'ALLOW_QQ_RESTART');
const QQ_PROCS_PS = path.join(ROOT, 'Tools', 'qq-procs.ps1');
const QR_RENDER = path.join(ROOT, 'Tools', 'qr-render.py');
// 游戏模式「完全关闭 Soul」后的自主恢复（2026-11-06）：
// 恢复不再外包给 5 分钟一次的计划任务，而是退出前先安置一个独立守护（Tools/soul-resume.mjs）。
const GAMING_EXIT_FILE = path.join(GATE_DIR, 'SOUL_GAMING_EXIT');
const RESUME_SCRIPT = path.join(ROOT, 'Tools', 'soul-resume.mjs');
const GAMING_STRIKES_TO_EXIT = 2;   // 连续两轮都判游戏才退出，避免误判把 Soul 自己杀掉
let gamingStrikes = 0;

const QQ_PATHS = [P.qq].filter(Boolean);

let NODE_BIN = NODE();
let PY_BIN = PY();
const QQ = QQ_PATHS.find((p) => fs.existsSync(p)) || null;

const TICK_MS = 30000;
// QQ 窗口巡视：以前 AI 占着小号时，每 3 分钟把弹回前台的 QQ 主窗口再收回去。
// 2026-11-07 按需求「取消 QQ 的强制隐藏」：默认不再自动收，窗口保持可见
//（要扫码、看登录态、确认有没有掉线都方便）。开关 soul.json → qq.autoHideWindow，
// 只有显式设 true 才恢复旧的自动收起。
const QQ_HIDE_CHECK_MS = 3 * 60 * 1000;
// 使用者手动呼出 QQ（showqq / myqq）之后，这段时间里她不再去收窗口，免得跟使用者抢
const QQ_MANUAL_SHOW_MS = 45 * 60 * 1000;
let lastQQHideAt = 0;
const INJECT_COOLDOWN_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 10 * 60 * 1000;
// 2026-11-08：3000 端口偶发抖动（NapCat 重启 / 端口 TIME_WAIT）不该被当成「QQ 停在登录页」。
// 旧逻辑一次探测失败就 ensureLogin → SetQuickLogin，对**还在线**的账号再发一次登录，
// 腾讯可能直接回「你的账号当前登录已失效」。连续 3 轮（约 90 秒）不通才允许动登录。
const PORT3000_MISSES_TO_LOGIN = 3;
let port3000Misses = 0;
let lastPort3000MissLog = 0;
const BOOT_GRACE_MS = Number(process.env.DSH_BOOT_GRACE_MS ?? 12 * 60 * 1000);
const OFFLINE_STRIKES = 3;
const SCOPE = 'cruise';

// QQ 熔断：连续这么多次没接上，就认定「QQ 没登录」，歇这么久再试
const INJECT_MAX_TRIES = 2;
const INJECT_BREAK_MS = 6 * 60 * 60 * 1000;
const MAX_QQ_PROCS = 3;

let startedAtMs = 0;
let timer = null;
let running = false;
let sentry = null;
let ticks = 0;

let injectCount = 0;
let lastInject = 0;
let wasOnline = null;
let hotFails = 0;
let lastHeartbeat = 0;
let offlineStrikes = 0;
let bootWaitLogged = false;
let lastSoulPidWrite = 0;
let breakUntil = 0;        // 熔断到什么时候
let gamingLogged = false;
let lastLoginTry = 0;      // 上次尝试在线登录的时间（别每分钟都去戳腾讯）
let needScanNextAt = 0;    // need-scan 状态下，下一次该刷新二维码的绝对时间（0 = 不在等扫码）
let lastBridgeTry = 0;     // 未登录时别每 30 秒去戳还没开的 OneBot 端口
// ---- 被踢下线后的自愈状态（2026-10-30 加；2026-11-01 改成「短周期重试」）----
// 以前：失败两次 → 歇 6 小时，等于判死刑，使用者得自己按 Soul.cmd → 6（一天按好几次）。
// 实际掉线后 QQ 自己重启、登录都要几十秒到几分钟，一次没成不代表没救。
// 现在：同一次掉线最多自动试 4 次、间隔 90 秒；试满再歇 30 分钟，期间使用者可手动。
let lastKickHandledAt = 0;   // 已经处理过的那次掉线（按掉线时刻记，避免重复折腾）
let kickRecoverAttempts = 0; // 本次掉线已自动尝试次数
let kickRecoverNextAt = 0;   // 下次允许再试的时刻（短间隔）
let kickRecoverUntil = 0;    // 长冷却到什么时候（试满 4 次 → 歇 30 分钟）
let lastKickLogAt = 0;       // 上次写「掉线自愈」日志的时间（降噪）
let lastExtraCleanup = 0;    // 上次清理多余 QQ 实例的时间（别每 30 秒 taskkill）

const KICK_RETRY_MS = 90 * 1000;                     // 两次自动尝试之间至少 90 秒
const KICK_MAX_ATTEMPTS = 4;                         // 同一次掉线最多自动试 4 次
const KICK_LONG_COOLDOWN_MS = 30 * 60 * 1000;        // 试满后歇 30 分钟（不是 6 小时）
const KICK_WAIT_MS = 60 * 1000;                      // 掉线后先给 QQ 自己 60 秒
const KICK_RE = /(KickedOffLine|登录已失效|登录失效|被踢|挤下线|下线通知)/i;

// 服务端明确作废登录态（异地登录 / 被挤下线 / 登录已失效）：这种「多端冲突」免扫码快速登录
// 多半也会被风控拦下（要短信/扫码验证），kill+relaunch 只会一遍遍弹 QQ 登录框、跟别的设备打架。
// 代码赢不了这种拉锯，正确做法是交二维码、通知使用者退出别处登录、然后长冷却不再反复拉起。
const SERVER_INVALIDATED_RE = /(异地|其他设备|其它设备|被挤|挤下|登录已失效|登录失效)/;

const LOGIN_TRY_MS = 5 * 60 * 1000;

// 本机没有登录态（need-scan）时，多久刷新一次二维码。
// 2026-11-05 根治「QQ 从第一天起就挂不上」的两个耦合 bug：
//   ① 旧值是 3 分钟，但二维码实测约 2 分钟就过期（NapCat: QRCode Session Failed
//      ErrType 1 ErrCode 3）→ 使用者看到的永远是一张死码。
//   ② 更致命：旧代码写 lastLoginTry = Date.now() + 冷却（把时间设到未来），
//      下一轮又用 `Date.now() - lastLoginTry < LOGIN_TRY_MS(5min)` 判断，
//      负数和 0 都恒成立 → 实际冷却变成 3+5=8 分钟才刷一次，码早凉透了。
// 现在改用独立的绝对时间 needScanNextAt，100 秒一轮：比 2 分钟有效期短，码始终新鲜；
// 页面 90 秒自动重载，使用者什么时候打开都能扫到有效码。
const NEED_SCAN_REFRESH_MS = 100 * 1000;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function clog(msg) {
  log('cruise', msg);
  if (!BRIDGE_DIR) return;
  try { fs.appendFileSync(path.join(BRIDGE_DIR, 'daemon.log'), `${stamp()} [cruise] ${msg}\n`); } catch { /* ignore */ }
}

/** 隔一段时间才重复同一句提示，避免刷屏。
 *  时间戳按「哪条提示」分别记：以前全局只有一份，某条 30 分钟节流的长提示一旦触发，
 *  会把所有别的提示也一起按住 30 分钟 —— 巡逻什么都没干也什么都不说。 */
const lastNoticeAt = new Map();
function notice(ms, msg) {
  const key = msg.slice(0, 40);
  const last = lastNoticeAt.get(key) || 0;
  if (Date.now() - last < ms) return false;
  lastNoticeAt.set(key, Date.now());
  clog(msg);
  return true;
}

/** NapCat 里配了「自动登录哪个号」。配了就不用每次冷启动都停在登录页扫码。 */
/** QQ 自动重登总开关（2026-11-08）：false 时巡航只检测、不主动发起登录动作。 */
function autoReloginEnabled() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8')).qq?.autoRelogin;
    return v !== false; // 缺省 / true 都算开
  } catch { return true; }
}
let lastAutoReloginOffNotice = 0;
function autoReloginOffNotice() {
  if (Date.now() - lastAutoReloginOffNotice < 30 * 60 * 1000) return;
  lastAutoReloginOffNotice = Date.now();
  qqBubble('QQ 自动重登已关闭（qq.autoRelogin=false）：检测到掉线/未登录只通知，不会自动登录；需要恢复时请按 Soul.cmd → 6 手动登录，或扫 NapCat 登录页二维码');
}

// 【Stage 1.3】QQ 掉线/熔断的「双通道」提醒：既进通知台账（clog），又推桌宠气泡。
// 桌宠没起来（pet.say 抛错）时只写日志，绝不因为弹窗失败影响主流程。
let lastQqBubbleAt = 0;
function qqBubble(msg, { force = false, bubbleSec = 20 } = {}) {
  notice(30 * 60 * 1000, msg);            // 进通知台账（去重限频）
  const now = Date.now();
  if (!force && now - lastQqBubbleAt < 30 * 60 * 1000) return;
  lastQqBubbleAt = now;
  try { pet.say('⚠️ 小号掉线，请手动按 6 登录', bubbleSec, 'qq-alert').catch(() => {}); }
  catch { /* 桌宠未运行则只保留日志 */ }
}

function autoLoginAccount() {
  try {
    const f = path.join(NAPCAT_DIR, 'config', 'webui.json');
    if (!f || !fs.existsSync(f)) return '';
    return String(JSON.parse(fs.readFileSync(f, 'utf8')).autoLoginAccount || '').trim();
  } catch { return ''; }
}

function manualOverrideFresh() {
  try { return Date.now() - fs.statSync(MANUAL_STAMP).mtimeMs < 30 * 60 * 1000; } catch { return false; }
}

function portOpen(port, timeout = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
    const t = setTimeout(() => done(false), timeout);
    sock.on('connect', () => { clearTimeout(t); done(true); });
    sock.on('error', () => { clearTimeout(t); done(false); });
  });
}

/**
 * 谁在监听这个端口（2026-11-01 加）。
 * 用途：6099（NapCat WebUI）活着但 3000 不通 = QQ 停在登录页。这个 6099 的属主进程
 * 就是「被我们注入了 NapCat 的那个 QQ」—— 拿它的 pid 去重启小号 QQ 是**确定性证据**，
 * 不用靠窗口标题猜（登录页的窗口标题里没有昵称，标题法在这个场景失效）。
 */
function pidOwningPort(port) {
  try {
    const out = execSync(
      `powershell -NoProfile -NonInteractive -Command "(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"`,
      { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const pid = Number(String(out || '').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch { return 0; }
}

/**
 * 把登录二维码落盘（2026-11-03 加）：txt 存链接，html 画一张大图，
 * 使用者手机扫大图即可登录 AI 小号。以前只写 txt 且提到 html，但 html 从来没生成过。
 */
function writeLoginQR(url, uin, note = '') {
  if (!url) return;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // 2026-11-05 根治：NapCat 给的 qrcodeurl（https://txz.qq.com/p?k=...）是**二维码里编码的内容**，
  // 访问它会 302 跳到 im.qq.com/mobileqq/，压根不是图片。旧代码直接 <img src=它>，
  // 使用者打开 html 只看到碎图 → 永远完不成那唯一一次扫码 → 本机一直建不起 AI 小号登录态
  // → QQ 从第一天起就停在登录页、3000/3001 全灭。现在本机把链接画成真二维码内嵌进页面。
  let qrSrc = '';
  // PY_BIN 是 Soul 配置里的 python；若它没装 qrcode/Pillow，再试 PATH 上的 python。
  // 全都没有才退回外链二维码服务（功能不能因为一个可选依赖就整个瘫掉）。
  for (const py of [PY_BIN, 'python3', 'python']) {
    if (!py) continue;
    try {
      const b64 = execFileSync(py, [QR_RENDER, url], {
        encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (b64) { qrSrc = `data:image/png;base64,${b64}`; break; }
    } catch { /* 换下一个 python */ }
  }
  if (!qrSrc) qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=420x420&data=${encodeURIComponent(url)}`;
  const genAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  try {
    fs.mkdirSync(path.join(ROOT, 'Gate'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'Gate', 'qq-login-qr.txt'),
      `${url}\n# AI 小号 ${uin} 登录二维码内容，生成于 ${genAt}（约 2 分钟内有效）\n`
      + `# 用浏览器打开 Logs/qq-login-qr.html 看可扫的二维码大图；\n`
      + `# 或直接开 NapCat WebUI：http://127.0.0.1:6099/webui?token=${nc.WEBUI_SECRET}\n`, 'utf8');
    fs.mkdirSync(path.join(ROOT, 'Logs'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'Logs', 'qq-login-qr.html'),
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>QQ 登录二维码</title>`
      + `<meta http-equiv="refresh" content="90"></head>`
      + `<body style="text-align:center;font-family:sans-serif;background:#f5f5f5;color:#222;padding:18px">`
      + `<h2>用手机 QQ 扫码登录 AI 小号 ${esc(uin)}</h2>`
      + (note ? `<p style="color:#666">${esc(note)}</p>` : '')
      + `<div style="background:#fff;display:inline-block;padding:12px;border-radius:10px;box-shadow:0 2px 10px #0002">`
      + `<img src="${esc(qrSrc)}" style="width:420px;height:420px;display:block" alt="QQ 登录二维码"/></div>`
      + `<p>生成于 ${esc(genAt)}，二维码约 <b>2 分钟</b>有效；本页每 90 秒自动刷新取新码。</p>`
      + `<p style="color:#666;font-size:13px">扫一次即可，之后开机自动登录，不用再扫。</p>`
      + `<p style="font-size:13px">打不开图就开 <a href="http://127.0.0.1:6099/webui?token=${nc.WEBUI_SECRET}">NapCat WebUI</a> 扫，`
      + `或点 <a href="${esc(url)}">原始链接</a> 用手机 QQ 打开。</p>`
      + `<p style="color:#999;font-size:11px;word-break:break-all">${esc(url)}</p>`
      + `</body></html>`, 'utf8');
  } catch { /* 写不了也不影响主流程 */ }
}

// ---------- 联网探测 ----------
const NET_PROBES = (process.env.DSH_NET_PROBE || '223.5.5.5:53,119.29.29.29:53')
  .split(',').map((s) => { const [h, p] = s.split(':'); return [h.trim(), Number(p || 53)]; })
  .filter(([h, p]) => h && p);

function probeTcp(host, port, timeout = 2000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v) => { try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
    const t = setTimeout(() => done(false), timeout);
    sock.on('connect', () => { clearTimeout(t); done(true); });
    sock.on('error', () => { clearTimeout(t); done(false); });
  });
}
const isOnline = async () => { for (const [h, p] of NET_PROBES) if (await probeTcp(h, p)) return true; return false; };

// ---------- 进程相关 ----------

let tasklistCache = { at: 0, txt: '', qq: null };
function procText({ lazy = false } = {}) {
  if (Date.now() - tasklistCache.at < 3000) return tasklistCache.txt;
  if (lazy) { refreshProcText(); return tasklistCache.txt; }    // 先给旧值，后台再刷
  let txt = '';
  // 超时从 8 秒压到 3 秒：这条非 lazy 路径只在 PowerShell 不可用时的兜底才会走到，
  // 为它付出「卡住整个服务 8 秒」的代价不值得。失败了下次还有异步那条路。
  try {
    txt = execSync('tasklist /FO CSV /NH', { encoding: 'utf8', windowsHide: true, timeout: 3000 });
  } catch {
    try { txt = execSync('tasklist', { encoding: 'utf8', windowsHide: true, timeout: 3000 }); } catch { txt = ''; }
  }
  tasklistCache = { at: Date.now(), txt, qq: /QQ\.exe/i.test(txt) };
  return txt;
}

/** 后台刷进程表：/status 不再被 tasklist 卡住（以前最坏 8 秒，HTTP/QQ/情绪全部停摆） */
function refreshProcText() {
  execFile('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    (e, out) => {
      const txt = String(out || '');
      if (!e && txt) tasklistCache = { at: Date.now(), txt, qq: /QQ\.exe/i.test(txt) };
    });
}

function countProcs(nameRe) {
  const t = procText();
  if (!t) return 0;
  return (t.match(new RegExp(nameRe, 'gi')) || []).length;
}
const qqRunning = ({ lazy = false } = {}) => {
  if (lazy) {
    if (tasklistCache.qq != null && Date.now() - tasklistCache.at < 30000) return tasklistCache.qq;
    procText({ lazy: true });
    return tasklistCache.qq || false;
  }
  return /QQ\.exe/i.test(procText());
};

/**
 * 数「QQ 主进程」。
 *
 * 别再用名字数 QQ.exe —— QQNT 是 Electron 程序，一个窗口背后会拖出
 * --type=renderer / gpu-process / utility 等一堆同名子进程，一个实例能被数成十几个。
 * 于是 MAX_QQ_PROCS 那条闸永远在触发，NapCat 永远注入不进去，登录框也永远接不上。
 * 现在走 Tools/qq-procs.ps1，按命令行里有没有 --type= 把子进程剔掉；
 * PowerShell 万一不可用，再退回按名字数（宁可多数，也别误判成「一个都没有」）。
 */
let qqMainCache = { at: 0, n: -1 };
export function qqProcCount({ lazy = false } = {}) {
  if (Date.now() - qqMainCache.at < 5000 && qqMainCache.n >= 0) return qqMainCache.n;
  if (lazy) { refreshQqProcCount(); return Math.max(0, qqMainCache.n); }   // 给旧值，后台刷
  let n = -1;
  if (fs.existsSync(QQ_PROCS_PS)) {
    try {
      const out = execSync(
        `powershell -NoProfile -ExecutionPolicy Bypass -File "${QQ_PROCS_PS}"`,
        // 15 秒太长：这段是在同步路径上跑的，等于把整个服务按住 15 秒。
        // 外面还有异步版（refreshQqProcCount）兜底，这里宁可超时快失败。
        { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const v = Number.parseInt(String(out).trim(), 10);
      if (Number.isInteger(v) && v >= 0) n = v;
    } catch { /* 退回按名字数 */ }
  }
  if (n < 0) n = countProcs('"QQ\\.exe"');
  qqMainCache = { at: Date.now(), n };
  return n;
}

/** 后台刷「QQ 主进程数」：/status 用，别让 PowerShell 的 15 秒把整个面板卡死 */
function refreshQqProcCount() {
  if (!fs.existsSync(QQ_PROCS_PS)) return;
  execFile(PS(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', QQ_PROCS_PS],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 },
    (e, out) => {
      if (e) return;
      const v = Number.parseInt(String(out || '').trim(), 10);
      if (Number.isInteger(v) && v >= 0) qqMainCache = { at: Date.now(), n: v };
    });
}

let netstatCache = { at: 0, txt: '' };
/** QQ 收发的长连接还在不在（内置模块自己最清楚，不用再去翻 netstat） */
function bridgeConnected() {
  return qqbot.status().connected;
}

function spawnHidden(cmd, args, cwd) {
  try {
    // windowsHide 是「不弹黑框」的关键；detached + unref 让它脱离本进程独立活着
    const child = spawn(cmd, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return child.pid || 0;
  } catch (e) {
    clog(`启动失败 ${cmd}: ${e.message}`);
    return 0;
  }
}

/**
 * 按 pid 文件判活。
 * 别用 `tasklist /FI "PID eq N"` —— 部分中文 Windows 上这个过滤器会被解析成无效参数，
 * 判活恒为 false，于是每轮多拉起一个进程（这是个真实的坑，踩过）。
 */
export function pidAlive(pidFile) {
  if (!pidFile) return false;
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (Date.now() - fs.statSync(pidFile).mtimeMs > 24 * 60 * 60 * 1000) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function savePid(pidFile, pid) {
  if (!pidFile || !pid) return;
  try { fs.writeFileSync(pidFile, String(pid)); } catch { /* ignore */ }
}

function authorized() {
  if (gate.isHalted()) return false;
  // dry：这只是「问一句」，不能把配额吃光
  return gate.check(`${SCOPE}:probe`, { level: 'danger', dry: true }).ok;
}

// ---------- QQ 收发（内置） ----------
// 以前这里要 spawn 一个外部桥接进程（.dsh\qq-bridge\qq-bridge.mjs）。
// 现在收发就在本进程里（engine/qqbot.mjs）：少一个进程，也就少一个
// 「它挂了但 Soul 不知道」的黑洞 —— 那正是「Soul 在跑、QQ 不回」的来源。
async function startBridge() {
  const s = qqbot.status();
  if (s.connected) return;
  // ⚠️ qqbot.start() 是 async 的：以前写成同步调用，拿到的是 Promise，
  //    r.ok / r.error 全是 undefined → 每轮都打「QQ 收发没起来：undefined」这种胡话。
  const r = await qqbot.start().catch((e) => ({ ok: false, error: e.message }));
  // 2026-11-05：以前只要 qqbot.start() 没抛错就打「已接管」，可 6099(WebUI) 通、
  // 3000(OneBot) 不通时 QQ 其实还停在登录页 —— 每 30 秒一条「已接管」的假日志，
  // 正是使用者看到「一直掉线、反复重连」的观感来源。现在按 3000 是否真开来说人话。
  if (r?.ok) {
    const ready = await portOpen(3000, 800);
    clog(ready
      ? 'NapCat 就绪 → 已启动内置 QQ 收发，开始接管 QQ'
      : 'QQ 仍未登录（停在登录页）→ 收发待命，扫一次码后自动接管');
  } else clog(`QQ 收发没起来：${r?.error || r?.note || '原因不明'}`);
}

function releaseBridge(reason) {
  if (manualOverrideFresh()) {
    clog(`${reason}，但检测到刚才手动呼出 → 30 分钟内先不夺回 QQ`);
    return false;
  }
  const was = qqbot.status().connected;
  qqbot.stop();
  clog(was ? `${reason} → 已停下 QQ 收发，QQ 交还给你自己用` : `${reason} → QQ 收发本来就不在跑`);
  return was;
}

// ---------- QQ 注入（三道闸）----------

function killQQ() {
  // 默认不自动杀 QQ —— 使用者可能正在用它聊天。只有放 Gate/ALLOW_QQ_RESTART 才允许。
  if (!fs.existsSync(QQ_RESTART_OK)) {
    notice(30 * 60 * 1000, '需要重启 QQ 才能完成注入，但默认不允许自动结束 QQ（使用者可能正在用）。放一个 Gate\\ALLOW_QQ_RESTART 文件才授权');
    return false;
  }
  const g = gate.check(`${SCOPE}:kill-qq taskkill /IM QQ.exe /F`, { level: 'danger' });
  if (!g.ok) { notice(10 * 60 * 1000, `想重启 QQ 但被安全门拦下：${g.reason}`); return false; }
  try {
    execSync('taskkill /IM QQ.exe /F /T', { windowsHide: true, timeout: 10000, stdio: 'ignore' });
    clog('已结束 QQ 进程（使用者已授权），准备带 NapCat 重启');
    return true;
  } catch {
    return false;
  }
}

/**
 * 带 NapCat 拉起 QQ（只在这里用，不走通用的 spawnHidden）。
 *
 * stdin 必须是 pipe：napimain 结尾要「按任意键关闭启动器」，stdin 是 ignore 的话
 * 它立刻读到 EOF 退出，顺手把刚拉起来的 QQ 一起带走（QQ 亮一下就没了，真踩过）。
 *
 * 2026-11-07 修「NapCat 拉起 QQ / 登录老是失效」的两处根因（对着 NapCat 源码核过）：
 *  ① NapCat 只认 NAPCAT_QUICK_ACCOUNT，从来不读 ACCOUNT。以前传 ACCOUNT 是死变量，
 *     账号全靠 webui.json 里的 autoLoginAccount 兜着，配置一被重置就停在登录页。
 *  ② NAPCAT_QUICK_PASSWORD 不是「免扫码」，而是「快速登录失败后的密码回退登录」。
 *     QQNT 9.9.x 把密码登录当成新设备登录：触发滑块/新设备验证（日志里成片的
 *     QRCode Session Failed），成功了还会把手机端顶下线，对方登回来又把它顶掉 ——
 *     这正是反复「你的账号当前登录已失效，请重新登录」的互踢循环。
 *     所以这里只传账号，让 NapCat 走 requestQuickLogin 复用本机登录态；
 *     登录态真被服务端作废时，交给二维码让使用者扫一次重建，不做密码硬登。
 *     连环境变量继承来的密码也显式删掉，避免父进程里有人设过又漏进来。
 */
function launchNapQQ() {
  const login = qqLogin();
  try {
    // 输出接到 Logs/napcat-console.log：NapCat 会把 WebUI 密钥、二维码、登录结果
    // 都打在控制台上，以前全被 ignore 吞掉，出问题只能靠猜。
    fs.mkdirSync(path.join(ROOT, 'Logs'), { recursive: true });
    const fd = fs.openSync(path.join(ROOT, 'Logs', 'napcat-console.log'), 'a');
    const env = {
      ...process.env,
      // 固定 WebUI 密钥：不写死的话 NapCat 每次启动都随机换一个，
      // Soul 就拿不到控制权，只能靠重启 QQ 碰运气 —— 那正是「重启后经常失效」的来源。
      NAPCAT_WEBUI_SECRET_KEY: nc.WEBUI_SECRET,
    };
    if (login.account) env.NAPCAT_QUICK_ACCOUNT = login.account;
    else { delete env.NAPCAT_QUICK_ACCOUNT; delete env.ACCOUNT; }
    // 绝不把密码传进 NapCat：一旦传了，快速登录失败就会自动走密码回退 → 顶号互踢。
    delete env.NAPCAT_QUICK_PASSWORD;
    delete env.NAPCAT_QUICK_PASSWORD_MD5;
    delete env.ACCOUNT;
    const child = spawn(NAPMAIN, [QQ, NAPDLL, NAPJS], {
      cwd: NAPCAT_DIR,
      detached: true,
      windowsHide: true,
      stdio: ['pipe', fd, fd],
      env,
    });
    child.unref();
    return child.pid || 0;
  } catch (e) {
    clog(`napimain 启动失败：${e.message}`);
    return 0;
  }
}

function inject({ force = false } = {}) {
  if (!NAPCAT_DIR || !fs.existsSync(NAPCAT_DIR)) { clog('NapCat 目录不存在'); return false; }
  // 先清掉遗留的多余 QQ 实例：同一小号多开会互相踢下线（「老要重新登录」的常见真凶）
  // 2026-11-08：去掉 forceSingle —— 它会在「只有一个 QQ 主进程、但窗口恰好无标题」时
  // 把**正在收发的那个**也 taskkill 掉（QQ 多进程 + 窗口被隐藏时很容易踩），直接造成
  // 「NapCat 消失」型掉线。多实例照清，单实例一律不动。
  try { cleanupExtraQQ(); } catch { /* 清理失败不影响注入 */ }
  // lazy：用缓存值 + 后台刷新，别在巡航循环里同步跑 tasklist/powershell 卡住整个事件循环
  if (qqProcCount({ lazy: true }) >= MAX_QQ_PROCS) {
    notice(10 * 60 * 1000, `QQ 进程已经有 ${qqProcCount({ lazy: true })} 个了，再拉只会堆更多登录框 → 本轮不注入`);
    return false;
  }
  const g = gate.check(`${SCOPE}:inject napimain`, { level: 'danger' });
  if (!g.ok) { notice(10 * 60 * 1000, `想注入但被安全门拦下：${g.reason}`); return false; }
  if (fs.existsSync(NAPMAIN) && QQ) {
    const login = qqLogin();
    if (launchNapQQ()) {
      clog('已用 napimain 拉起带 NapCat 的 QQ' + (login.account ? `（快速登录 ${login.account}，不传密码）` : ''));
      // 以前这里等 12 秒把 QQ 窗口收起来（「隔一会儿弹一下」的老处理）。
      // 现在默认不再强制隐藏；只有显式打开 qq.autoHideWindow 才沿用旧行为。
      if (autoHideQQ()) setTimeout(() => hideQQ(), 12000);
      return true;
    }
  } else {
    clog('napimain/QQ 路径缺失，跳过注入');
  }
  return false;
}

// ---------- 保活：AI QQ 静音器 ----------
// 以前按 mute-ai-qq.log 的 mtime 判活（静音器只在启动时写一次日志，5 分钟后就"过期"，
// 于是每 5 分钟再拉一个新的，越堆越多）。现在按真实进程判活。
function petAlive() {
  try {
    const rt = JSON.parse(fs.readFileSync(PET_RUNTIME, 'utf8'));
    if (!rt?.pid) return false;
    process.kill(Number(rt.pid), 0);      // 0 = 只探测，不真的发信号
    return true;
  } catch { return false; }
}

/** 桌宠没在跑就拉起来（它不在，她的话就没地方冒泡，情绪也没表情） */
/** 桌宠开关/状态同步检查：由巡航无窗口派生，取代每 5 分钟弹一次的计划任务。 */
function maybePetSwitch() {
  if (Date.now() - lastPetSwitchAt < PET_SWITCH_MS) return;
  if (!fs.existsSync(PET_SWITCH_SCRIPT)) return;
  lastPetSwitchAt = Date.now();
  const pid = spawnHidden(NODE_BIN, [PET_SWITCH_SCRIPT], path.dirname(PET_SWITCH_SCRIPT));
  if (!pid) clog('桌宠状态检查派生失败');
}

function ensurePet() {
  if (Date.now() - lastPetCheck < 60000) return;
  lastPetCheck = Date.now();
  if (!fs.existsSync(PET_LAUNCH)) return;
  if (petAlive()) return;
  const g = gate.check(`${SCOPE}:spawn-pet`, { level: 'danger' });
  if (!g.ok) return;
  const pid = spawnHidden(NODE_BIN, [PET_LAUNCH], path.dirname(PET_LAUNCH));
  if (pid) clog('桌宠不在了 → 已重新拉起');
}

// （Live2D 形象已停用：按需求回退到 dsh Q版 桌宠。看管/表情巡检逻辑已移除，
//  dsh Q版 桌宠由上面的 ensurePet() 看管。）

// 静音器保活的退避：以前是「只要 pid 不在就立刻重拉」，30 秒一轮。
// 它要是起不来（比如母进程被杀后 pid 文件留下旧号），就会一小时重拉一百多次，
// 每小时 60 次的危险动作额度被它一个人烧光 —— 后半点钟使用者真要做什么，
// 反而被配额挡住，症状看起来像「她突然不听话了」。现在拉不起就退避，不再空转。
const MUTER_RESPAWN_MIN_MS = 2 * 60_000;      // 两次拉起至少隔 2 分钟
const MUTER_COOLDOWN_MS = 10 * 60_000;        // 连着三次都拉不起来 → 歇 10 分钟
let muterSpawnAt = 0;
let muterRespawns = 0;

function ensureMuter() {
  if (!MUTER || !fs.existsSync(MUTER)) return;
  if (pidAlive(MUTER_PID)) { muterRespawns = 0; return; }   // 活着：连续失败计数清零

  const now = Date.now();
  if (muterSpawnAt) {
    const since = now - muterSpawnAt;
    if (since < MUTER_RESPAWN_MIN_MS) return;               // 刚拉过，给它点时间起来
    muterRespawns += 1;                                     // 拉过了还是不在，算一次失败
    if (muterRespawns >= 3 && since < MUTER_COOLDOWN_MS) {
      if (muterRespawns === 3) clog(`QQ 静音器连着 ${muterRespawns} 次起不来，歇 ${MUTER_COOLDOWN_MS / 60000} 分钟再试（它起不来的原因见 qq-bridge/mute-ai-qq.log）`);
      return;
    }
    if (muterRespawns > 3) muterRespawns = 0;               // 冷却过了，重新数
  }

  const g = gate.check(`${SCOPE}:spawn-muter`, { level: 'danger' });
  if (!g.ok) return;
  const pid = spawnHidden(PY_BIN, [MUTER], BRIDGE_DIR);
  if (pid) { muterSpawnAt = now; savePid(MUTER_PID, pid); clog(`已拉起 AI QQ 静音器（pid ${pid}）`); }
}

function writeSoulPid() {
  if (Date.now() - lastSoulPidWrite < 60_000) return;
  lastSoulPidWrite = Date.now();
  savePid(SOUL_PID, process.pid);
}

// 由恢复守护拉起时跳过 12 分钟开机缓冲：这不是刚开机，游戏结束就该立刻重连 QQ。
const inBootGrace = () => (process.env.SOUL_RESUME === '1'
  ? false
  : Date.now() - startedAtMs < BOOT_GRACE_MS);

async function heartbeat() {
  if (Date.now() - lastHeartbeat < HEARTBEAT_MS) return;
  lastHeartbeat = Date.now();
  const nap = (await portOpen(3000, 1200)) ? 'QQ 已接管' : 'QQ 未接管';
  const g = gate.status();
  clog(`心跳：${inBootGrace() ? '开机缓冲中' : (wasOnline ? '联网中' : '离线待机')} · ${nap} · Soul=在`
    + ` · 巡航${g.halted ? '已停（总闸）' : (authorized() ? '已授权' : '未授权')}`
    + `${breakUntil > Date.now() ? ' · QQ 注入熔断中' : ''}`);
  await maybeAccompany();
}

// ---------- 陪伴模式（使用者看视频/打游戏/听歌时，她可以选择跟着） ----------
// 两条红线：① 内存占用超阈值立刻退出，等回落才恢复；② 不抢资源、不打断。
let lastAccompany = 0;
const ACCOMPANY_CHECK_MS = 3 * 60 * 1000;

async function maybeAccompany() {
  try {
    if (Date.now() - lastAccompany < ACCOMPANY_CHECK_MS) return;
    const media = await import('./media.mjs');
    const st = media.status();
    if (!st.ready) return;

    // follow=ask：先问一句再决定跟不跟，而且同一个邀请十分钟内不追问
    if (st.follow === 'ask' && !media.askPending() && !st.lastAt) {
      try {
        const idx = await import('../plugins/index.mjs');
        await idx.call('shell', 'talk', {
          text: `使用者在${st.scene.mode === 'music' ? '听歌' : st.scene.mode === 'game' ? '打游戏' : '看视频'}呀，要我陪你一起${st.scene.mode === 'music' ? '听' : st.scene.mode === 'game' ? '看' : '看'}吗？`,
          force: 'shell',
          source: 'cruise.invite',
        });
        media.markAsked(10);
        lastAccompany = Date.now();
        clog(`陪伴邀请已发出（${st.scene.mode}）`);
      } catch { /* 问不出去就算了 */ }
      return;
    }
    if (st.follow === 'ask' && media.askPending()) return;   // 还等着使用者回话

    lastAccompany = Date.now();
    // 看画面最贵，只在内存还有余量时才做
    const out = await media.accompany({ withLook: st.ram.pct < Math.min(70, st.ram.limit - 8) });
    if (!out?.ok) return;
    const note = media.note(out);
    if (note) clog(`陪伴：${note.slice(0, 120)}`);

    // 跟到东西之后，按概率真的开口说一句（只在主动说话的时段里，且内存仍宽裕）
    const c = media.cfg();
    if (Math.random() < Number(c.commentChance ?? 0.5) && !media.ramGate().over) {
      try {
        const llm = await import('./llm.mjs');
        const line = await llm.chat([
          { role: 'system', content: '你是住在这台电脑里的智能体。使用者在看/听东西，你跟着看了一眼。说一句简短的、自然的感想或提问，不超过 30 字，不要复述标题，不要客套。' },
          { role: 'user', content: note },
        ], { role: 'fast', maxTokens: 120, temperature: 0.9 });
        const txt = String(line || '').trim();
        if (txt) {
          const idx = await import('../plugins/index.mjs');
          // 2026-11-07：这句话不经过对话人格，以前 Soul 查不到只能否认。
          // 带上来源标记，由 shell.talk → pet.say 写进统一发言台账。
          await idx.call('shell', 'talk', { text: txt, force: 'shell', source: 'cruise.companion' });
          clog(`陪同时说了句 [cruise.companion]：${txt.slice(0, 40)}`);
        }
      } catch { /* 说不上去就算了 */ }
    }
  } catch (e) {
    clog(`陪伴模式出错：${e.message}`);
  }
}

// ---------- 被踢下线后的自动恢复（2026-10-30 加） ----------
//
// 背景（真踩过）：QQ 服务端会作废小号的登录态（KickedOffLine「你的账号当前登录已失效」）。
// 掉线后 NapCat 的 Worker 自重启会失败（"重启功能未初始化"），于是 6099/3000 全灭；
// 而 QQ 客户端自己会重启一次（命令行是 --relaunch），这个 QQ 没带 NapCat。
// 巡航以前只看「QQ 在不在跑」，于是判成「使用者自己开的普通 QQ」→ 既不注入也不接管，
// 她就一直哑着，直到使用者手动按 6（2026-10-30 13:34 那次就是死在这个状态里）。
//
// 现在按「证据」分级自愈，从轻到重：
//   一、NapCat WebUI(6099) 还活着 → 免扫码快速重登录（不碰 QQ，最安全）
//   二、QQ 主进程是「掉线之后才起来的」（启动时刻 > 掉线时刻）→ 它是掉线后自己重启的，
//       不是使用者手动开的 → 可以安全接管（结束它 → 用 NapCat 重新拉起）
//   三、判不出来 → 保持现状，通知使用者，绝不擅自动 QQ
// 三道闸：同一次掉线只处理一次；失败两次冷却 6 小时；结束 QQ 仍需 Gate\ALLOW_QQ_RESTART 授权。

/** QQ 主进程明细（含启动时刻、是否 relaunch、窗口标题）；取不到就返回空数组 */
function qqProcDetail() {
  if (!fs.existsSync(QQ_PROCS_PS)) return [];
  try {
    const out = execSync(
      `powershell -NoProfile -ExecutionPolicy Bypass -File "${QQ_PROCS_PS}" -Detail`,
      { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return String(out).split('\n').filter(Boolean).map((l) => {
      // ⚠️ PowerShell 输出是 CRLF，不去掉 \r 的话 kind 会变成 "relaunch\r"，
      //    字符串比对必然失手（踩过：判据永远不成立，自愈形同虚设）。
      const [pid, startMs, kind, title] = l.replace(/\r/g, '').split('\t');
      return { pid: Number(pid) || 0, startMs: Number(startMs) || 0, kind: (kind || 'main').trim(), title: String(title || '').trim() };
    });
  } catch { return []; }
}

/**
 * 从 QQ 进程里挑出「可能是她的（AI 小号）」。纯函数，方便单测 —— 绝不含糊地乱杀：
 *   · 窗口标题里出现小号昵称/QQ 号（最直接，2026-11-01 加）→ 是她的；
 *   · --relaunch 残留且启动于「掉线/最后连接」前 2 分钟内 → QQ 客户端掉线后自己重启的；
 *   · 其余（使用者手动开的大号）→ 不动。
 * @param {Array<{pid,startMs,kind,title}>} procs
 * @param {{offAt?:number, lastOkAt?:number, selfName?:string, selfId?:string}} ctx
 */
export function pickMyQQProcs(procs, { offAt = 0, lastOkAt = 0, selfName = '', selfId = '' } = {}) {
  const ref = Math.max(Number(offAt) || 0, Number(lastOkAt) || 0);
  return (Array.isArray(procs) ? procs : []).filter((p) => {
    if (!p || !p.pid) return false;
    const title = String(p.title || '');
    if (title && ((selfName && title.includes(selfName)) || (selfId && title.includes(selfId)))) return true;
    if (p.kind === 'relaunch' && p.startMs && ref && p.startMs > ref - 120000) return true;
    return false;
  });
}

/** 这些 QQ 是不是「掉线之后才起来的」（= 掉线后 QQ 客户端自己重启的，不是使用者开的） */
function qqStartedAfterKick(kickAt) {
  return qqProcDetail().filter((p) => p.startMs && p.startMs > kickAt + 1500);
}

/**
 * 上一次真正连上 OneBot 的时刻。
 * 优先用内存里的值，内存没有就读落盘的那份（Soul 重启后也还在）。
 */
function lastConnectedAt() {
  const inMem = Number(qqbot.status().lastConnectedAt || 0);
  if (inMem) return inMem;
  try {
    const f = path.join(ROOT, 'Tools', '.qq-last-connected');
    return Number(fs.readFileSync(f, 'utf8').trim()) || 0;
  } catch { return 0; }
}

/**
 * 清理「多余的小号 QQ 实例」（2026-11-01，多实例互踢的真凶之一）。
 *
 * 为什么会多：掉线后自愈/注入每失败一次就可能多拉起一个 QQ（登录页窗口）；
 * 同一个 QQ 号多开时，腾讯会让它们**互相顶下线** —— 表现就是「刚登上又失效、老要重新登录」。
 * 这里收口成「只留一个」：保留 6099 属主（被注入 NapCat、正在收发的那个），
 * 其余「没有窗口标题（隐藏的登录页）或 --relaunch 残留」的 QQ 精确结束。
 * 只动「看起来是她的」那些：使用者自己开的 QQ 有标题（昵称），不会被误杀。
 */
export function cleanupExtraQQ({ forceSingle = false } = {}) {
  if (!fs.existsSync(QQ_RESTART_OK)) return 0;
  const procs = qqProcDetail();
  if (!procs.length) return 0;
  const napPid = pidOwningPort(6099);
  const mine = procs.filter((p) => p.pid !== napPid && (!String(p.title || '').trim() || p.kind === 'relaunch'));
  if (procs.length > 1 || forceSingle) {
    clog(`QQ 实例检查：主进程 ${procs.length} 个（6099 属主 pid=${napPid || '无'}），可清理 ${mine.length} 个`);
  }
  if (!mine.length) return 0;
  if (procs.length === 1 && !forceSingle) return 0;
  const g = gate.check(`${SCOPE}:cleanup-extra-qq taskkill`, { level: 'danger' });
  if (!g.ok) { clog(`清理多余 QQ 被闸门拦下：${g.reason || g.level}`); return 0; }
  let n = 0;
  for (const p of mine) {
    try {
      execSync(`taskkill /PID ${p.pid} /F /T`, { windowsHide: true, timeout: 15000, stdio: 'ignore' });
      n += 1;
      clog(`清理多余的 QQ 实例（pid ${p.pid}${p.title ? `，${String(p.title).slice(0, 16)}` : '，无窗口标题'}）`);
    } catch (e) {
      clog(`结束多余 QQ（pid ${p.pid}）失败：${String(e.message).slice(0, 100)}`);
    }
  }
  if (n) { qqMainCache = { at: 0, n: -1 }; }   // 清缓存，紧接着的计数才是真实的
  return n;
}

/**
 * 被踢下线 → 自动恢复（2026-11-01 改成「短周期重试 + 标题证据 + 没 QQ 就直接拉起」）。
 *
 * 判据不能只靠「收到掉线通知」那一下：Soul 自己重启后就记不住那次事件了
 * （事件是 NapCat 推的一次性通知，NapCat 死了就不会再推）。所以改成看**状态证据**：
 *   · 有明确的掉线通知，或
 *   · 现在活着的 QQ 进程是「她的」（窗口标题含小号昵称/QQ 号，或 --relaunch 且启动于掉线前后）
 *     → 说明：她掉线了，QQ 自己重启了一个没带 NapCat 的，这是「她的」QQ。
 *
 * 2026-11-01 实测反馈「QQ 老是要重新登录」，三个真问题一起修：
 *   ① 失败两次歇 6 小时 → 现在最多试 4 次、间隔 90 秒，试满才歇 30 分钟；
 *   ② 掉线后 QQ 整个没了（客户端崩溃）也被当成「判不出来」→ 现在没有 QQ 就直接拉起（没有可误杀的对象）；
 *   ③ 只认 --relaunch + 启动时刻 → 现在加「窗口标题含小号昵称」这条最直接的证据。
 */
async function maybeRecoverKicked() {
  const st = qqbot.status();
  const off = st.offline;
  const lastOk = lastConnectedAt();
  const procs = qqProcDetail();
  const mine = pickMyQQProcs(procs, {
    offAt: off?.at || 0, lastOkAt: lastOk,
    selfName: st.selfName || '', selfId: st.self || '',
  });
  const kicked = !!(off && off.at && KICK_RE.test(`${off.tag || ''} ${off.message || ''}`));
  // 服务端作废登录态（异地登录/被挤下线/登录已失效）：这种多端冲突免扫码也救不回来，
  // 走「交二维码 + 长冷却」的温和路线，别再 kill+relaunch 反复弹 QQ 登录框。
  const serverInvalidated = !!(off && SERVER_INVALIDATED_RE.test(`${off.tag || ''} ${off.message || ''}`));
  if (!kicked && !mine.length) return false;   // 没证据 → 不碰

  if (off?.at === lastKickHandledAt && !mine.length) return false;  // 同一次掉线只处理一遍
  if (Date.now() < kickRecoverUntil) return false;                  // 长冷却中（试满 4 次）
  if (Date.now() < kickRecoverNextAt) return false;                 // 两次尝试之间至少 90 秒
  if (off?.at && Date.now() - off.at < KICK_WAIT_MS) return false;  // 刚掉线，先给 QQ 自己一分钟

  if (await portOpen(3000)) {                     // 已经自己接上了
    lastKickHandledAt = off?.at || 0;
    kickRecoverAttempts = 0;
    kickRecoverNextAt = 0;
    kickRecoverUntil = 0;
    return true;
  }
  // 刚拉起过 QQ（注入/自愈都算）→ 给它时间自己登录，别把刚拉起的当成「掉线残留」再杀一遍
  if (lastInject && Date.now() - lastInject < 3 * 60 * 1000) {
    clog('QQ 刚被拉起过，先等它自己登录（不重复折腾）');
    return true;
  }

  lastKickHandledAt = off?.at || 0;
  kickRecoverAttempts += 1;
  kickRecoverNextAt = Date.now() + KICK_RETRY_MS;
  const attemptNo = kickRecoverAttempts;
  const fail = (why) => {
    if (why) clog(why);
    if (kickRecoverAttempts >= KICK_MAX_ATTEMPTS) {
      kickRecoverUntil = Date.now() + KICK_LONG_COOLDOWN_MS;
      kickRecoverAttempts = 0;
      clog(`连续 ${KICK_MAX_ATTEMPTS} 次自动恢复没成功 → 歇 ${KICK_LONG_COOLDOWN_MS / 60000} 分钟；这期间可以按 Soul.cmd → 6 手动登录`);
    }
  };
  const ok = () => { kickRecoverAttempts = 0; kickRecoverNextAt = 0; kickRecoverUntil = 0; };

  const reason = off?.message || off?.tag || 'NapCat 消失';
  clog(`QQ/NapCat 掉线（${reason}）→ 开始自动恢复（第 ${attemptNo}/${KICK_MAX_ATTEMPTS} 次）`);
  const auto = autoLoginAccount() || String(qqbot.cfg().self || '');

  // 阶梯一：NapCat 还活着 → 免扫码快速重登录（不动 QQ，最安全）
  // 2026-11-08：服务端已经把登录态作废时，本机那份 ticket 也是废的，
  // 再 SetQuickLogin 只会跟服务端互顶、把「掉了又登、登了又掉」接成循环。
  // 旧代码在这里无条件先跑一次快速登录，跟下面第 900 行的注释自相矛盾；现在按证据跳过。
  if (!serverInvalidated && await portOpen(6099, 1200)) {
    try {
      const r = await nc.ensureLogin(auto, 'kick-recovery');
      if (r.ok) {
        clog(`已自动快速重登录（${r.how === 'quick' ? '本机登录态免扫码' : r.how}）→ 等 OneBot 起来`);
        ok();
        return true;
      }
      clog(`快速重登录没成功（${r.how}）：${r.message || ''}`);
    } catch (e) { clog(`快速重登录出错：${e.message}`); }
  }

  // 服务端作废登录态（异地登录/登录失效）→ 免扫码快速登录多半也被风控拦下，
  // kill+relaunch 只会反复弹 QQ 登录框、跟手机上的登录打架。这里把二维码交出来让使用者扫一次、
  // 长冷却，别再反复拉起 QQ（这正是「老是弹登录失效/异地登录」的直接来源）。
  // 只在 6099 可达（登录页已经在）时才走这条：6099 没起来说明 NapCat 没了，还得靠下面的阶梯二拉起。
  if (serverInvalidated && await portOpen(6099, 1200)) {
    try {
      const qr = await nc.guardedRefreshQRCode('kick-recovery').catch(() => null);
      const st2 = await nc.loginStatus().catch(() => ({}));
      const url = qr?.data?.qrcodeurl || st2?.qrcodeurl || '';
      if (url) writeLoginQR(url, auto, '登录态被服务端作废，需要扫一次码重建；并在别的设备上退出该号的登录');
    } catch { /* ignore */ }
    kickRecoverUntil = Date.now() + KICK_LONG_COOLDOWN_MS;
    kickRecoverAttempts = 0;
    kickRecoverNextAt = 0;
    clog(`登录态被服务端作废（${off?.message || off?.tag || '异地登录/登录失效'}）→ 交二维码 + 长冷却，不再反复拉起 QQ`);
    return false;
  }

  // 2026-11-07：服务端把登录态作废时，本机快速登录用的是同一份被作废的 ticket，
  // 反复 kill+relaunch 登不上，只会多弹一次窗口、多一次握手，并继续和别的设备互顶
  // —— 这正是「登录老是失效 / NapCat 一直在拉 QQ」的循环。
  // 允许「一次」注入把 NapCat 和登录页弄起来（否则连二维码都出不来），
  // 之后交二维码 + 长冷却，等使用者扫一次码重建、并确认其它设备已退出该号。
  if (serverInvalidated && kickRecoverAttempts > 1) {
    kickRecoverUntil = Date.now() + KICK_LONG_COOLDOWN_MS;
    kickRecoverAttempts = 0;
    kickRecoverNextAt = 0;
    clog('登录态被服务端作废，已尝试重启过一次 → 不再反复结束/拉起 QQ；'
      + '请扫 Logs/qq-login-qr.html 重建登录态，并确认别的设备已退出该号');
    return false;
  }

  // 阶梯二 a：QQ 整个没了（客户端崩溃/被系统结束）→ 没有可误杀的对象，直接拉起
  if (!procs.length) {
    if (!fs.existsSync(QQ_RESTART_OK)) {
      notice(30 * 60 * 1000, 'QQ 掉线后整个没了。自动拉起需要授权：放一个 Gate\\ALLOW_QQ_RESTART 文件，或手动按 Soul.cmd → 6。');
      fail('');
      return false;
    }
    const g = gate.check(`${SCOPE}:recover-kick inject napimain`, { level: 'danger' });
    if (!g.ok) { notice(10 * 60 * 1000, `想自动拉起 QQ 但被安全门拦下：${g.reason}`); fail(''); return false; }
    if (inject({ force: true })) {
      clog('QQ 已经不在了 → 直接重新拉起（带免扫码登录）');
      return true;
    }
    fail('拉起 QQ 失败（napimain 没起来）');
    return false;
  }

  // 阶梯二 b：QQ 在跑，且能确认是她的（标题含昵称 / relaunch 残留）→ 结束它，用 NapCat 重新拉起
  if (mine.length) {
    if (!fs.existsSync(QQ_RESTART_OK)) {
      notice(30 * 60 * 1000, 'QQ 掉线后自己重启了（没带 NapCat）。要自动接管得结束这个 QQ 再用 NapCat 拉起 —— '
        + '放一个 Gate\\ALLOW_QQ_RESTART 文件授权，或手动按 Soul.cmd → 6。');
      fail('');
      return false;
    }
    const g = gate.check(`${SCOPE}:recover-kick taskkill 掉线后自启的 QQ`, { level: 'danger' });
    if (!g.ok) { notice(10 * 60 * 1000, `想自动接管但被安全门拦下：${g.reason}`); fail(''); return false; }
    // ⚠️ 只精确结束「能确认是她」的那几个进程，不用 taskkill /IM QQ.exe 全杀 ——
    //    使用者自己开的另一个 QQ 实例不受影响。
    try {
      for (const p of mine) {
        if (!p.pid) continue;
        execSync(`taskkill /PID ${p.pid} /F /T`, { windowsHide: true, timeout: 15000, stdio: 'ignore' });
        clog(`已结束掉线后自启的 QQ 进程（pid ${p.pid}${p.title ? `，${String(p.title).slice(0, 20)}` : ''}）`);
      }
      clog('正在用 NapCat 重新拉起（自动接管）');
      await sleep(5000);
      inject({ force: true });
      return true;
    } catch (e) {
      fail(`结束掉线后自启的 QQ 失败：${e.message}`);
      return false;
    }
  }

  // 阶梯三：认不出是她的 QQ（不敢乱杀）→ 不动，继续短周期重试，同时请使用者手动
  notice(20 * 60 * 1000, 'QQ/NapCat 掉线，但当前 QQ 认不出是不是 AI 小号（不敢乱杀）→ 可按 Soul.cmd → 6 手动接管；我会每 90 秒再试。');
  fail('');
  return false;
}

/** 联网前提下的接管流程。三道闸都在这里。 */
async function takeover(actNow) {  if (fs.existsSync(QQ_PAUSE_FILE)) {
    notice(30 * 60 * 1000, 'Gate/QQPAUSE 存在 → 已按需求暂停接管 QQ（删掉该文件即恢复）');
    return;
  }
  if (!BRIDGE_DIR || !NAPCAT_DIR) {
    notice(30 * 60 * 1000, '没有找到 QQ 桥接目录 → 跳过 QQ 接管，只保活本地服务');
    return;
  }

  // 闸一：3000 通 = 已经接管成功，一切正常
  if (await portOpen(3000)) {
    port3000Misses = 0;
    hotFails = 0;
    injectCount = 0;
    breakUntil = 0;
    needScanNextAt = 0;   // 已真正接管：退出等扫码状态
    if (!bridgeConnected()) await startBridge();
    // 已连上时顺手清掉多余实例（同一小号多开会互相顶下线；10 分钟最多清一次，
    // 6099 属主——正在收发的那个——不会被碰，使用者自己开的 QQ 有标题也不会被碰）
    if (Date.now() - lastExtraCleanup > 10 * 60 * 1000) {
      lastExtraCleanup = Date.now();
      cleanupExtraQQ();
    }
    return;
  }

  // 闸二：6099 通但 3000 不通 = NapCat 注入成功，是 QQ 停在登录页。
  //       这种情况再注入一百次也没用，只会弹出更多登录框 —— 一个字都不许再动。
  //       但要试着在线把它登录上去：拿到 WebUI 控制权后先试免扫码快速登录，
  //       实在没有登录态就把二维码交出来让使用者扫一次（扫一次，以后都自动）。
  if (await portOpen(6099, 1200)) {
    // 连续确认：只看一次 3000 不通就重登，是「阶段性掉线」的放大器。
    // 期间不碰登录 API，也不给使用者发通知，只写一条限频日志。
    port3000Misses += 1;
    if (port3000Misses < PORT3000_MISSES_TO_LOGIN) {
      if (Date.now() - lastPort3000MissLog > 2 * 60 * 1000) {
        lastPort3000MissLog = Date.now();
        clog(`OneBot 3000 暂时没通（连续第 ${port3000Misses}/${PORT3000_MISSES_TO_LOGIN} 轮）`
          + ' → 只观察，先不重新登录（避免把在线会话顶掉）');
      }
      return;
    }
    // NapCat 在，只是 QQ 没登到小号。未登录时 OneBot(3000/3001) 根本没开，
    // 每 30 秒 startBridge() 只会连空端口 + 刷一条「已接管」的假日志。降到 5 分钟一次；
    // 真正登上的那一刻闸一(3000 通)会立刻把收发接上，不会漏消息。
    const scanRefreshDue = needScanNextAt > 0 && Date.now() >= needScanNextAt;
    if (Date.now() - lastBridgeTry >= 5 * 60 * 1000) {
      lastBridgeTry = Date.now();
      await startBridge();
    }
    // need-scan 期间用「二维码是否到期」放行刷新，绕过 5 分钟的常规登录节流。
    // 旧代码把 lastLoginTry 写成未来时间，导致实际冷却 3+5=8 分钟，码永远过期。
    if (Date.now() - lastLoginTry < LOGIN_TRY_MS && !scanRefreshDue) {
      notice(20 * 60 * 1000, 'NapCat 已注入，QQ 停在登录页 → 等使用者扫码（二维码约每 100 秒自动刷新，不会反复拉起 QQ）');
      return;
    }
    lastLoginTry = Date.now();
    if (!autoReloginEnabled()) {
      // 关掉自动重登：停在登录页时不主动登录，只通知使用者手动处理
      clog('QQ 停在登录页，但自动重登已关闭 → 不主动登录，等使用者按 Soul.cmd → 6 或扫码');
      notice(30 * 60 * 1000, 'QQ 停在登录页：自动重登已关闭（qq.autoRelogin=false）→ 请按 Soul.cmd → 6 登录，或扫 NapCat 登录页二维码');
      return;
    }
    try {
      const auto = autoLoginAccount();
      const r = await nc.ensureLogin(auto, 'takeover');
      if (r.ok) {
        needScanNextAt = 0;   // 已登录：退出等扫码状态，恢复正常节流
        clog(`已登录 ${r.uin || auto}（${r.how === 'quick' ? '本机登录态免扫码' : '已在线'}）→ 等待 OneBot 起来`);
        return;
      }
      if (r.how === 'wrong-account') {
        notice(20 * 60 * 1000, `${r.message} 切换登录后 AI 会自动接管（不会再反复拉起 QQ）`);
        return;
      }
      // 2026-11-01：快速登录失败（要扫码）→ 先别急着让使用者扫。
      // 6099 还在 = 被注入 NapCat 的那个 QQ 还活着（登录页）；它的 pid 就是 6099 的属主，
      // 结束它、用 NapCat 重新拉起，新 QQ 会再走一次快速登录。实测这比「等使用者扫码」成功率高得多
      // （以前凌晨好几次卡在登录页，使用者早上才看到二维码）。
      // 2026-11-02：但若是「异地登录/登录已失效」这类服务端作废登录态，kill+relaunch 只是
      // 反复弹登录框、跟别的设备打架 —— 这种情况跳过重启、直接交二维码（走下面的 r.qrcode 分支）。
      // 2026-11-03（根治）：
      //   · need-scan = 本机没有小号的登录态（GetQuickLoginListNew 为空）。kill+relaunch
      //     一万次也变不出登录态，只会每 30 秒弹一次登录框、把二维码刷掉 —— 这正是使用者看到的
      //     「QQ 一直掉线、NapCat 拉不起来」。改成：交二维码 + 长冷却，等使用者扫一次重建登录态。
      //   · quick-failed = 本机有登录态但没登上 → 允许重启 QQ 再走一次快速登录，
      //     但不再把 lastLoginTry 清零 —— 否则每 30 秒 kill 一次 QQ（连环杀，是掉线的直接来源）。
      const offTxt = `${qqbot.status().offline?.tag || ''} ${qqbot.status().offline?.message || ''}`;
      const serverInvalidated = SERVER_INVALIDATED_RE.test(offTxt);
      if (r.how === 'need-scan') {
        // qrcode 偶尔会因为 RefreshQRcode 抖动而为空 —— 拿 CheckLoginStatus 里的再兜一层，
        // 否则使用者手里的码会一直停在几小时前那张（实测 Gate/qq-login-qr.txt 卡在 11:36）。
        let qrUrl = r.qrcode;
        if (!qrUrl) {
          const st = await nc.loginStatus().catch(() => ({}));
          qrUrl = st.qrcodeurl || '';
        }
        if (qrUrl) writeLoginQR(qrUrl, auto, '本机没有小号的登录态，需要扫一次码重建');
        // 绝对时间节流：100 秒后重新取一张新码（二维码约 2 分钟过期），HTML 每 90 秒自动重载。
        // 别再把 lastLoginTry 设成未来时间 —— 那会让实际冷却变成 8 分钟，码永远过期。
        needScanNextAt = Date.now() + NEED_SCAN_REFRESH_MS;
        notice(10 * 60 * 1000, `本机没有小号 ${auto} 的登录态 → 可扫二维码已写到 Logs/qq-login-qr.html`
          + '（每 90 秒自动刷新），或开 NapCat WebUI http://127.0.0.1:6099/webui?token=' + nc.WEBUI_SECRET
          + ' 扫一次；扫完以后开机自动登录');
        return;
      }
      if ((r.how === 'quick-failed' || r.qrcode) && !serverInvalidated) {
        const napPid = pidOwningPort(6099);
        const myProcs = pickMyQQProcs(qqProcDetail(), {
          offAt: qqbot.status().offline?.at || 0, lastOkAt: lastConnectedAt(),
          selfName: qqbot.status().selfName || '', selfId: qqbot.status().self || '',
        });
        const killPid = napPid || (myProcs[0]?.pid || 0);
        if (killPid && fs.existsSync(QQ_RESTART_OK) && authorized()) {
          const g = gate.check(`${SCOPE}:restart-qq-for-login`, { level: 'danger' });
          if (g.ok) {
            try {
              execSync(`taskkill /PID ${killPid} /F /T`, { windowsHide: true, timeout: 15000, stdio: 'ignore' });
              clog(`快速登录失败 → 结束登录页的小号 QQ（pid ${killPid}）→ 用 NapCat 重新拉起再登录`);
              await sleep(4000);
              if (inject({ force: true })) {
                // 不再把 lastLoginTry 清零：保持 LOGIN_TRY_MS 节流，新 QQ 起来后下一轮再试 ensureLogin。
                // 清零会让 cruise 每 30 秒 kill 一次 QQ（连环杀 = 使用者看到的「QQ 一直掉线」）。
                clog('已重启小号 QQ 再走一次快速登录（免扫码链路），不再等使用者扫码');
                return;
              }
            } catch (e) { clog(`重启小号 QQ 失败：${e.message}`); }
          }
        }
      }
      if (r.qrcode) {
        writeLoginQR(r.qrcode, auto, r.message || '');
        notice(10 * 60 * 1000, `QQ 停在登录页：${r.message} → 二维码已存到 Gate/qq-login-qr.txt，扫一次即可（以后自动登录）`);
        return;
      }
      notice(20 * 60 * 1000, `QQ 停在登录页，自动登录失败：${r.message || '未知原因'}（不会再反复拉起 QQ）`);
    } catch (e) {
      notice(20 * 60 * 1000, `登录尝试出错：${e.message}`);
    }
    return;
  }

  // 闸三：熔断期。连续热注入都没接上，说明不是「没注入」而是「QQ 没登录」。
  if (Date.now() < breakUntil) {
    qqBubble(`QQ 注入熔断中（到 ${new Date(breakUntil).toLocaleString('zh-CN')}）：`
      + '连续多次没接上，判定为 AI 小号未登录。登录 QQ 后会自动恢复；想立刻重试就按 Soul.cmd → 6 手动登录，或扫 NapCat 登录页二维码');
    return;
  }
  // 闸 2.5：上次真的注入过、给足了时间（5 分钟）3000/6099 都没起来 → 那次注入算失败。
  // 连续 INJECT_MAX_TRIES 次失败就熔断 INJECT_BREAK_MS，不再无限期每 10 分钟拉一次 QQ。
  // （以前 INJECT_MAX_TRIES / INJECT_BREAK_MS / breakUntil 只是声明了，谁都不给它们赋值，闸三永远走不到。）
  if (lastInject && Date.now() - lastInject > 5 * 60 * 1000) {
    const mins = Math.round((Date.now() - lastInject) / 60000);
    lastInject = 0;                        // 这次结果已记账，别让下一轮重复记
    // 开机缓冲期内不记失败：此时网络刚通、QQ 服务器还在握手，quickLogin 失败
    // 是「没连上」不是「没登录」。缓冲期结束后再开始记账，避免一开机就误熔断 6 小时。
    if (inBootGrace()) {
      clog(`开机缓冲期内（${mins} 分钟）注入还没接管，不记失败——等 QQ 服务器握手完成`);
    } else {
      hotFails += 1;
      if (hotFails >= INJECT_MAX_TRIES) {
        hotFails = 0;
        breakUntil = Date.now() + INJECT_BREAK_MS;
        clog(`连续 ${INJECT_MAX_TRIES} 次注入都没接上（上次距今 ${mins} 分钟）→ 判定小号未登录，QQ 注入熔断 ${INJECT_BREAK_MS / 3600000} 小时（登录后自动恢复）`);
      } else {
        clog(`上次注入 ${mins} 分钟后仍未接管 → 记一次失败（${hotFails}/${INJECT_MAX_TRIES}）`);
      }
    }
  }
  if (!authorized()) {
    notice(10 * 60 * 1000, '想接管 QQ 但还没有人工授权 → 只保活本地服务。运行 授权.cmd 一次性放开');
    return;
  }
  if (!actNow && Date.now() - lastInject < INJECT_COOLDOWN_MS) {
    clog(`注入冷却中（距上次 ${Math.round((Date.now() - lastInject) / 1000)} 秒 < 10 分钟）→ 本轮不拉 QQ`);
    return;
  }

  lastInject = Date.now();
  injectCount += 1;
  clog(`接管检查：QQ 没在跑 → 带 NapCat 拉起（第 ${injectCount} 次）`);

  // ── QQ 在跑但没带 NapCat：不要热注入 ────────────────────────────
  // 热注入 = 再拉一个 napimain，等于多开一个 QQ 窗口（这就是「隔一会儿弹一下」的元凶），
  // 而且它必然失败：NapCat 会报「当前账号已登录，无法重复登录」然后自己退出，
  // 窗口白弹一次，NapCat 还是没起来（踩过，日志里写得很清楚）。
  // 唯一可行的路是「关掉 QQ 再用 NapCat 重新拉起」，那会打断使用者 —— 所以交给使用者
  // 自己在 Soul.cmd → 6 登录 QQ 小号 里触发，巡航绝不擅自动手。
  if (qqRunning({ lazy: true })) {
    // 掉线后 QQ 客户端会自己重启一个（--relaunch，没带 NapCat）——那种情况由
    // maybeRecoverKicked() 接管（它有「启动时刻 > 掉线时刻」的证据），别在这儿干等使用者。
    const off = qqbot.status().offline;
    const postKick = off?.at ? qqStartedAfterKick(off.at).length : 0;
    if (postKick) {
      notice(20 * 60 * 1000, 'QQ 掉线后自己重启了（没带 NapCat）→ 自动接管流程正在处理，'
        + '若一直不恢复再手动按 Soul.cmd → 6');
      return;
    }
    notice(30 * 60 * 1000, 'QQ 正在以普通方式运行（没带 NapCat）。要接管就得重启一次 QQ：'
      + 'Soul.cmd → 6 登录 QQ 小号（关掉现在的 QQ，用 AI 小号重新拉起，之后开机自动登录）。'
      + '巡航不会自己重启 QQ，也不会再拉登录框。');
    return;
  }
  inject();
}

/**
 * 待验证区的闭环（可优化项 5）。
 *
 * 这里以前调的是 belief.revalidate() —— 那个版本只重新打个分，
 * 从来不把条目移出待验证区，于是知识进去就永久躺着，每 45 分钟被拎出来重演一遍，
 * 待验证区只增不减。现在改用 reviewShelf()：毕业/移出一并处理，三验不过的丢掉。
 */
let lastRevalidate = 0;
async function maybeRevalidate() {
  if (Date.now() - lastRevalidate < 45 * 60 * 1000) return;
  lastRevalidate = Date.now();
  try {
    const belief = await import('./belief.mjs');
    const rows = belief.shelf(200);
    if (!rows.length) return;
    const r = await belief.reviewShelf({ max: 3 });
    if (r && r.checked) {
      clog(`待验证区复审：审 ${r.checked} 条（毕业 ${r.promoted}，丢弃 ${r.dropped}，留观 ${r.kept}），还剩 ${r.remaining} 条`);
    }
  } catch (e) {
    clog(`待验证区复审出错：${e.message}`);
  }
}

/**
 * 捉窗狗：把 Soul 这条链上冒出来的控制台窗口收掉。
 * 只读窗口状态 + 发一个 ShowWindowAsync，开销可以忽略；失败了也只是记一笔，不打断巡航。
 */
function hideConsoles(force = false) {
  if (!fs.existsSync(HIDE_CONSOLE_PS)) return;
  if (!force && Date.now() - lastHideConsole < HIDE_CONSOLE_MS) return;
  lastHideConsole = Date.now();
  execFile(PS(),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', HIDE_CONSOLE_PS, '-Quiet'],
    { timeout: 20000, windowsHide: true, stdio: 'ignore' },
    () => { /* 藏不掉也不影响任何功能 */ });
}

// 常驻捉窗狗（2026-10-30 v2）：只启动一次，后台每 0.8s 藏一次；
// 以前每个 tick（30s）都新开一个 PowerShell 去扫，某些机器上反而会「隔一会闪一下 cmd」。
// 注意：不能直接 spawn(powershell, ['-File', ...]) 再 detached —— 实测 detached 时
// PowerShell -File 会立刻退出（脚本根本没跑）。改用 Start-Process 让 watcher 独立于
// 这个临时 PowerShell，才能常驻。
const HIDE_PID = path.join(ROOT, 'Logs', 'hide-console.pid');
let hideWatcherPid = 0;
let hideWatcherNextTry = 0;
function hideWatcherAlive() {
  try {
    const pid = Number(fs.readFileSync(HIDE_PID, 'utf8').trim());
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  } catch { return false; }
}
function ensureHideWatcher(force = false) {
  if (!force && hideWatcherPid) return;
  if (!force && Date.now() < hideWatcherNextTry) return;   // 失败后 5 分钟内不反复拉
  if (!fs.existsSync(HIDE_CONSOLE_PS)) return;
  if (!force && hideWatcherAlive()) { hideWatcherPid = -1; return; }   // 上一轮服务的 watcher 还活着
  try {
    const psExe = PS();
    const argLine = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${HIDE_CONSOLE_PS}" -Watch`;
    const cmd = `Start-Process -FilePath "${psExe}" -ArgumentList '${argLine.replace(/'/g, "''")}' -WindowStyle Hidden`;
    execFile(psExe, ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { timeout: 20000, windowsHide: true, stdio: 'ignore' }, () => { /* 起没起来由 pid 文件判定 */ });
    hideWatcherPid = -1;
    hideWatcherNextTry = Date.now() + 300000;
    setTimeout(() => {
      if (hideWatcherAlive()) clog('捉窗狗常驻已就绪（后台隐藏控制台窗口）');
      else { hideWatcherPid = 0; clog('捉窗狗没起来（不影响主功能，5 分钟后会再试一次）'); }
    }, 2500).unref?.();
  } catch (e) { clog(`捉窗狗启动失败：${e.message}`); hideWatcherNextTry = Date.now() + 300000; }
}

/**
 * 游戏模式 → 完全关闭 Soul 前的收尾。
 * 关键：QQ 收发（qqbot）跟 Soul 是同一个进程，Soul 退出 = QQ 断联。以前恢复只能等
 * 5 分钟一次的计划任务，而它的 is-gaming 守卫可能因「全屏/内存残留」一直判还在玩，
 * 于是 Soul 永远回不来。现在退出前先安置独立守护，由它盯到游戏结束立刻拉起。
 */
/**
 * 2026-11-08：只有「真像游戏」才允许把 Soul 整个关掉。
 *
 * QQ 收发（engine/qqbot.mjs）跑在 Soul 进程内部 —— Soul 一 process.exit(0)，QQ 必然断联
 * （Tools/soul-resume.mjs 的文件头注释就是这么写的）。11-08 把游戏判据改成
 * 「内存 ≥ 门槛 + 有全屏应用」之后，Windows 照片(Photos)全屏看图、浏览器全屏看视频，
 * 在这台常态 88%~99% 内存的机器上都会被判成游戏：连续两轮就退出，恢复守护 16 秒拉起，
 * 内存更高又立刻判游戏……实测 14:07–14:26 连着 6 轮、每轮约 2 分 22 秒。
 * 这就是使用者说的「QQ 阶段性断联」。
 *
 * 这里只把「process.exit」这一下看紧：轻量让路（降优先级 / 让显存 / 不主动说话）
 * 完全沿用使用者调好的判据，一点不动；也不改 shutdownOnGaming 的默认值。
 */
let lastGamingExitDecision = { allow: false, why: '（本轮还没判过）' };
function gamingExitDecision() {
  const power = soul()?.power || {};
  const decide = (allow, why) => {
    lastGamingExitDecision = { allow, why, at: Date.now() };
    return lastGamingExitDecision;
  };
  // 留一个回退开关：使用者想恢复旧行为，把这一项设 false 即可
  if (power.gamingExitRequiresGameLike === false) {
    return decide(true, '配置 gamingExitRequiresGameLike=false（沿用旧行为）');
  }
  const gl = throttle.gameLike();
  if (!gl.yes) return decide(false, gl.why);
  // 恢复守护刚把 Soul 拉回来：给一段稳定期，别一上来又判游戏再退（乒乓）
  const guardMin = Math.max(0, Number(power.gamingResumeGuardMinutes ?? 10));
  if (process.env.SOUL_RESUME === '1' && Date.now() - startedAtMs < guardMin * 60_000) {
    return decide(false, `恢复后 ${guardMin} 分钟稳定期内不再退出（防乒乓）`);
  }
  return decide(true, gl.why);
}
let lastGamingHoldLog = 0;

function exitForGaming(reason) {
  try {
    fs.mkdirSync(GATE_DIR, { recursive: true });
    fs.writeFileSync(GAMING_EXIT_FILE,
      JSON.stringify({ at: Date.now(), pid: process.pid, reason }), 'utf8');
  } catch { /* 标记写不了还有守护自己的启动时间兜底 */ }
  try {
    const c = spawn(NODE_BIN, [RESUME_SCRIPT], {
      cwd: ROOT, detached: true, windowsHide: true, stdio: 'ignore',
    });
    c.unref?.();
    clog(`已安置恢复守护（pid ${c.pid}）：游戏一结束立即拉起 Soul 并重连 QQ，不再等计划任务`);
  } catch (e) {
    clog(`恢复守护启动失败：${e.message}（计划任务仍会兜底）`);
  }
  clog('游戏模式 + power.shutdownOnGaming → 完全关闭 Soul（进程退出）；恢复由独立守护负责');
  process.exit(0);
}

let ticking = false;   // 上一轮没走完就不开新一轮：tick 里有多次 await（登录尝试一支最长 20s+），
                       // 30 秒的 setInterval 不等它，重叠时会并发拉静音器/桌宠/注入
async function tick() {
  if (ticking) { clog('上一轮巡航还没走完 → 本轮跳过（防重叠）'); return; }
  ticking = true;
  try {
    // 使用者玩游戏时让路：不接管、不做重活
    const th = throttle.adapt();
    // 桌宠动画清单顺手续一次（缓存 10 分钟，几乎不花时间）
    try { pet.loadAnimationNames().catch(() => {}); } catch { /* ignore */ }
    if (th.gaming) {
      gamingStrikes += 1;
      if (!gamingLogged) {
        gamingLogged = true;
        clog(`检测到使用者在玩（${th.reason}）→ 暂停 QQ 接管与重活，CPU 已让出；结束后自主恢复`);
      }
      // power.shutdownOnGaming=true → 游戏模式完全关闭 Soul（进程退出，不是降优先级）。
      // 连续两轮都判游戏才退，避免一次误判就把 Soul 连同 QQ 一起杀掉。
      let shutdownOnGaming = false;
      try { shutdownOnGaming = soul()?.power?.shutdownOnGaming === true; } catch { /* 读不到按 false */ }
      if (shutdownOnGaming) {
        if (gamingStrikes >= GAMING_STRIKES_TO_EXIT) {
          const d = gamingExitDecision();
          if (d.allow) exitForGaming(th.reason);
          // 不退出时别每 30 秒刷一条：10 分钟最多提醒一次，讲清楚为什么保住了 QQ
          if (Date.now() - lastGamingHoldLog > 10 * 60 * 1000) {
            lastGamingHoldLog = Date.now();
            clog(`游戏态但先不关 Soul（关了 QQ 会跟着断）：${d.why} → 只让资源、不退出进程`);
          }
        } else {
          clog(`游戏态第 ${gamingStrikes}/${GAMING_STRIKES_TO_EXIT} 次确认，下一轮仍为游戏态才退出（防误判）`);
        }
      }
      ensureMuter();
      writeSoulPid();
      return;
    }
    gamingStrikes = 0;
    if (gamingLogged) { gamingLogged = false; clog('游戏结束 → 恢复常规巡航'); }

    const online = await isOnline();
    if (!online) {
      offlineStrikes += 1;
      if (inBootGrace()) {
        if (!bootWaitLogged) {
          bootWaitLogged = true;
          clog(`还在开机缓冲期（${Math.round(BOOT_GRACE_MS / 60000)} 分钟）：等网络就绪，期间不判离线、不动 QQ`);
        }
      } else if (offlineStrikes < OFFLINE_STRIKES) {
        clog(`这一轮没探到外网（连续第 ${offlineStrikes} 次），再确认几次才当真断网`);
      } else if (wasOnline !== false) {
        clog('确认断网 → 静默松手：不接管 QQ；联网后自动恢复');
        releaseBridge('网络断开');
        wasOnline = false;
      }
    } else {
      const justCameOnline = wasOnline !== true;
      offlineStrikes = 0;
      if (inBootGrace() && bootWaitLogged) clog('网络已就绪 → 离开开机缓冲，开始接管');
      bootWaitLogged = false;
      if (justCameOnline) clog('网络就绪 → 开始接管 QQ');
      wasOnline = true;
      // 被踢下线的自愈先走：它比「接管检查」更懂当前状态（能分清「掉线后自己重启的 QQ」
      // 和「使用者手动开的 QQ」）。恢复了就直接进下面的常规接管。
      let recovered = false;
      if (autoReloginEnabled()) {
        recovered = await maybeRecoverKicked();
      } else {
        autoReloginOffNotice();
      }
      // 刚自愈完（重新拉起了 QQ）就别再跑接管检查了 —— 那时候 NapCat 还没起来，
      // 一定会被误判成「使用者自己开的普通 QQ」，白跳一条让人误会的提示。
      if (!recovered) await takeover(justCameOnline);
    }
    ensureHideWatcher();
    await maybeRevalidate();
    ensureMuter();
    await ensureOllama();     // 保活 Ollama（聊天/视觉模型都跑在它上面，没跑就拉起）
    // （Live2D 形象已停用：dsh Q版 桌宠由 ensurePet() 看管）
    maybePetSwitch();   // 桌宠状态检查：走本进程的隐藏派生，不再靠会弹窗的计划任务
    maybeHideQQ();
    writeSoulPid();
    await heartbeat();
  } catch (e) {
    clog(`本轮异常：${e.message}`);
  } finally {
    ticking = false;
    ticks += 1;
  }
}

/**
 * 启动巡航。由 soul.mjs 在起服务后调用。
 * 47110 哨兵：占不到说明已经有一个 Soul 在巡航了，本次不再重复启。
 */
export async function start({ withSentry = true } = {}) {
  if (running) return { ok: true, already: true };
  startedAtMs = Date.now();

  // 预热进程探测缓存（后台异步刷，之后循环里全走 lazy 旧值，不会再有同步卡顿）
  procText({ lazy: true });
  qqProcCount({ lazy: true });

  // 换机器后重探一次环境，路径跟着新机器走
  try {
    const { relocated } = await import('./env.mjs');
    if (relocated()) { redetect(); clog('检测到 Soul 被搬到了新机器，已重新适配环境'); }
  } catch { /* ignore */ }

  if (withSentry) {
    const got = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(47110, '127.0.0.1', () => { sentry = srv; resolve(true); });
    });
    if (!got) {
      clog('已有 Soul 实例在巡航（47110 被占），本次不重复启动');
      return { ok: false, reason: 'sentry-busy' };
    }
  }

  running = true;
  // 由恢复守护拉起：清掉退出标记、跳过开机缓冲，并主动补一次 QQ 重连。
  const resumed = process.env.SOUL_RESUME === '1';
  if (resumed) {
    try { fs.unlinkSync(GAMING_EXIT_FILE); } catch { /* ignore */ }
    clog('游戏结束 → 已由恢复守护自主拉起；跳过开机缓冲，立即重连 QQ');
    // soul.mjs 启动时会自己调 qqbot.start()，这里等 3 秒看结果，没连上再补一次，
    // 避免和那一次的 WebSocket 握手抢连接。
    const rt = setTimeout(() => {
      try { if (!qqbot.status().connected) startBridge(); } catch { /* ignore */ }
    }, 3000);
    rt.unref?.();
  }
  // 启动自检（2026-10-28）：静默跑一遍 Tools/selftest.mjs，有问题写日志提醒使用者。
  // 晚 15 秒跑（先让服务站稳），不阻塞巡航本身；失败只记日志，不影响任何功能。
  const st = setTimeout(async () => {
    try {
      const { stdout } = await promisify(execFile)(NODE_BIN, [path.join(ROOT, 'Tools', 'selftest.mjs')],
        { timeout: 240000, windowsHide: true, cwd: ROOT });
      const m = String(stdout).match(/通过 (\d+)，失败 (\d+)/);
      if (m) {
        clog(`启动自检：${m[1]} 项通过，${m[2]} 项失败${m[2] !== '0' ? '——有问题，请使用者看 Logs 或手动跑 node Tools/selftest.mjs' : ''}`);
      } else clog('启动自检：结果格式异常，建议手动跑 node Tools/selftest.mjs');
    } catch (e) {
      clog(`启动自检未通过：${String(e.message).slice(0, 150)}（手动跑 node Tools/selftest.mjs 看详情）`);
    }
  }, 15000);
  if (st.unref) st.unref();
  const g = gate.status();
  clog(`巡航已启动（随 Soul 一同运行，pid ${process.pid}）`
    + ` · node=${NODE_BIN} · NapCat=${NAPCAT_DIR || '（未配置）'}`
    + ` · ${g.halted ? '总闸已拉下' : (authorized() ? '已获人工授权' : '尚未授权，暂不动 QQ')}`);
  ensureMuter();
  writeSoulPid();
  hideConsoles(true);          // 刚拉起来的一串子进程，先一次性收一下
  ensureHideWatcher(true);     // 之后交给常驻 watcher，不再每 tick 新开进程
  await tick();
  // 【重启 Soul 也要把桌宠重启一遍】
  // 形象是 detached 的独立进程：Soul 挂了它还活着，于是「重启 Soul」后
  // 跑着的还是启动时那一份旧代码/旧素材 —— 使用者改了 index.html 或换了图层，
  // 重启也没反应，看着就像「重启没成功重启桌宠」。
  // 所以 Soul 每次启动时都看一眼：跑着的这份是不是比磁盘旧？是就重载/重启它。
  // （Live2D 形象已停用：Soul 启动时的 Live2D 校正已移除，dsh 桌宠由 ensurePet 看管）
  timer = setInterval(tick, TICK_MS);
  return { ok: true };
}

// （Live2D 形象已停用：Soul 启动时的 Live2D 校正函数 restartStalePet 已移除；
//  dsh Q版 桌宠的保活由 ensurePet() 看管。）

/**
 * 手动触发一次「带 NapCat 拉起 QQ」。
 *
 * 为什么要单独留这个口子：napimain 是控制台启动器，拉起它的人必须一直活着
 * （它在等「按任意键」，stdin 一 EOF 就退出，并把 QQ 一起带走）。
 * 所以这活儿只能由常驻的 Soul 来干，一次性脚本拉起来的 QQ 都是「亮一下就没」。
 */
export async function forceInject() {
  if (!NAPCAT_DIR || !fs.existsSync(NAPCAT_DIR)) return { ok: false, reason: 'NapCat 目录不存在' };
  if (!QQ) return { ok: false, reason: '没找到 QQ 路径' };
  if (!authorized()) return { ok: false, reason: '未获人工授权（跑一下 授权.cmd）' };
  if (await portOpen(3000, 1200)) return { ok: true, already: true, note: 'OneBot 已经通了，不用再注入' };
  lastInject = Date.now();
  breakUntil = 0;
  const pid = launchNapQQ();
  if (!pid) return { ok: false, reason: 'napimain 启动失败' };
  clog(`手动注入：已带 NapCat 拉起 QQ（pid ${pid}）`);
  return { ok: true, pid };
}

/**
 * 是否允许「自动收起 QQ 主窗口」。默认 false —— 使用者 2026-11-07 要求取消强制隐藏。
 * 只影响自动路径（注入后、每轮巡视、登录接管时）；hideQQ() 手动接口永远可用。
 * 读不到配置 / 文件坏了都按 false，宁可让窗口露着，也别偷偷把 QQ 藏起来。
 */
function autoHideQQ() {
  try { return soul()?.qq?.autoHideWindow === true; } catch { return false; }
}

/** 使用者手动呼出过 QQ 吗？（在免扰期内就别去收他的窗口） */
function manualShowFresh() {
  const f = path.join(ROOT, 'Tools', '.qq-show-until');
  try {
    const until = Number(fs.readFileSync(f, 'utf8').trim());
    return Number.isFinite(until) && until > Date.now();
  } catch { return false; }
}

function markManualShow(minutes = QQ_MANUAL_SHOW_MS / 60000) {
  try {
    fs.writeFileSync(path.join(ROOT, 'Tools', '.qq-show-until'),
      String(Date.now() + minutes * 60_000), 'utf8');
  } catch { /* 写不了就算了，只是少一层保护 */ }
}

/** 巡视（默认停用）：只有 qq.autoHideWindow=true 时才把 QQ 窗口收回去 */
function maybeHideQQ() {
  if (!autoHideQQ()) return;   // 取消强制隐藏：默认直接放行，窗口爱露着就露着
  if (Date.now() - lastQQHideAt < QQ_HIDE_CHECK_MS) return;
  if (manualShowFresh()) return;
  // 这里必须用 lazy：本函数每轮巡航都跑，同步跑一次 tasklist 就是 8 秒——
  // Node 单线程，这 8 秒里 HTTP 服务整个瘫住，/status 排着队没人应答
  //（叠上下面那条 PowerShell 的 15 秒，使用者看到的就是面板卡 23 秒）。
  // 藏窗口又不差这半分钟，拿缓存值判断足够了。
  if (!qqRunning({ lazy: true })) return;
  // 只收「她自己接管的那个 QQ」。使用者自己开的 QQ（myqq / 手动打开）没有 NapCat，
  // 收发连不上，那就不是她的窗口 —— 别去动人家的。
  if (!qqbot.status().connected) return;
  lastQQHideAt = Date.now();
  hideQQ(false);
}

/**
 * 手动收起 / 恢复 QQ 窗口（POST /qq hide|show、Soul.cmd qqhide/qqshow）。
 * 只有使用者才会调它，不受 qq.autoHideWindow 影响；自动收起的那条路见 maybeHideQQ。
 */
export function hideQQ(show = false) {
  if (show) markManualShow();          // 使用者要看，接下来 45 分钟她不再去收
  else { try { fs.unlinkSync(path.join(ROOT, 'Tools', '.qq-show-until')); } catch { /* 本来就没有 */ } }
  const ps = path.join(ROOT, 'Tools', 'hide-qq.ps1');
  if (!fs.existsSync(ps)) return { ok: false, reason: '缺 Tools/hide-qq.ps1' };
  const action = show ? 'show' : 'hide';
  try {
    execSync(`"${PS()}" -NoProfile -ExecutionPolicy Bypass -File "${ps}" -Action ${action}`,
      { windowsHide: true, timeout: 20000, stdio: 'ignore' });
    clog(action === 'show' ? 'QQ 窗口已恢复' : 'QQ 窗口已收起（进程仍在后台跑，收发不受影响）');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Ollama 保活（「看不见」的根治，与 vision.mjs 按需拉起双保险） ----------
// 聊天模型（deepseek-r1）、视觉模型（qwen3-vl）都跑在 Ollama 上。Ollama 没自启或崩了，
// 表现出来就是「老说看不见 / 不回话」。这里每轮巡航探一下 11434，没跑就自动 serve 拉起。
const OLLAMA_PORT = 11434;
const OLLAMA_PROBE_MS = 3 * 60 * 1000;   // 每 3 分钟探一次（探测是本地端口，开销几乎为零）
let lastOllamaProbe = 0;
let ollamaExe = null;

function ollamaPortOpen(timeout = 1000) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: OLLAMA_PORT });
    const done = (v) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
    const t = setTimeout(() => done(false), timeout);
    s.on('connect', () => { clearTimeout(t); done(true); });
    s.on('error', () => { clearTimeout(t); done(false); });
  });
}

async function ensureOllama() {
  if (Date.now() - lastOllamaProbe < OLLAMA_PROBE_MS) return;   // 3 分钟探一次
  lastOllamaProbe = Date.now();
  if (await ollamaPortOpen(1000)) return;
  // 单实例保护（2026-11-05）：端口还没开、但 Ollama 进程已经在了（多半是托盘应用正在启动）——
  // 别重复 spawn，等它自己起来。否则两个 ollama 抢 11434，输的那个拉 llama-server 会崩（0x800700e8）。
  if (/ollama app\.exe|ollama\.exe/i.test(procText())) {
    clog('Ollama 进程已在（正在启动？）→ 等它就绪，不重复拉起');
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      if (await ollamaPortOpen(800)) { clog('Ollama 就绪（等到了）'); return; }
    }
    clog('Ollama 进程在但端口一直不通（可能卡住了）');
    return;
  }
  if (!ollamaExe) {
    try { ollamaExe = OLLAMA_EXE(); } catch { ollamaExe = 'ollama'; }
  }
  clog(`Ollama 不在线 → 自动拉起 ${ollamaExe} serve`);
  let ollamaSpawnFailed = false;
  try {
    const child = spawn(ollamaExe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
    // ENOENT 是异步 'error' 事件，外层 try/catch 抓不到；不挂监听会冒泡成未捕获异常。
    child.on('error', (e) => { ollamaSpawnFailed = true; clog(`拉起 Ollama 失败：${e.message}`); });
    child.unref();
  } catch (e) {
    clog(`拉起 Ollama 失败：${e.message}`);
    return;
  }
  for (let i = 0; i < 20; i++) {
    if (ollamaSpawnFailed) { clog('Ollama 不可用，静默降级'); return; }
    await sleep(500);
    if (await ollamaPortOpen(800)) { clog('Ollama 已自动拉起就绪'); return; }
  }
  clog('Ollama 拉起后仍未就绪（可能启动很慢，稍后会自动再试）');
}

function tailLog(name, n = 600) {
  try {
    const s = fs.readFileSync(path.join(ROOT, 'Logs', name), 'utf8');
    return s.slice(-n).replace(/\s+/g, ' ').trim();
  } catch { return '（读不到日志）'; }
}

/** 使用者主动点「登录 QQ 小号」= 同意这一次重启 QQ，所以这里不再要求 ALLOW_QQ_RESTART */
function killQQForLogin() {
  const g = gate.check(`${SCOPE}:kill-qq taskkill /IM QQ.exe /F`, { level: 'danger' });
  if (!g.ok) return { ok: false, reason: `被安全门拦下：${g.reason}` };
  try {
    execSync('taskkill /IM QQ.exe /F /T', { windowsHide: true, timeout: 15000, stdio: 'ignore' });
    clog('已结束不带 NapCat 的 QQ，准备用 NapCat 重新拉起');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/** 把登录二维码写成一个网页，使用者打开就能扫 */
function writeQrHtml(url, uin) {
  const html = path.join(ROOT, 'Logs', 'qq-login-qr.html');
  // 2026-11-05：和自动接管路径统一到 writeLoginQR（本机出真二维码 + 自动刷新），
  // 不再单独走 api.qrserver.com 外链 —— 别把 QQ 登录令牌发给第三方，也别两套页面互相覆盖。
  writeLoginQR(url, uin, '手动触发的登录，扫一次即可，之后重启自动登录');
  return html;
}

/** NapCat 就绪之后的收尾：等自动登录 → 不行就免扫码 → 还不行就出码给人扫 */
async function finishLogin(auto) {
  // NapCat 带着账号密码启动时会自己登录，先给它 30 秒
  for (let i = 0; i < 10; i++) {
    await sleep(3000);
    if (await portOpen(3000, 1200)) {
      const info = await nc.loginInfo().catch(() => ({ uin: '' }));
      qqbot.start().catch(() => { /* 已在跑就算了 */ });
      return { ok: true, how: 'auto', uin: info.uin || auto, message: `小号 ${info.uin || auto} 已登录，收发已接管` };
    }
  }
  // 手动入口（Soul.cmd → 6 / /qq login）：使用者明确点了登录，跳过自动流程的冷却闸门；
  // 但「账号其实在线」这条证据仍然生效 —— 在线就没必要再发一次登录把会话顶掉。
  const r = await nc.ensureLogin(auto, 'manual-login', { force: true }).catch((e) => ({ ok: false, message: e.message }));
  if (r.ok) {
    qqbot.start().catch(() => {});
    return { ok: true, how: r.how, uin: r.uin || auto, message: `已登录 ${r.uin || auto}` };
  }
  const st = await nc.loginStatus().catch(() => ({}));
  const qr = r.qrcode || st.qrcodeurl || '';
  const html = qr ? writeQrHtml(qr, auto) : '';
  return {
    ok: false, how: r.how || 'need-scan', qrcode: qr, html,
    message: r.how === 'wrong-account'
      ? r.message
      : (qr ? '需要扫一次码登录小号（扫完以后开机自动登录）' : (r.message || 'NapCat 没给二维码，多半是 QQ 已登录别的号')),
  };
}

/**
 * 「登录 QQ 小号」的唯一入口（Soul.cmd → 6 走这里）。
 *
 * 三种现状：
 *   1) OneBot 3000 通 → 已经接管，直接回
 *   2) NapCat 6099 通 → NapCat 在，只是没登到小号 → 免扫码 / 出二维码
 *   3) 都不通         → QQ 是普通启动的、没带 NapCat。热注入无效（会多开一个窗口还必然失败），
 *                       只能重启 QQ：使用者点了 6 就等于同意这一次，之后开机都自动。
 */
export async function loginQQ({ allowRestart = true } = {}) {
  const auto = autoLoginAccount() || String(qqbot.cfg().self || '');
  if (await portOpen(3000, 1500)) {
    const info = await nc.loginInfo().catch(() => ({ uin: '' }));
    return { ok: true, how: 'already', uin: info.uin || auto, message: `已经接管成功${info.uin ? `（${info.uin}）` : ''}` };
  }
  if (await portOpen(6099, 1500)) return finishLogin(auto);

  if (!allowRestart) return { ok: false, how: 'need-restart', message: 'QQ 现在没带 NapCat 运行，需要重启一次 QQ 才能接管' };
  if (!QQ || !fs.existsSync(NAPMAIN)) return { ok: false, how: 'no-napcat', message: `找不到 NapCat 或 QQ（NapCat 目录：${NAPCAT_DIR || '未探测到'}）` };
  if (!authorized()) return { ok: false, how: 'unauthorized', message: '巡航还没拿到人工授权，跑一下 授权.cmd' };

  clog('登录 QQ 小号：结束现在的 QQ（它没带 NapCat），用 NapCat 重新拉起 —— 只这一次，之后开机自动登录');
  const k = killQQForLogin();
  if (!k.ok) return { ok: false, how: 'kill-failed', message: `结束 QQ 失败：${k.reason}` };
  await sleep(5000);
  const pid = launchNapQQ();
  if (!pid) return { ok: false, how: 'spawn-failed', message: 'napimain 拉起失败（看 Logs/napcat-console.log）' };

  let up = false;
  for (let i = 0; i < 20 && !up; i++) { await sleep(3000); up = await portOpen(6099, 1200); }
  if (!up) return { ok: false, how: 'napcat-timeout', message: `NapCat 等了 60 秒还没起来。日志末尾：${tailLog('napcat-console.log')}` };

  clog(`NapCat 已就绪（pid ${pid}），正在登录小号 ${auto}…`);
  // 取消强制隐藏：默认让登录窗口露着，使用者才看得见二维码 / 快速登录结果。
  if (autoHideQQ()) hideQQ();
  return finishLogin(auto);
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  try { sentry?.close(); } catch { /* ignore */ }
  sentry = null;
  clog('巡航已停止');
  return { ok: true };
}

/**
 * /status 用的轻量快照（2026-10-30）：只读内存/缓存，不跑任何同步进程枚举。
 * 完整版 status() 里有 tasklist / PowerShell 同步调用，实测把事件循环按 0.8~1.3 秒；
 * 面板要的是「她现在活着吗、QQ 连了吗」，不是每次都去问系统进程表。
 * 需要细节时用 /status?full=1。
 */
export function summaryFast() {
  let halted = false, quota = null;
  try { const g = gate.status(); halted = g.halted; quota = g.quota; } catch { /* ignore */ }
  let qqConnected = false;
  try { qqConnected = !!qqbot.status().connected; } catch { /* ignore */ }
  return {
    running, ticks,
    uptimeMin: startedAtMs ? Math.round((Date.now() - startedAtMs) / 60000) : 0,
    online: wasOnline,
    authorized: (() => { try { return authorized(); } catch { return false; } })(),
    halted, quota,
    qq: { connected: qqConnected },
    fast: true, at: Date.now(),
  };
}

export function status() {
  const g = gate.status();
  const th = throttle.status();
  return {
    running,
    ticks,
    uptimeMin: startedAtMs ? Math.round((Date.now() - startedAtMs) / 60000) : 0,
    online: wasOnline,
    authorized: authorized(),
    halted: g.halted,
    quota: g.quota,
    node: NODE_BIN,
    bridgeDir: BRIDGE_DIR,
    napcatDir: NAPCAT_DIR,
    muterAlive: pidAlive(MUTER_PID),
    qq: { running: qqRunning({ lazy: true }), procs: qqProcCount({ lazy: true }), path: QQ },
    inject: { tries: injectCount, hotFails, breakUntil: breakUntil > Date.now() ? new Date(breakUntil).toISOString() : null },
    // 被踢下线的自愈状态（看它有没有在干活、有没有卡住）
    kickRecovery: {
      lastOffline: qqbot.status().offline || null,
      lastConnectedAt: lastConnectedAt() || null,
      handled: lastKickHandledAt || null,
      attempts: kickRecoverAttempts,
      maxAttempts: KICK_MAX_ATTEMPTS,
      retryInSec: kickRecoverNextAt > Date.now() ? Math.round((kickRecoverNextAt - Date.now()) / 1000) : 0,
      coolingUntil: kickRecoverUntil > Date.now() ? new Date(kickRecoverUntil).toISOString() : null,
      qqProcs: qqProcDetail(),
      autoRestartAllowed: fs.existsSync(QQ_RESTART_OK),
    },
    paused: fs.existsSync(QQ_PAUSE_FILE),
    gaming: th.gaming,
    gamingReason: th.reason,
    // 2026-11-08：「要不要把 Soul 整个关掉」的裁决（关了 QQ 会跟着断，看紧一点）
    gamingExit: { ...lastGamingExitDecision },
    // 登录动作闸门：在线不重登 / 两次登录最小间隔 / 每次尝试都留痕
    loginGuard: nc.loginGuardStatus(),
    // 全屏应用 / 内存压力（2026-10-29）：让出显存与内存时也要让 qqbot 知道，
    // 免得使用者正看着全屏的东西，她还主动凑上去说话
    fullscreen: th.fullscreen ? th.fullscreen.name : null,
    memory: th.memory,
    qqbot: qqbot.status(),
  };
}
