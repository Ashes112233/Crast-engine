// stickers.mjs —— QQ 表情包库（2026-11-01 需求：目前无法在 QQ 保存表情包并使用）。
//
// 能力：
//   · 使用者在 QQ 发来图片/表情包 → qqbot 把图片字节交给这里存进 Stickers/，
//     自动起一个短名字 + 一句描述（视觉模型；失败就用时间戳名），并记进 Stickers/_library.json；
//   · 她以后在回复末尾写 ⟦sticker:名字⟧ 就能把这张图发回 QQ（qqbot.sendSticker 用 base64 发）；
//   · 同一张图重复发 → 按内容哈希去重，不会堆一堆副本。
// 边界：默认只收使用者私聊的图（群聊/好友不存），单张上限 stickers.maxKB；只存不改图。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { soul as soulCfg, log } from './store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = path.join(ROOT, 'Stickers');
const LIB = path.join(DIR, '_library.json');

const DEFAULTS = {
  enabled: true,
  saveFromMasterPrivate: true,
  saveFromGroups: false,
  maxKB: 4096,
  autoName: true,
  maxInPrompt: 20,
  // 2026-11-08：表情包在特定条件下可以**替代**文字发言/回复（不是只能配图）
  standalone: {
    enabled: true,
    maxPerHour: 6,          // 一小时最多这么多次「只发表情」
    minGapMs: 4 * 60 * 1000, // 两次之间至少隔这么久，别变成刷屏
    maxConsecutive: 1,      // 不许连着两条都只发表情
    maxTextChars: 14,       // 文字超过这个长度就不替换（明显在说事）
    allowProactive: true,   // 主动发言也允许用纯表情（「戳一下」那种）
  },
};

let lastSaved = '';

export function cfg() {
  let raw = {};
  try { raw = soulCfg()?.stickers || {}; } catch { /* 默认 */ }
  const c = { ...DEFAULTS, ...raw };
  c.standalone = { ...DEFAULTS.standalone, ...(raw.standalone || {}) };
  return c;
}

// ---------------- 只发表情（替代文字）的判定 ----------------

/** 把回复拆成「文字 + 表情名」；stickerOnly = 模型整条只写了一个表情标记 */
export function parseReply(text) {
  const s = String(text ?? '');
  const m = s.match(/⟦sticker:([^⟧]+)⟧/);
  if (!m) return { text: s.trim(), sticker: '', stickerOnly: false };
  const body = s.replace(/⟦sticker:[^⟧]+⟧/g, '').trim();
  return { text: body, sticker: m[1].trim(), stickerOnly: body.length === 0 };
}

/** 使用者在问事实 / 要她做事时，绝不能拿一个表情糊过去 */
const NEEDS_INFO = /[?？]|怎么|为什么|多少|几点|帮我|打开|查一下|查查|设置|文件|代码|路径|是不是|能不能|可不可以|记得|刚才|什么时候|在哪|解释|翻译|算一下|写|做|念|唱|播|发给我|告诉我/;

const rate = { hour: '', used: 0, lastAt: 0, consecutive: 0 };

function rateResetIfNeeded() {
  const h = new Date().toISOString().slice(0, 13);
  if (rate.hour !== h) { rate.hour = h; rate.used = 0; }
}

/**
 * 这一条能不能「只发表情、不写文字」？
 * 条件是刻意收紧的：只有使用者在 QQ 私聊、不在工作/语音态、不是在问信息或要她做事、
 * 回复本身是一句短的情绪反应（或模型明确只写了表情）、且没超频率时才允许。
 * 只是**判定**，不发东西、不改计数；真正发出去后由调用方 noteStandaloneSent()。
 */
export function standaloneDecision({ text = '', sticker = '', stickerOnly = false, topic = '',
  channel = 'qq', who = 'master', work = false, voice = false, source = 'reply' } = {}) {
  const c = cfg();
  const deny = (reason) => ({ replace: false, reason });
  if (!sticker) return deny('没有表情标记');
  if (!c.enabled || c.standalone.enabled === false) return deny('功能关着');
  if (!get(sticker)) return deny(`库里没有「${sticker}」`);
  if (channel !== 'qq') return deny('不是 QQ 渠道');
  if (String(who) !== 'master') return deny('不是使用者');
  if (work) return deny('工作姿态要给信息');
  if (voice) return deny('语音模式要念文字');
  if (source === 'proactive' && c.standalone.allowProactive === false) return deny('主动发言不许纯表情');
  if (NEEDS_INFO.test(String(topic || ''))) return deny('使用者在问事/要她做事');

  const clean = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '');
  if (!stickerOnly) {
    if (!clean) return deny('没有文字也没有表情');
    if (clean.length > Number(c.standalone.maxTextChars || 14)) return deny('文字太长，在说事');
    if (NEEDS_INFO.test(clean)) return deny('文字里在问事/说信息');
    if (/[0-9A-Za-z]{4,}/.test(clean)) return deny('文字里有数字/英文术语');
  }

  rateResetIfNeeded();
  if (rate.used >= Number(c.standalone.maxPerHour || 6)) return deny('这一小时纯表情用完了');
  if (Date.now() - rate.lastAt < Number(c.standalone.minGapMs || 0)) return deny('离上次纯表情太近');
  if (rate.consecutive >= Number(c.standalone.maxConsecutive || 1)) return deny('上一条已经是纯表情');
  return { replace: true, reason: '', sticker };
}

/** 真的把纯表情发出去了才记账 */
export function noteStandaloneSent() {
  rateResetIfNeeded();
  rate.used += 1;
  rate.lastAt = Date.now();
  rate.consecutive += 1;
}

/** 发了正常文字 → 打断「连续纯表情」计数 */
export function noteTextSent() {
  rate.consecutive = 0;
}

export function standaloneStatus() {
  rateResetIfNeeded();
  return { ...rate, cfg: cfg().standalone };
}

function ensureDir() {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* ignore */ }
}

/** 读元数据（文件缺失/坏了就当空库，绝不因一本书坏掉整库） */
function readLib() {
  try {
    const j = JSON.parse(fs.readFileSync(LIB, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}
function writeLib(lib) {
  ensureDir();
  try { fs.writeFileSync(LIB, JSON.stringify(lib, null, 2) + '\n', 'utf8'); } catch { /* ignore */ }
}

/** 名字清洗：去掉空白/标点/符号（文件名安全），最多 12 字 */
export function sanitizeName(raw) {
  const s = String(raw || '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(/[\\/:*?"<>|]+/g, '')
    .trim();
  return s.slice(0, 12);
}

function stampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `表情_${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function detectExt(buf) {
  if (!buf || buf.length < 12) return 'png';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return 'png';
}

function fileOf(base, meta) {
  return path.join(DIR, `${base}.${(meta && meta.ext) || 'png'}`);
}

function uniqueBase(base, lib) {
  let b = base || stampName();
  if (!lib[b] && !fs.existsSync(fileOf(b, { ext: 'png' })) && !fs.existsSync(fileOf(b, { ext: 'jpg' }))
    && !fs.existsSync(fileOf(b, { ext: 'gif' })) && !fs.existsSync(fileOf(b, { ext: 'webp' }))) return b;
  for (let i = 2; i < 100; i++) {
    if (!lib[`${b}-${i}`]) return `${b}-${i}`;
  }
  return `${b}-${Date.now()}`;
}

/** 表情包列表（按加入时间排序；提示词里只取前 maxInPrompt 个） */
export function list() {
  const lib = readLib();
  return Object.entries(lib)
    .map(([name, m]) => ({ name, desc: String(m?.desc || ''), file: fileOf(name, m), ext: m?.ext || 'png', addedAt: Number(m?.addedAt) || 0 }))
    .filter((it) => fs.existsSync(it.file))
    .sort((a, b) => (a.addedAt - b.addedAt) || a.name.localeCompare(b.name));
}

/** 存一张图（字节）。返回 {ok, name, desc, file, duplicate} */
export function addBuffer(buf, { ext = '', desc = '', name = '', from = 'master' } = {}) {
  const c = cfg();
  if (!c.enabled) return { ok: false, error: '表情包功能关了（soul.json → stickers.enabled）' };
  if (!buf || !buf.length) return { ok: false, error: '空的图片数据' };
  const maxKB = Number(c.maxKB) || 4096;
  if (buf.length > maxKB * 1024) return { ok: false, error: `图片太大（${Math.round(buf.length / 1024)}KB > ${maxKB}KB）` };
  ensureDir();
  const hash = crypto.createHash('sha1').update(buf).digest('hex');
  const lib = readLib();
  const dup = Object.entries(lib).find(([, m]) => m && m.hash === hash);
  if (dup) {
    const [base, m] = dup;
    lastSaved = base;
    log('stickers', `表情包已存在（内容相同）：${base}`);
    return { ok: true, duplicate: true, name: base, desc: String(m.desc || ''), file: fileOf(base, m) };
  }
  const realExt = ext || detectExt(buf);
  const base = uniqueBase(sanitizeName(name) || '', lib);
  const file = fileOf(base, { ext: realExt });
  try { fs.writeFileSync(file, buf); } catch (e) { return { ok: false, error: `写文件失败：${e.message}` }; }
  lib[base] = { desc: String(desc || '').slice(0, 80), addedAt: Date.now(), from: String(from || 'master'), hash, ext: realExt };
  writeLib(lib);
  lastSaved = base;
  log('stickers', `存下表情包：${base}（${Math.round(buf.length / 1024)}KB，${realExt}）`);
  return { ok: true, duplicate: false, name: base, desc: lib[base].desc, file };
}

/** 用视觉模型给刚存的表情包起个短名字（失败/关掉就保留原名）。返回最终名字 */
export async function autoNameWithVision(base) {
  const c = cfg();
  if (!c.autoName) return base;
  const lib = readLib();
  const meta = lib[base];
  if (!meta) return base;
  const file = fileOf(base, meta);
  try {
    const v = await import('./vision.mjs');
    const r = await v.see({
      file,
      question: '这是使用者发来的表情包图片。用一个不超过 6 个字的中文词或短语概括它的内容或情绪（只输出这个词/短语，不要解释、不要标点、不要引号）。',
    });
    const desc = String(r?.text || r?.description || '').replace(/\s+/g, '').trim().slice(0, 40);
    if (!desc) return base;
    const short = sanitizeName(desc).slice(0, 6);
    if (!short) return base;
    const renamed = rename(base, short);
    const lib2 = readLib();
    if (lib2[renamed] && !lib2[renamed].desc) { lib2[renamed].desc = desc; writeLib(lib2); }
    return renamed;
  } catch (e) {
    log('stickers', `自动起名失败（保留原名 ${base}）：${e.message.slice(0, 80)}`);
    return base;
  }
}

/** 改名（文件 + 元数据一起改） */
export function rename(oldName, newName) {
  const old = String(oldName || '').trim();
  const base = sanitizeName(newName);
  const lib = readLib();
  if (!old || !lib[old]) return { ok: false, error: `没有叫「${old}」的表情包` };
  if (!base) return { ok: false, error: '新名字不合法' };
  if (base === old) return { ok: true, name: base, renamed: false };
  if (lib[base]) return { ok: false, error: `已经有「${base}」这个表情包了` };
  const meta = lib[old];
  const src = fileOf(old, meta);
  const dst = fileOf(base, meta);
  try { fs.renameSync(src, dst); } catch (e) { return { ok: false, error: `改名失败：${e.message}` }; }
  lib[base] = { ...meta, renamedFrom: old, renamedAt: Date.now() };
  delete lib[old];
  writeLib(lib);
  if (lastSaved === old) lastSaved = base;
  log('stickers', `表情包改名：${old} → ${base}`);
  return { ok: true, name: base, renamed: true };
}

/** 删除（测试/整理用） */
export function remove(name) {
  const lib = readLib();
  if (!lib[name]) return { ok: false, error: '没有这个表情包' };
  try { fs.rmSync(fileOf(name, lib[name]), { force: true }); } catch { /* ignore */ }
  delete lib[name];
  writeLib(lib);
  if (lastSaved === name) lastSaved = '';
  return { ok: true };
}

/** 按名字取一条（精确 → 忽略大小写）；没有返回 null */
export function get(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const items = list();
  return items.find((it) => it.name === n) || items.find((it) => it.name.toLowerCase() === n.toLowerCase()) || null;
}

/** 找名字（精确 → 忽略大小写 → 包含匹配） */
function findName(name) {
  const items = list();
  const n = String(name || '').trim();
  if (!n) return null;
  return items.find((it) => it.name === n)
    || items.find((it) => it.name.toLowerCase() === n.toLowerCase())
    || items.find((it) => it.name.includes(n) || n.includes(it.name))
    || null;
}

/** 发图用的 payload：{ok, name, file, base64}（base64 给 OneBot，最兼容） */
export function sendPayload(name) {
  const hit = findName(name);
  if (!hit) return { ok: false, error: `找不到表情包「${name}」` };
  try {
    const buf = fs.readFileSync(hit.file);
    return { ok: true, name: hit.name, file: hit.file, ext: hit.ext, base64: `base64://${buf.toString('base64')}` };
  } catch (e) { return { ok: false, error: `读图片失败：${e.message}` }; }
}

export function lastSavedName() { return lastSaved; }

export function status() {
  const items = list();
  return { count: items.length, lastSaved, names: items.slice(-30).map((it) => it.name) };
}
