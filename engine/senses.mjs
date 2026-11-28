// senses.mjs —— 统一感官注册表（2026-11-08）
//
// 以前「摄像头 / 麦克风要许可」这件事散落在 gate.mjs 的两条正则、两个插件各自的
// gate.check、以及 /status 里一个手写的 senses 段里。加一种新感官（或新采集口）
// 要改四个地方，漏一处就变成后门。
//
// 现在把「感官」和「来源」分开登记，一处定义，四处共用：
//
//   感官 sense  = 一类通道（视觉 sight / 听觉 hearing / 发声 speech / 以后还能加）
//   来源 source = 这条通道上的一个具体采集口（屏幕内录、摄像头、麦克风、声音内录…）
//
// 每个来源自带几个属性，权限只是其中之一：
//   · permit  需要哪个私密许可（null = 免授权）。**摄像头/麦克风权限从此是「来源的属性」，
//             不再是散落在各处的字符串匹配** —— 这就是「权限作为视觉/听觉的一种形式」。
//   · level   read / private，给安全门用
//   · recording  是否支持连续内录（不只是抓一帧 / 听一句）
//   · aliases  动作名里的识别词，gate 靠它把任意入口映射到这个来源
//   · available()  这台机器上现在能不能用
//
// gate.mjs 从这里生成私密动作表；plugins/index.mjs 从这里决定某个插件动作要不要许可；
// soul.mjs 的 /status 与 /senses 从这里出状态；recorder.mjs 从这里派发内录实现。
// 以后加感官/来源，只要往 SOURCES 里加一条（或运行时调 registerSource），不用改上面几处。
//
// 注意：本模块**不静态 import gate.mjs**（gate 要反过来读这里，会成环）。
// 需要许可状态时在 status() 里动态 import，避开初始化环。
import { profile, hasLoopback, loopbackHow } from './env.mjs';

/** 感官类别。新增一类只要往这里加一条，brief()/status() 自动跟着变。 */
export const SENSES = Object.freeze([
  { id: 'sight', name: '视觉', desc: '看见画面（屏幕、摄像头、图片、视频、录屏）' },
  { id: 'hearing', name: '听觉', desc: '听见声音（麦克风、系统内录、音频文件）' },
  { id: 'speech', name: '发声', desc: '把文字变成声音（系统语音 / 自定义音色声线）' },
]);

/** 把一列识别词编译成「命中即属于这个来源」的正则（词内也认，大小写不敏感） */
function aliasRe(words) {
  const esc = words.map((w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?:${esc.join('|')})`, 'i');
}

/**
 * 摄像头在不在：env 的环境探测可能过期（实测 profile.video.camera=null，但 dshow 里有 HD Webcam），
 * 所以真调一次 capture.cameras() 枚举。列设备要起一次 ffmpeg，缓存 5 分钟，
 * 免得 /status 被巡检频繁调用时每条都去拉进程。
 */
let cameraCache = { at: 0, ok: null };
async function cameraAvailable() {
  if (cameraCache.ok !== null && Date.now() - cameraCache.at < 5 * 60 * 1000) return cameraCache.ok;
  try {
    const { cameras } = await import('./capture.mjs');
    const c = await cameras();
    cameraCache = { at: Date.now(), ok: !!c.cameras?.length };
  } catch { cameraCache = { at: Date.now(), ok: false }; }
  return cameraCache.ok;
}

/**
 * 来源清单。顺序即 /status 与提示词里的展示顺序。
 * 免授权的内录（screen / loopback）排在需要许可的外部采集（camera / microphone）前面：
 * 使用者没点头时，她也照样能看屏幕、听电脑内部在放什么。
 */
export const SOURCES = [
  {
    id: 'screen', sense: 'sight', name: '屏幕内录', kind: 'device-internal',
    permit: null, level: 'read', recording: true,
    aliases: ['screen', 'screenshot', 'seeScreen', 'recordScreen', 'gdigrab', '屏幕', '桌面', '截屏', '录屏'],
    available: () => true,
    desc: '看/录这台电脑屏幕上正在显示的内容；属于设备内部状态，免授权',
  },
  {
    id: 'image', sense: 'sight', name: '图片文件', kind: 'file',
    permit: null, level: 'read', recording: false,
    aliases: ['image', 'see:file', 'picture', '图片'],
    available: () => true,
    desc: '看使用者给的一张图（本地路径 / base64 / url）',
  },
  {
    id: 'video', sense: 'sight', name: '视频文件', kind: 'file',
    permit: null, level: 'read', recording: false,
    aliases: ['video', 'seeVideo', '视频'],
    available: () => true,
    desc: '看一段视频文件：抽帧看画面 + 抽音轨转文字',
  },
  {
    id: 'camera', sense: 'sight', name: '摄像头', kind: 'world',
    permit: 'camera', level: 'private', recording: true,
    aliases: ['camera', 'webcam', 'seeCamera', 'cameraShot', 'recordCamera', '摄像头', '现实视觉'],
    exclude: /screen|screenshot|屏幕|桌面/i,
    available: cameraAvailable,
    desc: '看/录现实里的人和物；属于私密采集，必须使用者点头',
  },
  {
    id: 'loopback', sense: 'hearing', name: '声音内录', kind: 'device-internal',
    permit: null, level: 'read', recording: true,
    aliases: ['loopback', 'listenLoopback', 'recordLoopback', '立体声混音', '内录', '系统声音'],
    available: () => hasLoopback(),
    desc: '听/录电脑内部正在放的声音（音乐、视频、游戏声）；不采房间里的人声，免授权',
  },
  {
    id: 'file', sense: 'hearing', name: '音频文件', kind: 'file',
    permit: null, level: 'read', recording: false,
    aliases: ['transcribe', 'audiofile', '音频文件'],
    available: () => true,
    desc: '识别一个音频文件（QQ 语音、录音、视频音轨）',
  },
  {
    id: 'microphone', sense: 'hearing', name: '麦克风', kind: 'world',
    permit: 'microphone', level: 'private', recording: true,
    aliases: ['microphone', 'mic', 'listen', 'recordMicrophone', '麦克风', '开麦'],
    // 关键：loopback 是「听电脑内部」，绝不能被当成麦克风采集
    exclude: /loopback|立体声混音|内录|系统声音|--loopback/i,
    available: () => (profile().audio?.mics || []).length > 0,
    desc: '听/录房间里使用者说话；属于私密采集，必须使用者点头',
  },
];

/** 运行时登记新来源（给扩展/插件用，保留后续拓展的接口） */
export function registerSource(desc) {
  if (!desc?.id || !desc?.sense) return { ok: false, error: '来源要有 id 和 sense' };
  const hit = SOURCES.findIndex((s) => s.id === desc.id);
  const full = { kind: 'custom', permit: null, level: 'read', recording: false, aliases: [], available: () => true, ...desc };
  if (hit >= 0) SOURCES[hit] = full; else SOURCES.push(full);
  return { ok: true, id: full.id, replaced: hit >= 0 };
}

export function source(id) {
  return SOURCES.find((s) => s.id === String(id || '').trim()) || null;
}

export function bySense(sense) {
  return SOURCES.filter((s) => s.sense === String(sense || '').trim());
}

/** 需要使用者点头的来源（gate 从这生成私密动作表） */
export function privateSources() {
  return SOURCES.filter((s) => s.permit);
}

/**
 * 一条动作字符串属于哪个私密来源？
 * 这是「任意入口 → 来源 → 许可」的唯一映射点：HTTP 路由、插件、action 层、
 * 甚至模型自己拼出来的指令，只要带了识别词就跑不掉。
 */
export function privateSourceFor(action) {
  const a = String(action || '');
  if (!a) return null;
  for (const s of privateSources()) {
    if (s.exclude && s.exclude.test(a)) continue;
    const re = s._re || (s._re = aliasRe(s.aliases || []));
    if (re.test(a)) return s;
  }
  return null;
}

/** 给 gate 用：动作 → 许可 key（null = 这条动作不涉私密采集） */
export function permitKeyFor(action) {
  return privateSourceFor(action)?.permit || null;
}

/**
 * 完整状态（给 /status、/senses、排障看）。
 * 许可状态现问现取，不缓存 —— 使用者刚在 gate-cli 点了头，这里立刻就能看见。
 */
export async function status() {
  let permits = {};
  try {
    const gate = await import('./gate.mjs');
    permits = gate.status()?.permits || {};
  } catch { /* 门没起来也别让状态接口挂掉 */ }
  return {
    senses: SENSES.map((x) => ({ ...x })),
    sources: await Promise.all(SOURCES.map(async (s) => {
      let available = false;
      try { available = !!(await s.available()); } catch { available = false; }
      return {
        id: s.id, sense: s.sense, name: s.name, kind: s.kind,
        permit: s.permit, level: s.level, recording: !!s.recording,
        private: !!s.permit, available,
        permitted: s.permit ? !!permits[s.permit] : true,
        desc: s.desc,
        loopbackHow: s.id === 'loopback' ? loopbackHow() : undefined,
      };
    })),
  };
}

/** 极简版：给系统提示词用（预算紧，别把插件摘要整段挤掉） */
export function shortBrief() {
  return '· 每条感官有好几个采集口：视觉的屏幕内录/图片/视频、听觉的声音内录/音频文件免授权；'
    + '摄像头、麦克风要使用者点头才开。看屏幕和听电脑内部的声音随时可用。';
}

/** 完整版：给 /senses、文档、排障看 */
export function brief() {
  const lines = [];
  for (const sense of SENSES) {
    const ss = bySense(sense.id);
    if (!ss.length) continue;
    const free = ss.filter((s) => !s.permit).map((s) => s.name).join('、');
    const need = ss.filter((s) => s.permit).map((s) => s.name).join('、');
    lines.push(`- ${sense.name}：${free || '（无免授权来源）'}${need ? `；${need}要使用者点头才开` : ''}`);
  }
  return `## 我的感官（同一条通道上有好几个采集口，权限是采集口的属性）\n${lines.join('\n')}`
    + '\n· 看屏幕 / 听电脑内部的声音是我的设备内部状态，随时可用；'
    + '摄像头 / 麦克风照的是现实里的人和声音，没点头就不碰。';
}
