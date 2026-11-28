// MetaCognition —— 触发式自省元表征（阶段8，插件式、默认关）。
//
// 定位：本项目是认知流程仿真工程。这里实现的是「在特定条件下生成一份对自身当前状态的
//       描述（元表征），并把它作为一条内容注入意识流」的工程规则，不宣称主观意识、
//       不把 HOT 或其他第三方心智理论硬编码进来。自研工作空间架构在先，HOT 只是对齐参考。
//
// 现状缺口：意识流里流动的都是「对外的判断」（对方什么情绪、这事该不该确认、什么时间），
//           没有「对自己此刻状态的表征」。阶段8补上：仅在四类条件下做一次自省——
//             ① PAD 大幅偏移  ② 信念冲突修正  ③ 高权重记忆唤醒  ④ 会话收尾
//           生成快照 → 冷却/去重/防递归隔离 → 打入意识流（作为 self 候选参与竞争，不直接念出来）。
//
// 边界（严格遵守迭代约束）：
//   - 纯函数判断 + 薄存储（readJSON/writeJSON），不新增一级模块、不改主流水线顺序。
//   - 触发信号由调用方传入，本模块不 import chemical/logic/memory（避免循环与耦合）。
//   - 自省快照内容不递归触发自省：调用方把快照 source 标为 'self' 并置 reflecting 标志，模块在 reflecting 时直接不触发。
//   - 默认关闭：enabled=false 时 detect/build 返回「不触发」，行为与封板版逐字节一致。

import { readJSON, writeJSON, log, soul } from './store.mjs';

const ST = 'Memory/meta.json';
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const c11 = (v, d = 0) => clamp(num(v, d), -1, 1);

/** PAD 中性基线：与 affect-dynamics 的 DEFAULT_BASELINE 一致，仅用于算偏移。 */
export const DEFAULT_BASELINE = Object.freeze({ p: 0.05, a: -0.10, d: 0.05 });

/** 默认参数：保守、默认关、冷却较长（避免自省刷屏）。 */
export const DEFAULT_PARAMS = Object.freeze({
  enabled: false,
  persist: true,           // 是否落盘自省状态（冷却/去重/历史）
  cooldownMs: 90_000,      // 两次自省最小间隔（墙钟）
  cooldownTurns: 3,        // 两次自省最小轮间隔（与冷却取「都满足」）
  padThreshold: 0.35,      // PAD 与基线偏离超过此值才触发①
  memoryThreshold: 0.7,    // 记忆唤醒权重超过此值才触发③
  maxHistory: 24,          // 历史快照条数上限
  dedupeWindow: 8,         // 去重回看最近几条历史
});

/** 配置钳制：坏配置回落默认、不抛错。 */
export function normalizeParams(cfg = {}) {
  const n = (v, d, lo, hi) => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
  };
  return {
    enabled: cfg?.enabled === true,
    persist: cfg?.persist !== false,
    cooldownMs: Math.round(n(cfg?.cooldownMs, DEFAULT_PARAMS.cooldownMs, 0, 86_400_000)),
    cooldownTurns: Math.round(n(cfg?.cooldownTurns, DEFAULT_PARAMS.cooldownTurns, 0, 1000)),
    padThreshold: n(cfg?.padThreshold, DEFAULT_PARAMS.padThreshold, 0, 2),
    memoryThreshold: n(cfg?.memoryThreshold, DEFAULT_PARAMS.memoryThreshold, 0, 1),
    maxHistory: Math.round(n(cfg?.maxHistory, DEFAULT_PARAMS.maxHistory, 0, 200)),
    dedupeWindow: Math.round(n(cfg?.dedupeWindow, DEFAULT_PARAMS.dedupeWindow, 0, 64)),
  };
}

/** 观测信号：调用方按本轮真实状态填，缺字段按中性/0。 */
export function normalizeSignals(s = {}) {
  return {
    pad: {
      p: c11(s?.pad?.p, DEFAULT_BASELINE.p),
      a: c11(s?.pad?.a, DEFAULT_BASELINE.a),
      d: c11(s?.pad?.d, DEFAULT_BASELINE.d),
    },
    conflict: clamp(num(s?.conflict)),        // 信念冲突强度 0~1（needConfirm / 矛盾度）
    correction: clamp(num(s?.correction)),    // 本轮是否修正了信念 0/1
    memoryWeight: clamp(num(s?.memoryWeight)),// 最高权重记忆的唤醒强度 0~1
    sessionEnd: clamp(num(s?.sessionEnd)),    // 会话收尾 0/1
    reflecting: s?.reflecting === true,       // 防递归：正在生成/注入自省快照
  };
}

/**
 * PAD 与基线的归一化偏离（取各维绝对差的最大值，0~2）。
 * 用 max 而非均值：任一维度剧烈偏移（如极度愉悦/暴怒）都该触发自省，
 * 均值会被另外两维的平静稀释，漏掉单维剧变。
 */
export function padDeviation(pad, baseline = DEFAULT_BASELINE, opts = {}) {
  const dims = opts?.dims || ['p', 'a', 'd'];
  let max = 0;
  for (const k of dims) max = Math.max(max, Math.abs(c11(pad?.[k], baseline?.[k]) - c11(baseline?.[k])));
  return max;
}

/**
 * 四类触发判断（纯函数）。
 * @returns { fired:[{type,strength}], padDev, signals, any }
 *   reflecting=true 时直接返回 any=false（防递归：自省过程中不再触发自省）。
 */
export function detectTriggers(signals = {}, opts = {}) {
  const s = normalizeSignals(signals);
  const p = opts.params ? normalizeParams(opts.params) : config();
  const base = opts.baseline || DEFAULT_BASELINE;
  const empty = { fired: [], padDev: 0, signals: s, any: false };
  if (s.reflecting) return empty;

  const padDev = padDeviation(s.pad, base);
  const fired = [];
  if (padDev >= p.padThreshold) fired.push({ type: 'padShift', strength: +clamp(padDev / 2).toFixed(3) });
  const conflict = Math.max(s.conflict, s.correction);
  if (conflict > 0) fired.push({ type: 'beliefCorrection', strength: +clamp(conflict).toFixed(3) });
  if (s.memoryWeight >= p.memoryThreshold) fired.push({ type: 'memoryRecall', strength: +clamp(s.memoryWeight).toFixed(3) });
  if (s.sessionEnd > 0) fired.push({ type: 'sessionEnd', strength: +clamp(s.sessionEnd).toFixed(3) });

  return { fired, padDev: +padDev.toFixed(3), signals: s, any: fired.length > 0 };
}

/**
 * 生成自省快照（元表征）。纯函数：只读触发结果与上下文，产出结构化快照。
 * 文本是「给意识流的一条自我状态描述」——进 directive 当背景，不直接照念。
 * 措辞刻意中性（工程自省），不写"我有意识/我正在思考自己"这类宣称。
 */
export function buildSnapshot(triggers, ctx = {}, opts = {}) {
  const kinds = (triggers?.fired || []).map((f) => f.type);
  const labels = {
    padShift: '情绪起伏有点大',
    beliefCorrection: '刚修正了一个判断',
    memoryRecall: '想起一件挺重要的事',
    sessionEnd: '这一轮快结束了',
  };
  const parts = kinds.map((k) => labels[k] || k);
  const content = parts.length ? `（自省：${parts.join('；')}）` : '（自省：此刻没什么特别的）';
  return {
    at: num(opts.now, Date.now()),
    turn: Math.max(0, Math.round(num(ctx.turn, 0))),
    kinds,
    padDev: num(triggers?.padDev, 0),
    emotion: typeof ctx.emotion === 'string' ? ctx.emotion : '',
    content,
    // 去重指纹：触发类型 + 情绪 + 内容（同状态不重复自省）
    fingerprint: `${kinds.join('|')}#${ctx.emotion || ''}#${content}`,
  };
}

/**
 * 冷却/去重/防递归隔离（纯函数判断，薄状态由调用方存）。
 * @param state 上次状态 { lastAt, lastTurn, history:[{fingerprint,...}] }
 * @param snap  本次快照
 * @returns { allowed, reason }
 */
export function shouldReflect(state, snap, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  const st = state || {};
  const now = num(snap?.at, Date.now());
  const lastAt = num(st.lastAt, 0);
  const lastTurn = num(st.lastTurn, -1);
  const turn = num(snap?.turn, 0);
  if (lastAt > 0 && now - lastAt < p.cooldownMs) return { allowed: false, reason: 'cooldown-ms' };
  if (lastTurn >= 0 && turn - lastTurn < p.cooldownTurns) return { allowed: false, reason: 'cooldown-turns' };
  const hist = Array.isArray(st.history) ? st.history : [];
  const recent = hist.slice(-p.dedupeWindow);
  if (recent.some((h) => h?.fingerprint === snap?.fingerprint)) return { allowed: false, reason: 'dedupe' };
  return { allowed: true, reason: 'ok' };
}

/** 合并快照进状态（冷却/去重/历史），返回新状态对象（不改入参）。 */
export function commit(state, snap, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  const st = state || {};
  const history = [...(Array.isArray(st.history) ? st.history : []), snap].slice(-p.maxHistory);
  return { lastAt: snap.at, lastTurn: snap.turn, history, at: snap.at };
}

/** 薄存储：读状态。 */
export function load() {
  const raw = readJSON(ST, {}) || {};
  return {
    lastAt: num(raw.lastAt, 0),
    lastTurn: num(raw.lastTurn, -1),
    history: Array.isArray(raw.history) ? raw.history.slice(-256) : [],
    at: num(raw.at, 0),
  };
}

/** 薄存储：写状态（默认关/非持久时跳过）。 */
export function save(state, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.enabled || !p.persist) return { ok: false, skipped: true, reason: 'disabled-or-nonpersistent' };
  try { writeJSON(ST, state); return { ok: true }; }
  catch (e) { log('metacognition', `自省状态写入失败：${e.message}`); return { ok: false, error: e.message }; }
}

/** 清空状态（测试/重置用）。 */
export function reset(opts = {}) {
  if (!opts.force) return { ok: false, skipped: true };
  try { writeJSON(ST, { lastAt: 0, lastTurn: -1, history: [], at: 0 }); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
}

/** 配置缓存：60s 读一次 soul.metacognition，与 affect/consciousness 模块一致。 */
let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.metacognition || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

/** 自检。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('默认关闭', normalizeParams().enabled === false);
  const P = { enabled: true, persist: false, cooldownMs: 0, cooldownTurns: 0, padThreshold: 0.35, memoryThreshold: 0.7 };
  const dev = padDeviation({ p: -0.9, a: 0.2, d: 0 }, DEFAULT_BASELINE);
  add('PAD 大幅偏移可测', dev > 0.3, dev.toFixed(3));
  const t = detectTriggers({ pad: { p: -0.9, a: 0.2 }, conflict: 0.8, memoryWeight: 0.9, sessionEnd: 1 }, { params: P });
  add('四类触发都命中', t.any && t.fired.length === 4, t.fired.map((f) => f.type).join(','));
  const quiet = detectTriggers({ pad: DEFAULT_BASELINE }, { params: P });
  add('平静无触发', !quiet.any);
  const recur = detectTriggers({ reflecting: true, conflict: 1 }, { params: P });
  add('防递归：reflecting 时不触发', !recur.any);
  const snap = buildSnapshot(t, { turn: 2, emotion: 'sad' }, { now: 1000 });
  add('快照含触发类型与指纹', snap.kinds.length === 4 && !!snap.fingerprint);
  const allowed = shouldReflect({}, snap, { params: P });
  add('首次允许自省', allowed.allowed);
  const cooled = shouldReflect({ lastAt: 900, lastTurn: 1 }, { ...snap, at: 950 }, { params: { ...P, cooldownMs: 100, cooldownTurns: 0 } });
  add('冷却拦截', !cooled.allowed && cooled.reason === 'cooldown-ms');
  const dedup = shouldReflect({ history: [{ fingerprint: snap.fingerprint }] }, snap, { params: P });
  add('去重拦截', !dedup.allowed && dedup.reason === 'dedupe');
  const committed = commit({}, snap, { params: P });
  add('提交后写入冷却/历史', committed.lastAt === 1000 && committed.history.length === 1);
  const api = { normalizeParams, normalizeSignals, padDeviation, detectTriggers, buildSnapshot, shouldReflect,
    commit, load, save, reset, config, resetConfigCache, selfCheck };
  add('导出齐全（无训练API）', Object.values(api).every((f) => typeof f === 'function')
    && !Object.keys(api).some((k) => /train|learn|fit|gradient/i.test(k)));
  return out;
}

if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const r = selfCheck();
  let fail = 0;
  for (const t of r) { console.log((t.ok ? '  OK  ' : '  FAIL') + ' ' + t.name + (t.detail ? ' — ' + t.detail : '')); if (!t.ok) fail++; }
  console.log(`自省元表征自检：通过 ${r.length - fail}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
