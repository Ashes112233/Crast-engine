// 模型上下文长度解析（2026-10-30，换大模型兼容用）。
//
// 背景：`llm.options.num_ctx` 写死 8192 是给 8G 显存 + 8B 模型的。换到大显存/大模型后，
// 使用者会想把上下文开到 32k/64k；但不同模型支持的上限不同，写超了 Ollama 直接报错。
// 这里在启动时问一次 Ollama（`/api/show` 的 `model_info.*.context_length`），
// 把请求值 clamp 到「模型支持的上限」：
//   · 现在：请求 8192、模型 32768/40960 → 仍用 8192（不白占显存）
//   · 换大模型后：使用者把 num_ctx 改成 32768 → 用 min(32768, 模型上限)，不会报错
// 纯查询、不写配置；不依赖 llm/models，避免循环 import。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJSON, log } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const DEFAULT_CTX = 8192;
const cache = new Map();   // model → { at, ctx }

/** Ollama 的根地址（soul.json → llm.baseUrl 去掉 /v1；没写就用本机默认） */
function ollamaRoot() {
  let base = '';
  try { base = String(readJSON('soul.json', {})?.llm?.baseUrl || ''); } catch { /* ignore */ }
  const m = base.match(/^(https?:\/\/[^/]+)/);
  return m ? m[1] : 'http://127.0.0.1:11434';
}

/**
 * 问 Ollama 这个模型支持多长上下文（token）。
 * @returns {Promise<number|null>} 拿不到返回 null（调用方按默认处理）
 */
export async function detectContext(model, { timeout = 5000 } = {}) {
  const name = String(model || '').trim();
  if (!name) return null;
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.ctx;
  try {
    const r = await fetch(`${ollamaRoot()}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const info = j.model_info || {};
    let ctx = 0;
    for (const [k, v] of Object.entries(info)) {
      if (k.endsWith('.context_length') && Number(v) > 0) ctx = Math.max(ctx, Number(v));
    }
    // 有的模型没写 context_length，退而看默认参数里的 num_ctx
    if (!ctx) {
      const p = String(j.parameters || '');
      const m = p.match(/num_ctx\s+(\d+)/);
      if (m) ctx = Number(m[1]);
    }
    if (!ctx) return null;
    cache.set(name, { at: Date.now(), ctx });
    return ctx;
  } catch { return null; }
}

/**
 * 请求的上下文长度 → 实际可用值（纯函数，可测）。
 * @param {number|string} requested 配置里写的 num_ctx（数字；'auto' 视为默认）
 * @param {number|null} detected 模型支持上限（null=没探测到）
 */
export function resolveNumCtx(requested, detected) {
  const want = Number(requested);
  const req = Number.isFinite(want) && want > 0 ? want : DEFAULT_CTX;
  const cap = Number(detected);
  if (!Number.isFinite(cap) || cap <= 0) return req;
  return Math.min(req, cap);
}

/**
 * 启动时解析当前 chat 模型的上下文上限，写进 globalThis 供 llm/throttle 读取。
 * @returns {Promise<{model:string, detected:number|null, ctx:number}>}
 */
export async function init(model) {
  const name = String(model || '').trim();
  const cfgReq = (() => {
    try {
      const l = readJSON('soul.json', {})?.llm || {};
      return Number(l.options?.num_ctx) || Number(l.numCtx) || DEFAULT_CTX;
    } catch { return DEFAULT_CTX; }
  })();
  const detected = name ? await detectContext(name) : null;
  const ctx = resolveNumCtx(cfgReq, detected);
  globalThis.__soul_modelctx = { model: name, requested: cfgReq, detected, ctx, at: Date.now() };
  if (detected && detected !== cfgReq) {
    log('models', `模型 ${name} 上下文上限 ${detected}，请求 ${cfgReq} → 实际用 ${ctx}（soul.json → llm.options.num_ctx 可调）`);
  } else {
    log('models', `模型上下文：${name || '?'} 请求 ${cfgReq}${detected ? `（模型上限 ${detected}）` : '（没探测到上限，按请求值）'}`);
  }
  // 启动预热（2026-10-30）：不预热的话第一次对话要临时加载模型（实测首条 9.5s），
  // 预热后第一条消息就能吃到 ~3s 的热路径。用空 messages + keep_alive 让 Ollama 先把
  // 模型按正确的 num_ctx 装进显存；失败不影响启动（首条最多慢一次）。
  if (name) {
    try {
      await fetch(`${ollamaRoot()}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, messages: [], keep_alive: -1, options: { num_ctx: ctx } }),
        signal: AbortSignal.timeout(20000),
      });
    } catch { /* 预热失败留给第一次对话 */ }
  }
  return { model: name, detected, ctx };
}

/** 当前解析结果（没 init 过返回 null） */
export function current() {
  return globalThis.__soul_modelctx || null;
}

/** 把任意 num_ctx 请求值 clamp 到已探测上限（同步，llm.mjs 每次请求用） */
export function clamp(requested) {
  const cur = globalThis.__soul_modelctx;
  return resolveNumCtx(requested, cur?.detected);
}
