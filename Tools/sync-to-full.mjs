#!/usr/bin/env node
// Tools/sync-to-full.mjs —— 把开源版引擎同步到完整版，并保持「完整版无授权加密」。
//
// 为什么需要这个脚本：
//   完整版基于开源版，但额外要求「部署授权/密室」整体不可用；同时还要求「API Key 落盘加密」。
//   单纯 cp 会把开源版的 license/vault 两个开放桩带回完整版，并让 soul/cli 重新 import 它们。
//   所以这里的流程是：备份 → 复制共享文件（跳过授权模块）→ 对 soul/cli/qqbot/progress
//   做定点拆解（去掉 license/vault 调用）→ 删掉授权模块 → 清理旧的授权数据 → 自检。
//
// 用法：
//   node Tools/sync-to-full.mjs                # 同步 + 备份
//   node Tools/sync-to-full.mjs --test         # 同步后额外跑完整版 test-industrial
//   node Tools/sync-to-full.mjs --root D:\SoulEve\Soul
//
// 跳过名单（永不复制到完整版）：engine/license.mjs、engine/vault.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OSS = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const wantTest = argv.includes('--test');
const rootIdx = argv.indexOf('--root');
const FULL = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : 'D:/SoulEve/Soul';
const E = (rel) => path.join(FULL, 'engine', rel);

// ---- 跳过名单：这些文件永远不复制（完整版里应当不存在） ----
const SKIP_ENGINE = new Set(['license.mjs', 'vault.mjs']);

const SHARED_ENGINE = [
  'soul.mjs', 'cli.mjs', 'brain.mjs', 'memory.mjs', 'intent.mjs', 'evolution.mjs', 'progress.mjs',
  'qqbot.mjs', 'validate.mjs', 'affect.mjs', 'obs.mjs', 'burst.mjs', 'secrets.mjs',
  'discussion.mjs', 'divergent.mjs', 'hypotheses.mjs',
];
const SHARED_STORAGE = ['sqlite.mjs', 'lancedb.mjs', 'sqlite-lancedb.mjs'];
const SHARED_TOOLS = ['recognize-bridge.mjs', 'reset-soul.mjs', 'selftest.mjs', 'test-academic.mjs', 'test-endcloud.mjs'];

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const BAK = path.join(FULL, `_backup-oss-sync-${stamp}`);

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function copy(src, dst) { ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); }
function read(f) { return fs.readFileSync(f, 'utf8'); }
function write(f, s) { fs.writeFileSync(f, s, 'utf8'); }

function cut(s, needle, repl, label) {
  const i = s.indexOf(needle);
  if (i < 0) throw new Error(`[strip] 找不到锚点: ${label || needle.slice(0, 50)}`);
  return s.slice(0, i) + (repl || '') + s.slice(i + needle.length);
}
function cutRange(s, start, end, repl, label) {
  const a = s.indexOf(start);
  if (a < 0) throw new Error(`[strip] 找不到起点: ${label || start}`);
  const b = s.indexOf(end, a);
  if (b < 0) throw new Error(`[strip] 找不到终点: ${label || end}`);
  return s.slice(0, a) + (repl || '') + s.slice(b + end.length);
}

// ---------- 1) 备份 ----------
ensureDir(BAK);
for (const sub of ['engine', 'Tools']) {
  const src = path.join(FULL, sub);
  if (fs.existsSync(src)) fs.cpSync(src, path.join(BAK, sub), { recursive: true });
}
for (const f of ['soul.schema.json', 'soul.example.json']) {
  const src = path.join(FULL, f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(BAK, f));
}
console.log(`[1/6] 备份 → ${BAK}`);

// ---------- 2) 复制共享文件（跳过授权模块） ----------
for (const f of SHARED_ENGINE) {
  if (SKIP_ENGINE.has(f)) continue;
  copy(path.join(OSS, 'engine', f), path.join(FULL, 'engine', f));
}
for (const f of SHARED_STORAGE) {
  copy(path.join(OSS, 'engine', 'storage', f), path.join(FULL, 'engine', 'storage', f));
}
for (const f of ['soul.schema.json', 'soul.example.json']) {
  copy(path.join(OSS, f), path.join(FULL, f));
}
for (const f of SHARED_TOOLS) {
  const src = path.join(OSS, 'Tools', f);
  if (fs.existsSync(src)) copy(src, path.join(FULL, 'Tools', f));
}
console.log(`[2/6] 复制共享文件 ${SHARED_ENGINE.length} 个（跳过 ${[...SKIP_ENGINE].join('、')}）`);

// ---------- 3) 拆解 soul.mjs ----------
{
  let s = read(E('soul.mjs'));
  s = cut(s, "import * as license from './license.mjs';\n", '', 'soul import license');
  s = cutRange(s, '\n        license: (() => { try { return license.status();', '})(),\n', '\n', 'soul status license');
  s = cutRange(s, '\n          if (license.enabled()) {', '          }\n', '\n', 'soul setQQAccounts');
  s = cutRange(s,
    "\n      // 部署授权状态（只读；改授权必须去高级授权的机器跑 cli.mjs license ...）\n      if (u.pathname === '/license') {",
    '      }\n', '\n', 'soul /license route');
  s = cutRange(s, '\n  // 部署授权守卫：放在一切之前', '\n  serve();', '\n  serve();', 'soul guard/vault');
  write(E('soul.mjs'), s);
}

// ---------- 4) 拆解 cli.mjs ----------
{
  let s = read(E('cli.mjs'));
  s = cut(s, "import * as license from './license.mjs';\n", '', 'cli import license');
  s = cutRange(s, '\n  // 命令行也是独立进程，先把密室解到内存', '\n  switch (cmd) {',
    '\n  // API Key 落盘加密（幂等）：CLI 也可能先于服务启动，顺手把明文 Key 换成密文。\n'
    + '  try { secrets.migrateSoul(); } catch { /* 加密失败不影响命令执行 */ }\n'
    + '  switch (cmd) {', 'cli vault boot');
  {
    const a = s.indexOf("\n    case 'license': {");
    if (a < 0) throw new Error('[strip] cli 找不到 license 命令');
    const b = s.indexOf("\n    case 'qq': {", a);
    if (b < 0) throw new Error('[strip] cli 找不到 qq 命令');
    s = s.slice(0, a) + s.slice(b);
  }
  s = cutRange(s,
    "        const lic = await import('./license.mjs');",
    '        if (self) console.log',
    '\n        const r = qb.setAccounts({ master: master || undefined, self: self || undefined });\n'
      + "        if (!r.ok) { console.log(`设置失败：${r.reason || '未知原因'}`); break; }\n"
      + "        console.log(`已设置：使用者 ${master || '（未改）'}｜小号 ${self || '（未改）'}`);\n"
      + "        console.log('  账号写在 qq.json。');\n"
      + '        if (self) console.log', 'cli set-account');
  s = cut(s, 'license <...>|vault <...>|', '', 'cli usage');
  write(E('cli.mjs'), s);
}

// ---------- 5) 拆解 qqbot.mjs / progress.mjs ----------
{
  let s = read(E('qqbot.mjs'));
  s = cut(s, "import * as license from './license.mjs';\n", '', 'qqbot import license');
  s = cut(s, '  const acc = license.qqAccounts();', "  const acc = readJSON('qq.json', null) || {};", 'qqbot cfg acc');
  s = cutRange(s, '\n  // 2026-10-31：授权开启时**禁止明文落盘**', '\n  save(patch);', '\n  save(patch);', 'qqbot setAccounts');
  write(E('qqbot.mjs'), s);
}
{
  let s = read(E('progress.mjs'));
  s = cutRange(s,
    '\n  // 核心设定（soul.json / Persona）在磁盘上是密文',
    '    return { ok: true, rel, vaulted: true };\n  }\n',
    '\n', 'progress vaulted branch');
  write(E('progress.mjs'), s);
}

// ---------- 6) 删除授权模块 + 归档旧数据 ----------
for (const f of SKIP_ENGINE) {
  const p = E(f);
  if (fs.existsSync(p)) { fs.unlinkSync(p); console.log(`  删除 engine/${f}`); }
}
const AUTH_DATA = ['Gate/license.json', 'Gate/LICENSE-LOCKED.txt', 'Gate/qq-enc.json', 'Gate/vault'];
const ARC = path.join(FULL, `_backup-auth-removed-${stamp}`);
let moved = 0;
for (const rel of AUTH_DATA) {
  const p = path.join(FULL, rel);
  if (!fs.existsSync(p)) continue;
  ensureDir(path.dirname(path.join(ARC, rel)));
  fs.renameSync(p, path.join(ARC, rel));
  moved += 1;
}
if (moved) console.log(`  旧授权数据 ${moved} 项 → ${ARC}`);

// ---------- 自检：残留 / 语法 / （可选）测试 ----------
let residual = 0;
for (const f of fs.readdirSync(path.join(FULL, 'engine')).filter((x) => x.endsWith('.mjs'))) {
  const src = read(path.join(FULL, 'engine', f));
  if (/from '\.\/(license|vault)\.mjs'|import\('\.\/(license|vault)\.mjs'\)|license\.\w+\(|vault\.(load|isProtected|status|seal|unseal|snapshot)\(/.test(src)) {
    console.log(`  [残留] engine/${f}`); residual += 1;
  }
}
let syntaxBad = 0;
for (const f of fs.readdirSync(path.join(FULL, 'engine')).filter((x) => x.endsWith('.mjs'))) {
  try { execFileSync(process.execPath, ['--check', path.join(FULL, 'engine', f)], { stdio: 'pipe' }); }
  catch { console.log(`  [语法失败] engine/${f}`); syntaxBad += 1; }
}
console.log(`[6/6] 残留=${residual} 语法失败=${syntaxBad}`);

if (wantTest) {
  console.log('  → 跑完整版 test-industrial…');
  execFileSync(process.execPath, [path.join(FULL, 'Tools', 'test-industrial.mjs')], { cwd: FULL, stdio: 'inherit' });
}
if (residual || syntaxBad) process.exit(1);
console.log('同步完成：完整版已更新，且保持无授权/密室。');
