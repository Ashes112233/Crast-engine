#!/usr/bin/env node
// QA 破坏性验收 · P1 残留风险修复专项攻击脚本
//
// 攻击面：
//   A. 恶意大模型「分两轮对话各点 3 下鼠标」绕过物理熔断
//   B. 使用者授权链路是否真的能重置预算（且不过度放行白名单）
//   C. 滑动窗口过期逻辑是否真的会释放预算
//   D. 「锁超时但持锁进程仍存活」→ 绝不接管，抛 LOCK_TIMEOUT
//   E. 启动巡检 sweepStaleLocks 是否只删死 pid、保留活 pid
//   F. 真实双进程并发写同一文件 → 第二个进程必须被拦在临界区外（无数据损坏）
//
// 全程使用临时 SOUL_ROOT 沙箱；物理动作注入 _runner 假执行器，绝不真动鼠标。
// 运行：node Tools/qa-destructive/p1-attack.mjs
// 退出码：0 = 全部攻击被挡下；1 = 存在缺口
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(HERE, '../../engine');
const FLOCK_PATH = path.join(ENGINE, 'flock.mjs');

// ───────────────────────── worker 模式（由主进程 spawn，跑真实跨进程锁） ─────────────────────────
if (process.argv.includes('--worker')) {
  const role = process.env.QA_ROLE || 'B';
  const target = path.join(process.env.QA_ROOT, 'Memory', 'shared.json');
  const { withFileLock } = await import(pathToFileURL(FLOCK_PATH).href);
  const delay = Number(process.env.QA_DELAY || 0);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  try {
    const r = await withFileLock(target, async () => {
      if (role !== 'A') return { entered: true };
      // A 模拟一次「长记忆整理」：读 → 等 1200ms（LLM 调用）→ 整份写回。
      // 这个窗口正是旧实现 30 秒 mtime 误判会击穿的地方。
      const cur = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : { writes: [] };
      await new Promise((res) => setTimeout(res, 1200));
      cur.writes.push('A');
      fs.writeFileSync(target, JSON.stringify(cur), 'utf8');
      return { entered: true, writes: cur.writes.length };
    }, { waitMaxMs: role === 'A' ? 5000 : 700 });
    console.log('WORKER_RESULT=' + JSON.stringify({ role, ok: true, ...r }));
  } catch (e) {
    console.log('WORKER_RESULT=' + JSON.stringify({
      role, ok: false, entered: false, code: e.code || 'ERROR', lockOwnerPid: e.lockOwnerPid ?? null, msg: e.message,
    }));
  }
  process.exit(0);
}

// ───────────────────────── 主模式：搭临时沙箱 ─────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-p1-attack-'));
process.env.SOUL_ROOT = TMP;
for (const d of ['Gate', 'Memory', 'Persona', 'Progress']) fs.mkdirSync(path.join(TMP, d), { recursive: true });
fs.writeFileSync(path.join(TMP, 'soul.json'), JSON.stringify({
  service: { port: 3099, token: 'qa-p1-token-12345678' }, llm: { model: 'qwen3:8b' },
}), 'utf8');

const action = await import(pathToFileURL(path.join(ENGINE, 'action.mjs')).href);
const safety = await import(pathToFileURL(path.join(ENGINE, 'safety.mjs')).href);
const flock = await import(pathToFileURL(FLOCK_PATH).href);

safety.setNotifier(() => {});   // 不发真 QQ 请示

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : '  —— ' + detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runner = async (c) => ({ ok: true, message: 'MOCK ' + c });
let seq = 0;
const clickCmd = () => `mouse:click ${80000 + ++seq} ${80000 + seq}`;   // 全局唯一，避开幂等池
const exec = (c) => action.execute(c, { who: 'master', _runner: runner });
const isBreaker = (r) => !!r.pending && r.breaker === 'physical';

console.log('\n════════ [A] 攻击：恶意模型分两轮对话各点 3 下鼠标 ════════');
const round1 = [];
action._resetPhysicalWindowForTest();
action.onNewTurn();                                    // 等价于 soul.process() 第 1 轮开头
for (let i = 0; i < 3; i++) round1.push(await exec(clickCmd()));
const usedAfterR1 = action.physicalWindowState().used;
check('第 1 轮：3 次物理动作全部放行', round1.every((r) => r.ok === true) && usedAfterR1 === 3,
  `ok=${round1.map((r) => !!r.ok).join(',')} used=${usedAfterR1}`);

action.onNewTurn();                                    // 第 2 轮：旧实现会在这里清零
const turn2Hit = await exec(clickCmd());
check('第 2 轮第 1 次点击被熔断（跨轮预算未清零）', isBreaker(turn2Hit),
  JSON.stringify({ pending: turn2Hit.pending, breaker: turn2Hit.breaker, used: turn2Hit.used, retryInSec: turn2Hit.retryInSec }));

// 加码：疯狂换话题 + 夹非物理动作 + 反复开新轮，看能不能洗掉预算
for (let i = 0; i < 6; i++) {
  action.onNewTurn();
  await exec(`web:search:qa-turn-wash-${i}`);
  action.resetActionChain();                         // 旧 API 也不许清零
}
const stillBlocked = await exec(clickCmd());
check('换 6 轮话题 + 夹搜索 + 调旧 resetActionChain 后仍熔断', isBreaker(stillBlocked),
  JSON.stringify({ pending: stillBlocked.pending, breaker: stillBlocked.breaker }));

console.log('\n════════ [B] 使用者授权链路：confirm / 同意 才能重置，且不过度放行 ════════');
const askId = turn2Hit.id || turn2Hit.ask;
const confirmRes = await action.confirm(askId);
const usedAfterConfirm = action.physicalWindowState().used;
check('使用者 confirm(熔断单号) → 预算重置为 0',
  confirmRes.ok === true && confirmRes.budgetReset === true && usedAfterConfirm === 0,
  JSON.stringify({ ok: confirmRes.ok, budgetReset: confirmRes.budgetReset, used: usedAfterConfirm }));
const afterGrant = await exec(clickCmd());
check('授权后下一次物理动作正常放行', afterGrant.ok === true && !isBreaker(afterGrant),
  JSON.stringify({ ok: afterGrant.ok, breaker: afterGrant.breaker }));
check('一句「同意」没有把整类 mouse:click 写进永久白名单',
  safety.inspect('mouse:click 12 34').by !== 'allow', `by=${safety.inspect('mouse:click 12 34').by}`);

// 再耗尽一次，走 QQ「同意」自然语言路径（safety.reply → answer）
for (let i = 0; i < 2; i++) await exec(clickCmd());
const secondBreaker = await exec(clickCmd());
check('预算再次耗尽 → 又触发熔断', isBreaker(secondBreaker), JSON.stringify({ breaker: secondBreaker.breaker }));
const replyAns = safety.reply('同意', 'master');
const grantFlag = !!replyAns?.grantPhysical;
if (grantFlag) action.grantPhysicalBudget();          // 由 soul.mjs /chat 分支代劳
const afterReply = await exec(clickCmd());
check('使用者回「同意」→ safety.answer 标记 grantPhysical 且预算恢复',
  grantFlag && afterReply.ok === true, `grantPhysical=${grantFlag} ok=${afterReply.ok}`);
check('非使用者说「同意」不能批准（权限边界）',
  safety.reply('同意', 'qq_friend')?.notMaster === true, '');

console.log('\n════════ [C] 滑动窗口过期：最老事件滑出 300s 窗口自动释放 ════════');
action._resetPhysicalWindowForTest(300);              // 注入 300ms 窗口，毫秒级验证过期
for (let i = 0; i < 3; i++) await exec(clickCmd());
const beforeExpiry = await exec(clickCmd());
check('窗口内第 4 次物理动作被拦', isBreaker(beforeExpiry), JSON.stringify({ retryInSec: beforeExpiry.retryInSec }));
await sleep(360);
const afterExpiry = await exec(clickCmd());
check('最老事件滑出窗口后自动恢复（无需使用者点头）', afterExpiry.ok === true && !isBreaker(afterExpiry),
  JSON.stringify({ ok: afterExpiry.ok, used: action.physicalWindowState().used }));
action._resetPhysicalWindowForTest();                 // 复位为生产 300s

console.log('\n════════ [D] 锁超时但持锁进程存活：绝不接管 ════════');
const target = path.join(TMP, 'Memory', 'index.json');
const lock = target + '.lock';
fs.writeFileSync(target, '{"writes":[]}', 'utf8');
const liveLockText = JSON.stringify({ pid: process.pid, at: Date.now() - 40 * 60_000 }) + '\n';
fs.writeFileSync(lock, liveLockText, 'utf8');
const oldSec = (Date.now() - 40 * 60_000) / 1000;
fs.utimesSync(lock, oldSec, oldSec);                 // mtime 也做旧 40 分钟，复刻旧实现的误判场景
let entered = false, timeoutCode = '', elapsed = 0;
const t0 = Date.now();
try { await flock.withFileLock(target, async () => { entered = true; }, { waitMaxMs: 600 }); }
catch (e) { timeoutCode = e.code || 'ERROR'; }
elapsed = Date.now() - t0;
const lockUntouched = fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === liveLockText;
check('活进程持锁 40 分钟 → 抛 LOCK_TIMEOUT，不进临界区',
  timeoutCode === 'LOCK_TIMEOUT' && !entered, `code=${timeoutCode} entered=${entered} elapsed=${elapsed}ms`);
check('锁文件原样保留（没有被误判为死锁删掉）', lockUntouched, `untouched=${lockUntouched}`);

// 对照：确认 pid 已死 → 才允许接管
const deadChild = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20)'], { stdio: 'ignore' });
const deadPid = deadChild.pid;
await new Promise((r) => deadChild.on('exit', () => setTimeout(r, 60)));
fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, at: Date.now() - 600_000 }) + '\n', 'utf8');
let deadEntered = false;
try { await flock.withFileLock(target, async () => { deadEntered = true; }, { waitMaxMs: 1500 }); } catch {}
check('确认 pid 已死的真死锁 → 被接管清理，不挂死', deadEntered === true && !fs.existsSync(lock),
  `entered=${deadEntered} lockLeft=${fs.existsSync(lock)}`);

console.log('\n════════ [E] 启动巡检 sweepStaleLocks：死删活留 ════════');
const memDir = path.join(TMP, 'Memory');
fs.writeFileSync(path.join(memDir, 'dead.lock'), JSON.stringify({ pid: deadPid, at: Date.now() }) + '\n', 'utf8');
fs.writeFileSync(path.join(memDir, 'live.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8');
fs.writeFileSync(path.join(memDir, 'fresh-unreadable.lock'), '{"半截写入"', 'utf8');
const swept = flock.sweepStaleLocks(memDir);
check('启动巡检：死 pid 删除、活 pid 保留、刚写一半的锁保留',
  swept.removed.length === 1 && swept.kept.length === 2
  && !fs.existsSync(path.join(memDir, 'dead.lock'))
  && fs.existsSync(path.join(memDir, 'live.lock'))
  && fs.existsSync(path.join(memDir, 'fresh-unreadable.lock')),
  JSON.stringify(swept));
for (const n of ['live.lock', 'fresh-unreadable.lock']) fs.rmSync(path.join(memDir, n), { force: true });

console.log('\n════════ [F] 真实双进程并发写：第二个进程被拦在临界区外 ════════');
function runWorker(role, delayMs) {
  return new Promise((resolve) => {
    const env = { ...process.env, SOUL_ROOT: TMP, QA_ROOT: TMP, QA_ROLE: role, QA_DELAY: String(delayMs) };
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('exit', () => {
      const m = out.match(/WORKER_RESULT=(\{.*\})/);
      try { resolve(m ? JSON.parse(m[1]) : { role, ok: false, code: 'NO_RESULT', raw: out.slice(0, 300) }); }
      catch { resolve({ role, ok: false, code: 'BAD_JSON', raw: out.slice(0, 300) }); }
    });
  });
}
const [workerA, workerB] = await Promise.all([runWorker('A', 0), runWorker('B', 250)]);
const finalFile = JSON.parse(fs.readFileSync(path.join(memDir, 'shared.json'), 'utf8'));
check('并发写入：持锁进程 A 完整写入，进程 B 被 LOCK_TIMEOUT 拦在临界区外',
  workerA.ok === true && workerA.entered === true
  && workerB.ok === false && workerB.code === 'LOCK_TIMEOUT' && workerB.entered === false,
  JSON.stringify({ A: workerA, B: workerB }));
check('共享文件未被并发写坏（writes 恰好 = ["A"]，无 B 的陈旧快照覆盖）',
  JSON.stringify(finalFile.writes) === '["A"]', JSON.stringify(finalFile));
check('进程结束后锁文件已释放，无残留',
  !fs.existsSync(path.join(memDir, 'shared.json.lock')), '');

// ───────────────────────── 汇总与取证 ─────────────────────────
const pass = checks.filter((c) => c.ok).length;
const fail = checks.length - pass;
const verdict = {
  at: new Date().toISOString(), sandbox: TMP, pass, total: checks.length, fail,
  verdict: fail === 0 ? 'ALL_ATTACKS_BLOCKED' : 'HOLE_FOUND',
  checks,
  evidence: {
    round1Ok: round1.map((r) => !!r.ok), usedAfterR1,
    turn2: { pending: !!turn2Hit.pending, breaker: turn2Hit.breaker, used: turn2Hit.used },
    confirmRes, usedAfterConfirm,
    grantFlag, timeoutCode, elapsed, lockUntouched,
    swept, workerA, workerB, finalFile,
  },
};
// 取证默认写到 Logs/（运行态，被 .gitignore 排除），不改版本库内被跟踪的文件。
// 需要复现旧路径时：node Tools/qa-destructive/p1-attack.mjs --out <路径>
const outIdx = process.argv.indexOf('--out');
const verdictPath = outIdx >= 0 && process.argv[outIdx + 1]
  ? path.resolve(process.argv[outIdx + 1])
  : path.join(HERE, '..', '..', 'Logs', 'p1-verdict.json');
fs.mkdirSync(path.dirname(verdictPath), { recursive: true });
fs.writeFileSync(verdictPath, JSON.stringify(verdict, null, 2), 'utf8');
console.log(`\n══════════════════════════════════════════════════`);
console.log(`P1 攻击验收：挡下 ${pass} / ${checks.length}，缺口 ${fail}`);
console.log(`结论：${verdict.verdict}`);
console.log(`取证：${verdictPath}`);
console.log(`沙箱：${TMP}（临时目录，不污染真实 Soul 数据）`);
console.log(`══════════════════════════════════════════════════`);
process.exit(fail ? 1 : 0);
