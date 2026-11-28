// AffectDynamics —— 内源情绪稳态动力学（阶段5，插件式、默认关）。
//
// 定位：本项目是认知流程仿真工程。这里实现的是「情绪状态随时间的工程化演化规则」，
//       不是宣称拥有主观意识、也不是把某个第三方心智理论硬编码进来。
//       自研架构在先，需求是「没有用户输入时，情绪也该按规律自己变化」。
//
// 为什么需要它：
//   原 chemical.decay() 按真实小时 dtHours 衰减，连续对话 dtHours≈0 几乎不衰减，
//   只能靠 react() 里写死的 *0.7 兜底；moodStep 的 beta=0.22 也是常量。
//   结果是「没有新刺激就没有内源变化」。本模块把这套演化抽成：
//     ① 内源衰减（按逻辑步推进，不依赖墙钟）
//     ② 向基线自动回落（Ornstein-Uhlenbeck 式回归，基线可配）
//     ③ 可选随机呼吸（无刺激时也有微小起伏）
//     ④ 人格调制（神经质高 → 回落慢，负情绪赖得久）
//   全部为纯函数：只读状态、返回新状态，不碰文件、不碰真值源。
//
// 默认关闭：enabled=false 时调用方直接跳过，行为与封板版逐字节一致。

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const c11 = (v) => Math.min(1, Math.max(-1, v));

/** PAD 三维的「个体基线」默认值：略偏正、低唤醒、微支配 —— 与 chemical.reset() 的落点一致。 */
export const DEFAULT_BASELINE = Object.freeze({ p: 0.05, a: -0.10, d: 0.05 });

/** 默认参数（都被 soul.affect.dynamics 覆盖；默认值本身保守，避免开启后行为突变）。 */
export const DEFAULT_PARAMS = Object.freeze({
  enabled: false,
  decayPerStep: 0.06,     // 瞬时情绪每逻辑步的内源衰减率（指数系数）
  baselinePull: 0.12,     // PAD 向基线回归速度 theta（每步比例）
  breath: 0.015,          // 无刺激时的随机呼吸幅度 sigma；0 = 完全确定性
  negStickiness: 0.5,     // 负情绪黏滞：0~1，越大负情绪衰减越慢（再叠人格 N）
  oceanMod: true,         // 是否启用大五人格调制
  maxStepsPerTick: 8,     // tick() 单次最多推进步数，防止一次调用跨太大
});

/** 读配置并做边界钳制；不抛错，坏配置回落到默认。 */
export function normalizeParams(cfg = {}) {
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, lo, hi) : d;
  };
  return {
    enabled: cfg.enabled === true,
    decayPerStep: num(cfg.decayPerStep, DEFAULT_PARAMS.decayPerStep, 0, 1),
    baselinePull: num(cfg.baselinePull, DEFAULT_PARAMS.baselinePull, 0, 1),
    breath: num(cfg.breath, DEFAULT_PARAMS.breath, 0, 0.2),
    negStickiness: num(cfg.negStickiness, DEFAULT_PARAMS.negStickiness, 0, 1),
    oceanMod: cfg.oceanMod !== false,
    maxStepsPerTick: Math.round(num(cfg.maxStepsPerTick, DEFAULT_PARAMS.maxStepsPerTick, 1, 64)),
  };
}

/** 基线：允许只覆盖部分维度，未给的用默认。 */
export function normalizeBaseline(b = {}) {
  return {
    p: c11(Number.isFinite(+b?.p) ? +b.p : DEFAULT_BASELINE.p),
    a: c11(Number.isFinite(+b?.a) ? +b.a : DEFAULT_BASELINE.a),
    d: c11(Number.isFinite(+b?.d) ? +b.d : DEFAULT_BASELINE.d),
  };
}

/**
 * 可复现的伪随机源（mulberry32）。仿真测试要可重复，故不用 Math.random；
 * 调用方可传自定义 rng（返回 0~1），不传则用 seed 派生的确定性序列。
 */
export function makeRng(seed = 1) {
  let s = (Number(seed) >>> 0) || 1;
  return function rng() {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  // Box-Muller，带 rng 注入（与 chemical.gauss() 同源但可复现）
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** 大五调制系数：神经质 N 高 → 负情绪回归更慢；宜人 A 高 → 愤怒回落更快。 */
function oceanFactor(kind, ocean = {}) {
  const N = Number.isFinite(+ocean.N) ? clamp(+ocean.N, 0, 1) : 0.4;
  const A = Number.isFinite(+ocean.A) ? clamp(+ocean.A, 0, 1) : 0.7;
  const neg = kind === 'sad' || kind === 'fear' || kind === 'anger';
  let f = 1;
  if (neg) f *= clamp(1 - (N - 0.4) * 0.9, 0.45, 1.6);   // N 高 → 系数小 → 衰减慢
  if (kind === 'anger') f *= clamp(1 + (A - 0.5) * 0.6, 0.7, 1.4);
  return f;
}

/**
 * 推进一个逻辑步的瞬时情绪 levels。
 * @param levels  当前情绪分布 {joy:0..1,...}
 * @param opts    { params, negativeKinds, ocean, hasStimulus }
 * @returns 新的 levels（不改入参）
 */
export function decayStep(levels, opts = {}) {
  const p = normalizeParams(opts.params || {});
  const negSet = new Set(opts.negativeKinds || ['sad', 'fear', 'anger']);
  const out = {};
  const base = opts.base || 'calm';
  const baseBefore = clamp(Number(levels?.[base]) || 0, 0, 1);
  let before = 0, after = 0;
  for (const [k, v0] of Object.entries(levels || {})) {
    if (k === base) continue;
    const v = clamp(Number(v0) || 0, 0, 1);
    before += v;
    let rate = p.decayPerStep;
    if (negSet.has(k)) rate *= (1 - p.negStickiness * 0.5);
    if (p.oceanMod) rate *= oceanFactor(k, opts.ocean);
    const nv = clamp(v * Math.exp(-Math.max(0, rate)));
    out[k] = nv;
    after += nv;
  }
  // 衰减掉的质量守恒回流到基线情绪 —— 保证「负情绪比例真实下降」，
  // 不能套 chemical 的 1-1.8*sum 让位公式（那是给「真有刺激时平静让位」用的，
  // 纯衰减场景套它会让总量塌缩、归一化后负情绪比例反而反弹）。
  out[base] = clamp(Math.max(0.08, baseBefore + (before - after)));
  return normalizeMap(out);
}

/**
 * 推进一个逻辑步的 PAD（向基线回归 + 可选呼吸）。OU 式离散：
 *   x' = x + pull*(baseline - x) + breath*gauss()
 * @returns 新的 {p,a,d}
 */
export function padStep(pad, opts = {}) {
  const p = normalizeParams(opts.params || {});
  const base = normalizeBaseline(opts.baseline);
  const rng = typeof opts.rng === 'function' ? opts.rng : makeRng(opts.seed ?? 1);
  const cur = {
    p: c11(Number.isFinite(+pad?.p) ? +pad.p : base.p),
    a: c11(Number.isFinite(+pad?.a) ? +pad.a : base.a),
    d: c11(Number.isFinite(+pad?.d) ? +pad.d : base.d),
  };
  const out = {};
  for (const k of ['p', 'a', 'd']) {
    const drift = p.baselinePull * (base[k] - cur[k]);
    const noise = opts.hasStimulus ? 0 : p.breath * gaussian(rng); // 有刺激时不叠呼吸，避免盖过真实刺激
    out[k] = c11(cur[k] + drift + noise);
  }
  return out;
}

function normalizeMap(m) {
  const total = Object.values(m).reduce((a, b) => a + (Number(b) || 0), 0) || 1;
  const out = {};
  for (const [k, v] of Object.entries(m)) out[k] = (Number(v) || 0) / total;
  return out;
}

/**
 * 一次性推进 N 步，返回 {levels, pad}（纯函数，适合 tick 与仿真）。
 * @param state  { levels:{}, pad:{p,a,d} }
 */
export function evolve(state, steps = 1, opts = {}) {
  const p = normalizeParams(opts.params || {});
  const n = Math.max(0, Math.min(p.maxStepsPerTick, Math.floor(Number(steps) || 0)));
  let levels = { ...(state?.levels || {}) };
  let pad = { ...(state?.pad || {}) };
  const rng = typeof opts.rng === 'function' ? opts.rng : makeRng(opts.seed ?? 1);
  for (let i = 0; i < n; i++) {
    levels = decayStep(levels, { ...opts, params: p, rng });
    pad = padStep(pad, { ...opts, params: p, rng });
  }
  return { levels, pad };
}

/** 自检（供工厂/测试快速验证模块完整性与默认关闭语义）。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  const p = normalizeParams();
  add('默认关闭', p.enabled === false);
  const lv = evolve({ levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.6, a: 0.3, d: -0.2 } }, 5, { params: p, seed: 7 });
  add('内源衰减：负情绪下降', lv.levels.sad < 0.8, String(lv.levels.sad.toFixed(3)));
  add('基线回落：P 向基线回升', lv.pad.p > -0.6, `${(-0.6).toFixed(2)}→${lv.pad.p.toFixed(3)}`);
  add('levels 归一化', Math.abs(Object.values(lv.levels).reduce((a, b) => a + b, 0) - 1) < 1e-6);
  const a = evolve({ levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.6, a: 0.2, d: -0.2 } }, 3, { params: { ...p, breath: 0 }, seed: 7 });
  const b = evolve({ levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.6, a: 0.2, d: -0.2 } }, 3, { params: { ...p, breath: 0 }, seed: 7 });
  add('确定性：同种子同结果', JSON.stringify(a) === JSON.stringify(b));
  const s1 = evolve({ levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.6, a: 0.2, d: -0.2 } }, 3, { params: { ...p, breath: 0 }, seed: 1 });
  const s2 = evolve({ levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.6, a: 0.2, d: -0.2 } }, 3, { params: { ...p, breath: 0 }, seed: 999 });
  add('breath=0 与种子无关', JSON.stringify(s1) === JSON.stringify(s2));
  const nHi = decayStep({ calm: 0.2, sad: 0.8 }, { params: { ...p, oceanMod: true }, ocean: { N: 0.9 } });
  const nLo = decayStep({ calm: 0.2, sad: 0.8 }, { params: { ...p, oceanMod: true }, ocean: { N: 0.1 } });
  add('人格调制：N 高负情绪衰减更慢', nHi.sad > nLo.sad, `N0.9=${nHi.sad.toFixed(3)} N0.1=${nLo.sad.toFixed(3)}`);
  return out;
}

if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const r = selfCheck();
  let fail = 0;
  for (const t of r) { console.log((t.ok ? '  OK  ' : '  FAIL') + ' ' + t.name + (t.detail ? ' — ' + t.detail : '')); if (!t.ok) fail++; }
  console.log(`内源动力学自检：通过 ${r.length - fail}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
