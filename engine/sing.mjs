// Sing —— 对话里「唱首歌」到底怎么唱。
//
// 2026-10-30 使用者反馈：对话呼起唱歌一直没成功。原因是 F5 是「说话克隆」，不跟旋律，
// 「唱首歌」以前只是把歌词念出来。这里改成真的唱：SAPI 按音符逐字唱 → RVC 换成自定义音色音色
// （词库是内置的三首，见 Tools/sing.py）。
//
// 指令：「唱首歌」「唱一个」「来一首」→ 默认生日快乐；
//       「唱生日快乐」「唱小星星」「唱两只老虎」→ 对应旋律。
// 明确说「翻唱 <歌名>」走 cover.mjs（保留伴奏换人声），不要抢。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, soul, log } from './store.mjs';

const MELODIES = [
  { id: 'birthday', name: '生日快乐', match: /生日快乐|生日/ },
  { id: 'twinkle', name: '小星星', match: /小星星|一闪一闪/ },
  { id: 'two-tigers', name: '两只老虎', match: /两只老虎/ },
];

function cfg() {
  let c = {};
  try { c = soul().sing || {}; } catch { /* 没配置就默认 */ }
  return {
    enabled: c.enabled !== false,
    python: c.python || 'Models/rvc-venv/Scripts/python.exe',
    script: c.script || 'Tools/sing.py',
    modelDir: c.modelDir || 'Models/voices/voicepack2',
    device: c.device || 'cpu',
    pitch: Number(c.pitch) || 0,
    outDir: c.outDir || 'Logs/speech',
  };
}

/** 解析「唱歌」指令；不是唱歌指令返回 null */
export function parse(text) {
  const t = String(text || '').trim();
  if (!cfg().enabled) return null;
  if (!t || !/唱|来一首/.test(t)) return null;
  if (/翻唱/.test(t)) return null;                    // 翻唱走 cover 指令
  // 否定/闲聊里的「唱」不是点歌：「不是唱歌」「不喜欢唱歌」「别唱」都不触发。
  if (/不(?:是|喜欢|会|想|要)?唱|别唱|没唱|讨厌唱/.test(t)) return null;
  for (const m of MELODIES) {
    if (m.match.test(t)) return { id: m.id, name: m.name, generic: false };
  }
  // 只认明确点歌（「唱首歌」「唱一个」「来一首」）；光秃秃的「唱歌」不算（闲聊不是点歌）。
  if (/唱(?:首歌|一个|一段|首|点|什么)|来一首/.test(t)) {
    return { id: 'birthday', name: '生日快乐', generic: true };
  }
  return null;
}

export const isCommand = (text) => { try { return !!parse(text); } catch { return false; } };

/**
 * 真唱一首。同步等 RVC（几秒），失败抛错由调用方退回文字。
 * @returns {Promise<{ok:boolean,file?:string,name?:string,ms?:number,error?:string}>}
 */
export function synthesize(req) {
  const c = cfg();
  const python = path.isAbsolute(c.python) ? c.python : path.join(ROOT, c.python);
  const script = path.isAbsolute(c.script) ? c.script : path.join(ROOT, c.script);
  if (!fs.existsSync(python) || !fs.existsSync(script)) {
    return Promise.resolve({ ok: false, error: '唱歌脚本/环境没找齐（Tools/sing.py、Models/rvc-venv）' });
  }
  const outDir = path.isAbsolute(c.outDir) ? c.outDir : path.join(ROOT, c.outDir);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* 已存在 */ }
  const file = path.join(outDir, `sing-${req.id}-${Date.now()}.wav`);
  const args = [script, '--song', req.id, '--out', file,
    '--model-dir', path.isAbsolute(c.modelDir) ? c.modelDir : path.join(ROOT, c.modelDir),
    '--device', c.device, '--pitch', String(c.pitch)];
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 180000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      let last = null;
      for (const ln of out.split(/\r?\n/)) {
        const s = ln.trim();
        if (s.startsWith('{')) { try { last = JSON.parse(s); } catch { /* ignore */ } }
      }
      if (code === 0 && last?.ok && fs.existsSync(file)) {
        log('sing', `唱完《${req.name}》：${file}（${Date.now() - t0}ms）`);
        for (const ln of out.split(/\r?\n/)) if (ln.trim().startsWith('[rvc]')) log('sing', ln.trim());
        resolve({ ok: true, file, name: req.name, ms: Date.now() - t0 });
      } else {
        resolve({ ok: false, error: last?.error || `exit ${code}` });
      }
    });
  });
}
