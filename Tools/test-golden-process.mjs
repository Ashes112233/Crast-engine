#!/usr/bin/env node
// Tools/test-golden-process.mjs —— processCore 级 golden（LLM 全程注入，确定性）。
//
// 通过 soul.process() 跑 3 组固定输入，所有模型调用都走 opts.inject 固定返回：
//   affectUnderstand / chatSafe / chatDeep / askBrain / taskRun
// 比对 out.text / out.emotion / out.actions / out.pending 与 Tools/golden/process.json。
//
// 临时 SOUL_ROOT + evalMode（不写记忆/不落会话/不触发 open loops），杜绝外部状态。
// 首次生成/更新快照：node Tools/test-golden-process.mjs --update
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-golden-process-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
// 关键：临时根里写 soul.json 并关闭语义召回，避免 embedding 走网络。
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  memory: { semanticRecall: false },
  pet: { enabled: false },
  proactiveEnabled: false,
}), 'utf8');

const store = await import('../engine/store.mjs');
const soul = await import('../engine/soul.mjs');

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden', 'process.json');
const UPDATE = process.argv.includes('--update');

// ---------------- 固定注入返回值 ----------------
const auOf = (emotion, intensity, stance) => ({
  other: { emotion, intensity, valence: 0, reason: '', confidence: 0.6 },
  appraisal: { valence: 0, agency: 'circumstance', controllable: false, expected: true, aboutRelation: false },
  intent: 'inform',
  needs: [],
  stance,
  caution: '',
  source: 'inject',
});

const CASES = [
  {
    id: 'hello',
    input: '你好',
    reply: '使用者好呀，我在这儿呢。',
    au: auOf('calm', 0.15, 'match-energy'),
  },
  {
    id: 'my-name',
    input: '我叫阿岚',
    reply: '阿岚，我记下啦。',
    au: auOf('calm', 0.2, 'match-energy'),
  },
  {
    id: 'tired',
    input: '今天好累',
    reply: '累了就先歇一会儿吧，我陪着你。',
    au: auOf('sad', 0.9, 'give-space'),
  },
];

const makeInject = (c) => ({
  affectUnderstand: async () => JSON.parse(JSON.stringify(c.au)),
  chatSafe: async () => '（注入：指代消解结果）',
  chatDeep: async () => ({ thinking: '', model: 'inject' }),
  askBrain: async () => c.reply,
  taskRun: async () => ({ isTask: false, results: [] }),
});

const results = [];
for (const c of CASES) {
  const out = await soul.process(c.input, {
    who: 'master',
    channel: 'qq',
    evalMode: true,
    inject: makeInject(c),
  });
  results.push({
    id: c.id,
    input: c.input,
    out: {
      text: out.text,
      emotion: out.emotion,
      actions: out.actions,
      pending: out.pending,
    },
  });
}

const writeSnapshot = () => {
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  fs.writeFileSync(SNAPSHOT, JSON.stringify({
    _doc: 'processCore golden 快照。由 Tools/test-golden-process.mjs --update 生成，请勿手改。',
    count: results.length,
    cases: results,
  }, null, 2) + '\n', 'utf8');
};

// ---------------- 沙箱自检 ----------------
if (path.resolve(store.ROOT) !== path.resolve(ROOT) || !String(ROOT).startsWith(os.tmpdir())) {
  console.error(`  FAIL 沙箱 SOUL_ROOT 未生效（store.ROOT=${store.ROOT}）`);
  process.exit(1);
}

if (UPDATE) {
  writeSnapshot();
  console.log(`已生成快照：${SNAPSHOT}（${results.length} 组输入）`);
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
  console.error('  FAIL 找不到快照 Tools/golden/process.json —— 先运行：node Tools/test-golden-process.mjs --update');
  process.exit(1);
}

const byId = new Map(snap.cases.map((c) => [c.id, c]));
for (const r of results) {
  const exp = byId.get(r.id);
  if (!exp) { fail++; failures.push(`${r.id} 快照缺失`); continue; }
  const a = JSON.stringify(r.out);
  const e = JSON.stringify(exp.out);
  if (a === e) { pass++; continue; }
  fail++;
  failures.push(`${r.id}（${r.input}）\n    期望 ${e}\n    实际 ${a}`);
}

console.log('=== processCore golden（LLM 全注入） ===');
console.log(`  输入 ${results.length} 组，通过 ${pass}，失败 ${fail}`);
if (failures.length) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('  全部与快照一致。');
process.exit(0);
