// ConsciousnessSalience —— 显著性打分（阶段6，插件式、默认关）。
//
// 定位：认知流程仿真工程。这里实现的是「候选内容该不该进入主意识推演」的
//       工程化打分规则，不宣称主观意识、不硬编码第三方心智理论标签。
//       自研的全局工作空间架构在先，本模块只是补上它一直缺的「自动打分」一环。
//
// 现状缺口：consciousness.broadcast() 的 salience 由调用方手填常数（0.3/0.55/0.9…），
//           没有统一的、基于当下心智状态的打分；低于阈值的内容直接丢弃，
//           没有「后台隐性处理」通道。阶段6补这两点。
//
// 五因子（全部可配权重、0~1 归一化）：
//   ① 情绪波动 affectDelta   —— 当前情绪强度/与基线偏离越大，越容易闯进意识
//   ② 信念冲突 beliefConflict —— logic 判定需要确认/自相矛盾的内容优先
//   ③ 记忆关联 memoryWeight   —— 关联记忆的权重/强度越高越显著
//   ④ 人格匹配 personaMatch   —— 内容贴合当前人格关注点（如傲娇对"被小看"敏感）
//   ⑤ 交互新鲜度 freshness    —— 刚发生/刚被提起的内容更新鲜
//
// 纯函数：只读入参、返回分数，不碰文件、不 import 其它一级模块（避免循环依赖）。
// 默认关闭：enabled=false 时调用方直接跳过，行为与封板版逐字节一致。

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const num = (v) => (Number.isFinite(+v) ? +v : 0);

/** 默认权重（总和≈1，均分；都可通过 soul.consciousness.salience.weights 覆盖）。 */
export const DEFAULT_WEIGHTS = Object.freeze({
  affectDelta: 0.25,
  beliefConflict: 0.25,
  memoryWeight: 0.2,
  personaMatch: 0.15,
  freshness: 0.15,
});

export const DEFAULT_PARAMS = Object.freeze({
  enabled: false,
  base: 0.15,           // 基线分：即使五因子都低，也保底这么点（避免所有内容都 0）
  usePersonaMod: true,  // 是否按人格旋钮调制（神经质/傲娇影响情绪与冲突因子）
});

/** 配置钳制：坏配置回落默认，不抛错。 */
export function normalizeParams(cfg = {}) {
  const w = cfg.weights || {};
  const weights = {};
  let sum = 0;
  for (const [k, d] of Object.entries(DEFAULT_WEIGHTS)) {
    const v = num(w[k]);
    weights[k] = Number.isFinite(+w[k]) ? clamp(v, 0, 1) : d;
    sum += weights[k];
  }
  // 权重归一化到总和 1（用户随手填 2/3 也不会让分数爆表）
  if (sum > 0) for (const k of Object.keys(weights)) weights[k] = weights[k] / sum;
  else Object.assign(weights, DEFAULT_WEIGHTS);
  return {
    enabled: cfg.enabled === true,
    base: Number.isFinite(+cfg.base) ? clamp(+cfg.base, 0, 0.5) : DEFAULT_PARAMS.base,
    usePersonaMod: cfg.usePersonaMod !== false,
    weights,
  };
}

/**
 * 五个因子的默认值 —— 调用方按当下心智状态填。都是 0~1。
 *   affectDelta   : 可用 |chemical.snapshot().pad.p| 或情绪强度
 *   beliefConflict: logic.judge() 的 needConfirm ? 1 : 0，或信念矛盾度
 *   memoryWeight  : 关联记忆强度（0~1），无关联给 0
 *   personaMatch  : 内容与当前人格关注点的贴合度（0~1）
 *   freshness     : 1 - 距今分钟/窗口，刚发生≈1
 */
export function normalizeFactors(f = {}) {
  return {
    affectDelta: clamp(num(f.affectDelta), 0, 1),
    beliefConflict: clamp(num(f.beliefConflict), 0, 1),
    memoryWeight: clamp(num(f.memoryWeight), 0, 1),
    personaMatch: clamp(num(f.personaMatch), 0, 1),
    freshness: clamp(num(f.freshness), 0, 1),
  };
}

/** 人格调制：神经质 N 高 → 情绪波动更抓注意力；好胜心（低宜人 A）→ 信念冲突更扎眼。 */
function personaMod(factors, persona = {}) {
  const N = clamp(num(persona.ocean?.N ?? 0.4), 0, 1);
  const A = clamp(num(persona.ocean?.A ?? 0.7), 0, 1);
  return {
    ...factors,
    affectDelta: clamp(factors.affectDelta * (1 + (N - 0.4) * 0.5), 0, 1),
    beliefConflict: clamp(factors.beliefConflict * (1 + (0.7 - A) * 0.5), 0, 1),
  };
}

/**
 * 显著性打分主函数。
 * @param factors 五因子（0~1），缺的按 0
 * @param opts { params, persona, personaMod }
 * @returns 0~1 的显著性分数
 */
export function score(factors = {}, opts = {}) {
  const p = normalizeParams(opts.params || {});
  let f = normalizeFactors(factors);
  if (p.usePersonaMod && opts.persona) f = personaMod(f, opts.persona);
  let s = p.base;
  for (const [k, w] of Object.entries(p.weights)) s += w * f[k];
  return clamp(s, 0, 1);
}

/**
 * 新鲜度辅助：把时间戳换算成 0~1（windowMs 内线性衰减，越新越接近 1）。
 */
export function freshnessOf(atMs, nowMs = Date.now(), windowMs = 30 * 60_000) {
  const t = num(atMs);
  if (t <= 0) return 0;
  const age = Math.max(0, nowMs - t);
  return clamp(1 - age / Math.max(1, windowMs), 0, 1);
}

/**
 * 批量给候选打分：给每个 candidate 补上/覆盖 salience（不改动入参）。
 * @param candidates [{source,content,salience?,factors?,...}]
 * @param opts { params, persona, factorFor? }  factorFor(candidate) 可动态产五因子
 * @returns 新数组，每项带 salience 与 factors
 */
export function scoreCandidates(candidates = [], opts = {}) {
  const p = normalizeParams(opts.params || {});
  return candidates.map((c) => {
    const factors = normalizeFactors(typeof opts.factorFor === 'function' ? opts.factorFor(c) : (c?.factors || {}));
    return { ...c, factors, salience: score(factors, { params: p, persona: opts.persona }) };
  });
}

/**
 * 【主链路接线】给一批广播候选附加五因子（阶段6收尾）。
 * 纯函数：只读 ctx、不碰文件、不做开关判断——开关仍由 consciousness.broadcast 控制。
 *
 * 设计：每个候选按 source 拿一个「主因子」，其余因子给 0，freshness 单独给。
 *       percept/logic 是本轮刚发生的 → 新鲜度 1；memory 是历史 → 稍旧。
 *       已有 factors 的候选原样保留（调用方可自行覆盖）。
 *
 * @param candidates [{source,content,...}]
 * @param ctx { intensity, beliefConflict, memoryWeight, personaMatch, memoryFreshness, boost }
 *             boost 可选：{ affectDelta, beliefConflict } —— 阶段7 PP 预测误差信号叠加到此二因子
 * @returns 新数组，每项带 factors（已归一化）
 */
export function attachFactors(candidates = [], ctx = {}) {
  const boost = ctx.boost || {};
  const intensity = clamp(num(ctx.intensity) + num(boost.affectDelta));
  const conflict = clamp(num(ctx.beliefConflict) + num(boost.beliefConflict));
  const memW = clamp(num(ctx.memoryWeight));
  const persona = clamp(num(ctx.personaMatch));
  const memFresh = clamp(num(ctx.memoryFreshness ?? 0.6));
  const FRESH = 1;
  return candidates.map((c) => {
    if (!c || c.factors) return c;
    let f;
    switch (c.source) {
      case 'chemical': f = { affectDelta: intensity, freshness: FRESH }; break;
      case 'memory':   f = { memoryWeight: memW, freshness: memFresh }; break;
      case 'logic':    f = { beliefConflict: conflict, freshness: FRESH }; break;
      case 'percept':  f = { freshness: FRESH }; break;
      case 'affect':   f = { affectDelta: clamp(intensity * 0.6), freshness: FRESH }; break;
      case 'relation': f = { personaMatch: persona, freshness: FRESH }; break;
      default:         f = { freshness: FRESH };
    }
    return { ...c, factors: normalizeFactors(f) };
  });
}

/** 自检（供测试/工厂快速验证）。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('默认关闭', normalizeParams().enabled === false);
  const zero = score({}, { params: { ...normalizeParams(), base: 0 } });
  add('五因子全 0 → 0', zero === 0, String(zero));
  const full = score({ affectDelta: 1, beliefConflict: 1, memoryWeight: 1, personaMatch: 1, freshness: 1 }, { params: normalizeParams() });
  add('五因子全 1 → 接近上限', full > 0.99, full.toFixed(3));
  const w = normalizeParams({ weights: { affectDelta: 1, beliefConflict: 0, memoryWeight: 0, personaMatch: 0, freshness: 0 }, base: 0 });
  add('权重归一化到 1', Math.abs(Object.values(w.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  add('单因子权重生效', score({ affectDelta: 1 }, { params: w }) === 1, String(score({ affectDelta: 1 }, { params: w })));
  const hiN = score({ affectDelta: 0.5 }, { params: { ...normalizeParams(), base: 0 }, persona: { ocean: { N: 0.9 } } });
  const loN = score({ affectDelta: 0.5 }, { params: { ...normalizeParams(), base: 0 }, persona: { ocean: { N: 0.1 } } });
  add('人格调制：N 高情绪因子更显著', hiN > loN, `${hiN.toFixed(3)} > ${loN.toFixed(3)}`);
  add('新鲜度衰减', freshnessOf(Date.now() - 15 * 60_000, Date.now(), 30 * 60_000) < 0.6);
  const wired = attachFactors([{ source: 'logic', content: 'x' }], { beliefConflict: 1 });
  add('接线：logic 候选带信念冲突因子', wired[0].factors.beliefConflict === 1);
  const preserved = attachFactors([{ source: 'time', content: 'x', factors: { freshness: 0.2 } }], {});
  add('接线：已有 factors 不被覆盖', preserved[0].factors.freshness === 0.2);
  const api = { score, scoreCandidates, normalizeParams, normalizeFactors, freshnessOf, attachFactors, selfCheck };
  add('导出齐全', Object.values(api).every((f) => typeof f === 'function'));
  return out;
}

if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const r = selfCheck();
  let fail = 0;
  for (const t of r) { console.log((t.ok ? '  OK  ' : '  FAIL') + ' ' + t.name + (t.detail ? ' — ' + t.detail : '')); if (!t.ok) fail++; }
  console.log(`显著性打分自检：通过 ${r.length - fail}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
