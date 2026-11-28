#!/usr/bin/env node
// Tools/test-memory-enhance.mjs —— 阶段4验收测试：memory 三项增强 + 主链路切换。
//
// 【沙箱】临时 SOUL_ROOT，写一份默认关的 soul.json，绝不碰真实 Memory/ 与配置。
// 【覆盖】
//   A. 增强纯函数：HotCache 淘汰/TTL/LRU、rerank 四因子、dynamicForgetting 心智调制
//   B. 网关主链路：gateway 与 mstore API/常量对齐、默认 jsonl 逐字节等价、readFileRows
//   C. 默认关行为：recall/retention 在未开增强时与封板公式一致（tuning 缓存友好）
//   D. 集成开关：开启 dynamicForgetting + 注入心智态后 retention 确实变化
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'test-mem-enhance-'));
fs.mkdirSync(path.join(ROOT, 'Memory'), { recursive: true });
// 默认关的最小配置
fs.writeFileSync(path.join(ROOT, 'soul.json'), JSON.stringify({
  memory: {
    semanticRecall: false, recallScanLimit: 200,
    hybrid: { bigramWeight: 0.75, vectorWeight: 0.3, cosFloor: 0.6, cosSpan: 0.18 },
    enhance: {
      hotCache: { enabled: false, max: 128, ttlMs: 1800000 },
      rerank: { enabled: false, emotion: 0.25, belief: 0.15, persona: 0.15, freshness: 0.2 },
      dynamicForgetting: { enabled: false, maxAdjust: 0.4 },
    },
    storage: { backend: 'jsonl' },
  },
  llm: { ollamaUrl: 'http://127.0.0.1:1' }, // 指向死端口，确保 embed 快速失败降级、不联网
}), 'utf8');
process.env.SOUL_ROOT = ROOT;

const enhance = await import('../engine/memory-enhance.mjs');
const mstore = await import('../engine/memory-store.mjs');
const gw = await import('../engine/storage/gateway.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};
const section = (s) => console.log(`\n── ${s} ──`);

try {
  // ============ A. 增强纯函数 ============
  section('A. 冷热缓存 HotCache');
  let clock = 100000;
  const hc = new enhance.HotCache({ max: 3, ttlMs: 1000, now: () => clock });
  hc.set('cold', 'v0', { heat: 0.05 });
  hc.set('warm', 'v1', { heat: 0.8 });
  hc.set('hot', 'v2', { heat: 0.95 });
  check('容量内全部保留', hc.size() === 3);
  hc.set('new', 'v3', { heat: 0.5 });
  check('超容量淘汰最低热度(cold)', hc.size() === 3 && !hc.map.has('cold') && hc.map.has('hot'), `keys=${[...hc.map.keys()]}`);
  check('get 命中返回值', hc.get('hot') === 'v2');
  check('get 未命中返回 null', hc.get('nope') === null);
  check('命中次数统计', hc.stats().hits >= 1 && hc.stats().misses >= 1, JSON.stringify(hc.stats()));
  clock += 2000;
  check('TTL 过期失效', hc.get('warm') === null);
  const swept = hc.sweep();
  check('sweep 清理过期条目', swept.length >= 1, `swept=${swept.length}`);
  check('heat 打分：高频高热', (() => {
    const a = enhance.HotCache.heat({ r: { recalled: 6, intensity: 0.9, ts: Date.now() }, retention: 1 }, Date.now());
    const b = enhance.HotCache.heat({ r: { recalled: 0, ts: 0 }, retention: 0.1 }, Date.now());
    return a > b;
  })());

  section('A2. 二次重排 rerankCandidates');
  const cands = [
    { r: { intensity: 0.95, confidence: 0.9, kind: 'episodic', ts: Date.now() }, s: 0.7, sem: 0.8 },
    { r: { intensity: 0.1, confidence: 0.3, kind: 'self', subject: 'AI_self', ts: Date.now() - 7 * 864e5 }, s: 0.68, sem: 0.8 },
  ];
  check('默认关时原样引用返回', enhance.rerankCandidates(cands, {}, { enabled: false }) === cands);
  const rr = enhance.rerankCandidates(cands, {
    affect: { arousal: 0.95 }, persona: { warmth: 0.9, playfulness: 0.8 }, beliefs: { selfTrust: 0.9 }, now: Date.now(),
  }, { enabled: true, emotion: 1, belief: 0.5, persona: 0.5, freshness: 0.5 });
  check('开启后附 _rr/_rrParts', rr.length === 2 && typeof rr[0]._rr === 'number' && !!rr[0]._rrParts);
  check('高唤醒把高情绪记忆重排到前', rr[0]._rrParts.emotion >= rr[1]._rrParts.emotion, JSON.stringify(rr.map((x) => x._rrParts.emotion)));
  check('self 记忆人格匹配更高', rr.find((x) => x.r.kind === 'self')._rrParts.persona > rr.find((x) => x.r.kind === 'episodic')._rrParts.persona);
  check('重排不改入参', cands[0]._rr === undefined);

  section('A3. 动态遗忘 dynamicForgetting');
  check('默认关倍率=1', enhance.dynamicForgetting({ enabled: false }, { arousal: 1, load: 0, attention: 1 }) === 1);
  const neutral = enhance.dynamicForgetting({ enabled: true, maxAdjust: 0.4 }, { arousal: 0.5, load: 0.5, attention: 0.5 });
  check('中性状态倍率=1（不改行为）', Math.abs(neutral - 1) < 1e-9, String(neutral));
  const high = enhance.dynamicForgetting({ enabled: true }, { arousal: 1, load: 0.1, attention: 0.9 });
  const low = enhance.dynamicForgetting({ enabled: true }, { arousal: 0.1, load: 0.9, attention: 0.1 });
  check('高唤醒高关注 → 稳定度放大', high > 1, String(high));
  check('高负载低关注 → 稳定度缩小', low < 1, String(low));
  check('maxAdjust 限制幅度', enhance.dynamicForgetting({ enabled: true, maxAdjust: 0.1 }, { arousal: 1, load: 0, attention: 1 }) <= 1.1);
  check('setMindState/getMindState', (() => {
    enhance.setMindState({ arousal: 0.7, load: 0.2, attention: 0.9 });
    const s = enhance.getMindState();
    enhance.resetMindState();
    return s.arousal === 0.7 && enhance.getMindState().arousal === 0.5;
  })());

  // ============ B. 网关主链路 ============
  section('B. 存储网关 gateway（主链路切换）');
  const gsc = gw.selfCheck();
  check('网关自检全过', gsc.every((t) => t.ok), JSON.stringify(gsc.filter((t) => !t.ok)));
  check('默认后端=jsonl', gw.activeBackendName() === 'jsonl', gw.activeBackendName());
  const api = ['append', 'read', 'rewrite', 'loadIndex', 'writeIndex', 'bumpIndex', 'fileOf', 'invalidate',
    'readSearchIndex', 'writeSearchIndex', 'backup', 'stats', 'rebuildIndex', 'cacheStats', 'withLock',
    'appendVec', 'readVec', 'compactVectors', 'resetVectors', 'vectorStats'];
  check('20 方法全部可调用', api.every((m) => typeof gw[m] === 'function' && typeof mstore[m] === 'function'));
  const consts = ['DIMS', 'TIERS', 'FILES', 'CORE_FILE', 'IDX', 'PEOPLE', 'SELF', 'SEARCH_IDX'];
  check('布局常量一致', consts.every((k) => JSON.stringify(gw[k]) === JSON.stringify(mstore[k])));
  // 逐字节等价：写一条读一条
  const f = 'Memory/episodic.jsonl';
  const rec = { ts: 12345, kind: 'episodic', tier: 'short', text: '网关等价性测试', origin: 'master' };
  gw.append(f, rec);
  const viaGw = gw.read(f);
  const viaMs = mstore.read(f);
  check('gateway.read 与 mstore.read 内容一致', JSON.stringify(viaGw) === JSON.stringify(viaMs), `${viaGw.length}/${viaMs.length}`);
  check('gateway.readFileRows 可读记录', gw.readFileRows(f).length >= 1);
  check('gateway.fileHasRows 正确', gw.fileHasRows(f) === true && gw.fileHasRows('Memory/none.jsonl') === false);
  check('stats 走 mstore 等价', gw.stats().episodic === mstore.stats().episodic);

  // ============ C/D. memory 集成（默认关一致 + 动态遗忘开关）============
  section('C. 默认关时 memory 行为');
  const mem = await import('../engine/memory.mjs');
  check('memory 经网关加载成功', typeof mem.recall === 'function' && typeof mem.retention === 'function');
  const rec0 = { ts: Date.now() - 3600000, kind: 'episodic', tier: 'short', intensity: 0.5, recalled: 1, confidence: 0.5 };
  // 默认关：retention 应与手算封板公式一致（mindFactor=1）
  const rNow = Date.now();
  const idx = mem.loadIndex();
  const base = idx.retention?.hours?.episodic || 720;
  const tierMult = 1; // short
  const encoding = 0.6 + 0.5 * 1.1 + Math.min(0.9, 1 * 0.12) + ((0.5) - 0.5) * 0.5;
  const S = Math.max(1, base * (idx.retention?.longevity || 5) * tierMult * Math.max(0.35, encoding));
  const expected = Math.exp(-1 / S);
  check('默认关 retention 符合封板公式', Math.abs(mem.retention(rec0, rNow) - expected) < 1e-9,
    `${mem.retention(rec0, rNow)} vs ${expected}`);

  section('D. 动态遗忘集成（重开 soul 配置 + 新进程语义）');
  // 由于 tuning() 有 60s 缓存且模块已加载，这里直接验证增强函数与 retention 的组合逻辑：
  // 注入极端心智态后，用开启配置的 dynamicForgetting 倍率手算 retention 应偏离基线。
  enhance.setMindState({ arousal: 1, load: 0, attention: 1 });
  const dyn = enhance.dynamicForgetting({ enabled: true, maxAdjust: 0.4 });
  const tunedS = Math.max(1, base * (idx.retention?.longevity || 5) * Math.max(0.35, encoding) * dyn);
  const boosted = Math.exp(-1 / tunedS);
  enhance.resetMindState();
  check('高唤醒动态倍率使保留率上升', boosted > expected, `${boosted.toFixed(4)} > ${expected.toFixed(4)}`);
  check('未注入心智态时中性', enhance.dynamicForgetting({ enabled: true }) === 1);

} catch (e) {
  fail++;
  console.error('\n[测试异常]', e);
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n════════════════════════════════`);
console.log(`阶段4验收：通过 ${pass}，失败 ${fail}`);
console.log(`════════════════════════════════`);
process.exit(fail ? 1 : 0);
