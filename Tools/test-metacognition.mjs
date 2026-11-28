// 阶段8验收测试：触发式自省元表征。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Memory/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Memory'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ metacognition: { enabled: false } }), 'utf8');

const meta = await import('../engine/metacognition.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.metacognition = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  meta.resetConfigCache();
}

const P = { enabled: true, persist: false, cooldownMs: 0, cooldownTurns: 0,
  padThreshold: 0.35, memoryThreshold: 0.7, maxHistory: 8, dedupeWindow: 4 };
const BASE = meta.DEFAULT_BASELINE;

console.log('=== 阶段8：触发式自省元表征 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of meta.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', meta.normalizeParams().enabled === false);
check('导出齐全', ['normalizeParams', 'normalizeSignals', 'padDeviation', 'detectTriggers', 'buildSnapshot',
  'shouldReflect', 'commit', 'load', 'save', 'reset', 'config', 'resetConfigCache', 'selfCheck']
  .every((k) => typeof meta[k] === 'function'));
check('无训练 API', !Object.keys(meta).some((k) => /train|learn|fit|gradient|backprop/i.test(k)));

console.log('\n--- B. 参数与信号钳制 ---');
const bad = meta.normalizeParams({ enabled: true, cooldownMs: -5, cooldownTurns: 99999,
  padThreshold: 3, memoryThreshold: -1, maxHistory: 9999, dedupeWindow: 999 });
check('cooldownMs 钳到 0', bad.cooldownMs === 0, String(bad.cooldownMs));
check('cooldownTurns 钳到 1000', bad.cooldownTurns === 1000, String(bad.cooldownTurns));
check('padThreshold 钳到 2', bad.padThreshold === 2, String(bad.padThreshold));
check('memoryThreshold 钳到 0', bad.memoryThreshold === 0, String(bad.memoryThreshold));
check('maxHistory 钳到 200', bad.maxHistory === 200, String(bad.maxHistory));
const sig = meta.normalizeSignals({ pad: { p: 9, a: -9 }, conflict: 2, memoryWeight: -1, sessionEnd: 5 });
check('PAD 钳到 ±1', sig.pad.p === 1 && sig.pad.a === -1);
check('conflict 钳到 1', sig.conflict === 1);
check('memoryWeight 钳到 0', sig.memoryWeight === 0);
check('sessionEnd 钳到 1', sig.sessionEnd === 1);

console.log('\n--- C. PAD 偏离（纯函数）---');
check('基线自身偏离 0', meta.padDeviation(BASE, BASE) === 0);
const devBig = meta.padDeviation({ p: -0.9, a: 0.9, d: -0.9 }, BASE);
check('大幅偏移 > 阈值', devBig > P.padThreshold, devBig.toFixed(3));
check('偏离非负', meta.padDeviation({ p: 1, a: 1, d: 1 }, BASE) >= 0);

console.log('\n--- D. 四类触发判断 ---');
const calm = meta.detectTriggers({ pad: BASE }, { params: P });
check('平静：不触发', !calm.any && calm.fired.length === 0);
const padOnly = meta.detectTriggers({ pad: { p: -0.9, a: BASE.a, d: BASE.d } }, { params: P });
check('①PAD大幅偏移独立触发', padOnly.any && padOnly.fired.some((f) => f.type === 'padShift'), JSON.stringify(padOnly.fired));
const conflictOnly = meta.detectTriggers({ pad: BASE, conflict: 0.8 }, { params: P });
check('②信念冲突触发', conflictOnly.any && conflictOnly.fired.some((f) => f.type === 'beliefCorrection'));
const correctionOnly = meta.detectTriggers({ pad: BASE, correction: 1 }, { params: P });
check('②信念修正触发（correction 也算）', correctionOnly.any);
const memOnly = meta.detectTriggers({ pad: BASE, memoryWeight: 0.85 }, { params: P });
check('③高权重记忆唤醒触发', memOnly.any && memOnly.fired.some((f) => f.type === 'memoryRecall'));
const memLow = meta.detectTriggers({ pad: BASE, memoryWeight: 0.5 }, { params: P });
check('③低于阈值不触发', !memLow.any);
const endOnly = meta.detectTriggers({ pad: BASE, sessionEnd: 1 }, { params: P });
check('④会话收尾触发', endOnly.any && endOnly.fired.some((f) => f.type === 'sessionEnd'));
const recur = meta.detectTriggers({ pad: BASE, conflict: 1, reflecting: true }, { params: P });
check('防递归：reflecting 时不触发', !recur.any && recur.fired.length === 0);

console.log('\n--- E. 快照生成（元表征）---');
const all = meta.detectTriggers({ pad: { p: -0.9 }, conflict: 1, memoryWeight: 0.9, sessionEnd: 1 }, { params: P });
const snap = meta.buildSnapshot(all, { turn: 5, emotion: 'sad' }, { now: 10000 });
check('快照含四类触发', snap.kinds.length === 4, snap.kinds.join(','));
check('快照有指纹', typeof snap.fingerprint === 'string' && snap.fingerprint.length > 0);
check('快照内容标注为自省', snap.content.includes('自省'));
check('快照写入 turn/emotion/padDev', snap.turn === 5 && snap.emotion === 'sad' && snap.padDev > 0);
const snapQuiet = meta.buildSnapshot(calm, {}, { now: 1 });
check('无触发快照为中性文案', snapQuiet.content.includes('没什么特别'));

console.log('\n--- F. 冷却/去重/防递归隔离 ---');
const allowed = meta.shouldReflect({}, snap, { params: P });
check('首次允许', allowed.allowed && allowed.reason === 'ok');
const cdMs = meta.shouldReflect({ lastAt: 9900, lastTurn: 0 }, { ...snap, at: 10000 }, { params: { ...P, cooldownMs: 200 } });
check('冷却（毫秒）拦截', !cdMs.allowed && cdMs.reason === 'cooldown-ms');
const cdTurn = meta.shouldReflect({ lastAt: 0, lastTurn: 4 }, { ...snap, turn: 5 }, { params: { ...P, cooldownTurns: 3 } });
check('冷却（轮次）拦截', !cdTurn.allowed && cdTurn.reason === 'cooldown-turns');
const dedup = meta.shouldReflect({ history: [{ fingerprint: snap.fingerprint }] }, snap, { params: P });
check('去重拦截', !dedup.allowed && dedup.reason === 'dedupe');
const dedupOld = meta.shouldReflect({ history: [{ fingerprint: 'other' }] }, snap, { params: P });
check('不同指纹不拦截', dedupOld.allowed);

console.log('\n--- G. 状态合并与历史 ---');
const committed = meta.commit({}, snap, { params: P });
check('commit 记录 lastAt/lastTurn', committed.lastAt === 10000 && committed.lastTurn === 5);
check('commit 追加历史', committed.history.length === 1);
let st = committed;
for (let i = 0; i < 20; i++) st = meta.commit(st, { ...snap, at: 10000 + i, fingerprint: 'x' + i }, { params: P });
check('历史受 maxHistory 限制', st.history.length === P.maxHistory, String(st.history.length));

console.log('\n--- H. 存储（沙箱）---');
setCfg({ ...P, persist: true });
const saved = meta.save(st);
check('开启时 save 成功', saved.ok === true, JSON.stringify(saved));
const loaded = meta.load();
check('load 读回 lastTurn', loaded.lastTurn === st.lastTurn, String(loaded.lastTurn));
check('load 读回历史长度', loaded.history.length === st.history.length);
check('reset(force) 清空', meta.reset({ force: true }).ok === true && meta.load().history.length === 0);

console.log('\n--- I. 默认关零行为 ---');
setCfg({ enabled: false });
check('config 反映默认关', meta.config().enabled === false);
const offSave = meta.save(st);
check('默认关：save 跳过零写盘', offSave.ok === false && offSave.skipped === true);
const before = fs.existsSync(path.join(ROOT, 'Memory', 'meta.json')) ? fs.readFileSync(path.join(ROOT, 'Memory', 'meta.json'), 'utf8') : null;
meta.save(st);
const after = fs.existsSync(path.join(ROOT, 'Memory', 'meta.json')) ? fs.readFileSync(path.join(ROOT, 'Memory', 'meta.json'), 'utf8') : null;
check('默认关：两次 save 之间文件逐字节不变', before === after);

console.log('\n--- J. 意识流注入接线（沙箱 consciousness）---');
const cons = await import('../engine/consciousness.mjs');
cons.clear();
const injTriggers = meta.detectTriggers({ pad: { p: -0.9 }, conflict: 1, memoryWeight: 0.9, sessionEnd: 1 }, { params: P });
check('注入前：有触发', injTriggers.any);
const injSnap = meta.buildSnapshot(injTriggers, { turn: 1, emotion: 'sad' }, { now: 20000 });
// 模拟主链路：commit/save → consciousness.push('self', ...) 注入
meta.reset({ force: true });
const injState = meta.load();
meta.save(meta.commit(injState, injSnap, { params: { ...P, persist: true } }), { params: { ...P, persist: true } });
cons.push('self', injSnap.content, 0.9, -0.5);
const ws = cons.workspace();
check('快照注入意识流：workspace 含 self 候选', Array.isArray(ws.items) && ws.items.some((it) => it.source === 'self' && it.content.includes('自省')),
  JSON.stringify(ws.items.map((it) => it.source)));
// 防递归：注入的 self 候选不带 factors，且自省段只触发一次；reflecting 信号下不再触发
const again = meta.detectTriggers({ pad: { p: -0.9 }, conflict: 1, reflecting: true }, { params: P });
check('防递归：注入后 reflecting 态不再触发', !again.any);
// 去重：同一快照不会重复提交
const gate2 = meta.shouldReflect(meta.load(), injSnap, { params: P });
check('注入后同指纹被去重', !gate2.allowed && gate2.reason === 'dedupe');

console.log('\n--- K. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/metacognition.mjs', import.meta.url), 'utf8');
check('模块声明仿真工程定位', src.includes('认知流程仿真工程'));
check('不含主观意识宣称', !/拥有主观意识|具备自我意识|我真的在思考自己/.test(src));
check('HOT 仅作对齐参考', src.includes('对齐参考') || src.includes('对齐'));

console.log(`\n阶段8验收测试：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
