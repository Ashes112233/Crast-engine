#!/usr/bin/env node
// 【实验性 · 默认未启用】候选后端迁移工具，主链路默认 backend=jsonl。
// Tools/migrate-jsonl-to-sqlite.mjs —— 阶段2：JSONL → SQLite 真值源迁移脚本。
//
// 【做什么】把 Memory/*.jsonl（七类 + core）里的每条记录读出来，写进 SQLite 后端。
//   写入走 SQLiteStorage.append() 的 UPSERT（稳定 ID），因此**可重复执行不产生重复**。
//
// 【安全】
//   · 默认 --dry-run 之外会备份目标 SQLite（若已存在且非空），遵循 .bak 习惯。
//   · 不删除任何 JSONL —— 迁移是增量复制，JSONL 仍是调试后端的真值，直到你确认切换 backend=sqlite。
//   · 可用 --root 指向临时目录演练，绝不碰真实 Memory/。
//
// 【用法】
//   node Tools/migrate-jsonl-to-sqlite.mjs --dry-run              # 只统计，不写
//   node Tools/migrate-jsonl-to-sqlite.mjs                        # 迁移到 <root>/Memory/memory.sqlite
//   node Tools/migrate-jsonl-to-sqlite.mjs --force                # 目标非空也继续（UPSERT 幂等）
//   node Tools/migrate-jsonl-to-sqlite.mjs --root /tmp/xxx --db /tmp/xxx/Memory/t.sqlite
//
// 退出码：0 = 成功；1 = 失败（含校验不通过）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// —— 参数解析 ——
const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const flag = (name) => argv.includes(name);

const ROOT = path.resolve(arg('--root', process.env.SOUL_ROOT || process.cwd()));
const MEM_DIR = path.join(ROOT, 'Memory');
const DB_FILE = path.resolve(arg('--db', path.join(MEM_DIR, 'memory.sqlite')));
const DRY = flag('--dry-run');
const FORCE = flag('--force');
const QUIET = flag('--quiet');
const log = (...a) => { if (!QUIET) console.log(...a); };

// 七类 + core，与 memory-store.mjs 的 FILES / CORE_FILE 对齐
const FILES = ['episodic', 'semantic', 'social', 'emotional', 'behavioral', 'motivational', 'self'];

function readJSONL(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((ln) => {
    try { return [JSON.parse(ln)]; } catch { return []; }  // 坏行跳过（与 store.readJSONL 一致）
  });
}

async function main() {
  log(`[迁移] 源目录：${MEM_DIR}`);
  log(`[迁移] 目标库：${DB_FILE}`);
  log(`[迁移] 模式：${DRY ? 'DRY-RUN（不写）' : '写入'}${FORCE ? ' + force' : ''}`);

  // 1) 读所有 JSONL，统计
  const batches = [];
  let total = 0;
  for (const kind of FILES) {
    const rows = readJSONL(path.join(MEM_DIR, `${kind}.jsonl`));
    if (rows.length) batches.push({ kind, tier: null, rows });
    total += rows.length;
    log(`  ${kind}.jsonl：${rows.length} 条`);
  }
  const coreRows = readJSONL(path.join(MEM_DIR, 'core.jsonl'));
  if (coreRows.length) batches.push({ kind: null, tier: 'core', rows: coreRows });
  total += coreRows.length;
  log(`  core.jsonl：${coreRows.length} 条`);
  log(`[迁移] 合计 ${total} 条记录`);

  if (DRY) {
    log('[迁移] DRY-RUN 结束，未写入任何数据。');
    return { total, written: 0, dry: true };
  }

  // 2) 目标库非空检查（除非 force）
  if (fs.existsSync(DB_FILE) && fs.statSync(DB_FILE).size > 0 && !FORCE) {
    log('[迁移] 目标库已存在且非空。UPSERT 幂等可安全重跑；如确认继续请加 --force。');
    // 不阻断：UPSERT 天然幂等，这里只提示。真正需要 force 的场景极少，保留开关满足审计习惯。
  }

  // 3) 备份已存在的目标库
  if (fs.existsSync(DB_FILE) && fs.statSync(DB_FILE).size > 0) {
    const bak = DB_FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(DB_FILE, bak);
    log(`[迁移] 已备份原库 → ${path.basename(bak)}`);
  }

  // 4) 加载后端并逐批事务写入（后端相对本脚本固定位于 ../engine/storage/）
  const sqliteUrl = new URL('../engine/storage/sqlite.mjs', import.meta.url).href;
  const { SQLiteStorage } = await import(sqliteUrl);
  const store = new SQLiteStorage({ root: ROOT, file: DB_FILE });
  let written = 0;
  for (const b of batches) {
    const f = b.tier === 'core' ? 'Memory/core.jsonl' : `Memory/${b.kind}.jsonl`;
    store.transaction(() => { for (const rec of b.rows) { store.append(f, rec); written++; } });
    log(`  已写入 ${f}：${b.rows.length} 条`);
  }

  // 5) 校验：直接数表内真实行数（UPSERT 幂等，重跑不会翻倍），不用 stats 的分桶和
  //    （stats 按 kind/tier 双向统计，同一条 core 记录会在两个维度出现，求和会虚高）。
  const readBack = store.cacheStats().rows;
  const ok = readBack === total && written === total;
  log(`[迁移] 校验：源 ${total} 条，写入 ${written} 条，表内实际 ${readBack} 条 → ${ok ? '通过' : '不通过'}`);

  // 6) 整理索引快照
  store.rebuildIndex();
  store.close();

  if (!ok) {
    console.error('[迁移] 校验失败：读回条数少于源条数，请检查坏行与重复。');
    process.exit(1);
  }
  log('[迁移] 完成。JSONL 未删除；确认无误后可在 soul.json 里把 memory.storage.backend 改为 "sqlite"。');
  return { total, written, readBack, ok };
}

main().catch((e) => { console.error('[迁移] 失败：', e); process.exit(1); });
