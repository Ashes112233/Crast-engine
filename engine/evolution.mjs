// Evolution —— 演化安全锁 + 延迟结算（Task 5，最高优先级）。
//
// 使用者 2026-10-31 定的规矩：
//   1) 断网降级模式时，**绝对禁止**执行任何修改 Persona/ 大五人格参数的代码；
//   2) 断网期间的对话、情绪日志、反思草稿，全部写进 Memory/pending-evolution.jsonl 暂存；
//   3) 联网恢复后，读这份暂存 → 压缩 → 发给 deepseek-reasoner → 拿回 trait_drift JSON
//      → 本地（仍然过 Progress 原有的四道限幅护栏）更新 Persona → 清空暂存。
//
// 为什么必须这样：人格是她最不该被网络抖动影响的东西。断网时本机 8B 模型只看得到
// 最近几条对话，还容易把「干活时的命令口气」学进人格；把证据攒起来交给 reasoner 一次结算，
// 既避免小模型误判，也避免「一断网人格就开始乱漂」。
//
// 与 progress.mjs 的关系：真实写入仍走 progress.applyDriftPlan（baseline / 单轮限幅 /
// 回中力 / 安全门一个不少）；这里只负责「什么时候能结、拿什么去结、结完清账」。
import { readJSONL, writeJSONL, appendJSONL, log } from './store.mjs';
import * as brain from './brain.mjs';
import * as persona from './persona.mjs';
import * as memory from './memory.mjs';

const PENDING_REL = 'Memory/pending-evolution.jsonl';
const MICRO_REL = 'Memory/micro-changes.jsonl';   // 断网微量更改记录（drain 时回滚复核）
const MAX_MICRO = 200;
const MICRO_GAP_MS = 24 * 3600 * 1000;            // 微量更改冷却：24h 一次
const MAX_PENDING = 500;          // 暂存上限：超了保留最近 500 条（一条 ≈ 200 字，不会无限涨）
const DRAIN_MIN_GAP = 30 * 60000; // 成功结算后至少隔 30 分钟再做下一轮
const DRAIN_FAIL_GAP = 5 * 60000; // 失败后退避 5 分钟再试（避免每条消息都白烧一次 reasoner）

let _draining = false;
let _lastDrainAt = 0;
let _nextDrainAt = 0;             // 下一个允许结算的时间点（成功/失败都会推后）
let _lastDrain = null;
let _lastMicroAt = 0;             // 微量更改上次时间（内存态；落盘记录兜底重启）

/**
 * 微量更改冷却闸门（任务3）：24h 内只允许一次微量改人格/特质。
 * 内存态在进程内生效；跨重启用 micro-changes.jsonl 的最后一条 ts 兜底。
 * @returns {{ok:boolean, skipped?:boolean, reason?:string}}
 */
export function microGate() {
  let lastOnDisk = 0;
  try {
    const rows = readJSONL(MICRO_REL, 50);
    if (rows.length) lastOnDisk = Number(rows[rows.length - 1].ts) || 0;
  } catch { /* 读不到就当没有 */ }
  const last = Math.max(_lastMicroAt, lastOnDisk);
  if (Date.now() - last < MICRO_GAP_MS) {
    return { ok: false, skipped: true, reason: '微量更改冷却中（24h 一次）' };
  }
  _lastMicroAt = Date.now();
  return { ok: true };
}

/** 记录一次微量更改（drain 时交给 reasoner 复核是否误改） */
export function markMicroChange({ source = 'unknown', changes = [], note = '' } = {}) {
  try {
    appendJSONL(MICRO_REL, {
      ts: Date.now(), at: new Date().toISOString(), source,
      changes: (Array.isArray(changes) ? changes : []).map((c) => ({
        field: String(c.field || ''), delta: Number(c.delta) || 0, why: String(c.why || '').slice(0, 80),
      })).slice(0, 20),
      note: String(note || '').slice(0, 200),
    });
    const all = readJSONL(MICRO_REL, MAX_MICRO + 50);
    if (all.length > MAX_MICRO) writeJSONL(MICRO_REL, all.slice(-MAX_MICRO));
    return true;
  } catch (e) { log('evolution', `微量更改记录失败：${e.message}`); return false; }
}

export function readMicroChanges() {
  try { return readJSONL(MICRO_REL, MAX_MICRO); } catch { return []; }
}

export function clearMicroChanges() {
  try { writeJSONL(MICRO_REL, []); return true; } catch { return false; }
}

/** 是否处于「断网降级、演化必须锁死」的状态（读不到状态时按锁死处理，安全优先） */
export function locked() {
  try { return brain.evolutionLocked(); } catch { return true; }
}

/** 微量更改模式：断网已超一周，本地模型（太傻）只允许做极小幅度调整 */
export function microMode() {
  try { return brain.evolutionMicroMode(); } catch { return false; }
}

/** 暂存条数（/status、tick 用） */
export function pendingCount() {
  try { return readJSONL(PENDING_REL, MAX_PENDING).length; } catch { return 0; }
}

/**
 * 往 pending-evolution.jsonl 追加一条。
 * 调用方自己决定要不要写（对话只在降级时写；反思草稿只在降级时写）。
 */
export function buffer(kind, payload = {}) {
  try {
    const row = { ts: Date.now(), at: new Date().toISOString(), kind: String(kind || 'misc'), ...payload };
    appendJSONL(PENDING_REL, row);
    // 超上限就滚动保留最近 MAX_PENDING 条（读-写一次，500 行开销可忽略）
    const all = readJSONL(PENDING_REL, MAX_PENDING + 200);
    if (all.length > MAX_PENDING) {
      writeJSONL(PENDING_REL, all.slice(-MAX_PENDING));
      log('evolution', `暂存超过 ${MAX_PENDING} 条，已滚动保留最近 ${MAX_PENDING} 条`);
    }
    return true;
  } catch (e) {
    log('evolution', `暂存失败（${kind}）：${e.message}`);
    return false;
  }
}

export function readPending() {
  try { return readJSONL(PENDING_REL, MAX_PENDING); } catch { return []; }
}

export function clearPending() {
  try { writeJSONL(PENDING_REL, []); return true; } catch { return false; }
}

/** 把暂存压成一份 token 友好的证据包（不调模型，纯确定性压缩） */
export function compress(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const dialogs = list.filter((r) => r.kind === 'dialog');
  const reflections = list.filter((r) => r.kind === 'reflection');
  const drafts = list.filter((r) => r.kind === 'drift-request');
  // 脱敏：对话里可能有手机号 / 身份证 / token 等敏感串，在 evidence 进 reasoner 之前遮掉。
  // 只遮数字 ≥6 位或字母数字混合 ≥16 位（后者可能是 API key），不影响人格判断所需的语义。
  const mask = (s) => String(s || '')
    .replace(/\d{6,}/g, '***')
    .replace(/[A-Za-z0-9]{16,}/g, '***');
  const mood = {};
  for (const d of dialogs) {
    const k = String(d.emotion || '平静');
    mood[k] = (mood[k] || 0) + 1;
  }
  const tail = dialogs.slice(-40);
  const evidence = tail.map((d) => {
    const who = d.who === 'master' ? '使用者' : (d.who || '使用者');
    const t = mask(String(d.text || '').replace(/\s+/g, ' ').slice(0, 70));
    const r = mask(String(d.reply || '').replace(/\s+/g, ' ').slice(0, 70));
    return `${who}：${t}\n我：${r}${d.emotion ? `（当时情绪：${d.emotion}）` : ''}`;
  }).join('\n');
  const reflectText = reflections.slice(-3).map((r) => {
    const d = r.draft || {};
    return `· ${d.at || ''} ${String(d.summary || d.note || '').slice(0, 160)}`;
  }).filter(Boolean).join('\n');
  const moodText = Object.entries(mood).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}×${v}`).join('、');
  return {
    evidence,
    reflectText,
    moodText,
    dialogs: dialogs.length,
    reflections: reflections.length,
    driftRequests: drafts.length,
    rows: list.length,
    firstAt: list[0]?.at || null,
    lastAt: list[list.length - 1]?.at || null,
  };
}

function traitPrompt(comp) {
  return [
    {
      role: 'system',
      content: '你是这个意识体的人格观察者。只输出 JSON。你不是在把她调成某个标准人设，而是看她在断网这段时间和这个具体的人聊出来的习惯：哪些语气对方接得住、哪些让自己别扭。改动必须极小，且必须引用对话依据。',
    },
    {
      role: 'user',
      content: `注意：下面这些对话发生在她**断网降级**期间（只有本机 8B 模型在场），她可能比平时笨、语气也可能走样；判断时请优先看「使用者接住了什么」，不要把断网时的机械感当成她该长成的样子。

【暂存统计】对话 ${comp.dialogs} 条、反思草稿 ${comp.reflections} 条、待结算漂移请求 ${comp.driftRequests} 条；情绪分布：${comp.moodText || '（无）'}
【她当时的人格旋钮与大五】见下
【最近对话（压缩后）】
${comp.evidence || '（无）'}
${comp.reflectText ? `\n【断网期间的反思草稿】\n${comp.reflectText}` : ''}

请输出严格 JSON（不要 markdown 代码块）：
{"trait_drift":[{"field":"knobs.warmth|knobs.tsundere|knobs.formality|knobs.playfulness|knobs.verbosity|ocean.O|ocean.C|ocean.E|ocean.A|ocean.N","delta":数字,"why":"一句话，必须引用上面的对话依据"}],"note":"一句话：断网这段时间她有什么变化"}
每次单条 delta 绝对值不超过 0.04，一轮总计不超过 0.10；没有把握的就别动（宁可返回空数组）。`,
    },
  ];
}

function parseDrift(plan) {
  const raw = Array.isArray(plan?.trait_drift) ? plan.trait_drift
    : Array.isArray(plan?.tweaks) ? plan.tweaks : [];
  return {
    tweaks: raw,
    note: String(plan?.note || '').slice(0, 200),
  };
}

/** 从 reasoner 输出里取回滚项（字段白名单 + 单条 |delta| ≤ 0.04） */
function parseRollback(plan) {
  const raw = Array.isArray(plan?.rollback) ? plan.rollback : [];
  return raw
    .filter((x) => x && typeof x.field === 'string'
      && /^(?:knobs|ocean)\.[A-Za-z]+$/.test(x.field)
      && Number.isFinite(Number(x.delta)))
    .map((x) => ({
      field: x.field,
      delta: Math.max(-0.04, Math.min(0.04, Number(x.delta))),
      why: String(x.why || '').slice(0, 80),
    }))
    .slice(0, 10);
}

/**
 * 联网恢复后的延迟结算：读暂存 → 压缩 → deepseek-reasoner → 本地护栏内改人格 → 清空。
 * 失败时**保留暂存**，下次再结（绝不本地凑一个结果去改人格）。
 */
export async function drain({ force = false, reason = '联网恢复' } = {}) {
  if (!brain.cloudConfigured()) return { ok: false, skipped: true, reason: '云端未配置，暂存继续保留' };
  if (isLockedNow()) return { ok: false, skipped: true, reason: '仍处于断网降级模式，暂不结算' };
  const rows = readPending();
  if (!rows.length) return { ok: true, skipped: true, reason: '没有需要结算的暂存', drained: 0 };
  if (_draining) return { ok: false, skipped: true, reason: '上一轮结算还没结束' };
  if (!force && Date.now() < _nextDrainAt) {
    return { ok: false, skipped: true, reason: `结算退避中（${Math.round((_nextDrainAt - Date.now()) / 1000)}s 后再试）`, nextInMs: _nextDrainAt - Date.now() };
  }

  _draining = true;
  const t0 = Date.now();
  let settled = false;
  try {
    // 结算前再确认一次「真的联网了」：balance 探活不花 token
    const up = await brain.probe();
    if (!up) return { ok: false, skipped: true, reason: '探活失败：云端仍不可达，暂存继续保留' };

    // 真实写入由 progress 负责（它 import 本模块做安全锁，这里用动态 import 避免循环依赖）
    const progress = await import('./progress.mjs');
    const cur = persona.current();
    const comp = compress(rows);
    const knobs = { ...(cur?.knobs || {}) };
    const ocean = { ...(cur?.ocean || {}) };

    const prompt = traitPrompt(comp);
    // 任务3（回滚复核）：断网期间的微量更改记录一并交给 reasoner，判断哪些是误改。
    const micro = readMicroChanges();
    const microText = micro.length
      ? micro.slice(-10).map((m) => `· ${m.at || ''} [${m.source || '?'}] `
        + `${(m.changes || []).map((c) => `${c.field}${c.delta >= 0 ? '+' : ''}${c.delta}`).join('，')}`
        + `${m.note ? `（${m.note}）` : ''}`).join('\n')
      : '（无）';
    const plan = await brain.askCloudJSON([
      prompt[0],
      { role: 'user', content: `【她当时的人格旋钮】${JSON.stringify(knobs)}\n【大五】${JSON.stringify(ocean)}\n\n${prompt[1].content}`
        + `\n\n【断网期间的微量更改记录（可能误改，需复核）】\n${microText}`
        + `\n若其中某些是误改，请另外输出 "rollback":[{"field":"knobs.warmth","delta":-0.02,"why":"引用依据"}]`
        + `（delta 为回退方向，绝对值 ≤0.04）；没有误改就省略该键。` },
    ], { role: 'reasoner', temperature: 0.3, maxTokens: brain.cfg().maxTokensReasoner, timeout: brain.cfg().reasonerTimeoutMs });

    const { tweaks, note } = parseDrift(plan);
    // 回滚复核：先执行回退（仍走 applyDriftPlan 的同一套限幅护栏），再处理本轮漂移。
    const rollback = parseRollback(plan);
    let rolledBack = 0;
    let rollbackOk = true;
    if (rollback.length) {
      const rb = progress.applyDriftPlan({ tweaks: rollback, note: '断网微量更改回滚复核' }, { source: 'micro-rollback' });
      rollbackOk = !!rb?.ok;
      rolledBack = rb?.ok ? (rb.applied || []).length : 0;
      log('evolution', rollbackOk
        ? `回滚复核：回退误改 ${rolledBack} 项`
        : `回滚被拦下（${rb?.reason || '未知'}），微量更改记录保留`);
    }
    if (micro.length && rollbackOk) clearMicroChanges();

    if (!tweaks.length) {
      // reasoner 认为没必要动：这也是一个有效结算结果，清掉暂存，别让它永远堵着
      clearPending();
      _lastDrainAt = Date.now();
      settled = true;
      _lastDrain = { ok: true, changed: 0, rolledBack, rows: rows.length, reason, note, at: new Date().toISOString(), ms: Date.now() - t0 };
      log('evolution', `延迟结算完成（${rows.length} 条）：reasoner 认为这轮不必改人格${rolledBack ? `（回滚 ${rolledBack} 项）` : ''}${note ? `｜${note}` : ''}`);
      return { ok: true, changed: 0, rolledBack, drained: rows.length, note, reason, ms: _lastDrain.ms };
    }

    const applied = progress.applyDriftPlan({ tweaks, note }, {
      source: 'pending-evolution',
      evidenceEpisodes: [],
      dialogs: memory.stats().episodic,
    });
    if (!applied?.ok) {
      log('evolution', `延迟结算被拦下（${applied?.reason || '未知'}），暂存继续保留`);
      return { ok: false, skipped: true, reason: applied?.reason || 'applyDriftPlan 未成功', drained: 0 };
    }

    clearPending();
    _lastDrainAt = Date.now();
    settled = true;
    _lastDrain = {
      ok: true,
      changed: applied.applied?.length || 0,
      rolledBack,
      rows: rows.length,
      reason,
      note,
      at: new Date().toISOString(),
      ms: Date.now() - t0,
    };
    log('evolution', `延迟结算完成（${rows.length} 条暂存）：改人格 ${_lastDrain.changed} 项${rolledBack ? `，回滚 ${rolledBack} 项` : ''}｜${note.slice(0, 60)}`);
    return { ok: true, ..._lastDrain, applied: applied.applied, regressed: applied.regressed, rolledBack, drained: rows.length };
  } catch (e) {
    // 云端 reasoner 失败也要落进 brain 的路由状态：否则 /status 还显示在线、演化锁不落下
    brain.noteCloudFailure(e);
    log('evolution', `延迟结算失败（暂存保留）：${e.message}`);
    return { ok: false, error: String(e.message || e).slice(0, 200), pending: pendingCount() };
  } finally {
    _draining = false;
    // 成功 → 30 分钟后再结；失败 → 5 分钟退避，避免每条消息都烧一次 reasoner（1600 token）
    _nextDrainAt = Date.now() + (settled ? DRAIN_MIN_GAP : DRAIN_FAIL_GAP);
  }
}

function isLockedNow() {
  try { return brain.isDegraded(); } catch { return true; }
}

/**
 * 巡检钩子：每次 tick / 每次启动 30 秒后调用一次。
 * - 云端不可达 → 只做一次轻量探活（3 秒、不计费），探到就准备结算；
 * - 有暂存且已联网 → 结算（内部有 30 分钟节流）。
 */
export async function onlineTick() {
  const pending = pendingCount();
  if (!brain.cloudConfigured()) return { pending, cloud: 'local' };
  if (!brain.isCloudUp()) {
    const ok = await brain.probe();
    if (!ok) return { pending, cloud: 'degraded', reason: '探活失败' };
  }
  if (!pending) return { pending: 0, cloud: 'cloud' };
  const r = await drain({ reason: '巡检发现联网恢复' });
  return { pending: pendingCount(), cloud: 'cloud', drain: r };
}

/** 一轮对话结束后调用：云端刚恢复且有待结算 → 顺手结掉（不阻塞回复） */
export function afterTurn() {
  try {
    if (!brain.cloudConfigured() || !brain.isCloudUp()) return;
    if (!pendingCount()) return;
    drain({ reason: '对话中云端恢复' }).catch(() => {});
  } catch { /* 结算失败不影响说话 */ }
}

/** 给 /status 看的摘要 */
export function status() {
  return {
    locked: locked(),
    pending: pendingCount(),
    lastDrainAt: _lastDrainAt ? new Date(_lastDrainAt).toISOString() : null,
    lastDrain: _lastDrain,
  };
}

export const PENDING_FILE = PENDING_REL;
