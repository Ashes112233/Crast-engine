// storage/sqlite.mjs —— SQLite 后端（阶段2 · 真值源候选）。
// 【实验性 · 默认未启用】候选后端，主链路默认 backend=jsonl。
//
// 【定位】基于统一 MemoryStorage 接口（见 interface.mjs）的 SQLite 实现。阶段2 先把
//   后端本身做扎实：表结构、事务、批量查询、标记作废、JSONL→SQLite 迁移；不接入
//   主链路（默认仍是 jsonl），不破坏任何现有行为。阶段3 才会把 backend 切到 sqlite
//   并叠加 LanceDB 向量索引层（SQLite 为真值、LanceDB 只做检索索引）。
//
// 【为什么用 node:sqlite】Node 22 内置 DatabaseSync —— 嵌入式、零外部依赖、不需要
//   独立启动服务（符合迭代约束）；同步 API 正好匹配 storage 接口的同步签名。
//   若运行环境没有 node:sqlite（旧 Node），工厂会安全回退 jsonl，不会崩。
//
// 【真值源规则】写入顺序：先落本库（SQLite），成功后再考虑同步检索索引（阶段3）。
//   本后端把「一条记忆」的元数据拆成列（ID/时间戳/origin/情绪标签/遗忘权重/归档...），
//   原始记录整体存 body(JSON)。列用于批量查询、过滤、作废；body 用于无损还原记录。
//   这样既能结构化查询，又不丢任何旧字段 —— 向后兼容 JSONL 里的历史记录。
//
// 【f 参数语义】上层沿用 JSONL 的路径语义（如 'Memory/episodic.jsonl' /
//   'Memory/core.jsonl'）。本后端把路径解析成 (kind, tier) 两列来查询，兼容旧调用。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStorage } from './interface.mjs';

// node:sqlite 是实验特性：动态加载失败时给出明确错误，由工厂安全回退。
let DatabaseSync = null;
let sqliteLoadError = null;
try {
  const mod = await import('node:sqlite');
  DatabaseSync = mod.DatabaseSync || mod.default?.DatabaseSync || null;
  if (!DatabaseSync) sqliteLoadError = 'node:sqlite 模块未导出 DatabaseSync（需要 Node 22+）';
} catch (e) {
  sqliteLoadError = `node:sqlite 不可用：${e.message}`;
}

/** 后端默认配置（无配置/老仓库也安全）。 */
export const SQLITE_DEFAULTS = Object.freeze({
  file: 'Memory/memory.sqlite',   // 相对 SOUL_ROOT；真值源文件
  busyTimeoutMs: 3000,            // 并发写等待（SQLite 自带锁，无需外部 daemon）
  journalMode: 'WAL',             // WAL：读写并发更友好；崩溃可恢复
});

/** 表名前缀固定，便于将来同库扩展其它表（meta / vector_pending 等）。 */
const T_MEM = 'memories';
const T_META = 'memory_meta';

/** 把 JSONL 风格路径解析成 {kind, tier}。core 文件 → tier=core。 */
export function parseFile(f) {
  const base = String(f || '').split(/[\\/]/).pop().replace(/\.jsonl$/i, '');
  if (base === 'core' || String(f).includes('core.jsonl')) return { kind: null, tier: 'core' };
  return { kind: base || null, tier: null };
}

/** 从记录里提取情绪标签：优先 tags / emotion，其次按 intensity 粗分。 */
function emotionTags(rec) {
  const out = [];
  if (Array.isArray(rec?.emotions)) out.push(...rec.emotions.map(String));
  else if (Array.isArray(rec?.emotion)) out.push(...rec.emotion.map(String));
  else if (rec?.emotion) out.push(String(rec.emotion));
  if (typeof rec?.intensity === 'number') {
    if (rec.intensity >= 0.7) out.push('high-arousal');
    else if (rec.intensity <= 0.25) out.push('low-arousal');
  }
  return [...new Set(out.filter(Boolean))].join(',');
}

/**
 * 遗忘权重：把 intensity / recalled / ts / tier 折成一个可排序的保留分（0~1）。
 * 只作为元数据列供批量查询/衰减用；真正的遗忘语义仍在 memory.mjs（本后端不改上层）。
 */
function forgettingWeight(rec) {
  const intensity = Math.max(0, Math.min(1, Number(rec?.intensity) || 0));
  const recalled = Math.max(0, Number(rec?.recalled) || 0);
  const bump = Math.min(0.3, recalled * 0.05);
  const tierMult = rec?.tier === 'core' ? 1 : rec?.tier === 'long' ? 0.9 : 0.7;
  return Math.round(Math.min(1, (intensity * 0.7 + bump) * tierMult) * 10000) / 10000;
}

/** 稳定记忆 ID：优先 rec.id；否则 kind|ts|subject|text 的哈希（同一条记录跨迁移稳定）。 */
import nodeCrypto from 'node:crypto';
/** 稳定记忆 ID：优先 rec.id；否则 kind|ts|subject|text 的哈希（同一条记录跨迁移稳定）。 */
export function memoryId(rec, kind) {
  if (rec?.id) return String(rec.id);
  const raw = `${kind || rec?.kind || ''}|${rec?.ts || ''}|${rec?.subject || ''}|${rec?.text || rec?.who || rec?.trigger || ''}`;
  return 'm_' + nodeCrypto.createHash('sha1').update(raw).digest('hex').slice(0, 20);
}

function safeJSON(v, fallback) { try { return JSON.parse(v); } catch { return fallback; } }

export class SQLiteStorage extends MemoryStorage {
  /**
   * @param {{file?:string, root?:string, busyTimeoutMs?:number, journalMode?:string, create?:boolean}} config
   *   root 默认取 SOUL_ROOT 或本文件上两级（与 store.mjs 一致）。
   */
  constructor(config = {}) {
    super();
    if (!DatabaseSync) {
      const err = new Error(`[sqlite] 后端不可用：${sqliteLoadError}`);
      err.code = 'SQLITE_UNAVAILABLE';
      throw err;
    }
    const HERE = path.dirname(fileURLToPath(import.meta.url));
    const DEFAULT_ROOT = process.env.SOUL_ROOT ? path.resolve(process.env.SOUL_ROOT) : path.resolve(HERE, '../..');
    this.root = path.resolve(config.root || DEFAULT_ROOT);
    const f = config.file || SQLITE_DEFAULTS.file;
    this.dbPath = path.isAbsolute(f) ? f : path.join(this.root, f);
    this.busyTimeoutMs = Number(config.busyTimeoutMs) > 0 ? Number(config.busyTimeoutMs) : SQLITE_DEFAULTS.busyTimeoutMs;
    this.journalMode = /^(WAL|DELETE|TRUNCATE|MEMORY)$/i.test(config.journalMode || '') ? String(config.journalMode).toUpperCase() : SQLITE_DEFAULTS.journalMode;
    this._open(config.create !== false);
  }

  get name() { return 'sqlite'; }

  _open(create = true) {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
    this.db.exec(`PRAGMA journal_mode = ${this.journalMode};`);
    this.db.exec('PRAGMA synchronous = NORMAL;');
    if (create) this.createSchema();
  }

  /** 建表（幂等）。列设计：元数据可查询 + body 无损还原。 */
  createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${T_MEM} (
        id            TEXT PRIMARY KEY,
        kind          TEXT,
        tier          TEXT,
        ts            INTEGER NOT NULL,
        origin        TEXT,
        subject       TEXT,
        emotion_tags  TEXT,
        forget_weight REAL,
        archived      INTEGER NOT NULL DEFAULT 0,
        body          TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mem_kind_ts ON ${T_MEM}(kind, ts);
      CREATE INDEX IF NOT EXISTS idx_mem_tier ON ${T_MEM}(tier);
      CREATE INDEX IF NOT EXISTS idx_mem_origin ON ${T_MEM}(origin);
      CREATE INDEX IF NOT EXISTS idx_mem_archived ON ${T_MEM}(archived);
      CREATE TABLE IF NOT EXISTS ${T_META} (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    return { tables: [T_MEM, T_META], db: this.dbPath };
  }

  close() { try { this.db?.close(); } catch { /* 已关 */ } }

  // ---------------- 事务 ----------------
  /** 同步事务包装：fn 抛错自动回滚。不可重入（嵌套事务用 SAVEPOINT 由调用方自行处理）。 */
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  // ---------------- MemoryStorage 接口：行读写 ----------------
  /** 追加一条（UPSERT：同 id 覆盖，避免迁移/重复写入产生双份）。返回 id。 */
  append(f, rec) {
    const { kind, tier } = parseFile(f);
    // 【分区权威 = 文件类型，不是记录自带的 kind 字段】
    // JSONL 后端按"文件"分区：core.jsonl 是独立分区（tier='core'），其内部记录的自带 kind
    // 字段可能是 episodic/semantic/social（表示"这条核心记忆属于哪类"）。若照抄 rec.kind，
    // core 记录会被归进 kind='episodic' 等分组，导致 read('episodic.jsonl') 混入 core 记忆、
    // rewrite 误删 core。这里以文件类型为准：core 文件 → kind=null（tier='core' 唯一标识），
    // 七类文件 → kind=文件名；记录自带 kind 保留在 body 里，不丢失。
    const k = kind || null;
    const t = rec?.tier || tier || 'short';
    const id = memoryId(rec, k);
    const row = {
      id, kind: k, tier: t,
      ts: Number(rec?.ts) || Date.now(),
      origin: rec?.origin || null,
      subject: rec?.subject || null,
      emotion_tags: emotionTags(rec),
      forget_weight: forgettingWeight(rec),
      archived: rec?.archived ? 1 : 0,
      body: JSON.stringify(rec),
    };
    this.db.prepare(`
      INSERT INTO ${T_MEM}(id,kind,tier,ts,origin,subject,emotion_tags,forget_weight,archived,body)
      VALUES(@id,@kind,@tier,@ts,@origin,@subject,@emotion_tags,@forget_weight,@archived,@body)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind, tier=excluded.tier, ts=excluded.ts, origin=excluded.origin,
        subject=excluded.subject, emotion_tags=excluded.emotion_tags,
        forget_weight=excluded.forget_weight, archived=excluded.archived, body=excluded.body
    `).run(row);
    return id;
  }

  /** 读取：按 (kind,tier) 过滤，按 ts 升序，返回末尾 max 条的 body（与 JSONL read 语义一致）。 */
  read(f, max = Number.MAX_SAFE_INTEGER) {
    const { kind, tier } = parseFile(f);
    const where = [];
    const args = {};
    if (tier) { where.push('tier = @tier'); args.tier = tier; }
    if (kind) { where.push('kind = @kind'); args.kind = kind; }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const n = Number(max);
    const limited = Number.isFinite(n) && n >= 0;
    // 与 JSONL 的 slice(-max) 语义一致：取**末尾** n 条，且保持时间升序。
    // 做法：内层按 ts 降序取 n 条（拿到最新的 n 条），外层再翻回升序。
    const sql = limited
      ? `SELECT body FROM (
           SELECT ts, body FROM ${T_MEM} ${clause} ORDER BY ts DESC LIMIT ${Math.floor(n)}
         ) ORDER BY ts ASC`
      : `SELECT body FROM ${T_MEM} ${clause} ORDER BY ts ASC`;
    const rows = this.db.prepare(sql).all(args);
    return rows.map((r) => safeJSON(r.body, null)).filter(Boolean);
  }

  /**
   * 批量查询（阶段2 核心能力）：按结构化条件取记录，供上层/后续阶段做二次筛选。
   * @param {{kind?:string,tier?:string,origin?:string,subject?:string,archived?:0|1,
   *          minTs?:number,maxTs?:number,minWeight?:number,limit?:number,order?:'asc'|'desc'}} q
   */
  query(q = {}) {
    const where = [];
    const args = {};
    for (const key of ['kind', 'tier', 'origin', 'subject']) {
      if (q[key] != null) { where.push(`${key} = @${key}`); args[key] = String(q[key]); }
    }
    if (q.archived != null) { where.push('archived = @archived'); args.archived = q.archived ? 1 : 0; }
    if (Number.isFinite(q.minTs)) { where.push('ts >= @minTs'); args.minTs = q.minTs; }
    if (Number.isFinite(q.maxTs)) { where.push('ts <= @maxTs'); args.maxTs = q.maxTs; }
    if (Number.isFinite(q.minWeight)) { where.push('forget_weight >= @minWeight'); args.minWeight = q.minWeight; }
    if (q.emotion) { where.push("emotion_tags LIKE @emotion"); args.emotion = `%${String(q.emotion)}%`; }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const dir = String(q.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const limit = Number.isFinite(q.limit) && q.limit > 0 ? `LIMIT ${Math.floor(q.limit)}` : '';
    const rows = this.db.prepare(`SELECT id, body FROM ${T_MEM} ${clause} ORDER BY ts ${dir} ${limit}`).all(args);
    return rows.map((r) => ({ id: r.id, ...(safeJSON(r.body, {}) || {}) }));
  }

  /** 标记作废（阶段2 核心能力）：不是物理删除，archive=1，查询默认仍可取到但可过滤。 */
  markArchived(ids, archived = true) {
    const list = Array.isArray(ids) ? ids : [ids];
    const val = archived ? 1 : 0;
    let changed = 0;
    this.transaction(() => {
      const stmt = this.db.prepare(`UPDATE ${T_MEM} SET archived = @v WHERE id = @id`);
      for (const id of list) changed += stmt.run({ id: String(id), v: val }).changes || 0;
    });
    return { requested: list.length, changed };
  }

  /** 物理删除（谨慎；默认只标记作废，删除仅供显式清理）。 */
  remove(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    let changed = 0;
    this.transaction(() => {
      const stmt = this.db.prepare(`DELETE FROM ${T_MEM} WHERE id = @id`);
      for (const id of list) changed += stmt.run({ id: String(id) }).changes || 0;
    });
    return changed;
  }

  /** 整份重写：删除 (kind,tier) 下全部行，再批量插入（同事务，保证原子）。 */
  rewrite(f, rows) {
    const { kind, tier } = parseFile(f);
    const list = Array.isArray(rows) ? rows : [];
    return this.transaction(() => {
      if (tier) this.db.prepare(`DELETE FROM ${T_MEM} WHERE tier = @tier`).run({ tier });
      else if (kind) this.db.prepare(`DELETE FROM ${T_MEM} WHERE kind = @kind`).run({ kind });
      else this.db.exec(`DELETE FROM ${T_MEM}`);
      for (const rec of list) this.append(f, rec);
      return list.length;
    });
  }

  // ---------------- 索引 / 缓存：SQLite 真值源下用 meta 表或安全降级 ----------------
  loadIndex() {
    const row = this.db.prepare(`SELECT value FROM ${T_META} WHERE key = 'index'`).get();
    if (row) return safeJSON(row.value, {});
    // 首次：反推一份最小索引（counts 按 kind 统计）
    const counts = {};
    for (const r of this.db.prepare(`SELECT kind, COUNT(*) n FROM ${T_MEM} GROUP BY kind`).all()) {
      if (r.kind) counts[r.kind] = r.n;
    }
    const idx = { files: {}, counts, backend: 'sqlite', rebuiltAt: new Date().toISOString() };
    this.writeIndex(idx);
    return idx;
  }
  writeIndex(i) {
    this.db.prepare(`INSERT INTO ${T_META}(key,value) VALUES('index',@v)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run({ v: JSON.stringify(i) });
    return i;
  }
  bumpIndex(kind, n = 1) {
    const i = this.loadIndex();
    i.counts = i.counts || {};
    i.counts[kind] = (i.counts[kind] || 0) + n;
    this.writeIndex(i);
    return i;
  }
  fileOf(kind, tier) {
    if (tier === 'core') return 'Memory/core.jsonl';
    return `Memory/${kind}.jsonl`;
  }
  invalidate() { /* SQLite 无文件读缓存，空实现 */ }

  // 向量缓存：阶段2 不引入 LanceDB；用 meta 表存轻量特征索引占位，读回空集（安全降级）。
  readSearchIndex() {
    const row = this.db.prepare(`SELECT value FROM ${T_META} WHERE key = 'search_index'`).get();
    return { idx: row ? safeJSON(row.value, { v: 2, items: {} }) : { v: 2, items: {} }, migrated: 0 };
  }
  writeSearchIndex(idx) {
    this.db.prepare(`INSERT INTO ${T_META}(key,value) VALUES('search_index',@v)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run({ v: JSON.stringify(idx) });
  }
  appendVec() { return { vo: -1, vd: 0, deferred: true }; }  // 阶段3 由 LanceDB 接管
  readVec() { return null; }
  compactVectors() { return { ok: true, skipped: true, reason: 'sqlite 阶段2 不含向量压缩' }; }
  resetVectors() { /* 无向量文件 */ }
  vectorStats() { return { file: '(sqlite-meta)', bytes: 0, deferred: true }; }

  backup({ prefix = 'backup-auto', name = new Date().toISOString().slice(0, 10) } = {}) {
    const dir = path.join(this.root, 'Memory', `${prefix}-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'memory.sqlite');
    // SQLite 官方在线备份 API：一致性快照，比拷文件安全
    if (typeof this.db.backup === 'function') this.db.backup(dest);
    else fs.copyFileSync(this.dbPath, dest);
    return { dir: path.relative(this.root, dir).replace(/\\/g, '/'), copied: ['memory.sqlite'] };
  }

  stats() {
    const s = {};
    const tierCounts = { short: 0, long: 0, core: 0 };
    for (const r of this.db.prepare(`SELECT kind, tier, COUNT(*) n FROM ${T_MEM} GROUP BY kind, tier`).all()) {
      if (!r.kind) continue;
      s[r.kind] = (s[r.kind] || 0) + r.n;
      if (tierCounts[r.tier] != null) tierCounts[r.tier] += r.n;
    }
    s.core = this.db.prepare(`SELECT COUNT(*) n FROM ${T_MEM} WHERE tier='core'`).get().n;
    tierCounts.core = s.core;
    s.tiers = tierCounts;
    return s;
  }

  rebuildIndex() {
    const s = this.stats();
    const idx = { files: {}, counts: Object.fromEntries(Object.keys(s).filter((k) => k !== 'tiers' && k !== 'core').map((k) => [k, s[k]])), backend: 'sqlite', rebuiltAt: new Date().toISOString() };
    this.writeIndex(idx);
    return { tiers: s.tiers, counts: idx.counts, core: s.core, derivedCleared: [] };
  }

  cacheStats() {
    const total = this.db.prepare(`SELECT COUNT(*) n FROM ${T_MEM}`).get().n;
    return { backend: 'sqlite', db: this.dbPath, rows: total };
  }

  withLock(fn) {
    // SQLite 自身有写锁 + busy_timeout；事务已保证原子。这里直接执行，保持接口形状。
    return this.transaction(() => fn());
  }
}

/** 自检：node:sqlite 可用性 + 契约（root 由调用方给临时目录，避免污染真实库）。 */
export function selfCheck(root) {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('node:sqlite 可用', !!DatabaseSync, sqliteLoadError || 'DatabaseSync 已加载');
  if (DatabaseSync && root) {
    try {
      const s = new SQLiteStorage({ root });
      add('SQLiteStorage 可构造并建表', !!s.db, s.dbPath);
      s.close();
    } catch (e) {
      add('SQLiteStorage 可构造并建表', false, e.message);
    }
  }
  return out;
}

export { DatabaseSync, sqliteLoadError };
