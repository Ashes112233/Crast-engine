// Brain —— 双核大脑（V2.0）：云端 DeepSeek 优先，断网/超时/报错静默降级本机 Ollama。
//
// 使用者 2026-10-31 定的规矩：
//   1) 日常对话走云端 chat 模型（deepseek-chat），演化/复杂决策走 reasoner（deepseek-reasoner）；
//   2) 云端请求超时 5 秒；断网 / 超时 / 报错一律静默捕获，无缝降级本机 Ollama（超时 60 秒）——
//      不管网络在不在，使用者必须收到回复；
//   3) 请求云端前必须剔除 Ollama 专属参数（num_ctx / keep_alive / options / think …），
//      云端不认识这些键，带上就是 400；
//   4) 走云端时，如果本机 Ollama 还驻留着聊天模型，给它发一次 `keep_alive: 0` 立刻释放显存，
//      只保留 bge-m3 做向量检索（8G 卡上聊天模型常驻 5~6GB，不释放云端也白搭）。
//
// 和 llm.mjs 的分工（重要）：
//   · llm.mjs = 本机引擎的底层接入（原生/兼容端点、num_ctx clamp、keep_alive、思考块清理）；
//   · brain.mjs = 「用哪颗脑子」的调度层。降级时原样调用 llm.chatSafe，本机链路一行没改，
//     所以本地安全白名单 / PAD 情绪 / QQ 桥接都不受影响。
//
// 默认配置下 apiKey 是空的 → cloudConfigured()=false → askBrain 永远走本机，
// 行为与旧版完全一致（可安全上线、逐步填 key）。
//
// 分工边界：brain 只负责「云端 / 本机」的调度选择；
// 本机内部「哪个模型 / fast 角色」的选择一律交给 llm.mjs，brain 不碰。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, soul, readJSON, writeJSON, log } from './store.mjs';
import * as secrets from './secrets.mjs';
import * as llm from './llm.mjs';

const STATE_REL = 'Memory/brain-state.json';
const OLLAMA_ROOT = 'http://127.0.0.1:11434';
// Key 只存本机这个文件，**不进 soul.json**：
//   · Gate/ 被 .gitignore 排除、被所有打包/快照/同步工具排除 → 备份里永远没有 key；
//   · 换设备/重装后由使用者从总控台（Soul.cmd cloud set）手动粘贴一次。
const KEY_FILE_REL = 'Gate/deepseek-key.txt';
const KEY_FILE = path.join(ROOT, KEY_FILE_REL);

const DEFAULTS = {
  enabled: true,
  baseUrl: 'https://api.deepseek.com',
  apiKey: '',
  chatModel: 'deepseek-chat',
  reasonerModel: 'deepseek-reasoner',
  timeoutMs: 5000,            // 日常对话：云端 5 秒不答就降级（使用者定的）
  reasonerTimeoutMs: 20000,    // 演化/深度推理：reasoner 要想，5 秒不够（不参与日常聊天）
  localTimeoutMs: 60000,       // 本机 Ollama 兜底：60 秒
  maxTokens: 300,              // 云端日常回复上限（Task 2 的 token 极限压缩，先在这里兜住）
  maxTokensReasoner: 1600,     // reasoner 的 JSON 计划需要空间，不受 300 限制
  releaseLocalVram: true,
  keepEmbedModel: 'bge-m3',
  retryCooldownMs: 60000,      // 云端失败后 60 秒内不再重试，避免每条消息白等 5 秒
  probeTimeoutMs: 3000,
};

function env(name) {
  try { return String(process.env[name] || '').trim(); } catch { return ''; }
}

// ---------------- Key 文件（不进备份、不进 git） ----------------

/** 读本机 Key 文件（不存在返回空串） */
export function readApiKeyFile() {
  try { return secrets.decrypt(fs.readFileSync(KEY_FILE, 'utf8').trim()); } catch { return ''; }
}

/** 打码显示：sk-***abcd */
export function maskKey(k) {
  const s = String(k || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 3)}***${s.slice(-4)}`;
}

/** 写入 Key（只落在 Gate/deepseek-key.txt；调用方负责让使用者自己去粘贴）
 *  先洗掉控制字符、再校验格式 —— 防止终端粘贴混进控制字符/重复串，把坏 Key 存进盘。 */
export function setApiKeyFile(key) {
  let k = String(key || '').trim();
  k = k.replace(/[\x00-\x1f\x7f]/g, '');            // 去掉粘贴可能混进的控制字符
  if (!k) return { ok: false, reason: 'key 是空的' };
  if (/\s/.test(k)) return { ok: false, reason: 'key 里不能有空白字符（粘贴时别带换行）' };
  if (!/^sk-[A-Za-z0-9]{20,64}$/.test(k)) {
    return { ok: false, reason: `key 格式不对：应为 sk- 开头的一串字母数字（读到了 ${maskKey(k)}）。若确认无误，请重新粘贴一次。` };
  }
  try {
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    // API Key 落盘加密（AES-256-GCM）：磁盘上只存 enc:v1:...，读的时候再解。
    fs.writeFileSync(KEY_FILE, secrets.encrypt(k) + '\n', { encoding: 'utf8', mode: 0o600 });
    log('brain', `DeepSeek API Key 已写入 ${KEY_FILE_REL}（${maskKey(k)}；不进备份、不进 git）`);
    return { ok: true, path: KEY_FILE_REL, masked: maskKey(k) };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/** 清除本机 Key → 回到纯本机模式 */
export function clearApiKeyFile() {
  try { fs.rmSync(KEY_FILE, { force: true }); log('brain', `已清除 ${KEY_FILE_REL}`); return { ok: true }; }
  catch (e) { return { ok: false, reason: e.message }; }
}

/**
 * Key 从哪来（优先级：环境变量 > Key 文件 > soul.json）。
 * soul.json 里的 key 会进版本快照，所以只兼容、不推荐。
 */
export function keyStatus() {
  const envK = env('DEEPSEEK_API_KEY');
  const fileK = readApiKeyFile();
  let cfgK = '';
  try { cfgK = secrets.decrypt(String((soul().cloud || {}).apiKey || '')).trim(); } catch { /* ignore */ }
  const key = envK || fileK || cfgK;
  return {
    source: envK ? 'env' : fileK ? 'file' : cfgK ? 'soul.json' : 'none',
    configured: !!key,
    masked: maskKey(key),
    path: KEY_FILE_REL,
  };
}

let _warnedCfgKey = false;

/**
 * 云端配置：soul.json → cloud，环境变量优先（DEEPSEEK_API_KEY 等）。
 * 走 soul() 读取是为了让 cfgtrace 记得「cloud.* 真的被读过」，不会被配置审计误报成没用。
 */
export function cfg() {
  let raw = {};
  try { raw = soul().cloud || {}; } catch { /* 配置读不到就按默认 */ }
  const c = { ...DEFAULTS, ...raw };
  // soul.json 里的 Key 可能是密文（enc:v1:...）；统一解密后再参与优先级判断。
  c.apiKey = secrets.decrypt(c.apiKey);
  // Key 优先级：环境变量 > Gate/deepseek-key.txt（总控台写入）> soul.json（不推荐，会进备份）
  const fileKey = readApiKeyFile();
  if (fileKey) c.apiKey = fileKey;
  const envKey = env('DEEPSEEK_API_KEY');
  if (envKey) c.apiKey = envKey;
  if (!envKey && !fileKey && c.apiKey && !_warnedCfgKey) {
    _warnedCfgKey = true;
    log('brain', '提醒：cloud.apiKey 写在 soul.json 里会进版本快照/备份；建议用 Soul.cmd cloud set 改存 Gate/deepseek-key.txt');
  }
  const base = env('DEEPSEEK_BASE_URL');
  if (base) c.baseUrl = base;
  const chat = env('DEEPSEEK_CHAT_MODEL');
  if (chat) c.chatModel = chat;
  const reason = env('DEEPSEEK_REASONER_MODEL');
  if (reason) c.reasonerModel = reason;
  c.baseUrl = String(c.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  c.timeoutMs = Math.max(1000, Number(c.timeoutMs) || DEFAULTS.timeoutMs);
  c.reasonerTimeoutMs = Math.max(c.timeoutMs, Number(c.reasonerTimeoutMs) || DEFAULTS.reasonerTimeoutMs);
  c.localTimeoutMs = Math.max(5000, Number(c.localTimeoutMs) || DEFAULTS.localTimeoutMs);
  c.maxTokens = Math.max(16, Number(c.maxTokens) || DEFAULTS.maxTokens);
  c.maxTokensReasoner = Math.max(c.maxTokens, Number(c.maxTokensReasoner) || DEFAULTS.maxTokensReasoner);
  return c;
}

/** 配了 key 才算「云端可用」——没配就当纯本机（行为与旧版一致） */
export function cloudConfigured() {
  // 测试钩子（仅 Tools/test-industrial.mjs 使用）：强制假装配了云端，
  // 以便确定性地制造「断网降级」状态来断言演化锁。生产路径永不触发。
  if (_testDegradedMsAgo !== undefined) return true;
  const c = cfg();
  return c.enabled !== false && !!String(c.apiKey || '').trim();
}

// ── 工业级测试钩子 ─────────────────────────────────────────────
// 强制制造「离线降级」状态，供 Tools/test-industrial.mjs 断言演化安全锁：
//   _test_setDegraded(msAgo)  —— 已离线 msAgo 毫秒（<7天=锁死，>=7天=微量模式）
//   _test_setDegraded(null)   —— 复位
// 仅影响内存中的路由状态，不落盘、不触网，生产代码绝不会调用。
let _testDegradedMsAgo = undefined;
export function _test_setDegraded(msAgo) {
  _testDegradedMsAgo = msAgo;
  loadState();
  if (msAgo === null || msAgo === undefined) { _testDegradedMsAgo = undefined; return; }
  _st.mode = 'degraded';
  _st.degradedSince = new Date(Date.now() - (Number(msAgo) || 0)).toISOString();
}

// ---------------- 路由状态（内存 + Memory/brain-state.json 持久化） ----------------
//
// mode：cloud（最近一次云端成功）/ degraded（云端失败、正走本机）/ local（没配云端）
// 持久化是为了重启后仍然知道「上次是断网状态」——演化锁不会因为一次重启就误开。
const _st = {
  mode: null,
  degradedSince: null,
  lastOkAt: null,
  lastTriedAt: 0,
  cooldownUntil: 0,
  lastError: '',
  lastCloudMs: 0,
};
let _loaded = false;
let _lastPersistAt = 0;
let _cooldownLogged = 0;

function loadState() {
  if (_loaded) return;
  _loaded = true;
  try {
    const d = readJSON(STATE_REL, null);
    if (d && typeof d === 'object') {
      if (d.mode) _st.mode = d.mode;
      if (d.degradedSince) _st.degradedSince = d.degradedSince;
      if (d.lastOkAt) _st.lastOkAt = d.lastOkAt;
      if (d.lastError) _st.lastError = String(d.lastError).slice(0, 200);
      if (d.cooldownUntil) _st.cooldownUntil = Number(d.cooldownUntil) || 0;
    }
  } catch { /* 状态文件坏了就当没启动过 */ }
}

function persist() {
  _lastPersistAt = Date.now();
  try {
    writeJSON(STATE_REL, {
      mode: _st.mode,
      degradedSince: _st.degradedSince,
      lastOkAt: _st.lastOkAt,
      lastTriedAt: _st.lastTriedAt,
      cooldownUntil: _st.cooldownUntil,
      lastError: _st.lastError,
      lastCloudMs: _st.lastCloudMs,
      _doc: '双核大脑路由状态。mode=cloud 表示最近一次云端成功；degraded 表示云端不可用、正走本机 Ollama。'
        + '演化安全锁（engine/evolution.mjs）用 mode 判断是否允许改人格。',
    });
  } catch { /* 写不进去不影响说话 */ }
}

function markOk(model, ms) {
  const changed = _st.mode !== 'cloud';
  _st.mode = 'cloud';
  try { llm.setCloudDegraded(false); } catch { /* 钩子失败不影响主流程 */ }
  _st.degradedSince = null;
  _st.lastOkAt = new Date().toISOString();
  _st.cooldownUntil = 0;
  _st.lastError = '';
  _st.lastCloudMs = ms || 0;
  if (changed) {
    log('brain', `云端恢复：${model} 应答正常（${ms}ms）→ 双核切回云端`);
    persist();
  } else if (Date.now() - _lastPersistAt > 5 * 60000) {
    // 状态没变也要偶尔落一次盘：否则重启后 lastOkAt 还是老时间，
    // 会被误判成「一启动就断网」（要等 30 秒后的 tick 探活才纠正）。
    persist();
  }
}

function markFail(err, { longCooldown = false } = {}) {
  loadState();
  const c = cfg();
  const changed = _st.mode !== 'degraded';
  _st.mode = 'degraded';
  try { llm.setCloudDegraded(true); } catch { /* 钩子失败不影响主流程 */ }
  if (!_st.degradedSince) _st.degradedSince = new Date().toISOString();
  _st.lastTriedAt = Date.now();
  _st.cooldownUntil = Date.now() + (longCooldown ? Math.max(c.retryCooldownMs, 10 * 60000) : c.retryCooldownMs);
  _st.lastError = String(err?.message || err || '').slice(0, 200);
  if (changed) {
    log('brain', `云端不可用（${_st.lastError}）→ 静默降级本机 Ollama，${Math.round(c.retryCooldownMs / 1000)} 秒后再试`);
    persist();
  }
}

/**
 * 直接调 askCloud 的调用方（进化结算 / 人格漂移）在 catch 里补记一次失败。
 * 不这样做的话：reasoner 调用失败时 mode 还停在 cloud，/status 会撒谎，
 * 演化锁也不会及时落下（要等下一次聊天请求失败才纠正）。
 */
export function noteCloudFailure(err) {
  markFail(err, { longCooldown: !!err?.longCooldown });
}

/** 最近一次云端请求的结果（给日志 / /status 看，不参与逻辑判断） */
let _lastRoute = null;
export function lastRoute() { return _lastRoute; }

/** 云端现在算「在线」吗：最近一次成功，且没过期（30 分钟没动静视为需要重新探活） */
export function isCloudUp() {
  loadState();
  if (!cloudConfigured()) return false;
  if (_st.mode !== 'cloud') return false;
  const t = Date.parse(_st.lastOkAt || 0) || 0;
  return Date.now() - t < 30 * 60000;
}

/**
 * 是否处于「断网降级模式」。
 * 只对**配置了云端**的机器有意义：没配云端 = 纯本机模式，不算降级（演化仍按旧逻辑走本机）。
 * 演化安全锁（Task 5）就用它：true 时绝对禁止改 Persona / 大五人格。
 */
export function isDegraded() {
  loadState();
  if (!cloudConfigured()) return false;
  return !isCloudUp();
}

/**
 * 断网宽限期：配了云端、但确实连不上时，先冻结「自我更改」一周，等联网后由
 * deepseek-reasoner 统一结算（Task 5 的原设计）。若一周后仍连不上（超时），才解锁，
 * 但只允许「微量更改」（本地 8B 太傻，不能放开大改）。
 */
const OFFLINE_GRACE_MS = 7 * 24 * 3600 * 1000;

/** 真正处于「断网（配了云端且实测不可达）」多久了，毫秒。没配云端 / 没真断网 / 只是空闲返回 0。 */
export function offlineDurationMs() {
  loadState();
  if (!cloudConfigured()) return 0;
  if (_st.mode !== 'degraded' || !_st.degradedSince) return 0;
  const t = Date.parse(_st.degradedSince) || 0;
  return t ? Math.max(0, Date.now() - t) : 0;
}

/** 断网已超宽限期（>= 一周）：本地模型太傻，只允许做微量更改 */
export function offlineTimedOut() {
  return offlineDurationMs() >= OFFLINE_GRACE_MS;
}

/**
 * 演化安全锁（2026-11-01 调整，当晚追加断网宽限）：
 *  - 在线 / 纯本机模式：不锁，正常演化；
 *  - 断网且在宽限期内（< 一周）：锁死，所有自动演化暂停，证据暂存，等联网后由 reasoner 结算；
 *  - 断网已超时（>= 一周）：解锁，但只允许微量更改（见 evolutionMicroMode）。
 * 只有「配了云端、且确实断网（mode=degraded 且有 degradedSince）」才进入宽限判定 ——
 * 纯本机 / 只是聊天空闲超过 30 分钟都不会被误判成断网而锁死。
 */
export function evolutionLocked() {
  loadState();
  if (!cloudConfigured()) return false;
  if (_st.mode !== 'degraded' || !_st.degradedSince) return false;
  // 断网中：宽限期内锁死；超时解锁（进入微量模式）
  return !offlineTimedOut();
}

/** 微量更改模式：断网已超一周。本地 8B 太傻，只能做极小幅度调整，且禁止造工具 / 大动作。 */
export function evolutionMicroMode() {
  loadState();
  if (!cloudConfigured()) return false;
  if (_st.mode !== 'degraded' || !_st.degradedSince) return false;
  return offlineTimedOut();
}

// ---------------- 请求体清洗（Task 0.2） ----------------
//
// Ollama 专属参数在云端一律不认：num_ctx / keep_alive / options / think / format(json)…
// 带上去 DeepSeek 直接 400。这里用**白名单**造请求体，顺手再把显式传进来的 options 洗一遍，
// 两层保险（以后谁往调用里塞了什么本机参数，也不会漏到云端）。
const OLLAMA_ONLY = /^(num_ctx|num_gpu|num_thread|num_predict|num_batch|num_keep|keep_alive|options|think|format|mirostat|mirostat_eta|mirostat_tau|tfs_z|typical_p|top_k|repeat_last_n|repeat_penalty|template|raw|system)$/i;

/** 剔除 Ollama 专属参数（纯函数，可测） */
export function stripOllamaParams(params = {}) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (OLLAMA_ONLY.test(String(k))) continue;
    out[k] = v;
  }
  return out;
}

/** 只保留云端认识的 message 字段（role + 纯文本 content），其它一律丢掉 */
export function cleanMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({
      role: ['system', 'user', 'assistant'].includes(m.role) ? m.role : 'user',
      content: String(m.content),
    }));
}

/**
 * 造一个干净、合法的 OpenAI 兼容请求体（纯函数，可测）。
 * 注意：这里从不读取 soul.json.llm.options —— 那是本机 Ollama 的参数。
 */
export function sanitizeCloudBody({ model, messages, temperature, maxTokens, json = false, params = {} } = {}) {
  const extra = stripOllamaParams(params);
  const body = {
    model: String(model || ''),
    messages: cleanMessages(messages),
    stream: false,
  };
  const temp = Number(extra.temperature ?? temperature);
  if (Number.isFinite(temp)) body.temperature = Math.max(0, Math.min(2, temp));
  const mt = Number(extra.max_tokens ?? extra.maxTokens ?? maxTokens);
  if (Number.isFinite(mt) && mt > 0) body.max_tokens = Math.round(mt);
  if (json) body.response_format = { type: 'json_object' };
  return body;
}

// ---------------- 云端适配器（Adapter Pattern，任务六） ----------------
//
// 把「云端（DeepSeek OpenAI 兼容）特定的造请求体 / 解析响应 / 端点地址」从 askCloud 里剥离成适配器。
// 之后若要接第二个云端供应商，只写一个适配器对象，askCloud 一行不动。
const CLOUD_DEFAULT_CTX = 60000;
function cloudContextWindow(c) {
  const cfg = Number(c?.contextWindow) || 0;
  return cfg > 0 ? cfg : CLOUD_DEFAULT_CTX;
}

const CloudAdapter = {
  name: 'deepseek-cloud',
  endpoint: (baseUrl) => `${String(baseUrl || '').replace(/\/+$/, '')}/chat/completions`,
  build({ model, messages, temperature, maxTokens, json, params, c }) {
    return sanitizeCloudBody({ model, messages, temperature, maxTokens, json, params });
  },
  parse(data) {
    const msg = data?.choices?.[0]?.message || {};
    let text = llm.stripThink(String(msg.content || '')).trim();
    if (!text) {
      const rs = llm.stripThink(String(msg.reasoning_content || msg.reasoning || '')).trim();
      const parts = rs.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length) text = parts.slice(-3).join(' ').slice(0, 2000);
    }
    return text;
  },
};

// ---------------- 云端调用 ----------------
function isReasonerRole(role) {
  return role === 'reasoner' || role === 'judge' || role === 'deep';
}

function pickCloudModel(role) {
  const c = cfg();
  return isReasonerRole(role) ? c.reasonerModel : c.chatModel;
}

/** 云端超时/错误统一成可读的中文原因 */
function cloudError(status, bodyText) {
  const snippet = String(bodyText || '').replace(/\s+/g, ' ').slice(0, 160);
  if (status === 401) return { message: '鉴权失败（DEEPSEEK_API_KEY 无效或过期）', long: true };
  if (status === 402) return { message: '云端余额不足（请充值或降级本机）', long: true };
  if (status === 403) return { message: `无权限（HTTP 403 ${snippet}）`, long: true };
  if (status === 429) return { message: `被云端限流（HTTP 429 ${snippet}）`, long: false };
  if (status === 400) return { message: `请求被云端拒绝（HTTP 400 ${snippet}）`, long: false };
  return { message: `HTTP ${status} ${snippet}`, long: false };
}

/**
 * 直接请求云端（失败**抛出**，由调用方决定降级还是放弃）。
 * 演化结算用它：云端不成功就绝不本地凑一个结果去改人格（Task 5.1）。
 */
export async function askCloud(messages, opts = {}) {
  const c = cfg();
  if (c.enabled === false) throw new Error('云端已在 soul.json → cloud.enabled 关闭');
  if (!String(c.apiKey || '').trim()) throw new Error('没有配置 DEEPSEEK_API_KEY');
  const role = opts.role || 'chat';
  const model = opts.model || pickCloudModel(role);
  const cap = isReasonerRole(role) ? c.maxTokensReasoner : c.maxTokens;
  const asked = Number(opts.maxTokens);
  const maxTokens = Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
  const timeout = Math.max(1000, Number(opts.timeout) || (isReasonerRole(role) ? c.reasonerTimeoutMs : c.timeoutMs));
  // 【工业级重构 · 任务六】配置化 Token 预算裁剪：云端窗口虽大（默认 60k），仍按窗口收口历史，
  // 防止「换小模型 / 长对话」时上下文溢出（proactive，与本地 llm.trimMessages 同源）。
  const trimmed = llm.trimMessages(messages, { maxTokens, window: cloudContextWindow(c), reserve: 512 });
  // JSON Output（response_format）只有 deepseek-chat 支持；deepseek-reasoner 不支持该参数，
  // 带上会被云端 400。reasoner 的 JSON 靠提示词 + askCloudJSON 里的花括号解析兜住。
  const body = CloudAdapter.build({
    model, messages: trimmed,
    temperature: opts.temperature,
    maxTokens,
    json: !!opts.json && !isReasonerRole(role),
    params: opts.params,
    c,
  });
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(CloudAdapter.endpoint(c.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Error(`云端超时（>${timeout}ms）`);
    throw new Error(`云端连接失败（${String(e?.cause?.code || e?.message || e).slice(0, 120)}）`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const info = cloudError(res.status, text);
    const err = new Error(info.message);
    err.longCooldown = !!info.long;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  const text = CloudAdapter.parse(data);
  if (!text) throw new Error('云端返回空内容');
  return { text, model, ms: Date.now() - t0, cloud: true, usage: data.usage || null };
}

/** 云端 + JSON 解析（失败抛错） */
export async function askCloudJSON(messages, opts = {}) {
  const r = await askCloud(messages, { ...opts, json: true });
  const clean = String(r.text || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const m = clean.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch { /* 落到下面抛错 */ }
    }
    throw new Error(`云端返回的不是合法 JSON：${clean.slice(0, 120)}`);
  }
}

// ---------------- 显存让路（Task 1.3） ----------------
let _lastFreeAt = 0;
let _freeing = null;

/**
 * 走云端时让 Ollama 立刻卸掉本地聊天模型（显存只留给 bge-m3 跑向量检索）。
 *
 * 为什么是「卸掉已加载的」而不是「下一次请求带 keep_alive:0」：
 *   聊天模型按 llm.keepAlive 是常驻(-1) 的，下一次本地请求本来就轮不到它；
 *   发一条空 messages + keep_alive:0 的请求，Ollama 会立刻把它从显存搬走。
 * 异步 fire-and-forget：绝不拖慢云端请求（5 秒预算很紧）。
 */
export function freeLocalVramForCloud({ force = false } = {}) {
  const c = cfg();
  if (!c.releaseLocalVram) return Promise.resolve({ skipped: 'disabled' });
  // 10 分钟一次就够了：每次请求都卸模型会让本地模型在「云端 → 本地」之间反复冷加载。
  // 第一次走云端时立刻释放（这是 Task 1.3 的要求），之后 10 分钟内不再重复折腾。
  if (!force && Date.now() - _lastFreeAt < 10 * 60_000) return Promise.resolve({ skipped: 'recent' });
  _lastFreeAt = Date.now();
  if (_freeing) return _freeing;
  _freeing = (async () => {
    try {
      const r = await fetch(`${OLLAMA_ROOT}/api/ps`, { signal: AbortSignal.timeout(2500) });
      if (!r.ok) return { skipped: 'ollama-offline' };
      const d = await r.json().catch(() => ({}));
      // 只卸「按需大脑」，永驻小脑（companion/fast/judge/embed）一律保留：
      // 它们是端云协同的桥梁，每轮高频调用，卸载会触发每轮冷加载卡顿。
      const resident = llm.residentModelNames();
      const isResident = (n) => [...resident].some((rname) => {
        const L = String(n).toLowerCase(); return L === rname || L.startsWith(`${rname}:`);
      });
      const victims = (d.models || [])
        .map((m) => m.name)
        .filter((n) => n && !isResident(n));
      if (!victims.length) return { skipped: 'nothing-to-free' };
      await Promise.all(victims.map((name) => fetch(`${OLLAMA_ROOT}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, messages: [], keep_alive: 0 }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => {})));
      log('brain', `云端模式：已让 Ollama 释放 ${victims.length} 个按需模型（${victims.join('、')}），永驻小脑保留`);
      return { released: victims };
    } catch { return { skipped: 'error' }; } finally { _freeing = null; }
  })();
  return _freeing;
}

// ---------------- 统一入口：askBrain ----------------

/**
 * 双核大脑统一入口（Task 1.1）。
 *
 * 流程：云端（5 秒）→ 失败静默捕获 → 本机 Ollama（60 秒）→ 还失败返回 null（由调用方兜底话术）。
 * 返回值与 llm.chatSafe 一致：字符串 / null。路由信息用 lastRoute() 取，不改变现有调用方写法。
 *
 * @param {Array<{role,content}>} messages
 * @param {{role?:string, maxTokens?:number, temperature?:number, json?:boolean, timeout?:number, localTimeout?:number}} opts
 */
export async function askBrain(messages, opts = {}) {
  loadState();
  const c = cfg();
  const role = opts.role || 'chat';
  const t0 = Date.now();

  if (cloudConfigured()) {
    const cooling = Date.now() < _st.cooldownUntil;
    if (!cooling) {
      // 先释放显存（异步，不等它）：本地聊天模型常驻 5~6GB，不卸云端也跑不快
      void freeLocalVramForCloud();
      try {
        const r = await askCloud(messages, {
          role,
          maxTokens: opts.maxTokens,
          temperature: opts.temperature,
          json: opts.json,
          timeout: opts.timeout,
        });
        markOk(r.model, r.ms);
        _lastRoute = { cloud: true, model: r.model, ms: r.ms, at: Date.now(), role, usage: r.usage || null };
        log('brain', `云端 ${r.model} 应答 ${r.ms}ms（${role}，max_tokens=${Math.min(Number(opts.maxTokens) || (isReasonerRole(role) ? c.maxTokensReasoner : c.maxTokens), isReasonerRole(role) ? c.maxTokensReasoner : c.maxTokens)}）`);
        return r.text;
      } catch (e) {
        markFail(e, { longCooldown: !!e?.longCooldown });
        log('brain', `云端失败（${role}）：${e.message} → 降级本机`);
      }
    } else {
      // 冷却期不再逐条刷日志（每条消息都记一行会把 soul.log 淹掉），5 分钟提示一次
      if (Date.now() - _cooldownLogged > 5 * 60000) {
        _cooldownLogged = Date.now();
        log('brain', `云端冷却中（${Math.max(0, Math.round((_st.cooldownUntil - Date.now()) / 1000))}s），直接走本机`);
      }
    }
  }

  // ── 本机兜底：完全沿用旧链路（chatSafe 内还有「换模型 / fast 角色」两级再兜底） ──
  const localRole = role === 'reasoner' || role === 'judge' || role === 'deep'
    ? 'judge'
    : (role === 'fast' || role === 'companion' ? role : 'chat');
  // 纯本机部署保留旧版 120 秒超时（行为与旧版一致）；配了云端时，降级链路按 Task 1 的 60 秒
  const fallbackTimeout = cloudConfigured() ? c.localTimeoutMs : 120000;
  const localTimeout = Math.max(5000, Number(opts.localTimeout) || fallbackTimeout);
  let text = null;
  // Task 2（token 对齐）：配了云端且降级时，本机出口压到 400 —— 避免云端 300 与本机 900
  // 之间出现回复长度断崖；纯本机部署保持原样（900/1400），行为不变。
  const localMaxTokens = cloudConfigured()
    ? Math.min(Number(opts.maxTokens) || 400, 400)
    : (Number(opts.maxTokens) || 900);
  try {
    text = await llm.chatSafe(messages, {
      role: localRole,
      maxTokens: localMaxTokens,
      temperature: opts.temperature,
      json: !!opts.json,
      timeout: localTimeout,
    });
  } catch (e) {
    log('brain', `本机兜底也崩了：${e.message}`);
  }
  const ms = Date.now() - t0;
  _lastRoute = {
    cloud: false,
    model: null,
    ms,
    at: Date.now(),
    role,
    degraded: cloudConfigured() ? true : false,
    localRole,
  };
  if (!text) {
    log('brain', `本机也没答上来（${role}，${ms}ms）`);
    // Stage 3.4：本地无 Chat 模型（llm.roles.chat 为空）且云端也挂了 → 优雅降级话术（只对使用者说实话）
    if (!localChatConfigured()) return GRACE_NO_BRAIN;
  } else {
    log('brain', `本机兜底 ${localRole} 应答 ${ms}ms（${role}）`);
  }
  return text || null;
}

// ---------------- TTS 内存守护 + 无本地大模型路由 ----------------
//
// Stage 2.3：内存极度紧张（≥90%）且正在走云端时，主动暂停本机 TTS 语音克隆（F5/RVC），
// 把约 1.3GB 的显存/内存让出来。plugins/speech.mjs 在合成前读这个标志，命中就跳过模型语音、
// 退回系统 SAPI，不再 spawn 重量级 worker。判定用 os 直接算，不引 throttle 以避免耦合。
let _ttsSuspended = false;
/** 当前是否应暂停 TTS 语音克隆（供 plugins/speech.mjs 读取） */
export function isTtsSuspended() { return _ttsSuspended; }
function memPct() {
  try { const t = os.totalmem() || 0, f = os.freemem() || 0; return t ? Math.round((t - f) / t * 100) : 0; }
  catch { return 0; }
}
function evaluateTtsThrottle() {
  try {
    const should = isCloudUp() && memPct() >= 90;
    if (should !== _ttsSuspended) {
      const prev = _ttsSuspended;
      _ttsSuspended = should;
      // 状态翻转：通知语音模块真正杀掉/重启 F5/RVC worker，把 ~1.3GB 让出来
      try {
        if (should && typeof _onTtsSuspend === 'function') _onTtsSuspend();
        else if (!should && !prev && typeof _onTtsResume === 'function') _onTtsResume();
      } catch { /* 钩子失败不影响主流程 */ }
      log('brain', should
        ? `内存 ${memPct()}% 且走云端 → 暂停 TTS 语音克隆（F5/RVC），释放显存/内存`
        : `内存回落或云端降级 → 恢复 TTS 语音克隆`);
    }
  } catch { /* 评估失败不影响主流程 */ }
}

// 解耦钩子：语音模块在启动时注册「挂起/恢复」回调（engine 不反向依赖 plugins）。
// 内存≥90% 且走云端时，brain 调用 onSuspend 真正杀掉 F5/RVC worker；恢复时调用 onResume 重新预热。
let _onTtsSuspend = null;
let _onTtsResume = null;
export function onTtsGuard(handler) {
  if (handler && typeof handler === 'object') {
    if (typeof handler.onSuspend === 'function') _onTtsSuspend = handler.onSuspend;
    if (typeof handler.onResume === 'function') _onTtsResume = handler.onResume;
  }
}

// Stage 3.4：本地无 Chat 模型、云端也挂了时的优雅降级话术（只对使用者说实话，不编造）。
const GRACE_NO_BRAIN = '使用者，本地没装大脑，网络也断了，我暂时没法思考了';

/** 本地是否配置了 Chat 模型（llm.roles.chat 为空 = 无本地大脑，必须靠云端） */
export function localChatConfigured() {
  try { return !!String((soul().llm || {}).roles?.chat || '').trim(); }
  catch { return true; }  // 读不到配置就当本地可用，绝不阻断启动
}

/**
 * 路由合法性校验（Stage 3.3）：本地无 Chat 模型 且 无云端 Key → 致命错误。
 * 在 soul.mjs 启动时调用，未过校验直接 Fail-Fast（与 validate.mjs 同口径）。
 */
export function validateRouting() {
  const cloud = cloudConfigured();
  const local = localChatConfigured();
  if (!cloud && !local) {
    throw new Error('致命配置：llm.roles.chat 为空（无本地 Chat 模型）且未配置云端 Key，'
      + 'SoulEve 无法思考。请填入 DeepSeek Key（Soul.cmd cloud set）或在本地 Ollama 装一个 Chat 模型。');
  }
  return { cloud, local };
}

/**
 * 启动云端探活看门狗 + TTS 内存守护（Stage 1.2 / Stage 2.3）。
 *  · 云端看门狗：degraded 时每 5 分钟静默发一个 GET /user/balance（不计费、不消耗 LLM token），
 *    一旦 Ping 通立刻切回双核，并在日志打印「云端已恢复，切回双核模式」。
 *  · TTS 守护：每 30 秒评估一次内存 + 云端状态，按需挂起/恢复语音克隆。
 */
let _watchdogTimer = null;
let _ttsTimer = null;
export function startCloudWatchdog() {
  if (_watchdogTimer) return;
  // 启动即把当前降级态同步给 llm（让 resolveKeepAlive 立刻拿到正确策略，不必等第一次探活）
  try { llm.setCloudDegraded(isDegraded()); } catch { /* ignore */ }
  _watchdogTimer = setInterval(async () => {
    try {
      if (cloudConfigured() && isDegraded()) {
        const up = await probe({ force: true });
        if (up) log('brain', '云端已恢复，切回双核模式');
      }
    } catch { /* 探活失败静默 */ }
  }, 5 * 60 * 1000);
  _watchdogTimer.unref?.();
  _ttsTimer = setInterval(() => { try { evaluateTtsThrottle(); } catch { /* ignore */ } }, 30 * 1000);
  _ttsTimer.unref?.();
  evaluateTtsThrottle();
}

// ---------------- 探活 / 状态 ----------------
let _probeAt = 0;

/**
 * 轻量探活：GET /user/balance（不消耗 token、不计费）。
 * 用途：演化结算前确认真的联网了；启动/巡检时知道要不要从 degraded 切回 cloud。
 */
export async function probe({ force = false } = {}) {
  loadState();
  const c = cfg();
  if (!cloudConfigured()) return false;
  if (!force && Date.now() - _probeAt < 60_000) return isCloudUp();
  _probeAt = Date.now();
  try {
    const r = await fetch(`${c.baseUrl}/user/balance`, {
      headers: { authorization: `Bearer ${c.apiKey}` },
      signal: AbortSignal.timeout(c.probeTimeoutMs),
    });
    if (!r.ok) {
      const info = cloudError(r.status, await r.text().catch(() => ''));
      const e = new Error(info.message);
      e.longCooldown = !!info.long;
      throw e;
    }
    markOk('balance-probe', 0);
    return true;
  } catch (e) {
    markFail(e, { longCooldown: !!e?.longCooldown });
    return false;
  }
}

/** 给 /status 与 cli 看的摘要（不含密钥明文） */
export function status() {
  loadState();
  const c = cfg();
  const configured = cloudConfigured();
  return {
    enabled: c.enabled !== false,
    configured,
    baseUrl: c.baseUrl,
    chatModel: c.chatModel,
    reasonerModel: c.reasonerModel,
    mode: !configured ? 'local' : (isCloudUp() ? 'cloud' : 'degraded'),
    cloudUp: isCloudUp(),
    degraded: isDegraded(),
    evolutionLocked: evolutionLocked(),
    lastOkAt: _st.lastOkAt,
    degradedSince: _st.degradedSince,
    lastError: _st.lastError,
    lastRoute: _lastRoute,
    timeouts: { cloudMs: c.timeoutMs, reasonerMs: c.reasonerTimeoutMs, localMs: c.localTimeoutMs },
    maxTokens: { chat: c.maxTokens, reasoner: c.maxTokensReasoner },
  };
}

/** 测试 / 手动修复用：把路由状态重置成「还没试过」，并强制下次 loadState 重新读盘 */
export function resetState() {
  _st.mode = null;
  _st.degradedSince = null;
  _st.lastOkAt = null;
  _st.cooldownUntil = 0;
  _st.lastError = '';
  _loaded = false;   // 关键：清掉缓存，下次 loadState 才会重新读磁盘上的 brain-state.json
}
