#!/usr/bin/env node
// Tools/test-storage-lancedb.mjs —— 阶段3验收测试：LanceDB 索引层 + SQLite+LanceDB 联合模式。
//
// 【沙箱】全部在临时 SOUL_ROOT 下运行，绝不碰真实 Memory/、真值库、人格文件。
// 【覆盖】索引契约/召回、写入顺序、失败标记与重试、召回→批量查SQLite、重建、
//         工厂选中与降级、默认 jsonl 向后兼容、副方法安全降级。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'test-lancedb-'));
process.env.SOUL_ROOT = ROOT;

const F = await import('../engine/storage/lancedb.mjs');
const H = await import('../engine/storage/sqlite-lancedb.mjs');
const IDX = await import('../engine/storage/index.mjs');
const IFACE = await import('../engine/storage/interface.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const section = (s) => console.log(`\n── ${s} ──`);

try {
  // ============ A. LanceIndex 索引层 ============
  section('A. LanceIndex 索引层（lite 驱动，零依赖）');
  const idx = new F.LanceIndex({ root: ROOT, driver: 'lite', dimension: 3 });
  check('索引层可用', idx.available() === true, idx.driver);
  check('驱动=lite（无包环境）', idx.driver === 'lite', idx.driver);
  check('初始为空', idx.size() === 0);
  check('维度不符被拒', idx.upsert('bad', [1, 2]).ok === false);
  check('合格向量入索引', idx.upsert('a', [1, 0, 0], { origin: 'master' }).ok === true);
  idx.upsert('b', [0, 1, 0], { origin: 'learned' });
  check('size=2', idx.size() === 2, String(idx.size()));
  const s1 = idx.search([1, 0, 0], { k: 2 });
  check('召回按相似度降序（a 第一）', s1[0]?.id === 'a' && s1[0]?.score > s1[1]?.score, JSON.stringify(s1));
  check('标签过滤生效', idx.search([1, 0, 0], { k: 2, tags: { origin: 'learned' } }).every((x) => x.tags.origin === 'learned'));
  check('minScore 过滤生效', idx.search([1, 0, 0], { k: 2, minScore: 0.5 }).length === 1);
  check('get() 可取单条', !!idx.get('a'));
  check('entries() 列出全部', idx.entries().length === 2);
  check('flush 前 pending=2', idx.pending().length === 2, String(idx.pending().length));
  const flushed = await idx.flush();
  check('flush 成功', flushed.ok === true && flushed.driver === 'lite', JSON.stringify(flushed));
  check('flush 后 pending 清空', idx.pending().length === 0, String(idx.pending().length));
  const idx2 = new F.LanceIndex({ root: ROOT, driver: 'lite', dimension: 3 });
  check('重启后从快照载入', idx2.size() === 2, String(idx2.size()));
  check('重启后搜索仍正确', idx2.search([0, 1, 0], { k: 1 })[0]?.id === 'b');
  const rb = await idx2.rebuild([{ id: 'c', vector: [0, 0, 1], tags: {} }]);
  check('rebuild 全量替换', idx2.size() === 1 && idx2.get('c') && !idx2.get('a'), JSON.stringify(rb));
  await idx2.clear();
  check('clear 清空', idx2.size() === 0);

  // ============ B. 联合后端契约与写入顺序 ============
  section('B. HybridStorage 契约与真值优先写入');
  const h = new H.HybridStorage({ root: ROOT, lancedb: { driver: 'lite', dimension: 3 } });
  check('后端名=sqlite+lancedb', h.name === 'sqlite+lancedb', h.name);
  const contract = IFACE.assertStorage(h);
  check('满足 20 方法契约', contract.ok, contract.missing.join(','));
  check('继承 SQLite 真值源', typeof h.query === 'function' && typeof h.transaction === 'function');
  check('索引层可用', h.index && h.index.driver === 'lite');

  const id1 = h.append('Memory/episodic.jsonl', { ts: 1000, kind: 'episodic', tier: 'short', origin: 'master', subject: 'master', text: '猫会爬树', vector: [1, 0, 0] });
  h.append('Memory/episodic.jsonl', { ts: 2000, kind: 'episodic', tier: 'short', origin: 'learned', subject: 'AI_self', text: '狗会看门', vector: [0, 1, 0] });
  const id3 = h.append('Memory/episodic.jsonl', { ts: 3000, kind: 'episodic', tier: 'short', origin: 'master', text: '无向量的记忆' });
  check('append 后真值落 SQLite', h.read('Memory/episodic.jsonl').length === 3);
  check('有向量记录自动入索引', h.index.size() === 2, String(h.index.size()));
  check('无向量记录标记 pending', h.pendingIds().length === 1 && h.pendingIds()[0].id === id3, JSON.stringify(h.pendingIds()));

  // 写入顺序验证：真值写入失败（循环引用导致 JSON.stringify 抛错）时不应写索引
  const before = h.index.size();
  const pendingBefore = h.pendingIds().length;
  const cyc = {}; cyc.self = cyc;
  let threw = false;
  try { h.append('Memory/episodic.jsonl', cyc); } catch { threw = true; }
  check('真值写入失败会抛错（索引不先写）', threw === true, `threw=${threw}`);
  check('失败后索引未被污染', h.index.size() === before, `${h.index.size()} vs ${before}`);
  check('失败后 pending 未变（真值都没落）', h.pendingIds().length === pendingBefore, `${h.pendingIds().length} vs ${pendingBefore}`);

  // ============ C. 召回流程：向量 → 候选ID → 批量查SQLite ============
  section('C. 召回流程（候选ID → 批量查 SQLite 取正文）');
  const rec1 = h.recall([1, 0, 0], { k: 5 });
  check('召回返回完整记录（含 text）', rec1.length >= 1 && typeof rec1[0].text === 'string', JSON.stringify(rec1.map((x) => x.text)));
  check('召回带 _score', typeof rec1[0]._score === 'number', String(rec1[0]._score));
  check('召回按相似度降序（猫第一）', rec1[0].text.includes('猫'), rec1[0].text);
  check('正文来自 SQLite 而非索引（索引无 text）', rec1.every((x) => h.db.prepare('SELECT body FROM memories WHERE id=@id').get({ id: x.id })));
  const rid = h.recallIds([0, 1, 0], { k: 2 })[0];
  check('recallIds 只返回候选ID+分数', !!rid && typeof rid.id === 'string' && typeof rid.score === 'number' && rid.text === undefined, JSON.stringify(rid));
  check('recallIds 按相似度降序（狗第一）', h.db.prepare('SELECT body FROM memories WHERE id=@id').get({ id: rid.id })?.body.includes('狗'), rid.id);
  check('tags 过滤传入召回', h.recall([1, 0, 0], { k: 5, tags: { origin: 'learned' } }).every((x) => x.origin === 'learned'));

  // ============ D. 作废标记同步索引 ============
  section('D. 标记作废同步索引');
  h.markArchived([id1]);
  const afterArchive = h.recall([1, 0, 0], { k: 5 });
  check('作废记录不再被召回', !afterArchive.some((x) => x.id === id1), afterArchive.map((x) => x.text).join(','));
  check('includeArchived 可取回', h.recall([1, 0, 0], { k: 5, includeArchived: true }).some((x) => x.id === id1));

  // ============ E. pending 补建与重试 ============
  section('E. pending 补建 / 重试');
  check('indexVector 补向量成功', h.indexVector(id3, [0, 0, 1]).ok === true);
  check('补后 pending 清零', h.pendingIds().length === 0, String(h.pendingIds().length));
  // 再制造一个无向量 pending，用 provider 重试修复
  const id4 = h.append('Memory/episodic.jsonl', { ts: 4000, kind: 'episodic', tier: 'short', text: 'provider补的' });
  check('新无向量记录进 pending', h.pendingIds().some((x) => x.id === id4));
  const retried = await h.retryPending(async () => [0.5, 0.5, 0]);
  check('retryPending 修复', retried.fixed >= 1, JSON.stringify(retried));
  check('重试后 pending 清零', h.pendingIds().length === 0, String(h.pendingIds().length));

  // ============ F. 全量重建 ============
  section('F. 从 SQLite 全量重建索引');
  const rebuilt = await h.rebuildIndex();
  check('rebuildIndex 返回 vector 段', !!rebuilt.vector, JSON.stringify(Object.keys(rebuilt)));
  check('重建后索引条数=有向量记录数（补的向量已写真值）', rebuilt.vector.items === 4, String(rebuilt.vector.items));
  check('重建后仍可召回', h.recall([1, 0, 0], { k: 3 }).length >= 1);
  check('重建不写真值（记录数不变）', h.db.prepare('SELECT COUNT(*) n FROM memories').get().n >= 3);

  // ============ G. vectorStats / 副方法 ============
  section('G. 状态与兼容副方法');
  const vs = h.vectorStats();
  check('vectorStats 反映联合驱动', vs.driver === 'lite' && typeof vs.pendingDb === 'number', JSON.stringify(vs));
  check('stats 含 vector 段', !!h.stats().vector);
  check('cacheStats backend 正确', h.cacheStats().backend === 'sqlite+lancedb');
  check('appendVec 兼容（显式 id）', h.appendVec({ id: 'manual', vector: [1, 1, 1], tags: {} }).ok === true);
  check('appendVec 拒绝无 id', h.appendVec([1, 0, 0]).ok === false);
  check('readVec 可取', !!h.readVec('manual'));
  const bk = h.backup({ prefix: 'test-backup', name: 'phase3' });
  check('backup 含索引快照', bk.copied.includes('lance-index.json'), JSON.stringify(bk.copied));
  h.close();

  // ============ H. 工厂选中 / 降级 / 默认兼容 ============
  section('H. 工厂开关与向后兼容');
  check('工厂已注册三种后端', ['jsonl', 'sqlite', 'sqlite+lancedb'].every((n) => IDX.listBackends().includes(n)), IDX.listBackends().join(','));
  // 默认（soul.json 在沙箱不存在，storageConfig 走默认）应仍是 jsonl
  IDX.resetStorage();
  const def = IDX.getStorage();
  check('默认后端仍是 jsonl（零行为变化）', def.name === 'jsonl', def.name);
  check('默认后端满足契约', IFACE.assertStorage(def).ok);
  // selfCheck
  const sc = H.selfCheck(ROOT);
  check('联合后端自检全过', sc.every((t) => t.ok), JSON.stringify(sc.filter((t) => !t.ok)));
  const lc = F.selfCheck();
  check('索引层自检全过', lc.every((t) => t.ok), JSON.stringify(lc.filter((t) => !t.ok)));

} catch (e) {
  fail++;
  console.error('\n[测试异常]', e);
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n════════════════════════════════`);
console.log(`阶段3验收：通过 ${pass}，失败 ${fail}`);
console.log(`════════════════════════════════`);
process.exit(fail ? 1 : 0);
