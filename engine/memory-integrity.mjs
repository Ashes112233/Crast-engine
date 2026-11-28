// memory-integrity.mjs —— 记忆篡改检测（阶段10，安全收尾）。
//
// 【要解决什么】
// 记忆是 Soul 最核心的私有数据，但 `Memory/*.jsonl` 是纯文本，任何人拿记事本
// 就能直接改一行、删一条，而 Soul 自己完全不知道。这里加一道**完整性指纹**：
//   · 对某份记忆文件做链式哈希，把「已知良好」的指纹存进 Gate/memory-integrity.json；
//   · 之后随时 verify()，重算当前文件的指纹，对不上就说明文件在指纹之后被外部动过。
//
// 【这不是加密、不是防恶意攻击】
// 指纹是「误改 / 记事本改 / 意外损坏」的检测器，不是防内行的密码学防线
// （本机单卡、单人场景，威胁模型是「改错了自己不知道」，不是「有人要来篡改」）。
// 所以链式哈希只做完整性，不做签名、不做密钥。
//
// 【接入与默认】
// 本模块是纯函数 + 薄存储，默认关（enabled=false）：不自动 commit、不自动 verify，
// 对主链路零影响。需要时由调用方显式 commit / verify，或开 enabled 后启动时 verify 一次。
//
// 【表述边界】这是认知流程仿真工程的记忆完整性规则，不涉及、也不宣称主观意识。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, readJSON, writeJSON, log, soul } from './store.mjs';

const INTEGRITY_REL = 'Gate/memory-integrity.json';
const MEM_DIR = 'Memory';

// ---------------- 参数 ----------------

const DEFAULT_PARAMS = {
  enabled: false,        // 总开关：false = 模块完全不介入，零写盘
  files: [],             // 要监测的文件（相对 ROOT，如 Memory/semantic.jsonl）。空 = 扫 Memory/*.jsonl
  autoVerifyOnBoot: false, // true = 启动时（config 首次读取时）自动 verify 一次并 log 异常
};

export function normalizeParams(raw = {}) {
  const r = raw || {};
  return {
    enabled: !!r.enabled,
    files: Array.isArray(r.files) ? r.files.map(String) : [],
    autoVerifyOnBoot: !!r.autoVerifyOnBoot,
  };
}

// ---------------- 配置缓存 ----------------

let configCache = null;
let configCacheAt = 0;
export function config() {
  const now = Date.now();
  if (configCache && now - configCacheAt < 60_000) return configCache;
  let raw = {};
  try { raw = soul()?.memoryIntegrity || {}; } catch { raw = {}; }
  configCache = normalizeParams(raw);
  configCacheAt = now;
  return configCache;
}
export function resetConfigCache() { configCache = null; configCacheAt = 0; }

// ---------------- 链式哈希（纯函数） ----------------

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

/**
 * 对 JSONL 行做链式哈希：hash_{i} = sha256(hash_{i-1} + '\n' + line_i)，初值 sha256(salt)。
 * 任何一行被增删改，链尾哈希都会级联变化。
 */
export function chainHash(rows, salt = '') {
  let h = sha(salt);
  for (const r of rows || []) h = sha(h + '\n' + String(r));
  return h;
}

/** 读一份记忆文件的当前指纹（不写盘）。 */
export function fingerprint(rel) {
  const r = String(rel || '');
  const abs = path.isAbsolute(r) ? r : path.join(ROOT, r);
  try {
    if (!fs.existsSync(abs)) return { ok: false, rel: r, error: '文件不存在', hash: null, lines: 0 };
    const text = fs.readFileSync(abs, 'utf8');
    const rows = text.split('\n').filter((l) => l.trim() !== '');
    return { ok: true, rel: r, hash: chainHash(rows, 'soul-memory'), lines: rows.length };
  } catch (e) {
    return { ok: false, rel: r, error: e.message, hash: null, lines: 0 };
  }
}

// ---------------- 落盘 ----------------

function loadState() {
  return readJSON(INTEGRITY_REL, { commits: {} });
}
function saveState(state) {
  return writeJSON(INTEGRITY_REL, state);
}

/**
 * 把一份记忆文件的当前指纹记为「已知良好」基线。
 * @returns {{ok:boolean, rel:string, hash?:string, error?:string}}
 */
export function commit(rel) {
  const p = config();
  if (!p.enabled) return { ok: false, rel, error: 'disabled' };
  const fp = fingerprint(rel);
  if (!fp.ok) return { ok: false, rel, error: fp.error };
  const state = loadState();
  state.commits = state.commits || {};
  state.commits[fp.rel] = { hash: fp.hash, at: new Date().toISOString(), lines: fp.lines };
  saveState(state);
  log('memory-integrity', `已记录指纹：${fp.rel}（${fp.lines} 行）`);
  return { ok: true, rel: fp.rel, hash: fp.hash };
}

/**
 * 校验一份记忆文件：当前指纹 vs 已记录的基线。
 * @returns {{ok:boolean, rel:string, changed:boolean, expected?:string, actual?:string, error?:string}}
 *          changed=true 表示基线之后文件被改过（含行数变化 / 内容变化）。
 */
export function verify(rel) {
  const p = config();
  if (!p.enabled) return { ok: true, rel, changed: false, skipped: true };
  const state = loadState();
  const base = state.commits?.[rel];
  if (!base) return { ok: true, rel, changed: false, uncommitted: true };
  const fp = fingerprint(rel);
  if (!fp.ok) return { ok: false, rel, changed: true, error: fp.error };
  const changed = fp.hash !== base.hash;
  return { ok: !changed, rel, changed, expected: base.hash, actual: fp.hash, lines: fp.lines, baseLines: base.lines };
}

/** 要监测的文件清单：显式 files，否则扫 Memory/*.jsonl。 */
export function monitoredFiles() {
  const p = config();
  if (p.files.length) return p.files;
  const abs = path.join(ROOT, MEM_DIR);
  try {
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs).filter((f) => f.endsWith('.jsonl')).map((f) => `${MEM_DIR}/${f}`);
  } catch { return []; }
}

/** 校验所有已 commit 的文件，返回异常清单。 */
export function verifyAll() {
  const p = config();
  if (!p.enabled) return { ok: true, checked: 0, changed: [], skipped: true };
  const state = loadState();
  const rels = Object.keys(state.commits || {});
  const changed = [];
  let checked = 0;
  for (const rel of rels) {
    const v = verify(rel);
    if (v.changed || v.error) changed.push(v);
    checked++;
  }
  return { ok: changed.length === 0, checked, changed };
}

/** 给 /status 与观测用的一句话摘要。 */
export function report() {
  const r = verifyAll();
  return {
    enabled: config().enabled,
    checked: r.checked,
    ok: r.ok,
    changed: r.changed.map((c) => ({ rel: c.rel, changed: c.changed, error: c.error || '' })),
  };
}

/** 清除基线（全部或单个 rel）。 */
export function reset(rel = null) {
  const state = loadState();
  if (rel) delete state.commits?.[rel];
  else state.commits = {};
  saveState(state);
  return { ok: true };
}

// ---------------- 自检 ----------------

export function selfCheck() {
  const rows = [];
  const T = (name, cond, detail = '') => rows.push({ name, ok: !!cond, detail: String(detail ?? '') });

  // 链式哈希：同输入同输出，任何一行变化都改变哈希
  const h1 = chainHash(['a', 'b', 'c'], 's');
  const h2 = chainHash(['a', 'b', 'c'], 's');
  T('链式哈希确定性', h1 === h2);
  T('链式哈希随内容变化', chainHash(['a', 'b', 'c'], 's') !== chainHash(['a', 'b', 'd'], 's'));
  T('链式哈希随增行变化', chainHash(['a', 'b'], 's') !== chainHash(['a', 'b', 'c'], 's'));
  T('链式哈希随 salt 变化', chainHash(['a'], 's1') !== chainHash(['a'], 's2'));
  T('空行输入有确定值', chainHash([], 's') === chainHash([], 's') && typeof chainHash([]) === 'string');

  // 参数钳制
  const np = normalizeParams({ enabled: true, files: 'not-array', autoVerifyOnBoot: true });
  T('files 非数组→空数组', Array.isArray(np.files) && np.files.length === 0);
  T('enabled 归一为布尔', np.enabled === true);
  T('autoVerifyOnBoot 归一为布尔', np.autoVerifyOnBoot === true);

  return rows;
}

const IS_ENTRY = (() => {
  try {
    const e = globalThis.process?.argv?.[1];
    return !!e && path.resolve(e) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  } catch { return false; }
})();
if (IS_ENTRY) {
  const r = selfCheck();
  let p = 0, f = 0;
  for (const t of r) {
    if (t.ok) { p++; console.log(`  ✓ ${t.name}`); }
    else { f++; console.error(`  ✗ ${t.name} — ${t.detail}`); }
  }
  console.log(`memory-integrity 自检：通过 ${p}/${r.length}`);
  if (f) process.exit(1);
}
