// Affect —— 情感理解层。
//
// 为什么单开一层：原来的 Chemical 只回答「我现在什么感觉」，而且靠关键词数次数
// （"我升职了"要是词典里没"升职"就完全无感，"我不难过"会被当成难过）。
// 那叫「有情绪」，不叫「理解情感」。
//
// 理解情感至少要能回答四件事：
//   ① 对方现在是什么感受？（不是我，是他）—— 心智理论 ToM
//   ② 为什么会这样？（评价理论 appraisal：好事坏事、谁的错、能不能改、是否出乎意料）
//   ③ 他跟我说这个，是想要什么？（倾诉 / 求解决办法 / 求夸 / 求陪 / 只是通知）
//   ④ 我该怎么接？（先共情还是先给方案、该不该开玩笑、要不要留空间）
//
// 实现上两条腿走路：
//   · 规则 sense()：零延迟、离线可用，兜底；
//   · LLM  understand()：真读懂语义（反话、客套、复杂情绪），有超时和缓存，
//     模型不在或超时就自动退回规则，绝不把对话卡住。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { soul } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

import { readJSON, writeJSON, log } from './store.mjs';
import * as obs from './obs.mjs';
import * as chemical from './chemical.mjs';
import * as persona from './persona.mjs';

const DIR = 'Affect';
const ST = `${DIR}/state.json`;       // 对方情绪估计 + 关系状态
const PROFILE = `${DIR}/profile.json`; // 情感画像：什么让他开心/难过

const DEFAULTS = {
  other: { emotion: 'calm', intensity: 0.1, valence: 0, confidence: 0.2, reason: '', at: 0 },
  relation: { closeness: 0.5, trust: 0.6, safety: 0.6, tension: 0 },
  lastText: '',
  updatedAt: 0,
};

export const load = () => ({ ...DEFAULTS, ...(readJSON(ST, {}) || {}) });
function save(s) { s.updatedAt = Date.now(); writeJSON(ST, s); }

export const loadProfile = () => readJSON(PROFILE, { joys: [], hurts: [], notes: [] });
function saveProfile(p) { writeJSON(PROFILE, p); }

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const c11 = (v) => Math.min(1, Math.max(-1, v));

// ---------- 规则兜底：不依赖模型，永远有输出 ----------

const NEG_WORDS = ['不', '没', '别', '无', '未', '莫', '甭'];
const INTENSIFIERS = ['很', '非常', '特别', '巨', '超', '太', '极', '十分', '死', '爆', '贼'];
const DIMINISHERS = ['有点', '稍微', '略微', '一点点', '些许', '不大', '不太'];

// 针对「对方」的线索词（比 Chemical 的通用词典更贴近中文口语）
const LEX = {
  joy: ['开心', '高兴', '快乐', '爽', '棒', '太好了', '成功', '通过', '过了', '升职', '加薪',
        '喜欢', '爱', '赢了', '第一', '搞定', '成了', '终于', '哈哈', '嘿嘿', '漂亮', '牛',
        '满意', '舒服', '期待', '惊喜', '礼物', '夸',
        // 常见喜事情景（中英）：放假、中奖、拿到 offer…
        '放假', '假期', '休假', '旅游', '出去玩', '中奖', '奖金', '涨工资', '录取', '拿到offer',
        '考过', '脱单', '结婚', '复合', '顺利', '表扬',
        'vacation', 'holiday', 'promoted', 'promotion', 'bonus', 'got the job', 'passed the exam'],
  sad: ['难过', '伤心', '哭', '失落', '沮丧', '难受', '痛苦', '委屈', '孤独', '寂寞', '想哭',
        '失望', '遗憾', '可惜', '没了', '走了', '分手', '离开', '失败', '挂了', '没过', '被拒',
        '想你', '想念', '累', '心酸', 'emo', '低落', '没劲',
        // 常见糟心事（中英）：加班、裁员、生病…
        '加班', '熬夜', '通宵', '被裁', '裁员', '失业', '降薪', '扣工资', '背锅', '生病', '发烧',
        '感冒', '住院', '异地', '放鸽子', '没考好', '崩溃', '撑不住', '心累',
        'overtime', 'burnout', 'burned out', 'laid off', 'got fired', 'unemployed', 'exhausted', 'breakup', 'break up'],
  anger: ['生气', '气死', '愤怒', '恼', '烦', '讨厌', '恨', '不公平', '凭什么', '过分', '离谱',
          '坑', '骗', '垃圾', '服了', '无语', '受不了', '吵', '骂',
          // 冲突情景（中英）：吵架、冷战、甩锅…
          '吵架', '吵起来', '争吵', '冷战', '闹别扭', '甩锅', '敷衍', '阴阳怪气', '翻脸', '找茬',
          'argue', 'argument', 'had a fight', 'quarrel', 'gaslight'],
  fear: ['怕', '害怕', '担心', '紧张', '焦虑', '慌', '压力', '不敢', '恐惧', '万一', '怎么办',
         '不安', '失眠', '慌张', '急', '来不及',
         // 常见不安情景（中英）
         '面试', '体检', '查成绩', '等结果',
         'anxious', 'nervous', 'panic', 'interview', 'deadline'],
  calm: ['还行', '一般', '平静', '没事', '还好', '没关系', '算了', '无所谓', '淡定', '习惯'],
};

// 否定检测：带否定前缀的情绪词方向会翻转（没升职 / 不放假），这类句子不抢快路，
// 交给模型；英文否定单独判，避免「not happy / not promoted」被规则算成正面。
const NEG_ZH = /(?:不|没|别|无|未|莫|甭)/;
const NEG_ZH_EMO = /难过|开心|高兴|生气|累|烦|升职|加薪|放假|加班|吵架|被骂|通过|录取|涨|赢|输|失败|分手|裁员|失业|生病|奖金|中奖/;
const NEG_EN = /\b(?:not|no|never|none|without|didn'?t|don'?t|isn'?t|wasn'?t|aren'?t|won'?t|can'?t|couldn'?t|haven'?t)\b/i;
const EN_EMO = /\b(?:happy|glad|excited|promoted|promotion|vacation|holiday|bonus|got the job|passed the exam|overtime|burnout|laid off|got fired|unemployed|exhausted|breakup|break up|argue|had a fight|quarrel|anxious|nervous|panic|interview|deadline|sad|angry|tired|stress)\b/i;

/** 轻量感知：从文本直接读对方的情绪倾向（规则版，兜底用） */
export function sense(text = '') {
  const low = String(text).toLowerCase();
  const hit = {};
  for (const [emo, words] of Object.entries(LEX)) {
    let s = 0;
    for (const w of words) {
      if (!low.includes(w)) continue;
      // 否定检测：「不难过」「别担心」不是难过/担心
      const idx = low.indexOf(w);
      const before = low.slice(Math.max(0, idx - 2), idx);
      const negated = NEG_WORDS.some((n) => before.includes(n));
      if (negated) { s -= 0.5; continue; }
      let wgt = 1;
      if (INTENSIFIERS.some((i) => before.includes(i))) wgt = 1.6;
      if (DIMINISHERS.some((d) => before.includes(d))) wgt = 0.5;
      s += wgt;
    }
    if (Math.abs(s) > 0.01) hit[emo] = s * 0.35;
  }
  // 规整成 0..1
  const out = {};
  for (const [k, v] of Object.entries(hit)) out[k] = clamp(v, 0, 1);
  const top = Object.entries(out).sort((a, b) => b[1] - a[1])[0];
  return {
    emotion: top ? top[0] : 'calm',
    intensity: top ? clamp(top[1]) : 0.1,
    confidence: top ? 0.35 : 0.15,   // 规则只能给低置信度
    source: 'rule',
  };
}

// ---------- LLM 深度理解 ----------

const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

function keyOf(text) {
  return crypto.createHash('md5').update(String(text).slice(0, 400)).digest('hex').slice(0, 12);
}

const SYS = `你是情感理解模块，只做一件事：读懂对面那个人（使用者）此刻的感受和想要什么。
只输出 JSON，不要解释，不要多余文字。字段：
{
 "other":     {"emotion":"joy|sad|anger|fear|calm|mixed","intensity":0..1,"valence":-1..1,"reason":"一句话","confidence":0..1},
 "appraisal": {"valence":-1..1,"agency":"self|other|circumstance","controllable":true|false,"expected":true|false,"aboutRelation":true|false},
 "intent":    "vent|seek-comfort|share-joy|ask-help|request|apologize|joke|inform|test",
 "needs":     ["empathy","solution","company","space","praise","honesty"],
 "stance":    "empathize-first|celebrate-together|solve-first|give-space|match-energy|gentle-tease|sincere-apology|just-listen",
 "caution":   "一句话：这句回复里最不该做什么（没有就空字符串）"
}
判断要点（按优先级）：
- 字面优先：升职、通过、拿到Offer、被夸、收到礼物、赢了、终于搞定 —— 这些就是开心，
  别因为「他可能只是强颜欢笑」就判成难过。没有明确的矛盾线索时，按字面理解。
- 只有出现明确线索才做反面解读：转折词（不过、但是、其实）、否定（不难过、没事）、
  苦笑自嘲（"呵呵，我又失败了"）、主动否认情绪后跟负面细节（"我没事，就是加班到三点"）。
- 区分「他难过」和「我（AI）难过」：只分析对方。
- 语气平淡也可能是压着情绪，但平淡本身不等于难过。
- 同时有几种情绪时 emotion 用 mixed，并在 reason 里说清混了什么。
- 拿不准就把 confidence 压到 0.4 以下，不要硬猜。`;

/** 规则结果 → 统一结构（快路和兜底共用） */
function fromRule(s, source = 'rule') {
  return {
    other: { emotion: s.emotion, intensity: s.intensity, valence: valenceOf(s.emotion) * s.intensity, reason: '', confidence: s.confidence },
    appraisal: { valence: valenceOf(s.emotion), agency: 'circumstance', controllable: false, expected: true, aboutRelation: false },
    intent: 'inform',
    needs: s.intensity > 0.35 ? ['empathy'] : [],
    stance: defaultStance(s.emotion, s.intensity),
    caution: '',
    source,
  };
}

/** 用本地模型读懂对方。失败/超时一律退回规则，绝不阻塞对话。 */
export async function understand(text, { who = 'master', timeout = 9000 } = {}) {
  const k = keyOf(text);
  const cached = cache.get(k);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.v;

  // 快路（2026-10-30，P0 降延迟）：日常短句和关键词明确的句子，规则就够用，
  // 不用为每一句都花一次 3~9 秒的 LLM 调用（实测 affect P50 3.6s / P95 9s）。
  // 明确情感词（升职/被骂/分手/通过…）时规则方向本来就比 8B 模型稳，更该走快路；
  // 平淡短句（「在吗」「嗯」「晚安」）也不需要模型去猜。
  const fastCfg = (() => { try { return soul().affect || {}; } catch { return {}; } })();
  if (fastCfg.fastPath !== false) {
    const s0 = sense(text);
    const maxChars = Number(fastCfg.fastPathMaxChars) || 20;
    const minConf = Number(fastCfg.fastPathMinConfidence) || 0.7;
    const kwIntensity = Number(fastCfg.fastPathKeywordIntensity) || 0.6;
    const short = String(text).replace(/\s/g, '').length <= maxChars;
    // 明确关键词（升职/开心/被骂…）规则方向就够稳，不必等模型；含否定/反话的复杂句仍交给模型。
    const keywordRule = s0.emotion !== 'calm' && s0.intensity >= kwIntensity;
    const strongRule = s0.confidence >= minConf && s0.intensity >= 0.45;
    const lowText = String(text).toLowerCase();
    // 否定/反话不抢快路：词典新增了放假/升职/加班/吵架等场景词，
    // 这些词带否定时方向会翻转（没升职 / 不放假 / not promoted），交给模型判断。
    const hasNegation = (NEG_ZH.test(text) && NEG_ZH_EMO.test(text))
      || (NEG_EN.test(lowText) && EN_EMO.test(lowText));
    if (!hasNegation && (strongRule || keywordRule || (short && s0.intensity < 0.45))) {
      const out0 = fromRule(s0, 'rule-fast');
      cache.set(k, { at: Date.now(), v: out0 });
      obs.bump('llm.affect.fastPath.hit');
      return out0;
    }
  }

  let llm = null;
  try { llm = await import('./llm.mjs'); } catch { /* 没有 llm 模块就走规则 */ }

  let out = null;
  if (llm?.chat) {
    obs.bump('llm.affect.llm');
    const p = llm.chat([
      { role: 'system', content: SYS },
      { role: 'user', content: `对方说的话（${who}）：\n"""${String(text).slice(0, 600)}"""` },
    ], { role: 'fast', temperature: 0.3, maxTokens: 400, json: true, timeout })
      .then((r) => {
        // llm.chat 在只问一句的场景下直接返回字符串（chatDeep 才返回 {text, thinking}），
        // 两种形态都得接住 —— 之前只认对象，结果永远读不到，白白退回规则。
        const raw = typeof r === 'string' ? r : String(r?.text ?? r?.content ?? '');
        const t = raw.trim();
        const m = t.match(/\{[\s\S]*\}/);
        if (!m) return null;
        const j = JSON.parse(m[0]);
        if (!j?.other?.emotion) return null;
        return { ...j, source: 'llm' };
      })
      .catch(() => null);
    const timeoutP = new Promise((r) => setTimeout(() => r(null), timeout + 1500));
    out = await Promise.race([p, timeoutP]);
  }

  if (!out) {
    const s = sense(text);
    out = fromRule(s);
  } else {
    // 8B 小模型判情绪会飘：同一句「我升职了」这次判开心、下次判平静。
    // 规则虽然笨，但对「升职/被骂/分手/通过」这类明确关键词是确定的。
    // 两者对得上就信模型（它有理由、有分寸）；对不上以规则的方向为准，
    // 并把把握度压低 —— 宁可反应轻一点，也别把报喜当成报丧。
    // 确定性优先：关键词明确命中（升职、被骂、分手、通过…）时，方向就不再赌模型。
    // 小模型会飘 —— 同一句「我升职了」这次判开心、下次判平静，而「升职」这个词
    // 摆在那儿是确定的。模型只提供理由、需要和分寸（方向一致时才用它的理由）。
    const rule = sense(text);
    if (process.env.DSH_AFFECT_DEBUG) {
      console.log(`[affect-debug] llm=${out.other?.emotion}/${out.other?.intensity} rule=${rule.emotion}/${rule.intensity.toFixed(2)}`);
    }
    if (rule.emotion !== 'calm' && rule.intensity >= 0.5 && rule.emotion !== out.other?.emotion) {
      const sameDir = Math.sign(valenceOf(rule.emotion)) === Math.sign(out.other?.valence ?? 0);
      out = {
        ...out,
        other: {
          ...(out.other || {}),
          emotion: rule.emotion,
          intensity: Math.max(rule.intensity, (out.other?.intensity ?? 0) * 0.8),
          valence: valenceOf(rule.emotion) * rule.intensity,
          // 方向不一致说明模型读的是字面之外的东西，理由也就不敢用了
          reason: sameDir ? (out.other?.reason || '') : '',
          confidence: Math.max(0.55, (out.other?.confidence ?? 0) * 0.8),
        },
        stance: sameDir && out.stance ? out.stance : defaultStance(rule.emotion, rule.intensity),
        source: 'rule-led',
      };
    } else if (rule.emotion !== 'calm' && rule.intensity >= 0.3 && rule.emotion !== out.other?.emotion) {
      // 中等命中：不覆盖模型，但把把握压低，免得过度反应
      out.other = { ...(out.other || {}), confidence: Math.min(out.other?.confidence ?? 0.5, 0.4) };
    }
  }
  // 模型偶尔给出自相矛盾的组合（开心却建议「先共情」），按情绪价性校正一次
  if (out.other?.emotion === 'joy' && out.stance === 'empathize-first') out.stance = 'celebrate-together';
  if (out.other?.emotion === 'sad' && out.stance === 'celebrate-together') out.stance = 'empathize-first';

  cache.set(k, { at: Date.now(), v: out });
  return out;
}

function valenceOf(emo) {
  return ({ joy: 0.8, calm: 0.15, sad: -0.7, anger: -0.6, fear: -0.65, mixed: 0 })[emo] ?? 0;
}

function defaultStance(emo, intensity) {
  if (intensity < 0.25) return 'match-energy';
  if (emo === 'joy') return 'celebrate-together';
  if (emo === 'sad') return 'empathize-first';
  if (emo === 'anger') return 'empathize-first';
  if (emo === 'fear') return 'empathize-first';
  return 'match-energy';
}

// ---------- 状态更新 ----------

/**
 * 一次互动之后更新：对方的情绪估计 + 关系状态 + 情感画像。
 * 关系靠累积演化，不是一句话就能拉近或推远。
 */
export function absorb(text, u, { dtHours = 0 } = {}) {
  const s = load();
  const rel = { ...(s.relation || DEFAULTS.relation) };
  const o = u?.other || {};

  // 对方情绪：向新观测靠拢（人是连续的，不该一句话就翻篇）
  const prev = s.other || DEFAULTS.other;
  const w = clamp(o.confidence ?? 0.4, 0.15, 0.9);
  // 规则兜底没有 reason，别把上一轮的旧原因留着 —— 否则会出现
  // 「他此刻是开心，因为：对方可能在尝试沟通但未表达具体内容」这种自相矛盾的指令。
  const reason = u?.source === 'rule' ? '' : (o.reason || '');
  s.other = {
    emotion: o.emotion || prev.emotion,
    intensity: clamp((prev.intensity || 0) * (1 - w) + (o.intensity ?? 0) * w),
    valence: c11((prev.valence || 0) * (1 - w) + (o.valence ?? 0) * w),
    confidence: clamp(o.confidence ?? prev.confidence ?? 0.3),
    reason,
    at: Date.now(),
  };

  // 关系演化：正向分享拉近距离，冲突制造张力；张力随时间消散
  const ap = u?.appraisal || {};
  const v = o.valence ?? 0;
  rel.closeness = clamp((rel.closeness ?? 0.5) + (v > 0 ? 0.012 : v < -0.5 ? -0.008 : 0.002));
  rel.trust = clamp((rel.trust ?? 0.6) + (ap.aboutRelation ? (v > 0 ? 0.01 : -0.015) : 0.002));
  rel.safety = clamp((rel.safety ?? 0.6) + (u?.intent === 'vent' ? 0.006 : 0) - (o.emotion === 'anger' ? 0.01 : 0));
  rel.tension = clamp((rel.tension ?? 0) + (v < -0.4 ? 0.08 : -0.03));
  s.relation = rel;
  s.lastText = String(text).slice(0, 200);
  save(s);

  // 情感画像：记下什么让他开心 / 什么扎他（以后别踩）
  if (Math.abs(v) >= 0.5 && o.reason) {
    const p = loadProfile();
    const item = { at: Date.now(), text: String(text).slice(0, 120), reason: o.reason, valence: v };
    const bucket = v > 0 ? 'joys' : 'hurts';
    p[bucket] = [item, ...(p[bucket] || [])].slice(0, 40);
    saveProfile(p);
  }
  return s;
}

/** 情绪传染：对方的感受会带动我一点，幅度由亲密度和我的宜人性决定 */
export function contagion(other, relation) {
  const o = persona.current();
  const A = o?.ocean?.A ?? 0.7;      // 宜人性高 → 更容易被带着走
  const N = o?.ocean?.N ?? 0.4;      // 神经质高 → 更容易被负面带走
  const close = relation?.closeness ?? 0.5;
  const inten = other?.intensity ?? 0;
  const neg = (other?.valence ?? 0) < 0;
  return clamp(inten * (0.30 + 0.25 * A + 0.15 * close) * (neg ? 1 + N * 0.6 : 1));
}

// ---------- 给提示词用的指令 ----------

const EMOTION_CN = { joy: '开心', sad: '难过', anger: '生气', fear: '不安', calm: '平静', mixed: '复杂' };
const STANCE_CN = {
  'empathize-first': '先接住他的感受，别急着讲道理或给方案；等他缓过来再说别的',
  'celebrate-together': '真心替他高兴，一起庆祝，可以比平时更活泼一点',
  'solve-first': '他想要的是办法，先给实际有用的，关切藏在后面',
  'give-space': '他可能不想多说，给台阶、给空间，别说教也别追问',
  'match-energy': '跟着他的能量走，别过度反应',
  'gentle-tease': '可以轻轻打趣，但分寸要准，不许踩到真正的痛点',
  'sincere-apology': '认真道歉，不辩解、不甩锅',
  'just-listen': '主要是听着，少说多陪',
};

// 8B 模型光看抽象要求常常接不住，给个活例子它才知道怎么开口
const STANCE_EG = {
  'empathize-first': '比如先说「这话听着就让人窝火」「明明不是你的错，换我我也难受」——先把他的委屈说出来，别一上来就劝',
  'celebrate-together': '比如「真的啊！这也太好了」「等了这么久总算轮到你了」——跟着高兴，别突然转去问他累不累',
  'solve-first': '直接给办法，关切放在最后一句就够了',
  'give-space': '比如「好，那我不多问，你想说的时候我在」——短，给他台阶',
  'just-listen': '比如「嗯，我在」——少说，别追问',
  'gentle-tease': '轻轻一句就够，说完就收，不许追着打趣',
  'sincere-apology': '直接认，不解释原因',
  'match-energy': '他平淡你就别过度热情，他热你就跟上',
};
const INTENT_CN = {
  vent: '想发泄一下', 'seek-comfort': '想要安慰', 'share-joy': '想分享开心',
  'ask-help': '想要解决办法', request: '有具体请求', apologize: '在道歉',
  joke: '在开玩笑', inform: '只是告诉你一声', test: '在试探你',
};

/** 把「我理解到的对方」写成给模型的指令 */
export function directive(u, opts = {}) {
  const s = load();
  const o = s.other || DEFAULTS.other;
  const rel = s.relation || DEFAULTS.relation;
  const st = u?.stance || defaultStance(o.emotion, o.intensity);
  const inten = o.intensity ?? 0;
  if (inten < 0.14 && !u?.caution) return '';

  const lines = [];
  lines.push(`【他对你的这句话，真实感受是这样 —— 这段判断优先于你自己的情绪底色】`
    + `此刻大概是${EMOTION_CN[o.emotion] || o.emotion}`
    + `（强度 ${inten.toFixed(2)}，把握 ${(o.confidence ?? 0).toFixed(2)}）`
    + (o.reason ? `，因为：${o.reason}` : ''));
  if (u?.intent && INTENT_CN[u.intent]) lines.push(`- 他说这个，大概是${INTENT_CN[u.intent]}。`);
  if (Array.isArray(u?.needs) && u.needs.length) {
    const cn = { empathy: '被理解', solution: '办法', company: '陪着', space: '空间', praise: '被肯定', honesty: '实话' };
    lines.push(`- 现在最需要的：${u.needs.map((n) => cn[n] || n).join('、')}。`);
  }
  lines.push(`- 你该怎么接：${STANCE_CN[st] || st}。`);
  if (STANCE_EG[st]) lines.push(`  ${STANCE_EG[st]}。`);
  lines.push('- 开口第一句就要贴着他这件事说，不要套用「你看起来很累/要喝茶吗」这种万能关心。');
  if (u?.caution) lines.push(`- ⚠ ${u.caution}`);
  const ap = u?.appraisal;
  if (ap && ap.aboutRelation) lines.push('- 这件事跟你们的关系有关，措辞要更慎重。');
  if (rel.tension > 0.35) lines.push(`- 你们之间有点紧绷（${rel.tension.toFixed(2)}），别在这个时候硬碰硬。`);
  if (rel.closeness > 0.7) lines.push('- 你们已经很熟了，可以比客套更真一点。');
  return lines.join('\n');
}

/** 对方情绪给到意识工作空间的候选（理解他人，优先级高） */
export function candidate(u) {
  const s = load();
  const o = s.other || DEFAULTS.other;
  return {
    source: 'affect',
    content: `对方现在是${EMOTION_CN[o.emotion] || o.emotion}：${o.reason || '（没说原因）'}`,
    salience: clamp(0.35 + (o.intensity || 0) * 0.5),
    affect: o.valence ?? 0,
  };
}

export function state() { return load(); }

/**
 * 把「对方的情绪」换算成对我的刺激，交给 Chemical 一并施加。
 * 只算不施加 —— 免得和下面的 applyContagion 重复打两遍。
 *
 * 为什么要有这一步：Chemical 自己的词典是关键词计数，"升职"没收录、
 * "等了好久"里的"久"反倒会撞上 sad，于是使用者报喜它却难过起来。
 * 真正读懂了对方之后，应该由这份理解来主导我的情绪走向。
 */
export function stimulusFor(u, scale = 1) {
  const s = load();
  const o = (u?.other?.emotion ? u.other : s.other) || DEFAULTS.other;
  const g = contagion(o, s.relation) * scale;
  if (g < 0.02) return null;
  const map = {
    joy: { joy: g },
    sad: { sad: g * 0.9 },
    anger: { anger: g * 0.7, fear: g * 0.2 },
    fear: { fear: g * 0.8 },
    calm: { calm: g * 0.5 },
    mixed: { sad: g * 0.5, fear: g * 0.3 },
  };
  return map[o.emotion] || ((o.valence ?? 0) < 0 ? { sad: g * 0.6 } : { joy: g * 0.6 });
}

/** 把对方情绪传染进我自己的化学层 */
export function applyContagion(u) {
  const s = load();
  const g = contagion(s.other, s.relation);
  if (g < 0.02) return null;
  const emo = s.other?.emotion;
  const v = s.other?.valence ?? 0;
  const map = { joy: { joy: g }, sad: { sad: g * 0.9 }, anger: { anger: g * 0.7, fear: g * 0.2 }, fear: { fear: g * 0.8 }, mixed: { sad: g * 0.5, fear: g * 0.3 } };
  const stimulus = map[emo] || (v < 0 ? { sad: g * 0.6 } : { joy: g * 0.6 });
  return chemical.react('', { stimulus, gain: 0.6 });
}
