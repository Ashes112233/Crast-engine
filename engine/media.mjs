// Media —— 陪伴模式：使用者看视频 / 打游戏 / 听歌时，她可以选择「跟着一起」。
//
// 【使用者的原话】看视频、玩游戏、听歌的时候让 AI 可以选择跟着来获取信息，
//             运行内存占用过大时就不要了。
//
// 所以这里有三条硬规矩：
//   1) 陪伴是「可选择的」—— 配置里 follow 可以是 always / ask / off，
//      ask 时她先问一句再决定跟不跟（不擅自盯着屏幕看）。
//   2) 内存占用超过阈值 → 立刻退出陪伴，等回落到安全线以下才恢复。
//      绝不跟游戏抢资源 —— 这是使用者明确点名的红线。
//   3) 取信息用最省的路：优先读窗口标题（几乎零开销），
//      需要时再听电脑里放出来的声音（本机 ASR，不联网），
//      截屏看画面是最重的一档，只在内存宽裕且不打扰时才用。
//
// 她跟到的东西会变成一段「见闻」交给 consciousness / memory，也会让她有话可聊。
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { soul, log, readJSON, writeJSON, soulTracked } from './store.mjs';
import * as throttle from './throttle.mjs';

const STATE_REL = 'Memory/media-state.json';

const DEFAULTS = {
  enabled: true,
  follow: 'ask',                 // always = 总是跟；ask = 先问一句；off = 不跟
  modes: ['video', 'game', 'music'],
  maxRamPercent: 78,             // 超过就退出陪伴
  releaseRamPercent: 68,         // 回落到这条线以下才恢复
  sampleSeconds: 6,              // 听声音采几秒
  minGapMinutes: 8,              // 两次陪伴之间至少隔多久
  commentChance: 0.5,            // 跟到东西后，有多大概率真的开口说一句
};

export function cfg() {
  const m = soulTracked().media || {};
  return { ...DEFAULTS, ...m, modes: Array.isArray(m.modes) ? m.modes : DEFAULTS.modes };
}

// ---------- 内存闸门 ----------

/** 当前内存占用百分比（Windows 上 freemem = 可用内存，够准了） */
export function ramPercent() {
  const total = os.totalmem();
  const free = os.freemem();
  if (!total) return 0;
  return Math.round(((total - free) / total) * 1000) / 10;
}

/**
 * 内存闸门：超了就别陪了。
 * 用滞回（78 退出 / 68 恢复）避免在阈值附近反复横跳。
 */
export function ramGate() {
  const c = cfg();
  const pct = ramPercent();
  const st = readJSON(STATE_REL, {}) || {};
  const over = st.over ? pct > Number(c.releaseRamPercent) : pct > Number(c.maxRamPercent);
  if (over !== !!st.over) {
    writeJSON(STATE_REL, { ...st, over, at: new Date().toISOString(), pct });
    log('media', over
      ? `内存 ${pct}% 超过 ${c.maxRamPercent}% → 退出陪伴模式，把资源还给使用者（回落到 ${c.releaseRamPercent}% 以下自动恢复）`
      : `内存回落到 ${pct}% → 陪伴模式恢复`);
  }
  return { pct, over, limit: Number(c.maxRamPercent), release: Number(c.releaseRamPercent) };
}

// ---------- 识别使用者在看/玩/听什么 ----------

const VIDEO_APP = /^(?:msedge|chrome|firefox|iexplore|PotPlayer|PotPlayerMini|vlc|mpc-hc|mpc-be|wmplayer|MoviesTV|QuickTime|bilibili|douyu|huya|douyin|kuaishou|iina)$/i;
const VIDEO_TITLE = /bilibili|哔哩哔哩|优酷|youku|腾讯视频|爱奇艺|iqiyi|youtube|netflix|vimeo|twitch|直播|弹幕|\bAV\d| BV[0-9A-Za-z]{10}/i;
const MUSIC_APP = /^(?:QQMusic|CloudMusic|KuGou|KuGouMusic|kugou|foobar2000|Spotify|MusicBee|iTunes|AppleMusic|Dopamine|AIMP|网易云音乐)$/i;
const MUSIC_TITLE = /网易云音乐|QQ音乐|酷狗|酷我|虾米|spotify|音乐|\bsong\b|歌词|lyrics/i;

/**
 * 从「有可见窗口的进程」里判断使用者在做什么。
 * 只看窗口标题 + 进程名，开销极低（缓存 20 秒，跟 throttle 共用一份枚举）。
 */
export function scan() {
  const vis = throttle.visibleProcesses();

  const hit = { mode: null, title: '', app: '', pid: 0, exe: '' };
  for (const p of vis) {
    const name = String(p.name || '');
    const title = String(p.title || '');
    if (MUSIC_APP.test(name) || MUSIC_TITLE.test(title)) {
      return { ...hit, mode: 'music', app: name, title, pid: p.pid, exe: p.exe };
    }
  }
  for (const p of vis) {
    const name = String(p.name || '');
    const title = String(p.title || '');
    if (VIDEO_APP.test(name) || VIDEO_TITLE.test(title)) {
      if (title && !/^新标签页|^about:blank|^-start$|首页|home$/i.test(title)) {
        return { ...hit, mode: 'video', app: name, title, pid: p.pid, exe: p.exe };
      }
    }
  }
  return hit;
}

// throttle 只依赖 store，不依赖本模块 —— 静态 import 不会成环。
const _th = throttle;

// ---------- 陪伴 ----------

let lastAt = 0;
let sessionAsked = false;

/** 这次该不该跟着（内存、开关、间隔、模式都过一遍） */
export function shouldFollow({ force = false } = {}) {
  const c = cfg();
  if (!c.enabled) return { ok: false, why: '陪伴模式已关闭' };
  if (c.follow === 'off') return { ok: false, why: 'follow 设为 off：她不跟着看' };
  const gate = ramGate();
  if (gate.over) return { ok: false, why: `内存 ${gate.pct}%（上限 ${gate.limit}%）→ 不占用资源`, ram: gate };
  if (!force && Date.now() - lastAt < Number(c.minGapMinutes) * 60000) {
    return { ok: false, why: `距上次陪伴才 ${Math.round((Date.now() - lastAt) / 60000)} 分钟` };
  }
  const s = scan();
  if (!s.mode) return { ok: false, why: '没检测到视频/游戏/音乐' };
  if (!c.modes.includes(s.mode)) return { ok: false, why: `${s.mode} 不在陪伴清单里` };
  return { ok: true, scene: s, ram: gate, ask: c.follow === 'ask' && !sessionAsked };
}

/**
 * 跟一次：拿回「使用者在看什么 / 听什么」的信息。
 * 取信息的成本从低到高：窗口标题 → 听电脑里放出来的声音（本机 ASR）→ 截屏看画面。
 * 内存闸门全程生效，任何一步超了就停。
 */
export async function accompany({ force = false, withLook = false } = {}) {
  const chk = shouldFollow({ force });
  if (!chk.ok) return { ok: false, skipped: true, reason: chk.why, ram: chk.ram };

  const c = cfg();
  const s = chk.scene;
  lastAt = Date.now();

  const out = {
    ok: true, mode: s.mode, app: s.app, title: s.title,
    ram: chk.ram.pct, heard: '', seen: '',
  };

  // 第二档：听电脑里放出来的声音（本机 ASR，不联网）。游戏时跳过 —— 那会儿声音杂且没意义。
  if (s.mode !== 'game') {
    try {
      const audio = await import('./audio.mjs');
      // 她正在念出声的时候不取样：回环会把她自己的声音录进去，
      // 于是「使用者在看什么」里出现的全是她刚说的话（越听越乱）。
      const vm = await import('./voicemode.mjs');
      // 「听」这一侧有自己的开关（soul.json → listening），跟她开不开口无关：
      // 使用者把内录关了，她陪看视频时就不再偷听电脑里的声音。
      const lis = await (await import('./listening.mjs')).plan('loopback');
      if (vm.isSpeaking()) {
        out.audioError = '她正在说话，跳过回环取样（免得把自己的声音听成使用者的）';
        log('media', out.audioError);
      } else if (!lis.canListen) {
        out.audioError = `不取样：${lis.reason}`;
      } else if (audio.isAvailable()) {
        const r = await audio.listenLoopback(Number(c.sampleSeconds) || undefined, { lang: lis.lang });
        out.heard = String(r?.text || '').trim().slice(0, 400);
        if (out.heard) log('media', `陪使用者看/听：听到 ${out.heard.slice(0, 60)}`);
      }
    } catch (e) { out.audioError = e.message; }
  }

  // 第三档：看一眼画面。最贵，只在明确要求且内存仍然宽裕时做
  if (withLook && !ramGate().over) {
    try {
      const th = _th;
      if (!th || !th.state().gaming) {
        const v = await import('./vision.mjs');
        const r = await v.seeScreen('使用者在看什么？客观描述画面内容，不要猜测身份，一句话说完。');
        out.seen = String(r?.text || r?.description || '').trim().slice(0, 400);
      }
    } catch (e) { out.visionError = e.message; }
  }

  try {
    const st = readJSON(STATE_REL, {}) || {};
    writeJSON(STATE_REL, { ...st, lastMode: s.mode, lastTitle: s.title, lastAt: new Date().toISOString() });
  } catch { /* ignore */ }

  log('media', `陪伴了一次（${s.mode}${s.title ? `：${s.title.slice(0, 40)}` : ''}）内存 ${out.ram}%`);
  return out;
}

/**
 * 把跟到的东西变成一句她自己的话（不打扰为原则）。
 * 只写进记忆 / 意识流，不主动发消息 —— 要不要开口由调用方决定。
 */
export function note(out) {
  if (!out?.ok) return null;
  const bits = [];
  if (out.title) bits.push(`画面标题：${out.title}`);
  if (out.heard) bits.push(`听到的内容：${out.heard}`);
  if (out.seen) bits.push(`看到的画面：${out.seen}`);
  if (!bits.length) return null;
  return `[陪伴·${out.mode === 'music' ? '听歌' : out.mode === 'game' ? '游戏' : '看视频'}] ${bits.join('；')}`;
}

/** 使用者点头/拒绝一次陪伴邀请（ask 模式用） */
export function answerFollow(yes) {
  sessionAsked = true;
  const st = readJSON(STATE_REL, {}) || {};
  writeJSON(STATE_REL, { ...st, askUntil: 0, answered: yes ? 'yes' : 'no' });
  log('media', yes ? '使用者同意了陪伴' : '使用者这次不需要陪伴');
  return { ok: true, follow: cfg().follow, yes };
}

/** 邀请已发出、还在等使用者答复吗 */
export function askPending() {
  const st = readJSON(STATE_REL, {}) || {};
  return !!(st.askUntil && Date.now() < Number(st.askUntil));
}

/** 发出邀请（ask 模式），十分钟内不再追问 */
export function markAsked(minutes = 10) {
  const st = readJSON(STATE_REL, {}) || {};
  writeJSON(STATE_REL, { ...st, askUntil: Date.now() + minutes * 60000 });
}

/**
 * 使用者这句话是不是在回她的陪伴邀请。
 * 是 → 记下答复并返回 'yes' / 'no'；不是 → 返回 null（别误吞使用者的话）。
 */
export function tryAnswer(text) {
  if (!askPending()) return null;
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^(好|可以|来吧|来|陪|行|嗯|ok|好啊|一起|看吧|听吧|跟)/i.test(t)) { answerFollow(true); return 'yes'; }
  if (/^(不用|别|不|算了|走开|别看|别听|拒绝)/i.test(t)) { answerFollow(false); return 'no'; }
  return null;
}

export function status() {
  const c = cfg();
  const g = ramGate();
  const s = scan();
  const st = readJSON(STATE_REL, {}) || {};
  return {
    enabled: c.enabled, follow: c.follow, modes: c.modes,
    ram: g, scene: s, lastMode: st.lastMode || null, lastTitle: st.lastTitle || null,
    lastAt: st.lastAt || null,
    ready: c.enabled && c.follow !== 'off' && !g.over && !!s.mode,
  };
}
