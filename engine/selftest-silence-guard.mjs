// selftest-silence-guard.mjs —— 免回复 / 元质问 / 防复读 的可复跑验收（2026-11-05）
//
// 用法：node engine/selftest-silence-guard.mjs
// 不连 QQ、不调模型、不写任何长期记忆；只做纯函数判定 + 静态源码断言。
// 覆盖：
//   1) 「你可以不回」直接静默（空文本），且只对这一句生效、不封闭主动/被动发言
//   2) 「是我设定有问题吗」用人设语气回答，严禁后台词
//   3) 连续「嗯」不触发「不回了」复读或死循环
//   4) 静默轮次不写记忆 / 不写会话缓存 / 不产生任何副作用
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as intent from './intent.mjs';
import * as reply from './reply.mjs';
import * as memory from './memory.mjs';
import * as soul from './soul.mjs';

const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const soulSrc = read('./soul.mjs');
const qqSrc = read('./qqbot.mjs');
const results = [];

function check(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, `${name} → ${e.message}`]); }
}

// ============================================================
// A. 验收 1：免回复 = 一次性、无状态、无痕的代码层动作
// ============================================================
check('A1 「你可以不回」命中免回复', () => {
  assert.equal(intent.isSilenceCommand('你可以不回'), true);
  assert.equal(intent.isSilenceCommand('这种也可以不回'), true);
  assert.equal(intent.isSilenceCommand('别回了'), true);
  assert.equal(intent.isSilenceCommand('安静'), true);
});

// 在任何 process() 之前先记下记忆条数：静默轮次一条都不许往里写
const episodesBefore = memory.recentEpisodes(50, 'master').length;
const silentRuns = [];
for (const phrase of ['你可以不回', '这种也可以不回']) {
  // eslint-disable-next-line no-await-in-loop —— 顺序执行才能保证没有隐藏的状态机
  silentRuns.push(await soul.process(phrase, { who: 'master' }));
}
check('A2 process() 直接静默：无文本、silent=true', () => {
  for (const o of silentRuns) {
    assert.equal(o.text, '');
    assert.equal(o.silent, true);
  }
});
check('A3 静默输出零 IO / 字段齐全（下游取字段不报错）', () => {
  const o = silentRuns[0];
  for (const k of ['emotion', 'emotionName', 'intensity', 'motion', 'verdicts', 'actions', 'pending', 'tools']) {
    assert.ok(k in o, `缺字段 ${k}`);
  }
  assert.equal(o.emotion, 'calm');
  assert.equal(o.intensity, 0);
});

check('A4 静默不写长期记忆（episode 条数前后不变）', () => {
  // 上面已经真实跑过两轮 process() 静默，这里直接核对落库条数
  assert.equal(memory.recentEpisodes(50, 'master').length, episodesBefore);
});

check('A5 静默是一次性的：无持久状态、下一句不受牵连', () => {
  assert.doesNotMatch(soulSrc, /let\s+silenceMode\b/);
  assert.doesNotMatch(soulSrc, /isSilenceResume|isFillerOnly|step0_silence/);
  assert.equal(intent.isSilenceCommand('嗯'), false);
  assert.equal(intent.isSilenceCommand('今天天气怎么样'), false);
  // 连着两次同样的指令都静默 → 不存在「第二次就恢复/解除」的状态机
  assert.equal(silentRuns[0].silent, true);
  assert.equal(silentRuns[1].silent, true);
});

check('A6 疑问句不是免回复指令', () => {
  assert.equal(intent.isSilenceCommand('你可以不回吗？'), false);
  assert.equal(intent.isSilenceCommand('是不是可以不回'), false);
  assert.equal(intent.isSilenceCommand('为什么可以不回呢'), false);
});

check('A7 不封闭主动发言：selfSpeak / 非使用者一律豁免', () => {
  assert.match(soulSrc, /function shouldSilence[\s\S]{0,400}if \(selfSpeak \|\| who !== 'master'\) return false/);
  assert.match(soulSrc, /export async function process\(input, opts = \{\}\) \{[\s\S]{0,600}shouldSilence\(input/);
});

check('A8 最早期掐断思考：process() 里先判静默，再进 processCore', () => {
  const iGuard = soulSrc.indexOf('if (shouldSilence(input,');
  const iCore = soulSrc.indexOf('out = await processCore(input, opts)');
  assert.ok(iGuard > 0 && iCore > iGuard, '静默判定必须早于 processCore 调用');
  assert.match(soulSrc, /if \(shouldSilence\(text, \{ who, selfSpeak \}\)\) return silentOutput\(\);/);
});

check('A9 静默输出零模块调用（不读化学状态、不驱动桌宠）', () => {
  const body = soulSrc.match(/function silentOutput\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(body, '找不到 silentOutput');
  assert.doesNotMatch(body, /chemical\.|pet\.|mode\.|await |fetch\(/);
});

check('A10 静默轮次不写会话缓存（qqbot 静默分支早于 sessions.set）', () => {
  const iSilent = qqSrc.indexOf('if (out.silent || !body)');
  const iSet = qqSrc.indexOf("sessions.set(key, [...sess, { role: 'user'");
  assert.ok(iSilent > 0 && iSet > iSilent, '静默必须在不写会话历史之前 return');
  // 另一个项目 分支还多一份拜访总结缓存（Memory/cache.jsonl），静默轮次同样不许写
  const iVisit = qqSrc.indexOf('visitSummary.recordDialog');
  if (iVisit > 0) assert.ok(iVisit > iSilent, '静默必须早于拜访缓存写入');
  // 只查「真的发出去的硬编码台词」（注释里引用旧台词用于说明事故，不算）
  assert.doesNotMatch(qqSrc, /send\(target,\s*'好，标记清掉了/);
  assert.match(qqSrc, /send\(target, '好嘞，听使用者的/);
});

// ============================================================
// B. 验收 2：元质问走人设，严禁后台词 / 误触发配置逻辑
// ============================================================
const META = '是我设定有问题吗';
check('B1 元质问被正确识别为疑问 + 质问', () => {
  assert.equal(intent.isQuestionIntent(META), true);
  assert.equal(intent.isMetaQuestion(META), true);
  assert.equal(intent.isMetaQuestion('你这不还在回吗，是我设定有问题吗'), true);
});

check('B2 后台词泄露检测有效，人设话术不误杀', () => {
  assert.equal(intent.leaksBackendWords('好，标记清掉了，就当虚惊一场。'), true);
  assert.equal(intent.leaksBackendWords('配置已重置'), true);
  assert.equal(intent.leaksBackendWords('呜…我好像犯傻了，使用者别生气嘛'), false);
});

check('B3 疑问句不触发记忆撤回 / 设定入库 / 核心记忆改删', () => {
  assert.equal(memory.detectCorrection(META), null);
  assert.equal(memory.extractSelfSetting(META), null);
  assert.equal(memory.extractCoreEdit(META), null);
  assert.equal(reply.isCorrectionInput(META), false);
  assert.equal(memory.detectCorrection('你记错了吗？'), null);
});

check('B4 qqbot 异地登录确认：疑问句前置否决 + 整句严格匹配', () => {
  assert.match(qqSrc, /const question = intent\.isQuestionIntent\(answer\)/);
  assert.match(qqSrc, /if \(!question && REMOTE_CONFIRM_RE\.test\(answer\)\)/);
  assert.match(qqSrc, /if \(!question && REMOTE_LOCK_RE\.test\(answer\)\)/);
  assert.doesNotMatch(qqSrc, /\/是我\|本人\|安全\|没事\|虚惊\/\.test\(text\)/);
});

check('B5 soul 有元质问人设提示 + 出口后台词硬闸', () => {
  assert.match(soulSrc, /META_REFLECT_PROMPT/);
  assert.match(soulSrc, /intent\.isMetaQuestion\(text\) && intent\.leaksBackendWords\(finalText\)/);
});

// ============================================================
// C. 验收 3：防复读滑动窗口（中间隔一句「嗯」也不能失效）
// ============================================================
check('C1 隔句复读：最近 5 轮比对池能拦住「好，不回了」', () => {
  const pool = ['好，不回了', '嗯，那我先歇着了', '好呀', '收到', '使用者有事再喊我'];
  const r = reply.breakRepeat('好，不回了', pool);
  assert.equal(r.repeated, true);
  assert.equal(r.score, 1);
  assert.notEqual(r.text, '好，不回了');
});

check('C2 短句完全相同也判复读（旧版 <8 字豁免的漏洞）', () => {
  const r = reply.breakRepeat('好，不回了', ['随便一句', '好，不回了。']);
  assert.equal(r.repeated, true);
});

check('C3 不同的短句不误杀', () => {
  const r = reply.breakRepeat('嗯。', ['好呀。']);
  assert.equal(r.repeated, false);
});

check('C4 兜底话术自己说过 → 直接静默，不变成新一轮复读机', () => {
  const r = reply.breakRepeat('好，不回了', [reply.REPEAT_FALLBACK, '好，不回了']);
  assert.equal(r.silentOnRepeat, true);
  assert.equal(r.text, '');
});

check('C5 比对池只取最近 5 轮', () => {
  const pool = ['好，不回了', '甲', '乙', '丙', '丁', '戊'];
  const r = reply.breakRepeat('好，不回了', pool);
  assert.equal(r.repeated, false);
});

check('C6 soul 传给 breakRepeat 的是最近回复数组而非单条', () => {
  assert.match(soulSrc, /reply\.breakRepeat\(finalText, recentReplies/);
  assert.match(soulSrc, /recentReplies = memory\.recentEpisodes\(6, who\)/);
});

// ============================================================
const failed = results.filter(([ok]) => !ok);
for (const [ok, name] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
