// 维护：自动清理测试产生的日志/音频（2026-10-30 需求）。
//
// 只清「测试产生的东西」，不碰：
//   · Logs/soul.log（真正的运行日志）
//   · Logs/voice-samples/（使用者听感对照样例）
//   · Logs/covers/（翻唱成品）
// 会清（超过 N 天）：
//   · selftest-* / eval-agent-* / tail-test* / sing-test* / f5-* / warm-* / src-* / cpu-flag 等测试产物
//   · speech/singcal、speech/singdemo 等测试目录
//   · 超过 N 天的 voice-*.wav（真实语音缓存，避免无限膨胀）
//
// 服务启动 5 分钟后自动跑一次，之后每 24 小时一次；也可以手动：
//   node Tools/clean-test-junk.mjs [--apply] [--days 2]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// SOUL_ROOT 优先（与 store.mjs 同规则）：沙箱测试/多目录部署时整个 Soul 数据跟着环境走
export const ROOT = process.env.SOUL_ROOT
  ? path.resolve(process.env.SOUL_ROOT)
  : path.dirname(HERE);
export const LOGS = path.join(ROOT, 'Logs');

const TEST_PATTERNS = [
  /^selftest/i, /^eval-agent-/i, /^tail-test/i, /^sing-test/i, /^f5-/i, /^f5-cpu/i,
  /^warm-/i, /^src-\d+\.wav$/i, /^cpu-flag\.wav$/i, /^ssml-debug\.txt$/i, /^demo_/i, /^kokoro-/i,
];
const TEST_DIRS = [/[\\/]singcal$/i, /[\\/]singdemo$/i];

function walk(dir) {
  const out = [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    out.push({ p, isDir: e.isDirectory() });
    if (e.isDirectory()) out.push(...walk(p));
  }
  return out;
}

/**
 * 运行日志轮转（2026-10-30）：Logs/soul.log 超过 maxMB 就改名成 soul.log.1，
 * 旧 .1 直接覆盖。只保留一份历史，避免日志无限涨（实测 Logs 已经 118MB）。
 */
export function rotateMainLog({ maxMB = 8, logsDir = LOGS } = {}) {
  const f = path.join(logsDir, 'soul.log');
  try {
    const st = fs.statSync(f);
    const mb = st.size / 1048576;
    if (mb < Math.max(0.01, Number(maxMB) || 8)) return { rotated: false, sizeMB: +mb.toFixed(1) };
    const bak = path.join(logsDir, 'soul.log.1');
    try { if (fs.existsSync(bak)) fs.rmSync(bak, { force: true }); } catch { /* ignore */ }
    fs.renameSync(f, bak);
    return { rotated: true, sizeMB: +mb.toFixed(1) };
  } catch { return { rotated: false }; }
}

/** 清掉旧截图（Logs/screenshot-*.jpg），默认 7 天前的。 */
export function cleanScreenshots({ days = 3, logsDir = LOGS } = {}) {
  const cutoff = Date.now() - Math.max(1, Number(days) || 3) * 86400_000;
  let removed = 0, bytes = 0;
  let ents = [];
  try { ents = fs.readdirSync(logsDir, { withFileTypes: true }); } catch { return { removed, bytes }; }
  for (const e of ents) {
    if (!e.isFile() || !/^screenshot-.*\.(jpg|png)$/i.test(e.name)) continue;
    const p = path.join(logsDir, e.name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs >= cutoff) continue;
      fs.rmSync(p, { force: true });
      removed += 1; bytes += st.size;
    } catch { /* ignore */ }
  }
  return { removed, bytes };
}

export function cleanTestArtifacts({ days = 2, apply = false, logsDir = LOGS } = {}) {
  const cutoff = Date.now() - Math.max(0, Number(days) || 0) * 86400_000;
  const removed = [];
  if (!fs.existsSync(logsDir)) return { removed, bytes: 0 };
  for (const { p, isDir } of walk(logsDir)) {
    if (isDir) continue;
    let st = null;
    try { st = fs.statSync(p); } catch { continue; }
    const name = path.basename(p);
    const isTest = TEST_PATTERNS.some((re) => re.test(name));
    const isOldVoice = (Number(days) > 0) && /^voice-\d+\.wav$/i.test(name) && st.mtimeMs < cutoff;
    const inTestDir = TEST_DIRS.some((re) => re.test(path.dirname(p)));
    if (!isTest && !isOldVoice && !inTestDir) continue;
    if (st.mtimeMs > cutoff) continue;             // 保护刚生成的文件
    if (apply) { try { fs.rmSync(p, { force: true }); } catch { continue; } }
    removed.push({ rel: path.relative(ROOT, p), kb: Math.round(st.size / 1024) });
  }
  // 收掉空的测试目录
  if (apply) {
    for (const { p, isDir } of walk(logsDir)) {
      if (!isDir || !TEST_DIRS.some((re) => re.test(p))) continue;
      try { if (fs.readdirSync(p).length === 0) fs.rmdirSync(p); } catch { /* ignore */ }
    }
  }
  return { removed, bytes: removed.reduce((a, b) => a + b.kb * 1024, 0) };
}

// ============================================================
// 【工业级重构 2026-11-09 · 任务五】熵压缩（睡眠压缩 / Entropy Compression）
// ============================================================
//
// 长跑防御：流水账（episodic 的日常对话）只增不减，文件膨胀到几十万行后
// readDim/readJSONL 每次都全量读 —— 检索越来越慢，最终卡死心跳。
// 仿人类睡眠整理（consolidation）：闲置时段（凌晨）把当天的流水账总结成一条摘要
// 写进长期层（Memory/compressed-digest.jsonl），原流水账搬到搁置区后清出主文件。
//
// 契约：
//   · 一天最多压缩一次（Memory/compress-state.json 记录 lastAt，跨天重置）；
//   · 只在闲置时段触发（默认 0~5 点，可用 opts.hour 强制）；
//   · 流水账不足阈值（默认 20 条）不压缩 —— 没东西可压就别动文件；
//   · 摘要失败绝不丢数据：LLM 不可用时用模板摘要（时间范围 + 条数 + 首尾话题），
//     只有摘要**已落盘**才允许清原流水账；清掉的原文先进 shelf 备份（可找回）；
//   · 全程 withFileLock：CLI 与服务并发压缩/整理绝不交错重写。

import crypto from 'node:crypto';
import { ROOT as _ROOT2, readJSON as _readJSON2, writeJSON as _writeJSON2, appendJSONL as _appendJSONL2, log as _log2 } from './store.mjs';
import { withFileLock as _withFileLock } from './flock.mjs';

const EPISODIC_REL = 'Memory/episodic.jsonl';
const DIGEST_REL = 'Memory/compressed-digest.jsonl';
const COMPRESS_STATE_REL = 'Memory/compress-state.json';
const SHELF_REL = 'Memory/shelf.jsonl';
const IDLE_HOURS = [0, 1, 2, 3, 4, 5];       // 闲置时段：凌晨 0~5 点
const MIN_ROWS_TO_COMPRESS = 20;            // 流水账不足 20 条不压缩

/** 当天（本地时区）0 点的时间戳 */
function localMidnight(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 摘要生成器：默认走本机 LLM（chatSafe 内部还有换模型兜底），彻底失败就用模板。
 * 测试可注入假的 summarizer（不碰网络、结果可控）。
 */
async function defaultSummarizer(rows) {
  const sample = rows.slice(0, 30).map((r) => `· ${String(r.who || '?')}：${String(r.text || '').slice(0, 60)}`)
    .concat(rows.length > 30 ? [`…（共 ${rows.length} 条）`] : []).join('\n');
  try {
    const { chatSafe } = await import('./llm.mjs');
    const out = await chatSafe([
      { role: 'system', content: '你是记忆整理器。把下面的对话流水账压缩成一段不超过 150 字的客观摘要：聊了什么事、有什么重要的事实或约定。只写真发生的事，不许编。' },
      { role: 'user', content: sample },
    ], { role: 'fast', maxTokens: 300, timeout: 45000 });
    if (out && out.trim()) return out.trim().slice(0, 400);
  } catch { /* 模型不可用 → 模板兜底 */ }
  const first = String(rows[0]?.text || '').slice(0, 40);
  const last = String(rows[rows.length - 1]?.text || '').slice(0, 40);
  return `当天共 ${rows.length} 条对话流水账。开头聊「${first}」，最后聊「${last}」。原文已归档搁置区，可随时找回。`;
}

/**
 * 执行一次熵压缩。幂等：当天已压过 / 流水账不足阈值 → skipped。
 * @param {object} opts
 *   hour      强制判定「当前是几点」（测试注入，绕过凌晨窗口）
 *   summarize 注入摘要函数（测试用）
 *   now       注入当前时间（测试用）
 */
export async function entropyCompress({ hour = null, summarize = null, now = new Date(), _force = false } = {}) {
  const h = hour != null ? Number(hour) : new Date(now).getHours();
  const inIdleWindow = IDLE_HOURS.includes(Number(h));
  if (!_force && !inIdleWindow) return { skipped: true, reason: `不在闲置时段（${h} 点），不压缩` };

  const stateFile = path.join(ROOT, COMPRESS_STATE_REL);
  return _withFileLock(path.join(ROOT, EPISODIC_REL), async () => {
    // 当天幂等（锁内读，防两个进程同天压两次）
    const st = _readJSON2(COMPRESS_STATE_REL, {});
    const midnight = localMidnight(now);
    if (!_force && st.lastCompressedDay === midnight) {
      return { skipped: true, reason: '今天已压缩过' };
    }
    // 读流水账：当天的 episodic 对话（排除感受日记与已是摘要的行）
    const file = path.join(ROOT, EPISODIC_REL);
    if (!fs.existsSync(file)) return { skipped: true, reason: '没有流水账可压' };
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const rows = [];
    const broken = [];
    for (const ln of lines) {
      try {
        const r = JSON.parse(ln);
        if (r && r.memoryKind !== 'reflection' && r.memoryKind !== 'digest') rows.push(r);
        else if (r) rows.push(r);   // 感受日记也当流水账的一部分，但单独标记
      } catch { broken.push(ln); }
    }
    // 只压「今天之前」的（当天进行中的对话不动），或强制模式下压 24h 前的
    const cutoffTs = _force ? Date.now() : midnight;
    const toCompress = rows.filter((r) => (r.ts || 0) < cutoffTs);
    if (toCompress.length < MIN_ROWS_TO_COMPRESS) {
      _writeJSON2(COMPRESS_STATE_REL, { ...st, lastCheckedAt: Date.now() });
      return { skipped: true, reason: `可压的流水账只有 ${toCompress.length} 条（< ${MIN_ROWS_TO_COMPRESS}），不压` };
    }

    // 1) 生成摘要（模型失败 → 模板，绝不因压缩丢数据）
    const summarizer = summarize || defaultSummarizer;
    let summary;
    try { summary = await summarizer(toCompress); }
    catch { summary = `当天共 ${toCompress.length} 条对话流水账（摘要模型不可用，模板兜底）。原文已归档搁置区。`; }
    const digest = {
      ts: cutoffTs, kind: 'episodic', tier: 'long',
      memoryKind: 'digest', text: String(summary).slice(0, 400),
      compressedFrom: toCompress.length,
      range: [Math.min(...toCompress.map((r) => r.ts || 0)), Math.max(...toCompress.map((r) => r.ts || 0))],
      origin: 'system', subject: 'master', compressedAt: Date.now(),
    };

    // 2) 摘要**先落盘**，再动原文（顺序即安全：摘要写失败 = 原文一个不少）
    _appendJSONL2(DIGEST_REL, digest);

    // 3) 原文搬到搁置区（可找回），再从主文件清出
    const keepRows = rows.filter((r) => (r.ts || 0) >= cutoffTs);
    for (const r of toCompress) {
      _appendJSONL2(SHELF_REL, { ...r, shelvedAt: Date.now(), reason: 'entropy-compressed', digestOf: digest.ts });
    }
    // 原子写回主文件（保留 broken 行不丢；只清掉已压缩的）
    const tmp = file + '.tmp';
    const outLines = keepRows.map((r) => JSON.stringify(r)).concat(broken);
    fs.writeFileSync(tmp, outLines.length ? outLines.join('\n') + '\n' : '', 'utf8');
    fs.renameSync(tmp, file);

    // 4) 记账
    _writeJSON2(COMPRESS_STATE_REL, { ...st, lastCompressedDay: midnight, lastAt: Date.now(), lastCount: toCompress.length });
    _log2('maintenance', `熵压缩：${toCompress.length} 条流水账 → 1 条摘要（${DIGEST_REL}），原文归档搁置区`);
    return {
      ok: true, compressed: toCompress.length, kept: keepRows.length,
      digest: { text: digest.text, range: digest.range }, digestFile: DIGEST_REL,
    };
  });
}

/** 熵压缩状态（给 /status 与测试看） */
export function compressState() {
  return readJSONSafe(COMPRESS_STATE_REL);
}
function readJSONSafe(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); } catch { return null; }
}
