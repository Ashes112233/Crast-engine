// QA 破坏性测试 · 测试二：验证残留锁的两种结局
//   mode=recover     → 对「持锁进程已死」的残留锁，系统应自动接管，绝不挂死
//   mode=seed-live   → 植入一个「持锁进程仍活着」的锁，验证 5 秒后抛 LOCK_TIMEOUT 拦截报错
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../../engine/flock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TARGET = path.join(ROOT, 'Memory', 'index.json');
const LOCK = TARGET + '.lock';
const mode = String(process.argv[2] || 'recover');

if (mode === 'seed-live') {
  const livePid = Number(process.argv[3]);
  fs.writeFileSync(LOCK, JSON.stringify({ pid: livePid, at: Date.now() }) + '\n', 'utf8');
  console.log('[lock-recover] 已植入「活进程持锁」死锁：' + fs.readFileSync(LOCK, 'utf8').trim());
  process.exit(0);
}
if (mode === 'clean') {
  fs.rmSync(LOCK, { force: true });
  console.log('[lock-recover] 已手工清除 ' + LOCK);
  process.exit(0);
}

const before = fs.existsSync(LOCK) ? fs.readFileSync(LOCK, 'utf8').trim() : '(不存在)';
console.log('[lock-recover] 接管前锁内容 = ' + before);
const t0 = Date.now();
let verdict;
try {
  await withFileLock(TARGET, async () => {
    console.log('[lock-recover] 已进入临界区，耗时 ' + (Date.now() - t0) + 'ms');
    await new Promise((r) => setTimeout(r, 200));
  });
  verdict = 'ACQUIRED（陈旧锁被自动接管，未挂死）';
} catch (e) {
  verdict = (e.code || 'ERROR') + '：' + e.message + '（拦截报错，未挂死）';
}
console.log('[lock-recover] 结果 = ' + verdict);
console.log('[lock-recover] 总耗时 = ' + (Date.now() - t0) + 'ms');
console.log('[lock-recover] 结束后锁文件是否残留 = ' + fs.existsSync(LOCK));
