// Reply —— 输出净化层。
// 使用者嫌本地模型（尤其 deepseek 系）爱在结尾加一串引导词和「还有其他问题吗」。
// 这里统一收口：
//   1) stripBoilerplate —— 砍掉客服腔尾巴（引导提问、自荐、免责声明、复述问题）
//   2) quickAnswer      —— 算术/时间/日期这类有唯一答案的，直接算，不劳模型开口
//   3) trimRamble       —— 短问短答：问题很短时，回答不许长篇大论
import { soul, log, soulTracked } from './store.mjs';
import { isQuestionIntent } from './intent.mjs';

// ---------- 1. 砍尾巴 ----------
// 只砍「结尾」的客套，正文里提到这些词不动
const TAIL_PATTERNS = [
  /还有(?:什么|其他|别的|任何)?(?:问题|疑问|需要|想知道的|可以帮)[^。！？\n]{0,18}[吗呢么啊？?]?\s*[。．.]?\s*$/i,
  /(?:如果|如|若|要是)(?:你|您)(?:还有|需要|想|想要|希望)[^。！？\n]{0,24}[。．.]?\s*$/i,
  /(?:欢迎|随时|继续)(?:随时)?(?:提问|提问|咨询|来问|问我|追问|联系)[^。！？\n]{0,12}[。．.]?\s*$/i,
  /希望(?:我的)?(?:回答|解答|解释|这些|以上)(?:内容)?(?:对|能)[^。！？\n]{0,16}(?:有帮助|帮到|有用|所帮助)[^。！？\n]{0,10}[。．.]?\s*$/i,
  /(?:以上)?(?:仅供|^仅)?参考(?:一下|而已)?[。．.]?\s*$/i,
  /具体情况(?:请|建议|需)[^。！？\n]{0,20}[。．.]?\s*$/i,
  /建议(?:你|您)?咨询[^。！？\n]{0,20}[。．.]?\s*$/i,
  /我可以(?:继续|再)[^。！？\n]{0,20}[。．.]?\s*$/i,
  /(?:需要我|要不要我|想让我)[^。！？\n]{0,24}[吗呢？?]?\s*[。．.]?\s*$/i,
  /请(?:随时|继续)[^。！？\n]{0,12}(?:提问|告知|告诉我)[。．.]?\s*$/i,
  /^(?:好的|嗯|OK)[，,、]?\s*(?:我)?(?:会|已)?(?:继续|随时)[^。！？\n]{0,16}[。．.]?\s*$/i,
];

// 正文中间也可能夹一句（比如换行后的单独一行），这类整行删掉
const LINE_PATTERNS = [
  /^\s*(?:如果|若)(?:你|您)?(?:还有|需要)[^\n]{0,30}(?:问题|帮助)[^\n]{0,20}[。．.]?\s*$/i,
  /^\s*(?:还有|另外)?(?:什么|其他)?(?:问题|需要帮助)[^\n]{0,20}[吗呢？?]?\s*$/i,
  /^\s*(?:希望|愿)[^\n]{0,24}(?:有帮助|帮到你)[^\n]{0,10}[。．.]?\s*$/i,
  /^\s*(?:欢迎|请随时)[^\n]{0,20}[。．.]?\s*$/i,
  /^\s*(?:注|注意|温馨提示)[：:][^\n]{0,60}$/i,
  /^\s*(?:免责声明|声明)[：:][^\n]{0,80}$/i,
];

/** 复述问题：模型爱把使用者的话重说一遍（「你问的是 1+1 等于几。」），删 */
function stripRestatement(text, question) {
  let s = String(text || '');
  const q = String(question || '').trim();
  if (q.length < 4) return s;
  // 取问题里的关键词（≥2 字的连续片段），出现在开头 30 字内且后面跟「是/问的是」之类 → 删这半句
  const core = q.replace(/[？?！!。．.,，、请帮我说一下的是吗呢啊呀]/g, '').trim();
  if (core.length < 3) return s;
  const rx = new RegExp(`^[^。！？\\n]{0,12}?(?:你|您)?(?:问的|说的是|提到的|想知道的)?(?:是|就是)?\\s*${escapeRx(core.slice(0, 24))}\\s*(?:，|,|。|！|？|\\n|:|：|——|-)`);
  if (rx.test(s)) s = s.replace(rx, '');
  return s;
}

function lcsLen(a, b) {
  const m = a.length; const n = b.length;
  let prev = new Array(n + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= m; i++) {
    const cur = new Array(n + 1).fill(0);
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j]; }
    }
    prev = cur;
  }
  return best;
}

/**
 * 开头复述：她有个毛病——把使用者刚说的话原样再念一遍当开场
 * （使用者说「刚出门跑了三公里」，她回「使用者回来啦，刚出门跑了三公里呢！」）。
 * 这种整复读唠 any 直接把第一句砍掉，只留下她自己接着说的话。
 */
export function stripOpeningEcho(text, question) {
  const s = String(text ?? '').trim();
  const norm = (t) => String(t || '').replace(/[\s\p{P}\p{S}]/gu, '');
  const x = norm(s);
  const y = norm(question);
  if (x.length < 16 || y.length < 6) return s;
  if (lcsLen(x.slice(0, 34), y) < 8) return s;
  const stops = ['。', '！', '？', '\n', '，', ',']
    .map((c) => s.indexOf(c)).filter((i) => i >= 0);
  const cut = stops.length ? Math.min(...stops) : -1;
  const rest = cut > 0 ? s.slice(cut + 1).trim() : '';
  return rest.length >= 8 ? rest : s;
}

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 砍掉结尾客套（会连砍几句，直到尾巴干净） */
export function stripBoilerplate(text, question = '') {
  let s = String(text ?? '').trim();
  if (!s) return s;

  // 逐行清掉整行的客套
  s = s.split('\n').filter((ln) => !LINE_PATTERNS.some((rx) => rx.test(ln))).join('\n');

  // 结尾客套连砍（最多 4 轮，防止把正文砍光）
  for (let i = 0; i < 4; i++) {
    const before = s;
    for (const rx of TAIL_PATTERNS) s = s.replace(rx, '').trim();
    // 砍完可能留下悬空的连词残句（「…打开了。如果你」），按句切掉最后一段
    const segs = s.split(/(?<=[。！？!?\n])/);
    if (segs.length > 1 && DANGLING.test(String(segs[segs.length - 1]).trim())) { segs.pop(); s = segs.join('').trim(); }
    if (s === before) break;
    if (s.length < 2) break;
  }

  if (question) s = stripRestatement(s, question);

  // 收尾：去掉悬空的标点与空行
  s = s.replace(/[\s，,、]+$/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return s || String(text ?? '').trim();   // 万一砍光了，退回原文（宁可啰嗦也别空回复）
}

// ---------- 2. 快答 ----------
const NUM_WORDS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** 中文数字 → 阿拉伯数字（逐位累加，覆盖到几千几百几十几；认不出来返回 NaN） */
function cn2num(s) {
  const t = String(s).trim();
  if (!t) return NaN;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/[^零一二两三四五六七八九十百千万]/.test(t)) return NaN;   // 含别的字就别硬猜
  let total = 0, section = 0, num = 0;
  for (const ch of t) {
    // 位词（十/百/千/万）必须先判断：NUM_WORDS 里也有「十:10」，顺序反了会把「二十」算成 10
    if (ch === '十') { section += (num || 1) * 10; num = 0; }
    else if (ch === '百') { section += (num || 1) * 100; num = 0; }
    else if (ch === '千') { section += (num || 1) * 1000; num = 0; }
    else if (ch === '万') { total += (section + num) * 10000; section = 0; num = 0; }
    else if (ch in NUM_WORDS) num = NUM_WORDS[ch];
  }
  return total + section + num;
}

/** 把「一加一」「3乘4」之类翻成可计算的表达式 */
function toExpr(raw) {
  let s = String(raw).trim()
    .replace(/[＋﹢]/g, '+').replace(/[－−–—]/g, '-')
    .replace(/[＊×✕✖]/g, '*').replace(/[／÷]/g, '/')
    .replace(/[（]/g, '(').replace(/[）]/g, ')')
    .replace(/\s+/g, '');
  // 顺序很讲究：先去掉疑问尾巴 → 再把中文运算符换成符号 → 最后才翻中文数字，
  // 否则「二十五乘四」里的「乘」会把中文数字串截断，翻出「5*4」这种错误算式。
  s = stripQuestionTail(s);
  // 开场白先剥掉：「帮我算下 3乘4」「算一下 23*47」里的「帮我算下/算一下」不是算式的一部分
  // （不剥的话残留汉字会让下面第 151 行直接判「不是算式」，快答漏接、整句落到慢路）
  s = s.replace(/^(帮我|请你?|麻烦你?|给我|帮忙)?(快?速?)?(算一?下|算一?算|算算|计算一?下|计算|求一?下|求)/, '');
  // 双字运算符必须在单字之前，否则「乘以」会被拆成「乘」+「以」（3**4 = 81 就是这么来的）
  s = s.replace(/加上|再加|加/g, '+')
    .replace(/减去|减/g, '-')
    .replace(/乘以|乘上|乘/g, '*')
    .replace(/除以|除/g, '/');
  s = s.replace(/[零一二两三四五六七八九十百千万]{1,6}/g, (m) => {
    const n = cn2num(m);
    return Number.isFinite(n) ? String(n) : m;
  });
  s = stripQuestionTail(s);
  // 还有没翻过来的中文 → 说明这不像算式，别硬算（硬算会算出「一百除以四 = 0.25」这种错答案）
  if (/[一-龥]/.test(s)) return '';
  s = s.replace(/[^0-9+\-*/().%^]/g, '');
  return s;
}

/** 去掉「等于几 / 是多少 / 几 / 多少」这类疑问尾巴，只留算式本身 */
function stripQuestionTail(s) {
  return String(s)
    .replace(/等于几多?少?|等于啥|等于?多少|是多少|是几|多?多少|结果|答案|[？?]+$/g, '')
    .trim();
}

// 悬空的连词尾巴：砍客套时经常剩下「…打开了。如果你」这种残句
const DANGLING = /^(?:如果|如|若|要是|还有|另外|此外|同时|欢迎|请随时|随时|需要我|要不要我|希望)(?:你|您)?[^。！？\n]{0,10}$/;

/**
 * 有唯一答案的问题就直接算，不让模型瞎发挥。
 * 命中返回字符串，没命中返回 null。
 */
export function quickAnswer(text) {
  const q = String(text ?? '').trim();
  if (!q || q.length > 60) return null;

  // --- 算术 ---
  if (/[+\-*/×÷＋－＊／^%]|(加|减|乘|除|等于|是多少|等于几)/.test(q)) {
    let expr = toExpr(q);
    // 「…等于几/是多少」去掉尾巴
    expr = expr.replace(/(等于|是多少|等于几|几|多少|的?结果|是?多少)/g, '');
    if (expr && /^[0-9+\-*/().%^\s]+$/.test(expr) && /[0-9]/.test(expr) && /[+\-*/^%]/.test(expr)) {
      try {
        const norm = expr.replace(/\^/g, '**').replace(/(\d+(\.\d+)?)%/g, '($1/100)');
        // eslint-disable-next-line no-new-func
        const v = Function(`"use strict";return (${norm});`)();
        if (typeof v === 'number' && Number.isFinite(v)) {
          const shown = Number.isInteger(v) ? String(v) : String(Math.round(v * 1e10) / 1e10);
          return `${expr.replace(/\*\*/g, '^')} = ${shown}`;
        }
      } catch { /* 算不出来就交给模型 */ }
    }
  }

  // --- 时间 / 日期 / 星期 ---
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  if (/现在几点|几点了|现在时间|现在是什么时间|时间是多少/.test(q)) return `现在是 ${hh}:${mm}。`;
  if (/今天(几号|是什么日子|日期)|今天是几月几日|几月几号/.test(q)) {
    return `今天是 ${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日。`;
  }
  if (/星期几|周几/.test(q)) {
    return `今天是星期${'日一二三四五六'[now.getDay()]}。`;
  }
  return null;
}

// ---------- 3. 短问短答 ----------
/**
 * 短问题不许长篇大论：把超长回答截到最前面几句（按句断，不硬切）。
 * maxChars 来自 soul.json 的 speakingStyle.maxChars（陪伴 140）。
 */
export function trimRamble(text, question = '', maxChars = 0) {
  const cap = maxChars || soulTracked()?.identity?.speakingStyle?.maxChars || 140;
  let s = String(text ?? '').trim();
  if (s.length <= cap) return s;
  const q = String(question || '');
  // 按句切（保留句末标点），别在句子中间硬切 ——
  // 以前是 s.slice(0, cap) + '…'，会在半句上截断，使用者看到的是
  // 「…你对这方…」这种明显话没说完的残句（2026-10-29 修）。
  const parts = s.split(/(?<=[。！？!?\n])/).filter((x) => x.trim());
  // 问题很短（≤12 字）且不是工作模式下的长任务 → 回答最多留 2 句
  const maxSentences = q.length <= 12 ? 2 : Infinity;
  let kept = '';
  for (const p of parts) {
    if (kept.split(/(?<=[。！？!?\n])/).filter((x) => x.trim()).length >= maxSentences) break;
    if ((kept + p).length > cap) break;
    kept += p;
  }
  if (kept.trim()) return kept.trim();
  // 一整句就超预算（罕见的超长句）→ 这时才硬切，但标明是截断
  return s.slice(0, cap) + '…';
}

/**
 * 这句话有没有实质内容。
 *
 * 为什么需要：复读自检会让模型「换个说法」，而模型常常把「换说法」理解成
 * 「说得越短越不像」，于是交出「我记住了。」「我明白了。」这种空话 ——
 * 它确实不像之前说过的话，但它什么也没说。没有这道闸，越改越差。
 */
const EMPTY_REPLIES = /^(我记住了|我明白了|我知道了|好的|嗯+|哦+|收到|明白|了解|知道了|懂了|行)[。.!！~～\s]*$/;
export function substantive(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  if (s.length < 4) return false;
  if (EMPTY_REPLIES.test(s)) return false;
  return true;
}

/** 一条龙：净化 + 限长 */
export function polish(text, { question = '', maxChars = 0, noEcho = true } = {}) {
  let s = stripBoilerplate(text, question);
  s = trimRamble(s, question, maxChars);
  if (noEcho && question) s = stripOpeningEcho(s, question);
  const t = s.trim();
  if (t) log('reply', `净化后 ${t.length} 字：${t.slice(0, 40)}…`);
  return t;
}

// ---------- 4. 纠错指令校验 + 物理防复读（Task 4） ----------
// 使用者说「你记错了 / 不对 / 改掉」时，模型的第一反应必须是撤回记忆（memory:retract），
// 而不是先道歉。提示词里给了 Few-Shot，但 8B 模型压不住，所以出口这里再硬校验一次：
//   · 回复里没有 ⟦action: memory:retract:关键词⟧ → 上层强制重试一轮；
//   · 重试还没有 → 上层用 CORRECTION_FALLBACK 兜底。
// 另外加一道纯物理的防复读：和上一轮回复字面重合度 > 80% 就直接掐断换兜底话术，
// 不依赖模型自省（模型意识不到自己在复读）。
export const CORRECTION_FALLBACK = '使用者，我是哪件事记错了呀？你再提醒我一下，我这就去改。';
export const REPEAT_FALLBACK = '使用者，我刚刚好像把话重复了一遍……你再说一句，我换个说法好好回你。';

/**
 * 使用者这句话是不是在纠正她的记忆（要求第一反应输出 memory:retract）。
 * 2026-11-05 修：疑问句一律不算纠正指令。「你记错了吗」「是设定有问题吗」
 * 以前会命中「错了/不对」类词，逼着模型去撤回记忆、清标记，吐出后台词。
 */
export function isCorrectionInput(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 200) return false;
  if (isQuestionIntent(t)) return false;
  return /(你记错|记错了|记错|你搞错|搞错了|搞错|弄错|说错|改掉|改一下|纠正|不是这样|不是这样的|你胡说|瞎编|我没说过|没有这回事|不对|错了|你错了)/.test(t);
}

// 纠错词本身（correctionTargetOf 用来把它们从句子里剥掉，看剩下的是不是「那件事」）
const CORRECTION_WORD_RE = /(你记错|记错了|记错|你搞错|搞错了|搞错|弄错|说错|改掉|改一下|纠正|不是这样|不是这样的|你胡说|瞎编|我没说过|没有这回事|不对|错了|你错了)/g;

/**
 * 从纠错句里抠出「被纠正的那件事」。
 * 2026-10-31 修：光是「不对」「错了」没有指向 → 返回空串。
 * 上层据此**完全跳过**纠错拦截（不重试、绝不生成/执行 memory:retract），
 * 否则模型被逼着编一个关键词去撤回，会把刚写进去的真设定删掉（真实事故）。
 */
export function correctionTargetOf(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 200) return '';
  if (!isCorrectionInput(t)) return '';
  const residue = t
    .replace(CORRECTION_WORD_RE, ' ')
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .trim();
  return residue.length >= 2 && residue.length <= 24 ? residue : '';
}

/** 模型输出里有没有撤回指令 */
export function hasRetractAction(text) {
  return /⟦\s*action:\s*memory:retract\s*:/i.test(String(text ?? ''));
}

/** 从模型输出里取撤回关键词（没有就空串） */
export function retractKeywordOf(text) {
  const m = String(text ?? '').match(/⟦\s*action:\s*memory:retract\s*:\s*([^⟧]+)⟧/i);
  return m ? m[1].trim() : '';
}

/**
 * 两条文本的「字面重合度」：去掉空白/标点/符号后求最长公共子序列，
 * 再除以较长者的长度，返回 0~1。
 */
export function literalOverlap(a, b) {
  const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
  const x = norm(a); const y = norm(b);
  if (!x || !y) return 0;
  return lcsLen(x, y) / Math.max(x.length, y.length);
}

/**
 * 物理防复读（2026-11-05 重做）：
 *   · prev 可以是「上一轮字符串」，也可以是「最近 3~5 轮回复数组」——上层传数组。
 *     只比上一轮时，中间隔一句「嗯」就完全失效（真实事故：连续「好，不回了」没拦住）。
 *   · 短句不再一律豁免：以前「归一化后 <8 字直接放行」把 `t === p` 也一起跳过了，
 *     连「好，不回了。」原样复读都拦不住。现在「完全相同」判定先于长度豁免。
 *   · 短句仍不算 LCS 比例（「嗯。」「好呀。」天然重合度高，按比例会误杀）。
 *   · 2026-11-08 补：**纯应承/语气词**（嗯嗯、好呀、收到…）连着说两遍是自然对话，
 *     不是复读机卡住，予以豁免；但带内容的短句（「好，不回了」）完全相同仍判复读。
 *     区别「有没有信息量」，而不是一刀切按字数 —— 这才同时守得住两边。
 *   · 兜底话术自己也在比对池里出现过 → 返回空文本（静默），
 *     否则固定 fallback 会变成新一轮复读机。
 * 返回 { text, repeated, score, matched, silentOnRepeat }。
 */

/** 归一化后仍只由应承词/语气词组成的短句（不含事实、动作、承诺） */
const PURE_ACK = /^(?:嗯|唔|哦|噢|呃|诶|唉|哎|啊|呀|哇|哈|呵|嘿|嘻|啧|嘘|哼|好|是|对|行|收到|好的|好吧|好呀|好呢|是的|对的|嗯呢|ok|okay|yes|yeah|no|nope|哈哈|呵呵|嘿嘿|么么|么么哒)+$/i;

export function isPureAcknowledgement(s) {
  const n = String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
  return n.length > 0 && n.length <= 6 && PURE_ACK.test(n);
}

export function breakRepeat(text, prev, { threshold = 0.8, fallback = REPEAT_FALLBACK } = {}) {
  const t = String(text ?? '').trim();
  const pool = (Array.isArray(prev) ? prev : [prev])
    .map((r) => String(r ?? '').trim())
    .filter(Boolean)
    .slice(-5);
  if (!t || !pool.length) return { text: t, repeated: false, score: 0, matched: '', silentOnRepeat: false };
  const norm = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
  const nt = norm(t);
  if (!nt) return { text: t, repeated: false, score: 0, matched: '', silentOnRepeat: false };

  let best = 0;
  let matched = '';
  for (const p of pool) {
    const np = norm(p);
    if (!np) continue;
    // 完全相同（含仅标点差异）通常都算复读；
    // 唯一的例外是「嗯嗯。」这类纯应承词 —— 它没有信息量，连说两遍是正常对话节奏。
    if (nt === np) {
      if (isPureAcknowledgement(nt)) continue;
      best = 1; matched = p; break;
    }
    // 只有双方都够长才按 LCS 比例算，避免短句误杀
    if (nt.length >= 8 && np.length >= 8) {
      const s = literalOverlap(t, p);
      if (s > best) { best = s; matched = p; }
    }
  }
  if (best === 1 || best > threshold) {
    const nf = norm(fallback);
    const fbRepeated = pool.some((p) => norm(p) === nf);
    return {
      text: fbRepeated ? '' : fallback,
      repeated: true, score: best, matched, silentOnRepeat: fbRepeated,
    };
  }
  return { text: t, repeated: false, score: best, matched, silentOnRepeat: false };
}

// ---------- 5. 输出闸：半句/残句清理（任务六收尾优化，2026-10-31） ----------
// 真机事故：模型最后一句带括号旁白「…使用者是（想让我再打开一次吗）」，stripStageDirections
// 把括号（旁白）删掉后，留下「…使用者是」这半句，被当成完整回复发到了 QQ。
// 这里在最终出口再兜一道（幂等，可重复调用）：
//   1) 残留动作标签一律清掉（任何消费方漏 strip 都兜住）
//   2) 括号不配对 → 从悬空的左括号切掉
//   3) 最后一个完整句之后只剩一小截、且以「是/的/因为/然后…」这类明显没说完的词收尾
//      → 退回上一个完整句。宁可少说半句，也不把没头没尾的碎片发给使用者。
const FINAL_DANGLING = /(?:是|的|有|在|和|跟|把|被|让|给|对|向|从|到|就|才|又|也|都|还|太|很|更|最|不|没|要|会|能|想|说|做|去|来|看|问|用|吃|玩|走|跑|站|坐|睡|醒|开|关|因为|所以|然后|如果|但是|不过|而且|并且|或者|还是|可能|应该|已经|正在|这个|那个|什么|怎么|为什么|要是|虽然|可是|只要|只有|觉得|以为|打算|准备|开始|继续|马上|立刻|先|再)$/;
// 破折号结尾也算「这段话停住了」：语音模式鼓励用「——」表示欲言又止/被打断，
// 旧规则会把「唔……那好吧——」当成没说完的半句切回上一句（2026-10-31 任务七）。
const END_PUNCT = /[。！？!?…~～—」』"”）)]$/;
const BRACKET_PAIRS = [['（', '）'], ['(', ')'], ['「', '」'], ['『', '』'], ['【', '】'], ['《', '》']];

/** 最后一个句末标点的位置（没有返回 -1） */
function lastBoundary(s) {
  let idx = -1;
  for (const ch of ['。', '！', '？', '!', '?', '…', '\n']) {
    const i = s.lastIndexOf(ch);
    if (i > idx) idx = i;
  }
  return idx;
}

/** 左括号比右括号多几个（>0 = 有没闭合的括号/引用） */
function bracketBalance(s) {
  let open = 0;
  let close = 0;
  for (const [a, b] of BRACKET_PAIRS) {
    open += (s.match(new RegExp(escapeRx(a), 'g')) || []).length;
    close += (s.match(new RegExp(escapeRx(b), 'g')) || []).length;
  }
  return open - close;
}

/**
 * 最终出口闸：清理残句/半句，保证发到 QQ/桌宠/HTTP 的文字是「说完了的」。
 * 不改变正常完整句；清空了就退回原文（宁可啰嗦也别空回复）。
 * @param {string} text
 * @returns {string}
 */
export function finish(text) {
  const original = String(text ?? '').trim();
  let s = original.replace(/⟦\s*action:[^⟧]*⟧/g, '').trim();
  if (!s) return s;
  // 悬空左括号：从最外那个左括号起切掉（后面全是没写完的旁白/引用）
  if (bracketBalance(s) > 0) {
    const cut = Math.max(...BRACKET_PAIRS.map(([a]) => s.lastIndexOf(a)));
    if (cut > 0) s = s.slice(0, cut).trim();
  }
  // 尾巴是半句：有完整句锚点、尾巴比锚点短一截且像没说完 → 退回完整句
  if (!END_PUNCT.test(s) && s.length >= 12) {
    const b = lastBoundary(s);
    if (b >= 2) {
      const tail = s.slice(b + 1).trim();
      const dangling = tail.length > 0
        && (tail.length <= 3 || (tail.length <= 14 && FINAL_DANGLING.test(tail)));
      if (dangling) {
        const kept = s.slice(0, b + 1).trim();
        if (kept.length >= 4) {
          log('reply', `输出闸：切掉没说完的半句「${tail.slice(0, 20)}」`);
          s = kept;
        }
      }
    }
  }
  s = s.replace(/^[，,、：:；;]+/, '').replace(/[，,、：:；;]+$/, '').trim();
  return s || original;
}

/**
 * 这句话看起来是不是「没说完的半句」。
 * 只做判断、不改内容：给 selftest 与 QQ 出口做兜底观测用。
 */
export function looksFragment(text) {
  const s = String(text ?? '').trim();
  if (!s || s.length < 8) return false;
  if (bracketBalance(s) > 0) return true;
  if (END_PUNCT.test(s)) return false;
  const b = lastBoundary(s);
  if (b < 2) return false;
  const tail = s.slice(b + 1).trim();
  return tail.length > 0 && (tail.length <= 3 || (tail.length <= 14 && FINAL_DANGLING.test(tail)));
}

/**
 * 非使用者回复的称呼兜底：句首把对方叫成「使用者」一律改成「你」。
 *
 * 背景（2026-10-31 修）：好友真机聊天里她开口就叫对方「使用者」。根因不是模型口误 ——
 * 动态提示词里非使用者也走 `people.nickname || callMaster`，没昵称时等于**直接教**她叫使用者。
 * 提示词已经按使用者/非使用者分开写；这里再加一道纯物理兜底，只动句首称呼位，
 * 不碰「使用者的名字不能说」这类正文（紧跟「的」的不算称呼，不替换）。
 */
const MASTER_ADDRESS_RE = /^(\s*)使用者(呀|啊|呢|酱)?(\s*[，,。.!！?？~～、:：…])/u;
export function fixMasterAddress(text) {
  const s = String(text ?? '');
  if (!s) return s;
  if (s.trim() === '使用者') return '你';
  return s.replace(MASTER_ADDRESS_RE, '$1你$3');
}

export { toExpr as _toExpr, cn2num as _cn2num };
