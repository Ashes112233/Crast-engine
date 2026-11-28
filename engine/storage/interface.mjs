// storage/interface.mjs —— 统一存储接口 MemoryStorage（阶段1 · 存储抽象层）。
//
// 【为什么有这个文件】
//   认知层（memory.mjs）只该关心「记什么、忘什么、怎么打分」，不该关心记忆落在
//   JSONL、SQLite 还是 SQLite+LanceDB。本文件定义一层薄契约：上层只依赖这些
//   方法名与签名，底层后端可配置切换。这是增量补丁，不是重构——现有 memory.mjs
//   继续调用同名的兼容函数（见 memory-store.mjs），接口只是把「后端必须提供什么」
//   写清楚并可校验。
//
// 【设计约束（务必遵守）】
//   · 函数是同步的：现有 memory.mjs 对 append / read / rewrite 全是同步调用，
//     抽象接口保持同步签名，才能向后兼容、不改一行上层调用代码。
//   · 不引入需独立启动服务的数据库：后端可以是文件 / 嵌入式库，但不得要求
//     外部 daemon。
//   · 理论只做对齐参考：这里只是工程上的「存储抽象」，不绑定任何心智理论标签。
//
// 【后端实现清单】后端至少实现 STORAGE_METHODS 里的全部方法；可用 assertStorage()
//   自检。可选能力（备份 / 向量 / 锁）若暂不支持，也要给出安全的降级实现，
//   不要直接 undefined —— 上层可能任何时刻调到。
import { isPidAlive } from './filelock-sync.mjs';

/** memory.mjs 及运维工具实际用到的存储方法全集（兼容契约，勿随意删减）。 */
export const STORAGE_METHODS = Object.freeze([
  'append', 'read', 'rewrite',                       // 记忆行读写
  'loadIndex', 'writeIndex', 'bumpIndex', 'fileOf',  // 布局索引（统计，不是真相）
  'invalidate',                                      // 读缓存失效
  'readSearchIndex', 'writeSearchIndex',             // 检索特征缓存
  'appendVec', 'readVec', 'compactVectors', 'resetVectors', 'vectorStats', // 向量缓存
  'backup', 'stats', 'rebuildIndex', 'cacheStats',   // 运维
  'withLock',                                        // 整文件重写跨进程锁
]);

/**
 * 统一存储接口（抽象基类）。后端继承它并实现全部方法；漏实现会抛明确错误。
 * 这里用 class 而非 TS interface，是为了让运行期能自检、能给出人话报错。
 */
export class MemoryStorage {
  /** 后端名，如 'jsonl' / 'sqlite' / 'sqlite+lancedb' */
  get name() { return 'abstract'; }
  _notImplemented(m) { throw new Error(`[${this.name || 'storage'}] 后端未实现接口方法：${m}`); }

  append(f, rec) { return this._notImplemented('append'); }
  read(f, max) { return this._notImplemented('read'); }
  rewrite(f, rows) { return this._notImplemented('rewrite'); }
  loadIndex() { return this._notImplemented('loadIndex'); }
  writeIndex(i) { return this._notImplemented('writeIndex'); }
  bumpIndex(kind, n) { return this._notImplemented('bumpIndex'); }
  fileOf(kind, tier) { return this._notImplemented('fileOf'); }
  invalidate(f) { return this._notImplemented('invalidate'); }
  readSearchIndex() { return this._notImplemented('readSearchIndex'); }
  writeSearchIndex(idx) { return this._notImplemented('writeSearchIndex'); }
  appendVec(v) { return this._notImplemented('appendVec'); }
  readVec(vo, vd) { return this._notImplemented('readVec'); }
  compactVectors(items) { return this._notImplemented('compactVectors'); }
  resetVectors() { return this._notImplemented('resetVectors'); }
  vectorStats() { return this._notImplemented('vectorStats'); }
  backup(opts) { return this._notImplemented('backup'); }
  stats() { return this._notImplemented('stats'); }
  rebuildIndex() { return this._notImplemented('rebuildIndex'); }
  cacheStats() { return this._notImplemented('cacheStats'); }
  withLock(fn) { return this._notImplemented('withLock'); }
}

/**
 * 校验一个对象是否满足存储契约。
 * @returns {{ok:boolean, missing:string[], name:string}}
 */
export function assertStorage(obj) {
  const missing = STORAGE_METHODS.filter((m) => typeof obj?.[m] !== 'function');
  return { ok: missing.length === 0, missing, name: obj?.name || '(unnamed)' };
}

// 避免上层误用：把 pid 探针从这里顺手导出，后端做死锁接管时不必再各写一份。
export { isPidAlive };
