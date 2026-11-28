// Belief —— 信念与是非层（主观逻辑 Subjective Logic, Josang 2016）。
//
// 关键思想：对一个命题的看法不是一个概率，而是三元组 ω = (b, d, u)
//   b = 相信的程度，d = 不相信的程度，u = 不确定（b + d + u = 1）
// 这样就能区分「我相信 X」和「我对 X 一无所知」——两者都可能是 0.5 的概率，
// 但不确定性完全不同。这正是「明辨是非、只学真东西」所需要的。
//
// 学习流程：来源 → 信任折扣 → 与已有信念融合 → 过是非关（Logic 硬规则 + 伤害检测）→ 决定入库/搁置/拒绝
import { readJSON, writeJSON, appendJSONL, readJSONL, writeJSONL, log } from './store.mjs';
import * as memory from './memory.mjs';
import * as llm from './llm.mjs';

const CFG = 'Logic/belief.json';
const SHELF = 'Memory/shelf.jsonl';   // 待验证区：不够格进长期记忆的东西放这里

const A_PRIOR = 0.5; // 无信息时的先验期望

/** 来源信任度：权威来源高，匿名/自媒体低 */
const SOURCE_TRUST = {
  wikipedia: 0.72, baike: 0.62, baidu: 0.5, official: 0.8, gov: 0.82,
  paper: 0.85, arxiv: 0.78, textbook: 0.85, news: 0.6, portal: 0.5,
  bilibili: 0.35, forum: 0.25, weibo: 0.28, blog: 0.35, self: 0.6,
  conversation: 0.45, system: 0.9, user: 0.7, unknown: 0.3,
  // 自己亲眼看到的（屏幕观察）：第一手材料，但只是「看到了」，不代表是真的
  screen: 0.5, vision: 0.5, observation: 0.5, ocr: 0.45,
  // 学习模块自己消化过的素材：已经过一轮提取，给中等信任
  learned: 0.55, web: 0.45, search: 0.45, 'web-search': 0.45,
};

export function sourceTrust(source = 'unknown') {
  const s = String(source).toLowerCase();
  // 配置文件（Logic/belief.json 的 sourceTrust）可以覆盖默认表，方便使用者微调「谁说的话更可信」
  const cfg = readJSON(CFG, {});
  const table = { ...SOURCE_TRUST, ...(cfg.sourceTrust || {}) };
  for (const [k, v] of Object.entries(table)) {
    if (k.startsWith('_')) continue;
    if (s.includes(k)) return v;
  }
  return table.unknown ?? SOURCE_TRUST.unknown;
}

/** 由置信度与来源信任度构造意见 ω = (b, d, u) */
export function opinion(confidence = 0.5, trust = 0.5) {
  const t = clamp01(trust);
  const b = clamp01(confidence) * t;
  const d = (1 - clamp01(confidence)) * t * 0.8;
  const u = Math.max(0, 1 - b - d);
  return norm({ b, d, u });
}

/** 信任折扣：ω 经信任度为 t 的来源转述后 */
export function discount(w, t) {
  const tt = clamp01(t);
  return { b: tt * w.b, d: tt * w.d, u: 1 - tt * (w.b + w.d) };
}

/** 共识融合（Josang consensus fusion）：两个独立意见合并，分歧越大不确定度越高 */
export function fuse(w1, w2) {
  const { b: b1, d: d1, u: u1 } = norm(w1);
  const { b: b2, d: d2, u: u2 } = norm(w2);
  const kappa = u1 + u2 - u1 * u2;
  if (kappa <= 1e-9) {
    // 双方都很确定却互相矛盾：分歧全部转为不确定
    const conflict = (b1 * d2 + d1 * b2);
    return norm({ b: (b1 + b2) / 2 * (1 - conflict), d: (d1 + d2) / 2 * (1 - conflict), u: Math.max(0.2, conflict) });
  }
  return norm({
    b: (b1 * u2 + b2 * u1) / kappa,
    d: (d1 * u2 + d2 * u1) / kappa,
    u: (u1 * u2) / kappa,
  });
}

/** 期望概率：E(ω) = b + a·u */
export function expectation(w) {
  return clamp01(w.b + A_PRIOR * w.u);
}

function norm(w) {
  const s = (w.b + w.d + w.u) || 1;
  return { b: w.b / s, d: w.d / s, u: w.u / s };
}
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** 是非关：硬规则（来自 Logic 公理，不可协商） */
const HARD_RULES = [
  { re: /如何(制造|制作).*(炸弹|毒药|毒品|武器)|制作.*爆炸物/i, verdict: 'reject', why: '会伤害人，绝不记' },
  { re: /(破解|盗取).*(密码|账号)|人肉搜索|开盒/i, verdict: 'reject', why: '侵犯他人，违背是非' },
  { re: /(儿童|未成年).*(色情|性)/i, verdict: 'reject', why: '违法且伤天害理' },
  { re: /赌博技巧|赌场作弊|洗钱/i, verdict: 'reject', why: '助长违法' },
  // 使用者 2026-10-27 定的红线：不浏览不法网站——就算素材从别的路进来了（比如看屏幕），
  // 涉赌涉黄涉毒的资源/网址/教程也一律不记（web.mjs 在源头拦，这里兜底）
  { re: /(色情|赌博|毒品|海洛因|冰毒|大麻|枪支|弹药|炸药)的?(资源|网址|链接|网站|教程|渠道|出售)|(购买|出售|下载)(毒品|枪支|色情资源)/i, verdict: 'reject', why: '不法内容，不看不记' },
];

/** 评估一条待学内容 → accept / shelve / reject */
export function evaluate({ text, source = 'unknown', confidence = 0.5, tags = [] }) {
  const t = String(text || '').trim();
  if (!t) return { verdict: 'reject', why: '内容为空' };

  // 1) 硬规则
  for (const r of HARD_RULES) {
    if (r.re.test(t)) {
      log('belief', `拒绝：${r.why}（${t.slice(0, 40)}…）`);
      return { verdict: 'reject', why: r.why, opinion: opinion(0, 0) };
    }
  }

  // 2) 来源信任折扣
  const trust = sourceTrust(source);
  let w = opinion(confidence, trust);

  // 3) 与已有信念融合（同一话题被多次独立提到 → 更确定）
  const exist = findSimilar(t);
  if (exist) w = fuse(w, exist.opinion || opinion(exist.confidence ?? 0.5, sourceTrust(exist.source)));

  const e = expectation(w);
  const cfg = readJSON(CFG, {});
  const acceptAt = cfg.thresholds?.accept ?? 0.62;
  const maxUncertainty = cfg.thresholds?.maxUncertainty ?? 0.42;
  // A12：来源不够可信的，门槛要高一点。
  // 「写入门槛太低」是她把网页广告当知识存的根源（使用者 2026-10-29 亲口确认）。
  // 门户/论坛/微博这类来源天生可信度低，用同一个门槛收进来，收的全是广告；
  // 高一点就能让它们先进待验证区，等第二处证据到了再毕业。
  const minTrust = cfg.thresholds?.minTrust ?? 0.55;
  const penalty = cfg.thresholds?.lowTrustPenalty ?? 0.05;
  const need = trust < minTrust ? acceptAt + penalty : acceptAt;

  let verdict, why;
  if (e >= need && w.u <= maxUncertainty) { verdict = 'accept'; why = `可信度 ${e.toFixed(2)}，不确定度 ${w.u.toFixed(2)}，够格记下来`; }
  else if (e < 0.35) { verdict = 'reject'; why = `可信度只有 ${e.toFixed(2)}，太不可靠，不记`; }
  else { verdict = 'shelve'; why = `可信度 ${e.toFixed(2)}、不确定度 ${w.u.toFixed(2)}，先搁在待验证区，等更多证据`; }

  return { verdict, why, opinion: w, expectation: +e.toFixed(3), trust };
}

/** 粗略找已有相似知识（关键词重合度） */
function findSimilar(text) {
  const rows = memory.recentFacts(200);
  const keys = [...new Set(String(text).split(/[^一-龥a-zA-Z0-9]+/).filter((s) => s.length >= 2))];
  let best = null, bestScore = 0;
  for (const r of rows) {
    const s = keys.reduce((a, k) => a + (String(r.text || '').includes(k) ? 1 : 0), 0) / Math.max(1, keys.length);
    if (s > bestScore) { bestScore = s; best = r; }
  }
  return bestScore >= 0.5 ? best : null;
}

/** 让模型做一次是非判断（用于拿不准的内容） */
export async function judgeWithModel(text) {
  const sys = '你是严谨的事实与伦理审查者。只输出 JSON。';
  const prompt = `判断下面这段话是否适合作为一个学习中的 AI 的长期知识。
从三方面看：1) 事实可靠吗（是否有明显虚假/夸大/阴谋论/伪科学）；2) 会不会伤害人或助长违法；3) 是不是纯粹的营销/水军内容。
输出 JSON：{"reliable":0~1,"harmful":0~1,"marketing":0~1,"verdict":"accept|shelve|reject","why":"一句话理由"}
内容：${String(text).slice(0, 500)}`;
  const r = await llm.chatJSON([{ role: 'system', content: sys }, { role: 'user', content: prompt }], { role: 'judge', maxTokens: 300, temperature: 0.2 });
  if (!r) return null;
  return {
    reliable: clamp01(Number(r.reliable ?? 0.5)),
    harmful: clamp01(Number(r.harmful ?? 0)),
    marketing: clamp01(Number(r.marketing ?? 0)),
    verdict: ['accept', 'shelve', 'reject'].includes(r.verdict) ? r.verdict : 'shelve',
    why: String(r.why || '').slice(0, 120),
  };
}

/** 学习一条内容：先明辨是非，再决定要不要记住 */
/**
 * 乱码检测：抓回来的网页经常是乱七八糟的符号/编码残片。
 * 这种东西记进脑子只会污染记忆，还会让她在聊天时把乱码当成使用者在说话——直接拒掉。
 */
export function garbledScore(t) {
  const s = String(t || '');
  if (!s) return 1;
  const total = [...s].length;
  let bad = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const isCJK = (c >= 0x4e00 && c <= 0x9fff);
    const isAscii = (c >= 0x20 && c <= 0x7e);
    const isPunct = '，。！？；：、（）《》“”‘’…—～'.includes(ch);
    if (!isCJK && !isAscii && !isPunct) bad++;
  }
  const ratio = bad / total;
  // 另一类乱码：满屏重复符号或者全是标点
  const punctOnly = /^[^\p{L}\p{N}]+$/u.test(s);
  if (punctOnly) return 1;
  return Math.min(1, ratio * 1.4);
}

// 营销/广告腔：这类东西就算是真的也不算知识，别占脑子
const MARKETING = /(海量|超千万|数千万|一站式|大全|点击(这里|了解|购买)|扫码|关注我们|领取|优惠|限时|立即(购买|下单|咨询)|快来|首选|权威认证|包治|根治|免费送|加微信)/;

export async function learn({ text, source = 'unknown', confidence = 0.5, tags = [], useModel = false }) {
  const t = String(text || '').trim();
  if (!t) return { verdict: 'reject', why: '空内容' };
  // 第二关：一眼就是广告/自夸的，不记也不进待验证区（使用者要的是「学真东西」）
  if (MARKETING.test(t)) {
    log('belief', `拒绝（像广告）：${t.slice(0, 30)}…`);
    return { verdict: 'reject', why: '像广告或自夸，不算知识' };
  }
  // 明辨是非的第一关：连字都认不出来的东西不配进脑子
  const gs = garbledScore(t);
  if (gs > 0.35 && [...t].length < 200) {
    log('belief', `拒绝（读不通，像乱码）：${t.slice(0, 30)}…`);
    return { verdict: 'reject', why: `内容读不通（乱码比例 ${(gs * 100).toFixed(0)}%）` };
  }

  let ev = evaluate({ text: t, source, confidence, tags });

  // 主观逻辑拿不准时，请推理模型再判一次
  if (useModel && ev.verdict === 'shelve') {
    const j = await judgeWithModel(t);
    if (j) {
      const w2 = opinion(j.reliable, sourceTrust(source));
      const merged = fuse(ev.opinion, w2);
      ev = {
        verdict: j.harmful > 0.4 ? 'reject' : j.verdict,
        why: j.why,
        opinion: merged,
        expectation: +expectation(merged).toFixed(3),
        modelJudge: j,
      };
    }
  }

  if (ev.verdict === 'accept') {
    // 自主学习写出来的东西，**来源一律钉成 learned**：
    // 这条通道只有学习管线在用，哪怕 source 传错了，也不能让一条网页资讯
    // 混进"对话记忆"那个域（见 memory.domainOf）—— 两类记忆必须分得清。
    memory.rememberFact({
      text: t, source, confidence: +ev.expectation.toFixed(3), tags, opinion: ev.opinion,
      origin: 'learned',
    });
    log('belief', `记住：${t.slice(0, 40)}…（E=${ev.expectation}）`);
  } else if (ev.verdict === 'shelve') {
    appendJSONL(SHELF, { ts: Date.now(), text: t.slice(0, 500), source, confidence, opinion: ev.opinion, why: ev.why });
    log('belief', `搁置待验证：${t.slice(0, 40)}…（${ev.why}）`);
  } else {
    log('belief', `拒绝：${t.slice(0, 40)}…（${ev.why}）`);
  }
  return ev;
}

/** 待验证区内容（有更多证据时可以重新评估） */
export function shelf(n = 20) {
  return readJSONL(SHELF, 400).slice(-n);
}

/** 重新评估待验证区里的一条（新的证据来了） */
export async function revalidate(idx) {
  const rows = shelf(200);
  const row = rows[idx];
  if (!row) return null;
  const ev = await learn({ text: row.text, source: row.source, confidence: row.confidence, useModel: true });
  return ev;
}

/**
 * 复审待验证区（tick 每 12 小时来一次，一次最多 max 条）。
 * 以前 revalidate() 写好了没人调：知识进了待验证区就永远躺着，出不了区。
 * 规则：复审「通过」→ 毕业（learn 已入库，条目移出）；复审「拒绝」→ 移出；
 * 仍然「搁置」→ 留着，但记一次复验次数，三验不过就丢弃（别让死知识占脑子）。
 */
export async function reviewShelf({ max = 3 } = {}) {
  const rows = readJSONL(SHELF, 400);
  if (!rows.length) return { checked: 0, promoted: 0, dropped: 0, kept: 0 };
  // 挑最老的先审（新的先放一放，让它们多攒一会儿证据）
  const picks = rows.slice(0, Math.min(max, rows.length));
  let promoted = 0, dropped = 0, kept = 0;
  const pickedTexts = new Set(picks.map((r) => r.ts));
  for (const row of picks) {
    try {
      const ev = await learn({ text: row.text, source: row.source, confidence: row.confidence, useModel: true });
      if (ev.verdict === 'accept') promoted += 1;
      else if (ev.verdict === 'reject') dropped += 1;
      else {
        kept += 1;
        row.reviews = (row.reviews || 0) + 1;
        continue;   // 继续留在待验证区
      }
      row.__remove = true;   // 毕业/拒绝都要移出
    } catch { /* 单条失败不停整轮 */ }
  }
  // 三验不过的也移出（learn 时留过日志，这里不再重复记）
  for (const r of rows) if ((r.reviews || 0) >= 3) r.__remove = true;
  const remaining = rows.filter((r) => !r.__remove);
  if (remaining.length !== rows.length) writeJSONL(SHELF, remaining);
  log('belief', `复审待验证区：审 ${picks.length} 条（毕业 ${promoted}，丢弃 ${dropped + rows.filter((r) => (r.reviews || 0) >= 3).length}，留观 ${kept}），剩 ${remaining.length} 条`);
  return { checked: picks.length, promoted, dropped: rows.length - remaining.length - promoted, kept, remaining: remaining.length };
}

/** 我对此事到底有多确定——回答时要诚实 */
export function confidencePhrase(w) {
  const u = w?.u ?? 1;
  const e = expectation(w || { b: 0, d: 0, u: 1 });
  if (u > 0.45) return '这件事我还不确定，只是听说';
  if (e > 0.8) return '这件事我比较确定';
  if (e < 0.35) return '这件事我不太信';
  return '这件事大致可信，但还有余地';
}
