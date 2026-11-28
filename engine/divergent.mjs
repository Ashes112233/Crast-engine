// Divergent —— 发散思维引擎（组件4）。
//
// 触发条件（三条同时满足，缺一不动）：
//   ① 手动总开关：控制台 `node cli.mjs divergent on`
//   ② 仅「学习模式」下：本轮被意图路由判为复杂学术讨论（reasoner 分支）
//   ③ 正常路径（recall + reasoner）明确给出「不确定 / 无法解决 / 需要更多信息」信号
//
// 四段流水线：
//   ① 发散知识召回：相似知识 K 条 + 跨领域弱关联（先由 reasoner 抽桥接概念再各自召回）
//   ② reasoner 多角度组合：类比 / 迁移 / 互补 / 新假设 四维
//   ③ 探索性思考：每个角度一次 chatDeep（有上限），失败跳过
//   ④ 新假设产出：只把**带凭据**的联想收进 hypotheses 池（纯臆想丢弃）
//
// 设计约束：
//   · 全部 LLM 调用可注入（deps），自检不依赖 Ollama / 云端；
//   · 任何一步失败都降级继续，不抛错、不影响本轮回复；
//   · 产出只进 hypotheses，不直接改 semantic（是否沉淀由 discussion.sedimentConclusion 另判）。
import * as obs from './obs.mjs';
import { readJSON, writeJSON, log } from './store.mjs';
import { signalsCannotSolve } from './intent.mjs';
import { topicOf } from './discussion.mjs';
import * as hypotheses from './hypotheses.mjs';

const STATE = 'Memory/divergent-state.json';

export const DEFAULTS = {
  maxAngles: 4,     // 最多组合几个角度
  recallK: 8,       // 相似知识召回条数
  bridgeK: 6,       // 每条桥接概念的召回条数
};

/** 当前开关状态（持久化在 Memory/divergent-state.json，重启保留） */
export function state() {
  return readJSON(STATE, { enabled: false, updatedAt: 0 });
}
export function isEnabled() {
  return !!state().enabled;
}
export function setEnabled(on) {
  const s = { enabled: !!on, updatedAt: Date.now() };
  writeJSON(STATE, s);
  log('divergent', `发散思维 ${s.enabled ? '开启' : '关闭'}`);
  return s;
}

/** 是否该触发（纯判定，不做任何 IO 之外的副作用；读取开关状态除外） */
export function shouldTrigger({ reply, isLearningMode } = {}) {
  return isEnabled() && !!isLearningMode && signalsCannotSolve(reply);
}

/** 从模型输出里尽量抽出 JSON（容忍 ```json 围栏与前后废话） */
function parseJSON(text) {
  const s = String(text || '').replace(/^```(?:json)?/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(s); } catch { /* 继续尝试截取 */ }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ }
  }
  return null;
}

/** 去重（按前 80 字归一化） */
function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const k = String(x || '').replace(/\s+/g, '').slice(0, 80);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(String(x));
  }
  return out;
}

/** 组装依赖：调用方传齐就完全注入（自检用），否则惰性接真实模块 */
async function resolveDeps(deps = {}) {
  if (deps.recall && deps.ask && deps.chatDeep && deps.addHypothesis) return deps;
  const memory = await import('./memory.mjs');
  const brain = await import('./brain.mjs');
  const llm = await import('./llm.mjs');
  return {
    recall: deps.recall || ((q, n, o) => memory.recallAsync(q, n, o)),
    ask: deps.ask || ((m, o) => brain.askBrain(m, o)),
    chatDeep: deps.chatDeep || ((m, o) => llm.chatDeep(m, o)),
    addHypothesis: deps.addHypothesis || ((x) => hypotheses.add(x)),
  };
}

/**
 * 跑一次完整流水线。
 * @param {object} o
 * @param {string} o.text     原始问题
 * @param {Array}  [o.context] 上下文（近几轮原文）
 * @param {string} [o.who='master']
 * @param {string} [o.topic]  话题（缺省由 topicOf 提炼）
 * @param {object} [o.deps]   注入 { recall, ask, chatDeep, addHypothesis }
 * @returns {Promise<object>}  { triggered, similar, cross, angles, explorations, hypotheses, evidenceUsed }
 */
export async function run({ text, context = [], who = 'master', topic = '', deps = {} } = {}) {
  const out = {
    triggered: true, similar: [], cross: [], angles: [], explorations: [], hypotheses: [], evidenceUsed: [],
  };
  try {
    const D = await resolveDeps(deps);
    const q = String(text || '').slice(0, 400);

    // ① 发散知识召回：相似知识
    const similarRows = await D.recall(q, DEFAULTS.recallK, { context, domain: 'learn', who });
    out.similar = (similarRows || []).map((r) => String(r.text || '')).filter(Boolean);

    // ① 跨领域弱关联：reasoner 抽桥接概念 → 各自召回（跨域用 all）
    let bridge = [];
    try {
      const j = parseJSON(await D.ask([
        { role: 'system', content: '你是跨领域联想助手，只输出 JSON。' },
        { role: 'user', content: `从下面的问题里抽出 3 个可与其它学科桥接的核心概念，输出 {"concepts":["…"]}。问题：${q}` },
      ], { role: 'reasoner', json: true, maxTokens: 300, temperature: 0.5 }));
      bridge = Array.isArray(j?.concepts) ? j.concepts.slice(0, 3).map(String) : [];
    } catch { bridge = []; }
    for (const c of bridge) {
      try {
        const rows = await D.recall(c, DEFAULTS.bridgeK, { context, domain: 'all', who });
        out.cross.push(...(rows || []).map((r) => String(r.text || '')));
      } catch { /* 单条桥接失败跳过 */ }
    }
    out.cross = dedupe(out.cross).filter((t) => !out.similar.includes(t)).slice(0, 12);

    // ② reasoner 多角度组合（类比/迁移/互补/新假设）
    const evidence = [...out.similar.slice(0, 5), ...out.cross.slice(0, 5)];
    let angleJson = null;
    try {
      angleJson = parseJSON(await D.ask([
        { role: 'system', content: '你是发散思维引擎，只输出 JSON。' },
        {
          role: 'user',
          content: `围绕问题，从「类比/迁移/互补/新假设」四个维度各给一个可检验的想法。`
            + `已有知识：${evidence.slice(0, 6).join('；') || '（无）'}。`
            + `输出 {"angles":[{"dim":"类比|迁移|互补|新假设","idea":"…","confidence":0到1}]}。问题：${q}`,
        },
      ], { role: 'reasoner', json: true, maxTokens: 800, temperature: 0.8 }));
    } catch { angleJson = null; }
    const rawAngles = Array.isArray(angleJson?.angles) ? angleJson.angles : [];
    out.angles = rawAngles.slice(0, DEFAULTS.maxAngles).map((a) => ({
      dim: String(a.dim || '新假设'),
      idea: String(a.idea || '').slice(0, 300),
      confidence: Math.min(1, Math.max(0, Number(a.confidence) || 0.45)),
    })).filter((a) => a.idea);

    // ③ 探索性思考（逐角度一次 chatDeep；失败跳过）
    for (const a of out.angles) {
      try {
        const t = await D.chatDeep([
          { role: 'system', content: '在心里推演，不要寒暄，直接给可检验的推演。' },
          { role: 'user', content: `问题：${q}\n角度（${a.dim}）：${a.idea}\n给出推演与依据，120 字内。` },
        ], { maxTokens: 500, temperature: 0.7 });
        if (t) out.explorations.push({ dim: a.dim, text: String(t).slice(0, 400) });
      } catch { /* 单个角度失败不影响整体 */ }
    }

    // ④ 新假设产出：只收有凭据的（add 内部会丢弃无凭据）
    const { sedimentConclusion } = await import('./discussion.mjs');
    for (const a of out.angles) {
      const ev = evidence.slice(0, a.confidence >= 0.6 ? 5 : 3);
      const rec = D.addHypothesis({
        topic: topic || topicOf(q),
        hypothesis: a.idea,
        evidence: ev,
        origin: 'ai_inference',
        confidence: a.confidence,
      });
      if (rec) out.hypotheses.push(rec.id);
      // 修复2：高置信且有凭据的假设，同时过裁决沉淀为长期知识（learn 域）
      if (a.confidence >= 0.6 && ev.length) {
        try {
          await sedimentConclusion({
            topic: topic || topicOf(q), text: a.idea,
            origin: 'ai_inference', evidence: ev, confidence: a.confidence, who,
          });
        } catch { /* 沉淀失败不影响假设入池 */ }
      }
    }

    out.evidenceUsed = evidence.slice(0, 5);
    return out;
  } catch (e) {
    obs.softFail('divergent', e, { stage: 'run' });
    return { ...out, triggered: false, error: e?.message || String(e) };
  }
}
