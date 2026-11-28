// Predictive —— PP 预测误差闭环（阶段7，插件式、默认关）。
//
// 定位：本项目是认知流程仿真工程。这里实现的是「用上一轮的预测去对照这一轮的观测，
//       把差异（预测误差）反馈给下一轮心智调度」的工程规则，不宣称主观意识、
//       不把任何第三方心智理论硬编码进来。自研架构在先，PP 只是信息流对齐的参考。
//
// 现状缺口：每一轮的各模块产出（情绪/意图/关系判断）都是「事后解释」，没有「事前预期」——
//           系统从不预测下一刻会观测到什么，也就无从知道「现实和想的不一样」。
//           阶段7补三件事：
//             ① 状态存储：把本轮的预测快照落盘（Memory/prediction.json）
//             ② 误差计算：下一轮观测进来，算与预测的差（分类维度用不一致率、数值维度用归一差）
//             ③ 调度接入：误差以信号形式暴露给调用方（注入显著性因子），参与下一轮竞争
//
// 边界（严格遵守迭代约束）：
//   - 本地无训练逻辑：只读/写预测状态、算误差、产信号，不更新任何模型权重/人格参数。
//   - 纯函数计算核心 + 薄存储壳（readJSON/writeJSON），不碰 SQLite/LanceDB、不新增一级模块。
//   - 默认关闭：enabled=false 时所有产误差/信号的函数返回中性值，行为与封板版逐字节一致。
//   - 预测状态是「对下一轮的预期」，可用观测的持续/回归作为朴素预测（无学习的工程近似）。

import { readJSON, writeJSON, log, soul } from './store.mjs';

const ST = 'Memory/prediction.json';
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);

/** 默认参数：保守、默认关。weights 是各观测维度在总误差里的占比（自动归一）。 */
export const DEFAULT_PARAMS = Object.freeze({
  enabled: false,
  persist: true,          // 是否落盘预测快照；关则只在内存态运行（测试/调试用）
  maxHistory: 32,         // 预测状态里保留的误差历史条数
  signalGain: 0.8,        // 误差→调度信号的放大系数
  weights: Object.freeze({
    emotion: 0.35,        // 对方主导情绪类别是否如预期
    intensity: 0.25,      // 对方情绪强度差
    valence: 0.2,         // 我方效价差
    arousal: 0.2,         // 我方唤醒差
  }),
});

/** 一份「中性预测」：什么都没预测时，误差计算按此对照（不产生假信号）。 */
export function normalizePrediction(p = {}) {
  return {
    at: num(p?.at, 0),
    turn: Math.max(0, Math.round(num(p?.turn, 0))),
    // 对方（使用者）情绪预期：类别 + 强度
    other: {
      emotion: typeof p?.other?.emotion === 'string' ? p.other.emotion : '',
      intensity: clamp(num(p?.other?.intensity, 0)),
    },
    // 我方 PAD 预期（只留效价/唤醒两维，够算误差、不引入额外耦合）
    self: {
      valence: clamp(num(p?.self?.valence, 0), -1, 1),
      arousal: clamp(num(p?.self?.arousal, 0), -1, 1),
    },
    history: Array.isArray(p?.history) ? p.history.slice(-64) : [],
  };
}

/** 一份「观测」：从本轮真实状态里抽取的可对照量。缺字段按中性处理。 */
export function normalizeObservation(o = {}) {
  return {
    other: {
      emotion: typeof o?.other?.emotion === 'string' ? o.other.emotion : '',
      intensity: clamp(num(o?.other?.intensity, 0)),
    },
    self: {
      valence: clamp(num(o?.self?.valence, 0), -1, 1),
      arousal: clamp(num(o?.self?.arousal, 0), -1, 1),
    },
  };
}

/** 配置钳制：坏配置回落默认、不抛错；权重归一到总和 1。 */
export function normalizeParams(cfg = {}) {
  const w = cfg?.weights || {};
  const weights = {};
  let sum = 0;
  for (const [k, d] of Object.entries(DEFAULT_PARAMS.weights)) {
    const v = num(w[k], d);
    weights[k] = Number.isFinite(+w[k]) ? clamp(v, 0, 1) : d;
    sum += weights[k];
  }
  if (sum > 0) for (const k of Object.keys(weights)) weights[k] = weights[k] / sum;
  else Object.assign(weights, DEFAULT_PARAMS.weights);
  return {
    enabled: cfg?.enabled === true,
    persist: cfg?.persist !== false,
    maxHistory: Math.max(0, Math.min(256, Math.round(num(cfg?.maxHistory, DEFAULT_PARAMS.maxHistory)))),
    signalGain: clamp(num(cfg?.signalGain, DEFAULT_PARAMS.signalGain), 0, 4),
    weights,
  };
}

// 配置缓存：60s 读一次 soul.predictive，避免每轮重复解析。与 affect/consciousness 模块一致。
let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.predictive || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

/**
 * 误差计算（纯函数）。
 * 分类维度 emotion：预测类别为空 → 该维度不计（返回 0，避免「没预测却算错」的假信号）；
 *                    否则一致=0、不一致=1。
 * 数值维度：归一到 0~1 的绝对差（valence/arousal 是 -1~1，差/2）。
 * @returns { total, parts, surprise, comparable }
 *   total      加权总误差 0~1
 *   parts      各维度误差 0~1
 *   surprise   total 的语义别名（供调度读，等于 total）
 *   comparable 本轮是否有可对照的预测（无预测时 total 应为 0）
 */
export function computeError(prediction, observation, opts = {}) {
  const p = normalizePrediction(prediction);
  const o = normalizeObservation(observation);
  const w = opts.params ? normalizeParams(opts.params).weights : config().weights;

  const hasPred = !!p.other.emotion || p.at > 0;
  const emotionErr = hasPred && p.other.emotion && o.other.emotion
    ? (p.other.emotion === o.other.emotion ? 0 : 1)
    : 0;
  const intensityErr = hasPred ? Math.abs(p.other.intensity - o.other.intensity) : 0;
  const valenceErr = hasPred ? Math.abs(p.self.valence - o.self.valence) / 2 : 0;
  const arousalErr = hasPred ? Math.abs(p.self.arousal - o.self.arousal) / 2 : 0;

  const parts = {
    emotion: clamp(emotionErr),
    intensity: clamp(intensityErr),
    valence: clamp(valenceErr),
    arousal: clamp(arousalErr),
  };
  const total = clamp(Object.entries(parts).reduce((s, [k, v]) => s + w[k] * v, 0));
  return { total, parts, surprise: total, comparable: hasPred };
}

/**
 * 误差→调度信号（纯函数）。把总误差拆成两路，供调用方注入显著性因子：
 *   affectDelta    —— 意外越强，情绪波动因子越高（"居然是这样"的情绪冲击）
 *   beliefConflict —— 预期被推翻类似信念冲突，注入该因子参与竞争
 * 关闭/无预测时返回中性 0 信号。
 */
export function errorSignal(error, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.enabled || !error?.comparable) {
    return { affectDelta: 0, beliefConflict: 0, surprise: 0, enabled: false };
  }
  const s = clamp(num(error.total) * p.signalGain);
  return {
    affectDelta: clamp(s * 0.6),
    beliefConflict: clamp(s * 0.4),
    surprise: clamp(num(error.total)),
    enabled: true,
  };
}

/**
 * 从「本轮观测」生成「对下一轮的朴素预测」（无训练：持续 + 轻微回归中性）。
 * 工程近似：预计对方情绪延续、强度略回落；我方 PAD 向 0 回归一点。
 * 这不是学习——不更新任何参数，只是把当前状态当作下一刻的基准预期。
 */
export function predictNext(observation, opts = {}) {
  const o = normalizeObservation(observation);
  const pull = clamp(num(opts?.pull, 0.15), 0, 1);
  const now = num(opts?.now, Date.now());
  const turn = Math.max(0, Math.round(num(opts?.turn, 0)));
  return normalizePrediction({
    at: now,
    turn: turn + 1,
    other: {
      emotion: o.other.emotion,
      intensity: clamp(o.other.intensity * (1 - pull)),
    },
    self: {
      valence: clamp(o.self.valence * (1 - pull), -1, 1),
      arousal: clamp(o.self.arousal * (1 - pull), -1, 1),
    },
  });
}

/** 读取预测状态（薄壳）。 */
export function load() {
  return normalizePrediction(readJSON(ST, {}) || {});
}

/** 写入预测状态（薄壳，默认关时不写盘）。 */
export function save(prediction, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.enabled || !p.persist) return { ok: false, skipped: true, reason: 'disabled-or-nonpersistent' };
  try {
    writeJSON(ST, normalizePrediction(prediction));
    return { ok: true };
  } catch (e) {
    log('predictive', `预测状态写入失败：${e.message}`);
    return { ok: false, error: e.message };
  }
}

/** 追加一条误差到历史（只在开启且可写时）。 */
export function recordError(prediction, error, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.enabled || !p.persist || !error?.comparable) return normalizePrediction(prediction);
  const next = normalizePrediction(prediction);
  next.history = [...next.history, {
    at: num(error.at, Date.now()),
    total: +clamp(num(error.total)).toFixed(3),
    parts: Object.fromEntries(Object.entries(error.parts || {}).map(([k, v]) => [k, +clamp(v).toFixed(3)])),
  }].slice(-p.maxHistory);
  return next;
}

/** 清空预测状态（测试/重置用；默认不做，除非显式 force）。 */
export function reset(opts = {}) {
  if (!opts.force) return { ok: false, skipped: true };
  try { writeJSON(ST, normalizePrediction({})); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
}

/** 自检（供测试/工厂快速验证）。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('默认关闭', normalizeParams().enabled === false);
  const p = normalizeParams({ enabled: true, weights: { emotion: 1, intensity: 0, valence: 0, arousal: 0 }, signalGain: 1 });
  const pred = normalizePrediction({ at: 1, other: { emotion: 'sad', intensity: 0.8 } });
  const obs = normalizeObservation({ other: { emotion: 'joy', intensity: 0.2 } });
  const err = computeError(pred, obs, { params: p });
  add('情绪类别不符→误差 1', err.parts.emotion === 1, String(err.parts.emotion));
  add('强度差计入误差', Math.abs(err.parts.intensity - 0.6) < 1e-9, String(err.parts.intensity));
  add('无预测时误差为 0', computeError({}, obs, { params: p }).total === 0);
  const sig = errorSignal(err, { params: p });
  add('误差→信号（开启时非零）', sig.enabled && sig.affectDelta > 0, JSON.stringify(sig));
  const off = errorSignal(err, { params: normalizeParams() });
  add('关闭时信号中性', !off.enabled && off.affectDelta === 0);
  const next = predictNext(obs, { pull: 0.5, now: 1000, turn: 3 });
  add('预测延续+回归：下一轮 turn+1', next.turn === 4, String(next.turn));
  add('预测延续+回归：强度回落', next.other.intensity < obs.other.intensity);
  const weights = Object.values(p.weights).reduce((a, b) => a + b, 0);
  add('误差权重归一到 1', Math.abs(weights - 1) < 1e-9, String(weights));
  const api = { normalizePrediction, normalizeObservation, normalizeParams, config, resetConfigCache, computeError, errorSignal, predictNext, load, save, recordError, reset, selfCheck };
  add('导出齐全（无训练 API）', Object.values(api).every((f) => typeof f === 'function'));
  return out;
}

if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const r = selfCheck();
  let fail = 0;
  for (const t of r) { console.log((t.ok ? '  OK  ' : '  FAIL') + ' ' + t.name + (t.detail ? ' — ' + t.detail : '')); if (!t.ok) fail++; }
  console.log(`预测误差闭环自检：通过 ${r.length - fail}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
