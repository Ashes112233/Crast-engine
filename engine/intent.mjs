// intent.mjs —— 输入意图的「前置判定」单一真相源（2026-11-05）。
//
// 为什么单独成文件：此前「疑问句」「免回复」「语气词」的判定散落在
// memory.mjs / reply.mjs / soul.mjs / qqbot.mjs 四处，各写各的正则，
// 结果同一个问句在这儿被当陈述、在那儿被当指令，出现「标记清掉了」这类
// 系统词泄露。这里统一成零依赖纯函数，四个模块都引用同一套判定。
//
// 设计原则：
//   · 疑问句 / 质问 **永远不是**配置指令（不得改记忆、清标记、进静默）
//   · 判定宁可偏保守：拿不准就交给模型，绝不在代码层动使用者的状态
//   · 静默是**一次性处置**（只管触发它的那一句），不是可开关的持久模式：
//     不允许存在「解除静默 / 静默期间的语气词」这类带状态的判定，否则会
//     把后续的主动发言和被动回复一起封掉

/** 归一化：去掉空白、标点、符号，只留实义字符 */
function normText(s) {
  return String(s ?? '').trim();
}

/**
 * 这句话是不是「疑问 / 质问 / 反馈」，而不是一条要执行的指令。
 * 用于所有会改状态的入口的前置否决：detectCorrection、extractCoreEdit、
 * 免回复门控、异地登录确认闭环。
 */
export function isQuestionIntent(text) {
  const t = normText(text);
  if (!t) return false;
  // 1) 显式问号
  if (/[?？]/.test(t)) return true;
  // 2) 疑问语气词收尾（「是我设定有问题吗」「你记错了呢」「不对吧」）
  if (/(?:吗|呢|吧|么)[。.!！~～…\s]*$/.test(t)) return true;
  // 3) 明确疑问词 / 质问结构。排除「没什么」「不咋」这类否定陈述。
  const negated = /(?:没|不)(?:什么|啥|咋)/.test(t);
  if (!negated && /(?:怎么|为什么|为啥|咋|难道|究竟|到底|是不是|是否|能否|可不可以|有没有|会不会|对不对|哪[里儿个些]|谁|什么|啥|多少|几[点号天个])/.test(t)) return true;
  // 4) 对她刚才表现的质问（无疑问词也明显是追问，不是指令）
  if (/(?:还在回|又回|怎么还|说不回|说好.*不回)/.test(t)) return true;
  return false;
}

/**
 * 是不是「关于她刚才表现 / 设定」的元质问。
 * 命中时：正常送模型，但要用当前人格反思，严禁后台词。
 */
export function isMetaQuestion(text) {
  const t = normText(text);
  if (!isQuestionIntent(t)) return false;
  return /(?:设定|配置|回复|回我|还在回|又回|问题|毛病|出错|犯错|犯傻|系统|逻辑|怎么|为什么|是不是|难道|安静|不回)/.test(t);
}

/**
 * 免回复指令：「这种也可以不回」「你可以不回」「别回」「闭嘴」「安静」。
 *
 * 语义：**只对当前这一句生效的一次性处置**，不是「封口模式」。
 * 命中后由调用方直接掐断本轮管线（不回复、不思考、不写记忆/缓存），
 * 之后任何一句 —— 使用者再问、她自己主动开口 —— 都不受任何影响。
 * 因此这里刻意不提供「解除静默」「静默期间的语气词」这类判定：
 * 一旦引入持久状态，就会把后续的主动发言和被动回复一起封掉。
 *
 * 疑问句（「你可以不回吗」「是不是不该回」）是在询问，不是下达指令 → 一律不命中。
 */
export function isSilenceCommand(text) {
  const t = normText(text);
  if (!t || t.length > 60) return false;
  if (isQuestionIntent(t)) return false;
  return /(?:不用回|不必回|不需(?:要)?回|可以不回|可以不用回|不用回复|不必回复|不需要回|别回|不要回|甭回|别再回|免回|别说话|不用说话|不用出声|闭嘴|安静|消停|歇着吧|别搭理)/.test(t);
}

// ---------------- 学术讨论意图（2026-11-27） ----------------
//
// 只做「是不是学术讨论 / 复不复杂」的前置判定，不碰状态、不调模型。
// 路由决策交给调用方：复杂学术 → reasoner；普通学术 → chat；其余保持原姿态模型。

/** 学术讨论关键词（含「什么是」这类定义型提问）。
 *  修复4：剥离「为什么/为何/如何/怎样」这类高频泛疑问词——否则「如何煮鸡蛋」
 *  「为什么天空是蓝色」这类日常问句会被误判为学术，从 companion 切到 chat 通道。
 *  宁可漏判学术（走 companion），也不误判日常（走 chat 拖慢）。 */
const ACADEMIC_RE = /(证明|推导|矛盾|定理|公式|假设|猜想|悖论|求证|论证|推论|引理|反例|原理|机制|定义|什么是|什么叫做)/;
/** 需要升 reasoner 的复杂度特征（真正的推理/证明/矛盾） */
const COMPLEX_ACADEMIC_RE = /(证明|推导|矛盾|悖论|是否可能|反例|论证|推论|引理|求证)/;

/** 这句话是不是学术讨论意向 */
export function isAcademicDiscuss(text) {
  const t = normText(text);
  return !!t && ACADEMIC_RE.test(t);
}

/** 学术讨论里是否「复杂到值得升 reasoner」（需同时够长） */
export function isComplexAcademic(text) {
  const t = normText(text);
  return isAcademicDiscuss(t) && t.length > 20 && COMPLEX_ACADEMIC_RE.test(t);
}

/**
 * 学术轮次该用哪个模型角色。
 * @returns {'reasoner'|'chat'|null} null = 不是学术讨论，调用方沿用默认角色
 */
export function pickAcademicRole(text) {
  if (!isAcademicDiscuss(text)) return null;
  return isComplexAcademic(text) ? 'reasoner' : 'chat';
}

/**
 * 回复里有没有「现有知识解决不了」的信号 —— 发散思维的唯一入口条件之一。
 * 宁可保守：只有明确表达不确定/缺信息/没答案才命中。
 */
export function signalsCannotSolve(reply) {
  const t = normText(reply);
  if (!t) return false;
  return /(不确定|无法解决|解决不了|现有知识.{0,6}不够|需要更多信息|没有.{0,4}答案|说不准|没法确定|尚无定论|超出.{0,4}范围)/.test(t);
}

/** 后台词汇表：元质问轮次的回复里绝不允许出现 */
const BACKEND_WORD_RE = /(标记|清空|配置|重置|缓存|数据库|后台|指令|系统词|已清|已重置|门控|管线)/;

/** 这句回复有没有泄露后台词（用于出口硬闸） */
export function leaksBackendWords(text) {
  return BACKEND_WORD_RE.test(String(text ?? ''));
}
