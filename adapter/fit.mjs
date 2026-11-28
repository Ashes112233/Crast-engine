// Fit —— 本机硬件探测 + 本地 AI 适配（「编译」出一套适合这台电脑的推理参数）。
//
// 它做三件事：
//   1) 看清楚这台电脑：CPU 核心、内存、显卡与显存、磁盘、系统版本
//   2) 据此算出一套 Ollama / Soul 的推理参数（模型档位、上下文长度、GPU 层数、线程数…）
//   3) 真跑一遍测速（bench），用实测 token/s 验证推荐是否合理，然后写入配置
//
// 用法：
//   node Soul 根目录\adapter\fit.mjs              # 只体检，出报告
//   node Soul 根目录\adapter\fit.mjs --apply      # 体检 + 把参数写进 soul.json 与 adapter/profile.json
//   node Soul 根目录\adapter\fit.mjs --bench      # 附带实测每个已装模型的速度
//   node Soul 根目录\adapter\fit.mjs --setx       # 顺手把 Ollama 环境变量写进用户环境（可选）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { ROOT, readJSON, writeJSON, log } from '../engine/store.mjs';

const PROFILE = 'adapter/profile.json';
const ENV_FILE = 'adapter/ollama-env.txt';
const ENV_CMD = 'adapter/设置Ollama环境变量.cmd';
const OLLAMA = 'http://127.0.0.1:11434';

const pRun = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, maxBuffer: 1024 * 1024 * 8, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') }));
});

// ---------------- 1. 硬件探测 ----------------

const PS_SCRIPT = `
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='SilentlyContinue'
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed
$cs  = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1 TotalPhysicalMemory,Manufacturer,Model
$os  = Get-CimInstance Win32_OperatingSystem | Select-Object -First 1 Caption,Version,TotalVisibleMemorySize,FreePhysicalMemory
$gpus= @(Get-CimInstance Win32_VideoController | ForEach-Object { @{ name=$_.Name; ram=[double]$_.AdapterRAM; driver=$_.DriverVersion } })
$disks=@(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { @{ drive=$_.DeviceID; size=[double]$_.Size; free=[double]$_.FreeSpace } })
$mem = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { @{ cap=[double]$_.Capacity; speed=$_.ConfiguredClockSpeed } })
$o = @{ cpu=@{ name=$cpu.Name; cores=$cpu.NumberOfCores; threads=$cpu.NumberOfLogicalProcessors; mhz=$cpu.MaxClockSpeed };
        ramBytes=[double]$cs.TotalPhysicalMemory; memSticks=$mem;
        os=@{ caption=$os.Caption; version=$os.Version; freeBytes=[double]($os.FreePhysicalMemory*1024) };
        gpus=$gpus; disks=$disks; pc=@{ vendor=$cs.Manufacturer; model=$cs.Model } }
Write-Output "###JSON###"
Write-Output ($o | ConvertTo-Json -Depth 6 -Compress)
`;

async function nvidiaSmi() {
  const r = await pRun('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'], { timeout: 20000 });
  if (!r.ok) return null;
  const line = r.out.split('\n').map((s) => s.trim()).filter(Boolean)[0];
  if (!line) return null;
  const [name, memMB, driver] = line.split(',').map((s) => s.trim());
  return { name, vramMB: Number(memMB) || 0, driver };
}

export async function detect() {
  const r = await pRun('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], { timeout: 60000 });
  const txt = r.out || r.err || '';
  const i = txt.indexOf('###JSON###');
  if (i < 0) throw new Error('硬件探测失败（没拿到 PowerShell 输出）');
  let j;
  try {
    j = JSON.parse(txt.slice(i + 10).trim().split('\n').filter((s) => s.trim())[0]);
  } catch (e) {
    throw new Error('硬件探测结果解析失败：' + txt.slice(i, i + 200));
  }
  const nv = await nvidiaSmi();
  const GB = (b) => Math.round((Number(b) || 0) / 1073741824 * 10) / 10;
  let vramGB = 0;
  if (nv) vramGB = Math.round(nv.vramMB / 1024 * 10) / 10;
  else {
    // 没有 nvidia-smi：用 WMI 报的显存（常常不准，取最大值）
    for (const g of j.gpus || []) {
      const v = GB(g.ram);
      if (v > 0.5 && v < 64) vramGB = Math.max(vramGB, v);
    }
  }
  const gpuNames = (j.gpus || []).map((g) => String(g.name || '').trim()).filter(Boolean);
  return {
    at: new Date().toISOString(),
    pc: { vendor: j.pc?.vendor || '', model: j.pc?.model || '' },
    cpu: {
      name: String(j.cpu?.name || '').trim(),
      cores: Number(j.cpu?.cores) || 0,
      threads: Number(j.cpu?.threads) || 0,
      ghz: Number(j.cpu?.mhz) ? Math.round(Number(j.cpu.mhz) / 100) / 10 : 0,
    },
    ramGB: GB(j.ramBytes),
    ramFreeGB: GB(j.os?.freeBytes),
    ramSticks: (j.memSticks || []).map((m) => GB(m.cap)).filter(Boolean),
    gpu: { names: gpuNames, vramGB, nvidia: nv || null },
    disk: (j.disks || []).map((d) => ({ drive: d.drive, totalGB: GB(d.size), freeGB: GB(d.free) })),
    os: { caption: String(j.os?.caption || '').trim(), version: String(j.os?.version || '').trim() },
  };
}

// ---------------- 2. 适配推算 ----------------

/**
 * 把硬件翻译成一套推理参数。
 * 经验值（针对 8G 显存 + 16G 内存这类主流轻薄本/游戏本调过）：
 *   - 显存决定「模型能不能整个躺进显卡」，决定 num_gpu 层数
 *   - 内存决定「能开多大的上下文」，决定 num_ctx
 *   - 核心数决定 CPU 推理的线程数（超过物理核反而变慢）
 */
export function plan(hw) {
  const ram = hw.ramGB || 8;
  const vram = hw.gpu?.vramGB || 0;
  const cores = hw.cpu?.cores || 4;
  const threads = hw.cpu?.threads || cores * 2;
  const notes = [];

  // --- 模型档位 ---
  let tier, models, ctx, gpuLayers;
  if (vram >= 16 && ram >= 32) {
    tier = '高（大显存）';
    models = { chat: ['qwen3:14b', 'qwen3:8b'], reason: ['deepseek-r1:14b', 'deepseek-r1:8b'], vision: ['qwen3-vl:8b', 'qwen3-vl:4b'], avoid: ['70b', '32b'] };
    ctx = 8192; gpuLayers = -1;
    notes.push('显存和内存都很宽裕，14B 也能常驻；想更稳就继续用 8B。');
  } else if (vram >= 8) {
    tier = '中高（8G 显存）';
    models = { chat: ['qwen3:8b'], reason: ['deepseek-r1:8b'], vision: ['qwen3-vl:4b'], avoid: ['70b', '32b', '14b（会很卡）'] };
    ctx = 8192; gpuLayers = -1;
    notes.push('8G 显存刚好装下 8B 的 Q4 量化，全部层上显卡，速度最快。');
  } else if (vram >= 6) {
    tier = '中（6G 显存）';
    models = { chat: ['qwen3:8b'], reason: ['deepseek-r1:8b'], vision: ['qwen3-vl:4b'], avoid: ['70b', '32b'] };
    ctx = 6144; gpuLayers = -1;
    notes.push('8B 能放进显存但余量不多，上下文别开太大（6k 够用）。');
  } else if (vram >= 4) {
    tier = '中低（4G 显存）';
    models = { chat: ['qwen3:8b', 'qwen3:4b'], reason: ['deepseek-r1:8b'], vision: ['qwen3-vl:4b'], avoid: ['70b', '32b', '14b'] };
    ctx = 4096; gpuLayers = 28;
    notes.push('8B 只能部分上显卡（约 28 层），剩下的走 CPU；嫌慢就换 qwen3:4b 全上显卡。');
  } else if (ram >= 16) {
    tier = '纯 CPU（没有独显，内存够）';
    models = { chat: ['qwen3:8b', 'qwen3:4b'], reason: ['deepseek-r1:8b'], vision: ['qwen3-vl:4b'], avoid: ['70b', '32b', '14b'] };
    ctx = 4096; gpuLayers = 0;
    notes.push('没有可用独显，全靠 CPU + 内存。8B 的 Q4 大约占用 6GB 内存，能跑但会比显卡慢一截。');
  } else {
    tier = '入门（内存偏小）';
    models = { chat: ['qwen3:4b', 'qwen3:1.7b'], reason: ['deepseek-r1:1.5b'], vision: ['qwen3-vl:2b'], avoid: ['8b（内存会吃紧）', '14b', '70b'] };
    ctx = 2048; gpuLayers = 0;
    notes.push(`内存只有 ${ram}GB，建议用 4B 或更小的模型，8B 会频繁换页反而更慢。`);
  }
  if (ram < 12 && ctx > 4096) { ctx = 2048; notes.push('内存偏小，上下文压到 2k。'); }
  if (ram >= 32 && ctx < 8192) ctx = 8192;

  // 线程数：物理核够用就不开超线程（超线程对 llama 推理收益很小，还会抢资源）
  const numThread = Math.max(2, Math.min(cores || 4, 8));
  const parallel = vram >= 8 ? 2 : 1;

  // 磁盘：模型仓库要留地方
  const sys = (hw.disk || []).find((d) => /C:/i.test(d.drive || '')) || hw.disk?.[0];
  if (sys && sys.freeGB < 20) notes.push(`系统盘 ${sys.drive} 只剩 ${sys.freeGB}GB，装模型前先腾出至少 10GB。`);

  return {
    tier,
    models,
    ollama: {
      num_ctx: ctx,
      num_gpu: gpuLayers,
      num_thread: numThread,
      num_predict: vram >= 6 ? 700 : 512,
      keep_alive: '10m',                 // 用完 10 分钟卸载，把显存/内存让给别的程序
      OLLAMA_MAX_LOADED_MODELS: vram >= 8 ? 2 : 1,
      OLLAMA_NUM_PARALLEL: parallel,
      OLLAMA_FLASH_ATTENTION: 1,
      OLLAMA_KEEP_ALIVE: '10m',
    },
    soul: {
      maxTokens: vram >= 6 ? 900 : 600,
      numCtx: Math.min(ctx, 8192),
      visionMaxSide: 1024,
    },
    notes: [
      `CPU ${hw.cpu?.name || '?'}（${cores} 核 ${threads} 线程）｜内存 ${ram}GB｜`
        + (vram ? `显卡 ${hw.gpu?.names?.[0] || ''} ${vram}GB` : '无独显（纯 CPU）'),
      ...notes,
    ],
  };
}

// ---------------- 3. 实测 ----------------

async function ollamaTags() {
  try {
    const r = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.models || []).map((m) => ({ name: m.name, sizeGB: Math.round((m.size || 0) / 1073741824 * 10) / 10 }));
  } catch { return []; }
}

/** 跑一个小提示，量一下真实速度（token/s）与首字延迟 */
export async function benchModel(name, { prompt = '用一句话介绍一下你自己。', numPredict = 120, numCtx = 2048, numGpu = -1 } = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: name, stream: false,
        options: { num_predict: numPredict, num_ctx: numCtx, num_gpu: numGpu, temperature: 0.2 },
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) return { name, ok: false, error: `HTTP ${res.status}` };
    const d = await res.json();
    const evalCount = d.eval_count || 0;
    const evalDur = (d.eval_duration || 0) / 1e9;
    const promptDur = (d.prompt_eval_duration || 0) / 1e9;
    return {
      name, ok: true,
      tps: evalDur > 0 ? Math.round(evalCount / evalDur * 10) / 10 : 0,
      firstTokenSec: Math.round(promptDur * 100) / 100,
      totalSec: Math.round((Date.now() - t0) / 100) / 10,
      tokens: evalCount,
    };
  } catch (e) {
    return { name, ok: false, error: String(e.message).slice(0, 120) };
  }
}

export async function bench({ limit = 6 } = {}) {
  const list = await ollamaTags();
  const out = [];
  for (const m of list.slice(0, limit)) out.push(await benchModel(m.name));
  return out;
}

// ---------------- 4. 落地 ----------------

/** 把推荐参数写进 Soul 配置与 profile */
export function apply(hw, pl, { setx = false } = {}) {
  const s = readJSON('soul.json', {});
  s.llm = s.llm || {};
  s.llm.numCtx = pl.soul.numCtx;
  s.llm.maxTokens = pl.soul.maxTokens;
  s.llm.options = {
    num_ctx: pl.ollama.num_ctx,
    num_gpu: pl.ollama.num_gpu,
    num_thread: pl.ollama.num_thread,
    num_predict: pl.ollama.num_predict,
    keep_alive: pl.ollama.keep_alive,
  };
  s.hardware = { detectedAt: hw.at, tier: pl.tier, cpu: hw.cpu, ramGB: hw.ramGB, gpu: hw.gpu, ollama: pl.ollama };
  writeJSON('soul.json', s);

  writeJSON(PROFILE, { detectedAt: hw.at, hardware: hw, plan: pl });

  const envLines = [
    ':: 由 Soul 根目录\\adapter\\fit.mjs 生成 —— 双击本文件即可把这些写进用户环境变量',
    ':: 改完需要重启 Ollama（任务管理器里结束 ollama.exe，再启动一次）才生效',
    ...Object.entries({
      OLLAMA_MAX_LOADED_MODELS: pl.ollama.OLLAMA_MAX_LOADED_MODELS,
      OLLAMA_NUM_PARALLEL: pl.ollama.OLLAMA_NUM_PARALLEL,
      OLLAMA_FLASH_ATTENTION: pl.ollama.OLLAMA_FLASH_ATTENTION,
      OLLAMA_KEEP_ALIVE: pl.ollama.OLLAMA_KEEP_ALIVE,
      OLLAMA_NUM_THREAD: pl.ollama.num_thread,
    }).map(([k, v]) => `setx ${k} "${v}"`),
  ];
  fs.writeFileSync(path.join(ROOT, ENV_FILE), envLines.join('\r\n') + '\r\n', 'utf8');
  fs.writeFileSync(path.join(ROOT, ENV_CMD), '@echo off\r\nchcp 65001 >nul\r\n' + envLines.join('\r\n') + '\r\necho 已写入环境变量，重启 Ollama 后生效。\r\npause\r\n', 'utf8');

  if (setx) {
    for (const [k, v] of Object.entries({
      OLLAMA_MAX_LOADED_MODELS: pl.ollama.OLLAMA_MAX_LOADED_MODELS,
      OLLAMA_NUM_PARALLEL: pl.ollama.OLLAMA_NUM_PARALLEL,
      OLLAMA_FLASH_ATTENTION: pl.ollama.OLLAMA_FLASH_ATTENTION,
      OLLAMA_KEEP_ALIVE: pl.ollama.OLLAMA_KEEP_ALIVE,
    })) pRun('setx', [k, String(v)]);
  }
  log('adapter', `已按本机配置写入 soul.json（档位：${pl.tier}）`);
  return { soulPath: 'soul.json', profile: PROFILE, envCmd: ENV_CMD, setx };
}

/** 一份给人看的报告 */
export function report(hw, pl, benchRows = []) {
  const L = [];
  L.push('══════ 本机体检 ══════');
  L.push(`电脑   ：${hw.pc?.vendor || ''} ${hw.pc?.model || ''}`.trim());
  L.push(`CPU    ：${hw.cpu?.name}（${hw.cpu?.cores}核 ${hw.cpu?.threads}线程${hw.cpu?.ghz ? ' @' + hw.cpu.ghz + 'GHz' : ''}）`);
  L.push(`内存   ：${hw.ramGB} GB（可用 ${hw.ramFreeGB} GB）${hw.ramSticks?.length ? '　条数：' + hw.ramSticks.join('+') + 'GB' : ''}`);
  L.push(`显卡   ：${hw.gpu?.names?.join(' / ') || '无'}${hw.gpu?.vramGB ? `（显存 ${hw.gpu.vramGB}GB）` : ''}`);
  L.push(`磁盘   ：${(hw.disk || []).map((d) => `${d.drive} 剩 ${d.freeGB}/${d.totalGB}GB`).join('　')}`);
  L.push(`系统   ：${hw.os?.caption} ${hw.os?.version}`);
  L.push('');
  L.push('══════ 适配结果 ══════');
  L.push(`档位   ：${pl.tier}`);
  L.push(`对话模型：${pl.models.chat.join(' / ')}`);
  L.push(`推理模型：${pl.models.reason.join(' / ')}（探索性思考用）`);
  L.push(`视觉模型：${pl.models.vision.join(' / ')}`);
  L.push(`别碰   ：${pl.models.avoid.join(' / ')}`);
  L.push('');
  L.push('Ollama 参数：');
  L.push(`  num_ctx=${pl.ollama.num_ctx}　num_gpu=${pl.ollama.num_gpu}（${pl.ollama.num_gpu === -1 ? '全部层上显卡' : pl.ollama.num_gpu === 0 ? '纯 CPU' : pl.ollama.num_gpu + ' 层上显卡'}）`);
  L.push(`  num_thread=${pl.ollama.num_thread}　num_predict=${pl.ollama.num_predict}　keep_alive=${pl.ollama.keep_alive}`);
  L.push(`  OLLAMA_MAX_LOADED_MODELS=${pl.ollama.OLLAMA_MAX_LOADED_MODELS}　OLLAMA_NUM_PARALLEL=${pl.ollama.OLLAMA_NUM_PARALLEL}　OLLAMA_FLASH_ATTENTION=1`);
  L.push('');
  for (const n of pl.notes) L.push('· ' + n);
  if (benchRows.length) {
    L.push('');
    L.push('══════ 实测速度 ══════');
    for (const b of benchRows) {
      L.push(b.ok ? `  ${b.name}　${b.tps} tok/s　首字 ${b.firstTokenSec}s　共 ${b.totalSec}s`
        : `  ${b.name}　失败：${b.error}`);
    }
    const best = benchRows.filter((b) => b.ok).sort((a, b) => b.tps - a.tps)[0];
    if (best) L.push(`  → 最快的是 ${best.name}（${best.tps} tok/s）`);
  }
  return L.join('\n');
}

// ---------------- CLI ----------------
export async function main(argv = []) {
  const doApply = argv.includes('--apply');
  const doBench = argv.includes('--bench');
  const doSetx = argv.includes('--setx');
  const hw = await detect();
  const pl = plan(hw);
  const rows = doBench ? await bench() : [];
  if (doBench && rows.length) pl.bench = rows;
  console.log(report(hw, pl, rows));
  writeJSON(PROFILE, { detectedAt: hw.at, hardware: hw, plan: pl });
  if (doApply) {
    const r = apply(hw, pl, { setx: doSetx });
    console.log(`\n已写入：soul.json（numCtx=${pl.soul.numCtx}、maxTokens=${pl.soul.maxTokens}）`);
    console.log(`        ${r.profile}`);
    console.log(`        ${r.envCmd}（双击可把 Ollama 环境变量写进系统）`);
  } else {
    console.log('\n（只体检没改配置。要写入就加 --apply；想顺便测速加 --bench）');
  }
  return { hw, pl, rows };
}

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main(process.argv.slice(2)).catch((e) => { console.error('适配失败：', e.message); process.exit(1); });
}
