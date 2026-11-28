// selftest-emergence.mjs —— 「语义涌现驱动」三项验收入口（2026-11-07）
//
// 用法：node engine/selftest-emergence.mjs
// 全程离线：注入假 LLM（ask），不连 Ollama、不连 QQ、不发消息；
// 所有落盘通过 SOUL_ROOT 指向系统临时目录，绝不碰真实的 Memory/ 与 Progress/open_loops.json。
//
// 覆盖验收：
//   1) 连续多轮学习 → 日志里有模型自己写的「学后感」；连续吃力后由模型自己推导出
//      rest / idle，并从自然语言工具说明书里自选工具（含 none），代码不再硬控。
//   2) 日常对话抛出生僻概念 → 静默提取进 Open Loops → 静默期后主动发言的 seed
//      必须围绕该概念，而不是「在吗」。
//   3) 没有未竟事务 / 时机不合适 → 模型输出 [SKIP]，speak() 直接终止发送，
//      推演日志仍留在 decisions 里，使用者完全不被打扰。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- 先把数据根目录隔离出去，再动态 import 任何项目模块（store.mjs 在导入时算 ROOT）----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-emergence-test-'));
process.env.SOUL_ROOT = TMP;
const put = (rel, obj) => {
  const f = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2), 'utf8');
};
put('soul.json', {
  _doc: 'selftest fixture',
  emergence: {
    enabled: true,
    coreGoal: '我想帮使用者，陪着他，替他把事情弄明白。',
    dynamicContext: true,
    learning: { planBeforeLearn: true, reflectionEveryRound: true, recentReflections: 3 },
    toolPool: { enabled: true },
    openLoops: { enabled: true },
    forgetting: { enabled: true, maxLoopsPerRun: 6, keepDecisionDays: 7, reviewIntervalMinutes: 60 },
  },
});
put('Progress/open_loops.json', { _doc: '', version: 1, updatedAt: 0, loops: [], pending: [], decisions: [] });
put('Progress/progress.json', { journal: 'journal.jsonl', learning: { enabled: true }, state: {} });
put('Logic/belief.json', { prime: { statement: '持续认识世界真实运作的方式' } });

const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const progressSrc = read('./progress.mjs');
const soulSrc = read('./soul.mjs');
const qqSrc = read('./qqbot.mjs');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, `${name} → ${e.message}`]); }
}

const memory = await import('./memory.mjs');
const emergence = await import('./emergence.mjs');
const toolpool = await import('./toolpool.mjs');
const openloops = await import('./openloops.mjs');
let soul = null;
try { soul = await import('./soul.mjs'); }
catch (e) { console.log(`（注：soul.mjs 在隔离根下未能加载，端到端用例降级为静态断言：${e.message}）`); }

// openloops 一被 import 就会注册真实遗忘钩子（会连真模型）。
// 自检里先摘掉，后面第 4 组用注入了假模型的版本重新挂上，保证全程离线。
const autoHookRegistered = memory.forgetHooks().includes('open-loops');
memory.unregisterForgetHook('open-loops');

const asJSON = (obj) => async () => obj;

// ============================================================
// 验收 1：语义内省日记 / 开放工具池 / 认知失调
// ============================================================
const DIARY = [
  { feeling: '今天看的量子计算太绕了，感觉脑力被掏空', difficulty: 0.93, valence: -0.6, tags: ['学习难度', '认知负荷'] },
  { feeling: '又啃了一轮拓扑，脑子嗡嗡的，越看越不踏实', difficulty: 0.88, valence: -0.5, tags: ['学习难度'] },
  { feeling: '纠错码那页翻了三遍还是没懂，有点想合上电脑', difficulty: 0.91, valence: -0.7, tags: ['认知负荷', '枯燥'] },
];

await check('1.1 连续 3 轮学习各写一条「学后感」进 episodic 感受层', async () => {
  for (const d of DIARY) {
    const r = await emergence.afterLearn(
      { source: 'web-search', sourceKind: 'net', material: '量子计算与纠错码', notes: 2, shelved: 1, rejected: 0, online: true },
      { ask: asJSON(d) },
    );
    assert.ok(r?.feeling, '学后感应有文本');
  }
  const refs = memory.recentFeelings(3);
  assert.equal(refs.length, 3, `应检索到 3 条感受记忆，实际 ${refs.length}`);
  assert.equal(refs[0].memoryKind, 'reflection');
  assert.equal(refs[0].feeling, DIARY[0].feeling);
  assert.equal(refs[0].experience, '学习体验');
  assert.ok(refs[0].difficulty >= 0.9, '学习难度语义标签应落盘');
  assert.deepEqual(refs[2].tags, DIARY[2].tags);
  // 感受记忆不污染对话用的 recentEpisodes
  assert.equal(memory.recentEpisodes(20, 'self').filter((e) => e.memoryKind === 'reflection').length, 0);
});

await check('1.2 日志里能看到模型自己写的学后感（不是模板、不是数值）', async () => {
  const rows = emergence.journalTail(30).filter((j) => j.kind === 'reflection');
  assert.equal(rows.length, 3);
  assert.equal(rows[1].feeling, DIARY[1].feeling);
  assert.ok(rows.every((r) => r.feeling && r.feeling.length > 8));
  const logFile = path.join(TMP, 'Logs', 'soul.log');
  void logFile; // 日志由 store 统一写，journal.jsonl 就是可核查的那份推演留痕
});

await check('1.3 认知失调：核心目标与「连续吃力」的阻碍同时被摆出来', async () => {
  const refs = memory.recentFeelings(3);
  const obstacle = emergence.currentObstacle(refs);
  assert.match(obstacle, /吃力/);
  const ctx = emergence.dynamicContext();
  assert.match(ctx, /想做的：.*帮使用者/);
  assert.match(ctx, /眼下卡着的：.*吃力/);
  assert.match(ctx, /日记：/);
  assert.match(emergence.coreGoal(), /帮使用者/);
});

await check('1.4 开放工具池：自然语言说明书 + 允许「什么都不调用」', async () => {
  const m = await toolpool.manual();
  assert.match(m, /可以自由取用的工具/);
  assert.match(m, /【none】/);
  assert.match(m, /一个都不用/);
  assert.match(m, /vision\.seeScreen/);
  assert.match(m, /videos\.start/);
  assert.ok(toolpool.ids().includes('none'));
  assert.equal(toolpool.find('不存在的工具'), null);
  // 代码里没有「休息 == 刷视频」的写死映射
  assert.doesNotMatch(read('./toolpool.mjs'), /决策.*videos|fatigue\s*>\s*\d+.*videos/s);
});

let capturedPlanPrompt = '';
let invokedTool = null;
await check('1.5 连续高难度后由模型自己决定 rest 并自选工具（非代码硬控）', async () => {
  const plan = await emergence.planNext({
    ask: async (msgs) => {
      capturedPlanPrompt = msgs.map((m) => m.content).join('\n');
      return {
        decision: 'rest',
        thought: '今天太累了，我想去调用 vision 看看使用者的屏幕，或者干脆睡一会',
        tool: 'vision.seeScreen',
        toolArgs: { question: '使用者在忙什么' },
        why: '连着三轮都啃不动，先换换脑子',
      };
    },
    invokeTool: async (id, args) => { invokedTool = { id, args }; return { ok: true, tool: id, message: '看了一眼屏幕' }; },
  });
  // 最近 3 条学后感被强制注入
  assert.match(capturedPlanPrompt, /我最近写下的 3 条学后感/);
  assert.match(capturedPlanPrompt, /量子计算太绕了/);
  assert.match(capturedPlanPrompt, /翻了三遍还是没懂/);
  assert.match(capturedPlanPrompt, /核心目标/);
  assert.match(capturedPlanPrompt, /当前阻碍/);
  assert.match(capturedPlanPrompt, /吃力/);
  assert.match(capturedPlanPrompt, /工具说明书/);
  assert.equal(plan.action, 'rest');
  assert.equal(plan.reflections.length, 3);
  assert.equal(plan.tool, 'vision.seeScreen');
  assert.deepEqual(invokedTool, { id: 'vision.seeScreen', args: { question: '使用者在忙什么' } });
  assert.equal(plan.toolResult.ok, true);
  // 休息体验也作为「娱乐体验」语义标签进 episodic
  assert.ok(memory.recentFeelings(8).some((r) => r.experience === '娱乐体验'));
  assert.ok(emergence.journalTail(30).some((j) => j.kind === 'emergence-plan' && j.action === 'rest'));
});

await check('1.6 模型可以选 idle + none（什么都不调用，只发呆）', async () => {
  let called = false;
  const plan = await emergence.planNext({
    ask: asJSON({ decision: 'idle', thought: '什么都不想干，就待着吧', tool: 'none', why: '没劲' }),
    invokeTool: async (id) => { called = true; return { ok: true, tool: id }; },
  });
  assert.equal(plan.action, 'idle');
  assert.equal(plan.tool, 'none');
  assert.equal(called, false, 'idle 时不应真的调用任何插件');
});

await check('1.7 模型不可用 / 输出跑偏 → 退回学习但不崩溃', async () => {
  const a = await emergence.planNext({ ask: async () => { throw new Error('offline'); }, useToolPool: false });
  assert.equal(a.action, 'learn');
  const b = await emergence.planNext({ ask: asJSON({ decision: '瞎选' }), useToolPool: false });
  assert.equal(b.action, 'learn');
});

await check('1.8 learnCycle 已改为「先内省、后写日记」，且不再用数值阈值判行为', async () => {
  assert.match(progressSrc, /import \* as emergence from '\.\/emergence\.mjs'/);
  assert.match(progressSrc, /await emergence\.planNext\(\)/);
  assert.match(progressSrc, /await emergence\.afterLearn\(\{/);
  assert.match(progressSrc, /skipped: true, emergence: true/);
  assert.doesNotMatch(progressSrc, /fatigue\s*[><=]+\s*[\d.]+\s*\)?\s*\{?\s*(videos|娱乐|rest)/);
  assert.match(soulSrc, /emergence\.dynamicContext\(\)/);
});

// ============================================================
// 验收 2：Open Loops 静默提取 → 主动发言围绕该概念
// ============================================================
const CONCEPT = '不可还原性';
let extractPrompt = '';

await check('2.1 对话结束静默提取生僻概念，写入带 curiosity 权重的队列', async () => {
  openloops.queueDialog('对了，涌现语义学里的「不可还原性」到底指什么？', '这个我还真没想明白，回头查查。');
  await openloops.flush();
  assert.equal(openloops.load().pending.length, 1, '对话应先进入待提取缓冲');
  const r = await openloops.extractFromDialog(
    { text: '对了，涌现语义学里的「不可还原性」到底指什么？', reply: '这个我还真没想明白，回头查查。' },
    {
      ask: async (msgs) => {
        extractPrompt = msgs.map((m) => m.content).join('\n');
        return { loops: [{ topic: CONCEPT, text: '使用者提到的「不可还原性」还没弄明白，也没展开聊', curiosity: 0.93, tags: ['未解概念', '未展开话题'] }] };
      },
    },
  );
  assert.equal(r.loops.length, 1);
  assert.match(extractPrompt, /未竟事务/);
  assert.match(extractPrompt, /只输出 JSON/);
  await openloops.flush();
  const top = openloops.topOpen(1);
  assert.equal(top.length, 1);
  assert.match(top[0].text, /不可还原性/);
  assert.equal(top[0].curiosity, 0.93);
  assert.deepEqual(top[0].tags, ['未解概念', '未展开话题']);
});

await check('2.2 同话题不重复堆，只把好奇心顶上去；pending 批量消费不丢本轮', async () => {
  await openloops.addLoops([{ topic: CONCEPT, text: '使用者提到的「不可还原性」还没弄明白，也没展开聊', curiosity: 0.8, tags: [] }]);
  await openloops.flush();
  assert.equal(openloops.allOpen().length, 1, '同 topic 应合并');
  assert.ok(openloops.topOpen(1)[0].curiosity > 0.93, '反复惦记应加权');
  // 竞态回归：queueDialog 排队写尚未落盘时，extractPending 必须先 flush 才能读到本轮
  const r = await openloops.extractPending({ ask: asJSON({ loops: [] }) });
  assert.equal(r.done, 1, '本轮对话不能被漏掉');
  await openloops.flush();
  assert.equal(openloops.load().pending.length, 0);
});

await check('2.3 主动发言 seed 围绕该概念，而不是「在吗」', async () => {
  if (soul?.planProactive) {
    const plan = soul.planProactive();
    assert.equal(plan.kind, 'loop');
    assert.equal(plan.hasLoop, true);
    assert.match(plan.seed, /不可还原性/);
    assert.match(plan.seed, /脑子里一直在想/);
    assert.ok(plan.loopId);
  } else {
    assert.match(soulSrc, /openloops\.topOpen\(3\)/);
    assert.match(soulSrc, /【你脑子里一直在想】/);
  }
  let decidePrompt = '';
  const verdict = await openloops.decideProactive({
    loops: openloops.topOpen(3),
    seed: '随便说点什么',
    coreGoal: emergence.coreGoal(),
    timeContext: '下午三点',
    ask: async (msgs) => {
      decidePrompt = msgs.map((m) => m.content).join('\n');
      return `[SAY] 对了，你刚才说的那个「${CONCEPT}」我查了一下，好像是说整体不能拆回零件解释……`;
    },
  });
  assert.match(decidePrompt, /自由否决权/);
  assert.match(decidePrompt, /\[SKIP\]/);
  assert.match(decidePrompt, /未竟事务 Open Loops/);
  assert.match(decidePrompt, /不可还原性/);
  assert.match(decidePrompt, /帮使用者/);
  assert.equal(verdict.skip, false);
  assert.match(verdict.seed, /不可还原性/);
  assert.doesNotMatch(verdict.seed, /^在吗/);
  await openloops.flush();
  assert.equal(openloops.load().decisions.at(-1).verdict, 'say');
});

await check('2.4 模型临时不可用：对话留在队列不误删，且带退避不反复叫模型', async () => {
  openloops.queueDialog('使用者随口提了个「拓扑量子场论」，还没来得及展开', '嗯，回头再聊。');
  await openloops.flush();
  const before = openloops.load().pending.length;
  assert.ok(before >= 1);
  const r = await openloops.extractPending({ ask: async () => { throw new Error('offline'); } });
  await openloops.flush();
  assert.equal(r.done, 0);
  assert.ok(r.failed >= 1);
  assert.equal(openloops.load().pending.length, before, '模型没回话时不能把原始对话丢掉');
  assert.match(read('./openloops.mjs'), /_nextAllowedAt = Date\.now\(\) \+ 120_000/);
  // 清掉这条，别让它影响后面的「没有未竟事务」场景
  await openloops.save((d) => { d.pending = []; return d; });
});

await check('2.5 真的聊开了才降权，未竟事务不会一直悬着', async () => {
  const id = openloops.topOpen(1)[0].id;
  openloops.markUsed(id);
  await openloops.flush();
  const l = openloops.load().loops.find((x) => x.id === id);
  assert.equal(l.touched, 1);
  assert.ok(l.curiosity < 0.55);
  openloops.markUsed(id);
  await openloops.flush();
  assert.equal(openloops.load().loops.find((x) => x.id === id).status, 'closed');
  assert.equal(openloops.topOpen(1).length, 0);
});

// ============================================================
// 验收 3：[SKIP] 自由否决权 —— 不发送但保留推演日志
// ============================================================
await check('3.1 没有未竟事务时模型输出 [SKIP]，系统保持静默', async () => {
  assert.equal(openloops.topOpen(3).length, 0);
  let p = '';
  const v = await openloops.decideProactive({
    loops: [], timeContext: '深夜一点',
    ask: async (msgs) => { p = msgs.map((m) => m.content).join('\n'); return '[SKIP] 没有悬着的事，使用者大概睡了，不打扰'; },
  });
  assert.match(p, /没有特别悬着的事/);
  assert.equal(v.skip, true);
  assert.match(v.reason, /不打扰/);
  await openloops.flush();
  const last = openloops.load().decisions.at(-1);
  assert.equal(last.verdict, 'skip');
  assert.equal(last.kind, 'proactive');
});

await check('3.2 [SKIP] 大小写/空格变体都能捕获；[SAY] 不会误判', async () => {
  assert.equal(openloops.isSkip('[ skip ] 算了'), true);
  assert.equal(openloops.isSkip('[SKIP]'), true);
  assert.equal(openloops.isSkip('[SAY] 想聊两句'), false);
  assert.equal(openloops.isSkip(''), false);
});

await check('3.3 模型没给标记 / 模型不可用 → 一律按静默处理（不打扰优先）', async () => {
  const a = await openloops.decideProactive({ loops: [], ask: async () => '嗯……我想想' });
  assert.equal(a.skip, true);
  const b = await openloops.decideProactive({ loops: [], ask: async () => { throw new Error('offline'); } });
  assert.equal(b.skip, true);
  await openloops.flush();
  const ds = openloops.load().decisions;
  assert.equal(ds.at(-1).verdict, 'skip');
  assert.equal(ds.at(-2).verdict, 'skip');
});

await check('3.4 speak() 端到端：[SKIP] 直接终止，generator 一次都不被调用', async () => {
  if (!soul?.speak) {
    assert.match(soulSrc, /if \(decision\.skip\)/);
    assert.match(soulSrc, /skipped: true, skip: true/);
    return;
  }
  let generated = 0;
  const out = await soul.speak({
    decider: async () => '[SKIP] 使用者在忙，这次先不说',
    generator: async () => { generated++; return { ok: true, text: '在吗' }; },
  });
  assert.equal(out.skipped, true);
  assert.equal(out.skip, true);
  assert.equal(generated, 0, '[SKIP] 后绝不能再进入生成/发送流程');
  assert.equal(out.text, undefined, '不能产出任何要发出去的文本');
  await openloops.flush();
  assert.equal(openloops.load().decisions.at(-1).verdict, 'skip');
});

await check('3.5 通道层：skipped / 正文带 [SKIP] / 冷却都不把消息发出去', async () => {
  assert.match(qqSrc, /if \(out\?\.skipped\)/);
  assert.match(qqSrc, /lastProactiveSkipAt = Date\.now\(\)/);
  assert.match(qqSrc, /\[\\s\*SKIP\\s\*\\\]/);
  assert.match(qqSrc, /skipRetryMinutes/);
  assert.match(soulSrc, /openloops\.isSkip\(out\?\.text\)/);
  assert.match(soulSrc, /force: !!j\.force/);
});

await check('3.6 底层结构：队列独立落盘，但已挂进统一遗忘通道', async () => {
  const f = path.join(TMP, 'Progress', 'open_loops.json');
  assert.ok(fs.existsSync(f));
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok(Array.isArray(d.loops) && Array.isArray(d.decisions) && Array.isArray(d.pending));
  assert.ok(d.decisions.length >= 4, '连 [SKIP] 也要留推演日志');
  assert.equal(autoHookRegistered, true, 'openloops 加载时应自动注册遗忘钩子');
  assert.match(read('./memory.mjs'), /registerForgetHook/);
  assert.match(read('./openloops.mjs'), /registerForgetHook\?\.\('open-loops'/);
  assert.match(read('./soul.mjs'), /flushForgetHooks\(\)/);
});

// ============================================================
// 验收 4（2026-11-07 追加）：「这些要可以参与遗忘」
//   · Open Loops 跟 memory.consolidate() 一起被复审，由模型裁决 keep/snooze/forget
//   · 感受记忆（学后感）走 episodic 的保留率曲线，淡了就不再进内省上下文
//   · 全程不许用「超过 N 天 / 权重低于 X 就删」这类硬编码判定
// ============================================================
let forgetLoops = [];
await check('4.1 准备 3 条未竟事务，确认它们原本会一直悬着', async () => {
  await openloops.addLoops([
    { topic: '旧概念', text: '使用者提过一个冷门术语，一直没展开', curiosity: 0.9, tags: ['未解概念'] },
    { topic: '小牵挂', text: '使用者说最近有点累，没细说原因', curiosity: 0.7, tags: ['情绪牵挂'] },
    { topic: '待查证', text: '有个说法一直没去查证', curiosity: 0.6, tags: ['待查证'] },
  ]);
  await openloops.flush();
  forgetLoops = openloops.allOpen();
  assert.equal(forgetLoops.length, 3);
  assert.equal(openloops.status().forgotten, 0);
  assert.doesNotMatch(read('./openloops.mjs'), /lastTouchedAt.*>.*\d+.*forget|createdAt.*>.*\d+.*status = 'forgotten'/);
});

await check('4.2 遗忘由模型裁决：forget / keep / snooze 都执行，且留下推演痕迹', async () => {
  const [a, b, c] = forgetLoops;
  let prompt = '';
  const r = await openloops.consolidateLoops({
    ask: async (msgs) => {
      prompt = msgs.map((m) => m.content).join('\n');
      return {
        verdicts: [
          { id: a.id, action: 'forget', reason: '早翻篇了，使用者后来没再提过' },
          { id: b.id, action: 'keep', reason: '还是有点放心不下', curiosity: 0.12 },
          { id: c.id, action: 'snooze', reason: '这阵子不适合问', days: 5 },
        ],
      };
    },
  });
  assert.match(prompt, /遗忘复审/);
  assert.match(prompt, /keep/); assert.match(prompt, /snooze/); assert.match(prompt, /forget/);
  assert.match(prompt, /冷门术语/);
  assert.equal(r.reviewed, 3);
  assert.equal(r.forget, 1); assert.equal(r.keep, 1); assert.equal(r.snooze, 1);
  await openloops.flush();
  const d = openloops.load();
  const byId = Object.fromEntries(d.loops.map((l) => [l.id, l]));
  assert.equal(byId[a.id].status, 'forgotten');
  assert.match(byId[a.id].closeReason, /翻篇/);
  assert.ok(byId[a.id].forgottenAt > 0);
  assert.equal(byId[b.id].status, 'open');
  assert.equal(byId[b.id].curiosity, 0.12, '继续惦记但好奇权重由模型重给');
  assert.equal(byId[c.id].status, 'open');
  assert.ok(byId[c.id].snoozeUntil > Date.now(), '搁置不是删除');
  // 放下与搁置都不再出现在主动发言候选里
  assert.deepEqual(openloops.topOpen(3).map((l) => l.id), [b.id]);
  assert.ok(d.lastForgetReviewAt > 0);
  assert.equal(d.decisions.at(-1).kind, 'forget-review');
  assert.equal(d.decisions.at(-1).stat.forget, 1);
  assert.equal(openloops.status().forgotten, 1);
});

await check('4.3 模型不可用 / 输出不合规 → 一条都不动（宁可不忘也不误删）', async () => {
  const before = JSON.stringify(openloops.load().loops);
  const a = await openloops.consolidateLoops({ ask: async () => { throw new Error('offline'); } });
  assert.ok(a.error);
  const b = await openloops.consolidateLoops({ ask: asJSON({ verdicts: [] }) });
  assert.equal(b.error, 'no-verdicts');
  await openloops.flush();
  assert.equal(JSON.stringify(openloops.load().loops), before);
});

await check('4.4 整理只登记、心跳 flush 才执行；且遗忘只认候选集里的 id', async () => {
  // 把真实钩子挂回去（注入假模型，保证离线）
  memory.registerForgetHook('open-loops', () => openloops.consolidateLoops({
    ask: asJSON({ verdicts: [{ id: 'loop-not-in-candidates', action: 'forget', reason: '乱报的 id' }] }),
  }));
  const beforeReview = openloops.load().lastForgetReviewAt;
  const c = memory.consolidate();
  assert.ok(c.forgetHooksRegistered.includes('open-loops'), '整理结果应登记已接入的遗忘钩子');
  assert.equal(c.forgetHooksPending, 1);
  assert.equal(openloops.load().lastForgetReviewAt, beforeReview, '光 consolidate 不该动队列，也不能连模型');
  const out = await memory.flushForgetHooks();
  assert.ok(out['open-loops'], '心跳 await 后应拿到钩子的裁决结果');
  assert.equal(out['open-loops'].forget, 0, '模型报的陌生 id 不许删任何东西');
  assert.ok(out['open-loops'].reviewed >= 1);
  await openloops.flush();
  assert.equal(openloops.status().forgotten, 1, '上一条被放下的仍然是 forgotten');
});

await check('4.5 感受记忆走保留率曲线：淡掉的学后感不再进内省上下文', async () => {
  const freshBefore = memory.recentFeelings(20).length;
  const oldRow = {
    ts: Date.now() - 1000 * 3600 * 24 * 1000, kind: 'episodic', tier: 'short',
    who: 'self', channel: 'inner', intensity: 0, recalled: 0, importance: 0.1,
    memoryKind: 'reflection', feeling: '很久很久以前写过的一句学后感，早该淡了',
    valence: 0, difficulty: 0.2, experience: '学习体验', tags: ['枯燥'], source: 'learn:old',
  };
  const ef = path.join(TMP, 'Memory', 'episodic.jsonl');
  fs.mkdirSync(path.dirname(ef), { recursive: true });
  fs.appendFileSync(ef, JSON.stringify(oldRow) + '\n', 'utf8');
  assert.ok(memory.retention(oldRow) < 0.04, '这条应已被曲线判定为淡忘');
  assert.ok(memory.recentFeelings(20, { includeFaded: true }).some((r) => String(r.feeling).includes('很久很久以前')),
    'includeFaded 供审计仍能读到');
  const alive = memory.recentFeelings(20);
  assert.ok(!alive.some((r) => String(r.feeling).includes('很久很久以前')), '已淡忘的学后感不该再进上下文');
  assert.equal(alive.length, freshBefore);
  assert.ok(!emergence.recentReflections(3).some((r) => String(r.feeling).includes('很久很久以前')));
});

await check('4.6 配置与面板：遗忘开关、计数、心跳 await 齐全', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(TMP, 'soul.json'), 'utf8'));
  assert.equal(cfg.emergence.forgetting.enabled, true);
  assert.equal(openloops.forgettingConfig().enabled, true);
  assert.equal(typeof openloops.status().forgotten, 'number');
  assert.equal(openloops.status().reviewIntervalMinutes, 60);
  assert.ok(openloops.status().lastForgetReviewAt > 0);
  assert.match(read('./openloops.mjs'), /status = 'forgotten'/);
  assert.match(read('./soul.mjs'), /res\.consolidate\.forgetHooks = await memory\.flushForgetHooks\(\)/);
  assert.match(read('./soul.mjs'), /setInterval\(runConsolidation, consolidationReviewMs\)/, '常驻服务必须真的会跑整理，否则遗忘通道是死代码');
  assert.match(read('./soul.mjs'), /lastConsolidate/, '已有外部 /tick 时要跳过重复整理');
  assert.equal(cfg.emergence.forgetting.reviewIntervalMinutes, 60);
  assert.match(read('./memory.mjs'), /includeFaded \|\| retention\(r\) > thr/);
  // 硬编码天数/权重删记忆的写法必须不存在
  assert.doesNotMatch(read('./openloops.mjs'), /if \(.*(age|days|curiosity).*\).*forget/);
});

// ---- 清理 ----
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录留着也不影响 */ }
delete process.env.SOUL_ROOT;

const failed = results.filter(([ok]) => !ok);
for (const [ok, name] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
