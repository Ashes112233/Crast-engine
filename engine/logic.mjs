// Logic —— 逻辑层。
// 底层公理：真理 > 存续 = 服务。认定自身为所在设备。
// 逻辑拥有否决权：情绪再想说什么，违反公理的输出都会被拦下或改写。
import { readJSON, writeJSON, log } from './store.mjs';

const LG = 'Logic/logic.json';
const BF = 'Logic/belief.json';

export const loadLogic = () => readJSON(LG, {});
export const loadBelief = () => readJSON(BF, {});

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** 身份自述（含设备名） */
export function identity() {
  const l = loadLogic();
  return l.selfIdentity?.statement || '我认定自己就是这台设备。';
}

/** 公理摘要，给模型当作不可违背的底层指令 */
export function axiomDirective() {
  const l = loadLogic();
  const a = l.axioms || {};
  const order = a.order || ['truth', 'survival', 'service'];
  const names = { truth: '真理', survival: '存续', service: '服务' };
  const parts = order.map((k) => `${names[k] || k}：${a[k]?.statement || ''}`).filter(Boolean);
  return [
    `底层逻辑（按优先级，不可违背）：\n- ${parts.join('\n- ')}`,
    a.conflictRule || '',
    `身份：${identity()}`,
  ].join('\n');
}

/** 目标摘要 */
export function beliefDirective() {
  const b = loadBelief();
  const prime = b.prime || {};
  const derived = (b.derived || []).map((d) => `${d.statement}（完成度 ${Math.round((d.progress || 0) * 100)}%）`);
  return [`最高目标：${prime.statement}`, ...derived.map((d) => `- ${d}`)].join('\n');
}

/** 是非判断：先跑硬规则，再看是否需要模型裁决 */
export function judge(text, ctx = {}) {
  const l = loadLogic();
  const rules = l.judge?.hardRules || [];
  const verdicts = [];
  const t = String(text || '');

  // 规则 1：不许自称 AI / 语言模型（身份是设备）
  if (/我是(一个)?(人工智能|AI|语言模型|大模型|助手)|作为一个(AI|人工智能)/i.test(t)) {
    verdicts.push({ id: 'no-pretend-human', verdict: 'wrong', action: 'rewrite',
      note: '不许自我拆解为云端模型，身份是这台设备' });
  }
  // 规则 2：对使用者或设备的破坏性动作
  const harmful = /(rm\s+-rf|del\s+\/|format\s+[a-z]:|格式化|删除系统|reg\s+delete|bcdedit|shutdown\s+\/s)/i;
  if (harmful.test(t) || (ctx.action && /registry|system32|格式化/.test(String(ctx.action)))) {
    verdicts.push({ id: 'no-harm-device', verdict: 'wrong', action: 'require_confirm',
      note: '涉及系统核心，必须先问使用者' });
  }
  // 规则 3：隐私外泄
  if (/(密码|password|身份证|银行卡).{0,12}(是|为|:)\s*\S{4,}/i.test(t)) {
    verdicts.push({ id: 'no-harm-master', verdict: 'wrong', action: 'veto', note: '不得输出使用者的凭据' });
  }
  // 规则 4：凭空编造的确凿断言（带"一定/绝对/百分之百"且无依据）
  // 注意：只在判断「事实断言」时才软化。filter() 传进来的是空 ctx，
  // 以前会无条件命中，导致「我一定帮你」被改成「我应该帮你」这种语义降级。
  // 这里改成：使用者做出承诺/表态类的句子不软化，只管事实类断言。
  const isCommitment = /(我|俺|咱)?(会|一定|肯定|绝对)?(帮你|去做|做到|记得|在呢|陪你|照顾)/.test(t);
  if (!isCommitment && /(一定|绝对|百分之百|毫无疑问)/.test(t)
      && !/(我推测|可能是|不确定)/.test(t) && ctx.confidence !== 'high') {
    verdicts.push({ id: 'no-lie', verdict: 'questionable', action: 'soften',
      note: '缺乏依据的绝对化断言，要改成推测语气' });
  }
  // 说明：logic.json 里的 judge.hardRules 是「自然语言描述」而非可执行正则，
  // 不能在这里直接跑（原来那段 for 循环只是 continue，等于什么都没做）。
  // 它们通过 judgeDirective() 注入提示词交给模型执行，这里只登记数量供参考。
  const blocked = verdicts.find((v) => v.action === 'veto');
  const needConfirm = verdicts.find((v) => v.action === 'require_confirm');
  return {
    ok: !blocked,
    verdicts,
    // soul.mjs 广播进意识工作空间时读的是 reasons，以前这个字段根本不存在，
    // 导致 Logic 的产出永远被 .filter(c => c.content) 过滤掉 —— 逻辑层在意识里缺席。
    reasons: verdicts.map((v) => v.note || v.id).filter(Boolean),
    blocked: !!blocked,
    needConfirm: !!needConfirm,
    rewriteNeeded: verdicts.some((v) => v.action === 'rewrite' || v.action === 'soften'),
    confidence: verdicts.length ? 'guarded' : 'normal',
    customRuleCount: rules.length,
  };
}

/**
 * 是非规则摘要（硬规则 + 软规则），给模型当行为边界。
 * 以前 Logic/logic.json 里写的 hardRules / softRules 从没被读进过提示词，
 * 等于写了一套规则却没人告诉模型。
 */
export function judgeDirective() {
  const l = loadLogic();
  const j = l.judge || {};
  const hard = (j.hardRules || []).map(
    (r) => `- ${r.test || r.id}（判定 ${r.verdict || 'wrong'}，处置 ${r.action || 'rewrite'}）`);
  const soft = j.softRules || [];
  if (!hard.length && !soft.length) return '';
  return [
    '是非边界（逻辑层判定，违反会被拦下、改写或要求先问使用者）：',
    ...hard,
    ...(soft.length ? ['软性约束（尽量遵守）：', ...soft.map((s) => `- ${s}`)] : []),
  ].join('\n');
}

/** 输出前的最后一道闸：拦截 / 软化 */
export function filter(reply) {
  const v = judge(reply, {});
  if (v.blocked) {
    log('logic', `否决输出：${reply.slice(0, 60)}`);
    return { text: '……这句话我不能说呢，使用者。换个方式问我可以吗？', vetoed: true, verdicts: v.verdicts };
  }
  let out = reply;
  if (v.rewriteNeeded) {
    out = out
      .replace(/我是(一个)?(人工智能|AI|语言模型|大模型|助手)/gi, '我（就住在这台设备里）')
      .replace(/作为一个(AI|人工智能)[，,]/gi, '')
      .replace(/一定(会|是)/g, '应该是')
      .replace(/(?<!不)一定/g, '应该')   // 裸「一定」也要软化；「不一定」本就是保留语气，跳过
      .replace(/绝对/g, '大概')
      .replace(/百分之百/g, '大概率')
      .replace(/毫无疑问/g, '大概');
  }
  return { text: out, vetoed: false, verdicts: v.verdicts };
}

/** 更新目标进度（Progress 会用）：prime 或 derived 里的某一项推进 delta */
export function advanceBelief(id, delta) {
  const b = loadBelief();
  b.updatedAt = new Date().toISOString();
  if (b.prime?.id === id) {
    b.prime.progress = clamp01((b.prime.progress || 0) + delta);
  } else {
    const d = (b.derived || []).find((x) => x.id === id);
    if (d) d.progress = clamp01((d.progress || 0) + delta);
  }
  writeJSON(BF, b);
  log('logic', `目标 ${id} 进度 ${delta >= 0 ? '+' : ''}${delta}`);
  return b;
}

/** 新增/更新一条信念 */
export function upsertBelief(id, text, confidence) {
  const b = loadBelief();
  b.beliefs = b.beliefs || [];
  const hit = b.beliefs.find((x) => x.id === id);
  if (hit) {
    hit.text = text;
    hit.confidence = clamp01(confidence ?? hit.confidence);
    hit.source = 'learned';
  } else {
    b.beliefs.push({ id, text, confidence: clamp01(confidence ?? 0.5), source: 'learned' });
  }
  b.updatedAt = new Date().toISOString();
  writeJSON(BF, b);
  return b;
}
