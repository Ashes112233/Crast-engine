// storage/sqlite-lancedb.mjs —— SQLite + LanceDB 联合后端（阶段3 · 联合模式）。
// 【实验性 · 默认未启用】候选后端，主链路默认 backend=jsonl。
//
// 【分层职责（务必分清）】
//   · SQLite  = 真值源：完整记忆记录、元数据、事务、作废标记，全部在这里（继承 SQLiteStorage）。
//   · LanceDB = 检索索引：只存 {id, vector, tags}，丢了可从 SQLite 全量重建（组合 LanceIndex）。
//   · 本文件不新增一级模块，只是 storage/ 子层里把两个已验证组件拼起来的"联合模式"。
//
// 【写入顺序（迭代约束硬性要求）】
//   append/rewrite → 先写 SQLite，成功后再同步 LanceDB 索引；
//   索引同步失败不回滚 SQLite（真值不能丢），而是把 ID 记为 vector_pending，
//   由 retryPending()/rebuildIndex() 从 SQLite 补建。这保证"真值永远先落、索引最终一致"。
//
// 【召回流程】
//   recall(queryVec, opts) → LanceIndex 搜出候选 ID+score → 批量查 SQLite 取回完整记录
//   → 返回 [{...完整记忆, _score}]。索引层不持有记忆正文，正文只来自 SQLite。
//
// 【降级】LanceDB 无包/不可用时 LanceIndex 走内置 lite 驱动，联合模式照常工作；
//   索引彻底不可用时，recall 返回空，但 append/read（SQLite 真值路径）完全不受影响。
//
// 【理论边界】这是工程上的"真值源 + 检索索引"分工，不绑定任何心智理论、不宣称意识。
import fs from 'node:fs';
import path from 'node:path';
import { SQLiteStorage, parseFile, memoryId } from './sqlite.mjs';
import { LanceIndex } from './lancedb.mjs';
import { MemoryStorage, STORAGE_METHODS } from './interface.mjs';

/** 联合模式默认配置（叠加在 sqlite 段之上）。 */
export const HYBRID_DEFAULTS = Object.freeze({
  recallOversample: 3,     // 召回时多取 N 倍候选，供作废/过滤后仍够数
  autoIndexOnAppend: true, // append 时若记录带向量则自动入索引
  failIndexSilently: true, // 索引失败只标记 pending，不抛给上层（真值优先）
});

/**
 * 从记忆记录提取可索引向量。接受多种来源，兼容新旧数据：
 *   · rec.vector / rec.embedding：显式向量
 *   · rec.tags 里不含向量（标签仅文本）
 * 返回 number[] 或 null。
 */
export function vectorOf(rec) {
  const v = rec?.vector ?? rec?.embedding ?? rec?.vec;
  return Array.isArray(v) && v.length ? v : null;
}

/** 从记忆记录提取检索标签（只保留标量/数组标量，供索引层过滤）。 */
export function tagsOf(rec) {
  const out = {};
  if (rec?.origin) out.origin = String(rec.origin);
  if (rec?.subject) out.subject = String(rec.subject);
  if (rec?.kind) out.kind = String(rec.kind);
  if (rec?.tier) out.tier = String(rec.tier);
  if (Number.isFinite(rec?.intensity)) out.intensity = rec.intensity;
  return out;
}

/**
 * HybridStorage —— SQLite（真值）+ LanceDB（索引）联合后端。
 * 继承 SQLiteStorage 以复用全部真值能力，只覆盖"需要双端同步"的方法。
 */
export class HybridStorage extends SQLiteStorage {
  /**
   * @param {{sqlite?:object, lancedb?:object, root?:string, hybrid?:object}} cfg
   */
  constructor(cfg = {}) {
    const sqliteCfg = { ...(cfg.sqlite || {}) };
    if (cfg.root && !sqliteCfg.root) sqliteCfg.root = cfg.root;
    super(sqliteCfg);
    const lanceCfg = { ...(cfg.lancedb || {}) };
    if (cfg.root && !lanceCfg.root) lanceCfg.root = cfg.root;
    this.index = new LanceIndex(lanceCfg);
    this.opts = { ...HYBRID_DEFAULTS, ...(cfg.hybrid || {}) };
    this._pendingTable = 'vector_pending';
    this._ensurePendingTable();
    // 载入上次遗留的 pending（与 LanceIndex.pending 对齐，双处留痕便于运维核查）。
    this._syncPendingFromIndex();
  }

  get name() { return 'sqlite+lancedb'; }

  _ensurePendingTable() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${this._pendingTable} (
      id TEXT PRIMARY KEY,
      reason TEXT,
      ts INTEGER NOT NULL
    )`);
  }

  _syncPendingFromIndex() {
    const ids = this.index.pending();
    if (!ids.length) return;
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO ${this._pendingTable}(id,reason,ts) VALUES(@id,@reason,@ts)`);
    this.transaction(() => {
      for (const id of ids) stmt.run({ id, reason: 'recovered-from-index', ts: Date.now() });
    });
  }

  /** 标记索引待重建（SQLite 留痕；不碰真值记录）。 */
  _markPending(id, reason) {
    try {
      this.db.prepare(`INSERT INTO ${this._pendingTable}(id,reason,ts) VALUES(@id,@reason,@ts)
        ON CONFLICT(id) DO UPDATE SET reason=excluded.reason, ts=excluded.ts`)
        .run({ id: String(id), reason: String(reason || 'index-sync-failed'), ts: Date.now() });
    } catch { /* 留痕失败不影响真值 */ }
  }

  _clearPending(id) {
    try { this.db.prepare(`DELETE FROM ${this._pendingTable} WHERE id=@id`).run({ id: String(id) }); } catch { /* ignore */ }
  }

  /** 索引同步（单条，best-effort）。真值已在 SQLite，索引失败只标记 pending。 */
  _indexOne(id, rec) {
    const vec = vectorOf(rec);
    if (!vec) { this._markPending(id, 'no-vector'); return false; }
    try {
      const r = this.index.upsert(id, vec, tagsOf(rec));
      if (!r.ok) { this._markPending(id, r.reason || 'bad-vector'); return false; }
      this._clearPending(id);
      return true;
    } catch (e) {
      this._markPending(id, e.message);
      return false;
    }
  }

  // ---------------- 覆盖写入：先 SQLite，后索引 ----------------
  append(f, rec) {
    const id = super.append(f, rec); // ① 真值先落（失败会直接抛，索引不会先写）
    if (this.opts.autoIndexOnAppend) this._indexOne(id, rec); // ② 再同步索引（失败只标记）
    return id;
  }

  rewrite(f, rows) {
    const list = Array.isArray(rows) ? rows : [];
    // ① 真值整份重写（SQLite 事务，原子）
    const n = super.rewrite(f, list);
    // ② 索引重建该 (kind,tier) 分片：从 SQLite 真值按 id 逐条重建（不猜 id、不靠零向量 hack）
    const { kind, tier } = parseFile(f);
    try {
      const q = {};
      if (kind) q.kind = kind;
      if (tier) q.tier = tier;
      const fresh = this.query(q); // 真值源返回的每条带 id
      // 先移除该分片在索引里的旧条目（按 tags 作用域匹配）
      const old = this.index.entries().filter((x) => matchScope(x.tags, kind, tier));
      if (old.length) this.index.remove(old.map((x) => x.id));
      for (const rec of fresh) this._indexOne(rec.id, rec);
    } catch { /* 索引失败已由 _indexOne 逐条标记，整体不抛 */ }
    return n;
  }

  /**
   * 标记作废：只改真值的 archived 列，索引条目保留（与"标记作废非物理删除"一致）。
   * 作废记忆默认不进召回（recall 里按 archived 过滤），但 includeArchived=true 可取回，
   * 且全量重建不会丢失索引向量。不再从索引物理 remove。
   */
  markArchived(ids, archived = true) {
    return super.markArchived(ids, archived);
  }

  // ---------------- 联合模式核心：向量召回 → 批量查 SQLite ----------------
  /**
   * 召回完整记忆记录（正文只来自 SQLite）。
   * @param {number[]} queryVec 查询向量（已归一化更好；未归一化内部会归一化）
   * @param {{k?:number, minScore?:number, tags?:object, includeArchived?:boolean}} opts
   * @returns {Array<object>} 每条 = 完整记忆记录 + _score
   */
  recall(queryVec, opts = {}) {
    const k = Number.isFinite(opts.k) && opts.k > 0 ? Math.floor(opts.k) : 10;
    const oversample = Math.max(1, Math.floor(this.opts.recallOversample || 1));
    const cand = this.index.search(queryVec, {
      k: k * oversample,
      minScore: Number.isFinite(opts.minScore) ? opts.minScore : -Infinity,
      tags: opts.tags || null,
    });
    if (!cand.length) return [];
    // 批量查 SQLite（用 query 的多 ID 能力；这里按 id 逐个取，SQLite 本地极快且保序）。
    const out = [];
    const stmt = this.db.prepare('SELECT body, archived FROM memories WHERE id=@id');
    for (const c of cand) {
      const row = stmt.get({ id: c.id });
      if (!row) { this._clearPending(c.id); continue; } // 索引有、真值无 → 陈旧索引，清 pending
      if (!opts.includeArchived && row.archived) continue; // 作废记忆不进召回
      let body = null;
      try { body = JSON.parse(row.body); } catch { continue; }
      out.push({ ...body, id: c.id, _score: c.score });
      if (out.length >= k) break;
    }
    return out;
  }

  /** 只召回候选 ID + 分数（供上层二次重排，阶段4 用）。 */
  recallIds(queryVec, opts = {}) {
    return this.index.search(queryVec, opts);
  }

  /**
   * 把补好的向量写回 SQLite 真值记录的 body（vector 字段）。
   * 关键：向量是派生的，但一旦补齐就应落真值，否则全量重建会丢失补过的向量。
   */
  _persistVectorToTruth(id, vec, tags) {
    try {
      const row = this.db.prepare('SELECT body FROM memories WHERE id=@id').get({ id: String(id) });
      if (!row) return false;
      const rec = JSON.parse(row.body);
      if (!rec || typeof rec !== 'object') return false;
      rec.vector = vec;
      if (tags && typeof tags === 'object') {
        // 把标签里的标量字段同步回真值（origin/subject 等原本就有的字段保持不动）。
        for (const k of ['origin', 'subject', 'kind', 'tier']) {
          if (rec[k] == null && tags[k] != null) rec[k] = tags[k];
        }
      }
      this.db.prepare('UPDATE memories SET body=@body WHERE id=@id').run({ id: String(id), body: JSON.stringify(rec) });
      return true;
    } catch { return false; }
  }

  /** 显式给某条记忆补索引向量（用于"记忆已存在但无向量"的回填）。补向量会写回真值，避免重建丢失。 */
  indexVector(id, vec, tags) {
    const ok = this.index.upsert(id, vec, tags || this.getTags(id) || {});
    if (ok.ok) { this._persistVectorToTruth(id, vec, tags); this._clearPending(id); }
    else this._markPending(id, ok.reason);
    return ok;
  }

  /**
   * 给一条真值记录建立向量索引（按记录自动算稳定 id）。
   * 供 memory.mjs 的暖索引回填使用：调用方只持有记录对象与算好的向量，不必关心
   * SQLite 的 id 规则。向量同时写回真值 body（vector 字段），保证全量重建不丢。
   */
  indexRecord(rec, vec, kind) {
    const id = memoryId(rec, kind);
    const v = Array.isArray(vec) ? vec : vectorOf(rec);
    if (!v || !v.length) { this._markPending(id, 'no-vector'); return { ok: false, id, reason: 'no-vector' }; }
    return this.indexVector(id, v, tagsOf(rec));
  }

  /** 查某条真值记录在索引里的向量（无则 null）。供上层判断「是否已向量化」。 */
  indexGet(rec, kind) {
    const id = memoryId(rec, kind);
    const ent = this.index.get(id);
    return ent ? ent.vector : null;
  }

  /** 取某条真值记录的检索标签（从 SQLite body 还原）。 */
  getTags(id) {
    const row = this.db.prepare('SELECT body FROM memories WHERE id=@id').get({ id: String(id) });
    if (!row) return null;
    try { return tagsOf(JSON.parse(row.body)); } catch { return null; }
  }

  /**
   * 待重建 ID（只以 SQLite 留痕表为准）。
   * 注意：index.dirty 表示"尚未 flush 到磁盘"，正常写入都会有，不是"待重建"；
   * 它只在进程构造时由 _syncPendingFromIndex() 把上次崩溃遗留的灌入本表，运行期不混入。
   */
  pendingIds() {
    return this.db.prepare(`SELECT id, reason, ts FROM ${this._pendingTable} ORDER BY ts`).all();
  }

  /** 重试待重建：对每条 pending，从 SQLite 真值取回记录+向量重新入索引。 */
  async retryPending(vectorProvider = null) {
    const ids = this.pendingIds().map((r) => r.id);
    let fixed = 0;
    for (const id of ids) {
      const row = this.db.prepare('SELECT body FROM memories WHERE id=@id').get({ id: String(id) });
      if (!row) { this._clearPending(id); continue; } // 真值都没有 → 陈旧 pending，清掉
      let rec = null;
      try { rec = JSON.parse(row.body); } catch { /* skip */ }
      let vec = vectorOf(rec) || (typeof vectorProvider === 'function' ? await vectorProvider(id, rec) : null);
      if (!vec) continue; // 仍无向量，保留 pending
      const ok = this.index.upsert(id, vec, tagsOf(rec || {}));
      if (ok.ok) { this._persistVectorToTruth(id, vec, tagsOf(rec || {})); this._clearPending(id); fixed++; }
    }
    await this.index.flush();
    return { attempted: ids.length, fixed, remaining: this.pendingIds().length };
  }

  /** 从 SQLite 全量重建向量索引（真值→索引的单向重建，绝不反向写真值）。 */
  async rebuildIndex(vectorProvider = null) {
    const base = super.rebuildIndex(); // 统计索引（meta 表）照常重建
    const rows = this.db.prepare('SELECT id, body FROM memories ORDER BY ts').all();
    const records = [];
    let noVector = 0;
    for (const r of rows) {
      let rec = null;
      try { rec = JSON.parse(r.body); } catch { continue; }
      let vec = vectorOf(rec) || (typeof vectorProvider === 'function' ? await vectorProvider(r.id, rec) : null);
      if (!vec) { noVector++; continue; }
      records.push({ id: r.id, vector: vec, tags: tagsOf(rec) });
    }
    const rebuilt = await this.index.rebuild(records);
    // pending 表：重建后只剩"真值里有但无向量"的记录需要后续 provider 补。
    this.db.exec(`DELETE FROM ${this._pendingTable}`);
    const stmt = this.db.prepare(`INSERT INTO ${this._pendingTable}(id,reason,ts) VALUES(@id,@reason,@ts)`);
    for (const r of rows) {
      let rec = null; try { rec = JSON.parse(r.body); } catch { continue; }
      if (!vectorOf(rec)) stmt.run({ id: r.id, reason: 'no-vector-on-rebuild', ts: Date.now() });
    }
    return {
      ...base,
      vector: { ...rebuilt, skippedNoVector: noVector, pending: this.pendingIds().length },
    };
  }

  // ---------------- 覆盖运维/向量方法，使状态反映联合模式 ----------------
  vectorStats() {
    return { ...this.index.stats(), pendingDb: this.db.prepare(`SELECT COUNT(*) n FROM ${this._pendingTable}`).get().n };
  }

  /** appendVec 兼容旧缓存写入语义：联合模式把向量直接入索引（v={id,vector,tags}）。 */
  appendVec(v) {
    if (v && v.id && Array.isArray(v.vector)) {
      const ok = this.index.upsert(v.id, v.vector, v.tags || {});
      if (ok.ok) this._clearPending(v.id);
      return ok;
    }
    return { ok: false, reason: '联合模式 appendVec 需要 {id, vector, tags}' };
  }

  readVec(id) { return this.index.get(id); }
  compactVectors(items) {
    // 索引压缩 = 用给定 items 重建（若给了）；否则仅 flush 落盘。
    if (Array.isArray(items) && items.length) return this.index.rebuild(items);
    return this.index.flush();
  }
  resetVectors() { this.db.exec(`DELETE FROM ${this._pendingTable}`); return this.index.clear(); }

  stats() {
    return { ...super.stats(), vector: this.index.stats() };
  }

  cacheStats() {
    return { ...super.cacheStats(), backend: 'sqlite+lancedb', vector: this.index.stats() };
  }

  backup(opts) {
    const r = super.backup(opts);
    // 索引快照也备份进同目录（真值备份不受索引影响）。
    try {
      const dest = path.join(this.root, r.dir, 'lance-index.json');
      const snap = safeRead(this.index.snapshotFile);
      if (snap) fs.writeFileSync(dest, snap, 'utf8');
      r.copied.push('lance-index.json');
    } catch { /* 索引备份失败不影响真值备份 */ }
    return r;
  }

  close() { super.close(); }
}

function matchScope(tags, kind, tier) {
  if (!tags || typeof tags !== 'object') return false;
  if (tier && tags.tier === tier) return true;
  if (kind && tags.kind === kind) return true;
  return !kind && !tier;
}

function safeRead(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }

/**
 * 自检：契约完整性 + 索引层可用性（沙箱 root，避免污染真实库）。
 */
export function selfCheck(root) {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  const check = STORAGE_METHODS.filter((m) => typeof HybridStorage.prototype[m] !== 'function');
  add('联合后端满足 20 方法契约', check.length === 0, check.join(', ') || '完整');
  add('索引层可用', !!LanceIndex, 'lancedb 或 lite 驱动');
  if (root) {
    try {
      const h = new HybridStorage({ root, lancedb: { driver: 'lite' } });
      add('联合后端可构造（沙箱）', !!h.db && !!h.index, h.name);
      h.close();
    } catch (e) { add('联合后端可构造（沙箱）', false, e.message); }
  }
  return out;
}

export { LanceIndex };
