// Capture —— 取图（屏幕 / 摄像头）。
//
// 屏幕：优先 PowerShell + .NET（任何 Windows 都有，不装任何东西就能截）；
//       退回 Python Pillow 的 ImageGrab；再退回 ffmpeg gdigrab。三路兜底是为了
//       换电脑后不至于因为少一个依赖就彻底看不见。
// 摄像头：ffmpeg 的 dshow 视频设备（本机有 HD Webcam 就能用）。这是「现实视觉」的取图口，
//        真正的理解仍由视觉插件交给本地多模态模型 —— 这一层只负责拿到画面。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './store.mjs';
import { PY, FFMPEG, PS, childEnv, profile } from './env.mjs';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

const run = (cmd, args, timeout = 30000) =>
  execFileP(cmd, args, { timeout, windowsHide: true, env: childEnv() });

/**
 * 截屏。默认截全部屏幕拼起来的虚拟桌面。
 * @param {string} out  输出 jpg 路径
 * @returns {Promise<{ok:boolean, file?:string, how?:string, error?:string}>}
 */
export async function screenShot(out) {
  const dest = out || path.join(HERE, '..', 'Logs', `screen-${Date.now()}.jpg`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch { /* ignore */ }

  // 1) PowerShell + .NET
  try {
    const ps = [
      '$ErrorActionPreference="Stop"',
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
      '$r=[System.Windows.Forms.SystemInformation]::VirtualScreen',
      '$b=New-Object System.Drawing.Bitmap $r.Width,$r.Height',
      '$g=[System.Drawing.Graphics]::FromImage($b)',
      '$g.CopyFromScreen($r.Location,[System.Drawing.Point]::Empty,$r.Size)',
      '$b.Save("' + dest.replace(/\\/g, '\\\\') + '",[System.Drawing.Imaging.ImageFormat]::Jpeg)',
      '$g.Dispose();$b.Dispose()',
    ].join('; ');
    await run(PS(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 40000);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return { ok: true, file: dest, how: 'dotnet' };
  } catch (e) {
    log('capture', `截屏(.NET)失败，换 Pillow：${String(e.message).slice(0, 120)}`);
  }

  // 2) Python Pillow
  try {
    const script = path.join(HERE, 'screen_shot.py');
    if (fs.existsSync(script)) {
      await run(PY(), [script, dest], 40000);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return { ok: true, file: dest, how: 'pillow' };
    }
  } catch (e) {
    log('capture', `截屏(Pillow)失败，换 ffmpeg：${String(e.message).slice(0, 120)}`);
  }

  // 3) ffmpeg gdigrab
  try {
    await run(FFMPEG(), ['-y', '-f', 'gdigrab', '-frames:v', '1', dest], 40000);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return { ok: true, file: dest, how: 'ffmpeg' };
  } catch (e) {
    log('capture', `截屏(ffmpeg)也失败了：${String(e.message).slice(0, 160)}`);
  }

  return { ok: false, error: '三种截屏方式都失败（可能锁屏 / 无桌面会话 / 权限不足）' };
}

/** 列出摄像头设备名（dshow video） */
export async function cameras() {
  try {
    const { stdout, stderr } = await execFileP(FFMPEG(),
      ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy=dummy'],
      { timeout: 20000, windowsHide: true, encoding: 'utf8', env: childEnv() })
      .catch((e) => ({ stdout: e.stdout || '', stderr: e.stderr || '' }));
    const raw = String(stderr || stdout || '');
    const names = [];
    for (const ln of raw.split('\n')) {
      const m = ln.match(/"([^"]+)"\s*\(video\)/);
      if (m && !names.includes(m[1])) names.push(m[1]);
    }
    return { ok: true, cameras: names };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200), cameras: [] };
  }
}

/**
 * 拍一张摄像头照片 —— 「现实视觉」的取图口。
 * 摄像头能看见使用者在做什么，属于私密采集，调用前必须由安全门放行（需使用者允许）。
 * @param {string} out   输出 jpg
 * @param {string} device 设备名；不给就用系统里第一个
 */
export async function cameraShot(out, device = null) {
  const dest = out || path.join(HERE, '..', 'Logs', `camera-${Date.now()}.jpg`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let name = device;
  if (!name) {
    const c = await cameras();
    if (!c.cameras?.length) return { ok: false, error: '没有检测到可用的摄像头' };
    name = c.cameras[0];
  }
  try {
    await run(FFMPEG(),
      ['-y', '-f', 'dshow', '-i', `video=${name}`, '-frames:v', '1', '-update', '1', dest], 40000);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
      return { ok: true, file: dest, device: name };
    }
    return { ok: false, error: `摄像头 ${name} 取图失败（可能被别的程序占用）` };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 250) };
  }
}

/** 当前屏幕/摄像头能力（给 /status 用） */
export function capability() {
  const v = profile().video || {};
  return { screens: v.screens || 1, camera: v.camera || null };
}
