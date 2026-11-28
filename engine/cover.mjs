// 歌曲 AI 翻唱 —— 「翻唱 <歌名>」对话指令。
//
// 使用者一句话：「翻唱 紅蓮華」/「翻唱 打上花火 试听」/「用自定义音色翻唱 打上花火 30秒」
// 流程：从音乐库按名字找歌 → 后台跑 Tools/cover.py（demucs 分离 + RVC 换声 + 混回伴奏）
//      → 跑完把结果通知使用者（QQ 文本 + 尝试发文件；桌面通道走桌宠气泡）。
//
// 设计：
// - 一条只跑一首（CPU 很重，跟聊天抢资源），跑的时候再喊就回「正在翻…」。
// - 立刻回一句「收到，开始了」，翻唱在后台跑，不阻塞 QQ 消息队列。
// - 找不到歌时回候选（按名字模糊匹配），不让使用者干等。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, soul, log } from './store.mjs';

const SONG_EXTS = /\.(mp3|flac|m4a|wav|ogg|aac)$/i;
const CACHE_MS = 5 * 60 * 1000;
let _songs = null;
let _songsAt = 0;

function cfg() {
  let c = {};
  try { c = soul().cover || {}; } catch { /* 没配置就默认 */ }
  // musicDir 支持字符串或数组（2026-10-31：使用者把新歌放 D:\wyy，默认库 D:\Mp3 里没有）
  const dirs = Array.isArray(c.musicDir) ? c.musicDir.filter(Boolean) : [c.musicDir || 'D:\\Mp3'];
  return {
    enabled: c.enabled !== false,
    musicDirs: dirs,
    script: c.script || 'Tools/cover.py',
    python: c.python || 'Models/rvc-venv/Scripts/python.exe',
    outDir: c.outDir || 'Logs/covers',
    device: c.device || 'cpu',
    // 2026-10-31 使用者反馈「人声偏低、音色要更像原声」：翻唱默认升 +3 半音并降低音色保护
    pitch: Number(c.pitch) || 0,
    protect: Number.isFinite(Number(c.protect)) ? Math.max(0, Math.min(0.5, Number(c.protect))) : 0.28,
    previewStart: Number(c.previewStart) || 45,
    previewSeconds: Number(c.previewSeconds) || 25,
    fullTimeoutMin: Number(c.fullTimeoutMin) || 45,
  };
}

/** 递归列音乐库（缓存 5 分钟） */
function listSongs() {
  if (_songs && Date.now() - _songsAt < CACHE_MS) return _songs;
  const out = [];
  const walk = (d, depth) => {
    if (depth > 4) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('.')) walk(p, depth + 1); }
      else if (SONG_EXTS.test(e.name)) out.push({ path: p, name: e.name.replace(SONG_EXTS, '') });
    }
  };
  for (const dir of cfg().musicDirs) {
    if (fs.existsSync(dir)) walk(dir, 0);
  }
  _songs = out;
  _songsAt = Date.now();
  return out;
}

const norm = (s) => String(s || '').toLowerCase()
  .replace(/[《》「」『』〈〉<>"'“”‘’]/g, '')
  .replace(/[\s_\-.,()（）[\]【】!?！？~～:：]+/g, '');

/** 按名字模糊找歌：从头匹配 > 包含 > 全部字按顺序出现 */
export function findSongs(query, limit = 6) {
  const q = norm(query);
  if (!q) return [];
  const scored = [];
  for (const s of listSongs()) {
    const n = norm(s.name);
    let score = 0;
    if (n === q) score = 100;
    else if (n.startsWith(q)) score = 80;
    else if (n.includes(q)) score = 60;
    else {
      // 允许「打上花火」匹配到「Daoko,米津玄師 - 打上花火」
      let i = 0;
      for (const ch of q) {
        const at = n.indexOf(ch, i);
        if (at < 0) { i = -1; break; }
        i = at + 1;
      }
      if (i >= 0) score = 30;
    }
    if (score) scored.push({ ...s, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.name.length - b.name.length));
  return scored.slice(0, limit);
}

/**
 * 最近一次翻唱的曲目（2026-10-31：使用者说「继续完成那首歌」时没匹配到指令，
 * 她被 LLM 脑补成「只能念歌词」拒绝；记住上一次翻唱的歌名，续做/完成直接接上）。
 */
let _lastQuery = '';

/**
 * 解析「翻唱」指令。返回 null 表示不是翻唱指令。
 * @returns {{query:string, preview:boolean, seconds:number, continuation?:boolean}|null}
 */
export function parse(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 「继续完成那首歌 / 接着把那首做完 / 继续翻唱」→ 续上一次的曲目
  if (/(继续|接着|完成|做完|弄完|唱完|搞完)/.test(t) && /(那首|这首|歌)/.test(t)
      && !/翻唱\s*[《「"]?[^》」"，,。!?！？\n]+/.test(t)) {
    if (_lastQuery) return { query: _lastQuery, preview: false, seconds: 0, continuation: true };
    return { query: '', preview: false, seconds: 0, continuation: true };   // 没记录也认：交给 start 提示
  }
  let m = t.match(/翻唱\s*[《「"]?([^》」"，,。!?！？\n]+?)[》」"]?\s*(?:吧|呗|一下|好吗|可以吗|行吗)?$/);
  if (!m) m = t.match(/把(.+?)[《「"]?(?:翻唱)/);
  // 2026-10-31：使用者习惯说「唱：XX」「唱一首 XX」「用自定义音色唱 XX」——只要后面跟的是歌名，同样当翻唱。
  // 内置三首旋律名（生日快乐/小星星/两只老虎）留给 sing.mjs，不抢。
  if (!m) {
    const q = t.match(/^(?:用自定义音色|用她的声音|帮我|给我|请)?\s*唱\s*(?:一首|一下|首|个|段)?\s*[《「"]?[:：]?\s*([^，,。!?！？\n]+?)[》」"]?\s*(?:吧|呗|好吗|可以吗)?$/);
    if (q && !/生日快乐|小星星|两只老虎|生日/.test(q[1])) m = q;
  }
  if (!m) return null;
  let query = String(m[1] || '').trim()
    .replace(/^(?:一下|一首|这首|歌曲|歌|请|帮我|给我|用自定义音色|用她的声音|AI的?)+/, '')
    .trim();
  // 去掉尾巴上的「试听 / 30秒 / 吧」这类修饰，别把「试听」当歌名
  query = query
    .replace(/[，,。.!！?？]+$/g, '')
    .replace(/\s*(?:试听|片段|副歌|一小段|整首|完整版|\d{1,3}\s*秒|[吧呗])+$/g, '')
    .trim();
  // 尖括号/书名号残留（「翻唱<起风了>」实测常这样，不清掉永远搜不到）
  query = query.replace(/^[《》〈〉「」『』<>"'“”‘’\s]+|[《》〈〉「」『』<>"'“”‘’\s]+$/g, '').trim();
  if (!query) return null;
  const preview = /试听|片段|副歌|一小段/.test(t);
  let seconds = 0;
  const sm = t.match(/(\d{1,3})\s*秒/);
  if (sm) seconds = Math.max(10, Math.min(120, Number(sm[1])));
  return { query, preview, seconds };
}

export const isCommand = (text) => { try { return !!parse(text); } catch { return false; } };

// ---------------- 后台任务 ----------------
let running = null; // { song, out, startedAt, query, notify }

async function notify(text) {
  log('cover', text);
  const c = running?.notify;
  if (!c) return;
  try {
    if (c.channel === 'qq') {
      const qqbot = await import('./qqbot.mjs');
      // who='master' 是逻辑身份（QQ 桥传的是这个）；发消息要用真实 QQ 号
      const target = (c.who && c.who !== 'master') ? c.who : qqbot.cfg().master;
      await qqbot.send(target, text, c.kind || 'private');
      if (c.file) {
        const r = await qqbot.sendFile(target, c.file, c.kind || 'private').catch(() => ({ ok: false }));
        if (r?.ok) log('cover', `已把翻唱文件发到 QQ：${c.file}`);
        else log('cover', `QQ 发文件失败（${r?.error || '未知'}），只发了文字`);
      }
    } else {
      const pet = await import('./pet.mjs');
      await pet.say(text.slice(0, 200), 20).catch(() => {});
    }
  } catch (e) { log('cover', `通知失败：${e.message}`); }
  running = null;
}

/**
 * 开始一首翻唱。立即返回 { ok, message }，后台继续跑。
 */
export async function start({ query, preview = false, seconds = 0, who = '', channel = '', kind = 'private' } = {}) {
  const c = cfg();
  if (!c.enabled) return { ok: false, message: '翻唱功能没开（soul.json → cover.enabled=false）。' };
  if (running) {
    return { ok: false, message: `正在翻《${running.song.name}》，这首跑完我再接下一首。` };
  }
  if (!query) {
    return {
      ok: false,
      message: '好呀，要翻哪首？说「翻唱 <歌名>」我就整首跑；说「翻唱 <歌名> 试听」先出副歌。',
    };
  }
  const hits = findSongs(query);
  if (!hits.length) {
    return { ok: false, message: `音乐库里没找到「${query}」。换个关键词（歌名里的一段、歌手名都行），或者把文件放进 ${c.musicDirs.join(' 或 ')}。` };
  }
  // 明显同分/多个候选且首选分数不高 → 让使用者挑一下
  const best = hits[0];
  if (hits.length > 1 && best.score < 80 && hits[1].score === best.score) {
    return { ok: false, message: `找到好几首：\n${hits.slice(0, 4).map((s, i) => `${i + 1}. ${s.name}`).join('\n')}\n说「翻唱 <完整一点的名字>」我再动手。` };
  }

  const outName = `${best.name.replace(/[\\/:*?"<>|]/g, '_')}_自定义音色.mp3`;
  const outDir = path.isAbsolute(c.outDir) ? c.outDir : path.join(ROOT, c.outDir);
  const out = path.join(outDir, outName);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* 已存在 */ }

  const py = path.isAbsolute(c.python) ? c.python : path.join(ROOT, c.python);
  const script = path.isAbsolute(c.script) ? c.script : path.join(ROOT, c.script);
  if (!fs.existsSync(py) || !fs.existsSync(script)) {
    return { ok: false, message: '翻唱脚本/环境没找齐（看 Models/rvc-venv 和 Tools/cover.py）。' };
  }

  const clip = preview || seconds ? (seconds || c.previewSeconds) : 0;
  const args = [script, '--song', best.path, '--out', out, '--device', c.device,
    '--pitch', String(c.pitch), '--protect', String(c.protect)];
  if (clip) args.push('--start', String(c.previewStart), '--clip', String(clip));

  const t0 = Date.now();
  log('cover', `开始翻唱：${best.name}${clip ? `（前 ${clip}s 试听）` : ''} → ${out}`);
  const child = spawn(py, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  running = {
    song: best, out, startedAt: t0, query,
    notify: { who, channel, kind, file: out },
  };
  _lastQuery = query;   // 记住这次翻的曲目：下次「继续完成那首歌」直接接上
  let tail = '';
  const onLine = (d) => {
    const s = String(d);
    tail = (tail + s).slice(-2000);
    for (const ln of s.split(/\r?\n/)) {
      if (ln.trim().startsWith('[cover]')) log('cover', ln.trim());
    }
  };
  child.stdout?.on('data', onLine);
  child.stderr?.on('data', onLine);

  const timeoutMs = Math.max(5, c.fullTimeoutMin) * 60 * 1000;
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* ignore */ }
    notify(`翻唱《${best.name}》超时（>${c.fullTimeoutMin} 分钟）被停掉了；可以先说「翻唱 ${query} 试听」出副歌。`);
  }, timeoutMs);

  child.on('error', (e) => {
    clearTimeout(timer);
    notify(`翻唱《${best.name}》启动失败：${String(e.message).slice(0, 150)}`);
  });
  child.on('exit', (code) => {
    clearTimeout(timer);
    if (running?.out !== out) return; // 已被超时/别的任务接管
    const ok = code === 0 && fs.existsSync(out);
    if (ok) {
      const secs = Math.round((Date.now() - t0) / 1000);
      notify(`【翻唱完成】《${best.name}》→ 自定义音色声线，伴奏保留。用时 ${Math.floor(secs / 60)}分${secs % 60}秒。文件：${out}`);
    } else {
      const hint = tail.split(/\r?\n/).filter((x) => /失败|错误|Error|Traceback/.test(x)).slice(-2).join('；');
      notify(`翻唱《${best.name}》失败（exit ${code}）${hint ? `：${hint.slice(0, 150)}` : ''}`);
    }
  });

  const mins = clip ? '1~3 分钟' : '15~20 分钟';
  return {
    ok: true,
    message: `收到，开始给《${best.name}》换自定义音色声线${clip ? `（先出 ${clip} 秒试听）` : '（整首）'}，${mins}，好了叫你。`,
    song: best.name,
    out,
  };
}
