// 延迟报表 —— 从 Logs/soul.log 里抽「生成耗时 / QQ 回复耗时 / 情绪理解耗时 / 事件循环卡顿」，
// 算 P50/P90/P95，给改性能前后做基线对比。纯只读，不改任何东西。
//
//   node Tools/latency-report.mjs            # 全部历史
//   node Tools/latency-report.mjs --days 1   # 最近 1 天
//   node Tools/latency-report.mjs --json     # 机器可读（接看板/门禁）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const LOG = path.join(ROOT, 'Logs', 'soul.log');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const daysIdx = argv.indexOf('--days');
const days = daysIdx >= 0 ? Number(argv[daysIdx + 1]) : 0;

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function stats(vals) {
  if (!vals.length) return { n: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    p50: +pct(s, 50).toFixed(2),
    p90: +pct(s, 90).toFixed(2),
    p95: +pct(s, 95).toFixed(2),
    max: +s[s.length - 1].toFixed(2),
    avg: +(sum / s.length).toFixed(2),
  };
}

function main() {
  if (!fs.existsSync(LOG)) {
    console.error(`没有日志：${LOG}`);
    return 1;
  }
  const cutoff = days ? Date.now() - days * 86400_000 : 0;
  const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/);
  const buckets = { gen: [], reply: [], affect: [], lag: [] };
  const genRoute = {};
  for (const ln of lines) {
    if (!ln) continue;
    const tm = ln.match(/^(20\d\d-\d\d-\d\dT[\d:.]+Z)/);
    if (tm && cutoff) {
      const t = Date.parse(tm[1]);
      if (Number.isFinite(t) && t < cutoff) continue;
    }
    let m;
    if ((m = ln.match(/\[soul\] 生成 ([\d.]+)s（(\S+) 路，([^）]+)）/))) {
      buckets.gen.push(Number(m[1]));
      const route = `${m[2]}/${m[3]}`;
      genRoute[route] = (genRoute[route] || 0) + 1;
    } else if ((m = ln.match(/\[qqbot\] 回复 [^（]*（([\d.]+)s）/))) {
      buckets.reply.push(Number(m[1]));
    } else if ((m = ln.match(/\[affect\] 理解耗时 ([\d.]+)s/))) {
      buckets.affect.push(Number(m[1]));
    } else if ((m = ln.match(/事件循环卡顿 (\d+)ms/))) {
      buckets.lag.push(Number(m[1]));
    }
  }

  const out = {
    log: LOG,
    window: days ? `最近 ${days} 天` : '全部',
    generation: stats(buckets.gen),
    qqReply: stats(buckets.reply),
    affect: stats(buckets.affect),
    eventLoopLag: stats(buckets.lag),
    generationRoutes: genRoute,
  };

  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  const fmt = (s) => (s.n ? `n=${s.n}  min=${s.min}s  P50=${s.p50}s  P90=${s.p90}s  P95=${s.p95}s  max=${s.max}s  avg=${s.avg}s` : '（没有样本）');
  console.log(`Soul 延迟报表（${out.window}，来源 ${LOG}）`);
  console.log('生成（LLM 单次）  ', fmt(out.generation));
  console.log('QQ 回复（端到端）  ', fmt(out.qqReply));
  console.log('情绪理解（affect） ', fmt(out.affect));
  console.log('事件循环卡顿(>800ms)', fmt(out.eventLoopLag));
  const routes = Object.entries(genRoute).sort((a, b) => b[1] - a[1]);
  if (routes.length) console.log('生成路由分布：', routes.map(([r, n]) => `${r}×${n}`).join('，'));
  return 0;
}

process.exit(main());
