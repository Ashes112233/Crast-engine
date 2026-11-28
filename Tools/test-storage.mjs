#!/usr/bin/env node
// Tools/test-storage.mjs —— 阶段1「存储抽象层 + JSONL后端优化」验收测试（完全离线）。
//
// 覆盖：
//   1) 统一接口契约（MemoryStorage / assertStorage / STORAGE_METHODS 齐全）
//   2) 后端工厂开关：默认 jsonl、未知名回退、契约校验
//   3) 原子写：rewrite 先 tmp 再 rename，读回一致、无半行
//   4) 轻量文件锁：互斥、异常释放、不可重入、活锁不接管、死锁可接管
//   5) 分片：超阈值自动封片、read 按序拼回、rewrite 清片
//   6) 旧数据兼容：默认配置（锁关/分片关）下 append/read/rewrite 行为同封板版
//
// 所有写盘都在临时 SOUL_ROOT 沙箱，绝不触碰真实 Memory/。
// 运行：node Tools/test-storage.mjs    退出码 0=全绿，1=有失败。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ── 沙箱准备：必须在 import 引擎模块前设置 SOUL_ROOT ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-storage-'));
process.env.SOUL_ROOT = TMP;
for (const d of ['Memory', 'Gate', 'Logs', 'Persona']) fs.mkdirSync(path.join(TMP, d), { recursive: true });
fs.writeFileSync(path.join(TMP, 'soul.json'), JSON.stringify({
  service: { port: 3199, token: '12345678' },
  memory: { storage: { backend: 'jsonl', jsonl: { fileLock: false, sharding: false } } },
}), 'utf8');

const ENGINE = path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w):/, '$1:'))), 'engine');
const im = (p) => import(pathToFileURL(path.join(ENGINE, p)).href);

const iface = await im('storage/interface.mjs');
const factory = await im('storage/index.mjs');
const fslock = await im('storage/filelock-sync.mjs');
const mstore = await im('memory-store.mjs');

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail: String(detail ?? '') });
};
const section = (t) => console.log(`\n[${t}]`);

// ── 1) 接口契约 ──
section('1. 统一接口契约');
{
  check('STORAGE_METHODS 覆盖 memory.mjs 实际调用的全部方法',
    ['append', 'read', 'rewrite', 'loadIndex', 'writeIndex', 'bumpIndex', 'fileOf', 'invalidate',
      'readSearchIndex', 'writeSearchIndex', 'appendVec', 'readVec', 'compactVectors', 'resetVectors',
      'vectorStats', 'backup', 'stats', 'rebuildIndex', 'cacheStats', 'withLock']
      .every((m) => iface.STORAGE_METHODS.includes(m)));
  const abstract = new iface.MemoryStorage();
  let threw = false;
  try { abstract.append('x', {}); } catch { threw = true; }
  check('抽象基类未实现方法会抛明确错误', threw);
  const jsonl = await im('storage/jsonl.mjs');
  const inst = new jsonl.JsonlStorage();
  const c = iface.assertStorage(inst);
  check('JsonlStorage 满足存储契约', c.ok, c.missing.join(', '));
  check('JsonlStorage.name === jsonl', inst.name === 'jsonl', inst.name);
}

// ── 2) 后端工厂 ──
section('2. 后端工厂开关');
{
  factory.resetStorage();
  check('工厂已注册 jsonl', factory.listBackends().includes('jsonl'), factory.listBackends().join(','));
  const s = factory.getStorage();
  check('默认后端选中 jsonl 且满足契约', s.name === 'jsonl' && iface.assertStorage(s).ok, s.name);
  check('工厂实例与重复调用为同一单例（缓存状态不丢）', factory.getStorage() === s);

  // 未知后端名 → 安全回退 jsonl
  const soulPath = path.join(TMP, 'soul.json');
  const cfg = JSON.parse(fs.readFileSync(soulPath, 'utf8'));
  cfg.memory.storage.backend = 'no_such_backend';
  fs.writeFileSync(soulPath, JSON.stringify(cfg), 'utf8');
  factory.resetStorage();
  const fb = factory.getStorage();
  check('未实现的后端名安全回退 jsonl', fb.name === 'jsonl', fb.name);
  check('currentBackendName 对未知名也返回回退值',
    factory.currentBackendName() === 'jsonl', factory.currentBackendName());
  // 还原
  cfg.memory.storage.backend = 'jsonl';
  fs.writeFileSync(soulPath, JSON.stringify(cfg), 'utf8');
  factory.resetStorage();
}

// ── 3) 原子写 ──
section('3. 原子写');
{
  mstore.configureJsonl({ fileLock: false, sharding: false });
  const f = 'Memory/atomic.jsonl';
  mstore.rewrite(f, [{ i: 1 }, { i: 2 }, { i: 3 }]);
  const raw = fs.readFileSync(path.join(TMP, f), 'utf8');
  check('rewrite 落盘为合法 JSONL（每行可解析、无半行）',
    raw.trim().split('\n').every((ln) => { try { JSON.parse(ln); return true; } catch { return false; } }));
  check('rewrite 后 tmp 文件已不存在（rename 完成）',
    !fs.existsSync(path.join(TMP, f + '.tmp')));
  check('read 读回 rewritten 数据', mstore.read(f).length === 3);
}

// ── 4) 轻量文件锁（复用 filelock-sync 单测 + append 路径加锁不丢数据） ──
section('4. 轻量文件锁');
{
  const r = await fslock.unitTests();
  for (const t of r) check(t.name, t.ok, t.detail);

  // append 路径开启锁后，连续追加条数正确
  mstore.configureJsonl({ fileLock: true, sharding: false });
  const f = 'Memory/locked.jsonl';
  for (let i = 0; i < 25; i++) mstore.append(f, { i });
  check('fileLock 开启时 append 逐条落账（25 条）', mstore.read(f).length === 25, `got=${mstore.read(f).length}`);
  check('append 未遗留 .lock 文件', !fs.existsSync(path.join(TMP, f + '.lock')));
}

// ── 5) 分片 ──
section('5. 分片读写');
{
  // shardBytes 有 1024 下限保护（防误配），测试用 2048，每条约 2100 字节确保触发 roll
  const SHARD_BYTES = 2048;
  mstore.configureJsonl({ fileLock: false, sharding: true, shardBytes: SHARD_BYTES });
  const f = 'Memory/sharded.jsonl';
  const total = 10;
  for (let i = 0; i < total; i++) mstore.append(f, { i, blob: 'x'.repeat(2100) });
  const files = fs.readdirSync(path.join(TMP, 'Memory')).filter((n) => /^sharded\.\d{4}\.jsonl$/.test(n));
  check('超阈值后产生编号分片文件', files.length >= 3, `分片数=${files.length}`);
  const rows = mstore.read(f);
  check('read 按序拼回全部分片（条数不丢）', rows.length === total, `got=${rows.length}`);
  check('分片 read 顺序保持写入先后（i 从 0 递增）',
    rows.every((r, idx) => r.i === idx), rows.map((r) => r.i).join(','));
  check('分片写入未遗留 .lock', !fs.existsSync(path.join(TMP, f + '.lock')));

  // rewrite 清片
  mstore.rewrite(f, [{ i: 99 }]);
  const after = fs.readdirSync(path.join(TMP, 'Memory')).filter((n) => /^sharded\.\d{4}\.jsonl$/.test(n));
  check('rewrite 清掉旧分片', after.length === 0, `残留=${after.length}`);
  check('rewrite 后 read 只剩新数据', mstore.read(f).length === 1 && mstore.read(f)[0].i === 99);
}

// ── 6) 旧数据兼容 ──
section('6. 旧数据兼容（默认配置）');
{
  mstore.configureJsonl({});   // 全关 = 封板版行为
  const info = mstore.backendInfo();
  check('默认 fileLock / sharding 皆关', !info.jsonl.fileLock && !info.jsonl.sharding, JSON.stringify(info.jsonl));
  const f = 'Memory/legacy.jsonl';
  // 模拟旧格式：直接写原生 JSONL 行（封版就是这么写的）
  fs.writeFileSync(path.join(TMP, f), [JSON.stringify({ i: 1 }), JSON.stringify({ i: 2 })].join('\n') + '\n', 'utf8');
  check('默认配置能直接读旧 JSONL', mstore.read(f).length === 2);
  mstore.append(f, { i: 3 });
  check('默认配置 append 兼容旧文件', mstore.read(f).length === 3);
  check('默认配置不产生任何分片文件',
    !fs.readdirSync(path.join(TMP, 'Memory')).some((n) => /^legacy\.\d{4}\.jsonl$/.test(n)));
  check('默认配置不产生 .lock 文件', !fs.existsSync(path.join(TMP, f + '.lock')));
}

// ── 汇总 ──
let pass = 0, fail = 0;
console.log('\n──────────── 汇总 ────────────');
for (const t of results) {
  if (t.ok) { pass++; console.log(`  ✓ ${t.name}`); }
  else { fail++; console.error(`  ✗ ${t.name}${t.detail ? ' — ' + t.detail : ''}`); }
}
console.log(`阶段1 测试：通过 ${pass}，失败 ${fail}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail ? 1 : 0);
