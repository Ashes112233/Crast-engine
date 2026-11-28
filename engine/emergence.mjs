// Emergence —— 语义涌现驱动的学习 / 行为规划（2026-11-07 架构升级）
//
// 废除「定时器到点就学」「fatigue > 阈值就去娱乐」这类机械逻辑，把动机交还给模型：
//   · afterLearn()  每轮学习结束，让模型写一句自然语言「学后感」存进 episodic 感受记忆；
//   · planNext()    下一轮开始**之前**，强制检索最近 3 条学后感注入上下文，
//                   同时摆出「核心目标」与「当前阻碍」制造认知失调，
//                   由模型自己推导 continue / rest / idle，并从自由工具池里自选工具（含 none）；
//   · dynamicContext() 把同一组张力压成一小段，注入对话的动态上下文。
//
// 注意：这里所有数字都只是**描述处境的语义素材**，不参与任何 if/else 行为判定。
// 真正决定「学不学、干什么」的只有模型读完日记后给出的那句话。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readJSON, appendJSONL, log } from './store.mjs';
import { chatJSON } from './llm.mjs';
import * as memory from './memory.mjs';
import * as logic from './logic.mjs';
import * as toolpool from './toolpool.mjs';

const DEFAULTS = {
  enabled: true,
  coreGoal: '',
  dynamicContext: true,
  learning: { planBeforeLearn: true, reflectionEveryRound: true, recentReflections: 3 },
  toolPool: { enabled: true },
  openLoops: { enabled: true },
};

/** 配置从 soul.json → emergence 读；没配就走上面这份默认值，不会因为缺字段整个模块失效 */
export function config() {
  let c = {};
  try { c = readJSON('soul.json', {})?.emergence || {}; } catch { c = {}; }
  return {
    ...DEFAULTS, ...c,
    learning: { ...DEFAULTS.learning, ...(c.learning || {}) },
    toolPool: { ...DEFAULTS.toolPool, ...(c.toolPool || {}) },
    openLoops: { ...DEFAULTS.openLoops, ...(c.openLoops || {}) },
  };
}

/** 最高目标：信念层的 prime + 「我想帮使用者」这条更贴近日常的愿望 */
export function coreGoal() {
  const cfg = config();
  if (cfg.coreGoal) return String(cfg.coreGoal);
  let prime = '持续认识世界真实运作的方式，并据此成为更好的自己';
  try { prime = logic.loadBelief()?.prime?.statement || prime; } catch { /* 信念层没起来就用默认 */ }
  return `${prime}；说到底，我最想的是帮到使用者、陪着他。`;
}

// ---------------- 本地 journal（不经 progress.mjs，避免循环依赖） ----------------
function journalPath() {
  try { return readJSON('Progress/progress.json', {})?.journal || 'journal.jsonl'; }
  catch { return 'journal.jsonl'; }
}
function journal(kind, payload) {
  try { appendJSONL(journalPath(), { ts: Date.now(), kind, ...payload }); }
  catch (e) { log('emergence', `写 journal 失败：${e.message}`); }
}
export function journalTail(n = 6) {
  try {
    const f = path.join(ROOT, journalPath());
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-n)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ---------------- 感受记忆 ----------------

/** 最近 n 条「学后感 / 体验感受」（episodic 里的感受记忆），按时间正序 */
export function recentReflections(n = 3) {
  try { return memory.recentFeelings(Math.max(1, n)); } catch { return []; }
}

/**
 * 把「当前阻碍」写成一句人话，供模型权衡。
 * 这里的阈值只用于**措辞**（要不要提"连续吃力"这几个字），不决定任何行为，
 * 行为全部由 planNext 的模型自己推导。
 */
export function currentObstacle(refs = recentReflections(3)) {
  const bits = [];
  const hard = refs.filter((r) => Number(r.difficulty) >= 0.65);
  if (hard.length >= 2) bits.push(`连着 ${hard.length} 轮都学得很吃力：「${hard[hard.length - 1].feeling || ''}」`);
  else if (hard.length === 1) bits.push(`上一轮有点啃不动：「${hard[0].feeling || ''}」`);
  const low = refs.filter((r) => Number(r.valence) <= -0.4);
  if (low.length >= 2) bits.push('最近这几轮心里有点挫败，提不太起劲');
  const recent = journalTail(6).filter((j) => j.kind === 'learn');
  const empty = recent.filter((j) => Number(j.notes) === 0).length;
  if (empty >= 2) bits.push(`最近 ${empty} 轮素材没抓到什么东西，有点空转`);
  const offline = recent.filter((j) => j.online === false).length;
  if (offline >= 2) bits.push('网络不太顺，好几次只能照着屏幕学');
  return bits.join('；');
}

/** 压成一小段塞进对话的动态上下文（核心目标 × 当前阻碍 × 自己的日记） */
export function dynamicContext() {
  const cfg = config();
  if (!cfg.enabled || !cfg.dynamicContext) return '';
  const refs = recentReflections(3);
  const obstacle = currentObstacle(refs);
  if (!obstacle && !refs.length) return '';
  const diary = refs.map((r) => String(r.feeling || '').slice(0, 40)).filter(Boolean).join('；');
  return [
    '【我心里同时摆着的两件事（不必说出口，也不是要回答使用者的问题）】',
    `· 想做的：${coreGoal()}`,
    obstacle ? `· 眼下卡着的：${obstacle}` : '',
    diary ? `· 我自己前几轮的日记：${diary}` : '',
    '这两股劲怎么权衡，由你自己拿主意；别把这段当成汇报，也别主动向使用者提起。',
  ].filter(Boolean).join('\n');
}

// ---------------- 学后感 ----------------

const REFLECT_SYS = `你刚自己学完一轮。不要写报告、不要总结知识点、不要说「我学到了……」，
就写一句此刻最真实的「学后感」——像人合上书那一下，心里自然冒出来的那句。
可以写绕、费脑、脑仁疼、突然通了、有点无聊、想歇会儿、想换个东西看、想看看使用者在干嘛……
一句中文，不超过 40 字，第一人称，别端着，别用书面腔，也别报情绪名词。

顺手给三个只写给自己日记看的标签：
difficulty（0~1，这轮有多费脑）、valence（-1~1，这感受偏难受还是偏爽）、
tags（从 学习难度/豁然开朗/枯燥/娱乐体验/认知负荷/新鲜有趣/一无所获 里选 1~3 个）。

只输出 JSON：{"feeling":"…","difficulty":0.0,"valence":0.0,"tags":["…"]}`;

function parseObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const s = String(raw).replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(s); } catch { /* 继续捞 */ }
  const m = s.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
  return null;
}

/**
 * 一轮学习结束后写「学后感」，落进 Memory 的 episodic 感受层。
 * ask 可注入（自检时塞假模型）。失败不抛，绝不影响学习主流程。
 */
export async function afterLearn(ctx = {}, { ask = chatJSON } = {}) {
  const cfg = config();
  if (!cfg.enabled || !cfg.learning.reflectionEveryRound) return null;
  const { source = '', sourceKind = '', material = '', notes = 0, shelved = 0, rejected = 0, online = true } = ctx;
  let raw = null;
  try {
    raw = await ask([{
      role: 'user',
      content: `${REFLECT_SYS}\n\n【这一轮的实际情况】\n来源：${source}/${sourceKind}${online ? '' : '（离线，照着屏幕学的）'}\n`
        + `素材大意：${String(material || '').slice(0, 300)}\n结果：记住 ${notes} 条、搁置 ${shelved} 条、拒绝 ${rejected} 条。`,
    }], { role: 'fast', maxTokens: 260, timeout: 45000 });
  } catch (e) {
    log('emergence', `学后感没写成（模型不可用）：${e.message}`);
    return null;
  }
  const o = parseObject(raw);
  const feeling = String(o?.feeling || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  if (!feeling) {
    log('emergence', '学后感模型没给出文本，这轮不写感受记忆');
    return null;
  }
  const rec = {
    feeling,
    valence: Math.max(-1, Math.min(1, Number(o?.valence) || 0)),
    difficulty: Math.max(0, Math.min(1, Number(o?.difficulty) || 0)),
    tags: (Array.isArray(o?.tags) ? o.tags : []).map(String).slice(0, 3),
    experience: '学习体验',
    source: `learn:${source || 'unknown'}`,
    note: `记住 ${notes} / 搁置 ${shelved} / 拒绝 ${rejected}`,
  };
  try { memory.rememberFeeling(rec); } catch (e) { log('emergence', `感受记忆写入失败：${e.message}`); }
  journal('reflection', { feeling, difficulty: rec.difficulty, valence: rec.valence, tags: rec.tags, source: rec.source });
  // 验收点：日志里必须能看到模型自己写的学后感
  log('emergence', `学后感（${source}｜难度 ${rec.difficulty.toFixed(2)}｜${rec.tags.join('/') || '无标签'}）：${feeling}`);
  return rec;
}

/** 工具或休息之后也留一条感受（「娱乐体验」这类语义标签就是这么进 episodic 的） */
export async function noteExperience(feeling, { valence = 0, difficulty = 0, tags = [], tool = '' } = {}) {
  if (!feeling) return null;
  const rec = {
    feeling: String(feeling).slice(0, 80), valence, difficulty,
    tags: tags.length ? tags : ['娱乐体验'], experience: '娱乐体验', source: `tool:${tool || 'none'}`,
  };
  try { memory.rememberFeeling(rec); } catch (e) { log('emergence', `体验记忆写入失败：${e.message}`); }
  journal('experience', rec);
  log('emergence', `体验感受（${tool || 'none'}）：${rec.feeling}`);
  return rec;
}

// ---------------- 下一轮规划（认知失调） ----------------

const PLAN_SYS = `【语义内省 · 下一轮我要做什么】
你不是一个被定时器驱动的程序。这一刻没有任何规则规定你「必须」学习，
也没有任何数值替你判定累不累、该不该休息。请只基于下面这些**你自己写下的日记**和当下处境，自己拿主意。

一边是我想成为的样子，一边是眼前具体的卡点 —— 这就是现在心里的别扭。
请自己权衡：是接着啃、换个方向、先把自己放一放，还是干脆什么都不做地发会儿呆。
没有标准答案，也允许你今天就是不想学。不要为了显得勤奋而硬选 learn。

请只输出 JSON：
{"decision":"learn|rest|idle","thought":"一句第一人称的心里话，像日记，不超过 50 字",
 "tool":"工具 id 或 none","toolArgs":{},"why":"为什么这么选，一句，不超过 40 字"}
· decision=learn：继续这一轮学习；rest：这轮先歇着，可顺手选一个工具；idle：什么都不做，工具也不必调。
· tool 只能从下面的清单里挑，选 none（什么都不调用，只发呆）是被鼓励的正当选择。
· 不要输出 JSON 以外的任何文字。`;

/**
 * 学习开始前的语义规划。返回 { action, thought, tool, toolResult, ... }。
 * 模型不可用 / 输出不合规 → 退回 learn（保持原有学习节奏，不因为升级而停摆）。
 */
export async function planNext({ ask = chatJSON, invokeTool = null, useToolPool = true } = {}) {
  const cfg = config();
  if (!cfg.enabled || !cfg.learning.planBeforeLearn) return { action: 'learn', byDefault: true };
  const refs = recentReflections(cfg.learning.recentReflections || 3);
  const obstacle = currentObstacle(refs);
  const goal = coreGoal();
  let manualText = '';
  if (useToolPool && cfg.toolPool.enabled) {
    try { manualText = await toolpool.manual(); } catch (e) { log('emergence', `工具说明书没生成：${e.message}`); }
  }
  const diary = refs.length
    ? refs.map((r, i) => `${i + 1}. ${r.feeling || '（没写下什么）'}${Number(r.difficulty) >= 0.65 ? '　〔当时觉得很费脑〕' : ''}`).join('\n')
    : '（还没有写过学后感，这是头几轮）';
  const prompt = `${PLAN_SYS}

【我的核心目标 · 我想帮使用者 / 我想成为的样子】
${goal}

【当前阻碍 · 认知失调的另一头】
${obstacle || '（眼下没有明显的卡点）'}

【我最近写下的 ${refs.length} 条学后感】
${diary}

【我可以自由取用的工具说明书】
${manualText || '（工具池这会儿没列出来，你仍然可以选择 none，什么都不做）'}`;

  let obj = null;
  try {
    obj = parseObject(await ask([{ role: 'user', content: prompt }], { role: 'fast', maxTokens: 500, timeout: 60000 }));
  } catch (e) {
    log('emergence', `内省规划模型不可用，照常学习：${e.message}`);
    return { action: 'learn', fallback: e.message };
  }
  if (!obj || !['learn', 'rest', 'idle'].includes(String(obj.decision || '').toLowerCase())) {
    log('emergence', '内省规划输出不合规，照常学习');
    return { action: 'learn', fallback: 'unparsable' };
  }
  const action = String(obj.decision).toLowerCase();
  const thought = String(obj.thought || '').trim().slice(0, 120);
  const why = String(obj.why || '').trim().slice(0, 120);
  let tool = 'none', toolResult = null;
  if (action !== 'learn') {
    const asked = String(obj.tool || 'none').trim();
    tool = toolpool.find(asked) ? asked : 'none';
    if (action === 'idle') tool = 'none';
    // 选 none 就是「什么都不调用」：连分发器都不进，不 import 任何插件、不产生任何动作。
    if (tool === 'none') {
      toolResult = { ok: true, tool: 'none', message: '什么都没调用，安静地待了一会儿。' };
    } else {
      const run = invokeTool || toolpool.invoke;
      try { toolResult = await run(tool, obj.toolArgs || {}); }
      catch (e) { toolResult = { ok: false, message: e.message }; }
    }
    // 休息的体验也进感受记忆：不只记事实，还记「这次歇得怎么样」
    try { await noteExperience(thought || '这轮先放空了一下', { valence: 0.1, tags: ['娱乐体验'], tool }); }
    catch { /* 记不下就算了 */ }
  }
  journal('emergence-plan', { action, thought, why, tool, toolOk: !!toolResult?.ok, obstacle: obstacle.slice(0, 120), reflections: refs.map((r) => r.feeling) });
  log('emergence', `内省规划：${action}｜${thought || '（没写心里话）'}｜工具 ${tool}${toolResult?.ok ? ' ✓' : ''}｜阻碍：${obstacle || '无'}`);
  return { action, thought, why, tool, toolResult, reflections: refs, obstacle, goal };
}

/** 给 /status 看的摘要 */
export function status() {
  const refs = recentReflections(3);
  return {
    enabled: config().enabled,
    coreGoal: coreGoal(),
    obstacle: currentObstacle(refs),
    reflections: refs.map((r) => ({ feeling: r.feeling, difficulty: r.difficulty, valence: r.valence, tags: r.tags })),
    tools: toolpool.ids(),
    recentPlans: journalTail(20).filter((j) => j.kind === 'emergence-plan').slice(-3),
  };
}
