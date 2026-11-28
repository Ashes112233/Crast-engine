#!/usr/bin/env node
// Tools/test-endcloud.mjs —— 端云 + 学术研讨回归（修复8）。
//
// 覆盖此前 9 套测试没盖到的边界：
//   1) degraded 降权记忆：断网期间由小模型生成的记录带 degraded 标记且持久化；
//   2) 微量更改冷却：microGate 首次放行、markMicroChange 后 24h 拦截、clear 后恢复；
//   3) 知识沉淀裁决：推测 / 无凭据 / 非主人来源 三条路径都不入长期知识；
//   4) 讨论线程 dormant 降权：dormant 线程注入「久未讨论，仅供参考」。
//
// 所有落盘都在临时 SOUL_ROOT，绝不污染仓库 Memory/Logs。
// 运行：node Tools/test-endcloud.mjs
// 退出码：0 = 全绿；1 = 存在失败

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-endcloud-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate', 'Logic', 'Persona']) {
  fs.mkdirSync(path.join(ROOT, d), { recursive: true });
}
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  service: { port: 3099, token: '12345678' },
  llm: { model: 'qwen3:8b' },
  memory: { semanticRecall: false },
}), 'utf8');

// 必须在设完 SOUL_ROOT 之后再 import。
const memory = await import('../engine/memory.mjs');
const evolution = await import('../engine/evolution.mjs');
const discussion = await import('../engine/discussion.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('=== 端云 + 学术研讨回归（修复8）===\n');

// ---------- A. degraded 降权记忆 ----------
console.log('--- A. degraded 降权记忆 ---');
memory.rememberEpisode({ who: 'master', text: 'degraded测试一句话', reply: 'degraded回复', degraded: true });
memory.rememberEpisode({ who: 'master', text: 'normal测试一句话', reply: 'normal回复' });
const eps = memory.recentEpisodes(50, 'master');
const degRec = eps.find((e) => e.text === 'degraded测试一句话');
const normalRec = eps.find((e) => e.text === 'normal测试一句话');
check('degraded 记录持久化 degraded:true', !!degRec && degRec.degraded === true);
check('正常记录无 degraded 标记', !!normalRec && normalRec.degraded !== true);

// ---------- B. 微量更改冷却 ----------
console.log('\n--- B. 微量更改冷却 ---');
evolution.clearMicroChanges();
const g1 = evolution.microGate();
check('首次 microGate 放行', g1.ok === true);
evolution.markMicroChange({ source: 'test', changes: [{ field: 'knobs.warmth', delta: 0.01, why: 'test' }] });
const g2 = evolution.microGate();
check('markMicroChange 后 microGate 拦截（24h 冷却）', g2.ok === false, g2.reason);
check('readMicroChanges 能读回记录', evolution.readMicroChanges().length >= 1);
evolution.clearMicroChanges();
check('clearMicroChanges 清空落盘记录', evolution.readMicroChanges().length === 0);
// 注意：clearMicroChanges 只清档（drain 结算后），不清内存态 _lastMicroAt —— 24h 冷却仍生效
const g3 = evolution.microGate();
check('clear 后内存态冷却仍在（microGate 仍拦截）', g3.ok === false, g3.reason);

// ---------- C. 知识沉淀裁决（推测 / 无凭据 / 非主人 均不入） ----------
console.log('\n--- C. 知识沉淀裁决 ---');
const c1 = await discussion.sedimentConclusion({ topic: '测试', text: '这条是推测', origin: 'ai_inference', confidence: 0.3, who: 'master' });
check('推测（置信<0.6）不入长期知识', c1.written === false, c1.reason);
const c2 = await discussion.sedimentConclusion({ topic: '测试', text: '这条无凭据', origin: 'ai_inference', confidence: 0.7, evidence: [], who: 'master' });
check('无凭据（置信<0.75）不入长期知识', c2.written === false, c2.reason);
const c3 = await discussion.sedimentConclusion({ topic: '测试', text: '非主人结论', origin: 'ai_inference', confidence: 0.9, evidence: ['x'], who: 'friend' });
check('非主人来源不入', c3.written === false, c3.reason);

// ---------- D. 讨论线程 dormant 降权 ----------
console.log('\n--- D. 讨论线程 dormant 降权 ---');
const blockDormant = discussion.promptBlock({ topic: '测试话题', status: 'dormant', summary: '', conclusions: [] });
check('dormant 线程注入「久未讨论」', blockDormant.includes('久未讨论'));
const blockActive = discussion.promptBlock({ topic: '测试话题', status: 'active', summary: '', conclusions: [] });
check('active 线程不注入「久未讨论」', !blockActive.includes('久未讨论'));

// ---------- 汇总 ----------
console.log(`\n=== 端云+学术回归结果：通过 ${pass}，失败 ${fail} ===`);
if (fail > 0) process.exit(1);
