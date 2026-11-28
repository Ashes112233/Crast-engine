// Shell —— 外壳插件：她的「身体」和「备用对话通道」。
//
// 【这个插槽是可换的】
//   她自己的桌宠、QQ 桥这些外壳设施，过去散在 <用户目录>\.dsh 下，代码里写死了路径。
//   现在统一成一个标准插件位：sense = 'shell'。换外壳 = 改 soul.json 里的 shell 段，
//   或者干脆另写一个 plugins/*.mjs 用同样的 sense 顶掉它（enabled: false 即可让本插件退场）。
//
// 【路径一个都不写死】
//   全部来自 soul.json → shell：
//     { "enabled": true, "kind": "dsh", "home": "", "petStart": "", "petStop": "",
//       "petRuntime": "", "bridgeDir": "", "fallbackTalk": true, "talkSpeak": false }
//   留空就自动探测（默认 <用户目录>\.dsh）。搬到别的机器、换成别的外壳，只改配置不改代码。
//
// 【为什么要留 talk 这条通道】
//   QQ 接不上（没网 / NapCat 没起来 / 小号掉线）的时候，她不该就此失声 ——
//   桌宠气泡是本机通道，不走网络：断网也能把话说给使用者听。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { soul, log, soulTracked } from '../engine/store.mjs';

const HOME = process.env.USERPROFILE || process.env.HOME || '';
/** 默认外壳目录：不是写死的盘符，是当前用户目录下的 .dsh */
const DEFAULT_HOME = HOME ? path.join(HOME, '.dsh') : '';

function cfg() {
  const s = soulTracked().shell || {};
  const home = String(s.home || DEFAULT_HOME || '');
  const j = (...parts) => (home ? path.join(home, ...parts) : '');
  return {
    enabled: s.enabled !== false,
    kind: String(s.kind || 'dsh'),
    home,
    petStart: s.petStart || j('pet-launcher', 'start-pet.js'),
    petStop: s.petStop || j('pet-launcher', 'stop-pet.js'),
    petRuntime: s.petRuntime || j('dsh-pet', 'standalone-runtime.json'),
    bridgeDir: s.bridgeDir || j('qq-bridge'),
    fallbackTalk: s.fallbackTalk !== false,     // QQ 不可用时用桌宠气泡顶上
    talkSpeak: !!s.talkSpeak,                   // 顺便念出来（走 speech 插件）
    voice: s.voice || '',
  };
}

export const manifest = {
  id: 'shell',
  name: '外壳',
  sense: 'shell',
  version: '2.0',
  desc: '她的身体与备用通道：桌宠起停、QQ 桥状态；断网或 QQ 接不上时用桌宠气泡跟使用者对话',
  actions: [
    { name: 'status', desc: '桌宠 / QQ 桥 / 当前可用通道一览' },
    { name: 'start', desc: '把桌宠拉起来（已在跑就跳过）' },
    { name: 'stop', desc: '收起桌宠（优雅退出）' },
    { name: 'talk', desc: '对话通道：把话说给使用者（优先 QQ，没有就用桌宠气泡）', params: ['text', 'emotion', 'speak', 'seconds'] },
    { name: 'open', desc: '打开外壳目录', params: ['what'] },
  ],
};

// ---------- 探测 ----------

const nodeBin = () => globalThis.process?.execPath || 'node';

/** 桌宠是否在跑：按 runtime 里的 pid 真实探测（只探测，不发信号） */
function petAlive() {
  const c = cfg();
  try {
    const rt = JSON.parse(fs.readFileSync(c.petRuntime, 'utf8'));
    if (!rt?.pid) return { alive: false, pid: 0 };
    globalThis.process.kill(Number(rt.pid), 0);
    return { alive: true, pid: Number(rt.pid), port: rt.port || null };
  } catch {
    return { alive: false, pid: 0 };
  }
}

const pidAlive = (pid) => { try { globalThis.process.kill(Number(pid), 0); return true; } catch { return false; } };
const readPidFile = (f) => { try { return Number(String(fs.readFileSync(f, 'utf8')).trim()) || 0; } catch { return 0; } };

async function portOpen(port, timeout = 1200) {
  if (!port) return false;
  let net;
  try { net = (await import('node:net')).default; } catch { return false; }
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.setTimeout(timeout);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => { try { s.destroy(); } catch { /* ignore */ } resolve(false); });
  });
}

const onebot = async () => ({ http: await portOpen(3000), ws: await portOpen(3001), ui: await portOpen(6099) });

/** 当前哪些通道能把话送到使用者那里 */
async function channels() {
  const ob = await onebot();
  // 桌宠在 = 气泡能冒。现在是 dsh Q版 桌宠（Live2D 形象已停用，不再作为身体）。
  const legacy = petAlive();
  const petOk = legacy.alive;
  return {
    qq: ob.http,                       // OneBot 发消息端口通 = QQ 能发
    pet: petOk,                        // 桌宠在 = 气泡能冒
    bubble: petOk,
    voice: true,                       // 本机语音合成永远可用
    preferred: ob.http ? 'qq' : (petOk ? 'pet' : 'voice'),
  };
}

// ---------- 动作 ----------

function runNode(script, args = []) {
  return new Promise((resolve) => {
    if (!script || !fs.existsSync(script)) { resolve({ ok: false, error: `脚本不存在：${script}` }); return; }
    execFile(nodeBin(), [script, ...args], { windowsHide: true, timeout: 25000 },
      (err, stdout, stderr) => {
        const out = String(stdout || '').trim();
        if (err && !out) { resolve({ ok: false, error: String(stderr || err.message).slice(0, 200) }); return; }
        resolve({ ok: true, out: out || String(stderr || '').trim() });
      });
  });
}

async function doStart() {
  const c = cfg();
  // 桌宠 = dsh Q版（DeepSeek Harness 插件），由 pet-launcher 脚本起停（自带单实例探测）。
  if (!c.petStart || !fs.existsSync(c.petStart)) {
    return { ok: false, error: `找不到桌宠启动脚本：${c.petStart}` };
  }
  if (petAlive().alive) {
    return { ok: true, already: true, note: 'dsh Q版 桌宠本来就在跑。' };
  }
  const r = await runNode(c.petStart);
  if (!r.ok) return { ok: false, error: r.error || '启动脚本失败' };
  log('plugins', 'shell.start → 已启动 dsh Q版 桌宠');
  return { ok: true, started: true, note: 'dsh Q版 桌宠已拉起。' };
}

async function doStop() {
  const c = cfg();
  if (!petAlive().alive) {
    return { ok: true, already: false, note: 'dsh Q版 桌宠本来就没在跑。' };
  }
  if (!c.petStop || !fs.existsSync(c.petStop)) {
    return { ok: false, error: `找不到桌宠停止脚本：${c.petStop}` };
  }
  const r = await runNode(c.petStop);
  log('plugins', 'shell.stop → 已收起 dsh Q版 桌宠');
  return { ok: true, stopped: true, note: 'dsh Q版 桌宠已收起。' };
}

async function doStatus() {
  const c = cfg();
  const petNow = petAlive();
  const ob = await onebot();
  const muter = c.bridgeDir ? readPidFile(path.join(c.bridgeDir, 'muter.pid')) : 0;
  return {
    ok: true,
    kind: c.kind,
    home: c.home,
    pet: {
      alive: petNow.alive,           // dsh Q版 桌宠（现在唯一的「身体」）
      pid: petNow.pid || null,
      port: petNow.port || null,
    },
    muter: { pid: muter, alive: pidAlive(muter) },
    onebot: ob,
    channels: await channels(),
    fallbackTalk: c.fallbackTalk,
  };
}

/**
 * 对话通道。QQ 通就走 QQ；不通（没网 / NapCat 没起 / 小号掉线）就用桌宠气泡，
 * 需要的时候再念一遍。使用者因此永远不会「叫不应」。
 */
async function doTalk(args = {}) {
  const c = cfg();
  const text = String(args.text || '').trim();
  if (!text) return { ok: false, error: '没有要说的话' };

  const out = { ok: true, text, used: [] };
  const ob = await onebot();

  if (ob.http && args.force !== 'shell') {
    try {
      const qqbot = await import('../engine/qqbot.mjs');
      const target = String(args.target || soulTracked().qq?.master || '').trim();
      if (target) {
        const r = await qqbot.send(target, text, 'private', { source: String(args.source || 'shell.talk') });
        if (r?.ok) { out.used.push('qq'); out.qq = r; }
        else out.qqError = r?.error || '发送失败';
      }
    } catch (e) { out.qqError = e.message; }
  }

  // 桌宠气泡：本机通道，断网也能冒出来
  if (!out.used.length || args.alsoBubble) {
    try {
      const pet = await import('../engine/pet.mjs');
      // 2026-11-07：把调用方的来源标签透到气泡台账（巡航陪伴 / 主动发言 / 回复）
      const src = String(args.source || 'shell.talk');
      const r = args.emotion
        ? await pet.sync({ text, emotion: args.emotion, intensity: Number(args.intensity) || 0.5, source: src })
        : await pet.say(text, Number(args.seconds) || 15, src);
      if (r?.ok !== false) { out.used.push('pet'); out.pet = r; }
      else out.petError = r?.error || '桌宠没接上';
    } catch (e) { out.petError = e.message; }
  }

  // 语音（可选）：本机合成，不联网
  if (args.speak === true || (c.talkSpeak && args.speak !== false)) {
    try {
      const idx = await import('./index.mjs');
      // speakText：显示用的 text 已剥掉段内情绪标签，但合成要用带标签的原文分段读
      const speakText = String(args.speakText || text);
      const r = await idx.call('speech', 'say', {
        text: speakText,
        voice: c.voice || undefined,
        rate: args.rate,
        lang: args.lang || undefined,
        // 语气：调用方（语音模式）会把她此刻的情绪 + 本地 PAD 传进来，桌面念出来才不会永远平调
        emotion: args.emotion || undefined,
        pad: args.pad || undefined,
      });
      if (r?.ok) { out.used.push('voice'); out.voice = r; }
      else out.voiceError = r?.error || '发声失败';
    } catch (e) { out.voiceError = e.message; }
  }

  if (!out.used.length) {
    return { ok: false, error: `一条通道都没走通（QQ: ${out.qqError || '不可用'}；桌宠: ${out.petError || '不可用'}）` };
  }
  log('plugins', `shell.talk [${args.source || 'shell.talk'}] → ${out.used.join('+')}：${text.slice(0, 40)}`);
  return out;
}

function doOpen(what = '') {
  const c = cfg();
  const map = {
    home: c.home, dir: c.home, shell: c.home,
    pet: c.petStart ? path.dirname(c.petStart) : c.home,
    bridge: c.bridgeDir || c.home,
  };
  const target = map[String(what || 'home').toLowerCase()] || map.home;
  if (!target || !fs.existsSync(target)) return { ok: false, error: `路径不存在：${target}` };
  try {
    execFile('explorer.exe', [target], { windowsHide: true }, () => {});
    return { ok: true, opened: target };
  } catch (e) { return { ok: false, error: e.message }; }
}

export async function isAvailable() {
  const c = cfg();
  if (!c.enabled) return false;
  return !!c.home && fs.existsSync(c.home) && (fs.existsSync(c.petStart) || fs.existsSync(c.petRuntime));
}

export async function run(action, args = {}) {
  switch (action) {
    case 'status': return doStatus();
    case 'start': return doStart();
    case 'stop': return doStop();
    case 'talk': return doTalk(args);
    case 'open': return doOpen(args.what);
    default: return { ok: false, error: `未知动作：${action}（可用 status/start/stop/talk/open）` };
  }
}

/** 给外部（qqbot 的备用通道）直接调用 */
export const talk = (text, opts = {}) => doTalk({ text, ...opts });
