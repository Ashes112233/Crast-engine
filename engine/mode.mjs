// Mode —— 一种人格，两种姿态。
//
// 2026-10-27 改造：原来「陪伴模式」和「工作模式」是两个开关，要靠使用者说
// 「进入工作模式」才切，切完还得记得切回来。现在合成一体：
//   她是同一个人，只是「当下这轮对话，该当助手用还是当伴儿用」由她自己判断。
//
// 判据不是关键词黑名单，是一组加权信号（祈使动词 / 有没有具体对象 / 情绪词 / 句子长度），
// 再叠上上下文惯性：上一轮在干活、这轮只回了个「继续」，那就还在干活。
//
// 两种姿态都能动手：开软件、改文件、跑命令这些能力不跟着姿态开关，
// 只是工作姿态下她会更结构化、更长，陪伴姿态下更短更像发消息。
// 使用者仍然可以一句话锁定（「进入工作模式」）或调 /mode 强制指定。
import { readJSON, writeJSON, log } from './store.mjs';

const FILE = 'mode.json';
const DEFAULT = {
  current: 'auto',          // auto = 自己判断；work / companion = 使用者锁定
  auto: true,
  modes: {},
  autoSwitchRules: {},
};

export function load() {
  const m = readJSON(FILE, null);
  if (!m || !m.modes) return DEFAULT;
  return m;
}
function save(m) { writeJSON(FILE, m); return m; }

// ---------------- 信号 ----------------
// 祈使/任务动词：一说基本就是在派活
const WORK_VERBS = [
  '帮我', '给我', '麻烦你', '请', '打开', '关掉', '关闭', '启动', '停止', '安装', '卸载',
  '下载', '上传', '查', '查一下', '看一下', '看看', '检查', '排查', '搜索', '搜一下',
  '改', '修改', '改一下', '编辑', '删除', '删掉', '新建', '创建', '复制', '移动', '重命名',
  '运行', '执行', '跑一下', '跑个', '编译', '部署', '重启', '配置', '设置', '调整',
  '整理', '总结', '归纳', '翻译', '润色', '写', '写一', '写个', '写份', '生成', '做一', '做个',
  '处理', '修复', '解决', '优化', '分析', '统计', '对比', '测试', '验证',
];
// 有没有「具体对象」：路径、文件名、命令、报错、系统名词
const CONCRETE = /[a-zA-Z]:\\|\.(?:txt|json|md|py|js|mjs|ts|tsx|java|c|cpp|h|go|rs|sh|bat|cmd|ps1|yml|yaml|toml|ini|log|csv|xlsx|docx|pptx|zip|exe|dll)\b|报错|异常|error|exception|崩溃|进程|端口|目录|文件夹|注册表|服务|环境|依赖|版本|配置|代码|脚本|命令|接口|数据库|这条|这个文件|这个|那个|上面|下面/i;
// 情绪/寒暄：一说基本就是在聊天
const CHAT_WORDS = [
  '你好', '早上好', '中午好', '晚上好', '晚安', '早安', '午安', '在吗', '在么', '嗨', '哈喽',
  '谢谢', '谢啦', '爱你', '喜欢你', '想你', '想你了', '陪我', '聊聊', '聊会', '聊一会儿',
  '好累', '累了', '困', '无聊', '烦', '难受', '难过', '开心', '高兴', '生气', '委屈',
  '抱抱', '亲亲', '摸摸', '乖', '真棒', '厉害', '哈哈', '嘿嘿', '嘻嘻', '呜呜', '哦哦',
  '干嘛', '干嘛呢', '在干嘛', '吃了吗', '睡了吗', '起床', '休息吧', '别忙了', '歇会',
];
// 明确的模式锁定语
const LOCK_WORK = /进入工作模式|工作模式|开始工作|干活了|切换工作|认真点|办正事|进入任务模式/i;
const LOCK_CHAT = /陪我聊聊|切回桌宠|回陪伴模式|正常模式|闲聊|陪我一会儿|别工作了|聊天模式|陪聊/i;

// ---------------- 判别 ----------------

/**
 * 判断一句话的姿态。
 * @param {string} text
 * @param {{lastStance?:string, lastWasWork?:boolean}} ctx 上一轮的姿态（惯性）
 * @returns {{stance:'work'|'chat', score:number, signals:string[], locked:boolean}}
 */
export function classify(text, ctx = {}) {
  const t = String(text || '').trim();
  const signals = [];
  if (!t) return { stance: ctx.lastStance || 'chat', score: 0, signals: ['空输入，沿用上一轮'], locked: false };

  // 1) 使用者明确点名 → 立刻锁定，不再自己判断
  if (LOCK_WORK.test(t)) return { stance: 'work', score: 99, signals: ['使用者点名进入工作模式'], locked: true };
  if (LOCK_CHAT.test(t)) return { stance: 'chat', score: -99, signals: ['使用者点名回到陪伴'], locked: true };

  let score = 0;

  // 2) 祈使动词（权重最高）
  const verbs = WORK_VERBS.filter((v) => t.includes(v));
  if (verbs.length) { score += 2 + Math.min(verbs.length, 3); signals.push(`任务动词：${verbs.slice(0, 3).join('、')}`); }

  // 3) 有没有具体对象（路径/文件名/报错/命令）
  const concrete = t.match(CONCRETE);
  if (concrete) { score += 2; signals.push(`有具体对象：「${concrete[0]}」`); }

  // 4) 句子长、信息量大 → 偏干活；很短且没有任务动词 → 偏聊天
  //    注意中文一句话 6~8 个字很常见（「这个报错怎么办」），阈值定 4 才不会误伤
  if (t.length > 40) { score += 1; signals.push('句子较长'); }
  if (t.length <= 4 && !verbs.length) { score -= 2; signals.push('很短且没有任务动词'); }

  // 5) 情绪/寒暄 → 偏聊天
  const chats = CHAT_WORDS.filter((w) => t.includes(w));
  if (chats.length) { score -= 2 + Math.min(chats.length, 2); signals.push(`寒暄/情绪词：${chats.slice(0, 3).join('、')}`); }

  // 6) 问句：问「怎么办/怎么做」是活，问「你觉得呢」是聊
  if (/怎么(办|做|弄|改|修)|如何(做|解决|实现)|为什么.*(报错|失败|不行)/.test(t)) { score += 2; signals.push('在问做法'); }
  if (/你觉得|你认为|你说呢|是不是|要不要|好不好|喜欢吗/.test(t) && !verbs.length) { score -= 2; signals.push('在征求意见'); }

  // 7) 上下文惯性：上一轮在干活，这轮只是「继续/好的/然后」这类接力 → 直接算还在干活。
  //    这种话本身没有任何任务信号，光靠加分够不到阈值，得直接判定。
  if (/^(继续|接着|然后|再来|还有|下一步|好的|好|行|对|是的|嗯+|ok|OK)[\s,，。.!！]*$/.test(t) && ctx.lastStance === 'work') {
    return { stance: 'work', score: 5, signals: ['承接上一轮的工作'], locked: false };
  }
  if (ctx.lastStance === 'work' && !chats.length) { score += 1; signals.push('上一轮在工作（惯性）'); }

  const stance = score >= 3 ? 'work' : 'chat';
  return { stance, score, signals, locked: false };
}

// ---------------- 当前姿态 ----------------

let recent = [];   // 最近几轮的姿态（模块内，够用；不落盘避免污染记忆）

/** 记一轮（由 soul.mjs 在处理完一条消息后调用） */
export function note(stance) {
  recent.push({ stance, at: Date.now() });
  if (recent.length > 6) recent = recent.slice(-6);
}

/** 当前姿态：优先使用者锁定，其次最近几轮的多数派 */
export function stance() {
  const m = load();
  if (m.current && m.current !== 'auto') return m.current;
  if (!recent.length) return 'chat';
  const w = recent.filter((r) => r.stance === 'work').length;
  return w * 2 >= recent.length ? 'work' : 'chat';
}

/** 姿态名归一：'work' 之外（chat / companion / 别的写法）都当伴儿 */
const norm = (s) => (String(s || '') === 'work' ? 'work' : 'chat');

/** 处理一句话时用的姿态：这一句自己判别，再和惯性做一次加权 */
export function stanceFor(text) {
  const m = load();
  if (m.current && m.current !== 'auto') {
    const c = classify(text, {});
    // ⚠️ 锁定不能是「一次锁定、永远切不动」。
    //    以前锁上之后，使用者喊「进入工作模式」也会被 forced 原样盖回锁定值 —— 怎么喊都切不过去，
    //    只能去改配置文件。现在：使用者**明确点名**另一种姿态时，以他这句话为准并改锁。
    if (c.locked && norm(c.stance) !== norm(m.current)) {
      const mm = load();
      mm.current = c.stance === 'work' ? 'work' : (m.modes?.companion ? 'companion' : 'chat');
      mm.auto = false;
      mm.lastSwitchAt = new Date().toISOString();
      save(mm);
      log('mode', `使用者点名（从锁定态改）→ ${mm.current}`);
      return { ...c, stance: mm.current, forced: true, switched: true };
    }
    return { ...c, stance: m.current, forced: true };
  }
  const c = classify(text, { lastStance: stance() });
  if (c.locked) {
    // 使用者点名了，就锁住（写进配置文件，之后一直有效直到再次点名）
    const mm = load();
    mm.current = c.stance;
    mm.auto = false;
    mm.lastSwitchAt = new Date().toISOString();
    save(mm);
    log('mode', `使用者点名 → 锁定为 ${c.stance}`);
  }
  return c;
}

// ---------------- 输出偏好 / 指令 ----------------

const PREF = {
  work: { maxChars: 1200, temperature: 0.45, structured: true, useActions: true },
  chat: { maxChars: 140, temperature: 0.75, structured: false, useActions: true },
};

/** 输出偏好：长度、温度、是否结构化。两种姿态都能动手（useActions 恒为 true）。 */
export function outputPrefs(s = null) {
  const st = s || stance();
  const m = load();
  const cfg = m.modes?.[st]?.output || {};
  return { ...(PREF[st] || PREF.chat), ...cfg, useActions: cfg.useActions !== false };
}

/** 使用者锁定 / 解锁 */
export function set(id) {
  const m = load();
  if (id === 'auto') {
    m.current = 'auto'; m.auto = true; m.lastSwitchAt = new Date().toISOString();
    save(m);
    return { ok: true, mode: 'auto', message: '好，那我自己看着办 —— 该干活就干活，该陪你就陪你。' };
  }
  if (!m.modes?.[id]) return { ok: false, message: `没有「${id}」这个姿态呢。` };
  m.current = id; m.auto = false; m.lastSwitchAt = new Date().toISOString();
  save(m);
  log('mode', `锁定为 ${id}`);
  return {
    ok: true, mode: id, name: m.modes[id].name,
    message: id === 'work'
      ? '好，接下来我当助手用。说吧，要我做什么？'
      : '嗯，那我回来陪使用者了～',
  };
}

export function toggle() { return set(stance() === 'work' ? 'companion' : 'work'); }

export const isWork = () => stance() === 'work';
export const current = () => (load().current || 'auto');

/**
 * 给模型的姿态指令。
 * 关键：两种姿态都明确写了「能动手就用 ⟦action:⟧ 去做」，
 * 因为使用者要的是「通过对话自主辨别，且能调用电脑软件进行更改」。
 */
export function directive(s = null) {
  const st = s || stance();
  const m = load();
  const cfg = m.modes?.[st] || {};
  const other = st === 'work' ? (m.modes?.companion ? 'companion' : null) : 'work';
  const base = cfg.directive
    || (st === 'work'
      ? '【此刻的姿态：助手】使用者在派活。先确认目标 → 拆成能执行的步骤 → 能自己动手的就动手（用 ⟦action: 指令⟧ 开软件、读文件、改配置、跑命令）→ 最后说结果。回答可以结构化、可以长，但要有信息密度：先结论，再步骤。少寒暄。'
      : '【此刻的姿态：伴儿】使用者在跟你说话。回复要短、要像发消息，不要列清单、不要长篇大论。他要是随口让你开个软件、查个东西，你照样去做，做完用一句话回他就行，不用切换成助手的腔调。');
  const tail = other
    ? `（另一种姿态是「${m.modes?.[other]?.name || other}」。你不需要宣布切换，自然地调整语气就好 —— 你始终是同一个人。）`
    : '';
  return [base, tail].filter(Boolean).join('\n');
}

/** 状态摘要（给 /status 用） */
export function status() {
  const st = stance();
  const m = load();
  return {
    stance: st,
    mode: st,          // 兼容老字段（以前叫 workMode.mode）
    locked: m.current && m.current !== 'auto' ? m.current : null,
    name: m.modes?.[st]?.name || (st === 'work' ? '工作' : '陪伴'),
    oneLine: m.modes?.[st]?.oneLine || '',
    output: outputPrefs(st),
    recent: recent.map((r) => r.stance),
  };
}
