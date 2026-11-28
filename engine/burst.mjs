// Burst —— 连发短句节奏层（2026-11-15；当晚改为秒级间隔 + 思路缓存）
//
// 想解决的事：以前一次回复永远是「一条」。真人在 QQ 上聊，会先有个大致意思，
// 再分两三句短消息慢慢打出来；激动时又快又碎，低落时一整段一次说完；说到一半
// 被人插话，剩下的旧话就不说了，改按对方新说的接。
//
// 现在「大致意思」是**缓存**下来的：意识核心一次性给出的完整回复就是这一轮思路，
// 本模块把它按情绪切成若干短句（beats）。发送层先发第一条当「确认」，剩余思路
// 缓存在内存里；超过 resumeAfterSec 秒没等到对方回话，才由后台接着主动发完。
// 期间来新消息 → 撤销缓存（话题换了就是退出思路，没换就是按新对话调整）。
//
// 设计约束：
//   · 纯函数，不 import 任何工程模块、不读写文件 —— 情绪快照与配置都由调用方传入，
//     这样自检可以直接 import 跑，不污染真实数据。
//   · 切句绝不丢内容：所有片段去空白后拼起来必须等于原文去空白后。
//   · 间隔按「秒」算：最短 1 秒、最长 10 秒，按上一条字数线性增加，再乘唤醒度系数。
//   · 默认关闭（soul.json → output.burst.enabled），开了才改观感，不影响原有行为。
//   · 只作用于被动回复、文字模式、不超单条上限、主人会话；语音/主动/长文走原逻辑。

export const DEFAULTS = {
  enabled: false,
  maxBeats: 3,        // 一轮最多几条短消息（风控考虑，别刷屏）
  minChars: 10,       // 短于这个字数不拆，一句话就是一句话
  beatMaxChars: 60,   // 单条短句的目标上限，超了按逗号再切
  beatMinChars: 8,    // 太碎的片段并回相邻句
  // —— 间隔：秒 ——
  baseDelaySec: 1,    // 基础 1 秒
  perCharSec: 0.12,   // 上一条每多一个字，多等 0.12 秒（像对方在读 / 自己在打字）
  minDelaySec: 1,     // 硬下限 1 秒
  maxDelaySec: 10,    // 硬上限 10 秒
  // —— 思路缓存 ——
  resumeAfterSec: 10, // 发完确认句后，等对方回话的窗口（秒）；超过就接着思路链主动发
  resumeEnabled: true,// 关掉则不设「等回话」窗口，直接按上面的秒级间隔说完
  chainsPerProactive: 5, // 几条**完整**思路的主动续发，折算成一次主动发言
  interruptOnNewMessage: true,
  // —— 思考抵扣（2026-11-17）——
  thinkBudget: true,  // 这一轮灵魂真的想了几秒，就从秒级间隔里扣掉几秒
  thinkSkipSec: 0,    // 硬阈值：思考超过这么多秒就整条不再等（0 = 只抵扣，不设阈值）
  thinkSkipGapMs: 150,// 抵扣完之后的最小连发间隔（只保次序，不再装作在打字）
};

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 把外部配置（可能来自 JSON、值可能是字符串）收敛成合法参数；输出内部一律用毫秒 */
export function normalizeConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  if (r.__normalized === true) return r;   // 幂等：plan() 会把归一化结果再传给 delaysFor()
  const sec = (key, dflt, lo, hi) => clamp(num(r[key], dflt), lo, hi);
  const minSec = sec('minDelaySec', DEFAULTS.minDelaySec, 1, 10);
  const maxSec = sec('maxDelaySec', DEFAULTS.maxDelaySec, 1, 10);
  return {
    __normalized: true,
    enabled: r.enabled === true || r.enabled === 'true',
    maxBeats: clamp(Math.round(num(r.maxBeats, DEFAULTS.maxBeats)), 1, 5),
    minChars: clamp(Math.round(num(r.minChars, DEFAULTS.minChars)), 4, 80),
    beatMaxChars: clamp(Math.round(num(r.beatMaxChars, DEFAULTS.beatMaxChars)), 20, 200),
    beatMinChars: clamp(Math.round(num(r.beatMinChars, DEFAULTS.beatMinChars)), 2, 40),
    baseDelayMs: sec('baseDelaySec', DEFAULTS.baseDelaySec, 0, 10) * 1000,
    perCharMs: sec('perCharSec', DEFAULTS.perCharSec, 0, 2) * 1000,
    minDelayMs: Math.round(minSec * 1000),
    maxDelayMs: Math.round(Math.max(minSec, maxSec) * 1000),
    resumeEnabled: r.resumeEnabled !== false && r.resumeEnabled !== 'false',
    resumeAfterMs: Math.round(sec('resumeAfterSec', DEFAULTS.resumeAfterSec, 1, 120) * 1000),
    chainsPerProactive: clamp(Math.round(num(r.chainsPerProactive, DEFAULTS.chainsPerProactive)), 1, 50),
    interruptOnNewMessage: r.interruptOnNewMessage !== false && r.interruptOnNewMessage !== 'false',
    thinkBudget: r.thinkBudget !== false && r.thinkBudget !== 'false',
    thinkSkipMs: Math.round(sec('thinkSkipSec', DEFAULTS.thinkSkipSec, 0, 600) * 1000),
    thinkSkipGapMs: clamp(Math.round(num(r.thinkSkipGapMs, DEFAULTS.thinkSkipGapMs)), 0, 2000),
  };
}

/**
 * 情绪 → 长句还是短句。
 * 输入是 chemical.expression() 的快照：{ emotion, valence, arousal, sentenceLen }。
 *   · 低落 / 低愉悦 / 不想多说 → 'long'：一整段一次发完，不拆。
 *   · 兴奋 / 高唤醒 / 句子本来就短 → 'burst'：短句连发。
 *   · 平静 → 'auto'：内容够长才拆，够短就不拆。
 */
export function emotionMode(expression) {
  const x = expression && typeof expression === 'object' ? expression : {};
  const arousal = num(x.arousal, 0);       // -1 ~ 1
  const valence = num(x.valence, 0);       // -1 ~ 1
  const len = String(x.sentenceLen || '中');
  const emo = String(x.emotion || '');
  if (emo === 'sad' || valence < -0.35 || (arousal < -0.25 && len !== '极短')) return 'long';
  if (len === '极短' || len === '短' || arousal > 0.3
      || emo === 'joy' || emo === 'anger' || emo === 'fear' || emo === 'surprise') return 'burst';
  return 'auto';
}

/** 按句末标点切，过长的按逗号再切；返回片段数组（不丢内容） */
function sentencePieces(t, beatMaxChars) {
  const raw = t.split(/(?<=[。！？!?…；;\n])/u).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const s of raw) {
    if (s.length <= beatMaxChars) { out.push(s); continue; }
    const subs = s.split(/(?<=[，,、])/u).map((x) => x.trim()).filter(Boolean);
    if (subs.length <= 1) { out.push(s); continue; }
    let buf = '';
    for (const p of subs) {
      if (buf && (buf + p).length > beatMaxChars) { out.push(buf); buf = p; }
      else buf += p;
    }
    if (buf) out.push(buf);
  }
  return out.length ? out : [t];
}

/**
 * 把一段完整回复切成 1~maxBeats 条短句。
 * 太短的片段并回相邻句；超过条数上限时把多出来的并进最后一条（不丢字）。
 */
export function splitBeats(text, options = {}) {
  const c = { ...DEFAULTS, ...normalizeConfig(options.config || {}), ...options };
  const t = String(text ?? '').trim();
  if (!t) return [];
  if (t.length < c.minChars) return [t];

  const pieces = sentencePieces(t, c.beatMaxChars);
  const merged = [];
  for (const s of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && (prev.length < c.beatMinChars || s.length < c.beatMinChars)
        && (prev + s).length <= c.beatMaxChars * 1.5) {
      merged[merged.length - 1] = prev + s;
    } else {
      merged.push(s);
    }
  }
  if (merged.length <= 1) return merged.length ? merged : [t];
  if (merged.length > c.maxBeats) {
    const out = merged.slice(0, c.maxBeats - 1);
    out.push(merged.slice(c.maxBeats - 1).join(''));
    return out;
  }
  return merged;
}

/**
 * 每条之前该等多久。第 1 条立即发；之后按「上一条字数」线性加等待（秒级），
 * 再乘情绪系数：兴奋（arousal 高）更急、低沉更慢；最后硬夹在 1~10 秒。
 */
export function delaysFor(parts, { expression = null, config = {} } = {}) {
  const c = normalizeConfig(config);
  const arousal = num(expression?.arousal, 0);
  const moodScale = 1 - clamp(arousal * 0.45, -0.25, 0.35);
  return (parts || []).map((_, i) => {
    if (i === 0) return 0;
    const prevLen = String(parts[i - 1] ?? '').length;
    const raw = (c.baseDelayMs + prevLen * c.perCharMs) * moodScale;
    return Math.round(clamp(raw, c.minDelayMs, Math.max(c.minDelayMs, c.maxDelayMs)));
  });
}

/**
 * 思考时长抵扣秒级间隔 —— 2026-11-17 补丁（主人要求：思考久了就别再进秒级间隔）
 *
 * 1~10 秒的间隔本来是「她边想边打字」的仿真。这一轮 Soul 真身已经想了 thinkMs 毫秒，
 * 再把同样长的时间补一遍就是纯粹的迟到。所以把 thinkMs 当成**已经花掉的节奏预算**，
 * 逐条抵扣 delayMs：预算用光之后的短句立刻接着发（只留 thinkSkipGapMs 保次序）。
 *
 * 两条边界：
 *   · 「等对方回话」的窗口（resumeAfterMs）不抵扣 —— 那是在等主人，不是在等自己；
 *   · thinkSkipSec > 0 时按硬阈值算：思考超过那么多秒，整条思路一口气发完，一秒都不等。
 * 纯函数，不改传入的 parts。
 * @returns {{parts:Array<{text:string,delayMs:number}>, thinkMs:number, skippedMs:number, dropped:boolean}}
 *          skippedMs/dropped 只用于日志，不参与发送逻辑。
 */
export function applyThinkBudget(parts, thinkMs, { config = {} } = {}) {
  const list = Array.isArray(parts) ? parts : [];
  const c = normalizeConfig(config);
  const res = {
    parts: list,
    thinkMs: Math.max(0, Math.round(Number(thinkMs) || 0)),
    skippedMs: 0,
    dropped: false,
  };
  if (!c.thinkBudget || res.thinkMs <= 0 || list.length <= 1) return res;

  const hard = c.thinkSkipMs > 0 && res.thinkMs >= c.thinkSkipMs;
  let left = res.thinkMs;
  const next = list.map((p, i) => {
    const wait = Math.max(0, Math.round(Number(p?.delayMs) || 0));
    if (i === 0 || wait === 0) return p;
    if (hard) {
      res.dropped = true;
      res.skippedMs += wait;
      return { ...p, delayMs: c.thinkSkipGapMs };
    }
    const covered = Math.min(left, wait);
    left -= covered;
    res.skippedMs += covered;
    const rest = wait - covered;
    if (rest > 0) return covered > 0 ? { ...p, delayMs: rest } : p;
    return { ...p, delayMs: c.thinkSkipGapMs };
  });
  if (res.skippedMs > 0) res.parts = next;
  return res;
}

/**
 * 一轮「思路」的执行计划。
 * @returns {{parts: Array<{text:string, delayMs:number}>, mode:string, reason:string,
 *            resumeAfterMs:number, chainsPerProactive:number, interrupt:boolean}}
 *          parts 恒至少 1 条；mode='off'/'long'/'single'/'auto'/'burst'。
 */
export function plan(text, { expression = null, config = {}, enabled = null } = {}) {
  const c = normalizeConfig(config);
  const on = enabled === null ? c.enabled : !!enabled;
  const whole = String(text ?? '').trim();
  const common = {
    resumeAfterMs: c.resumeEnabled ? c.resumeAfterMs : 0,
    chainsPerProactive: c.chainsPerProactive,
    interrupt: c.interruptOnNewMessage,
  };
  const one = () => ({ parts: [{ text: whole, delayMs: 0 }], mode: 'single', reason: '整段一次说完', ...common });
  if (!on) return { parts: [{ text: whole, delayMs: 0 }], mode: 'off', reason: '连发短句未开启', ...common };
  if (!whole) return { parts: [], mode: 'off', reason: '空消息', ...common };

  const mode = emotionMode(expression);
  if (mode === 'long') {
    return { parts: [{ text: whole, delayMs: 0 }], mode, reason: '情绪低沉，一整段说完', ...common };
  }
  const beats = splitBeats(whole, { config: c });
  if (beats.length <= 1) return one();
  const delays = delaysFor(beats, { expression, config: c });
  return {
    parts: beats.map((t, i) => ({ text: t, delayMs: delays[i] })),
    mode,
    reason: `${mode === 'burst' ? '情绪偏高' : '平铺'}，拆 ${beats.length} 条`,
    ...common,
  };
}

/**
 * 新进来的话是不是换了话题（给打断日志用，不影响是否打断）。
 * bigram 重合率很低 = 换话题；太短判不出时返回 false，按「插话调整」处理。
 */
export function topicShift(currentThought, newMessage) {
  const s = String(newMessage ?? '').trim();
  // 方法4：指代/追问词 → 判为「接续」，不当作换话题。
  if (/^(?:那|这个|那个|它|他|她|刚才|继续|然后|还有|另外|嗯|哦|然后呢|继续呀?)[。.!！?？~～…\s]*/.test(s)) {
    return false;
  }
  const norm = (s2) => String(s2 ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
  const grams = (s) => {
    const o = new Set();
    for (let i = 0; i < s.length - 1; i++) o.add(s.slice(i, i + 2));
    return o;
  };
  const A = grams(norm(currentThought));
  const B = grams(norm(newMessage));
  if (!A.size || !B.size) return false;
  let hit = 0;
  for (const g of B) if (A.has(g)) hit++;
  return hit / Math.min(A.size, B.size) < 0.12;
}
