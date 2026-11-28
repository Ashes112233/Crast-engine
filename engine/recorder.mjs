// recorder.mjs —— 感官「内录」实现层（2026-11-08）
//
// 视觉不只看一帧，还要能录一段屏幕；听觉不只听一句，还要能录一段系统内部的声音。
// 这一层只管「怎么录」，**要不要许可由 senses.mjs 声明、gate.mjs 执行**，
// 插件与 HTTP 路由通过统一的 record(source, opts) 派发，所以以后加来源只要：
//   1) 在 senses.mjs 加一条 source（声明 permit / recording / aliases）
//   2) 在下面 HANDLERS 里挂一个同名实现（或走运行时 registerHandler）
// 不用改插件、不用改路由、不用改安全门。
//
// 全部本机完成：ffmpeg gdigrab / dshow + 已有的 asr.py（sounddevice 立体声混音），
// 不联网、不上传。产物默认落在 Logs/，使用者要留档可以自己传 out。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, log } from './store.mjs';
import { FFMPEG, PY, childEnv, hasLoopback, loopbackHow } from './env.mjs';
import * as senses from './senses.mjs';
import * as capture from './capture.mjs';

const execFileP = promisify(execFile);
const LOGS = path.join(ROOT, 'Logs');
const ENGINE = path.join(ROOT, 'engine');

/** 录制上限：别让她一录就是一小时，把磁盘和显存吃光 */
const MAX_SECONDS = 120;
const DEFAULT_SECONDS = 6;

function secondsOf(v) {
  const n = Number(v);
  return Math.max(1, Math.min(MAX_SECONDS, Number.isFinite(n) && n > 0 ? n : DEFAULT_SECONDS));
}

function outFile(out, ext) {
  const dest = out ? path.resolve(String(out)) : path.join(LOGS, `record-${Date.now()}.${ext}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch { /* ignore */ }
  return dest;
}

function sizeOf(f) {
  try { return fs.statSync(f).size; } catch { return 0; }
}

function ff(args, timeout = 180000) {
  return execFileP(FFMPEG(), args, { timeout, windowsHide: true, env: childEnv() });
}

/** 调 asr.py 里已经调通的内录/录音函数，省得再写一份设备枚举 */
async function pyRecord(fn, seconds, out, device = null, timeout = 180000) {
  const py = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(ENGINE)})`,
    'import asr',
    `asr.${fn}(${seconds}, ${JSON.stringify(out)}${device ? `, ${JSON.stringify(String(device))}` : ''})`,
  ].join('; ');
  const { stdout, stderr } = await execFileP(PY(), ['-c', py], {
    timeout, windowsHide: true, env: childEnv(), encoding: 'utf8', maxBuffer: 1024 * 1024,
  });
  if (!fs.existsSync(out) || sizeOf(out) < 1000) {
    throw new Error(`录音没落盘：${String(stderr || stdout || '').slice(0, 200)}`);
  }
}

/**
 * 视觉·屏幕内录：录下这段时间屏幕上显示的画面（gdigrab 桌面）。
 * withAudio=true 时并行录系统内部声音再合流 —— 两路都是「设备内部状态」，免授权。
 */
async function recordScreen({ seconds = DEFAULT_SECONDS, fps = 8, out = '', withAudio = false } = {}) {
  const sec = secondsOf(seconds);
  const rate = Math.max(1, Math.min(30, Number(fps) || 8));
  const dest = outFile(out, 'mp4');
  const videoOnly = withAudio ? path.join(LOGS, `_rec-v-${process.pid}-${Date.now()}.mp4`) : dest;
  const audioTmp = withAudio ? path.join(LOGS, `_rec-a-${process.pid}-${Date.now()}.wav`) : '';
  try {
    await ff([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'gdigrab', '-framerate', String(rate), '-t', String(sec), '-i', 'desktop',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoOnly,
    ], Math.max(60000, sec * 1000 + 40000));
    let audioOk = false;
    if (withAudio) {
      try { await pyRecord('record_loopback', sec, audioTmp); audioOk = sizeOf(audioTmp) > 1000; }
      catch (e) { log('recorder', `录屏带声音失败（只留画面）：${e.message.slice(0, 120)}`); }
    }
    if (audioOk) {
      await ff([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', videoOnly, '-i', audioTmp,
        '-c:v', 'copy', '-c:a', 'aac', '-shortest', dest,
      ], 60000);
    } else if (withAudio) {
      fs.copyFileSync(videoOnly, dest);
    }
    const bytes = sizeOf(dest);
    if (bytes < 1000) return { ok: false, error: '录屏文件没落盘（桌面会话不可用？）' };
    log('recorder', `屏幕内录 ${sec}s → ${path.basename(dest)}（${Math.round(bytes / 1024)}KB${audioOk ? '，带系统声音' : ''}）`);
    return { ok: true, file: dest, seconds: sec, bytes, fps: rate, audio: audioOk, how: 'gdigrab' };
  } catch (e) {
    return { ok: false, error: `屏幕内录失败：${String(e.message).slice(0, 250)}` };
  } finally {
    for (const f of [videoOnly, audioTmp]) {
      if (f && f !== dest) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
    }
  }
}

/**
 * 视觉·摄像头内录：录现实里的一段画面。
 * 注意：这一条本身不判许可 —— 调用方（插件 / /record 路由）必须已经过 gate，
 * 这里只做「没有摄像头就如实说没有」。
 */
async function recordCamera({ seconds = DEFAULT_SECONDS, fps = 12, out = '', device = '' } = {}) {
  const sec = secondsOf(seconds);
  let name = device;
  if (!name) {
    const c = await capture.cameras();
    if (!c.cameras?.length) return { ok: false, error: '这台机器没有检测到摄像头' };
    name = c.cameras[0];
  }
  const dest = outFile(out, 'mp4');
  try {
    await ff([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'dshow', '-framerate', String(Math.max(1, Math.min(30, Number(fps) || 12))),
      '-t', String(sec), '-i', `video=${name}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', dest,
    ], Math.max(60000, sec * 1000 + 40000));
    const bytes = sizeOf(dest);
    if (bytes < 1000) return { ok: false, error: '摄像头录像没落盘（可能被别的程序占用）' };
    log('recorder', `摄像头内录 ${sec}s → ${path.basename(dest)}`);
    return { ok: true, file: dest, seconds: sec, bytes, device: name, how: 'dshow' };
  } catch (e) {
    return { ok: false, error: `摄像头内录失败：${String(e.message).slice(0, 250)}` };
  }
}

/** 听觉·声音内录：录下电脑内部正在播的声音（立体声混音 / WASAPI 回环），免授权。 */
async function recordLoopback({ seconds = DEFAULT_SECONDS, out = '', device = '' } = {}) {
  if (!hasLoopback()) {
    return {
      ok: false,
      error: '这台机器没有可用的内录通道（没有「立体声混音」，PortAudio 也不支持 WASAPI 回环）',
      howTo: 'Windows 设置 → 系统 → 声音 → 更多声音设置 → 录制 → 显示已禁用的设备 → 启用「立体声混音」，再跑一次 安装.cmd 重新探测',
    };
  }
  const sec = secondsOf(seconds);
  const dest = outFile(out, 'wav');
  try {
    await pyRecord('record_loopback', sec, dest, device || (await import('./env.mjs')).profile().audio?.loops?.[0] || null);
    log('recorder', `声音内录 ${sec}s → ${path.basename(dest)}（${loopbackHow()}）`);
    return { ok: true, file: dest, seconds: sec, bytes: sizeOf(dest), how: loopbackHow() };
  } catch (e) {
    return { ok: false, error: `声音内录失败：${String(e.message).slice(0, 250)}` };
  }
}

/** 听觉·麦克风内录：录房间里使用者说话。调用前必须已经过 gate 的 microphone 许可。 */
async function recordMicrophone({ seconds = DEFAULT_SECONDS, out = '', device = '' } = {}) {
  const sec = secondsOf(seconds);
  const dest = outFile(out, 'wav');
  try {
    await pyRecord('record_wav', sec, dest, device || null);
    log('recorder', `麦克风内录 ${sec}s → ${path.basename(dest)}`);
    return { ok: true, file: dest, seconds: sec, bytes: sizeOf(dest), how: 'sounddevice' };
  } catch (e) {
    return { ok: false, error: `麦克风内录失败：${String(e.message).slice(0, 250)}` };
  }
}

/** 来源 id → 实现。新来源可以运行时 registerHandler(id, fn) 挂进来。 */
const HANDLERS = {
  screen: recordScreen,
  camera: recordCamera,
  loopback: recordLoopback,
  microphone: recordMicrophone,
};

export function registerHandler(id, fn) {
  if (!id || typeof fn !== 'function') return { ok: false, error: '要给来源 id 和一个函数' };
  HANDLERS[String(id)] = fn;
  return { ok: true, id: String(id) };
}

/** 哪些来源现在支持连续内录（给 /status、插件清单看）。可用性可能是异步探测，故整体 async。 */
export async function recordableSources() {
  return Promise.all(SOURCES_RECORDABLE().map(async (s) => {
    let available = false;
    try { available = !!(await s.available()); } catch { available = false; }
    return { id: s.id, sense: s.sense, name: s.name, permit: s.permit, implemented: !!HANDLERS[s.id], available };
  }));
}
function SOURCES_RECORDABLE() { return senses.bySense('sight').concat(senses.bySense('hearing')).filter((s) => s.recording); }

/**
 * 统一录制入口：record('screen', {...}) / record('loopback', {...}) …
 * 这里补最后一道 dry 检查 —— 万一有人绕过插件和路由直接调本模块，
 * 私密来源没许可照样录不了（正式入口已经用完整 check 记过账，这里不重复计配额）。
 */
export async function record(sourceId, opts = {}) {
  const s = senses.source(sourceId);
  if (!s) return { ok: false, error: `没有这个感官来源：${sourceId}` };
  const fn = HANDLERS[s.id];
  if (!fn) return { ok: false, error: `来源「${s.name}」还不支持连续内录（只能抓单帧/单句）` };
  if (s.permit) {
    try {
      const gate = await import('./gate.mjs');
      const v = gate.check(`record:${s.id}`, { dry: true });
      if (!v.ok) return { ok: false, blocked: true, need: v.need, reason: v.reason, source: s.id };
    } catch (e) {
      return { ok: false, error: `安全门不可用，拒绝录制：${e.message}` };
    }
  }
  try {
    const r = await fn(opts);
    return { ...r, source: s.id, sense: s.sense };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 300), source: s.id, sense: s.sense };
  }
}
