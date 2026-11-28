// memory-store.mjs —— 记忆持久层（薄封装）。
//
// 目的不是换数据库，而是把「记忆到底存在哪、怎么读写」收在一处：
//   · store.mjs   —— Soul 根目录、JSON/JSONL 原子读写、日志
//   · flock.mjs   —— 跨进程文件锁
//   · memory.mjs  —— 语义：分层、遗忘、检索、打分
//   · 本文件      —— 上面三者之间的存储边界
//
// 约定（很重要）：
//   1) `Memory/*.jsonl` 是唯一真相；`index.json` 是统计，`search-index.json` 是特征缓存，
//      `vectors.bin` 是向量缓存。后三者随时可以从 JSONL 重建，丢了不丢记忆。
//   2) 向量缓存是 **append-only 二进制**：一条向量 1024×4=4096 字节，索引里只记
//      { vo: 字节偏移, vd: 维度, m: 模型 }。以前把 base64 向量塞进 search-index.json，
//      每 5 秒落盘一次就要整份重写（1 万条约 55MB 写放大）；现在落盘的是几十 KB 的
//      纯特征 JSON，向量只在新增/迁移时追加几 KB。
//   3) 读缓存按 mtime+size 失效。写操作一律主动失效，不依赖文件系统时间戳精度。
//
// 对外接口：append / read / rewrite / rebuildIndex / backup / stats / withLock，
// 以及检索缓存专用的 readSearchIndex / writeSearchIndex / appendVec / readVec /
// compactVectors / resetVectors。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readJSON, writeJSON, appendJSONL, readJSONL, log } from './store.mjs';
import { withFileLock } from './flock.mjs';
// 【阶段1 · 存储抽象层】同步轻量文件锁：只给 JSONL 写入的分片/锁开关用，
// 默认关闭时不会走到这里；整文件重量级重写仍走上面的 withFileLock（flock.mjs）。
import { withFileLockSync } from './storage/filelock-sync.mjs';

// ---------------- JSONL 后端开关（阶段1；默认全关 = 旧行为逐字节不变） ----------------
// 由 engine/storage/jsonl.mjs 构造后端时通过 configureJsonl() 注入。
// 这里给的是「无配置/老仓库」的默认值：分片关、锁关 → 下方 append/read/rewrite
// 直接走原来的 *Plain 实现，行为与封板版完全一致。
let jsonlCfg = { fileLock: false, sharding: false, shardBytes: 8 * 1024 * 1024 };

/** 注入 JSONL 后端开关（幂等）。未知字段忽略，保证旧配置也能安全调用。 */
export function configureJsonl(config = {}) {
  const c = config || {};
  jsonlCfg = {
    fileLock: c.fileLock === true,
    sharding: c.sharding === true,
    shardBytes: Number(c.shardBytes) > 1024 ? Number(c.shardBytes) : 8 * 1024 * 1024,
  };
  return { ...jsonlCfg };
}

/** 当前存储后端与 JSONL 开关状态（状态面板 / 自检用）。 */
export function backendInfo() {
  return {
    module: 'memory-store',
    jsonl: { ...jsonlCfg },
    effective: { fileLock: jsonlCfg.fileLock || jsonlCfg.sharding, sharding: jsonlCfg.sharding },
    note: 'sharding 开启时自动对分片写入加锁（防 roll 竞态）；默认两者皆关，行为同封板版。',
  };
}

// ---------------- 布局 ----------------
export const DIMS = {
  social: { name: '社会', hours: 730 * 24 },
  episodic: { name: '情景', hours: 30 * 24 },
  semantic: { name: '语义', hours: 180 * 24 },
  emotional: { name: '情绪', hours: 7 * 24 },
  behavioral: { name: '行为', hours: 365 * 24 },
  motivational: { name: '动机', hours: 60 * 24 },
  self: { name: '自我', hours: 30 * 24 },
};

export const TIERS = {
  short: { name: '短期', mult: 1 },
  long: { name: '长期', mult: 4 },
  core: { name: '核心', mult: 400 },
};

export const FILES = Object.fromEntries(Object.keys(DIMS).map((k) => [k, `Memory/${k}.jsonl`]));
export const CORE_FILE = 'Memory/core.jsonl';
export const IDX = 'Memory/index.json';
export const PEOPLE = 'Memory/people.json';
export const SELF = 'Memory/self.json';
export const SEARCH_IDX = 'Memory/search-index.json';
export const VECTORS_BIN = 'Memory/vectors.bin';

const ALL = Number.MAX_SAFE_INTEGER;
const abs = (f) => (path.isAbsolute(f) ? f : path.join(ROOT, f));
const rel = (f) => (path.isAbsolute(f) ? path.relative(ROOT, f).replace(/\\/g, '/') : f);

// ---------------- index.json（统计，不是真相） ----------------
// fileOf() 每次召回都要问一次路径；给这份小索引加 1 秒缓存，避免同一轮里反复读盘。
let indexCache = null;
let indexCacheAt = 0;

/** counts 记的是累计写入过多少条，不是现存条数（见 memory.mjs 的说明） */
export function loadIndex() {
  if (indexCache && Date.now() - indexCacheAt < 1000) return indexCache;
  let i = readJSON(IDX, null);
  if (!i || !i.files) {
    i = { ...(i || {}), files: { ...FILES }, counts: {}, dims: DIMS, tiers: TIERS };
    writeJSON(IDX, i);
  } else {
    i.files = { ...FILES, ...(i.files || {}) };
    i.dims = DIMS;
    i.tiers = TIERS;
    i.retention = i.retention || {};
    const TARGET_LONGEVITY = 3;
    if (i.retention.longevity !== TARGET_LONGEVITY) {
      i.retention.longevity = TARGET_LONGEVITY;
      i.retention.note = '人类艾宾浩斯曲线 ×3（从 ×5 调低）';
      writeJSON(IDX, i);
    }
  }
  indexCache = i;
  indexCacheAt = Date.now();
  return i;
}

export function writeIndex(i) {
  writeJSON(IDX, i);
  indexCache = i;
  indexCacheAt = Date.now();
  return i;
}

export function bumpIndex(kind, n = 1) {
  const i = loadIndex();
  i.counts = i.counts || {};
  i.counts[kind] = (i.counts[kind] || 0) + n;
  writeIndex(i);
  return i;
}

export function fileOf(kind, tier) {
  if (tier === 'core') return CORE_FILE;
  return loadIndex().files?.[kind] || `Memory/${kind}.jsonl`;
}

// ---------------- JSONL 读（带 mtime+size 缓存） ----------------
// 以前每次 recall 都要把七个 JSONL 重新从磁盘读一遍再 JSON.parse；
// 记忆文件只在写入时变，读缓存按 mtime+size 判定，命中就零 IO。
const readCache = new Map();   // rel → { mtimeMs, size, rows }

export function invalidate(f) { readCache.delete(rel(f)); }

/** 原样保留的读实现（分片关时 read() 直接走这里，逐字节兼容封板版）。 */
function readPlain(f, max = ALL) {
  const r = rel(f);
  const full = abs(r);
  let st;
  try { st = fs.statSync(full); } catch { readCache.delete(r); return []; }
  let c = readCache.get(r);
  if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
    c = { mtimeMs: st.mtimeMs, size: st.size, rows: readJSONL(r, ALL) };
    readCache.set(r, c);
  }
  return max >= c.rows.length ? c.rows.slice() : c.rows.slice(-max);
}

/** 原样保留的追加实现（缓存命中时就地补上，避免「写一行 → 下次又整份重读」）。 */
function appendPlain(f, rec) {
  const r = rel(f);
  appendJSONL(r, rec);
  const c = readCache.get(r);
  if (!c) return;
  c.rows.push({ ...rec });
  try {
    const st = fs.statSync(abs(r));
    c.mtimeMs = st.mtimeMs;
    c.size = st.size;
  } catch { invalidate(r); }
}

/** 原样保留的整份原子重写（先 .tmp 再 rename，断电不留半行；写完同步读缓存）。 */
function rewritePlain(f, rows) {
  const full = abs(f);
  const list = Array.isArray(rows) ? rows : [];
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, list.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, full);
  try {
    const st = fs.statSync(full);
    readCache.set(rel(full), { mtimeMs: st.mtimeMs, size: st.size, rows: list.slice() });
  } catch { invalidate(full); }
}

// ---------------- 分片 + 轻量锁包装（阶段1；默认关闭） ----------------
// 分片命名：<base>.0001.jsonl、<base>.0002.jsonl … 与 <base>.jsonl（活跃片）同目录。
//   · 活跃片始终是主文件 f；超过 shardBytes 时 rename 成下一编号片，再开新的主文件。
//   · 读按编号升序拼接所有片，最后拼活跃片 → 时间顺序不变，max 语义不变。
//   · 分片模式自动带轻量文件锁（roll + append 同一临界区），防止并发 roll 竞态。

/** 列出 f 的所有已封存分片，按编号升序（不含活跃片 f）。 */
function shardFiles(f) {
  const full = abs(f);
  const dir = path.dirname(full);
  const base = path.basename(full).replace(/\.jsonl$/i, '');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .map((n) => {
      const m = n.match(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d{4})\\.jsonl$`));
      return m ? { n, idx: Number(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => path.join(dir, x.n));
}

/** 把活跃片 f 封存成下一编号分片（调用方须已持 f 的锁）。 */
function rollShardLocked(f) {
  const full = abs(f);
  let size = 0;
  try { size = fs.statSync(full).size; } catch { return; }
  if (size < jsonlCfg.shardBytes) return;
  const parts = shardFiles(f);
  const next = parts.length
    ? Math.max(...parts.map((p) => Number(path.basename(p).match(/\.(\d{4})\.jsonl$/)?.[1] || 0))) + 1
    : 1;
  const target = path.join(path.dirname(full), `${path.basename(full).replace(/\.jsonl$/i, '')}.${String(next).padStart(4, '0')}.jsonl`);
  fs.renameSync(full, target);
  readCache.delete(rel(f));   // 活跃片已换，旧缓存作废
}

/** 读：分片关 → 原实现；分片开 → 拼所有分片 + 活跃片，再取末尾 max 条。 */
export function read(f, max = ALL) {
  if (!jsonlCfg.sharding) return readPlain(f, max);
  const rows = [];
  for (const sf of shardFiles(f)) rows.push(...readJSONL(rel(sf), ALL));
  rows.push(...readJSONL(rel(f), ALL));
  return max >= rows.length ? rows : rows.slice(-max);
}

/** 追加：分片关 → 原实现；锁开 → 临界区内追加；分片开 → 临界区内 roll + 追加。 */
export function append(f, rec) {
  if (jsonlCfg.sharding) {
    return withFileLockSync(abs(f), () => { rollShardLocked(f); appendPlain(f, rec); });
  }
  if (jsonlCfg.fileLock) return withFileLockSync(abs(f), () => appendPlain(f, rec));
  return appendPlain(f, rec);
}

/** 整份重写：分片关 → 原实现；锁开 → 临界区内重写。
 *  分片开时：把 rows 全部写回活跃片并清空旧分片（整理/撤回本就是低频，没必要留碎片）。 */
export function rewrite(f, rows) {
  if (jsonlCfg.sharding) {
    return withFileLockSync(abs(f), () => {
      for (const sf of shardFiles(f)) {
        try { fs.rmSync(sf, { force: true }); } catch { /* 删不掉留待巡检 */ }
        readCache.delete(rel(sf));
      }
      rewritePlain(f, rows);
    });
  }
  if (jsonlCfg.fileLock) return withFileLockSync(abs(f), () => rewritePlain(f, rows));
  return rewritePlain(f, rows);
}

// ---------------- 向量缓存：append-only 二进制 ----------------
let vecBuf = null;
let vecCheckedAt = 0;

function vecAbs() { return path.join(ROOT, VECTORS_BIN); }

function vecBuffer() {
  const f = vecAbs();
  let size = 0;
  try { size = fs.statSync(f).size; } catch { vecBuf = Buffer.alloc(0); return vecBuf; }
  // 别的进程（CLI / 第二个实例）也可能追加；每 500ms 校一次长度即可，
  // 同进程自己的 append 会直接更新 vecBuf，不用走这里。
  if (!vecBuf || (Date.now() - vecCheckedAt > 500 && vecBuf.length !== size)) {
    try { vecBuf = fs.readFileSync(f); } catch { vecBuf = Buffer.alloc(0); }
    vecCheckedAt = Date.now();
  }
  return vecBuf;
}

/** 追加一条向量，返回它在文件里的字节偏移与维度 */
export function appendVec(v) {
  const arr = v instanceof Float32Array ? v : new Float32Array(v);
  const chunk = Buffer.from(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  const f = vecAbs();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const before = fs.existsSync(f) ? fs.statSync(f).size : 0;
  fs.appendFileSync(f, chunk);
  if (vecBuf && vecBuf.length === before) vecBuf = Buffer.concat([vecBuf, chunk]);
  else vecBuf = null;
  vecCheckedAt = 0;
  return { vo: before, vd: arr.length };
}

/** 按偏移取回向量；越界/文件被清过一律返回 null，交给上层重新 embed */
export function readVec(vo, vd) {
  if (!Number.isInteger(vo) || vo < 0 || !Number.isInteger(vd) || vd <= 0) return null;
  const buf = vecBuffer();
  if (vo + vd * 4 > buf.length) return null;
  const off = buf.byteOffset + vo;
  if (off % 4 === 0) return new Float32Array(buf.buffer, off, vd);
  const copy = Buffer.from(buf.subarray(vo, vo + vd * 4));
  return new Float32Array(copy.buffer, copy.byteOffset, vd);
}

function legacyVec(b64) {
  const b = Buffer.from(String(b64), 'base64');
  const copy = new Uint8Array(b.length);
  copy.set(b);
  return new Float32Array(copy.buffer, 0, Math.floor(b.length / 4));
}

/**
 * 读检索索引，顺手把老格式的 base64 向量迁移进二进制文件。
 * 迁移只搬字节、不重算模型，老部署第一次启动后索引立刻瘦身。
 */
export function readSearchIndex() {
  let idx;
  try { idx = readJSON(SEARCH_IDX, null) || { v: 2, items: {} }; } catch { idx = { v: 2, items: {} }; }
  if (!idx.items) idx.items = {};
  let migrated = 0;
  for (const it of Object.values(idx.items)) {
    if (!it || !it.e) continue;
    const v = legacyVec(it.e);
    if (!v.length) { delete it.e; continue; }
    const { vo, vd } = appendVec(v);
    it.vo = vo;
    it.vd = vd;
    if (!it.m) it.m = 'legacy';
    delete it.e;
    migrated++;
  }
  if (migrated) log('memory', `向量缓存迁移：${migrated} 条 base64 → append-only 二进制`);
  return { idx, migrated };
}

export function writeSearchIndex(idx) {
  const full = path.join(ROOT, SEARCH_IDX);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(idx), 'utf8');
  fs.renameSync(tmp, full);
}

/**
 * 压缩向量文件：索引 GC 删掉的条目会留下再也不会被读到的字节。
 * 只有垃圾占比超过 1/4 时才值得重写（否则宁可留着，追加比整份重写便宜）。
 */
export function compactVectors(items) {
  const live = Object.values(items).filter((it) => it && Number.isInteger(it.vo) && Number.isInteger(it.vd));
  const before = (() => { try { return fs.statSync(vecAbs()).size; } catch { return 0; } })();
  const used = live.reduce((n, it) => n + it.vd * 4, 0);
  if (!before || before - used < before / 4) return { ok: true, skipped: true, before, after: before };
  const tmp = vecAbs() + '.tmp';
  const chunks = [];
  let off = 0;
  for (const it of live) {
    const v = readVec(it.vo, it.vd);
    if (!v) { delete it.vo; delete it.vd; delete it.m; continue; }
    const b = Buffer.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    chunks.push(b);
    it.vo = off;
    off += b.length;
  }
  fs.writeFileSync(tmp, Buffer.concat(chunks));
  fs.renameSync(tmp, vecAbs());
  vecBuf = null;
  vecCheckedAt = 0;
  return { ok: true, skipped: false, before, after: off, kept: chunks.length };
}

export function resetVectors() {
  try { fs.rmSync(vecAbs(), { force: true }); } catch { /* 文件不存在也算清掉 */ }
  vecBuf = null;
  vecCheckedAt = 0;
}

export function vectorStats() {
  let bytes = 0;
  try { bytes = fs.statSync(vecAbs()).size; } catch { /* 还没建 */ }
  return { file: VECTORS_BIN, bytes, cachedInMemory: vecBuf ? vecBuf.length : 0 };
}

// ---------------- 备份 / 统计 / 重建 / 锁 ----------------
const DEFAULT_BACKUP_FILES = [
  CORE_FILE, IDX, PEOPLE, SELF,
  'Memory/episodic.jsonl', 'Memory/semantic.jsonl', 'Memory/social.jsonl',
  'Memory/behavioral.jsonl', 'Memory/motivational.jsonl',
];

/** 备份只拷「真相」文件；派生的检索特征和向量缓存丢了能重建，不占备份空间。 */
export function backup({ prefix = 'backup-auto', name = new Date().toISOString().slice(0, 10), keep = 4, files = DEFAULT_BACKUP_FILES } = {}) {
  const dirRel = `Memory/${prefix}-${name}`;
  const dir = path.join(ROOT, dirRel);
  const memDir = path.join(ROOT, 'Memory');
  fs.mkdirSync(dir, { recursive: true });
  const copied = [];
  for (const f of files) {
    const src = path.join(ROOT, f);
    if (!fs.existsSync(src)) continue;
    fs.copyFileSync(src, path.join(dir, path.basename(f)));
    copied.push(path.basename(f));
  }
  if (keep > 0 && fs.existsSync(memDir)) {
    const autos = fs.readdirSync(memDir).filter((d) => d.startsWith(`${prefix}-`)).sort();
    for (const old of autos.slice(0, Math.max(0, autos.length - keep))) {
      try { fs.rmSync(path.join(memDir, old), { recursive: true, force: true }); } catch { /* 删不掉就留着 */ }
    }
  }
  return { dir: dirRel, copied };
}

/** 状态面板用的实时条数；走读缓存，不再每个文件 readFileSync 两遍。 */
export function stats() {
  const s = {};
  const tierCounts = { short: 0, long: 0, core: 0 };
  for (const k of Object.keys(DIMS)) {
    const rows = read(fileOf(k), ALL);
    s[k] = rows.length;
    for (const rec of rows) {
      const t = rec?.tier || 'short';
      if (tierCounts[t] != null) tierCounts[t] += 1;
      else tierCounts.short += 1;
    }
  }
  s.core = read(CORE_FILE, ALL).length;
  tierCounts.core = s.core;
  s.tiers = tierCounts;
  return s;
}

/**
 * 从 JSONL 真相反推统计，并清掉全部派生缓存。
 * 用于「索引坏了 / 换过 embedding 模型 / 手工改过记忆文件」之后恢复：
 * 不碰记忆内容，下一次检索会重新增量补特征与向量。
 */
export function rebuildIndex() {
  const i = loadIndex();
  const s = stats();
  i.files = { ...FILES, ...(i.files || {}) };
  i.dims = DIMS;
  i.tiers = TIERS;
  i.tierCounts = s.tiers;
  i.rebuiltAt = new Date().toISOString();
  // counts 仍是历史累计写入数，刻意不重算（见 loadIndex 上方说明）
  writeIndex(i);
  writeSearchIndex({ v: 2, items: {} });
  resetVectors();
  for (const k of Object.keys(DIMS)) invalidate(fileOf(k));
  invalidate(CORE_FILE);
  return { tiers: s.tiers, counts: Object.fromEntries(Object.keys(DIMS).map((k) => [k, s[k]])), core: s.core, derivedCleared: [SEARCH_IDX, VECTORS_BIN] };
}

/** 整文件重写类操作的跨进程锁（consolidate / 清空 / 熵压缩） */
export function withLock(fn) { return withFileLock(path.join(ROOT, IDX), fn); }

export function cacheStats() {
  let rows = 0;
  for (const c of readCache.values()) rows += c.rows.length;
  return { files: readCache.size, rows, vectors: vectorStats() };
}
