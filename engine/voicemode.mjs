// 语音模式 —— 「使用者点名了，她才开口」。
//
// 设计原则（使用者的原话：给它发声相关命令的时候再启用发声插件）：
//   1. 默认不发声。她跟使用者聊天就是打字，跟以前一模一样。
//   2. 使用者说一句「接下来请用语音进行对话」→ 语音模式开，之后每条回复都合成本地语音发过去。
//   3. 使用者说「切换回文本对话」→ 立刻关掉，回到打字。这个状态是**持久的**（写 voice.json），
//      重启也在，不会聊着聊着自己变回文字。
//   4. 无网络也一样：语音是本机合成（SAPI / 本地 RVC），不需要联网；
//      QQ 发不出去就落到桌宠气泡 + 本机朗读，逻辑跟有网时完全一致，只是换条路。
//   5. 不插电时优先遵循不插电逻辑：用电池就自动降级（默认 lite：只用系统语音、不跑模型转换、
//      限制长度），可以在 soul.json → voiceMode.onBattery 改成 off（干脆不发声）或 full（照跑）。
//
// 状态文件是根目录 voice.json（不在密室里，随时可以手改 / 删掉重置）。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, readJSON, writeJSON, soul, log, soulTracked } from './store.mjs';
import { stripEmotionTags } from './msg.mjs';

const execFileP = promisify(execFile);
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
// 状态文件：正常跑是根目录 voice.json。
// 回归测试用 SOUL_VOICE_STATE 指到临时副本 —— **测试绝不能碰使用者的真状态**。
// （以前 selftest 直接写真身，一旦中途退出没跑到「还原」那行，语音模式就永久卡在「开」，
//  之后每次 selftest 都读到 on=true → 还原成 true → 自我强化，使用者的每条回复都被改成语音。）
const STATE_FILE = process.env.SOUL_VOICE_STATE || 'voice.json';

// ---------------- 状态 ----------------

const DEFAULTS = { on: false, at: 0, by: '', reason: '', count: 0 };

/** soul.json → voiceMode 段的配置 */
export function cfg() {
  try { return soulTracked().voiceMode || {}; } catch { return {}; }
}

/** 语音模式这个功能开关：关掉之后连「接下来用语音」也不再响应（整个能力退场） */
export function enabled() {
  return cfg().enabled !== false;
}

export function load() {
  const s = readJSON(STATE_FILE, null);
  return { ...DEFAULTS, ...(s && typeof s === 'object' ? s : {}) };
}

function save(o) {
  try { writeJSON(STATE_FILE, o); } catch (e) { log('voice', `语音状态写不进去：${e.message}`); }
  return o;
}

export function isOn() {
  return load().on === true;
}

/** 打开 / 关闭语音模式，并记一笔（谁开的、什么时候、为什么） */
export function set(on, { by = '', reason = '' } = {}) {
  const cur = load();
  const next = {
    on: !!on,
    at: Date.now(),
    by: by || cur.by || '',
    reason: reason || '',
    count: Number(cur.count || 0) + 1,
    prevOn: cur.on === true,
  };
  save(next);
  log('voice', `语音模式 → ${next.on ? '开' : '关'}（by ${by || '未知'}${reason ? `；${reason}` : ''}）`);
  return next;
}

// ---------------- 命令识别 ----------------

// 「别念了 / 关闭语音 …」——凡是否定词跟语音同时出现，一律当关。
// 放在最前面是为了压住「把语音模式关掉」这种：里面有「语音模式」四个字，
// 只按正面词匹配会误判成「开」，使用者越说关她越念，非常招人烦。
const NEG_VOICE = /(不要|不用|不许|别|莫|停止|停下|关掉|关了|关闭|取消|去掉|换回|切回|切换回|切换成|改用|改回|回到|恢复|还是用)/;
// 语音词刻意收窄：光一个「读/念」会连「不要读书」都吞进来当关语音。
const VOICE_WORD = /(语音|发声|朗读|念(出来|给我|给|了|着|吧)|读出来)/;
// 「切换回文本对话」/「用文字吧」——点名回到文字。
// 必须带切换动词或语体词，否则「这个软件用文字识别」也会被当成「回到文字」。
const TEXT_MODE = /(切换回|切回|换回|改回|回到|恢复成|还是用|改用|用回)\s*(文字|文本|打字)|(文字|文本|打字)\s*(对话|聊天|回复|交流|模式|跟我|跟使用者|就好|吧)/;
// 正面点名开语音。注意：「念给我听 / 念出来 / 读出来 / 说给我听」不在这里 ——
// 那些是**一次性的**（使用者只想听这一条），归下面的 ONCE_*，放进来会把「念首歌给我听」误判成常开。
const ON_VOICE = /(用\s*语音|发\s*语音|说\s*语音|语音\s*(对话|聊天|回复|说|跟我|模式)|开口\s*说|发\s*我\s*语音|语音包)/;
// 疑问句不算指令：「你能发语音吗」是在问，不是在让她改。除非带「接下来/请/以后」这类明确指派。
const QUESTION = /[?？]|吗|呢|什么|怎么|怎样|为什么|能不能|能否|如何|可以吗/;
const IMPERATIVE = /(接下来|以后|以后都|请|帮我|给我|一直|都|开始|从现在)/;

// ---------------- 一次性口令：「念一下XX」「唱首歌」「这个字怎么读」 ----------------
//
// 使用者点名要她念/唱的时候，只把**这一条**念出来，不动常驻的语音模式 ——
// 他没说「以后都用语音」，念完就该回到打字，不然她会一直念下去招人烦。
//
// 必须排在常驻开关前面判：「念给我听一首诗」里有「念给我」，若按常驻规则会判成「开」，
// 使用者只想听这一首，结果她从此句句都念。
//
// 匹配刻意收窄：只认「动词 + 一下/一遍/量词/给我听」这种明确的「念一次」说法。
// 「唱歌」「读书」这类光秃秃的词不算（「我不喜欢唱歌」是在闲聊，不是在点歌）。
const ONCE_READ = /(念|朗读|朗诵|读)\s*(一下|一遍|一次|一念|一读|给我听|出来|给\s*我)/;
const ONCE_SING = /唱\s*(一)?\s*(首|个|段|支|句|曲|下|遍|次)/;
// 「这个字怎么读」「说一下这个词怎么念」「铿字怎么读：铿」——问读音，答案念出来才对。
// 不能只认句尾：「说一下这个字怎么读：铿」后面还挂着要念的字。
// 但要排除「你是怎么读书的」这类闲聊 —— 用「书/报/文件/懂/到」这些后缀挡掉。
const ONCE_HOWTO = /(怎么|怎样|咋)\s*(读|念|发音)(?!\s*(书|报|文件|文章|懂|到|完|的\s*(时|时候)))/;
const ONCE_HOWTO_MAXLEN = 30;

/** 这句话是不是「就念这一条」的一次性口令 */
function isOnce(t) {
  if (ONCE_READ.test(t)) return true;
  if (ONCE_SING.test(t)) return true;
  if (t.length <= ONCE_HOWTO_MAXLEN && ONCE_HOWTO.test(t)) return true;
  return false;
}

/** 抽出使用者要她念/唱的是什么（给他塞进提示词，让她知道该念哪一段） */
export function subjectOf(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  let s = t
    .replace(/^(那个|那么|请|帮我|麻烦|给我|来|再|你|能不能|可以)/, '')
    .replace(/^(说一下|讲一下|说说|说下|告诉我|说)\s*/, '')
    .replace(/^(念|朗读|朗诵|读|唱)\s*/, '')
    .replace(/^(一下|一遍|一次|一念|一读|[一下遍次]|一?\s*[首个段支句曲])\s*/, '')
    .replace(/(给我听|给我|听听|听|出来|一下|一遍|一次)$/g, '')
    .replace(/[。！？?！，,、\s]+$/g, '')
    .trim();
  // 「说一下这个字怎么读：铿」→ 主语是「这个字：铿」，去掉问法本身
  // （「这个/那个」留着：它们是主语的一部分，「这个字」比光一个「字」清楚）
  s = s.replace(/(怎么|怎样|咋)\s*(读|念|发音)/, '').replace(/(怎么|怎样|咋)$/, '').replace(/^[:：\s]+/, '').trim();
  // 「唱首歌」剥完只剩「歌/曲」——那不是曲目，等于没点名；单字也说不清是什么，都别塞给模型
  if (/^(歌|曲|歌儿|首歌|个歌|段歌|支歌)$/.test(s)) return '';
  return s.length >= 2 && s.length <= 60 ? s : '';
}

/**
 * 这句话是不是在切换/触发语音。
 * @returns {'on'|'off'|'once'|null}  once = 只念这一条，不改常驻状态
 */
export function parse(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const once = isOnce(t);
  // 关：否定词 + 语音词（顺序不限）。「不要念一下」里有「念一下」，先让否定压住一次性
  if (NEG_VOICE.test(t) && (VOICE_WORD.test(t) || once)) return 'off';
  // 关：点名文字/文本（「切换回文本对话」这类里面没有「语音」二字）
  if (TEXT_MODE.test(t)) return 'off';
  // 一次性：念一下 / 唱首歌 / 这个字怎么读
  if (once) return 'once';
  // 问句（且没有明确指派）→ 不当指令，让她正常回答就好
  if (QUESTION.test(t) && !IMPERATIVE.test(t)) return null;
  // 开
  if (ON_VOICE.test(t)) return 'on';
  return null;
}

// ---------------- 一次性朗读的请求（挂在下一轮回复上）----------------
//
// 使用者说「念一下XX」时，不能就地 return 一句「好」—— 他要的是**内容被念出来**。
// 所以这里只记一个待办，等这一轮真正生成出回复后，由 process() 的出口把「这条要念」
// 挂到输出上，再交给通道层去合成。两分钟内没产出回复就自动作废，不会一直挂着。
let _once = { at: 0, subject: '' };
const ONCE_TTL = 120000;

export function requestOnce(subject = '') {
  _once = { at: Date.now(), subject: String(subject || '').slice(0, 60) };
  log('voice', `一次性朗读：使用者点名念/唱${_once.subject ? `（${_once.subject}）` : ''}`);
  return _once;
}

// ---------------- 「念你刚说的那句」----------------
//
// 2026-10-30 实测踩的坑：使用者说「念一下你刚刚发的这句」，她**又自己另说了一句**
// （念出来的是「活在这台电脑里呢。」这种自我介绍），使用者听到的完全是另一句话 ——
// 「莫名其妙」。原因：一次性朗读只记了「主语」，正文还是让模型重新生成。
//
// 现在：她自己的每一句回复都留底（setLastReply），
// 使用者要是让她「念你刚说的/上一句/刚才那句」，就**原样把她上一句念出来**，
// 不让模型另起一句。

/** 她自己最近说过的一句（给「念你刚说的那句」用） */
let _lastReply = { at: 0, text: '' };
export function setLastReply(text) {
  const t = String(text || '').trim();
  if (!t) return;
  _lastReply = { at: Date.now(), text: t.slice(0, 1200) };
}
export function lastReply() {
  // 只认最近 30 分钟内的；更早的早就不是「刚刚」了
  return _lastReply.at && Date.now() - _lastReply.at < 30 * 60 * 1000 ? _lastReply.text : '';
}

/** 主语是不是在指「她自己刚说的那句话」 */
export function isSelfReference(subject) {
  const s = String(subject || '').trim();
  if (!s) return false;
  // 「你刚说的这句」「刚才那句」「上一句」「你最后发的那条」…
  return /(刚(才)?(说|发|讲|念)的|刚(才)?发的那|上一(句|条|段)|上句话|刚才(说|发|讲|念)的|刚才那(句|条|个)|刚刚那(句|条|个)|最后(说|发)的那(句|条)|你(刚|刚才)(说|发)的|自己(刚|刚才)(说|发)的|你上面(说|发)的)/.test(s);
}
/** 看一眼有没有待办的一次性朗读（不消费） */
export function peekOnce() {
  return _once.at && Date.now() - _once.at < ONCE_TTL ? { ..._once } : null;
}
/** 取出并清掉待办（产出一条回复后调用，一条口令只念一次） */
export function takeOnce() {
  const o = peekOnce();
  if (o) _once = { at: 0, subject: '' };
  return o;
}

/** 使用者点名时的应答语（她自己承认这次切换，别让模型去猜） */
export function ackFor(on) {
  return on
    ? (cfg().ackOn || '好，接下来我用语音跟使用者说～想换回打字随时说一声。')
    : (cfg().ackOff || '好，那我回到打字跟使用者说。');
}

// ---------------- 电源（不插电）----------------

let _bat = { at: 0, onBattery: false };

/**
 * 现在是不是用电池（没插交流电）。
 * 读不到电池（台式机 / WMI 不可用）一律当插电 —— 跟 soul-autostart.ps1 里的约定一致：
 * 宁可多干一点，也不能因为读不到状态就把她憋成哑巴。
 * 结果缓存 60 秒：一条消息查一次 WMI 太重，而电源状态不会一分钟内来回跳。
 */
export async function onBattery(force = false) {
  if (!force && _bat.at && Date.now() - _bat.at < 60000) return _bat.onBattery;
  let v = false;
  try {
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

// ---------------- 决策 ----------------

/**
 * 这一轮要不要发声、用什么发声。
 * @returns {{speak:boolean, on:boolean, onBattery:boolean, engine:string, voice:string, reason:string, maxChars:number}}
 */
export async function plan({ online = true, once = false } = {}) {
  const st = load();
  const c = cfg();
  const bat = await onBattery();
  const defaultVoice = (() => { try { return soulTracked().speech?.defaultVoice || ''; } catch { return ''; } })();
  const rvcOn = (() => { try { return soulTracked().speech?.rvc?.enabled === true; } catch { return false; } })();
  const base = {
    on: st.on === true,
    once: once === true,
    onBattery: bat,
    online,
    speak: false,
    engine: 'sapi',
    voice: rvcOn ? defaultVoice : '',
    // 一次性朗读（念首诗、唱首歌）内容通常比日常回话长，上限单独放宽一点
    maxChars: once ? (Number(c.maxCharsOnce) || 1200) : (Number(c.maxChars) || 600),
    reason: '',
  };
  if (!enabled()) return { ...base, speak: false, voice: '', reason: '语音模式在配置里被关掉了（voiceMode.enabled = false）' };
  if (!base.on && !base.once) return { ...base, reason: '语音模式没开（使用者没点名，她默认打字）' };

  // 不插电时优先遵循不插电逻辑：默认 lite（省电），可配成 off / full。
  // 一次性口令也一样受电源策略管 —— 使用者说过不插电时优先省电。
  const pol = String(c.onBattery || 'lite').toLowerCase();
  if (bat && pol === 'off') {
    return { ...base, speak: false, voice: '', reason: '用电池期间按电源策略不发声（voiceMode.onBattery = off）' };
  }
  if (bat && pol !== 'full') {
    // lite：只用系统语音，不启动 RVC（那要拉起 Python + 显卡，电池扛不住）；长话也少念点。
    return { ...base, speak: true, engine: 'sapi', voice: '', lite: true, maxChars: Math.min(base.maxChars, 200), reason: '用电池：只走系统语音、不跑模型转换' };
  }
  return {
    ...base,
    speak: true,
    engine: rvcOn ? 'rvc' : 'sapi',
    reason: base.once && !base.on
      ? (bat ? '用电池：使用者点名念这一条' : '使用者点名念这一条（念完回到打字）')
      : (bat ? '用电池：按配置照常合成' : '插电：按配置合成'),
  };
}

// ---------------- 与「听」的互斥 ----------------

// 她正在本机念出声的那十几秒里，回环取样（听电脑里放的声音）会把**她自己的声音**
// 当成「使用者在听的东西」收进去 —— 于是她听到的是自己刚说的话，越听越乱。
// 所以发声期间挂一个短时的「我在说话」标记，取样那边看见就跳过。
let _speakingAt = 0;
export const isSpeaking = () => (Date.now() - _speakingAt) < 20000;
const markSpeaking = () => { _speakingAt = Date.now(); };

// ---------------- 合成与投递 ----------------

/** 在字数上限附近找个句子边界断开，别把一句话念一半 */
function cutAtSentence(t, lim) {
  if (t.length <= lim) return t;
  const head = t.slice(0, lim);
  const at = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
    head.lastIndexOf('；'), head.lastIndexOf('\n'));
  return at > lim * 0.5 ? head.slice(0, at + 1) : head;
}

/** 语音文件别堆成山：只留最近 40 个（Logs/speech/voice-*.wav） */
function sweep(dir, keep = 40) {
  try {
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir)
      .filter((f) => /^voice-.*\.wav$/i.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of files.slice(keep)) { try { fs.unlinkSync(path.join(dir, x.f)); } catch { /* 占着就下次再删 */ } }
  } catch { /* 清理失败无所谓 */ }
}

/** 她此刻的情绪 + 本地 PAD（语气用）。读不到就当中性，绝不因为读不到就不出声。 */
export async function currentMood() {
  try {
    const chemical = await import('./chemical.mjs');
    const s = chemical.loadState() || {};
    const pad = s.pad || { p: Number(s.valence) || 0, a: Number(s.arousal) || 0 };
    const c = (v) => Math.min(1, Math.max(-1, Number(v) || 0));
    return { emotion: s.dominant || 'calm', pad: { p: c(pad.p), a: c(pad.a) } };
  } catch { return { emotion: 'calm', pad: { p: 0, a: 0 } }; }
}

/** 兼容旧调用：只要离散情绪 */
export async function currentEmotion() {
  return (await currentMood()).emotion;
}

/** 语音模式下是否强制单条发送（默认 true；只有显式 false 才回退旧的多条拆分） */
export function singleMessage() {
  return cfg().singleMessage !== false;
}

/** 合成一段语音文件。返回 { ok, file } */
export async function synthesize(text, opts = {}) {
  const p = opts.plan || await plan();
  if (!p.speak) return { ok: false, skipped: true, reason: p.reason, plan: p };
  const t = String(text || '').trim().slice(0, p.maxChars || 600);
  if (!t) return { ok: false, error: '没有要念的文字' };
  try {
    const mood = await currentMood();
    const idx = await import('../plugins/index.mjs');
    const file = opts.file || path.join(ROOT, 'Logs', 'speech', `voice-${Date.now()}.wav`);
    // 只有「这一轮确定要用模型音色」才让插件按默认声音（voicepack）走 RVC；
    // 省电 lite / 回退 SAPI 时必须显式 sapiOnly —— 否则插件会用 defaultVoice 又偷偷跑 RVC
    // （2026-10-30 实测：拔电 lite 策略被静默绕过）。
    const wantRvc = p.engine === 'rvc' && !!p.voice;
    const r = await idx.call('speech', 'toFile', {
      text: t,
      file,
      voice: wantRvc ? p.voice : undefined,
      sapiOnly: !wantRvc,
      lang: opts.lang || undefined,
      // 语气：离散情绪（调用方给优先，否则本地） + 本地 PAD（2026-10-31 任务七）
      emotion: opts.emotion || mood.emotion,
      pad: opts.pad || mood.pad,
    });
    if (!r?.ok) return { ok: false, error: r?.error || '合成失败', plan: p };
    return { ok: true, file: r.file || file, engine: r.engine || p.engine, plan: p };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200), plan: p };
  }
}

/**
 * 语音失败时的说明文案（2026-10-31 需求）：
 * 「语音失败不要退回模型，改为发消息说失败，稍微解释下原因」。
 * 不再把原回复当文字发出去，改成这条说明。
 */
export function failureNotice(reason = '') {
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `这次语音没合成出来${why ? `（${why}）` : ''}。先打字回你，等我这边恢复正常再用声音。`;
}

/**
 * 把一句话送到使用者跟前：语音模式开着就发语音，发不出去自动退回文字/气泡/本机朗读。
 *
 * 无网逻辑：合成永远在本机，不联网；QQ 那条路走不通（NapCat 没起 / 断网 / 小号掉线）
 * 就走桌宠气泡 + 本机朗读 —— 跟有网时是同一套决定，只是换了条能走通的路。
 *
 * @returns {{ok:boolean, used:string, file?:string, reason?:string}}
 */
export async function deliver(text, { target, kind = 'private', lang, alsoText = false, skipText = false, emotion = '', once = false } = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, used: 'none', reason: '没有要说的话' };
  // ⚠️ 必须把 once 带进来（2026-10-30 修）：一次性朗读（「念一下XX」）在语音模式关着时
  // 也要念。以前 deliver 自己 plan() 时 once=false → p.speak=false → 直接退文字，
  // QQ 上「念一下」永远收不到语音（tag 用 once 算出的 voice=true 跟它对不上）。
  const p = await plan({ once: once === true });
  if (!p.speak) return { ok: false, used: 'text', voice: false, reason: p.reason, plan: p };

  // 太长就在句子边界断开（念一半很难听）；被截断的文字会另外补一条，不让使用者漏内容
  const spoken = cutAtSentence(t, p.maxChars || 600);
  const trimmed = spoken.length < t.length;
  // 本地 PAD 只读一次；emotion 优先用调用方（affect 读到的），PAD 一律取本地情绪状态
  const mood = await currentMood();
  const emo = emotion || mood.emotion;
  const syn = await synthesize(spoken, { plan: p, lang, emotion: emo, pad: mood.pad });
  if (!syn.ok) {
    // 2026-10-31：语音失败不要偷偷退回文字回复；把原因交回调用方，由它发「语音失败」说明。
    log('voice', `合成没成（${syn.error || syn.reason}）→ 发失败说明，不退回文字回复`);
    return { ok: false, used: 'none', voice: false, voiceFailed: true, reason: syn.error || syn.reason, error: syn.error || syn.reason, plan: p };
  }
  // 顺手清一下旧语音文件（QQ 语音这条路不会走到下面的 finally）
  try { sweep(path.dirname(syn.file)); } catch { /* 清理失败无所谓 */ }

  // 1) QQ 语音（本机 NapCat，走 127.0.0.1，也不需要外网）
  if (target) {
    const qqbot = await import('./qqbot.mjs');
    try {
      const r = await qqbot.sendVoice(target, syn.file, kind);
      if (r?.ok) {
        log('voice', `QQ 语音已发 → ${target}（${syn.engine}）`);
        // 语音成功就**不再补文字** —— 使用者在语音场景下收到「语音 + 同样内容的文字」两条
        // 就是纯噪音（2026-10-30 实测踩过）。文字由调用方在「语音没发出去」时统一补。
        // 唯一例外：语音只念了截断后的内容 → 补一条全文，使用者不漏内容。
        // 这不是重复（语音念的是前半截，全文补的是缺的那半截）。
        if (trimmed) { try { await qqbot.send(target, t, kind); } catch { /* 补不上就算了 */ } }
        return { ok: true, used: 'qq-voice', voice: true, file: syn.file, engine: syn.engine, trimmed, plan: p };
      }
      log('voice', `QQ 语音没发出去（${r?.error || '未知'}）→ 补一条文字`);
    } catch (e) {
      log('voice', `QQ 语音通道异常：${e.message}`);
    }
    // 语音发不出去但 QQ 还在 → 只补文字，不顺便在本机念一遍
    // （使用者在手机那头，这边电脑自己念出来没人听得见，还会吵到旁边的人）
    if (skipText) {
      // 调用方（qqbot）负责补文字。**不能往下走本机朗读**：那条路会返回 ok:true，
      // qqbot 就以为发成功了、不再补文字 —— 使用者在手机那头什么都收不到（2026-10-30 修）。
      return { ok: false, used: 'none', voice: false, reason: 'QQ 语音没发出去，文字由调用方补', plan: p };
    }
    {
      try {
        const r2 = await qqbot.send(target, t, kind);
        if (r2?.ok) return { ok: true, used: 'qq-text', voice: false, fallback: true, reason: '语音没发出去，已补文字', plan: p };
      } catch (e) {
        log('voice', `QQ 文字回退也失败：${e.message}`);
      }
    }
  }

  // 2) QQ 这条路整体不通（断网 / NapCat 没起 / 小号掉线）→ 桌宠气泡 + 本机朗读。
  //    逻辑跟有网时完全一样（该发语音还是发语音），只是换成一条能走通的路。
  try {
    const shell = await import('../plugins/shell.mjs');
    markSpeaking();                     // 本机要念出来了 → 回环取样让一让，免得她听到自己
    const r = await shell.talk(stripEmotionTags(t), {
      speak: true, lang, emotion: emo, pad: mood.pad, speakText: t,
    });
    if (r?.ok) {
      return { ok: true, used: (r.used || []).join('+') || 'shell', voice: true, fallback: true, file: syn.file, plan: p };
    }
    return { ok: false, used: 'none', voice: false, reason: r?.error || '所有通道都没走通', plan: p };
  } catch (e) {
    return { ok: false, used: 'none', voice: false, reason: String(e.message).slice(0, 200), plan: p };
  } finally {
    try { sweep(path.join(ROOT, 'Logs', 'speech')); } catch { /* 清理失败无所谓 */ }
  }
}

/**
 * 只在本机念出来 —— 给桌面 / 命令行 / 桌宠这类**非 QQ** 通道用。
 * QQ 通道请走 deliver()（那边会把语音发给使用者，发不出去还会退到文字）。
 * 这里刻意不碰 QQ 也不冒气泡：使用者在电脑跟前，念给他听就够了，再来一条消息是噪音。
 */
export async function speakLocal(text, { lang, once = true } = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: '没有要念的话' };
  const p = await plan({ once });
  if (!p.speak) return { ok: false, reason: p.reason, plan: p };
  const spoken = cutAtSentence(t, p.maxChars || 600);
  try {
    const idx = await import('../plugins/index.mjs');
    markSpeaking();                       // 本机要念了 → 回环取样让一让
    // 语气：和 QQ 语音那条路一样，把离散情绪 + 本地 PAD 传给发声插件
    const mood = await currentMood();
    const wantRvc = p.engine === 'rvc' && !!p.voice;
    const r = await idx.call('speech', 'say', {
      text: spoken,
      voice: wantRvc ? p.voice : undefined,
      sapiOnly: !wantRvc,   // 省电/回退时别让插件按 defaultVoice 又跑 RVC
      lang,
      emotion: mood.emotion,
      pad: mood.pad,
    });
    if (!r?.ok) return { ok: false, reason: r?.error || '发声失败', plan: p };
    log('voice', `本机念了一条（${p.engine}${spoken.length < t.length ? '，太长已截断' : ''}）`);
    return { ok: true, spoken, trimmed: spoken.length < t.length, plan: p };
  } catch (e) {
    return { ok: false, reason: String(e.message).slice(0, 200), plan: p };
  }
}

/**
 * 给意识核心用：判断这条回复要不要走语音，并把标记挂到输出上。
 * 不放进 process() 内部是为了让**所有提前 return 的分支**（快答、姿态锁定、陪伴应答）
 * 都能统一吃到这个标记，不用在每个出口各写一遍。
 */
export async function tag(out, { who = '' } = {}) {
  if (!out || typeof out !== 'object') return out;
  // out.voiceOnce 是 process() 出口挂上的「这一条要念出来」标记（一次性口令）。
  // 照它走而不是再去消费待办 —— tag 会被调不止一次（HTTP 出口），待办取一次就没了。
  const once = out.voiceOnce === true;
  const p = await plan({ once });
  out.voice = p.speak === true;                       // 通道层照这个决定「发语音还是发文字」
  // 切换确认那一轮已经写过 voiceMode（带 switched/from），这里合并而不是覆盖
  out.voiceMode = {
    ...(out.voiceMode || {}),
    on: p.on, once: p.once, onBattery: p.onBattery, engine: p.engine, reason: p.reason,
  };
  return out;
}

/** 控制台 / status 用的一览 */
export async function status() {
  const st = load();
  const p = await plan();
  let rvcReady = false;
  try {
    const rvc = soulTracked().speech?.rvc || {};
    if (rvc.enabled) {
      const dir = path.join(ROOT, rvc.modelDir || 'Models/voices/voicepack');
      rvcReady = fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.pth'));
    }
  } catch { /* 没配就算没有 */ }
  return {
    ok: true,
    on: st.on === true,
    since: st.at ? new Date(st.at).toLocaleString('zh-CN') : null,
    by: st.by || '',
    switches: st.count || 0,
    onBattery: p.onBattery,
    policy: String(cfg().onBattery || 'lite'),
    willSpeak: p.speak,
    engine: p.engine,
    voice: p.voice || '系统默认语音',
    defaultVoice: (() => { try { return soulTracked().speech?.defaultVoice || ''; } catch { return ''; } })(),
    rvcReady,
    reason: p.reason,
    stateFile: STATE_FILE,
  };
}

/** 命令行：node cli.mjs voice [on|off|once 要念的话] */
export async function main(argv = []) {
  const a = String(argv[0] || 'status').toLowerCase();
  if (a === 'on' || a === 'off') {
    const st = set(a === 'on', { by: 'console' });
    console.log(`语音模式：${st.on ? '开' : '关'}`);
    return st;
  }
  // 从控制台直接试一次「念出来」（不打开常驻模式，念完照常打字）
  if (a === 'once') {
    const text = argv.slice(1).join(' ').trim();
    if (!text) { console.log('用法：node cli.mjs voice once 要念的话'); return { ok: false, error: '没给要念的话' }; }
    const p = await plan({ once: true });
    if (!p.speak) { console.log(`念不了：${p.reason}`); return { ok: false, reason: p.reason }; }
    const idx = await import('../plugins/index.mjs');
    markSpeaking();
    const r = await idx.call('speech', 'say', { text: text.slice(0, p.maxChars), voice: p.voice || undefined })
      .catch((e) => ({ ok: false, error: e.message }));
    console.log(r?.ok ? `念完了（引擎 ${p.engine}${p.voice ? `／声音 ${p.voice}` : ''}）` : `没念成：${r?.error || '未知'}`);
    return r;
  }
  const s = await status();
  console.log(`语音模式：${s.on ? '开（会用语音回话）' : '关（打字回话）'}`);
  console.log(`  最近切换：${s.since || '从未'}　by ${s.by || '—'}　累计切换 ${s.switches} 次`);
  console.log(`  电源：${s.onBattery ? '用电池（不插电）' : '插电'}　电池策略 ${s.policy}`);
  console.log(`  这一句会${s.willSpeak ? '发声' : '打字'}（${s.reason}）`);
  console.log('  临时念一条（不改常驻状态）：node cli.mjs voice once 要念的话');
  console.log(`  默认声音：${s.defaultVoice || '系统语音'}　引擎：${s.engine}${s.rvcReady ? '' : '（RVC 模型未就位，会自动回退系统语音）'}`);
  console.log(`  状态文件：Soul/${s.stateFile}`);
  return s;
}
