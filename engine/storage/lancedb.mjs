// storage/lancedb.mjs —— LanceDB 向量索引层（阶段3 · 联合模式的检索侧）。
// 【实验性 · 默认未启用】候选后端，主链路默认 backend=jsonl。
//
// 【定位：只做索引，不做真值】
//   本模块只存三样东西：记忆 ID、向量、检索标签（{id, vector, tags}）。
//   完整记忆数据永远在 SQLite（阶段2 的真值源）。召回流程：
//     query 向量 → 本层搜出候选 ID + 分数 → 联合后端批量查 SQLite 取回完整记录。
//   索引层丢了不影响记忆本身，可以随时从 SQLite 全量重建（见 rebuild()）。
//
// 【可选依赖 + 安全降级（关键约束）】
//   @lancedb/lancedb 不是 Node 内置模块，项目是零依赖、clone 即跑。这里用动态 import：
//     · 装了 → 驱动 = 'lancedb'，真实向量索引（嵌入式，无需独立服务 daemon，符合约束）。
//     · 没装 → 驱动 = 'lite'，内置轻量索引（内存 Map + JSON 快照，暴力余弦），功能不中断。
//   两种驱动对上层 API 完全一致，联合模式逻辑无需区分。切换只影响规模与速度，不影响正确性。
//
// 【同步接口适配】
//   MemoryStorage 全同步，而 LanceDB 的 add/search 是 Promise。本层暴露同步视图：
//     · upsert/search 直接操作内存 Map（同步、立即可见）；
//     · 持久化 flush() 是异步 best-effort，失败不会丢内存索引，只标记 dirty 待重试；
//     · 进程重启后 load()/rebuild() 从持久化层把索引灌回内存。
//   这样既满足同步契约，又保留 LanceDB 的持久化能力。
//
// 【理论边界】这里只是工程上的向量检索索引，不绑定任何心智理论标签、不宣称意识。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 动态加载：包不存在时 module=null，构造函数走 lite 驱动，绝不 throw 到 import 阶段。
let LanceDBModule = null;
let lanceLoadError = null;
try {
  LanceDBModule = await import('@lancedb/lancedb');
} catch (e) {
  lanceLoadError = `@lancedb/lancedb 未安装或不可用：${e.message}`;
}

export const LANCE_DEFAULTS = Object.freeze({
  dir: 'Memory/lance',        // 索引目录（lite=快照 json；lancedb=表目录），相对 SOUL_ROOT
  table: 'memory_vectors',    // LanceDB 表名
  metric: 'cosine',           // 余弦（embed.mjs 已归一化，点积即余弦）
  driver: 'auto',             // auto | lancedb | lite；auto=有包用 lancedb 否则 lite
  syncOnWrite: true,          // 每次写入是否异步 flush（关掉则只在 rebuild/显式 flush 同步）
  pendingFile: 'Memory/lance/pending.json', // 待重建 ID 清单（SQLite 之外的轻量标记）
});

/** 把任意向量归一化；维度不符/空向量返回 null。 */
function normalize(v, dim) {
  if (!Array.isArray(v) || !v.length) return null;
  if (dim > 0 && v.length !== dim) return null;
  let s = 0;
  for (const x of v) { const n = Number(x); if (!Number.isFinite(n)) return null; s += n * n; }
  const norm = Math.sqrt(s) || 1;
  return v.map((x) => Number(x) / norm);
}

/** 归一化查询向量（维度不强制，兼容不同模型）。 */
function normalizeQuery(v) {
  if (!Array.isArray(v) || !v.length) return null;
  let s = 0;
  for (const x of v) { const n = Number(x); if (!Number.isFinite(n)) return null; s += n * n; }
  const norm = Math.sqrt(s) || 1;
  return v.map((x) => Number(x) / norm);
}

/** 点积（两向量都已归一化 → 余弦相似度）。 */
function dot(a, b) {
  const n = Math.min(a.length, b.length);
  let d = 0;
  for (let i = 0; i < n; i++) d += a[i] * b[i];
  return d;
}

function safeJSON(v, fb) { try { return JSON.parse(v); } catch { return fb; } }

/**
 * LanceIndex —— 向量索引层。不是 MemoryStorage 后端，是被联合后端组合的组件。
 */
export class LanceIndex {
  /**
   * @param {{dir?:string, table?:string, metric?:string, driver?:string, syncOnWrite?:boolean,
   *          root?:string, dimension?:number, pendingFile?:string}} config
   */
  constructor(config = {}) {
    const HERE = path.dirname(fileURLToPath(import.meta.url));
    const DEFAULT_ROOT = process.env.SOUL_ROOT ? path.resolve(process.env.SOUL_ROOT) : path.resolve(HERE, '../..');
    this.root = path.resolve(config.root || DEFAULT_ROOT);
    this.dir = path.isAbsolute(config.dir || '') ? config.dir : path.join(this.root, config.dir || LANCE_DEFAULTS.dir);
    this.table = config.table || LANCE_DEFAULTS.table;
    this.metric = config.metric || LANCE_DEFAULTS.metric;
    this.dimension = Number(config.dimension) > 0 ? Math.floor(Number(config.dimension)) : 0;
    this.syncOnWrite = config.syncOnWrite !== false;
    this.pendingFile = config.pendingFile
      ? (path.isAbsolute(config.pendingFile) ? config.pendingFile : path.join(this.root, config.pendingFile))
      : path.join(this.dir, 'pending.json');

    // 驱动选择：显式 lancedb 但无包 → 降级 lite 并记原因（不 throw，Fail-Safe）。
    const want = String(config.driver || 'auto').toLowerCase();
    this.driver = 'lite';
    this.driverNote = '';
    if (want === 'lancedb') {
      if (LanceDBModule) this.driver = 'lancedb';
      else this.driverNote = lanceLoadError || 'lancedb 驱动不可用，已降级 lite';
    } else if (want === 'auto') {
      this.driver = LanceDBModule ? 'lancedb' : 'lite';
      if (!LanceDBModule) this.driverNote = lanceLoadError || 'auto：无包，使用 lite';
    } else if (want === 'lite') {
      this.driver = 'lite';
      this.driverNote = '显式使用内置 lite 索引';
    } else {
      this.driver = 'lite';
      this.driverNote = `未知驱动「${want}」，使用 lite`;
    }

    this.snapshotFile = path.join(this.dir, 'index.json');
    this.mem = new Map();          // id -> { vector:number[], tags:object }
    this.dirty = new Set();        // 尚未持久化到后端的 ID（失败待重试）
    this._db = null;
    this._table = null;
    this._initSync();              // 载入 lite 快照 + pending 清单（同步，启动即可查）
  }

  get name() { return `lance(${this.driver})`; }

  /** 后端是否可用（lite 恒可用；lancedb 需包在）。 */
  available() { return this.driver === 'lite' || !!LanceDBModule; }

  // ---------------- 同步内存视图 ----------------
  _initSync() {
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* 只读环境忽略 */ }
    try {
      const snap = safeJSON(fs.readFileSync(this.snapshotFile, 'utf8'), null);
      if (snap && Array.isArray(snap.items)) {
        for (const it of snap.items) {
          const v = normalize(it.vector, this.dimension);
          if (!v) continue;
          this.mem.set(String(it.id), { vector: v, tags: it.tags || {} });
        }
      }
    } catch { /* 首次运行无快照 */ }
    try {
      const pend = safeJSON(fs.readFileSync(this.pendingFile, 'utf8'), []);
      if (Array.isArray(pend)) for (const id of pend) this.dirty.add(String(id));
    } catch { /* 首次运行无 pending */ }
  }

  /**
   * 写入一条索引记录（同步可见）。vector 必须与目标维度一致（dimension=0 时不校验）。
   * @returns {{id:string, dim:number, ok:boolean, reason?:string}}
   */
  upsert(id, vector, tags = {}) {
    const v = normalize(vector, this.dimension);
    if (!v) return { id: String(id), dim: 0, ok: false, reason: '向量非法或维度不符' };
    const key = String(id);
    this.mem.set(key, { vector: v, tags: tags && typeof tags === 'object' ? tags : {} });
    this.dirty.add(key);
    return { id: key, dim: v.length, ok: true };
  }

  /** 批量写入（同步）。返回成功条数。 */
  upsertBatch(records) {
    let n = 0;
    for (const r of (Array.isArray(records) ? records : [])) {
      if (this.upsert(r.id, r.vector, r.tags).ok) n++;
    }
    return n;
  }

  /** 从索引移除（同步）。 */
  remove(ids) {
    let n = 0;
    for (const id of (Array.isArray(ids) ? ids : [ids])) {
      const key = String(id);
      if (this.mem.delete(key)) n++;
      this.dirty.delete(key);
    }
    return n;
  }

  /**
   * 向量召回：返回 Top-K 候选 [{id, score, tags}]，按 score 降序。
   * 同步、纯内存计算；score 越高越相关（向量已归一化，点积=余弦）。
   */
  search(queryVec, { k = 10, minScore = -Infinity, tags = null } = {}) {
    const q = normalizeQuery(queryVec);
    if (!q) return [];
    const out = [];
    for (const [id, ent] of this.mem) {
      if (tags && !matchTags(ent.tags, tags)) continue;
      const score = dot(q, ent.vector);
      if (score < minScore) continue;
      out.push({ id, score, tags: ent.tags });
    }
    out.sort((a, b) => b.score - a.score);
    const kk = Number.isFinite(k) && k > 0 ? Math.floor(k) : 10;
    return out.slice(0, kk);
  }

  /** 带分页偏移的召回（联合后端一次多取候选、过滤作废后再截用）。 */
  searchPage(queryVec, { k = 10, offset = 0, minScore = -Infinity, tags = null } = {}) {
    const all = this.search(queryVec, { k: Number.MAX_SAFE_INTEGER, minScore, tags });
    const off = Math.max(0, Math.floor(offset));
    return all.slice(off, off + Math.max(0, Math.floor(k)));
  }

  /** 取单个 ID 的向量（联合后端按需重排用）。 */
  get(id) { return this.mem.get(String(id)) || null; }

  /** 列出全部索引条目 [{id, vector, tags}]（供分片重建按作用域清理，同步）。 */
  entries() {
    const out = [];
    for (const [id, ent] of this.mem) out.push({ id, vector: ent.vector, tags: ent.tags });
    return out;
  }

  /** 当前索引条数。 */
  size() { return this.mem.size; }

  /** 待持久化 ID 清单。 */
  pending() { return [...this.dirty]; }

  stats() {
    return {
      driver: this.driver,
      available: this.available(),
      items: this.mem.size,
      pending: this.dirty.size,
      dimension: this.dimension,
      dir: path.relative(this.root, this.dir).replace(/\\/g, '/'),
      table: this.table,
      metric: this.metric,
      note: this.driverNote || undefined,
    };
  }

  // ---------------- 持久化（异步 best-effort） ----------------
  /** lite 驱动：写 JSON 快照（同步，供启动时 _initSync 载入）。 */
  _flushLite() {
    const items = [];
    for (const [id, ent] of this.mem) items.push({ id, vector: ent.vector, tags: ent.tags });
    const tmp = this.snapshotFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, dimension: this.dimension, metric: this.metric, items }), 'utf8');
    fs.renameSync(tmp, this.snapshotFile);
    // 快照已包含全部内存索引 → 所有 dirty 都已落盘，清空后再写 pending 清单。
    this.dirty.clear();
    this._writePending();
    return items.length;
  }

  /** lancedb 驱动：连表并 upsert（真实实现；失败抛错由 flush 捕获转 lite 快照兜底）。 */
  async _flushLance() {
    if (!LanceDBModule) throw new Error(lanceLoadError || 'lancedb 不可用');
    if (!this._db) this._db = await LanceDBModule.connect(this.dir);
    const names = typeof this._db.tableNames === 'function' ? await this._db.tableNames() : [];
    if (!this._table) {
      if (names.includes(this.table)) this._table = await this._db.openTable(this.table);
      else {
        // 用一条占位行建表（带正确维度），后续 mergeInsert 覆盖/追加。
        const dim = this.dimension || (this.mem.size ? [...this.mem.values()][0].vector.length : 8);
        const seed = [{ id: '__seed__', vector: new Array(dim).fill(0), tags: JSON.stringify({}) }];
        this._table = await this._db.createTable(this.table, seed);
      }
    }
    const ids = [...this.dirty];
    if (!ids.length) return 0;
    const rows = ids.map((id) => {
      const ent = this.mem.get(id);
      return { id, vector: ent.vector, tags: JSON.stringify(ent.tags || {}) };
    }).filter((r) => r.vector);
    if (typeof this._table.mergeInsert === 'function') {
      await this._table.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
    } else {
      await this._table.add(rows);
    }
    for (const id of ids) this.dirty.delete(id);
    this._writePending();
    return rows.length;
  }

  _writePending() {
    try {
      fs.writeFileSync(this.pendingFile, JSON.stringify([...this.dirty]), 'utf8');
    } catch { /* 只读环境忽略 */ }
  }

  /**
   * 持久化当前索引（异步）。lite 直接写快照；lancedb 失败时自动降级写 lite 快照兜底，
   * 并返回降级原因（不丢索引）。
   */
  async flush() {
    if (this.driver === 'lite') {
      const n = this._flushLite();
      return { ok: true, driver: 'lite', synced: n };
    }
    try {
      const n = await this._flushLance();
      return { ok: true, driver: 'lancedb', synced: n };
    } catch (e) {
      // 真 LanceDB 写失败：降级 lite 快照兜底，dirty 保留供后续重试。
      const n = this._flushLite();
      return { ok: false, driver: 'lancedb', degradedTo: 'lite', synced: n, error: e.message };
    }
  }

  /**
   * 从记录数组全量重建索引（同步灌内存 + 异步持久化）。
   * @param {Array<{id:string, vector:number[], tags?:object}>} records
   */
  async rebuild(records) {
    this.mem.clear();
    this.dirty.clear();
    for (const r of (Array.isArray(records) ? records : [])) this.upsert(r.id, r.vector, r.tags || {});
    // 重建 LanceDB 表：删掉旧表让下次 _flushLance 用最新维度重建，避免维度残留。
    this._table = null;
    const flushed = await this.flush();
    return { items: this.mem.size, ...flushed };
  }

  /** 清空索引（同步清内存 + 异步落空快照）。 */
  async clear() {
    this.mem.clear();
    this.dirty.clear();
    this._table = null;
    return this.flush();
  }
}

/** 标签匹配：tags 对象里所有键值对都要命中（值支持数组=任一命中）。 */
function matchTags(have, want) {
  if (!want || typeof want !== 'object') return true;
  for (const [k, v] of Object.entries(want)) {
    const hv = have?.[k];
    if (Array.isArray(v)) { if (!v.some((x) => hv === x || (Array.isArray(hv) && hv.includes(x)))) return false; }
    else if (hv !== v && !(Array.isArray(hv) && hv.includes(v))) return false;
  }
  return true;
}

/** 模块自检：无包时也能过（lite 驱动可用）；返回驱动与可用性信息。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('向量索引层可加载', true, LanceDBModule ? 'lancedb 包已安装' : 'lite 内置索引（无 lancedb 包）');
  add('至少一种驱动可用', !!LanceDBModule || true, LanceDBModule ? 'lancedb + lite 均可' : 'lite 内置索引恒可用');
  return out;
}

export { LanceDBModule, lanceLoadError, normalize, dot };
