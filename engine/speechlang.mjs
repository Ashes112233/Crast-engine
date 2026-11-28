// 说话语言 —— 「她用什么语言说」。
//
// 【为什么单独一个模块】
// 使用者 2026-10-30 明确要求「它的语言和识别我的声音记得要分开设置」，
// 现在这一条已经落成了三块互不干涉的配置：
//
//   说（她输出）  → soul.json → speech.lang      （本文件管这个）
//   听（她输入）  → soul.json → listening.lang  （engine/listening.mjs）
//   音色          → soul.json → speech.defaultVoice / speech.rvc
//
// 「她的语言」和「她听你说话的语言」是两件事：
//   · speech.lang=zh    → 她**说**中文（念诗、唱歌、发语音都用中文语音）
//   · listening.lang=zh → 她**听**你说话只认中文（识别更快更准）
// 两者互不影响，可以一边 zh 一边 auto。
//
// 【speech.lang 的三种取值】
//   auto（默认）→ 按文本内容自动判断：有汉字就用中文语音，有拉丁字母就用英文语音。
//                  最省心，也最不容易念错（中文语音念英文会很难听）。
//   zh / en / ja / ko / … → 强制用这一种语言的语音。
//                  使用者手动指定时用 —— 比如她要给使用者念一首英文诗。
//   follow       → 跟随使用者这次输入的语言（跟 auto 不同：auto 看文本，
//                  follow 看「使用者这句是用什么语言跟我说的」）。
//
// 【降级要说得出来】
// 机器上没装日文语音，使用者却指定 ja —— 这时候不能默默拿中文语音念
// （听着像日语其实是中文，越念越怪）。做法是：
//   · 挑语音时按「指定语言 → 文本实际语言 → 任何」三级回退；
//   · 回退了就**明确告诉使用者**「没装日文语音，这次用中文念了」，
//     而不是装得像没事发生。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, readJSON, writeJSON, log, soulTracked } from './store.mjs';

const execFileP = promisify(execFile);
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** 语种 → 中文名（给控制台看） */
export const LANG_NAMES = {
  auto: '自动（按文本判断）',
  follow: '跟随使用者这次的语言',
  zh: '中文',
  en: '英文',
  ja: '日文',
  ko: '韩文',
  yue: '粤语',
  ru: '俄文',
  fr: '法文',
  de: '德文',
  es: '西班牙文',
  pt: '葡萄牙文',
  it: '意大利文',
};

export function langName(code) {
  return LANG_NAMES[String(code || '').toLowerCase()] || String(code || '');
}

/** speech 段的可改项 */
const SETTABLE = {
  lang: 'langmode',        // auto / follow / zh / en / …
  defaultVoice: 'string',  // 音色名（voicepack / 空 = 系统语音）
  rate: 'number',          // 语速 -10 ~ 10
};

/** 语言模式只认这三种写法：auto / follow / 具体语种码 */
const LANG_MODE_RE = /^(auto|follow|[a-z]{2,3}(-[a-zA-Z]{2,4})?)$/i;

/** soul.json → speech 段 */
export function cfg() {
  let c = {};
  try { c = soulTracked().speech || {}; } catch { c = {}; }
  return {
    lang: c.lang || 'auto',
    defaultVoice: c.defaultVoice || '',
    rate: Number(c.rate) || 0,
    rvc: c.rvc || {},
  };
}

/**
 * 文本里是什么语言（粗判，够挑语音用）。
 * 含中日韩统一表意文字 / 假名 / 韩文 → zh
 * 含拉丁字母 → en
 * 其它 → 跟配置走
 */
export function detectTextLang(text) {
  const t = String(text || '');
  if (/[぀-ヿ가-힯一-鿿㐀-䶿]/.test(t)) return 'zh';
  if (/[A-Za-z]/.test(t)) return 'en';
  return '';
}

/**
 * 决定这一段用哪种语言念。
 * @param {string} text 要念的文本
 * @param {string} inputLang 使用者这次输入的语言（可选，给 follow 用）
 * @returns {{lang:string, source:string, reason:string}}
 *   source: 'config'（配置指定）/ 'text'（按文本自动）/ 'follow'（跟随使用者）/ 'default'
 */
export function resolveLang(text, inputLang = '') {
  const mode = String(cfg().lang || 'auto').toLowerCase();
  if (mode !== 'auto' && mode !== 'follow') {
    return { lang: mode, source: 'config', reason: `配置指定用${langName(mode)}念` };
  }
  if (mode === 'follow') {
    const l = String(inputLang || '').toLowerCase();
    if (l && l !== 'auto') {
      return { lang: l, source: 'follow', reason: `跟随使用者这次用的${langName(l)}` };
    }
  }
  const t = detectTextLang(text);
  if (t) {
    return { lang: t, source: 'text', reason: `按文本判断是${langName(t)}` };
  }
  return { lang: 'zh', source: 'default', reason: '文本看不出语种，默认中文' };
}

/** 系统里装了哪些语音（带缓存，避免每次都起 PowerShell） */
let _voices = { at: 0, list: [] };
const VOICE_TTL = 60_000;

export async function installedVoices(force = false) {
  if (!force && _voices.at && Date.now() - _voices.at < VOICE_TTL) return _voices.list;
  const script = `
Add-Type -AssemblyName System.Speech;
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;
$s.GetInstalledVoices() | ForEach-Object {
  $i = $_.VoiceInfo;
  Write-Output ($i.Name + '|' + [string]$i.Culture + '|' + [string]$i.Gender + '|' + [string]$i.Age)
};
$s.Dispose();
`;
  try {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFileP(PS, [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64,
    ], { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 });
    const list = String(stdout || '').split('\n').filter(Boolean).map((l) => {
      const [name, culture, gender, age] = l.split('|');
      return { name, culture, gender, age };
    });
    _voices = { at: Date.now(), list };
    return list;
  } catch {
    _voices = { at: Date.now(), list: [] };
    return [];
  }
}

/**
 * 这个语种在本机有没有语音。
 * @returns {{ok:boolean, voice?:string, why?:string}}
 */
export async function voiceFor(lang) {
  const want = String(lang || 'zh').toLowerCase();
  const list = await installedVoices();
  if (!list.length) return { ok: false, why: '读不到本机语音列表' };
  // 语种 → 语音名/区域的匹配式（跟发声插件里那套一致，但这里独立一份，
  // 免得发声插件改了这边跟着坏）
  const map = {
    en: /English|en[-_]?US|en[-_]?GB/i,
    ja: /Japanese|ja[-_]?JP/i,
    ko: /Korean|ko[-_]?KR/i,
    zh: /Huihui|Yaoyao|Kangkang|Xiaoxiao|Chinese|zh[-_]?CN|zh[-_]?Hans|zh[-_]?TW|Microsoft.*Zh/i,
    yue: /Cantonese|yue[-_]?HK|Hongkong/i,
    ru: /Russian|ru[-_]?RU/i,
    fr: /French|fr[-_]?FR/i,
    de: /German|de[-_]?DE/i,
    es: /Spanish|es[-_]?ES/i,
    pt: /Portuguese|pt[-_]?BR/i,
    it: /Italian|it[-_]?IT/i,
  };
  const re = map[want];
  if (!re) return { ok: false, why: `不认识的语种「${want}」` };
  const hit = list.find((v) => re.test(v.name) || re.test(v.culture));
  if (!hit) return { ok: false, why: `本机没装${langName(want)}的语音` };
  return { ok: true, voice: hit.name };
}

// ---------------- 控制台：查看 / 改 ----------------

function coerce(v, type) {
  if (type === 'number') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (type === 'langmode') {
    const s = String(v).trim();
    if (!LANG_MODE_RE.test(s)) return null;
    return s.toLowerCase();
  }
  return String(v);
}

/**
 * 改一项「说」侧的设置。
 * @param {'lang'|'defaultVoice'|'rate'} key
 */
export function set(key, value) {
  const type = SETTABLE[key];
  if (!type) {
    return { ok: false, error: `「${key}」不是能直接改的项。可改：${Object.keys(SETTABLE).join('、')}` };
  }
  const v = coerce(value, type);
  if (v === null) {
    const want = type === 'langmode' ? 'auto / follow / zh / en / ja / ko …'
      : type === 'number' ? '数字' : '字符串';
    return { ok: false, error: `「${value}」对 ${key} 来说不是合法值（要 ${want}）` };
  }
  if (key === 'rate' && (v < -10 || v > 10)) {
    return { ok: false, error: `语速要在 -10 ~ 10 之间（收到 ${v}）` };
  }
  const root = readJSON('soul.json', {}) || {};
  const speech = { ...(root.speech || {}) };
  speech[key] = v;
  root.speech = speech;
  writeJSON('soul.json', root, { backup: true });
  log('speech', `设置 speech.${key} = ${JSON.stringify(v)}`);
  return { ok: true, key, value: v };
}

/** 控制台 / status 用的一览（跟 listening 那份并排摆着） */
export async function status() {
  const c = cfg();
  const voices = await installedVoices();
  const hasVoicepack = (() => {
    try {
      const dir = path.join(ROOT, c.rvc.modelDir || 'Models/voices/voicepack');
      return fs.existsSync(dir) && fs.readdirSync(dir).some((f) => /\.pth$/i.test(f));
    } catch { return false; }
  })();
  return {
    ok: true,
    speaking: {
      lang: c.lang,
      langName: langName(c.lang),
      defaultVoice: c.defaultVoice || '（系统语音）',
      rate: c.rate,
      rvcEnabled: c.rvc?.enabled === true,
      rvcReady: hasVoicepack,
      voicesInstalled: voices.length,
      voiceNames: voices.map((v) => `${v.name}（${v.culture}）`),
    },
    _where: 'soul.json → speech 段（控制台：Soul.cmd speech set lang zh）',
  };
}

/** 命令行：node cli.mjs speech [set 键 值 | status] */
export async function main(argv = []) {
  const a = String(argv[0] || 'status').toLowerCase();
  if (a === 'set') {
    const key = String(argv[1] || '');
    const value = String(argv.slice(2).join(' '));
    const r = set(key, value);
    if (r.ok) {
      console.log(`已改：speech.${r.key} = ${JSON.stringify(r.value)}`);
      if (r.key === 'lang') {
        // auto / follow 是「模式」不是具体语种，没有对应的单一语音，不必去查；
        // 只有 zh / en / ja … 这种具体语种才去确认本机有没有对应语音。
        if (r.value !== 'auto' && r.value !== 'follow') {
          const v = await voiceFor(r.value);
          console.log(v.ok
            ? `  ${langName(r.value)}语音：${v.voice}`
            : `  ⚠ ${v.why} —— 这会儿会用回退语音念（会明确告诉你，不装糊涂）`);
        } else {
          console.log(`  ${langName(r.value)}：按文本/使用者输入动态选语音，无需绑定单一语音`);
        }
      }
    } else {
      console.log(`没改成：${r.error}`);
    }
    return r;
  }
  const s = await status();
  console.log('她说话这一侧（speech）：');
  console.log(`  说什么语言：${s.speaking.langName}（${s.speaking.lang}）`);
  console.log(`  默认音色：${s.speaking.defaultVoice}${s.speaking.rvcEnabled ? (s.speaking.rvcReady ? '（RVC 模型已就位）' : '（RVC 开关开着但模型没就位 → 会回退系统语音）') : ''}`);
  console.log(`  语速：${s.speaking.rate}`);
  console.log(`  本机语音：${s.speaking.voicesInstalled} 个${s.speaking.voicesInstalled ? '' : '（读不到）'}`);
  for (const v of s.speaking.voiceNames.slice(0, 12)) console.log(`    · ${v}`);
  console.log('\n改法：Soul.cmd speech set lang zh | set defaultVoice voicepack | set rate 1');
  console.log('注意：这一段只管「她说什么」。「她听你说话」是另一套：Soul.cmd sound set lang zh');
  return s;
}
