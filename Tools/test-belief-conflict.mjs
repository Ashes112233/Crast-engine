// 阶段9验收测试（一）：信念冲突裁决。
// 全部在临时 SOUL_ROOT 沙箱运行，不碰真实 Logic/ 与 soul.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'belief-conflict-'));
process.env.SOUL_ROOT = ROOT;
fs.mkdirSync(path.join(ROOT, 'Logic'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({ beliefConflict: { enabled: false } }), 'utf8');

const bc = await import('../engine/belief-conflict.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function setCfg(cfg) {
  const soul = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
  soul.beliefConflict = cfg;
  fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(soul), 'utf8');
  bc.resetConfigCache();
}

const P_ON = { enabled: true, conflictThreshold: 0.2, acceptTrustMin: 0.6, prevUncertainMin: 0.35,
  nextUncertainMax: 0.35, retainEvidenceMin: 3, retainTrustMax: 0.45, suspendUncertainMax: 0.25, persist: false };

console.log('=== 阶段9（一）：信念冲突裁决 ===\n');
console.log('--- A. 模块自检与契约 ---');
for (const t of bc.selfCheck()) check(t.name, t.ok, t.detail);
check('默认参数 enabled=false', bc.normalizeParams().enabled === false);
check('导出齐全', ['normalizeParams', 'config', 'resetConfigCache', 'normalizeOpinion', 'expectation',
  'conflictOf', 'fuse', 'adjudicate', 'recordConflict', 'conflicts', 'selfCheck']
  .every((k) => typeof bc[k] === 'function'));
check('无训练 API：不导出 train/learn/fit/gradient/backprop 类函数',
  !Object.keys(bc).some((k) => /train|learn|fit|gradient|backprop/i.test(k)));

console.log('\n--- B. 意见结构与冲突度 ---');
const o = bc.normalizeOpinion({ b: 1, d: 1, u: 1 });
check('normalizeOpinion 归一化 b+d+u=1', near(o.b + o.d + o.u, 1), JSON.stringify(o));
const e = bc.expectation({ b: 0.5, d: 0.25, u: 0.25 });
check('expectation = b + 0.5u = 0.625', near(e, 0.625), String(e));
check('同向冲突度低', bc.conflictOf({ b: 0.8, d: 0.05, u: 0.15 }, { b: 0.7, d: 0.05, u: 0.25 }) < 0.15);
check('反向冲突度高', bc.conflictOf({ b: 0.9, d: 0.05, u: 0.05 }, { b: 0.05, d: 0.9, u: 0.05 }) > 0.6);
check('冲突度对称', near(bc.conflictOf({ b: 0.8, d: 0.1, u: 0.1 }, { b: 0.1, d: 0.8, u: 0.1 }),
  bc.conflictOf({ b: 0.1, d: 0.8, u: 0.1 }, { b: 0.8, d: 0.1, u: 0.1 })));

console.log('\n--- C. 裁决路径 ---');
// 无冲突 → fuse
const f = bc.adjudicate({ prev: { b: 0.7, d: 0.1, u: 0.2 }, next: { b: 0.6, d: 0.1, u: 0.3 }, meta: { nextTrust: 0.7 } }, { params: P_ON });
check('无冲突 → fuse', f.verdict === 'fuse', f.verdict);
check('fuse 结果不确定度不高', f.resulting.u < 0.4, String(f.resulting.u));

// accept-new
const a = bc.adjudicate({ prev: { b: 0.3, d: 0.2, u: 0.5 }, next: { b: 0.05, d: 0.85, u: 0.1 }, meta: { prevEvidence: 1, nextTrust: 0.9 } }, { params: P_ON });
check('旧不牢靠+新可信 → accept-new', a.verdict === 'accept-new', a.verdict);
check('accept-new 采纳新证据', near(a.resulting.d, 0.85), String(a.resulting.d));

// retain-old
const r = bc.adjudicate({ prev: { b: 0.85, d: 0.05, u: 0.1 }, next: { b: 0.1, d: 0.8, u: 0.1 }, meta: { prevEvidence: 5, nextTrust: 0.3 } }, { params: P_ON });
check('旧证据充分+新弱 → retain-old', r.verdict === 'retain-old', r.verdict);
check('retain-old 保留旧信念', near(r.resulting.b, 0.85), String(r.resulting.b));

// suspend
const s = bc.adjudicate({ prev: { b: 0.9, d: 0.05, u: 0.05 }, next: { b: 0.05, d: 0.9, u: 0.05 }, meta: { nextTrust: 0.8 } }, { params: P_ON });
check('双高确定矛盾 → suspend', s.verdict === 'suspend', s.verdict);
check('suspend 拉高不确定度 u>0.4', s.resulting.u > 0.4, String(s.resulting.u));

// revise
const v = bc.adjudicate({ prev: { b: 0.6, d: 0.2, u: 0.2 }, next: { b: 0.1, d: 0.5, u: 0.4 }, meta: { prevEvidence: 1, prevTrust: 0.5, nextTrust: 0.6 } }, { params: P_ON });
check('中等冲突 → revise', v.verdict === 'revise', v.verdict);
check('revise 结果归一化', near(v.resulting.b + v.resulting.d + v.resulting.u, 1), JSON.stringify(v.resulting));

console.log('\n--- D. 边界与参数钳制 ---');
// 新证据够确定才 accept-new：新证据 u 高则不采纳
const aUncertain = bc.adjudicate({ prev: { b: 0.3, d: 0.2, u: 0.5 }, next: { b: 0.2, d: 0.3, u: 0.5 }, meta: { prevEvidence: 1, nextTrust: 0.9 } }, { params: P_ON });
check('新证据自身不确定 → 不 accept-new', aUncertain.verdict !== 'accept-new', aUncertain.verdict);
// 空输入
check('空意见归一化不 NaN', Number.isFinite(bc.normalizeOpinion({}).b));
// 参数钳制
const np = bc.normalizeParams({ enabled: true, conflictThreshold: -1, retainEvidenceMin: 0.5, persist: 'x' });
check('conflictThreshold 钳到 0', np.conflictThreshold === 0);
check('retainEvidenceMin 至少 1', np.retainEvidenceMin >= 1);
check('persist 非 false 即 true', np.persist === true);

console.log('\n--- E. 默认关零行为 + 存储 ---');
// 默认关：adjudicate 返回 skip、不写盘
const off = bc.adjudicate({ prev: { b: 0.8, d: 0.1, u: 0.1 }, next: { b: 0.1, d: 0.8, u: 0.1 }, meta: { nextTrust: 0.9 } });
check('默认关 → skip', off.verdict === 'skip', off.verdict);
check('默认关结果=新证据（原样返回）', near(off.resulting.d, 0.8));
check('默认关未写冲突日志', fs.existsSync(path.join(ROOT, 'Logic', 'conflicts.jsonl')) === false);
// 开启 + persist → 写日志
const rec = bc.adjudicate({ prev: { b: 0.9, d: 0.05, u: 0.05 }, next: { b: 0.05, d: 0.9, u: 0.05 }, meta: { nextTrust: 0.8, prevSource: 'paper', nextSource: 'forum' } }, { params: { ...P_ON, persist: true } });
check('开启 persist 写日志', rec.verdict === 'suspend' && fs.existsSync(path.join(ROOT, 'Logic', 'conflicts.jsonl')));
const logs = bc.conflicts(10);
check('conflicts() 读回日志', logs.length >= 1, String(logs.length));

console.log('\n--- F. 表述边界 ---');
const src = fs.readFileSync(new URL('../engine/belief-conflict.mjs', import.meta.url), 'utf8');
check('不含主观意识宣称', !/拥有主观意识|具备自我意识|我真的在思考自己/.test(src));
check('不硬编码理论标签', !/GNWT|global workspace|predictive processing|higher-order theory/i.test(src));
check('含默认关说明', /enabled=false/.test(src));

console.log(`\n=== 阶段9（一）结果：${pass}/${pass + fail} 通过 ===`);
process.exit(fail === 0 ? 0 : 1);
