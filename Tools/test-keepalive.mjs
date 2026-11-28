// 精准分角色保活策略的确定性单元测试（不依赖真实 Ollama / 云端，纯函数 + 模块态）。
// 运行：node Tools/test-keepalive.mjs
import assert from 'node:assert';
import {
  resolveKeepAlive, residentModelNames, classifyLoadedModels, setCloudDegraded,
} from '../engine/llm.mjs';

let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ✓ ${name}`); };
const fail = (name, e) => { console.error(`  ✗ ${name}\n    ${e.stack || e}`); process.exitCode = 1; };

// 一份贴近生产的 soul.llm 配置（无 'auto'，便于确定性断言）
const S = {
  llm: {
    keepAlive: { companion: -1, fast: -1, judge: -1, chat: '10m', reasoner: '10m', vision: 0 },
    roles: {
      companion: 'qwen3:8b', fast: 'qwen3:8b', judge: 'deepseek-r1:8b',
      chat: 'deepseek-r1:8b', vision: 'qwen3-vl:4b',
    },
    embedModel: 'bge-m3',
  },
  cloud: { keepEmbedModel: 'bge-m3' },
};

// ── 1) 云端健康（degraded=false）：小脑永驻 -1，按需大脑按配置 ──
setCloudDegraded(false);
try {
  assert.strictEqual(resolveKeepAlive('companion', S), -1, 'companion 应永驻');
  assert.strictEqual(resolveKeepAlive('fast', S), -1, 'fast 应永驻');
  assert.strictEqual(resolveKeepAlive('judge', S), -1, 'judge 应永驻');
  assert.strictEqual(resolveKeepAlive('embed', S), -1, 'embed 应永驻');
  assert.strictEqual(resolveKeepAlive('chat', S), '10m', 'chat 云端健康应 10m');
  assert.strictEqual(resolveKeepAlive('reasoner', S), '10m', 'reasoner 云端健康应 10m');
  assert.strictEqual(resolveKeepAlive('vision', S), 0, 'vision 应用完即走');
  assert.strictEqual(resolveKeepAlive('unknown', S), 0, '未知角色默认用完即走');
  ok('云端健康：分角色保活策略正确');
} catch (e) { fail('云端健康：分角色保活策略', e); }

// ── 2) 云端降级（degraded=true）：按需大脑拉长到 60m，小脑仍 -1 ──
setCloudDegraded(true);
try {
  assert.strictEqual(resolveKeepAlive('companion', S), -1, 'companion 降级仍永驻');
  assert.strictEqual(resolveKeepAlive('judge', S), -1, 'judge 降级仍永驻');
  assert.strictEqual(resolveKeepAlive('chat', S), '60m', 'chat 降级应拉长到 60m');
  assert.strictEqual(resolveKeepAlive('reasoner', S), '60m', 'reasoner 降级应拉长到 60m');
  assert.strictEqual(resolveKeepAlive('vision', S), '60m', 'vision 降级也应保暖 60m');
  ok('云端降级：按需大脑拉长到 60m，小脑不变');
} catch (e) { fail('云端降级：按需大脑拉长', e); }

// 复位
setCloudDegraded(false);

// ── 3) 永驻模型名集合（去掉 'auto' 干扰，纯配置映射）──
try {
  const names = residentModelNames(S);
  assert.ok(names.has('qwen3:8b'), '应包含 qwen3:8b（companion/fast）');
  assert.ok(names.has('deepseek-r1:8b'), '应包含 deepseek-r1:8b（judge）');
  assert.ok(names.has('bge-m3'), '应包含 bge-m3（embed）');
  assert.ok(!names.has('qwen3-vl:4b'), '不应包含 qwen3-vl:4b（按需）');
  ok('residentModelNames 映射正确');
} catch (e) { fail('residentModelNames 映射', e); }

// ── 4) 含 'auto' 角色时不崩（models.select 失败也应安全跳过）──
try {
  const S2 = JSON.parse(JSON.stringify(S));
  S2.llm.roles.fast = 'auto';
  const names2 = residentModelNames(S2);
  assert.ok(names2.has('bge-m3'), 'auto 配置下 embed 仍在');
  // fast='auto' 解析失败则 qwen3:8b 可能缺失，但不应抛错
  ok('residentModelNames 含 auto 角色不崩');
} catch (e) { fail('residentModelNames 含 auto', e); }

// ── 5) classifyLoadedModels：标记常驻 / 按需 + 闲置倒计时 ──
try {
  const resident = residentModelNames(S);
  const future = new Date(Date.now() + 600 * 1000).toISOString();
  const soon = new Date(Date.now() + 300 * 1000).toISOString();
  const d = {
    models: [
      { name: 'qwen3:8b', size_vram: 5_000_000_000, expires_at: future },
      { name: 'deepseek-r1:8b', size_vram: 5_200_000_000, expires_at: future },
      { name: 'bge-m3', size_vram: 1_200_000_000, expires_at: future },
      { name: 'qwen3-vl:4b', size_vram: 3_000_000_000, expires_at: soon },
    ],
  };
  const out = classifyLoadedModels(d, false, resident);
  assert.strictEqual(out.length, 4);
  const byName = Object.fromEntries(out.map((m) => [m.name, m]));
  assert.strictEqual(byName['qwen3:8b'].policy, 'resident', 'qwen3:8b 常驻');
  assert.strictEqual(byName['deepseek-r1:8b'].policy, 'resident', 'deepseek-r1:8b 常驻');
  assert.strictEqual(byName['bge-m3'].policy, 'resident', 'bge-m3 常驻');
  assert.strictEqual(byName['qwen3-vl:4b'].policy, 'ondemand', 'qwen3-vl:4b 按需');
  assert.ok(byName['qwen3:8b'].expiresInSec === null, '常驻不报倒计时');
  assert.ok(byName['qwen3-vl:4b'].expiresInSec !== null && byName['qwen3-vl:4b'].expiresInSec > 250 && byName['qwen3-vl:4b'].expiresInSec <= 300, '按需报 ~300s 倒计时');
  assert.ok(byName['qwen3:8b'].sizeGB > 4.5 && byName['qwen3:8b'].sizeGB < 5.5, 'sizeGB 换算正确');
  ok('classifyLoadedModels 分类与倒计时正确');
} catch (e) { fail('classifyLoadedModels', e); }

// ── 6) classifyLoadedModels：标签模型（bge-m3:latest）也能识别常驻 ──
try {
  const resident = new Set(['bge-m3']);
  const d = { models: [{ name: 'bge-m3:latest', size_vram: 1_200_000_000, expires_at: new Date(Date.now() + 600000).toISOString() }] };
  const out = classifyLoadedModels(d, false, resident);
  assert.strictEqual(out[0].policy, 'resident', 'bge-m3:latest 应识别为常驻');
  ok('classifyLoadedModels 支持 :标签 模型名');
} catch (e) { fail('classifyLoadedModels 标签模型', e); }

console.log(`\n${pass} 项断言通过${process.exitCode ? '（存在失败）' : '，全绿 ✅'}`);
