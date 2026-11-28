// 阶段7验收测试：PP 预测误差闭环。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Memory/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-loop-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Memory'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ predictive: { enabled: false } }), 'utf8');

const pp = await import('../engine/predictive.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.predictive = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  pp.resetConfigCache();
}

const P_ON = { enabled: true, persist: true, maxHistory: 4, signalGain: 1,
  weights: { emotion: 1, intensity: 0, valence: 0, arousal: 0 } };

console.log('=== 阶段7：PP 预测误差闭环 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of pp.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', pp.normalizeParams().enabled === false);
check('导出齐全', ['normalizePrediction', 'normalizeObservation', 'normalizeParams', 'config', 'resetConfigCache',
  'computeError', 'errorSignal', 'predictNext', 'load', 'save', 'recordError', 'reset', 'selfCheck']
  .every((k) => typeof pp[k] === 'function'));
check('无训练 API：不导出 train/learn/fit/adjust 类函数',
  !Object.keys(pp).some((k) => /train|learn|fit|gradient|backprop/i.test(k)));

console.log('\n--- B. 参数与结构钳制 ---');
const bad = pp.normalizeParams({ enabled: true, maxHistory: 9999, signalGain: -5,
  weights: { emotion: 'x', intensity: 2, valence: -1, arousal: 0 } });
check('maxHistory 钳到 256', bad.maxHistory === 256, String(bad.maxHistory));
check('signalGain 钳到 0', bad.signalGain === 0, String(bad.signalGain));
check('坏权重回落默认、good 权重归一', Math.abs(Object.values(bad.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
const np = pp.normalizePrediction({ other: { emotion: 'sad', intensity: 9 }, self: { valence: -9 } });
check('预测强度越界钳到 1', np.other.intensity === 1);
check('预测效价越界钳到 -1', np.self.valence === -1);

console.log('\n--- C. 误差计算（纯函数）---');
const pred = pp.normalizePrediction({ at: 1, other: { emotion: 'sad', intensity: 0.8 }, self: { valence: -0.4, arousal: 0.2 } });
const obsSame = pp.normalizeObservation({ other: { emotion: 'sad', intensity: 0.8 }, self: { valence: -0.4, arousal: 0.2 } });
const obsDiff = pp.normalizeObservation({ other: { emotion: 'joy', intensity: 0.2 }, self: { valence: 0.6, arousal: 0.8 } });
check('完全一致 → 总误差 0', pp.computeError(pred, obsSame, { params: P_ON }).total === 0);
const eDiff = pp.computeError(pred, obsDiff, { params: { ...P_ON, weights: { emotion: 0.4, intensity: 0.2, valence: 0.2, arousal: 0.2 } } });
check('情绪类别不符 → 分类误差 1', eDiff.parts.emotion === 1);
check('强度差 0.6 计入误差', near(eDiff.parts.intensity, 0.6), String(eDiff.parts.intensity));
check('效价差 1.0/2=0.5', near(eDiff.parts.valence, 0.5), String(eDiff.parts.valence));
check('唤醒差 0.6/2=0.3', near(eDiff.parts.arousal, 0.3), String(eDiff.parts.arousal));
check('总误差在 0~1', eDiff.total >= 0 && eDiff.total <= 1, String(eDiff.total));
check('surprise 别名 = total', eDiff.surprise === eDiff.total);
const noPred = pp.computeError({}, obsDiff, { params: P_ON });
check('无预测 → comparable=false 且总误差 0', !noPred.comparable && noPred.total === 0);
const emptyOther = pp.computeError(pp.normalizePrediction({ at: 1 }), obsDiff, { params: P_ON });
check('预测无情绪类别 → 不产生假分类误差', emptyOther.parts.emotion === 0);

console.log('\n--- D. 误差→调度信号 ---');
const sig = pp.errorSignal(eDiff, { params: P_ON });
check('开启时可比误差产非零信号', sig.enabled && sig.affectDelta > 0 && sig.beliefConflict > 0, JSON.stringify(sig));
const sigOff = pp.errorSignal(eDiff, { params: pp.normalizeParams() });
check('关闭时信号中性', !sigOff.enabled && sigOff.affectDelta === 0 && sigOff.beliefConflict === 0);
const sigNoPred = pp.errorSignal(noPred, { params: P_ON });
check('无预测时信号中性', !sigNoPred.enabled && sigNoPred.surprise === 0);

console.log('\n--- E. 预测生成（无训练）---');
const next = pp.predictNext(obsDiff, { pull: 0.5, now: 1000, turn: 3 });
check('下一轮 turn+1', next.turn === 4, String(next.turn));
check('时间戳写入', next.at === 1000);
check('情绪类别延续', next.other.emotion === 'joy');
check('强度按 pull 回落', near(next.other.intensity, 0.1), String(next.other.intensity));
check('效价向 0 回归', near(next.self.valence, 0.3), String(next.self.valence));

console.log('\n--- F. 状态存储（沙箱）---');
setCfg(P_ON);
const w = pp.save(next);
check('开启时 save 成功', w.ok === true, JSON.stringify(w));
const loaded = pp.load();
check('load 读回 turn', loaded.turn === 4, String(loaded.turn));
check('load 读回情绪类别', loaded.other.emotion === 'joy');
const withHist = pp.recordError(loaded, { ...eDiff, at: 2000 }, { params: P_ON });
check('recordError 追加历史', withHist.history.length === loaded.history.length + 1);
pp.save(withHist);
check('历史随 save 落盘并读回', pp.load().history.length === withHist.history.length);
setCfg({ ...P_ON, persist: false });
const skipped = pp.save(next);
check('persist=false 时跳过写盘', skipped.ok === false && skipped.skipped === true);

console.log('\n--- G. 默认关零行为 ---');
setCfg({ enabled: false });
const offCfg = pp.config();
check('config 反映默认关', offCfg.enabled === false);
const offErr = pp.computeError(pred, obsDiff);
check('默认关：误差仍可算（纯函数），但信号中性', pp.errorSignal(offErr).enabled === false);
const offSave = pp.save(next);
check('默认关：save 跳过、零写盘', offSave.ok === false && offSave.skipped === true);
const before = fs.existsSync(path.join(ROOT, 'Memory', 'prediction.json'))
  ? fs.readFileSync(path.join(ROOT, 'Memory', 'prediction.json'), 'utf8') : null;
pp.save(pp.normalizePrediction({ turn: 99 }));
const after = fs.existsSync(path.join(ROOT, 'Memory', 'prediction.json'))
  ? fs.readFileSync(path.join(ROOT, 'Memory', 'prediction.json'), 'utf8') : null;
check('默认关：两次 save 之间文件逐字节不变', before === after);

console.log('\n--- H. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/predictive.mjs', import.meta.url), 'utf8');
check('模块声明仿真工程定位', src.includes('认知流程仿真工程'));
check('不含主观意识宣称', !/拥有主观意识|具备自我意识/.test(src));
check('明确本地无训练', src.includes('本地无训练'));

console.log(`\n阶段7验收测试：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
