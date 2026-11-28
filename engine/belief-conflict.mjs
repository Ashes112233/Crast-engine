// Belief Conflict —— 信念冲突裁决（阶段9）。
//
// 现状：belief.mjs 的 fuse()（Josang 共识融合）在双方意见分歧很大时，只是把分歧
// 全部转成不确定度 —— 它检测到了冲突，却没有「冲突时到底该信谁」的裁决策略。
// 结果就是：一条靠谱的新证据和一条过时的旧信念撞上时，只会糊成一坨不确定，
// 旧信念既没被推翻、新证据也没被采纳，两边都白学。
//
// 这里补上冲突裁决策略：当新证据与既有信念方向相反（互斥）时，按三个量裁决——
//   1) 旧信念的不确定度 u（它自己拿不拿得准）；
//   2) 新证据的来源信任度 trust（来路可不可信）；
//   3) 旧信念被独立确认的次数 evidence（它背后有没有足够多的证据撑着）。
// 裁决出四种处置：
//   accept-new  采纳新证据（旧信念本就不确定 + 新证据来路可信）
//   retain-old  保留旧信念（旧信念证据充分 + 新证据来路较弱）
//   suspend     悬置（双方都高度确定却互相矛盾，谁也不采信，拉高不确定度等更多证据）
//   revise      折中修正（冲突中等，按来源信任加权融合）
// 无实质冲突时直接走共识融合（fuse），行为与 belief.mjs 一致。
//
// 纯函数 + 薄存储，默认关：enabled=false 时 adjudicate 直接返回 skip、不写盘。
// 这是认知流程仿真工程的信念裁决规则，不宣称主观意识、不套第三方理论标签。
import { readJSON, writeJSON, appendJSONL, readJSONL, log, soul } from './store.mjs';

const CONFLICTS = 'Logic/conflicts.jsonl';

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// 默认参数（可被 soul.beliefConflict 覆盖）
const DEFAULT_PARAMS = {
  enabled: false,
  conflictThreshold: 0.2,    // 冲突度 ≥ 这个才算「冲突」，否则走共识融合
  acceptTrustMin: 0.6,       // 采纳新证据：新证据来源信任 ≥ 这个
  prevUncertainMin: 0.35,    // 采纳新证据：旧信念不确定度 ≥ 这个（旧信念本就不牢靠）
  nextUncertainMax: 0.35,    // 采纳新证据：新证据不确定度 ≤ 这个（新证据自己也得够确定）
  retainEvidenceMin: 3,      // 保留旧信念：旧信念被独立确认 ≥ 这个次数
  retainTrustMax: 0.45,      // 保留旧信念：新证据来源信任 ≤ 这个
  suspendUncertainMax: 0.25, // 悬置：双方不确定度都 ≤ 这个（都高度确定却矛盾）
  persist: true,             // 是否落盘冲突日志
};

export function normalizeParams(raw = {}) {
  const r = raw || {};
  return {
    enabled: !!r.enabled,
    conflictThreshold: clamp01(num(r.conflictThreshold, DEFAULT_PARAMS.conflictThreshold)),
    acceptTrustMin: clamp01(num(r.acceptTrustMin, DEFAULT_PARAMS.acceptTrustMin)),
    prevUncertainMin: clamp01(num(r.prevUncertainMin, DEFAULT_PARAMS.prevUncertainMin)),
    nextUncertainMax: clamp01(num(r.nextUncertainMax, DEFAULT_PARAMS.nextUncertainMax)),
    retainEvidenceMin: Math.max(1, Math.round(num(r.retainEvidenceMin, DEFAULT_PARAMS.retainEvidenceMin))),
    retainTrustMax: clamp01(num(r.retainTrustMax, DEFAULT_PARAMS.retainTrustMax)),
    suspendUncertainMax: clamp01(num(r.suspendUncertainMax, DEFAULT_PARAMS.suspendUncertainMax)),
    persist: r.persist !== false,
  };
}

// 配置缓存：60s 读一次 soul.beliefConflict
let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.beliefConflict || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

/** 归一化一个主观意见 ω = (b, d, u)，b+d+u=1 */
export function normalizeOpinion(w) {
  const b = clamp01(num(w?.b));
  const d = clamp01(num(w?.d));
  const u = clamp01(num(w?.u));
  const s = (b + d + u) || 1;
  return { b: b / s, d: d / s, u: u / s };
}

/** 期望概率 E(ω) = b + 0.5·u */
export function expectation(w) {
  const o = normalizeOpinion(w);
  return clamp01(o.b + 0.5 * o.u);
}

/**
 * 冲突度（Josang 冲突度量）：两个意见互斥的程度，0~1。
 * conflict = b1·d2 + d1·b2 —— 一个说「信」、另一个说「不信」交叉相乘。
 */
export function conflictOf(prev, next) {
  const p = normalizeOpinion(prev);
  const n = normalizeOpinion(next);
  return clamp01(p.b * n.d + p.d * n.b);
}

/** 共识融合（与 belief.mjs 的 Josang fusion 一致）：分歧越大不确定度越高 */
export function fuse(w1, w2) {
  const a = normalizeOpinion(w1);
  const b = normalizeOpinion(w2);
  const kappa = a.u + b.u - a.u * b.u;
  if (kappa <= 1e-9) {
    const conflict = (a.b * b.d + a.d * b.b);
    return normalizeOpinion({
      b: (a.b + b.b) / 2 * (1 - conflict),
      d: (a.d + b.d) / 2 * (1 - conflict),
      u: Math.max(0.2, conflict),
    });
  }
  return normalizeOpinion({
    b: (a.b * b.u + b.b * a.u) / kappa,
    d: (a.d * b.u + b.d * a.u) / kappa,
    u: (a.u * b.u) / kappa,
  });
}

/**
 * 裁决新旧信念的冲突。
 *
 * @param {object} prev 既有信念意见 {b,d,u}
 * @param {object} next 新证据意见 {b,d,u}
 * @param {object} meta 元数据 { prevSource, prevEvidence, prevTrust, nextSource, nextTrust }
 * @param {object} opts { params?, persist? }
 * @returns {{enabled, verdict, resulting, conflict, why}}
 *   verdict ∈ 'skip'|'fuse'|'accept-new'|'retain-old'|'suspend'|'revise'
 */
export function adjudicate({ prev, next, meta = {} }, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  const P = normalizeOpinion(prev);
  const N = normalizeOpinion(next);
  const conflict = conflictOf(P, N);

  const prevEvidence = Math.max(0, Math.round(num(meta.prevEvidence)));
  const prevTrust = clamp01(num(meta.prevTrust, 0.5));
  const nextTrust = clamp01(num(meta.nextTrust, 0.5));
  const prevSource = String(meta.prevSource || 'unknown');
  const nextSource = String(meta.nextSource || 'unknown');

  if (!p.enabled) {
    return { enabled: false, verdict: 'skip', resulting: N, conflict,
      why: '信念冲突裁决未开启（beliefConflict.enabled=false）' };
  }

  // 无实质冲突：直接共识融合（沿用 belief.mjs 行为）
  if (conflict < p.conflictThreshold) {
    const merged = fuse(P, N);
    return { enabled: true, verdict: 'fuse', resulting: merged, conflict,
      why: `冲突度 ${conflict.toFixed(2)} 低于阈值，共识融合` };
  }

  // 有冲突 → 按证据强度 / 来源信任 / 确定度裁决
  let verdict, resulting, why;
  // 1) 旧信念本就不牢靠 + 新证据可信且够确定 → 采纳新证据
  if (P.u >= p.prevUncertainMin && nextTrust >= p.acceptTrustMin && N.u <= p.nextUncertainMax) {
    verdict = 'accept-new'; resulting = N;
    why = `旧信念不确定度 ${P.u.toFixed(2)} 偏高，新证据可信(${nextTrust.toFixed(2)})且够确定(${N.u.toFixed(2)})，采纳新证据`;
  // 2) 旧信念证据充分 + 新证据来源较弱 → 保留旧信念
  } else if (prevEvidence >= p.retainEvidenceMin && nextTrust <= p.retainTrustMax) {
    verdict = 'retain-old'; resulting = P;
    why = `旧信念已被独立确认 ${prevEvidence} 次，新证据来源较弱(${nextTrust.toFixed(2)})，保留旧信念`;
  // 3) 双方都高度确定却矛盾 → 悬置，拉高不确定度等更多证据
  } else if (P.u <= p.suspendUncertainMax && N.u <= p.suspendUncertainMax) {
    verdict = 'suspend';
    resulting = normalizeOpinion({
      b: (P.b + N.b) / 2 * 0.3,
      d: (P.d + N.d) / 2 * 0.3,
      u: clamp01(0.4 + conflict),
    });
    why = '双方都高度确定却互相矛盾，悬置待更多证据';
  // 4) 其余：冲突中等 → 按来源信任加权折中
  } else {
    verdict = 'revise';
    const total = prevTrust + nextTrust || 1;
    resulting = normalizeOpinion({
      b: (P.b * prevTrust + N.b * nextTrust) / total,
      d: (P.d * prevTrust + N.d * nextTrust) / total,
      u: (P.u * prevTrust + N.u * nextTrust) / total,
    });
    why = `冲突中等，按来源信任折中（旧 ${prevTrust.toFixed(2)} / 新 ${nextTrust.toFixed(2)}）`;
  }

  const out = { enabled: true, verdict, resulting, conflict, why,
    prevSource, nextSource, prevEvidence };
  if (p.persist !== false && (opts.persist !== false)) recordConflict(out);
  return out;
}

/** 记录一次冲突裁决（审计用，可回查） */
export function recordConflict(entry) {
  try {
    appendJSONL(CONFLICTS, { ts: Date.now(), ...entry });
  } catch (e) { log('belief-conflict', `写冲突日志失败：${e.message}`); }
}

/** 最近若干条冲突裁决记录 */
export function conflicts(n = 20) {
  return readJSONL(CONFLICTS, 400).slice(-n);
}

/** 自检。 */
export function selfCheck() {
  const tests = [];
  const T = (name, ok, detail = '') => tests.push({ name, ok, detail });

  // 默认关：adjudicate 返回 skip、不写盘
  const disabled = adjudicate(
    { prev: { b: 0.8, d: 0.1, u: 0.1 }, next: { b: 0.1, d: 0.8, u: 0.1 }, meta: { nextTrust: 0.9 } },
    { params: { enabled: false }, persist: false });
  T('默认关 → skip', disabled.verdict === 'skip', disabled.verdict);

  // 归一化
  const norm = normalizeOpinion({ b: 2, d: -1, u: 0.5 });
  T('意见归一化 b+d+u=1', Math.abs(norm.b + norm.d + norm.u - 1) < 1e-9, JSON.stringify(norm));

  // 冲突度
  T('同向意见冲突度≈0', conflictOf({ b: 0.8, d: 0.02, u: 0.18 }, { b: 0.7, d: 0.02, u: 0.28 }) < 0.1);
  T('反向意见冲突度高', conflictOf({ b: 0.8, d: 0.1, u: 0.1 }, { b: 0.1, d: 0.8, u: 0.1 }) > 0.5);

  // 无冲突 → fuse
  const fused = adjudicate(
    { prev: { b: 0.7, d: 0.1, u: 0.2 }, next: { b: 0.6, d: 0.1, u: 0.3 }, meta: { nextTrust: 0.7 } },
    { params: { enabled: true }, persist: false });
  T('无冲突 → fuse', fused.verdict === 'fuse', fused.verdict);

  const P_ON = { enabled: true, conflictThreshold: 0.2, acceptTrustMin: 0.6, prevUncertainMin: 0.35,
    nextUncertainMax: 0.35, retainEvidenceMin: 3, retainTrustMax: 0.45, suspendUncertainMax: 0.25 };

  // accept-new：旧信念不牢靠 + 新证据可信且够确定
  const acc = adjudicate(
    { prev: { b: 0.3, d: 0.2, u: 0.5 }, next: { b: 0.1, d: 0.8, u: 0.1 }, meta: { prevEvidence: 1, nextTrust: 0.9 } },
    { params: P_ON, persist: false });
  T('旧不牢靠+新可信 → accept-new', acc.verdict === 'accept-new', acc.verdict);
  T('accept-new 结果=新证据', Math.abs(acc.resulting.d - 0.8) < 1e-6, String(acc.resulting.d));

  // retain-old：旧信念证据充分 + 新证据弱
  const ret = adjudicate(
    { prev: { b: 0.85, d: 0.05, u: 0.1 }, next: { b: 0.1, d: 0.8, u: 0.1 }, meta: { prevEvidence: 5, nextTrust: 0.3 } },
    { params: P_ON, persist: false });
  T('旧证据充分+新弱 → retain-old', ret.verdict === 'retain-old', ret.verdict);

  // suspend：双方都高度确定却矛盾
  const sus = adjudicate(
    { prev: { b: 0.9, d: 0.05, u: 0.05 }, next: { b: 0.05, d: 0.9, u: 0.05 }, meta: { nextTrust: 0.8 } },
    { params: P_ON, persist: false });
  T('双高确定矛盾 → suspend', sus.verdict === 'suspend', sus.verdict);
  T('suspend 拉高不确定度', sus.resulting.u > 0.4, String(sus.resulting.u));

  // revise：中等冲突（旧不够不牢靠、新证据不够弱、双方不够死磕）
  const rev = adjudicate(
    { prev: { b: 0.6, d: 0.2, u: 0.2 }, next: { b: 0.1, d: 0.5, u: 0.4 }, meta: { prevEvidence: 1, prevTrust: 0.5, nextTrust: 0.6 } },
    { params: P_ON, persist: false });
  T('中等冲突 → revise', rev.verdict === 'revise', rev.verdict);

  // 参数钳制
  const np = normalizeParams({ enabled: true, conflictThreshold: 5, acceptTrustMin: -1, retainEvidenceMin: 0 });
  T('conflictThreshold 钳到 1', np.conflictThreshold === 1);
  T('acceptTrustMin 钳到 0', np.acceptTrustMin === 0);
  T('retainEvidenceMin 至少 1', np.retainEvidenceMin >= 1);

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
