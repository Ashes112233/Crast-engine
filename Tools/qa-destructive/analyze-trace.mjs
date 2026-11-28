// QA 破坏性测试 · 测试三：日志取证分析器
// 判据（不看纸面，只看磁盘上的真实日志）：
//   1) 5 个响应 traceId 必须两两不同；
//   2) 每个请求的唯一 marker 在日志里必须且只能出现在「自己那个 traceId」下；
//      出现在别的 traceId 下 = A 的日志混入 B 的链路 = 串线；
//      出现在无 traceId 的行里 = 链路断裂；
//   3) 每个 traceId 都要有跨模块的日志块（证明链路贯穿，而不是只有一行）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const rep = JSON.parse(fs.readFileSync(path.join(HERE, 't3-results.json'), 'utf8'));
const { startedAt, endedAt, results } = rep;
const winEnd = new Date(new Date(endedAt).getTime() + 6000).toISOString();
const inWindow = (ts) => ts >= startedAt && ts <= winEnd;
const markers = results.map((r) => r.marker);
const own = new Map(results.map((r) => [r.marker, r.traceId]));
const requestIds = new Set(results.map((r) => r.traceId).filter(Boolean));

const rows = [];
for (const ln of fs.readFileSync(path.join(ROOT, 'Logs', 'soul.log'), 'utf8').split('\n')) {
  const m = ln.match(/^(\d{4}-\d\d-\d\dT[^\s]+Z) \[([^\]]+)\](?: \{(trc-[^}]+)\})? (.*)$/);
  if (!m || !inWindow(m[1])) continue;
  rows.push({ src: 'soul.log', ts: m[1], module: m[2], traceId: m[3] || '', message: m[4] });
}
for (const ln of fs.readFileSync(path.join(ROOT, 'Logs', 'observability.jsonl'), 'utf8').split('\n')) {
  try {
    const j = JSON.parse(ln);
    if (!inWindow(j.timestamp)) continue;
    rows.push({ src: 'obs.jsonl', ts: j.timestamp, module: j.module || '', traceId: j.traceId || '', message: j.message || '' });
  } catch { /* 坏行跳过 */ }
}

console.log('=== 时间窗口 ===');
console.log('  ' + startedAt + '  →  ' + winEnd);
console.log('  窗口内日志行总数（soul.log + observability.jsonl）= ' + rows.length);

console.log('\n=== 判据 1：响应 traceId 唯一性 ===');
const ids = results.map((r) => r.traceId).filter(Boolean);
const uniqueIds = new Set(ids);
console.log('  响应携带 traceId = ' + ids.length + ' / ' + results.length + '，去重 = ' + uniqueIds.size);
const c1 = ids.length === results.length && uniqueIds.size === results.length;
console.log('  ' + (c1 ? '✓ PASS' : '✗ FAIL') + '：五个请求各自拥有唯一 traceId');

console.log('\n=== 判据 2：marker → traceId 归属（串线检测）===');
const violations = [];
for (const marker of markers) {
  const hits = rows.filter((r) => r.message.includes(marker));
  const tidSet = [...new Set(hits.map((r) => r.traceId || '(空)'))];
  const expected = own.get(marker);
  const noTrace = hits.filter((r) => !r.traceId).length;
  const foreign = hits.filter((r) => r.traceId && r.traceId !== expected);
  const ok = hits.length > 0 && noTrace === 0 && foreign.length === 0 && tidSet.length === 1 && tidSet[0] === expected;
  console.log(`  ${marker.padEnd(18)} 期望=${String(expected).padEnd(30)} 命中行=${String(hits.length).padEnd(3)} 实际traceId集合=[${tidSet.join(', ')}]  ${ok ? '✓' : '✗'}`);
  if (!ok) violations.push({ marker, expected, tidSet, noTrace, foreign: foreign.map((f) => f.traceId) });
}
const c2 = violations.length === 0;
console.log('  ' + (c2 ? '✓ PASS' : '✗ FAIL') + '：无 marker 串线 / 无缺 traceId 的动作');

console.log('\n=== 判据 3：每个 traceId 的日志块是否跨模块贯穿 ===');
let c3 = true;
for (const r of results) {
  const tid = r.traceId;
  if (!tid) { c3 = false; console.log(`  ${r.marker}: ✗ 响应未带 traceId`); continue; }
  const mine = rows.filter((x) => x.traceId === tid);
  const mods = [...new Set(mine.map((x) => x.module))];
  const otherMarkers = markers.filter((m) => m !== r.marker && mine.some((x) => x.message.includes(m)));
  const ok = mine.length >= 2 && mods.length >= 2 && otherMarkers.length === 0;
  if (!ok) c3 = false;
  console.log(`  ${r.marker.padEnd(18)} ${tid}  日志行=${String(mine.length).padEnd(3)} 模块=${mods.length}[${mods.slice(0, 6).join(',')}${mods.length > 6 ? '…' : ''}]  混入他人marker=${otherMarkers.length}  ${ok ? '✓' : '✗'}`);
}
console.log('  ' + (c3 ? '✓ PASS' : '✗ FAIL') + '：链路贯穿且无交叉污染');

console.log('\n=== 窗口内出现过的所有 traceId（含后台任务，供人工复核）===');
const allTid = [...new Set(rows.map((r) => r.traceId).filter(Boolean))];
console.log('  共 ' + allTid.length + ' 个；其中属于本次请求 = ' + allTid.filter((t) => requestIds.has(t)).length + '，其它链路 = ' + allTid.filter((t) => !requestIds.has(t)).length);
const noTid = rows.filter((r) => !r.traceId).length;
console.log('  窗口内无 traceId 的日志行 = ' + noTid + '（后台心跳/巡航等，属正常）');

const verdict = c1 && c2 && c3;
console.log('\n=== 总结论：' + (verdict ? 'PASS 并发 TraceID 未串线' : 'FAIL 检测到串线或链路断裂') + ' ===');
fs.writeFileSync(path.join(HERE, 't3-verdict.json'), JSON.stringify({ verdict, c1, c2, c3, violations, rowsInWindow: rows.length }, null, 2), 'utf8');
if (!verdict) process.exitCode = 1;
