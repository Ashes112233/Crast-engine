// memory-enhance.mjs —— 阶段4：memory 模块的三项增量增强（插件式、带开关、默认全关）。
//
// 【定位】不是新的一级模块，只是被 memory.mjs 按需调用的一组纯函数/小类：
//   1) HotCache       —— 冷热缓存淘汰（按"最近被想起的时间 + 想起次数 + 保留率"打分，冷的淘汰）
//   2) rerankCandidates —— 向量召回二次重排（情绪 / 信念 / 人格 / 交互新鲜度打分）
//   3) dynamicForgetting —— 遗忘曲线随心智状态动态调整（情绪唤醒、负载、注意力）
//
// 【硬约束】
//   · 全部默认关闭：memory.mjs 不读配置或配置关时，行为与封板版逐字节一致。
//   · 纯函数优先：不碰文件、不 import 项目其它模块（只接受参数），可独立单测。
//   · 不绑定理论标签：下面只是工程打分，GNWT/PP/HOT 仅作对齐参考，不写进实现命名。
//   · 向后兼容：所有函数对"缺字段的老记录"给中性值，不抛错。

// ============================================================
// 1) 冷热缓存淘汰
// ============================================================
/**
 * HotCache —— 记忆条目的冷热缓存。
 * 与 memory.mjs 现有的 readCache（文件读缓存）/ queryVecCache（查询向量缓存）不同，
 * 这层缓存的是" recalled 打分条目"，按热度保留、冷条目淘汰。
 * 用 Map 的插入顺序做 LRU 骨架，另按 heat 打分淘汰（可被上层 wheel 调用）。
 */
export class HotCache {
  /**
   * @param {{max?:number, ttlMs?:number, now?:()=>number}} opts
   *   max 最大条目数；ttlMs 冷条目存活时长（超过且未满时也清）；now 注入时钟便于测试。
   */
  constructor(opts = {}) {
    this.max = Math.max(1, Math.floor(Number(opts.max) > 0 ? Number(opts.max) : 128));
    this.ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : 30 * 60_000;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.map = new Map();       // key -> { value, heat, touchedAt, hits }
    this.hits = 0;
    this.misses = 0;
    this.evicted = 0;
  }

  /** 热度打分：被想起次数 + 保留率 + 交互新鲜度。值越大越"热"。 */
  static heat(entry, now = Date.now()) {
    const r = entry?.r || entry || {};
    const recalled = Math.max(0, Number(r.recalled) || 0);
    const ret = Number.isFinite(entry?.retention) ? Math.max(0, Math.min(1, entry.retention)) : 1;
    const anchor = r.lastRecalledAt || r.ts || 0;
    const freshness = anchor ? Math.max(0, 1 - (now - anchor) / (24 * 3600_000)) : 0.5;
    return Math.min(1, recalled / 6) * 0.45 + ret * 0.35 + freshness * 0.2;
  }

  get(key) {
    const e = this.map.get(key);
    if (!e) { this.misses++; return null; }
    if (this.now() - e.touchedAt > this.ttlMs) { this.map.delete(key); this.misses++; return null; }
    e.hits++;
    e.touchedAt = this.now();
    // LRU：命中的挪到队尾
    this.map.delete(key); this.map.set(key, e);
    this.hits++;
    return e.value;
  }

  set(key, value, meta = {}) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, heat: Number(meta.heat) || 0, touchedAt: this.now(), hits: 0 });
    // 超容量：淘汰热度最低的条目（而非纯 LRU，保留高频热记忆）
    if (this.map.size > this.max) this.evict(1);
    return value;
  }

  /** 淘汰 n 个最冷条目（heat 低优先；同热按最久未用）。返回被淘汰的 key 列表。 */
  evict(n = 1) {
    const out = [];
    const count = Math.max(0, Math.floor(n));
    for (let i = 0; i < count && this.map.size; i++) {
      let victim = null;
      for (const [k, e] of this.map) {
        if (!victim || e.heat < victim.e.heat || (e.heat === victim.e.heat && e.touchedAt < victim.e.touchedAt)) {
          victim = { k, e };
        }
      }
      if (!victim) break;
      this.map.delete(victim.k);
      out.push(victim.k);
      this.evicted++;
    }
    return out;
  }

  /** 清掉所有超过 ttlMs 未碰的条目（wheel 定时调用）。 */
  sweep() {
    const now = this.now();
    const out = [];
    for (const [k, e] of this.map) if (now - e.touchedAt > this.ttlMs) { this.map.delete(k); out.push(k); this.evicted++; }
    return out;
  }

  clear() { this.map.clear(); }
  size() { return this.map.size; }
  stats() {
    return { backend: 'hot-cache', entries: this.map.size, max: this.max, hits: this.hits, misses: this.misses, evicted: this.evicted };
  }
}

// ============================================================
// 2) 向量召回二次重排
// ============================================================
/**
 * 对已粗排的候选条目做二次打分（在 sem 之上叠加四类信号）。
 *
 * @param {Array<{r:object, s:number, sem:number, [k:string]:any}>} candidates 已打分候选
 * @param {{persona?:object, affect?:object, beliefs?:object, now?:number}} ctx 上下文
 * @param {{enabled?:boolean, emotion?:number, belief?:number, persona?:number, freshness?:number}} weights
 * @returns {Array} 新数组（不改入参），每项附带 _rr 与 _rrParts 供日志/排障
 *
 * 四个因子（都做 0~1 归一，缺字段给中性 0.5）：
 *   · 情绪亲和：候选 intensity 与当前情绪唤醒的匹配度（高唤醒偏好高情绪记忆）
 *   · 信念一致：候选 confidence 与已_align 信念强度的一致倾向（防低置信噪声上位）
 *   · 人格匹配：候选 kind/subject 与人格旋钮的亲和（self 记忆贴合自我叙述）
 *   · 交互新鲜：lastRecalledAt 越近越优先（呼应"回忆即加固"）
 */
export function rerankCandidates(candidates, ctx = {}, weights = {}) {
  if (!weights.enabled) return candidates;
  const w = {
    emotion: clamp01(num(weights.emotion, 0.25)),
    belief: clamp01(num(weights.belief, 0.15)),
    persona: clamp01(num(weights.persona, 0.15)),
    freshness: clamp01(num(weights.freshness, 0.2)),
  };
  const sum = w.emotion + w.belief + w.persona + w.freshness || 1;
  const now = Number(ctx.now) || Date.now();
  const affect = ctx.affect || {};
  const persona = ctx.persona || {};
  const beliefs = ctx.beliefs || {};

  const arousal = clamp01(num(affect.arousal ?? affect.energy ?? affect.intensity, 0.5));
  const warmth = clamp01(num(persona.warmth, 0.5));
  const playfulness = clamp01(num(persona.playfulness, 0.5));
  const selfTrust = clamp01(num(beliefs.selfTrust ?? beliefs.trust, 0.5));

  return candidates.map((c) => {
    const r = c?.r || {};
    const intensity = clamp01(num(r.intensity, 0));
    // 情绪亲和：高唤醒时偏好高情绪强度的记忆；低唤醒时偏好平静记忆
    const emoAffinity = 1 - Math.abs(arousal - intensity);
    // 信念一致：置信度越高越稳；自我信任高时更接纳低置信的自我观察
    const conf = clamp01(num(r.confidence, 0.5));
    const beliefAlign = conf * (0.7 + 0.3 * selfTrust);
    // 人格匹配：self 记忆与自我叙述亲和（温暖/俏皮人格放大这一项）
    const isSelf = r.kind === 'self' || r.subject === 'AI_self';
    const personaMatch = isSelf ? 0.5 + 0.5 * clamp01(warmth * 0.6 + playfulness * 0.4) : 0.5;
    // 交互新鲜度：按最后想起时间指数衰减（24h 半衰）
    const anchor = r.lastRecalledAt || r.ts || 0;
    const ageH = anchor ? Math.max(0, now - anchor) / 3600_000 : 24 * 30;
    const freshness = Math.exp(-ageH / 24);

    const parts = {
      emotion: emoAffinity, belief: beliefAlign, persona: personaMatch, freshness,
    };
    const bonus = (emoAffinity * w.emotion + beliefAlign * w.belief + personaMatch * w.persona + freshness * w.freshness) / sum;
    // 二次分：base 占 0.8，重排信号占 0.2（保持语义主菜地位，只做微调）
    const s2 = num(c.s, 0) * 0.8 + bonus * 0.2;
    return { ...c, s: s2, _rr: bonus, _rrParts: parts };
  }).sort((a, b) => b.s - a.s);
}

// ============================================================
// 3) 动态遗忘曲线
// ============================================================
/**
 * 心智状态（可选注入，默认中性）。不 import affect/logic，避免耦合——由上层每轮灌入。
 * 字段都做中性默认，缺字段时 dynamicForgetting 输出 1（不改变稳定度）。
 */
let MIND_STATE = Object.freeze({ arousal: 0.5, load: 0.5, attention: 0.5 });

/** 设置当前心智状态（由 core/affect 每轮调用；不调用则中性）。 */
export function setMindState(state = {}) {
  MIND_STATE = Object.freeze({
    arousal: clamp01(num(state.arousal, 0.5)),
    load: clamp01(num(state.load, 0.5)),
    attention: clamp01(num(state.attention, 0.5)),
  });
  return { ...MIND_STATE };
}
export function getMindState() { return { ...MIND_STATE }; }
export function resetMindState() { MIND_STATE = Object.freeze({ arousal: 0.5, load: 0.5, attention: 0.5 }); }

/**
 * 遗忘稳定度倍率：根据心智状态动态缩放稳定度 S（retention 里 S 越大忘得越慢）。
 *   · 高唤醒（情绪强烈）→ 稳定度放大（闪光灯记忆，记得更牢）
 *   · 高负载（心智繁忙）→ 稳定度略缩（注意力资源少，淡得快）
 *   · 高注意力聚焦 → 稳定度放大（被关注的东西记得牢）
 * 三个因子围绕中性 0.5 做 ±maxAdjust 的调整，保证默认中性 → 1.0（不改行为）。
 *
 * @param {{enabled?:boolean, maxAdjust?:number}} cfg
 * @returns {number} 稳定度倍率（乘到原 S 上）
 */
export function dynamicForgetting(cfg = {}, state = MIND_STATE) {
  if (!cfg.enabled) return 1;
  const cap = clamp01(num(cfg.maxAdjust, 0.4)); // 最多 ±40%
  // 每个因子 [-1,1]，中性 0.5 → 0
  const arousal = (clamp01(num(state.arousal, 0.5)) - 0.5) * 2;
  const load = (clamp01(num(state.load, 0.5)) - 0.5) * 2;
  const attention = (clamp01(num(state.attention, 0.5)) - 0.5) * 2;
  // 高唤醒 + 高关注 → 记得牢；高负载 → 忘得快
  const raw = arousal * 0.5 + attention * 0.5 - load * 0.5;
  const factor = 1 + Math.max(-1, Math.min(1, raw)) * cap;
  return Math.round(factor * 10000) / 10000;
}

// ---------------- 工具 ----------------
function num(v, d) { const x = Number(v); return Number.isFinite(x) ? x : d; }
function clamp01(x) { return Math.max(0, Math.min(1, x)); }

/** 自检：纯函数行为可预期、默认关时无副作用。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  const hc = new HotCache({ max: 2, ttlMs: 1000, now: () => 0 });
  hc.set('a', 1, { heat: 0.1 }); hc.set('b', 2, { heat: 0.9 }); hc.set('c', 3, { heat: 0.5 });
  add('HotCache 超限淘汰', hc.size() === 2 && !hc.map.has('a'), `size=${hc.size()}`);
  add('HotCache ttl 失效', (() => { hc.now = () => 5000; return hc.get('b') === null; })());
  const cands = [{ r: { intensity: 0.9, confidence: 0.9, ts: Date.now() }, s: 0.8, sem: 0.9 }];
  add('二次重排默认关时原样返回', rerankCandidates(cands, {}, { enabled: false }) === cands);
  const rr = rerankCandidates(cands, { affect: { arousal: 0.9 } }, { enabled: true, emotion: 1, belief: 0, persona: 0, freshness: 0 });
  add('二次重排开启时附 _rr', rr[0] && typeof rr[0]._rr === 'number');
  add('动态遗忘默认关时倍率=1', dynamicForgetting({}) === 1);
  add('动态遗忘中性状态倍率≈1', Math.abs(dynamicForgetting({ enabled: true }, { arousal: 0.5, load: 0.5, attention: 0.5 }) - 1) < 1e-9);
  add('动态遗忘高唤醒放大稳定度', dynamicForgetting({ enabled: true }, { arousal: 1, load: 0.5, attention: 1 }) > 1);
  resetMindState();
  return out;
}
