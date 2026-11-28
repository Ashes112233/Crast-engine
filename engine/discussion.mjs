// Discussion —— 学术讨论线程（组件1）+ 结论沉淀（组件3）。
//
// 要解决的问题：同一个学术话题今天聊一半、明天接着聊，模型每轮都从零开始，
// 既重复已经确认过的结论，也记不住上次推到哪儿。这里给「一个话题一条线程」，
// 跨会话保存 summary / conclusions / turns，下一次再聊同话题时把结论注入提示词。
//
// 设计约束：
//   · 只服务使用者（master）。好友既不能召回、也不能写入 —— 线程里是使用者自己的讨论，
//     和记忆层的 who 门控同一套隐私契约。
//   · 线程主体是纯 JSON 文件（Memory/discussions/<sha1>.json），沿用 store 的原子写。
//   · 14 天没再讨论 → dormant（仍可召回，但降权）；手动归档 → archived（不再召回）。
//   · 结论沉淀**必须过裁决**：自己推测/无凭据的内容绝不进长期知识（learn 域）。
//   · 全部失败静默，不影响正常对话。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ROOT, readJSON, writeJSON, log } from './store.mjs';
import { isAcademicDiscuss } from './intent.mjs';
import * as beliefConflict from './belief-conflict.mjs';

const DIR = 'Memory/discussions';
const DORMANT_MS = 14 * 86400000;   // 14 天未讨论 → dormant
const MAX_TURNS = 40;               // 每线程最多保留的对话轮
const MAX_CONCLUSIONS = 20;         // 每线程最多保留的结论

/** 归一化：去空白/标点/符号，小写 */
const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

/** 话题 → 稳定短哈希（16 hex），用作文件名 */
export function hashOf(topic) {
  return createHash('sha1').update(norm(topic) || 'untitled').digest('hex').slice(0, 16);
}

const FILE_RE = /^[0-9a-f]{16}$/;
function fileOf(topicOrHash) {
  const key = FILE_RE.test(String(topicOrHash)) ? String(topicOrHash) : hashOf(topicOrHash);
  return `${DIR}/${key}.json`;
}

// 话题提炼：去掉「为什么/如何/什么是」这类引导词与句末标点，留一句可读的核心短语。
const LEAD_RE = /^(?:请问|请帮我|帮我|我想知道|我想问|我们|咱们|你|能不能|可不可以|为什么|为何|如何|怎么|怎样|什么是|什么叫做|是否|能否|求|求证)/;
export function topicOf(text) {
  let t = String(text ?? '').trim();
  t = t.replace(/[?？!！。.;；,，、\s]+$/g, '');
  t = t.replace(LEAD_RE, '');
  t = t.replace(/[?？!！。.;；,，]/g, ' ').trim();
  if (!t) t = String(text ?? '').trim().slice(0, 24);
  return t.slice(0, 24) || '未命名讨论';
}

/** 生命周期：active 且超过 14 天没动静 → dormant（只改返回对象，不落盘） */
function withLifecycle(th) {
  if (!th || typeof th !== 'object') return null;
  if (th.status === 'active' && Date.now() - (th.lastAt || th.createdAt || 0) > DORMANT_MS) {
    th.status = 'dormant';
  }
  return th;
}

export function load(topicOrHash) {
  return withLifecycle(readJSON(fileOf(topicOrHash), null));
}

/** 全部线程（按 lastAt 降序；坏文件跳过） */
export function all() {
  try {
    const dir = path.join(ROOT, DIR);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
      .map((f) => withLifecycle(readJSON(`${DIR}/${f}`, null)))
      .filter(Boolean)
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  } catch { return []; }
}

/** 意图识别：这句话是不是学术讨论，附带提炼出的话题 */
export function identify(text) {
  return { academic: isAcademicDiscuss(text), topic: topicOf(text) };
}

/**
 * 用一句话去找它属于哪条线程（「命中讨论线程 topic」）。
 * 命中规则：线程话题出现在这句话里，或这句话出现在线程话题里（归一化后）。
 * 已归档的不参与；dormant 仍可命中（召回时再降权）。
 */
export function matchByText(text) {
  const n = norm(text);
  if (n.length < 2) return null;
  const list = all().filter((t) => t.status !== 'archived');
  let best = null;
  for (const t of list) {
    const k = norm(t.topic);
    if (!k) continue;
    if (n.includes(k) || k.includes(n)) {
      if (!best || (t.lastAt || 0) > (best.lastAt || 0)) best = t;
    }
  }
  return best;
}

/**
 * 记录/更新一条线程。
 * @param {object} o
 * @param {string} o.topic 话题（缺省时调用方先用 topicOf 提炼）
 * @param {string} [o.who='master'] 仅 master 可写
 * @param {string} [o.summary] 覆盖式更新一句话进展
 * @param {Array}  [o.conclusions] 追加结论
 * @param {object} [o.turn] 追加一轮 {at,text,reply}
 * @param {string} [o.status] 显式改状态（active/dormant/archived）
 */
export function touch({ topic, who = 'master', summary, conclusions, turn, status } = {}) {
  if (String(who) !== 'master') return null;           // 隐私：好友不落线程
  const t = String(topic || '').trim() || '未命名讨论';
  const th = load(t) || {
    id: hashOf(t), topic: t, createdAt: Date.now(), lastAt: Date.now(),
    status: 'active', summary: '', conclusions: [], turns: [],
  };
  th.lastAt = Date.now();
  if (th.status === 'dormant') th.status = 'active';    // 重新开聊自动唤醒
  if (status && ['active', 'dormant', 'archived'].includes(status)) th.status = status;
  if (summary != null) th.summary = String(summary).slice(0, 600);
  if (Array.isArray(conclusions) && conclusions.length) {
    th.conclusions = [...(th.conclusions || []), ...conclusions].slice(-MAX_CONCLUSIONS);
  }
  if (turn && (turn.text || turn.reply)) {
    th.turns = [...(th.turns || []), {
      at: turn.at || Date.now(),
      text: String(turn.text || '').slice(0, 200),
      reply: String(turn.reply || '').slice(0, 300),
    }].slice(-MAX_TURNS);
  }
  writeJSON(fileOf(th.id), th);
  return th;
}

/** 归档：不再参与召回 */
export function archive(topicOrHash) {
  const th = load(topicOrHash);
  if (!th) return null;
  th.status = 'archived';
  writeJSON(fileOf(th.id), th);
  return th;
}

/** 给模型的线程背景块（空线程返回空串） */
export function promptBlock(th) {
  if (!th) return '';
  const lines = [`【讨论线程：${th.topic}】${th.status === 'dormant' ? '（久未讨论，仅供参考）' : ''}`];
  if (th.summary) lines.push(`上次进展：${th.summary}`);
  const cons = (th.conclusions || []).slice(-5).map((c) => `· ${String(c.text || '').slice(0, 160)}`).join('\n');
  if (cons) lines.push(`已达到的结论（不要重复论证）：\n${cons}`);
  lines.push('请接着这个线程往下推进；已经确认过的结论不要再重复推导。');
  return lines.join('\n');
}

/**
 * 结论沉淀（组件3）：结论先过裁决，再决定能不能进长期知识（learn 域）。
 *
 * 规则（与隐私/防污染契约一致）：
 *   · 非 master 来源 → 不沉淀；
 *   · 自己推测（origin=ai_inference）且置信 < 0.6 → 视为推测，不入长期知识；
 *   · 无凭据且置信 < 0.75 → 不入长期知识；
 *   · 过 belief-conflict 裁决：裁决为「悬置」→ 不入；
 *   · 其余 → rememberFact(source='learned') 写入 learn 域，并记进线程结论。
 */
export async function sedimentConclusion({
  topic, text, origin = 'ai_inference', evidence = [], confidence = 0.5, who = 'master',
} = {}) {
  if (String(who) !== 'master') return { written: false, reason: '非主人来源不沉淀' };
  const body = String(text || '').trim();
  if (!body) return { written: false, reason: '空结论' };
  const ev = (Array.isArray(evidence) ? evidence : []).map((x) => String(x || '').trim()).filter(Boolean);
  const conf = Math.min(1, Math.max(0, Number(confidence) || 0));
  if (origin === 'ai_inference' && conf < 0.6) return { written: false, reason: '推测（置信不足）不入长期知识' };
  if (!ev.length && conf < 0.75) return { written: false, reason: '无凭据不入长期知识' };

  // 与既有判断做一次裁决（学术讨论场景显式开启，不受 beliefConflict.enabled 默认关影响）
  const prev = { b: 0.5, d: 0.1, u: 0.4 };
  const nb = Math.min(0.9, conf);
  const next = { b: nb, d: 0.05, u: Math.max(0.05, 1 - nb - 0.05) };
  const verdict = beliefConflict.adjudicate({
    prev, next,
    meta: { prevEvidence: 1, prevTrust: 0.5, nextTrust: conf, nextSource: origin },
  }, { params: { enabled: true }, persist: false });
  if (verdict.verdict === 'suspend') {
    return { written: false, reason: '裁决悬置，暂不沉淀', verdict: verdict.verdict };
  }

  const memory = await import('./memory.mjs');       // 延迟引入，避免顶层循环依赖
  const rec = memory.rememberFact({ text: body, source: 'learned', confidence: conf, tags: ['academic', String(topic || '')] });
  if (rec) {
    touch({
      topic: topic || topicOf(body), who,
      conclusions: [{ text: body.slice(0, 200), confidence: conf, origin, at: Date.now(), verdict: verdict.verdict }],
    });
    log('discussion', `结论沉淀：${body.slice(0, 40)}（置信 ${conf}，裁决 ${verdict.verdict}）`);
  }
  return { written: !!rec, verdict: verdict.verdict, record: rec || null };
}
