// Audio —— 听觉层（本机语音识别，她「听得见」）。
// 走 faster-whisper（CTranslate2，int8），模型在 Soul 根目录\Models\asr\whisper-small，
// 全程本机推理：不需要联网、不调用任何云端 API、不消耗 token。
// 能力：① 识别一段音频文件（wav/mp3/m4a/silk…ffmpeg 能解的都行）
//      ② 用麦克风听几秒（使用者说话、房间里的声音）
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './store.mjs';
import { PY as ENV_PY, paths as envPaths, childEnv, profile, hasLoopback, loopbackHow } from './env.mjs';
// 「听」的参数统一从 listening 段取（跟「说」的 speech/voiceMode 是两套，互不干涉）。
// 调用方显式传了就用调用方的，没传才回落到配置 —— 免得她主动陪听时被使用者的临时指定顶掉。
import * as listening from './listening.mjs';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASR = path.join(HERE, 'asr.py');

/** 找到能用的 python。路径由 env.mjs 统一探测，换电脑自动跟着变。 */
export function resolvePython() {
  return ENV_PY();
}
const PY = resolvePython();

let available = null;   // null=未知 / true / false

/** 本机能不能听：asr.py + faster-whisper + 模型是否齐备 */
export function isAvailable() {
  if (available !== null) return available;
  try {
    const modelDir = envPaths().asrDir || path.join(HERE, '..', 'Models', 'asr');
    const localBin = path.join(modelDir, 'whisper-small', 'model.bin');
    available = fs.existsSync(ASR) && fs.existsSync(localBin);
    if (!available) log('audio', `语音不可用（缺 ${ASR} 或 ${localBin}）`);
  } catch {
    available = false;
  }
  return available;
}

/** 把语言选项拼进 asr 参数。
 *  'auto' / null / undefined → 不传 --lang，让 faster-whisper 自动识别（支持中文/英文/日文等混输），
 *  显式传 'zh'/'en'/... → 固定该语言（识别更快更准，但只读这一种）。 */
function langFlag(lang) {
  if (!lang || lang === 'auto') return [];
  // faster-whisper 只认主语言码：pt-BR 这类带地区的写法会报错，去掉地区部分（pt-BR → pt）
  const code = String(lang).trim().split('-')[0].toLowerCase();
  if (!code) return [];
  return ['--lang', code];
}

/** 把模型大小拼进 asr 参数（留空就交给 asr.py 自己的默认，通常是 small） */
function modelFlag(model) {
  const m = String(model || '').trim();
  if (!m || m === 'auto') return [];
  return ['--model', m];
}

/**
 * 把握度门槛：低于 listening.minConfidence 就当「没听清」，不复述。
 * 这一条是使用者自己定的尺度 —— 宁可她说「没听清」，也别把噪音幻听成使用者在说话。
 */
function applyConfidence(r) {
  if (!r || !r.text) return r;
  if (listening.confident(r)) return r;
  return {
    ...r,
    text: '',
    didNotHear: true,
    reason: r.reason
      || `把握度 ${listening.confidenceScore(r.confidence).toFixed(2)}（logprob ${Number(r.confidence).toFixed(2)}）低于门槛 ${listening.cfg().minConfidence}，当没听清`,
  };
}

async function runAsr(args, timeout = 180000) {
  let stdout = '';
  let stderr = '';
  try {
    ({ stdout, stderr } = await execFileP(PY, [ASR, ...args], {
      timeout, windowsHide: true, maxBuffer: 1024 * 1024 * 8,
      // 中文 Windows 下 python 默认按 GBK 输出，不指定就会拿到一串问号；
      // childEnv 还会把探测到的 ffmpeg / 模型目录一起带过去。
      env: childEnv(),
    }));
  } catch (e) {
    // 把 python 那边说的原话带上，不然排故只能看到「命令失败」
    const tail = String(e?.stderr || stderr || e?.stdout || stdout || e?.message || '').slice(-300);
    throw new Error(`${e?.message || 'asr 调用失败'}｜${tail}`);
  }
  const txt = String(stdout || '').trim();
  const i = txt.lastIndexOf('{');
  if (i < 0) throw new Error('asr.py 没有返回 JSON：' + txt.slice(0, 200));
  const j = JSON.parse(txt.slice(i));
  if (!j.ok) throw new Error(j.error || '识别失败');
  return j;
}

/** 识别一个音频文件（QQ 语音、录音文件、视频里的音轨都行） */
export async function transcribeFile(file, { lang, model } = {}) {
  if (!isAvailable()) return { ok: false, error: '本机语音识别没装好（缺 faster-whisper 或模型）' };
  if (!file || !fs.existsSync(file)) return { ok: false, error: `音频文件不存在：${file}` };
  const c = listening.cfg();
  if (!listening.enabled()) return { ok: false, error: '听觉在配置里被关掉了（listening.enabled = false）' };
  const lg = lang || c.lang || 'auto';
  try {
    const r = applyConfidence(await runAsr(['--file', file, ...langFlag(lg), ...modelFlag(model || c.model)]));
    log('audio', `识别 ${path.basename(file)} → ${r.text.slice(0, 40)}（${r.seconds}s）`);
    return {
      ok: true, text: r.text, lang: r.lang, seconds: r.seconds,
      // 置信度：asr.py 已经替我们丢掉了「听不到人声时的幻听」，
      // 这里把余下的把握度带出去，让她知道自己「听得不太清」而不是笃定复述。
      confidence: r.confidence ?? null, didNotHear: !!r.reason, reason: r.reason || '',
    };
  } catch (e) {
    log('audio', `识别失败：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

/** 用麦克风听一会儿（默认 6 秒），返回听到的话。调用前必须已经过了安全门。 */
export async function listen(seconds, { lang, device = null, model } = {}) {
  if (!isAvailable()) return { ok: false, error: '本机语音识别没装好' };
  const c = listening.cfg();
  if (!listening.enabled()) return { ok: false, error: '听觉在配置里被关掉了（listening.enabled = false）' };
  const sec = Math.max(1, Math.min(60, Number(seconds) || Number(c.seconds) || 6));
  const lg = lang || c.lang || 'auto';
  const dev = device || c.device || '';
  try {
    const args = ['--record', String(sec), ...langFlag(lg), ...modelFlag(model || c.model)];
    if (dev) args.push('--device', String(dev));
    const r = applyConfidence(await runAsr(args, (sec + 120) * 1000));
    log('audio', `听了 ${sec}s → ${r.text.slice(0, 40) || '（没听到说话声）'}`);
    return {
      ok: true, text: r.text, seconds: r.seconds, heard: sec, source: 'microphone',
      confidence: r.confidence ?? null, didNotHear: !!r.reason, reason: r.reason || '',
    };
  } catch (e) {
    log('audio', `录音失败：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

/**
 * 听「电脑内部正在放的声音」（WASAPI loopback）。
 * 这不是麦克风采音 —— 采的是系统播出去的声音（音乐/视频/游戏声），
 * 不涉及使用者在房间里说了什么，所以不需要使用者额外点头。
 */
export async function listenLoopback(seconds, { lang, model } = {}) {
  if (!isAvailable()) return { ok: false, error: '本机语音识别没装好' };
  const c = listening.cfg();
  if (!listening.enabled()) return { ok: false, error: '听觉在配置里被关掉了（listening.enabled = false）' };
  if (c.loopback.enabled === false) return { ok: false, error: '内录在配置里关着（listening.loopback.enabled = false）' };
  const a = profile().audio || {};
  if (!hasLoopback()) {
    // 不是报错，是「这台机器没开这个能力」—— 把怎么开说清楚，使用者自己决定开不开
    return {
      ok: false,
      error: '这台机器没有可用的内录通道（没有「立体声混音」设备，PortAudio 也不支持 WASAPI 回环）',
      howTo: 'Windows 设置 → 系统 → 声音 → 更多声音设置 → 录制 → 右键空白处勾选「显示已禁用的设备」→ 启用「立体声混音」，然后跑一次 安装.cmd 重新探测',
    };
  }
  const sec = Math.max(1, Math.min(60, Number(seconds) || Number(c.loopback.seconds) || 6));
  const lg = lang || c.loopback.lang || 'auto';
  const args = ['--loopback', String(sec), ...langFlag(lg), ...modelFlag(model || c.model)];
  if (a.loops?.length) args.push('--device', a.loops[0]);
  try {
    const r = applyConfidence(await runAsr(args, (sec + 120) * 1000));
    log('audio', `听了内部声音 ${sec}s → ${r.text.slice(0, 40) || '（没听到人声）'}`);
    return {
      ok: true, text: r.text, seconds: r.seconds, heard: sec, source: 'loopback',
      confidence: r.confidence ?? null, didNotHear: !!r.reason, reason: r.reason || '',
    };
  } catch (e) {
    log('audio', `内录失败：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

/** 可用录音设备（麦克风 / 内录分开列） */
export async function devices() {
  let list = [];
  try {
    const r = await runAsr(['--devices'], 60000);
    list = r.devices || [];
  } catch (e) {
    log('audio', `枚举设备失败：${e.message}`);
  }
  const a = profile().audio || {};
  return {
    ok: true,
    devices: list,
    microphones: a.mics || [],
    loopback: a.loops || (a.wasapi ? ['WASAPI 内部声音（默认播放设备回环）'] : []),
    loopbackHow: loopbackHow(),
  };
}
