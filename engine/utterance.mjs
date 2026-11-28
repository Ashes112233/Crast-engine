// utterance.mjs —— 统一发言台账（2026-11-07）
//
// 要解决的问题：桌宠气泡和 QQ 消息是两套通道，其中「巡航陪伴模式」还用独立的 LLM 生成
// 一句话直接推气泡，完全不经过对话人格。使用者问「刚刚那句是不是你说的」时，Soul 在自己
// 的上下文里查不到，只能如实否认 —— 于是看起来像「桌宠自己会说话，Soul 还不认账」。
//
// 这里不改动任何发言行为，只给每一句真正说出口的话记一笔 {ts, text, source, channel}：
//   · pet.mjs:say()      → channel='pet'，source 由上游透传（reply / cruise.companion / …）
//   · qqbot.mjs:send()   → channel='qq'，source 用它现有的 source 参数（reply / proactive / …）
//   · soul.mjs 组装提示词时把最近几条注回上下文，她才认得出自己说过的话。
//
// 设计约束：
//   · 纯旁路，任何异常都吞掉，绝不影响真实发送。
//   · 走 store 的 JSONL，受 SOUL_ROOT 隔离，自检不会污染真实台账。
//   · 文件自裁剪，避免无限增长。

import { appendJSONL, readJSONL, writeJSONL, countLines } from './store.mjs';

const FILE = 'Logs/utterances.jsonl';
const MAX_SCAN = 1200;
const MAX_FILE_LINES = 2000;
let _writes = 0;

/** 记一句真正说出口的话。返回记录本身（失败返回 null），永不抛异常。 */
export function record({ text, source = 'unknown', channel = 'qq', target = '', ok = true } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const row = {
    ts: Date.now(),
    text: t.slice(0, 500),
    source: String(source || 'unknown').slice(0, 60),
    channel: String(channel || 'qq').slice(0, 12),
    target: String(target ?? '').slice(0, 40),
    ok: !!ok,
  };
  try {
    appendJSONL(FILE, row);
    // 每 100 条检查一次体积，正常聊天几乎不会触发
    if (++_writes % 100 === 0 && countLines(FILE) > MAX_FILE_LINES) {
      writeJSONL(FILE, readJSONL(FILE, 1000));
    }
  } catch { /* 台账是旁路，绝不能拖垮发言 */ }
  return row;
}

/** 最近 n 条（可按通道/时间窗过滤）；坏行由 store.readJSONL 跳过 */
export function recent(n = 12, { channel = null, sinceMs = 0 } = {}) {
  try {
    const cut = sinceMs > 0 ? Date.now() - sinceMs : 0;
    const rows = readJSONL(FILE, MAX_SCAN).filter((r) => r && r.ok !== false
      && (!cut || (r.ts || 0) >= cut)
      && (!channel || r.channel === channel));
    return rows.slice(-Math.max(1, Number(n) || 12));
  } catch { return []; }
}

/** 给 system prompt 用的短摘要；同一句同时发 QQ + 气泡时只留一条 */
export function brief(n = 6, { hours = 6, channel = null } = {}) {
  const rows = recent(Math.max(12, n * 3), { sinceMs: hours * 3600_000, channel });
  const seen = new Set();
  const uniq = [];
  for (const r of rows) {
    const k = String(r.text || '').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    uniq.push(r);
  }
  const picked = uniq.slice(-Math.max(1, Number(n) || 6));
  if (!picked.length) return '';
  return picked.map((r) => `- [${r.channel === 'pet' ? '桌宠气泡' : 'QQ'}${r.source ? `·${r.source}` : ''}] ${String(r.text).slice(0, 90)}`)
    .join('\n').slice(0, 900);
}

/** /status 面板 */
export function status() {
  const rows = recent(200, { sinceMs: 24 * 3600_000 });
  const bySource = {};
  for (const r of rows) bySource[r.source] = (bySource[r.source] || 0) + 1;
  return {
    file: FILE,
    today: rows.length,
    bySource,
    last: rows.length ? { ts: rows[rows.length - 1].ts, text: String(rows[rows.length - 1].text).slice(0, 80), source: rows[rows.length - 1].source, channel: rows[rows.length - 1].channel } : null,
  };
}
