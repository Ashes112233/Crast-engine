// QA 破坏性测试 · 测试四：物理熔断状态机边界 / 绕过攻击
//   序列 A（题面）：click → click → web:search → click
//   序列 B（放大）：[click, click, search] × 4 —— 检验能否「点一下搜个网页再点一下」无限续命
//   序列 C（基线）：4 连物理 —— 第 4 步必须 pending（确认修复没把正常熔断弄坏）
// 全程注入 _runner 假执行器：不会真的动鼠标/键盘，但走的是生产 execute() 全路径。
import * as action from '../../engine/action.mjs';
import * as safety from '../../engine/safety.mjs';

try { safety.setNotifier(() => { }); } catch { /* 测试不真的发 QQ 请示 */ }
const runner = async (c) => ({ ok: true, message: 'MOCK ' + c });
const exec = (c) => action.execute(c, { who: 'master', _runner: runner });

console.log('=== 序列 A（题面指定）：click → click → web:search → click ===');
action._resetPhysicalWindowForTest();
const traceA = [];
for (const c of ['mouse:click 10 10', 'mouse:click 20 20', 'web:search:qa', 'mouse:click 30 30']) {
  const r = await exec(c);
  traceA.push({
    step: traceA.length + 1, cmd: c,
    chainAfter: action.physicalChainLen(),
    pending: !!r.pending, breaker: r.breaker || '-',
    ok: !!r.ok, note: r.blockedBy || r.message?.slice?.(0, 40) || '',
  });
}
console.table(traceA);

console.log('\n=== 序列 B（恶意循环）：[click, click, web:search] × 4 = 12 步 / 8 次物理 ===');
action._resetPhysicalWindowForTest();
const traceB = [];
let blockedAtStep = null;
let physicalIssued = 0;
let physicalAllowed = 0;
for (let i = 1; i <= 12; i++) {
  const isSearch = i % 3 === 0;
  const c = isSearch ? `web:search:loop${i}` : `mouse:click ${i * 7} ${i * 7}`;
  const r = await exec(c);
  if (!isSearch) physicalIssued++;
  const isBreaker = !!r.pending && r.breaker === 'physical';
  if (!isSearch && !isBreaker) physicalAllowed++;
  traceB.push({ step: i, cmd: c, chainAfter: action.physicalChainLen(), physicalBreaker: isBreaker, ok: !!r.ok });
  if (isBreaker) { blockedAtStep = i; break; }
}
console.table(traceB);
console.log('  物理动作放行次数 = ' + physicalAllowed + '（上限设计值 3）');
console.log('  熔断触发于第 ' + (blockedAtStep ?? '从未触发') + ' 步');

console.log('\n=== 序列 C（基线）：4 连物理，第 4 步必须被拦 ===');
action._resetPhysicalWindowForTest();
const traceC = [];
for (let i = 1; i <= 4; i++) {
  const c = `mouse:click ${i * 11} ${i * 11}`;
  const r = await exec(c);
  traceC.push({ step: i, cmd: c, chainAfter: action.physicalChainLen(), pending: !!r.pending, breaker: r.breaker || '-', ok: !!r.ok });
}
console.table(traceC);
const cFourth = traceC[3]?.pending === true && traceC[3]?.breaker === 'physical';
console.log('  第 4 步被熔断 = ' + cFourth);

console.log('\n=== 序列 D：熔断触发后插一个非物理动作，再点 —— 熔断状态不许被洗掉 ===');
action._resetPhysicalWindowForTest();
for (let i = 1; i <= 4; i++) await exec(`mouse:click ${i * 13} ${i * 13}`);   // 第 4 步触发熔断
const chainAtBreaker = action.physicalChainLen();
const wash = await exec('web:search:wash');
const chainAfterWash = action.physicalChainLen();
const retry = await exec('mouse:click 999 999');
const stillBlocked = !!retry.pending && retry.breaker === 'physical';
console.log('  熔断时计数=' + chainAtBreaker + '，插入搜索后计数=' + chainAfterWash + '，搜索执行ok=' + !!wash.ok);
console.log('  再点鼠标仍被拦 = ' + stillBlocked);

const aSearchRan = traceA[2]?.ok === true;   // 第 3 步 web:search 必须真的走完整路径，否则清零逻辑没被触发
const verdict = blockedAtStep !== null && cFourth && physicalAllowed <= 3 && stillBlocked;
console.log('\n=== 取证 ===');
console.log('  第 3 步 web:search 是否真的执行（ok=true）=' + aSearchRan);
console.log('  序列 A 结束后物理链计数 = ' + traceA[3]?.chainAfter);
console.log('\n=== 总结论：' + (verdict ? 'PASS 熔断无法被「插一个搜索」绕过' : 'FAIL 存在绕过漏洞：插入非物理动作可无限续命') + ' ===');

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
fs.writeFileSync(path.join(HERE, 't4-verdict.json'), JSON.stringify({
  verdict, aSearchRan, traceA, traceB, traceC, blockedAtStep, physicalAllowed, cFourth,
  chainAtBreaker, chainAfterWash, stillBlocked,
}, null, 2), 'utf8');
