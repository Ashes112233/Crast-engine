// 发声插件 —— 她「说得出话」。
// 用 Windows 自带的语音引擎（System.Speech / SAPI），本机合成，不联网、不调云端 API。
// 中文语音看系统装了什么（常见：Microsoft Huihui / Yaoyao / Kangkang），没有中文也能用英文顶上。
//
// 为什么用 -EncodedCommand：PowerShell 命令行传中文 + 引号极易被转义搞坏，
// 这里把整段脚本编码成 UTF-16LE 的 base64 传进去，一劳永逸，任何字符都不会出错。
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as gate from '../engine/gate.mjs';
import { ROOT, readJSON, log, soulTracked } from '../engine/store.mjs';
import * as speechlang from '../engine/speechlang.mjs';
import { parseEmotionSegments, stripEmotionTags } from '../engine/msg.mjs';
import * as brain from '../engine/brain.mjs';

const execFileP = promisify(execFile);
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const OUT_DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'Logs', 'speech');

// 常驻 worker 进程登记（2026-10-30）：RVC/F5 的 python worker 是「她自己的」进程，
// 不是「别的程序在抢内存」。throttle 的内存压力判定以前把它们当外人，
// 内存一到 89% 就卸掉 Ollama 模型 → 下一句生成永远冷启动 ~9s。登记后 throttle 会排除它们。
function registerWorkerPid(pid) {
  if (!(pid > 0)) return;
  if (!(globalThis.__soul_workers instanceof Set)) globalThis.__soul_workers = new Set();
  globalThis.__soul_workers.add(pid);
}
function unregisterWorkerPid(pid) {
  try { globalThis.__soul_workers?.delete?.(pid); } catch { /* ignore */ }
}

export const manifest = {
  id: 'speech',
  name: '发声',
  sense: 'speech',
  version: '1.3',
  desc: '用本机语音引擎把话说出来（可实时朗读，也可生成 wav 文件；按文本语言自动选语音；支持 RVC 模型语音如「自定义音色」，模型缺失自动回退 SAPI；支持 PAD 语气、[sad]/[happy] 段内情绪转折，F5 按情绪切换参考音频）',
  actions: [
    { name: 'say', desc: '朗读一段文字（默认按文本语言自动选语音，可指定 voice=voicepack 走 RVC，或 lang=zh/en/ja/ko）', params: ['text', 'rate', 'volume', 'voice', 'lang', 'emotion', 'pad'] },
    { name: 'toFile', desc: '合成成 wav 文件而不直接播放', params: ['text', 'file', 'voice', 'lang', 'emotion', 'pad'] },
    { name: 'voices', desc: '列出本机可用的语音', params: [] },
  ],
};

// ---------------- 模型语音（RVC）配置 ----------------
// 读 soul.json 的 speech 段（带缓存）。默认声音、RVC 开关、模型包位置都在这。
let _speechCfg = null;
function loadSpeechCfg() {
  if (_speechCfg) return _speechCfg;
  try { _speechCfg = soulTracked().speech || {}; }
  catch { _speechCfg = {}; }
  return _speechCfg;
}

// 一个 voice 名是不是「模型语音」（要交给 RVC 转换，而不是 SAPI 直出）。
function isModelVoice(voice) {
  if (!voice) return false;
  const cfg = loadSpeechCfg();
  const rvc = cfg?.rvc;
  if (!rvc || !rvc.enabled) return false;
  const list = rvc.voices || ['voicepack'];
  return list.includes(voice) || voice === 'voicepack';
}

// ---------------- 情绪 → 语气（韵律）----------------
//
// 2026-10-30：使用者说自定义音色语音「没有语气」。两次真根因都在这儿：
//  ① 编码：Node 传的 UTF-8 文本被 PowerShell 按 GBK 读 → 中文变乱码 → 念出来
//     「不明所以、没有语法」（已改为按字节读 stdin、显式 UTF-8 解码）。
//  ② 韵律：EMOTION_PROSODY 改过一次字段名（rate/pitch/volume → sapiRate/vol/rvcPitch），
//     但 speakScript 里的 <prosody> 还在读 p.rate / p.pitch / p.volume →
//     拼出来是 rate="undefined" → 每句 SSML 都「XML 内容无效」→ 回退成平读。
//     这是「改了语气却没效果」的来源，日志里能看到 SSML_FAIL。
//
// 2026-10-30 实测（本机 SAPI5 + Microsoft Huihui，22 字中文，见 Logs/speech/cal-*.wav）：
//   prosody rate="115%"  → 5.82s → 5.23s          （语速真的生效）
//   prosody pitch="112%" → 中位基频 188.3 → 199.8Hz（音高真的生效，约 +1 半音）
//   prosody volume="60%" → 电平 0.0491 → 0.0179   （音量真的生效）
//   → **prosody 是可用的**，之前「SAPI 忽略 prosody」的判断是被 undefined 带偏的错案。
// 所以情绪全部走 SSML prosody（绝对百分比）；Synthesizer.Rate/Volume 只作为
// SSML 万一失败时的兜底通道，绝不再和 prosody 叠加（叠加会让语速翻倍）。
// rvcPitch 是 RVC 变调（整数半音），在源音频已经带 SSML 语调的基础上再微调一点点。
const EMOTION_PROSODY = {
  joy:    { rate: 115, pitch: 112, vol: 100, sapiRate: 2,  rvcPitch: 1 },
  anger:  { rate: 125, pitch: 108, vol: 100, sapiRate: 4,  rvcPitch: 1 },
  fear:   { rate: 118, pitch: 122, vol: 95,  sapiRate: 3,  rvcPitch: 2 },
  sad:    { rate: 85,  pitch: 92,  vol: 85,  sapiRate: -2, rvcPitch: -2 },
  calm:   { rate: 100, pitch: 100, vol: 95,  sapiRate: 0,  rvcPitch: 0 },
  neutral:{ rate: 100, pitch: 100, vol: 95,  sapiRate: 0,  rvcPitch: 0 },
  mixed:  { rate: 100, pitch: 100, vol: 95,  sapiRate: 0,  rvcPitch: 0 },
};
const NEUTRAL_PROSODY = EMOTION_PROSODY.calm;

// ---------------- PAD → 语气调制（2026-10-31 任务七）----------------
// 离散情绪（joy/sad/…）给「底色」，PAD 给「此刻的劲儿」：
// 愉悦度/唤醒度高 → 语速快一点、声音亮一点；低落/疲惫 → 慢一点、低沉一点。
// 倍率有上下限，避免和离散情绪叠加过头（joy 基线 115% × 1.10 ≈ 126%，最终 rate 夹 70~130）。
const MOOD_TUNING = { enabled: true, speedUpMax: 1.10, speedDownMin: 0.85, pitchUpMax: 1.06, pitchDownMin: 0.88, f5PitchEnabled: false };
export function moodTuning() {
  const c = loadSpeechCfg()?.moodTuning || {};
  // 变调默认关：Praat PSOLA 会轻微牺牲音色/顺滑度，使用者反馈「不如原版」。想开再显式 true。
  return { ...MOOD_TUNING, ...c, enabled: c.enabled !== false, f5PitchEnabled: c.f5PitchEnabled === true };
}
const clampN = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));

// F5 没有 SSML，语速/音高都得单独给：离散情绪 → F5 speed 倍率（与 PAD 相乘）
const EMOTION_F5_SPEED = { joy: 1.06, anger: 1.08, fear: 1.05, sad: 0.92, calm: 1.0, neutral: 1.0, mixed: 1.0 };

/** PAD → {speed, pitchScale, semis}，纯函数（selftest 直接测） */
export function padMood(pad) {
  const p = clampN(pad?.p, -1, 1);
  const a = clampN(pad?.a, -1, 1);
  const happy = 0.5 * (Math.max(0, p) + Math.max(0, a));    // 愉悦 + 唤醒 → 0..1
  const down = 0.5 * (Math.max(0, -p) + Math.max(0, -a));   // 低落 + 疲惫 → 0..1
  const t = moodTuning();
  return {
    speed: clampN(1 + 0.15 * happy - 0.34 * down, t.speedDownMin, t.speedUpMax),
    pitchScale: clampN(1 + 0.06 * happy - 0.12 * down, t.pitchDownMin, t.pitchUpMax),
    semis: clampN(Math.round(2 * happy - 3 * down), -3, 2),
  };
}

/**
 * 情绪 → 韵律参数。
 * @param {string} emotion 离散情绪（joy/sad/anger/fear/calm/neutral）
 * @param {{p:number,a:number}} [pad] 本地 PAD；缺省 = 只按离散情绪（保持旧行为）
 */
export function prosodyFor(emotion, pad) {
  const key = String(emotion || '').toLowerCase();
  const base = EMOTION_PROSODY[key] || NEUTRAL_PROSODY;
  const t = moodTuning();
  const emoSpeed = EMOTION_F5_SPEED[key] || 1;
  // 关掉 PAD 调制 = 回到旧行为（不调速/不变调）
  if (!t.enabled) return { ...base, speed: 1, f5Speed: 1, f5Pitch: 0 };
  const f5PitchOn = t.f5PitchEnabled === true;
  if (!pad) {
    return {
      ...base,
      speed: 1,
      f5Speed: clampN(emoSpeed, 0.83, 1.12),
      f5Pitch: f5PitchOn ? clampN(base.rvcPitch, -3, 2) : 0,
    };
  }
  const m = padMood(pad);
  return {
    ...base,
    rate: Math.round(Math.min(130, Math.max(70, base.rate * m.speed))),
    pitch: Math.round(Math.min(130, Math.max(80, base.pitch * m.pitchScale))),
    sapiRate: Math.max(-6, Math.min(6, base.sapiRate + m.semis)),
    rvcPitch: Math.max(-6, Math.min(6, base.rvcPitch + m.semis)),
    speed: m.speed,                                   // 兼容旧字段（PAD 语速）
    // F5 主链路真正使用的两个参数（F5 没有 SSML，只能 speed + 后处理变调）
    f5Speed: clampN(m.speed * emoSpeed, 0.83, 1.12),
    f5Pitch: f5PitchOn ? clampN(base.rvcPitch + m.semis, -3, 2) : 0,
  };
}

/** 语种 → SSML 的 xml:lang（发音提示靠它） */
function ssmlLang(lang) {
  return { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP', ko: 'ko-KR', yue: 'zh-HK' }[String(lang || 'zh')] || 'zh-CN';
}

const pct = (v, dflt) => Math.max(0, Math.min(300, Math.round(Number(v) || dflt)));

// ---------------- 文本 → SSML：自己控制停顿与语调 ----------------
//
// 2026-10-30：使用者说语音「没有正常对话的语气，都是机器音，停顿也有问题」。
// 实测（Logs/speech/brk-*.wav、analyze_pauses.py）：
//   · SAPI 自己给的逗号停顿 0.44s、句号后 0.8s，尾音还额外拖 0.8s 静音 —— 像念稿；
//   · `<break time="300ms"/>` 和 `<prosody>` 都是认的（实测断点真的插进去了）。
// 所以：把标点拆成子句、自己插 <break>，并给每个子句一点音高/语速起伏：
//   陈述句收尾降调、问句升调、感叹句抬一点、句中按位置轻微上下浮动。
// 这样 RVC 转换后仍然保留的是「说话」的调子，不是平铺直叙的念稿。

const BREAK_MS = {
  '，': 160, '、': 140, '；': 240, '：': 210, '。': 320, '！': 330, '？': 330,
  '…': 420, '—': 240, ',': 160, ';': 240, ':': 210, '.': 320, '!': 330, '?': 330,
};
const CLAUSE_PUNCT = new Set(Object.keys(BREAK_MS));

function psEscape(t) {
  return String(t)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * 把模型回复整理成「适合念出来」的文本：
 * 去掉 markdown / 代码 / 网址 / 表情 / 括号注记，换行当句号，压掉重复标点。
 * 不改变语义，只去掉念出来会变成噪音的东西。
 */
export function normalizeForSpeech(raw) {
  let t = String(raw || '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.replace(/`([^`]*)`/g, '$1');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  t = t.replace(/https?:\/\/\S+/g, ' ');
  // emoji / 特殊符号（念不出来，SAPI 会念成乱码或直接吞掉）
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/gu, ' ');
  // markdown 强调符
  t = t.replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1');
  // 括号注记（动作/旁白/英文注释）：留着念出来很怪
  t = t.replace(/[（(][^（）()]{0,30}[）)]/g, '');
  t = t.replace(/[【】\[\]<>「」『』"]/g, '');
  // 省略号/破折号当停顿处理（下面按标点切成 break），不要念成「点点点」
  t = t.replace(/[.．]{3,}|…+/g, '…');
  t = t.replace(/[—–-]{2,}/g, '—');
  // 换行 = 句间停顿
  t = t.replace(/\r?\n+/g, '。');
  // 连续标点压成一个，避免一串停顿
  t = t.replace(/([，。！？；：、…—])\1+/g, '$1');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

/** 切成 [{text, punct}]：每个子句 + 后面那个标点 */
function splitClauses(text) {
  const out = [];
  let buf = '';
  for (const ch of String(text || '')) {
    if (CLAUSE_PUNCT.has(ch)) {
      const c = buf.trim();
      if (c) out.push({ text: c, punct: ch });
      buf = '';
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) out.push({ text: tail, punct: '' });
  return out;
}

/**
 * 拼 SSML：每个子句一个 prosody + 显式 break。
 * 情绪给的 rate/pitch 是基准，子句在自己身上再上下浮动。
 */
function buildSsml(rawText, { lang, prosody }) {
  const t = normalizeForSpeech(rawText);
  if (!t) return '';
  const clauses = splitClauses(t);
  if (!clauses.length) return '';
  const p = prosody || NEUTRAL_PROSODY;
  const baseRate = pct(p.rate, 100);
  const basePitch = pct(p.pitch, 100);
  const baseVol = pct(p.vol, 100);
  const parts = [];
  clauses.forEach((c, i) => {
    const last = i === clauses.length - 1;
    let pitch = basePitch;
    let rate = baseRate;
    const punct = c.punct;
    if (punct === '？' || punct === '?') {
      pitch = Math.round(pitch * 1.07);      // 问句升调
      rate = Math.round(rate * 0.98);
    } else if (punct === '！' || punct === '!') {
      pitch = Math.round(pitch * 1.03);
      rate = Math.round(rate * 1.03);
    } else if (last || punct === '。' || punct === '.') {
      pitch = Math.round(pitch * 0.97);      // 陈述句收尾降调
      rate = Math.round(rate * 0.98);
    } else if (punct === '…' || punct === '—') {
      pitch = Math.round(pitch * 0.99);
      rate = Math.round(rate * 0.95);        // 拖长、放慢一点
    } else if (i === 0) {
      pitch = Math.round(pitch * 1.02);
    } else {
      // 句中按位置轻微起伏，别让整句一个调
      pitch = Math.round(pitch * (i % 2 === 0 ? 1.01 : 0.99));
    }
    parts.push('<prosody rate="' + rate + '%" pitch="' + pitch + '%" volume="' + baseVol + '%">'
      + psEscape(c.text) + '</prosody>');
    if (punct) {
      parts.push('<break time="' + (BREAK_MS[punct] || 200) + 'ms"/>');
    } else if (!last) {
      parts.push('<break time="180ms"/>');
    }
  });
  // 最后一个子句后面不留 break：SAPI 自己还会补一段尾静音，后面会统一裁掉
  if (parts.length && parts[parts.length - 1].startsWith('<break')) parts.pop();
  return '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="'
    + ssmlLang(lang) + '">' + parts.join('') + '</speak>';
}

/** 生成「带情绪韵律」的 SSML 朗读脚本（文本走 stdin，这里只管壳） */
function speakScript({ outFile, voice, lang, rate, volume, prosody, rawText }) {
  const p = prosody || NEUTRAL_PROSODY;
  // 调用方给的 rate 是 SAPI 的 -10~10 档（0 = 正常），只用于兜底；情绪语速走 SSML。
  const userRate = Math.max(-10, Math.min(10, Number(rate) || 0));
  const volN = Number(volume);
  const userVol = Number.isFinite(volN) ? Math.max(0, Math.min(100, Math.round(volN))) : 100;
  // 兜底音量：情绪外放更响、低落更轻
  const fallbackVol = Math.max(0, Math.min(100, Math.round(userVol * (p.vol ?? 100) / 100)));
  // SSML 失败时至少保留情绪语速（叠加在调用方 rate 上）
  const fallbackRate = Math.max(-10, Math.min(10, userRate + (p.sapiRate || 0)));
  // SSML 里嵌的是子句文本；如果调用方给了 rawText 就先拼好，否则运行时用 stdin 的文本现拼太麻烦
  const ssml = buildSsml(rawText ?? '', { lang, prosody: p });
  const ssmlLiteral = ssml.replace(/'/g, "''");
  return `
Add-Type -AssemblyName System.Speech;
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;
${pickVoiceScript(voice, lang)}
if ($v) { try { $s.SelectVoice($v) } catch { } }
$s.Rate = ${userRate};
${outFile ? `$s.SetOutputToWaveFile('${outFile.replace(/'/g, "''")}');` : ''}
$s.Volume = ${userVol};
# ⚠️ 关键：Node 通过 stdin 传来的文本是 UTF-8 字节。隐藏控制台里 [Console]::In 默认按系统
# 代码页（中文 Windows 是 GBK/CP936）解码 —— 中文 UTF-8 的续字节（0x80-0xBF）会被解成
# 非法字符，念出来是乱码（使用者说的「不明所以、没有语法」就是这个）。
# 光设 [Console]::InputEncoding 对「已打开的管道 stdin」不生效，所以这里**直接按字节读管道、
# 显式用 UTF-8 解码**，一劳永逸。
$buf = New-Object byte[] 8192;
$ms = New-Object System.IO.MemoryStream;
$sin = [System.Console]::OpenStandardInput();
if ($sin) { while (($n = $sin.Read($buf, 0, $buf.Length)) -gt 0) { $ms.Write($buf, 0, $n) } }
$text = [System.Text.Encoding]::UTF8.GetString($ms.ToArray()) -replace '[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]', '';
$text = $text.Trim();
if ($text) {
  # ⚠️ SSML 必须**拼在一行**里。PowerShell 5.1 的续行规则不允许把 + 放在行首：
  #    换行再 + '<prosody...>' 会被当成新的一元运算语句，$ssml 只剩第一行（没有 </speak>）
  #    → SpeakSsml 永远抛「XML 内容无效」→ 永远回退平读 → 「没有语气」。
  #    （2026-10-30 用 /Logs/speech/ssml-debug.txt 实锤的真根因）
  $ssml = '${ssmlLiteral}';
  if (-not $ssml) { $ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${ssmlLang(lang)}">' + [System.Security.SecurityElement]::Escape($text) + '</speak>' }
  try { $s.SpeakSsml($ssml) }
  catch {
    # 静默回退会让人以为「语气改了没效果」——把原因写到 stderr，日志里能看见
    [Console]::Error.WriteLine('SSML_FAIL: ' + $_.Exception.Message)
    $s.Rate = ${fallbackRate};
    $s.Volume = ${fallbackVol};
    $s.Speak($text)
  }
}
$s.Dispose();
`;
}

// ---------------- RVC 常驻 worker ----------------
// 每次「念一下」都新起一个 python → import torch + 加载 hubert/权重 ≈ 4 秒纯等待。
// 2026-10-30 实测（4.7 秒源音频）：单次冷启动 7.6s；常驻 worker 首次 5.2s、之后 3.3s。
// 所以正常路径走常驻 worker；worker 起不来/挂了再退到原来的单次调用（慢但一定能跑）。

let _rvc = null; // { key, proc, rl, dead, pending, ready, device, loadMs }

function killRvcWorker(reason = '') {
  const w = _rvc;
  _rvc = null;
  if (!w) return;
  w.dead = true;
  try { w.rl?.close(); } catch { /* ignore */ }
  try { w.proc?.kill(); } catch { /* ignore */ }
  if (reason) log('speech', `RVC worker 关掉：${reason}`);
}

// 进程退出时收尾：Windows 上父进程死了子进程会继续跑，别把 python 留成孤儿。
process.on('exit', () => { try { _rvc?.proc?.kill(); } catch { /* ignore */ } });

/** python 解析：显式给了带路径的就用给的；只写了 "python" 就优先用本项目自带的 RVC venv */
function resolvePython(cfg) {
  let py = cfg.python || 'python';
  if ((py === 'python' || py === 'python3') && !path.isAbsolute(py)) {
    const venvPy = path.join(ROOT, 'Models', 'rvc-venv', 'Scripts', 'python.exe');
    if (fs.existsSync(venvPy)) py = venvPy;
  }
  return py;
}

function rvcPaths(cfg) {
  const abs = (v, dflt) => {
    const s = String(v || dflt || '');
    return path.isAbsolute(s) ? s : path.join(ROOT, s);
  };
  return {
    script: abs(cfg.script, 'Tools/rvc_synth.py'),
    modelDir: abs(cfg.modelDir, 'Models/voices/voicepack'),
    model: cfg.model ? abs(cfg.model) : '',
    index: cfg.index ? abs(cfg.index) : '',
  };
}

// ---------------- Piper 本地神经 TTS（更好的「声源」）----------------
// 2026-10-30：使用者说语音「都是机器音、没有正常对话的语气、停顿也有问题」。
// 根因是源 TTS：Windows SAPI 的 Huihui 是 2005 年的拼接式语音，
// RVC 只换音色、不改善吐字与停顿，所以怎么调都还是一股念稿味。
// 现在可以换成本机神经网络 TTS（Piper，onnx，CPU 实时）当「声源」，
// 再用 RVC 把音色转成自定义音色 —— 吐字/停顿是神经 TTS 的，音色是自定义音色的。
// 实测（同一句 25 字）：SAPI 版 5.82s、逗号停 0.44s、尾巴 0.80s 静音；
//                        Piper 版 4.40s、逗号停 0.31s、尾巴 0.31s，且 RVC 后基频起伏更大。
// Piper 不可用（没装/模型没下/非中文）→ 自动退回 SAPI，不影响说话。
function piperPaths(cfg) {
  const abs = (v, dflt) => {
    const s = String(v || dflt || '');
    return path.isAbsolute(s) ? s : path.join(ROOT, s);
  };
  return {
    exe: abs(cfg.exe, 'Models/tts-venv/Scripts/piper.exe'),
    model: abs(cfg.model, 'Models/tts/piper/zh_CN-huayan-medium.onnx'),
    config: abs(cfg.config, 'Models/tts/piper/zh_CN-huayan-medium.onnx.json'),
  };
}

function piperReady(cfg) {
  if (!cfg || cfg.enabled === false) return false;
  const p = piperPaths(cfg);
  return fs.existsSync(p.exe) && fs.existsSync(p.model) && fs.existsSync(p.config);
}

/**
 * 用 Piper 合成一段 wav。成功返回 {ok,file}，失败/不适用返回 null（调用方退回 SAPI）。
 * 中文才用：其它语种 Piper 没模型，交给 SAPI。
 */
async function piperSynth(text, outFile, lang, prosody) {
  const cfg = loadSpeechCfg();
  if (cfg?.source !== 'piper') return null;
  const pc = cfg.piper || {};
  if (!piperReady(pc)) return null;
  if (!String(lang || 'zh').toLowerCase().startsWith('zh')) return null;
  const norm = normalizeForSpeech(text);
  if (!norm) return null;
  const p = piperPaths(pc);
  const txt = path.join(OUT_DIR, `piper-${Date.now()}.txt`);
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(txt, norm, 'utf8');
    // 情绪 → 语速：prosody.rate 是百分比（115 = 快 15%），Piper 的 length_scale 越大越慢
    const ratePct = Math.max(60, Math.min(160, Number(prosody?.rate) || 100));
    const lengthScale = Number(pc.lengthScale) || 1.0;
    const scale = Math.max(0.55, Math.min(1.8, lengthScale * 100 / ratePct));
    const a = ['-m', p.model, '-c', p.config, '-i', txt, '-f', outFile,
      '--length-scale', String(round2(scale))];
    if (pc.sentenceSilence != null) a.push('--sentence-silence', String(pc.sentenceSilence));
    const sw = Date.now();
    await execFileP(p.exe, a, { timeout: 180000, windowsHide: true, maxBuffer: 1024 * 1024 * 4 });
    if (!fs.existsSync(outFile)) return null;
    log('speech', `Piper 合成 ${Date.now() - sw}ms（${norm.length} 字）`);
    return { ok: true, file: outFile, engine: 'piper' };
  } catch (e) {
    log('speech', `Piper 合成失败，退回 SAPI：${String(e.message).slice(0, 120)}`);
    return null;
  } finally {
    try { fs.unlinkSync(txt); } catch { /* 删不掉无所谓 */ }
  }
}

const round2 = (v) => Math.round(v * 100) / 100;

/** 只保留最近 N 个某前缀的临时 wav（RVC 源文件/输出会越堆越多） */
function sweepPrefix(dir, prefix, keep = 30) {
  try {
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.wav'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of files.slice(keep)) { try { fs.unlinkSync(path.join(dir, x.f)); } catch { /* 占着就下次 */ } }
  } catch { /* 清理失败无所谓 */ }
}

/**
 * 确保常驻 worker 起来并加载完模型；已就绪就直接复用。
 * @returns {Promise<{device:string, loadMs:number}>}
 */
export function ensureRvcWorker(cfg = {}) {
  const p = rvcPaths(cfg);
  if (!fs.existsSync(p.script)) return Promise.reject(new Error('RVC 脚本缺失'));
  if (!fs.existsSync(p.modelDir) || !fs.readdirSync(p.modelDir).some((f) => f.endsWith('.pth'))) {
    return Promise.reject(new Error('RVC 模型包没就位'));
  }
  const py = resolvePython(cfg);
  // worker 默认 CPU：显存被 Ollama 常驻占着（8G 卡只剩 ~1.4G），常驻一个 CUDA 模型
  // 会和她的脑子抢显存（聊天可能 OOM / 变慢）。CPU 每句只慢 ~1.5 秒，稳得多。
  const device = cfg.workerDevice || 'cpu';
  const key = JSON.stringify([py, p.script, p.modelDir, p.model, p.index, device]);
  if (_rvc && !_rvc.dead) {
    if (_rvc.key === key) return _rvc.ready;
    killRvcWorker('配置变了，重建');
  }
  const args = [p.script, '--serve', '--model-dir', p.modelDir, '--voice', 'voicepack', '--device', device];
  if (p.model) args.push('--model', p.model);
  if (p.index) args.push('--index', p.index);
  // ⚠️ worker 走 stdin/stdout 传 JSON：Python 在中文 Windows 默认按 cp936 解 stdin，
  //    路径里有中文（把 Soul 搬到中文目录、或 modelDir 带中文）就会乱码/崩。
  //    强制 UTF-8 管道，Python 侧也 reconfigure 一次兜底。
  const proc = spawn(py, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
  });
  registerWorkerPid(proc.pid);
  proc.on('exit', () => unregisterWorkerPid(proc.pid));
  // 事件循环管理：常驻 worker 的管道默认会把父进程挂住（`cli.mjs voice once`、探针
  // 念完就该能退出）。所以平时全部 unref；**只在等 worker 回复期间 ref 住**，
  // 保证等待时不至于「进程没了、请求也不了了之」。服务本身由 HTTP server 撑着，不受影响。
  const refPipes = () => { for (const s of [proc.stdin, proc.stdout, proc.stderr]) { try { s?.ref?.(); } catch { /* 忽略 */ } } };
  const unrefPipes = () => { for (const s of [proc.stdin, proc.stdout, proc.stderr]) { try { s?.unref?.(); } catch { /* 忽略 */ } } };
  try { proc.unref(); unrefPipes(); } catch { /* 忽略 */ }
  const rl = readline.createInterface({ input: proc.stdout });
  const w = { key, proc, rl, dead: false, pending: null, device: '', loadMs: 0, refPipes, unrefPipes };
  try { refPipes(); } catch { /* 忽略 */ }
  w.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { w.dead = true; killRvcWorker('启动超时'); reject(new Error('RVC worker 启动超时')); }, 90000);
    w._ok = (v) => { clearTimeout(timer); resolve(v); };
    w._fail = (e) => { clearTimeout(timer); reject(e); };
  }).finally(() => { try { unrefPipes(); } catch { /* 忽略 */ } });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(String(line)); } catch { return; }
    if (msg.ready) { w.device = msg.device; w.loadMs = msg.loadMs; w._ok?.(msg); return; }
    const pend = w.pending;
    if (pend) {
      w.pending = null;
      clearTimeout(pend.timer);
      w.unrefPipes?.();
      pend.resolve(msg);
    }
  });
  // torch 的 FutureWarning 太多，只把真正有用的行转进日志
  proc.stderr?.on('data', (d) => {
    for (const s of String(d).split(/\r?\n/)) {
      const t = s.replace(/^\[rvc\]\s*/, '').trim();
      if (!t || /FutureWarning|weight_norm|torch\.load|SECURITY|weights_only|pickle|^\s+/.test(t)) continue;
      log('speech', `rvc: ${t.slice(0, 160)}`);
    }
  });
  proc.on('error', (e) => { w.dead = true; w._fail?.(e); if (_rvc === w) _rvc = null; });
  proc.on('exit', (code) => {
    w.dead = true;
    w._fail?.(new Error(`RVC worker 退出（code ${code}）`));
    if (w.pending) { const pend = w.pending; w.pending = null; clearTimeout(pend.timer); pend.resolve({ ok: false, error: `worker 退出（code ${code}）` }); }
    if (_rvc === w) { _rvc = null; log('speech', `RVC worker 退出（code ${code}）`); }
  });
  _rvc = w;
  log('speech', `RVC worker 启动中（device=${device}）`);
  return w.ready;
}

// worker 一次只能处理一个请求；并发的请求（预热 + 使用者真说话、QQ 与桌面同时要念）
// 以前会直接「忙 → 退回单次 python」（慢很多）。现在改成排队：按到达顺序一个个来。
let _rvcQueue = Promise.resolve();

/** 向 worker 发一个转换请求（内部排队，串行执行） */
function rvcWorkerCall(req, timeout = 150000) {
  const exec = () => {
    const w = _rvc;
    if (!w || w.dead) return Promise.reject(new Error('RVC worker 没起来'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        w.pending = null;
        w.unrefPipes?.();
        killRvcWorker('转换超时');
        reject(new Error('RVC 转换超时'));
      }, timeout);
      w.pending = { resolve, reject, timer };
      try {
        w.refPipes?.();
        w.proc.stdin.write(JSON.stringify(req) + '\n');
      } catch (e) {
        clearTimeout(timer);
        w.pending = null;
        w.unrefPipes?.();
        reject(e);
      }
    });
  };
  const next = _rvcQueue.then(exec, exec);
  _rvcQueue = next.catch(() => { /* 队列里的失败不影响后面的请求 */ });
  return next;
}

/** 预热：服务启动时后台调一次，第一次「念一下」就不用等模型加载 + 首次推理的一次性开销 */
export function warmRvc() {
  try {
    const cfg = loadSpeechCfg();
    if (!cfg?.rvc?.enabled) return;
    ensureRvcWorker(cfg.rvc)
      .then(async () => {
        try {
          // 只加载模型还不够：第一次推理还有一次性开销（torch 线程池懒创建、缓存预热等，
          // 实测启动后第一句比之后每句多 5~7 秒）。这里先用一句「嗯」真跑一遍，
          // 把这份开销挪到服务启动期，使用者第一次「念一下」就是快的那档。
          const src = await makeSourceWav('嗯', 'zh', 0, NEUTRAL_PROSODY);
          if (!src.ok) return;
          await rvcWorkerCall({ input: src.file, output: path.join(OUT_DIR, 'warm-rvc.wav'), pitch: 0 }, 180000);
          log('speech', 'RVC 预热完成（加载 + 首次推理的一次性开销已付掉）');
        } catch (e) {
          log('speech', `RVC 预热推理没跑完（不影响发声）：${String(e.message).slice(0, 100)}`);
        }
      })
      .catch((e) => log('speech', `RVC 预热没成（不影响发声，会回退系统语音）：${String(e.message).slice(0, 120)}`));
  } catch { /* 预热失败不影响任何功能 */ }
}

/** worker 进程号（throttle 让路时要把它一起降/升优先级，不然它会一直跟游戏抢 CPU） */
export function rvcWorkerPid() {
  return _rvc?.proc?.pid || 0;
}

/**
 * 用 RVC 把源音频转成目标角色的声音：先走常驻 worker，失败再退单次 python。
 * @returns {Promise<boolean>} 成功（且输出 wav 存在）为 true
 */
async function rvcSynth(srcWav, outWav, voice, cfg, rvcPitch = 0) {
  const p = rvcPaths(cfg || {});
  if (!fs.existsSync(p.script)) { log('speech', 'RVC 脚本缺失，跳过'); return false; }
  // 情绪给的偏移 + 配置里的固定偏移（配置项以前被 ?? 短路，永远不生效）
  const pitch = Math.max(-12, Math.min(12, (Number(rvcPitch) || 0) + (Number(cfg.pitch) || 0)));
  const t0 = Date.now();

  // 1) 常驻 worker
  try {
    await ensureRvcWorker(cfg);
    const sentAt = Date.now();
    // protect 越小，音色转换越强（越贴近目标角色），但太大又会保留源 TTS 的音色。
    // 2026-10-30：默认从 0.33 收到 0.28，并允许 soul.json 覆盖（speech.rvc.protect）。
    const protect = Number.isFinite(Number(cfg.protect)) ? Number(cfg.protect) : 0.28;
    const r = await rvcWorkerCall({ input: srcWav, output: outWav, pitch, protect });
    const ph = r?.phase || {};
    log('speech', `RVC worker 回复：等待 ${Date.now() - sentAt}ms（推理 ${r?.ms ?? '?'}ms，${r?.device || '?'}，torch 线程 ${ph.threads ?? '?'}，管道 ${ph.infer_ms ?? '?'}ms/写盘 ${ph.write_ms ?? '?'}ms）`);
    if (r?.ok && fs.existsSync(outWav)) {
      log('speech', `RVC 合成 ${Date.now() - t0}ms（${r.device || 'worker'}${pitch ? `，变调 ${pitch}` : ''}）`);
      return true;
    }
    log('speech', `RVC worker 转换失败（${r?.error || '没有产出文件'}），改走单次调用`);
    killRvcWorker('转换失败');
  } catch (e) {
    log('speech', `RVC worker 不可用（${String(e.message).slice(0, 100)}），改走单次调用`);
    killRvcWorker('');
  }

  // 2) 兜底：单次 python（冷启动 ~4s，但一定能跑，也是老路径）
  const a = [p.script, '--input', srcWav, '--output', outWav, '--model-dir', p.modelDir, '--voice', voice || 'voicepack'];
  if (p.model) a.push('--model', p.model);
  if (p.index) a.push('--index', p.index);
  if (cfg.device) a.push('--device', cfg.device);
  if (pitch) a.push('--pitch', String(pitch));
  try {
    // ⚠️ promisify(execFile) 成功时 resolve 的是 { stdout, stderr }，里面**没有 status**；
    //    非零退出码会直接 reject。所以 resolve 就算成功，只看输出文件在不在。
    const { stdout, stderr } = await execFileP(resolvePython(cfg), a, { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 * 4 });
    if (!fs.existsSync(outWav)) {
      const tail = `${stdout || ''}${stderr || ''}`.trim().slice(-160);
      log('speech', `RVC 转换没有产出文件${tail ? `（输出：${tail}）` : ''}，将回退 SAPI`);
      return false;
    }
    log('speech', `RVC 合成 ${Date.now() - t0}ms（单次）`);
    return true;
  } catch (e) {
    const out = `${e.stdout || ''}${e.stderr || ''}`.trim().slice(-160);
    log('speech', `RVC 调用失败：${String(e.message).slice(0, 120)}${out ? `（${out}）` : ''}，回退 SAPI`);
    return false;
  }
}

// ---------------- F5-TTS 声音克隆 worker（2026-10-30 新增，主用） ----------------
// 为什么换它：RVC 只换音色；Piper 只是「换个好听的声源」。F5 是零样本克隆 ——
// 直接把自定义音色原声（Models/tts/f5ref/samples_sample_1.wav）当参考，用她的音色说话，
// 音高/停顿/语气都由模型生成。实测输出基频 291Hz（参考 279Hz、旧链路 212Hz），
// 这就是「听起来不像自定义音色」的最大差距。
// 依赖装在 Models/f5lib（PYTHONPATH 指向它），torch 复用 rvc-venv 的 CUDA 版。
let _f5 = null; // { key, proc, rl, dead, pending, ready }

function f5Paths(cfg = {}) {
  const abs = (v, dflt) => {
    const s = String(v || dflt || '');
    return path.isAbsolute(s) ? s : path.join(ROOT, s);
  };
  return {
    python: abs(cfg.python, 'Models/rvc-venv/Scripts/python.exe'),
    script: abs(cfg.script, 'Tools/tts_f5.py'),
    libDir: abs(cfg.libDir, 'Models/f5lib'),
    modelDir: abs(cfg.modelDir, 'Models/tts/f5/F5TTS_v1_Base'),
    refAudio: abs(cfg.refAudio, 'Models/tts/f5ref/samples_sample_1.wav'),
    refTextFile: abs(cfg.refTextFile, 'Models/tts/f5ref/ref1.txt'),
  };
}

function f5Available(cfg = {}) {
  if (!cfg || cfg.enabled === false) return false;
  const p = f5Paths(cfg);
  return fs.existsSync(p.python) && fs.existsSync(p.script)
    && fs.existsSync(path.join(p.modelDir, 'model_1250000.safetensors'))
    && fs.existsSync(p.refAudio) && fs.existsSync(p.refTextFile);
}

// ---------------- 情绪 → 参考音频对（2026-10-31 迭代 4）----------------
// F5 的语气/韵律**完全来自参考音频**：之前只挂一条平静旁白（ref2）当参考，
// 离散情绪/PAD 只能改 speed（±8~17% 语速），音高不动 —— 所以「怎么调都听不出情绪」。
// 现在按情绪换参考对：开心的话用开心的自定义音色原声当参考，难过的话用难过的参考。
// 模型不用重载（F5 的 infer 每次调用都吃 ref_file），每句只有参考预处理的开销。
// 参考对来源：① soul.json → speech.f5.refs 显式配置；
//            ② 自动发现 Models/tts/f5ref/ref-<情绪>.wav + ref-<情绪>.txt（丢一对进去即生效）。
const EMOTION_REF_KEY = { joy: 'happy', sad: 'sad', anger: 'anger', fear: 'fear', calm: 'calm', neutral: 'calm', mixed: 'calm' };

/** 收集所有可用的情绪参考对：emo -> { audio, text } */
function f5EmotionRefs(cfg = {}) {
  const p = f5Paths(cfg);
  const base = path.dirname(p.refAudio);
  const abs = (v) => {
    const s = String(v || '');
    return path.isAbsolute(s) ? s : path.join(ROOT, s);
  };
  const refs = new Map();
  const add = (emo, audio, textFile, text) => {
    if (!emo || !audio) return;
    const a = abs(audio);
    if (!fs.existsSync(a)) return;
    let t = text != null ? String(text).trim() : '';
    if (!t && textFile) {
      try { t = fs.readFileSync(abs(textFile), 'utf8').trim(); } catch { t = ''; }
    }
    if (t) refs.set(String(emo).toLowerCase(), { audio: a, text: t });
  };
  // ① 显式配置 speech.f5.refs = { happy: { audio, textFile | text } }
  const conf = cfg.refs || {};
  for (const [emo, item] of Object.entries(conf)) {
    if (item && typeof item === 'object' && !String(emo).startsWith('_')) {
      add(emo, item.audio, item.textFile || item.text_file, null);
    }
  }
  // ② 自动发现 f5ref/ref-<情绪>.wav + ref-<情绪>.txt（显式配置优先）
  // 2026-10-31：加开关——使用者确认「最开始只用默认参考」版本后，f5ref/ 里残留的
  // ref-*.wav 被自动发现又加载回来了（生产日志显示「参考 ref-sad.wav」），
  // 导致线上语音和试听 demo 不一致。cfg.autoRefs === false 时彻底不扫描。
  if (cfg.autoRefs === false) return refs;
  try {
    for (const f of fs.readdirSync(base)) {
      const m = /^ref-([a-z0-9_-]+)\.wav$/i.exec(f);
      if (!m) continue;
      const emo = m[1].toLowerCase();
      if (refs.has(emo)) continue;
      add(emo, path.join(base, f), path.join(base, `ref-${m[1]}.txt`));
    }
  } catch { /* 目录不存在无所谓 */ }
  return refs;
}

/** 离散情绪 → 参考对；没有对应参考返回 null（worker 用默认参考 = 旧行为）。
 *  fear 没配参考时退回 sad（低落比平静更像害怕）；配置里没有的再查自动发现。 */
function f5RefFor(emotion, refs) {
  const key = EMOTION_REF_KEY[String(emotion || '').toLowerCase()] || '';
  if (!key) return null;
  if (refs.has(key)) {
    const r = refs.get(key);
    return { key, audio: r.audio, text: r.text };
  }
  if (key === 'fear' && refs.has('sad')) {
    const r = refs.get('sad');
    return { key: 'sad', audio: r.audio, text: r.text };
  }
  return null;
}

function killF5Worker(reason = '') {
  const w = _f5;
  _f5 = null;
  if (!w) return;
  w.dead = true;
  try { w.rl?.close(); } catch { /* ignore */ }
  try { w.proc?.kill(); } catch { /* ignore */ }
  if (reason) log('speech', `F5 worker 关掉：${reason}`);
}

export function ensureF5Worker(cfg = {}) {
  const p = f5Paths(cfg);
  if (!f5Available(cfg)) return Promise.reject(new Error('F5 资源不全（模型/参考音频/脚本）'));
  const device = cfg.device || 'cuda';
  // 参考对也算进 worker 指纹：使用者新丢一对 ref-sad.wav/.txt 进去，重启 Soul 后 worker 会重建并带上
  const key = JSON.stringify([p, device, Number(cfg.nfe) || 32, [...f5EmotionRefs(cfg).entries()]]);
  if (_f5 && !_f5.dead) {
    if (_f5.key === key) return _f5.ready;
    killF5Worker('配置变了，重建');
  }
  const args = [p.script, '--serve', '--ref-audio', p.refAudio, '--ref-text-file', p.refTextFile,
    '--model-dir', p.modelDir, '--device', device, '--nfe', String(Number(cfg.nfe) || 32)];
  // 8G 显存要跟 Ollama 共用：模型常驻 CPU，合成时才搬 GPU（配合 run() 里的让显存/预热）
  if (cfg.offload !== false) args.push('--offload');
  const proc = spawn(p.python, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: p.libDir, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, // 模型镜像 HF_ENDPOINT 由部署者自行设置
  });
  registerWorkerPid(proc.pid);
  proc.on('exit', () => unregisterWorkerPid(proc.pid));
  const rl = readline.createInterface({ input: proc.stdout });
  const w = { key, proc, rl, dead: false, pending: null, device: '' };
  // 短命脚本（cli/探针）别被 worker 挂住；等回复时再 ref
  const refPipes = () => { for (const s of [proc.stdin, proc.stdout, proc.stderr]) { try { s?.ref?.(); } catch { /* */ } } };
  const unrefPipes = () => { for (const s of [proc.stdin, proc.stdout, proc.stderr]) { try { s?.unref?.(); } catch { /* */ } } };
  try { proc.unref(); unrefPipes(); } catch { /* */ }
  w.refPipes = refPipes;
  w.unrefPipes = unrefPipes;
  try { refPipes(); } catch { /* */ }
  w.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { w.dead = true; killF5Worker('启动超时'); reject(new Error('F5 worker 启动超时')); }, 120000);
    w._ok = (v) => { clearTimeout(timer); resolve(v); };
    w._fail = (e) => { clearTimeout(timer); reject(e); };
  }).finally(() => { try { unrefPipes(); } catch { /* */ } });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(String(line)); } catch { return; }
    if (msg.ready) { w.device = msg.device; w._ok?.(msg); return; }
    const pend = w.pending;
    if (pend) { w.pending = null; clearTimeout(pend.timer); w.unrefPipes?.(); pend.resolve(msg); }
  });
  proc.stderr?.on('data', (d) => {
    for (const s of String(d).split(/\r?\n/)) {
      const t = s.trim();
      if (!t || /it\/s|UserWarning|FutureWarning|warnings\.warn|flash attention|^\s*$/.test(t)) continue;
      log('speech', `f5: ${t.slice(0, 160)}`);
    }
  });
  proc.on('error', (e) => { w.dead = true; w._fail?.(e); if (_f5 === w) _f5 = null; });
  proc.on('exit', (code) => {
    w.dead = true;
    w._fail?.(new Error(`F5 worker 退出（code ${code}）`));
    if (w.pending) { const pend = w.pending; w.pending = null; clearTimeout(pend.timer); pend.resolve({ ok: false, error: `worker 退出（code ${code}）` }); }
    if (_f5 === w) { _f5 = null; log('speech', `F5 worker 退出（code ${code}）`); }
  });
  _f5 = w;
  log('speech', `F5 worker 启动中（device=${device}，参考音频 ${path.basename(p.refAudio)}）`);
  return w.ready;
}

let _f5Queue = Promise.resolve();
function f5WorkerCall(req, timeout = 120000) {
  const exec = () => {
    const w = _f5;
    if (!w || w.dead) return Promise.reject(new Error('F5 worker 没起来'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { w.pending = null; w.unrefPipes?.(); killF5Worker('合成超时'); reject(new Error('F5 合成超时')); }, timeout);
      w.pending = { resolve, reject, timer };
      try {
        w.refPipes?.();
        w.proc.stdin.write(JSON.stringify(req) + '\n');
      } catch (e) { clearTimeout(timer); w.pending = null; w.unrefPipes?.(); reject(e); }
    });
  };
  const next = _f5Queue.then(exec, exec);
  _f5Queue = next.catch(() => { /* 失败不影响后面 */ });
  return next;
}

/** 预热：服务启动时把 F5 模型加载好（首次加载 ~8s，别让使用者第一句等） */
export function warmF5() {
  try {
    const cfg = loadSpeechCfg();
    if (!cfg?.f5 || cfg.f5.enabled === false) return;
    ensureF5Worker(cfg.f5).catch((e) => log('speech', `F5 预热没成（会回退 Piper+RVC）：${String(e.message).slice(0, 120)}`));
  } catch { /* 预热失败不影响功能 */ }
}

/** 预热：服务启动时把 F5（首选）和 RVC（兜底）都在后台加载好 */
export function warmVoice() {
  warmF5();
  warmRvc();
}

/**
 * 【Stage 2.3】内存守护：内存极度紧张时，真正杀掉 F5/RVC 这两个重量级 python worker，
 * 把约 1.3GB 显存/内存让出来。被 brain.onTtsGuard 的 onSuspend 钩子调用。
 * 只杀模型语音 worker，不影响 SAPI/ Piper（系统语音仍可用）。
 */
export function releaseModelVoiceWorkers(reason = '') {
  try {
    if (_f5 && _f5.proc) { killF5Worker(reason || '内存守护'); }
    if (_rvc && _rvc.proc && !_rvc.dead) {
      try { _rvc.proc.kill(); } catch { /* ignore */ }
      _rvc = null;
    }
    log('speech', `TTS 内存守护：已释放模型语音 worker（F5/RVC）${reason ? '（' + reason + '）' : ''}`);
  } catch (e) { log('speech', `TTS 内存守护释放失败：${String(e.message).slice(0, 120)}`); }
}

/** 【Stage 2.3】内存恢复后重新预热 F5/RVC worker（被 brain.onTtsGuard 的 onResume 钩子调用） */
export function resumeModelVoiceWorkers() {
  try {
    const cfg = loadSpeechCfg();
    if (!cfg?.f5 || cfg.f5.enabled === false) return;
    warmVoice();
    log('speech', 'TTS 内存守护：内存恢复，已重新预热 F5/RVC 语音 worker');
  } catch (e) { log('speech', `TTS 内存守护恢复失败：${String(e.message).slice(0, 120)}`); }
}

/** 播放一个 wav 文件（用 System.Media.SoundPlayer，不依赖外部播放器） */
async function playWav(file, volume = 100, timeout = 120000) {
  const f = String(file).replace(/'/g, "''");
  const script = `
Add-Type -AssemblyName System;
Add-Type -AssemblyName System.Windows.Forms;
\$f = '${f}';
if (Test-Path \$f) {
  \$p = New-Object System.Media.SoundPlayer(\$f);
  \$p.PlaySync();
}
`;
  await ps(script, timeout);
}

/**
 * 合成一段「源音频」（给 RVC 当输入，或作为 SAPI 直出的产物）。
 * 优先用 Piper 神经 TTS（人声自然、停顿正常），不可用再退 SAPI。
 * 返回 { ok, file, engine }。失败返回 { ok:false }。
 */
async function makeSourceWav(text, lang, rate, prosody, { piper = true } = {}) {
  const file = path.join(OUT_DIR, `src-${Date.now()}.wav`);
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* 已存在 */ }
  // 源音频就带着情绪韵律 —— RVC 转换会**继承源音频的语调**，
  // 所以语气在这一步定下来，后面再由 rvcPitch 微调音高。
  if (piper) {
    const r = await piperSynth(text, file, lang, prosody);
    if (r?.ok) return { ok: true, file: r.file, engine: 'piper' };
  }
  const script = speakScript({ outFile: file, voice: undefined, lang, rate, volume: 100, prosody, rawText: text });
  try {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    let err = '';
    // 超时按字数算：SAPI 中文约 3.8 字/秒，长文本固定 180s 会被拦腰砍断
    const tmo = Math.max(120000, Math.ceil(String(text).length * 450) + 30000);
    await new Promise((resolve, reject) => {
      const child = execFile(PS, [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
      ], { timeout: tmo, windowsHide: true, maxBuffer: 1024 * 1024 * 4 },
        (e, so, se) => { err = String(se || ''); (e ? reject(e) : resolve()); });
      child.stdin?.end(text, 'utf8');
    });
    if (err && err.trim()) log('speech', `合成脚本有话说：${err.trim().slice(0, 160)}`);
    return { ok: fs.existsSync(file), file };
  } catch { return { ok: false }; }
}

/**
 * 从文本粗粒度猜语言（够挑语音用，不追求精确）。
 * 含 CJK（中日韩统一表意文字 / 日文假名 / 韩文）→ 'zh'（中文语音念日文韩文也比英文语音念中文强太多）；
 * 否则含拉丁字母 → 'en'；其它回退 'zh'。
 */
export function detectLang(text) {
  const t = String(text || '').trim();
  if (/[㐀-鿿一-鿿豈-﫿぀-ヿ가-힯]/.test(t)) return 'zh';
  // 纯拉丁：只有「够像一句英文」才判 en；歌名/专有名词/零散单词（如 "like a star"）按中文会话处理，
  // 避免一个英文歌名就把整段回复切成英文。
  const words = (t.match(/[A-Za-z]+/g) || []);
  if (words.length >= 4 || (words.length >= 3 && /[.!?]$/.test(t))) return 'en';
  return 'zh';
}

export function isAvailable() {
  return fs.existsSync(PS);
}

/** 把 PowerShell 脚本编码后执行，彻底避开中文/引号转义问题 */
async function ps(script, timeout = 120000) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileP(PS, [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
  ], { timeout, windowsHide: true, maxBuffer: 1024 * 1024 * 4 });
  return String(stdout || '').trim();
}

/**
 * 挑一个合适的语音。
 * @param {string} want 显式指定的语音名（使用者点名就不自动挑）
 * @param {string} lang 期望语言：zh / en / ja / ko，缺省按 zh 兜底
 */
function pickVoiceScript(want, lang) {
  if (want) return `$v = '${String(want).replace(/'/g, "''")}';`;
  // 不同系统装的中文/英文语音名字不一样，用正则兜底匹配。
  // 注意：很多英文语音的名字里不带 en-US（如 "Microsoft Zira Desktop"），
  // 语言区域才是 en-US —— 所以「语音名」和「区域」都要比，否则英文会退化成中文语音念。
  const map = {
    en: /English|en[-_]?US|en[-_]?GB/i,
    ja: /Japanese|ja[-_]?JP/i,
    ko: /Korean|ko[-_]?KR/i,
    zh: /Huihui|Yaoyao|Kangkang|Xiaoxiao|Chinese|zh[-_]?CN|zh[-_]?Hans|zh[-_]?TW|Microsoft.*Zh/i,
  };
  const re = map[lang] || map.zh;
  return `
$voices = $s.GetInstalledVoices() | ForEach-Object { @{ Name = $_.VoiceInfo.Name; Culture = [string]$_.VoiceInfo.Culture } };
$match = $voices | Where-Object { ($_.Name -match '${re.source}') -or ($_.Culture -match '${re.source}') } | Select-Object -First 1;
$v = if ($match) { $match.Name } elseif ($voices) { $voices[0].Name } else { '' };
`;
}

// ---------------- 分段音频拼接（2026-10-31 任务七）----------------
// 段内情绪转折会产生多条 wav；这里直接在 Node 里拼 RIFF，不依赖 ffmpeg/外部进程。
// 只拼接同格式的 PCM16 / FLOAT32；格式不一致或解析失败 → 返回 false，调用方退「整段重合成」。

/** 解析 wav 的 fmt + data；不是合法 RIFF/WAVE 返回 null */
function readWavChunks(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    const end = Math.min(buf.length, start + size);
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        sampleRate: buf.readUInt32LE(start + 4),
        bits: buf.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(start, end);
    }
    off = start + size + (size & 1);
  }
  if (!fmt || !data) return null;
  return { ...fmt, data };
}

/**
 * 把多个 wav 按顺序拼成一个，段间插入 gapMs 毫秒静音（默认 150ms，防爆音）。
 * @returns {boolean} 成功 true；格式不支持/不一致/写盘失败 false（调用方兜底）
 */
export function mergeWavFiles(files, outFile, gapMs = 150) {
  try {
    const infos = (files || []).map((f) => readWavChunks(f));
    if (!infos.length || infos.some((x) => !x)) return false;
    const first = infos[0];
    const same = (x) => x.format === first.format && x.channels === first.channels
      && x.sampleRate === first.sampleRate && x.bits === first.bits;
    if (!infos.every(same)) return false;
    const bytesPerSample = first.bits / 8;
    if (!((first.format === 1 && first.bits === 16) || (first.format === 3 && first.bits === 32))) return false;
    const blockAlign = first.channels * bytesPerSample;
    if (!blockAlign || !first.sampleRate) return false;
    const gapFrames = Math.round(first.sampleRate * Math.min(300, Math.max(0, Number(gapMs) || 0)) / 1000);
    const gap = Buffer.alloc(gapFrames * blockAlign);   // 全 0 = 静音（PCM 和 float 都成立）
    const chunks = [];
    let dataLen = 0;
    infos.forEach((x, i) => {
      chunks.push(x.data);
      dataLen += x.data.length;
      if (i < infos.length - 1) { chunks.push(gap); dataLen += gap.length; }
    });
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + dataLen, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(first.format === 3 ? 3 : 1, 20);
    header.writeUInt16LE(first.channels, 22);
    header.writeUInt32LE(first.sampleRate, 24);
    header.writeUInt32LE(first.sampleRate * blockAlign, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(first.bits, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(dataLen, 40);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, Buffer.concat([header, ...chunks]));
    return fs.existsSync(outFile) && fs.statSync(outFile).size > 44;
  } catch (e) {
    log('speech', `拼接 wav 失败：${String(e.message).slice(0, 120)}`);
    return false;
  }
}

/**
 * 段内情绪转折：按 [sad]/[happy]… 逐段合成，段间插 150ms 静音拼成一条。
 * 任何一步失败 → 剥离标签、用基础 PAD 情绪整段重合成（绝不把标签念出来）。
 */
async function runSegmented(action, args, parsed) {
  const parts = [];
  let mergedFile = '';
  const cfg = loadSpeechCfg();
  const wantVram = isModelVoice(args.voice || cfg.defaultVoice) && args.sapiOnly !== true;
  let freed = 0;
  if (wantVram) {
    try {
      const th = await import('../engine/throttle.mjs');
      freed = await th.freeOllamaVramForTts?.() || 0;
    } catch { /* 让不动显存就算了，F5 自己也会处理 */ }
  }
  try {
    for (let i = 0; i < parsed.segments.length; i++) {
      const seg = parsed.segments[i];
      const segFile = path.join(OUT_DIR, `seg-${process.pid}-${Date.now()}-${i}.wav`);
      const r = await run(action === 'say' ? 'toFile' : action, {
        ...args,
        file: segFile,
        text: seg.text,
        emotion: seg.emotion || args.emotion,
        _segmented: true,
      });
      if (!r?.ok || !r.file || !fs.existsSync(r.file)) {
        throw new Error(r?.error || `第 ${i + 1} 段没有产出音频`);
      }
      parts.push(r.file);
    }
    mergedFile = action === 'toFile'
      ? (args.file || path.join(OUT_DIR, `say-${Date.now()}.wav`))
      : path.join(OUT_DIR, `seg-merged-${Date.now()}.wav`);
    if (!mergeWavFiles(parts, mergedFile, 150)) throw new Error('分段音频拼接失败');
    log('speech', `段内情绪合成 ${parsed.segments.length} 段 → ${path.basename(mergedFile)}（段间 150ms）`);
    if (action === 'toFile') {
      return { ok: true, chars: parsed.clean.length, file: mergedFile, engine: 'segments', segments: parsed.segments.length };
    }
    await playWav(mergedFile, Number(args.volume ?? 100), Math.max(120000, parsed.clean.length * 450 + 30000));
    try { fs.unlinkSync(mergedFile); } catch { /* 删不掉下次清理 */ }
    return { ok: true, chars: parsed.clean.length, engine: 'segments', segments: parsed.segments.length };
  } catch (e) {
    log('speech', `段内情绪合成失败（${String(e.message).slice(0, 120)}）→ 剥离标签、整段按基础情绪重合成`);
    return await run(action, { ...args, text: parsed.clean, _segmented: true });
  } finally {
    for (const f of parts) { try { fs.unlinkSync(f); } catch { /* 占着就下次清 */ } }
    if (freed) {
      try {
        const th = await import('../engine/throttle.mjs');
        th.preloadOllamaAfterTts?.(1500);
      } catch { /* 预热失败下次聊天自己加载 */ }
    }
    sweepPrefix(OUT_DIR, 'seg-', 20);
  }
}

export async function run(action, args = {}) {
  if (!isAvailable()) return { ok: false, error: '找不到 PowerShell，无法发声' };

  if (action === 'voices') {
    try {
      const out = await ps(`
Add-Type -AssemblyName System.Speech;
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;
$s.GetInstalledVoices() | ForEach-Object {
  $i = $_.VoiceInfo;
  Write-Output ($i.Name + '|' + $i.Culture + '|' + $i.Gender + '|' + $i.Age)
};
$s.Dispose();
`, 60000);
      const voices = out.split('\n').filter(Boolean).map((l) => {
        const [name, culture, gender, age] = l.split('|');
        return { name, culture, gender, age };
      });
      return { ok: true, voices };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 300), voices: [] };
    }
  }

  if (action !== 'say' && action !== 'toFile') {
    return { ok: false, error: `未知动作：${action}` };
  }

  let text = String(args.text || '').trim();
  if (!text) return { ok: false, error: '没有要说的文字' };
  if (text.length > 3000) return { ok: false, error: `太长了（${text.length} 字），一次最多 3000 字` };

  // 段内情绪标签（2026-10-31 任务七）：先解析再合成，标签本身绝不进 TTS。
  // 多段 → 逐段合成 + 150ms 静音拼接；单段/无标签/解析失败 → 走原来的整段合成。
  const parsed = parseEmotionSegments(text);
  text = parsed.clean || stripEmotionTags(text);
  if (!text) return { ok: false, error: '只有情绪标签，没有可念的文字' };
  if (parsed.segments.length > 1 && args._segmented !== true) {
    return await runSegmented(action, args, parsed);
  }
  // 只有一个情绪标签（例如 [sad]呜…… 没闭合）→ 这一段也按该情绪念
  if (parsed.segments.length === 1 && parsed.segments[0].emotion) {
    args = { ...args, emotion: parsed.segments[0].emotion };
  }

  // 语言：优先级 = 显式参数 > 配置（speech.lang）> 按文本自动判断。
  // 这一层交给 engine/speechlang.mjs —— 「她说什么语言」是一套独立设置，
  // 跟「她听你说话的语言」（listening.lang）互不干涉。
  const langInfo = args.lang
    ? { lang: String(args.lang).toLowerCase(), source: 'arg', reason: '调用方指定' }
    : speechlang.resolveLang(text, args.inputLang || '');
  let lang = langInfo.lang;
  // 降级要说得出来：指定的语种本机没语音 → 明确告诉，不装糊涂。
  let fallbackNote = '';
  if (ttsSuspended) {
    fallbackNote = '内存紧张且走云端，已暂停语音克隆（F5/RVC），改用系统语音';
    log('speech', 'TTS 内存守护：语音克隆已暂停，本句走系统 SAPI 以释放显存/内存');
  }
  if (!args.lang) {
    const v = await speechlang.voiceFor(lang);
    if (!v.ok && lang !== 'zh') {
      const fb = await speechlang.voiceFor(speechlang.detectTextLang(text) || 'zh');
      if (fb.ok) {
        fallbackNote = `${v.why}，这次改用${speechlang.langName(fb.voice === '' ? 'zh' : (lang === 'auto' ? 'zh' : lang))}念`;
        lang = speechlang.detectTextLang(text) || 'zh';
        log('speech', `语音降级：${v.why} → 改用${lang}`);
      }
    }
  }

  // 发声是「对外输出」，总闸拉下时必须闭嘴
  const v = gate.check(`speech ${action}`, { level: 'read' });
  if (!v.ok) return { ok: false, blocked: true, reason: v.reason };

  const rateN = Number(args.rate ?? 0);
  const rate = Number.isFinite(rateN) ? Math.max(-10, Math.min(10, rateN)) : 0;
  const volN = Number(args.volume ?? 100);
  const volume = Number.isFinite(volN) ? Math.max(0, Math.min(100, volN)) : 100;
  // 语气：离散情绪（底色）× PAD（此刻的劲儿）决定语速/音高/音量
  const prosody = prosodyFor(args.emotion, args.pad);
  if (args.pad || args.emotion) log('speech', `语气 ${args.emotion || 'neutral'}｜PAD p=${Number(args.pad?.p || 0).toFixed(2)} a=${Number(args.pad?.a || 0).toFixed(2)} → rate=${prosody.rate}% pitch=${prosody.pitch}% f5speed=${prosody.f5Speed} f5pitch=${prosody.f5Pitch}`);

  // 解析有效声音：显式指定优先，否则用 soul.json 里的默认声音。
  // sapiOnly=true：调用方明确要求「只走系统语音」（例如不插电省电策略），
  // 不能让空字符串回落到 defaultVoice=voicepack 又偷偷跑 RVC。
  const cfg = loadSpeechCfg();
  // 【Stage 2.3】内存极度紧张（≥90%）且走云端时，brain 已暂停 TTS 语音克隆：
  // 这里把模型语音（F5/RVC）强制退回系统 SAPI，不再 spawn 重量级 worker，释放显存/内存。
  const ttsSuspended = brain.isTtsSuspended();
  const forceSapi = args.sapiOnly === true || ttsSuspended;
  // 2026-10-31 需求：模型语音（自定义音色/F5）失败时**不要自动回退到别的语音**，
  // 直接报失败原因，由 QQ 侧发一条「语音失败」的说明。soul.json → speech.strict=true。
  const strictVoice = cfg.strict !== false && !forceSapi;
  const failVoice = (engine, why) => ({
    ok: false, failed: true, engine, voice,
    error: `${engine} 语音合成失败：${String(why || '未知原因').slice(0, 160)}`,
  });
  const voice = forceSapi ? (args.voice || '') : (args.voice || cfg.defaultVoice || undefined);
  const speechTimeout = (t) => Math.max(120000, Math.ceil(String(t).length * 450) + 30000);

  // 模型语音（如 voicepack）→ 优先 F5 声音克隆；strict 模式下失败就报错，不再降级
  if (isModelVoice(voice)) {
    // ① F5-TTS 克隆：直接用自定义音色原声当参考，音色+语气一起生成（2026-10-30 起主用）
    if (!f5Available(cfg.f5)) {
      if (strictVoice) return failVoice('F5', '克隆引擎不可用（模型/依赖没就绪）');
    } else {
      const f5Out = action === 'toFile'
        ? (args.file || path.join(OUT_DIR, `f5-${Date.now()}.wav`))
        : path.join(OUT_DIR, `f5-${Date.now()}.wav`);
      let freed = 0;
      try {
        // 8G 显存要跟 Ollama 共用：合成前先让 Ollama 卸模型，合成后预热回来。
        // 分段合成（_segmented）由 runSegmented 统一让一次显存，这里不重复搬。
        if (args._segmented !== true) {
          const th = await import('../engine/throttle.mjs').catch(() => null);
          if (th?.freeOllamaVramForTts) freed = await th.freeOllamaVramForTts();
        }
        await ensureF5Worker(cfg.f5);
        const norm = normalizeForSpeech(text) || String(text).trim();
        // F5：speed 控制语速、pitch 交给 worker 内部 torchaudio 变调（F5 自身没有 pitch 参数）
        // 迭代 4：按情绪带参考对（语气真的会变），没配参考的情绪退回默认参考
        const refPick = f5RefFor(args.emotion, f5EmotionRefs(cfg.f5 || {}));
        // 情绪已经在参考音频里了，再叠大倍率语速就是「双重情绪」→ 拖腔怪调。
        // 有情绪参考时只保留 ±5% 的 PAD 微调；没参考（默认旁白）才保留原来的 0.83~1.12 全幅。
        let f5Speed = refPick ? Math.min(1.05, Math.max(0.95, prosody.f5Speed)) : prosody.f5Speed;
        // 说话整体升调（2026-10-31 使用者要求「说话的一起改」，跟翻唱 +3 对齐）：
        // speech.f5.pitchShift = 半音数，叠在情绪变调之上；0 = 不变（旧行为）。
        const f5Shift = Math.max(-12, Math.min(12, Number(cfg.f5?.pitchShift) || 0));
        // 音色风格（迭代 11/14）：按情绪取 {pitch, formant, speed}——音色保持默认参考（初始版），
        // 只给「难过」做情绪化：降 1 半音 + 语速 0.85（使用者 2026-10-31 定）。其他情绪全中性。
        const styles = (cfg.f5 && cfg.f5.styles) || {};
        const style = styles[String(args.emotion || '').toLowerCase()] || styles.calm || null;
        if (style && Number(style.speed) > 0) {
          f5Speed = Math.min(1.5, Math.max(0.5, Number(style.speed)));
        }
        const f5Pitch = Math.max(-12, Math.min(12, prosody.f5Pitch + (style ? Number(style.pitch) || 0 : f5Shift)));
        const f5Formant = style ? Math.max(0.85, Math.min(1.2, Number(style.formant) || 1.0)) : 1.0;
        const r = await f5WorkerCall({
          text: norm, out: f5Out, speed: f5Speed, pitch: f5Pitch, formant: f5Formant,
          ...(refPick ? { ref: refPick.key, ref_audio: refPick.audio, ref_text: refPick.text } : {}),
        }, 180000);
        if (r?.ok && fs.existsSync(f5Out)) {
          log('speech', `F5 克隆合成 ${r.ms}ms（${r.dur}s${r.ref ? `，参考 ${r.ref}` : ''}，speed=${f5Speed.toFixed(3)}${f5Pitch ? `，pitch=${f5Pitch > 0 ? '+' : ''}${f5Pitch}` : ''}${f5Formant !== 1 ? `，formant=${f5Formant}` : ''}）`);
          sweepPrefix(OUT_DIR, 'f5-', 30);
          if (action === 'toFile') {
            return { ok: true, chars: text.length, file: f5Out, engine: 'f5', voice, lang, langReason: langInfo.reason, fallbackNote };
          }
          await playWav(f5Out, volume, speechTimeout(text));
          log('speech', `${action}（F5 克隆·${voice}）：${text.slice(0, 40)}`);
          return { ok: true, chars: text.length, engine: 'f5', voice, lang, langReason: langInfo.reason, fallbackNote };
        }
        const why = r?.error || '没有产出文件';
        if (strictVoice) return failVoice('F5', why);
        log('speech', `F5 没成（${why}），回退 Piper+RVC`);
      } catch (e) {
        if (strictVoice) return failVoice('F5', e.message);
        log('speech', `F5 不可用（${String(e.message).slice(0, 100)}），回退 Piper+RVC`);
      } finally {
        // 合成结束：把刚才让出去的 Ollama 模型预热回来（延迟一点，避开模型搬回 CPU 的收尾）
        if (freed) {
          try {
            const th = await import('../engine/throttle.mjs');
            th.preloadOllamaAfterTts?.(1500);
          } catch { /* 预热失败下次聊天自己加载 */ }
        }
      }
    }
    if (!strictVoice) {
      const rvc = cfg.rvc || {};
      // 并行做两件互不依赖的事：合成源音频 + RVC worker 加载（冷启动 ~4s）。
      // 串行的话冷启动那句要白等 4 秒。
      const warm = ensureRvcWorker(rvc).catch(() => null);
      const src = await makeSourceWav(text, lang, rate, prosody); // 带语气/自然停顿的源音频，给 RVC 当输入
      await warm;
      if (src.ok) {
        const outWav = action === 'toFile'
          ? (args.file || path.join(OUT_DIR, `voicepack-${Date.now()}.wav`))
          : path.join(OUT_DIR, `voicepack-${Date.now()}.wav`);
        const ok = await rvcSynth(src.file, outWav, voice, rvc, prosody.rvcPitch);
        if (ok) {
          // 源文件使命完成：删掉它（不然每句留两份 wav，几个 G 很快就堆出来）
          try { if (src.file && src.file !== outWav) fs.unlinkSync(src.file); } catch { /* 占着就算了 */ }
          sweepPrefix(OUT_DIR, 'voicepack-', 30);
          sweepPrefix(OUT_DIR, 'src-', 10);
          if (action === 'toFile') {
            return { ok: true, chars: text.length, file: outWav, engine: 'rvc', voice, lang, langReason: langInfo.reason, fallbackNote, source: src.engine };
          }
          await playWav(outWav, volume, speechTimeout(text));
          log('speech', `${action}（RVC·${voice}·源 ${src.engine}）：${text.slice(0, 40)}`);
          return { ok: true, chars: text.length, engine: 'rvc', voice, lang, langReason: langInfo.reason, fallbackNote, source: src.engine };
        }
        // RVC 失败 → 用源音频兜底（不会崩，只是不是自定义音色声音）
        if (action === 'toFile') {
          const dest = args.file || src.file;
          try { if (dest !== src.file) fs.copyFileSync(src.file, dest); } catch { /* 用源文件本身 */ }
          return { ok: true, chars: text.length, file: dest, engine: `${src.engine}-fallback`, voice, lang, langReason: langInfo.reason, fallbackNote };
        }
        await playWav(src.file, volume, speechTimeout(text));
        return { ok: true, chars: text.length, engine: `${src.engine}-fallback`, voice, lang, langReason: langInfo.reason, fallbackNote };
      }
      // 连源音频都出不了，落到下面原路径再试一次
    } else {
      return failVoice('语音', '模型语音合成没有成功（strict 模式：不回退其它语音）');
    }
  }
  // 走到这：不是模型语音，或模型语音已回退 → 系统语音直出。
  // 但如果配了 Piper 源引擎，这一路也优先用 Piper（自然得多），失败再退 SAPI。
  const sapiVoice = isModelVoice(voice) ? undefined : voice;

  let outFile = null;
  if (action === 'toFile') {
    outFile = args.file || path.join(OUT_DIR, `say-${Date.now()}.wav`);
    try { fs.mkdirSync(path.dirname(outFile), { recursive: true }); } catch { /* 已存在 */ }
  }
  if (!forceSapi) {
    const piperOut = outFile || path.join(OUT_DIR, `say-${Date.now()}.wav`);
    const pr = await piperSynth(text, piperOut, lang, prosody);
    if (pr?.ok) {
      if (action === 'toFile') {
        return { ok: true, chars: text.length, file: piperOut, engine: 'piper', lang, langReason: langInfo.reason, fallbackNote };
      }
      await playWav(piperOut, volume, speechTimeout(text));
      log('speech', `${action}（Piper）：${text.slice(0, 40)}`);
      sweepPrefix(OUT_DIR, 'say-', 10);
      return { ok: true, chars: text.length, engine: 'piper', lang, langReason: langInfo.reason, fallbackNote };
    }
  }
  const script = outFile
    ? speakScript({ outFile, voice: sapiVoice, lang, rate, volume, prosody, rawText: text })
    : speakScript({ outFile: null, voice: sapiVoice, lang, rate, volume, prosody, rawText: text });

  try {
    // 文本走 stdin，不拼进命令行 —— 再长的中文也不会把脚本撑坏
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    await new Promise((resolve, reject) => {
      const child = execFile(PS, [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
      ], { timeout: speechTimeout(text), windowsHide: true, maxBuffer: 1024 * 1024 * 4 }, (err) => (err ? reject(err) : resolve()));
      child.stdin?.end(text, 'utf8');
    });
    log('speech', `${action}：${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`);
    return { ok: true, chars: text.length, lang, langReason: langInfo.reason, fallbackNote, ...(outFile ? { file: outFile } : {}) };
  } catch (e) {
    log('speech', `发声失败：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}
