#!/usr/bin/env node
// Tools/test-golden-pure.mjs —— 纯函数 golden 回归（确定性，零外部依赖）。
//
// 覆盖：logic.filter、reply.polish/finish/breakRepeat/fixMasterAddress、
//       action.extractActions/stripActions、memory.subjectStatement。
// 固定输入 → 固定输出快照（Tools/golden/pure.json），逐字段比对；任何差异 → exit 1。
//
// 所有模块都在临时 SOUL_ROOT 下动态 import，绝不触碰仓库 Memory/Logs。
// 首次生成/更新快照：node Tools/test-golden-pure.mjs --update
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-golden-pure-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
// semanticRecall=false：避免任何 embedding 走网络；只影响本进程的临时根。
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  memory: { semanticRecall: false },
  identity: { speakingStyle: { maxChars: 140 } },
}), 'utf8');

const store = await import('../engine/store.mjs');
const logic = await import('../engine/logic.mjs');
const reply = await import('../engine/reply.mjs');
const action = await import('../engine/action.mjs');
const memory = await import('../engine/memory.mjs');

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden', 'pure.json');
const UPDATE = process.argv.includes('--update');

// ---------------- 用例定义（输入全部手工固定，不读时钟/随机/外部状态） ----------------
const GROUPS = [
  ['logic.filter', [
    ['我是人工智能，不能帮你。'],
    ['我的银行卡是 6222 8877 1122。'],
    ['我一定帮你。'],
    ['我一定会成功。'],
    ['绝对没问题。'],
    ['今天天气不错。'],
  ]],
  ['reply.polish', [
    ['使用者，1加1等于2呀。还有什么问题吗？', { question: '1加1等于几', maxChars: 140 }],
    ['好的，以上就是全部内容。希望我的回答对你有帮助。', { question: '' }],
    ['嗯。', { question: '在吗' }],
    ['第一句话。第二句话。第三句话。', { question: '短问', maxChars: 6 }],
  ]],
  ['reply.finish', [
    ['他说（小声'],
    ['⟦action: open:notepad⟧好呀。'],
    ['呜……我好像犯傻了。'],
    ['我已经把文件打开了。但是'],
  ]],
  ['reply.breakRepeat', [
    ['好，不回了。', ['好，不回了。']],
    ['嗯嗯。', ['嗯嗯。']],
    ['今天外面下着很大的雨，我有点担心你回不来。', ['今天外面下着很大的雨，我有点担心你回来。']],
    ['今天累不累呀？', []],
  ]],
  ['reply.fixMasterAddress', [
    ['使用者，你好。'],
    ['使用者呀，早。'],
    ['使用者的名字不能说。'],
    ['使用者'],
  ]],
  ['action.extractActions', [
    ['⟦action: open:notepad⟧好的⟦action: key:enter⟧'],
    ['【action：sysinfo】查一下'],
    ['没有动作'],
    ['[action: open:msedge]'],
  ]],
  ['action.stripActions', [
    ['⟦action: open:notepad⟧好的⟦action: key:enter⟧'],
    ['【action：sysinfo】查一下'],
    ['没有动作'],
    ['前后⟦action: open:notepad⟧中间'],
  ]],
  ['memory.subjectStatement', [
    [{ text: '我的生日是10月27日', subject: 'AI_self' }, { domain: 'talk' }],
    [{ text: '使用者喜欢喝热牛奶', who: 'master' }, { domain: 'talk' }],
    [{ text: '我注意到自己今天很安静', kind: 'self' }, { domain: 'self' }],
  ]],
];

const FN = {
  'logic.filter': (a) => logic.filter(...a),
  'reply.polish': (a) => reply.polish(...a),
  'reply.finish': (a) => reply.finish(...a),
  'reply.breakRepeat': (a) => reply.breakRepeat(...a),
  'reply.fixMasterAddress': (a) => reply.fixMasterAddress(...a),
  'action.extractActions': (a) => action.extractActions(...a),
  'action.stripActions': (a) => action.stripActions(...a),
  'memory.subjectStatement': (a) => memory.subjectStatement(...a),
};

const cases = [];
for (const [name, inputs] of GROUPS) {
  inputs.forEach((args, i) => cases.push({ id: `${name}#${i + 1}`, fn: name, args, out: FN[name](args) }));
}

const writeSnapshot = () => {
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  fs.writeFileSync(SNAPSHOT, JSON.stringify({
    _doc: '纯函数 golden 快照。由 Tools/test-golden-pure.mjs --update 生成，请勿手改。',
    count: cases.length,
    cases,
  }, null, 2) + '\n', 'utf8');
};

// ---------------- 沙箱自检（必须真的落在临时目录） ----------------
let ok = true;
if (path.resolve(store.ROOT) !== path.resolve(ROOT)) {
  ok = false;
  console.log(`  FAIL store.ROOT 未指向临时沙箱（${store.ROOT}）`);
}
if (!String(ROOT).startsWith(os.tmpdir())) {
  ok = false;
  console.log(`  FAIL 临时根目录异常（${ROOT}）`);
}
if (!ok) process.exit(1);

if (UPDATE) {
  writeSnapshot();
  console.log(`已生成快照：${SNAPSHOT}（${cases.length} 个用例）`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const failures = [];
const snap = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
    return Array.isArray(j.cases) ? j : null;
  } catch { return null; }
})();
if (!snap) {
  console.error('  FAIL 找不到快照 Tools/golden/pure.json —— 先运行：node Tools/test-golden-pure.mjs --update');
  process.exit(1);
}

const byId = new Map(snap.cases.map((c) => [c.id, c]));
const seen = new Set();
for (const c of cases) {
  seen.add(c.id);
  const exp = byId.get(c.id);
  if (!exp) { fail++; failures.push(`${c.id} 快照缺失`); continue; }
  const a = JSON.stringify(c.out);
  const e = JSON.stringify(exp.out);
  if (a === e) { pass++; continue; }
  fail++;
  failures.push(`${c.id}\n    期望 ${e}\n    实际 ${a}`);
}
for (const id of byId.keys()) {
  if (!seen.has(id)) { fail++; failures.push(`${id} 已不在用例中（快照陈旧）`); }
}

console.log('=== 纯函数 golden ===');
console.log(`  用例 ${cases.length}，通过 ${pass}，失败 ${fail}`);
if (failures.length) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('  全部与快照一致。');
