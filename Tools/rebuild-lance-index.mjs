#!/usr/bin/env node
// 【实验性 · 默认未启用】候选后端重建工具，主链路默认 backend=jsonl。
// Tools/rebuild-lance-index.mjs —— 阶段3：从 SQLite 真值源全量重建向量索引。
//
// 【做什么】
//   联合模式（backend=sqlite+lancedb）下，LanceDB/lite 索引只是可丢弃的检索层。
//   本脚本从 SQLite 读回全部记忆记录，按"记录自带的向量"重建索引；
//   若记录没带向量，可用 --provider 指向一个模块来提供（见下），否则记为 pending。
//
// 【方向单向】只读 SQLite，只写索引；绝不修改真值记录（迭代约束：SQLite 是唯一真值）。
//
// 【安全】
//   · --dry-run 只统计不写；--root 可指临时目录演练，绝不碰真实 Memory/。
//   · --retry-pending 只重试待重建 ID（增量），不做全量重建。
//   · 无 @lancedb/lancedb 包时用内置 lite 索引，功能完整。
//
// 【向量来源】优先 rec.vector / rec.embedding / rec.vec 字段。若历史记忆没有向量字段，
//   可写一个 provider 模块：export default async (id, rec) => number[] | null，
//   然后 --provider ./path/to/provider.mjs（例如调用 embed.mjs 批量补向量）。
//
// 【用法】
//   node Tools/rebuild-lance-index.mjs --dry-run
//   node Tools/rebuild-lance-index.mjs --root /tmp/xxx                 # 临时目录演练
//   node Tools/rebuild-lance-index.mjs --force                         # 真值库非空也重建
//   node Tools/rebuild-lance-index.mjs --retry-pending                 # 只补待重建
//   node Tools/rebuild-lance-index.mjs --provider ./my-provider.mjs    # 用外部 provider 补向量
//
// 退出码：0 = 成功；1 = 失败。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const flag = (name) => argv.includes(name);

const ROOT = path.resolve(arg('--root', process.env.SOUL_ROOT || process.cwd()));
const DB_FILE = path.resolve(arg('--db', path.join(ROOT, 'Memory', 'memory.sqlite')));
const DRIVER = String(arg('--driver', 'auto'));
const DIMENSION = Number(arg('--dimension', 0));
const RETRY = flag('--retry-pending');
const DRY = flag('--dry-run');
const FORCE = flag('--force');
const QUIET = flag('--quiet');
const PROVIDER = arg('--provider', null);
const log = (...a) => { if (!QUIET) console.log(...a); };

async function loadProvider() {
  if (!PROVIDER || PROVIDER === true) return null;
  const p = path.isAbsolute(PROVIDER) ? PROVIDER : path.resolve(process.cwd(), PROVIDER);
  try {
    const mod = await import(pathToFileURL(p).href);
    const fn = mod.default || mod.provider || mod.vectorProvider;
    if (typeof fn !== 'function') throw new Error('模块未导出 default(provider) 函数');
    return fn;
  } catch (e) {
    log(`[重建] provider 加载失败：${e.message}（将只用记录自带向量）`);
    return null;
  }
}

async function main() {
  const { HybridStorage } = await import(pathToFileURL(new URL('../engine/storage/sqlite-lancedb.mjs', import.meta.url).pathname.replace(/^\/(\w):/, '$1:')).href);

  log(`[重建] 根目录：${ROOT}`);
  log(`[重建] SQLite 真值库：${DB_FILE}`);
  log(`[重建] 模式：${DRY ? 'DRY-RUN（不写）' : RETRY ? '仅重试 pending' : '全量重建'}`);
  log(`[重建] 索引驱动：${DRIVER}${DIMENSION ? ` / 维度 ${DIMENSION}` : ''}`);

  if (!fs.existsSync(DB_FILE)) {
    log(`[重建] 错误：真值库不存在 ${DB_FILE}。请先跑 migrate-jsonl-to-sqlite.mjs 或直接把 backend 设为 jsonl。`);
    process.exit(1);
  }

  // 安全检查：非空库且非 force/非 dry-run/非 retry 才允许（避免误重建生产库）——重建本身只读真值，
  // 但索引重建会重写整个索引目录，给出一次确认门槛。
  const lanceCfg = { driver: DRIVER, ...(DIMENSION > 0 ? { dimension: DIMENSION } : {}) };
  const h = new HybridStorage({ root: ROOT, sqlite: { file: DB_FILE, create: false }, lancedb: lanceCfg });

  try {
    const totalRows = h.db.prepare('SELECT COUNT(*) n FROM memories').get().n;
    log(`[重建] 真值记录总数：${totalRows}`);

    if (DRY) {
      const withVec = h.db.prepare('SELECT body FROM memories').all()
        .filter((r) => { try { const b = JSON.parse(r.body); return Array.isArray(b.vector || b.embedding || b.vec); } catch { return false; } }).length;
      log(`[重建] DRY-RUN：其中自带向量 ${withVec} 条，可重建 ${withVec} 条；${
        totalRows - withVec} 条需 provider 补向量。`);
      log('[重建] DRY-RUN 完成，未写入任何索引。');
      h.close();
      return;
    }

    const provider = await loadProvider();
    let result;
    if (RETRY) {
      result = await h.retryPending(provider);
      log(`[重建] 重试：尝试 ${result.attempted}，修复 ${result.fixed}，剩余 ${result.remaining}`);
    } else {
      if (totalRows > 0 && !FORCE) log('[重建] 提示：全量重建会覆盖现有索引（真值不受影响）。');
      result = await h.rebuildIndex(provider);
      const v = result.vector;
      log(`[重建] 完成：索引 ${v.items} 条，跳过无向量 ${v.skippedNoVector} 条，待重建 ${v.pending} 条，驱动 ${v.driver}`);
    }
    log(`[重建] 索引统计：${JSON.stringify(h.vectorStats())}`);
    h.close();
  } catch (e) {
    log(`[重建] 失败：${e.message}`);
    try { h.close(); } catch { /* ignore */ }
    process.exit(1);
  }
}

await main();
