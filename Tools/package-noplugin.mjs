// 打包「无插件版」SoulEve_noplugin（2026-10-30 需求；2026-10-31 改为只出压缩包）。
//
// 什么是「无插件版」：不含 plugins/（视觉/听觉/发声/外壳等感官插件）和 Extensions/（她自己造的工具）。
// 核心对话、记忆、情绪、QQ 收发、桌宠、维护/评测都保留；语音/看图/听声音会不可用（没有对应插件）。
// 为了能独立在这台机器上跑：不含 Gate/ 授权文件，但 **授权保持 enforce**（副本必须授权）；
// 不含 Models/（9.7GB，且基本都是插件资产；核心只靠 Ollama）、Logs/、.git/、.recycle/。
// qq.json 会带上（否则 QQ 登不上）；这个包只在本机测试用，别发给别人。
//
// 只输出一个 zip（只留压缩文件，不留解压目录）：
//   node Tools/package-noplugin.mjs [--out <输出路径>\SoulEve_noplugin.zip]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', '<NOPLUGIN_PACKAGE>'));
const STAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-noplugin-'));
const PKG_SOUL = path.join(STAGE, 'Soul');

const SKIP_DIRS = new Set(['plugins', 'Extensions', 'Models', 'Logs', '.git', '.recycle', '.workbuddy',
  'node_modules', '__pycache__', '.failed', 'Gate', 'backup-auto-2026-10-30', '测试数据', 'Versions']);
const SKIP_FILES = new Set(['search-index.json', 'vectors.bin', 'journal.jsonl', 'mode.json', 'audit.jsonl',
  '.qq-last-connected', 'soul.json.bak', 'log.txt']);

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name);
    const b = path.join(dst, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      copyTree(a, b);
    } else {
      if (SKIP_FILES.has(e.name) || e.name.endsWith('.tmp')) continue;
      fs.mkdirSync(path.dirname(b), { recursive: true });
      fs.copyFileSync(a, b);
    }
  }
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }

// 服务在跑时「密室」可能正在把 soul.json 换写成 _vaulted 占位符；打包前必须拿到明文，
// 否则会把一个只有 "_vaulted": true 的假配置打进包里（2026-10-31 实际踩到过）。
function readStableSoulJson() {
  for (let i = 0; i < 50; i++) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
      if (!c || c._vaulted) throw new Error('vaulted');
      return c;
    } catch { /* retry */ }
    const until = Date.now() + 100;
    while (Date.now() < until) { /* busy wait 100ms */ }
  }
  throw new Error('soul.json 读不到明文（可能正被密室写入）；稍后重试，或先停 Soul 再打包');
}

function main() {
  console.log(`打包无插件版 → ${OUT}`);
  const srcCfg = readStableSoulJson();
  copyTree(ROOT, PKG_SOUL);
  // plugins/ 只留加载器 index.mjs / README，以及一个**只含 detectLang 的最小 stub**
  // （soul.mjs 静态 import 了 ../plugins/speech.mjs 的 detectLang；没有它引擎都加载不了）。
  // 真插件模块（speech/vision/hearing/shell/petMood）一个都不放。
  const pdir = path.join(PKG_SOUL, 'plugins');
  fs.mkdirSync(pdir, { recursive: true });
  for (const f of ['index.mjs', 'README.md']) {
    const src = path.join(ROOT, 'plugins', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(pdir, f));
  }
  const speechSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'speech.mjs'), 'utf8');
  const dm = speechSrc.match(/export function detectLang\(text\) \{[\s\S]*?\n\}/);
  fs.writeFileSync(path.join(pdir, 'speech.mjs'), [
    '// 无插件版的最小 stub：只提供 engine/soul.mjs 静态依赖的 detectLang。',
    '// 没有 manifest / isAvailable / run，插件加载器会跳过它（启动日志可能出现一条「没有 manifest.id，已跳过」，正常）。',
    dm ? dm[0] : "export function detectLang(text) { return /[A-Za-z]/.test(String(text || '')) ? 'en' : 'zh'; }",
    '',
  ].join('\n'), 'utf8');
  fs.mkdirSync(path.join(PKG_SOUL, 'Extensions'), { recursive: true });
  fs.mkdirSync(path.join(PKG_SOUL, 'Logs'), { recursive: true });
  // 授权保持开启（2026-10-31 需求）：备份/副本必须「没解锁 → 跑一遍授权」。
  // 不含 Gate/license.json，所以换机/新副本第一次启动会被要求授权；跟正式备份一致。
  const soulJsonPath = path.join(PKG_SOUL, 'soul.json');
  const cfg = { ...srcCfg };
  cfg.license = { ...(cfg.license || {}), enabled: true, mode: 'enforce' };
  cfg.maintenance = { ...(cfg.maintenance || {}), enabled: true };
  // V2.0：Key 绝不进包（正常只存在 Gate/deepseek-key.txt，Gate 已被排除；这里再兜底清空）。
  cfg.cloud = { ...(cfg.cloud || {}), apiKey: '' };
  fs.writeFileSync(soulJsonPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  const voicePath = path.join(PKG_SOUL, 'voice.json');
  fs.writeFileSync(voicePath, JSON.stringify({ on: false, at: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  // README
  fs.writeFileSync(path.join(STAGE, 'README_noplugin.txt'), [
    'SoulEve_noplugin —— 无插件版（2026-10-30 v1.0）',
    '',
    '是什么：把 SoulEve/Soul 里的 plugins/（视觉/听觉/发声/外壳等感官插件）和 Extensions/（她自造的工具）拿掉，',
    '        只保留核心：聊天、记忆、情绪、人格、QQ 收发、桌宠、自动维护/评测。',
    '',
    '和正式版的区别：',
    '  · 没有语音（F5/RVC/SAPI 这些在 speech 插件里）——只回文字；',
    '  · 没有看图/看屏/听声音/读音频（vision/hearing 插件）；',
    '  · 没有 shell 插件的「断网兜底对话」；QQ 断网时只靠桌宠气泡（若桌宠在跑）。',
    '  · 没有 Models/（9.7GB，都是插件资源），也没有 Gate/ 授权文件；',
    '    **授权保持开启（enforce）**：换机/新副本第一次启动会被要求授权。',
    '    先双击 Soul 目录里的「授权.cmd」，输入授权码；没授权会锁死。',
    '  · 带着本机的 qq.json（能登 QQ）；**这个包只在本机测试用，别发给别人**。',
    '',
    '怎么跑（把 <NOPLUGIN_PACKAGE> 解压到任意地方）：',
    '  1. 先停正式版：<PROJECT_ROOT>\\Soul.cmd stop',
    '  2. 解压后进 Soul 目录，双击 Soul.cmd start；',
    '  3. 测试完先 stop 无插件版，再回正式版启动。',
    '  注意：两个版本不能同时开（都会占 3099 和 QQ 小号）。',
    '',
    '恢复：SoulEve3 封板后唯一基线是 <BACKUP_ARCHIVE>（+ 保留作保险的 <BACKUP_ARCHIVE_LEGACY>）；',
    '      版本快照与回滚点已清除，勿再使用 version.mjs snapshot / rollback。',
  ].join('\r\n'), 'utf8');
  // 只输出压缩包，不留解压目录（F 盘只留压缩文件）
  const zip = OUT;
  rmrf(zip);
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; Compress-Archive -Path '${STAGE.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`],
    { windowsHide: true, timeout: 300000 });
  // 汇总（先统计，再删临时目录）
  const count = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(d, e.name)) : 1), 0);
  const sizeMB = (d) => {
    let s = 0;
    const walk = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const p = path.join(x, e.name); if (e.isDirectory()) walk(p); else s += fs.statSync(p).size; } };
    walk(d); return s / 1048576;
  };
  const nFiles = count(PKG_SOUL);
  const nMB = sizeMB(PKG_SOUL);
  const nPlugins = fs.readdirSync(path.join(PKG_SOUL, 'plugins')).length;
  const nExt = fs.readdirSync(path.join(PKG_SOUL, 'Extensions')).length;
  rmrf(STAGE);
  console.log(`完成：${zip}（${nFiles} 个文件，约 ${nMB.toFixed(1)}MB）`);
  console.log(`压缩包：${zip}（${(fs.statSync(zip).size / 1048576).toFixed(1)}MB）`);
  console.log(`插件目录（应为空）：plugins=${nPlugins} 个，Extensions=${nExt} 个`);
  console.log(`license.mode=${cfg.license.mode}，voice.on=false`);
}
main();
