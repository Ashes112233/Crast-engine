// Hypotheses —— 待验证联想池（组件5）。
//
// 发散思维产出的「新假设」不直接当知识用：它们只是**待验证的联想**，
// 单独放 Memory/hypotheses.jsonl，与 semantic（已确认知识）彻底隔离。
// 使用者后续确认/否定，才把状态推到 confirmed / rejected。
//
// 关键约束：**没有凭据的纯臆想一律丢弃**，不进池（add 返回 null）。
// 这里只做「有证据的联想归档 + 状态流转」，不宣称判断真假。
import { createHash } from 'node:crypto';
import { appendJSONL, readJSONL, writeJSONL, log } from './store.mjs';

const FILE = 'Memory/hypotheses.jsonl';

const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
function idOf(topic, text, ts) {
  return createHash('sha1').update(`${ts}|${norm(topic)}|${norm(text)}`).digest('hex').slice(0, 16);
}

/** 列出假设（可按状态 / 话题过滤；默认返回最近 limit 条） */
export function list({ status, topic, limit = 50 } = {}) {
  let rows = readJSONL(FILE, 5000);
  if (status) rows = rows.filter((r) => r.status === status);
  if (topic) {
    const k = norm(topic);
    rows = rows.filter((r) => norm(r.topic).includes(k) || k.includes(norm(r.topic)));
  }
  return rows.slice(-limit);
}

export function counts() {
  const rows = readJSONL(FILE, 5000);
  const c = { pending: 0, confirmed: 0, rejected: 0 };
  for (const r of rows) if (c[r.status] != null) c[r.status] += 1;
  return { total: rows.length, ...c };
}

/**
 * 追加一条待验证假设。
 * @param {object} o
 * @param {string} o.hypothesis 假设正文
 * @param {Array}  o.evidence   证据（非空才入池；纯臆想丢弃）
 * @returns {object|null} 新记录；被丢弃/判重时返回 null 或已有记录
 */
export function add({ topic, hypothesis, evidence = [], origin = 'ai_inference', confidence = 0.45 } = {}) {
  const hyp = String(hypothesis || '').trim();
  if (!hyp) return null;
  const ev = (Array.isArray(evidence) ? evidence : []).map((x) => String(x || '').trim()).filter(Boolean);
  if (!ev.length) {
    log('hypotheses', `丢弃无凭据假设：${hyp.slice(0, 40)}`);
    return null;                                   // 纯臆想不入池
  }
  const topicStr = String(topic || '').trim() || '未命名';
  const dupKey = norm(hyp);
  const exists = readJSONL(FILE, 5000).find((r) => norm(r.hypothesis) === dupKey && r.status !== 'rejected');
  if (exists) return exists;                       // 同一条假设不重复入池

  const ts = Date.now();
  const rec = {
    id: idOf(topicStr, hyp, ts),
    ts,
    topic: topicStr,
    hypothesis: hyp.slice(0, 300),
    origin,
    evidence: ev.slice(0, 5),
    status: 'pending',
    verified: false,
    confidence: Math.min(1, Math.max(0, Number(confidence) || 0.45)),
  };
  appendJSONL(FILE, rec);
  return rec;
}

/** 使用者验证：pending → confirmed / rejected（只认这两个状态） */
export function verify(id, { status = 'confirmed', by = 'master', note = '' } = {}) {
  if (!['confirmed', 'rejected'].includes(status)) return null;
  const rows = readJSONL(FILE, 5000);
  let hit = null;
  const next = rows.map((r) => {
    if (r.id !== id) return r;
    hit = {
      ...r, status, verified: true, verifiedAt: Date.now(),
      verifiedBy: String(by || 'master'), note: String(note || '').slice(0, 200),
    };
    return hit;
  });
  if (!hit) return null;
  writeJSONL(FILE, next);
  log('hypotheses', `假设 ${id} → ${status}`);
  return hit;
}
