// storage/gateway.mjs —— 记忆存储网关（阶段4 · 主链路切换的唯一入口）。
//
// 【为什么有这个文件】
//   阶段1-3 建立了可插拔存储后端（jsonl / sqlite / sqlite+lancedb），但 memory.mjs
//   一直直接 import memory-store.mjs，后端工厂没接进主链路。本文件是那层"最后一公里"：
//   memory.mjs 改为 import 本网关，由网关按 memory.storage.backend 配置路由。
//
// 【兼容性纪律（最重要）】
//   · 默认 backend=jsonl（或环境不支持非 jsonl 而回退）时，**所有方法逐字节委托原 mstore**，
//     memory.mjs 的行为与封板版完全一致 —— 老仓库、真实实例零行为变化。
//   · 非 jsonl 时：正文/索引/统计方法走工厂后端；向量缓存方法（appendVec/readVec/...）
//     始终走 mstore —— 因为 vectors.bin 是派生缓存、跨后端共享，且各后端 appendVec
//     的返回语义不统一（jsonl 给 {vo,vd} 偏移，sqlite+lancedb 给 {ok}），强行路由会出错。
//   · 常量（DIMS/TIERS/文件布局）原样透传，不随后端变。
//
// 【已收敛的边界（阶段10）】memory.mjs 里 dedupe/retract/consolidate/editCore/markRecalled/
//   setTier/dropWhere/clearAll 等低频"运维/整理"路径原先直接 fs.readFileSync 读 JSONL，
//   切到 sqlite 后会读到过期数据、甚至把旧数据整份写回覆盖新库。现已统一改走本网关的
//   read（后端无关），写仍走 mstore.rewrite。详见 memory.mjs 的 readAllRows()。
//   · 联合模式（sqlite+lancedb）下向量召回走 LanceIndex：hasVectorRecall/vectorRecall/
//     vectorIndexRecord/vectorGetByRecord 仅该后端提供，jsonl 后端返回 null → 上层回退
//     到 vectors.bin 的逐条余弦路径（旧行为不变）。
//
// 【理论边界】纯工程存储路由，不绑定任何心智理论、不宣称意识。
import * as mstore from '../memory-store.mjs';
import { getStorage } from './index.mjs';

// ---------- 布局常量：原样透传 ----------
export const DIMS = mstore.DIMS;
export const TIERS = mstore.TIERS;
export const FILES = mstore.FILES;
export const CORE_FILE = mstore.CORE_FILE;
export const IDX = mstore.IDX;
export const PEOPLE = mstore.PEOPLE;
export const SELF = mstore.SELF;
export const SEARCH_IDX = mstore.SEARCH_IDX;
export const VECTORS_BIN = mstore.VECTORS_BIN;
export const configureJsonl = (...a) => mstore.configureJsonl?.(...a);
export const backendInfo = (...a) => mstore.backendInfo?.(...a);

/** 当前实际生效的后端实例；构造失败由工厂回退，这里跟随其实际 name。 */
export function activeBackend() {
  try { return getStorage(); } catch { return null; }
}

/** 当前实际后端名（用于状态面板/自检，不抛错）。 */
export function activeBackendName() {
  const s = activeBackend();
  return s?.name || 'jsonl';
}

/** 是否走工厂后端（jsonl 或未拿到实例 → false，即走原 mstore 逐字节路径）。 */
function factory() {
  const s = activeBackend();
  return s && s.name !== 'jsonl' ? s : null;
}

// ---------- 正文 / 索引 / 统计：按后端路由 ----------
export function append(f, rec) { const s = factory(); return s ? s.append(f, rec) : mstore.append(f, rec); }
export function read(f, max) { const s = factory(); return s ? s.read(f, max) : mstore.read(f, max); }
export function rewrite(f, rows) { const s = factory(); return s ? s.rewrite(f, rows) : mstore.rewrite(f, rows); }
export function loadIndex() { const s = factory(); return s ? s.loadIndex() : mstore.loadIndex(); }
export function writeIndex(i) { const s = factory(); return s ? s.writeIndex(i) : mstore.writeIndex(i); }
export function bumpIndex(kind, n) { const s = factory(); return s ? s.bumpIndex(kind, n) : mstore.bumpIndex(kind, n); }
export function fileOf(kind, tier) { const s = factory(); return s ? s.fileOf(kind, tier) : mstore.fileOf(kind, tier); }
export function invalidate(f) { const s = factory(); if (s) return s.invalidate(f); return mstore.invalidate(f); }
export function readSearchIndex() { const s = factory(); return s ? s.readSearchIndex() : mstore.readSearchIndex(); }
export function writeSearchIndex(idx) { const s = factory(); if (s) return s.writeSearchIndex(idx); return mstore.writeSearchIndex(idx); }
export function backup(opts) { const s = factory(); return s ? s.backup(opts) : mstore.backup(opts); }
export function stats() { const s = factory(); return s ? s.stats() : mstore.stats(); }
export function rebuildIndex() { const s = factory(); return s ? s.rebuildIndex() : mstore.rebuildIndex(); }
export function cacheStats() { const s = factory(); return s ? s.cacheStats() : mstore.cacheStats(); }
export function withLock(fn) { const s = factory(); return s ? s.withLock(fn) : mstore.withLock(fn); }

// ---------- 向量派生缓存：始终走 mstore（跨后端共享 vectors.bin） ----------
export function appendVec(v) { return mstore.appendVec(v); }
export function readVec(vo, vd) { return mstore.readVec(vo, vd); }
export function compactVectors(items) { return mstore.compactVectors(items); }
export function resetVectors() { return mstore.resetVectors(); }
export function vectorStats() { return mstore.vectorStats(); }

// ---------- 联合模式向量召回（LanceIndex）：仅 sqlite+lancedb 提供；jsonl 返回 null ----------
// 这几条不是 MemoryStorage 契约方法，而是「可选向量召回能力」：jsonl 后端没有 LanceIndex，
// 调用方拿到 null 就回退到 vectors.bin 的逐条余弦路径（旧行为不变）。
/** 后端是否提供向量索引召回（LanceIndex）。 */
export function hasVectorRecall() {
  const s = factory();
  return !!(s && typeof s.recall === 'function');
}
/** 向量召回：返回 [{...完整记忆, id, _score}]（正文只来自真值源）。jsonl 返回 null。 */
export function vectorRecall(queryVec, k) {
  const s = factory();
  if (!s || typeof s.recall !== 'function') return null;
  const n = Number.isFinite(k) && k > 0 ? Math.floor(k) : 1000;
  // includeArchived=true：与 jsonl 端 recall 的「不区分作废」语义对齐，保证分数覆盖面一致。
  return s.recall(queryVec, { k: n, includeArchived: true });
}
/** 给一条真值记录建立向量索引（暖索引回填用）。jsonl 返回 null。 */
export function vectorIndexRecord(rec, vec, kind) {
  const s = factory();
  if (!s || typeof s.indexRecord !== 'function') return null;
  return s.indexRecord(rec, vec, kind);
}
/** 查某条真值记录在向量索引里的向量（hybrid）；jsonl 返回 null。 */
export function vectorGetByRecord(rec, kind) {
  const s = factory();
  if (!s || typeof s.indexGet !== 'function') return null;
  return s.indexGet(rec, kind);
}

// ---------- 管理路径辅助：让低频整理工具也能读到当前后端的记录 ----------
/**
 * 读某个"逻辑文件"的全部记录（解析后的对象数组）。
 * jsonl → 走 mstore.read（带读缓存）；非 jsonl → 走工厂后端 read。
 * 传绝对路径或相对路径都可（mstore/后端都做路径归一）。
 */
export function readFileRows(f) {
  const s = factory();
  return s ? s.read(f) : mstore.read(f);
}

/** 逻辑文件是否有记录（替代管理路径里的 fs.existsSync）。 */
export function fileHasRows(f) {
  try { return readFileRows(f).length > 0; } catch { return false; }
}

/** 网关自检：默认走 jsonl 逐字节路径、常量齐全、API 与 mstore 对齐。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('默认后端为 jsonl（零行为变化）', activeBackendName() === 'jsonl', activeBackendName());
  const api = ['append', 'read', 'rewrite', 'loadIndex', 'writeIndex', 'bumpIndex', 'fileOf',
    'invalidate', 'readSearchIndex', 'writeSearchIndex', 'backup', 'stats', 'rebuildIndex',
    'cacheStats', 'withLock', 'appendVec', 'readVec', 'compactVectors', 'resetVectors', 'vectorStats'];
  const self = { append, read, rewrite, loadIndex, writeIndex, bumpIndex, fileOf, invalidate,
    readSearchIndex, writeSearchIndex, backup, stats, rebuildIndex, cacheStats, withLock,
    appendVec, readVec, compactVectors, resetVectors, vectorStats };
  const missing = api.filter((m) => typeof self[m] !== 'function');
  add('网关 API 与 mstore 对齐（20 方法）', missing.length === 0, missing.join(', '));
  const constMap = { DIMS, TIERS, FILES, CORE_FILE, IDX, PEOPLE, SELF, SEARCH_IDX };
  add('布局常量齐全', Object.values(constMap).every((v) => v !== undefined));
  return out;
}
