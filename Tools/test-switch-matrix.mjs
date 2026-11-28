#!/usr/bin/env node
// Tools/test-switch-matrix.mjs —— 增强模块「开关组合矩阵」回归。
//
// 目的：把 9 个增强模块的开关解析结果放进 3 个典型组合里逐项断言，防止某个模块
// 的 enabled 解析键被悄悄改掉（例如配置路径从 soul.predictive 漂移成 soul.predict，
// 代码不报错、开关静默失效）。组合以「临时 SOUL_ROOT 生成的 soul.json」为准，
// 绝不写仓库 Memory/Logs。
//
// 3 个组合：
//   baseline     增强模块全关
//   recommended  beliefConflict(enabled=true, persist=true) + outputConsistency 开，其余关
//   full         9 个增强模块全开
//
// 每个组合：
//   1) mkdtemp 建临时根，写该组合的 soul.json（Persona/ 空目录结构一并就位，缺文件优雅跳过）；
//   2) 子进程（node --input-type=module -e）导入各模块，打印「enabled 解析值」的 JSON；
//      本脚本逐项对比期望值 —— 断言的就是各模块源码真实读取的键；
//   3) 再跑一次 Tools/test-industrial.mjs（34/34），确认组合配置不会破坏工业级基线。
//
// 说明：memoryEnhance 在源码里是 3 个独立子开关（hotCache / rerank / dynamicForgetting），
//       没有单一 enabled 键；本脚本按 memory.mjs tuning() 的真实读法断言这 3 个键。
//
// 运行：node Tools/test-switch-matrix.mjs
// 退出码：0 = 全绿；1 = 存在失败

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ENGINE = path.join(REPO, 'engine');

// 各模块绝对 file:// URL —— 子进程用它 import，避免 CWD 依赖。
const URLS = {
  store: pathToFileURL(path.join(ENGINE, 'store.mjs')).href,
  affectDynamics: pathToFileURL(path.join(ENGINE, 'affect-dynamics.mjs')).href,
  salience: pathToFileURL(path.join(ENGINE, 'consciousness-salience.mjs')).href,
  predictive: pathToFileURL(path.join(ENGINE, 'predictive.mjs')).href,
  metacognition: pathToFileURL(path.join(ENGINE, 'metacognition.mjs')).href,
  beliefConflict: pathToFileURL(path.join(ENGINE, 'belief-conflict.mjs')).href,
  personaCalibration: pathToFileURL(path.join(ENGINE, 'persona-calibration.mjs')).href,
  memoryIntegrity: pathToFileURL(path.join(ENGINE, 'memory-integrity.mjs')).href,
  outputConsistency: pathToFileURL(path.join(ENGINE, 'output-consistency.mjs')).href,
};

// ───────────────────────── 极简测试框架 ─────────────────────────
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

// ───────────────────────── 组合定义 ─────────────────────────
const MODULES = [
  'affectDynamics', 'consciousnessSalience', 'predictive', 'metacognition',
  'beliefConflict', 'personaCalibration', 'memoryEnhance', 'memoryIntegrity', 'outputConsistency',
];

/** 按 9 个开关（memoryEnhance 当整体处理，落到 3 个子键）生成 soul.json 对象。 */
function buildSoul(flags) {
  const f = (k) => flags[k] === true;
  return {
    service: { port: 3099, token: '12345678' },
    llm: { model: 'qwen3:8b' },
    affect: { dynamics: { enabled: f('affectDynamics') } },
    consciousness: { salience: { enabled: f('consciousnessSalience') } },
    predictive: { enabled: f('predictive'), persist: true },
    metacognition: { enabled: f('metacognition'), persist: true },
    beliefConflict: { enabled: f('beliefConflict'), persist: true },
    personaCalibration: { enabled: f('personaCalibration') },
    memory: {
      enhance: {
        hotCache: { enabled: f('memoryEnhance') },
        rerank: { enabled: f('memoryEnhance') },
        dynamicForgetting: { enabled: f('memoryEnhance') },
      },
    },
    memoryIntegrity: { enabled: f('memoryIntegrity') },
    outputConsistency: { enabled: f('outputConsistency') },
  };
}

/** 期望的 enabled 解析值（memoryEnhance 展开成 3 个子键）。 */
function expectedOf(flags) {
  const f = (k) => flags[k] === true;
  return {
    affectDynamics: f('affectDynamics'),
    consciousnessSalience: f('consciousnessSalience'),
    predictive: f('predictive'),
    metacognition: f('metacognition'),
    beliefConflict: f('beliefConflict'),
    personaCalibration: f('personaCalibration'),
    memoryEnhance: {
      hotCache: f('memoryEnhance'),
      rerank: f('memoryEnhance'),
      dynamicForgetting: f('memoryEnhance'),
    },
    memoryIntegrity: f('memoryIntegrity'),
    outputConsistency: f('outputConsistency'),
  };
}

const COMBOS = [
  {
    name: 'baseline',
    title: '增强模块全关',
    flags: Object.fromEntries(MODULES.map((m) => [m, false])),
  },
  {
    name: 'recommended',
    title: 'beliefConflict + outputConsistency 开（其余关）',
    flags: { ...Object.fromEntries(MODULES.map((m) => [m, false])), beliefConflict: true, outputConsistency: true },
  },
  {
    name: 'full',
    title: '9 个增强模块全开',
    flags: Object.fromEntries(MODULES.map((m) => [m, true])),
  },
];

// ───────────────────────── 子进程探测脚本 ─────────────────────────
// 通过 node --input-type=module -e 执行：导入各模块，按源码真实读取方式解析 enabled。
function probeCode() {
  return `
const U = ${JSON.stringify(URLS)};
const store = await import(U.store);
const soul = store.soul();
const out = {};
const ad = await import(U.affectDynamics);
out.affectDynamics = ad.normalizeParams(soul?.affect?.dynamics || {}).enabled;
const sal = await import(U.salience);
out.consciousnessSalience = sal.normalizeParams(soul?.consciousness?.salience || {}).enabled;
const pred = await import(U.predictive);
out.predictive = pred.config().enabled;
const meta = await import(U.metacognition);
out.metacognition = meta.config().enabled;
const bc = await import(U.beliefConflict);
out.beliefConflict = bc.config().enabled;
const pc = await import(U.personaCalibration);
out.personaCalibration = pc.config().enabled;
const me = soul?.memory?.enhance || {};
out.memoryEnhance = {
  hotCache: me?.hotCache?.enabled === true,
  rerank: me?.rerank?.enabled === true,
  dynamicForgetting: me?.dynamicForgetting?.enabled === true,
};
const mi = await import(U.memoryIntegrity);
out.memoryIntegrity = mi.config().enabled;
const oc = await import(U.outputConsistency);
out.outputConsistency = oc.config().enabled;
console.log(JSON.stringify(out));
`;
}

// ───────────────────────── 临时根准备 ─────────────────────────
function makeTempRoot(combo) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `souleve-matrix-${combo.name}-`));
  for (const d of ['Memory', 'Logs', 'Gate', 'Logic', 'Persona']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  // 复制 Persona 预设（缺文件优雅跳过 —— 有些部署没有 Persona/）。
  try {
    const src = path.join(REPO, 'Persona');
    for (const f of fs.readdirSync(src)) {
      const from = path.join(src, f);
      if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(root, 'Persona', f));
    }
  } catch { /* 没有 Persona 目录也不影响开关解析 */ }
  fs.writeFileSync(path.join(root, 'soul.json'), JSON.stringify(buildSoul(combo.flags), null, 2), 'utf8');
  return root;
}

// ───────────────────────── 单组合校验 ─────────────────────────
function runProbe(root) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probeCode()], {
    cwd: REPO,
    env: { ...process.env, SOUL_ROOT: root },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    return { ok: false, error: (r.stderr || r.stdout || `exit ${r.status}`).trim() };
  }
  const line = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  try { return { ok: true, value: JSON.parse(line) }; }
  catch (e) { return { ok: false, error: `解析子进程输出失败：${e.message}｜${line.slice(0, 200)}` }; }
}

function runIndustrial(root) {
  const r = spawnSync(process.execPath, [path.join('Tools', 'test-industrial.mjs')], {
    cwd: REPO,
    env: { ...process.env, SOUL_ROOT: root },   // 注：test-industrial 自身会用独立 mkdtemp
    encoding: 'utf8',
  });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const m = text.match(/通过\s+(\d+)\s*\/\s*(\d+)/);
  return { status: r.status, passed: m ? Number(m[1]) : null, total: m ? Number(m[2]) : null, text };
}

// ───────────────────────── 主流程 ─────────────────────────
console.log('=== 增强模块开关组合矩阵 ===');

for (const combo of COMBOS) {
  console.log(`\n[${combo.name}] ${combo.title}`);
  const root = makeTempRoot(combo);
  const expected = expectedOf(combo.flags);

  // 1) 各模块 enabled 解析值
  const probe = runProbe(root);
  check(`${combo.name}：子进程导入各模块成功`, probe.ok, probe.ok ? '' : probe.error);
  if (probe.ok) {
    for (const m of MODULES) {
      const want = expected[m];
      const got = probe.value[m];
      if (typeof want === 'object') {
        for (const sub of Object.keys(want)) {
          check(`${combo.name}：${m}.${sub} expected=${want[sub]}`, got?.[sub] === want[sub], `got=${JSON.stringify(got?.[sub])}`);
        }
      } else {
        check(`${combo.name}：${m} enabled expected=${want}`, got === want, `got=${JSON.stringify(got)}`);
      }
    }
  }

  // recommended 是默认断言重点：额外钉死两个「应开」的模块
  if (combo.name === 'recommended' && probe.ok) {
    check('recommended：beliefConflict 默认开', probe.value.beliefConflict === true);
    check('recommended：outputConsistency 默认开', probe.value.outputConsistency === true);
  }

  // 2) 工业级基线（每个组合跑一次）
  const ind = runIndustrial(root);
  check(`${combo.name}：industrial 34/34`, ind.passed === 34 && ind.total === 34 && ind.status === 0,
    `通过 ${ind.passed}/${ind.total} exit=${ind.status}`);

  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n═══ 开关组合矩阵：通过 ${pass} / ${pass + fail}，失败 ${fail} ═══`);
if (fail) { console.log('失败项：' + failures.join('；')); process.exit(1); }
