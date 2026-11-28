// LLM —— 模型接入层（模型无关，且**仅限本机推理**）。
// 不再写死模型：通过 models.mjs 自动发现本地模型、评测打分、按角色择优。
// 想用哪个就装哪个（Ollama 里 pull 一下即可），下次刷新自动纳入候选；
// soul.json.llm.* 或 Models/registry.json.manual.* 可手动钉住某个模型。
//
// 重要：推理永远在本机完成，不花 token、不联网调用任何云端大模型。
// 网络只用于「获取知识」（抓网页/搜索素材），见 web.mjs。
// 即便以后误填了云端地址，下面的 assertLocal() 也会拦下来并退回本机。
//
// 分工边界：llm 只负责本机模型选择与底层接入；
// 云端调度（DeepSeek）由 brain.mjs 负责，llm 不碰云端。
import { soul, log, soulTracked } from './store.mjs';
import * as secrets from './secrets.mjs';
import * as models from './models.mjs';
import { clamp as clampCtx, current as modelCtxCurrent } from './modelctx.mjs';

const TIMEOUT = 120000;
let autoRefreshed = false;

const LOCAL_FALLBACK = 'http://127.0.0.1:11434/v1';

// 推理型模型给思考预留的 token（2026-10-29）。
// 思考和正文共用 max_tokens，总额度 = 正文要的 + 这一截。
// 少了它，思考一长正文就在半句上被硬切（使用者会看到话没说完的残句）。
const THINK_BUDGET = 1200;

// 默认上下文窗口（模型没探测到上限时用）。soul.json → llm.contextWindow 可覆盖。
const DEFAULT_CTX = 8192;

// ---------------- 配置化 Token 预算（Context Window 裁剪，任务六） ----------------
//
// 为什么需要：本机切换小模型时，上下文窗口会骤降（如从 32k 掉到 4k），
// 而累积的对话历史还是按大窗口攒的，直接发就会 400 上下文超限、整轮哑火。
// 以前只在 400 报错后才回砍中间历史（被动补救）；现在改为** proactive 预算裁剪**：
// 每次请求前先按「当前模型上下文窗口 − 输出预算 − 余量」算出可用额度，
// 超了就从中间往两端收，始终保留 system 提示词与最近若干轮（对话连贯性优先）。
export function estimateTokens(text) {
  // 中英混排经验值：约 3 字符 ≈ 1 token（中文 ~1 字符/token，英文 ~4 字符/token）。
  return Math.ceil(String(text || '').length / 3);
}

export function contextWindowFor(model) {
  const cur = modelCtxCurrent();
  if (cur?.ctx && Number.isFinite(cur.ctx) && cur.ctx > 0) return cur.ctx;
  let cfg = 0;
  try { cfg = Number((soulTracked().llm || {}).contextWindow) || 0; } catch { /* ignore */ }
  return cfg > 0 ? cfg : DEFAULT_CTX;
}

/**
 * 按 token 预算裁剪消息列表（纯函数，可测）。
 * 保留全部 system 消息；其余从最近往最早收口，直到不超 budget。
 * @param {Array} messages
 * @param {{maxTokens?:number, reserve?:number, model?:string, window?:number}} opts
 *   window：显式覆盖上下文窗口（云端用真实上限，避免被本地默认值误裁）。
 */
export function trimMessages(messages, { maxTokens = 700, reserve = 256, model = null, window = null } = {}) {
  const win = Number(window) > 0 ? window : (model ? contextWindowFor(model) : DEFAULT_CTX);
  const budget = Math.max(64, win - Math.max(16, maxTokens) - Math.max(0, reserve));
  const all = Array.isArray(messages) ? messages.slice() : [];
  const sys = all.filter((m) => m && m.role === 'system');
  const rest = all.filter((m) => m && m.role !== 'system');
  const cost = (m) => estimateTokens(m.content || '') + 8; // 每条消息 ~8 token 结构开销
  let left = budget - sys.reduce((a, m) => a + cost(m), 0);
  if (left <= 0) return sys.slice();           // 连 system 都装不下：保 system
  const kept = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const c = cost(rest[i]);
    if (c > left && kept.length) break;         // 单条超大且已保住部分 → 停（避免砍光）
    kept.unshift(rest[i]);
    left -= c;
  }
  return [...sys, ...kept];
}

// ---------------- 适配器（Adapter Pattern，任务六） ----------------
//
// 把「特定 API 的造请求体 / 解析响应 / 端点地址」从调用逻辑里剥离成独立适配器对象。
// 加新后端（vLLM / LM Studio / Strata）只写一个适配器，chat() 一行都不用动。
// 每个适配器暴露：match(连接配置) → 是否适用；endpoint(连接配置) → 请求 URL；
// build(参数) → 请求体；parse(响应 JSON) → 文本。
function parseThink(content, think, maxLen, tailN) {
  let text = stripThink(String(content || '')).trim();
  if (!text) {
    const rs = stripThink(String(think || '')).trim();
    const parts = rs.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length) text = parts.slice(-tailN).join(' ').slice(0, maxLen);
  }
  return text;
}

const OLLAMA_NATIVE_ADAPTER = {
  name: 'ollama-native',
  match: (c) => !!ollamaRoot(c.baseUrl),
  endpoint: (c) => `${ollamaRoot(c.baseUrl)}/api/chat`,
  build({ messages, model, keepAlive, opts, maxTokens2, temperature2, json, isReasoning }) {
    const body = {
      model,
      messages,
      stream: false,
      keep_alive: keepAlive,
      options: { ...opts, num_predict: maxTokens2, temperature: temperature2 },
    };
    if (!isReasoning) body.think = false;     // 推理模型天生要思考，不能关
    if (json && !isReasoning) body.format = 'json';
    return body;
  },
  parse: (data) => parseThink(data?.message?.content, data?.message?.thinking || data?.message?.reasoning, 300, 2),
};

const OPENAI_COMPAT_ADAPTER = {
  name: 'openai-compat',
  match: (c) => !ollamaRoot(c.baseUrl),
  endpoint: (c) => `${c.baseUrl}/chat/completions`,
  build({ messages, model, opts, maxTokens2, temperature2, json, isReasoning }) {
    const body = {
      model,
      messages,
      temperature: temperature2,
      max_tokens: maxTokens2,
      stream: false,
    };
    if (!isReasoning) body.reasoning_effort = 'none';
    if (json && !isReasoning) body.response_format = { type: 'json_object' };
    if (Object.keys(opts).length) body.options = { ...opts, num_predict: maxTokens2 };
    return body;
  },
  parse: (data) => parseThink(data?.choices?.[0]?.message?.content, data?.choices?.[0]?.message?.reasoning_content || data?.choices?.[0]?.message?.reasoning, 300, 2),
};

const ADAPTERS = { ollamaNative: OLLAMA_NATIVE_ADAPTER, openaiCompat: OPENAI_COMPAT_ADAPTER };

function selectAdapter(c) {
  return ADAPTERS.ollamaNative.match(c) ? ADAPTERS.ollamaNative : ADAPTERS.openaiCompat;
}

/**
 * Ollama 原生端点的根地址（不带 /v1）。
 * baseUrl 形如 http://127.0.0.1:11434/v1 → 原生根是 http://127.0.0.1:11434
 */
function ollamaRoot(baseUrl) {
  try {
    const u = new URL(baseUrl);
    // 只在本机 Ollama 上换端点；别的本机引擎（vLLM/LM Studio）继续走兼容端点。
    if (!isLocal(baseUrl)) return null;
    if (!/11434$/.test(u.port || '')) return null;
    return `http://${u.host}`;
  } catch {
    return null;
  }
}

/** 只允许本机推理端点：127.0.0.1 / localhost / ::1 */
function isLocal(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function assertLocal(url) {
  if (!isLocal(url)) {
    log('llm', `拒绝非本机推理端点 ${url} —— 推理只在本地跑，已退回 ${LOCAL_FALLBACK}`);
    return LOCAL_FALLBACK;
  }
  return url;
}

// ---------------- 分角色保活策略（2026-11-09 精准分角色调度） ----------------
//
// 端云协同「省 Token」的本质：把高频、繁重的底层计算（情绪/指代/逻辑/检索）交给本地，
// 只把最终生成发给云端。所以本地分两档：
//   · 必驻留的「小脑」（companion / fast / judge / embed=bge-m3）：每轮对话高频调用，
//     必须永驻显存（keep_alive=-1），否则每次都要冷加载 → 严重卡顿。配置覆盖无效。
//   · 按需加载的「大脑」（chat / reasoner / vision）：云端健康时本地只当兜底，
//     闲置 10 分钟卸载（base '10m'）；一旦云端降级（degraded），立刻拉长到 '60m'，
//     防止断网期间本地模型被频繁卸载 → 冷启动极慢。游戏/全屏/内存极高(>90%)时由
//     throttle 强制卸（keep_alive:0），保命优先。
//
// ⚠️ keep_alive 是 Ollama 请求级**顶层**参数，不是模型参数——不能塞进 options
// （以前塞在 options 里等于没生效，驻留策略全靠 throttle 兜底）。

/** 必驻留的小脑角色：永驻显存（keep_alive=-1），任何情况下都不允许闲置卸载。 */
export const RESIDENT_ROLES = new Set(['companion', 'fast', 'judge', 'embed']);
/** 按需加载的大脑角色：云端健康闲置 10 分钟卸载；降级拉长到 60 分钟。 */
export const ONDEMAND_ROLES = new Set(['chat', 'reasoner', 'vision']);
const ONDEMAND_BASE = '10m';     // 云端健康时：本地大脑闲置 10 分钟卸载
const ONDEMAND_DEGRADED = '60m'; // 降级时：拉长到 60 分钟，避免频繁冷启动

// 双核降级提示（由 engine/brain.mjs 在探活成功/失败时实时维护，避免每轮请求都读盘算降级）。
// 用它而不是在 resolveKeepAlive 里现算 isDegraded() —— 后者每次都要读 soul.json，太贵。
let _cloudDegraded = false;
export function setCloudDegraded(v) { _cloudDegraded = !!v; }
export function isCloudDegradedHint() { return _cloudDegraded; }

/**
 * 按角色决定模型在显存里的驻留策略（精准分角色调度核心函数，纯函数 + 模块态）。
 * @param {string} role 角色名（companion/fast/judge/chat/reasoner/vision/embed/…）
 * @param {object} s    soul 配置（一般传 soulTracked()）；不传则内部取
 * @returns {number|string} Ollama keep_alive 值：-1=永驻；'10m'/'60m'=闲置 N 分钟卸载；0=用完即卸
 */
export function resolveKeepAlive(role, s) {
  const l = (s && s.llm) || (soulTracked().llm || {});
  // 1) 必驻留的小脑：强制 -1（永驻），配置覆盖无效
  if (RESIDENT_ROLES.has(role)) return -1;
  // 2) 按需加载的大脑：基础 10m 闲置卸载；降级时拉长到 60m
  if (ONDEMAND_ROLES.has(role)) {
    const base = l.keepAlive?.[role];
    const keep = (base !== undefined && base !== null) ? base : ONDEMAND_BASE;
    return _cloudDegraded ? ONDEMAND_DEGRADED : keep;
  }
  // 3) 其它角色：配置优先，否则用完即走（0）
  const v = l.keepAlive?.[role];
  if (v !== undefined && v !== null) return v;
  return 0;
}

/**
 * 当前应「永驻、绝不卸载」的模型名集合（由角色映射回具体模型）。
 * 供 throttle.mjs / brain.mjs 的显存释放逻辑跳过这些模型 —— 它们卸载会导致每轮冷加载卡顿。
 * 用具体模型名而非角色判断，是因为 Ollama 的 keep_alive 是按「模型名」生效的，
 * 一个模型可能被多个角色共用（如 deepseek-r1 同时是 chat 与 judge）。
 * @param {object} s soul 配置（不传取 soulTracked）
 * @returns {Set<string>} 永驻模型名集合（小写化便于比对）
 */
export function residentModelNames(s = soulTracked()) {
  const l = (s && s.llm) || {};
  const roles = l.roles || {};
  const names = new Set();
  const add = (n) => { if (n) names.add(String(n).trim().toLowerCase()); };
  // embed 向量模型永远驻留（每轮检索都要用）
  add(l.embedModel || (s.cloud && s.cloud.keepEmbedModel) || 'bge-m3');
  for (const role of RESIDENT_ROLES) {
    const r = roles[role];
    if (!r) continue;
    if (r === 'auto') {
      // 'auto' 配置：用 models.select 解析出实际模型名（读内存注册表，轻量）
      try { const m = models.select(role).model; if (m) add(m); } catch { /* 注册表未就绪就跳过 */ }
    } else {
      add(r);
    }
  }
  return names;
}

/**
 * 把一次 Ollama /api/ps 的结果分类成「常驻 / 按需 + 闲置倒计时」（纯函数，便于测试）。
 * @param {{models?:Array}} d        /api/ps 的 JSON
 * @param {boolean} degraded         是否处于云端降级态（影响策略说明，不改变单模型判定）
 * @param {Set<string>} resident     永驻模型名集合（小写）
 */
export function classifyLoadedModels(d, degraded = _cloudDegraded, resident = residentModelNames()) {
  const now = Date.now();
  const residentLower = new Set([...resident].map((r) => r.toLowerCase()));
  // 精确匹配或「前缀:标签」匹配（Ollama 模型名常带 :latest / :7b-q4 等标签）
  const isRes = (n) => {
    const L = String(n).toLowerCase();
    return residentLower.has(L) || [...residentLower].some((r) => L.startsWith(`${r}:`));
  };
  return (d.models || []).map((m) => {
    const name = String(m.name || '');
    const res = isRes(name);
    let expiresInSec = null;
    // 常驻模型永不离线，不报倒计时；只给按需模型算「到卸载的剩余秒数」
    if (!res && m.expires_at) {
      const t = Date.parse(m.expires_at);
      if (Number.isFinite(t)) expiresInSec = Math.max(0, Math.round((t - now) / 1000));
    }
    return {
      name,
      policy: res ? 'resident' : 'ondemand',
      sizeGB: +(((m.size_vram || m.size || 0) / 1073741824).toFixed(2)),
      expiresInSec,                 // 常驻为 null；按需为到卸载的剩余秒数
      expiresAt: m.expires_at || null,
    };
  });
}

/**
 * 给 /status 用的「各模型 keep_alive 实时状态」：拉一次 Ollama /api/ps，
 * 标出每个已加载模型是「常驻(永驻)」还是「按需(闲置倒计时)」以及剩余秒数。
 * 本地调用，快（127.0.0.1），失败返回 {ok:false}。
 */
export async function ollamaKeepAliveStatus() {
  try {
    const base = (soulTracked().llm?.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const r = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
    const d = await r.json();
    return {
      ok: true,
      degraded: _cloudDegraded,
      residentRoles: [...RESIDENT_ROLES],
      ondemandRoles: [...ONDEMAND_ROLES],
      models: classifyLoadedModels(d),
    };
  } catch (e) {
    return { ok: false, reason: String(e.message || e).slice(0, 120) };
  }
}

function pick(role = 'chat') {
  const s = soulTracked();
  const l = s.llm || {};

  // 本机：自动择优
  const sel = models.select(role);
  const baseUrl = assertLocal(l.baseUrl || LOCAL_FALLBACK);
  return {
    baseUrl,
    apiKey: secrets.decrypt(l.apiKey) || 'ollama',
    model: sel.model,
    cloud: false,
    source: sel.source,
  };
}

/** 去掉模型漏出来的思考块：有些模型把 <think>…</think> 直接写进了正文 */
export function stripThink(s) {
  return String(s || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .replace(/^\s*\n{2,}/, '')
    .trim();
}

/** 统一的对话调用。role: chat（深） / fast（快） / vision / judge */
export async function chat(messages, { role = 'chat', temperature, maxTokens, json = false, timeout = TIMEOUT, model: forceModel } = {}) {
  const c = pick(role);
  if (forceModel) c.model = forceModel;
  const s = soulTracked();
  const l = s.llm || {};

  const isReasoning = models.isReasoner(c.model);
  const tokens = maxTokens ?? l.maxTokens ?? 700;
  // 推理型模型：思考和正文**共用** max_tokens 额度（Ollama 的 num_predict 就是总上限）。
  const maxTokens2 = isReasoning ? Math.max(tokens + THINK_BUDGET, 900) : tokens;
  // 本机适配参数（adapter/fit.mjs --apply 写的：上下文长度 / GPU 层数 / 线程数…）。
  const OPT_KEYS = ['num_ctx', 'num_gpu', 'num_thread', 'num_predict'];
  const opts = {
    ...(l.options || {}),
    ...Object.fromEntries(OPT_KEYS.filter((k) => l[k] !== undefined).map((k) => [k, l[k]])),
  };
  delete opts.keep_alive; // 防御：就算 soul.json 的 options 里残留 keep_alive，也别塞进 options 区
  if (opts.num_ctx != null) opts.num_ctx = clampCtx(opts.num_ctx); // 换大模型兼容：num_ctx 超模型上限自动 clamp
  const temperature2 = temperature ?? l.temperature ?? 0.75;

  // 【工业级重构 · 任务六】配置化 Token 预算裁剪：每次请求前先按「窗口 − 输出 − 余量」收口历史，
  // 防止「换小模型」时上下文窗口骤降导致 400 溢出（proactive，区别于下文 400 后的被动补救）。
  const trimmed = trimMessages(messages, { maxTokens: maxTokens2, model: c.model, reserve: 256 });

  // 适配器分发：具体 API 的造请求体 / 解析响应 / 端点地址都封在适配器里，chat() 只负责编排。
  const adapter = selectAdapter(c);
  const isOllama = adapter === ADAPTERS.ollamaNative;
  const body = adapter.build({
    messages: trimmed, model: c.model,
    keepAlive: resolveKeepAlive(role, s),
    opts, maxTokens2, temperature2, json, isReasoning,
  });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const headers = { 'content-type': 'application/json' };
    if (!isOllama) headers.authorization = `Bearer ${c.apiKey}`;
    let res = await fetch(adapter.endpoint(c), { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });

    // ── 兼容端点专属：400 自适应兜底（上下文超限 / 不认的参数）→ 砍中间历史或剥参数重试一次 ──
    if (!isOllama && res.status === 400) {
      const errText = await res.text();
      if (/exceeds|context size|too large|too many tokens/i.test(errText) && trimmed.length > 3) {
        const sys = trimmed.filter((m) => m.role === 'system');
        const rest = trimmed.filter((m) => m.role !== 'system');
        body.messages = [...sys.slice(0, 1), ...rest.slice(-Math.max(2, Math.floor(rest.length / 2)))];
        res = await fetch(adapter.endpoint(c), { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
      } else if (/reasoning|options|unknown|unrecognized|extra/i.test(errText)) {
        delete body.reasoning_effort;
        delete body.options;
        res = await fetch(adapter.endpoint(c), { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
      } else {
        throw new Error(`LLM 400: ${errText.slice(0, 200)}`);
      }
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`LLM ${res.status}: ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    const text = adapter.parse(data);
    if (!text) throw new Error('模型返回空');
    return text;
  } finally {
    clearTimeout(timer);
  }
}


/**
 * 深度对话：只挑推理型模型（deepseek-r1 / QwQ），把探索性思考单独留下来。
 * 返回 { text, thinking, model }——thinking 是它自己推演的过程，
 * 默认不进回复（使用者嫌啰嗦），但会留档：给意识流、反思、以及 work 模式按需展示。
 */
export async function chatDeep(messages, { temperature = 0.5, maxTokens = 1400, timeout = TIMEOUT } = {}) {
  const c = pick('judge');
  const s = soulTracked();
  const l = s.llm || {};
  const maxTokens2 = Math.max(maxTokens, 1200);   // 推理模型要留够思考的额度，不然正文被思考吃空
  const temperature2 = temperature ?? l.temperature ?? 0.5;
  const OPT_KEYS = ['num_ctx', 'num_gpu', 'num_thread', 'num_predict'];
  const opts = {
    ...(l.options || {}),
    ...Object.fromEntries(OPT_KEYS.filter((k) => l[k] !== undefined).map((k) => [k, l[k]])),
  };
  delete opts.keep_alive; // keep_alive 走顶层参数，不进 options
  if (opts.num_ctx != null) opts.num_ctx = clampCtx(opts.num_ctx);   // 同上：clamp 到模型支持上限
  const isReasoning = models.isReasoner(c.model);

  // 【工业级重构 · 任务六】同样走 token 预算裁剪 + 适配器分发；深度对话要思考过程，不关 think。
  const trimmed = trimMessages(messages, { maxTokens: maxTokens2, model: c.model, reserve: 256 });
  const adapter = selectAdapter(c);
  const isOllama = adapter === ADAPTERS.ollamaNative;
  const body = adapter.build({
    messages: trimmed, model: c.model,
    keepAlive: resolveKeepAlive('judge', s),
    opts, maxTokens2, temperature2, json: false, isReasoning,
  });
  if (isOllama) delete body.think;   // 原生端点：不显式关 think → 默认开启思考（深度对话要思考过程）

  const headers = { 'content-type': 'application/json' };
  if (!isOllama) headers.authorization = `Bearer ${c.apiKey}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(adapter.endpoint(c), { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const d = await res.json();
    const text = adapter.parse(d);          // 取正文（思考已剥离）
    const thinking = stripThink(String(
      d?.message?.thinking || d?.message?.reasoning
      || d?.choices?.[0]?.message?.reasoning_content || d?.choices?.[0]?.message?.reasoning || ''
    )).trim();
    let text2 = stripThink(String(text || '')).trim();
    if (!text2) {
      const parts = thinking.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length) text2 = parts.slice(-2).join(' ').slice(0, 300);
    }
    return { text: text2, thinking, model: c.model };
  } finally {
    clearTimeout(timer);
  }
}

/** 带兜底：主模型失败 → 换另一个角色/另一个模型再试 → 快速模型 */
export async function chatSafe(messages, opts = {}) {
  const tried = [];
  const attempt = async (role2, model2) => {
    try {
      tried.push(model2 || role2);
      return await chat(messages, { ...opts, role: role2, ...(model2 ? { model: model2 } : {}) });
    } catch (e) {
      log('llm', `${model2 || role2} 失败：${e.message}`);
      return null;
    }
  };
  const r = await attempt(opts.role || 'chat');
  if (r) return r;
  // 换一个模型（择优列表里退而求其次）
  const alt = models.select(opts.role === 'fast' ? 'chat' : 'fast');
  if (alt.model) {
    const r2 = await attempt(opts.role || 'chat', alt.model);
    if (r2) return r2;
  }
  const r3 = await attempt('fast');
  if (r3) return r3;
  log('llm', `全部模型都失败了（试过：${tried.join(', ')}）`);
  return null;
}

/** 让模型输出 JSON（失败返回 null） */
export async function chatJSON(messages, opts = {}) {
  const raw = await chatSafe(messages, { ...opts, json: true });
  if (!raw) return null;
  const clean = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const m = clean.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
    return null;
  }
}

/** 深度推理（是非裁决、目标判断、自我优化建议）——自动挑最聪明的推理模型 */
export async function reason(prompt, system) {
  return chatSafe([{ role: 'system', content: system || '你是严谨的思考者。' }, { role: 'user', content: prompt }],
    { role: 'judge', temperature: 0.4, maxTokens: 900 });
}

export async function isAlive() {
  try {
    const t = await chat([{ role: 'user', content: '说一个字：好' }], { role: 'fast', maxTokens: 10, timeout: 25000 });
    return !!t;
  } catch {
    return false;
  }
}

/** 服务启动时后台刷新一次模型注册表（不阻塞）。
 *  Ollama 常常比 Soul 起得慢，以前只试一次就永久放弃，导致她一直用兜底模型；
 *  现在失败会隔 30 秒重试，最多 8 次。 */
let warmTries = 0;
let warmRunning = false;
export function warmModels() {
  if (autoRefreshed || warmRunning) return;
  if (warmTries >= 8) return;
  warmRunning = true;
  warmTries += 1;
  models.refresh().then((r) => {
    warmRunning = false;
    if (r.ok) {
      autoRefreshed = true;
      log('llm', `模型注册表刷新完成，最优：${models.select('chat').model}`);
    } else {
      log('llm', `模型刷新未成功（第 ${warmTries} 次）：${r.reason}`);
      setTimeout(() => { warmRunning = false; warmModels(); }, 30000).unref?.();
    }
  }).catch((e) => {
    warmRunning = false;
    log('llm', `模型刷新失败：${e.message}`);
  });
}

export { models };
