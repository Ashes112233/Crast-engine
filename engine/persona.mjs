// Persona —— 人格层（可塑）。
// 默认人格是一个可替换的陪伴人格，但它只是一个配置文件：可以切换、复制、改写、新建。
// 每个 persona 带：自我叙述、语气参数、大五人格 OCEAN、性格旋钮、口癖例句、桌宠动作映射。
// 文件：Soul/Persona/<id>.json，当前用哪个记在 Soul/Persona/index.json。
import { readJSON, writeJSON, log } from './store.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = 'Persona';
const IDX = `${DIR}/index.json`;
// 从自身位置推导 Soul 根目录：换个盘、换台电脑拷过去都能用，不用改代码
export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function loadIndex() { return readJSON(IDX, { current: 'maid', personas: ['maid'] }); }

export function list() {
  const idx = loadIndex();
  const dir = path.join(ROOT, DIR);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json'); } catch { /* 目录还没有 */ }
  const out = [];
  for (const f of files) {
    const p = readJSON(`${DIR}/${f}`, null);
    if (p?.id) out.push({ id: p.id, name: p.name, native: !!p.builtin, desc: p.essence?.slice(0, 40) || '' });
  }
  return out;
}

export function current() {
  const idx = loadIndex();
  let p = readJSON(`${DIR}/${idx.current}.json`, null);
  if (!p) {
    p = readJSON(`${DIR}/maid.json`, null);
    if (p) { idx.current = 'maid'; writeJSON(IDX, idx); }
  }
  return p;
}

export function get(id) { return readJSON(`${DIR}/${id}.json`, null); }

export function use(id) {
  if (!get(id)) return { ok: false, error: `没有这个人格：${id}` };
  const idx = loadIndex();
  idx.current = id;
  writeJSON(IDX, idx);
  log('persona', `切换人格 → ${id}`);
  return { ok: true, current: id, name: get(id).name };
}

/** 新建人格（可从现有人格复制后改） */
export function create(id, obj, { from } = {}) {
  const base = from ? get(from) : null;
  const p = {
    id,
    name: obj.name || id,
    builtin: false,
    ...(base ? { essence: base.essence, voice: { ...base.voice }, ocean: { ...base.ocean }, knobs: { ...base.knobs }, samples: [...(base.samples || [])], petMotions: { ...base.petMotions } } : {}),
    ...obj,
  };
  delete p.builtin;
  p.builtin = false;
  writeJSON(`${DIR}/${id}.json`, p);
  const idx = loadIndex();
  if (!idx.personas.includes(id)) idx.personas.push(id);
  writeJSON(IDX, idx);
  log('persona', `新建人格 ${id}${from ? `（复制自 ${from}）` : ''}`);
  return p;
}

/** 局部改写人格（Progress 与使用者都能调） */
export function update(id, patch) {
  const p = get(id);
  if (!p) return { ok: false, error: '没有这个人格' };
  const next = deepMerge(p, patch);
  next.id = id;
  writeJSON(`${DIR}/${id}.json`, next, { backup: true });
  log('persona', `人格 ${id} 已更新`);
  return { ok: true, persona: next };
}

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) out[k] = deepMerge(a[k], v);
    else out[k] = v;
  }
  return out;
}

/** 生成给模型的人格指令（system prompt 的核心段） */
export function directive() {
  const p = current();
  if (!p) return '';
  const v = p.voice || {};
  const k = p.knobs || {};
  const o = p.ocean || {};
  const lines = [
    `【你是谁】${p.essence}`,
    p.backstory ? `【你的来历】${p.backstory}` : '',
    `【说话方式】自称「${v.firstPerson || '我'}」，称呼对方「${v.callMaster || '你'}」；句尾常用：${(v.enders || ['。']).join(' / ')}；每句尽量不超过 ${v.maxChars || 140} 字。`,
    (v.avoid?.length) ? `【绝对不要说】${v.avoid.join('、')}` : '',
    `【性格旋钮】傲娇 ${k.tsundere ?? 0.4}／温柔 ${k.warmth ?? 0.7}／正式 ${k.formality ?? 0.3}／俏皮 ${k.playfulness ?? 0.5}／话多 ${k.verbosity ?? 0.5}（0~1）`,
    o && Object.keys(o).length ? `【大五人格】开放性 ${o.O}／尽责 ${o.C}／外向 ${o.E}／宜人 ${o.A}／神经质 ${o.N}——按这个性格反应，不要平铺直叙。` : '',
    (p.samples?.length) ? `【你的口吻参考】\n${p.samples.map((s) => `- ${s}`).join('\n')}` : '',
    (p.motto?.length) ? `【你的信条】${p.motto.join('；')}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}

/** 情绪 → 桌宠动作（人格可覆盖 Chemical 的默认映射） */
export function motionFor(emotion) {
  const p = current();
  const m = p?.petMotions || {};
  return m[emotion] || null;
}

/** 把人格转成一句自我介绍（给 /status 用） */
export function describe() {
  const p = current();
  if (!p) return '（没有加载人格）';
  return `${p.name}：${(p.essence || '').slice(0, 60)}`;
}
