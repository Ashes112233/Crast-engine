// flock.mjs —— 并发防御：进程内 Promise 互斥锁 + 跨进程文件锁。
//
// 工业级重构（2026-11-09）任务五的落点之一。
//
// 为什么需要它：JSONL 记忆文件的典型损坏场景不是「写一半断电」（那是原子写的职责），
// 而是 **读-改-写竞态**：两个异步周期（如整理循环 + 撤回操作）各自
//   读整份文件 → 改 → 整份写回。同步代码在单线程里天然不交错，
// 但任何夹着 await 的读改写（学习循环、人格漂移、遗忘钩子都是几十秒级 LLM 调用）
// 都可能在对方读档之后写回陈旧快照，把对方刚写的行悄悄冲掉。
//
// 两层锁：
//   1) withLock(key, fn)          进程内按 key 串行（一条 Promise 链，FIFO）。
//      key 通常用文件相对路径或逻辑资源名（'Memory/episodic.jsonl'）。
//   2) withFileLock(absPath, fn)  进程内锁 + 跨进程锁文件（<path>.lock，O_EXCL 创建，
//      写入 pid / at / owner；**只有确认持锁 pid 已死才允许接管**）。
//      供 consolidate / 熵压缩 / 记忆清空这类**整文件重写**的重量级操作用——
//      CLI 与常驻服务同时跑是常态，进程内锁管不了别的进程。
//
// 【P1 修复 2026-11-09 · 死锁误判】
//   旧实现：`Date.now() - mtime > 30_000 || pid 死了` → 接管。
//   这个「或」是致命的：记忆整理是一次几十秒级的 LLM 调用，持锁进程明明活着，
//   只要超过 30 秒，另一个进程就会把锁当死锁删掉并抢进去 —— 两个进程同时整文件
//   重写 Memory/index.json，后写回的陈旧快照会直接冲掉对方刚写的记忆（数据损坏）。
//   现在：mtime **不再是接管判据**。持锁 pid 还活着 → 无论 31 秒还是 30 分钟，
//   一律不接管，等满 WAIT_MAX_MS 抛 LOCK_TIMEOUT，让对方自己结束。
//   只有 `process.kill(pid, 0)` 明确抛 ESRCH（确认进程不存在）才允许强制接管。
//
// 死锁防御：锁不可重入（重入 = 编码错误，直接抛错而不是放行死锁）；
//           fn 抛异常也会释放锁（finally）；跨进程锁文件最多等 5 秒，拿不到就放弃并报错，
//           绝不无限等待挂死心跳。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// ---------------- 进程内互斥锁（key → Promise 链） ----------------
const chains = new Map();
export function lockStats() { return { keys: chains.size }; }

/**
 * 进程内互斥：同一 key 的所有调用严格串行（FIFO）。
 * @param {string} key    锁名（推荐：文件相对路径）
 * @param {() => Promise|any} fn 异步作业
 * @returns {Promise<fn 的返回值>}
 */
export function withLock(key, fn) {
  const k = String(key || 'default');
  const prev = chains.get(k) || Promise.resolve();
  const next = prev.then(() => fn(), (e) => { throw e; });
  // fn 抛错也把链尾复位成「已结束」，后面的排队的还能继续跑
  const settled = next.catch(() => {});
  chains.set(k, settled);
  settled.then(() => { if (chains.get(k) === settled) chains.delete(k); });
  return next;
}

// ---------------- 跨进程文件锁 ----------------
const WAIT_MAX_MS = 5000;
/** 兜底阈值：只在「锁文件里没有有效 pid」时才看 mtime。有活 pid 的锁永不受它影响。 */
const UNREADABLE_STALE_MS = 30_000;

/**
 * 持锁进程是否真的存活 —— 用 process.kill(pid, 0) 探测，不发任何信号。
 * Windows / Linux 实测：活进程返回成功；不存在的进程抛 ESRCH。
 *
 *   true  = 活着（含 EPERM 等「存在但探不准」的情况，一律保守当活，绝不接管）
 *   false = 确认已死（ESRCH）—— **唯一允许强制接管的判据**
 *   null  = pid 缺失 / 非法 / 锁文件被写坏，无法判定
 *
 * @returns {boolean|null}
 */
export function isPidAlive(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return null;
  try {
    process.kill(p, 0);
    return true;
  } catch (e) {
    if (e && e.code === 'ESRCH') return false;
    // EPERM（进程存在但没权限）、EINVAL、平台差异 …… 全部按「还活着」处理：
    // 宁可让调用方等超时报错，也绝不误删一把正在保护数据的活锁。
    return true;
  }
}
const pidAlive = isPidAlive;

/** 读取锁文件里的 pid / at，以及文件 mtime（诊断与「无 pid」兜底用）。
 *  读不出来不抛错 —— 半截写入、被别的进程删掉都是并发下的正常瞬态。 */
function readLockInfo(lockPath) {
  let info = {};
  let mtimeMs = 0;
  let ageMs = null;
  try { mtimeMs = Number(fs.statSync(lockPath).mtimeMs) || 0; } catch { /* 锁刚被删 */ }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) info = parsed;
  } catch { /* 坏锁文件：info 保持空对象 */ }
  const at = Number(info.at);
  if (Number.isFinite(at) && at > 0) ageMs = Math.max(0, Date.now() - at);
  else if (mtimeMs > 0) ageMs = Math.max(0, Date.now() - mtimeMs);
  return { info, mtimeMs, ageMs };
}

const OWNER_TAG = `${os.hostname()}:${process.pid}`;
function lockPayload() {
  return JSON.stringify({ pid: process.pid, at: Date.now(), owner: OWNER_TAG }) + '\n';
}

/** 强制接管（只在确认 pid 已死、或锁文件无有效 pid 且足够旧时调用） */
function takeover(lockPath, payload) {
  try {
    fs.rmSync(lockPath, { force: true });
    fs.writeFileSync(lockPath, payload, { flag: 'wx' });
    return true;
  } catch { return false; }        // 刚好被别人抢先创建，下一轮重试
}

function acquireLockFile(lockPath) {
  const payload = lockPayload();
  try {
    fs.writeFileSync(lockPath, payload, { flag: 'wx' });   // O_EXCL：已存在就抛 EEXIST
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;

    // 已有锁文件：先读 pid / at，再判进程存活 —— 顺序不能反。
    const { info, mtimeMs } = readLockInfo(lockPath);
    const alive = pidAlive(info.pid);

    if (alive === true) {
      // 持锁进程还活着：无论锁龄 31 秒还是 30 分钟，绝不接管。
      // 返回 false → withFileLock 继续等，等满 WAIT_MAX_MS 抛 LOCK_TIMEOUT。
      return false;
    }
    if (alive === false) {
      // 确认 pid 不存在 → 真正的死锁残留，唯一允许的强制接管路径。
      return takeover(lockPath, payload);
    }
    // alive === null：锁文件里没有有效 pid（旧格式 / 写了一半 / 被改坏）。
    // 这时才用 mtime 兜底，且必须超过 UNREADABLE_STALE_MS。
    if (mtimeMs > 0 && Date.now() - mtimeMs > UNREADABLE_STALE_MS) {
      return takeover(lockPath, payload);
    }
    return false;
  }
}

/**
 * 跨进程文件锁：拿不到就等（每 100ms 重试，最多 5 秒），超时抛错绝不挂死。
 * @param {string} absPath 要保护的**目标文件**绝对路径（锁文件是它旁边的 <file>.lock）
 * @param {() => Promise|any} fn
 * @param {{waitMaxMs?:number}} [opts] 仅回归测试用来缩短等待；生产默认 WAIT_MAX_MS
 */
export async function withFileLock(absPath, fn, opts = {}) {
  const target = String(absPath);
  const lockPath = target + '.lock';
  const waitMaxMs = Number(opts?.waitMaxMs) > 0 ? Number(opts.waitMaxMs) : WAIT_MAX_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let got = false;
  const t0 = Date.now();
  while (!(got = acquireLockFile(lockPath))) {
    if (Date.now() - t0 > waitMaxMs) {
      const { info, ageMs } = readLockInfo(lockPath);
      const err = new Error(
        `文件锁等待超时（${path.basename(lockPath)} 被 pid=${info.pid ?? '?'} 持有 ${ageMs ?? '?'}ms；`
        + `持锁进程仍存活或无法确认，拒绝强制接管）`,
      );
      err.code = 'LOCK_TIMEOUT';
      err.lockOwnerPid = info.pid ?? null;
      err.lockAgeMs = ageMs;
      throw err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    // 进程内也串行（同一进程里两层都过，双保险）
    return await withLock(`file:${target}`, fn);
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* 解锁失败留待启动巡检 / 惰性回收 */ }
  }
}

/**
 * 【P1 修复 · 任务三】启动阶段主动清理陈旧锁。
 * 扫描 dir 下所有 *.lock：确认 pid 已死 → 删除；pid 还活着 → **警告并保留**。
 * 绝不误删正在写入的锁；锁文件无有效 pid 时只在足够旧的情况下才动。
 * @param {string} dir 目录绝对路径（生产传 path.join(ROOT, 'Memory')）
 * @returns {{scanned:number, removed:Array, kept:Array}}
 */
export function sweepStaleLocks(dir) {
  const out = { scanned: 0, removed: [], kept: [] };
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /\.lock$/i.test(n)); } catch { return out; }
  for (const name of names) {
    const full = path.join(dir, name);
    out.scanned++;
    const { info, mtimeMs, ageMs } = readLockInfo(full);
    const alive = pidAlive(info.pid);
    if (alive === false) {
      try {
        fs.rmSync(full, { force: true });
        out.removed.push({ name, pid: info.pid ?? null, ageMs, reason: 'pid-dead' });
      } catch { /* 删不掉就留着，下次取锁时惰性接管 */ }
    } else if (alive === true) {
      out.kept.push({ name, pid: info.pid, ageMs, reason: 'pid-alive' });
    } else if (mtimeMs > 0 && Date.now() - mtimeMs > UNREADABLE_STALE_MS) {
      try {
        fs.rmSync(full, { force: true });
        out.removed.push({ name, pid: null, ageMs, reason: 'unreadable-stale' });
      } catch { /* ignore */ }
    } else {
      // 刚创建、还没写完 pid 的锁：很可能是别的进程正在持锁，一律保留
      out.kept.push({ name, pid: null, ageMs, reason: 'unreadable-fresh' });
    }
  }
  return out;
}

// ---------------- 离线自检 ----------------
export async function unitTests() {
  const results = [];
  const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });

  // 1) 进程内锁：串行化并发读改写（经典 lost-update 场景）
  {
    let v = 0;
    const bump = (id) => withLock('test-counter', async () => {
      const cur = v;                       // 读
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 10));  // 模拟异步间隙
      v = cur + 1;                          // 写
      return id;
    });
    await Promise.all([bump(1), bump(2), bump(3), bump(4), bump(5)]);
    check('进程内锁：5 个并发读改写全部落账（无丢更新）', v === 5, `v=${v}`);
  }
  // 2) FIFO 顺序
  {
    const order = [];
    await Promise.all([
      withLock('test-order', async () => { await new Promise((r) => setTimeout(r, 20)); order.push('a'); }),
      withLock('test-order', async () => { order.push('b'); }),
    ]);
    check('进程内锁：FIFO（先注册先执行）', order.join('') === 'ab', order.join(''));
  }
  // 3) 异常释放锁：后续还能继续
  {
    let ran = false;
    try { await withLock('test-err', async () => { throw new Error('x'); }); } catch { /* ignore */ }
    await withLock('test-err', async () => { ran = true; });
    check('进程内锁：fn 抛错后锁正确释放', ran === true);
  }
  // 4) 跨进程锁：并发拿同一目标文件，只有一个进临界区
  {
    const tmp = path.join(os.tmpdir(), `soul-flock-test-${Date.now()}.jsonl`);
    let inFlight = 0;
    let maxInFlight = 0;
    const job = async () => withFileLock(tmp, async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
      return true;
    });
    await Promise.all([job(), job(), job()]);
    try { fs.rmSync(tmp, { force: true }); } catch { }
    try { fs.rmSync(tmp + '.lock', { force: true }); } catch { }
    check('跨进程锁：同文件并发互斥（maxInFlight=1）', maxInFlight === 1, `max=${maxInFlight}`);
  }

  // 取一个「确认已死」的真实 pid，供下面两个用例复用（比硬编码 999999 更严谨）
  const { spawn } = await import('node:child_process');
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20)'], { stdio: 'ignore' });
    const pid = child.pid;
    child.on('exit', () => setTimeout(() => resolve(pid), 60));
  });

  // 5) 【P1】活进程持锁 + 锁龄 40 分钟（mtime 也做旧）→ 绝不接管
  {
    const tmp = path.join(os.tmpdir(), `soul-flock-live-${Date.now()}.jsonl`);
    const lock = tmp + '.lock';
    const before = JSON.stringify({ pid: process.pid, at: Date.now() - 40 * 60_000 }) + '\n';
    fs.writeFileSync(lock, before, 'utf8');
    const oldSec = (Date.now() - 40 * 60_000) / 1000;
    fs.utimesSync(lock, oldSec, oldSec);
    let code = '', entered = false;
    const t0 = Date.now();
    try {
      await withFileLock(tmp, async () => { entered = true; }, { waitMaxMs: 400 });
    } catch (e) { code = e.code || 'ERROR'; }
    const untouched = fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === before;
    check('【P1】活进程持锁 40 分钟 → 不接管，抛 LOCK_TIMEOUT 且锁文件原样保留',
      code === 'LOCK_TIMEOUT' && !entered && untouched,
      `code=${code} entered=${entered} untouched=${untouched} elapsed=${Date.now() - t0}ms`);
    try { fs.rmSync(lock, { force: true }); } catch { }
  }
  // 6) 【P1】确认 pid 已死的残留锁 → 迅速接管，不挂死
  {
    const tmp = path.join(os.tmpdir(), `soul-flock-dead-${Date.now()}.jsonl`);
    const lock = tmp + '.lock';
    fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, at: Date.now() - 600_000 }) + '\n', 'utf8');
    let entered = false, code = '';
    try {
      await withFileLock(tmp, async () => { entered = true; }, { waitMaxMs: 1500 });
    } catch (e) { code = e.code || 'ERROR'; }
    check('【P1】确认 pid 已死的残留锁 → 被接管清理，不挂死',
      entered === true && !fs.existsSync(lock), `entered=${entered} code=${code} lockLeft=${fs.existsSync(lock)}`);
    try { fs.rmSync(lock, { force: true }); } catch { }
  }
  // 7) 【P1】启动巡检：死 pid 删、活 pid 留
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-flock-sweep-'));
    fs.writeFileSync(path.join(dir, 'dead.lock'), JSON.stringify({ pid: deadPid, at: Date.now() }) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'live.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8');
    const r = sweepStaleLocks(dir);
    check('【P1】启动巡检只删死 pid 的锁、保留活 pid 的锁',
      r.scanned === 2 && r.removed.length === 1 && r.kept.length === 1
      && fs.existsSync(path.join(dir, 'live.lock')) && !fs.existsSync(path.join(dir, 'dead.lock')),
      JSON.stringify(r));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  }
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
    console.log(`flock 单测：通过 ${p}，失败 ${f}`);
    if (f) process.exit(1);
  });
}
