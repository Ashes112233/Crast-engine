#!/usr/bin/env node
// Tools/test-input-surface.mjs —— 输入面加固回归（P2）。
//
// 覆盖 3 条与「不要把不该进的东西放进来 / 不要把它放出去」相关的边界：
//   1) 核心记忆只收 master：非使用者来源（who/source 非 master）写核心记忆被拒、且未落盘；
//      使用者亲口说的能正常写入。
//   2) 好友不召回 master 记忆：记忆层 recall/recallAsync/memoryDirective 自带 who 门控
//      （2026-11-27 隐私契约下沉）：
//        · 不传 who → 默认按 master 处理，旧调用方行为不变；
//        · who:'master' → 能命中核心记忆；
//        · who:'friend' → 只允许 learn 公开知识域，核心（talk 域）不可见；
//          memoryDirective(who:'friend') 不注入核心记忆、不含私密内容。
//      引擎上层仍保留 isMasterTalk 短路（双保险），这层用 systemPromptDynamic 验证。
//      （soul.mjs 里 `isMasterTalk = String(who) === 'master'` 是私有局部量、不导出；
//        它与 systemPromptDynamic 的 isMaster 同源，故用后者做可运行的行为断言。）
//   3) burst 不超限：burst.plan 在 maxBeats=3 下，任意长文本 parts.length <= 3。
//
// 所有落盘都在临时 SOUL_ROOT，绝不污染仓库 Memory/Logs。
//
// 运行：node Tools/test-input-surface.mjs
// 退出码：0 = 全绿；1 = 存在失败

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-input-surface-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate', 'Logic', 'Persona']) {
  fs.mkdirSync(path.join(ROOT, d), { recursive: true });
}
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  service: { port: 3099, token: '12345678' },
  llm: { model: 'qwen3:8b' },
  // 关掉语义召回：本用例只验证 who 门控，不依赖向量服务，保持确定性
  memory: { semanticRecall: false },
}), 'utf8');

// 必须在设完 SOUL_ROOT 之后再 import。
const memory = await import('../engine/memory.mjs');
const burst = await import('../engine/burst.mjs');
const soulMod = await import('../engine/soul.mjs');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

// ═════════════════════════════════════════════════════════════
// 1) 核心记忆只收 master
// ═════════════════════════════════════════════════════════════
console.log('\n[1] 核心记忆只收 master');
{
  const PRIVATE = '使用者的私密暗号是紫罗兰色';
  check('控制器：初始核心记忆为空', memory.coreList().length === 0, `len=${memory.coreList().length}`);

  // 好友来源（源标记 qq_friend，等价于 who:'friend' 的非 master 来源）
  const friendRec = memory.rememberCore('好友想把这句话塞进核心记忆', { source: 'qq_friend' });
  check('来源=qq_friend（好友）→ 核心记忆拒收（返回 null）', friendRec === null, JSON.stringify(friendRec));
  check('拒收后核心记忆未落盘该条', !memory.coreList().some((r) => String(r.text || '').includes('好友想把这句话塞进核心记忆')));

  // 学来的来源
  const learnedRec = memory.rememberCore('从网页学来的一句', { source: 'learned' });
  check('来源=learned（学来的）→ 核心记忆拒收（返回 null）', learnedRec === null);

  // 使用者亲口说的 → 收
  const masterRec = memory.rememberCore(PRIVATE, { source: 'master' });
  check('来源=master → 核心记忆正常写入', !!masterRec && masterRec.origin === 'master', JSON.stringify(masterRec || {}).slice(0, 120));
  check('master 写入后核心记忆可查到该条', memory.coreList().some((r) => String(r.text || '').includes(PRIVATE)));
  check('非 master 的两条都没进核心表', memory.coreList().length === 1, `len=${memory.coreList().length}`);
}

// ═════════════════════════════════════════════════════════════
// 2) 好友不召回 master 记忆（记忆层 who 门控）
// ═════════════════════════════════════════════════════════════
console.log('\n[2] 好友不召回 master 记忆（记忆层 who 门控）');
{
  const PRIVATE = '紫罗兰色';
  // 公开知识（learn 域）：非 master 唯一允许读的域
  const PUBLIC = '公开知识：水的沸点是一百摄氏度';
  memory.rememberFact({ text: PUBLIC, source: 'learned', confidence: 0.9 });

  // 1) 旧调用（不传 who）必须仍按 master 处理 —— 向后兼容
  const hitsDefault = memory.recall('私密暗号 紫罗兰色', 5);
  check('recall 不传 who → 仍按 master 召回核心记忆（向后兼容）',
    Array.isArray(hitsDefault) && hitsDefault.some((r) => String(r.text || '').includes(PRIVATE)), `hits=${hitsDefault.length}`);

  // 2) 显式 master
  const hitsAsMaster = memory.recall('私密暗号 紫罗兰色', 5, { who: 'master' });
  check('recall(who:"master") 命中核心记忆',
    hitsAsMaster.some((r) => String(r.text || '').includes(PRIVATE)), `hits=${hitsAsMaster.length}`);

  // 3) 非 master：核心记忆（talk 域）绝不可见
  const hitsAsFriend = memory.recall('私密暗号 紫罗兰色', 5, { who: 'friend' });
  check('recall(who:"friend") 不返回 master 核心记忆',
    Array.isArray(hitsAsFriend) && !hitsAsFriend.some((r) => String(r.text || '').includes(PRIVATE)), `hits=${hitsAsFriend.length}`);

  // 4) 非 master 只能读 learn 公开域（结果每一条都必须是 learn）
  const learnHits = memory.recall('公开知识 水的沸点', 5, { who: 'friend' });
  check('recall(who:"friend") 可读 learn 公开知识域且不混入私有域',
    learnHits.length > 0
      && learnHits.every((r) => memory.domainOf(r) === memory.DOMAIN.LEARN)
      && learnHits.some((r) => String(r.text || '').includes(PUBLIC)),
    `hits=${learnHits.length}`);

  // 5) recallAsync 同签名同门控
  const aMaster = await memory.recallAsync('私密暗号 紫罗兰色', 5, { who: 'master' });
  check('recallAsync(who:"master") 命中核心记忆',
    aMaster.some((r) => String(r.text || '').includes(PRIVATE)), `hits=${aMaster.length}`);
  const aFriend = await memory.recallAsync('私密暗号 紫罗兰色', 5, { who: 'friend' });
  check('recallAsync(who:"friend") 不返回 master 核心记忆',
    Array.isArray(aFriend) && !aFriend.some((r) => String(r.text || '').includes(PRIVATE)), `hits=${aFriend.length}`);

  // 6) memoryDirective：非 master 不注入核心/私密（可含公开知识），master 仍看得到
  const friendDir = await memory.memoryDirective('私密暗号 紫罗兰色', 4, { who: 'friend' });
  check('memoryDirective(who:"friend") 不含核心记忆、不含私密内容',
    !friendDir.includes(PRIVATE) && !friendDir.includes('【核心记忆'),
    `len=${friendDir.length}`);
  check('memoryDirective(who:"friend") 只可能含 learn 公开知识（不含对话记忆段）',
    !friendDir.includes('【想起的相关的事'));
  const masterDir = await memory.memoryDirective('私密暗号 紫罗兰色', 4, { who: 'master' });
  check('memoryDirective(who:"master") 仍注入核心记忆',
    masterDir.includes(PRIVATE), `len=${masterDir.length}`);
  const defaultDir = await memory.memoryDirective('私密暗号 紫罗兰色', 4);
  check('memoryDirective 不传 who → 仍按 master 注入核心记忆（向后兼容）',
    defaultDir.includes(PRIVATE), `len=${defaultDir.length}`);

  // 上层门控（双保险）：非使用者会被注入「不是使用者本人 / 不许透露使用者记忆」的隔离规则。
  const friendPrompt = soulMod.systemPromptDynamic({ who: 'friend' });
  const masterPrompt = soulMod.systemPromptDynamic({ who: 'master' });
  check('好友 prompt 注入「不是使用者本人」隔离规则', /不是使用者本人/.test(friendPrompt));
  check('好友 prompt 明令「不许透露使用者的私事、记忆」', /不许透露使用者的私事、记忆/.test(friendPrompt));
  check('好友 prompt 不泄露 master 的私密记忆内容', !friendPrompt.includes(PRIVATE));
  check('master prompt 不注入好友隔离规则', !/不是使用者本人/.test(masterPrompt));
}

// ═════════════════════════════════════════════════════════════
// 3) burst 不超限
// ═════════════════════════════════════════════════════════════
console.log('\n[3] burst 不超限');
{
  const texts = [
    '太开心啦！今天遇到好多好事！我们一起庆祝吧！'.repeat(30),
    '第一句很长很长很长很长。第二句也长，也长也长。第三句。第四句收尾。'.repeat(20),
    '没有标点的一整段超长文本'.repeat(100),
  ];
  for (let i = 0; i < texts.length; i++) {
    const p = burst.plan(texts[i], {
      expression: { emotion: 'joy', arousal: 0.6 },
      config: { enabled: true, maxBeats: 3 },
    });
    check(`长文本#${i + 1} maxBeats=3 下 parts.length <= 3`, p.parts.length <= 3, `parts=${p.parts.length} mode=${p.mode}`);
  }
}

// ───────────────────────── 汇总 ─────────────────────────
console.log(`\n═══ 输入面加固：通过 ${pass} / ${pass + fail}，失败 ${fail} ═══`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
if (fail) { console.log('失败项：' + failures.join('；')); process.exit(1); }
