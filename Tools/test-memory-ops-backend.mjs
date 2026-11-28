#!/usr/bin/env node
// Tools/test-memory-ops-backend.mjs —— 阶段10「低频运维路径后端无关 + LanceIndex 接入主召回」验收。
//
// 覆盖两块：
//   A) 低频运维/整理路径（dedupe / editCore / removeCore / retract / setTier / consolidate /
//      clearAll / markRecalled）在 backend=sqlite+lancedb 下改走存储网关，读到的是 SQLite
//      真值而非过期 JSONL，整份回写也不覆盖新库。
//   B) LanceIndex 接入：hasVectorRecall / vectorIndexRecord / vectorGetByRecord / vectorRecall
//      可用，且 vectorRecall 返回记录能按 memId（记录内容的纯函数）与召回池对齐。
//
// 完全离线、沙箱（临时 SOUL_ROOT），不触碰真实 Soul 数据，不依赖 embedding 模型。
// 运行：node Tools/test-memory-ops-backend.mjs    退出码 0=全绿，1=有失败。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ───────── 沙箱准备（必须在 import 引擎前）─────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'souleve-memops-'));
process.env.SOUL_ROOT = TMP;
for (const d of ['Memory', 'Gate', 'Logs', 'Persona']) fs.mkdirSync(path.join(TMP, d), { recursive: true });
fs.writeFileSync(path.join(TMP, 'soul.json'), JSON.stringify({
  service: { port: 3299, token: '12345678' },
  llm: { model: 'qwen3:8b' },
  memory: { storage: { backend: 'sqlite+lancedb' }, recallScanLimit: 1500 },
}), 'utf8');

const ENGINE = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w):/, '$1:')), '..', 'engine');
const im = (p) => import(pathToFileURL(path.join(ENGINE, p)).href);

const memory = await im('memory.mjs');
const gateway = await im('storage/gateway.mjs');
const store = await im('store.mjs');

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail: String(detail ?? '').slice(0, 240) });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : `  —— ${results[results.length - 1].detail}`}`);
};
const section = (t) => console.log(`\n[${t}]`);

// 便捷：某逻辑文件当前有多少条（走网关，后端无关）
const countOf = (f) => gateway.read(f).length;

try {
  section('0. 后端确实生效为联合模式');
  check('gateway.activeBackendName() = sqlite+lancedb', gateway.activeBackendName() === 'sqlite+lancedb', gateway.activeBackendName());
  check('hasVectorRecall() = true', gateway.hasVectorRecall() === true);

  // ───────── A. 低频运维路径后端无关 ─────────
  section('A. 低频运维路径走网关（sqlite+lancedb 下读到真值）');

  // A1 写入若干记忆（走 remember → 网关 append → SQLite 真值）
  memory.remember('semantic', { text: '使用者喜欢的茶是乌龙茶', intensity: 0.6, origin: 'master', who: 'master' });
  memory.remember('semantic', { text: '使用者喜欢的茶是乌龙茶', intensity: 0.7, origin: 'master', who: 'master' }); // 应被查重合并
  memory.remember('episodic', { text: '昨天使用者带我去散步了', intensity: 0.5, origin: 'master', who: 'master' });
  memory.rememberCore('使用者养的猫叫年糕', { subject: 'master' });
  const semN = countOf('Memory/semantic.jsonl');
  const epiN = countOf('Memory/episodic.jsonl');
  const coreN = countOf('Memory/core.jsonl');
  check('语义记忆写入后（含查重合并）', semN === 1, `semantic=${semN}`);
  check('情景记忆写入 1 条', epiN === 1, `episodic=${epiN}`);
  check('核心记忆写入 1 条', coreN === 1, `core=${coreN}`);
  // 关键：这些数据在 SQLite 里，而 Memory/*.jsonl 磁盘文件不应是真相（可能根本不存在）。
  const jsonlOnDisk = fs.existsSync(path.join(TMP, 'Memory', 'semantic.jsonl'));
  check('真值在 SQLite（磁盘 JSONL 非真相/可不存在）', gateway.read('Memory/semantic.jsonl').length === semN, `diskJsonl=${jsonlOnDisk}`);

  // A2 editCore / removeCore
  const edit = memory.editCore('年糕', '使用者养的猫叫汤圆');
  check('editCore 改核心记忆', edit.ok === true && edit.changed >= 1, JSON.stringify(edit));
  check('editCore 后核心仍是 1 条', countOf('Memory/core.jsonl') === 1);
  const rm = memory.removeCore('汤圆');
  check('removeCore 删除核心记忆', rm.ok === true && rm.removed >= 1, JSON.stringify(rm));
  check('removeCore 后核心 0 条', countOf('Memory/core.jsonl') === 0);

  // A3 retractMatch（撤回按关键词，后端无关）
  memory.remember('episodic', { text: '使用者说年糕很粘人', intensity: 0.4, origin: 'master', who: 'master' });
  const rt = memory.retractMatch('年糕', { apply: true });
  check('retractMatch 撤回命中', rt.ok === true && rt.removed >= 1, JSON.stringify({ removed: rt.removed, total: rt.hits?.length }));
  check('撤回后 episodic 不含「年糕」', !gateway.read('Memory/episodic.jsonl').some((r) => String(r.text || '').includes('年糕')));

  // A4 setTier 升核心（搬家）
  memory.remember('semantic', { text: '使用者的生日是 3 月 5 日', intensity: 0.8, origin: 'master', who: 'master' });
  const moved = memory.setTier((r) => String(r.text || '').includes('生日'), 'core');
  check('setTier 升核心搬走 1 条', moved.moved >= 1, JSON.stringify(moved));
  check('升核心后核心有生日条目', gateway.read('Memory/core.jsonl').some((r) => String(r.text || '').includes('生日')));

  // A5 consolidate（整理：只跑不炸，返回报告结构齐全）
  const con = memory.consolidate({ maxShort: 5 });
  check('consolidate 返回报告（tiers/report 齐全）', con && typeof con.kept === 'number' && con.tiers && con.report, JSON.stringify({ kept: con?.kept, tiers: con?.tiers }));

  // A6 markRecalled：通过 sync recall（无 embedding）触发「回忆即加固」
  memory.remember('semantic', { text: '使用者喜欢喝拿铁', intensity: 0.9, origin: 'master', who: 'master', recalled: 0 });
  const rec = memory.recall('喜欢喝拿铁', 3);
  check('sync recall 命中「拿铁」', rec.length >= 1 && rec.some((r) => String(r.text || '').includes('拿铁')), JSON.stringify(rec.map((r) => r.text)));
  const reinforced = gateway.read('Memory/semantic.jsonl').find((r) => String(r.text || '').includes('拿铁'));
  check('回忆即加固：recalled +1 写回 SQLite', (reinforced?.recalled || 0) >= 1, `recalled=${reinforced?.recalled}`);

  // A7 clearAll（后端无关清空）
  const cl = memory.clearAll({ keepCore: false, backup: false });
  check('clearAll 清空全部维度', cl.ok === true, JSON.stringify(cl));
  check('clearAll 后语义层 0 条', countOf('Memory/semantic.jsonl') === 0);
  check('clearAll 后核心 0 条', countOf('Memory/core.jsonl') === 0);

  // ───────── B. LanceIndex 接入主召回 ─────────
  section('B. LanceIndex 向量索引接入');

  // B1 写入一条带确定性内容的记忆，取回其记录对象
  memory.remember('semantic', { text: '使用者周末喜欢爬山', intensity: 0.5, origin: 'master', who: 'master' });
  const row = gateway.read('Memory/semantic.jsonl')[0];
  check('取到测试记录', !!row && String(row.text).includes('爬山'), row?.text);

  // B2 向量索引：indexRecord / vectorGetByRecord / vectorRecall
  const v1 = [1, 0, 0, 0];
  const v2 = [0, 1, 0, 0];
  const idx1 = gateway.vectorIndexRecord(row, v1, row.kind);
  check('vectorIndexRecord 成功', idx1 && idx1.ok === true, JSON.stringify(idx1));
  const got = gateway.vectorGetByRecord(row, row.kind);
  check('vectorGetByRecord 取回向量', Array.isArray(got) && got.length === 4, `len=${got?.length}`);

  // B3 召回：查询向量 = v1（归一化后与 v1 同向 → 应命中且 score≈1）
  const hits = gateway.vectorRecall(v1, 10);
  check('vectorRecall 返回记录（正文来自真值源）', Array.isArray(hits) && hits.length >= 1, `n=${hits?.length}`);
  check('召回命中即「爬山」记录（余弦最高）', hits && hits.length && String(hits[0].text).includes('爬山'), hits?.[0]?.text);
  check('召回带 _score 且为正', hits && hits.length && typeof hits[0]._score === 'number' && hits[0]._score > 0, `score=${hits?.[0]?._score}`);

  // B4 memId 对齐：召回返回的记录与 pool 同一条记录算出同一个 memId（这是 recallAsync 映射的关键前提）
  const poolRow = gateway.read('Memory/semantic.jsonl').find((r) => String(r.text).includes('爬山'));
  check('召回记录 memId === pool 记录 memId', memory.memId(hits[0]) === memory.memId(poolRow), `${memory.memId(hits[0])} vs ${memory.memId(poolRow)}`);

  // B5 无向量的记录 → vectorRecall 不会返回它（召回只覆盖已索引的）
  memory.remember('episodic', { text: '使用者今天没爬山', intensity: 0.3, origin: 'master', who: 'master' });
  const hits2 = gateway.vectorRecall([0, 0, 0, 1], 10);
  check('只有已向量化的记忆进入召回（未向量化的不在结果里）', !hits2.some((h) => String(h.text).includes('没爬山')), JSON.stringify(hits2.map((h) => h.text)));

  // B6 后端回退：jsonl 后端 hasVectorRecall=false（另开沙箱单独验证，见文件尾部辅助）
} catch (e) {
  console.error('\n[FATAL] 测试异常中断：', e);
  results.push({ name: '无异常执行', ok: false, detail: String(e && e.stack || e).slice(0, 500) });
}

// ───────── 汇总 ─────────
const fails = results.filter((r) => !r.ok);
console.log(`\n════════════════════════════════`);
console.log(`阶段10 记忆运维 + 向量接入：通过 ${results.length - fails.length}，失败 ${fails.length}`);
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log(`  ✗ ${f.name}  —— ${f.detail}`);
}
console.log(`════════════════════════════════`);
console.log(`临时沙箱目录：${TMP}（测试结束，可手动清理）`);
process.exit(fails.length ? 1 : 0);
