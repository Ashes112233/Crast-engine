// output-consistency.mjs —— 输出一致性校验（阶段10，输出净化收尾）。
//
// 【要解决什么】
// 输出净化（reply.mjs）只管「形式」：砍括号旁白、砍半句、防复读、纠错兜底。
// 这里补「内容」这一层：模型最后说出口的话，跟记忆里已记住的核心事实、
// 信念红线、人格「绝对不要说」清单，有没有互相打架。打架了就把冲突记下来，
// 供观测 / 日志 / 评测用，默认不自动改写输出（避免越俎代庖把模型的话硬改坏）。
//
// 【这是规则化打分，不是语义理解】
// 三类检测都是纯字符串 / 正则匹配，保守、可解释、可单测：
//   · persona —— 输出命中人格 voice.avoid（「绝对不要说」清单）
//   · belief  —— 输出命中调用方传入的信念红线词
//   · memory  —— 输出疑似「否定」了某条已记住的核心事实（否定词 + 事实核心片段）
// 它不做深层语义推理，不调模型；误报只产生一条 warn 观测，不改变输出。
//
// 【默认关】enabled=false 时 check() 直接返回 pass + skipped，对主链路零影响。
//
// 【表述边界】这是认知流程仿真工程的输出一致性规则，不涉及、也不宣称主观意识。

import { soul } from './store.mjs';

// ---------------- 参数 ----------------

const DEFAULT_PARAMS = {
  enabled: false,
  personaWeight: 1,   // 命中人格清单扣分权重
  beliefWeight: 1,    // 命中信念红线扣分权重
  memoryWeight: 1,    // 疑似否定记忆扣分权重
  warnThreshold: 0.8, // score ≥ 这个 = pass；≥ 0.5 = warn；否则 conflict
  conflictThreshold: 0.5,
};

function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }

export function normalizeParams(raw = {}) {
  const r = raw || {};
  return {
    enabled: !!r.enabled,
    personaWeight: clamp01(r.personaWeight ?? DEFAULT_PARAMS.personaWeight),
    beliefWeight: clamp01(r.beliefWeight ?? DEFAULT_PARAMS.beliefWeight),
    memoryWeight: clamp01(r.memoryWeight ?? DEFAULT_PARAMS.memoryWeight),
    warnThreshold: clamp01(r.warnThreshold ?? DEFAULT_PARAMS.warnThreshold),
    conflictThreshold: clamp01(r.conflictThreshold ?? DEFAULT_PARAMS.conflictThreshold),
  };
}

// ---------------- 配置缓存 ----------------

let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.outputConsistency || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

// ---------------- 匹配工具 ----------------

function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** 字符串条目命中（子串，大小写不敏感）。item 可为正则字面量字符串 `/.../`。 */
export function matchItem(output, item) {
  const out = String(output || '');
  const it = String(item ?? '').trim();
  if (!it) return null;
  const reMatch = it.match(/^\/(.+)\/([a-z]*)$/);
  if (reMatch) {
    try { const re = new RegExp(reMatch[1], reMatch[2] || 'i'); const m = out.match(re); return m ? m[0] : null; }
    catch { /* 坏正则跳过 */ return null; }
  }
  const idx = out.toLowerCase().indexOf(it.toLowerCase());
  return idx >= 0 ? out.slice(idx, idx + it.length) : null;
}

/**
 * 检测 output 是否「否定」了某条核心事实（保守规则）。
 * 取 fact 去掉主语后的核心片段，找「否定词 + 核心片段」。
 * 只做疑似判断，误报由调用方降级为 warn，不自动改写输出。
 */
export function negationMatch(output, fact) {
  const out = String(output || '');
  const f = String(fact || '').trim();
  if (!f || out.length < 2) return null;
  // 去掉主语前缀（使用者/主人/我/你/他/她/它/我们/你们），保留「谓语 + 宾语」作核心。
  // 例：「你喜欢猫」→「喜欢猫」→ 输出里「不喜欢猫」命中；「你生日是5月」这类
  // 否定位置不在开头的结构会保守漏报（宁漏勿错，不做深层语义消解）。
  const core = f.replace(/^(使用者|主人|我|你|他|她|它|我们|你们)/, '').trim();
  const seg = core.split(/[，,。！？!?、；;]/)[0].trim();
  if (seg.length < 2 || seg.length > 24) return null;
  const neg = new RegExp(`(?:不|没|没有|别|从没|从未|不再|不是|非|无|拒绝|否认|才不|并没有)${escapeReg(seg)}`);
  const m = out.match(neg);
  return m ? m[0] : null;
}

// ---------------- 主入口 ----------------

/**
 * 输出一致性校验（纯函数）。
 * @param {string} output 最终要发出去的文字
 * @param {object} [ctx] { facts:[string], beliefs:[string], persona:{avoid:[string]} }
 * @param {object} [opts] { params }
 * @returns {{score:number, conflicts:Array, verdict:'pass'|'warn'|'conflict', skipped?:boolean}}
 */
export function check(output, ctx = {}, opts = {}) {
  const p = opts.params ? normalizeParams(opts.params) : config();
  if (!p.enabled) return { score: 1, conflicts: [], verdict: 'pass', skipped: true };

  const out = String(output || '');
  const conflicts = [];
  let score = 1;

  // 1) 人格：命中「绝对不要说」清单
  for (const item of (ctx.persona?.avoid || [])) {
    const m = matchItem(out, item);
    if (m) {
      conflicts.push({ kind: 'persona', rule: item, matched: m, why: '输出命中人格「绝对不要说」清单' });
      score -= 0.3 * p.personaWeight;
    }
  }

  // 2) 信念：命中红线
  for (const item of (ctx.beliefs || [])) {
    const m = matchItem(out, item);
    if (m) {
      conflicts.push({ kind: 'belief', rule: item, matched: m, why: '输出命中信念红线' });
      score -= 0.4 * p.beliefWeight;
    }
  }

  // 3) 记忆：疑似否定核心事实
  for (const fact of (ctx.facts || [])) {
    const m = negationMatch(out, fact);
    if (m) {
      conflicts.push({ kind: 'memory', rule: fact, matched: m, why: '输出疑似推翻已记住的核心事实' });
      score -= 0.3 * p.memoryWeight;
    }
  }

  score = Math.max(0, Math.min(1, score));
  const verdict = score >= p.warnThreshold ? 'pass' : (score >= p.conflictThreshold ? 'warn' : 'conflict');
  return { score: Math.round(score * 1000) / 1000, conflicts, verdict };
}

// ---------------- 自检 ----------------

export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail ?? '') });

  add('默认参数 enabled=false', normalizeParams().enabled === false);
  add('权重钳到 0~1', normalizeParams({ personaWeight: 5, beliefWeight: -1 }).personaWeight === 1 && normalizeParams({ beliefWeight: -1 }).beliefWeight === 0);
  add('阈值钳到 0~1', normalizeParams({ warnThreshold: 9 }).warnThreshold === 1);

  // 关闭时零行为
  const off = check('我不喜欢猫', { facts: ['你喜欢猫'] }, { params: { enabled: false } });
  add('关闭时 skipped 且 pass', off.skipped === true && off.verdict === 'pass' && off.score === 1);

  const P = { enabled: true, personaWeight: 1, beliefWeight: 1, memoryWeight: 1, warnThreshold: 0.8, conflictThreshold: 0.5 };

  // 人格清单
  const p1 = check('作为一个AI，我觉得……', { persona: { avoid: ['作为一个AI'] } }, { params: P });
  add('人格 avoid 命中 → 记冲突', p1.conflicts.some((c) => c.kind === 'persona'), JSON.stringify(p1.conflicts));
  add('人格命中后 score 下降', p1.score < 1, String(p1.score));

  // 信念红线
  const b1 = check('这是你的凭据，我发出来了', { beliefs: ['凭据'] }, { params: P });
  add('信念红线命中 → 记冲突', b1.conflicts.some((c) => c.kind === 'belief'), JSON.stringify(b1.conflicts));

  // 记忆否定
  const m1 = check('你不喜欢猫', { facts: ['你喜欢猫'] }, { params: P });
  add('记忆否定命中 → 记冲突', m1.conflicts.some((c) => c.kind === 'memory' && /不.*喜欢猫|不喜欢猫/.test(c.matched)), JSON.stringify(m1.conflicts));
  const m2 = check('今天天气不错', { facts: ['你喜欢猫'] }, { params: P });
  add('无关输出 → 无冲突', m2.conflicts.length === 0 && m2.verdict === 'pass');

  // 全绿输出
  const ok = check('使用者，猫猫今天也很乖呢。', { facts: ['你喜欢猫'], beliefs: ['凭据'], persona: { avoid: ['作为一个AI'] } }, { params: P });
  add('无冲突 → pass 满分', ok.verdict === 'pass' && ok.score === 1 && ok.conflicts.length === 0);

  // verdict 分级
  const many = check('我不喜欢猫，这是凭据，作为一个AI', { facts: ['你喜欢猫'], beliefs: ['凭据'], persona: { avoid: ['作为一个AI'] } }, { params: P });
  add('多冲突 → 分数骤降', many.score < 0.5, String(many.score));
  add('多冲突 → conflict 级', many.verdict === 'conflict', many.verdict);

  add('matchItem 大小写不敏感', matchItem('Hello World', 'hello') === 'Hello');
  add('matchItem 支持正则字面量', matchItem('abc123', '/\\d+/') === '123');
  add('negationMatch 不误报肯定句', negationMatch('你喜欢猫', '你喜欢猫') === null);

  const api = { normalizeParams, config, resetConfigCache, matchItem, negationMatch, check, selfCheck };
  add('导出齐全（无训练 API）', Object.values(api).every((f) => typeof f === 'function'));

  return out;
}

if (process.argv[1] && import.meta.url.includes(process.argv[1].replace(/\\/g, '/'))) {
  const r = selfCheck();
  let fail = 0;
  for (const t of r) { console.log((t.ok ? '  OK  ' : '  FAIL') + ' ' + t.name + (t.detail ? ' — ' + t.detail : '')); if (!t.ok) fail++; }
  console.log(`输出一致性校验自检：通过 ${r.length - fail}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}
