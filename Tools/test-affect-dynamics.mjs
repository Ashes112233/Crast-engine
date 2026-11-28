// 阶段5验收测试：内源情绪稳态动力学。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Chemical/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'affect-dyn-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Chemical'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ affect: { dynamics: { enabled: false } } }), 'utf8');
// 基础化学配置：给五个情绪 + 基线，避免 loadEmotions() 空对象导致衰减无对象可迭代
fs.writeFileSync(path.join(ROOT, 'Chemical', 'emotions.json'), JSON.stringify({
  base: 'calm',
  decayPerHour: 0.5,
  emotions: {
    joy: { valence: 0.8, expression: {} }, calm: { valence: 0.2, expression: {} },
    sad: { valence: -0.7, expression: {} }, anger: { valence: -0.6, expression: {} }, fear: { valence: -0.65, expression: {} },
  },
}), 'utf8');

const dyn = await import('../engine/affect-dynamics.mjs');
const chem = await import('../engine/chemical.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function setDynamics(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.affect = soul.affect || {};
  soul.affect.dynamics = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  chem.resetDynamicsCache();
}

console.log('=== 阶段5：内源情绪稳态动力学 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of dyn.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', dyn.normalizeParams().enabled === false);
check('导出齐全', ['decayStep', 'padStep', 'evolve', 'makeRng', 'normalizeParams', 'normalizeBaseline', 'selfCheck'].every((k) => typeof dyn[k] === 'function'));

console.log('\n--- B. 参数钳制（坏配置不抛错、回落默认）---');
const bad = dyn.normalizeParams({ decayPerStep: -5, baselinePull: 99, breath: 'x', negStickiness: 2, maxStepsPerTick: 1000 });
check('decayPerStep 钳到 0', bad.decayPerStep === 0, String(bad.decayPerStep));
check('baselinePull 钳到 1', bad.baselinePull === 1, String(bad.baselinePull));
check('breath 坏值回落默认', bad.breath === dyn.DEFAULT_PARAMS.breath, String(bad.breath));
check('maxStepsPerTick 钳到 64', bad.maxStepsPerTick === 64, String(bad.maxStepsPerTick));
const bsep = dyn.normalizeBaseline({ p: 5, a: 'x' });
check('基线越界钳到 ±1 / 缺失回落默认', bsep.p === 1 && bsep.a === dyn.DEFAULT_BASELINE.a, JSON.stringify(bsep));

console.log('\n--- C. 内源衰减（纯函数，无输入多步）---');
const P_ON = { ...dyn.DEFAULT_PARAMS, enabled: true, breath: 0, oceanMod: false };
let st = { levels: { calm: 0.05, sad: 0.8, joy: 0.15 }, pad: { p: -0.6, a: 0.3, d: -0.2 } };
const sad0 = st.levels.sad;
for (let i = 0; i < 10; i++) st = dyn.evolve(st, 1, { params: P_ON, seed: 3 });
check('无输入 10 步：负情绪显著下降', st.levels.sad < sad0 * 0.7, `${sad0.toFixed(2)}→${st.levels.sad.toFixed(3)}`);
check('levels 全程归一化', near(Object.values(st.levels).reduce((a, b) => a + b, 0), 1, 1e-6));
for (let i = 0; i < 30; i++) st = dyn.evolve(st, 1, { params: P_ON, seed: 3 });
check('持续无输入后主导情绪回到基线 calm', chem.dominantOf(st.levels) === 'calm', `sad=${st.levels.sad.toFixed(3)}`);

console.log('\n--- D. 向个体 PAD 基线回落 ---');
const customBase = { p: 0.3, a: -0.2, d: 0.1 };
let ps = { p: -0.9, a: 0.8, d: -0.7 };
for (let i = 0; i < 30; i++) ps = dyn.padStep(ps, { params: { ...P_ON, baselinePull: 0.15, breath: 0 }, baseline: customBase, rng: () => 0.5 });
check('P 朝自定义基线收敛', ps.p > 0.2 && ps.p < 0.4, `→${ps.p.toFixed(3)} (基线${customBase.p})`);
check('A 朝自定义基线收敛', ps.a < -0.1 && ps.a > -0.3, `→${ps.a.toFixed(3)}`);
check('D 朝自定义基线收敛', ps.d > 0 && ps.d < 0.2, `→${ps.d.toFixed(3)}`);

console.log('\n--- E. 人格调制（神经质高 → 负情绪衰减慢）---');
const hiN = dyn.decayStep({ calm: 0.2, sad: 0.8 }, { params: { ...P_ON, oceanMod: true }, ocean: { N: 0.95, A: 0.5 } });
const loN = dyn.decayStep({ calm: 0.2, sad: 0.8 }, { params: { ...P_ON, oceanMod: true }, ocean: { N: 0.05, A: 0.5 } });
check('N 高 sad 残留更多', hiN.sad > loN.sad, `N0.95=${hiN.sad.toFixed(3)} > N0.05=${loN.sad.toFixed(3)}`);
const hiA = dyn.decayStep({ calm: 0.2, anger: 0.8 }, { params: { ...P_ON, oceanMod: true }, ocean: { N: 0.4, A: 0.95 } });
const loA = dyn.decayStep({ calm: 0.2, anger: 0.8 }, { params: { ...P_ON, oceanMod: true }, ocean: { N: 0.4, A: 0.05 } });
check('A 高 anger 回落更快', hiA.anger < loA.anger, `A0.95=${hiA.anger.toFixed(3)} < A0.05=${loA.anger.toFixed(3)}`);

console.log('\n--- F. 确定性（同种子可复现）---');
const seq = (seed) => { let s = { levels: { calm: 0.2, sad: 0.8 }, pad: { p: -0.5, a: 0.4, d: -0.3 } }; const out = []; for (let i = 0; i < 5; i++) { s = dyn.evolve(s, 1, { params: { ...P_ON, breath: 0.05 }, seed }); out.push(s); } return out; };
check('同种子序列完全一致', JSON.stringify(seq(42)) === JSON.stringify(seq(42)));
check('不同种子呼吸产生差异', JSON.stringify(seq(42)) !== JSON.stringify(seq(43)));

console.log('\n--- G. chemical 集成：默认关零副作用 ---');
setDynamics({ enabled: false });
const before = chem.loadState();
const tkOff = chem.tick(5);
check('默认关 tick 返回 enabled=false', tkOff.enabled === false && tkOff.steps === 0);
check('默认关 tick 不写盘（状态未变）', JSON.stringify(chem.loadState()) === JSON.stringify(before));
// react 默认关：与备份实现的逻辑等价性由工业回归兜底，这里验证开关键确实读到 false
fs.writeFileSync(path.join(ROOT, 'Chemical', 'chemical.json'), JSON.stringify({ levels: { calm: 0.1, sad: 0.9 }, pad: { p: -0.7, a: 0.5, d: -0.4 }, stress: 0.5 }), 'utf8');
const rOff = chem.react('', {});
check('默认关 react 可用且不抛', rOff && rOff.levels && rOff.pad, rOff?.dominant);

console.log('\n--- H. chemical 集成：开启后无输入 tick 自动回落 ---');
setDynamics({ enabled: true, decayPerStep: 0.08, baselinePull: 0.15, breath: 0, oceanMod: false, negStickiness: 0.5, maxStepsPerTick: 8 });
fs.writeFileSync(path.join(ROOT, 'Chemical', 'chemical.json'), JSON.stringify({ levels: { calm: 0.05, sad: 0.9 }, pad: { p: -0.8, a: 0.6, d: -0.5 }, valence: -0.8, arousal: 0.6, stress: 0.4 }), 'utf8');
const res = chem.tick(6);
check('开启 tick 返回 enabled=true + steps=6', res.enabled === true && res.steps === 6);
check('无输入 tick：负情绪真实下降', res.state.levels.sad < 0.9, `→${res.state.levels.sad.toFixed(3)}`);
check('无输入 tick：PAD 向基线回升', res.state.pad.p > -0.8, `→${res.state.pad.p.toFixed(3)}`);
check('tick 写盘生效', chem.loadState().pad.p === res.state.pad.p);
const capped = chem.tick(999);
check('tick 步数受 maxStepsPerTick 限制', capped.steps === 8, String(capped.steps));

console.log('\n--- I. 无输入多轮仿真（主链路不触发，仅 tick 驱动）---');
fs.writeFileSync(path.join(ROOT, 'Chemical', 'chemical.json'), JSON.stringify({ levels: { calm: 0.05, anger: 0.85 }, pad: { p: -0.6, a: 0.7, d: 0.3 }, valence: -0.6, arousal: 0.7, stress: 0.6 }), 'utf8');
const anger0 = chem.loadState().levels.anger;
const trace = [];
for (let i = 0; i < 5; i++) { const r = chem.tick(2); trace.push(r.state.levels.anger); }
check('连续 tick 单调回落（无用户输入）', trace.every((v, i) => i === 0 || v <= trace[i - 1] + 1e-9), trace.map((v) => v.toFixed(3)).join('→'));
check('5 轮后怒气显著低于起点', trace[trace.length - 1] < anger0 * 0.65, `${anger0.toFixed(2)}→${trace[trace.length - 1].toFixed(3)}（降 ${((1 - trace[trace.length - 1] / anger0) * 100).toFixed(0)}%）`);

console.log('\n--- J. 表述边界：仿真工程、非主观意识 ---');
check('自检输出不含「意识」宣称', !dyn.selfCheck().some((t) => /主观意识|有意识|自我意识/.test(t.name)));
check('模块注释声明仿真定位', fs.readFileSync(new URL('../engine/affect-dynamics.mjs', import.meta.url), 'utf8').includes('认知流程仿真工程'));

// 清理沙箱
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n阶段5验收测试：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
