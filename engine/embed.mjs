// embed —— 本机向量层：给记忆检索提供语义向量。
// 只用本机 Ollama 的 embedding 模型（bge-m3 / nomic-embed-text 等），不联网不上云。
// 模型没装或调用失败时返回 null——记忆检索自动降级纯 bigram，功能永不中断。
// 装模型：ollama pull bge-m3（约 1.2GB，装完自动生效，无需重启）。
import { soul, log, soulTracked } from './store.mjs';

const KNOWN = [
  'bge-m3', 'nomic-embed-text', 'snowflake-arctic-embed',
  'mxbai-embed-large', 'qwen3-embedding', 'bge-large',
];

let picked = null;      // 缓存已发现的模型名
let failUntil = 0;      // 失败冷却：1 分钟内不再打扰（避免每轮对话都空等）

function ollamaBase() {
  const u = soulTracked()?.llm?.ollamaUrl || 'http://127.0.0.1:11434';
  return u.replace(/\/+$/, '');
}

async function listModels() {
  try {
    const r = await fetch(`${ollamaBase()}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.models || []).map((m) => m.name);
  } catch { return []; }
}

/** 当前可用的 embedding 模型名；没有则 null。优先使用者配置 llm.embedModel */
export async function embedModel() {
  const names = await listModels();
  if (!names.length) return null;
  const cfg = soulTracked()?.llm?.embedModel;
  if (cfg && names.some((n) => n === cfg || n.startsWith(`${cfg}:`))) return cfg;
  if (picked && names.some((n) => n === picked || n.startsWith(`${picked}:`))) return picked;
  for (const k of KNOWN) {
    const hit = names.find((n) => n === k || n.startsWith(`${k}:`));
    if (hit) { picked = hit; return hit; }
  }
  return null;
}

/**
 * 批量向量。texts: string[]；返回 { model, vecs: number[][] } 或 null（无模型/失败）。
 * 向量已归一化，余弦相似度直接点积即可。
 * knownModel：调用方刚问过 embedModel() 时直接传进来，省掉一次 /api/tags 往返。
 */
export async function embed(texts, knownModel = null) {
  const list = (Array.isArray(texts) ? texts : [texts]).filter(Boolean);
  if (!list.length) return null;
  if (Date.now() < failUntil) return null;
  const model = knownModel || await embedModel();
  if (!model) return null;
  try {
    const r = await fetch(`${ollamaBase()}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // keep_alive：向量模型每轮检索都要用，是「必驻留的小脑」之一，强制永驻(-1)。
      // 与 engine/llm.mjs 的 RESIDENT_ROLES(含 embed) 口径一致；卸载它会导致每轮检索冷加载。
      body: JSON.stringify({ model, input: list, keep_alive: -1 }),
      signal: AbortSignal.timeout(90000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const vecs = (j.embeddings || []).map(normalize);
    if (vecs.length !== list.length) throw new Error(`数量不符 ${vecs.length}/${list.length}`);
    failUntil = 0;
    return { model, vecs };
  } catch (e) {
    failUntil = Date.now() + 60000;   // 冷却 1 分钟，期间检索走纯 bigram
    log('embed', `向量失败（1 分钟内降级 bigram）：${e.message}`);
    return null;
  }
}

/** 归一化：单位向量，点积即余弦 */
function normalize(v) {
  let sum = 0;
  for (const x of v) sum += x * x;
  const n = Math.sqrt(sum) || 1;
  return v.map((x) => x / n);
}

/** 余弦相似度（两向量都已归一化时等于点积） */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}
