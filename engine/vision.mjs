// Vision —— 视觉层（本机图像识别，她「看得见」）。
// 用本地多模态模型（默认 qwen3-vl:4b，Ollama 本机推理）看图说话；
// 不联网、不上云。能看：一张图片文件、QQ 发来的图、屏幕截图。
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { soul, log, soulTracked } from './store.mjs';
import * as secrets from './secrets.mjs';
import { assertLocal } from './llm.mjs';
import * as models from './models.mjs';
import { PY, PS, psOut, OLLAMA_EXE, OLLAMA_URL } from './env.mjs';
import * as capture from './capture.mjs';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const shrunk = path.join(HERE, '..', 'Logs', 'shrink-tmp.jpg');

// ---------- Ollama 就绪保障（「看不见」的根治） ----------
// 视觉模型（qwen3-vl）跑在 Ollama 上；Ollama 没起（没自启/崩溃）时，截图能截、看图却
// 每次都失败，表现出来就是「老说看不见」。这里在看图前探一下 11434，不通就自动把
// Ollama serve 拉起来 —— 让「看得见」不再依赖 Ollama 恰好活着。
let ollamaExe = null;      // 缓存 Ollama 可执行文件路径
let ollamaSpawning = false;
let lastOllamaProbe = 0;

function ollamaHttpRoot() {
  try {
    const u = new URL(OLLAMA_URL());
    return `http://${u.host}`;
  } catch { return 'http://127.0.0.1:11434'; }
}

function ollamaPort() {
  try { return Number(new URL(OLLAMA_URL()).port || 11434); } catch { return 11434; }
}

function portOpen(port, timeout = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
    const t = setTimeout(() => done(false), timeout);
    s.on('connect', () => { clearTimeout(t); done(true); });
    s.on('error', () => { clearTimeout(t); done(false); });
  });
}

/** 确保 Ollama 在跑。返回 true=就绪可用，false=拉不起来。 */
async function ensureOllama() {
  const port = ollamaPort();
  if (await portOpen(port, 800)) return true;
  // 30 秒内已经探过一次（避免多次并发各自拉一个 serve）
  if (Date.now() - lastOllamaProbe < 30000) return await portOpen(port, 1500);
  // 单实例保护（2026-11-05）：端口没开、但 Ollama 进程已在（托盘应用正在启动？）——等它，不重复 spawn。
  try {
    const { stdout } = await execFileP('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (/ollama app\.exe|ollama\.exe/i.test(String(stdout || ''))) {
      log('vision', 'Ollama 进程已在（正在启动？）→ 等它就绪，不重复拉起');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await portOpen(port, 800)) return true;
      }
      return false;
    }
  } catch { /* 查进程失败就当没在跑，继续下面的拉起逻辑 */ }

  if (!ollamaExe) {
    try { ollamaExe = OLLAMA_EXE(); } catch { ollamaExe = 'ollama'; }
  }
  log('vision', `Ollama 不在线（${port} 不通）→ 尝试自动拉起 ${ollamaExe}`);
  lastOllamaProbe = Date.now();
  let visionSpawnFailed = false;
  try {
    // serve 是长驻进程，用 detached + 忽略输出，独立于 Soul 活着
    const child = spawn(ollamaExe, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    // ENOENT 是异步 'error' 事件，外层 try/catch 抓不到；不挂监听会冒泡成未捕获异常。
    child.on('error', (e) => {
      visionSpawnFailed = true;
      log('vision', `拉起 Ollama 失败：${e.message}`);
    });
    child.unref();
  } catch (e) {
    log('vision', `拉起 Ollama 失败：${e.message}`);
    return false;
  }
  // 给 Ollama 一点时间起来（要加载模型的话会慢一些，但 serve 本身几秒内就监听）
  for (let i = 0; i < 20; i++) {
    if (visionSpawnFailed) { log('vision', 'Ollama 不可用，静默降级'); return false; }
    await new Promise((r) => setTimeout(r, 500));
    if (await portOpen(port, 800)) { log('vision', 'Ollama 已自动拉起就绪'); return true; }
  }
  log('vision', 'Ollama 拉起后仍未就绪（可能启动很慢或失败）');
  return await portOpen(port, 1500);
}

/** 大图缩小到最长边 1024：本地小模型读图慢，缩一下快很多（用 Pillow） */
async function shrink(file) {
  try {
    const script = path.join(HERE, 'image_shrink.py');
    if (!fs.existsSync(script)) return file;
    await execFileP(PY, [script, file, shrunk], { timeout: 30000, windowsHide: true });
    return fs.existsSync(shrunk) ? shrunk : file;
  } catch {
    return file;
  }
}

function toDataUrl(file) {
  const b64 = fs.readFileSync(file).toString('base64');
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
  return `data:${mime};base64,${b64}`;
}

/** 从 data URL 里抠出纯 base64（原生 /api/chat 的 images 数组要的是纯 base64，不带 data: 前缀） */
function stripDataUrl(u) {
  const s = String(u || '');
  const i = s.indexOf('base64,');
  return i >= 0 ? s.slice(i + 7) : s;
}

/** Ollama 原生端点根地址；不是本机 Ollama 就返回 null（走兼容端点） */
function ollamaRoot(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (!/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname)) return null;
    if (!/11434$/.test(u.port || '')) return null;
    return `http://${u.host}`;
  } catch {
    return null;
  }
}

// ---------- 隐私硬护栏（代码层强制，不依赖模型自觉）----------
// 底线：密码、验证码、证件、银行卡、钱包、密钥类内容不看。
// soul.json 的 vision.privacyGuard 设为 false 可以关（默认开），但这是使用者 2026-10-28 定的红线。
const PRIVACY_KEYWORDS = /(身份证|银行卡|网银|支付密码|密码|验证码|社保号|医保账号|户口|护照|钱包|助记词|私钥|口令|password|passwd|credential|api[-_]?key|private[-_]?key|seed\s*phrase|otp\b)/i;
const PRIVACY_WINDOW = /(银行|网银|支付|密码|验证码|身份证|钱包|令牌|安全键盘|password|credential|bitwarden|1password|keepass)/i;

/** 检查一次看图请求是否踩隐私线，踩了返回原因 */
function privacyHit(question, file) {
  if (soulTracked()?.vision?.privacyGuard === false) return null; // 使用者显式关闭才放行
  if (question && PRIVACY_KEYWORDS.test(question)) {
    const m = question.match(PRIVACY_KEYWORDS);
    return `问题里提到敏感内容「${m[0]}」`;
  }
  if (file) {
    const name = path.basename(String(file));
    const m = name.match(PRIVACY_KEYWORDS);
    if (m) return `图片文件名含敏感词「${m[0]}」（${name}）`;
  }
  return null;
}

/** 屏幕上是否开着敏感窗口（遍历所有有标题的窗口；检测失败则放行并记日志，拦截是尽力而为） */
async function sensitiveWindowOpen() {
  try {
    // 窗口标题多为中文：PS 默认按 GBK 输出会被 Node 解成乱码，
    // 结果是「本该拦的敏感窗口一次都识别不到」。必须走 psOut 保 UTF-8。
    const { stdout } = await execFileP(PS(), psOut(
      'Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle }',
    ), { timeout: 10000, windowsHide: true });
    const hit = stdout.split(/\r?\n/).find((t) => t && PRIVACY_WINDOW.test(t));
    return hit ? hit.trim().slice(0, 60) : null;
  } catch (e) {
    log('vision', `敏感窗口检测失败（放行）：${e.message.slice(0, 80)}`);
    return null;
  }
}

/**
 * 看一张图，说出看到了什么。
 * @param {object} o {file|base64|url, question, maxTokens}
 */
export async function see(o = {}) {
  const s = soulTracked();
  const l = s.llm || {};
  // 隐私硬护栏第一关：问题与文件名（在任何读图之前）
  const hit = privacyHit(o.question, o.file);
  if (hit) {
    log('vision', `隐私护栏拦截看图：${hit}`);
    return { ok: false, privacy: true, error: `隐私护栏拦下了这次看图（${hit}）。密码、证件、银行卡这类内容我不看，这是底线。` };
  }
  const baseUrl = assertLocal(l.baseUrl || 'http://127.0.0.1:11434/v1');
  const model = models.select('vision').model || l.visionModel || 'qwen3-vl:4b';
  const question = o.question || '客观描述这张图：是什么、画面里有什么、有没有文字（有就把关键文字读出来）。不要评价，不要猜测身份。';

  // 视觉模型跑在 Ollama 上：先确保 Ollama 在线（没起就自动拉起），否则「看不见」
  const localVision = /127\.0\.0\.1|localhost|\[::1\]/i.test(String(l.baseUrl || 'http://127.0.0.1:11434/v1'));
  if (localVision) {
    const ready = await ensureOllama();
    if (!ready) {
      return { ok: false, error: '本机 Ollama 没起来，自动拉起也没成功（请手动打开 Ollama，或检查它是否损坏）', model };
    }
  }

  let imageUrl = o.url;
  if (!imageUrl && o.base64) imageUrl = String(o.base64).startsWith('data:') ? o.base64 : `data:image/jpeg;base64,${o.base64}`;
  if (!imageUrl && o.file) {
    if (!fs.existsSync(o.file)) return { ok: false, error: `图片不存在：${o.file}` };
    imageUrl = toDataUrl(await shrink(o.file));
  }
  if (!imageUrl) return { ok: false, error: '没有给图片（file / base64 / url 三选一）' };

  // 本机 Ollama 走原生 /api/chat（options 才生效，见 llm.mjs 里的详细说明）；
  // 别的本机引擎走 OpenAI 兼容端点。两条路的图片格式不一样，分开处理。
  const root = ollamaRoot(baseUrl);
  const isReasoner = !!models.isReasoner?.(model);
  const OPT_KEYS = ['num_ctx', 'num_gpu', 'num_thread', 'num_predict', 'keep_alive'];
  const opts = {
    ...(l.options || {}),
    ...Object.fromEntries(OPT_KEYS.filter((k) => l[k] !== undefined).map((k) => [k, l[k]])),
  };

  const body = root
    ? {
      model,
      messages: [{ role: 'user', content: question, images: [stripDataUrl(imageUrl)] }],
      stream: false,
      options: { ...opts, num_predict: o.maxTokens || 600, temperature: 0.3 },
      // 视觉模型默认爱思考，会把 token 花光导致正文为空
      ...(isReasoner ? {} : { think: false }),
    }
    : {
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageUrl } },
          { type: 'text', text: question },
        ],
      }],
      max_tokens: o.maxTokens || 600,
      temperature: 0.3,
      ...(isReasoner ? {} : { reasoning_effort: 'none' }),
    };

  const ask = async (b) => {
    const res = root
      ? await fetch(`${root}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(b),
        signal: AbortSignal.timeout((l.timeoutMs || 120000) + 60000),
      })
      : await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.decrypt(l.apiKey) || 'ollama'}` },
        body: JSON.stringify(b),
        signal: AbortSignal.timeout((l.timeoutMs || 120000) + 60000),
      });
    if (!res.ok) throw new Error(`视觉模型 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const d = await res.json();
    if (root) {
      const m = d.message || {};
      return String(m.content || m.thinking || '').trim();
    }
    const msg = d.choices?.[0]?.message || {};
    return (msg.content || msg.reasoning_content || '').trim();
  };

  try {
    let text = await ask(body);
    // 本地小模型偶尔吐空（尤其问题很短时）：换回通用描述再问一次
    if (!text) {
      const fallback = `${question}\n\n如果不好回答，就客观描述这张图：是什么、画面里有什么、有没有文字。150 字以内简体中文。`;
      if (root) {
        body.messages[0].content = fallback;
        body.options.temperature = 0.2;
        body.options.num_predict = 700;
      } else {
        body.messages[0].content[1].text = fallback;
        body.temperature = 0.2;
        body.max_tokens = 700;
      }
      text = await ask(body);
    }
    if (!text) throw new Error('视觉模型返回空');
    log('vision', `看图 → ${text.slice(0, 60)}`);
    return { ok: true, text, model };
  } catch (e) {
    log('vision', `看图失败：${e.message}`);
    return { ok: false, error: String(e.message).slice(0, 300), model };
  }
}

/** 看一眼屏幕（截屏 + 看图）。截图由 capture.mjs 三路兜底，换电脑也不容易失效。 */
export async function seeScreen(question = '这是使用者电脑的屏幕，客观描述正在用什么应用/网页、大概在做什么。') {
  // 隐私硬护栏第二关：屏幕上开着银行/密码/验证码类窗口时不看屏（在截屏之前拦）
  const win = await sensitiveWindowOpen();
  if (win && soulTracked()?.vision?.privacyGuard !== false) {
    log('vision', `隐私护栏拦截看屏：检测到敏感窗口「${win}」`);
    return { ok: false, privacy: true, error: `屏幕上开着敏感窗口「${win}」，我不看现在的屏幕。涉及密码、银行、验证码的界面是底线。` };
  }
  const dest = path.join(HERE, '..', 'Logs', `screen-now-${process.pid}.jpg`);
  try {
    const shot = await capture.screenShot(dest);
    if (!shot.ok) return { ok: false, error: shot.error };
    const r = await see({ file: shot.file, question });
    try { fs.unlinkSync(shot.file); } catch { /* 看完即删 */ }
    return { ...r, how: shot.how };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

/**
 * 看一眼摄像头 —— 「现实视觉」。
 * 和 seeScreen 的区别：屏幕是设备内部状态，摄像头照的是现实里的人和物，
 * 私密得多，所以调用前必须已经过了安全门（需使用者允许）。
 */
export async function seeCamera(question = '这是摄像头拍到的画面，客观描述：画面里有什么、有没有人、在做什么。不要猜测身份。', device = null) {
  const dest = path.join(HERE, '..', 'Logs', `camera-now-${process.pid}.jpg`);
  try {
    const c = await capture.cameraShot(dest, device);
    if (!c.ok) return { ok: false, error: c.error };
    const r = await see({ file: c.file, question });
    try { fs.unlinkSync(c.file); } catch { /* 看完即删 */ }
    return { ...r, device: c.device };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 300) };
  }
}

// ---------- 视频理解（2026-10-28，需求：图像视频音频都要能认） ----------
//
// 本地多模态模型一次吃不了视频，但可以「抽帧 + 听声」拼出完整的理解：
//   1) ffmpeg 在视频里均匀抽几帧画面 → 一帧一帧看（视觉模型）
//   2) ffmpeg 把音轨抽成 wav → 转文字（本机 whisper）
//   3) 两者合在一起，就是「看懂了这段视频」：画面在讲什么、声音在说什么。
// 全程本机，不上传。帧数和时长都有上限，别让一个两小时的视频把她累死。
import { FFMPEG } from './env.mjs';

const VIDEO_MAX_SECONDS = 20 * 60;   // 超过 20 分钟的视频只看前 20 分钟
const VIDEO_FRAMES = 4;

async function ff(args, timeout = 120000) {
  await execFileP(FFMPEG(), args, { timeout, windowsHide: true });
}

/**
 * 看一段视频文件（mp4/mkv/mov/webm…）：抽帧看画面 + 抽音轨转文字。
 * @param {string} file 视频路径
 * @param {object} o { question, frames }
 */
export async function seeVideo(file, o = {}) {
  const src = String(file || '');
  if (!src || !fs.existsSync(src)) return { ok: false, error: `视频不存在：${src}` };
  const hit = privacyHit(o.question, src);
  if (hit) return { ok: false, privacy: true, error: `隐私护栏拦下了（${hit}）。` };

  const tmp = path.join(HERE, '..', 'Logs', `video-${process.pid}`);
  fs.mkdirSync(tmp, { recursive: true });
  const frames = Math.max(1, Math.min(6, Number(o.frames) || VIDEO_FRAMES));
  try {
    // 1) 抽帧（均匀分布：第 1/N、2/N…个时间点各一帧，再拼成一张网格图省推理次数）
    const grid = path.join(tmp, 'grid.jpg');
    await ff(['-y', '-t', String(VIDEO_MAX_SECONDS), '-i', src,
      '-vf', `fps=${1 / Math.max(1, VIDEO_FRAMES)},scale=640:-1,tile=${frames}x1`, '-frames:v', '1', grid]);
    // 2) 抽音轨（16k 单声道 wav，whisper 要这个格式）
    const wav = path.join(tmp, 'audio.wav');
    await ff(['-y', '-t', String(VIDEO_MAX_SECONDS), '-i', src, '-vn', '-ac', '1', '-ar', '16000', wav]);

    const out = { ok: true, file: src, frames, seen: '', heard: '', text: '' };
    if (fs.existsSync(grid) && fs.statSync(grid).size > 1000) {
      const r = await see({
        file: grid,
        question: o.question || `这是同一段视频按时间顺序抽出的 ${frames} 帧画面（从左到右）。客观描述这段视频大概在讲什么、画面内容怎么变化、有没有文字。150 字以内。`,
      });
      if (r.ok) out.seen = r.text;
    }
    if (fs.existsSync(wav) && fs.statSync(wav).size > 1000) {
      try {
        const audioMod = await import('./audio.mjs');
        if (audioMod.isAvailable()) {
          const r = await audioMod.transcribeFile(wav, { lang: o.lang || 'zh' });
          out.heard = String(r?.text || '').trim().slice(0, 1200);
        }
      } catch (e) { out.audioError = String(e.message).slice(0, 150); }
    }
    out.text = [out.seen, out.heard ? `声音内容：${out.heard}` : ''].filter(Boolean).join('\n');
    if (!out.text) return { ok: false, error: '抽帧和抽音轨都没拿到东西（文件是不是坏了？）' };
    log('vision', `看视频 → 画面：${(out.seen || '').slice(0, 50)}｜声音：${(out.heard || '').slice(0, 50)}`);
    return out;
  } catch (e) {
    return { ok: false, error: `看视频失败：${String(e.message).slice(0, 250)}` };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
  }
}
