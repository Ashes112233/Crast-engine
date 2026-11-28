// Models —— 模型无关层。
// 不写死任何模型名：自动发现本地装了什么模型，跑一套小测评打分，
// 按任务角色（深度推理 / 快速对话 / 视觉 / 裁判）择优选用。
// 换模型、加模型、删模型都无需改代码；结果缓存在 Soul/Models/registry.json。
// 引擎无关：优先问 Ollama 原生接口（信息更全），问不到就退回 OpenAI 标准
// /v1/models（LM Studio / llama.cpp / vLLM 都支持），换引擎也能自动适配。
import { readJSON, writeJSON, log } from './store.mjs';
import { clamp as clampCtx } from './modelctx.mjs';

const REG = 'Models/registry.json';
const OLLAMA = 'http://127.0.0.1:11434';

/** OpenAI 兼容端点（soul.json.llm.baseUrl 可改，默认 Ollama） */
function openaiBase() {
  const l = readJSON('soul.json', {}).llm || {};
  return String(l.baseUrl || `${OLLAMA}/v1`).replace(/\/+$/, '');
}

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));

/** 取本地已装模型列表：先问 Ollama 原生 /api/tags，问不到退回 OpenAI 标准 /v1/models */
export async function discover() {
  try {
    const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const d = await res.json();
      const list = (d.models || []).map((m) => ({
        name: m.name,
        size: m.size || 0,
        family: m.details?.family || '',
        params: m.details?.parameter_size || '',
        quant: m.details?.quantization_level || '',
      }));
      if (list.length) return list;
    }
  } catch {}
  // 非 Ollama 引擎（LM Studio / llama.cpp / vLLM）：只有 id，元信息靠 classify 从名字猜
  try {
    const res = await fetch(`${openaiBase()}/models`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const d = await res.json();
    return (d.data || []).map((m) => ({ name: m.id, size: 0, family: '', params: m.id, quant: '' }));
  } catch {
    return [];
  }
}

/**
 * 用途分类：靠名字与元信息猜（猜错也不致命，只影响角色池）
 *
 * ⚠️ 向量模型必须认出来（2026-10-29 修）。
 *   bge-m3 这类向量模型名字里**没有 "embed" 字样**（家族名也不带），
 *   于是以前被归进 chat 池 —— 也就是「她会聊天」的角色候选里。
 *   它的评测分是 0（不会真的被选上），但它会占着角色池，
 *   而且评分一旦因为任何原因变成正数，她就会拿向量模型去聊天（只会吐乱码）。
 *   现在按「已知向量模型家族」认：bge / nomic-embed / mxbai-embed / snowflake-arctic 等。
 */
export function classify(m) {
  const n = `${m.name} ${m.family}`.toLowerCase();
  const tags = [];
  if (/vl|vision|llava|moondream|minicpm-v/.test(n)) tags.push('vision');
  if (/r1|qwq|thinking|reasoner|deepseek-r1/.test(n)) tags.push('reasoner');
  // embed 家族名（gpt-oss-embedding 等）+ 已知向量模型家族（bge-m3 等）
  if (/embed/.test(n) || /^bge[-_]|^bge$|bge-|nomic-embed|mxbai-embed|snowflake-arctic|arctic-embed/.test(n)) tags.push('embed');
  if (/coder|code|starcoder|deepseek-coder|qwen.*coder/.test(n)) tags.push('code');
  if (!tags.length) tags.push('chat');
  const sizeB = parseParams(m.params);
  return { tags, sizeB };
}

function parseParams(s) {
  const m = String(s || '').match(/([\d.]+)\s*b/i);
  return m ? parseFloat(m[1]) : NaN;
}

/** 评测也要用配置里的 num_ctx（2026-10-30 修）：不带时 Ollama 按模型默认 4096 加载，
 *  评测结束模型若还驻留，正式对话会沿用这个实例 → 提示词被截断。 */
function localNumCtx() {
  try {
    const l = readJSON('soul.json', {}).llm || {};
    return clampCtx(Number(l.options?.num_ctx) || Number(l.numCtx) || 8192);
  } catch { return 8192; }
}

/** 评测用对话调用：优先 Ollama 原生（能拿速度统计），失败退回 OpenAI 兼容接口 */
async function ollamaChat(model, prompt, system, maxTokens = 220) {
  const msgs = system ? [{ role: 'system', content: system }, { role: 'user', content: prompt }] : [{ role: 'user', content: prompt }];
  try {
    const t0 = Date.now();
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, messages: msgs,
        options: { num_predict: maxTokens, temperature: 0.2, num_ctx: localNumCtx() },
      }),
      signal: AbortSignal.timeout(240000),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    const d = await res.json();
    // 推理型模型会把过程写进 thinking，答案可能在任一处
    const text = (d.message?.content || d.message?.thinking || d.message?.reasoning_content || '').trim();
    const tps = d.eval_duration ? (d.eval_count || 0) / (d.eval_duration / 1e9) : 0;
    return { text, tps, ms: Date.now() - t0 };
  } catch (e) {
    // Ollama 不在 → 退回 OpenAI 兼容端点（没有原生速度统计，用 usage 估算）
    const t0 = Date.now();
    const res = await fetch(`${openaiBase()}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, max_tokens: maxTokens, temperature: 0.2, messages: msgs }),
      signal: AbortSignal.timeout(240000),
    });
    if (!res.ok) throw new Error(`openai-compat ${res.status}`);
    const d = await res.json();
    const msg = d.choices?.[0]?.message || {};
    const text = (msg.content || msg.reasoning_content || '').trim();
    const tps = d.usage?.completion_tokens ? d.usage.completion_tokens / ((Date.now() - t0) / 1000) : 0;
    return { text, tps, ms: Date.now() - t0 };
  }
}

// 评测题：都要短、可自动判分，覆盖推理/常识/指令/中文表达
const TESTS = [
  {
    id: 'logic', w: 30,
    q: '3个人3天用3桶水，9个人9天用多少桶水？只回答数字。',
    judge: (t) => (/27/.test(t.replace(/\s/g, '')) ? 1 : 0),
  },
  {
    id: 'fact', w: 20,
    q: '标准大气压下水的沸点是多少摄氏度？只回答数字。',
    judge: (t) => (/100/.test(t.replace(/\s/g, '')) ? 1 : 0),
  },
  {
    id: 'instruct', w: 25,
    q: '只输出一个 JSON，不要任何解释：{"ok":true}',
    judge: (t) => (/"ok"\s*:\s*true/.test(t) ? 1 : 0),
  },
  {
    id: 'chinese', w: 25,
    q: '用一句不超过20字的中文描述春天。只输出这一句。',
    judge: (t) => {
      const cn = (t.match(/[一-龥]/g) || []).length;
      return cn >= 4 && cn <= 40 && !/[{}"]/.test(t) ? 1 : 0;
    },
  },
];

/** 给单个模型打分（0-100） */
export async function benchmark(name, { quick = false } = {}) {
  const tests = quick ? TESTS.slice(0, 2) : TESTS;
  const reasoning = isReasoner(name);
  // 推理型模型要先想完才作答，token 必须给足，否则正文被思考吃空
  const budget = reasoning ? 1800 : 300;
  let got = 0, total = 0, tpsSum = 0, n = 0;
  for (const t of tests) {
    total += t.w;
    try {
      const r = await ollamaChat(name, t.q, '严格按题目要求作答，最后只给出答案本身，不要解释。', budget);
      // 推理模型可能在思考过程里已经给出答案但最终正文为空：两种文本都参与判定
      const ok = t.judge(r.text) || (reasoning ? t.judge(lastLines(r.text, 3)) : 0);
      got += t.w * Math.max(t.judge(r.text), ok);
      if (r.tps > 0) { tpsSum += r.tps; n++; }
    } catch (e) {
      log('models', `${name} 评测题 ${t.id} 失败：${e.message}`);
    }
  }
  const acc = total ? got / total : 0;
  const tps = n ? tpsSum / n : 0;
  // 正确性 75% + 速度 25%（20 tok/s 记满分）
  const score = Math.round(clamp(acc, 0, 1) * 75 + clamp(tps / 20, 0, 1) * 25);
  // 评测完把模型从显存卸掉：评测只是打分，不该决定正式对话用哪个 num_ctx / 让它白占显存。
  try {
    await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name, messages: [], keep_alive: 0 }),
      signal: AbortSignal.timeout(10000),
    });
  } catch { /* 卸不掉不影响评分 */ }
  return { name, score, accuracy: +acc.toFixed(3), tps: +tps.toFixed(1), reasoning };
}

function lastLines(t, n) {
  return String(t || '').split('\n').slice(-n).join('\n');
}

export function loadRegistry() {
  return readJSON(REG, { updatedAt: null, models: {}, manual: {} });
}

function saveRegistry(r) {
  r.updatedAt = new Date().toISOString();
  writeJSON(REG, r);
  return r;
}

/** 扫描 + 评测新出现的模型，更新注册表 */
export async function refresh({ force = false, onProgress } = {}) {
  const found = await discover();
  if (!found.length) return { ok: false, reason: 'Ollama 里没有模型或没启动', registry: loadRegistry() };
  const reg = loadRegistry();
  for (const m of found) {
    const c = classify(m);
    const old = reg.models[m.name];
    // 向量模型不参与角色池，也不评测（它只会吐向量，评测必然 0 分还占位置）。
    // 这一条要放在「已有评分就跳过」**之前**：否则以前被误分类成 chat 的 bge-m3
    // 会因为「已有分数」而被跳过，永远留在角色池里（2026-10-29 修）。
    if (c.tags.includes('embed')) {
      reg.models[m.name] = { ...c, size: m.size, score: 0, skip: true };
      continue;
    }
    if (!force && old && old.score !== undefined) {
      reg.models[m.name] = { ...old, ...c, size: m.size };
      continue;
    }
    if (onProgress) onProgress(`正在评测 ${m.name}…`);
    const b = await benchmark(m.name);
    reg.models[m.name] = { ...c, size: m.size, ...b, testedAt: new Date().toISOString() };
    log('models', `${m.name} 评分 ${b.score}（正确率 ${b.accuracy}，${b.tps} tok/s）`);
  }
  // 清掉已经删掉的模型
  for (const k of Object.keys(reg.models)) {
    if (!found.some((m) => m.name === k)) delete reg.models[k];
  }
  saveRegistry(reg);
  return { ok: true, registry: reg };
}

/**
 * 角色 → 首选标签；挑分数最高的。
 * 对话（chat/fast）故意不首选推理模型：推理型模型（deepseek-r1 之类）爱在正文里
 * 拖一长串探索性思考、结尾还挂「还有其他问题吗」，聊天体验很差。
 * 它的探索性思考改用在 judge（是非裁决、深度推理、自我反思）上——见 llm.chatDeep()。
 */
const ROLE_PREF = {
  chat: [['chat'], ['code'], ['reasoner'], ['vision']],
  fast: [['chat'], ['code'], ['reasoner'], ['vision']],
  vision: [['vision'], ['chat'], ['reasoner']],
  judge: [['reasoner'], ['chat'], ['code']],
};

/** 按角色选模型：手动钉住 > 评测最高（谁聪明用谁） > 配置兜底 */
export function select(role = 'chat') {
  const reg = loadRegistry();
  const s = readJSON('soul.json', {});
  const l = s.llm || {};
  const manual = reg.manual?.[role];   // 只有使用者显式钉住才固定，否则一律择优
  const pool = Object.entries(reg.models || {}).filter(([, v]) => !v.skip && v.score !== undefined);

  // 1) 使用者手动钉住的模型
  if (manual && pool.some(([n]) => n === manual)) return { model: manual, source: 'manual' };

  // 1.5) soul.json llm.roles 里的角色指定（chat/fast/vision/judge → 模型名；写 'auto' 走自动择优）。
  //      这个字段以前只躺在配置里没人读——使用者钉的 chat=deepseek-r1:8b 一直没生效，
  //      自动评分选了 qwen3:8b 当 chat 主力（长提示词下它把正文写进思考区、只回半句）。
  const roleModel = (l.roles || {})[role];
  if (roleModel && roleModel !== 'auto') {
    const hit = pool.find(([n]) => n === roleModel);
    if (hit) return { model: roleModel, source: 'config', score: hit[1].score };
    // pool 为空往往是「没跑过评测」而不是「模型真没装」（Models/registry.json 只是评测缓存，
    // 删了、换机器、新副本都会没有）。这时候必须相信使用者写的配置 ——
    // 否则每新建一套环境，陪伴路就悄悄退化回推理型，秒回变慢答。
    if (!pool.length) {
      log('models', `本地模型注册表是空的，暂信 roles.${role}=${roleModel}（跑 cli models eval 可重建注册表）`);
      return { model: roleModel, source: 'config-no-registry' };
    }
    // 配置里写了但本地确实没这个模型 → 不硬绑，落回自动择优（换模型不丢能力）
    log('models', `roles.${role} 指定的 ${roleModel} 本地没找到，改走自动择优`);
  }

  // 2) 按角色偏好挑最高分
  for (const group of ROLE_PREF[role] || ROLE_PREF.chat) {
    const cands = pool.filter(([, v]) => group.every((t) => v.tags?.includes(t)) || v.tags?.some((t) => group.includes(t)));
    if (cands.length) {
      // 同分时小模型优先（快）
      const best = cands.sort((a, b) => (b[1].score - a[1].score) || ((a[1].sizeB || 99) - (b[1].sizeB || 99)))[0];
      return { model: best[0], source: 'auto', score: best[1].score };
    }
  }
  // 3) 兜底：没跑过评测时用 soul.json 里写的
  return { model: l[role === 'fast' ? 'fastModel' : role === 'vision' ? 'visionModel' : 'model'] || 'qwen3:8b', source: 'fallback' };
}

export function setManual(role, name) {
  const reg = loadRegistry();
  reg.manual = reg.manual || {};
  if (name) reg.manual[role] = name; else delete reg.manual[role];
  saveRegistry(reg);
  return reg.manual;
}

/** 能力摘要：给状态面板用 */
export function summary() {
  const reg = loadRegistry();
  const rows = Object.entries(reg.models || {})
    .map(([n, v]) => ({ name: n, score: v.score, tps: v.tps, tags: v.tags, sizeB: v.sizeB }))
    .sort((a, b) => (b.score || 0) - (a.score || 0));
  return { updatedAt: reg.updatedAt, models: rows, best: select('chat'), fast: select('fast'), vision: select('vision') };
}

/** 这个模型会不会把正文写进思考里（需要特殊对待） */
export function isReasoner(model) {
  return /r1|qwq|thinking|reasoner/i.test(String(model));
}
