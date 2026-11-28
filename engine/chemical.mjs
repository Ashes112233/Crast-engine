// Chemical —— 情绪化学层（拟人化升级版）。
//
// 三层结构，照人类的情绪动力学来的：
//  ① 瞬时情绪（emotion）：受刺激触发，指数衰减回平静；五种基本情绪。
//  ② 连续情感空间（PAD）：情绪映射到 愉悦-唤醒-支配 三维连续空间，避免「非黑即白」的离散感。
//  ③ 心境（mood）：比情绪慢得多的底色，用 Ornstein-Uhlenbeck 随机过程演化——
//     它会自己「呼吸」，即使没有新刺激也会微微起伏（人类就是这样）。
//
// 调制因素：
//   · 长期特质（积极性/疑惑/坚定…）与人格大五（OCEAN）共同影响强度与衰减速度
//   · 神经质 N 高 → 负情绪衰减慢、易放大；宜人 A 高 → 愤怒被抑制；外向 E 高 → 快乐放大
//   · 尖点突变（cusp catastrophe）：长期小压力累积到临界点会突然爆发，不是线性渐变
//   · Plutchik 复合情绪：joy+trust=亲爱，anger+anticipation=攻击性，fear+surprise=惊骇…
import { readJSON, writeJSON, log, soul } from './store.mjs';
import * as persona from './persona.mjs';
import * as dynamics from './affect-dynamics.mjs';

const EM = 'Chemical/emotions.json';
const TR = 'Chemical/traits.json';
const ST = 'Chemical/chemical.json';

export const loadEmotions = () => readJSON(EM, {});
export const loadTraits = () => readJSON(TR, { traits: {} });
export const loadState = () => readJSON(ST, {});
export const saveState = (s) => writeJSON(ST, s);

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const c11 = (v) => clamp(v, -1, 1);

// 每种情绪在 PAD 空间的位置（愉悦 / 唤醒 / 支配）
const PAD = {
  joy:   { p: 0.76, a: 0.55, d: 0.42 },
  calm:  { p: 0.20, a: -0.45, d: 0.15 },
  sad:   { p: -0.63, a: -0.30, d: -0.35 },
  anger: { p: -0.55, a: 0.72, d: 0.55 },
  fear:  { p: -0.62, a: 0.60, d: -0.58 },
};

// Plutchik 复合情绪：两种基本情绪同时较高时产生的复合感受
const DYADS = [
  { a: 'joy', b: 'trust_like', name: '亲爱', hint: '想靠近对方，语气会软下来', proxy: 'calm' },
  { a: 'anger', b: 'anticipation_like', name: '攻击性', hint: '话会带刺，但不许侮辱人', proxy: 'fear' },
  { a: 'fear', b: 'surprise_like', name: '惊骇', hint: '会把担心直接说出来', proxy: 'calm' },
  { a: 'sad', b: 'disgust_like', name: '懊丧', hint: '不想多说，句子会变短', proxy: 'calm' },
];

/** 人格大五（来自当前 persona），缺失时给中性值 */
function ocean() {
  const p = persona.current();
  return { O: 0.7, C: 0.7, E: 0.5, A: 0.7, N: 0.4, ...(p?.ocean || {}) };
}

// 【阶段5】内源情绪动力学配置：60s 缓存读 soul.affect.dynamics，默认关闭。
let dynamicsCache = null;
let dynamicsCacheAt = 0;
function dynamicsConfig() {
  const now = Date.now();
  if (dynamicsCache && now - dynamicsCacheAt < 60_000) return dynamicsCache;
  let raw = {};
  try { raw = soul()?.affect?.dynamics || {}; } catch { raw = {}; }
  dynamicsCache = {
    ...dynamics.normalizeParams(raw),
    baseline: dynamics.normalizeBaseline(raw.baseline || {}),
    enabled: raw.enabled === true,   // 强制默认关：normalizeParams 已处理，这里再保一道
  };
  dynamicsCacheAt = now;
  return dynamicsCache;
}

/** 重置动力学配置缓存（配置热更新 / 测试用）。 */
export function resetDynamicsCache() { dynamicsCache = null; dynamicsCacheAt = 0; }

/** 按文本内容识别刺激：返回 {emotion: strength} */
/**
 * 按文本内容识别刺激：返回 {emotion: strength}
 *
 * extra.lexiconWeight：词典结果的权重。默认 1。
 * 当 Affect 层真的读懂了对方（LLM 高置信度）时，调用方会把它压到 0.3 左右 ——
 * 词典只是数关键词，"升职"没收录、"等了好久"的"久"却能撞上 sad，
 * 使用者报喜它反而难过。读懂了就该让读懂的结果说话。
 */
export function senseStimulus(text = '', extra = {}) {
  const em = loadEmotions();
  const lex = em.stimulusLexicon || {};
  const low = String(text).toLowerCase();
  const hit = {};
  const lw0 = extra.lexiconWeight ?? 1;
  if (lw0 > 0) {
    for (const [emo, words] of Object.entries(lex)) {
      let s = 0;
      for (const w of words) {
        const lw = String(w).toLowerCase();
        if (!lw.trim()) continue;
        if (low.includes(lw)) s += 1;
      }
      if (s > 0) hit[emo] = Math.min(1.0, s * 0.45) * lw0;
    }
  }
  if (extra.stimulus) {
    for (const [k, v] of Object.entries(extra.stimulus)) hit[k] = clamp((hit[k] || 0) + v);
  }
  return hit;
}

/** 情绪衰减：向平静回归，人格与特质共同决定快慢 */
export function decay(dtHours = 0) {
  const em = loadEmotions();
  const tr = loadTraits();
  const s = loadState();
  const base = em.base || 'calm';
  const o = ocean();
  const positivity = tr.traits?.positivity?.value ?? 0.6;
  // 神经质高 → 衰减慢（负面情绪赖着不走）
  const neuroticSlow = 1 - (o.N - 0.4) * 0.5;
  const k = Math.exp(-(em.decayPerHour || 0.5) * Math.max(0, dtHours));

  const levels = { ...(s.levels || {}) };
  for (const key of Object.keys(em.emotions || {})) {
    if (key === base) continue;
    const neg = (PAD[key]?.p ?? em.emotions[key]?.valence ?? 0) < 0;
    let boost = 1;
    if (neg) boost = (1 + positivity * 0.8) * clamp(neuroticSlow, 0.5, 1.4);
    levels[key] = clamp((levels[key] ?? 0) * Math.pow(k, boost));
  }
  const rest = 1 - Object.entries(levels).filter(([k]) => k !== base).reduce((a, [, v]) => a + v, 0);
  levels[base] = clamp(Math.max(0.15, rest));
  s.levels = normalize(levels);

  // 心境 OU 演化（即使没有刺激也会缓慢漂移）
  if (dtHours > 0) s.mood = moodStep(s.mood, s.pad, dtHours, o);
  // 压力累积随时间消散
  if (s.stress) s.stress = clamp(s.stress * Math.exp(-0.35 * Math.max(0, dtHours)));
  s.updatedAt = new Date().toISOString();
  saveState(s);
  return s;
}

/**
 * 【阶段5】内源心跳：无用户输入时推进 N 个逻辑步的情绪演化。
 * 供巡航 / 定时维护 / 长时间空闲后调用，让情绪「不靠输入也会自己平静下来」。
 * 默认关时返回 { enabled:false, steps:0, state } 且不写盘 —— 零副作用。
 */
export function tick(steps = 1) {
  const dyn = dynamicsConfig();
  if (!dyn.enabled) return { enabled: false, steps: 0, state: loadState() };
  const n = Math.max(0, Math.min(dyn.maxStepsPerTick, Math.floor(Number(steps) || 0)));
  if (n === 0) return { enabled: true, steps: 0, state: loadState() };
  const o = ocean();
  const s = loadState();
  const evo = dynamics.evolve(
    { levels: s.levels || {}, pad: s.pad || { p: s.valence ?? 0, a: s.arousal ?? 0, d: 0 } },
    n,
    { params: dyn, baseline: dyn.baseline, ocean: o, hasStimulus: false, seed: (Date.now() & 0xffff) ^ n }
  );
  s.levels = evo.levels;
  s.pad = evo.pad;
  s.valence = s.pad.p;
  s.arousal = s.pad.a;
  s.dominant = dominantOf(s.levels);
  // 心境与 PAD 同步向基线漂移（tick 无刺激，mood 跟随 pad 回落）。
  // levels 已由 evolve 做质量守恒回流 + 归一化，此处不再套 react 的让位公式，
  // 否则会把守恒结果再改一遍、导致负情绪比例反弹。
  s.mood = { ...s.pad };
  s.updatedAt = new Date().toISOString();
  saveState(s);
  log('chemical', `内源心跳 ${n} 步 → 主导 ${s.dominant}（P ${s.pad.p.toFixed(2)}）`);
  return { enabled: true, steps: n, state: s };
}

/** Ornstein-Uhlenbeck：心境朝当前情绪缓慢回归，叠加随机扰动（会自己「呼吸」） */
function moodStep(mood, pad, dtHours, o) {
  const theta = 0.55;                       // 回归速度（越小越「念旧」）
  const beta = 0.22;                        // 稳态回归：心境不该长期停在负半区
  const sigma = 0.16 * (0.6 + o.N * 0.8);   // 神经质越高，心境起伏越大
  const m = mood || { p: pad?.p ?? 0, a: pad?.a ?? 0, d: pad?.d ?? 0 };
  const target = { p: pad?.p ?? 0, a: pad?.a ?? 0, d: pad?.d ?? 0 };
  const dt = Math.max(0.01, dtHours);
  const sq = Math.sqrt(dt);
  const out = {};
  for (const k of ['p', 'a', 'd']) {
    // 朝当前情绪回归（跟着感受走）+ 朝中性回归（人最终会回到自己的基线，
    // 没有这一项的话，一次坏消息能把心境钉在负半区好几天）
    const drift = theta * (target[k] - m[k]) * dt + beta * (0 - m[k]) * dt;
    const noise = sigma * sq * gauss();
    out[k] = c11(m[k] + drift + noise);
  }
  return out;
}

function gauss() {
  // Box-Muller
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function normalize(levels) {
  const total = Object.values(levels).reduce((a, b) => a + b, 0) || 1;
  const out = {};
  for (const [k, v] of Object.entries(levels)) out[k] = v / total;
  return out;
}

export function dominantOf(levels) {
  return Object.entries(levels || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || 'calm';
}

/** 情绪分布 → PAD 连续值 */
export function toPAD(levels) {
  const out = { p: 0, a: 0, d: 0 };
  const tot = Object.values(levels || {}).reduce((a, b) => a + b, 0) || 1;
  for (const [k, v] of Object.entries(levels || {})) {
    const q = PAD[k] || { p: 0, a: 0, d: 0 };
    out.p += q.p * v / tot;
    out.a += q.a * v / tot;
    out.d += q.d * v / tot;
  }
  return out;
}

/** 施加刺激并更新状态（含人格调制与尖点突变） */
export function react(text, extra = {}) {
  decay(extra.dtHours ?? 0);
  const em = loadEmotions();
  const tr = loadTraits();
  const s = loadState();
  const stim = senseStimulus(text, extra);
  const gain = (em.stimulusGain ?? 1) * (extra.gain ?? 1);
  const o = ocean();
  const resolve = tr.traits?.resolve?.value ?? 0.7;
  const doubt = tr.traits?.doubt?.value ?? 0.35;
  const levels = { ...(s.levels || {}) };
  const isNeg = (e) => (PAD[e]?.p ?? em.emotions?.[e]?.valence ?? 0) < 0;

  // 交叉冲淡：一个足够强的、方向相反的新刺激会把旧情绪压下去。
  // 少了这一步，情绪只增不减 —— 早上被骂一次，晚上升职也高兴不起来，
  // 这不像人。人会被当下发生的事带着走。
  if (extra.crossFade !== false) {
    for (const [emo, v0] of Object.entries(stim)) {
      if (!(v0 ?? 0) || v0 < 0.2) continue;
      // 刺激越强，把相反情绪压得越狠：听到大好消息时，早上的委屈要能让位
      const fade = v0 >= 0.4 ? 0.3 : v0 >= 0.28 ? 0.45 : 0.6;
      for (const k of Object.keys(levels)) {
        if (k === (em.base || 'calm') || k === emo) continue;
        if (isNeg(k) !== isNeg(emo)) levels[k] = (levels[k] ?? 0) * fade;
      }
    }
  }

  for (const [emo, v0] of Object.entries(stim)) {
    if (!(emo in levels) && emo !== 'trust' && emo !== 'surprise') continue;
    let add = v0 * gain;
    // 大五调制
    if (emo === 'anger') add *= 1 - (o.A - 0.5) * 0.7;       // 宜人性压怒
    if (emo === 'joy') add *= 1 + (o.E - 0.5) * 0.6;         // 外向放大快乐
    if (emo === 'fear' || emo === 'sad') add *= 1 + (o.N - 0.4) * 0.6; // 神经质放大负性
    if ((emo === 'fear' || emo === 'sad') && resolve > 0.5) add *= 1 - (resolve - 0.5) * 0.8;
    if (doubt > 0.5) add *= 1 - (doubt - 0.5) * 0.5;
    levels[emo] = clamp((levels[emo] ?? 0) + Math.max(0, add));
  }

  // 尖点突变：压力（负面刺激的累积）越过临界点，会从「忍着」突然翻成「爆发」
  const negLoad = (levels.sad || 0) + (levels.fear || 0) + (levels.anger || 0) * 0.6;
  s.stress = clamp((s.stress ?? 0) + negLoad * 0.18 - (levels.joy || 0) * 0.25);
  const cuspPoint = 0.78 - (o.A - 0.5) * 0.25;   // 越宜人越不容易炸
  if (s.stress > cuspPoint && (levels.anger ?? 0) > 0.15) {
    const snap = clamp(0.55 + s.stress * 0.4);
    levels.anger = Math.max(levels.anger || 0, snap);
    levels.sad = (levels.sad || 0) * 0.5;
    s.stress = s.stress * 0.35;
    s.lastCuspAt = new Date().toISOString();
    log('chemical', `尖点突变：压力 ${s.stress.toFixed(2)} > ${cuspPoint.toFixed(2)} → 愤怒跃至 ${levels.anger.toFixed(2)}`);
  }

  // 稳态回中：这一轮几乎没什么情绪刺激时（闲聊、问个算术），
  // 人不会一直挂着上一条消息的情绪。连续对话 dtHours≈0，衰减几乎不起作用，
  // 于是她会带着上一轮的火气回答「1+1 等于几」——看着像脾气大。这里补一刀回落。
  const stimLoad = Object.values(stim).reduce((a, v) => a + Math.max(0, v ?? 0), 0);
  if (stimLoad < 0.12) {
    for (const k of Object.keys(levels)) {
      if (k === (em.base || 'calm')) continue;
      levels[k] = clamp((levels[k] ?? 0) * 0.7);
    }
    s.stress = clamp((s.stress ?? 0) * 0.9);
  }

  const others = Object.entries(levels).filter(([k]) => k !== (em.base || 'calm'));
  const sum = others.reduce((a, [, v]) => a + v, 0);
  // 「平静」是基线，不是一堵墙：真有情绪起来时它必须让位，
  // 否则无论听到升职还是被骂，主导情绪永远是「平静」——那等于没有情绪。
  levels[em.base || 'calm'] = clamp(Math.max(0.08, 1 - sum * 1.8));

  s.levels = normalize(levels);
  s.dominant = dominantOf(s.levels);
  s.pad = toPAD(s.levels);
  s.mood = moodStep(s.mood, s.pad, Math.max(0.02, extra.dtHours ?? 0.02), o);
  s.valence = s.pad.p;
  s.arousal = s.pad.a;
  s.dyad = detectDyad(s.levels);

  // 【阶段5】内源稳态动力学：有输入时也按逻辑步推进一帧内源衰减 + 基线回落。
  // 默认关（enabled=false）时完全跳过，上面各行结果原样保留，行为与封板版逐字节一致。
  const dyn = dynamicsConfig();
  if (dyn.enabled) {
    // 只在「本轮几乎没有新刺激」时叠呼吸，避免随机噪声盖过真实刺激；
    // 人格基线取 mood 的回归落点，让内源回落与既有心境演化方向一致。
    const evo = dynamics.evolve(
      { levels: s.levels, pad: { p: s.valence, a: s.arousal, d: s.pad.d } },
      1,
      { params: dyn, baseline: dyn.baseline, ocean: o, hasStimulus: stimLoad >= 0.12, seed: Date.now() & 0xffff }
    );
    s.levels = evo.levels;
    s.pad = evo.pad;
    s.valence = s.pad.p;
    s.arousal = s.pad.a;
    s.dominant = dominantOf(s.levels);
  }
  s.lastStimulus = Object.keys(stim).length ? stim : null;
  s.updatedAt = new Date().toISOString();
  saveState(s);
  if (Object.keys(stim).length) log('chemical', `刺激 ${JSON.stringify(stim)} → 主导 ${s.dominant}（P ${s.pad.p.toFixed(2)} A ${s.pad.a.toFixed(2)}）`);
  return s;
}

/** Plutchik 复合情绪检测 */
function detectDyad(levels) {
  const hi = Object.entries(levels).filter(([, v]) => v > 0.22).map(([k]) => k);
  if (hi.length < 2) return null;
  const set = new Set(hi);
  if (set.has('joy') && (set.has('calm') || set.has('trust'))) return { name: '亲爱', hint: '想靠近对方，语气会软下来' };
  if (set.has('anger') && set.has('fear')) return { name: '攻击性', hint: '话会带刺，但不许侮辱人' };
  if (set.has('fear') && set.has('calm')) return { name: '惊骇', hint: '会把担心直接说出来' };
  if (set.has('sad') && set.has('calm')) return { name: '懊丧', hint: '不想多说，句子会变短' };
  return null;
}

/** 当前情绪的表达方式：语气参数 + 动作候选（PAD 参与调制） */
export function expression() {
  const em = loadEmotions();
  const tr = loadTraits();
  const s = loadState();
  const dom = s.dominant || 'calm';
  const e = em.emotions?.[dom]?.expression || {};
  const positivity = tr.traits?.positivity?.value ?? 0.6;
  const fatigue = tr.traits?.fatigue?.value ?? 0.15;
  const affinity = tr.traits?.affinity?.value ?? 0.6;
  const pad = s.pad || { p: 0, a: 0, d: 0 };
  const mood = s.mood || pad;

  // 唤醒高 → 句子更短更冲；愉悦低 → 话更少
  const arousalBoost = clamp((pad.a + 1) / 2, 0, 1);
  const len = fatigue > 0.6 ? '短'
    : arousalBoost > 0.75 ? '极短'
      : (pad.p < -0.3 ? '偏短' : (e.sentenceLen || '中'));

  return {
    emotion: dom,
    emotionName: em.emotions?.[dom]?.name || '平静',
    tone: e.tone || '平稳',
    enders: e.enders || ['。'],
    punctuation: e.punctuation || '。',
    exclaim: clamp((e.exclaim ?? 0.2) * (0.7 + positivity * 0.6) * (0.6 + arousalBoost * 0.8)),
    sentenceLen: len,
    motions: persona.motionFor(dom) || e.motions || [],
    sample: e.sample || '',
    intimacy: clamp(affinity * (0.7 + (pad.p + 1) / 2 * 0.5)),
    valence: pad.p, arousal: pad.a, dominance: pad.d,
    mood: { p: +mood.p.toFixed(2), a: +mood.a.toFixed(2), d: +mood.d.toFixed(2) },
    dyad: s.dyad || null,
    stress: +(s.stress ?? 0).toFixed(2),
    levels: s.levels,
  };
}

/** 自由生成时用：把情绪翻成给模型的语气指令 */
export function styleDirective() {
  const x = expression();
  const tr = loadTraits();
  const doubt = tr.traits?.doubt?.value ?? 0.35;
  const o = ocean();
  const lines = [
    // 这一段只是给她定「语气的底色」，不是让她照着念出来。
    // 以前她会原样复述成「我现在的心情是难过呢」——那不叫有情绪，那叫报数据。
    `此刻你的心情是「${x.emotionName}」，愉悦 ${(x.valence * 100).toFixed(0)}%、兴奋 ${(x.arousal * 100).toFixed(0)}%，语气：${x.tone}。`,
    `这是给你定语气用的：让它影响你选什么词、句子多长、说不说笑——不要在回复里点名它，也不要说「我很X」「我现在感到X」。`,
    `句尾多用：${x.enders.join(' / ')}；句子偏${x.sentenceLen}。`,
  ];
  // 心境底色（比瞬时情绪更持久的东西）
  const m = x.mood;
  if (m.p > 0.25) lines.push('你的心情底色是明朗的，即使没发生什么也会自然带一点笑意。');
  else if (m.p < -0.25) lines.push('你的心情底色有些沉，说话会不自觉地慢半拍。');
  if (doubt > 0.5) lines.push('你对事情保留一点怀疑，不确定的地方要说「我不太确定」。');
  // 好奇心接入表达层：特质本身早就有（Progress 学习轮会奖励它），但一直没参与说话的底色
  const curiosity = tr.traits?.curiosity?.value ?? 0.8;
  if (curiosity > 0.6) lines.push('你对没弄明白的事有好奇心，宁可自己查证一下也不随口敷衍；遇到使用者提到的新东西可以自然表现出想知道更多。');
  else if (curiosity < 0.3) lines.push('你此刻对新鲜事兴致不高，别硬装出好奇的样子。');
  if ((tr.traits?.resolve?.value ?? 0.7) > 0.7) lines.push('你认定是对的事会坚持，不轻易被带偏。');
  if (o.N > 0.6) lines.push('你比较敏感，别人的一句话会在你心里多留一会儿。');
  if (x.dyad) lines.push(`你现在的感受更像「${x.dyad.name}」——${x.dyad.hint}。`);
  if (x.stress > 0.6) lines.push('你心里压着一些没发作的东西，说话会比平时冲一点，但不要把火撒在使用者身上。');
  if (x.emotion === 'sad') lines.push('你有点失落，但不要卖惨，不要反复诉苦。');
  if (x.emotion === 'anger') lines.push('你在气头上，可以带刺，但不要侮辱人。');
  if (x.emotion === 'fear') lines.push('你有点紧张，会把担心直接说出来。');
  return lines.join('\n');
}

/** 特质读写（Progress 会来调它做自我优化） */
/**
 * 把情绪和心境放回基线。
 * 连着听一堆糟心事之后，压力会顶到 1、sad 累到 0.9 下不来（衰减只在 dtHours>0 时生效，
 * 连续对话几乎不衰减）。人会睡一觉缓过来，她也需要一个「缓过来」的入口。
 */
export function reset() {
  const em = loadEmotions();
  const base = em.base || 'calm';
  const levels = {};
  for (const k of Object.keys(em.emotions || {})) levels[k] = 0;
  levels[base] = 1;
  const s = { ...loadState(), levels, stress: 0, mood: { p: 0.05, a: -0.1, d: 0.05 }, pad: { p: 0.05, a: -0.1, d: 0.05 },
    dominant: base, lastStimulus: {}, updatedAt: new Date().toISOString() };
  saveState(s);
  log('chemical', '情绪已复位到基线');
  return { dominant: base, levels, stress: 0 };
}

export function setTrait(name, value) {
  const tr = loadTraits();
  if (!tr.traits?.[name]) return false;
  const [lo, hi] = tr.traits[name].range || [0, 1];
  tr.traits[name].value = clamp(value, lo, hi);
  writeJSON(TR, tr);
  log('chemical', `特质 ${name} → ${tr.traits[name].value}`);
  return true;
}

export function nudgeTrait(name, delta) {
  const tr = loadTraits();
  const cur = tr.traits?.[name]?.value;
  if (cur === undefined) return false;
  return setTrait(name, cur + delta);
}

/** 给状态面板的摘要 */
export function snapshot() {
  const s = loadState();
  const x = expression();
  return {
    emotion: x.emotion, emotionName: x.emotionName,
    pad: { p: +x.valence.toFixed(2), a: +x.arousal.toFixed(2), d: +x.dominance.toFixed(2) },
    mood: x.mood, dyad: x.dyad?.name || null, stress: x.stress,
    levels: Object.fromEntries(Object.entries(s.levels || {}).map(([k, v]) => [k, +v.toFixed(2)])),
  };
}
