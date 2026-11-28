// 配置审计门禁 —— 读 Logs/config-audit.json（soul.mjs 启动 60 秒后由 cfgtrace 落盘）。
//
//   node Tools/config-audit.mjs           # 人看
//   node Tools/config-audit.mjs --json    # 机器读
//   node Tools/config-audit.mjs --strict  # 有「写了没人读 / 读了不存在」就退出码 1（接 CI）
//
// 背景：2026-10-30 把「配置静默失效」变成有声失效后，日志里长期挂着 200 个 apps 清单项，
// 真正的失效项被淹掉。cfgtrace 现在把 apps.auto/apps.aliases 当数据区、把兼容回读放过。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const FILE = path.join(ROOT, 'Logs', 'config-audit.json');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const strict = argv.includes('--strict');
const strictAll = argv.includes('--strict-all');   // unused 也算失败（启动 30 分钟后再用）
const MAX_LIST = 40;

if (!fs.existsSync(FILE)) {
  console.error(`没有审计结果：${FILE}\n（服务启动 60 秒后才会生成；先启动一次 Soul 或等一分钟再跑。）`);
  process.exit(strict ? 1 : 0);
}
let a;
try { a = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {
  console.error(`读不了审计结果：${e.message}`);
  process.exit(1);
}
const unused = a.unused || [];
const unknown = a.unknown || [];
if (asJson) {
  console.log(JSON.stringify({ at: a.at, declared: a.declared, read: a.read, unused, unknown }, null, 2));
  process.exit(strict && (unknown.length || (strictAll && unused.length)) ? 1 : 0);
}
console.log(`配置审计（${a.at}）：声明 ${a.declared} 项，实际读过 ${a.read} 项`);
if (!unused.length && !unknown.length) {
  console.log('✓ 没有静默失效：所有配置项都有代码读，代码读的项都存在于 soul.json');
} else {
  if (unused.length) {
    console.log(`\n⚠ 写了没人读（改了不会有任何效果）共 ${unused.length} 项：`);
    console.log('  （启动初期，懒加载的段可能还没被读到；服务跑 30 分钟后再看更准。--strict-all 才会因此失败）');
    for (const k of unused.slice(0, MAX_LIST)) console.log(`  - ${k}`);
    if (unused.length > MAX_LIST) console.log(`  … 还有 ${unused.length - MAX_LIST} 项`);
  }
  if (unknown.length) {
    console.log(`\n⚠ 读了但 soul.json 里没有（拼错/删了/兼容回读没被识别）共 ${unknown.length} 项：`);
    for (const k of unknown.slice(0, MAX_LIST)) console.log(`  - ${k}`);
    if (unknown.length > MAX_LIST) console.log(`  … 还有 ${unknown.length - MAX_LIST} 项`);
  }
}
process.exit(strict && (unknown.length || (strictAll && unused.length)) ? 1 : 0);
