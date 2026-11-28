// QQ 收发（OneBot 11）—— Soul 自己的嘴和耳朵。
//
// 为什么要有这个文件：以前消息的收发在外部桥接脚本里，
// 那是往期版本留下的一大坨脚本——它自己又去拉守护、AI、学习器、静音器，
// Soul 只是被它调用的一个聊天接口。结果是「Soul 明明在跑，QQ 却不回」：
// 真正管 QQ 的是另一个进程，它挂了、没连上、连错号，Soul 一概不知道。
//
// 现在收和发都搬进 Soul：连 NapCat 的 OneBot（3001 收事件 / 3000 发消息），
// 收到消息直接进意识核心，想好了自己发出去。少一个进程，少一层不知道。
//
// 依赖：零（用 Node 自带的 WebSocket 与 fetch），整个文件夹拷到哪都能跑。
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, log, ROOT, soul as soulCfg } from './store.mjs';
import * as license from './license.mjs';
import { splitForSend, msgLimit, stripSegmentTags, stripEmotionTags } from './msg.mjs';
import * as mode from './mode.mjs';
import * as memory from './memory.mjs';
import * as voicemode from './voicemode.mjs';
import * as reply from './reply.mjs';
import * as intent from './intent.mjs';
import * as stickers from './stickers.mjs';
import * as utterance from './utterance.mjs';
import * as burst from './burst.mjs';
import * as chemical from './chemical.mjs';

const CFG_REL = 'qq.json';

const DEFAULTS = {
  _doc: 'QQ 接入设置。onebot 指向 NapCat 的 OneBot 端口；master 是使用者的大号（永远优先回复）；self 是 AI 小号——这两个号不写死在代码里，统一走 qq.json。access 控制谁的话要接：private/group 的 mode 可以是 all（都回）／allowlist（只回白名单）／at（群里只回 @我的）／off（不回）。',
  enabled: true,
  master: '',
  self: '',
  onebot: { wsUrl: 'ws://127.0.0.1:3001', http: 'http://127.0.0.1:3000', token: 'dsh-pet-bridge' },
  access: { private: { mode: 'all', allow: [] }, group: { mode: 'at', allow: [] } },
  historyRounds: 8,
  replyGapMs: 400,
  proactive: {
    _doc: '主动找使用者说话。enabled 开/关；minGapMinutes 两次主动之间至少隔多少分钟（使用者定的上限是「至多一小时一次」，所以默认 60）；quietMinutes 使用者刚说过话之后先安静多久；hours 是一天里允许主动说话的时段（[起, 止]，24 小时制）。被动回复不受任何限制，随时都回。注意：一小时只是「上限」——发不发、发什么由 Soul 的念头回路按期望程度决定，到点不一定发（只有好奇/正点承诺/刚学到有意思的东西才真正开口）。',
    enabled: true,
    minGapMinutes: 60,
    quietMinutes: 15,
    // [SKIP] 之后先安静多久再给模型一次「要不要开口」的机会。
    // 不设的话 5 分钟轮询会让模型每 5 分钟被问一遍，白烧资源也显得很焦虑。
    skipRetryMinutes: 30,
    hours: [9, 23],
  },
  _reserved: {
    _doc: '预留接口，暂时用不上但先留着：以后要接图片理解、语音转写，走这里。',
    visionOnImage: false,
    asrOnRecord: false,
    proactiveEnabled: true,
    proactiveMinGapMinutes: 60,
  },
};

export function cfg() {
  const c = readJSON(CFG_REL, null) || {};
  // 大号/小号：qq.json 明文（老部署兼容）→ 授权加密存储（Gate/qq-enc.json）→ 空（待配置）。
  // 以前这里写死了两个真实 QQ 号：拷代码就能看到，且换部署没法自主设定。已删。
  const acc = license.qqAccounts();
  return {
    ...DEFAULTS,
    ...c,
    master: c.master || acc.master || '',
    self: c.self || acc.self || '',
    onebot: { ...DEFAULTS.onebot, ...(c.onebot || {}) },
    access: { ...DEFAULTS.access, ...(c.access || {}) },
    _reserved: { ...DEFAULTS._reserved, ...(c._reserved || {}) },
    // 老配置只有 _reserved.proactiveEnabled，新配置有 proactive 段：都认，新段优先
    proactive: { ...DEFAULTS.proactive, ...(c.proactive || {}),
      ...(c.proactive ? {} : { enabled: !!(c._reserved?.proactiveEnabled ?? DEFAULTS.proactive.enabled),
                               minGapMinutes: Number(c._reserved?.proactiveMinGapMinutes) || DEFAULTS.proactive.minGapMinutes }) },
  };
}

export function save(patch) {
  const next = { ...cfg(), ...(patch || {}) };
  // 账号不在 save 里落盘：启用了部署授权时 cfg() 解密出的账号若在这里写回，
  // 等于把密文存储旁路成了明文。改账号走 setAccounts（未启用授权）
  // 或 license.setQQAccounts（启用了授权，且必须高级授权机）。
  if (!patch || patch.master === undefined) delete next.master;
  if (!patch || patch.self === undefined) delete next.self;
  writeJSON(CFG_REL, next);
  return next;
}

// ---------- 异地登录检测（2026-10-28 需求；2026-10-29 加第二证据） ----------
// 小号在别的设备登录会把本机 OneBot 挤掉线。断线（之前真连上过）时记一个
// 「疑似异地」标记，重连成功后第一时间发 QQ 通知使用者大号，等使用者亲口确认才清；
// 使用者回「锁定」则直接拉下 QQ 接管闸（复用 Gate/QQPAUSE 机制）。
//
// 【第二证据 · A3】以前只有一条线索：「断线 + 之前连上过」——网络抖动也会触发，误报。
// NapCat 实际上把 QQ 客户端的掉线原因原样报上来（OneBot notice 事件
// notice_type = "bot_offline"，tag = 原因标题，message = 详情），
// 里面会明写「你的账号在其他设备登录」这类话。有了它就能分两档说话：
//   实锤档 = 客户端自己说了是别的设备；推测档 = 只是断了线，原因不明。
const REMOTE_KICK_RE = /(其他设备|其它设备|其他地点|异地|被挤|挤下|异地登录|登录环境异常|手机|平板)/;
const REMOTE_ALERT_REL = 'Gate/qq-remote-alert.json';
let remoteAlertCache = null;

function loadRemoteAlert() {
  if (remoteAlertCache) return remoteAlertCache;
  remoteAlertCache = readJSON(REMOTE_ALERT_REL, null);
  return remoteAlertCache;
}

function saveRemoteAlert(a) {
  remoteAlertCache = a;
  try {
    if (a) writeJSON(REMOTE_ALERT_REL, a);
    else fs.unlinkSync(path.join(ROOT, REMOTE_ALERT_REL));
  } catch { /* 标记写不进也不影响主流程 */ }
}

// 只清掉过期 / 纯抖动的旧标记，避免留到下次；有效标记保留给「锁定」闸。
// 不发消息、不写 notifiedAt、不读 output.offlineNotice。
function clearStaleRemoteAlert() {
  const a = loadRemoteAlert();
  if (!a) return;
  const why = a.reason ? `${a.reason.tag || ''} ${a.reason.message || ''}`.trim() : '';
  const security = !!a.confirmed || /登录已失效|登录失效|重新登录/.test(why);
  const downMs = a.at ? Math.max(0, Date.now() - a.at) : 0;
  if (!security && (downMs > 2 * 60 * 60 * 1000 || downMs < 60 * 1000)) {
    saveRemoteAlert(null);
    log('qqbot', '掉线标记已清理（过期/抖动）；重连静默，不发通知');
  }
}

const port = () => Number(soulCfg().service?.port) || 3099;
const token = () => String(soulCfg().service?.token || '');

// ---------- 久别重连：只登记「招呼候选」，不直接发消息 ----------
// 2026-11-14：WS 连上后完全静默 —— 不打招呼、不补发掉线/安全提醒。
// 「登录即发言」是 QQ 风控最敏感的行为模式，被踢后重连尤其容易再次触发。
//
// 招呼本身没有删掉，而是降级成主动对话框架里的**一个候选念头**：
//   onopen 只在「确实离线够久」时记一个标记 → proactive() 到点把它当作 hint
//   交给 /speak → planProactive → openloops.decideProactive（[SKIP] 可自由否决）
//   → 模型自己写一句自然的开场白。时段 / 间隔 / 安静期 / 游戏态等闸门全部沿用。
// 换句话说：重连不再产生任何消息，招呼只可能在「本来就该主动说话」的那一刻出现。

const GREETING_MIN_OFFLINE_MS = () =>
  Math.max(5, Number(soulCfg().output?.onlineNoticeMinOfflineMinutes) || 30) * 60 * 1000;

// 候选念头的有效期：隔太久就别再拿「刚回来」当话头了（例如隔夜开机）。
const GREETING_HINT_TTL_MS = 30 * 60 * 1000;

const GREETING_HINT = '你刚重新连上线，隔了一阵没和使用者说话。'
  + '想打个招呼就自然地开个头，别用「在吗」「我上线啦」这类模板句，也别报告状态；'
  + '要是没有真正想说的，照常跳过、保持静默。';

const LAST_CONNECTED_STAMP = path.join(ROOT, 'Tools', '.qq-last-connected');
function readLastConnectedAt() {
  try {
    const t = Number(String(fs.readFileSync(LAST_CONNECTED_STAMP, 'utf8')).trim()) || 0;
    // 时钟回拨留下的未来时间戳会让判断永远生效，直接作废。
    return t > 0 && t <= Date.now() + 60 * 1000 ? t : 0;
  } catch { return 0; }
}

/** 重连时登记候选；不发消息。prevConnectedAt = 上一次真正连上的时刻（0 表示全新部署） */
function noteReconnect(prevConnectedAt) {
  if (soulCfg().output?.onlineNotice === false) return;
  if (!prevConnectedAt) return;                       // 全新部署不算「久别重逢」
  const away = Date.now() - prevConnectedAt;
  if (away < GREETING_MIN_OFFLINE_MS()) {
    log('qqbot', `重连静默（离开 ${Math.round(away / 60000)} 分钟，视为抖动/重启）`);
    return;
  }
  // 同一轮里 WS 反复 open 只记一次；已有未消费的候选不覆盖。
  if (state.pendingGreetingAt) return;
  state.pendingGreetingAt = Date.now();
  log('qqbot', `久别重连（离开 ${Math.round(away / 60000)} 分钟）：登记一个「打招呼」候选，等主动对话框架到点裁决`);
}

/** 由 proactive() 消费；过期候选直接丢弃。返回要注入 /speak 的 hint 或空串。 */
function consumeGreetingHint() {
  if (!state.pendingGreetingAt) return '';
  const at = state.pendingGreetingAt;
  state.pendingGreetingAt = 0;
  if (Date.now() - at > GREETING_HINT_TTL_MS) {
    log('qqbot', '「打招呼」候选已过期，丢弃（不再拿旧重连当话头）');
    return '';
  }
  log('qqbot', '「打招呼」候选交给主动对话框架（可能被 [SKIP] 否决，不保证发言）');
  return GREETING_HINT;
}

const state = {
  ws: null,
  connected: false,
  wasConnected: false,   // 历史上真连上过吗（用来区分「从没连上」和「连上之后被断」）
  lastOffline: null,     // 最近一次掉线事件（一直留着，给巡航判断要不要自愈）
  lastConnectedAt: 0,    // 最后一次真正连上 OneBot 的时刻（给巡航判断 QQ 是不是掉线后才起来的）
  selfId: '',
  selfName: '',
  retry: 0,
  timer: null,
  stopping: false,
  startedAt: 0,
  pendingGreetingAt: 0,    // 久别重连登记的「打招呼」候选时刻（由 proactive() 消费，0 = 无）
  lastInAt: 0,
  lastOutAt: 0,
  inCount: 0,
  outCount: 0,
  lastFrom: '',
  lastText: '',
  lastReply: '',
  lastError: '',
  lastTryAt: 0,
  tries: 0,
  lastTryLog: 0,
  keepalive: null,
  proactiveTimer: null,
  lastProactiveAt: 0,
  lastProactiveText: '',
  lastProactiveSkipAt: 0,   // 上一次被 [SKIP] 否决的时刻（不算一次成功发言，但要静置一会儿）
  burstChainCount: 0,       // 已完整续发的思路链条数，凑够 N 条折算一次主动发言（内存态，重启清零）
};

const pending = new Map();
let echoSeq = 0;
const queues = new Map();   // 会话串行：同一个人的话按顺序回，不交叉
const recent = new Map();   // 去重：3 秒内一模一样的消息只回一次
const sessions = new Map(); // 每个会话最近几轮对话（按会话记，不按人混）
// 连发思路链按会话隔离：key = `${kind}:${target}`。完整版是全局单例，
// 开源版改成每个会话各自一条链 —— 好友说话不会打断主人没说完的思路。
const chains = new Map();      // key → 正在续发的思路链
const resumeByKey = new Map(); // 方法1：被打断但话题没换的剩余思路，等下一次回复接续
const inCounts = new Map();    // 每个会话的入消息计数，用来判断「本会话被插话」
// 连发频率观测（纯内存，不改发送行为）：单会话 burst 触发次数 + 首次触发时间。
// QQ 对「短时间内连续多条」敏感，触发过密容易被风控限流；这里只记数、超阈值告警一次。
const BURST_WARN_WINDOW_MS = 30 * 60_000;   // 30 分钟窗口
const BURST_WARN_THRESHOLD = 5;             // 同会话窗口内超过 5 次触发告警
const burstRateByKey = new Map();           // key → { count, firstAt, warned }

/**
 * 会话缓存兜底（可优化项 13）：三个 Map 只增不减，重启才清。
 * 单机个人用一个月也就几 MB，但挂一年不重启总归不该无限长 ——
 * 超过上限就丢最旧的（recent 顺带清过期条目）。
 */
const CACHE_CAP = 200;
let lastTrim = 0;
function trimCaches() {
  if (Date.now() - lastTrim < 60 * 1000) return;      // 一分钟最多清一次，别在热路径上晃
  lastTrim = Date.now();
  const dropOldest = (m) => {
    while (m.size > CACHE_CAP) m.delete(m.keys().next().value);   // Map 保序，第一个就是最旧
  };
  dropOldest(queues);
  dropOldest(sessions);
  // recent 里的条目只有 3 秒寿命，超时的顺手删掉
  const now = Date.now();
  for (const [k, v] of recent) if (now - v.at > 60000) recent.delete(k);
  dropOldest(recent);
}

/**
 * 把她「主动/系统发出去」的话也记进 QQ 会话历史（2026-10-31 修）。
 *
 * 为什么需要：QQ 会话历史（sessions）只在 handle() 收到使用者消息并回复后追加；
 * 主动发言（proactive）走的是 send() 直发，不经过 handle，
 * 于是她刚主动说过的话不会出现在下一轮上下文里 —— 使用者接着回一句，她像没说过一样
 * （使用者实测：主动发言貌似没有进入上下文）。
 * 这里补记成 assistant 消息：只进对话上下文（historyRounds 轮），不落长期记忆 ——
 * 长期记忆里「自己的话」仍然不写（selfSpeak 不写 episode 的设计不变，防止自己的话被记成使用者说的）。
 */
function rememberOutgoing(target, kind, text) {
  const t = String(text || '').trim();
  if (!t) return;
  const chatKind = kind === 'group' ? 'group' : 'private';
  const key = `${chatKind}:${target}`;
  const rounds = (cfg().historyRounds || 8) * 2;
  const sess = sessions.get(key) || [];
  sessions.set(key, [...sess, { role: 'assistant', content: t.slice(0, 1000) }].slice(-rounds));
}

// ---------- OneBot 调用 ----------

/** 优先走 WebSocket（长连接，快）；连不上就退回 HTTP（3000），两条路都留着。 */
export async function callApi(action, params = {}) {
  if (state.ws && state.ws.readyState === 1) {
    try { return await callViaWs(action, params); } catch { /* 长连接中途断了 → 走 HTTP 兜底 */ }
  }
  return callViaHttp(action, params);
}

function callViaWs(action, params) {
  const echo = `e${++echoSeq}`;
  return new Promise((resolve, reject) => {
    // 句柄存进 pending：早完成的请求由回包处理清掉定时器。
    // 以前谁都不清，高频收发时 20 秒定时器越积越多，且没 unref 时还会拖住进程退出。
    const tm = setTimeout(() => { if (pending.delete(echo)) reject(new Error(`OneBot 超时：${action}`)); }, 20000);
    if (tm.unref) tm.unref();
    pending.set(echo, { resolve, reject, tm });
    try { state.ws.send(JSON.stringify({ action, params, echo })); } catch (e) { clearTimeout(tm); pending.delete(echo); reject(e); }
  });
}

async function callViaHttp(action, params) {
  const base = cfg().onebot.http || 'http://127.0.0.1:3000';
  const r = await fetch(`${base}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg().onebot.token}` },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (j?.status !== 'ok' && j?.retcode !== 0) throw new Error(`OneBot ${action} 失败：${j?.message || j?.wording || r.status}`);
  return j?.data;
}

/** 真·发一条出去（不拆条，内部用）。target 是 QQ 号（私聊）或群号，kind = private | group */
async function sendOnce(target, text, kind = 'private') {
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: '空消息' };
  const params = kind === 'group'
    ? { group_id: Number(target), message: [{ type: 'text', data: { text: t } }] }
    : { user_id: Number(target), message: [{ type: 'text', data: { text: t } }] };
  try {
    await callApi(kind === 'group' ? 'send_group_msg' : 'send_private_msg', params);
    state.outCount += 1;
    state.lastOutAt = Date.now();
    return { ok: true };
  } catch (e) {
    state.lastError = e.message;
    log('qqbot', `发送失败 → ${target}：${e.message}`);
    return { ok: false, error: e.message };
  }
}

// ---------- 连发思路链（按会话隔离） ----------
// 移植自完整版 burst 节奏层：一次生成的完整回复 = 这一轮「思路」，先发第一条当确认，
// 剩余短句缓存在内存里，按会话各自续发；被插话时话题没换就接续，换了就退出，纠错则作废。

/** 撤销某个会话的思路链；reason 含「纠错」时剩余思路直接作废，绝不接续。 */
function cancelChain(key, reason, newText = '') {
  const c = chains.get(key);
  if (!c) return false;
  chains.delete(key);
  if (c.timer) clearTimeout(c.timer);
  const shifted = newText ? burst.topicShift(c.whole, newText) : false;
  // 只有「被新的消息打断」才值得接续；服务停止/发送失败/新思路替换都不该留下旧尾巴。
  const resumable = reason === '收到新消息' || reason.startsWith('对方插话') || reason.startsWith('窗口内对方回话了');
  if (resumable && !shifted && c.remaining > 0 && !reason.includes('纠错')) {
    // 方法1：话题没换 → 接续。把没发完的短句存进缓冲区，下一次回复时注入系统提示。
    resumeByKey.set(key, {
      whole: c.whole,
      remaining: c.parts.slice(c.sent).map((p) => p.text).join(''),
      ts: Date.now(),
    });
    log('qqbot', `思路链${c.running ? '被打断' : '取消'}（${reason}）：话题未换，剩余 ${c.remaining} 条待接续`);
  } else {
    resumeByKey.delete(key);
    log('qqbot', `思路链${c.running ? '被打断' : '取消'}（${reason}${shifted ? '，话题已换→退出思路' : ''}）：剩余 ${c.remaining} 条作废`);
  }
  return true;
}

function cancelAllChains(reason) {
  for (const key of [...chains.keys()]) cancelChain(key, reason);
}

/** 五整条思路 = 一次主动发言：只做折算记账，不额外限制续发频率 */
function noteChainAsProactive(c) {
  const per = Math.max(1, Math.round(Number(c.chainsPerProactive) || 5));
  state.burstChainCount = (state.burstChainCount || 0) + 1;
  log('qqbot', `思路链完整续发，折算计数 ${state.burstChainCount}/${per}`);
  if (state.burstChainCount < per) return;
  state.burstChainCount = 0;
  // 写进主动配额台账：常规主动发言（一小时至多一次）也跟着拉开间隔。
  state.lastProactiveAt = Date.now();
  state.lastProactiveText = String(c.whole || '').slice(0, 120);
  log('qqbot', `累计 ${per} 条完整思路，折算为 1 次主动发言（更新主动配额时间戳）`);
}

async function runChain(key, c) {
  for (let i = 0; i < c.parts.length; i++) {
    // 第一条剩余短句之前等的是「回话窗口」（已在 arm 的定时器里等过），
    // 之后才按上一条字数算 1~10 秒的秒级间隔。
    const wait = i === 0 ? 0 : (c.parts[i].delayMs ?? 1000);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (chains.get(key) !== c) return { sent: c.sent, cancelled: true };
    if (state.stopping || !state.connected) {
      cancelChain(key, 'QQ 已断开或服务停止');
      return { sent: c.sent, cancelled: true };
    }
    // 只看本会话的入消息计数：好友插话不会打断主人这条链。
    if (c.interrupt && (inCounts.get(key) || 0) !== c.inCountAtStart) {
      cancelChain(key, '对方插话', state.lastText);
      return { sent: c.sent, cancelled: true };
    }
    const beat = c.parts[i];
    const r = await sendOnce(c.target, beat.text, c.kind);
    if (!r.ok) {
      cancelChain(key, `发送失败：${r.error}`);
      return { sent: c.sent, cancelled: true };
    }
    c.sent += 1;
    c.remaining -= 1;
    log('qqbot', `思路续发 → ${c.target}：${String(beat.text).slice(0, 40)}`);
    try { utterance.record({ text: beat.text, source: c.source, channel: 'qq', target: c.target }); } catch { /* 旁路 */ }
  }
  if (chains.get(key) === c) chains.delete(key);
  // 只有整条思路都说完才算一条：中途被打断的不计入折算。
  if (c.sent > 0 && c.sent === c.parts.length) noteChainAsProactive(c);
  log('qqbot', `思路链续发完成：确认 1 条 + 主动 ${c.sent} 条`);
  return { sent: c.sent };
}

/**
 * 连发频率观测：记录某会话一次 burst 触发。
 * 同会话 30 分钟内触发超过 5 次时告警一次（只观测，不改变发送行为）。
 * 窗口过期则重新计数；warned 标志保证同窗口只告警一次，避免刷屏。
 */
function noteBurstTrigger(key) {
  const now = Date.now();
  const rec = burstRateByKey.get(key);
  if (!rec || now - rec.firstAt > BURST_WARN_WINDOW_MS) {
    burstRateByKey.set(key, { count: 1, firstAt: now, warned: false });
    return;
  }
  rec.count += 1;
  if (rec.count > BURST_WARN_THRESHOLD && !rec.warned) {
    rec.warned = true;
    log('qqbot', `⚠ 连发频率偏高：会话 ${key} 在 ${Math.round((now - rec.firstAt) / 60000)} 分钟内已连发 ${rec.count} 次，注意 QQ 风控`);
  }
}

function armChain(key, o) {
  noteBurstTrigger(key);              // 每次 arm 即一次 burst 触发，计入频率观测
  cancelChain(key, '新思路替换');   // 同一会话上一轮还没说完的思路作废，不同时挂两条
  const c = {
    ...o,
    inCountAtStart: inCounts.get(key) || 0,
    sent: 0,
    remaining: o.parts.length,
    running: false,
    timer: null,
  };
  chains.set(key, c);
  c.timer = setTimeout(() => {
    c.timer = null;
    if (chains.get(key) !== c) return;
    if (state.stopping || !state.connected) { cancelChain(key, '窗口结束时已不可发'); return; }
    if (c.interrupt && (inCounts.get(key) || 0) !== c.inCountAtStart) {
      cancelChain(key, '窗口内对方回话了', state.lastText);
      return;
    }
    c.running = true;
    void runChain(key, c).catch((e) => log('qqbot', `思路链续发出错：${e.message}`));
  }, Math.max(0, Number(c.firstWaitMs) || 0));
  return c;
}

/**
 * 发消息出去（对外入口）。
 * 超过单条上限就拆成几条按序发出去 —— 宁可多几条，也不把她的原话砍掉后半截。
 * 上限取「全局 1000」和「当前姿态的字数上限」中较大的那个：
 * 原来配得比 1000 长的（比如工作姿态 1200）照旧不缩水。
 * @returns {{ok:boolean, parts:number, sent?:number, error?:string}}
 */
export async function send(target, text, kind = 'private', { source = 'reply', thinkMs = 0 } = {}) {
  // 出口收口（2026-10-31 任务六收尾优化）：全工程只有 qqbot.mjs 能发 QQ —— OneBot 的
  // 3 个发送点（sendOnce/sendVoice/sendSticker）都在本文件里。在 send 入口统一过输出闸，
  // 等于保证「任何上游路径（回复/主动/请示/插件/未来新调用方）都不可能把半句残句发出去」。
  // finish 是幂等纯函数：正常完整句原样返回，只在真检测到「删旁白留下的半句」时才切。
  // 任务七：语音模式的 [sad]/[happy] 段内情绪标签只给 TTS 分段用，绝不能出现在文字里；
  // 语音模式还强制单条（语音念的是一整段，文字也必须是一整段，见 splitForSend 的 single）。
  const voiceOn = voicemode.isOn();
  text = stripEmotionTags(String(text ?? ''));
  if (voiceOn) text = stripSegmentTags(text);
  text = reply.finish(text);
  // 主动消息只准发给使用者（2026-10-30 使用者明确要求：不要主动发消息给好友）。
  // 被动回复（source='reply'）不受限——好友发来消息她当然要回；但任何「她主动开口」
  // 的路径都必须打到使用者号上，打错了直接拦下，绝不能让好友收到未请求的消息。
  if (source === 'proactive') {
    const master = String(cfg().master || '');
    if (!master || String(target) !== master) {
      log('qqbot', `拦下主动消息：目标 ${target} 不是使用者（主动开口只发使用者）`);
      return { ok: false, blocked: true, error: '主动消息只发给使用者' };
    }
  }
  const styleCap = (() => { try { return mode.outputPrefs().maxChars; } catch { return 0; } })();
  const limit = Math.max(msgLimit(), Number(styleCap) || 0);
  const single = voiceOn && voicemode.singleMessage();

  // 连发短句（移植自完整版）：一次生成的完整回复就是这一轮「思路」，先发第一条当确认，
  // 剩余短句按会话缓存续发；每两条之间按上一条字数 + 唤醒度给 1~10 秒间隔。
  // send() 发完确认句立刻返回，绝不同步等十几秒 —— 否则串行队列被卡住、插话打断就失效。
  // 只作用于被动文字回复；语音 / 主动消息 / 超长原文走原来的 splitForSend。
  const burstCfg = (() => { try { return soulCfg()?.output?.burst || {}; } catch { return {}; } })();
  const canBurst = !single && !state.stopping && source === 'reply' && text.length <= limit;
  if (canBurst) {
    let expr = null;
    try { expr = chemical.expression(); } catch { /* 情绪读不到就按中性平铺 */ }
    const p = burst.plan(text, { expression: expr, config: burstCfg });
    if (p.parts.length > 1) {
      // 这一轮真身已经想了 thinkMs，就先从秒级间隔里扣掉（详见 burst.applyThinkBudget）。
      const paced = burst.applyThinkBudget(p.parts, thinkMs, { config: burstCfg });
      const parts = paced.parts;
      if (paced.skippedMs > 0) {
        log('qqbot', `这一轮想了 ${(paced.thinkMs / 1000).toFixed(1)}s，抵掉 ${(paced.skippedMs / 1000).toFixed(1)}s 连发间隔${paced.dropped ? '（超过规定时间，整条不再等）' : ''}`);
      }
      const first = String(parts[0].text || '');
      const r0 = await sendOnce(target, first, kind);
      if (!r0.ok) return { ok: false, parts: p.parts.length, sent: 0, error: r0.error };
      log('qqbot', `思路确认 → ${target}：${first.slice(0, 40)}`);
      try { utterance.record({ text: first, source, channel: 'qq', target }); } catch { /* 旁路 */ }
      const rest = parts.slice(1);
      const c = burst.normalizeConfig(burstCfg);
      const chain = armChain(`${kind}:${target}`, {
        target, kind, source, whole: text, parts: rest,
        chainsPerProactive: c.chainsPerProactive,
        interrupt: c.interruptOnNewMessage,
        firstWaitMs: p.resumeAfterMs > 0 ? p.resumeAfterMs : (rest[0]?.delayMs ?? 1000),
      });
      log('qqbot', `连发思路（${p.mode}）已缓存：${p.reason}；确认 1 条已发，${rest.length} 条待续发，${Math.round(chain.firstWaitMs / 1000)} 秒没回话就接着说`);
      return { ok: true, parts: p.parts.length, sent: 1, deferred: rest.length };
    }
  }

  const parts = splitForSend(text, limit, { single });
  if (!parts.length) return { ok: false, error: '空消息' };
  let sent = 0;
  for (const piece of parts) {
    const r = await sendOnce(target, piece, kind);
    if (!r.ok) {
      // 前面的已经发出去了，如实说发到第几条，别假装全发完也没假装一条没发
      return { ok: sent > 0, parts: parts.length, sent, error: r.error };
    }
    sent += 1;
    // 每次真发一条文字都记一笔：使用者抱怨过「语音发来了文本又发一遍」，
    // 没有这行日志就看不出到底发了几条。
    log('qqbot', `发文字 → ${target}：${String(piece).slice(0, 40)}`);
    // 统一发言台账：QQ 与桌宠气泡都记一笔，使用者问「是不是你说的」才查得到
    try { utterance.record({ text: piece, source, channel: 'qq', target }); } catch { /* 旁路，不影响发送 */ }
    // 拆出来的几条之间留一点间隔，顺序才不会在对方那边乱序
    if (parts.length > 1) await new Promise((r2) => setTimeout(r2, 250));
  }
  if (parts.length > 1) log('qqbot', `长回复拆成 ${parts.length} 条发出`);
  return { ok: true, parts: parts.length, sent };
}

/**
 * 发一条语音（本地 wav，file:// 交给 NapCat 去转码）。
 * 语音模式开着的时候用它；转码/协议不支持时会失败，调用方（voicemode.deliver）负责退回文字，
 * 所以这里只管如实报成功失败，不自己兜底。
 */
export async function sendVoice(target, file, kind = 'private') {
  const f = path.resolve(String(file || ''));
  if (!f || !fs.existsSync(f)) return { ok: false, error: '语音文件不存在' };
  // OneBot 的本地文件写法：file:///D:/xxx.wav（反斜杠要换成正斜杠）
  const uri = `file:///${f.replace(/\\/g, '/')}`;
  const seg = { type: 'record', data: { file: uri } };
  const params = kind === 'group'
    ? { group_id: Number(target), message: [seg] }
    : { user_id: Number(target), message: [seg] };
  try {
    await callApi(kind === 'group' ? 'send_group_msg' : 'send_private_msg', params);
    state.outCount += 1;
    state.lastOutAt = Date.now();
    return { ok: true };
  } catch (e) {
    state.lastError = e.message;
    log('qqbot', `语音发送失败 → ${target}：${e.message}`);
    return { ok: false, error: e.message };
  }
}

/**
 * 发一个本地文件（聊天文件/群文件）。给「翻唱完成」这类大文件用。
 * OneBot 扩展接口：upload_private_file / upload_group_file（NapCat 支持）。
 * 失败不抛，交给调用方决定要不要只用文字告知路径。
 */
export async function sendFile(target, file, kind = 'private') {
  const f = path.resolve(String(file || ''));
  if (!f || !fs.existsSync(f)) return { ok: false, error: '文件不存在' };
  const uri = `file:///${f.replace(/\\/g, '/')}`;
  const name = path.basename(f);
  const params = kind === 'group'
    ? { group_id: Number(target), file: uri, name }
    : { user_id: Number(target), file: uri, name };
  try {
    await callApi(kind === 'group' ? 'upload_group_file' : 'upload_private_file', params);
    state.outCount += 1;
    state.lastOutAt = Date.now();
    return { ok: true };
  } catch (e) {
    state.lastError = e.message;
    log('qqbot', `发文件失败 → ${target}：${e.message}`);
    return { ok: false, error: e.message };
  }
}

// ---------- 消息解析 ----------

function textOf(message) {
  if (typeof message === 'string') return message.replace(/\[CQ:[^\]]*\]/g, '').trim();
  if (!Array.isArray(message)) return '';
  return message.map((s) => {
    if (s?.type === 'text') return s.data?.text || '';
    if (s?.type === 'at') return String(s.data?.qq) === String(state.selfId) ? '@我' : '';
    if (s?.type === 'image') return '[图片]';
    if (s?.type === 'record') return '[语音]';
    if (s?.type === 'video') return '[视频]';
    if (s?.type === 'face') return '';
    if (s?.type === 'reply') return '';
    return '';
  }).join('').trim();
}

const atMe = (message) => (Array.isArray(message)
  ? message.some((s) => s?.type === 'at' && String(s?.data?.qq) === String(state.selfId))
  : /\[CQ:at,qq=(\d+)\]/.test(String(message || '')) && String(message).includes(String(state.selfId)));

/** 取消息里的图片/表情包段（OneBot：image / mface） */
function imageSegments(message) {
  if (!Array.isArray(message)) return [];
  return message.filter((s) => s && (s.type === 'image' || s.type === 'mface') && s.data);
}

function extOfPath(p) {
  const m = String(p || '').match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 把一条图片消息变成字节：优先用 OneBot 给的 url 直接下载；
 * 拿不到 url 就让 NapCat 落本地（get_image）再读；base64:// 也认。
 */
async function imageBytes(seg) {
  const d = seg?.data || {};
  const src = String(d.url || '');
  if (src.startsWith('base64://')) return { buf: Buffer.from(src.slice('base64://'.length), 'base64'), ext: '' };
  if (/^https?:\/\//i.test(src)) {
    const r = await fetch(src, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`下载图片失败 HTTP ${r.status}`);
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('gif') ? 'gif' : ct.includes('webp') ? 'webp' : (ct.includes('jpeg') || ct.includes('jpg')) ? 'jpg' : 'png';
    return { buf: Buffer.from(await r.arrayBuffer()), ext };
  }
  const g = await callApi('get_image', { file: d.file });
  const p = g?.file || g?.data?.file || '';
  if (p && fs.existsSync(p)) return { buf: fs.readFileSync(p), ext: extOfPath(p) };
  throw new Error('拿不到图片地址（既没 url 也读不到本地缓存）');
}

/**
 * 使用者发来图片/表情包 → 存进表情包库（默认只收使用者私聊），并给本轮生成一段提示。
 * 返回 { note, savedName }；没图/没权限时 note=''。
 */
async function saveStickersFromMessage(ev, { kind, gate, text }) {
  const imgs = imageSegments(ev.message);
  if (!imgs.length) return { note: '', savedName: '' };
  const sc = stickers.cfg();
  const allowed = sc.enabled && gate.who === 'master'
    && ((kind === 'private' && sc.saveFromMasterPrivate) || (kind === 'group' && sc.saveFromGroups));
  const notes = [];
  let savedName = '';
  if (!allowed) {
    if (gate.who === 'master') notes.push('【使用者发来一张图片，但表情包库没开或不允许存（soul.json → stickers），你别假装存了】');
    return { note: notes.join('\n'), savedName };
  }
  for (const seg of imgs.slice(0, 2)) {
    try {
      const b = await imageBytes(seg);
      const r = stickers.addBuffer(b.buf, { ext: b.ext, from: 'master' });
      if (!r.ok) { log('qqbot', `表情包没存下：${r.error}`); continue; }
      let name = r.name;
      if (!r.duplicate) name = (await stickers.autoNameWithVision(name)) || name;
      const got = stickers.get(name);
      const desc = String(got?.desc || '').slice(0, 40);
      savedName = name;
      notes.push(r.duplicate
        ? `【使用者发来的图片你早就存过了：表情包「${name}」${desc ? `（${desc}）` : ''}】`
        : `【使用者刚发来一张图片，已存成表情包「${name}」${desc ? `（${desc}）` : ''}】`);
    } catch (e) {
      log('qqbot', `表情包保存失败：${e.message}`);
      notes.push('【使用者发来一张图片，但存下来时出错了（见日志）；别假装存好了】');
    }
  }
  if (savedName) {
    // 「这个表情包叫XX」→ 顺手改名
    const rn = String(text || '').match(/(?:表情包|这个|这张)[^，。！？\n]{0,6}(?:叫|名字是|改名叫|命名为)\s*([^\s，。！？!?]{1,12})/);
    if (rn) {
      const rr = stickers.rename(savedName, rn[1]);
      if (rr.ok && rr.renamed) { savedName = rr.name; notes.push(`（使用者把这张表情包命名为「${savedName}」）`); }
    }
    notes.push(`以后想用这张表情包，就在回复末尾单独一行写 ⟦sticker:${savedName}⟧；现在先自然回应使用者，不要提这条指令的格式。`);
  }
  return { note: notes.join('\n'), savedName };
}

/** 这条消息要不要接。使用者的话永远接。 */
function shouldRespond(ev) {
  const c = cfg();
  const master = String(c.master || '');
  if (ev.message_type === 'private') {
    if (master && String(ev.user_id) === master) return { ok: true, who: 'master' };
    const a = c.access.private || { mode: 'all', allow: [] };
    if (a.mode === 'off') return { ok: false, why: '私聊接管已关' };
    if (a.mode === 'allowlist') {
      return (a.allow || []).map(String).includes(String(ev.user_id))
        ? { ok: true, who: String(ev.user_id) }
        : { ok: false, why: `QQ ${ev.user_id} 不在私聊白名单` };
    }
    return { ok: true, who: String(ev.user_id) };
  }
  const g = c.access.group || { mode: 'at', allow: [] };
  if (g.mode === 'off') return { ok: false, why: '群聊接管已关' };
  if ((g.allow || []).length && !(g.allow || []).map(String).includes(String(ev.group_id))) {
    return { ok: false, why: `群 ${ev.group_id} 不在白名单` };
  }
  if (g.mode === 'at' && !atMe(ev.message)) return { ok: false, why: '群里没 @ 我' };
  return { ok: true, who: String(ev.user_id) };
}

// ---------- 与意识核心对话 ----------

async function askSoul(text, { who, scene, history, systemExtra }) {
  const r = await fetch(`http://127.0.0.1:${port()}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: token(), text, who, channel: 'qq', scene, systemExtra,
      history: Array.isArray(history) ? history.slice(-16) : [],
      // 身份凭据：QQ 桥是本机唯一被信任的外部入口（它按 user_id 判定谁是使用者）。
      // 没有这个标记时，HTTP 里的 who:'master' 就是调用方自己写的 —— 不能拿它当授权凭据。
      auth: 'qqbot',
    }),
    signal: AbortSignal.timeout(240000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j?.ok) throw new Error(j?.error || `意识核心没回应（${r.status}）`);
  return j;
}

/** 回复里可能带表情包 ⟦sticker:名字⟧ —— 挑出来单独发图，文字照发。
 *  stickerOnly = 整条只有一个表情标记（模型明确想「只发表情」）。判定逻辑统一放 stickers.mjs。 */
function splitSticker(text) {
  return stickers.parseReply(text);
}

/** 纯表情发不出去 / 条件不许时的兜底：用图库里那句描述当一句自然的话，别让消息石沉大海 */
function stickerCaption(name) {
  try { return String(stickers.get(name)?.desc || '').trim().slice(0, 20) || '给你看张表情'; }
  catch { return '给你看张表情'; }
}

async function sendSticker(target, name, kind) {
  const p = stickers.sendPayload(name);
  if (!p.ok) { log('qqbot', `表情包「${name}」发不出去：${p.error || '未知'}`); return false; }
  const mk = (file) => (kind === 'group'
    ? { group_id: Number(target), message: [{ type: 'image', data: { file } }] }
    : { user_id: Number(target), message: [{ type: 'image', data: { file } }] });
  // 优先 base64（NapCat 最认），失败再退回本地 file:// 路径
  const tries = [p.base64, `file:///${p.file.replace(/\\/g, '/')}`];
  for (const file of tries) {
    try {
      await callApi(kind === 'group' ? 'send_group_msg' : 'send_private_msg', mk(file));
      log('qqbot', `表情包已发：${p.name}`);
      return true;
    } catch (e) {
      log('qqbot', `表情包发送尝试失败（${String(file).slice(0, 10)}…）：${e.message}`);
    }
  }
  return false;
}

/** 同一个会话排队：上一条还在想，新的就等着，不丢也不插队。 */
function enqueue(key, fn) {
  const q = queues.get(key) || { running: false, items: [] };
  queues.set(key, q);
  return new Promise((resolve) => {
    q.items.push({ fn, resolve });
    if (!q.running) drain(key);
  });
}

async function drain(key) {
  const q = queues.get(key);
  if (!q || q.running || !q.items.length) return;
  q.running = true;
  while (q.items.length) {
    const it = q.items.shift();
    try { it.resolve(await it.fn()); } catch (e) { it.resolve({ ok: false, error: e.message }); }
  }
  q.running = false;
}

// ---------- 优先回复使用者（2026-10-31） ----------
// 需求：主动消息只发使用者；其他人可以被动回复，但**使用者优先**。
// 实现：使用者消息一进来就登记 masterActive（含排队中），非使用者的消息在开始思考前让路；
// 使用者不会等非使用者，所以不会死锁。最长等 2 分钟（使用者一轮极端慢时，别把好友消息饿死）。
let masterActive = 0;
const prioritySleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForMasterIdle(maxMs = 120000) {
  const t0 = Date.now();
  while (masterActive > 0 && Date.now() - t0 < maxMs) await prioritySleep(150);
  if (masterActive > 0) {
    log('qqbot', `非使用者消息让路超时（${Math.round(maxMs / 1000)}s），先继续处理`);
  }
  return Date.now() - t0;
}

// ---------- 主流程 ----------

async function handle(ev) {
  const kind = ev.message_type === 'group' ? 'group' : 'private';
  const gate = shouldRespond(ev);
  if (!gate.ok) { log('qqbot', `跳过（${gate.why}）：${ev.user_id}`); return; }

  const text = textOf(ev.message);
  const imgs = imageSegments(ev.message);
  const target = kind === 'group' ? ev.group_id : ev.user_id;
  const key = `${kind}:${target}`;
  if (!text && !imgs.length) return;

  // 每个会话各自计数：连发链的「被插话」判定只看本会话，好友说话不打断主人的思路链。
  inCounts.set(key, (inCounts.get(key) || 0) + 1);
  // 方法3：纠错优先断链（剩余思路直接作废，绝不续发错误后续）；普通插话按话题是否变化决定接续。
  let isCorrection = false;
  try { isCorrection = !!(memory.detectCorrection && memory.detectCorrection(text)); } catch { /* 忽略 */ }
  if (isCorrection) cancelChain(key, '使用者纠错', text);
  else cancelChain(key, '收到新消息', text);

  // 去重：同一句话 3 秒内重复到达（网络抖动/多端同步）只处理一次。
  // 时间戳必须跟着 key 走：以前拿全局 lastInAt 当基准，群里 A 刚说完、2 秒后 B 说同一句
  // 会被当成重复静默吞掉，连日志都不留 —— 「在跑却不回」最难查的就是这种。
  // ⚠️ 带图片的消息不能用纯文本当签名：两张不同图都会被 textOf 变成「[图片]」，
  //    3 秒内连发两张会被误判成重复吞掉（2026-11-01 修）。签名里带上图片的 file/url。
  const sig = `${text}|${imgs.map((s) => String(s.data?.file || s.data?.url || '')).join(',')}`;
  const now = Date.now();
  const prev = recent.get(key);
  if (prev && prev.text === sig && now - prev.at < 3000) {
    log('qqbot', `去重丢弃（3 秒内同内容重复）：${String(target)} ${text.slice(0, 30)}`);
    return;
  }
  recent.set(key, { text: sig, at: now });
  trimCaches();

  state.inCount += 1;
  state.lastInAt = now;
  state.lastFrom = String(ev.user_id);
  state.lastText = text || '[图片]';
  log('qqbot', `收到 ${kind === 'group' ? `群 ${ev.group_id}` : '私聊'} 来自 ${ev.user_id}：${text.slice(0, 60)}${imgs.length ? `（含 ${imgs.length} 张图片）` : ''}`);

  // 异地登录确认闭环：警示挂着的时候，使用者一句话就能处理。
  // 2026-11-05 事故修复：旧版 /是我|本人|安全|没事|虚惊/ 是**子串**匹配，
  // 使用者问「你这不还在回吗，是我设定有问题吗」，里面的「是我」被当成确认，
  // 于是清掉标记并硬编码回一句「好，标记清掉了」——脱离人设的后台词泄露。
  // 现在：① 疑问句一律不进这个分支（正常送模型，用人设语气回答）；
  //       ② 确认必须是「整句就是一句确认」，不再做子串匹配；
  //       ③ 回复改成人设口吻，不出现「标记/清空/配置」这类词。
  const REMOTE_CONFIRM_RE = /^(?:是(?:我|本人|的|啊|呀)|本人|没错|没事(?:的|儿|啦)?|安全的?|虚惊一场|嗯[,，\s]*(?:是我|没事|对的?)|对[,，\s]*是我)[。.!！~～…\s]*$/;
  const REMOTE_LOCK_RE = /^(?:锁定|锁上|暂停接管|别接管)[。.!！~～…\s]*$/;
  const alert = loadRemoteAlert();
  if (alert && gate.who === 'master') {
    const answer = String(text || '').trim();
    const question = intent.isQuestionIntent(answer);
    if (!question && REMOTE_CONFIRM_RE.test(answer)) {
      saveRemoteAlert(null);
      await send(target, '好嘞，听使用者的，那就当虚惊一场啦～', kind);
      log('qqbot', '使用者已确认：异地登录警示解除');
      return;
    }
    if (!question && REMOTE_LOCK_RE.test(answer)) {
      try { fs.mkdirSync(path.join(ROOT, 'Gate'), { recursive: true }); fs.writeFileSync(path.join(ROOT, 'Gate', 'QQPAUSE'), ''); } catch { /* ignore */ }
      saveRemoteAlert(null);
      await send(target, '已锁定：QQ 接管暂停，巡航不再碰 QQ（删掉 Gate\\QQPAUSE 文件恢复）。', kind);
      log('qqbot', '使用者指令锁定：QQ 接管已暂停（Gate/QQPAUSE）');
      return;
    }
  }

  const senderName = ev.sender?.nickname || ev.sender?.card || String(ev.user_id);
  const scene = kind === 'group'
    ? `QQ 群「${ev.group_name || ev.group_id}」，说话的人叫「${senderName}」，回复群里所有人可见`
    : `与「${senderName}」的 QQ 私聊${gate.who === 'master' ? '（就是使用者本人）' : ''}`;
  // 自己记着这个会话最近说过什么：Soul 只按「人」检索记忆，同一个群里
  // 两个人你一句我一句会混在一起，这里按会话给一份更准的上下文。
  const historyRounds = (cfg().historyRounds || 8) * 2;
  let systemExtra = state.selfId
    ? `你现在正以 QQ 号 ${state.selfId}${state.selfName ? `（昵称「${state.selfName}」）` : ''} 登录，这是使用者专门给你用的小号，这个号就是你自己，不要给自己发消息。`
    : '';

  // 使用者发来的图片/表情包 → 存进表情包库（Stickers/），并把「已存为…」提示塞进本轮系统提示。
  // 以前 image 段只被 textOf 变成「[图片]」，图片本身没人接、库里永远是空的（2026-11-01 补）。
  const stickerSave = await saveStickersFromMessage(ev, { kind, gate, text });
  if (stickerSave.note) systemExtra = (systemExtra ? `${systemExtra}\n` : '') + stickerSave.note;

  // 给 Soul 的文字：只有图的时候要让她知道「谁发来一张图」，而不是面对一个空的「[图片]」
  let msgText = text;
  if (imgs.length && (!msgText || msgText === '[图片]')) {
    const whoName = gate.who === 'master' ? '使用者' : '对方';
    msgText = imgs.length > 1 ? `[${whoName}发来${imgs.length}张图片]` : `[${whoName}发来一张图片]`;
  }

  const isMasterMsg = gate.who === 'master';
  if (isMasterMsg) masterActive += 1;
  try {
  await enqueue(key, async () => {
    if (!isMasterMsg) {
      const waited = await waitForMasterIdle();
      if (waited > 2000) log('qqbot', `让使用者优先：这条等了 ${Math.round(waited / 1000)}s`);
    }
    const t0 = Date.now();
    // 会话历史必须在轮到自己的那一刻取：排队时可能已有更早的消息答完写进去了，
    // 用入队前的旧快照会看不到它们，写回时还会把它们整个抹掉（丢一轮上下文）。
    const sess = sessions.get(key) || [];
    // 方法1：上一轮被打断但话题没换 → 把没说完的思路注入本轮系统提示，让它自然接续。
    if (resumeByKey.has(key)) {
      const r = resumeByKey.get(key);
      resumeByKey.delete(key);
      if (Date.now() - r.ts < 30000) {   // TTL 30 秒
        systemExtra = (systemExtra ? `${systemExtra}\n` : '')
          + `你刚才正在说（被打断，没说完）：${r.remaining}。`
          + '对方插了一句。把没说完的部分自然地融进这次回复，不要整段复述。';
      }
    }
    let out;
    try {
      out = await askSoul(msgText, { who: gate.who, scene, systemExtra, history: sess.slice(-historyRounds) });
    } catch (e) {
      log('qqbot', `意识核心出错：${e.message}`);
      return { ok: false, error: e.message };
    }
    // 真身思考耗时：交给 burst 从秒级连发间隔里抵扣，避免「想很久还慢慢挤」。
    const thinkMs = Date.now() - t0;
    const { text: body0, sticker, stickerOnly } = splitSticker(out.text || '');
    // 2026-11-08：表情包在**特定条件**下可以顶替整条文字回复（不是只能配图）。
    // 条件在 stickers.standaloneDecision 里收得很紧：使用者 QQ 私聊、非工作/语音态、
    // 不是问事要她做事、短的情绪反应、且不超频率。判不过就照常写字 + 配图。
    const decision = stickers.standaloneDecision({
      text: body0, sticker, stickerOnly,
      topic: msgText, channel: 'qq', who: gate.who,
      work: (() => { try { return mode.stance() === 'work'; } catch { return false; } })(),
      voice: voicemode.isOn() || !!out?.voice || !!out?.voiceOnce,
      source: 'reply',
    });
    let onlySticker = !!decision.replace;
    let body = body0;
    // 纯表情时给 body 一个非空的**台账记号**：静默门控照旧按 !body 判，
    // 会话历史也留得下「她这一轮发的是哪张图」，但下面不会把这行字真的发出去。
    if (onlySticker) body = `[表情包:${sticker}]`;
    else if (stickerOnly) body = stickerCaption(sticker);
    // 2026-11-05 静默门控：Soul 明确要求「不回复」时返回 silent + 空文本。
    // 这一轮什么都不发，也不要把一条空的 assistant 消息写进会话历史
    // （否则模型下轮看到一串空回复，容易又冒出「我不回了」的死循环）。
    if (out.silent || !body) {
      log('qqbot', `静默轮次：不发送、不写会话历史（${text.slice(0, 30)}）`);
      return { ok: true, text: '', silent: true, emotion: out.emotion };
    }
    sessions.set(key, [...sess, { role: 'user', content: msgText }, { role: 'assistant', content: body }].slice(-historyRounds));
    // 想得太快要等一下：人打字也要时间，秒回显得不像人
    const gap = Number(cfg().replyGapMs) || 0;
    if (gap && Date.now() - t0 < gap) await new Promise((r) => setTimeout(r, gap - (Date.now() - t0)));
    if (sticker) {
      const imgOk = await sendSticker(target, sticker, kind);
      if (onlySticker && imgOk) {
        stickers.noteStandaloneSent();
        try { utterance.record({ text: body, source: 'reply', channel: 'qq', target }); } catch { /* 旁路 */ }
        state.lastReply = body;
        log('qqbot', `只发表情替代文字 → ${target}：${sticker}`);
        return { ok: true, text: body, emotion: out.emotion, stickerOnly: true };
      }
      if (onlySticker && !imgOk) { onlySticker = false; body = stickerCaption(sticker); }
    }
    // 唱歌（2026-10-30）：soul 里已经把真唱的 wav 合成好了（SAPI 旋律 + RVC 自定义音色），
    // 这里直接当语音发，不再走 voicemode（否则会被当成朗读再合成一遍）。
    if (out?.singFile && gate.who === 'master') {
      const rv = await sendVoice(target, out.singFile, kind).catch(() => ({ ok: false }));
      if (rv?.ok) {
        log('qqbot', `唱完发语音 → ${target}（${out.singName || ''}）`);
      } else {
        // 唱歌也是语音：发不出去时同样不退回文字回复，发失败说明 + 原因（2026-10-31）
        log('qqbot', '唱歌语音没发出去 → 发失败说明');
        await send(target, voicemode.failureNotice('唱歌语音没发出去（QQ 语音通道失败）'), kind);
      }
      state.lastReply = body;
      return { ok: true, text: body, emotion: out.emotion, sing: true };
    }
    if (body) {
      stickers.noteTextSent();   // 发了文字 → 打断「连续纯表情」
      // 语音优先，**只发一条**：使用者点名要听声音（语音模式 / 「念一下XX」）时，
      // 语音成功就不再补文字 —— 否则使用者会收到「语音 + 同样内容的文字」两条，纯噪音（2026-10-30 实测踩过）。
      // 语音没发出去（合成失败 / QQ 拒收）→ 立刻补一条文字，绝不让这条消息石沉大海。
      // 群里只有使用者点名时才念：别人 @ 一下就甩一条语音过去，吵的是一整个群。
      const voiceOk = out?.voice === true && gate.who === 'master';   // 2026-10-30：只有使用者能收到她的语音，好友只回文字
      if (voiceOk) {
        // skipText: true = 文字由这里统一负责，别在 deliver 里再发一遍。
        // once: 一次性朗读（语音模式关着也要念这一条）—— 不传的话 deliver 会重新 plan()
        // 得到 speak=false，QQ 上的「念一下XX」永远只回文字（2026-10-30 修）。
        const r = await voicemode.deliver(body, {
          target, kind, emotion: out?.emotion || '', skipText: true, once: out?.voiceOnce === true,
        }).catch(() => ({ ok: false }));
        if (!r?.ok) {
          // 2026-10-31 需求：语音失败不要退回模型（不发原回复文字），
          // 改为发一条说明 + 稍微解释原因。
          const why = String(r?.reason || r?.error || '合成没有成功').replace(/\s+/g, ' ').slice(0, 120);
          log('qqbot', `语音失败（${why}）→ 发失败说明，不退回文字回复`);
          await send(target, voicemode.failureNotice(why), kind);
        }
      } else {
        await send(target, body, kind, { thinkMs });
      }
    }
    state.lastReply = body;
    log('qqbot', `回复 ${target}（${((Date.now() - t0) / 1000).toFixed(1)}s）：${body.slice(0, 60)}`);
    return { ok: true, text: body, emotion: out.emotion };
  });
  } finally {
    if (isMasterMsg) masterActive = Math.max(0, masterActive - 1);
  }
}

// ---------- 连接 ----------

function wsUrl() {
  const c = cfg();
  const u = new URL(c.onebot.wsUrl);
  if (c.onebot.token) u.searchParams.set('access_token', c.onebot.token);
  return u.toString();
}

function connect() {
  if (state.stopping || !cfg().enabled) return;
  if (state.ws && state.ws.readyState === 1) return;
  // 卡在 CONNECTING 上的旧连接直接掐掉：它会一直挡着，让后面再也连不上
  if (state.ws && state.ws.readyState === 0) {
    try { state.ws.close(); } catch { /* ignore */ }
    state.ws = null;
  }
  state.lastTryAt = Date.now();
  state.tries += 1;
  // 每 5 分钟记一次就行：连不上是常态（QQ 还没登小号），不刷屏
  if (state.tries === 1 || Date.now() - state.lastTryLog > 5 * 60 * 1000) {
    state.lastTryLog = Date.now();
    log('qqbot', `尝试连接 NapCat OneBot（${cfg().onebot.wsUrl}）第 ${state.tries} 次`);
  }
  let WS = globalThis.WebSocket;
  if (!WS) { state.lastError = '这个 Node 没有内置 WebSocket（需要 Node 22+）'; return; }
  let sock;
  try { sock = new WS(wsUrl()); } catch (e) { state.lastError = e.message; scheduleRetry(); return; }
  state.ws = sock;

  // 守卫：有些时候握手会卡在 CONNECTING 上（连上了对端但不回 101），
  // 那样 connect() 里的「已有一个连接中」判断会一直把它挡住，再也试不了新的。
  // 15 秒没握手成功就掐掉，让 onclose 走重连。
  const guard = setTimeout(() => {
    try { if (sock.readyState !== 1) sock.close(); } catch { /* ignore */ }
  }, 15000);

  sock.onopen = () => {
    clearTimeout(guard);
    // 在读盘被覆盖前抓「上次连上的时刻」：巡航判断 QQ 是不是掉线后才起来的，
    // 以及「久别重连」要不要登记一个招呼候选，都靠这个时刻。与发消息无关。
    const prevConnectedAt = readLastConnectedAt();
    state.connected = true;
    state.wasConnected = true;
    state.retry = 0;
    state.lastConnectedAt = Date.now();
    try {
      fs.mkdirSync(path.dirname(LAST_CONNECTED_STAMP), { recursive: true });
      fs.writeFileSync(LAST_CONNECTED_STAMP, String(Date.now()), 'utf8');
    } catch { /* 写不了就算了 */ }
    log('qqbot', `已连上 NapCat（${cfg().onebot.wsUrl}）`);
    identify();
    // 重连后完全静默：不发上线招呼、不补发掉线/安全提醒（登录即发言会触发风控）。
    // 只清过期掉线标记 + 登记一个「打招呼」候选，实际发不发由主动对话框架裁决。
    clearStaleRemoteAlert();
    noteReconnect(prevConnectedAt);
  };
  sock.onmessage = (e) => {
    let d;
    try { d = JSON.parse(String(e.data)); } catch { return; }
    if (d.echo && pending.has(d.echo)) {
      const p = pending.get(d.echo);
      pending.delete(d.echo);
      if (p.tm) clearTimeout(p.tm);          // 早完成的请求别留着 20 秒的定时器
      (d.retcode === 0 ? p.resolve : p.reject)(d.retcode === 0
        ? d.data
        : new Error(`OneBot ${d.retcode}: ${d.message || d.wording || ''}`));
      return;
    }
    if (d.post_type === 'message') {
      if (state.selfId && String(d.self_id) === String(d.user_id)) return; // 自己发的，不回自己
      handle(d).catch((err) => log('qqbot', `处理消息出错：${err.message}`));
    } else if (d.post_type === 'notice' && d.notice_type === 'bot_offline') {
      // A3：QQ 客户端报上来的掉线原因。留着当第二证据用。
      state.offlineReason = {
        tag: String(d.tag || ''),
        message: String(d.message || ''),
        at: Date.now(),
      };
      // ⚠️ 还要留一份「最近一次掉线」的长期记录：
      //    以前 offlineReason 在 ws onclose 时就被清空了，巡航根本看不到「刚才被踢过」，
      //    于是分不清「掉线后 QQ 自己重启了（没带 NapCat，该接管）」和
      //    「使用者自己开了个普通 QQ（不许动）」——只能干等使用者手动按 6。
      state.lastOffline = { ...state.offlineReason };
      log('qqbot', `收到掉线通知：${state.offlineReason.tag} / ${state.offlineReason.message}`);
    } else if (d.post_type === 'meta_event' && d.meta_event_type === 'lifecycle') {
      state.selfId = String(d.self_id || state.selfId);
      identify();
    }
  };
  sock.onclose = () => {
    state.connected = false;
    if (state.ws === sock) state.ws = null;
    if (state.stopping) return;
    // 断开不再记时刻：久别与否由落盘的「上次连上时刻」判断，重连本身保持静默。
    // 真连上过之后的断线：有可能是小号在别的设备登录被挤下线。
    // 客户端给了原因（A3）→ 实锤；没给 → 只能推测（网络抖动也会这样）。
    if (state.wasConnected) {
      const reason = state.offlineReason || null;
      const why = reason ? `${reason.tag || ''} ${reason.message || ''}` : '';
      saveRemoteAlert({
        at: Date.now(),
        notifiedAt: 0,
        confirmed: !!(reason && REMOTE_KICK_RE.test(why)),
        reason,
      });
      state.offlineReason = null;
    }
    scheduleRetry();
  };
  sock.onerror = () => {
    // 连不上是常态（QQ 还没登小号、OneBot 还没开），记下来好排查，但不刷屏
    state.lastError = '连不上 NapCat 的 OneBot（3001）——QQ 多半还没登到 AI 小号';
  };
}

function scheduleRetry() {
  const wait = Math.min(1000 * 2 ** (state.retry++), 30000);
  clearTimeout(state.timer);
  state.timer = setTimeout(connect, wait);
}

async function identify() {
  try {
    const info = await callApi('get_login_info', {});
    if (info?.user_id) {
      state.selfId = String(info.user_id);
      state.selfName = String(info.nickname || '');
      log('qqbot', `身份确认：我是 QQ ${state.selfId}${state.selfName ? `（${state.selfName}）` : ''}`);
    }
  } catch (e) { /* 连上但读不到身份，不影响收发 */ }
}

// ---------- 主动找使用者说话 ----------
//
// 使用者定的规矩：主动最多一小时一次（minGapMinutes 是「上限」不是「下限」），
// 被动（使用者先开口）不受任何限制。
// 另外两条自觉：使用者刚说完话先安静一会儿（quietMinutes），
// 深夜不吵人（hours），使用者在打游戏时不打扰。
//
// 2026-10-29 改：发不发、发什么，由 Soul 的"念头回路"（planProactive）决定 ——
// 它先生成一个想问/想说的问题，再按期望程度决定频率。一小时到点只是放行条件之一，
// 绝不是"到点必须发一条"；只有期望足够高（好奇/正点承诺/刚学到有意思的东西）才真正开口。

/** 现在适不适合主动开口；返回 null 表示可以，否则返回原因 */
/**
 * 备用通道：QQ 接不上时，她还能不能把话送到使用者耳朵里（桌宠气泡 / 本机语音）。
 * 断网、NapCat 没起、小号掉线都走这条路 —— 她不该因为这些就彻底失声。
 */
async function shellFallback() {
  try {
    const idx = await import('../plugins/index.mjs');
    const p = idx.get('shell');
    if (!p) return { ok: false, why: '没有外壳插件' };
    const r = await p.mod.run('status', {});
    const ch = r?.channels || {};
    return { ok: !!(ch.bubble || ch.voice), channels: ch };
  } catch (e) {
    return { ok: false, why: e.message };
  }
}

async function deliverFallback(text) {
  const idx = await import('../plugins/index.mjs');
  return idx.call('shell', 'talk', { text, force: 'shell' });
}

async function proactiveBlocker() {
  const p = cfg().proactive || {};
  if (!p.enabled) return '主动说话已关闭';
  if (!state.connected) {
    const fb = await shellFallback();
    if (!fb.ok) return `还没连上 QQ（备用通道也不可用：${fb.why || '桌宠不在'}）`;
    return null;                    // 有备用通道：照样可以说，只是换个地方说
  }
  const now = Date.now();
  const gap = Math.max(1, Number(p.minGapMinutes) || 60) * 60_000;
  if (state.lastProactiveAt && now - state.lastProactiveAt < gap) {
    return `距上次主动说话才 ${Math.round((now - state.lastProactiveAt) / 60000)} 分钟（要满 ${p.minGapMinutes} 分钟）`;
  }
  // 上一次模型自己选了 [SKIP]，这段时间就别再把它叫起来反复权衡了
  const skipGap = Math.max(0, Number(p.skipRetryMinutes) || 30) * 60_000;
  if (state.lastProactiveSkipAt && now - state.lastProactiveSkipAt < skipGap) {
    return `上次自己决定先不说（[SKIP]），静置 ${p.skipRetryMinutes} 分钟内不再打扰`;
  }
  const quiet = Math.max(0, Number(p.quietMinutes) || 0) * 60_000;
  if (state.lastInAt && now - state.lastInAt < quiet) {
    return `使用者 ${Math.round((now - state.lastInAt) / 60000)} 分钟前才说过话，先安静会儿`;
  }
  const [h1, h2] = Array.isArray(p.hours) && p.hours.length === 2 ? p.hours.map(Number) : [0, 24];
  const h = new Date().getHours();
  const ok = h1 <= h2 ? (h >= h1 && h < h2) : (h >= h1 || h < h2);
  if (!ok) return `现在是 ${h} 点，不在主动说话的时段（${h1}–${h2} 点）`;
  return null;
}

/** 她在打游戏吗？（使用者在玩的时候别去打扰） */
async function masterBusy() {
  try {
    const r = await fetch(`http://127.0.0.1:${port()}/status`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    // 使用者在全屏（看视频/演示/别的游戏）时也别凑上去说话（2026-10-29）
    const fs = j?.cruise?.fullscreen;
    if (fs) return { gaming: true, reason: `使用者在全屏（${fs}）` };
    return { gaming: !!j?.cruise?.gaming, reason: j?.cruise?.gamingReason || '' };
  } catch { return { gaming: false, reason: '' }; }
}

/** 自己想起话头，主动给使用者发一条。force=true 跳过时段/间隔/安静期（仍然不打扰游戏） */
/** 两句话的字面重合度（bigram 重叠率，0~1）——主动发言防重复用 */
function bigramSim(a, b) {
  const g = (s) => {
    const c = String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
    const out = new Set();
    for (let i = 0; i < c.length - 1; i++) out.add(c.slice(i, i + 2));
    return out;
  };
  const A = g(a), B = g(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const x of A) if (B.has(x)) hit++;
  return hit / Math.min(A.size, B.size);
}

export async function proactive({ force = false, hint = '' } = {}) {
  if (!force) {
    const why = await proactiveBlocker();
    if (why) return { ok: false, skipped: true, reason: why };
  } else if (!state.connected && !(await shellFallback()).ok) {
    return { ok: false, reason: '还没连上 QQ，备用通道也不可用' };
  }
  const busy = await masterBusy();
  if (busy.gaming) return { ok: false, skipped: true, reason: `使用者在忙（${busy.reason || '游戏态'}），不打扰` };

  // 久别重连登记的「打招呼」候选在这里进入主动对话框架：它只是给 /speak 的一个 hint，
  // 发不发仍由 planProactive → openloops.decideProactive（[SKIP] 可自由否决）→ 模型决定；
  // 上面的时段 / 间隔 / 安静期 / 游戏态闸门已经先过了一遍，被拦住时不会走到这里，候选保留。
  // 使用者主动 poke 带来的 hint 优先，招呼候选不覆盖它。
  if (!hint) hint = consumeGreetingHint();

  const master = cfg().master;
  // 到点的承诺由 /speak 里的 Soul 回路（planProactive → promiseEcho）统一决定，
  // 这里不另起一份「动机」；上面的招呼候选只是给同一份动机层补一句开口方向。
  // 防重复（2026-10-28）：生成的发言和上一次太像（bigram 重叠 > 0.5）就换题重来，最多试 3 次
  let out;
  let text = '';
  let proactiveSticker = '';
  let proactiveStickerOnly = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tryHint = attempt === 1 ? (hint || '')
      : `${hint ? `${hint} ` : ''}上一次你说了「${state.lastProactiveText.slice(0, 40)}」，这次请换一个完全不同的话题或角度。`;
    try {
      const r = await fetch(`http://127.0.0.1:${port()}/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token(), who: master, channel: 'qq', hint: tryHint, force: !!force }),
        signal: AbortSignal.timeout(240000),
      });
      out = await r.json().catch(() => ({}));
      // 【[SKIP] 自由否决】模型觉得没意思 / 使用者可能在忙 / 没有未竟事务 → 直接终止发送。
      // 这次推演已经留在 Progress/open_loops.json 的 decisions 里，但使用者一点都不会被打扰；
      // 也不更新 lastProactiveAt（没打扰就不算一次发言），只记一个静置时间防止轮询反复叫醒模型。
      if (out?.skipped) {
        state.lastProactiveSkipAt = Date.now();
        log('qqbot', `主动发言跳过（${out.skip ? '[SKIP] 语义否决' : '无合适念头'}）：${out.reason || ''}`);
        return { ok: false, skipped: true, reason: out.reason || '没想出值得主动说的' };
      }
      if (!out?.ok) throw new Error(out?.error || `没想出话来（${r.status}）`);
      // 第二道兜底：万一 [SKIP] 标记从 Soul 那边漏到了正文，也绝不发出去
      if (/\[\s*SKIP\s*\]/i.test(String(out.text || ''))) {
        state.lastProactiveSkipAt = Date.now();
        log('qqbot', '主动发言正文里带 [SKIP]，通道层拦下，保持静默');
        return { ok: false, skipped: true, reason: '[SKIP] 通道层兜底否决' };
      }
    } catch (e) {
      return { ok: false, reason: e.message };
    }
    const parsed = splitSticker(out.text || '');
    // 2026-11-08：主动说话也可以用纯表情顶替文字（「戳一下」那种）。
    // 以前这里 splitSticker 只取 .text，主动发言里带的表情包被无声丢掉了 —— 一并修掉。
    proactiveSticker = parsed.sticker;
    const pd = stickers.standaloneDecision({
      text: parsed.text, sticker: parsed.sticker, stickerOnly: parsed.stickerOnly,
      topic: hint || '', channel: 'qq', who: 'master',
      work: (() => { try { return mode.stance() === 'work'; } catch { return false; } })(),
      voice: false, source: 'proactive',
    });
    proactiveStickerOnly = !!pd.replace;
    if (proactiveStickerOnly) text = `[表情包:${parsed.sticker}]`;
    else {
      text = parsed.text;
      if (parsed.stickerOnly && !text) text = stickerCaption(parsed.sticker);
    }
    if (!text) return { ok: false, reason: '想了半天没想出话' };
    const sim = state.lastProactiveText ? bigramSim(text, state.lastProactiveText) : 0;
    if (sim <= 0.5) break;
    log('qqbot', `主动发言与上次太像（${(sim * 100).toFixed(0)}%），${attempt < 3 ? '换题重试' : '放弃重试仍发送'}`);
  }

  // QQ 通就走 QQ；不通就改走桌宠气泡/语音（本机通道，断网也能把话送到）
  let sent = null;
  let via = 'qq';
  if (state.connected) {
    // 表情包先发，文字后发 —— 顺序跟被动回复一致；纯表情时只发这一张图，不补文字。
    if (proactiveSticker) {
      const imgOk = await sendSticker(master, proactiveSticker, 'private');
      if (proactiveStickerOnly) {
        if (imgOk) {
          stickers.noteStandaloneSent();
          try { utterance.record({ text, source: 'proactive', channel: 'qq', target: master }); } catch { /* 旁路 */ }
          sent = { ok: true };
        } else sent = { ok: false, error: '表情包发送失败' };
      } else if (!imgOk) {
        log('qqbot', `主动发言配图没发出去（${proactiveSticker}），文字照发`);
      }
    }
    if (!sent) sent = await send(master, text, 'private', { source: 'proactive' }).catch((e) => ({ ok: false, error: e.message }));
  }
  if (!sent?.ok) {
    // 纯表情没有文字可退回：QQ 没连上就别拿 `[表情包:x]` 这种内部记号去炸桌宠气泡
    if (proactiveStickerOnly) return { ok: false, reason: 'QQ 没连上，纯表情发不出去' };
    const fb = await deliverFallback(text).catch((e) => ({ ok: false, error: e.message }));
    if (!fb?.ok) return { ok: false, reason: sent?.error || fb?.error || '发送失败' };
    sent = fb;
    via = (fb.used || []).join('+') || 'shell';
  }
  if (!sent?.ok) return { ok: false, reason: sent?.error || '发送失败' };
  if (!proactiveStickerOnly) stickers.noteTextSent();

  // 主动发言也要进对话上下文（2026-10-31 修）：她下一轮得知道自己刚主动说过什么，
  // 否则使用者接着回一句，她会像第一次听说一样（上下文里没有自己上一条）。
  rememberOutgoing(master, 'private', text);

  state.lastProactiveAt = Date.now();
  state.lastProactiveText = text;
  log('qqbot', `主动找使用者说话（经 ${via}）：${text.slice(0, 60)}`);
  return { ok: true, text, to: master, via, nextAt: new Date(Date.now() + Math.max(1, Number(cfg().proactive?.minGapMinutes) || 60) * 60_000).toISOString() };
}

// ---------- 对外 ----------

/** 开/关主动说话，或改它的节奏（改完立刻生效，不用重启） */
export function setProactive(enabled, patch = {}) {
  const cur = cfg().proactive || {};
  const next = { ...cur, ...(patch || {}) };
  if (enabled !== undefined && enabled !== null) next.enabled = !!enabled;
  save({ proactive: next });
  log('qqbot', `主动说话：${next.enabled ? `开（每 ${next.minGapMinutes} 分钟至多一次）` : '关'}`);
  return { ok: true, proactive: next };
}

/**
 * 设置大号（使用者）/ 小号（AI 自己）。cfg() 每次现读 qq.json，改完立刻生效：
 *  · master 变了 → 下一句话就按新大号认使用者（访问控制、优先回复都跟着变）
 *  · self 变了 → 配置先记下；要真正用新小号说话，还得让 NapCat 登上那个号
 *    （走 Soul.cmd 的 qqlogin / POST /qq {"action":"login"}，会重启一次 QQ）
 */
export function setAccounts({ master, self } = {}) {
  const patch = {};
  for (const [key, val] of [['master', master], ['self', self]]) {
    if (val === undefined || val === null || String(val).trim() === '') continue;
    const v = String(val).trim();
    if (!/^\d{5,12}$/.test(v)) return { ok: false, reason: `${key === 'master' ? '大号' : '小号'} QQ 号格式不对（应为 5-12 位数字）：${v}` };
    patch[key] = v;
  }
  if (!Object.keys(patch).length) return { ok: false, reason: '没有要改的字段（传 master / self）' };
  // 2026-10-31：授权开启时**禁止明文落盘**。所有入口（聊天指令/HTTP/CLI）最后都会走到这里，
  // 统一改走 license.setQQAccounts：加密存 Gate/qq-enc.json，且只有高级授权机能设。
  if (license.enabled()) {
    const r = license.setQQAccounts(patch);
    if (!r.ok) return r;
    log('qqbot', `账号设置（加密）：${patch.master ? '大号已更新 ' : ''}${patch.self ? '小号已更新' : ''}`.trim());
    return { ok: true, ...r, encrypted: true };
  }
  save(patch);
  log('qqbot', `账号设置：${patch.master ? `大号→${patch.master} ` : ''}${patch.self ? `小号→${patch.self}` : ''}`);
  return { ok: true, ...patch };
}


export async function start() {
  if (!cfg().enabled) return { ok: false, error: 'QQ 接入已关闭（qq.json → enabled）' };
  state.stopping = false;
  state.startedAt = Date.now();
  connect();
  // 保活：退避重连最多 30 秒一次，但万一某次定时器没接上，就会一直僵在那儿。
  // 每分钟看一眼，没连上就再试——QQ 登录慢的时候（扫码要一两分钟）这个尤其重要。
  clearInterval(state.keepalive);
  state.keepalive = setInterval(() => {
    if (!state.stopping && !state.connected) connect();
  }, 60000);
  // 主动说话：每 5 分钟看一眼到没到点（到点了自己去说，没到点什么都不做）
  clearInterval(state.proactiveTimer);
  state.proactiveTimer = setInterval(() => {
    if (state.stopping || !state.connected) return;
    proactive().catch((e) => log('qqbot', `主动说话出错：${e.message}`));
  }, 5 * 60_000);
  return { ok: true, note: '正在连接 NapCat' };
}

export function stop() {
  state.stopping = true;
  cancelAllChains('服务停止');   // 停了就别再补发缓存里的旧思路
  clearTimeout(state.timer);
  clearInterval(state.keepalive);
  clearInterval(state.proactiveTimer);
  try { state.ws?.close(); } catch { /* ignore */ }
  state.ws = null;
  state.connected = false;
  return { ok: true };
}

export function status() {
  const c = cfg();
  return {
    enabled: !!c.enabled,
    connected: state.connected,
    self: state.selfId || c.self,
    selfName: state.selfName,
    master: c.master,
    uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    inCount: state.inCount,
    outCount: state.outCount,
    lastInAt: state.lastInAt || null,
    lastFrom: state.lastFrom,
    lastText: state.lastText,
    lastReply: state.lastReply,
    lastError: state.lastError || '',
    tries: state.tries,
    lastTryAt: state.lastTryAt || null,
    offline: state.lastOffline || null,   // 最近一次掉线（含时刻），巡航据此决定要不要自愈
    lastConnectedAt: state.lastConnectedAt || null,   // 最后一次连上的时刻（判断 QQ 是不是掉线后才起的）
    proactive: {
      enabled: !!c.proactive?.enabled,
      minGapMinutes: Number(c.proactive?.minGapMinutes) || 60,
      hours: c.proactive?.hours || [0, 24],
      lastAt: state.lastProactiveAt || null,
      lastText: state.lastProactiveText || '',
      lastSkipAt: state.lastProactiveSkipAt || null,
      skipRetryMinutes: Number(c.proactive?.skipRetryMinutes) || 30,
      nextAt: state.lastProactiveAt ? new Date(state.lastProactiveAt + (Number(c.proactive?.minGapMinutes) || 60) * 60_000).toISOString() : null,
      blockedBy: proactiveBlocker(),
    },
  };
}

/** 主动说话（使用者大号）：Soul 自己想起话头时用 */
export async function speak(text, target) {
  return send(target || cfg().master, text, 'private');
}
