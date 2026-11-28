#!/usr/bin/env node
// Tools/test-obs.mjs —— P1 可观测性自检：内存指标 / softFail / ctx 字段断言。
//
// 全程纯内存 + 临时 SOUL_ROOT 沙箱（softFail 的采样日志落在临时目录），不写仓库。
// 直接运行：node Tools/test-obs.mjs；任一断言失败 → exit 1。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 先设沙箱根，再加载 soul.mjs（它 import 时会读 soul.json / 建日志目录）
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-obs-'));
process.env.SOUL_ROOT = ROOT;
for (const d of ['Memory', 'Logs', 'Gate']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  memory: { semanticRecall: false },
  pet: { enabled: false },
  proactiveEnabled: false,
}), 'utf8');

const obs = await import('../engine/obs.mjs');
const { assertCtxFields, _caches, _cacheKey } = await import('../engine/soul.mjs');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

console.log('=== P1 obs：指标 + 软失败 + ctx 断言 ===\n');

// ---------------- A. 内存指标 ----------------
console.log('--- A. 指标（bump / incrMetric / snapshot / reset） ---');
obs.reset();
check('reset 后快照为空', Object.keys(obs.snapshot()).length === 0);
check('bump("demo", 2) 返回 2', obs.bump('demo', 2) === 2);
obs.incrMetric('demo');
check('incrMetric 在原值上 +1', obs.snapshot().demo === 3);
{
  const snap = obs.snapshot();
  check('snapshot 返回普通对象', snap !== null && typeof snap === 'object' && !(snap instanceof Map));
  snap.demo = 999;
  check('改快照副本不影响内部计数', obs.snapshot().demo === 3);
}

// ---------------- B. softFail ----------------
console.log('\n--- B. softFail（计数 +1、绝不抛错） ---');
obs.reset();
let threw = false;
try { obs.softFail('unit', new Error('boom'), { stage: 'demo' }); } catch { threw = true; }
check('softFail 不抛错', !threw);
check('softFail 记 fail.unit = 1', obs.snapshot()['fail.unit'] === 1);
obs.softFail('unit', 'string-error');
check('softFail 接受非 Error 并累计', obs.snapshot()['fail.unit'] === 2);
{
  let stormOk = true;
  for (let i = 0; i < 200; i++) {
    try { obs.softFail('storm', new Error('x')); } catch { stormOk = false; break; }
  }
  check('连续 softFail 200 次不抛错', stormOk);
  check('风暴下计数完整（200）', obs.snapshot()['fail.storm'] === 200);
}

// ---------------- C. assertCtxFields ----------------
console.log('\n--- C. assertCtxFields（仅开发/测试期生效） ---');
const ctx = { a: 1, b: undefined };
process.env.SOUL_DEV = '1';
{
  let missingThrew = false;
  try { assertCtxFields(ctx, ['a', 'b', 'c']); } catch (e) { missingThrew = e.message === 'ctx 缺字段: c'; }
  check('SOUL_DEV=1 缺字段抛 "ctx 缺字段: c"', missingThrew);
  let okThrew = false;
  try { assertCtxFields(ctx, ['a', 'b']); } catch { okThrew = true; }
  check('SOUL_DEV=1 字段齐全不抛（含 undefined 值）', !okThrew);
}
delete process.env.SOUL_DEV;
const oldNodeEnv = process.env.NODE_ENV;
delete process.env.NODE_ENV;
{
  let legacyThrew = false;
  try { assertCtxFields({}, ['a', 'b', 'c']); } catch { legacyThrew = true; }
  check('未开 SOUL_DEV / NODE_ENV 时不抛', !legacyThrew);
}
process.env.NODE_ENV = 'test';
{
  // 任务 1.4：故意删掉一个字段，验证真能报错
  let delThrew = false;
  try { assertCtxFields({ text: 'x' }, ['text', 'who']); } catch (e) { delThrew = e.message === 'ctx 缺字段: who'; }
  check('NODE_ENV=test 删字段能报错', delThrew);
}
if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;

// ---------------- D. 会话安全短缓存（任务 2.2 / 2.3） ----------------
console.log('\n--- D. 会话缓存（命中计数 + who/channel 隔离） ---');
{
  const text = '这句话足够长，用来验证探索性思考的会话缓存命中与隔离行为，六十个字符之后的内容不参与键计算。'.repeat(2);

  // chatDeep：首次 miss → 写入后连续两次 hit
  obs.reset();
  check('chatDeep 首次查缓存未命中', _caches.deep.get('master', 'qq', text) === undefined);
  _caches.deep.set('master', 'qq', text, 'master 的思考');
  check('chatDeep 第一次命中返回缓存值', _caches.deep.get('master', 'qq', text) === 'master 的思考');
  check('chatDeep 第二次命中返回缓存值', _caches.deep.get('master', 'qq', text) === 'master 的思考');
  check('llm.chatDeep.hit 计数 +2', obs.snapshot()['llm.chatDeep.hit'] === 2);
  check('llm.chatDeep.miss 计数 = 1', obs.snapshot()['llm.chatDeep.miss'] === 1);
  check('不同 who 不共享思考缓存', _caches.deep.get('friend', 'qq', text) === undefined);
  check('不同 channel 不共享思考缓存', _caches.deep.get('master', 'desktop', text) === undefined);
  check('隔离查询计入 miss', obs.snapshot()['llm.chatDeep.miss'] === 3);

  // coref：同样的命中/隔离语义
  obs.reset();
  check('coref 首次查缓存未命中', _caches.coref.get('master', 'qq', text) === undefined);
  _caches.coref.set('master', 'qq', text, 'master 的指代改写');
  check('coref 第一次命中返回缓存值', _caches.coref.get('master', 'qq', text) === 'master 的指代改写');
  check('coref 第二次命中返回缓存值', _caches.coref.get('master', 'qq', text) === 'master 的指代改写');
  check('llm.coref.hit 计数 +2', obs.snapshot()['llm.coref.hit'] === 2);
  check('llm.coref.miss 计数 = 1', obs.snapshot()['llm.coref.miss'] === 1);
  check('不同 who 不共享指代缓存', _caches.coref.get('friend', 'qq', text) === undefined);

  // key 结构：含 who + channel + 文本前 60 字
  check('同一 who/channel/文本 → 同一 key', _cacheKey('master', 'qq', text) === _cacheKey('master', 'qq', text));
  check('key 含 who（不同 who → 不同 key）', _cacheKey('master', 'qq', text) !== _cacheKey('friend', 'qq', text));
  check('key 含 channel（不同 channel → 不同 key）', _cacheKey('master', 'qq', text) !== _cacheKey('master', 'desktop', text));
  check('key 只取前 60 字（尾部不同不影响）',
    _cacheKey('master', 'qq', text) === _cacheKey('master', 'qq', text.slice(0, 60) + '完全不同的一段尾部'));
}

// 收尾：清掉临时沙箱
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
if (fail) process.exit(1);
process.exit(0);
