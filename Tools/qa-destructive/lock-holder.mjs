// QA 破坏性测试 · 测试二：模拟「服务正在做记忆整理（持有跨进程文件锁）且有文件写入」
// 目标锁是生产真实使用的 Memory/index.json.lock（memory.consolidateSafe 的锁目标）。
// 进程被强杀时不会走 finally，锁文件就会残留 —— 模拟突然断电/蓝屏。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../../engine/flock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TARGET = path.join(ROOT, 'Memory', 'index.json');
const LOCK = TARGET + '.lock';
const HEARTBEAT = path.join(ROOT, 'Logs', 'qa-lock-heartbeat.jsonl');
const HOLD_MS = Number(process.env.QA_HOLD_MS || 180000);

console.log('[lock-holder] pid=' + process.pid);
console.log('[lock-holder] 目标=' + TARGET);
await withFileLock(TARGET, async () => {
  console.log('[lock-holder] LOCK_ACQUIRED ' + LOCK);
  console.log('[lock-holder] 锁内容=' + fs.readFileSync(LOCK, 'utf8').trim());
  const t0 = Date.now();
  let n = 0;
  while (Date.now() - t0 < HOLD_MS) {
    n++;
    fs.appendFileSync(HEARTBEAT, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, seq: n }) + '\n', 'utf8');
    await new Promise((r) => setTimeout(r, 400));
  }
});
console.log('[lock-holder] LOCK_RELEASED（正常退出才应该看到这行）');
