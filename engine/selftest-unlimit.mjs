// selftest-unlimit.mjs —— 2026-11-07 三项修复的离线验收
//   ① 翻文件/网站一多就停 → 步数解限
//   ② 桌宠自己说话、Soul 不认账 → 统一发言台账 + 关闭独立碎碎念
//   ③ 「麦克风被系统拦截」误报 → 内部安全门归因护栏
// 全程离线：SOUL_ROOT 指到临时目录，不连模型/QQ/桌宠，不污染真实日志与队列。
// 运行：node engine/selftest-unlimit.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-unlimit-'));
process.env.SOUL_ROOT = TMP;
fs.mkdirSync(path.join(TMP, 'Logs'), { recursive: true });
fs.mkdirSync(path.join(TMP, 'Gate'), { recursive: true });

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.error(`  ✗ ${name} — ${e.message}`); }
}

// ---------------- ① 解限 ----------------
console.log('\n[1] 操作次数解限');

await check('1.1 配置：步数、动作数、超时全部放开，且 hardCap >= maxSteps', () => {
  const r = json('soul.json').llm.react;
  assert.equal(r.enabled, true);
  assert.ok(Number(r.maxSteps) >= 10, `maxSteps=${r.maxSteps}`);
  assert.ok(Number(r.companionMaxSteps) >= 8, `companionMaxSteps=${r.companionMaxSteps}`);
  assert.ok(Number(r.taskMaxSteps) >= 10, `taskMaxSteps=${r.taskMaxSteps}`);
  assert.ok(Number(r.hardCap) >= Number(r.maxSteps));
  assert.ok(Number(r.degradedMaxSteps) >= 3, '降级不再压到 1');
  assert.ok(Number(r.totalTimeoutMs) >= 60000, '总时限放宽，本机多步不被 20s 掐断');
  assert.ok(Number(r.maxActionsPerStep) >= 6);
  assert.ok(Number(r.maxObservationChars) >= 3000);
  assert.ok(Number(r.maxTranscriptChars) >= 8000);
});

await check('1.2 soul.mjs 不再有 Math.min(5,…) 的第二道硬夹，且把 hardCap/degraded 传下去', () => {
  const s = read('engine/soul.mjs');
  assert.doesNotMatch(s, /Math\.min\(5,\s*Number\(reactCfg/, '上层硬夹必须移除');
  assert.match(s, /clampSteps/);
  assert.match(s, /hardCap,/);
  assert.match(s, /degradedMaxSteps: Number\(reactCfg\.degradedMaxSteps\)/);
  assert.match(s, /reactMod\.REACT_DEFAULTS\.totalTimeoutMs/);
});

await check('1.3 react.mjs 硬顶提高、降级不再一刀切压到 1', async () => {
  const src = read('engine/react.mjs');
  const m = await import('./react.mjs');
  assert.ok(m.REACT_HARD_CAP >= 20, `REACT_HARD_CAP=${m.REACT_HARD_CAP}`);
  assert.ok(m.REACT_DEFAULTS.degradedMaxSteps >= 3);
  assert.doesNotMatch(src, /cap = Math\.min\(cap, 1\)/);
});

await check('1.4 真实跑满 12 步「翻文件」不提前收尾', async () => {
  const m = await import('./react.mjs');
  const replies = Array.from({ length: 12 }, (_, k) => `⟦action: read:file:文件${k + 1}.txt⟧`);
  replies.push('十二个文件都看完了。');
  let i = 0;
  const calls = [];
  const r = await m.runReAct({
    baseMessages: [{ role: 'system', content: 'S' }, { role: 'user', content: '把这些文件都翻一遍' }],
    role: 'chat', maxSteps: 12, deadline: Date.now() + 60000,
    callModel: async () => (i < replies.length ? replies[i++] : null),
    execute: async (cmd) => { calls.push(cmd); return { ok: true, message: '内容' }; },
  });
  assert.equal(r.steps, 12, `只跑了 ${r.steps} 步`);
  assert.equal(calls.length, 12);
  assert.equal(r.stoppedBy, 'step-limit');
  assert.equal(r.text, '十二个文件都看完了。');
});

await check('1.5 断网降级到本机也能连跑 6 步（旧版 1 步就停）', async () => {
  const m = await import('./react.mjs');
  const replies = Array.from({ length: 6 }, (_, k) => `⟦action: open:url:https://site${k + 1}.com⟧`);
  replies.push('六个网站都打开了。');
  let i = 0;
  const calls = [];
  const r = await m.runReAct({
    baseMessages: [{ role: 'system', content: 'S' }, { role: 'user', content: '连开几个网站' }],
    role: 'chat', maxSteps: 6, deadline: Date.now() + 60000, isDegraded: () => true,
    callModel: async () => (i < replies.length ? replies[i++] : null),
    execute: async (cmd) => { calls.push(cmd); return { ok: true, message: '已打开' }; },
  });
  assert.equal(calls.length, 6);
  assert.equal(r.text, '六个网站都打开了。');
});

await check('1.6 读文件/列目录/搜索/任务规划/网页抓取的隐性上限同步放开', () => {
  const a = read('engine/action.mjs');
  assert.match(a, /readFileSync\(f, 'utf8'\)\.slice\(0, 12000\)/, 'read:file 不再 3000 字符截断');
  assert.match(a, /readdirSync\(dir, \{ withFileTypes: true \}\)\.slice\(0, 200\)/);
  assert.match(a, /const MAX_HITS = 200/);
  assert.match(a, /walk\(dir, 6\)/);
  assert.match(a, /\[\.\.\.new Set\(cmds\)\]\.slice\(0, 8\)/);
  const t = read('engine/task.mjs');
  assert.match(t, /maxSteps = 8/);
  assert.match(t, /slice\(0, 8\)/);
  const w = read('engine/web.mjs');
  assert.match(w, /search\(query, limit = 10\)/);
  assert.match(w, /\{ pages = 6 \}/);
  assert.match(w, /\.slice\(0, 30000\)/);
});

// ---------------- ② 发言归属 ----------------
console.log('\n[2] 桌宠自发对话的归属');

await check('2.1 统一台账：写入、读取、同句去重、限长', async () => {
  const u = await import('./utterance.mjs');
  u.record({ text: '那个角色看起来好酷，是新版本的主角吗？', source: 'cruise.companion', channel: 'pet' });
  u.record({ text: '使用者晚安', source: 'reply', channel: 'qq' });
  // 同一句同时发 QQ + 气泡，brief 只留一条
  u.record({ text: '我上线啦', source: 'proactive', channel: 'qq' });
  u.record({ text: '我上线啦', source: 'proactive', channel: 'pet' });
  const rows = u.recent(10);
  assert.equal(rows.length, 4);
  const b = u.brief(6);
  assert.equal((b.match(/我上线啦/g) || []).length, 1, '同句双通道应去重');
  assert.ok(b.includes('cruise.companion'), 'brief 要带来源，Soul 才认得出');
  assert.ok(b.includes('桌宠气泡'));
  assert.ok(b.length <= 900);
  assert.equal(u.status().today, 4);
});

await check('2.2 台账文件落在隔离根，没写进真实 Logs', () => {
  assert.ok(fs.existsSync(path.join(TMP, 'Logs', 'utterances.jsonl')));
});

await check('2.3 三处真实发言出口都接了台账，且带来源标签', () => {
  assert.match(read('engine/pet.mjs'), /utterance\.record\(\{/, '桌宠气泡');
  assert.match(read('engine/qqbot.mjs'), /utterance\.record\(\{ text: piece, source/, 'QQ 文字');
  assert.match(read('engine/cruise.mjs'), /source: 'cruise\.companion'/, '巡航陪伴');
  assert.match(read('engine/cruise.mjs'), /source: 'cruise\.invite'/);
  assert.match(read('plugins/shell.mjs'), /source: src/, 'shell.talk 透传');
  assert.match(read('engine/soul.mjs'), /utterance\.brief\(4\)/, '对话上下文注入');
  assert.match(read('engine/soul.mjs'), /utterances: \(\(\) => \{ try \{ return utterance\.status\(\)/, '/status 面板');
});

await check('2.4 桌宠自带的独立 AI 已彻底关闭（发言统一由 Soul 产出）', () => {
  const home = path.join(os.homedir(), '.dsh', 'dsh-pet');
  const d = JSON.parse(fs.readFileSync(path.join(home, 'standalone-ai.json'), 'utf8'));
  // 2026-11-07 使用者要求「桌宠自动的 AI 不要，只要 Soul 就行」：
  // 不只关自动碎碎念，连 AI 总开关一起关 —— 手动逗桌宠也不再由它自己的模型回话。
  assert.equal(d.enabled, false, '桌宠 AI 总开关必须关，否则它仍会冒出非 Soul 的话');
  assert.equal(d.automaticWhispers, false);
  const petCfg = fs.readFileSync(path.join(home, 'main-config.jsonc'), 'utf8');
  assert.match(petCfg, /"whisperEnabled"\s*:\s*false/, '宠物实例的自动碎碎念排程也要关，避免空转');
});

// ---------------- ③ 麦克风误报 ----------------
console.log('\n[3] 「被系统拦截」误报归因');

await check('3.1 Gate 文案说清是自己的安全门，不再指向失效的 cmd', () => {
  const g = read('engine/gate.mjs');
  assert.match(g, /不是 Windows 系统权限/);
  assert.match(g, /cli\.mjs permit/);
  assert.doesNotMatch(g, /允许麦克风\.cmd/);
});

await check('3.2 拦截结果带结构化 blockedBy（NO_PERMIT/QUOTA/HALT）', () => {
  const a = read('engine/action.mjs');
  assert.match(a, /return \{ level: v\.level, by: v\.by, reason:/);
  assert.match(a, /blockedBy: hb\?\.by/);
});

await check('3.3 Observation 打归因标签，FINALIZE 明令不许改写', async () => {
  const m = await import('./react.mjs');
  const obs = m.toObservation('listen:6', { ok: false, blockedBy: 'NO_PERMIT', message: '使用麦克风还没得到许可' });
  assert.match(obs, /内部安全门·未获许可/);
  assert.match(obs, /不是 Windows 系统权限/);
  assert.match(obs, /绝不要说「被系统拦住/);
  const src = read('engine/react.mjs');
  assert.match(src, /归因不许改写/);
  assert.match(src, /被系统拦住 \/ 系统权限没开/);
});

await check('3.4 Soul 静态前缀与 Open Loops 提取也有防误报护栏', () => {
  assert.match(read('engine/soul.mjs'), /Windows 那边并没有拦/);
  assert.match(read('engine/openloops.mjs'), /不要挑：寒暄/);
  assert.match(read('engine/openloops.mjs'), /没有工具结果支撑的设备\/权限\/网络状态/);
});

// ---------------- 清理 ----------------
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响 */ }
console.log(`\n解限 / 发言归属 / 麦克风归因自检：通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
