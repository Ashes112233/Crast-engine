// Tools/_verify-switch-e2e.mjs —— 切换后端后的端到端验收脚本（沙箱专用，临时）。
// 验证：backend=sqlite+lancedb 下，主链路存储网关 read/append/stats 与 memory.mjs 召回正常。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.SOUL_ROOT;
if (!ROOT) { console.error('需要 SOUL_ROOT'); process.exit(1); }

// 1) 写沙箱 soul.json：联合模式
const soulCfg = {
  memory: {
    storage: {
      backend: 'sqlite+lancedb',
      sqlite: { file: 'Memory/memory.sqlite', busyTimeoutMs: 3000, journalMode: 'WAL' },
      lancedb: { dir: 'Memory/lance', driver: 'auto', dimension: 0, metric: 'cosine', syncOnWrite: true, table: 'memory_vectors' },
      hybrid: { recallOversample: 3, autoIndexOnAppend: true, failIndexSilently: true },
    },
  },
};
fs.mkdirSync(ROOT, { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soulCfg, null, 2));

const ok = (name, cond, detail = '') => {
  console.log(`${cond ? '  OK  ' : '  FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) process.exitCode = 1;
};

const ENG = 'D:/SoulEve-OSS/engine';
const gw = await import(pathToFileURL(path.join(ENG, 'storage/gateway.mjs')).href);

// 2) 网关后端名
ok('activeBackendName = sqlite+lancedb', gw.activeBackendName() === 'sqlite+lancedb', gw.activeBackendName());

// 3) 核心/情景记忆读回（迁移数据）
const core = gw.read('Memory/core.jsonl');
ok('read core.jsonl = 177 条', core.length === 177, String(core.length));
const epi = gw.read('Memory/episodic.jsonl');
ok('read episodic.jsonl = 63 条', epi.length === 63, String(epi.length));
const sem = gw.read('Memory/semantic.jsonl');
ok('read semantic.jsonl = 21 条', sem.length === 21, String(sem.length));

// 4) 抽样核对正文完整性（core 第一条含 text 字段）
const c0 = core[0];
ok('core[0] 有 text/kind 字段', c0 && typeof c0.text === 'string' && !!c0.kind, JSON.stringify(Object.keys(c0 || {})).slice(0, 80));

// 5) append 新记忆 → 读回
const testId = 'e2e-test-' + Date.now();
gw.append('Memory/episodic.jsonl', { id: testId, ts: Date.now(), kind: 'episodic', text: '端到端验收测试记忆', subject: 'AI_self', origin: 'test' });
const after = gw.read('Memory/episodic.jsonl');
const found = after.find((r) => r.id === testId);
ok('append 后 read 读回新记忆', !!found, found ? found.text : '未找到');
ok('episodic 条数 = 64', after.length === 64, String(after.length));

// 6) 统计
const st = gw.stats();
ok('stats 有 core/episodic 计数', st.core === 177 && st.episodic === 64, JSON.stringify({ core: st.core, episodic: st.episodic }));
const cs = gw.cacheStats();
ok('cacheStats.backend = sqlite+lancedb', cs.backend === 'sqlite+lancedb', String(cs.backend));

// 7) 向量缓存仍走 mstore（vectors.bin 独立，不随后端变）——主链路传的是「向量数组」语义
const av = gw.appendVec([0.1, 0.2, 0.3]);
ok('appendVec 仍走 mstore（返回 {vo,vd} 语义）', av && typeof av.vo === 'number' && typeof av.vd === 'number', JSON.stringify(av));
const rv = gw.readVec(av.vo, av.vd);
ok('readVec 读回向量', rv && rv.length === 3 && typeof rv[0] === 'number', JSON.stringify(rv));

// 8) memory.mjs 主召回（sync recall，bigram，不碰 embed）
try {
  const mem = await import(pathToFileURL(path.join(ENG, 'memory.mjs')).href);
  const res = mem.recall('你叫什么名字', 5, { domain: 'all' });
  ok('memory.recall 可执行（返回数组）', Array.isArray(res), `条数 ${res.length}`);
  const storeInfo = mem.storeInfo();
  ok('memory.storeInfo().backend = sqlite+lancedb', storeInfo.backend === 'sqlite+lancedb', String(storeInfo.backend));
  const st2 = mem.stats();
  ok('memory.stats() 正常', st2 && typeof st2 === 'object', JSON.stringify({ core: st2.core, tiers: st2.tiers }));
} catch (e) {
  ok('memory.mjs 加载与召回', false, e.message);
}

console.log('\n端到端验收结束。exitCode=' + (process.exitCode || 0));
