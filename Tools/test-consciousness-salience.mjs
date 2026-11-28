// 阶段6验收测试：显著性打分 + 有意识/无意识分流。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Memory/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'salience-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Memory'), { recursive: true });
function setSalience(cfg) {
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ consciousness: { salience: cfg } }), 'utf8');
}
setSalience({ enabled: false });

const sal = await import('../engine/consciousness-salience.mjs');
const cons = await import('../engine/consciousness.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
function switchCfg(cfg) { setSalience(cfg); cons.resetSalienceCache(); }
const highFactors = { affectDelta: 1, beliefConflict: 1, memoryWeight: 1, personaMatch: 1, freshness: 1 };
const lowFactors = { affectDelta: 0, beliefConflict: 0, memoryWeight: 0, personaMatch: 0, freshness: 0 };

console.log('=== 阶段6：显著性打分 + 有意识/无意识分流 ===\n');
console.log('--- A. 打分模块自检与契约 ---');
for (const t of sal.selfCheck()) check(t.name, t.ok, t.detail);
check('默认关闭', sal.normalizeParams().enabled === false);
check('导出齐全', ['score', 'scoreCandidates', 'normalizeParams', 'normalizeFactors', 'freshnessOf', 'selfCheck'].every((k) => typeof sal[k] === 'function'));

console.log('\n--- B. 五因子可独立驱动分数 ---');
const P0 = { ...sal.normalizeParams(), base: 0 };
for (const k of ['affectDelta', 'beliefConflict', 'memoryWeight', 'personaMatch', 'freshness']) {
  const s = sal.score({ [k]: 1 }, { params: P0 });
  check(`${k}=1 能单独拉高分`, s > 0.1, String(s.toFixed(3)));
}
check('全 0 → base', sal.score(lowFactors, { params: P0 }) === 0);
check('全 1 → 上限', sal.score(highFactors, { params: { ...P0, base: 0.1 } }) > 0.99);

console.log('\n--- C. 权重可配与钳制 ---');
const w = sal.normalizeParams({ weights: { affectDelta: 3, beliefConflict: 0, memoryWeight: 0, personaMatch: 0, freshness: 0 }, base: 0 });
check('权重归一到 1', Math.abs(Object.values(w.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
check('单因子满分 → 1', sal.score({ affectDelta: 1 }, { params: w }) === 1, String(sal.score({ affectDelta: 1 }, { params: w })));
const bad = sal.normalizeParams({ base: 99, weights: { affectDelta: -5 } });
check('坏 base 钳制', bad.base <= 0.5, String(bad.base));
check('坏权重钳制且非负', bad.weights.affectDelta >= 0 && bad.weights.affectDelta <= 1, String(bad.weights.affectDelta));

console.log('\n--- D. 人格调制 ---');
const hiN = sal.score({ affectDelta: 0.5 }, { params: P0, persona: { ocean: { N: 0.95 } } });
const loN = sal.score({ affectDelta: 0.5 }, { params: P0, persona: { ocean: { N: 0.05 } } });
check('N 高 → 情绪波动更显著', hiN > loN, `${hiN.toFixed(3)} > ${loN.toFixed(3)}`);
const hiConflict = sal.score({ beliefConflict: 0.5 }, { params: P0, persona: { ocean: { A: 0.1 } } });
const loConflict = sal.score({ beliefConflict: 0.5 }, { params: P0, persona: { ocean: { A: 0.9 } } });
check('A 低 → 信念冲突更扎眼', hiConflict > loConflict, `${hiConflict.toFixed(3)} > ${loConflict.toFixed(3)}`);
check('usePersonaMod=false 关闭调制', sal.score({ affectDelta: 0.5 }, { params: { ...P0, usePersonaMod: false }, persona: { ocean: { N: 0.95 } } }) === sal.score({ affectDelta: 0.5 }, { params: { ...P0, usePersonaMod: false }, persona: { ocean: { N: 0.05 } } }));

console.log('\n--- E. 新鲜度 ---');
const now = Date.now();
check('刚发生≈1', sal.freshnessOf(now, now, 30 * 60_000) > 0.99);
check('15分钟前≈0.5', Math.abs(sal.freshnessOf(now - 15 * 60_000, now, 30 * 60_000) - 0.5) < 0.01);
check('超窗口=0', sal.freshnessOf(now - 40 * 60_000, now, 30 * 60_000) === 0);

console.log('\n--- F. 默认关：broadcast 逐字节等价旧行为 ---');
switchCfg({ enabled: false });
const rOff = cons.broadcast([
  { source: 'percept', content: '高分内容', salience: 0.9 },
  { source: 'memory', content: '低分内容', salience: 0.1 },
]);
check('默认关 focus 由手填 salience 决定', rOff.focus?.content === '高分内容', rOff.focus?.content);
check('默认关低分被丢弃（不进后台）', cons.backgroundDigest().length === 0);
check('salience() 关闭时返回原值', cons.salience({ salience: 0.77 }, highFactors) === 0.77);
cons.clear();
check('带 factors 的候选在关闭时也不重算', cons.broadcast([{ source: 'logic', content: '带因子', salience: 0.2, factors: highFactors }]).focus === null);

console.log('\n--- G. 开启后：低分进后台、不进主推演 ---');
switchCfg({ enabled: true, base: 0.05, weights: { affectDelta: 0.4, beliefConflict: 0.3, memoryWeight: 0.1, personaMatch: 0.1, freshness: 0.1 } });
cons.clear();
const rOn = cons.broadcast([
  { source: 'percept', content: '强烈情绪事件', salience: 0.1, factors: highFactors },
  { source: 'time', content: '无关背景琐事', salience: 0.9, factors: lowFactors },
]);
const bg = cons.backgroundDigest();
check('高分候选进入主意识', rOn.broadcast.some((b) => b.content === '强烈情绪事件'), JSON.stringify(rOn.broadcast.map((b) => b.content)));
check('低分候选被踢出主意识', !rOn.broadcast.some((b) => b.content === '无关背景琐事'));
check('低分候选进后台', bg.some((b) => b.content === '无关背景琐事'), JSON.stringify(bg.map((b) => b.content)));
check('后台项带来源与分数', bg[0] && typeof bg[0].source === 'string' && typeof bg[0].salience === 'number');
const dir = cons.directive();
check('后台内容不进 directive（主意识推演）', !dir.includes('无关背景琐事'), dir.slice(0, 80));
check('高分内容进 directive', dir.includes('强烈情绪事件'));

console.log('\n--- H. 后台容量与默认关清理 ---');
switchCfg({ enabled: true, backgroundCap: 2 });
cons.clear();
for (let i = 0; i < 5; i++) cons.broadcast([{ source: 'percept', content: `后台${i}`, salience: 0.1, factors: lowFactors }]);
check('后台容量受限', cons.backgroundDigest(10).length <= 2, String(cons.backgroundDigest(10).length));
switchCfg({ enabled: false });
const rBackOff = cons.broadcast([{ source: 'percept', content: '关闭后手填', salience: 0.8 }]);
check('关闭后重新走手填 salience', rBackOff.focus?.content === '关闭后手填', rBackOff.focus?.content);

console.log('\n--- I. 表述边界 ---');
check('模块声明仿真工程定位', fs.readFileSync(new URL('../engine/consciousness-salience.mjs', import.meta.url), 'utf8').includes('认知流程仿真工程'));
check('自检不含主观意识宣称', !sal.selfCheck().some((t) => /主观意识|有意识|自我意识/.test(t.name)));

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n阶段6验收测试：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
