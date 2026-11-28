// Persona Calibration —— 人格基线校准（阶段9）。
//
// 现状：人格漂移护栏有「防越界」（相对 baseline 的活动半径 window）和「回中力」
// （每轮漂移后向 baseline 拉回一小步 regress），但 baseline 本身永远冻结在首次漂移时的值。
// 也就是说「出厂人格」这个锚点是死的：她跟着使用者长了很久、某几个旋钮稳定地朝同一方向
// 漂移（说明这不是噪声、而是和这个人相处形成的真实习惯），baseline 却还停在出厂值，
// 回中力于是常年和她的真实习惯较劲 —— 既没越界，也永远「回不到」一个真正稳定的基准。
//
// 这里补上「正向基线校准」：当某旋钮在足够多的漂移轮次里、净漂移方向一致且幅度够大
// （稳定偏好），baseline 就朝那个方向微调一小步（远小于活动半径 window）。
// 校准步长随漂移轮次衰减（anneal），于是长期运行后 baseline 会收敛到一个稳定态，
// 回中力把她拉向这个「长成的基准」而非出厂值 —— 这就是「长期运行向基准收敛」。
//
// 护栏依然在：
//   1) baseline 本身相对「出厂基线」的活动范围受 baselineCap 约束（baseline 不能无界漂移）；
//   2) 校准步长 baselineStep 远小于单轮漂移步长（0.06），且随轮次 anneal 到 floor；
//   3) 出厂基线（factoryBaseline）单独固化，任何时候都能回到出厂人格。
// 纯函数 + 薄存储，默认关：enabled=false 时 calibrateBaseline 原样返回 baseline，零改动。
// 这是认知流程仿真工程的人格稳态规则，不宣称主观意识、不套第三方理论标签。
import { soul } from './store.mjs';

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// 默认参数（可被 soul.personaCalibration 覆盖）
const DEFAULT_PARAMS = {
  enabled: false,
  window: 8,           // 观察最近多少轮漂移日志
  minRounds: 2,        // 某维度至少漂移多少轮才参与校准
  minNet: 0.06,        // 窗口内净漂移绝对值 ≥ 这个才算「稳定方向」
  baselineStep: 0.01,  // 基线正向校准步长（远小于漂移步长 0.06、活动半径 0.35）
  baselineCap: 0.30,   // baseline 相对出厂基线的最大偏移（再远就不校准了）
  anneal: true,        // 长期收敛：校准步长随轮次衰减
  annealFloor: 0.3,    // 衰减下限（步长最多降到原值的 30%）
  annealHalf: 50,      // 半衰轮次：50 轮后校准步长减半
};

export function normalizeParams(raw = {}) {
  const r = raw || {};
  return {
    enabled: !!r.enabled,
    window: Math.max(1, Math.round(num(r.window, DEFAULT_PARAMS.window))),
    minRounds: Math.max(1, Math.round(num(r.minRounds, DEFAULT_PARAMS.minRounds))),
    minNet: clamp01(num(r.minNet, DEFAULT_PARAMS.minNet)),
    baselineStep: clamp01(num(r.baselineStep, DEFAULT_PARAMS.baselineStep)),
    baselineCap: clamp01(num(r.baselineCap, DEFAULT_PARAMS.baselineCap)),
    anneal: r.anneal !== false,
    annealFloor: clamp01(num(r.annealFloor, DEFAULT_PARAMS.annealFloor)),
    annealHalf: Math.max(1, Math.round(num(r.annealHalf, DEFAULT_PARAMS.annealHalf))),
  };
}

// 配置缓存：60s 读一次 soul.personaCalibration
let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.personaCalibration || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

/**
 * 长期收敛因子：校准步长随漂移轮次衰减。
 * rounds=0 → 1；rounds 越大越接近 annealFloor（下限）。
 * 体现「探索期步长大、稳定期步长小」，最终收敛。
 */
export function annealFactor(rounds = 0, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.anneal) return 1;
  const r = Math.max(0, num(rounds));
  const factor = p.annealFloor + (1 - p.annealFloor) * Math.pow(0.5, r / p.annealHalf);
  return clamp01(factor);
}

/**
 * 从漂移日志提取每个维度的「稳定方向」。
 * 只看 applied（模型提的、有依据的改动）——那是正向偏好信号；
 * regressed（回中力）是负反馈，不参与方向判断，否则会和自己打架。
 *
 * @param driftLog [{ applied: [{field,delta,...}], ... }]
 * @returns { field -> { net: 窗口内净漂移, rounds: 出现轮数 } }
 */
export function directionOf(driftLog = [], opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  const win = Array.isArray(driftLog) ? driftLog.slice(-p.window) : [];
  const net = {};
  const rounds = {};
  for (const entry of win) {
    const seen = new Set();
    for (const a of entry?.applied || []) {
      const f = String(a?.field || '');
      if (!f || seen.has(f)) continue;      // 同一轮同一维度只计一次
      seen.add(f);
      net[f] = (net[f] || 0) + num(a.delta);
      rounds[f] = (rounds[f] || 0) + 1;
    }
  }
  const out = {};
  for (const f of Object.keys(net)) {
    out[f] = { net: net[f], rounds: rounds[f] };
  }
  return out;
}

/**
 * 正向校准 baseline：让「基准」向长期稳定的漂移方向缓慢移动。
 *
 * @param {object} args { baseline, factoryBaseline, driftLog, rounds }
 *   baseline       当前基准 {knobs,ocean}
 *   factoryBaseline 出厂基线 {knobs,ocean}（可选，缺省用 baseline 自身作锚）
 *   driftLog       漂移日志数组
 *   rounds         已完成的漂移轮次（用于 anneal）
 * @param {object} opts { params }
 * @returns {{ baseline, calibrated: [{field,from,to}], annealFactor }}
 *   默认关时返回原 baseline、calibrated 为空、annealFactor=1 —— 零改动。
 */
export function calibrateBaseline({ baseline, factoryBaseline, driftLog = [], rounds = 0 }, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  const b = baseline && typeof baseline === 'object' ? baseline : {};
  const base = { knobs: { ...(b.knobs || {}) }, ocean: { ...(b.ocean || {}) } };

  // 默认关：原样返回（baseline 原引用、factoryBaseline 原样、无校准）——零改动
  if (!p.enabled) return { baseline: b, factoryBaseline, calibrated: [], annealFactor: 1 };

  // 出厂基线：优先用显式传入的，否则用当前 baseline 自身当锚（向后兼容旧数据）
  const fb = factoryBaseline && typeof factoryBaseline === 'object' ? factoryBaseline : { knobs: { ...base.knobs }, ocean: { ...base.ocean } };

  const dirs = directionOf(driftLog, { params: p });
  const factor = annealFactor(rounds, { params: p });
  const step = p.baselineStep * factor;
  const calibrated = [];

  const clampField = (v, factory, lo, hi) => {
    // baseline 相对出厂基线的活动范围 [factory-baselineCap, factory+baselineCap]，且落在 0.05~0.95
    const lower = Math.max(factory - p.baselineCap, 0.05);
    const upper = Math.min(factory + p.baselineCap, 0.95);
    return Math.max(lower, Math.min(upper, v));
  };

  for (const [field, d] of Object.entries(dirs)) {
    const m = /^(knobs|ocean)\.([A-Za-z]+)$/.exec(field);
    if (!m) continue;
    const [, group, key] = m;
    if (base[group]?.[key] == null) continue;
    if (d.rounds < p.minRounds) continue;
    if (Math.abs(d.net) < p.minNet) continue;
    const dir = Math.sign(d.net);
    const cur = num(base[group][key]);
    const factory = num(fb[group]?.[key], cur);
    const target = clampField(cur + dir * step, factory);
    if (Math.abs(target - cur) < 1e-4) continue;
    calibrated.push({ field, from: cur, to: Number(target.toFixed(4)), dir: dir > 0 ? '+' : '-', net: Number(d.net.toFixed(3)) });
    base[group][key] = Number(target.toFixed(4));
  }

  return { baseline: base, factoryBaseline: fb, calibrated, annealFactor: factor };
}

/** 自检。 */
export function selfCheck() {
  const tests = [];
  const T = (name, ok, detail = '') => tests.push({ name, ok, detail });

  // 默认关：零改动
  const off = calibrateBaseline({
    baseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
    factoryBaseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
    driftLog: [{ applied: [{ field: 'knobs.warmth', delta: 0.05 }] }],
    rounds: 5,
  }, { params: { enabled: false } });
  T('默认关 → 零改动', off.calibrated.length === 0 && off.baseline.knobs.warmth === 0.5);
  T('默认关 annealFactor=1', off.annealFactor === 1);

  // 方向提取
  const log = [
    { applied: [{ field: 'knobs.warmth', delta: 0.05 }] },
    { applied: [{ field: 'knobs.warmth', delta: 0.04 }, { field: 'ocean.O', delta: -0.03 }] },
    { applied: [{ field: 'ocean.O', delta: -0.03 }] },
  ];
  const P_ON = { enabled: true, window: 8, minRounds: 2, minNet: 0.06, baselineStep: 0.01, baselineCap: 0.30, anneal: false };
  const dirs = directionOf(log, { params: P_ON });
  T('warmth 净漂移 +0.09', Math.abs(dirs['knobs.warmth'].net - 0.09) < 1e-9, String(dirs['knobs.warmth'].net));
  T('warmth 出现 2 轮', dirs['knobs.warmth'].rounds === 2, String(dirs['knobs.warmth'].rounds));
  T('ocean.O 净漂移 -0.06', Math.abs(dirs['ocean.O'].net + 0.06) < 1e-9, String(dirs['ocean.O'].net));

  // 正向校准：warmth 稳定 +0.09，baseline 朝 + 微调 0.01
  const cal = calibrateBaseline({
    baseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
    factoryBaseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
    driftLog: log, rounds: 5,
  }, { params: P_ON });
  T('warmth 稳定方向 → 校准', cal.calibrated.some((c) => c.field === 'knobs.warmth'));
  const warmCal = cal.calibrated.find((c) => c.field === 'knobs.warmth');
  T('warmth 校准 +0.01', warmCal && Math.abs((warmCal.to - 0.5) - 0.01) < 1e-4, String(warmCal?.to));
  // ocean.O 只有 -0.06 且出现 2 轮，达到 minNet 边界（|−0.06| ≥ 0.06）→ 也校准
  T('ocean.O 校准朝负向', cal.baseline.ocean.O < 0.5, String(cal.baseline.ocean.O));

  // 不够稳定（只出现 1 轮）→ 不校准
  const cal1 = calibrateBaseline({
    baseline: { knobs: { warmth: 0.5 }, ocean: {} },
    factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
    driftLog: [{ applied: [{ field: 'knobs.warmth', delta: 0.05 }] }], rounds: 3,
  }, { params: P_ON });
  T('仅 1 轮 → 不校准', cal1.calibrated.length === 0);

  // 净漂移太小 → 不校准
  const calSmall = calibrateBaseline({
    baseline: { knobs: { warmth: 0.5 }, ocean: {} },
    factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
    driftLog: [
      { applied: [{ field: 'knobs.warmth', delta: 0.01 }] },
      { applied: [{ field: 'knobs.warmth', delta: 0.01 }] },
    ], rounds: 3,
  }, { params: P_ON });
  T('净漂移 0.02 < minNet → 不校准', calSmall.calibrated.length === 0);

  // baselineCap 约束：baseline 已到出厂 +0.30 边界 → 不再校准
  const calCap = calibrateBaseline({
    baseline: { knobs: { warmth: 0.8 }, ocean: {} },
    factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
    driftLog: log, rounds: 3,
  }, { params: P_ON });
  T('baseline 到 cap(0.5+0.30=0.80) → 不再越界', calCap.baseline.knobs.warmth <= 0.80, String(calCap.baseline.knobs.warmth));

  // anneal 收敛：rounds 很大时 factor 逼近 floor
  const P_ANN = { ...P_ON, anneal: true, annealFloor: 0.3, annealHalf: 50 };
  const f0 = annealFactor(0, { params: P_ANN });
  const fBig = annealFactor(1000, { params: P_ANN });
  T('anneal: rounds=0 → factor=1', f0 === 1, String(f0));
  T('anneal: rounds 大 → 逼近 floor 0.3', fBig < 0.31 && fBig >= 0.3, String(fBig));
  T('anneal 单调下降', annealFactor(50, { params: P_ANN }) < f0 && annealFactor(50, { params: P_ANN }) > fBig);

  // 参数钳制
  const np = normalizeParams({ enabled: true, window: 0, baselineStep: 5, annealFloor: -1 });
  T('window 至少 1', np.window >= 1);
  T('baselineStep 钳到 1', np.baselineStep === 1);
  T('annealFloor 钳到 0', np.annealFloor === 0);

  return tests;
}

// 直接运行：打印自检结果
if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const rows = selfCheck();
  let pass = 0;
  for (const t of rows) {
    if (t.ok) pass++;
    console.log(`${t.ok ? '  OK  ' : '  FAIL'} ${t.name}${t.detail ? ' — ' + t.detail : ''}`);
  }
  console.log(`\n自检 ${pass}/${rows.length}`);
  process.exit(pass === rows.length ? 0 : 1);
}
