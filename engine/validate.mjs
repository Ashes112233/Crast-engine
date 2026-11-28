// validate.mjs —— Fail-Fast 配置强校验（工业级重构 2026-11-09 任务一）。
//
// 设计原则：
//   · 配置错误是**部署错误**，不是运行期可以“降级绕过”的小事——
//     以前 soul.json 读不出来会静默回落 {}，300+ 配置项全部当默认值跑，
//     使用者还以为自己的设置在生效。工业级标准：错误配置必须当场炸、红字、退出。
//   · 校验只针对**启动必需**的配置（soul.json 及其必填字段）；
//     可选配置块（cloud / react / memory 等）缺失不算错——那是“没配”，不是“配错了”。
//
// 校验内容：
//   1) BOM 头（EF BB BF）：Windows 记事本保存 UTF-8 会带 BOM，
//      JSON.parse 在 Node 里能吃下 BOM 字符串（\uFEFF）——但它的存在说明文件
//      被非预期工具改过，且一旦哪天换成严格解析器就会全线崩。直接判死。
//   2) JSON 语法错误。
//   3) 必填字段：service.token（本地服务鉴权，没有它任何本地调用都不安全）、
//      service.port（HTTP 服务端口）。
//   4) llm.model：推理必须知道用哪个模型（配置缺失却悄悄用兜底模型 = 静默降级）。
//
// 用法：
//   · bootValidate()：启动时调用。任何一项不过 → 打红字 → process.exit(1)。
//   · validateConfig(text)：纯函数，给定原始文本返回 {ok, errors, config}，可单测。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mask } from './obs.mjs';
// 仅用于「核心记忆写入守卫存在」的运行时自检（见 coreWriteGuardCheck）：
// 校验 memory 模块导出的核心写入/来源判定函数确实存在且行为正确，不做脆弱的源码字符串断言。
// memory 不反向 import validate，不会形成循环依赖。
import * as memoryMod from './memory.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = process.env.SOUL_ROOT
  ? path.resolve(process.env.SOUL_ROOT)
  : path.resolve(HERE, '..');

/** 致命配置错误：不该被任何 try…catch 吞掉的异常 */
export class FatalConfigError extends Error {
  constructor(errors) {
    super(`soul.json 配置致命错误：\n  - ${errors.join('\n  - ')}`);
    this.name = 'FatalConfigError';
    this.errors = errors;
    this.fatal = true;
  }
}

const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

// 必填字段清单（路径 → 说明）。缺一项就是部署错误，禁止启动。
const REQUIRED = [
  { path: 'service.token', get: (c) => c?.service?.token, test: (v) => typeof v === 'string' && v.trim().length >= 8, why: '本地服务鉴权 token（≥8 位；没有它任何本地 HTTP 调用都不安全）' },
  { path: 'service.port', get: (c) => c?.service?.port, test: (v) => Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 65536, why: 'HTTP 服务端口（1~65535）' },
  { path: 'llm.model', get: (c) => c?.llm?.model, test: (v) => typeof v === 'string' && v.trim().length > 0, why: '推理模型名（缺失却悄悄用兜底模型 = 静默降级，绝对禁止）' },
];

/**
 * 纯函数校验：给定 soul.json 的原始文本，返回 { ok, errors, config }。
 * 不抛异常、不退出进程 —— 便于单测与友好报告。
 * @param {string} raw
 * @param {object} [opts] { allowMissingRequired: 仅语法检查（给测试沙箱用） }
 */
export function validateConfig(raw, opts = {}) {
  const errors = [];
  const buf = Buffer.from(String(raw ?? ''), 'utf8');

  // 1) BOM 头 —— 部署级错误
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { ok: false, errors: ['文件带 UTF-8 BOM 头（EF BB BF）。请用 VS Code / Node 保存为无 BOM 的 UTF-8。'], config: null };
  }
  // BOM 的单字符形态（字符串被别处读进来再传进来时）
  if (raw && String(raw).charCodeAt(0) === 0xFEFF) {
    return { ok: false, errors: ['文件带 UTF-8 BOM 字符（\\uFEFF）。请用无 BOM 的 UTF-8 保存。'], config: null };
  }

  // 2) JSON 语法
  let config = null;
  if (!String(raw ?? '').trim()) {
    errors.push('文件是空的（没有 JSON 内容）。');
  } else {
    try {
      config = JSON.parse(String(raw));
    } catch (e) {
      return { ok: false, errors: [`JSON 语法错误：${e.message}`], config: null };
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { ok: false, errors: ['根节点必须是 JSON 对象 { … }。'], config: null };
    }
  }

  // 3) 必填字段
  if (!opts.allowMissingRequired) {
    for (const r of REQUIRED) {
      const v = r.get(config);
      if (!r.test(v)) errors.push(`缺少必填字段 ${r.path} —— ${r.why}`);
    }
  }
  return { ok: errors.length === 0, errors, config };
}

/**
 * 读取并校验磁盘上的 soul.json（纯函数版：不退出，只返回结果）。
 * 文件不存在 → 也算致命错误（Fail-Fast：没有配置就跑 = 全默认值静默降级）。
 */
export function checkSoulJsonFile(rootDir = ROOT) {
  const file = path.join(rootDir, 'soul.json');
  if (!fs.existsSync(file)) {
    return { ok: false, errors: [`找不到 ${file}。Soul 没有配置就启动 = 300+ 配置项全部静默回落默认值，禁止。`], config: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, errors: [`读不了 ${file}：${e.message}`], config: null };
  }
  return validateConfig(raw);
}

/** 红字报告（打码后输出，配置里的 token 不会明文上屏） */
export function fatalReport(errors) {
  const lines = [
    '',
    `${RED}${BOLD}════════════════════════════════════════════════${RESET}`,
    `${RED}${BOLD} FatalConfigError —— 配置校验失败，拒绝启动 ${RESET}`,
    `${RED}════════════════════════════════════════════════${RESET}`,
    ...errors.map((e) => `${RED}  ✗ ${mask(e)}${RESET}`),
    `${RED}  修复后再启动。Fail-Fast：宁可停机，不可带病运行。${RESET}`,
    `${RED}════════════════════════════════════════════════${RESET}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * 启动门卫：校验不过 → 红字 → process.exit(1)。
 * 由 soul.mjs serve() 与 CLI 启动路径调用；单测用子进程验证退出码。
 * @param {object} [opts] {
 *   exit: 注入退出函数（测试用）, report: 注入错误输出, warn: 注入告警输出, rootDir: 换配置目录
 * }
 */
export function bootValidate(opts = {}) {
  const doExit = opts.exit || ((code) => process.exit(code));
  const doReport = opts.report || ((s) => console.error(s));
  const doWarn = opts.warn || ((s) => console.warn(s));
  const r = checkSoulJsonFile(opts.rootDir || ROOT);
  if (!r.ok) {
    doReport(fatalReport(r.errors));
    doExit(1);
    return false;
  }
  // 配置 Schema 自检：只有找到 soul.schema.json 才做；没有该文件时保持旧行为（向后兼容）。
  const loaded = loadSchema(opts.rootDir || ROOT);
  if (loaded?.schema) {
    const sv = validateAgainstSchema(r.config, loaded.schema);
    if (sv.warnings.length) doWarn(warnReport(sv.warnings));
    if (!sv.ok) {
      doReport(fatalReport(sv.errors));
      doExit(1);
      return false;
    }
  }
  // 启动自检：核心记忆写入守卫存在（安全底线）。守卫失效视为部署错误，Fail-Fast。
  const guardErrors = coreWriteGuardCheck().filter((t) => !t.ok)
    .map((t) => `启动自检失败：核心记忆写入守卫缺失/失效 —— ${t.name}`);
  if (guardErrors.length) {
    doReport(fatalReport(guardErrors));
    doExit(1);
    return false;
  }
  return true;
}

/**
 * 启动自检：核心记忆写入守卫存在（运行时可验证，不做源码字符串断言）。
 *
 * 守卫由 memory.mjs 提供：originOf 归一化来源、isMasterOrigin 判定「使用者亲口说的」、
 * rememberCore 在写入前用二者拦截非 master 来源。这里只做契约级校验：
 *   · 相关导出确实存在且为 function；
 *   · 非使用者来源不会被判成 master；使用者来源会被判成 master。
 * 不调用 rememberCore 写入任何真实数据。
 */
export function coreWriteGuardCheck() {
  const rows = [];
  const T = (name, cond, detail = '') => rows.push({ name, ok: !!cond, detail: String(detail ?? '') });
  const m = memoryMod || {};
  T('核心写入函数 rememberCore 存在', typeof m.rememberCore === 'function');
  T('来源归一化 originOf 存在', typeof m.originOf === 'function');
  T('使用者来源判定 isMasterOrigin 存在', typeof m.isMasterOrigin === 'function');
  T('使用者角色常量 MASTER_ROLE=master', m.MASTER_ROLE === 'master');
  let nonMaster = false, master = false;
  try {
    nonMaster = typeof m.originOf === 'function' && m.originOf({ source: 'qq_friend' }) !== 'master';
    master = typeof m.isMasterOrigin === 'function' && m.isMasterOrigin({ origin: 'master' }) === true;
  } catch { nonMaster = false; master = false; }
  T('非使用者来源不可判为 master', nonMaster);
  T('使用者来源可判为 master', master);
  return rows;
}

// ---------------- 配置 Schema 自检（soul.schema.json） ----------------
// 用途：类型 / 枚举 / （可选）依赖矛盾。只校验「配置里明确写了的字段」，
// 缺省字段交给引擎默认值，不因没写就报错 —— 与 REQUIRED 的必填逻辑分开。
const typeOf = (v) => {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
};
const typeMatches = (v, t) => {
  switch (String(t)) {
    case 'string': return typeof v === 'string';
    case 'boolean': return typeof v === 'boolean';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'array': return Array.isArray(v);
    case 'object': return !!v && typeof v === 'object' && !Array.isArray(v);
    case 'null': return v === null;
    default: return true;
  }
};
const deepEqual = (a, b) => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
};
const getPath = (obj, dotted) => {
  let cur = obj;
  for (const k of String(dotted).split('.')) {
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
};

/**
 * 判定一条 _contradictions 规则的条件。支持：
 *   { "a.b": { equals: v } }、{ "a.b": { enum: [...] } }、
 *   { "a.b": { typeNot: "string" } }（字段存在且类型不是该值）、
 *   { "a.b": { missing: true } }，以及组合 { $all: [...] } / { $any: [...] }。
 */
export function evalContradiction(cond, config) {
  if (!cond || typeof cond !== 'object') return false;
  if (Array.isArray(cond.$all)) return cond.$all.every((c) => evalContradiction(c, config));
  if (Array.isArray(cond.$any)) return cond.$any.some((c) => evalContradiction(c, config));
  return Object.entries(cond).every(([p, rule]) => {
    if (!rule || typeof rule !== 'object') return false;
    const v = getPath(config, p);
    if (Object.prototype.hasOwnProperty.call(rule, 'equals')) return v !== undefined && deepEqual(v, rule.equals);
    if (Object.prototype.hasOwnProperty.call(rule, 'enum')) return v !== undefined && Array.isArray(rule.enum) && rule.enum.some((x) => deepEqual(v, x));
    if (Object.prototype.hasOwnProperty.call(rule, 'typeNot')) return v !== undefined && !typeMatches(v, rule.typeNot);
    if (Object.prototype.hasOwnProperty.call(rule, 'missing')) return (v === undefined) === !!rule.missing;
    return false;
  });
}

function validateNode(value, node, pathStr, errors) {
  if (!node || typeof node !== 'object') return;
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${pathStr} 类型应为 ${types.join(' | ')}，实际是 ${typeOf(value)}`);
      return;
    }
  }
  if (Array.isArray(node.enum) && node.enum.length && !node.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${pathStr} 必须是 ${node.enum.join(' / ')} 之一，实际是 ${JSON.stringify(value)}`);
  }
  if (node.items && Array.isArray(value)) {
    value.forEach((v, i) => validateNode(v, node.items, `${pathStr}[${i}]`, errors));
  }
  if (node.properties && value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, sub] of Object.entries(node.properties)) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        validateNode(value[k], sub, pathStr ? `${pathStr}.${k}` : k, errors);
      }
    }
  }
}

/**
 * 纯函数：按 soul.schema.json 校验配置对象。
 * @returns {{ok:boolean, errors:string[], warnings:string[], skipped?:boolean}}
 */
export function validateAgainstSchema(config, schema) {
  const errors = [];
  const warnings = [];
  if (!schema || typeof schema !== 'object' || !config || typeof config !== 'object') {
    return { ok: true, errors, warnings, skipped: true };
  }
  for (const [k, sub] of Object.entries(schema.properties || {})) {
    if (Object.prototype.hasOwnProperty.call(config, k)) validateNode(config[k], sub, k, errors);
  }
  for (const rule of schema._contradictions || []) {
    let hit = false;
    try { hit = evalContradiction(rule?.when, config); } catch { hit = false; }
    if (!hit) continue;
    const msg = `[${rule.id || 'contradiction'}] ${rule.message || ''}`.trim();
    if (rule.level === 'error') errors.push(msg);
    else warnings.push(msg);
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * 读取 soul.schema.json：优先配置目录，其次项目根（engine/..）。
 * 找不到或解析失败 → null（bootValidate 保持旧行为）。
 */
export function loadSchema(rootDir = ROOT) {
  const candidates = [
    path.join(rootDir, 'soul.schema.json'),
    path.join(HERE, '..', 'soul.schema.json'),
  ];
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue;
    try {
      return { file: f, schema: JSON.parse(fs.readFileSync(f, 'utf8')) };
    } catch { return null; }
  }
  return null;
}

/** 黄字告警报告（不阻断启动） */
export function warnReport(warnings) {
  return [
    `${YELLOW}⚠ 配置告警（不阻断启动）：${RESET}`,
    ...warnings.map((w) => `${YELLOW}  · ${mask(w)}${RESET}`),
  ].join('\n');
}

// ---------------- 离线自检 ----------------
export function unitTests() {
  const results = [];
  const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail: String(detail ?? '') });
  const good = JSON.stringify({ service: { port: 3099, token: '12345678' }, llm: { model: 'qwen3:8b' } });

  const bomBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(good, 'utf8')]);
  const bomStr = bomBuf.toString('utf8');
  check('BOM 头 → 拒绝', validateConfig(bomStr).ok === false && validateConfig(bomStr).errors[0].includes('BOM'));
  check('合法配置 → 通过', validateConfig(good).ok === true, JSON.stringify(validateConfig(good).errors));
  check('JSON 语法错误 → 拒绝', validateConfig('{ broken').ok === false);
  check('空文件 → 拒绝', validateConfig('').ok === false);
  check('缺 service.token → 拒绝', validateConfig(JSON.stringify({ service: { port: 1 }, llm: { model: 'x' } })).ok === false);
  check('缺 llm.model → 拒绝', validateConfig(JSON.stringify({ service: { port: 1, token: '12345678' } })).ok === false);
  check('token 太短（<8位）→ 拒绝', validateConfig(JSON.stringify({ service: { port: 1, token: 'abc' }, llm: { model: 'x' } })).ok === false);
  check('FatalConfigError 名称正确', (() => { try { throw new FatalConfigError(['x']); } catch (e) { return e.name === 'FatalConfigError' && e.fatal === true; } })());
  check('红字报告含 FatalConfigError 且已打码', (() => { const r = fatalReport(['token=sk-abcdef123456 泄露']); return r.includes('FatalConfigError') && r.includes('sk-***') && !r.includes('abcdef123456'); })());
  return results;
}

const IS_ENTRY = (() => {
  try {
    const e = globalThis.process?.argv?.[1];
    return !!e && path.resolve(e) === path.resolve(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (IS_ENTRY) {
  const r = unitTests();
  let p = 0, f = 0;
  for (const t of r) { if (t.ok) { p++; console.log(`  ✓ ${t.name}`); } else { f++; console.error(`  ✗ ${t.name} — ${t.detail}`); } }
  console.log(`validate 单测：通过 ${p}，失败 ${f}`);
  if (f) process.exit(1);
}
