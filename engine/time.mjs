// Time —— 时间感知模块。
// 内部时钟可以脱离现实加速（用于模拟演化），时段节律会反过来影响情绪基线与开口欲望。
import { readJSON, writeJSON } from './store.mjs';

const REL = 'Time/time.json';

export function load() { return readJSON(REL, {}); }
export function save(t) { writeJSON(REL, t); }

/** 与现实时间对齐：把内部时钟锚定为当下，speed 归 1 */
export function syncToReal() {
  const t = load();
  const now = Date.now();
  t.clock.mode = 'realtime';
  t.clock.speed = 1;
  t.clock.internalEpochMs = now;
  t.clock.realAnchorMs = now;
  t.clock.driftSec = 0;
  save(t);
  return t;
}

/** 进入模拟模式：speed 倍速，从当前内部时间继续往前跑 */
export function setSimulation(speed) {
  const t = load();
  const now = Date.now();
  t.clock.internalEpochMs = internalNow(t);
  t.clock.realAnchorMs = now;
  t.clock.speed = speed;
  t.clock.mode = 'simulation';
  save(t);
  return t;
}

/** 内部时间（毫秒）。模拟时按 speed 放大 */
export function internalNow(t = load()) {
  const c = t.clock || {};
  if (!c.internalEpochMs) return Date.now();
  const elapsed = Date.now() - (c.realAnchorMs || Date.now());
  return c.internalEpochMs + elapsed * (c.speed || 1);
}

export function internalDate(t = load()) {
  return new Date(internalNow(t));
}

/** 当前时段（清晨/上午/中午/下午/晚上/深夜）与其节律 */
export function phase(t = load()) {
  const d = internalDate(t);
  const h = d.getHours();
  const rhythm = t.rhythm || {};
  const hit = (r) => {
    const [a, b] = r.hours;
    return h >= a && h < b;
  };
  for (const [name, r] of Object.entries(rhythm)) {
    if (hit(r)) return { name, ...r, hour: h };
  }
  return { name: 'night', moodBias: {}, talkiness: 0.4, hour: h };
}

/** 时间感知：距上次交互多久、醒着多久、现在是星期几 */
export function perceive(t = load()) {
  const now = internalNow(t);
  const last = t.perception?.lastInteractionAt || now;
  const since = Math.max(0, (now - last) / 1000);
  t.perception = t.perception || {};
  t.perception.sinceLastTalkSec = Math.round(since);
  t.perception.tickCount = (t.perception.tickCount || 0) + 1;
  save(t);
  return {
    sinceSec: Math.round(since),
    sinceHuman: humanize(since),
    awakeHours: (now - (t.perception.awakeSinceMs || now)) / 3600000,
    phase: phase(t),
    weekday: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][internalDate(t).getDay()],
    clockText: fmtClock(internalDate(t)),
  };
}

/** 记录一次交互发生 */
export function markInteraction() {
  const t = load();
  t.perception = t.perception || {};
  if (!t.perception.awakeSinceMs) t.perception.awakeSinceMs = internalNow(t);
  t.perception.lastInteractionAt = internalNow(t);
  save(t);
}

export function humanize(sec) {
  if (sec < 60) return `${Math.round(sec)} 秒`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)} 小时`;
  return `${(sec / 86400).toFixed(1)} 天`;
}

export function fmtClock(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 给模型的「现在是什么时候」背景句 */
export function timeContext(t = load()) {
  const p = phase(t);
  const d = internalDate(t);
  const names = { dawn: '清晨', morning: '上午', noon: '中午', afternoon: '下午', evening: '晚上', night: '深夜' };
  const per = perceive(t);
  return `${fmtClock(d)} ${names[p.name] || p.name} ${per.weekday}；距离上次和使用者说话已过 ${per.sinceHuman}。`;
}
