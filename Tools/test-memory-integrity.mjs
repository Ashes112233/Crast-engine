// 阶段10验收测试（二）：记忆篡改检测。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Memory/ 与 Gate/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-integrity-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Memory'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'Gate'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ memoryIntegrity: { enabled: false } }), 'utf8');

const mi = await import('../engine/memory-integrity.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.memoryIntegrity = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  mi.resetConfigCache();
}

function writeMem(rel, lines) {
  const abs = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

console.log('=== 阶段10（二）：记忆篡改检测 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of mi.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', mi.normalizeParams().enabled === false);
check('导出齐全', ['normalizeParams', 'config', 'resetConfigCache', 'chainHash', 'fingerprint',
  'commit', 'verify', 'verifyAll', 'monitoredFiles', 'report', 'reset', 'selfCheck']
  .every((k) => typeof mi[k] === 'function'));

console.log('\n--- B. 链式哈希纯函数 ---');
check('确定性', mi.chainHash(['a', 'b'], 's') === mi.chainHash(['a', 'b'], 's'));
check('内容变化改变哈希', mi.chainHash(['a', 'b'], 's') !== mi.chainHash(['a', 'c'], 's'));
check('增行改变哈希', mi.chainHash(['a'], 's') !== mi.chainHash(['a', 'b'], 's'));
check('salt 改变哈希', mi.chainHash(['a'], 's1') !== mi.chainHash(['a'], 's2'));
check('哈希为 64 位 hex', /^[0-9a-f]{64}$/.test(mi.chainHash(['x'], 's')));

console.log('\n--- C. fingerprint 读文件 ---');
writeMem('Memory/semantic.jsonl', [{ text: 'a' }, { text: 'b' }]);
const fp = mi.fingerprint('Memory/semantic.jsonl');
check('fingerprint 成功且 2 行', fp.ok && fp.lines === 2, JSON.stringify(fp));
check('不存在的文件 → ok:false', mi.fingerprint('Memory/nope.jsonl').ok === false);

console.log('\n--- D. commit / verify 完整链路 ---');
setCfg({ enabled: true, files: [] });
const c1 = mi.commit('Memory/semantic.jsonl');
check('commit 成功', c1.ok === true, JSON.stringify(c1));
const v1 = mi.verify('Memory/semantic.jsonl');
check('commit 后 verify 通过（未篡改）', v1.ok === true && v1.changed === false, JSON.stringify(v1));

// 外部篡改：直接改文件内容（追加一行）
const abs = path.join(ROOT, 'Memory/semantic.jsonl');
fs.appendFileSync(abs, JSON.stringify({ text: 'tampered' }) + '\n', 'utf8');
const v2 = mi.verify('Memory/semantic.jsonl');
check('外部改内容 → changed=true', v2.changed === true && v2.ok === false, JSON.stringify(v2));

// 篡改行数（删除一行）
writeMem('Memory/semantic.jsonl', [{ text: 'only-one' }]);
const v3 = mi.verify('Memory/semantic.jsonl');
check('删行 → changed=true', v3.changed === true, JSON.stringify(v3));

console.log('\n--- E. verifyAll / report ---');
writeMem('Memory/episodic.jsonl', [{ text: 'e1' }]);
mi.commit('Memory/episodic.jsonl');
writeMem('Memory/semantic.jsonl', [{ text: 'a' }, { text: 'b' }]);
mi.commit('Memory/semantic.jsonl');
const va = mi.verifyAll();
check('verifyAll 全部一致', va.ok === true && va.checked === 2 && va.changed.length === 0, JSON.stringify(va));
// 篡改其中一份
fs.appendFileSync(path.join(ROOT, 'Memory/episodic.jsonl'), JSON.stringify({ text: 'x' }) + '\n', 'utf8');
const va2 = mi.verifyAll();
check('verifyAll 检出 1 处篡改', va2.ok === false && va2.changed.length === 1, JSON.stringify(va2.changed));
const rep = mi.report();
check('report 列出被改文件', rep.ok === false && rep.changed.some((c) => c.rel.includes('episodic')));

console.log('\n--- F. reset ---');
mi.reset('Memory/episodic.jsonl');
const vAfterReset = mi.verify('Memory/episodic.jsonl');
check('reset 后 verify 返回未提交', vAfterReset.uncommitted === true, JSON.stringify(vAfterReset));

console.log('\n--- G. 默认关零行为 ---');
// 先清掉之前测试产生的完整性文件，再验证「默认关不写盘」
const integrityFile = path.join(ROOT, 'Gate/memory-integrity.json');
if (fs.existsSync(integrityFile)) fs.unlinkSync(integrityFile);
setCfg({ enabled: false, files: [] });
check('默认关 commit → disabled', mi.commit('Memory/semantic.jsonl').error === 'disabled');
check('默认关 verify → skipped', mi.verify('Memory/semantic.jsonl').skipped === true);
check('默认关 verifyAll → skipped', mi.verifyAll().skipped === true);
check('默认关不产生 Gate/memory-integrity.json（未写盘）', !fs.existsSync(integrityFile));

console.log('\n--- H. monitoredFiles ---');
writeMem('Memory/a.jsonl', [{}]);
writeMem('Memory/b.jsonl', [{}]);
writeMem('Memory/c.txt', ['not-jsonl']);
setCfg({ enabled: false, files: [] });
const auto = mi.monitoredFiles();
check('自动扫 Memory/*.jsonl', auto.includes('Memory/a.jsonl') && auto.includes('Memory/b.jsonl') && !auto.includes('Memory/c.txt'), auto.join(','));
setCfg({ enabled: false, files: ['Memory/a.jsonl'] });
check('显式 files 优先', mi.monitoredFiles().length === 1 && mi.monitoredFiles()[0] === 'Memory/a.jsonl');

console.log('\n--- I. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/memory-integrity.mjs', import.meta.url), 'utf8');
check('不含主观意识宣称', !/拥有主观意识|具备自我意识|我真的在思考自己/i.test(src));
check('不宣称加密/密码学防线（诚实定位）', !/防内行|密码学防线|签名|密钥/i.test(src) || /不是防内行的密码学防线/.test(src));

console.log(`\n阶段10（二）记忆篡改检测：通过 ${pass}，失败 ${fail}`);
if (fail) process.exit(1);
