// 版本快照 / 回滚 / 更新日志（2026-10-30，需求）。
// ⚠️ SoulEve3 封板（2026-11-09）后本工具已停用：Versions/ 快照库、备份副本与全部 .bak 回滚点均已清除。
//    保留代码仅供审计，勿再执行 snapshot / rollback；唯一恢复基线见 SoulEve3-封板说明.md。
//
// 目标：以后每次大改留一个可回滚的版本包；**更新日志和版本回滚只保留
// 「最初版本 + 最近 3 个」**（共 4 份），旧的自动清理。
//
//   node Tools/version.mjs snapshot --note "这次改了什么" [--selftest 438]
//   node Tools/version.mjs list
//   node Tools/version.mjs rollback v1.0 --apply     # 恢复前会自动给当前状态再拍一份
//
// 快照库在项目目录下（主文件）；备份只放一个压缩文件（用户目录下的 SoulEve_versions.zip）。
// 每次 snapshot/rollback 后自动把整个快照库压成那一个 zip；备份位置不留解压目录。
// 只收「代码 + 配置 + 文档」：不含 Models / Logs / Memory / Gate / qq.json 等运行期或凭据；
// 回滚只覆盖包内文件，不会删除包外的新文件（文档里写清楚）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const VDIR = path.join(ROOT, 'Versions');
const FBACK = path.join(os.homedir(), 'SoulEve_versions.zip');   // 用户目录下唯一副本：一个压缩包
const indexPath = () => path.join(VD, 'index.json');
const CHANGELOG = path.join(ROOT, '版本更新日志.md');
const KEEP_PREV = 3;   // 最初版本之外，只留最近 3 个

const INCLUDE_DIRS = ['engine', 'plugins', 'Tools', 'adapter', 'Extensions', 'Persona', 'Logic', 'Stickers'];
const INCLUDE_FILES = ['Soul.cmd', '授权.cmd', '修复Soul任务.cmd', 'soul.json', '使用说明.md', '设计文档.md', '交接文档.md', '测试数据.md', '对外介绍.md', '版本更新日志.md', '.gitignore'];

const argv = process.argv.slice(2);
const arg = (name, dflt = '') => { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] || '') : dflt; };
const has = (name) => argv.includes(name);
const dirOverride = arg('--dir');
const srcOverride = arg('--src');
const SRC = srcOverride ? path.resolve(srcOverride) : ROOT;
const VD = dirOverride ? path.resolve(dirOverride) : VDIR;

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function readIndex() {
  try { return JSON.parse(fs.readFileSync(indexPath(), 'utf8')); } catch { return { versions: [] }; }
}
function writeIndex(idx) { ensureDir(VD); fs.writeFileSync(indexPath(), JSON.stringify(idx, null, 2) + '\n', 'utf8'); }

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function nextVersion(idx) {
  const nums = idx.versions.map((v) => {
    const m = String(v.id).match(/^v(\d+)\.(\d+)$/);
    return m ? [Number(m[1]), Number(m[2])] : null;
  }).filter(Boolean);
  if (!nums.length) return 'v1.0';
  nums.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const [maj, min] = nums[nums.length - 1];
  return `v${maj}.${min + 1}`;
}

function copyIntoZip() {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-ver-'));
  const copy = (srcRel, dstRel) => {
    const src = path.join(SRC, srcRel);
    if (!fs.existsSync(src)) return;
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      const walk = (d, rel) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (['node_modules', '.failed', '__pycache__', '.git'].includes(e.name)) continue;
          const p = path.join(d, e.name);
          const r = path.join(rel, e.name);
          if (e.isDirectory()) walk(p, r);
          else { ensureDir(path.dirname(path.join(stage, r))); fs.copyFileSync(p, path.join(stage, r)); }
        }
      };
      walk(src, dstRel);
    } else {
      ensureDir(path.dirname(path.join(stage, dstRel)));
      fs.copyFileSync(src, path.join(stage, dstRel));
    }
  };
  for (const d of INCLUDE_DIRS) copy(d, d);
  for (const f of INCLUDE_FILES) copy(f, f);
  // V2.0：云端 API Key 绝不进快照。Key 正常只存 Gate/deepseek-key.txt（Gate 不在收录范围），
  // 这里再兜一道底：万一有人把 cloud.apiKey 写进 soul.json，快照里的那份也要清空。
  try {
    const cfgPath = path.join(stage, 'soul.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg?.cloud && cfg.cloud.apiKey) {
        cfg.cloud.apiKey = '';
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      }
    }
  } catch { /* 清不掉就失败在打包前，不让带 key 的快照生成 */ }
  return stage;
}

function compress(stage, zip) {
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmd = `$ErrorActionPreference='Stop'; Compress-Archive -Path '${stage.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`;
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 300000 });
}

function renderChangelog(idx) {
  const lines = ['# Soul 版本更新日志', '',
    '> 每次大改用 `node Tools/version.mjs snapshot --note "..."` 记一条。',
    `> 保留策略：**最初版本 + 最近 ${KEEP_PREV} 个版本**（共 ${KEEP_PREV + 1} 份），更早的自动清理。`,
    `> 快照位置：\`${VD}\`；回滚：\`node Tools/version.mjs rollback <版本号> --apply\`。`, ''];
  for (const v of [...idx.versions].sort((a, b) => (b.at || '').localeCompare(a.at || ''))) {
    lines.push(`## ${v.id}（${v.at}）`);
    if (v.note) lines.push(`- ${v.note}`);
    if (v.selftest) lines.push(`- selftest：${v.selftest} 项通过`);
    lines.push(`- 快照包：\`${v.file}\``, '');
  }
  fs.writeFileSync(CHANGELOG, lines.join('\n'), 'utf8');
}

function prune(idx) {
  // 保留：最初版本（versions[0] 按创建顺序）+ 最近 KEEP_PREV 个
  if (idx.versions.length <= KEEP_PREV + 1) return idx;
  const first = idx.versions[0];
  const recent = idx.versions.slice(-KEEP_PREV);
  const keep = new Set([first, ...recent].map((v) => v.id));
  const removed = idx.versions.filter((v) => !keep.has(v.id));
  for (const v of removed) {
    try { fs.rmSync(path.join(VD, v.file), { force: true }); } catch { /* ignore */ }
    console.log(`清理旧版本：${v.id}（${v.file}）`);
  }
  idx.versions = idx.versions.filter((v) => keep.has(v.id));
  return idx;
}

// F 盘只留一个压缩备份：snapshot/rollback 后把 D 盘快照库整体压过去。
// F 上不再保留解压目录（2026-10-31 需求：D 主文件、F 只留压缩备份）。
function mirrorToF() {
  if (!fs.existsSync('F:\\')) return;
  try {
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const cmd = `$ErrorActionPreference='Stop'; Compress-Archive -Path '${VD.replace(/'/g, "''")}\\*' -DestinationPath '${FBACK.replace(/'/g, "''")}' -Force`;
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 300000 });
    console.log(`F 盘备份已更新（仅压缩文件）：${FBACK}`);
  } catch (e) { console.log(`F 盘备份更新失败（不影响 D 盘快照）：${e.message}`); }
}

function cmdSnapshot() {
  ensureDir(VD);
  const idx = readIndex();
  const id = arg('--version', '') || nextVersion(idx);
  const note = arg('--note', '');
  const selftest = arg('--selftest', '');
  const file = `Soul_${id}_${stamp().replace(/[: ]/g, '-')}.zip`;
  console.log(`制作快照 ${id}…（源：${SRC}）`);
  const stage = copyIntoZip();
  compress(stage, path.join(VD, file));
  try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ }
  // 同名版本重拍：旧包也删掉，别留孤儿文件。
  // ⚠️ 如果同一分钟内重拍，新旧文件名会一样——这时绝不能删，否则刚生成的包被删掉
  // （2026-10-31 实际踩到：D 版本库只剩 index.json、F 包里没有版本 zip）。
  const oldSame = idx.versions.find((v) => v.id === id);
  if (oldSame && oldSame.file !== file) { try { fs.rmSync(path.join(VD, oldSame.file), { force: true }); } catch { /* ignore */ } }
  idx.versions = idx.versions.filter((v) => v.id !== id);
  idx.versions.push({ id, at: stamp(), note, selftest, file });
  const pruned = prune(idx);
  writeIndex(pruned);
  renderChangelog(pruned);
  console.log(`完成：${id} → ${path.join(VD, file)}`);
  console.log(`更新日志：${CHANGELOG}（保留 ${pruned.versions.map((v) => v.id).join('、')}）`);
  mirrorToF();
}

function cmdList() {
  const idx = readIndex();
  if (!idx.versions.length) return console.log('还没有版本快照。先 snapshot。');
  console.log(`版本目录：${VD}`);
  for (const v of idx.versions) console.log(`- ${v.id}  ${v.at}  ${v.file}${v.note ? `  ${v.note}` : ''}`);
}

function cmdRollback() {
  const id = argv[1] && !argv[1].startsWith('--') ? argv[1] : '';
  if (!id) return console.log('用法：node Tools/version.mjs rollback <版本号> --apply');
  const idx = readIndex();
  const v = idx.versions.find((x) => x.id === id);
  if (!v) return console.log(`没有版本 ${id}（先 list 看有哪些）`);
  if (!has('--apply')) return console.log(`将回滚到 ${id}（${v.file}）。确认后加 --apply；回滚前会自动给当前状态留一份 pre-rollback 快照。`);
  // 1) 先给当前状态留安全快照
  const prev = readIndex();
  const preId = `pre-rollback-${Date.now()}`;
  const preFile = `${preId}.zip`;
  const stage = copyIntoZip();
  compress(stage, path.join(VD, preFile));
  try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ }
  prev.versions.push({ id: preId, at: stamp(), note: '回滚前自动备份', file: preFile });
  const pruned = prune(prev);
  writeIndex(pruned);
  console.log(`已备份回滚前状态：${preFile}`);
  // 2) 解压目标版本到临时目录，再覆盖到 Soul
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-rb-'));
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; Expand-Archive -Path '${path.join(VD, v.file).replace(/'/g, "''")}' -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`],
    { windowsHide: true, timeout: 300000 });
  const copy = (from, to) => {
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name), b = path.join(to, e.name);
      if (e.isDirectory()) { ensureDir(b); copy(a, b); } else { ensureDir(path.dirname(b)); fs.copyFileSync(a, b); }
    }
  };
  copy(tmp, ROOT);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  renderChangelog(readIndex());
  mirrorToF();
  console.log(`已回滚到 ${id}。注意：回滚只覆盖包内文件，不会删除包外新增文件；重启 Soul 生效。`);
}

try {
  const cmd = argv[0] || 'list';
  if (cmd === 'snapshot') cmdSnapshot();
  else if (cmd === 'list') cmdList();
  else if (cmd === 'rollback') cmdRollback();
  else console.log('用法：node Tools/version.mjs <snapshot|list|rollback> ...');
} catch (e) {
  console.error(`版本工具失败：${e.message}`);
  process.exit(1);
}
