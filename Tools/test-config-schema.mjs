#!/usr/bin/env node
// Tools/test-config-schema.mjs —— 配置 Schema + 启动自检回归。
//
// 覆盖：
//   A. soul.schema.json 覆盖 soul.example.json 的全部顶层配置段 / 关键枚举 / 默认值 / 两条矛盾规则；
//   B. 合法 soul.example.json 通过（schema 层 + 语法层）；
//   C. bootValidate 三个分支：矛盾 warn（不退出）、类型非法 error（exit 1）、枚举非法 error（exit 1）；
//   D. 无 schema 时 validateAgainstSchema 返回 skipped（旧行为兼容）；
//   E. 每个 `_doc` 的「默认开/关」表述与 schema default 不直接冲突（宽松断言）。
//
// 所有 soul.json 写入临时 SOUL_ROOT，绝不触碰仓库配置。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-config-schema-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });

const validate = await import('../engine/validate.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const example = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'soul.example.json'), 'utf8'));
const loaded = validate.loadSchema(ROOT);
const schema = loaded?.schema || JSON.parse(fs.readFileSync(path.join(HERE, '..', 'soul.schema.json'), 'utf8'));

let pass = 0;
let fail = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const writeSoul = (cfg) => fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify(cfg), 'utf8');
const VALID = { service: { port: 3099, token: '12345678' }, llm: { model: 'qwen3:8b' } };

console.log('=== 配置 Schema 自检 ===\n--- A. schema 覆盖 ---');
check('schema 可被 loadSchema 找到', !!loaded?.schema, loaded?.file || '');
check('顶层配置段覆盖完整', Object.keys(example).filter((k) => !k.startsWith('_'))
  .every((k) => !!schema.properties[k]), `${Object.keys(schema.properties).length} 段`);

const mem = schema.properties.memory?.properties || {};
check('memory.storage.backend 枚举正确', JSON.stringify(mem.storage?.properties?.backend?.enum) === JSON.stringify(['jsonl', 'sqlite', 'sqlite+lancedb']));
check('memory.storage.backend 默认 jsonl', mem.storage?.properties?.backend?.default === 'jsonl');
check('memory.semanticRecall 为布尔', mem.semanticRecall?.type === 'boolean');
check('schema 含 beliefConflict.enabled', schema.properties.beliefConflict?.properties?.enabled?.type === 'boolean');
check('schema 含 outputConsistency.enabled', schema.properties.outputConsistency?.properties?.enabled?.type === 'boolean');
check('schema 含 output.burst', schema.properties.output?.properties?.burst?.type === 'object');
check('_contradictions 至少两条', Array.isArray(schema._contradictions) && schema._contradictions.length >= 2);

console.log('\n--- B. 合法配置通过 ---');
const ex = validate.validateConfig(JSON.stringify(example), { allowMissingRequired: true });
check('soul.example.json 语法/结构通过', ex.ok === true, ex.errors.join('；'));
const exs = validate.validateAgainstSchema(example, schema);
check('soul.example.json schema 通过且无告警', exs.ok === true && exs.warnings.length === 0, JSON.stringify(exs));
writeSoul(VALID);
{
  let exitCode = null;
  const warns = [];
  const ok = validate.bootValidate({
    exit: (c) => { exitCode = c; },
    report: () => {},
    warn: (s) => warns.push(s),
  });
  check('合法最小 soul.json bootValidate 通过', ok === true && exitCode === null && warns.length === 0);
}

console.log('\n--- C. 三个非法/矛盾分支 ---');
// C1 矛盾 → warn（不退出）
writeSoul({
  ...VALID,
  memory: { storage: { backend: 'sqlite+lancedb' }, semanticRecall: false },
});
{
  let exitCode = null;
  let warnText = '';
  const ok = validate.bootValidate({
    exit: (c) => { exitCode = c; },
    report: () => {},
    warn: (s) => { warnText += s; },
  });
  check('C1 backend=sqlite+lancedb 且 semanticRecall=false → warn 不退出',
    ok === true && exitCode === null && /向量索引已建但语义召回关闭/.test(warnText), warnText.slice(0, 120));
}

// C2 类型非法 → error（exit 1）
writeSoul({
  ...VALID,
  memory: { storage: { backend: 123 }, semanticRecall: 'yes' },
});
{
  let exitCode = null;
  let reportText = '';
  const ok = validate.bootValidate({
    exit: (c) => { exitCode = c; },
    report: (s) => { reportText += s; },
    warn: () => {},
  });
  check('C2 backend/semanticRecall 类型非法 → error + exit(1)',
    ok === false && exitCode === 1 && /memory\.storage\.backend/.test(reportText) && /类型/.test(reportText),
    `exit=${exitCode}`);
}

// C3 枚举非法 → error（exit 1）
writeSoul({
  ...VALID,
  memory: { storage: { backend: 'mysql' }, semanticRecall: false },
});
{
  let exitCode = null;
  let reportText = '';
  const ok = validate.bootValidate({
    exit: (c) => { exitCode = c; },
    report: (s) => { reportText += s; },
    warn: () => {},
  });
  check('C3 backend 枚举非法 → error + exit(1)',
    ok === false && exitCode === 1 && /必须是/.test(reportText), `exit=${exitCode}`);
}

console.log('\n--- D. 无 schema 兼容 ---');
const noSchema = validate.validateAgainstSchema(VALID, null);
check('validateAgainstSchema(无 schema) → skipped 且 ok', noSchema.ok === true && noSchema.skipped === true);

console.log('\n--- E. `_doc` 与 schema default 宽松一致性 ---');
const violations = [];
const walk = (obj, node, pathArr) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  const doc = typeof obj._doc === 'string' ? obj._doc : '';
  const enabled = node?.properties?.enabled;
  if (doc && typeof obj.enabled === 'boolean' && enabled && typeof enabled.default === 'boolean') {
    // 宽松：只认 `_doc` 里明确写出的 enabled=true/false（默认态绑定在该键上才比较），
    // 不对「默认关」这类描述运行时状态的泛化措辞下结论。
    const m = doc.match(/enabled\s*=\s*(true|false)/i);
    if (m) {
      const docDefault = m[1].toLowerCase() === 'true';
      if (enabled.default !== docDefault) {
        violations.push(`${pathArr.join('.')}：doc 写 enabled=${m[1]}，schema default=${enabled.default}`);
      }
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_') || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    walk(v, node?.properties?.[k], [...pathArr, k]);
  }
};
walk(example, schema, []);
check('无直接冲突的默认值表述', violations.length === 0, violations.join('；'));

console.log(`\n配置 Schema 自检：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('失败项：' + failures.join('；'));
  process.exit(1);
}
