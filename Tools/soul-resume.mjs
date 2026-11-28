// soul-resume.mjs —— 游戏模式退出后的「自主恢复守护」（2026-11-06）
//
// 背景：power.shutdownOnGaming=true 时，cruise 检测到游戏态就直接 process.exit(0)。
// QQ 收发（engine/qqbot.mjs）跑在 Soul 进程内部，所以 Soul 一退 QQ 必然断联。
// 原来的恢复完全外包给「SoulEve」计划任务（每 5 分钟 → soul-boot.vbs → is-gaming 守卫）：
//   · 最坏要等 5 分钟，而且中间没有任何进程在等游戏结束；
//   · 守卫按 soul.json 的 power.gamingMemPercent（默认「全屏应用 + 内存≥80%」）判游戏，
//     游戏关掉后这个状态可能残留很久 → 一直不放行；
//   · 任务被禁用 / 电池策略 / 会话变化 / 守卫脚本报错时，压根不会被拉起。
// 现在：Soul 退出前先安置这个独立轻量守护，它自己盯游戏态，一结束立刻把 Soul 拉回来。
// 成功后即退出，不常驻；最长存活 1 小时，绝不变成新的后台负担。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as throttle from '../engine/throttle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'Gate');
const MARK = path.join(GATE, 'SOUL_GAMING_EXIT');   // cruise 退出前写，含时间戳
const LOCK = path.join(GATE, 'SOUL_RESUME.lock');   // 防止出现多个守护
const NOGAMING = path.join(GATE, 'NOGAMING');
const GAMING = path.join(GATE, 'GAMING');
const SOUL = path.join(ROOT, 'engine', 'soul.mjs');
const LOG = path.join(ROOT, 'Logs', 'soul-resume.log');

const CHECK_MS = 8000;                 // 8 秒看一次，连续 2 次非游戏才拉（≈16 秒）
const NEED_CALM = 2;
const FORCE_AFTER_MS = 15 * 60 * 1000; // 游戏态判不准时的兜底：最多挡 15 分钟
const MAX_LIFE_MS = 60 * 60 * 1000;    // 守护自己最长活 1 小时
const MAX_LAUNCH = 3;
const LAUNCH_WAIT_MS = 120000;         // 拉起后给 Soul 2 分钟起服务
const PORT = 3099;

const bootAt = Date.now();
let calm = 0;
let launches = 0;
let launchedAt = 0;
let done = false;

function note(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line, 'utf8');
  } catch { /* 日志写不了不影响恢复 */ }
  try { process.stdout.write(line); } catch { /* ignore */ }
}

function readMarkAt() {
  try { return Number(JSON.parse(fs.readFileSync(MARK, 'utf8')).at) || 0; } catch { return 0; }
}
const exitAt = readMarkAt() || bootAt;

function portOpen(port, timeout = 1200) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const fin = (v) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
    const t = setTimeout(() => fin(false), timeout);
    s.on('connect', () => { clearTimeout(t); fin(true); });
    s.on('error', () => { clearTimeout(t); fin(false); });
  });
}

function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 单实例：已有活着的守护就别再插一脚 */
function takeLock() {
  try {
    const raw = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    if (raw.pid !== process.pid && pidAlive(raw.pid) && Date.now() - (raw.at || 0) < MAX_LIFE_MS) {
      note(`已有恢复守护在跑（pid ${raw.pid}），本实例退出`);
      return false;
    }
  } catch { /* 锁不存在/损坏 → 正常接管 */ }
  try {
    fs.mkdirSync(GATE, { recursive: true });
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: bootAt }), 'utf8');
  } catch { /* ignore */ }
  return true;
}

/** success=true 才删退出标记；失败留着，好让计划任务的超时兜底继续生效 */
function bye(code, success) {
  if (done) return;
  done = true;
  try { fs.unlinkSync(LOCK); } catch { /* ignore */ }
  if (success) { try { fs.unlinkSync(MARK); } catch { /* ignore */ } }
  note(success ? '恢复完成，守护退出' : '守护退出（保留退出标记，交给计划任务兜底）');
  process.exit(code);
}

function launchSoul(why) {
  launches += 1;
  launchedAt = Date.now();
  try {
    const c = spawn(process.execPath, [SOUL], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, SOUL_RESUME: '1' },
    });
    c.unref?.();
    note(`游戏已结束（${why}）→ 拉起 Soul（pid ${c.pid}，第 ${launches} 次），等 3099 就绪并重连 QQ`);
  } catch (e) {
    note(`拉起 Soul 失败：${e.message}`);
  }
}

async function gamingNow() {
  // 使用者的手动开关优先：NOGAMING 立刻恢复，GAMING 一直等到使用者自己撤掉
  if (fs.existsSync(NOGAMING)) return { gaming: false, why: 'Gate/NOGAMING 存在' };
  if (fs.existsSync(GAMING)) return { gaming: true, why: 'Gate/GAMING 手动指定' };
  try {
    const s = throttle.state({ force: true });
    return { gaming: !!s?.gaming, why: s?.reason || '判定无返回' };
  } catch (e) {
    return { gaming: true, why: `游戏态判定异常：${e.message}` };
  }
}

note(`恢复守护已就位（pid ${process.pid}；游戏态退出于 ${new Date(exitAt).toISOString()}）`);
if (!takeLock()) { try { fs.unlinkSync(LOCK); } catch { } process.exit(0); }

const timer = setInterval(async () => {
  if (done) return;
  try {
    // ① 已经有人（计划任务 / 使用者手动）把 Soul 拉起来了 → 收工
    if (await portOpen(PORT)) { note('Soul 已在 3099 提供服务 → 恢复完成'); bye(0, true); return; }
    if (Date.now() - bootAt > MAX_LIFE_MS) { note('存活满 1 小时 → 退出，交给计划任务兜底'); bye(0, false); return; }

    // ② 已经拉过：给足启动时间，还不行就重试，最多 3 次
    if (launches > 0) {
      if (Date.now() - launchedAt < LAUNCH_WAIT_MS) return;
      if (launches >= MAX_LAUNCH) { note(`已尝试 ${launches} 次，3099 仍未就绪`); bye(1, false); return; }
      launchSoul('上一次拉起后 3099 未就绪，重试');
      return;
    }

    // ③ 还在等游戏结束
    const g = await gamingNow();
    if (g.gaming) {
      calm = 0;
      // 判定卡死时的兜底：若真还在玩，Soul 起来后 cruise 会自己再次让路，不会占着资源
      if (Date.now() - exitAt > FORCE_AFTER_MS && !fs.existsSync(GAMING)) {
        launchSoul(`游戏态判定已持续 ${Math.round((Date.now() - exitAt) / 60000)} 分钟，超时兜底放行`);
      }
      return;
    }
    calm += 1;
    if (calm >= NEED_CALM) launchSoul(`${g.why}；连续 ${calm} 次确认非游戏`);
  } catch (e) {
    note(`本轮异常：${e.message}`);
  }
}, CHECK_MS);

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.on(sig, () => bye(0, false)); } catch { /* ignore */ }
}
