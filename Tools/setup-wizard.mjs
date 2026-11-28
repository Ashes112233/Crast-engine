#!/usr/bin/env node
// setup-wizard.mjs —— 全场景端云自适应部署向导 2.0（SoulEve 产品化拼图）
//
// 目标：把「硬件体检 → 本地模型智能分流 → 云端强制引导 → 路由生成」做成一条可复跑的闭环。
//   · 纯函数（computeTier / suggestLocalModels / planRouting / validateKey / applyConfig）可被
//     Tools/test-hardware.mjs 直接单测，断言 T1~T4 × 有/无云端 全部正确。
//   · 主线（main）做真机体检 + 交互引导 + 幂等写入 + 输出《诊断书》(wizard-report.json)。
//
// 用法：
//   node Tools/setup-wizard.mjs           正常交互（会视情况写入 soul.json / Gate/deepseek-key.txt）
//   node Tools/setup-wizard.mjs --report  只体检 + 规划 + 打印诊断书，绝不改动任何配置（幂等演示用）
//   node Tools/setup-wizard.mjs --apply   非交互地按推荐直接落盘（CI / 脚本用；T1 无 Key 仍会报错退出）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOUL = path.join(ROOT, 'soul.json');
const KEY_FILE = path.join(ROOT, 'Gate', 'deepseek-key.txt');
const OLLAMA = 'http://127.0.0.1:11434';

// ---------------- 算力评级与模型推荐（纯函数，可测） ----------------

/** 各档位推荐：本地 Chat 模型（T1=空，只靠云端）、向量模型（记忆检索永远要） */
export const MODEL_PLAN = {
  T1: { chat: '', embed: 'bge-m3', label: '极低配', note: '无独显/显存<4G/内存<8G：放弃本地 Chat 模型，只拉 bge-m3 做记忆检索，思考全交给云端' },
  T2: { chat: 'qwen2.5:3b', embed: 'bge-m3', label: '低配', note: '显存 4G-6G 或 纯 CPU 16G：拉 3B 小模型做断网兜底' },
  T3: { chat: 'qwen2.5:8b', embed: 'bge-m3', label: '中配', note: '显存 6G-12G：拉 8B 模型' },
  T4: { chat: 'qwen2.5:14b', embed: 'bge-m3', label: '高配', note: '显存 >12G：拉 14B 模型' },
};

/**
 * 算力评级（纯函数）。
 * 规则（与使用者定的 T1~T4 对齐）：
 *   · 有独显且显存 ≥4G：
 *       ≤6G → T2； 6G<v≤12G → T3； >12G → T4
 *   · 无独显（vram<4，含 0）或显存<4G：
 *       内存 ≥16G → T2（纯 CPU 16G）； 否则 → T1（极低配）
 */
export function computeTier(hw) {
  const v = Number(hw?.vramGB) || 0;
  const r = Number(hw?.ramGB) || 0;
  if (v >= 4) {
    if (v <= 6) return 'T2';
    if (v <= 12) return 'T3';
    return 'T4';
  }
  return r >= 16 ? 'T2' : 'T1';
}

/** 按档位给出本地模型建议（纯函数） */
export function suggestLocalModels(tier) {
  const p = MODEL_PLAN[tier] || MODEL_PLAN.T3;
  return { chat: p.chat, embed: p.embed, label: p.label, note: p.note };
}

/**
 * 路由策略（纯函数）：本地无 Chat 模型（T1.chat=''）时，必须靠云端，否则无法启动。
 *   · 有云端 + T1 → 'cloud'（纯云端，本地仅做记忆）
 *   · 有云端 + T2/T3/T4 → 'dual'（双核协同）
 *   · 无云端 + T2/T3/T4 → 'local'（纯本地）
 *   · 无云端 + T1 → 'error'（brain.validateRouting 会致命报错，向导必须拒绝放行）
 * @returns {{mode:string, ok:boolean, reason:string}}
 */
export function planRouting({ tier, hasCloud }) {
  const cloud = !!hasCloud;
  if (tier === 'T1') {
    return cloud
      ? { mode: 'cloud', ok: true, reason: '极低配 + 云端：纯云端模式，本地仅做记忆检索' }
      : { mode: 'error', ok: false, reason: '极低配（无本地 Chat 模型）且未配置云端 Key：SoulEve 无法思考，必须先填 DeepSeek Key' };
  }
  if (cloud) return { mode: 'dual', ok: true, reason: `${tier} + 云端：双核协同（日常走云端、断网自动降级本机）` };
  return { mode: 'local', ok: true, reason: `${tier} + 无云端：纯本地模式（断网也能用，但更慢）` };
}

/** Key 格式校验（纯函数）。返回 {ok, reason} */
export function validateKey(key) {
  const k = String(key || '').trim().replace(/[\x00-\x1f\x7f]/g, '');
  if (!k) return { ok: false, reason: 'key 是空的' };
  if (/\s/.test(k)) return { ok: false, reason: 'key 里不能有空白字符（粘贴时别带换行）' };
  if (!/^sk-[A-Za-z0-9]{20,64}$/.test(k)) return { ok: false, reason: 'key 格式不对：应为 sk- 开头的一串字母数字' };
  return { ok: true, reason: 'ok' };
}

// ---------------- 真机硬件体检 ----------------

/** 查 Ollama 是否活着 + 版本（超时即视为没装） */
function probeOllama() {
  try {
    const r = execFileSync('node', ['-e',
      `fetch('${OLLAMA}/api/version',{signal:AbortSignal.timeout(2000)}).then(r=>r.json()).then(d=>console.log(d.version||'?')).catch(()=>console.log(''))`],
      { timeout: 6000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return { running: !!r, version: r || null };
  } catch { return { running: false, version: null }; }
}

/** 显卡显存（GB）。无 nvidia-smi 或非 N 卡 → 0（视为主机无独显） */
function detectVram() {
  try {
    const out = execFileSync('nvidia-smi',
      ['--query-gpu=memory.total', '--format=csv,noheader,nounits'],
      { timeout: 6000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const vals = out.split(/\r?\n/).map((s) => parseFloat(s)).filter((n) => n > 0);
    if (vals.length) return Math.round(Math.max(...vals) / 102.4) / 10; // MB→GB（保留 1 位）
  } catch { /* 没有 nvidia-smi / 非 N 卡 */ }
  return 0;
}

/** 显卡名称（用于诊断书；拿不到就标 CPU only） */
function detectGpuName() {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'],
      { timeout: 6000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (out && out !== 'N/A') return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(' + ');
  } catch { /* ignore */ }
  return 'CPU only（无独显 / 未装 nvidia-smi）';
}

/** 磁盘剩余（GB），取 ROOT 所在盘 */
function diskFreeGB() {
  try {
    const st = fs.statfsSync(ROOT);
    return Math.round((st.bavail * st.bsize) / 1073741824 * 10) / 10;
  } catch { return 0; }
}

/** 完整硬件体检 */
export async function probeHardware() {
  const cpus = os.cpus();
  const vramGB = detectVram();
  const ollama = probeOllama();
  return {
    nodeVersion: process.version,
    platform: `${os.type()} ${os.release()}`,
    cpu: { model: (cpus[0]?.model || 'unknown').trim(), cores: cpus.length },
    ramGB: Math.round(os.totalmem() / 1073741824 * 10) / 10,
    vramGB,
    gpuName: detectGpuName(),
    diskFreeGB: diskFreeGB(),
    ollama: ollama.running ? { running: true, version: ollama.version } : { running: false, version: null },
  };
}

// ---------------- 配置读写（幂等 merge，绝不破坏现有好配置） ----------------

export function loadSoul() {
  try { return JSON.parse(fs.readFileSync(SOUL, 'utf8')); } catch { return {}; }
}
function saveSoul(obj) { fs.writeFileSync(SOUL, JSON.stringify(obj, null, 2) + '\n', 'utf8'); }

export function readExistingKey() {
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; }
}
function writeKey(key) {
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, String(key).trim() + '\n', { encoding: 'utf8', mode: 0o600 });
}

/**
 * 把规划落到 soul.json（幂等 merge）：
 *   1) 只在「本地 Chat 模型为空 / 缺失」时才写入推荐模型（绝不覆盖使用者已经在用的模型，
 *      避免重复运行把 qwen3:8b 之类改掉）—— 除非 forceModel=true（--apply 明确要按推荐重配）。
 *   2) T1 时把 companion 也设为空（没有本地大脑就别让陪伴姿态去加载不存在的模型）。
 *   3) keepAlive 缺失时补默认值（companion/fast=10m，其余=0）。
 *   4) 写 _wizard 元信息，便于诊断与幂等判断。
 * 返回 {changed, diff} —— diff 是人类可读的变更清单。
 */
export function applyConfig({ tier, models, routing, cloudKey }, { apply = false, forceModel = false } = {}) {
  const diff = [];
  const soul = loadSoul();
  soul.llm = soul.llm || {};
  soul.llm.roles = soul.llm.roles || {};
  soul.llm.keepAlive = soul.llm.keepAlive || {};

  const currentChat = String(soul.llm.roles.chat || '').trim();
  if (models.chat) {
    if (!currentChat || forceModel) {
      if (soul.llm.roles.chat !== models.chat) { soul.llm.roles.chat = models.chat; diff.push(`llm.roles.chat = ${models.chat}`); }
    } else {
      diff.push(`llm.roles.chat 已是 ${currentChat}（保留，不覆盖）`);
    }
    // companion：若当前也是某个真实模型且非强制，则保留；否则与 chat 对齐
    if (forceModel || !String(soul.llm.roles.companion || '').trim()) {
      if (soul.llm.roles.companion !== models.chat) { soul.llm.roles.companion = models.chat; diff.push(`llm.roles.companion = ${models.chat}`); }
    }
  } else {
    // T1：本地无 Chat 模型
    if (forceModel || currentChat) {
      soul.llm.roles.chat = ''; diff.push('llm.roles.chat = ""（T1：无本地 Chat 模型，靠云端）');
      soul.llm.roles.companion = ''; diff.push('llm.roles.companion = ""（T1：陪伴姿态也不加载本地模型）');
    } else {
      diff.push('llm.roles.chat 已是 ""（T1，符合预期）');
    }
  }

  // keepAlive 默认补全
  for (const [role, v] of [['companion', '10m'], ['fast', '10m'], ['chat', 0], ['judge', 0], ['vision', 0]]) {
    if (soul.llm.keepAlive[role] === undefined) { soul.llm.keepAlive[role] = v; diff.push(`llm.keepAlive.${role} = ${v}（补默认）`); }
  }

  // 云端 Key
  if (cloudKey) {
    const v = validateKey(cloudKey);
    if (!v.ok) return { changed: false, diff, error: `Key 无效：${v.reason}` };
    if (readExistingKey() !== String(cloudKey).trim()) {
      if (apply) writeKey(cloudKey);
      diff.push(`Gate/deepseek-key.txt = ${String(cloudKey).trim().slice(0, 3)}***（${apply ? '已写入' : '待写入'}）`);
    } else diff.push('Gate/deepseek-key.txt 已存在且一致（不重复写）');
  }

  soul._wizard = { tier, mode: routing.mode, at: new Date().toISOString() };
  if (apply) saveSoul(soul);
  return { changed: diff.length > 0, diff, tier, mode: routing.mode };
}

/** 拉取本地模型（可选；默认不自动拉，避免向导一跑就下几 GB）。返回 {skipped} 或 {pulled} */
export async function pullModels(models, { doPull = false } = {}) {
  const want = [models.embed, models.chat].filter(Boolean);
  if (!doPull) return { skipped: true, want };
  if (!models.chat && models.embed) {
    // T1：只拉 bge-m3
    try { execFileSync('ollama', ['pull', models.embed], { timeout: 600000, windowsHide: true, stdio: 'inherit' }); return { pulled: want }; }
    catch (e) { return { pulled: [], error: e.message }; }
  }
  const res = [];
  for (const m of want) {
    try { execFileSync('ollama', ['pull', m], { timeout: 600000, windowsHide: true, stdio: 'inherit' }); res.push(m); }
    catch (e) { return { pulled: res, error: `拉取 ${m} 失败：${e.message}` }; }
  }
  return { pulled: res };
}

// ---------------- 诊断书 ----------------

export function buildReport(hw, { tier, models, routing, cloudKey }, { changed, diff } = {}) {
  return {
    generatedAt: new Date().toISOString(),
    machine: {
      node: hw.nodeVersion, os: hw.platform, cpu: `${hw.cpu.model} ×${hw.cpu.cores}`,
      ramGB: hw.ramGB, vramGB: hw.vramGB, gpu: hw.gpuName, diskFreeGB: hw.diskFreeGB,
      ollama: hw.ollama,
    },
    tier, tierLabel: models.label,
    recommended: { chat: models.chat || '(无，纯云端)', embed: models.embed },
    routing: { mode: routing.mode, ok: routing.ok, reason: routing.reason },
    cloudKey: cloudKey ? `${String(cloudKey).trim().slice(0, 3)}***（已提供）` : (routing.mode === 'cloud' ? '（必需，T1 纯云端）' : '（未提供，可跳过）'),
    planOk: routing.ok,
    applied: changed !== undefined ? { changed, diff } : null,
  };
}

// ---------------- 交互主线 ----------------

function ask(rl, q) {
  return new Promise((res) => rl.question(q, (a) => res(a)));
}

async function main() {
  const report = process.argv.includes('--report');
  const apply = process.argv.includes('--apply');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('\n============================================');
  console.log('  SoulEve 全场景端云自适应部署向导 2.0');
  console.log('============================================\n');

  const hw = await probeHardware();
  const tier = computeTier(hw);
  const models = suggestLocalModels(tier);
  const routing = planRouting({ tier, hasCloud: false }); // 先按无云端算，后面有 key 再改

  console.log('【硬件体检】');
  console.log(`  Node        : ${hw.nodeVersion}`);
  console.log(`  CPU         : ${hw.cpu.model} ×${hw.cpu.cores}`);
  console.log(`  内存        : ${hw.ramGB} GB`);
  console.log(`  显存        : ${hw.vramGB} GB（${hw.gpuName}）`);
  console.log(`  磁盘剩余    : ${hw.diskFreeGB} GB（Soul 所在盘）`);
  console.log(`  Ollama      : ${hw.ollama.running ? '运行中 v' + hw.ollama.version : '未运行 / 未安装'}`);
  console.log(`\n【算力评级】  ${tier}（${models.label}）`);
  console.log(`  ${models.note}`);
  console.log(`  本地 Chat 模型推荐：${models.chat || '（无，纯云端）'}；向量模型：${models.embed}`);

  // 云端引导
  let cloudKey = readExistingKey();
  let needForce = (tier === 'T1');
  if (cloudKey) {
    console.log(`\n【云端】已检测到本地 Key 文件（${cloudKey.slice(0, 3)}***），将启用云端。`);
  } else {
    const prompt = needForce
      ? '【云端·强制】T1 极低配无本地大模型，必须填 DeepSeek API Key（回车跳过=报错退出）：'
      : '【云端】是否提供 DeepSeek API Key？（回车跳过，留空=纯本地；T2/T3/T4 允许）：';
    const inp = (await ask(rl, prompt)).trim();
    if (inp) {
      const v = validateKey(inp);
      if (!v.ok) { console.log(`  ✗ ${v.reason}`); rl.close(); process.exit(1); }
      cloudKey = inp;
    } else if (needForce) {
      console.log('  ✗ T1 极低配且未提供 Key：无法启动（本地无大脑 + 云端未配）。向导终止。');
      rl.close(); process.exit(1);
    }
  }

  // 重算路由
  const routing2 = planRouting({ tier, hasCloud: !!cloudKey });
  console.log(`\n【路由策略】  ${routing2.mode}${routing2.ok ? '' : '（✗ ' + routing2.reason + '）'}`);
  console.log(`  ${routing2.reason}`);
  if (!routing2.ok) { rl.close(); process.exit(1); }

  // 是否拉模型
  let doPull = false;
  if (!report && apply) doPull = true;
  else if (!report) {
    const p = (await ask(rl, `  是否现在拉取本地模型（${models.chat || '仅 ' + models.embed}）？[y/N] `)).trim().toLowerCase();
    doPull = p === 'y' || p === 'yes';
  }
  if (doPull) {
    console.log('  拉取中…（可能下载数 GB，耐心等）');
    const pr = await pullModels(models, { doPull: true });
    console.log('  ', pr.pulled ? `已拉取：${pr.pulled.join(', ')}` : (pr.skipped ? '已跳过' : `拉取失败：${pr.error}`));
  } else {
    console.log(`  跳过本地模型拉取（${models.chat ? '你之后可手动 `ollama pull ' + models.chat + '`' : 'T1 仅需在云端可用后 `ollama pull ' + models.embed + '`'}）。`);
  }

  // 落盘
  const result = applyConfig({ tier, models, routing: routing2, cloudKey }, { apply: apply && !report, forceModel: apply });
  if (result.error) { console.log('  ✗ ' + result.error); rl.close(); process.exit(1); }

  const rep = buildReport(hw, { tier, models, routing: routing2, cloudKey }, { changed: result.changed, diff: result.diff });
  fs.mkdirSync(path.join(ROOT, 'Logs'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'Logs', 'wizard-report.json'), JSON.stringify(rep, null, 2) + '\n', 'utf8');

  console.log('\n【诊断书】已写入 Logs/wizard-report.json');
  console.log(`  机器等级 : ${tier}（${models.label}）`);
  console.log(`  配置模型 : Chat=${models.chat || '(无，纯云端)'} / Embed=${models.embed}`);
  console.log(`  运行模式 : ${routing2.mode}`);
  console.log(`  配置变更 : ${result.changed ? result.diff.length + ' 项' : '无（幂等，未改动）'}`);
  if (report) console.log('  （--report 模式：未改动任何配置）');
  rl.close();
}

// ESM 入口守卫：被 test-hardware.mjs 引用时不自动跑主线
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('向导异常：', e); process.exit(1); });
}
