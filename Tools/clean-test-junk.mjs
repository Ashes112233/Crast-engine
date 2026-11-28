// 手动跑一次「清理测试日志」。
//   node Tools/clean-test-junk.mjs                 # dry-run
//   node Tools/clean-test-junk.mjs --apply         # 真清（默认清 2 天前的测试产物）
//   node Tools/clean-test-junk.mjs --apply --days 0  # 连今天生成的测试产物也清（不删真实语音缓存）
//
// 逻辑在 engine/maintenance.mjs，服务启动后每 24 小时也会自动跑一次。
import { cleanTestArtifacts } from '../engine/maintenance.mjs';

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const di = argv.indexOf('--days');
const days = di >= 0 ? Math.max(0, Number(argv[di + 1]) || 0) : 2;

const r = cleanTestArtifacts({ days, apply });
console.log(`${apply ? '已清理' : '将清理'} ${r.removed.length} 个测试文件（>${days} 天），约 ${(r.bytes / 1024).toFixed(1)} KB`);
for (const x of r.removed.slice(0, 40)) console.log(`  - ${x.rel}`);
if (r.removed.length > 40) console.log(`  … 还有 ${r.removed.length - 40} 个`);
if (!apply) console.log('（dry-run；加 --apply 才真删；服务启动后每 24 小时自动跑一次）');
