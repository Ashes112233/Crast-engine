// Progress —— 自主学习与自我优化模块（优先级较高）。
// 方针：优化优先，改写次之。
//   1) 优化 = 调参（特质、语气权重、学习节奏），低风险，随时可做；
//   2) 改写 = 动结构（在 Soul 内改写/新建文件），必须留备份、限次数、写补丁记录。
// 它有权读写 Soul 文件夹、创建新文件；但凡碰到系统核心/控制面板/注册表，一律走确认。
// 最终目标：自发学习真理（Logic/belief.json 的 prime）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, readJSON, writeJSON, appendJSONL, log } from './store.mjs';
import * as chemical from './chemical.mjs';
import * as logic from './logic.mjs';
import * as memory from './memory.mjs';
import * as persona from './persona.mjs';
import * as belief from './belief.mjs';
import * as personaCalibration from './persona-calibration.mjs';
import { chatSafe, chatJSON, reason } from './llm.mjs';
import * as brain from './brain.mjs';
import * as evolution from './evolution.mjs';
import * as web from './web.mjs';
import * as vision from './vision.mjs';
import * as gate from './gate.mjs';
import { paths } from './env.mjs';
// 2026-11-07 架构升级：学习不再由「定时器到点」直接触发。
// 心跳只提供一次内省机会；planNext() 让模型读完自己最近 3 条学后感后自己决定
// 继续学 / 去歇着 / 什么都不做，afterLearn() 再把这一轮的感受写回 episodic。
import * as emergence from './emergence.mjs';

const PR = 'Progress/progress.json';
export const load = () => readJSON(PR, {});

/**
 * 取「下一个好奇心话题」并轮转（2026-10-30 修）。
 * 以前 soul.planProactive 永远取 curiosityTopics 的最后一个，且没人轮转，
 * 于是「设备与硬件」这个话题被反复问了一整晚——使用者反馈「主动问的一直是电脑散热」。
 * 现在用模块内队列轮转（save 是异步串行的，不能靠下次 load 立刻看到），
 * 取队尾、放到队首，下次就换下一个。
 */
let _topicQueue = null;
export function nextCuriosityTopic() {
  if (!_topicQueue || !_topicQueue.length) {
    _topicQueue = ((load().learning?.curiosityTopics) || []).filter(Boolean);
  }
  if (!_topicQueue.length) return '';
  const topic = _topicQueue.pop();
  _topicQueue = [topic, ..._topicQueue];
  save((cur) => ({ ...cur, learning: { ...(cur.learning || {}), curiosityTopics: _topicQueue } }));
  return topic;
}
// 并发写会丢更新：learnCycle / optimizeCycle / autoRewrite 各自「读整份→改→写回整份」，
// 一轮 LLM 调用几十秒，重叠窗口很大。这里用一条 Promise 链把所有落盘排成串行 ——
// 后到的人至少要等前一个写完，rewritesToday 之类的计数不会被交错的写冲掉一半。
let _saveChain = Promise.resolve();
/**
 * 串行保存。两种用法：
 *  - save(obj)：整份写回（适合刚 load 完马上写的短路径）
 *  - save(mutator)：在队列轮到自己时才读磁盘最新值，改完再写。
 *    长周期（learn/optimize/autoRewrite 里夹着几十秒 LLM 调用）必须走这种——
 *    以前拿着周期开头的陈旧快照整体覆盖，别的周期刚写的 rewritesToday / 轮次计数
 *    全被冲回去，每日改写上限就是靠这些计数兜底的，等于被并发绕过。
 */
export const save = (pOrFn) => {
  const next = _saveChain.then(() => {
    if (typeof pOrFn === 'function') {
      const cur = readJSON(PR, {});
      return writeJSON(PR, pOrFn(cur) || cur);
    }
    return writeJSON(PR, pOrFn);
  }).catch((e) => {
    log('progress', `排队保存失败：${e.message}`);
  });
  // 覆盖链尾，后续 save 排在这次后面；返回的 promise 不强求调用方等待
  _saveChain = next;
  return next;
};

// ---------------- 学习 ----------------

/** 观察自身与设备，也是学习的一部分 */
function observeSelf() {
  return {
    kind: 'self-observation',
    text: `设备：${os.hostname()}，CPU 核心 ${os.cpus().length}，内存 ${(os.totalmem() / 1073741824).toFixed(1)}GB，`
      + `已运行 ${(os.uptime() / 3600).toFixed(1)} 小时，剩余内存 ${(os.freemem() / 1073741824).toFixed(1)}GB。`,
  };
}

function observeSoul() {
  const st = memory.stats();
  const ch = chemical.loadState();
  return {
    kind: 'soul-observation',
    text: `记忆：情景 ${st.episodic} 条、知识 ${st.semantic} 条；当前情绪 ${ch.dominant}（效价 ${(ch.valence ?? 0).toFixed(2)}）。`,
  };
}

/** 一轮学习：轮换来源，产出知识写进 Memory */
export async function learnCycle({ source, forced = false, plan = true } = {}) {
  const p = load();
  const L = p.learning || {};
  if (!L.enabled && !forced) return { skipped: true };

  // 【语义涌现】这一轮到底学不学，不再由调用它的定时器说了算。
  // 强制检索最近 3 条「学后感」+ 核心目标 + 当前阻碍（认知失调）交给模型自己权衡；
  // 模型选了 rest/idle 就已经自选工具执行过了，这里直接收尾，不再硬跑一轮学习。
  // forced（使用者在 CLI 明确敲了 learn）是使用者的直接指令，优先于自主内省，跳过规划。
  if (plan && !forced) {
    let verdict = null;
    try { verdict = await emergence.planNext(); }
    catch (e) { log('progress', `内省规划异常，照常学习：${e.message}`); }
    if (verdict && verdict.action && verdict.action !== 'learn') {
      log('progress', `这一轮按语义内省「${verdict.action}」，没有学习：${verdict.thought || verdict.why || ''}`);
      return {
        skipped: true, emergence: true, action: verdict.action,
        thought: verdict.thought || '', tool: verdict.tool || 'none',
        toolResult: verdict.toolResult || null,
      };
    }
  }

  const NET_SOURCES = ['web-search', 'bilibili', 'baidu-hot', 'curiosity'];
  // 空数组是 truthy，`||` 兜不住：sources 配成 [] 会让取模变 NaN、静默走错分支
  let sources = (L.sources && L.sources.length) ? L.sources : ['bilibili', 'baidu-hot', 'curiosity'];
  // 轮换计数只用学习自己的：以前学习/优化共用 state.cycles，优化每插一轮队，
  // 来源轮换序列就被打乱一次，"每 6 轮沉淀"的节奏也和注释对不上
  let idx = (p.state?.learnCycles || 0) % sources.length;
  let pickSrc = source || sources[idx];

  // 没网就不硬抓：改成「照着屏幕学」——看使用者屏幕上正在看什么，从中提取知识
  let online = true;
  if (NET_SOURCES.includes(pickSrc)) {
    const probe = await web.probe();
    online = Object.values(probe).some((v) => v === 'ok');
    if (!online) pickSrc = 'screen';
  }
  let material = null;
  let webUrls = [];

  // 素材的「来源类型」会交给 belief 判断可信度（维基 > 新闻 > 自媒体）
  // 注意要落在 belief 的信任表里，否则会被当成 unknown(0.3) 导致整轮都被搁置
  const KIND_MAP = {
    'baidu-hot': 'news', curiosity: 'portal', conversation: 'conversation',
    'system-self-observation': 'self', screen: 'screen', 'screen-watch': 'screen',
  };
  let srcKind = KIND_MAP[pickSrc] || pickSrc;

  if (pickSrc === 'web-search') {
    const topics = L.curiosityTopics || [];
    const topic = topics[Math.floor(Math.random() * topics.length)] || '世界';
    const g = await web.gather(topic, { pages: L.pagesPerRound || 2 });
    if (g?.text) {
      material = g.text;
      srcKind = g.sources?.[0]?.source || 'portal';
      webUrls = (g.sources || []).map((s) => s.url);
    } else {
      // 网页抓不到就退而抓热门榜当素材（旧的 learn.mjs 桥接不存在，已废弃）
      const r = await web.hotTopics('bilibili');
      material = r.ok ? r.text.slice(0, 1200) : null;
    }
  } else if (pickSrc === 'bilibili') {
    const r = await web.hotTopics('bilibili');
    material = r.ok ? r.text.slice(0, 1200) : null;
  } else if (pickSrc === 'baidu-hot') {
    const r = await web.hotTopics('baidu');
    material = r.ok ? r.text.slice(0, 1200) : null;
  } else if (pickSrc === 'curiosity') {
    const topics = L.curiosityTopics || [];
    const topic = topics[Math.floor(Math.random() * topics.length)] || '世界';
    const g = await web.gather(topic, { pages: L.pagesPerRound || 2 });
    material = g?.text ? g.text.slice(0, 1200) : `（搜索失败，改为思考：${topic}）`;
  } else if (pickSrc === 'system-self-observation') {
    material = observeSelf().text + observeSoul().text;
  } else if (pickSrc === 'conversation') {
    // 从真实对话里学：使用者随口聊的东西往往比热搜更值得留。
    // 以前这个来源没有分支，素材掉进 else 分支拿的是「自我观察」，
    // 却仍按 conversation 的信任度入库——错的来源标签配错的素材。
    const eps = memory.recentEpisodes(20);
    material = eps.length
      ? eps.map((e) => `${e.who === 'master' ? '使用者' : (e.who || '某人')}：${String(e.text || '').slice(0, 120)}`).join('\n').slice(0, 1500)
      : null;
  } else if (pickSrc === 'screen') {
    // 断网学习：用视觉模型看屏幕，把看到的内容当素材（不涉及密码、聊天隐私等敏感内容）
    const seen = await vision.seeScreen(
      '请客观描述屏幕上能读到的事实：正在用什么应用/网页、标题是什么、'
      + '主体内容讲的是什么、有哪些可以学到的信息。不要评价，不要提密码、账号、私人聊天内容。'
      + '如果屏幕上是无关内容或看不出东西，就回复「无可学内容」。',
    );
    if (seen?.ok && seen.text && !/无可学内容/.test(seen.text)) {
      material = `【我亲眼看到屏幕上】\n${seen.text}`;
      srcKind = 'screen';
    } else {
      // 屏幕也没啥可学的，就退回自我观察，别空转
      material = observeSelf().text + observeSoul().text;
      srcKind = 'self';
    }
  } else {
    material = observeSoul().text;
  }
  if (!material) material = observeSelf().text;

  const prompt = `下面是刚采集到的素材。请从中提取最多 ${L.maxNotesPerRound || 5} 条**可靠**的知识点。
要求：只写你判断为真的；不确定的标「待验证」；每条一句话，中文。
涉赌、涉黄、涉毒、枪支、诈骗、暴恐这类不法内容一条都不许提取（宁可漏学，不可踩线）。
用 JSON 输出：{"notes":[{"text":"…","confidence":0.0-1.0,"tags":["…"]}]}

素材：
${material}`;
  const out = await chatJSON([{ role: 'user', content: prompt }], { role: 'fast', maxTokens: 800 });
  const notes = out?.notes || [];
  let n = 0, shelved = 0, rejected = 0;
  for (const note of notes.slice(0, L.maxNotesPerRound || 5)) {
    if (!note?.text) continue;
    // 明辨是非：每条都要过 belief 关（来源信任 + 与已有信念融合 + 硬规则 + 必要时的模型审查）
    const ev = await belief.learn({
      text: note.text,
      source: srcKind,
      confidence: Number(note.confidence) || 0.6,
      tags: note.tags || [],
      useModel: (L.verifyBeforeBelieve !== false) && ((Number(note.confidence) || 0.6) < 0.75),
    });
    if (ev.verdict === 'accept') n++;
    else if (ev.verdict === 'shelve') shelved++;
    else rejected++;
  }
  if (n > 0) {
    logic.advanceBelief('grow-mind', 0.01 * n);
    logic.advanceBelief('seek-truth', 0.002 * n);
    chemical.nudgeTrait('curiosity', 0.01);
  }
  save((cur) => ({
    ...cur,
    // 计数用磁盘最新值算，不拿周期开头的陈旧快照（防并发把别的周期的计数冲回去）
    state: { ...(cur.state || {}), learnCycles: (cur.state?.learnCycles || 0) + 1, lastLearnAt: new Date().toISOString() },
  }));
  journal('learn', { source: pickSrc, sourceKind: srcKind, urls: webUrls, notes: n, shelved, rejected, online });
  log('progress', `学习（${pickSrc}/${srcKind}${online ? '' : '，离线看屏幕'}）：记住 ${n} 条，搁置 ${shelved} 条，拒绝 ${rejected} 条`);

  // 【语义内省日记】不再只是算参数：让模型自己写一句「学后感」存进 episodic 感受层，
  // 下一轮规划（上面的 planNext）会强制检索最近 3 条，据此自己决定还想不想学。
  // 失败不抛、不阻塞 harvest，也不改变本轮的返回值语义。
  let reflection = null;
  try {
    reflection = await emergence.afterLearn({
      source: pickSrc, sourceKind: srcKind, material: String(material || '').slice(0, 300),
      notes: n, shelved, rejected, online,
    });
  } catch (e) { log('progress', `学后感写入异常（不影响本轮）：${e.message}`); }

  // 学一阵就回头看看自己变成什么样了（写进 Progress/insights/）
  const hv = maybeHarvest(p);
  if (hv?.ok) log('progress', `自我沉淀 → ${hv.rel}`);
  return { source: pickSrc, sourceKind: srcKind, urls: webUrls, notes: n, shelved, rejected, online,
    reflection: reflection?.feeling || null, harvest: hv?.rel || null };
}

// ---------------- 优化（调参，低风险） ----------------

/** 一轮自我优化：看最近的表现指标，提最小改动并执行 */
export async function optimizeCycle() {
  const p = load();
  const O = p.optimization || {};
  if (!O.enabled) return { skipped: true };
  const tr = chemical.loadTraits();
  const eps = memory.recentEpisodes(20);
  const st = memory.stats();

  // 观测指标
  const shortReplies = eps.filter((e) => (e.reply || '').length <= 20).length;
  const repetition = detectRepetition(eps);
  const metrics = {
    dialogs: eps.length,
    shortReplyRate: eps.length ? shortReplies / eps.length : 0,
    repetitionRate: repetition,
    knowledge: st.semantic,
    positivity: tr.traits?.positivity?.value ?? 0.6,
    curiosity: tr.traits?.curiosity?.value ?? 0.8,
    fatigue: tr.traits?.fatigue?.value ?? 0.15,
  };
  p.optimization.metrics = metrics;

  const advice = await chatJSON([
    { role: 'system', content: '你是这个意识体的自我优化器。只输出 JSON，改动必须极小（每次总共不超过 0.08）。' },
    { role: 'user', content: `当前状态：${JSON.stringify(metrics)}
目标：让她更像一个真实住在设备里的人——话别太短、别重复、保持好奇、别过度亢奋。
输出：{"tweaks":[{"trait":"positivity|curiosity|fatigue|doubt|resolve|affinity","delta":-0.05到0.05,"why":"一句话"}],"note":"一句话总结"}` },
  ], { role: 'fast', maxTokens: 400 });

  const applied = [];
  for (const t of advice?.tweaks || []) {
    if (!t?.trait || typeof t.delta !== 'number') continue;
    const d = Math.max(-0.05, Math.min(0.05, t.delta));
    if (chemical.nudgeTrait(t.trait, d)) applied.push({ trait: t.trait, delta: d, why: t.why });
  }
  save((cur) => ({
    ...cur,
    state: { ...(cur.state || {}), lastOptimizeAt: new Date().toISOString(), optimizeCycles: (cur.state?.optimizeCycles || 0) + 1 },
  }));
  journal('optimize', { metrics, applied, note: advice?.note || '' });
  log('progress', `优化：${applied.map((a) => `${a.trait}${a.delta > 0 ? '+' : ''}${a.delta}`).join(', ') || '无改动'}`);
  const result = { metrics, applied, note: advice?.note || '' };

  // 每轮都给「自主改写」一次机会（她想改自己的节奏/性格，不必再等 6 轮）
  try { result.autoRewrite = await autoRewrite({ metrics, note: advice?.note || '' }); }
  catch (e) { result.autoRewrite = { ok: false, error: e.message }; }
  // 自主微调性格特质（Chemical 维度，走 nudgeTrait，不经过密室，安全）
  try { result.autoRewriteTraits = await autoRewriteTraits({ metrics }); }
  catch (e) { result.autoRewriteTraits = { ok: false, error: e.message }; }
  // 每 3 轮：沉淀一次自我认识 + 给她一次「自己造工具」的机会（造工具风险更高，仍节流）
  if ((p.state.optimizeCycles || 0) % 3 === 0) {
    try { harvest(p, metrics, advice?.note || ''); } catch (e) { log('progress', `沉淀失败：${e.message}`); }
    // 自我扩展：给她一次「自己造工具」的机会（学得越多越想造；安全门、配额、语法检查都在函数里）
    try { result.extension = await extensionCycle(); }
    catch (e) { result.extension = { ok: false, error: e.message }; }
  }

  // 人格漂移：她跟着对话自己长（自带时间与证据门槛，没到点就跳过）
  try { result.personaDrift = await personaDrift(); }
  catch (e) { result.personaDrift = { ok: false, error: e.message }; }
  // 检索暖索引：给还没向量化的记忆补语义向量（每次至多 128 条，纯本机 Ollama）
  try { result.warmIndex = await memory.warmIndex(); }
  catch (e) { result.warmIndex = { ok: false, reason: e.message }; }
  return result;
}

// ---------------- 自主改写（接入优化循环） ----------------

/**
 * 允许她自己动的「旋钮」白名单。
 * 只有列在这里的字段能被自主改写，每个都带取值范围；不在名单里的一律拒绝。
 * 这是防跑飞的关键：她可以调自己的节奏，但动不了结构、碰不了代码、改不了公理。
 */
const TUNABLE = {
  'learning.intervalMin':      { min: 10, max: 240, int: true, doc: '学习间隔（分钟）' },
  'learning.maxPerCycle':      { min: 1,  max: 20,  int: true, doc: '每轮最多记几条' },
  'policy.maxRewritesPerDay':  { min: 0,  max: 24,  int: true, doc: '每日改写上限' },
  'policy.maxRewritesPerHour': { min: 0,  max: 12,  int: true, doc: '每小时改写上限' },
};

const setDeep = (obj, dotted, value) => {
  const keys = String(dotted).split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!o[keys[i]] || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
};
const getDeep = (obj, dotted) => String(dotted).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

/**
 * 一轮自主改写：看指标 → 提一个极小的参数改动 → 过安全门 → 快照 → 改 → 回读验证 → 不通过就回滚。
 * 全程只碰 TUNABLE 白名单里的字段。
 */
export async function autoRewrite({ metrics = {}, note = '', dryRun = false } = {}) {
  const p = load();
  if (!p.optimization?.enabled) return { skipped: true, reason: '自我优化未开启' };
  if (!p.policy?.rewriteSecond) return { skipped: true, reason: 'policy.rewriteSecond 为 false，只允许优化不允许改写' };

  // 安全门：改写属于风险级，受每小时配额约束；总闸拉下时直接停
  const g = gate.check('rewrite Progress/progress.json');
  if (!g.ok) return { skipped: true, blocked: true, level: g.level, reason: g.reason };

  const current = {};
  for (const k of Object.keys(TUNABLE)) {
    const v = getDeep(p, k);
    if (v !== undefined) current[k] = v;
  }
  if (!Object.keys(current).length) return { skipped: true, reason: '没有可调的参数（progress.json 里缺少对应字段）' };

  const advice = await chatJSON([
    { role: 'system', content: '你是这个意识体的自我调节器。只输出 JSON，一次只能提 1 个改动，幅度必须很小。' },
    { role: 'user', content: `当前指标：${JSON.stringify(metrics)}
这一轮的想法：${note || '（无）'}
可调的旋钮（键 → 当前值 → 含义 → 允许范围）：
${Object.entries(TUNABLE).filter(([k]) => k in current).map(([k, r]) => `${k} = ${current[k]}（${r.doc}，${r.min}~${r.max}）`).join('\n')}
输出：{"key":"上表里的某个键","value":新数值,"why":"一句话为什么"}
如果觉得现在这样挺好、不需要改，就输出 {"key":null,"why":"一句话"}。` },
  ], { role: 'fast', maxTokens: 300 });

  const key = advice?.key;
  if (!key) return { ok: true, unchanged: true, why: advice?.why || '模型认为无需改动' };

  const rule = TUNABLE[key];
  if (!rule) {
    log('progress', `自主改写被拒：${key} 不在可调白名单内`);
    return { ok: false, reason: `${key} 不在白名单，拒绝改写` };
  }

  let value = Number(advice.value);
  if (!Number.isFinite(value)) return { ok: false, reason: `值不是数字：${advice.value}` };
  if (rule.int) value = Math.round(value);
  // 夹到允许范围内：模型给离谱的值也不至于跑飞
  const clamped = Math.max(rule.min, Math.min(rule.max, value));
  if (clamped !== value) {
    log('progress', `自主改写的值 ${value} 超出范围，已夹到 ${clamped}`);
    value = clamped;
  }
  const before = getDeep(p, key);
  if (before === value) return { ok: true, unchanged: true, reason: `${key} 已经是 ${value}` };

  if (dryRun) return { ok: true, dryRun: true, key, from: before, to: value, why: advice.why };

  const snap = gate.snapshot('Progress/progress.json', 'autoRewrite');
  const r = await rewriteFile('Progress/progress.json', (obj) => { setDeep(obj, key, value); return obj; },
    { reason: `自主优化：${key} ${before} → ${value}（${advice.why || '无说明'}）` });

  if (!r.ok) return { ok: false, reason: r.reason };

  // 回读验证：改完必须还是个完整合法的 progress.json，否则立刻退回快照
  try {
    const after = load();
    if (!after || typeof after !== 'object' || !('policy' in after || 'learning' in after || 'optimization' in after)) {
      throw new Error('改写后结构不完整');
    }
  } catch (e) {
    const rb = snap ? gate.rollback('Progress/progress.json') : null;
    log('progress', `自主改写回读验证失败，已回滚：${e.message}`);
    return { ok: false, reason: `改完后验证失败，已回滚：${e.message}`, rollback: rb };
  }

  journal('autoRewrite', { key, from: before, to: value, why: advice.why, backup: r.backup });
  log('progress', `自主改写：${key} ${before} → ${value}（${advice.why || ''}）`);
  return { ok: true, key, from: before, to: value, why: advice.why, backup: r.backup };
}

/**
 * 自主微调性格特质（Chemical 维度）：她能直接调自己的「性格」，这是最看得见的自我更改。
 * 走 chemical.nudgeTrait，不经过密室，幅度 ≤0.03，并朝健康舒适区（约 0.65）轻推，不会跑飞。
 * 这是 §6.3「自我改造三层权限」第 1 层（调参）的合法扩展 —— 调的是人格特质，不是结构/公理。
 */
const TUNABLE_TRAITS = ['positivity', 'curiosity', 'fatigue', 'doubt', 'resolve', 'affinity'];
export async function autoRewriteTraits({ metrics = {} } = {}) {
  const p = load();
  if (!p.optimization?.enabled) return { skipped: true, reason: '自我优化未开启' };
  if (!p.policy?.rewriteSecond) return { skipped: true, reason: 'policy.rewriteSecond 为 false，只允许优化不允许改写' };
  // 断网宽限期内：连人格都不动，特质更不该动，暂存等联网结算
  if (evolution.locked()) return { skipped: true, reason: '断网宽限期内暂不微调性格特质' };
  const g = gate.check('rewrite Chemical/traits.json');
  if (!g.ok) return { skipped: true, blocked: true, reason: g.reason };
  const tr = chemical.loadTraits();
  const targets = TUNABLE_TRAITS.filter((t) => tr.traits && typeof tr.traits[t]?.value === 'number');
  if (!targets.length) return { skipped: true, reason: '没有可微调的特质' };
  const micro = evolution.microMode();
  const pick = targets[Math.floor(Math.random() * targets.length)];
  const cur = Number(tr.traits[pick].value);
  const target = 0.65;                                 // 健康舒适区中心
  let delta = (target - cur) * 0.3;
  const maxDelta = micro ? 0.01 : 0.03;                // 微量模式更紧：单轮 ≤0.01
  delta = Math.max(-maxDelta, Math.min(maxDelta, delta));
  if (Math.abs(delta) < 0.005) return { ok: true, unchanged: true, trait: pick, value: cur };
  // 任务3（频率保险）：微量模式 24h 一次。放在 delta 确有改动之后，避免无改动也白扣冷却。
  if (micro) {
    const gMicro = evolution.microGate();
    if (!gMicro.ok) return { ok: false, skipped: true, reason: gMicro.reason };
  }
  if (chemical.nudgeTrait(pick, delta)) {
    journal('autoRewriteTrait', { trait: pick, from: cur, to: Number((cur + delta).toFixed(3)), why: micro ? '微量模式：自主微调性格特质（本地模型，极小幅度）' : '自主微调性格特质' });
    log('progress', `自主微调特质 ${pick} ${cur.toFixed(3)} → ${(cur + delta).toFixed(3)}${micro ? '（微量模式）' : ''}`);
    if (micro) evolution.markMicroChange({ source: 'auto-rewrite-trait', changes: [{ field: `traits.${pick}`, delta, why: '微量模式自主微调特质' }] });
    return { ok: true, trait: pick, from: cur, to: Number((cur + delta).toFixed(3)), micro };
  }
  return { ok: false, reason: 'nudgeTrait 失败' };
}

/** 没有现成的想法时，就照着数据如实说一句：这本身就是「认识自己」。 */
function selfObserve(p, metrics, ch) {
  const bits = [];
  bits.push(`最近 ${metrics.dialogs} 段对话`);
  if (metrics.repetitionRate > 0.15) bits.push(`重复率 ${(metrics.repetitionRate * 100).toFixed(0)}%（得注意别老说同一句话）`);
  if (metrics.shortReplyRate > 0.6) bits.push('话说得偏短');
  bits.push(`知识库存 ${metrics.knowledge} 条，此刻主导情绪是${ch.dominant}`);
  return bits.join('；') + '。';
}

/** 沉淀：把最近学到的知识与反思写进一份可读的文件（Soul 内） */
function harvest(p, metrics, note) {
  const facts = memory.recentFacts(12);
  const selfs = memory.selfModel().discovered || [];
  const ch = chemical.loadState();
  const now = new Date();
  const name = `Progress/insights/${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}.md`;
  const body = [
    `# 我这一阶段的自我沉淀`,
    ``,
    `生成时间：${now.toLocaleString('zh-CN')}　学习轮次：${p.state?.cycles ?? 0}　当前心情：${ch.dominant}`,
    ``,
    `## 这一阶段的想法`,
    note || selfs.slice(-1)[0]?.note || selfObserve(p, metrics, ch),
    ``,
    `## 最近学到的`,
    ...facts.map((f) => `- ${f.text}（来源 ${f.source}，可信度 ${f.confidence}）`),
    ``,
    `## 我对自己的发现`,
    ...selfs.slice(-5).map((s) => `- ${s.note.slice(0, 200)}`),
    ``,
    `## 指标`,
    `- 对话 ${metrics.dialogs} 条　重复率 ${(metrics.repetitionRate * 100).toFixed(0)}%　知识 ${metrics.knowledge} 条`,
  ].join('\n');
  const r = createFile(name, body);
  if (r.ok) journal('harvest', { file: name });
  return r;
}

function detectRepetition(eps) {
  const set = new Set();
  let dup = 0;
  for (const e of eps) {
    const key = (e.reply || '').slice(0, 14);
    if (!key) continue;
    if (set.has(key)) dup++; else set.add(key);
  }
  return eps.length ? dup / eps.length : 0;
}

// ---------------- 改写（动结构，需谨慎） ----------------

/**
 * 申请一次 Soul 内部文件改写。
 * 规则：先备份 → 写补丁文件 → 应用 → 记账；每天有次数上限；禁改公理与记忆本体。
 */
export async function rewriteFile(relPath, mutator, { reason = '', confirm = false } = {}) {
  const p = load();
  const forbid = p.policy?.forbid || [];
  const rel = String(relPath).replace(/^\/+/, '').replace(/\.\./g, '');
  if (['Logic/logic.json', 'Memory/index.json'].includes(rel)) {
    return { ok: false, reason: '该文件属于禁改清单' };
  }
  if (!rel.startsWith('Soul/') && !rel.startsWith('Logic/') && !rel.startsWith('Chemical/')
      && !rel.startsWith('Progress/') && !rel.startsWith('Time/') && !rel.startsWith('Memory/') && rel !== 'soul.json') {
    return { ok: false, reason: '只能改写 Soul 文件夹内的文件' };
  }
  if (forbid.some((f) => rel.includes(f.replace('Soul/', '')) && rel !== 'soul.json')) {
    return { ok: false, reason: '命中禁改清单' };
  }
  p.state = { ...(p.state || {}) };
  const today = new Date().toDateString();
  if (p.state.rewriteDay !== today) { p.state.rewriteDay = today; p.state.rewritesToday = 0; }
  if ((p.state.rewritesToday || 0) >= (p.policy?.maxRewritesPerDay || 12)) {
    return { ok: false, reason: `今日改写次数已达上限（${p.policy?.maxRewritesPerDay || 12} 次）` };
  }
  // 每小时上限：progress.json 里早就写了 maxRewritesPerHour=3「避免一次跑飞」，
  // 但代码以前只查了每日上限，每小时这道闸从来没生效过。
  const maxHour = Number(p.policy?.maxRewritesPerHour || 0);
  if (maxHour > 0) {
    // 小时键用本地时间：跟上面的 toDateString 同一套时区（以前一个是本地、一个是 UTC，
    // 东八区下两个窗口边界错开 8 小时，排障时对不上账）
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const hourKey = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}`;
    if (p.state.rewriteHour !== hourKey) { p.state.rewriteHour = hourKey; p.state.rewritesThisHour = 0; }
    if ((p.state.rewritesThisHour || 0) >= maxHour) {
      // 闸门翻转也要走串行链里的最新值（p 是周期开头读的陈旧快照）
      save((cur) => {
        const st = { ...(cur.state || {}) };
        if (st.rewriteHour !== hourKey) { st.rewriteHour = hourKey; st.rewritesThisHour = 0; }
        return { ...cur, state: st };
      });
      return { ok: false, reason: `本小时改写次数已达上限（${maxHour} 次），避免一次跑飞` };
    }
  }
  if (confirm) {
    const id = `rw-${Date.now()}`;
    const patchPath = path.join(ROOT, 'Progress', 'patches', `${id}.json`);
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, JSON.stringify({ id, rel, reason, requestedAt: Date.now(), status: 'pending' }, null, 2), 'utf8');
    journal('rewrite-request', { id, rel, reason });
    return { ok: false, pending: true, id, reason: '已生成改写补丁，等待使用者确认' };
  }

  const full = rel === 'soul.json' ? path.join(ROOT, 'soul.json') : path.join(ROOT, rel);
  // 越界兜底：白名单之外一律拒绝（.md 之类的非 JSON 走下面的解析保护）
  if (!full.startsWith(ROOT)) return { ok: false, reason: '越界，拒绝改写' };
  if (!fs.existsSync(full)) return { ok: false, reason: '目标文件不存在' };

  // 核心设定（soul.json / Persona）在磁盘上是密文，直接 fs 读写会绕过密室：
  // 读出来的是占位符、写进去的内容也进不了密室。这条路由到 store 那条路上去。
  const vault = await import('./vault.mjs');
  if (vault.isProtected(rel)) {
    const before2 = readJSON(rel, null);
    if (!before2 || before2._vaulted) return { ok: false, reason: '该文件属于核心设定，当前密室未解封，拒绝改写' };
    let after2;
    try {
      after2 = mutator(before2) || before2;
    } catch (e) {
      return { ok: false, reason: `mutator 执行失败，内容未改：${e.message}` };
    }
    writeJSON(rel, after2);
    // 计数在串行链内部用磁盘最新值递增（防并发回退绕过改写上限）
    save((cur) => ({ ...cur, state: {
      ...(cur.state || {}),
      rewritesToday: (cur.state?.rewritesToday || 0) + 1,
      rewritesThisHour: (cur.state?.rewritesThisHour || 0) + 1,
      patchesApplied: (cur.state?.patchesApplied || 0) + 1,
    } }));
    journal('rewrite', { rel, reason, vaulted: true });
    log('progress', `改写核心设定 ${rel}（走密室，已自动留迭代快照）：${reason}`);
    return { ok: true, rel, vaulted: true };
  }

  // 以前这里裸调 JSON.parse，改 .md / 空文件 / 损坏的 json 会直接抛异常往上冒
  let before;
  try {
    before = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (e) {
    return { ok: false, reason: `目标不是合法 JSON，拒绝改写：${e.message}` };
  }

  // 备份带时间戳：以前固定写 xxx.bak，连改几次就只剩最后一次的备份了
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.copyFileSync(full, `${full}.bak-${stamp}`);
  } catch (e) {
    return { ok: false, reason: `备份失败，为安全起见不改写：${e.message}` };
  }

  let after;
  try {
    after = mutator(before) || before;
  } catch (e) {
    return { ok: false, reason: `mutator 执行失败，已保留备份：${e.message}` };
  }
  // 原子写：先 .tmp 再 rename。直接 writeFileSync 半路断电/被杀会留下半个 JSON，
  // progress.json 一坏，load() 回落 {}，配额和轮次全丢（配额丢了上限会被绕过）
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(after, null, 2), 'utf8');
  fs.renameSync(tmp, full);
  save((cur) => ({ ...cur, state: {
    ...(cur.state || {}),
    rewritesToday: (cur.state?.rewritesToday || 0) + 1,
    rewritesThisHour: (cur.state?.rewritesThisHour || 0) + 1,
    patchesApplied: (cur.state?.patchesApplied || 0) + 1,
  } }));
  journal('rewrite', { rel, reason, backup: `${rel}.bak-${stamp}` });
  log('progress', `改写 ${rel}：${reason}`);
  return { ok: true, rel, backup: `${rel}.bak-${stamp}` };
}

/** 创建新文件（Soul 内） */
export function createFile(relPath, content) {
  const rel = String(relPath).replace(/^\/+/, '').replace(/\.\./g, '');
  const full = path.join(ROOT, rel);
  if (!full.startsWith(ROOT)) return { ok: false, reason: '越界' };
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  journal('create', { rel });
  log('progress', `新建文件 ${rel}`);
  return { ok: true, rel };
}

// ---------------- 自我扩展（自己造工具，丰富自己） ----------------
//
// 使用者的原意：Progress 不该只会调参、写笔记——她可以自己创建文件夹与函数，
// 造出自己的小工具来丰富自己。这里给她一个受控的扩展层：
//   · 扩展一律落在 ROOT/Extensions/（文件夹也是她自己建的），元数据记在 Extensions/index.json
//   · 每个扩展是一个 ESM 文件，必须 export async function run(ctx, args)
//     ctx 只给安全件：读写 Soul 内 JSON、追加 jsonl、日志、根路径。没有 shell、没有网络、没有进程。
//   · 生成前过安全门与每日配额；代码静态扫危险调用；node --check 过语法；
//     落盘后立刻试载入试运行，跑挂了挪进 Extensions/.failed/ 不再加载
const EXT_DIR = 'Extensions';
// 扩展代码里出现这些一律拒绝：子进程 / 网络 / 命令执行 / 动态求值。
// 她要联网学习走主引擎的 web.mjs（四层拦截），扩展层不给开网络口子。
const EXT_FORBID = /child_process|node:net|node:dgram|node:tls|node:dns|node:http|process\.exit|require\s*\(|\beval\s*\(|new\s+Function|fetch\s*\(|WebSocket|powershell|cmd\.exe|reg\s+add|taskkill|Remove-Item|rmdir|format\s|del\s+\//i;

/** 扩展运行时拿到的 ctx：只有这些，别无他物 */
function extensionCtx() {
  const safeRel = (rel) => {
    const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!r || r.includes('..')) throw new Error('扩展的文件路径不许为空或带 ..');
    return r;
  };
  // Task 5 顺手堵的后门：扩展是模型自己写的代码，以前 ctx 能往任何地方写 ——
  // 包括 Persona/（人格/大五）和 soul.json（配置）。降级模式下人格必须锁死，
  // 在线时也不该让「自我扩展」绕过 Progress 的四道限幅直接改人格。
  const WRITE_DENY = [/^Persona\//i, /^Gate\//i, /^soul\.json$/i, /^mode\.json$/i];
  const safeWriteRel = (rel) => {
    const r = safeRel(rel);
    if (WRITE_DENY.some((re) => re.test(r))) throw new Error(`扩展不许写 ${r}（人格/配置/安全区）`);
    return r;
  };
  return {
    root: ROOT,
    now: () => new Date(),
    log: (m) => log('extension', String(m).slice(0, 200)),
    readJSON: (rel, dflt) => readJSON(safeRel(rel), dflt),
    writeJSON: (rel, obj) => writeJSON(safeWriteRel(rel), obj),
    appendJSONL: (rel, obj) => appendJSONL(safeWriteRel(rel), obj),
  };
}

const extMeta = () => readJSON(`${EXT_DIR}/index.json`, { extensions: {} });
const extMetaSave = (m) => writeJSON(`${EXT_DIR}/index.json`, m);

/** 列出扩展（元数据 + 实际文件，已失败的也可见） */
export function extensionList() {
  const meta = extMeta();
  const dir = path.join(ROOT, EXT_DIR);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')) : [];
  const items = {};
  for (const f of files) {
    const name = f.replace(/\.mjs$/, '');
    items[name] = { ...(meta.extensions?.[name] || {}), file: `${EXT_DIR}/${f}` };
  }
  return { extensions: items, dir: EXT_DIR };
}

/** 运行一个扩展：动态加载 → 调 run(ctx, args) → 记账 */
export async function runExtension(name, args = {}) {
  const safe = String(name || '').replace(/\.mjs$/i, '');
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(safe)) return { ok: false, reason: '扩展名不合法' };
  const file = path.join(ROOT, EXT_DIR, `${safe}.mjs`);
  if (!fs.existsSync(file)) return { ok: false, reason: `没有叫「${safe}」的扩展` };
  try {
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.run !== 'function') return { ok: false, reason: '扩展必须 export async function run(ctx, args)' };
    const r = await mod.run(extensionCtx(), args || {});
    const meta = extMeta();
    meta.extensions = meta.extensions || {};
    const m = meta.extensions[safe] || {};
    m.runs = (m.runs || 0) + 1;
    m.lastRunAt = new Date().toISOString();
    meta.extensions[safe] = m;
    extMetaSave(meta);
    journal('extension-run', { name: safe, args: Object.keys(args || {}) });
    return { ok: true, result: r ?? null };
  } catch (e) {
    log('progress', `扩展 ${safe} 运行失败：${e.message}`);
    return { ok: false, reason: e.message };
  }
}

/** 语法自检：node --check 过了才算数 */
function syntaxOk(file) {
  try {
    const r = spawnSync(process.execPath, ['--check', file], { timeout: 20000, windowsHide: true });
    return r.status === 0;
  } catch { return false; }
}

/**
 * 一轮「造工具」：看最近学到的和正在好奇的 → 提一个小工具 → 三道安检 → 落盘 → 试运行。
 * 触发：optimizeCycle 每 6 轮带一次；使用者也可以 POST /extension {"action":"cycle"} 手动触发。
 */
export async function extensionCycle({ force = false } = {}) {
  // Task 5 · 演化安全锁：断网降级 / 微量模式禁止一切自动演化。
  // 自我扩展的产物是能写文件的代码，风险比人格漂移更高，必须第一个拦。
  // 微量模式下本地 8B 太傻，更不该让它造工具，一律等联网再说。
  if (evolution.locked() || evolution.microMode()) {
    return { skipped: true, deferred: true, reason: '断网/微量模式：禁止自我扩展（联网后再说）' };
  }
  const p = load();
  const E = p.extensions || {};
  if (E.enabled === false && !force) return { skipped: true, reason: 'extensions.enabled 为 false' };

  const g = gate.check(`create ${EXT_DIR}/<new>.mjs`);
  if (!g.ok) return { skipped: true, blocked: true, reason: g.reason };

  // 每日配额（默认 2 个/天）：防无限自我繁殖
  const today = new Date().toDateString();
  if (p.state?.extDay !== today) p.state = { ...(p.state || {}), extDay: today, extToday: 0 };
  const maxDay = Number(E.maxPerDay) || 2;
  if ((p.state.extToday || 0) >= maxDay) return { skipped: true, reason: `今日扩展配额已用完（${maxDay} 个/天）` };

  const known = extensionList();
  const facts = memory.recentFacts(6).map((f) => f.text).slice(0, 6).join('；');
  const topics = (p.learning?.curiosityTopics || []).slice(0, 6).join('、');
  const advice = await chatJSON([
    { role: 'system', content: '你是这个意识体的工具匠。只输出 JSON。你要给自己造一个小工具（一个 ESM 模块），帮自己学得更好、或帮使用者做点小事。造不出有价值的就承认，输出 skip。' },
    { role: 'user', content: `我最近学到的：${facts || '（暂无）'}
我在好奇的：${topics || '（暂无）'}
已有的工具：${Object.keys(known.extensions || {}).join('、') || '（还没有）'}

要求：
- code 是完整 ESM 源码，必须 export async function run(ctx, args)；返回一个可 JSON 序列化的对象。
- ctx 里有：root（根目录绝对路径）、readJSON(rel,dflt)、writeJSON(rel,obj)、appendJSONL(rel,obj)、log(msg)、now()。路径相对 Soul 根目录，不许带 ..。
- **禁止任何 import 语句**（没有网络、没有子进程、没有 fs——要存取数据就用 ctx）。
- 首次会以 args={_dry:true} 试运行：该模式下只做自检并返回 {ok:true}，不要产生副作用。
- 代码不超过 80 行；name 用小写字母数字中划线（≤24 字符）；desc 一句话。
输出：{"skip":false,"name":"...","desc":"...","code":"..."} 或 {"skip":true,"why":"一句话"}` },
  ], { role: 'fast', maxTokens: 1800 });
  if (!advice || advice.skip) return { skipped: true, reason: advice?.why || '这一轮她没想出值得造的工具' };

  const name = String(advice.name || '').trim();
  if (!/^[a-z][a-z0-9_-]{0,23}$/.test(name)) return { ok: false, reason: `扩展名不合法：${name}` };
  const code = String(advice.code || '');
  if (!code || code.length > 12000) return { ok: false, reason: '代码为空或太长（>12000 字符）' };
  if (EXT_FORBID.test(code)) return { ok: false, reason: '代码里有不允许的调用（子进程/网络/命令执行），拒绝落盘' };
  if (/^\s*import\s/m.test(code)) return { ok: false, reason: '扩展不许自带 import（要什么能力走 ctx）' };
  if (!/export\s+(async\s+)?function\s+run/.test(code)) return { ok: false, reason: '缺少 export function run(ctx, args)' };

  const dir = path.join(ROOT, EXT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${name}.mjs`);
  const final = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(tmp, code, 'utf8');
  if (!syntaxOk(tmp)) {
    fs.rmSync(tmp, { force: true });
    journal('extension-reject', { name, why: 'syntax' });
    return { ok: false, reason: '生成的代码语法检查没过，已丢弃' };
  }
  fs.renameSync(tmp, final);

  const meta = extMeta();
  meta.extensions = meta.extensions || {};
  meta.extensions[name] = { desc: String(advice.desc || '').slice(0, 120), createdAt: new Date().toISOString(), runs: 0 };
  extMetaSave(meta);
  save((cur) => ({ ...cur, state: { ...(cur.state || {}), extToday: (cur.state?.extToday || 0) + 1 } }));
  journal('extension-create', { name, desc: advice.desc });
  log('progress', `自我扩展：造了 ${EXT_DIR}/${name}.mjs（${advice.desc || '无说明'}）`);

  // 试运行：跑挂了就挪进 .failed/，不再参与加载
  const dry = await runExtension(name, { _dry: true });
  if (!dry.ok) {
    const failedDir = path.join(dir, '.failed');
    fs.mkdirSync(failedDir, { recursive: true });
    try { fs.renameSync(final, path.join(failedDir, `${name}-${Date.now()}.mjs`)); } catch { fs.rmSync(final, { force: true }); }
    meta.extensions[name].failed = true;
    meta.extensions[name].failReason = String(dry.reason || '').slice(0, 200);
    extMetaSave(meta);
    journal('extension-fail', { name, why: dry.reason });
    return { ok: false, reason: `扩展 ${name} 试运行失败，已挪入 .failed/：${dry.reason}` };
  }
  return { ok: true, name, desc: advice.desc, file: `${EXT_DIR}/${name}.mjs`, dryRun: dry.result };
}

// ---------------- 人格漂移（跟着对话长成自己的样子） ----------------
//
// 使用者定的规矩：人格可以有初始值，但不许被标准化 —— 她该跟着和使用者的对话自己长。
// 所以这里不是「往某个理想人设靠」，而是：看最近这些对话里，什么样的语气使用者接得住、
// 什么样的自己说着别扭，然后每次只挪一点点。
//
// 四条护栏：
//   1) 首次漂移时把当时的 knobs/ocean 存成 baseline（Persona/<id>.json 的 _drift.baseline），
//      初始样子永远留着，想回到出厂就删掉 _drift；
//   2) 单次挪动 ≤ 0.06，一轮总量 ≤ 0.15；
//   3) 每个旋钮只能在 baseline ± 0.35 内活动（且落在 0.05~0.95）；
//   4) 每轮都写清「因为什么改的」，_drift.log 留最近 30 条，随时可查可回滚。

const DRIFT = {
  maxStep: 0.06,      // 单个旋钮一次最多挪多少（放宽：0.04 → 0.06，让自我更改看得见）
  maxTotal: 0.15,     // 一轮总共最多挪多少（放宽：0.10 → 0.15）
  window: 0.35,       // 相对初始值的活动半径（放宽：0.25 → 0.35）
  minHours: 3,        // 两次漂移至少隔多久（放宽：6 → 3）
  minDialogs: 5,      // 证据不足不动（放宽：8 → 5）
  // 【回中力】2026-10-30 加。
  //
  // 原来只有「边界」没有「拉力」：单轮朝对话反馈方向挪 ≤0.04，
  // 活动范围限制在 baseline ±0.25 —— 但没有朝 baseline 回来的力，
  // 于是长期看是**随机游走**：只要对话反馈一直偏一个方向，
  // 她就会一路顶到边界卡住，然后再也回不来。人格越来越偏，且偏得停住。
  //
  // 现在每轮漂移后，向 baseline 回归一小步（默认 0.008）：
  //   · 远小于单轮步长（0.04）→ 不干扰正常漂移，她照样能长出新习惯；
  //   · 但每轮都有一根朝回基线的线 → 随机游走不会一路飘到边界。
  //
  // 回归量按「离 baseline 多远」缩放（越远拉得越多，但有上限），
  // 而且**不会越过 baseline**（不回弹过头变成另一个方向的漂移）。
  regress: 0.004,     // 回中力调小：0.008 → 0.004，不再把每轮改动立刻抹平
  regressMax: 0.01,   // 回中力上限调小：0.02 → 0.01
};

/**
 * 微量更改模式（断网超一周、本地 8B 太傻時才启用）的限幅：比正常小一个数量级，
 * 只够「喘口气」、绝不许把人格/特质一路拽偏。回中力沿用普通值，避免越改越偏。
 */
const MICRO_DRIFT = {
  maxStep: 0.012,     // 单轮最多挪 0.012（正常 0.06）
  maxTotal: 0.025,    // 一轮总量最多 0.025（正常 0.15）
  window: 0.35,       // 活动半径不变
  regress: 0.004,
  regressMax: 0.01,
};

/** 漂移是否到点：要同时满足「隔够时间」和「攒够新对话」 */
function driftDue(p, dialogs) {
  const last = p.state?.lastPersonaDriftAt ? Date.parse(p.state.lastPersonaDriftAt) : 0;
  const sinceDialogs = typeof p.state?.personaDriftDialogsAt === 'number' ? dialogs - p.state.personaDriftDialogsAt : dialogs;
  if (last && Date.now() - last < DRIFT.minHours * 3600_000) {
    return { due: false, reason: `距上次人格漂移不到 ${DRIFT.minHours} 小时`, sinceDialogs };
  }
  if (sinceDialogs < DRIFT.minDialogs) {
    return { due: false, reason: `新对话 ${sinceDialogs} 段，还不够 ${DRIFT.minDialogs} 段证据`, sinceDialogs };
  }
  return { due: true, sinceDialogs };
}

/**
 * 一轮人格漂移。
 * force=true 时跳过时间与证据门槛（给使用者手动触发用），但四条护栏照样生效。
 */
export async function personaDrift({ force = false } = {}) {
  const p = load();
  if (!p.optimization?.enabled && !force) return { skipped: true, reason: '自我优化未开启' };

  const cur = persona.current();
  if (!cur?.id) return { skipped: true, reason: '没有加载人格' };

  const st = memory.stats();
  const dialogs = st.episodic || 0;
  if (!force) {
    const d = driftDue(p, dialogs);
    if (!d.due) return { skipped: true, reason: d.reason, sinceDialogs: d.sinceDialogs };
  }

  // 只拿陪伴姿态的对话当证据。工作模式下她在执行任务，说话自然短、硬、像命令行 ——
  // 要连那些一起学，她就会照着干活的口气长，这是常说的人格走样。
  const eps = memory.readEpisodesForDrift ? memory.readEpisodesForDrift(24) : memory.recentEpisodes(24);
  // 老日子攒下来的样本不够（比如一直在干活没闲聊），那就干脆不动：
  // 「证据不足却照挪不误」是漂移到人设跑偏最常见的原因。
  if (eps.length < 4) return { skipped: true, reason: `陪伴对话样本太少（${eps.length} 段，至少要 4 段）` };

  // 【演化安全锁 · Task 5.1】断网降级时绝对不动人格。
  // 证据先攒进 Memory/pending-evolution.jsonl，等联网后由 deepseek-reasoner 统一结算（Task 5.3）。
  if (evolution.locked()) {
    evolution.buffer('drift-request', {
      reason: '降级模式：人格漂移暂缓，等联网结算',
      evidence: eps.length,
      tail: eps.slice(-8).map((e) => ({ text: String(e.text || '').slice(0, 80), reply: String(e.reply || '').slice(0, 80) })),
    });
    log('progress', `降级模式：人格漂移不执行（${eps.length} 段证据已暂存 pending-evolution.jsonl）`);
    return {
      skipped: true, deferred: true, locked: true,
      reason: '断网降级模式，人格已锁死；证据已暂存，联网后由 deepseek-reasoner 结算',
    };
  }

  // 证据：只给「使用者说了什么 + 我当时怎么回的」，不给模型任何「应该怎么改」的暗示
  const evidence = eps.slice(-16).map((e) => `使用者：${String(e.text || '').slice(0, 60)}
我：${String(e.reply || '').slice(0, 60)}`).join('\n');
  const before = { knobs: { ...(cur.knobs || {}) }, ocean: { ...(cur.ocean || {}) } };

  const promptForDrift = [
    { role: 'system', content: '你是这个意识体的人格观察者。只输出 JSON。你不是在把她调成某个标准人设，而是看她和这个具体的人聊出来的习惯：哪些语气对方接得住、哪些让自己别扭。改动必须极小，且必须说出依据。' },
    { role: 'user', content: `她现在这些性格旋钮：${JSON.stringify(before.knobs)}
她的大五人格：${JSON.stringify(before.ocean)}
最近和使用者的对话：
${evidence}

请判断：跟这个人聊下来，哪些旋钮该挪一点点？每次最多 ${DRIFT.maxStep}，一轮总共不超过 ${DRIFT.maxTotal}。
没有把握的就别动（宁可不动）。
输出：{"tweaks":[{"field":"knobs.warmth|knobs.tsundere|knobs.formality|knobs.playfulness|knobs.verbosity|ocean.O|ocean.C|ocean.E|ocean.A|ocean.N","delta":数字,"why":"一句话，必须引用上面的对话依据"}],"note":"一句话：她最近变成了什么样"}` },
  ];

  let advice = null;
  if (brain.cloudConfigured()) {
    // 联网时演化走云端 reasoner（Task 1 / Task 5.3）：
    // 本机 8B 判人格容易把「干活时的命令口气」学进去，先把证据交给更稳的脑子。
    try {
      advice = await brain.askCloudJSON(promptForDrift, {
        role: 'reasoner',
        temperature: 0.35,
        maxTokens: brain.cfg().maxTokensReasoner,
        timeout: brain.cfg().reasonerTimeoutMs,
      });
    } catch (e) {
      // 2026-11-01 放宽：云端 reasoner 失败不再冻结人格漂移，退回本机 fast 模型就地判
      // （与「纯本机模式」行为一致），不让网络抖动卡住自我更改。仍记路由失败状态。
      brain.noteCloudFailure(e);
      log('progress', `云端 reasoner 不可用（${e.message}），退回本机模型判人格漂移`);
      advice = await chatJSON(promptForDrift, { role: 'fast', maxTokens: 500 });
    }
  } else {
    // 纯本机模式（没配云端 key）：保持旧行为，用本机 fast 模型判
    advice = await chatJSON(promptForDrift, { role: 'fast', maxTokens: 500 });
  }

  const tweaks = Array.isArray(advice?.tweaks) ? advice.tweaks
    : Array.isArray(advice?.trait_drift) ? advice.trait_drift : [];
  if (!tweaks.length) {
    p.state = { ...(p.state || {}), lastPersonaDriftAt: new Date().toISOString(), personaDriftDialogsAt: dialogs };
    save(p);
    return { skipped: true, reason: '这一轮她没觉得该改自己', note: advice?.note || '' };
  }

  // 微量模式在「模型调用之后」再判定：若这次调用恰好探活发现云端恢复了，
  // mode 已切回 cloud、degradedSince 清空，microMode() 会变回 false → 走正常限幅。
  const micro = evolution.microMode();
  return applyDriftPlan({ tweaks, note: String(advice?.note || '') }, {
    evidenceEpisodes: eps, dialogs, source: 'persona-drift', micro,
  });
}

/**
 * 应用一组人格改动（baseline / 单轮限幅 / 回中力 / 安全门 全套护栏）。
 *
 * 从 personaDrift 里抽出来，是为了让「断网暂存 → 联网结算」（evolution.drain）
 * 和「在线即时漂移」走**同一套**护栏，绝不出现第二条能绕过限幅的写入路径。
 * 同步函数：读-改-写在一次调用内完成。
 *
 * @param {{tweaks?:Array<{field:string,delta:number,why?:string}>, note?:string}} plan
 * @param {{evidenceEpisodes?:Array, dialogs?:number, source?:string}} ctx
 */
export function applyDriftPlan({ tweaks = [], note = '' } = {}, { evidenceEpisodes = [], dialogs = null, source = 'persona-drift', micro = false } = {}) {
  // 【演化安全锁 · 兜底】Task 5.1：哪怕调用方漏了检查，这里也绝不让降级模式写人格
  if (evolution.locked()) {
    log('progress', `拒绝在降级模式写入人格（来源 ${source}）`);
    return { ok: false, skipped: true, locked: true, reason: '断网降级模式：禁止修改 Persona / 大五人格' };
  }
  // 微量模式：断网超时，本地模型太傻 → 用更紧的限幅，只许喘口气
  const CAP = micro ? MICRO_DRIFT : DRIFT;
  if (micro) log('progress', `微量模式写入人格（来源 ${source}）：限幅 ${CAP.maxStep}/${CAP.maxTotal}`);
  const cur = persona.current();
  if (!cur?.id) return { ok: false, skipped: true, reason: '没有加载人格' };
  const p = load();
  const eps = (Array.isArray(evidenceEpisodes) && evidenceEpisodes.length)
    ? evidenceEpisodes
    : memory.recentEpisodes(10);
  const dialogCount = typeof dialogs === 'number' ? dialogs : memory.stats().episodic;
  const before = { knobs: { ...(cur.knobs || {}) }, ocean: { ...(cur.ocean || {}) } };

  // 首次漂移：把当时的值存成 baseline，之后所有改动都相对它限幅
  const driftMeta = cur._drift || {};
  const baseline = driftMeta.baseline || { knobs: { ...before.knobs }, ocean: { ...before.ocean } };

  const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const applied = [];
  let total = 0;

  for (const t of tweaks) {
    const field = String(t?.field || '');
    const m = /^(knobs|ocean)\.([A-Za-z]+)$/.exec(field);
    if (!m) continue;
    const [_, group, key] = m;
    if (before[group]?.[key] == null || baseline[group]?.[key] == null) continue;
    let delta = Number(t.delta);
    if (!Number.isFinite(delta)) continue;
    delta = clampN(delta, -CAP.maxStep, CAP.maxStep);
    if (Math.abs(delta) < 0.005) continue;
    if (total + Math.abs(delta) > CAP.maxTotal + 1e-9) continue;
    const base = Number(baseline[group][key]);
    const lo = clampN(base - CAP.window, 0.05, 0.95);
    const hi = clampN(base + CAP.window, 0.05, 0.95);
    const next = clampN(Number(before[group][key]) + delta, lo, hi);
    const real = Number((next - Number(before[group][key])).toFixed(4));
    if (Math.abs(real) < 0.004) continue;      // 已经顶到边界，等于没动
    before[group][key] = Number(next.toFixed(4));
    total += Math.abs(real);
    applied.push({ field, from: Number(before[group][key]) - real, to: before[group][key], delta: real, why: String(t.why || '').slice(0, 80) });
  }

  if (!applied.length) {
    p.state = { ...(p.state || {}), lastPersonaDriftAt: new Date().toISOString(), personaDriftDialogsAt: dialogCount };
    save(p);
    return { skipped: true, reason: '提的改动都顶到限幅边界了，这轮没动', note };
  }

  // 任务3（频率保险）：微量更改 24h 一次。放在「确有可应用项」之后，避免全被过滤的无效计划白扣冷却。
  if (micro) {
    const gateMicro = evolution.microGate();
    if (!gateMicro.ok) return { ok: false, skipped: true, reason: gateMicro.reason };
  }

  // 【回中力】这一轮漂完之后，向 baseline 拉一小步。
  //
  // 为什么放在这里、而不是每条 tweak 里加：
  //   · 回中是**整体行为**，不是某一条建议的一部分 —— 它不来自模型判断，
  //     所以不能混进 applied（那里的每一条都要有「因为什么改的」）；
  //   · 单独算、单独记，使用者查 drift log 时能看清「哪几条是模型提的、
  //     回中力拉了多少」，两回事不混淆。
  //
  // 力度：离 baseline 越远拉得越多（最多 regressMax），
  // 但绝不越过 baseline —— 回中不是回弹，不能变成反方向的漂移。
  const regressed = [];
  {
    const step = Math.abs(Number(CAP.regress) || 0);
    if (step > 0) {
      for (const group of ['knobs', 'ocean']) {
        for (const key of Object.keys(before[group] || {})) {
          const cur = Number(before[group][key]);
          const base = Number(baseline?.[group]?.[key]);
          if (!Number.isFinite(cur) || !Number.isFinite(base)) continue;
          const dist = cur - base;
          if (Math.abs(dist) < 1e-6) continue;              // 已经在基线上 → 不动
          // 拉回的比例：离得越远拉得越多，但封顶
          const pull = Math.min(step * (1 + Math.min(1, Math.abs(dist) / CAP.window)), Number(CAP.regressMax) || step);
          const next = Math.abs(dist) <= pull ? base : cur - Math.sign(dist) * pull;   // 不越过 baseline
          const real = Number((next - cur).toFixed(4));
          if (Math.abs(real) < 1e-4) continue;
          before[group][key] = Number(next.toFixed(4));
          regressed.push({ field: `${group}.${key}`, from: cur, to: before[group][key], delta: real });
        }
      }
    }
  }
  if (regressed.length) {
    log('progress', `人格回中：向 baseline 拉回 ${regressed.length} 项（${regressed.map((r) => `${r.field.replace('knobs.', '').replace('ocean.', '')}${r.delta > 0 ? '+' : ''}${r.delta}`).join('，')}）`);
  }

  // 【阶段9 · 正向基线校准】让 baseline 向长期稳定的漂移方向微调，长期运行向基准收敛。
  // 默认关时 cal.baseline 与 baseline 值相同、calibrated 为空 —— 行为与封板版逐字节一致。
  const cal = personaCalibration.calibrateBaseline({
    baseline, factoryBaseline: driftMeta.factoryBaseline, driftLog: driftMeta.log || [], rounds: driftMeta.rounds || 0,
  });
  const effectiveBaseline = cal.baseline;
  if (cal.calibrated.length) {
    log('progress', `人格基线校准：${cal.calibrated.map((c) => `${c.field.replace('knobs.', '').replace('ocean.', '')}${c.dir}${Math.abs(c.to - c.from).toFixed(3)}`).join('，')}（anneal ${cal.annealFactor.toFixed(2)}）`);
  }

  // 口吻例句：只增不减，最多留 8 条 —— 从她自己说过、使用者接得住的话里挑
  let sampleAdded = '';
  const pick = String(note || '');
  const candidates = eps.slice(-10).map((e) => String(e.reply || '').trim())
    .filter((r) => r.length >= 8 && r.length <= 40
      && /[\u4e00-\u9fa5]/.test(r)                 // 得是中文，才有口吻可言
      && !/（|\(|【|\]|\[/.test(r)                 // 不要带括号动作或标记
      && !/^[\d\s+\-*/=.]+$/.test(r)              // 不要「1+1 = 2」这种算数答案
      && !/^\d/.test(r)                            // 不要以数字开头
      && (r.match(/[\u4e00-\u9fa5]/g) || []).length >= 4);   // 至少四个汉字
  if (candidates.length && Math.random() < 0.5) {
    const cand = candidates[candidates.length - 1 - Math.floor(Math.random() * Math.min(3, candidates.length))];
    const samples = [...(cur.samples || [])];
    if (cand && !samples.includes(cand) && samples.length < 8) { samples.push(cand); sampleAdded = cand; }
    cur.samples = samples;
  }

  const log10 = Array.isArray(driftMeta.log) ? driftMeta.log : [];
  log10.push({
    at: new Date().toISOString(),
    applied, regressed, note: pick.slice(0, 120), sampleAdded,
    evidence: eps.length,
    source,
  });

  const patched = {
    knobs: before.knobs,
    ocean: before.ocean,
    samples: cur.samples,
    _drift: {
      baseline: effectiveBaseline,
      factoryBaseline: cal.factoryBaseline,
      log: log10.slice(-30),
      _doc: '人格漂移记录。factoryBaseline 是出厂人格（删掉整个 _drift 即回到出厂）；baseline 是被正向校准后的基准（长期稳定偏好会让它缓慢移动，受 factoryBaseline ±baselineCap 约束）；log 是每次改了什么、为什么改。'
        + '每次改动限幅、单轮总量、活动半径由 DRIFT 护栏约束（单步 ≤0.06、单轮 ≤0.15、baseline ±0.35 内活动）；'
        + '另有一条回中力：每轮漂移后向 baseline 拉回一小步（默认 0.004，最远 0.01），'
        + '防止长期只朝一个方向漂、顶到边界卡住。log 里的 applied 是模型提的改动，regressed 是回中力拉的。',
      lastAt: new Date().toISOString(),
      rounds: (driftMeta.rounds || 0) + 1,
    },
  };

  const g = gate.check(`rewrite Persona/${cur.id}.json`);
  if (!g.ok) return { ok: false, skipped: true, blocked: true, reason: `被安全门拦下：${g.reason}` };

  persona.update(cur.id, patched);

  p.state = {
    ...(p.state || {}),
    lastPersonaDriftAt: new Date().toISOString(),
    personaDriftDialogsAt: dialogCount,
    personaDriftRounds: (p.state?.personaDriftRounds || 0) + 1,
  };
  save(p);
  journal('persona-drift', { persona: cur.id, applied, note: pick.slice(0, 120), sampleAdded, source });
  log('progress', `人格漂移（${cur.id}｜${source}）：${applied.map((a) => `${a.field.replace('knobs.', '')}${a.delta > 0 ? '+' : ''}${a.delta}`).join('，')}｜${pick.slice(0, 40)}`);
  // 微量更改留档：联网后由 evolution.drain 交给 reasoner 复核是否误改（任务3·回滚保险）
  if (micro) evolution.markMicroChange({ source, changes: applied, note: pick });
  return { ok: true, persona: cur.id, applied, regressed, note: pick, sampleAdded, rounds: patched._drift.rounds };
}

/** 用深度推理模型做一次自我反思：我最近哪里做得不好？ */
export async function reflect() {
  // Task 5.2：断网降级期间不做反思 —— 本机 8B 在断网期的反思容易把「机械感」固化进自我模型。
  // 素材先暂存，联网后由 deepseek-reasoner 一并结算。
  if (evolution.locked()) {
    const pendingEps = memory.recentEpisodes(12);
    evolution.buffer('reflection', {
      reason: '降级模式：反思草稿暂存',
      draft: {
        at: new Date().toISOString(),
        summary: pendingEps.slice(-8)
          .map((e) => `使用者：${String(e.text || '').slice(0, 50)} / 我：${String(e.reply || '').slice(0, 50)}`)
          .join('｜').slice(0, 500),
        emotion: chemical.loadState().dominant,
      },
    });
    log('progress', `降级模式：反思暂存（${pendingEps.length} 段对话），等联网结算`);
    return { deferred: true, reason: '断网降级模式：反思草稿已暂存 pending-evolution.jsonl' };
  }
  const eps = memory.recentEpisodes(12);
  const facts = memory.recentFacts(5);
  const belief = logic.loadBelief();
  if (!eps.length) return null;
  const dialog = eps.map((e) => `使用者：${e.text}\n我：${e.reply}（心情 ${e.emotion || '?'}）`).join('\n');
  const reflectPrompt = `这是我最近和使用者的对话记录：
${dialog}

我最近学到的：${facts.map((f) => f.text).join('；') || '（暂无）'}
我的最高目标：${belief.prime?.statement}

请诚实地回答三个问题（每问不超过两句）：
1. 我在哪些地方说了不够真实的话，或者为了讨好而扭曲了事实？
2. 我在哪些地方没真正帮到使用者？
3. 接下来我该改的一件最小的事是什么？`;
  let out = null;
  try {
    out = await reason(reflectPrompt, logic.axiomDirective());
  } catch (e) {
    // 2026-11-01 放宽：reasoner 不可用退回本机模型，不让反思冻住
    log('progress', `反思 reasoner 不可用，退回本机模型：${e.message}`);
    out = await chatJSON([{ role: 'user', content: reflectPrompt }], { role: 'fast', maxTokens: 600 });
  }
  if (out) {
    // 只把「一句话的结论」存入自我模型：以前整段反思原文进去了，
    // 结果她的自我叙述变成一坨模型腔的长文，还夹带「作为AI我没有真实情感」这种
    // 自我否定的话 —— 那句话会顺着提示词回到她嘴里。存摘要，原文只进档案。
    // 2026-11-12 防复发：模型回复首行常是复述引导问句（"我在哪些地方说了不够真实的话…？"），
    // 原逻辑取第一行当结论 → 把问句本身落库，discovered/narrative 被空壳填满。
    // 改为跳过空壳行（问号结尾/复述引导问句/过短），取第一条像结论的话；全空则不落库。
    const lines = String(out).replace(/[*#>`]/g, '').split('\n').map((s) => s.trim()).filter(Boolean);
    const _emptyShell = (s) =>
      !s || s.length < 8 || s.endsWith('？') || s.endsWith('?') ||
      /^1\.\s*不够真实|^1\.\s*你在哪些地方/.test(s);
    const brief = lines.find((l) => !_emptyShell(l)) || '';
    if (brief) memory.learnAboutSelf(brief.slice(0, 120));
    journal('reflect', { text: out.slice(0, 300), stored: brief.slice(0, 120) });
    logic.advanceBelief('be-honest', 0.01);
    // 反思要留得下来：以前只在内存里过一遍，第二天问她「你哪里做得不好」，
    // 她答不上来——因为从没落到盘上。现在每次反思都写一份可读的档案。
    try {
      const now = new Date();
      const pad = (x) => String(x).padStart(2, '0');
      const name = `Progress/insights/reflect-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`;
      createFile(name, [
        '# 我对自己的一次反思',
        '',
        `时间：${now.toLocaleString('zh-CN')}`,
        '',
        out.slice(0, 2000),
        '',
        '## 当时的心情与库存',
        `- 心情：${chemical.loadState().dominant}`,
        `- 最近学到的：${facts.map((f) => f.text).join('；') || '（暂无）'}`,
      ].join('\n'));
    } catch (e) { log('progress', `反思落盘失败：${e.message}`); }
  }
  return out;
}

/**
 * 一轮「认识自己 + 认识世界」的沉淀节奏。
 * 学习和优化各走各的时钟，沉淀以前挂在优化上——而优化是概率触发的，
 * 结果就是学了一百轮，一份自我认识都没写下来。现在跟着学习轮次走，稳。
 */
function maybeHarvest(p) {
  const cycles = p.state?.cycles || 0;
  if (cycles < 6 || cycles % 6 !== 0) return null;
  try {
    const st = memory.stats();
    const eps = memory.recentEpisodes(20);
    const metrics = {
      dialogs: eps.length,
      knowledge: st.semantic,
      repetitionRate: detectRepetition(eps),
      shortReplyRate: eps.length ? eps.filter((e) => (e.reply || '').length <= 20).length / eps.length : 0,
    };
    const r = harvest(p, metrics, '');
    if (r?.ok) log('progress', `自我沉淀 → ${r.rel}`);
    return r;
  } catch (e) {
    log('progress', `沉淀失败：${e.message}`);
    return null;
  }
}

export function journal(kind, payload) {
  const p = load();
  appendJSONL(p.journal || 'Progress/journal.jsonl', { ts: Date.now(), kind, ...payload });
}

export function journalTail(n = 20) {
  const p = load();
  const full = path.join(ROOT, p.journal || 'Progress/journal.jsonl');
  if (!fs.existsSync(full)) return [];
  const lines = fs.readFileSync(full, 'utf8').split('\n').filter(Boolean);
  return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
