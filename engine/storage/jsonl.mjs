// storage/jsonl.mjs —— JSONL 调试后端（阶段1 · 默认后端）。
//
// 【定位】这是「薄后端」：真正的 JSONL 读写实现仍在 memory-store.mjs（单一实现源），
//   本类只做接口适配 + 把本后端的开关（分片 / 文件锁）注入进去。这样做的理由：
//   · 不搬代码 → 现有 memory.mjs 直接调 mstore.* 的行为一点不变（向后兼容）。
//   · 阶段2/3 加 SQLite / 联合后端时，只需再写一个实现同样接口的适配类。
//   · JSONL 保留为调试后端：文本可读、原子写、可分片、带轻量文件锁。
import * as mstore from '../memory-store.mjs';
import { MemoryStorage } from './interface.mjs';

/** JSONL 后端默认开关：默认全关，行为与旧版逐字节一致。 */
export const JSONL_DEFAULTS = Object.freeze({
  fileLock: false,   // 轻量文件锁（append / 分片写入）；整文件重写仍走 flock.mjs
  sharding: false,   // 分片：单文件过大时按段切割；默认单文件
  shardBytes: 8 * 1024 * 1024, // 单片目标大小（8MB），仅 sharding 开启时生效
});

export class JsonlStorage extends MemoryStorage {
  constructor(config = {}) {
    super();
    this._config = { ...JSONL_DEFAULTS, ...(config || {}) };
    // 把开关注入 memory-store（阶段3新增的 configureJsonl；旧版没有时静默跳过，
    // 保证本文件即便单独拷到旧仓库也能 import 不炸）。
    try { mstore.configureJsonl?.(this._config); } catch { /* 注入失败不影响读写 */ }
  }

  get name() { return 'jsonl'; }
  get config() { return this._config; }
  configOf() { return { ...this._config }; }

  append(f, rec) { return mstore.append(f, rec); }
  read(f, max) { return mstore.read(f, max); }
  rewrite(f, rows) { return mstore.rewrite(f, rows); }
  loadIndex() { return mstore.loadIndex(); }
  writeIndex(i) { return mstore.writeIndex(i); }
  bumpIndex(kind, n) { return mstore.bumpIndex(kind, n); }
  fileOf(kind, tier) { return mstore.fileOf(kind, tier); }
  invalidate(f) { return mstore.invalidate(f); }
  readSearchIndex() { return mstore.readSearchIndex(); }
  writeSearchIndex(idx) { return mstore.writeSearchIndex(idx); }
  appendVec(v) { return mstore.appendVec(v); }
  readVec(vo, vd) { return mstore.readVec(vo, vd); }
  compactVectors(items) { return mstore.compactVectors(items); }
  resetVectors() { return mstore.resetVectors(); }
  vectorStats() { return mstore.vectorStats(); }
  backup(opts) { return mstore.backup(opts); }
  stats() { return mstore.stats(); }
  rebuildIndex() { return mstore.rebuildIndex(); }
  cacheStats() { return mstore.cacheStats(); }
  withLock(fn) { return mstore.withLock(fn); }
}
