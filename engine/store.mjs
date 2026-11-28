// Soul 基础层：统一的文件读写、原子写入、备份与日志。
// 所有模块只能通过这里访问 Soul 根目录 下的文件，方便统一做备份与审计。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markRead, markEnumerated } from './cfgtrace.mjs';
import * as obs from './obs.mjs';

// 根目录由本文件的位置推导（engine/ 的上一级），不再写死盘符。
// 这样整个 Soul 文件夹拷到别的盘、别的电脑，路径自动跟着走。
// 只有当你想让多个目录共享同一份数据时才需要设 SOUL_ROOT 覆盖。
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = process.env.SOUL_ROOT
  ? path.resolve(process.env.SOUL_ROOT)
  : path.resolve(HERE, '..');

const p = (rel) => path.join(ROOT, rel);

// ---------------- 核心设定的内存覆盖层（见 engine/vault.mjs） ----------------
// 最核心的设定在磁盘上是密文（Gate/vault/core.vault），解密后只活在内存里：
// 拷贝文件夹的人拿到的永远读不懂，而本机读写反而更快——数据在内存，不走磁盘。
// 这里只提供「槽」，具体谁算核心设定、怎么加解密，由 vault.mjs 注册进来。
const _overlay = new Map();                        // rel → JSON 文本
let _vaultIsProtected = () => false;
let _vaultEnsure = () => {};
let _vaultPersist = null;                          // (rel, text) → true 表示已由密室接管
let _vaultWritable = null;

export function registerVault({ isProtected, ensureLoaded, persist, writable }) {
  if (typeof isProtected === 'function') _vaultIsProtected = isProtected;
  if (typeof ensureLoaded === 'function') _vaultEnsure = ensureLoaded;
  if (typeof persist === 'function') _vaultPersist = persist;
  if (typeof writable === 'function') _vaultWritable = writable;
}

export function overlayHas(rel) { return _overlay.has(rel); }
export function overlayGet(rel) { return _overlay.has(rel) ? _overlay.get(rel) : null; }
export function overlaySet(rel, text) { _overlay.set(rel, text); }
export function overlaySize() { return _overlay.size; }
export function overlayKeys() { return [..._overlay.keys()]; }

export function readJSON(rel, fallback = null) {
  try {
    if (_vaultIsProtected(rel)) _vaultEnsure();
    if (_overlay.has(rel)) return JSON.parse(_overlay.get(rel));
    return JSON.parse(fs.readFileSync(p(rel), 'utf8'));
  } catch {
    return fallback;
  }
}

/** 原子写入：先写 .tmp 再替换；rewrite=true 时把旧版本备份到 .bak */
export function writeJSON(rel, obj, { backup = false } = {}) {
  // 核心设定走密室：更新内存 + 落密文 + 打迭代快照，磁盘上不留明文
  if (_vaultIsProtected(rel)) {
    _vaultEnsure();
    // 没解开来（未授权的机器）的情况下不许改写 —— 那会把加密内容冲掉，
    // 只留个半吊子的新对象。宁可这次写不进去，也不能弄坏储藏。
    if (_vaultWritable && !_vaultWritable(rel) && _persistMiss(rel, obj)) return obj;
    const text = JSON.stringify(obj, null, 2);
    if (_vaultPersist) _vaultPersist(rel, text);
    return obj;
  }
  const full = p(rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (backup && fs.existsSync(full)) {
    fs.copyFileSync(full, full + '.bak');
  }
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, full);
  return obj;
}

/** 密室解不开还想写：记一笔就跳过，别把占位符当真内容存进去 */
function _persistMiss(rel, obj) {
  try {
    const disk = JSON.parse(fs.readFileSync(p(rel), 'utf8'));
    if (disk && disk._vaulted === true) {
      log('store', `拒绝改写未解封的核心设定 ${rel}（先把部署授权解开）`);
      return true;
    }
  } catch { /* 读不到就算了 */ }
  return false;
}

export function appendJSONL(rel, obj) {
  const full = p(rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.appendFileSync(full, JSON.stringify(obj) + '\n', 'utf8');
}

export function readJSONL(rel, max = 100000) {
  const full = p(rel);
  if (!fs.existsSync(full)) return [];
  const lines = fs.readFileSync(full, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (const ln of lines.slice(-max)) {
    try { out.push(JSON.parse(ln)); } catch { /* 坏行跳过 */ }
  }
  return out;
}

/** 整体重写一个 JSONL（复审/清理待验证区用；先 .tmp 再 rename，防写一半坏档） */
export function writeJSONL(rel, rows) {
  const full = p(rel);
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, (Array.isArray(rows) ? rows : []).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, full);
}

export function countLines(rel) {
  const full = p(rel);
  if (!fs.existsSync(full)) return 0;
  return fs.readFileSync(full, 'utf8').split('\n').filter(Boolean).length;
}

const LOG = p('Logs\\soul.log');
/**
 * 统一日志入口（工业级重构 2026-11-09：结构化 + traceId + 脱敏）。
 *   · 人类可读行照旧写 Logs/soul.log（打码后）；
 *   · 同时路由进 obs.mjs 的结构化 JSON 日志（Logs/observability.jsonl），
 *     带 timestamp / level / traceId / module / message / metadata，
 *     traceId 由 AsyncLocalStorage 自动携带 —— 一次 Chat 请求内的所有模块日志同链路。
 * 日志失败绝不影响主流程（但会通过 obs 留痕失败的事实本身无从记录——这正是日志的宿命）。
 */
export function log(tag, msg) {
  const masked = obs.mask(String(msg ?? '').slice(0, 4000));
  const line = `${new Date().toISOString()} [${tag}]${obs.traceId() ? ` {${obs.traceId()}}` : ''} ${masked}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line, 'utf8');
  } catch { /* 日志失败不影响主流程 */ }
  // 结构化旁路（observability.jsonl）：任何模块走 log() 都自动获得 traceId 与脱敏
  obs.log({ level: 'info', module: String(tag || 'core'), message: String(msg ?? ''), traceId: obs.traceId() || null });
}

export function fileExists(rel) {
  return fs.existsSync(p(rel));
}

/** 读取 Soul 主设置（原始对象；内部用，不追踪） */
const rawSoul = () => readJSON('soul.json', {});

// ---------------- 配置读取可观测性 ----------------
//
// soul.json 里有 300+ 个配置项，其中一部分**代码从来没读过** ——
// 使用者改了它们以为有用，其实什么都不会发生，而且日志里一个错都没有
// （没人读，自然没人报错）。
//
// 这里把 soul() 返回的对象包一层 Proxy：属性一被取到，就记下
// 「读了哪个路径、值是多少、哪个模块读的」（见 engine/cfgtrace.mjs）。
// 好处是 39 个读取点一个都不用改 —— 追踪是自动的。
//
// 只包一层（顶层属性）：深层访问照旧拿到原始对象。
//   · 顶层是对象的 → 返回值本身（深层路径记不到，顶层路径记得到）
//   · 顶层是基本值的 → 直接返回
// 零风险：不会改变任何现有代码的行为。
//
// 注意 cfgtrace.mjs 不 import store（它的 report 走参数传进来的 log 函数），
// 所以这里静态引入不会形成循环依赖。

/**
 * 读 Soul 主设置（带读取追踪，深 Proxy）。
 * 属性被取到时会自动记账，供「配置有没有被真的读过」的审计用。
 *
 * ⚠️ 2026-10-30 修正：以前 soul() 返回裸对象、只有 soulTracked() 才带追踪，
 *    于是 39 个用 soul() 的读取点全都没被记录 —— 配置审计把 llm/speech/voiceMode
 *    这些**真在用的**项全误报成「写了没人读」，日志里几百条假告警把真问题淹了。
 *    现在 soul() 本身就是追踪版；写配置仍走 patchApps/rawSoul，不受影响。
 */
export const soul = () => wrapTracked(rawSoul(), '');
/** 旧名字保留（等价于 soul()） */
export const soulTracked = () => soul();

/**
 * 把一个对象包成带路径追踪的深代理。
 * @param {object} obj
 * @param {string} prefix 路径前缀
 * @param {string} who    谁在读（第一层从调用栈里找，往下层继承）
 */
function wrapTracked(obj, prefix, who = '') {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj;          // 数组不展开（配置里数组都是值表）
  return new Proxy(obj, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string' || prop.startsWith('_')) {
        return Reflect.get(target, prop, receiver);
      }
      const v = Reflect.get(target, prop, receiver);
      const path = prefix ? `${prefix}.${prop}` : prop;
      // 「谁在读」只在第一层取一次栈（代理中间层只会把自己报上来）
      const tag = who || callerTag();
      try { markRead(path, v, tag); } catch { /* 追踪失败不能影响业务 */ }
      // 只代理「配置项是对象」的那一层（数组当值处理）
      if (v && typeof v === 'object' && !Array.isArray(v)) return wrapTracked(v, path, tag);
      return v;
    },
    has(target, prop) {
      if (typeof prop === 'string' && !prop.startsWith('_')) {
        const path = prefix ? `${prefix}.${prop}` : prop;
        try { markRead(path, target[prop], who || callerTag()); } catch { /* ignore */ }
      }
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      // 展开 / JSON 序列化 = 这一整段都被读了 → 记下来，下面的子项都算读过
      try { markEnumerated(prefix); } catch { /* ignore */ }
      return Reflect.ownKeys(target);
    },
  });
}

/** 从调用栈里找出「是谁在读」——跳过 store/cfgtrace 这两层追踪自身 */
function callerTag() {
  try {
    const st = new Error().stack || '';
    for (const l of st.split('\n').slice(1)) {
      const m = l.match(/([\\/][^\\/]+?\.(?:mjs|js|cjs))/);
      if (!m) continue;
      const f = m[1].replace(/\\/g, '/').split('/').pop();
      if (f === 'cfgtrace.mjs' || f === 'store.mjs') continue;
      return f;
    }
  } catch { /* 取不到栈就留空 */ }
  return '';
}

