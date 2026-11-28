// Msg —— 出言控制层（单条消息能有多长、长了怎么拆）。
//
// 以前各通道各管各的：桌宠气泡砍到 200 字（砍完就丢了，剩下的压根没说给使用者听），
// 别的通道又放任长文一口气发出去。现在统一从这里管：
//   · 单条上限写在 soul.json 的 output.maxMessageChars（默认 1000）
//   · 超了不截断，按顺序拆成多条发出去 —— 她是能说完一段话的，不该被砍半句
//   · 拆在句子/段落边界上，读起来是「接着说」，不是机器切断
import { soul, soulTracked } from './store.mjs';

/** 默认上限。使用者的规矩：单条 1000 字，原来配得比 1000 大就照原来不动。 */
export const MSG_LIMIT_DEFAULT = 1000;

/** 桌宠气泡一次能舒服显示的字数（气泡就这么大，不是不想说，是显示不下） */
export const PET_BUBBLE_MAX = 200;

/**
 * 当前单条消息上限。
 * 规则：配置里给了就用；给的值比默认值 1000 大 —— 那是使用者自己放宽的，原样保留不还回去。
 */
export function msgLimit() {
  const raw = Number(soulTracked()?.output?.maxMessageChars);
  return Number.isFinite(raw) && raw > MSG_LIMIT_DEFAULT ? raw : MSG_LIMIT_DEFAULT;
}

/** 断了就算说完了的标点 */
const SENTENCE_END = /([。！？!?…；;])\s*/g;

// ---------------- 段内情绪标签（2026-10-31 任务七）----------------
// 语音模式下要求模型用 [sad]/[happy]/[angry] 包裹情绪转折的片段；
// 这些标签只给本地合成器分段用，**绝不能出现在文字消息/气泡里，也绝不能被念出来**。
// 未知的 ASCII 标签也一并丢掉：宁可少几个括号，也不能让「[sad]」被 TTS 读成英文单词。
const EMOTION_TAG_MAP = {
  happy: 'joy', joy: 'joy', excited: 'joy', glad: 'joy', cheerful: 'joy',
  sad: 'sad', sadness: 'sad', lonely: 'sad', down: 'sad',
  angry: 'anger', anger: 'anger', mad: 'anger', annoyed: 'anger',
  fear: 'fear', scared: 'fear', nervous: 'fear', anxious: 'fear',
  calm: 'calm', neutral: 'calm',
};
const TAG_RE = /\[\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9_-]{1,15})\s*\]/g;

/** 去掉 [emotion]/[/emotion] 以及未知 ASCII 标签（文字展示、兜底合成都用它） */
export function stripEmotionTags(text) {
  return String(text ?? '').replace(TAG_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 解析段内情绪标签，返回 { clean, hasTags, segments:[{text,emotion}] }。
 * - 标签按开/闭顺序切段；没闭合的标签作用到文末；
 * - 相邻同情绪段合并；超过 4 段视为模型失控 → 整段合成（返回空 segments）；
 * - clean 是去掉所有标签后的可念文字。
 */
export function parseEmotionSegments(text) {
  const raw = String(text ?? '');
  const segments = [];
  let curEmotion = '';
  let curText = '';
  let hasTags = false;
  let last = 0;
  const push = () => {
    const t = curText.replace(/[ \t]{2,}/g, ' ').trim();
    if (t) segments.push({ text: t, emotion: curEmotion });
    curText = '';
  };
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(raw))) {
    curText += raw.slice(last, m.index);
    last = TAG_RE.lastIndex;
    const emo = EMOTION_TAG_MAP[String(m[2]).toLowerCase()];
    if (!emo) continue;                       // 未知标签：直接丢弃
    hasTags = true;
    push();
    curEmotion = m[1] === '/' ? '' : emo;
  }
  curText += raw.slice(last);
  push();
  const clean = raw.replace(TAG_RE, '').replace(/[ \t]{2,}/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  if (!hasTags) return { clean, hasTags: false, segments: [] };
  const merged = [];
  for (const s of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.emotion === s.emotion) prev.text += s.text;
    else merged.push({ ...s });
  }
  if (merged.length > 4) return { clean, hasTags: true, segments: [] };   // 段太多：整段合成
  return { clean, hasTags: true, segments: merged };
}

/** 剔除 <msg> 分段标记（当前没有这个机制；未来引入时语音模式兜底用） */
const MSG_TAG = /<\/?msg(?:\s[^>]*)?>/gi;
export function stripSegmentTags(text) {
  return String(text ?? '').replace(MSG_TAG, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 把一段话按上限拆成若干条。
 * 优先顺序：空行（分段）→ 句末标点 → 换行 → 实在不行才硬切。
 * 每一步都保证不会丢字。
 * single=true（语音模式）：剔除分段标记后整段一条，绝不再拆 —— 保证语音和文字一一对应。
 */
export function splitForSend(text, limit = msgLimit(), { single = false } = {}) {
  const t = single ? stripSegmentTags(text) : String(text || '').trim();
  if (!t) return [];
  if (single) return [t];
  const max = Number(limit) > 0 ? Number(limit) : MSG_LIMIT_DEFAULT;
  if (t.length <= max) return [t];

  const out = [];
  let rest = t;

  const hardCut = (s) => {
    // 单句本身超长（没标点的一段话）：按字数切，最后剩下的全部带走
    const pieces = [];
    let s2 = s;
    while (s2.length > max) { pieces.push(s2.slice(0, max)); s2 = s2.slice(max); }
    if (s2) pieces.push(s2);
    return pieces;
  };

  while (rest.length > max) {
    const head = rest.slice(0, max);

    // 1) 优先在最后一段空行处分：段落是最自然的「说完一块」
    let cut = head.lastIndexOf('\n\n');
    // 2) 其次最后一个句末标点（标点要留在上一条里）
    if (cut <= 0) {
      let last = -1;
      for (const m of head.matchAll(SENTENCE_END)) last = m.index + m[0].length;
      cut = last > 0 ? last : -1;
    }
    // 3) 再其次最后一个换行
    if (cut <= 0) cut = head.lastIndexOf('\n');
    // 4) 兜底：硬切
    if (cut <= 0) {
      const pieces = hardCut(rest);
      for (let i = 0; i < pieces.length - 1; i++) out.push(pieces[i]);
      rest = pieces[pieces.length - 1];
      continue;
    }

    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) out.push(rest);
  return out.filter(Boolean);
}
