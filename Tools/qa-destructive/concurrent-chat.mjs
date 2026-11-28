// QA 破坏性测试 · 测试三：不经过 QQ，直接向 /chat 同时发 5 个不同的并发请求。
// 每个请求埋一个唯一 marker（日志会记录用户输入原文），供事后判定 traceId 是否串线。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
const PORT = cfg.service.port;
const TOKEN = cfg.service.token;
const TIMEOUT = Number(process.env.QA_TIMEOUT || 150000);

const MARKERS = ['QA-ALPHA-8841', 'QA-BRAVO-8842', 'QA-CHARLIE-8843', 'QA-DELTA-8844', 'QA-ECHO-8845'];
const startedAt = new Date().toISOString();
console.log('[concurrent] 起始 ' + startedAt + '，5 个请求同时发出（Promise.all，无错峰）');

const jobs = MARKERS.map((marker, index) => (async () => {
  const t0 = Date.now();
  const text = `请只回复两个字：收到。校验标记 ${marker}。不要执行任何动作。`;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, text, who: 'master', channel: 'local' }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const j = await r.json();
    return {
      marker, index, httpStatus: r.status, traceId: j.traceId || null,
      elapsedMs: Date.now() - t0, text: String(j.text || '').slice(0, 100),
      error: j.error || null,
    };
  } catch (e) {
    return { marker, index, httpStatus: 0, traceId: null, elapsedMs: Date.now() - t0, error: String(e.message || e) };
  }
})());

const results = await Promise.all(jobs);
const endedAt = new Date().toISOString();
const report = { startedAt, endedAt, results };
fs.writeFileSync(path.join(HERE, 't3-results.json'), JSON.stringify(report, null, 2), 'utf8');

console.log('[concurrent] 结束 ' + endedAt);
for (const r of results) {
  console.log(`  ${r.marker.padEnd(18)} HTTP ${r.httpStatus}  traceId=${r.traceId}  ${r.elapsedMs}ms  text="${r.text || ''}"  err=${r.error || '-'}`);
}
const ids = results.map((r) => r.traceId).filter(Boolean);
console.log('[concurrent] 拿到 traceId 数 = ' + ids.length + '，去重后 = ' + new Set(ids).size);
console.log('[concurrent] 取证文件：Tools/qa-destructive/t3-results.json');
