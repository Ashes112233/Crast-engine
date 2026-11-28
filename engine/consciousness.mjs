// Consciousness —— 全局工作空间（GNWT，Global Neuronal Workspace Theory）。
//
// 人类的意识不是某个模块单独算出来的：情绪、记忆、感知、目标等模块各自并行处理，
// 产出「候选内容」并带一个显著性分数；超过阈值的被广播到全局工作空间，
// 才成为「此刻我意识到的东西」——也就是那一瞬间的意识流。
//
// 这里照这个结构实现：
//   各模块 → candidates{source, content, salience} → 竞争 → 广播 → workspace（意识流）
// 只有被广播的内容会进入给模型的上下文，所以她的「注意力」是有限且会漂移的，
// 和人类一样：一次只能真正想着两三件事。
import { readJSON, writeJSON, appendJSONL, readJSONL, writeJSONL, log, soul } from './store.mjs';
import * as salienceMod from './consciousness-salience.mjs';

const ST = 'Memory/workspace.json';
const STREAM = 'Memory/stream.jsonl';

const DEFAULTS = {
  threshold: 0.34,      // 显著性门槛：低了就进不了意识
  capacity: 4,          // 意识容量：一次最多几件事（人类约 4）
  decayPerMinute: 0.06, // 未被重新激活的内容显著性衰减
};

export function load() {
  return { ...DEFAULTS, ...(readJSON(ST, {}) || {}) };
}
function save(w) { writeJSON(ST, w); }

export const state = load;

const clamp01 = (v) => Math.min(1, Math.max(0, v));

// 【阶段6】显著性打分配置：60s 缓存读 soul.consciousness.salience，默认关闭。
let salienceCache = null;
let salienceCacheAt = 0;
function salienceConfig() {
  const now = Date.now();
  if (salienceCache && now - salienceCacheAt < 60_000) return salienceCache;
  let raw = {};
  try { raw = soul()?.consciousness?.salience || {}; } catch { raw = {}; }
  const bg = Number(raw.backgroundCap);
  salienceCache = {
    ...salienceMod.normalizeParams(raw),
    backgroundCap: Number.isFinite(bg) ? Math.min(64, Math.max(1, Math.round(bg))) : 8,
  };
  salienceCacheAt = now;
  return salienceCache;
}

/** 重置显著性配置缓存（配置热更新 / 测试用）。 */
export function resetSalienceCache() { salienceCache = null; salienceCacheAt = 0; }

/**
 * 【阶段6】给候选打分（对外 API）。调用方可传五因子，也可只传 content 走默认。
 * 关闭时返回原 salience（不改分）。
 */
export function salience(candidate = {}, factors = {}) {
  const cfg = salienceConfig();
  if (!cfg.enabled) return candidate?.salience ?? 0.5;
  return salienceMod.score(factors, { params: cfg });
}

/**
 * 【阶段6收尾 · 主链路接线】给一批广播候选附加五因子。
 * 薄包装：把纯函数 attachFactors 暴露给 soul.mjs 在广播前调用。
 * 默认关时 broadcast() 仍忽略 factors，行为逐字节不变；开启后按 factors 重算显著性并分流。
 */
export function attachFactors(candidates = [], ctx = {}) {
  return salienceMod.attachFactors(candidates, ctx);
}

/** 【阶段6】后台隐性处理的内容摘要（低显著性、不进主意识推演的东西）。 */
export function backgroundDigest(n = 5) {
  const w = load();
  const bg = Array.isArray(w.background) ? w.background : [];
  return bg.slice(-n).map((b) => ({ source: b.source, content: b.content, salience: b.salience }));
}

/**
 * 竞争 + 广播。
 * candidates: [{ source, content, salience, affect?, sticky? }]
 * 返回 { broadcast: [...], focus, ignored: [...] }
 */
export function broadcast(candidates = [], { emotion } = {}) {
  const w = load();
  const now = Date.now();

  // 1) 上一轮残留内容按时间衰减（没人再提就会自然淡出意识）
  const prev = Array.isArray(w.items) ? w.items : [];
  const dtMin = Math.max(0, (now - (w.at || now)) / 60000);
  const carried = prev
    .map((it) => ({ ...it, salience: (it.salience ?? 0) * Math.exp(-DEFAULTS.decayPerMinute * dtMin) }))
    .filter((it) => it.salience > w.threshold * 0.5);

  // 2) 新候选：情绪会给同类内容加权（心情不好时，负面的事更容易闯进意识）
  const moodBoost = (c) => {
    if (!emotion || !c.affect) return 1;
    const same = (emotion === 'sad' && c.affect < 0) || (emotion === 'joy' && c.affect > 0)
      || (emotion === 'anger' && c.affect < 0) || (emotion === 'fear' && c.affect < 0);
    return same ? 1.25 : 1;
  };
  const valid = candidates.filter((c) => c && c.content);
  let incoming = valid.map((c) => ({
    source: c.source || 'unknown',
    content: String(c.content).slice(0, 220),
    salience: Math.min(1, Math.max(0, (c.salience ?? 0.5)) * moodBoost(c) * (c.sticky ? 1.15 : 1)),
    affect: c.affect ?? 0,
    at: now,
  }));

  // 【阶段6】按五因子重算显著性（默认关时整段跳过，上面 incoming 原样保留）。
  // 只有候选自带 factors 才重算 —— 没带因子的老调用方继续用手填 salience，向后兼容。
  const sCfg = salienceConfig();
  let scoredWithFactors = false;
  if (sCfg.enabled) {
    incoming = incoming.map((c, i) => {
      const src = valid[i];
      if (!src?.factors) return c;
      const base = salienceMod.score(src.factors, { params: sCfg });
      // 情绪同向加权与 sticky 加成仍然生效，保持与既有竞争逻辑一致
      const s = clamp01(base * moodBoost(c) * (src.sticky ? 1.15 : 1));
      scoredWithFactors = true;
      return { ...c, salience: s, factors: src.factors };
    });
  }

  // 3) 合并、按显著性排序、截取意识容量
  const merged = [...carried, ...incoming];
  const uniq = [];
  const seen = new Set();
  for (const it of merged.sort((a, b) => b.salience - a.salience)) {
    const key = it.source + ':' + it.content.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(it);
  }
  const broadcasted = uniq.filter((it) => it.salience >= w.threshold).slice(0, w.capacity);
  const ignored = uniq.slice(broadcasted.length).slice(0, 3);

  // 【阶段6】低分候选分流到「后台隐性处理」：不进 w.items / directive（主意识推演），
  // 但保留下来供 backgroundDigest() 取用。默认关或没带因子时走旧逻辑（ignored 丢弃）。
  let background = Array.isArray(w.background) ? w.background : [];
  if (sCfg.enabled && scoredWithFactors) {
    const bgCap = sCfg.backgroundCap ?? 8;
    const low = uniq.filter((it) => it.salience < w.threshold && it.salience > 0);
    background = [...background, ...low.map((b) => ({ source: b.source, content: b.content, salience: b.salience, at: now }))].slice(-bgCap);
  }

  const focus = broadcasted[0] || null;
  w.items = broadcasted;
  w.at = now;
  w.focus = focus ? { source: focus.source, content: focus.content } : null;
  w.ignoredCount = ignored.length;
  if (sCfg.enabled) w.background = background;
  save(w);

  if (broadcasted.length) {
    appendStream({
      ts: now, focus: w.focus,
      items: broadcasted.map((b) => ({ s: b.source, c: b.content.slice(0, 80), sa: +b.salience.toFixed(2) })),
    });
  }
  return { broadcast: broadcasted, focus: w.focus, ignored };
}

// 意识流水：一轮一条，以前只增不减。它不进检索（不在记忆维度里），
// 但文件会一直胖下去，readJSONL 每轮都要翻一遍，最后拖慢的是每一轮对话。
// 留最近 STREAM_MAX 条足够——它是「此刻在想什么」的流水，不是要存一辈子的记忆。
const STREAM_MAX = 300;
let streamCount = -1;

function appendStream(rec) {
  appendJSONL(STREAM, rec);
  if (streamCount < 0) streamCount = readJSONL(STREAM, STREAM_MAX + 200).length;
  else streamCount += 1;
  // 每 60 条整理一次：不至于每条都重写整个文件，也不至于让它无限长
  if (streamCount >= STREAM_MAX + 60) {
    try {
      const rows = readJSONL(STREAM, STREAM_MAX + 200);
      writeJSONL(STREAM, rows.slice(-STREAM_MAX));
      streamCount = Math.min(rows.length, STREAM_MAX);
      log('consciousness', `意识流水整理：只留最近 ${STREAM_MAX} 条`);
    } catch (e) { log('consciousness', `意识流水整理失败：${e.message}`); }
  }
}

/** 当前意识里有什么（给 soul.mjs 拼上下文用） */
export function workspace() {
  const w = load();
  return { focus: w.focus || null, items: w.items || [], threshold: w.threshold, capacity: w.capacity };
}

/** 生成给模型的「意识流」指令段 */
export function directive() {
  const w = workspace();
  if (!w.items.length) return '';
  const lines = ['【此刻浮现在你意识里的（不是全部记忆，只是此刻想到的）】'];
  for (const it of w.items) {
    const src = { chemical: '心情', memory: '记忆', logic: '判断', progress: '目标', time: '时间', self: '自己', percept: '外界', relation: '关于使用者' }[it.source] || it.source;
    lines.push(`· ${src}：${it.content}`);
  }
  if (w.focus) lines.push(`你此刻最在意的是「${w.focus.content.slice(0, 40)}」——它会自然影响你说的话，但不要生硬地复述出来。`);
  // 不写这句，模型会把「意识里浮着什么」当成要汇报的内容，
  // 说出「我正在想着…，同时还有 3 件事在意识的边缘」这种不像人话的东西。
  lines.push('这些只是你脑子里此刻的背景，绝对不要复述、不要汇报、不要说「我在想」「还有 N 件事」。'
    + '它们只影响你说话的语气和选词，说出来就等于把自己的脑内独白念给使用者听。');
  return lines.join('\n');
}

/** 意识流历史（她刚才在想什么） */
export function stream(n = 8) {
  return readJSONL(STREAM, 400).slice(-n);
}

/** 手动把一件事推进意识（例如使用者刚说了重要的事） */
export function push(source, content, salience = 0.8, affect = 0) {
  return broadcast([{ source, content, salience, affect }]);
}

/** 清空意识（用于模拟/重置） */
export function clear() {
  save({ ...DEFAULTS, items: [], focus: null, at: Date.now() });
  log('consciousness', '意识清空');
}

/** 自我觉知：我意识到自己在想什么——自我意识的第一层 */
export function metaAware() {
  const w = workspace();
  if (!w.items.length) return '此刻意识里很安静，没有特别浮上来的东西。';
  const f = w.focus;
  return `我意识到自己此刻正在想着「${f ? f.content.slice(0, 50) : ''}」，同时还有 ${Math.max(0, w.items.length - 1)} 件事在意识的边缘。`;
}
