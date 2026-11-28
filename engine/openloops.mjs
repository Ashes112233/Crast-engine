// Open Loops —— 未竟事务队列 + 主动发言的语义裁决（2026-11-07 架构升级）
//
// 取代旧的「定时打卡 + 硬编码 expect 阈值」：
//   · 每轮日常对话结束后，静默提取「没解决 / 没展开 / 使用者提过却没细说」的话题入库，
//     带一个由模型自己给的 curiosity 权重（不是代码算出来的数值）。
//   · 到了可以主动开口的时间窗口，不再直接让模型写问候，而是把权重最高的 Open Loop
//     注入 prompt，让它「脑子里一直惦记着这件事」。
//   · 模型拥有 [SKIP] 自由否决权：觉得没意思 / 使用者可能在忙，直接输出 [SKIP]，
//     代码层终止发送；这次推演完整留档进 decisions，但使用者一点都不会被打扰。
//
// 设计约束（踩过的坑）：
//   · 2026-11-07 使用者追加：这些也要能参与遗忘。永不淡忘 = 另一种硬编码，
//     未竟事务会越攒越多、一直悬着。现在注册进 memory.consolidate() 的遗忘钩子，
//     由模型自己裁决 keep / snooze / forget（见 consolidateLoops）。
//   · 队列文件不进 memory.DIMS（怕 consolidate 的按层遍历误删），但**会**跟着每轮
//     记忆整理被复审；感受记忆则由 memory.recentFeelings() 按保留率曲线过滤。
//   · 静默提取是 fire-and-forget：绝不 await 在回复主链上，绝不写 episodic，绝不发消息。
//   · 所有落盘走串行 Promise 链，防止一轮 LLM 调用期间被并发写覆盖。
//   · 判不出 / 模型不可用 / 输出不合格式 → 一律当成 [SKIP] / 保持原状，宁可不打扰、不误删。
import { readJSON, writeJSON, log } from './store.mjs';
import { chatSafe, chatJSON } from './llm.mjs';
import * as memory from './memory.mjs';

const FILE = 'Progress/open_loops.json';
const MAX_LOOPS = 40;
const MAX_PENDING = 12;
const MAX_DECISIONS = 30;

export const SKIP_RE = /\[\s*SKIP\s*\]/i;
export const SAY_RE = /\[\s*SAY\s*\]/i;
/** 文本里带 [SKIP] 就是否决（生成阶段的兜底也用这一个判据） */
export const isSkip = (t) => SKIP_RE.test(String(t ?? ''));

const EMPTY = () => ({ _doc: '', version: 1, updatedAt: 0, lastForgetReviewAt: 0, loops: [], pending: [], decisions: [] });

/** 总开关：soul.json → emergence.openLoops.enabled，默认开 */
export function enabled() {
  try { return readJSON('soul.json', {})?.emergence?.openLoops?.enabled !== false; }
  catch { return true; }
}

/** 遗忘复审的开关与资源上限（上限只限制「一次看几条」，不参与忘不忘的裁决） */
export function forgettingConfig() {
  let c = {};
  try { c = readJSON('soul.json', {})?.emergence?.forgetting || {}; } catch { c = {}; }
  return {
    enabled: c.enabled !== false,
    maxLoopsPerRun: Math.max(1, Math.min(20, Number(c.maxLoopsPerRun) || 6)),
    keepDecisionDays: Math.max(1, Number(c.keepDecisionDays) || 7),
  };
}

/** 读。坏档不抛，回退空结构，避免一条脏数据把主动发言整条链冻住。 */
export function load() {
  const d = readJSON(FILE, null);
  if (!d || typeof d !== 'object') return EMPTY();
  return {
    ...EMPTY(), ...d,
    loops: Array.isArray(d.loops) ? d.loops : [],
    pending: Array.isArray(d.pending) ? d.pending : [],
    decisions: Array.isArray(d.decisions) ? d.decisions : [],
  };
}

// 与 progress.save 同款：排队写，长周期里读到的一定是磁盘最新值
let _chain = Promise.resolve();
export function save(mutator) {
  const next = _chain.then(() => {
    const cur = load();
    const out = typeof mutator === 'function' ? (mutator(cur) || cur) : mutator;
    out.updatedAt = Date.now();
    writeJSON(FILE, out);
    return out;
  }).catch((e) => { log('openloops', `落盘失败：${e.message}`); return null; });
  _chain = next;
  return next;
}

/** 等所有排队的落盘写完（自检 / 优雅退出用） */
export async function flush() { try { await _chain; } catch { /* 已经记过日志了 */ } }

// ---------------- 队列读写 ----------------

const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

/** 权重最高的 n 条未竟事务（status=open，未被暂时搁置） */
export function topOpen(n = 3) {
  const now = Date.now();
  return load().loops
    .filter((l) => l && l.status === 'open' && !(l.snoozeUntil > now))
    .sort((a, b) => (Number(b.curiosity) || 0) - (Number(a.curiosity) || 0) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .slice(0, Math.max(0, n));
}

export function allOpen() {
  return load().loops.filter((l) => l && l.status === 'open');
}

/**
 * 合并提取结果。同 topic 的 open 条目不重复堆，只把好奇心顶上去（模型反复惦记 = 更在意）。
 * @param {Array<{topic?:string,text?:string,curiosity?:number,tags?:string[]}>} items
 */
export function addLoops(items, { source = 'dialog' } = {}) {
  const clean = (Array.isArray(items) ? items : [])
    .map((x) => ({
      topic: String(x?.topic || '').trim().slice(0, 24),
      text: String(x?.text || '').trim().slice(0, 160),
      curiosity: Math.max(0, Math.min(1, Number(x?.curiosity) || 0.5)),
      tags: Array.isArray(x?.tags) ? x.tags.map(String).slice(0, 4) : [],
    }))
    .filter((x) => x.text && x.text.length >= 4);
  if (!clean.length) return { added: 0, boosted: 0 };
  let added = 0, boosted = 0;
  save((d) => {
    for (const x of clean) {
      const key = norm(x.topic || x.text);
      const hit = d.loops.find((l) => l.status === 'open' && (norm(l.topic) === key || (key && norm(l.text).includes(key))));
      if (hit) {
        hit.curiosity = Math.min(1, Math.max(Number(hit.curiosity) || 0, x.curiosity) + 0.06);
        hit.lastTouchedAt = Date.now();
        hit.touched = Number(hit.touched || 0);   // 只是被再次想起，不算用过
        boosted++;
        continue;
      }
      d.loops.push({
        id: `loop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        topic: x.topic || x.text.slice(0, 12),
        text: x.text,
        curiosity: x.curiosity,
        tags: x.tags,
        status: 'open',
        source,
        createdAt: Date.now(),
        lastTouchedAt: Date.now(),
        touched: 0,
      });
      added++;
    }
    // 超限：先丢最旧的已关闭，再丢权重最低的
    if (d.loops.length > MAX_LOOPS) {
      const closed = d.loops.filter((l) => l.status !== 'open').sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));
      const kill = new Set();
      for (const l of closed) { if (d.loops.length - kill.size <= MAX_LOOPS) break; kill.add(l.id); }
      if (d.loops.length - kill.size > MAX_LOOPS) {
        const rest = d.loops.filter((l) => !kill.has(l.id)).sort((a, b) => (a.curiosity || 0) - (b.curiosity || 0));
        for (const l of rest) { if (d.loops.length - kill.size <= MAX_LOOPS) break; kill.add(l.id); }
      }
      d.loops = d.loops.filter((l) => !kill.has(l.id));
    }
    return d;
  });
  return { added, boosted };
}

/** 这条 Open Loop 被真正聊过了：降权，聊两次或降到没兴趣就关掉 */
export function markUsed(id) {
  if (!id) return null;
  let out = null;
  save((d) => {
    const l = d.loops.find((x) => x.id === id);
    if (!l) return d;
    l.touched = Number(l.touched || 0) + 1;
    l.curiosity = Math.round((Number(l.curiosity) || 0) * 0.55 * 100) / 100;
    l.lastUsedAt = Date.now();
    if (l.touched >= 2 || l.curiosity < 0.18) {
      l.status = 'closed';
      l.closedAt = Date.now();
      l.closeReason = '已经和使用者聊过了';
    }
    out = { ...l };
    return d;
  });
  return out;
}

export function closeLoop(id, reason = '使用者说不用再惦记了') {
  if (!id) return;
  save((d) => {
    const l = d.loops.find((x) => x.id === id);
    if (l) { l.status = 'closed'; l.closedAt = Date.now(); l.closeReason = reason; }
    return d;
  });
}

/** 使用者明确聊到某个概念时，把相关的 loop 关掉（话题已经展开了） */
export function closeByText(text) {
  const t = norm(text);
  if (t.length < 2) return 0;
  let n = 0;
  save((d) => {
    for (const l of d.loops) {
      if (l.status !== 'open') continue;
      const k = norm(l.topic || l.text);
      if (k && (t.includes(k) || k.includes(t))) {
        l.status = 'closed'; l.closedAt = Date.now(); l.closeReason = '话题已经聊开了'; n++;
      }
    }
    return d;
  });
  return n;
}

/** 推演日志：连 [SKIP] 也留痕（这是「保留这次推演日志」的落点），只是绝不发送 */
export function recordDecision(entry) {
  save((d) => {
    d.decisions.push({ at: Date.now(), ...entry });
    if (d.decisions.length > MAX_DECISIONS) d.decisions = d.decisions.slice(-MAX_DECISIONS);
    return d;
  });
  log('openloops', `主动发言推演：${entry?.verdict || '?'}｜${String(entry?.reason || entry?.raw || '').slice(0, 100)}`);
}

// ---------------- 静默提取 ----------------

/** 把一轮对话塞进待提取缓冲。同步、极小开销，挂在 process() 漏斗上不拖慢回复。 */
export function queueDialog(text, reply, meta = {}) {
  const t = String(text || '').trim().slice(0, 400);
  if (!t) return;
  save((d) => {
    d.pending.push({ ts: Date.now(), text: t, reply: String(reply || '').trim().slice(0, 400), ...meta });
    if (d.pending.length > MAX_PENDING) d.pending = d.pending.slice(-MAX_PENDING);
    return d;
  });
}

const EXTRACT_SYS = `你在整理自己的「未竟事务」：这轮对话结束后，脑子里还悬着、没解决、没展开的事。
只从下面这段对话里挑，标准是：
· 使用者抱怨、困惑，但这轮没有真正解决的难题（例：「高数太难了」）；
· 使用者随口提到却没展开的生僻概念、术语、名词、作品名、新东西；
· 被搁置的疑问、答应过回头再说却没说的事；
· 使用者明显在意、但没得出结论的情绪或事件。
不要挑：寒暄、纯指令（打开/念一下/别回了/安静）、已经答完的普通问答、她自己主动说的话、
带明确时间的日程安排（那是承诺回响，不归这里）、以及任何涉及账号/密码/令牌/私人凭据的内容。
也不要把「她自己说的、没有工具结果支撑的设备/权限/网络状态」（如「被系统拦住」「权限没开」「软件没装」）
记成未竟事务——那只是措辞，不是事实；只有 Observation 里真有对应的失败结果才算。
每条给：topic（2~12 字短标签）、text（一句自然的中文概述，像自己记笔记，不要写成「使用者说…」）、
curiosity（0~1，越让你想回头弄清楚越高；越生僻、越没展开越高）、
tags（语义标签数组，从 未解概念/学习难度/情绪牵挂/未展开话题/待查证 里选，可多选）。
最多 2 条。确实没有就输出 {"loops":[]}。只输出 JSON，不要解释。`;

const EXTRACT_JSON = { loops: [{ topic: '高数', text: '', curiosity: 0.8, tags: ['学习难度'] }] };
void EXTRACT_JSON;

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
 * 从一轮对话里静默提取 Open Loops。
 * ask 可注入（自检时塞一个假的 LLM，不连模型、不写长期记忆）。
 */
export async function extractFromDialog({ text, reply }, { ask = chatJSON } = {}) {
  const q = String(text || '').trim();
  if (!q || q.length < 4) return { loops: [] };
  let raw = null;
  try {
    raw = await ask([{ role: 'user', content: `${EXTRACT_SYS}\n\n【这轮对话】\n使用者：${q.slice(0, 400)}\n我：${String(reply || '').slice(0, 400)}` }],
      { role: 'fast', maxTokens: 400, timeout: 45000 });
  } catch (e) {
    log('openloops', `静默提取跳过（模型不可用）：${e.message}`);
    return { loops: [], error: e.message };
  }
  const obj = parseObject(raw);
  const items = Array.isArray(obj?.loops) ? obj.loops : [];
  if (items.length) addLoops(items, { source: 'dialog' });
  return { loops: items };
}

/** 把缓冲里攒着的对话一次性提取掉（fire-and-forget 调用，内部去重防并发） */
let _extracting = false;
let _nextAllowedAt = 0;
export async function extractPending({ ask = chatJSON } = {}) {
  if (_extracting) return { busy: true };
  // queueDialog 的 save() 是排队写的：不先 flush 就 load()，本轮对话还没落盘会被漏掉，
  // 于是永远慢一轮（下一句才提上一句）。这里先等所有排队的写完成。
  await flush();
  const now = Date.now();
  const batch = load().pending.filter((p) => !p.nextTryAt || p.nextTryAt <= now).slice(-6);
  if (!batch.length) return { done: 0 };
  _extracting = true;
  const did = new Set();
  let failed = 0;
  try {
    for (const item of batch) {
      try {
        const r = await extractFromDialog(item, { ask });
        if (r?.error) { failed++; continue; }   // 模型不可用：这条留在 pending，晚点再试
        did.add(`${item.ts}|${item.text}`);
      } catch (e) { failed++; log('openloops', `提取单条失败：${e.message}`); }
    }
    // 只删掉确实提取成功的那几条（按 ts|text 匹配，不误删期间新进来的对话）
    if (did.size) save((d) => { d.pending = d.pending.filter((p) => !did.has(`${p.ts}|${p.text}`)); return d; });
    // 模型连不上时别每 6 秒重试一次，退避两分钟
    if (failed) _nextAllowedAt = Date.now() + 120_000;
    return { done: did.size, failed };
  } finally {
    _extracting = false;
  }
}

// 连珠炮式聊天不该每句都叫一次模型：合并 6 秒内的对话，一次提取掉。
// timer.unref() 保证它不会把进程拖着不退出；没来得及提取的对话留在 pending，
// 下一轮（或下次启动后的第一句）会自动补上，不会丢。
let _debounceTimer = null;
export function scheduleExtraction(delayMs = 6000) {
  if (_debounceTimer) clearTimeout(_debounceTimer);
  const wait = Math.max(0, Number(delayMs) || 0, _nextAllowedAt - Date.now());
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    void extractPending().catch(() => { /* 提取失败的对话仍留在 pending，退避后自动再试 */ });
  }, wait);
  _debounceTimer.unref?.();
}

// ---------------- 主动发言的语义裁决（[SKIP]） ----------------

const DECIDE_SYS = `你是住在使用者电脑里的智能体。现在到了一个「可以主动找使用者说句话」的时间窗口，
但你完全有权选择不说——这不是任务，没有必须完成的问候。

先在心里掂量（这几条别写出来）：
· 我脑子里悬着的这件事，是不是真有意思、真值得现在打断使用者？
· 使用者这个点是不是可能在忙、在睡、在打游戏、或者刚说过别吵？
· 我有没有其实没话想说，只是因为「到点了」才想凑一句？
· 如果我把这件事说出来，是帮到了他，还是只是给自己找存在感？

【你的自由否决权 · 重要】
如果觉得这些 Open Loops 没意思、时机不合适、或者你根本没话想说，
就只输出 [SKIP]（后面可跟一句给自己看的理由，不要写成对使用者说的话）。
输出 [SKIP] 后这句不会被发出去，使用者完全不会被打扰 —— 这是被鼓励的，不是失败。
没有未竟之事时，默认就该 [SKIP]。

如果确实有话想说，输出 [SAY] 后面接一句「开口方向」：
用第一人称写你这会儿真正想聊的那件事，必须点名那个概念/那件悬着的事，
像「对了，那个 X 我一直没想明白……」这样有具体内容。
【主语铁律 · 2026-11-07】这句是写给你自己看的**念头**，不是使用者发来的消息：
里面的「我」永远是你自己；查资料、学到东西、想到什么，功劳只算你的。
不许写成「使用者查了」「使用者告诉我」「你特意去查」，也不许预设使用者刚夸过/刚交代过什么。
【只写有凭据的事 · 2026-11-08】这条 SAY 里只许写你确实知道、想过、收到过的内容；
凡是没有凭据的事实，不许顺着上下文补成「我做过了 / 我确认了 / 我经历过」。
拿不准就写拿不准，是想象就写明是想象，别用肯定的口气把空缺填上。
严禁「在吗」「在干嘛」「忙不忙」这类空问候，严禁复述上面的原文，不超过 80 字。

只输出以 [SKIP] 或 [SAY] 开头的一行。`;

/**
 * 让模型裁决这次要不要主动开口。
 * @returns {{skip:boolean, reason:string, seed:string, raw:string}}
 * 判不出 / 模型没回 / 格式不对 → 一律 skip（不打扰优先）。
 */
export async function decideProactive({ seed = '', hint = '', loops, timeContext = '', coreGoal = '', ask = chatSafe } = {}) {
  const top = Array.isArray(loops) ? loops : topOpen(3);
  const lines = top.length
    ? top.map((l, i) => `${i + 1}. 【你脑子里一直在想】${l.text}（好奇权重 ${Number(l.curiosity || 0).toFixed(2)}${l.tags?.length ? `，${l.tags.join('/')}` : ''}）—— 你对此感到好奇，也有点放心不下。`).join('\n')
    : '（现在脑子里没有特别悬着的事，没有未解之谜。）';
  const prompt = `${DECIDE_SYS}

【我的核心目标】${coreGoal || '我想帮使用者，陪着他，替他把事情弄明白。'}
【此刻】${timeContext || '（时间不明）'}
【未竟事务 Open Loops】
${lines}
【这一轮原本的开口方向，仅供参考，你可以完全推翻它】${seed || '（无）'}
${hint ? `【补充】${hint}` : ''}`;
  let raw = '';
  try {
    raw = String(await ask([{ role: 'user', content: prompt }], { role: 'fast', maxTokens: 220, timeout: 60000 }) ?? '');
  } catch (e) {
    log('openloops', `[SKIP] 裁决模型不可用，保持静默：${e.message}`);
    const r = { skip: true, reason: `裁决模型不可用（${e.message}）`, seed, raw: '' };
    recordDecision({ kind: 'proactive', verdict: 'skip', ...r, loopIds: top.map((l) => l.id) });
    return r;
  }
  const line = raw.split('\n').map((s) => s.trim()).find(Boolean) || '';
  let verdict;
  if (isSkip(line)) {
    verdict = { skip: true, reason: line.replace(SKIP_RE, '').replace(/^[\s:：,，。\-—]+/, '').slice(0, 120) || '这次不想打扰使用者', seed };
  } else if (SAY_RE.test(line)) {
    const said = line.replace(SAY_RE, '').trim().slice(0, 160);
    verdict = { skip: false, reason: '', seed: said || seed };
  } else {
    // 没给标记 / 模型跑偏：宁可不打扰
    verdict = { skip: true, reason: `输出不含 [SAY]，按静默处理：${line.slice(0, 80)}`, seed };
  }
  const r = { ...verdict, raw: line };
  recordDecision({ kind: 'proactive', verdict: r.skip ? 'skip' : 'say', reason: r.reason, seed: r.seed, raw: r.raw, loopIds: top.map((l) => l.id), loopTexts: top.map((l) => l.text) });
  return r;
}

// ---------------- 遗忘复审（挂进 memory.consolidate 的统一遗忘通道） ----------------

const FORGET_SYS = `【遗忘复审 · 我还在惦记这些吗】
下面是我之前记下的「未竟事务」。人本来就会慢慢把一些事放下，这不是失职，也不是失败。
逐条掂量（理由别写给使用者看，是给自己看的）：
· 这件事后来聊开了吗？使用者还在意吗，还是早就翻篇了？
· 我当时好奇，现在还好奇吗？还是只是一句随口提过的名词、一个没头没尾的疑问？
· 一直悬着它，是帮我，还是只给自己找件事惦记？
· 有些事现在不适合想，过阵子可能又想聊 —— 那不算忘，是暂时搁下。

对每条给一个裁决：
- keep   ：还惦记着，给一个新的 curiosity（0~1，可升可降，别一律给高分）
- snooze ：现在不想，过些日子再说，给 days（1~14）
- forget ：已经翻篇 / 没意义 / 再查下去也没用，把它放下
判不准就 keep，别急着扔。

只输出 JSON：{"verdicts":[{"id":"...","action":"keep|snooze|forget","reason":"一句给自己看的理由","curiosity":0.0,"days":0}]}
id 必须原样抄上面清单里的；没提到的条目保持原状。`;

function ageText(ts) {
  const h = Math.max(0, (Date.now() - (Number(ts) || Date.now())) / 3600_000);
  if (h < 1) return '刚刚';
  if (h < 24) return `${Math.round(h)} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/**
 * 一轮语义遗忘：跟随 memory.consolidate() 被调用，由模型裁决哪些事该放下了。
 * 代码只挑「这次给模型看哪几条」并执行裁决，绝不自己按天数/权重判定忘记。
 * 模型不可用、输出不合规、模型没提某条 → 一律保持原状（不误删）。
 */
export async function consolidateLoops({ ask = chatJSON, maxItems = null } = {}) {
  const cfg = forgettingConfig();
  if (!enabled() || !cfg.enabled) return { skipped: true, reason: '遗忘复审已关闭' };
  await flush();
  const d = load();
  const limit = Math.max(1, Number(maxItems) || cfg.maxLoopsPerRun);
  // 优先复审最久没被想起的（这只是候选顺序，不是遗忘判定）
  const candidates = d.loops
    .filter((l) => l && l.status === 'open')
    .sort((a, b) => (a.lastTouchedAt || a.createdAt || 0) - (b.lastTouchedAt || b.createdAt || 0))
    .slice(0, limit);
  if (!candidates.length) return { reviewed: 0, skipped: true, reason: '没有待复审的未竟事务' };

  const lines = candidates.map((l, i) =>
    `${i + 1}. id=${l.id}｜${l.text}（好奇权重 ${Number(l.curiosity || 0).toFixed(2)}，${l.tags?.length ? l.tags.join('/') : '无标签'}，`
    + `${ageText(l.createdAt)}记下，${ageText(l.lastTouchedAt || l.createdAt)}想起过，聊过 ${Number(l.touched || 0)} 次）`).join('\n');
  let raw = null;
  try {
    raw = await ask([{ role: 'user', content: `${FORGET_SYS}\n\n【我脑子里还悬着的这些事】\n${lines}` }],
      { role: 'fast', maxTokens: 800, timeout: 60000 });
  } catch (e) {
    log('openloops', `遗忘复审跳过（模型不可用），一条都不动：${e.message}`);
    return { reviewed: 0, error: e.message, kept: candidates.length };
  }
  const obj = parseObject(raw);
  const verdicts = Array.isArray(obj?.verdicts) ? obj.verdicts : [];
  if (!verdicts.length) {
    log('openloops', '遗忘复审没拿到合规裁决，一条都不动');
    return { reviewed: 0, error: 'no-verdicts', kept: candidates.length };
  }

  const allowed = new Set(candidates.map((l) => l.id));
  const applied = [];
  const cut = Date.now() - cfg.keepDecisionDays * 86400_000;
  let droppedPending = 0, droppedForgotten = 0;
  await save((cur) => {
    for (const v of verdicts) {
      const id = String(v?.id || '');
      if (!allowed.has(id)) continue;                 // 只认这次给模型看过的
      const l = cur.loops.find((x) => x.id === id);
      if (!l || l.status !== 'open') continue;        // 期间被聊开/关掉的，不再动
      const action = String(v.action || '').toLowerCase();
      const reason = String(v.reason || '').trim().slice(0, 120);
      if (action === 'forget') {
        l.status = 'forgotten'; l.closedAt = Date.now(); l.forgottenAt = Date.now();
        l.closeReason = reason || '想了想，这事已经翻篇了';
      } else if (action === 'snooze') {
        const days = Math.max(1, Math.min(14, Number(v.days) || 3));
        l.snoozeUntil = Date.now() + days * 86400_000;
        l.snoozeReason = reason;
      } else if (action === 'keep') {
        const c = Number(v.curiosity);
        if (Number.isFinite(c)) l.curiosity = Math.max(0, Math.min(1, c));
        l.lastTouchedAt = Date.now();                 // 又想起一次 → 新鲜度重新计时
      } else continue;
      applied.push({ id, action, reason, curiosity: l.curiosity, days: Number(v.days) || 0 });
    }
    cur.lastForgetReviewAt = Date.now();
    // 数据卫生：陈旧的待提取缓冲、早已放下的条目、过多推演日志，不无限堆着
    const p0 = cur.pending.length;
    cur.pending = cur.pending.filter((p) => (Number(p.ts) || 0) > cut);
    droppedPending = p0 - cur.pending.length;
    const l0 = cur.loops.length;
    cur.loops = cur.loops.filter((l) => l.status === 'open' || (l.forgottenAt || l.closedAt || 0) > cut);
    droppedForgotten = l0 - cur.loops.length;
    cur.decisions = cur.decisions.slice(-MAX_DECISIONS);
    return cur;
  });
  const stat = {
    forget: applied.filter((a) => a.action === 'forget').length,
    snooze: applied.filter((a) => a.action === 'snooze').length,
    keep: applied.filter((a) => a.action === 'keep').length,
  };
  recordDecision({ kind: 'forget-review', verdict: 'review', reviewed: candidates.length, applied, stat,
    droppedPending, droppedForgotten });
  log('openloops', `遗忘复审：看 ${candidates.length} 条 → 放下 ${stat.forget} / 搁置 ${stat.snooze} / 留着 ${stat.keep}；清掉陈旧缓冲 ${droppedPending} 条`);
  return { reviewed: candidates.length, ...stat, applied, droppedPending, droppedForgotten };
}

// 一被加载就挂进统一遗忘通道（soul.mjs 会 import 本模块 → tick 里的 consolidate 就会带上它）。
// 用可选调用是为了让老版本的 memory.mjs 也能安全加载，不至于整个模块起不来。
memory.registerForgetHook?.('open-loops', () => consolidateLoops());

/** 给 /status 看的摘要 */
export function status() {
  const d = load();
  return {
    open: d.loops.filter((l) => l.status === 'open').length,
    closed: d.loops.filter((l) => l.status === 'closed').length,
    forgotten: d.loops.filter((l) => l.status === 'forgotten').length,
    pending: d.pending.length,
    decisions: d.decisions.length,
    forgettingEnabled: forgettingConfig().enabled,
    reviewIntervalMinutes: Number(readJSON('soul.json', {})?.emergence?.forgetting?.reviewIntervalMinutes) || 60,
    lastForgetReviewAt: d.lastForgetReviewAt || null,
    top: topOpen(3).map((l) => ({ id: l.id, text: l.text, curiosity: l.curiosity, tags: l.tags })),
    lastDecision: d.decisions[d.decisions.length - 1] || null,
  };
}

/** 清掉已经放下的条目与陈旧推演（维护用，不碰 open） */
export function prune() {
  const cut = Date.now() - forgettingConfig().keepDecisionDays * 86400_000;
  save((d) => {
    d.loops = d.loops.filter((l) => l.status === 'open' || (l.forgottenAt || l.closedAt || 0) > cut);
    d.pending = d.pending.filter((p) => (Number(p.ts) || 0) > cut);
    d.decisions = d.decisions.slice(-MAX_DECISIONS);
    return d;
  });
}
