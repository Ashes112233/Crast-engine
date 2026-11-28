// Plugins —— 感官与表达能力的插件层。
//
// 这是「她」接触世界的统一入口：视觉、听觉、发声……以后还可以加触觉（设备状态）、
// 行动（控制窗口）等等。每个插件自己声明能做什么、现在可不可用，
// Soul 不需要知道实现细节，只问「你能干什么」和「帮我做这个」。
//
// 约定（放在 Soul 根目录\plugins\*.mjs，index.mjs 与 README 除外）：
//   export const manifest = { id, name, sense, version, desc, actions: [{ name, desc, params }] }
//   export async function isAvailable()      → boolean
//   export async function run(action, args)  → { ok, ... }
//
// 新增插件只要丢一个 .mjs 进这个目录，重启 Soul 就会被自动发现，不用改任何注册代码。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { log } from '../engine/store.mjs';
import * as senses from '../engine/senses.mjs';
import * as gate from '../engine/gate.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
/** @type {Map<string, {manifest:object, mod:object, file:string}>} */
const registry = new Map();
let loadedAt = 0;

function isPluginFile(f) {
  return f.endsWith('.mjs') && f !== 'index.mjs' && !f.startsWith('_') && !f.startsWith('.');
}

/** 扫描并加载所有插件；已经加载过就直接返回缓存 */
export async function loadAll({ force = false } = {}) {
  if (!force && registry.size && loadedAt) return [...registry.values()];
  registry.clear();
  const files = fs.readdirSync(DIR).filter(isPluginFile).sort();
  for (const f of files) {
    const file = path.join(DIR, f);
    try {
      // Windows 上动态 import 绝对路径必须用 file:// URL，否则报
      // "Only URLs with a scheme in: file, data, and node are supported"
      const mod = await import(pathToFileURL(file).href);
      const manifest = mod.manifest;
      if (!manifest?.id) {
        log('plugins', `${f} 没有导出 manifest.id，已跳过`);
        continue;
      }
      if (typeof mod.run !== 'function') {
        log('plugins', `${f} 没有导出 run()，已跳过`);
        continue;
      }
      registry.set(manifest.id, { manifest, mod, file });
    } catch (e) {
      log('plugins', `加载 ${f} 失败：${e.message}`);
    }
  }
  loadedAt = Date.now();
  log('plugins', `已加载 ${registry.size} 个插件：${[...registry.keys()].join('、') || '（空）'}`);
  return [...registry.values()];
}

/** 所有插件的清单 + 当前可用性 */
export async function list() {
  await loadAll();
  const out = [];
  for (const [, v] of registry) {
    let available = false;
    try { available = typeof v.mod.isAvailable === 'function' ? !!(await v.mod.isAvailable()) : true; }
    catch { available = false; }
    out.push({ ...v.manifest, available, file: path.basename(v.file) });
  }
  return out;
}

export function get(id) {
  return registry.get(String(id || '')) || null;
}

/** 可用能力的一句话摘要，可以直接塞进系统提示词，让模型知道自己有什么感官 */
export async function capabilityBrief() {
  const ps = await list();
  if (!ps.length) return senses.brief();
  const lines = ps.map((p) => {
    const acts = (p.actions || []).map((a) => a.name).join('/');
    return `- ${p.name}（${p.sense}）${p.available ? '可用' : '暂不可用'}：${p.desc}${acts ? `　能力 ${acts}` : ''}`;
  });
  // 感官注册表一句话放在最前面：模型先知道「哪个采集口要使用者点头」，
  // 再看每个插件具体能做什么。用 shortBrief 是为了不把这段 P(2) 整段顶出预算。
  return `## 我现在拥有的感官与表达能力\n${senses.shortBrief()}\n${lines.join('\n')}`;
}

/** 所有可采集的来源（含许可状态）—— /senses 与 /status 用 */
export async function sources() {
  return (await senses.status()).sources;
}

/**
 * 调用一个插件动作。
 *
 * 2026-11-08：权限改由**感官来源**声明。插件的 action 只要写了 `source: 'camera'` /
 * `source: 'microphone'`，这里就统一替它过安全门 —— 插件不用各自再写一遍 gate.check，
 * 新加插件漏写也不会变成后门。免授权来源（screen / loopback / 文件）直接放行。
 */
export async function call(id, action, args = {}) {
  await loadAll();
  const p = registry.get(String(id || ''));
  if (!p) return { ok: false, error: `没有这个插件：${id}` };
  const acts = p.manifest.actions || [];
  const spec = acts.find((a) => a.name === action);
  if (acts.length && !spec) {
    return { ok: false, error: `插件 ${id} 没有动作 ${action}（可用：${acts.map((a) => a.name).join('/')}）` };
  }
  const src = spec?.source ? senses.source(spec.source) : null;
  if (src?.permit) {
    const v = gate.check(`sense:${src.sense}:${src.id}`, { level: 'private' });
    if (!v.ok) {
      log('plugins', `${id}.${action} 被私密许可拦下（${src.permit}）`);
      return { ok: false, blocked: true, by: 'gate', source: src.id, need: v.need, reason: v.reason };
    }
  }
  try {
    const r = await p.mod.run(action, args || {});
    log('plugins', `${id}.${action} → ${r?.ok ? 'ok' : (r?.error || 'fail')}`);
    return r;
  } catch (e) {
    log('plugins', `${id}.${action} 出错：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

/** 按感官找插件：sight / hearing / speech */
export function bySense(sense) {
  for (const [, v] of registry) if (v.manifest.sense === sense) return v;
  return null;
}
