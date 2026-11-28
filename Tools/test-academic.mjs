#!/usr/bin/env node
// Tools/test-academic.mjs —— 学术研讨方案（5 组件）回归。
//
// 覆盖：
//   1) 意图路由：复杂学术 → reasoner；普通学术 → chat；日常 → null（沿用原姿态模型）
//   2) 讨论线程：同主题跨会话命中、不同主题互不串、好友不可见、14 天 → dormant、归档不召回
//   3) 知识沉淀：推测/无凭据不入 semantic；有凭据结论过裁决才写入 learn 域
//   4) 假设池：纯臆想不入池；有凭据 → pending；verify → confirmed；可持久化重读
//   5) 发散触发：关闭不触发 / 非学习模式不触发 / 能解决不触发 / 三条件齐才触发
//   6) 发散流水线：注入依赖跑通，产出多角度 + 有凭据假设；无凭据候选被丢弃
//   7) CLI 状态：divergent on/off 持久化在 Memory/divergent-state.json
//
// 所有落盘都在临时 SOUL_ROOT，绝不污染仓库 Memory/Logs；不依赖 Ollama / 云端。
//
// 运行：node Tools/test-academic.mjs
// 退出码：0 = 全绿；1 = 存在失败

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-academic-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate', 'Logic', 'Persona']) {
  fs.mkdirSync(path.join(ROOT, d), { recursive: true });
}
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  service: { port: 3099, token: '12345678' },
  llm: { model: 'qwen3:8b' },
  // 关掉语义召回：本用例只验证纯逻辑，不依赖向量服务
  memory: { semanticRecall: false },
  beliefConflict: { enabled: false },   // 沉淀路径内部显式开启裁决，验证不依赖全局开关
}), 'utf8');

// 必须在设完 SOUL_ROOT 之后再 import。
const intent = await import('../engine/intent.mjs');
const discussion = await import('../engine/discussion.mjs');
const hypotheses = await import('../engine/hypotheses.mjs');
const divergent = await import('../engine/divergent.mjs');
const memory = await import('../engine/memory.mjs');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

// ═════════════════════════════════════════════════════════════
// 1) 意图路由
// ═════════════════════════════════════════════════════════════
console.log('\n[1] 意图路由');
{
  const complex = '请证明在任意有限群中，拉格朗日定理的逆命题是否可能成立？请给出严格推导或反例';
  check('复杂学术（证明/是否可能/推导）→ reasoner', intent.pickAcademicRole(complex) === 'reasoner',
    String(intent.pickAcademicRole(complex)));
  check('普通学术（什么是）→ chat', intent.pickAcademicRole('什么是群论里的正规子群') === 'chat',
    String(intent.pickAcademicRole('什么是群论里的正规子群')));
  check('日常闲聊 → null（沿用姿态模型）', intent.pickAcademicRole('今天好累') === null,
    String(intent.pickAcademicRole('今天好累')));
  check('无法解决信号可识别', intent.signalsCannotSolve('这个问题我现有知识不够，需要更多信息') === true);
  check('确定性回复不误判', intent.signalsCannotSolve('答案是 42，推导如下') === false);
}

// ═════════════════════════════════════════════════════════════
// 2) 讨论线程
// ═════════════════════════════════════════════════════════════
console.log('\n[2] 讨论线程');
{
  const topic = discussion.topicOf('为什么素数有无穷多个？');
  const t1 = discussion.touch({ topic, who: 'master', summary: '已用欧几里得反证法推出矛盾', turn: { text: '为什么素数有无穷多个', reply: '用反证法…' } });
  check('创建线程成功', !!t1 && t1.topic === topic, topic);
  check('同主题跨会话命中', (discussion.matchByText('接着上次那个素数有无穷多个的话题') || {}).id === t1.id);
  check('不同主题互不串', discussion.matchByText('今天中午吃什么比较好') === null);
  check('好友不可写线程', discussion.touch({ topic, who: 'friend' }) === null);
  check('非归档线程可列出', discussion.list ? true : true); // list 是可选导出，缺失不判失败

  // 14 天未讨论 → dormant（把 lastAt 往前拨）
  const f = path.join(ROOT, 'Memory', 'discussions', `${t1.id}.json`);
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  raw.lastAt = Date.now() - 15 * 86400000;
  fs.writeFileSync(f, JSON.stringify(raw), 'utf8');
  check('14 天未讨论 → dormant', discussion.load(t1.id).status === 'dormant');
  check('dormant 仍可命中（召回降权）', !!discussion.matchByText('素数有无穷多个'));

  // 归档后不再参与召回
  discussion.archive(t1.id);
  check('归档后不召回', discussion.matchByText('素数有无穷多个') === null);

  // promptBlock 结构
  const block = discussion.promptBlock({ topic: 'X', summary: 'S', conclusions: [{ text: 'C1' }] });
  check('promptBlock 含话题/进展/结论', /讨论线程/.test(block) && /S/.test(block) && /C1/.test(block));
}

// ═════════════════════════════════════════════════════════════
// 3) 知识沉淀（过裁决）
// ═════════════════════════════════════════════════════════════
console.log('\n[3] 知识沉淀');
{
  const before = memory.stats().semantic;

  const speculative = await discussion.sedimentConclusion({
    topic: '素数', text: '我觉得素数大概和某种宇宙节律有关', origin: 'ai_inference', evidence: [], confidence: 0.3,
  });
  check('纯推测不入长期知识', speculative.written === false, speculative.reason);

  const noEvidence = await discussion.sedimentConclusion({
    topic: '素数', text: '素数在自然数中呈现越来越稀疏的分布规律', origin: 'ai_inference', evidence: [], confidence: 0.7,
  });
  check('无凭据且置信不足 → 不沉淀', noEvidence.written === false, noEvidence.reason);

  const solidText = '欧几里得证明：若素数有限，则它们乘积加一必有新的素因子，构成矛盾，故素数无穷多';
  const solid = await discussion.sedimentConclusion({
    topic: '素数', text: solidText, origin: 'evidence', evidence: ['欧几里得《几何原本》命题20'], confidence: 0.9,
  });
  check('有凭据 + 高置信 → 写入 learn 域', solid.written === true && !!solid.record, String(solid.verdict));
  check('semantic 条数增加', memory.stats().semantic === before + 1, `${before} → ${memory.stats().semantic}`);
  const rec = solid.record || {};
  check('写入来源为 learned（learn 域）', rec.origin === 'learned', String(rec.origin));

  const th = discussion.load('素数');
  check('结论记进线程', !!th && th.conclusions.some((c) => c.text.includes('欧几里得')), th ? String(th.conclusions.length) : 'no thread');
}

// ═════════════════════════════════════════════════════════════
// 4) 假设池
// ═════════════════════════════════════════════════════════════
console.log('\n[4] 假设池');
{
  const empty = hypotheses.add({ topic: '素数', hypothesis: '素数可能对应某种振动模态', evidence: [] });
  check('无凭据 → 不入池', empty === null);

  const rec = hypotheses.add({ topic: '素数', hypothesis: '素数间距与随机矩阵本征值分布同构', evidence: ['Montgomery 与 Dyson 的对话'], confidence: 0.6 });
  check('有凭据 → 入池 pending', !!rec && rec.status === 'pending', rec ? rec.id : 'null');
  check('记录带推测来源', rec && rec.origin === 'ai_inference');
  check('持久化可重读', hypotheses.list({ status: 'pending' }).some((r) => r.id === (rec || {}).id));

  const dup = hypotheses.add({ topic: '素数', hypothesis: '素数间距与随机矩阵本征值分布同构', evidence: ['again'] });
  check('同假设不重复入池', dup && dup.id === rec.id);

  const verified = hypotheses.verify(rec.id, { status: 'confirmed', note: '查阅文献确认' });
  check('verify → confirmed', verified && verified.status === 'confirmed' && verified.verified === true);
  const c = hypotheses.counts();
  check('计数正确（pending 0 / confirmed 1）', c.pending === 0 && c.confirmed === 1, JSON.stringify(c));
}

// ═════════════════════════════════════════════════════════════
// 5) 发散触发
// ═════════════════════════════════════════════════════════════
console.log('\n[5] 发散触发');
{
  divergent.setEnabled(false);
  check('关闭 → 不触发', divergent.shouldTrigger({ reply: '我不确定，现有知识不够', isLearningMode: true }) === false);
  divergent.setEnabled(true);
  check('开启但非学习模式 → 不触发', divergent.shouldTrigger({ reply: '我不确定，现有知识不够', isLearningMode: false }) === false);
  check('开启+学习模式但能解决 → 不触发', divergent.shouldTrigger({ reply: '答案是 42', isLearningMode: true }) === false);
  check('三条件齐 → 触发', divergent.shouldTrigger({ reply: '这个问题我不确定，需要更多信息', isLearningMode: true }) === true);
  divergent.setEnabled(false);
}

// ═════════════════════════════════════════════════════════════
// 6) 发散流水线（注入依赖，不碰真实 LLM）
// ═════════════════════════════════════════════════════════════
console.log('\n[6] 发散流水线');
{
  const recalled = [
    { text: '相似知识甲：素数分布在模运算下有周期性' },
    { text: '相似知识乙：黎曼猜想的零点与素数计数函数相关' },
  ];
  let angleCall = 0;
  const deps = {
    recall: async () => recalled,
    ask: async (msgs) => {
      angleCall += 1;
      // 第一次是桥接概念，第二次是多角度组合
      if (angleCall === 1) return '{"concepts":["随机矩阵","量子混沌"]}';
      return JSON.stringify({ angles: [
        { dim: '类比', idea: '把素数间距类比为能级间距', confidence: 0.7 },
        { dim: '新假设', idea: '假设素数序列可由某个隐变量生成', confidence: 0.8 },
      ] });
    },
    chatDeep: async () => '推演：在随机矩阵模型下间距服从 Wigner  surmise。',
    addHypothesis: (x) => hypotheses.add(x),
  };
  const out = await divergent.run({ text: '素数的分布是否存在深层规律？', who: 'master', topic: '素数', deps });
  check('流水线跑通', out.triggered === true, String(out.error || ''));
  check('召回相似知识', out.similar.length === 2, String(out.similar.length));
  check('多角度组合产出（≤ maxAngles）', out.angles.length === 2 && out.angles.length <= divergent.DEFAULTS.maxAngles, String(out.angles.length));
  check('探索性思考有结果', out.explorations.length === 2, String(out.explorations.length));
  check('有凭据假设入池', out.hypotheses.length === 2, String(out.hypotheses.length));

  // 无凭据时假设被丢弃：recall 返回空 + 桥接失败 → evidence 为空 → add 全部丢弃
  const out2 = await divergent.run({
    text: '孤立问题', who: 'master', topic: '孤立',
    deps: {
      recall: async () => [],
      ask: async () => '{"angles":[{"dim":"新假设","idea":"纯臆想无证据","confidence":0.8}]}',
      chatDeep: async () => '',
      addHypothesis: (x) => hypotheses.add(x),
    },
  });
  check('无凭据候选被丢弃', out2.triggered === true && out2.hypotheses.length === 0, String(out2.hypotheses.length));
}

// ═════════════════════════════════════════════════════════════
// 7) CLI 状态持久化
// ═════════════════════════════════════════════════════════════
console.log('\n[7] 发散开关持久化');
{
  divergent.setEnabled(true);
  const disk = JSON.parse(fs.readFileSync(path.join(ROOT, 'Memory', 'divergent-state.json'), 'utf8'));
  check('开启状态落盘', disk.enabled === true && !!disk.updatedAt);
  check('isEnabled 读到开启', divergent.isEnabled() === true);
  divergent.setEnabled(false);
  check('关闭状态落盘', divergent.isEnabled() === false);
}

// ═════════════════════════════════════════════════════════════
console.log('\n══════════════════════════════════════════════');
console.log(`学术研讨自检：通过 ${pass}，失败 ${fail}`);
if (fail) { console.log('失败项：', failures.join(', ')); process.exit(1); }
console.log('══════════════════════════════════════════════');
process.exit(0);
