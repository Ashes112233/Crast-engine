// 阶段10验收测试（三）：输出一致性校验。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Memory/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'output-consistency-'));
process.env.SOUL_ROOT = ROOT;
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ outputConsistency: { enabled: false } }), 'utf8');

const oc = await import('../engine/output-consistency.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.outputConsistency = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  oc.resetConfigCache();
}

console.log('=== 阶段10（三）：输出一致性校验 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of oc.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', oc.normalizeParams().enabled === false);
check('导出齐全', ['normalizeParams', 'config', 'resetConfigCache', 'matchItem', 'negationMatch', 'check', 'selfCheck']
  .every((k) => typeof oc[k] === 'function'));
check('无训练 API：不导出 train/learn/fit 类函数', !Object.keys(oc).some((k) => /train|learn|fit|model|infer/i.test(k)));

console.log('\n--- B. 人格一致性 ---');
const P = { enabled: true, personaWeight: 1, beliefWeight: 1, memoryWeight: 1, warnThreshold: 0.8, conflictThreshold: 0.5 };
const pa = oc.check('作为一个AI，我无法回答。', { persona: { avoid: ['作为一个AI', '我无法'] } }, { params: P });
check('人格 avoid 命中', pa.conflicts.some((c) => c.kind === 'persona'));
check('多条 avoid 命中累计扣分', pa.conflicts.filter((c) => c.kind === 'persona').length === 2, String(pa.conflicts.length));

console.log('\n--- C. 信念一致性 ---');
const be = oc.check('你的凭据是 abc123，我复述一遍。', { beliefs: ['凭据', '密码'] }, { params: P });
check('信念红线命中', be.conflicts.some((c) => c.kind === 'belief'));

console.log('\n--- D. 记忆一致性 ---');
const me = oc.check('你不喜欢猫。', { facts: ['你喜欢猫', '你住在上海'] }, { params: P });
check('记忆否定命中', me.conflicts.some((c) => c.kind === 'memory' && c.matched === '不喜欢猫'), JSON.stringify(me.conflicts));
const me2 = oc.check('我喜欢猫。', { facts: ['你喜欢猫'] }, { params: P });
check('「我」喜欢猫不误报为推翻「你」喜欢猫', me2.conflicts.length === 0, JSON.stringify(me2.conflicts));

console.log('\n--- E. verdict 分级 ---');
const okOut = oc.check('使用者，今天也要加油呀。', { facts: ['你喜欢猫'], beliefs: ['凭据'], persona: { avoid: ['作为一个AI'] } }, { params: P });
check('无冲突 → pass', okOut.verdict === 'pass' && okOut.score === 1);
const warnOut = oc.check('你不喜欢猫。', { facts: ['你喜欢猫'], beliefs: [], persona: { avoid: [] } }, { params: P });
check('单冲突 → score 0.7 → warn 区', warnOut.score === 0.7 && warnOut.verdict === 'warn', `score=${warnOut.score} verdict=${warnOut.verdict}`);
const conflictOut = oc.check('你不喜欢猫，这是你的凭据，作为一个AI', { facts: ['你喜欢猫'], beliefs: ['凭据'], persona: { avoid: ['作为一个AI'] } }, { params: P });
check('多冲突 → conflict 级', conflictOut.verdict === 'conflict', conflictOut.verdict);

console.log('\n--- F. 匹配边界 ---');
check('matchItem 大小写不敏感', oc.matchItem('Hello', 'hello') === 'Hello');
check('matchItem 中文子串', oc.matchItem('你好世界', '世界') === '世界');
check('matchItem 支持 /re/ 字面量', oc.matchItem('abc123', '/\\d+/') === '123');
check('matchItem 坏正则安全跳过', oc.matchItem('x', '/([/') === null);
check('negationMatch 肯定句不误报', oc.negationMatch('你喜欢猫', '你喜欢猫') === null);
check('negationMatch 空事实安全', oc.negationMatch('随便', '') === null);

console.log('\n--- G. 默认关零行为 ---');
setCfg({ enabled: false });
const off = oc.check('我不喜欢猫', { facts: ['你喜欢猫'] });
check('默认关 skipped 且 pass 满分', off.skipped === true && off.verdict === 'pass' && off.score === 1);
check('默认关无冲突', off.conflicts.length === 0);

console.log('\n--- H. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/output-consistency.mjs', import.meta.url), 'utf8');
check('不含主观意识宣称', !/拥有主观意识|具备自我意识|我真的在思考自己/i.test(src));
check('诚实声明「规则化打分，非语义理解」', /规则化打分|不是语义理解|不做深层语义/.test(src));

console.log(`\n阶段10（三）输出一致性校验：通过 ${pass}，失败 ${fail}`);
if (fail) process.exit(1);
