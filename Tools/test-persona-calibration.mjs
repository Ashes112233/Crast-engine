// 阶段9验收测试（二）：人格基线校准。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Persona/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-calib-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Persona'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ personaCalibration: { enabled: false } }), 'utf8');

const pc = await import('../engine/persona-calibration.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.personaCalibration = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  pc.resetConfigCache();
}

const P_ON = { enabled: true, window: 8, minRounds: 2, minNet: 0.06, baselineStep: 0.01, baselineCap: 0.30, anneal: false };

console.log('=== 阶段9（二）：人格基线校准 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of pc.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', pc.normalizeParams().enabled === false);
check('导出齐全', ['normalizeParams', 'config', 'resetConfigCache', 'annealFactor', 'directionOf',
  'calibrateBaseline', 'selfCheck'].every((k) => typeof pc[k] === 'function'));
check('无训练 API：不导出 train/learn/fit/gradient/backprop 类函数',
  !Object.keys(pc).some((k) => /train|learn|fit|gradient|backprop/i.test(k)));

console.log('\n--- B. 默认关零改动 ---');
const baseline0 = { knobs: { warmth: 0.5, tsundere: 0.4 }, ocean: { O: 0.6 } };
const off = pc.calibrateBaseline({ baseline: baseline0, factoryBaseline: undefined, driftLog: [], rounds: 0 });
check('默认关 baseline 为原引用', off.baseline === baseline0);
check('默认关 factoryBaseline 原样(undefined)', off.factoryBaseline === undefined);
check('默认关 calibrated 空', off.calibrated.length === 0);
check('默认关 annealFactor=1', off.annealFactor === 1);

console.log('\n--- C. 方向提取 ---');
const log = [
  { applied: [{ field: 'knobs.warmth', delta: 0.05 }] },
  { applied: [{ field: 'knobs.warmth', delta: 0.04 }, { field: 'ocean.O', delta: -0.03 }] },
  { applied: [{ field: 'ocean.O', delta: -0.03 }] },
];
const dirs = pc.directionOf(log, { params: P_ON });
check('warmth 净漂移 +0.09', near(dirs['knobs.warmth'].net, 0.09), String(dirs['knobs.warmth'].net));
check('warmth 出现 2 轮', dirs['knobs.warmth'].rounds === 2);
check('ocean.O 净漂移 -0.06', near(dirs['ocean.O'].net, -0.06), String(dirs['ocean.O'].net));
check('同一轮同维度只计一次', (() => {
  const l = [{ applied: [{ field: 'knobs.warmth', delta: 0.1 }, { field: 'knobs.warmth', delta: 0.1 }] }];
  const d = pc.directionOf(l, { params: P_ON });
  return near(d['knobs.warmth'].net, 0.1) && d['knobs.warmth'].rounds === 1;
})());

console.log('\n--- D. 正向校准 ---');
const cal = pc.calibrateBaseline({
  baseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
  factoryBaseline: { knobs: { warmth: 0.5 }, ocean: { O: 0.5 } },
  driftLog: log, rounds: 5,
}, { params: P_ON });
const warmCal = cal.calibrated.find((c) => c.field === 'knobs.warmth');
check('warmth 稳定方向 → 校准', !!warmCal);
check('warmth 校准步长 = baselineStep(0.01)', warmCal && near(warmCal.to - warmCal.from, 0.01), String(warmCal?.to - warmCal?.from));
check('ocean.O 朝负向校准', cal.baseline.ocean.O < 0.5, String(cal.baseline.ocean.O));
check('出厂基线被固化返回', near(cal.factoryBaseline.knobs.warmth, 0.5));
check('出厂基线不被修改', near(cal.factoryBaseline.ocean.O, 0.5));

console.log('\n--- E. 护栏 ---');
// 不够稳定 → 不校准
const c1 = pc.calibrateBaseline({
  baseline: { knobs: { warmth: 0.5 }, ocean: {} },
  factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
  driftLog: [{ applied: [{ field: 'knobs.warmth', delta: 0.05 }] }], rounds: 3,
}, { params: P_ON });
check('仅 1 轮 → 不校准', c1.calibrated.length === 0);
// 净漂移太小 → 不校准
const c2 = pc.calibrateBaseline({
  baseline: { knobs: { warmth: 0.5 }, ocean: {} },
  factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
  driftLog: [{ applied: [{ field: 'knobs.warmth', delta: 0.01 }] }, { applied: [{ field: 'knobs.warmth', delta: 0.01 }] }], rounds: 3,
}, { params: P_ON });
check('净漂移 < minNet → 不校准', c2.calibrated.length === 0);
// baselineCap：baseline 已到边界 → 不再越界
const c3 = pc.calibrateBaseline({
  baseline: { knobs: { warmth: 0.8 }, ocean: {} },
  factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} },
  driftLog: log, rounds: 3,
}, { params: P_ON });
check('baseline 到 cap(0.80) → 不越界', c3.baseline.knobs.warmth <= 0.80 + 1e-9, String(c3.baseline.knobs.warmth));
// 下限 0.05：出厂 0.05 时负向不越界
const c4 = pc.calibrateBaseline({
  baseline: { knobs: { warmth: 0.05 }, ocean: {} },
  factoryBaseline: { knobs: { warmth: 0.05 }, ocean: {} },
  driftLog: [{ applied: [{ field: 'knobs.warmth', delta: -0.1 }] }, { applied: [{ field: 'knobs.warmth', delta: -0.1 }] }], rounds: 3,
}, { params: P_ON });
check('下限 0.05 不越界', c4.baseline.knobs.warmth >= 0.05, String(c4.baseline.knobs.warmth));

console.log('\n--- F. 长期收敛（anneal）---');
const P_ANN = { ...P_ON, anneal: true, annealFloor: 0.3, annealHalf: 50 };
check('anneal rounds=0 → 1', pc.annealFactor(0, { params: P_ANN }) === 1);
check('anneal rounds 大 → 逼近 floor', (() => { const f = pc.annealFactor(1000, { params: P_ANN }); return f >= 0.3 && f < 0.31; })());
check('anneal 单调下降', pc.annealFactor(50, { params: P_ANN }) < pc.annealFactor(0, { params: P_ANN }));
check('anneal 关闭 → 恒 1', pc.annealFactor(1000, { params: { ...P_ANN, anneal: false } }) === 1);
// 校准步长随轮次衰减
const calR0 = pc.calibrateBaseline({ baseline: { knobs: { warmth: 0.5 }, ocean: {} }, factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} }, driftLog: log, rounds: 0 }, { params: P_ANN });
const calRBig = pc.calibrateBaseline({ baseline: { knobs: { warmth: 0.5 }, ocean: {} }, factoryBaseline: { knobs: { warmth: 0.5 }, ocean: {} }, driftLog: log, rounds: 1000 }, { params: P_ANN });
const step0 = Math.abs(calR0.calibrated.find((c) => c.field === 'knobs.warmth').to - 0.5);
const stepBig = Math.abs(calRBig.calibrated.find((c) => c.field === 'knobs.warmth').to - 0.5);
check('校准步长随轮次衰减', stepBig < step0, `${step0} → ${stepBig}`);

console.log('\n--- G. 参数钳制 ---');
const np = pc.normalizeParams({ enabled: true, window: 0, minRounds: 0, baselineStep: 5, baselineCap: -1, annealFloor: -1, annealHalf: 0 });
check('window 至少 1', np.window >= 1);
check('minRounds 至少 1', np.minRounds >= 1);
check('baselineStep 钳到 1', np.baselineStep === 1);
check('baselineCap 钳到 0', np.baselineCap === 0);
check('annealFloor 钳到 0', np.annealFloor === 0);
check('annealHalf 至少 1', np.annealHalf >= 1);

console.log('\n--- H. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/persona-calibration.mjs', import.meta.url), 'utf8');
check('不含主观意识宣称', !/拥有主观意识|具备自我意识|我真的在思考自己/.test(src));
check('不硬编码理论标签', !/GNWT|global workspace|predictive processing|higher-order theory/i.test(src));
check('含默认关说明', /enabled=false/.test(src));

console.log(`\n=== 阶段9（二）结果：${pass}/${pass + fail} 通过 ===`);
process.exit(fail === 0 ? 0 : 1);
