// 云端连通性探针（独立、零副作用、不 import engine/brain.mjs 以免触发后台行为）。
//
// 用途：查明「云端降级」到底是哪一种真凶——
//   A) 没配 Key / Key 文件不存在         → 根本没资格打云端
//   B) Key 失效（HTTP 401/402/403）      → DeepSeek 拒绝鉴权
//   C) 限流（HTTP 429）                  → 额度/频率问题
//   D) 请求被拒（HTTP 400）              → 请求体非法（如 max_tokens 之类）
//   E) 网络层失败（DNS/超时/连接拒绝）   → 本机到 api.deepseek.com 不通
//   F) HTTP 200 但返回空内容             → 走到了 askCloud 抛「云端返回空内容」那条
//
// 跑法：node Tools/probe-cloud.mjs
// 输出：每一步的真实 HTTP 状态码、耗时、响应头、响应体（脱敏后）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const KEY_FILE = path.join(ROOT, 'Gate', 'deepseek-key.txt');

function readKey() {
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; }
}
function mask(k) {
  if (!k) return '(空)';
  return k.length <= 8 ? `${k.slice(0, 2)}***` : `${k.slice(0, 3)}***${k.slice(-4)}`;
}

function loadCfg() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8')).cloud || {}; } catch {}
  const envK = process.env.DEEPSEEK_API_KEY || '';
  const fileK = readKey();
  const cfgK = String(raw.apiKey || '').trim();
  const apiKey = envK || fileK || cfgK;
  const baseUrl = (process.env.DEEPSEEK_BASE_URL || raw.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const chatModel = process.env.DEEPSEEK_CHAT_MODEL || raw.chatModel || 'deepseek-chat';
  return {
    enabled: raw.enabled !== false,
    apiKey,
    source: envK ? 'env' : fileK ? 'Gate/deepseek-key.txt' : cfgK ? 'soul.json' : 'none',
    baseUrl,
    chatModel,
    timeoutMs: Math.max(1000, Number(raw.timeoutMs) || 5000),
    probeTimeoutMs: Math.max(1000, Number(raw.probeTimeoutMs) || 3000),
  };
}

const log = (...a) => console.log(...a);

async function step(name, fn) {
  log(`\n── ${name} ──`);
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`   结果：${r.summary}（${Date.now() - t0}ms）`);
    if (r.detail) log(r.detail);
    return r;
  } catch (e) {
    log(`   异常：${e.message}（${Date.now() - t0}ms）`);
    return { summary: '异常:' + e.message };
  }
}

async function main() {
  const c = loadCfg();
  log('=== SoulEve 云端连通性探针 ===');
  log(`启用开关 cloud.enabled : ${c.enabled}`);
  log(`Key 来源              : ${c.source}`);
  log(`Key（脱敏）           : ${mask(c.apiKey)}`);
  log(`baseUrl              : ${c.baseUrl}`);
  log(`chatModel            : ${c.chatModel}`);

  // —— 步骤 1：Key 是否存在 ——
  const keyStep = await step('步骤1 · Key 可用性', () => {
    if (!c.apiKey) {
      return { summary: '未配置 Key（none）', detail: 'cloud.apiKey 为空、Gate/deepseek-key.txt 不存在、环境变量也未设。→ 根本没资格打云端（走纯本机）。' };
    }
    if (!/^sk-[A-Za-z0-9]{20,64}$/.test(c.apiKey)) {
      return { summary: 'Key 格式可疑', detail: `读到 ${mask(c.apiKey)}，但不符合 ^sk-[A-Za-z0-9]{20,64}$。可能是粘贴混进了控制字符/换行。建议 Soul.cmd cloud set 重新粘贴。` };
    }
    return { summary: 'Key 已就绪', detail: `格式合规：${mask(c.apiKey)}（来源 ${c.source}）` };
  });

  if (!c.enabled) {
    log('\ncloud.enabled=false → 云端被显式关闭，所有请求都会走本机。无需继续探测。');
    return;
  }
  if (!c.apiKey) {
    log('\n没有 Key → 这就是「降级」的唯一原因：从未启用云端。补一个 Key 即可切回双核。');
    return;
  }

  // —— 步骤 2：鉴权 Ping（GET /user/balance，不计费、不消耗 token）——
  const balance = await step('步骤2 · 鉴权 Ping（GET /user/balance）', async () => {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(`${c.baseUrl}/user/balance`, {
        headers: { authorization: `Bearer ${c.apiKey}` },
        signal: AbortSignal.timeout(c.probeTimeoutMs),
      });
    } catch (e) {
      const code = e?.cause?.code || e?.name || '';
      return { summary: `网络层失败（${code}）`, detail: `无法到达 ${c.baseUrl}。DNS 解析失败 / 被墙 / 代理不通 / 本地断网。code=${code} message=${e.message}` };
    }
    const text = await res.text().catch(() => '');
    let parsed = '';
    try { parsed = JSON.stringify(JSON.parse(text), null, 2); } catch { parsed = text; }
    const head = [...res.headers.entries()].map(([k, v]) => `     ${k}: ${v}`).join('\n');
    let verdict = '';
    if (res.status === 200) verdict = '鉴权通过，云端账户可达。';
    else if (res.status === 401) verdict = '⛔ HTTP 401：Key 失效或过期。→ 这就是降级真凶之一，需要换 Key。';
    else if (res.status === 402) verdict = '⛔ HTTP 402：额度/余额不足。→ 需要充值。';
    else if (res.status === 403) verdict = '⛔ HTTP 403：无权限（可能 Key 类型不对或被限区域）。';
    else if (res.status === 429) verdict = '⚠️ HTTP 429：被限流（额度或频率）。';
    else verdict = `⚠️ 其它状态码 ${res.status}。`;
    return { summary: `HTTP ${res.status}`, detail: `   响应头：\n${head}\n   响应体：\n${parsed.slice(0, 1200)}\n   ${verdict}` };
  });

  // —— 步骤 3：真实推理请求（极小的 max_tokens，验证「200 但空内容」这条）——
  await step('步骤3 · 真实推理请求（POST /chat/completions，max_tokens=16）', async () => {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(`${c.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.apiKey}` },
        body: JSON.stringify({
          model: c.chatModel,
          messages: [{ role: 'user', content: '说一个字：好' }],
          stream: false,
          max_tokens: 16,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(c.timeoutMs),
      });
    } catch (e) {
      const code = e?.cause?.code || e?.name || '';
      return { summary: `网络层失败（${code}）`, detail: `实际推理请求也打不通。code=${code} message=${e.message}` };
    }
    const text = await res.text().catch(() => '');
    let parsed = '';
    try { parsed = JSON.stringify(JSON.parse(text), null, 2); } catch { parsed = text; }
    let verdict = '';
    if (res.status === 200) {
      const msg = JSON.parse(text || '{}')?.choices?.[0]?.message?.content || '';
      if (msg.trim()) verdict = `✅ 云端推理正常，返回内容「${msg.trim().slice(0, 40)}」。说明降级真凶是间歇性的，或根因在别处。`;
      else verdict = '⛔ HTTP 200 但内容为空 → 这正是 askCloud 抛「云端返回空内容」的那条！说明 DeepSeek 虽返回 200，但 choices[0].message.content 为空（可能被内容过滤 / 模型异常 / 上游限流返回占位）。';
    } else if (res.status === 400) verdict = '⚠️ HTTP 400：请求体被拒。检查 max_tokens/模型名/参数。';
    else if (res.status === 401) verdict = '⛔ HTTP 401：Key 失效。';
    else if (res.status === 429) verdict = '⚠️ HTTP 429：限流。';
    else verdict = `⚠️ 其它状态码 ${res.status}。`;
    return { summary: `HTTP ${res.status}`, detail: `   耗时 ${Date.now() - t0}ms\n   响应体：\n${parsed.slice(0, 1400)}\n   ${verdict}` };
  });

  log('\n=== 结论速查 ===');
  log('· 若步骤2/3 是 401/402/403 → 换 Key / 充值（软件层无法自愈，需使用者操作）');
  log('· 若步骤2/3 是网络层失败 → 查本机网络/代理/DNS（SoulEve 的探活会自动恢复，无需手动）');
  log('· 若步骤3 是 200 但空内容 → 云端上游异常，通常短暂；配合 brain.mjs 的 5 分钟探活会自动切回');
  log('· 若完全没有 Key → 用 Soul.cmd cloud set 写入 Gate/deepseek-key.txt');
}

main().then(() => process.exit(0)).catch((e) => { console.error('探针崩溃：', e); process.exit(1); });
