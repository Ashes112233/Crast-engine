// storage/filelock-sync.mjs —— 同步版跨进程文件锁（阶段1 · JSONL 分片/写入保护）。
//
// 【为什么不直接用 flock.mjs】
//   flock.mjs 的 withFileLock 是 async（内部 await setTimeout 重试），服务于
//   consolidate / 熵压缩这类重量级整文件重写。而 memory-store.mjs 的 append /
//   rewrite 是**同步**函数，上层 memory.mjs 同步调它们——不能把同步链改成 async，
//   否则要动几十处调用点、破坏兼容。所以这里提供一把同步语义的轻量锁给 JSONL
//   写入路径用，判活逻辑直接复用 flock.mjs 已验证的 isPidAlive（不重复造轮子）。
//
// 【锁语义（与 flock.mjs 一致）】
//   · <目标文件>.lock，O_EXCL 创建（fs.openSync flag 'wx'），写入 pid / at / owner。
//   · 活 pid 持锁 → 绝不接管，忙等到 waitMaxMs 抛 LOCK_TIMEOUT（不挂死心跳）。
//   · 仅当确认 pid 已死（ESRCH），或锁文件无有效 pid 且足够旧，才强制接管。
//   · fn 抛异常也释放锁（finally）；锁不可重入（重入 = 编码错误，抛错）。
//   · 同步忙等用 Atomics.wait，避免 async；持锁时间应极短（一次 append/rewrite）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { isPidAlive } from '../flock.mjs';

// 转出给同为存储子层的兄弟模块复用（interface.mjs 的自检 / 后端死锁判活）。
export { isPidAlive };

const DEFAULT_WAIT_MS = 2000;      // 同步锁不等太久：写入路径要快，超时让上层决定降级
const STALE_WITHOUT_PID_MS = 30_000; // 无有效 pid 的锁文件，超过这个年龄才允许接管
const RETRY_TICK_MS = 8;

const OWNER_TAG = `${os.hostname()}:${process.pid}`;
/** 同一进程内正在持有的锁路径；同步锁不可重入，重入直接抛错而不是放行死锁。 */
const held = new Set();

function payload() {
  return JSON.stringify({ pid: process.pid, at: Date.now(), owner: OWNER_TAG }) + '\n';
}

function readInfo(lockPath) {
  let info = {};
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(lockPath).mtimeMs; } catch { /* 锁刚被删 */ }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) info = parsed;
  } catch { /* 半截写入 / 坏锁文件：按无 pid 处理 */ }
  return { info, mtimeMs };
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { /* 某些运行时禁用 Atomics.wait：退化为不做等待，靠重试自旋 */ }
}

/** 尝试创建锁文件；返回 true 表示拿到。O_EXCL 保证同一时刻只有一个创建者成功。 */
function tryAcquire(lockPath) {
  try {
    fs.writeFileSync(lockPath, payload(), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const { info, mtimeMs } = readInfo(lockPath);
    const alive = isPidAlive(info.pid);   // true=活着/存疑；false=确认已死；null=无有效 pid
    if (alive === false) {
      // 确认死进程残留 → 唯一允许强制接管的路径
      try {
        fs.rmSync(lockPath, { force: true });
        fs.writeFileSync(lockPath, payload(), { flag: 'wx' });
        return true;
      } catch { return false; }           // 刚好被别人抢先创建，下一轮重试
    }
    if (alive === null && mtimeMs > 0 && Date.now() - mtimeMs > STALE_WITHOUT_PID_MS) {
      // 无 pid 且很旧 → 兜底接管（和 flock.mjs 同款保守策略）
      try {
        fs.rmSync(lockPath, { force: true });
        fs.writeFileSync(lockPath, payload(), { flag: 'wx' });
        return true;
      } catch { return false; }
    }
    return false;                          // 活锁：继续等，绝不误删
  }
}

/**
 * 同步跨进程文件锁：拿到锁 → 执行 fn → 释放。拿不到在 waitMaxMs 内忙等，超时抛错。
 * @param {string} absPath 目标文件绝对路径（锁文件是 <absPath>.lock）
 * @param {() => any} fn   同步临界区
 * @param {{waitMaxMs?:number}} [opts]
 * @returns {fn 的返回值}
 */
export function withFileLockSync(absPath, fn, opts = {}) {
  const target = String(absPath);
  const lockPath = target + '.lock';
  if (held.has(lockPath)) {
    const err = new Error(`文件锁不可重入：${path.basename(lockPath)}（同步锁内再次加锁？）`);
    err.code = 'LOCK_REENTRANT';
    throw err;
  }
  const waitMaxMs = Number(opts?.waitMaxMs) > 0 ? Number(opts.waitMaxMs) : DEFAULT_WAIT_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const t0 = Date.now();
  while (!tryAcquire(lockPath)) {
    if (Date.now() - t0 > waitMaxMs) {
      const { info } = readInfo(lockPath);
      const err = new Error(
        `同步文件锁等待超时（${path.basename(lockPath)} 被 pid=${info.pid ?? '?'} 持有；`
        + `持锁进程仍存活或无法确认，拒绝强制接管）`,
      );
      err.code = 'LOCK_TIMEOUT';
      err.lockOwnerPid = info.pid ?? null;
      throw err;
    }
    sleepSync(RETRY_TICK_MS);
  }
  held.add(lockPath);
  try {
    return fn();
  } finally {
    held.delete(lockPath);
    try { fs.rmSync(lockPath, { force: true }); } catch { /* 解锁失败留待启动巡检 */ }
  }
}

// ---------------- 离线自检（文件锁互斥 / 死锁接管） ----------------
export async function unitTests() {
  const results = [];
  const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-fslock-'));

  // 1) 同步锁基本互斥：连续两段临界区，计数不丢
  {
    const target = path.join(dir, 'counter.jsonl');
    let n = 0;
    for (let i = 0; i < 20; i++) {
      withFileLockSync(target, () => { const cur = n; sleepSync(1); n = cur + 1; });
    }
    check('同步文件锁：20 次原子递增无丢更新', n === 20, `n=${n}`);
  }
  // 2) fn 抛错也释放锁
  {
    const target = path.join(dir, 'throw.jsonl');
    let threw = false;
    try { withFileLockSync(target, () => { throw new Error('x'); }); } catch { threw = true; }
    const secondRan = (() => { let ran = false; withFileLockSync(target, () => { ran = true; }); return ran; })();
    check('同步文件锁：fn 抛错后锁正确释放', threw && secondRan && !fs.existsSync(target + '.lock'));
  }
  // 3) 不可重入
  {
    const target = path.join(dir, 'reentrant.jsonl');
    let code = '';
    try {
      withFileLockSync(target, () => withFileLockSync(target, () => {}));
    } catch (e) { code = e.code || ''; }
    check('同步文件锁：同一把锁重入抛 LOCK_REENTRANT', code === 'LOCK_REENTRANT', `code=${code}`);
  }
  // 4) 活 pid 持锁 → 不接管，超时抛 LOCK_TIMEOUT
  {
    const target = path.join(dir, 'live.jsonl');
    const lock = target + '.lock';
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8');
    let code = '', entered = false;
    try { withFileLockSync(target, () => { entered = true; }, { waitMaxMs: 120 }); }
    catch (e) { code = e.code || 'ERROR'; }
    check('同步文件锁：活 pid 持锁 → 不接管，抛 LOCK_TIMEOUT',
      code === 'LOCK_TIMEOUT' && !entered, `code=${code} entered=${entered}`);
    try { fs.rmSync(lock, { force: true }); } catch { }
  }
  // 5) 确认已死的 pid 残留锁 → 接管
  {
    const { spawn } = await import('node:child_process');
    const deadPid = await new Promise((resolve) => {
      const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20)'], { stdio: 'ignore' });
      const pid = c.pid;
      c.on('exit', () => setTimeout(() => resolve(pid), 60));
    });
    const target = path.join(dir, 'dead.jsonl');
    const lock = target + '.lock';
    fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, at: Date.now() - 600_000 }) + '\n', 'utf8');
    let entered = false;
    withFileLockSync(target, () => { entered = true; }, { waitMaxMs: 800 });
    check('同步文件锁：确认 pid 已死的残留锁 → 被接管', entered === true);
    try { fs.rmSync(lock, { force: true }); } catch { }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  return results;
}

const IS_ENTRY = (() => {
  try {
    const e = globalThis.process?.argv?.[1];
    return !!e && path.resolve(e) === path.resolve(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (IS_ENTRY) {
  unitTests().then((r) => {
    let p = 0, f = 0;
    for (const t of r) { if (t.ok) { p++; console.log(`  ✓ ${t.name}`); } else { f++; console.error(`  ✗ ${t.name} — ${t.detail}`); } }
    console.log(`filelock-sync 单测：通过 ${p}，失败 ${f}`);
    if (f) process.exit(1);
  });
}
