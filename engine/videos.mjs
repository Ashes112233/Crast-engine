// videos.mjs —— 「自己刷视频」（2026-11-01 需求：现在只能打开页面和软件，想让她自己刷）。
//
// 使用者说「去刷会儿视频 / 自己刷视频 / 刷B站 / 刷抖音」→ 她打开视频站推荐流，
// 在后台按节奏滚动（mouse:move + mouse:wheel），隔几轮用视觉看一眼画面，
// 可以冒个桌宠气泡（`videos.commentToQQ=true` 时也发一条 QQ）；说「别刷了」立刻停。
//
// 边界（别越线）：
//   · 只有使用者能触发（action.execute 本身也拦非使用者）；
//   · 只滚动推荐流，**不点击、不输入、不碰登录/支付**——避免点到广告/付费/评论框；
//   · 游戏/全屏时立刻收手（不抢屏幕、不抢显存）；最多刷 maxMinutes 分钟；
//   · 看屏走 vision.seeScreen（带隐私护栏：银行/密码/验证码窗口时不看）。
// 配置：soul.json → videos（缺省用 DEFAULTS）。
import { execFileSync } from 'node:child_process';
import { soul as soulCfg, log } from './store.mjs';
import * as action from './action.mjs';
import * as throttle from './throttle.mjs';

const DEFAULTS = {
  enabled: true,
  defaultSite: 'bilibili',
  sites: {
    bilibili: {
      url: 'https://www.bilibili.com',
      window: ['哔哩哔哩', 'bilibili', 'Bilibili'],
      scroll: -600,        // Windows 滚轮一格 = -120，-600 = 向下滚 5 格
      openWaitMs: 7000,    // 打开后等页面加载/自动播放
    },
    douyin: {
      url: 'https://www.douyin.com',
      window: ['抖音', 'douyin', 'Douyin'],
      scroll: -800,
      openWaitMs: 9000,
    },
  },
  rounds: 10,              // 刷几轮（每轮滚动一次 + 等 watchSeconds）
  watchSeconds: 20,        // 每轮“看”多久
  maxMinutes: 15,          // 单次会话最长（防止忘了停）
  scrollAt: { x: 0.5, y: 0.45 },   // 光标放到屏幕这个比例处再滚（避开滚动条/边栏）
  lookEveryRounds: 3,      // 每几轮看一眼画面
  commentToQQ: false,      // true = 看到的东西也发一条 QQ（默认只冒桌宠气泡）
};

const state = {
  running: false,
  platform: '',
  startedAt: 0,
  rounds: 0,
  totalRounds: 0,
  lastSeen: '',
  stopReason: '',
};

function mergeSites(base, extra) {
  const out = { ...base };
  for (const [id, site] of Object.entries(extra || {})) {
    out[id] = { ...(base[id] || {}), ...(site || {}) };
  }
  return out;
}

/** 配置（soul.json → videos，缺省 DEFAULTS；sites 与默认逐站合并） */
export function cfg() {
  let raw = {};
  try { raw = soulCfg()?.videos || {}; } catch { /* 读不到就用默认 */ }
  return {
    ...DEFAULTS,
    ...raw,
    sites: mergeSites(DEFAULTS.sites, raw.sites),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

/** 站点人话名（回话/日志用） */
export function siteName(id) {
  return id === 'douyin' ? '抖音' : id === 'bilibili' ? 'B站' : String(id || '视频');
}

function pickPlatform(text) {
  const t = String(text || '');
  if (/抖音/.test(t)) return 'douyin';
  if (/(B站|b站|哔哩哔哩|bilibili)/i.test(t)) return 'bilibili';
  return '';
}

/**
 * 解析使用者的话：要不要开刷 / 停刷。
 * 只认**明确的口语**，问句和「我刷到个视频」这类叙述不误触发。
 * @returns {{kind:'start', platform:string, rounds:number, minutes:number}|{kind:'stop'}|null}
 */
export function parse(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 40) return null;
  const c = cfg();
  if (!c.enabled) return null;

  // 停：别刷了 / 不刷了 / 别看了 / 停止刷视频
  if (/(别|不要|不想|停止|停下|别再)\s*(再)?\s*(刷|看)|别刷了|不刷了|别看了|停止刷视频/.test(t)) {
    return { kind: 'stop' };
  }

  const hasVideo = /(视频|短视频|B站|b站|哔哩哔哩|bilibili|抖音)/.test(t)
    || /^(去|来|帮我|自己|快)?\s*(刷|看)\s*(一会儿|一会)?\s*\d+\s*分钟/.test(t);   // 「刷5分钟」也认
  const hasBrowse = /(刷|看会儿|看一会)/.test(t);
  // 像命令：以「去/来/帮我/自己/快/刷」开头，或带「会儿/一会/开始/现在/吧」
  const imperative = /^(去|来|帮我|自己|快|刷)/.test(t) || /(自己|帮我|去吧|开始|现在|会儿|一会|吧)/.test(t);
  const question = /[?？]|吗|呢|能不能|可不可以|会不会|怎么|为什么|如何/.test(t);
  // 叙述/指代：我刷到过、看一下这个视频、刚才那个…… → 不触发
  const refer = /(刷到|刷过|刷了|看到|看过|这个|那个|刚才|上面|下面)/.test(t);
  // 使用者自己要去刷（「我想自己刷视频」）→ 不是给她的命令，别抢他屏幕
  const masterSelf = /(^|，|,|\s)我(想|要|去|先|来|自己|待会|一会)/.test(t) && !/帮我|给我/.test(t);
  if (!(hasVideo && hasBrowse && imperative && !question && !refer && !masterSelf)) return null;

  const roundsM = t.match(/(\d+)\s*(个|条)/);
  const minM = t.match(/(\d+)\s*分钟/);
  return {
    kind: 'start',
    platform: pickPlatform(t) || '',
    rounds: roundsM ? Number(roundsM[1]) : 0,
    minutes: minM ? Number(minM[1]) : 0,
  };
}

/** 主屏尺寸（只取一次；鼠标要放到内容区才能滚对页面） */
let _screen = null;
function screenSize() {
  if (_screen) return _screen;
  try {
    const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($b.Width)x$($b.Height)"',
    ], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    const m = String(out || '').match(/(\d+)\s*x\s*(\d+)/i);
    if (m) _screen = { w: Number(m[1]), h: Number(m[2]) };
  } catch (e) { log('videos', `取屏幕尺寸失败：${e.message.slice(0, 80)}`); }
  _screen = _screen || { w: 1920, h: 1080 };
  return _screen;
}

/** 把视频站窗口调到前面（标题按配置里的候选逐个试） */
async function focusSite(site) {
  for (const title of site.window || []) {
    try {
      const r = await action.execute(`window:focus:${title}`, { who: 'master' });
      if (r?.ok) return true;
    } catch { /* 试下一个 */ }
  }
  return false;
}

/** 看一眼正在刷的页面（隐私护栏在 vision.seeScreen 里） */
async function look() {
  const th = throttle.cachedStatus() || {};
  if (th.gaming || th.fullscreen) return;
  try {
    const v = await import('./vision.mjs');
    const r = await v.seeScreen('这是我正在刷的视频页。客观描述画面里的内容（视频标题、封面上的文字），一句话，不要猜身份。');
    if (!r?.ok) { log('videos', `看一眼失败：${r?.error || '未知'}`); return; }
    const desc = String(r.text || r.description || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!desc) return;
    state.lastSeen = desc;
    log('videos', `刷到：${desc.slice(0, 80)}`);
    try {
      const pet = await import('./pet.mjs');
      await pet.say(`刷到个视频：${desc.slice(0, 60)}`, 12);
    } catch { /* 桌宠不在也没关系 */ }
    if (cfg().commentToQQ) {
      try {
        const qqbot = await import('./qqbot.mjs');
        const master = qqbot.cfg().master;
        if (master) await qqbot.send(master, `刷到个视频：${desc.slice(0, 80)}`, 'private', { source: 'proactive' });
      } catch (e) { log('videos', `发 QQ 失败：${e.message}`); }
    }
  } catch (e) {
    log('videos', `看一眼出错：${e.message.slice(0, 100)}`);
  }
}

function finish(reason) {
  if (!state.running) return;
  state.running = false;
  state.stopReason = String(reason || '');
  log('videos', `停止刷视频：${state.stopReason}（${state.rounds}/${state.totalRounds} 轮，${siteName(state.platform)}）`);
}

/** 后台循环：滚动 → 等 → （隔几轮）看一眼 → 再滚动 */
async function runLoop({ site, platform, rounds, minutes }) {
  const c = cfg();
  const total = Math.max(1, Number(rounds) || Number(c.rounds) || 10);
  state.totalRounds = total;
  const maxMs = Math.max(1, Number(minutes) || Number(c.maxMinutes) || 15) * 60000;
  const deadline = Date.now() + maxMs;
  let focused = false;
  try {
    while (state.running && state.rounds < total) {
      if (Date.now() > deadline) { finish('时间到了'); break; }
      // 使用者在玩游戏/看全屏 → 立刻收手（不抢屏幕也不抢显存）
      const th = throttle.cachedStatus() || {};
      if (th.gaming) { finish('使用者在玩游戏，先不刷了'); break; }
      if (th.fullscreen) { finish('使用者在全屏看东西，先不刷了'); break; }

      if (!focused || state.rounds % 3 === 0) focused = await focusSite(site);
      if (!focused) {
        log('videos', '还没找到视频站窗口，等页面加载…');
        await sleep(2500);
        focused = await focusSite(site);
        if (!focused) { finish('找不到视频站窗口（可能被浏览器拦了或页面没打开）'); break; }
      }

      try {
        const sz = screenSize();
        const at = c.scrollAt || { x: 0.5, y: 0.45 };
        const x = Math.round(sz.w * (Number(at.x) || 0.5));
        const y = Math.round(sz.h * (Number(at.y) || 0.45));
        await action.execute(`mouse:move:${x},${y}`, { who: 'master' });          // 光标进内容区，滚轮才滚对页面
        const r = await action.execute(`mouse:wheel:${Number(site.scroll) || -600}`, { who: 'master' });
        if (!r?.ok) log('videos', `滚动失败：${r?.error || r?.message || '未知'}`);
      } catch (e) {
        log('videos', `滚动出错：${e.message.slice(0, 100)}`);
      }

      const watch = Math.max(5, Number(c.watchSeconds) || 20);
      await sleep(watch * 1000);
      state.rounds += 1;
      if (!state.running) break;
      const lookEvery = Math.max(1, Number(c.lookEveryRounds) || 3);
      if (state.rounds % lookEvery === 0) await look();
      await sleep(800);
    }
    if (state.running) finish('刷够了');
  } catch (e) {
    log('videos', `刷视频循环出错：${e.message.slice(0, 120)}`);
    finish('出错');
  }
}

/**
 * 开始刷。
 * @param {{platform?:string, rounds?:number, minutes?:number, who?:string}} spec
 */
export async function start({ platform = '', rounds = 0, minutes = 0, who = 'master' } = {}) {
  const c = cfg();
  if (!c.enabled) return { ok: false, message: '刷视频功能被关掉了（soul.json → videos.enabled）' };
  if (String(who) !== 'master') return { ok: false, message: '只有使用者能让我自己刷视频' };
  if (state.running) return { ok: false, message: `已经在刷${siteName(state.platform)}了，不想看了说「别刷了」。` };
  const p = pickPlatform(platform) || String(c.defaultSite || 'bilibili');
  const site = c.sites?.[p];
  if (!site || !site.url) return { ok: false, message: `没有「${p}」这个视频站的配置（soul.json → videos.sites）` };

  state.running = true;
  state.platform = p;
  state.startedAt = Date.now();
  state.rounds = 0;
  state.totalRounds = Math.max(1, Number(rounds) || Number(c.rounds) || 10);
  state.lastSeen = '';
  state.stopReason = '';

  const opened = await action.execute(`open:url:${site.url}`, { who });
  if (!opened?.ok) {
    finish('打开页面失败');
    return { ok: false, message: `没打开${siteName(p)}：${opened?.error || opened?.message || '未知原因'}` };
  }
  await sleep(Math.max(2000, Number(site.openWaitMs) || 7000));
  if (!state.running) return { ok: false, message: '启动时被叫停了' };
  const focused = await focusSite(site);
  log('videos', `开始刷${siteName(p)}：${site.url}${focused ? '（窗口已聚焦）' : '（窗口还没找到，循环里继续试）'}`);
  void runLoop({ site, platform: p, rounds, minutes }).catch((e) => {
    log('videos', `刷视频循环异常：${e.message.slice(0, 120)}`);
    finish('异常');
  });
  return {
    ok: true,
    message: `好，我去刷会儿${siteName(p)}～不想看了说「别刷了」。`,
    platform: p,
  };
}

/** 停（使用者说「别刷了」/ 使用者开始玩游戏时的兜底） */
export function stop(reason = '使用者叫停') {
  if (!state.running) return { ok: true, message: '我现在没在刷视频呀。' };
  finish(reason);
  return { ok: true, message: '好，不刷了。' };
}

/** 给 /status、回话用的状态摘要 */
export function status() {
  return {
    running: state.running,
    platform: state.platform,
    rounds: state.rounds,
    totalRounds: state.totalRounds,
    lastSeen: state.lastSeen,
    stopReason: state.stopReason,
    startedAt: state.startedAt || null,
  };
}
