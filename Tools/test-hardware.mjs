#!/usr/bin/env node
// test-hardware.mjs —— 全场景端云自适应部署向导的确定性单元测试
// 覆盖 T1~T4 × 有/无云端 的全部组合，断言模型拉取建议与路由策略 100% 正确；
// 并验证 T1 无 Key 必须判定为 error（向导拒绝放行）。
//
// 运行：node Tools/test-hardware.mjs
import {
  computeTier, suggestLocalModels, planRouting, validateKey, MODEL_PLAN,
} from './setup-wizard.mjs';

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; }
  else { fail++; fails.push(`${name} ${extra}`); }
}
function eq(name, a, b) { check(name, a === b, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); }

// -------- 1) computeTier：显存分档 + 纯 CPU 16G 边界 --------
// 有独显
eq('tier 4G 显存 → T2', computeTier({ vramGB: 4, ramGB: 32 }), 'T2');
eq('tier 6G 显存 → T2', computeTier({ vramGB: 6, ramGB: 32 }), 'T2');
eq('tier 8G 显存 → T3', computeTier({ vramGB: 8, ramGB: 32 }), 'T3');
eq('tier 12G 显存 → T3', computeTier({ vramGB: 12, ramGB: 32 }), 'T3');
eq('tier 16G 显存 → T4', computeTier({ vramGB: 16, ramGB: 32 }), 'T4');
eq('tier 24G 显存 → T4', computeTier({ vramGB: 24, ramGB: 64 }), 'T4');
// 无独显 / 显存<4
eq('tier 无独显+8G 内存 → T1', computeTier({ vramGB: 0, ramGB: 8 }), 'T1');
eq('tier 无独显+4G 内存 → T1', computeTier({ vramGB: 0, ramGB: 4 }), 'T1');
eq('tier 无独显+16G 内存 → T2（纯 CPU 16G）', computeTier({ vramGB: 0, ramGB: 16 }), 'T2');
eq('tier 无独显+32G 内存 → T2（纯 CPU 16G）', computeTier({ vramGB: 0, ramGB: 32 }), 'T2');
eq('tier 3G 显存+8G 内存 → T1', computeTier({ vramGB: 3, ramGB: 8 }), 'T1');

// -------- 2) suggestLocalModels：模型分流 --------
eq('T1 chat 为空', suggestLocalModels('T1').chat, '');
eq('T1 embed = bge-m3', suggestLocalModels('T1').embed, 'bge-m3');
eq('T2 chat = qwen2.5:3b', suggestLocalModels('T2').chat, 'qwen2.5:3b');
eq('T3 chat = qwen2.5:8b', suggestLocalModels('T3').chat, 'qwen2.5:8b');
eq('T4 chat = qwen2.5:14b', suggestLocalModels('T4').chat, 'qwen2.5:14b');
eq('T1 label = 极低配', suggestLocalModels('T1').label, '极低配');

// -------- 3) planRouting：T1~T4 × 有/无云端 --------
// T1
eq('T1 + 云端 → cloud', planRouting({ tier: 'T1', hasCloud: true }).mode, 'cloud');
check('T1 + 云端 ok', planRouting({ tier: 'T1', hasCloud: true }).ok === true);
eq('T1 + 无云端 → error', planRouting({ tier: 'T1', hasCloud: false }).mode, 'error');
check('T1 + 无云端 ok=false', planRouting({ tier: 'T1', hasCloud: false }).ok === false);
// T2
eq('T2 + 云端 → dual', planRouting({ tier: 'T2', hasCloud: true }).mode, 'dual');
eq('T2 + 无云端 → local', planRouting({ tier: 'T2', hasCloud: false }).mode, 'local');
// T3
eq('T3 + 云端 → dual', planRouting({ tier: 'T3', hasCloud: true }).mode, 'dual');
eq('T3 + 无云端 → local', planRouting({ tier: 'T3', hasCloud: false }).mode, 'local');
// T4
eq('T4 + 云端 → dual', planRouting({ tier: 'T4', hasCloud: true }).mode, 'dual');
eq('T4 + 无云端 → local', planRouting({ tier: 'T4', hasCloud: false }).mode, 'local');

// -------- 4) T1 无 Key 必须报错退出（向导拒绝放行）--------
const t1NoKey = planRouting({ tier: 'T1', hasCloud: false });
check('T1 无 Key：向导必须拒绝放行（ok=false & mode=error）', t1NoKey.ok === false && t1NoKey.mode === 'error', JSON.stringify(t1NoKey));
// 模拟 main 的强制守卫：T1 且未提供 Key → 退出码非 0
const wouldExit = (tier, cloudKey) => {
  const routing = planRouting({ tier, hasCloud: !!cloudKey });
  return !routing.ok; // true=应报错退出
};
check('T1 + 空 Key → 应报错退出', wouldExit('T1', '') === true);
check('T1 + 有效 Key → 不应退出', wouldExit('T1', 'sk-abcdefghijklmnopqrstuvwx123456') === false);
check('T2 + 空 Key → 不应退出（纯本地允许）', wouldExit('T2', '') === false);

// -------- 5) validateKey --------
check('空 key 无效', validateKey('') === false || validateKey('').ok === false, '');
check('合法 key 有效', validateKey('sk-abcdefghijklmnopqrstuvwx123456').ok === true);
check('无 sk- 前缀无效', validateKey('abcdefghijklmnopqrstuvwx123456').ok === false);
check('带空格无效', validateKey('sk-abc def').ok === false);

// -------- 6) 反向：T1 有 Key、T2~T4 有/无 Key 都应放行 --------
for (const t of ['T1', 'T2', 'T3', 'T4']) {
  check(`${t} 有 Key 放行`, wouldExit(t, 'sk-abcdefghijklmnopqrstuvwx123456') === false);
}
for (const t of ['T2', 'T3', 'T4']) {
  check(`${t} 无 Key 放行（纯本地）`, wouldExit(t, '') === false);
}

console.log(`\n=== test-hardware 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail) {
  console.log('失败项：');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
} else {
  console.log('全部通过 ✓');
}
