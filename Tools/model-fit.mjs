// 模型适配检查 —— 换电脑/换大模型后跑一下，看上下文和显存配得合不合适。
//
//   node Tools/model-fit.mjs           # 人看
//   node Tools/model-fit.mjs --json    # 机器读
//   node Tools/model-fit.mjs --check   # 若「请求的 num_ctx」超过模型上限 → 退出码 1
//
// 背景：num_ctx 写死 8192 是给 8G 显存 + 8B 模型用的。换大模型后使用者在
// soul.json → llm.options.num_ctx 调大即可；这里负责告诉你「模型支持多少、你会实际用多少」。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJSON, log } from '../engine/store.mjs';
import * as models from '../engine/models.mjs';
import { detectContext, resolveNumCtx } from '../engine/modelctx.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const check = argv.includes('--check');

function requestedCtx() {
  try {
    const l = readJSON('soul.json', {}).llm || {};
    return Number(l.options?.num_ctx) || Number(l.numCtx) || 8192;
  } catch { return 8192; }
}

const roles = ['companion', 'chat', 'fast', 'judge', 'vision'];
const req = requestedCtx();
const rows = [];
for (const role of roles) {
  let sel = null;
  try { sel = models.select(role); } catch { /* ignore */ }
  const model = sel?.model || '';
  if (!model) { rows.push({ role, model: '（未选）', detected: null, requested: req, effective: req }); continue; }
  const detected = await detectContext(model).catch(() => null);
  rows.push({ role, model, detected, requested: req, effective: resolveNumCtx(req, detected) });
}

if (asJson) {
  console.log(JSON.stringify({ requested: req, rows }, null, 2));
} else {
  console.log(`模型上下文适配（请求 num_ctx = ${req}）`);
  console.log('角色        模型                    模型上限     实际使用');
  for (const r of rows) {
    console.log(`${String(r.role).padEnd(10)} ${String(r.model).padEnd(24)} ${String(r.detected ?? '未知').padEnd(8)} ${r.effective}`);
  }
  console.log('\n提示：换大模型后把 soul.json → llm.options.num_ctx 调大即可（会自动 clamp 到模型上限）；');
  console.log('      显存不够就先把 num_ctx 降下来，或者把其它模型 keep_alive 改成 0（用完即走）。');
  const tooBig = rows.filter((r) => r.detected && r.requested > r.detected);
  if (tooBig.length) console.log(`\n⚠ 有 ${tooBig.length} 个角色的请求值超过模型上限，会被自动 clamp（上面「实际使用」列）。`);
}
if (check) {
  const bad = rows.filter((r) => r.detected && r.requested > r.detected);
  if (bad.length) process.exit(1);
}
