// is-gaming.mjs — exit code 0 if a game is currently running, else 1.
// Used by soul-boot.vbs as a guard: while the master is gaming, the scheduled
// task must NOT re-launch Soul (cruise exits by itself on gaming when
// power.shutdownOnGaming=true).
// 2026-11-06: 恢复的主路径已改成 Tools/soul-resume.mjs（独立守护，8 秒轮询）。
// 这里保留为计划任务的兜底守卫，并补两条放行规则，避免「游戏关了但守卫一直判还在玩」：
//   · Gate/NOGAMING 存在 → 使用者明确说不在玩，直接放行；
//   · Gate/SOUL_GAMING_EXIT 距今超过 10 分钟 → 全屏/内存残留误判的超时兜底，无条件放行。
// Fail-safe: ANY error -> exit 1 (not gaming), so Soul can never be permanently blocked.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as throttle from '../engine/throttle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'Gate');
const NOGAMING = path.join(GATE, 'NOGAMING');
const MARK = path.join(GATE, 'SOUL_GAMING_EXIT');
const FORCE_AFTER_MS = 10 * 60 * 1000;

try {
  if (fs.existsSync(NOGAMING)) process.exit(1);
  let at = 0;
  try { at = Number(JSON.parse(fs.readFileSync(MARK, 'utf8')).at) || 0; } catch { /* 无标记 */ }
  if (at && Date.now() - at > FORCE_AFTER_MS) process.exit(1);
  const s = throttle.state({ force: true });
  process.exit(s && s.gaming ? 0 : 1);
} catch {
  process.exit(1);
}
