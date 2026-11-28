// 听觉配置 —— 「识别使用者说话」这一侧。
//
// 跟「她用什么声音说话」是两套完全独立的设置，谁也不影响谁：
//   说（输出）  → soul.json → speech / voiceMode   （engine/voicemode.mjs）
//   听（输入）  → soul.json → listening            （本文件）
// 举例：可以把她的声音设成自定义音色（speech.defaultVoice=voicepack），
//       同时让她听你说话时只认中文（listening.lang=zh）—— 反过来也行，互不干涉。
//
// 这里只管「参数怎么定」，真正录音/转写在 engine/audio.mjs（本机 faster-whisper，不联网）。
import { readJSON, writeJSON, soul, log, soulTracked } from './store.mjs';

// ---------------- 配置读取 ----------------

const DEFAULTS = {
  enabled: true,
  lang: 'auto',        // auto=中文英文都听；zh/en/ja... = 只认这一种（更快更准）
  model: 'small',      // whisper 模型：tiny / base / small / medium / large（越大越准越吃资源）
  modelOnBattery: '',  // 用电池时换成更小的模型（留空=跟插电一样）
  device: '',          // 麦克风设备名，留空=系统默认麦克风
  seconds: 6,          // 默认听几秒（1~60）
  minConfidence: 0.3,  // 把握度低于这个值就当「没听清」，不复述
  loopback: { enabled: true, lang: 'auto', seconds: 6 },  // 听电脑内部放的声音（不是你的声音）
  onBattery: 'full',   // 用电池时：full=照常 / lite=少听几秒+不跑大模型 / off=不主动听
};

/** soul.json → listening 段（缺的字段用默认值补齐） */
export function cfg() {
  let c = {};
  try { c = soulTracked().listening || {}; } catch { c = {}; }
  return {
    ...DEFAULTS,
    ...c,
    loopback: { ...DEFAULTS.loopback, ...(c.loopback || {}) },
  };
}

/** 听觉这个功能整个开不开 */
export function enabled() {
  return cfg().enabled !== false;
}

// ---------------- 决策：这一轮「听」该怎么听 ----------------

/**
 * 取一次听音的完整参数。
 * @param {'mic'|'loopback'|'file'} kind
 *   mic      = 开麦克风听使用者说话（要使用者点头，走安全门）
 *   loopback = 听电脑内部在放的声音（音乐/视频/游戏声，不是使用者的声音）
 *   file     = 识别一个音频文件（QQ 语音、录音文件）
 * @returns {{canListen:boolean, lang:string, model:string, seconds:number, device:string, reason:string, onBattery:boolean}}
 */
export async function plan(kind = 'mic') {
  const c = cfg();
  const bat = await onBattery();
  const base = { canListen: false, lang: 'auto', model: c.model, seconds: 6, device: '', reason: '', onBattery: bat };

  if (!enabled()) return { ...base, reason: '听觉在配置里被关掉了（listening.enabled = false）' };

  const pol = String(c.onBattery || 'full').toLowerCase();
  // 不插电时优先遵循不插电逻辑
  if (bat && pol === 'off') {
    return { ...base, reason: '用电池期间按电源策略不主动听（listening.onBattery = off）' };
  }
  let sec = Number(kind === 'loopback' ? c.loopback.seconds : c.seconds) || 6;
  let model = c.model;
  if (bat && pol === 'lite') {
    sec = Math.min(sec, 4);                                  // 少听几秒 = 少转写 = 省电
    model = c.modelOnBattery || (/^(medium|large)/.test(c.model) ? 'base' : c.model);
  }

  if (kind === 'loopback') {
    if (c.loopback.enabled === false) return { ...base, reason: '内录（听电脑里的声音）在配置里关着' };
    return { ...base, canListen: true, lang: c.loopback.lang || 'auto', model, seconds: sec, reason: '内录通道' };
  }

  return {
    ...base,
    canListen: true,
    lang: c.lang || 'auto',
    model,
    seconds: sec,
    device: kind === 'mic' ? (c.device || '') : '',
    reason: bat ? '用电池：按省电档听' : '插电：按配置听',
  };
}

/**
 * 把 whisper 的置信度换算成 0~1 的「把握度」。
 * whisper 给的是 avg_logprob —— **负数**（-0.2 很稳，-1 以下基本不可用）。
 * 配置里的 minConfidence 是 0~1 的把握度，两者必须折算才能比：
 *   logprob  0  → 1.0（满把握）      logprob -0.36 → 0.64
 *   logprob -1  → 0.0（没把握）
 * 这一步要是漏了，负数永远不会 >= 0.3，等于把所有识别结果全判成「没听清」（踩过）。
 */
export function confidenceScore(c) {
  if (c == null) return null;
  const n = Number(c);
  if (!Number.isFinite(n)) return null;
  if (n > 0) return Math.min(1, n);            // 已经是 0~1 的把握度
  return Math.max(0, Math.min(1, 1 + n));      // logprob 折算
}

/** 识别结果够不够把握（低于配置值就当没听清，别让她笃定复述幻听） */
export function confident(r) {
  const min = Number(cfg().minConfidence) || 0;
  if (min <= 0) return true;                   // 使用者设了 0 = 不设门槛
  const s = confidenceScore(r?.confidence);
  if (s == null) return true;                  // asr 没给把握度就不拦
  return s >= min;
}

// ---------------- 电源（不插电）----------------

// 跟 voicemode 那份一样的约定：读不到电池就当插电，缓存 60 秒。
// 这里单独留一份是为了让「听」跟「说」的电源状态互不牵连 —— 两边各自缓存，
// 哪一边改了电池策略都不影响另一边。
let _bat = { at: 0, onBattery: false };

export async function onBattery(force = false) {
  if (!force && _bat.at && Date.now() - _bat.at < 60000) return _bat.onBattery;
  let v = false;
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileP = promisify(execFile);
    const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const script = `
$b = Get-CimInstance -Namespace root/wmi -ClassName BatteryStatus -ErrorAction SilentlyContinue | Select-Object -First 1;
if ($b) { if ($b.PowerOnline) { Write-Output 'AC' } else { Write-Output 'BAT' } } else { Write-Output 'NONE' }
`;
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFileP(PS, [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
    ], { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024 });
    v = String(stdout || '').trim() === 'BAT';
  } catch { v = false; }
  _bat = { at: Date.now(), onBattery: v };
  return v;
}

// ---------------- 控制台：查看 / 改设置 ----------------

// 允许从命令行改的字段（写错名字会直接告诉你，不会往 soul.json 里塞垃圾）
const SETTABLE = {
  enabled: 'boolean',
  lang: 'langcode',
  model: 'enum:tiny,base,small,medium,large',
  modelOnBattery: 'langcode2',   // 模型名或留空（留空=自动降档）
  device: 'string',
  seconds: 'number',
  minConfidence: 'number',
  onBattery: 'enum:full,lite,off',
  'loopback.enabled': 'boolean',
  'loopback.lang': 'langcode',
  'loopback.seconds': 'number',
};

// 语种只认 whisper 那种写法：auto 或 zh / en / yue / pt-BR 之类，2~3 个字母（可带 -XX）。
// 不为每种语言列清单 —— 列了反而挡住少见语种；但「notalang」「中文」这种手误能挡下来。
const LANG_RE = /^(auto|[a-z]{2,3}(-[a-zA-Z]{2,4})?)$/i;

function coerce(v, type) {
  if (type === 'boolean') return /^(true|1|on|yes|开)$/i.test(v) ? true : /^(false|0|off|no|关)$/i.test(v) ? false : null;
  if (type === 'number') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (type === 'langcode') { const s = String(v).trim(); return LANG_RE.test(s) ? s.toLowerCase() : null; }
  if (type === 'langcode2') { const s = String(v).trim(); return s === '' || /^[a-z0-9._-]{1,20}$/i.test(s) ? s : null; }
  if (type.startsWith('enum:')) {
    const list = type.slice(5).split(',');
    return list.includes(String(v).toLowerCase()) ? String(v).toLowerCase() : null;
  }
  return String(v);
}

/** 改一项设置：listening.set('lang','zh') / listening.set('loopback.seconds',4) */
export function set(key, value) {
  const type = SETTABLE[key];
  if (!type) {
    return { ok: false, error: `「${key}」不是能直接改的项。可改：${Object.keys(SETTABLE).join('、')}` };
  }
  const v = coerce(value, type);
  if (v === null) {
    const want = type === 'langcode' ? 'auto / zh / en / ja / yue …（2~3 个字母）'
      : type === 'langcode2' ? '模型名或留空'
        : type === 'number' ? '数字'
          : type.startsWith('enum:') ? type.slice(5).split(',').join(' / ') : type;
    return { ok: false, error: `「${value}」对 ${key} 来说不是合法值（要 ${want}）` };
  }

  const root = readJSON('soul.json', {}) || {};
  const lis = { ...(root.listening || {}) };
  if (key.startsWith('loopback.')) {
    const sub = key.split('.')[1];
    lis.loopback = { ...(lis.loopback || {}), [sub]: v };
  } else {
    lis[key] = v;
  }
  root.listening = lis;
  writeJSON('soul.json', root, { backup: true });
  log('listening', `设置 ${key} = ${JSON.stringify(v)}`);
  return { ok: true, key, value: v };
}

/** 控制台 / status 用的一览（把「说」和「听」并排摆出来，一眼看出是两套） */
export async function status() {
  const c = cfg();
  const mic = await plan('mic');
  const loop = await plan('loopback');
  let devices = { mics: [], loops: [] };
  let asrReady = false;
  try {
    const audio = await import('./audio.mjs');
    asrReady = audio.isAvailable();
    if (asrReady) devices = await audio.devices();
  } catch { /* 听觉没装好就空着 */ }
  let speaking = false;
  try { speaking = (await import('./voicemode.mjs')).isSpeaking(); } catch { /* 没这个模块就算了 */ }
  return {
    ok: true,
    listening: {
      enabled: c.enabled !== false,
      lang: c.lang, langName: langName(c.lang),
      model: c.model,
      micSeconds: c.seconds,
      device: c.device || '（系统默认麦克风）',
      minConfidence: c.minConfidence,
      onBattery: c.onBattery,
      loopback: c.loopback,
    },
    speaking: {                              // 另一侧（她说话），只作对照，不在这里改
      voiceModeOn: (() => { try { return (readJSON('voice.json', null) || {}).on === true; } catch { return false; } })(),
      defaultVoice: (() => { try { return soulTracked().speech?.defaultVoice || ''; } catch { return ''; } })(),
      nowSpeaking: speaking,
      _where: 'soul.json → speech / voiceMode（用 Soul.cmd voice 或改 speech 段）',
    },
    nowOnBattery: mic.onBattery,
    willListen: mic.canListen,
    willLoopback: loop.canListen,
    asrReady,
    microphones: devices.mics || [],
    loopbacks: devices.loops || [],
  };
}

export function langName(code) {
  const m = {
    auto: '自动（中文/英文都能听）', zh: '中文', en: '英文', ja: '日文', ko: '韩文',
    yue: '粤语', ru: '俄文', fr: '法文', de: '德文', es: '西班牙文',
  };
  return m[code] || code;
}

/** 命令行：node cli.mjs sound [set 键 值] */
export async function main(argv = []) {
  const a = String(argv[0] || '').toLowerCase();
  if (a === 'set') {
    const r = set(String(argv[1] || ''), String(argv.slice(2).join(' ')));
    console.log(r.ok ? `已改：listening.${r.key} = ${JSON.stringify(r.value)}` : `没改成：${r.error}`);
    return r;
  }
  const s = await status();
  const L = s.listening;
  console.log('【听 —— 识别使用者说话】soul.json → listening');
  console.log(`  功能：${L.enabled ? '开' : '关'}　　识别引擎：本机 faster-whisper（${s.asrReady ? '已就绪' : '没装好/缺模型'}）`);
  console.log(`  语言：${L.langName}（lang=${L.lang}）　模型：${L.model}　默认听 ${L.micSeconds} 秒`);
  console.log(`  麦克风：${L.device}　　把握度门槛：${L.minConfidence}`);
  console.log(`  内录（听电脑里的声音）：${L.loopback.enabled === false ? '关' : '开'}　${L.loopback.lang}　${L.loopback.seconds} 秒`);
  console.log(`  电源：${s.nowOnBattery ? '用电池（不插电）' : '插电'}　电池策略 ${L.onBattery}　→ 现在${s.willListen ? '会听' : '不会主动听'}`);
  if ((s.microphones || []).length) console.log(`  可用麦克风：${s.microphones.slice(0, 4).join(' / ')}`);
  console.log('【说 —— 她的声音】soul.json → speech / voiceMode（跟上面互不相干）');
  console.log(`  语音模式：${s.speaking.voiceModeOn ? '开' : '关'}　　默认声音：${s.speaking.defaultVoice || '系统语音'}${s.speaking.nowSpeaking ? '　（正在说话中）' : ''}`);
  console.log('  改法：Soul.cmd voice on|off 开关语音模式；speech.defaultVoice 换音色');
  console.log('\n改听的设置：node cli.mjs sound set lang zh|en|auto　|　set seconds 8　|　set device "麦克风名"　|　set model base　|　set onBattery lite');
  return s;
}
