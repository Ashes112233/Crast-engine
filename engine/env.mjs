// Env —— 环境适配层（「换台电脑她还能活」的关键）。
//
// 以前所有外部依赖都写死在某台机器的绝对路径上（用户目录、Soul 根目录），
// 换台电脑就全废。现在所有对外部的假设都集中到这里：开机时探一次，结果写进
// Device/profile.json，之后各模块只问 env 要，不自己猜路径。
//
// 探测结果会带一份「机器指纹」（主机名 + CPU + 系统盘 + 内存）。指纹变了说明
// Soul 被搬到了新机器，自动重探一次并重新注册开机任务需要的东西 —— 这就是
// 「识别并适配其他设备」的实现。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, readJSON, writeJSON, log } from './store.mjs';

const PROFILE_REL = 'Device/profile.json';
const PROFILE_PATH = path.join(ROOT, PROFILE_REL);

// ---------------- 小工具 ----------------

const firstExist = (list) => list.filter(Boolean).find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || null;

function sh(cmd, args, timeout = 8000) {
  try {
    return String(execFileSync(cmd, args, {
      timeout, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }) || '');
  } catch {
    return '';
  }
}

/** 在 PATH 里找一个命令 */
function which(name) {
  const out = sh(process.platform === 'win32' ? 'where' : 'which', [name], 5000);
  const line = out.split('\n').map((s) => s.trim()).filter(Boolean)[0];
  return line || null;
}

/**
 * PowerShell 的全路径。直接 spawn 'powershell' 会在 PATH 不含 System32 的环境里
 * ENOENT（被托管的进程就是这种环境）—— 截图/游戏态检测全跟着挂。
 * 全路径永远找得到，跟环境走。
 */
let _ps = null;
export function PS() {
  if (_ps) return _ps;
  const win = process.env.SystemRoot || 'C:\\Windows';
  for (const c of [
    `${win}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    `${win}\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe`,
  ]) {
    try { if (fs.existsSync(c)) { _ps = c; return c; } } catch { /* ignore */ }
  }
  _ps = 'powershell.exe';
  return _ps;
}

// ---------------- PowerShell 读文本的统一姿势 ----------------

/**
 * PowerShell 输出中文乱码的解药，凡是「要读 stdout」的 PS 调用都得拼上它。
 *
 * 中文 Windows 自带 PowerShell 默认按 GBK(936) 输出文本，Node 侧却按 UTF-8 解码，
 * 于是中文全变问号。实测 Get-StartApps 回的「哔哩哔哩」在海这边是
 * "????\tBiliBiliPC" —— 名字匹配自然一个都中不了。
 *
 * 受影响的远不止「打开软件」：
 *   · 开始菜单/UWP 中文名 → 打不开「设置」「照片」「画图」这类系统自带应用
 *   · 窗口标题 → 陪伴模式看不懂使用者在看什么；更要紧的是隐私护栏那道
 *     「按下银行/密码/验证码类窗口就要拦」也会漏判（标题是中文的话）
 *   · 剪贴板里的中文、指向中文路径的快捷方式 → 读出来是乱码
 * 所以统一从这里出参数，别在各调用点零散地补。
 */
export const PS_UTF8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ';

/** 拼「要读输出」的 PowerShell 参数数组（自带 UTF-8 前缀） */
export function psOut(cmd, { bypass = false } = {}) {
  const head = ['-NoProfile'];
  if (bypass) head.push('-ExecutionPolicy', 'Bypass');
  return [...head, '-Command', PS_UTF8 + cmd];
}

// ---------------- 机器指纹 ----------------

/** 用来判断「是不是换电脑了」 */
export function fingerprint() {
  let cpu = '';
  try { cpu = os.cpus()[0]?.model?.trim() || ''; } catch { /* ignore */ }
  return {
    host: os.hostname(),
    user: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
    cpu,
    arch: os.arch(),
    memGB: Math.round(os.totalmem() / 1024 ** 3),
    platform: process.platform,
  };
}

/** 指纹里真正决定「换没换机器」的几项（用户名变了不算换机器，可能只是改名） */
export function machineKey(fp) {
  return [fp.host, fp.cpu, fp.arch, fp.memGB].join('|');
}

// ---------------- 外部工具定位 ----------------

function findNode() {
  return firstExist([
    process.env.DSH_NODE,
    process.execPath,
    which('node'),
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions', '22.22.2-6', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
  ]) || process.execPath;
}

function findPython() {
  const home = os.homedir();
  const vers = ['3.13', '3.12', '3.11', '3.10'];
  // Soul 自己的依赖环境优先。
  // 背景：以前探到的是 WorkBuddy 自带的 vendored python（.workbuddy\binaries\python\...3.13.12
  // 其实是它软件目录的软链接），pip 包装在里面，App 一更新整棵目录被换掉，包就没了——
  // 首当其冲是听觉层（sounddevice 消失，录音/设备枚举全废）。
  // 现在装独立环境在 AppData\.dsh\venv（属于 Soul，不跟某个 App 的生命周期绑定，
  // 也放在 D:\Soul 目录外，方便整包搬移），这里优先用它；它不在时再照旧一路退回。
  const soulVenv = path.join(home, '.dsh', 'venv', 'Scripts', 'python.exe');
  const cands = [
    process.env.DSH_PYTHON,
    soulVenv,
  ];
  for (const v of vers) {
    cands.push(`C:\\Python${v.replace('.', '')}\\python.exe`);
    cands.push(path.join(home, 'AppData', 'Local', 'Programs', 'Python', `Python${v.replace('.', '')}`, 'python.exe'));
  }
  // 旧目标排在后面：只作兜底，不再优先
  cands.push(
    path.join(home, '.workbuddy', 'binaries', 'python', 'versions', '3.13.12', 'python.exe'),
    which('python'), which('python3'), which('py'),
  );
  return firstExist(cands) || 'python';
}

/**
 * 找 ffmpeg。
 * WinGet 装的 ffmpeg 经常不在 PATH 里（只在 %LOCALAPPDATA%\Microsoft\WinGet\Links
 * 留一个链接），只靠 which() 会漏，结果就是 existsSync 失败、整个音频转码和
 * dshow 录音兜底全废。这里把常见位置都列上，最后退回裸命令名前再把包目录翻一遍。
 */
function findFfmpeg() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const winGetPkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  return firstExist([
    process.env.DSH_FFMPEG,
    which('ffmpeg'),
    path.join(ROOT, 'Tools', 'ffmpeg.exe'),
    path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    ...newestWinGetFfmpeg(winGetPkgs),
  ]) || 'ffmpeg';
}

/** WinGet 装出来的 ffmpeg 躺在带版本号的包目录里，取版本号最新的那个 */
function newestWinGetFfmpeg(pkgRoot) {
  try {
    const dirs = [];
    for (const owner of fs.readdirSync(pkgRoot)) {
      if (!/ffmpeg/i.test(owner)) continue;
      const base = path.join(pkgRoot, owner);
      for (const ver of fs.readdirSync(base)) {
        const cand = path.join(base, ver, 'bin', 'ffmpeg.exe');
        if (fs.existsSync(cand)) dirs.push(cand);
      }
    }
    return dirs.reverse();
  } catch {
    return [];
  }
}

function findOllama() {
  const base = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
  return String(base).replace(/\/+$/, '');
}

/** 找 Ollama 可执行文件（自动拉起服务用；找不到就退回 PATH 里的 ollama 命令） */
function findOllamaExe() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = [
    process.env.DSH_OLLAMA,
    path.join(local, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(local, 'Programs', 'Ollama', 'ollama app.exe'),
    'C:\\Program Files\\Ollama\\ollama.exe',
    'C:\\Program Files\\Ollama\\ollama app.exe',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return 'ollama';   // 兜底：靠 PATH
}

// ---------------- QQ / NapCat ----------------

function findQQ() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return firstExist([
    process.env.DSH_QQ,
    path.join(pf, 'Tencent', 'QQNT', 'QQ.exe'),
    path.join(pf86, 'Tencent', 'QQNT', 'QQ.exe'),
    ...['D:', 'E:', 'F:', 'G:'].map((d) => path.join(d, 'Tencent', 'QQNT', 'QQ.exe')),
    ...['D:', 'E:', 'F:'].map((d) => path.join(d, 'QQ', 'QQNT', 'QQ.exe')),
  ]);
}

/** QQ 桥接目录。优先环境变量，其次 ~/.dsh/qq-bridge，最后 Soul 自带的 bridge/ */
function findBridgeDir() {
  return firstExist([
    process.env.DSH_BRIDGE_DIR,
    path.join(os.homedir(), '.dsh', 'qq-bridge'),
    path.join(ROOT, 'bridge'),
  ]);
}

// ---------------- 音频设备 ----------------

/**
 * 一次性把「需要问 Windows 才知道」的东西全问回来。
 * 原先每样都单独起一次 powershell（4 次 × 启动开销 ≈ 十几秒），探测一次慢到会被
 * 上层超时掐断。合成一次调用，用 | 分隔的四段输出，快 4 倍。
 */
function probeWindows() {
  const ps = [
    '$ErrorActionPreference="SilentlyContinue"',
    // 中文设备名（如「XXX USB 音频设备」）默认按 GBK 出来，这里强制 UTF-8，否则拿到一串问号
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Screen]::AllScreens.Length',
    '"--"',
    'Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }',
    '"--"',
    'Get-CimInstance Win32_SoundDevice | ForEach-Object { $_.Name }',
    '"--"',
    'Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match "camera|cam|webcam" -and $_.Status -eq "OK" } | Select-Object -First 1 -ExpandProperty Name',
  ].join('; ');
  const out = sh('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 25000);
  const seg = out.split(/^\s*--\s*$/m).map((s) => s.split('\n').map((x) => x.trim()).filter(Boolean));
  return {
    screens: Number(seg[0]?.[0]) || 1,
    gpus: seg[1] || [],
    sounds: seg[2] || [],
    camera: seg[3]?.[0] || null,
  };
}

/** 声音设备按用途分类：麦克风（要使用者点头）vs 内录（系统自己放的声音） */
function splitSoundDevices(names) {
  const mics = [];
  const loops = [];
  for (const n of names || []) {
    if (/stereo\s*mix|立体声混音|what u hear|loopback|回放|混音/i.test(n)) loops.push(n);
    else mics.push(n);
  }
  return { mics, loops };
}

/**
 * 能不能听「电脑内部在放的声音」。
 * 两条路：① 有立体声混音这类内录设备；② WASAPI 回环（需要 PortAudio 支持，
 * 这台机器的构建就不支持，所以实测可能两条都没有 —— 那就如实返回 false）。
 */
export function hasLoopback() {
  const d = profile().audio || {};
  return !!(d.loops?.length) || !!d.wasapi;
}

/** 内录怎么实现的（给提示词和排障看） */
export function loopbackHow() {
  const d = profile().audio || {};
  if (d.loops?.length) return `立体声混音（${d.loops[0]}）`;
  if (d.wasapi) return 'WASAPI 回环';
  return '不可用';
}

/** 麦克风清单（不是全部录音设备 —— 内录不算） */
export const micDevices = () => (profile().audio?.mics || []);

/**
 * 探一次录音能力（麦克风 / 内录分开）。结果写进环境档案，之后直接读。
 * 只在安装或手动重探时跑一次 —— 每次都要起 python，不适合放进巡检。
 */
function probeAudio() {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'audio_probe.py');
  try {
    const out = execFileSync(PY_FROM_CANDIDATES(), [script], {
      timeout: 30000, windowsHide: true, encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const j = JSON.parse(String(out).trim());
    return {
      mics: (j.microphones || []).map((x) => x.name),
      loops: (j.loopbacks || []).map((x) => x.name),
      wasapi: !!j.wasapiLoopback,
      detail: j,
    };
  } catch (e) {
    return { mics: [], loops: [], wasapi: false, detail: { error: String(e.message).slice(0, 200) } };
  }
}

/** 探测阶段专用的 python（此时 profile 还没建好，不能调 PY()） */
function PY_FROM_CANDIDATES() {
  return findPython();
}

/** 屏幕数量 */
export const screens = () => profile().video?.screens || 1;

/** 摄像头名称（现实视觉接口用） */
export const camera = () => profile().video?.camera || null;

// ---------------- 主探测 ----------------

function buildProfile() {
  const fp = fingerprint();
  const w = probeWindows();
  const gpus = w.gpus;
  const bridgeDir = findBridgeDir();
  return {
    _doc: '本机环境探测结果，由 engine/env.mjs 自动生成。换电脑后删掉本文件或运行 安装.cmd 会重新探测。',
    detectedAt: new Date().toISOString(),
    fingerprint: fp,
    machine: machineKey(fp),
    root: ROOT,
    tools: {
      node: findNode(),
      python: findPython(),
      ffmpeg: findFfmpeg(),
      ollama: findOllama(),
      ollamaExe: findOllamaExe(),
    },
    paths: {
      qq: findQQ(),
      bridgeDir,
      napcatDir: bridgeDir ? path.join(bridgeDir, 'napcat', 'framework') : null,
      asrDir: path.join(ROOT, 'Models', 'asr'),
    },
    audio: (() => {
      const pa = probeAudio();
      const fb = splitSoundDevices(w.sounds);   // python 不可用时退回 Windows 报的设备名
      return {
        mics: pa.mics.length ? pa.mics : fb.mics,
        loops: pa.loops.length ? pa.loops : fb.loops,
        wasapi: pa.wasapi,
        all: w.sounds,
        probeError: pa.detail?.error || null,
      };
    })(),
    video: { screens: w.screens, camera: w.camera },
    gpu: { names: gpus, nvidia: gpus.some((n) => /nvidia|geforce|rtx|gtx/i.test(n)) },
    hints: {
      // 有独显也不自动上 CUDA：faster-whisper 的 GPU 版依赖 cuDNN/cuBLAS，缺一个就整个听不了。
      // 想用显卡就在环境变量里显式设 DSH_ASR_DEVICE=cuda。
      asrDevice: process.env.DSH_ASR_DEVICE || 'cpu',
      canCaptureScreen: true,
    },
  };
}

let cached = null;

/** 读（必要时先探）环境档案 */
export function profile({ force = false } = {}) {
  if (cached && !force) return cached;
  const saved = readJSON(PROFILE_REL, null);
  const fp = fingerprint();
  const moved = !saved || saved.machine !== machineKey(fp);
  if (moved || force) {
    cached = buildProfile();
    try {
      writeJSON(PROFILE_REL, cached);
      if (moved && saved) {
        log('env', `检测到环境变化（旧机器 ${saved.machine} → 新机器 ${cached.machine}），已重新适配`);
      } else {
        log('env', `首次在本机运行，已生成环境档案 ${PROFILE_REL}`);
      }
    } catch (e) {
      log('env', `写环境档案失败（不影响运行）：${e.message}`);
    }
  } else {
    cached = saved;
  }
  return cached;
}

/** Soul 是不是刚搬到一台新机器上 */
export function relocated() {
  const saved = readJSON(PROFILE_REL, null);
  return !!saved && saved.machine !== machineKey(fingerprint());
}

export const tools = () => profile().tools || {};
export const paths = () => profile().paths || {};
export const device = () => profile();

/** 常用工具的绝对路径（带兜底，永远不返回空） */
export const NODE = () => tools().node || process.execPath;
export const PY = () => tools().python || 'python';
export const FFMPEG = () => tools().ffmpeg || 'ffmpeg';
export const OLLAMA_EXE = () => tools().ollamaExe || 'ollama';
export const OLLAMA_URL = () => tools().ollama || 'http://127.0.0.1:11434';

/**
 * 给子进程用的环境变量：把探测结果告诉 python 一侧，避免它们再去猜路径。
 */
export function childEnv(extra = {}) {
  const t = tools();
  const p = paths();
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    ...(t.python ? { DSH_PYTHON: t.python } : {}),
    ...(t.ffmpeg ? { DSH_FFMPEG: t.ffmpeg } : {}),
    ...(p.asrDir ? { DSH_ASR_DIR: p.asrDir } : {}),
    ...(profile().hints?.asrDevice ? { DSH_ASR_DEVICE: profile().hints.asrDevice } : {}),
    ...extra,
  };
}

/**
 * QQ 小号的快速登录账号。
 *
 * 2026-11-07 更正：NapCat 读的是 NAPCAT_QUICK_ACCOUNT（或 webui.json 的
 * autoLoginAccount），不认 ACCOUNT；NAPCAT_QUICK_PASSWORD 也不是「免扫码」，
 * 而是快速登录失败后的**密码回退登录**（新设备登录，会触发风控并把别的端顶下线）。
 * 实测反复「登录已失效」就来自这条回退路径，所以 launchNapQQ 只注入账号、
 * 明确不注入密码。password 字段在这里保留仅为兼容旧配置/人工扫码后的备用，
 * 不会再自动传给任何子进程。
 *
 * 凭据写在 Gate/qq-account.json（本机文件，不上传、不进备份包）。
 * 文件不存在或留空 → 退回 webui.json 的 autoLoginAccount 或扫码登录，功能不受影响。
 */
export function qqLogin() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'Gate', 'qq-account.json'), 'utf8'));
    return { account: String(j.account || '').trim(), password: String(j.password || '') };
  } catch {
    return { account: '', password: '' };
  }
}

/**
 * 探一次 python 侧的依赖是否齐全。
 *
 * 背景（值得记住的教训）：以前只检查 python.exe 在不在，从不看包在不在，
 * 于是出现过「模型下好了、录音依赖没装」的半残状态——整套听觉看起来装完了，
 * 实际麦克风、内录、设备枚举全废，还没有任何地方报错。
 * 现在把它做成显式的自检项，缺哪一样都看得见。
 *
 * 结果按 python 路径缓存；换 python 会自动重探。
 */
let _pyDeps = null;
export function pyDeps({ force = false } = {}) {
  const py = PY();
  if (_pyDeps && !force && _pyDeps.python === py) return _pyDeps;
  const want = ['faster_whisper', 'ctranslate2', 'sounddevice', 'numpy', 'PIL'];
  const script = 'import importlib,json\n'
    + 'r={}\n'
    + 'for m in ' + JSON.stringify(want) + ':\n'
    + '    try:\n        importlib.import_module(m)\n        r[m]=True\n'
    + '    except Exception:\n        r[m]=False\n'
    + 'print(json.dumps(r))\n';
  const packages = {};
  let error = null;
  try {
    const out = sh(py, ['-c', script], 30000);
    const obj = JSON.parse(String(out).trim().split('\n').pop() || '{}');
    for (const m of want) packages[m] = !!obj[m];
  } catch (e) {
    error = String(e.message || e).slice(0, 200);
    for (const m of want) packages[m] = false;
  }
  _pyDeps = {
    python: py,
    ok: want.every((m) => packages[m]),
    packages,
    missing: want.filter((m) => !packages[m]),
    error,
  };
  return _pyDeps;
}

/** 自检：当前环境缺什么（给 /status 和 安装.cmd 用） */
export function audit() {
  const t = tools();
  const p = paths();
  const miss = [];
  if (!fs.existsSync(t.node || '')) miss.push('node');
  if (!fs.existsSync(t.python || '')) miss.push('python');
  if (!fs.existsSync(t.ffmpeg || '')) miss.push('ffmpeg');
  if (!p.qq) miss.push('QQ（不影响除 QQ 桥接外的功能）');
  if (!p.bridgeDir) miss.push('QQ 桥接目录（不影响除 QQ 外的功能）');
  const modelOk = fs.existsSync(path.join(p.asrDir || '', 'whisper-small', 'model.bin'));
  const deps = pyDeps();
  // 听觉分两级：「能识别音频文件」只要 whisper 推理就够了，
  // 「能真的听」（麦克风 / 内录）还额外需要录音依赖。
  // 以前这两级没分开，缺了录音依赖也会被当成整套听觉都好使。
  const asrFile = modelOk && deps.packages.faster_whisper && deps.packages.ctranslate2;
  const asrLive = asrFile && deps.packages.sounddevice;
  return {
    ok: miss.filter((m) => !m.includes('不影响')).length === 0,
    missing: miss,
    asr: asrFile,
    asrFile,
    asrLive,
    deps,
    screens: profile().video?.screens || 1,
    camera: profile().video?.camera || null,
    gpu: profile().gpu?.names || [],
    audio: profile().audio || {},
  };
}

/** 给提示词用的一句话环境描述（她知道自己住在一台什么机器上） */
export function brief() {
  const fp = profile().fingerprint || {};
  const a = audit();
  const gpu = (a.gpu || [])[0] || '集成显卡';
  return `这台机器叫 ${fp.host || '本机'}（${fp.cpu || '未知 CPU'}、${fp.memGB || '?'}GB 内存、${gpu}、${a.screens} 块屏幕）`
    + `；听觉${a.asr ? '可用' : '未就绪'}、视觉${a.screens ? '可截屏' : '不可用'}`
    + `、${a.camera ? '有摄像头 ' + a.camera : '没有检测到摄像头'}`;
}

/**
 * 一键重探（换电脑、搬目录之后调）。
 * @returns {object} 新的环境档案
 */
export function redetect() {
  cached = null;
  const p = profile({ force: true });
  log('env', `已重新探测本机环境：node=${p.tools.node} python=${p.tools.python} QQ=${p.paths.qq || '未装'}`);
  return p;
}
