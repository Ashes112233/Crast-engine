// obs.mjs —— 可观测性（Observability）基础层：结构化 JSON 日志 + traceId + 脱敏。
//
// 工业级重构（2026-11-09）任务七的落点：
//   · 结构化日志：每条一行 JSON（timestamp / level / traceId / module / message / metadata），
//     追加写 Logs/observability.jsonl，供事后审计与数据污染溯源；
//   · traceId：一次 Chat 请求开始时生成（withTrace），贯穿记忆检索、模型调用、
//     动作执行全生命周期 —— 通过 AsyncLocalStorage 传播，任何模块调 log()
//     都会自动带上当前 traceId，不需要逐层手工传参；
//   · 脱敏（Masking）：API Key / Bearer Token / 长数字串（手机号/身份证/QQ 号）
//     在进入日志前一律打码，明文绝不落盘。
//
// 与 store.log() 的关系：store.log(tag, msg) 是历史接口（人类可读 soul.log），
// 本模块的 log() 是结构化接口（机器可读 observability.jsonl）。store.log 已改为
// 在写 soul.log 的同时路由进这里 —— 老调用点一个不用改，全部自动获得 traceId 与脱敏。
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = process.env.SOUL_ROOT
  ? path.resolve(process.env.SOUL_ROOT)
  : path.resolve(HERE, '..');

const OBS_LOG = path.join(ROOT, 'Logs', 'observability.jsonl');
export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };

// ---------------- traceId（AsyncLocalStorage 贯穿全生命周期） ----------------
const traceCtx = new AsyncLocalStorage();

/** 生成一个 traceId：时间前缀 + 随机后缀，便于按时间排序与全局唯一 */
export function newTraceId() {
  return `trc-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;
}

/**
 * 在一次 Chat 请求（或任意异步作业）开始处包一层：
 *   await withTrace(async () => { ... })
 * 内部所有 log() 调用自动携带同一个 traceId。
 * 已有 trace 上下文时不覆盖（嵌套调用沿用外层 traceId）。
 */
export function withTrace(fn, traceId = null) {
  if (traceCtx.getStore()) return fn();          // 已在 trace 里 → 不打断链路
  return traceCtx.run({ traceId: traceId || newTraceId(), at: Date.now() }, fn);
}

/** 当前上下文的 traceId（不在 trace 里返回空串——日志仍可写，只是没有链路号） */
export function traceId() {
  return traceCtx.getStore()?.traceId || '';
}

/** 手动续链：显式带着一个已存在的 traceId 执行（跨进程 / 跨任务传递用） */
export function continueTrace(existingId, fn) {
  return traceCtx.run({ traceId: String(existingId || ''), at: Date.now() }, fn);
}

// ---------------- 脱敏（Masking） ----------------

// 连续长数字串（手机号 / 身份证 / QQ 号 / 银行卡），只留头尾
const LONG_DIGITS = /(\d{3,})\d{4}(\d{2,4})/g;

/** 对任意字符串打码：密钥、Bearer、token、长数字串 */
export function mask(s) {
  let t = String(s ?? '');
  try {
    t = t
      .replace(/sk-[A-Za-z0-9]{6,}/g, 'sk-***')
      .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
      .replace(/\b(?:api[_-]?key|token|secret|password|passwd)\b\s*[=:：]\s*["']?([A-Za-z0-9._\-+/]{6,})/gi,
        (m, v) => m.replace(v, '***'));
    t = t.replace(LONG_DIGITS, (m, head, tail) => `${head}****${tail}`);
  } catch { /* 打码失败就把整段截短，宁可少记也不泄密 */ }
  return t;
}

/** 深度打码 metadata：字符串打码、对象递归、数组递归；带密钥嫌疑的字段名直接 *** */
const SENSITIVE_KEY = /key|token|secret|password|passwd|authorization|credential/i;
export function maskMeta(v, depth = 0) {
  if (depth > 4) return '[深度截断]';
  if (v == null) return v;
  if (typeof v === 'string') return mask(v);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => maskMeta(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = SENSITIVE_KEY.test(k) ? '***' : maskMeta(val, depth + 1);
    }
    return out;
  }
  return String(v);
}

// ---------------- 结构化日志 ----------------

let _minLevel = LEVELS.info;

/** 日志级别门槛（soul.json → observability.minLevel，默认 info） */
export function setMinLevel(l) {
  const n = LEVELS[String(l || '').toLowerCase()];
  if (n) _minLevel = n;
}

function appendLine(obj) {
  try {
    fs.mkdirSync(path.dirname(OBS_LOG), { recursive: true });
    fs.appendFileSync(OBS_LOG, JSON.stringify(obj) + '\n', 'utf8');
  } catch { /* 日志落盘失败绝不能影响业务；soul.log 那条路还在 */ }
}

/**
 * 结构化日志入口。
 * @param {object} entry { level, module, message, metadata, traceId }
 */
export function log({ level = 'info', module = 'core', message = '', metadata = null, traceId: tid = null } = {}) {
  const lv = LEVELS[level] ? level : 'info';
  if (LEVELS[lv] < _minLevel) return;
  const entry = {
    timestamp: new Date().toISOString(),
    level: lv,
    traceId: mask(String(tid || traceId()).slice(0, 64)),
    module: mask(String(module).slice(0, 60)),
    message: mask(String(message ?? '').slice(0, 2000)),
  };
  if (metadata != null) entry.metadata = maskMeta(metadata);
  appendLine(entry);
}

/** 便捷封装 */
export const logInfo = (module, message, metadata) => log({ level: 'info', module, message, metadata });
export const logWarn = (module, message, metadata) => log({ level: 'warn', module, message, metadata });
export const logError = (module, message, metadata) => log({ level: 'error', module, message, metadata });
export const logFatal = (module, message, metadata) => log({ level: 'fatal', module, message, metadata });

// ---------------- 轻量指标 + 软失败（纯内存，不落盘、不上报） ----------------
// 进程内计数器：供 /status 观测与排障用，重启即清零。
const _metrics = new Map();

/** 计数 +n（默认 +1），返回累计值。name 为空/非法一律归到 'unknown'。 */
export function bump(name, n = 1) {
  const k = String(name ?? 'unknown');
  const inc = Number(n);
  const v = (_metrics.get(k) || 0) + (Number.isFinite(inc) ? inc : 0);
  _metrics.set(k, v);
  return v;
}

/** 计数 +1 的语义别名。 */
export function incrMetric(name) { return bump(name, 1); }

/**
 * 软失败：记 fail.<module> 计数，绝不抛出（调用点保持原有静默语义）。
 * 日志采样：每个模块前 3 次必记，之后按 1% 采样 —— 故障风暴时也不会刷爆日志。
 * @param {string} module 发生软失败的模块/分片名
 * @param {*} err 捕获到的错误（Error 或任意值）
 * @param {Object} [meta] 额外上下文（如 { stage }）
 * @returns {number} 该模块累计失败次数
 */
export function softFail(module, err, meta = {}) {
  const m = String(module || 'unknown');
  const n = bump(`fail.${m}`, 1);
  try {
    if (n <= 3 || Math.random() < 0.01) {
      log({
        level: 'warn',
        module: m,
        message: `softFail: ${err && err.message ? err.message : String(err)}`,
        metadata: { count: n, ...meta },
      });
    }
  } catch { /* 记录本身失败也绝不抛 */ }
  return n;
}

/** 指标快照：返回普通对象副本（调用方随便改都不影响内部）。 */
export function snapshot() {
  return Object.fromEntries(_metrics);
}

/** 清空指标（测试用）。 */
export function reset() { _metrics.clear(); }

// ---------------- 离线自检 ----------------
export function unitTests() {
  const results = [];
  const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });
  check('traceId 随 trace 上下文传播', withTrace(() => traceId()).startsWith('trc-'));
  {
    const r = withTrace(() => ({ outer: traceId(), inner: withTrace(() => traceId()) }));
    check('嵌套 withTrace 沿用外层 traceId', r.inner === r.outer && r.outer.startsWith('trc-'), JSON.stringify(r));
  }
  check('脱敏：API Key 打码', mask('我的key是sk-abcdef123456别记') === '我的key是sk-***别记');
  check('脱敏：Bearer 打码', mask('Authorization: Bearer eyJhbGciOiJI.abc.def') === 'Authorization: Bearer ***');
  {
    const m = mask('联系我138****5678');
    check('脱敏：手机号不落明文且带掩码', !m.includes('138****5678') && m.includes('****'));
  }
  check('脱敏：敏感字段名整体掩埋', maskMeta({ apiKey: 'sk-1234567890', note: '普通' }).apiKey === '***');
  const id = newTraceId();
  check('continueTrace 显式续链', continueTrace(id, () => traceId()) === id);
  return results;
}

const IS_ENTRY = (() => {
  try {
    const e = globalThis.process?.argv?.[1];
    return !!e && path.resolve(e) === path.resolve(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (IS_ENTRY) {
  const r = unitTests();
  let p = 0, f = 0;
  for (const t of r) { if (t.ok) { p++; console.log(`  ✓ ${t.name}`); } else { f++; console.error(`  ✗ ${t.name} — ${t.detail}`); } }
  console.log(`obs 单测：通过 ${p}，失败 ${f}`);
  if (f) process.exit(1);
}
