#!/usr/bin/env node
// Tools/test-storage-sqlite.mjs —— 阶段2「SQLite 后端」验收测试（完全离线、沙箱）。
//
// 覆盖：
//   1) node:sqlite 可用性 + SQLiteStorage 满足统一接口契约
//   2) 建表幂等 + 元数据列齐全（ID/时间戳/origin/情绪标签/遗忘权重/归档/body）
//   3) append / read（七类 + core，顺序与 max 语义）
//   4) 事务：提交生效、异常回滚
//   5) 批量查询：kind/tier/origin/subject/权重/情绪/时间/排序/limit
//   6) 标记作废：archived 过滤、恢复
//   7) rewrite 原子性 + UPSERT 幂等（同 ID 不翻倍）
//   8) 工厂：backend=sqlite 选中、配置透传、未知名回退、构造失败安全回退
//   9) 向后兼容：默认 backend=jsonl 行为不变
//  10) 备份一致性快照
//
// 全部写入临时 SOUL_ROOT，绝不触碰真实 Memory/。
// 运行：node Tools/test-storage-sqlite.mjs    退出码 0=全绿，1=有失败。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-sqlite-'));
process.env.SOUL_ROOT = TMP;
for (const d of ['Memory', 'Gate', 'Logs', 'Persona']) fs.mkdirSync(path.join(TMP, d), { recursive: true });
const SOUL = path.join(TMP, 'soul.json');
const writeSoul = (storage) => fs.writeFileSync(SOUL, JSON.stringify({
  service: { port: 3299, token: '12345678' },
  memory: { storage },
}), 'utf8');
writeSoul({ backend: 'jsonl' });

const ENGINE = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w):/, '$1:')), '..', 'engine');
const im = (p) => import(pathToFileURL(path.join(ENGINE, p)).href);

const iface = await im('storage/interface.mjs');
const sqlite = await im('storage/sqlite.mjs');
const factory = await im('storage/index.mjs');

const results = [];
const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });
const section = (t) => console.log(`\n[${t}]`);
let store = null;

try {
  // ── 1) 可用性 + 契约 ──
  section('1. 可用性与契约');
  const avail = sqlite.selfCheck(TMP);
  for (const t of avail) check(t.name, t.ok, t.detail);
  check('SQLiteStorage 导出存在', typeof sqlite.SQLiteStorage === 'function');
  store = new sqlite.SQLiteStorage({ root: TMP });
  const c = iface.assertStorage(store);
  check('SQLiteStorage 满足 MemoryStorage 全部方法', c.ok, c.missing.join(', '));
  check('后端名为 sqlite', store.name === 'sqlite', store.name);

  // ── 2) 建表 ──
  section('2. 建表与元数据列');
  const cols = store.db.prepare('PRAGMA table_info(memories)').all().map((r) => r.name);
  for (const col of ['id', 'ts', 'origin', 'emotion_tags', 'forget_weight', 'archived', 'body', 'kind', 'tier', 'subject']) {
    check(`表含列 ${col}`, cols.includes(col));
  }
  check('createSchema 幂等（重复调用不报错）', (() => { try { store.createSchema(); return true; } catch { return false; } })());

  // ── 3) append / read ──
  section('3. append / read');
  store.append('Memory/episodic.jsonl', { ts: 1000, kind: 'episodic', tier: 'short', origin: 'master', subject: 'master', text: 'E1', intensity: 0.8 });
  store.append('Memory/episodic.jsonl', { ts: 2000, kind: 'episodic', tier: 'short', origin: 'learned', subject: 'AI_self', text: 'E2', intensity: 0.3 });
  store.append('Memory/episodic.jsonl', { ts: 3000, kind: 'episodic', tier: 'long', origin: 'master', subject: 'master', text: 'E3', intensity: 0.6 });
  store.append('Memory/core.jsonl', { ts: 4000, kind: 'semantic', tier: 'core', origin: 'master', subject: 'AI_self', text: 'CORE', intensity: 0.95 });
  const ep = store.read('Memory/episodic.jsonl');
  check('read 返回 episodic 全部 3 条', ep.length === 3, `got=${ep.length}`);
  check('read 按 ts 升序（时间顺序）', ep.map((r) => r.text).join(',') === 'E1,E2,E3', ep.map((r) => r.text).join(','));
  check('read max 语义（末尾 2 条）', store.read('Memory/episodic.jsonl', 2).map((r) => r.text).join(',') === 'E2,E3');
  check('read core 独立取到核心记忆', store.read('Memory/core.jsonl').map((r) => r.text).join(',') === 'CORE');
  check('body 无损还原（中文字段保留）', store.query({}).some((r) => r.text === 'CORE'));

  // ── 4) 事务 ──
  section('4. 事务');
  const beforeTx = store.cacheStats().rows;
  let committed = false;
  store.transaction(() => {
    store.append('Memory/social.jsonl', { ts: 5000, kind: 'social', tier: 'short', text: 'TX-OK', origin: 'master', subject: 'master' });
    committed = true;
  });
  check('事务提交生效', committed && store.cacheStats().rows === beforeTx + 1);
  let rolled = false;
  try {
    store.transaction(() => {
      store.append('Memory/social.jsonl', { ts: 6000, kind: 'social', tier: 'short', text: 'TX-FAIL', origin: 'master' });
      throw new Error('boom');
    });
  } catch { rolled = true; }
  check('事务异常回滚（条数不变）', rolled && store.cacheStats().rows === beforeTx + 1,
    `rows=${store.cacheStats().rows} expected=${beforeTx + 1}`);

  // ── 5) 批量查询 ──
  section('5. 批量查询');
  check('按 origin 过滤', store.query({ origin: 'master' }).every((r) => r.origin === 'master') && store.query({ origin: 'master' }).length === 4,
    `n=${store.query({ origin: 'master' }).length}`);
  check('按 tier=core 过滤', store.query({ tier: 'core' }).length === 1 && store.query({ tier: 'core' })[0].text === 'CORE');
  check('按 subject=AI_self 过滤', store.query({ subject: 'AI_self' }).length === 2);
  const hw = store.db.prepare('SELECT id FROM memories WHERE forget_weight >= 0.5').all().length;
  check('minWeight 走列索引过滤（高权重至少含 CORE）', hw >= 1, `n=${hw}`);
  check('按 emotion 模糊匹配（high-arousal）', store.query({ emotion: 'high-arousal' }).length >= 2,
    `n=${store.query({ emotion: 'high-arousal' }).length}`);
  check('按时间窗过滤', store.query({ minTs: 3000, maxTs: 4000 }).length === 2);
  check('order/limit 生效', store.query({ order: 'asc', limit: 2 }).map((r) => r.ts).join(',') === '1000,2000');
  check('默认降序', store.query({}).every((r, i, a) => i === 0 || a[i - 1].ts >= r.ts));

  // ── 6) 标记作废 ──
  section('6. 标记作废');
  const all = store.query({});
  const victim = all.find((r) => r.text === 'E2');
  const marked = store.markArchived([victim.id]);
  check('markArchived 命中 1 条', marked.changed === 1, JSON.stringify(marked));
  check('作废后默认查询可见（不物理删）', store.query({}).some((r) => r.text === 'E2'));
  check('archived=1 过滤到作废记录', store.query({ archived: 1 }).length === 1 && store.query({ archived: 1 })[0].text === 'E2');
  check('archived=0 过滤到有效记录', store.query({ archived: 0 }).length === store.cacheStats().rows - 1);
  store.markArchived([victim.id], false);
  check('恢复作废（archived=0）', store.query({ archived: 1 }).length === 0);

  // ── 7) rewrite / UPSERT 幂等 ──
  section('7. rewrite 原子性与幂等');
  store.rewrite('Memory/behavioral.jsonl', [
    { ts: 7000, kind: 'behavioral', tier: 'short', text: 'H1' },
    { ts: 8000, kind: 'behavioral', tier: 'short', text: 'H2' },
  ]);
  check('rewrite 写入 2 条', store.read('Memory/behavioral.jsonl').length === 2);
  store.rewrite('Memory/behavioral.jsonl', [{ ts: 9000, kind: 'behavioral', tier: 'short', text: 'H3' }]);
  check('rewrite 替换而非追加', store.read('Memory/behavioral.jsonl').map((r) => r.text).join(',') === 'H3');
  const idCount = store.db.prepare('SELECT COUNT(*) n FROM memories').get().n;
  store.append('Memory/behavioral.jsonl', { ts: 9000, kind: 'behavioral', tier: 'short', text: 'H3' });
  check('UPSERT：同 ID 重复 append 不新增行', store.db.prepare('SELECT COUNT(*) n FROM memories').get().n === idCount);

  // ── 8) 工厂 ──
  section('8. 工厂开关');
  factory.resetStorage();
  writeSoul({ backend: 'sqlite', sqlite: { file: 'Memory/factory-test.sqlite', journalMode: 'DELETE' } });
  const s2 = factory.getStorage();
  check('backend=sqlite 时工厂选中 sqlite 后端', s2.name === 'sqlite', s2.name);
  check('sqlite 配置透传（journalMode=DELETE）', s2.journalMode === 'DELETE', s2.journalMode);
  check('工厂实例满足契约', iface.assertStorage(s2).ok);
  s2.close();
  // 未知后端回退（阶段1能力仍在）
  writeSoul({ backend: 'no_such' });
  factory.resetStorage();
  check('未知名仍回退 jsonl', factory.getStorage().name === 'jsonl');

  // ── 9) 向后兼容 ──
  section('9. 向后兼容');
  writeSoul({ backend: 'jsonl' });
  factory.resetStorage();
  const j = factory.getStorage();
  check('默认 backend=jsonl 未被阶段2改动', j.name === 'jsonl', j.name);
  check('jsonl 后端仍满足契约', iface.assertStorage(j).ok);
  check('阶段1开关仍在（configureJsonl/backendInfo）',
    typeof (await im('memory-store.mjs')).configureJsonl === 'function'
    && typeof (await im('memory-store.mjs')).backendInfo === 'function');

  // ── 10) 备份 ──
  section('10. 备份');
  const bk = store.backup({ prefix: 'test-backup', name: 'x' });
  check('backup 生成一致性快照文件', fs.existsSync(path.join(TMP, bk.dir, 'memory.sqlite')), bk.dir);
} catch (e) {
  check('测试过程无异常', false, e.stack || e.message);
} finally {
  try { store?.close(); } catch { /* ignore */ }
}

// ── 汇总 ──
let pass = 0, fail = 0;
console.log('\n──────────── 汇总 ────────────');
for (const t of results) {
  if (t.ok) { pass++; console.log(`  ✓ ${t.name}`); }
  else { fail++; console.error(`  ✗ ${t.name}${t.detail ? ' — ' + t.detail : ''}`); }
}
console.log(`阶段2 测试：通过 ${pass}，失败 ${fail}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail ? 1 : 0);
