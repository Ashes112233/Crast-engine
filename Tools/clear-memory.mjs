// 清空记忆（保留生日/创造日）—— 2026-10-30 需求：
//   「这些是测试的错误记忆，除了生日其他全部清空，增加个自动清理测试日志」
//
// 安全：先整份备份到 .recycle/memory-clear-<时间>/，再清；备份不进 git、不影响运行。
// 用法：
//   node Tools/clear-memory.mjs              # 只看会清什么（dry-run）
//   node Tools/clear-memory.mjs --apply      # 真清
//   node Tools/clear-memory.mjs --apply --keep-friends   # 额外保留好友登记（people.json）
//
// 保留规则：core.jsonl 里文本含「生日 / 创造了你 / 造出来」的条目；其余全清。
// 会清：episodic/semantic/social/self/stream/workspace/shelf 等记忆、
//       session、people（默认）、search-index / 向量索引（下次重建）、memory 备份文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const MEM = path.join(ROOT, 'Memory');
const RECYCLE = path.join(ROOT, '.recycle');
const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const keepFriends = argv.includes('--keep-friends');
// 只留「她被创造出来的日子 = 她的生日」；使用者的生日/其他一切都不留（2026-10-30 需求）
const KEEP = /创造了你|造出来|你的生日是2026年10月27日|2026年10月27日是我的生日|CreationDay/i;

const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const backupDir = path.join(RECYCLE, `memory-clear-${ts}`);

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
}

function main() {
  if (!fs.existsSync(MEM)) { console.error('没有 Memory 目录'); return 1; }
  console.log(`模式：${apply ? '执行清理' : 'dry-run（加 --apply 才真清）'}`);

  const before = {};
  for (const f of listFiles(MEM)) {
    before[path.relative(MEM, f)] = f.endsWith('.jsonl') ? readLines(f).length : fs.statSync(f).size;
  }

  // 1) 备份（整份 Memory）
  if (apply) {
    fs.mkdirSync(backupDir, { recursive: true });
    for (const f of listFiles(MEM)) {
      const rel = path.relative(MEM, f);
      const dst = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(f, dst);
    }
    console.log(`备份 → ${path.relative(ROOT, backupDir)}（${listFiles(backupDir).length} 个文件）`);
  }

  // 2) core.jsonl：只留生日/创造日
  const coreFile = path.join(MEM, 'core.jsonl');
  const coreLines = readLines(coreFile);
  const keptCore = coreLines.filter((ln) => { try { return KEEP.test(JSON.parse(ln)?.text || ''); } catch { return false; } });
  console.log(`core.jsonl：${coreLines.length} 行 → 留 ${keptCore.length} 行（生日/创造日）`);

  // 3) 其它 jsonl：清空（保留文件本身）
  const dims = ['episodic.jsonl', 'semantic.jsonl', 'social.jsonl', 'emotional.jsonl', 'behavioral.jsonl',
    'motivational.jsonl', 'procedural.jsonl', 'self.jsonl', 'shelf.jsonl', 'stream.jsonl'];
  const cleared = [];
  for (const name of dims) {
    const f = path.join(MEM, name);
    if (!fs.existsSync(f)) continue;
    const n = readLines(f).length;
    if (n) { cleared.push(`${name}:${n}`); if (apply) fs.writeFileSync(f, '', 'utf8'); }
  }

  // 4) 索引/向量/状态/备份：删掉（下次启动自动重建）
  const drop = ['index.json', 'search-index.json', 'vectors.bin', 'workspace.json', 'self.json', 'session.json', 'media-state.json'];
  for (const f of listFiles(MEM)) {
    if (/\.bak-/i.test(f)) drop.push(path.relative(MEM, f));
  }
  const dropped = [];
  for (const name of new Set(drop)) {
    const f = path.join(MEM, name);
    if (!fs.existsSync(f)) continue;
    dropped.push(name);
    if (apply) fs.rmSync(f, { force: true });
  }

  // 5) people.json：默认全清；--keep-friends 只留 relation=friend 的登记
  const peopleFile = path.join(MEM, 'people.json');
  let peopleOut = null;
  if (fs.existsSync(peopleFile)) {
    if (keepFriends) {
      const p = JSON.parse(fs.readFileSync(peopleFile, 'utf8'));
      const keep = {};
      for (const [k, v] of Object.entries(p)) if (v?.relation === 'friend') keep[k] = { relation: 'friend', relationNote: v.relationNote || '好友', updatedAt: v.updatedAt };
      peopleOut = keep;
      if (apply) fs.writeFileSync(peopleFile, JSON.stringify(keep, null, 2) + '\n', 'utf8');
      console.log(`people.json：保留好友 ${Object.keys(keep).join('、') || '（无）'}`);
    } else {
      dropped.push('people.json');
      if (apply) fs.rmSync(peopleFile, { force: true });
    }
  }

  // 6) 写回 core
  if (apply) {
    fs.writeFileSync(coreFile, keptCore.map((x) => x).join('\n') + (keptCore.length ? '\n' : ''), 'utf8');
  }

  console.log(`清空 jsonl：${cleared.length ? cleared.join('、') : '（无）'}`);
  console.log(`删除索引/状态：${dropped.join('、') || '（无）'}`);
  console.log('完成。重启动 Soul 生效（启动时会自动重建空索引）。');
  if (!apply) console.log('（dry-run 没动任何文件；确认后加 --apply）');
  return 0;
}

process.exit(main());
