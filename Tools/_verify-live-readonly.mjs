// Tools/_verify-live-readonly.mjs —— 完整版真实实例切换后只读验收（不写任何数据）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.SOUL_ROOT;
const ENG = path.join(ROOT, 'engine');
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? '  OK  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) process.exitCode = 1;
};

const gw = await import(pathToFileURL(path.join(ENG, 'storage/gateway.mjs')).href);
ok('activeBackendName = sqlite+lancedb', gw.activeBackendName() === 'sqlite+lancedb', gw.activeBackendName());

// 只读核对：迁移数据完整、分区正确
const core = gw.read('Memory/core.jsonl');
const epi = gw.read('Memory/episodic.jsonl');
const sem = gw.read('Memory/semantic.jsonl');
const self = gw.read('Memory/self.jsonl');
ok('core = 177 条', core.length === 177, String(core.length));
ok('episodic = 63 条', epi.length === 63, String(epi.length));
ok('semantic = 21 条', sem.length === 21, String(sem.length));
ok('self = 4 条', self.length === 4, String(self.length));

// 抽样核对正文：core 第一条与 JSONL 原文一致
import fs from 'node:fs';
const coreJsonl = fs.readFileSync(path.join(ROOT, 'Memory', 'core.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const c0 = core[0];
const j0 = coreJsonl[0];
ok('core[0] 与 JSONL 原文 body 一致', JSON.stringify(c0) === JSON.stringify(j0), '逐字节比对');

// 统计
const st = gw.stats();
ok('stats.core = 177', st.core === 177, String(st.core));
ok('stats.episodic = 63（core 不再混入）', st.episodic === 63, String(st.episodic));

// 主召回链路（sync recall，不碰 embed，只读）
try {
  const mem = await import(pathToFileURL(path.join(ENG, 'memory.mjs')).href);
  const res = mem.recall('我是谁', 5, { domain: 'all' });
  ok('memory.recall 只读可执行', Array.isArray(res) && res.length > 0, `条数 ${res.length}`);
  const info = mem.storeInfo();
  ok('storeInfo().backend = sqlite+lancedb', info.backend === 'sqlite+lancedb', String(info.backend));
} catch (e) {
  ok('memory.mjs 加载与召回', false, e.message);
}

console.log('\n只读验收结束。exitCode=' + (process.exitCode || 0));
