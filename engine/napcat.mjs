// NapCat WebUI 的最小客户端。
//
// 为什么单独拆一个文件：以前 Soul 完全拿不到 NapCat 的控制权，
// 只能靠「重启 QQ」这种笨办法，而每次重启都会把 QQ 的本地登录态弄坏一次
// —— 这就是「重启后经常失效」的根因。拿到控制权之后，登录可以在线做，
// 不用再杀 QQ。
//
// 鉴权有个坑：新版 NapCat 是两步鉴权 —— 先用 token 换一张签名凭证（Credential），
// 再用凭证调业务接口。而且换凭证时提交的是 sha256(token + ".napcat")，
// 不是 token 原文。这两点没对上就永远是 Unauthorized。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { paths } from './env.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** 固定 WebUI 密钥：启动时用 NAPCAT_WEBUI_SECRET_KEY 注入，Soul 这边用同一个值即可，
 *  不用每次重启都去日志里抓随机密码。 */
export const WEBUI_SECRET = 'soul-local-2026';

const CONSOLE_LOG = path.join(ROOT, 'Logs', 'napcat-console.log');

/** webui.json 的位置由环境探测给出，换电脑不用改代码 */
function cfgPath() {
  try {
    const p = paths().napcatDir;
    if (p) return path.join(p, 'config', 'webui.json');
  } catch { /* ignore */ }
  return path.join(os.homedir(), '.dsh', 'qq-bridge', 'napcat', 'framework', 'config', 'webui.json');
}

function readCfgToken() {
  try { return String(JSON.parse(fs.readFileSync(cfgPath(), 'utf8')).token || '').trim(); } catch { return ''; }
}

/** 兜底：从 NapCat 自己的控制台日志里抓它启动时打印的那个 token */
function readConsoleToken() {
  try {
    const txt = fs.readFileSync(CONSOLE_LOG, 'utf8');
    const m = [...txt.matchAll(/WebUi Token:\s*([0-9a-zA-Z_-]+)/g)];
    return m.length ? m[m.length - 1][1] : '';
  } catch { return ''; }
}

/** 把响应体解析成对象，并带上 HTTP 状态码 —— 鉴权失败需要靠 401/403 才能可靠识别。 */
function parseReply(buf, status) {
  let j;
  try { j = JSON.parse(buf); } catch { j = { code: -1, message: buf.slice(0, 200) }; }
  if (!j || typeof j !== 'object') j = { code: -1, message: String(j) };
  return { ...j, __http: status };
}

function post(port, urlPath, body, headers = {}) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(parseReply(buf, res.statusCode)));
    });
    req.on('error', () => resolve({ code: -1, __http: 0, message: 'connect error' }));
    req.on('timeout', () => { req.destroy(); resolve({ code: -1, __http: 0, message: 'timeout' }); });
    req.end(data);
  });
}

function get(port, urlPath, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: 10000, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(parseReply(buf, res.statusCode)));
    });
    req.on('error', () => resolve({ code: -1, __http: 0, message: 'connect error' }));
    req.on('timeout', () => { req.destroy(); resolve({ code: -1, __http: 0, message: 'timeout' }); });
    req.end();
  });
}

/** QQ/NapCat 一重启，旧 Credential 立即作废，但 credCache 还认为它「50 分钟内有效」。
 *  没有这个判断，之后所有自愈接口都吃 401，表现就是「NapCat 又拉不起来」。 */
function isAuthFailure(r) {
  const st = Number(r?.__http || 0);
  if (st === 401 || st === 403) return true;
  return /unauthorized|forbidden|invalid\s*(token|credential)|(token|credential)\s*(expired|invalid)/i.test(String(r?.message || ''));
}

function clean(r) { if (r && typeof r === 'object') delete r.__http; return r; }

let credCache = { at: 0, cred: '', token: '' };

/** 用 token 换凭证。token 有三个来源：固定密钥 → 配置文件 → 控制台日志，逐个试。 */
export async function credential(port = 6099) {
  if (credCache.cred && Date.now() - credCache.at < 50 * 60 * 1000) return credCache.cred;
  const candidates = [WEBUI_SECRET, readCfgToken(), readConsoleToken()].filter(Boolean);
  for (const t of candidates) {
    const hash = crypto.createHash('sha256').update(t + '.napcat').digest('hex');
    const r = await post(port, '/api/auth/login', { hash });
    const c = r?.data?.Credential;
    if (c && r?.code === 0) {
      credCache = { at: Date.now(), cred: c, token: t };
      return c;
    }
  }
  return '';
}

export async function api(urlPath, body, port = 6099) {
  let c = await credential(port);
  if (!c) return { code: -1, message: '拿不到 NapCat 凭证（QQ 可能没带 NapCat 启动）' };
  let r = await post(port, urlPath, body || {}, { Authorization: `Bearer ${c}` });
  if (isAuthFailure(r)) {
    // 凭证失效 → 丢掉缓存重新换一张，再试一次。只重试一次，别在 NapCat 真挂时死等。
    credCache = { at: 0, cred: '', token: '' };
    c = await credential(port);
    if (c) r = await post(port, urlPath, body || {}, { Authorization: `Bearer ${c}` });
  }
  return clean(r);
}

export async function apiGet(urlPath, port = 6099) {
  let c = await credential(port);
  if (!c) return { code: -1, message: '拿不到 NapCat 凭证' };
  let r = await get(port, urlPath, { Authorization: `Bearer ${c}` });
  if (isAuthFailure(r)) {
    credCache = { at: 0, cred: '', token: '' };
    c = await credential(port);
    if (c) r = await get(port, urlPath, { Authorization: `Bearer ${c}` });
  }
  return clean(r);
}

/** 当前登录的账号；未登录则 uin 为空 */
export async function loginInfo() {
  const r = await api('/api/QQLogin/GetQQLoginInfo');
  const d = r?.data || {};
  return { uin: String(d.uin || '').trim(), nick: String(d.nick || '').trim(), online: !!d.online, raw: r };
}

export async function loginStatus() {
  const r = await api('/api/QQLogin/CheckLoginStatus');
  const d = r?.data || {};
  return {
    isLogin: !!d.isLogin,
    phase: String(d.loginPhase || ''),
    qrcodeurl: String(d.qrcodeurl || ''),
    error: String(d.loginError || ''),
    coreReady: !!d.coreReady,
  };
}

/** 用本地已存的登录态免扫码登录（最温和，不惊动腾讯风控） */
export async function quickLogin(uin) {
  return api('/api/QQLogin/SetQuickLogin', { uin: String(uin) });
}

/** 刷新登录二维码，返回二维码 URL（给使用者扫） */
export async function refreshQRCode() {
  return api('/api/QQLogin/RefreshQRcode', {});
}

/** 本机上存过登录态的账号列表 */
export async function quickLoginList() {
  const r = await api('/api/QQLogin/GetQuickLoginListNew', {});
  const arr = Array.isArray(r?.data) ? r.data : [];
  return arr.map((x) => ({ uin: String(x.uin || ''), nick: String(x.nickName || ''), isQuickLogin: !!x.isQuickLogin }));
}

/** OneBot 的 HTTP / WS 有没有开（= 是否真的接管成功） */
export async function onebotReady(port = 3000) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/get_login_info', method: 'POST', timeout: 4000,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dsh-pet-bridge' } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let ok = false; try { ok = JSON.parse(buf)?.status === 'ok'; } catch { /* ignore */ } resolve(ok); });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end('{}');
  });
}

// ---------- 登录动作闸门（2026-11-08）----------
//
// 使用者反馈「QQ 阶段性断联」，怀疑是检测登录态的程序把它弄掉的。查下来：
// GetQQLoginInfo / CheckLoginStatus 在 NapCat 里都是纯读，本身无害；真正有副作用的是
// SetQuickLogin（= 用本地票据重新发起一次登录）和 RefreshQRcode（= 重置登录流程）。
// 只要「3000 端口抖一下 → 误判停在登录页 → 再发一次登录」，腾讯就可能把**当前在线的**
// 会话作废，回一句「你的账号当前登录已失效」。这跟阶段性掉线对得上。
//
// 所以所有自动登录动作收口到这里，三道闸：
//   ① 有在线证据（NapCat selfInfo.online / OneBot 3000 已起）→ 一律不重新登录；
//   ② 两次登录动作至少隔 qq.loginMinGapMs（默认 10 分钟，落盘跨重启有效）；
//   ③ 每次尝试（含被拦的）写 Logs/qq-login-audit.jsonl，下次能按时间对账。
// 原始 quickLogin()/refreshQRCode() 保留，手动入口和 CLI 照旧能调。
const LOGIN_GUARD_FILE = path.join(ROOT, 'Gate', 'qq-login-guard.json');
const LOGIN_AUDIT_FILE = path.join(ROOT, 'Logs', 'qq-login-audit.jsonl');

function loginCfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'))?.qq || {}; }
  catch { return {}; }
}
function readGuard() {
  try { return JSON.parse(fs.readFileSync(LOGIN_GUARD_FILE, 'utf8')) || {}; } catch { return {}; }
}
function auditLogin(row) {
  try {
    fs.mkdirSync(path.dirname(LOGIN_AUDIT_FILE), { recursive: true });
    fs.appendFileSync(LOGIN_AUDIT_FILE, JSON.stringify({ at: Date.now(), ...row }) + '\n', 'utf8');
  } catch { /* 审计写不了不影响主流程 */ }
}
function markLogin(action) {
  const g = { ...readGuard(), at: Date.now(), action };
  try {
    fs.mkdirSync(path.dirname(LOGIN_GUARD_FILE), { recursive: true });
    fs.writeFileSync(LOGIN_GUARD_FILE, JSON.stringify(g), 'utf8');
  } catch { /* ignore */ }
}

/** 现在到底有没有「已经在线、不该再登录」的证据 */
export async function onlineEvidence() {
  try {
    const info = await loginInfo();
    if (info.online === true) return { online: true, how: 'NapCat selfInfo.online' };
  } catch { /* 读不到就再看 OneBot */ }
  if (await onebotReady(3000)) return { online: true, how: 'OneBot 3000 已就绪' };
  return { online: false, how: '' };
}

/** 纯函数：拿到证据后，该不该发起登录动作。抽出来是为了单测，也方便以后复用。 */
export function loginDecision({ online = false, lastAt = 0, now = Date.now(), minGapMs = 10 * 60_000, force = false } = {}) {
  if (online) return { allow: false, reason: '账号在线 → 不重新登录' };
  if (!force && lastAt && now - lastAt < minGapMs) {
    return { allow: false, reason: `冷却中（还需 ${Math.ceil((minGapMs - (now - lastAt)) / 1000)} 秒）` };
  }
  return { allow: true, reason: '无在线证据且已过冷却' };
}

/** 自动登录的唯一入口。返回原始 api 结果，或 { __guarded:true, message } 表示被闸门拦下。 */
export async function guardedQuickLogin(uin, why = 'auto', opts = {}) {
  const minGap = Math.max(0, Number(loginCfg().loginMinGapMs ?? 10 * 60_000));
  const ev = await onlineEvidence();
  const d = loginDecision({ online: ev.online, lastAt: Number(readGuard().at) || 0, minGapMs: minGap, force: !!opts.force });
  if (!d.allow) {
    auditLogin({ action: 'SetQuickLogin', uin: String(uin), why, allowed: false, reason: `${d.reason}${ev.online ? `（${ev.how}）` : ''}` });
    return { code: -1, __guarded: true, message: d.reason };
  }
  markLogin('SetQuickLogin');
  auditLogin({ action: 'SetQuickLogin', uin: String(uin), why, allowed: true, reason: d.reason });
  return quickLogin(uin);
}

/** 刷新二维码会重置登录流程，同样别在在线时乱调。 */
export async function guardedRefreshQRCode(why = 'auto') {
  const ev = await onlineEvidence();
  if (ev.online) {
    auditLogin({ action: 'RefreshQRcode', why, allowed: false, reason: `在线（${ev.how}）→ 不重置登录流程` });
    return { code: -1, __guarded: true, message: `QQ 在线（${ev.how}），不刷新二维码` };
  }
  auditLogin({ action: 'RefreshQRcode', why, allowed: true, reason: '无在线证据' });
  return refreshQRCode();
}

/** 给 /status 看：最近一次登录动作、冷却还剩多久 */
export function loginGuardStatus() {
  const minGap = Math.max(0, Number(loginCfg().loginMinGapMs ?? 10 * 60_000));
  const g = readGuard();
  const left = g.at ? Math.max(0, minGap - (Date.now() - Number(g.at))) : 0;
  return { lastAction: g.action || null, lastAt: g.at || 0, minGapMs: minGap, cooldownLeftSec: Math.ceil(left / 1000) };
}

/**
 * 一站式：能自动登录就自动登录，不能就把二维码交出来让人扫。
 *
 * 必须比对「登上的号是不是目标号」—— 只看「有没有登录」会把使用者的大号
 * 当成 AI 小号，然后就一直傻等 OneBot（大号没配 OneBot，永远不会开）。
 */
export async function ensureLogin(uin, why = 'ensureLogin', opts = {}) {
  const target = String(uin || '').trim();
  const info = await loginInfo();
  if (info.uin) {
    if (!target || info.uin === target) return { ok: true, how: 'already', uin: info.uin };
    return { ok: false, how: 'wrong-account', uin: info.uin, nick: info.nick,
      message: `QQ 现在登的是 ${info.uin}（${info.nick}），不是 AI 小号 ${target}。请在 QQ 里切换账号到小号登录一次。` };
  }
  // 2026-11-08：WebUI 有时会「账号在线却读不到 uin」（登录流程状态被清了）。
  // 旧代码把这种情况当成没登录，立刻 SetQuickLogin 再登一次 → 腾讯把在线会话作废。
  // 这里先认在线证据：真的在线就什么都不做，交给上层等 OneBot 自己起来。
  if (info.online === true || await onebotReady(3000)) {
    auditLogin({ action: 'ensureLogin', why, allowed: false, reason: '账号在线但 WebUI 没给 uin → 不重登' });
    return { ok: true, how: 'online', uin: target, message: '账号在线，只是 WebUI 暂时没报出账号，不需要重新登录' };
  }

  const list = await quickLoginList();
  const hit = list.find((x) => x.uin === target && x.isQuickLogin);
  if (hit) {
    const r = await guardedQuickLogin(target, why, opts);
    if (r.__guarded) return { ok: false, how: 'guarded', message: r.message };
    // 等几秒让登录流程跑完
    await new Promise((r2) => setTimeout(r2, 8000));
    const after = await loginInfo();
    if (after.uin === target) return { ok: true, how: 'quick', uin: target };
    // 快速登录失败（网络慢/登录态失效）：主动刷新二维码，避免旧码过期扫不出来
    const qr = await guardedRefreshQRCode(`${why}:quick-failed`).catch(() => null);
    const qrUrl = qr?.data?.qrcodeurl || '';
    const st = await loginStatus().catch(() => ({}));
    return { ok: false, how: 'quick-failed', message: r?.message || st.error || '快速登录失败（本地登录态可能已失效）', qrcode: qrUrl || st.qrcodeurl };
  }

  // 没有可用登录态：给二维码
  const st = await loginStatus();
  const qr = await guardedRefreshQRCode(`${why}:need-scan`).catch(() => null);
  const url = qr?.data?.qrcodeurl || st.qrcodeurl || '';
  return { ok: false, how: 'need-scan', qrcode: url, message: '本机没有小号的可用登录态，需要扫一次码' };
}
