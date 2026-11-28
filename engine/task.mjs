// Task —— 任务层（工作模式的「理解 + 拆解 + 真做」）。
// 使用者随口说一句话，这一层负责判断「这是不是一件要去做的事」，
// 是的话拆成几步能在这台电脑上真跑的指令，执行完把真实结果交回给 Soul 组织语言。
//
// 为什么不能只靠模型自己写 ⟦action⟧：8B 级模型经常不写指令、直接编一个答案。
// 所以这里固定做两件事：先自己动手查真实数据，再把结果灌回上下文让她照着说。
import * as action from './action.mjs';
import { chatJSON } from './llm.mjs';
import * as mode from './mode.mjs';
import { log } from './store.mjs';

// 明摆着是在使唤人干活的词
const STRONG = /(帮我|给我|替我|麻烦你|请)(把|去|做|打开|查|看|关|写|整理|跑|装|截|找|新建|创建|删|复制|移动|发|下载|设置|调)?/;
const VERBS = /(打开|启动|运行|执行|关闭|关掉|退出|结束|查一?下|查查|看看|列一?下|列出|整理|下载|安装|卸载|截图|截个图|新建|创建|写一?个|写份|改一?下|删掉|删除|复制|移动|重命名|搜索|搜一下|发送|播放|设置|调一?下|调高|调低|读一?下|统计|汇总|跑一?下|转换|处理|清一下|杀掉)/;
// 明显只是聊天/提问，不是任务
const CHAT = /(你好|在吗|在么|谢谢|晚安|早上好|你是谁|你叫什么|讲个|陪我|聊|累不累|想你了|好玩吗|为什么|怎么办(才好)?$|你觉得)/;

/** 规则判断：这句话像不像一个任务（不做模型调用，快） */
export function looksLikeTask(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 400) return false;
  if (CHAT.test(t) && !STRONG.test(t)) return false;
  if (action.planForTask(t).length) return true;      // 规则已能预判出要查的东西
  if (STRONG.test(t) && VERBS.test(t)) return true;
  if (VERBS.test(t) && /[\\/:.]|\.(exe|txt|md|json|csv|docx|xlsx|py|js|mjs|png|jpg)$/i.test(t)) return true;
  return false;
}

const PLANNER_SYSTEM =
  '你是任务规划器。使用者对着一台 Windows 电脑（设备名 <DEVICE_NAME>）说话，你要判断：'
  + '这句话是不是「要你去做一件事」（打开软件、查文件、跑命令、整理资料、截图…），'
  + '还是只是聊天/提问/闲聊/问知识。\n'
  + '如果是任务，把它拆成能在电脑上真跑的指令。可用的指令只有下面这些（不许自创）：\n'
  + '  open:app:程序名      启动软件（notepad、calc、mspaint、explorer、msedge、cmd…）\n'
  + '  open:url:网址        打开网页\n'
  + '  open:path:路径       打开文件或文件夹\n'
  + '  list:dir:目录        列出目录内容\n'
  + '  read:file:文件路径   读一个文本文件\n'
  + '  exec:cmd:命令        运行一条命令（dir、type、tasklist、ipconfig、where、systeminfo、echo 这类只看不改的直接跑；会改系统的会先问使用者）\n'
  + '  sysinfo              看设备信息\n'
  + '  list:processes       看在跑的程序\n'
  + '  screenshot           截一张屏\n'
  + '  volume:0-100        调音量\n'
  + '  write:soul:相对路径::内容   在 Soul 根目录 里写文件\n'
  + '规则：\n'
  + '1) 只输出 JSON，不要解释：{"isTask":true,"goal":"一句话说清目标","steps":["指令1","指令2"]}\n'
  + '2) 能用一步查清楚的就不要拆多步，最多 8 步；要翻多个文件/网站时尽管列全。\n'
  + '3) 不确定路径/文件名时，先 where 或 dir 找，再读/打开——不要编造不存在的路径和软件名。\n'
  + '4) 聊天/知识提问/闲聊 → {"isTask":false,"goal":"","steps":[]}。\n'
  + '5) 涉及注册表、控制面板、系统服务、安装卸载：照常写指令，系统会拿去问使用者，你不用替他决定。';

/** 让本地模型规划一次（拿不到就当不是任务） */
export async function plan(text) {
  const t = String(text || '').trim();
  if (!t) return { isTask: false, steps: [] };
  const j = await chatJSON([
    { role: 'system', content: PLANNER_SYSTEM },
    { role: 'user', content: t },
  ], { role: 'fast', temperature: 0.15, maxTokens: 420, timeout: 60000 });
  if (!j || typeof j !== 'object') return { isTask: false, steps: [] };
  const steps = Array.isArray(j.steps) ? j.steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 8) : [];
  return { isTask: !!j.isTask && steps.length > 0, goal: String(j.goal || '').slice(0, 120), steps };
}

/**
 * 规划 + 执行。返回 [{cmd, ok, message, pending}]
 * 需要使用者点头的指令不会真执行，只进确认队列（结果里 pending=true）。
 */
export async function run(text, { who = 'master', maxSteps = 8, useModel = null } = {}) {
  const rule = action.planForTask(text);
  let steps = rule.slice(0, maxSteps);
  let goal = '';
  log('task', `输入「${String(text).slice(0, 60)}」｜规则命中 ${steps.length ? steps.join(' / ') : '（无）'}`);

  // 规则没命中时：工作模式、或话里明显像任务 → 让模型规划一次
  const wantModel = useModel == null ? (mode.isWork() || looksLikeTask(text)) : !!useModel;
  if (!steps.length && wantModel) {
    const p = await plan(text);
    if (p.isTask) { steps = p.steps.slice(0, maxSteps); goal = p.goal; }
  }
  if (!steps.length) return { isTask: false, results: [] };

  const results = [];
  for (const cmd of steps) {
    const r = await action.execute(cmd, { who });
    // pending 的判定认 kind / pending 两个字段：以前这里只看 r.pending，
    // 而 action.execute 返回的是 kind:'pending' —— 字段名对不上，标记在跨模块时就丢了，
    // 于是上层以为「没执行也没在等」，模型就当着使用者的面说「已经关好了」。
    const isPending = r.pending === true || r.kind === 'pending';
    if (isPending) results.push({ cmd, ok: false, pending: true, id: r.id || r.ask, message: r.message });
    else results.push({ cmd, ok: !!r.ok, message: r.message || r.error || '' });
    if (isPending) break;   // 需要点头就先停在这里，等使用者回复
  }
  log('task', `${goal || '任务'} → ${steps.length} 步，成功 ${results.filter((x) => x.ok).length}`);
  return { isTask: true, goal, steps, results };
}
