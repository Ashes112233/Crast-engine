// idempotency.mjs —— 副作用动作幂等池（工业级重构 2026-11-09 任务三）。
//
// 工业契约：
//   · 每个副作用动作（点鼠标 / 敲键盘 / 写删文件 / 跑命令）在执行前生成唯一 action_id；
//   · 本地 LRU 缓存池保留最近 50 个 action_id → 结果；
//   · 网络超时重试、上游重发同一指令时：**直接返回上次缓存结果，绝不二次执行物理动作**。
//     ——“使用者有没有让我点两次”不能靠模型自觉，必须由代码兜底。
//
// 语义细节：
//   · 只缓存**已执行完成**的结果（成功或失败都算“执行过了”）；
//   · pending（挂起待授权）与执行中异常**不缓存**——那是“还没做”，重试应重新走完整流程；
//   · 池是进程内的（常驻服务生命周期），LRU 容量 50，防长跑内存膨胀。
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CAPACITY = 50;

/** LRU 缓存：Map 天然有序，get 时重插即“最近使用”，超容量逐出最老。 */
export class LRUPool {
  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = Math.max(1, Number(capacity) || DEFAULT_CAPACITY);
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v);          // 触碰 → 变成最近使用
    return v;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  has(key) { return this.map.has(key); }
  delete(key) { return this.map.delete(key); }
  get size() { return this.map.size; }
  clear() { return this.map.clear(); }
  keys() { return [...this.map.keys()]; }
}

/** 动作唯一 ID：who + 指令全文 的 SHA1（同一条指令在同一个会话主体下 ID 稳定） */
export function actionId(who, cmd) {
  return 'act-' + createHash('sha1').update(`${String(who)}\u0000${String(cmd)}`).digest('hex').slice(0, 16);
}

const isPending = (r) => !!(r && (r.pending === true || r.kind === 'pending'));

/**
 * 幂等执行包装器。
 * @param {string} key  action_id
 * @param {() => Promise<object>|object} exec 真正执行副作用
 * @returns {Promise<{result, cached: boolean, actionId}>}
 *   cached=true 表示命中幂等池（exec 未被调用），result 深拷贝后返回，
 *   防止调用方改了缓存对象污染后续重试。
 */
export async function runIdempotent(key, exec, { pool = defaultPool, cacheable } = {}) {
  const k = String(key || '');
  const hit = pool.get(k);
  if (hit !== undefined) {
    const copy = JSON.parse(JSON.stringify(hit));
    copy.idempotentHit = true;
    copy.actionId = k;
    return { result: copy, cached: true, actionId: k };
  }
  const r = await Promise.resolve().then(() => exec());
  // pending / 挂起：还没真做，不进池，重试走完整流程（可能再次请示）
  if (!cacheable && !isPending(r)) {
    pool.set(k, JSON.parse(JSON.stringify(r)));
  }
  return { result: r, cached: false, actionId: k };
}

/** 进程级默认池（action.mjs 用它；测试可注入独立实例） */
export const defaultPool = new LRUPool(DEFAULT_CAPACITY);

// ---------------- 离线自检 ----------------
export async function unitTests() {
  const results = [];
  const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });

  // 1) 相同 action_id 重试 → 命中缓存，不二次执行
  {
    let calls = 0;
    const pool = new LRUPool();
    const a = await runIdempotent('act-1', async () => { calls++; return { ok: true, message: '点了' }; }, { pool });
    const b = await runIdempotent('act-1', async () => { calls++; return { ok: true, message: '点了' }; }, { pool });
    check('幂等：同 ID 重试不二次执行', calls === 1 && b.cached === true && b.result.idempotentHit === true, `calls=${calls}`);
  }
  // 2) 不同 action_id → 各自执行
  {
    let calls = 0;
    const pool = new LRUPool();
    await runIdempotent('a', async () => { calls++; return { ok: true }; }, { pool });
    await runIdempotent('b', async () => { calls++; return { ok: true }; }, { pool });
    check('幂等：不同 ID 正常执行', calls === 2);
  }
  // 3) pending 不缓存 → 重试重新执行
  {
    let calls = 0;
    const pool = new LRUPool();
    await runIdempotent('p', async () => { calls++; return { ok: false, pending: true, kind: 'pending' }; }, { pool });
    await runIdempotent('p', async () => { calls++; return { ok: false, pending: true, kind: 'pending' }; }, { pool });
    check('幂等：pending 不缓存、重试重新走流程', calls === 2);
  }
  // 4) LRU 容量：51 个动作逐出最老
  {
    const pool = new LRUPool(50);
    for (let i = 0; i < 51; i++) pool.set(`k${i}`, i);
    check('LRU：容量 50、第 51 个逐出最老', pool.size === 50 && pool.has('k0') === false && pool.has('k51') === false && pool.has('k50') === true);
  }
  // 5) 缓存返回深拷贝：改返回值不污染池
  {
    const pool = new LRUPool();
    await runIdempotent('d', async () => ({ ok: true, nested: { v: 1 } }), { pool });
    const b = await runIdempotent('d', async () => ({ ok: true }), { pool });
    b.result.nested.v = 999;
    const c = await runIdempotent('d', async () => ({ ok: true }), { pool });
    check('幂等：缓存返回深拷贝（防污染）', c.result.nested.v === 1);
  }
  // 6) actionId 稳定
  check('actionId：同输入同输出、不同输入不同输出',
    actionId('master', 'mouse:click:1,1') === actionId('master', 'mouse:click:1,1')
    && actionId('master', 'mouse:click:1,1') !== actionId('master', 'mouse:click:2,2'));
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
    console.log(`idempotency 单测：通过 ${p}，失败 ${f}`);
    if (f) process.exit(1);
  });
}
