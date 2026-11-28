// Tool Pool —— 自由工具池（2026-11-07 架构升级）
//
// 旧逻辑把「休息」写死成 `call videos.mjs`，把「累」写死成一个数值阈值。
// 现在这里只做两件事：
//   1) 把所有可用能力整理成一份**自然语言说明书**（不是 if/else 分支表）；
//   2) 提供一个白名单分发器，模型报哪个 id 就调哪个，包括 `none`（什么都不做，只发呆）。
// 决定「去放松」「放松时干什么」的全部交给大模型，代码不再预设娱乐行为。
//
// 安全边界（不可协商）：
//   · 任何「让这台电脑动手」的动作仍受 action.execute 的「只有使用者能下令」闸门约束；
//     因此 videos 这类能力在自主场景下标记为「受限」，被选中也只回一句拒绝，不真的开浏览器。
//   · 桌宠气泡、看屏、听内录这些只读/自身表达类能力可以自主用，但都不发 QQ、不打扰使用者。
import { log } from './store.mjs';

/**
 * 能力说明书的数据源。desc 用第二人称自然语言写，模型读的是「我能做什么」，
 * 不是一张函数名表 —— 这样它才可能做出「今天太累了，我想看看使用者的屏幕，或者干脆发呆」这类权衡。
 */
export const TOOLS = [
  {
    id: 'none', name: '什么都不做', risk: 'safe',
    desc: '不调用任何插件，就安安静静待一会儿、发发呆。完全不打扰使用者，也不消耗资源。这也是一个正当选择。',
    when: '没什么想做的、只是需要喘口气、或者觉得此刻动什么都不合适',
    params: {},
  },
  {
    id: 'rest', name: '去歇一会儿', risk: 'safe',
    desc: '把这一轮标记为「我先不学了」，在日记里留一句感受，然后什么都不做。不碰设备、不弹窗、不发消息。',
    when: '脑子确实转不动了、连着几轮都很吃力',
    params: {},
  },
  {
    id: 'vision.seeScreen', name: '看一眼屏幕', risk: 'safe',
    desc: '用本机视觉模型看一眼使用者此刻的屏幕，只读地知道他在做什么、在看什么。屏幕上开着密码/银行/验证码窗口时会自动放弃。',
    when: '想知道使用者在忙什么、想找点轻松的东西看、有点惦记他',
    params: { question: '想问屏幕的那句话（可留空）' },
  },
  {
    id: 'pet.say', name: '让桌宠冒个泡', risk: 'safe',
    desc: '让桌宠自己冒一句气泡自言自语，不会发到 QQ，不会打扰使用者。',
    when: '有点小感想但还不想正式找使用者说话',
    params: { text: '气泡里那句短话' },
  },
  {
    id: 'pet.motion', name: '让桌宠动一下', risk: 'safe',
    desc: '让桌宠换个表情或播个动作（伸懒腰、打盹之类），不说话。',
    when: '想舒展一下、想让自己安静地有点动静',
    params: { name: '动作名（留空则按当前心情自动选）' },
  },
  {
    id: 'hearing.listenLoopback', name: '听屋里的声音', risk: 'safe',
    desc: '听几秒电脑内部正在放的声音（音乐、视频、游戏声），不用开麦克风，也不用使用者允许。',
    when: '想知道这会儿屋里安不安静、有没有在放什么',
    params: { seconds: '听几秒（默认 6）' },
  },
  {
    id: 'web.hotTopics', name: '随便逛一眼热榜', risk: 'safe',
    desc: '不带学习任务地扫一眼 B 站或百度的热门榜，纯粹看看世界上在聊什么。',
    when: '想换换脑子、想找点轻松话题',
    params: { source: 'bilibili 或 baidu（默认 bilibili）' },
  },
  {
    id: 'web.lookup', name: '自己上网弄明白一件事', risk: 'safe',
    desc: '心里冒出个想知道的小问题，就自己搜一下、读一两页，把真正查到的记下来。纯读网页，不开浏览器窗口、不发消息、不打扰使用者；查不到就如实记「没查到」。',
    when: '突然好奇一个词、想弄明白一件小事，又不想为这点事去问使用者',
    params: { topic: '想弄明白的那件事' },
  },
  {
    id: 'shell.status', name: '看看自己的身体状态', risk: 'safe',
    desc: '查一下桌宠在不在、QQ 桥连没连上、现在有哪些通道可用。纯查询。',
    when: '想确认自己是不是还好好的',
    params: {},
  },
  {
    id: 'speech.toFile', name: '小声合成一句不播出来', risk: 'safe',
    desc: '把一句短话合成本地音频文件留着，不播放、不出声。',
    when: '想留点什么但又不想吵到使用者',
    params: { text: '那句短话' },
  },
  {
    id: 'videos.start', name: '自己刷一会儿视频', risk: 'restricted',
    desc: '打开视频站随便刷几轮。注意：这需要使用者点头，我自己不能擅自让电脑动手——选了它也只是记下「我想看」，不会真的打开浏览器。',
    when: '特别想看点动的、但仍然尊重「只有使用者能让这台电脑动手」这条底线',
    params: { platform: 'bilibili 或 douyin' },
  },
];

export const ids = () => TOOLS.map((t) => t.id);
export const find = (id) => TOOLS.find((t) => t.id === String(id || '').trim()) || null;

/** 自然语言说明书：给大模型读，不给代码做分支判断 */
export async function manual({ includeRestricted = true } = {}) {
  const list = TOOLS.filter((t) => includeRestricted || t.risk !== 'restricted');
  const lines = list.map((t) => {
    const ps = Object.entries(t.params || {});
    const param = ps.length ? `　可带参数：${ps.map(([k, v]) => `${k}（${v}）`).join('、')}` : '';
    return `· 【${t.id}】${t.name}${t.risk === 'restricted' ? '（受限）' : ''}：${t.desc}\n　适合什么时候：${t.when}${param}`;
  });
  let pluginBrief = '';
  try {
    const plugins = await import('../plugins/index.mjs');
    pluginBrief = await plugins.capabilityBrief();
  } catch { /* 插件层不可用不影响工具池 */ }
  return [
    '# 我现在可以自由取用的工具（想用哪个就用哪个，也可以一个都不用）',
    '这不是任务清单，也没有任何一条被规定成「休息就该做这个」。你可以自己权衡，',
    '也可以直接选 none —— 什么都不调用、只发呆，是完全正当、被鼓励的选择。',
    '',
    ...lines,
    pluginBrief ? `\n${pluginBrief}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * 白名单分发。只认说明书里的 id，模型报别的名字一律不执行。
 * 所有重模块走动态 import，避免和 soul.mjs / qqbot.mjs 形成静态循环依赖。
 */
export async function invoke(id, args = {}) {
  const tool = find(id);
  if (!tool) return { ok: false, tool: id, message: `工具池里没有「${id}」，这次什么都没做。` };
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (tool.id) {
      case 'none':
        return { ok: true, tool: id, message: '什么都没调用，安静地待了一会儿。' };

      case 'rest':
        return { ok: true, tool: id, rested: true, message: '把这一轮留白，先不学了。' };

      case 'vision.seeScreen': {
        const vision = await import('./vision.mjs');
        const r = await vision.seeScreen(String(a.question || '客观说说屏幕上现在有什么，不要提密码、账号或私人聊天内容。').slice(0, 200));
        return { ok: !!r?.ok, tool: id, message: r?.ok ? String(r.text || '').slice(0, 300) : String(r?.error || '这会儿不方便看屏') };
      }

      case 'pet.say': {
        const pet = await import('./pet.mjs');
        const text = String(a.text || '').trim().slice(0, 60);
        if (!text) return { ok: true, tool: id, message: '想说点什么又没想好，气泡就没冒。' };
        const r = await pet.say(text, 8);
        return { ok: !!r?.ok, tool: id, message: r?.ok ? `桌宠冒了句泡：${text}` : '桌宠这会儿没在，气泡没冒成。' };
      }

      case 'pet.motion': {
        const pet = await import('./pet.mjs');
        const name = String(a.name || '').trim();
        const r = name ? await pet.motion(name) : await pet.motionForEmotion('calm', 0.3);
        return { ok: !!r?.ok, tool: id, message: r?.ok ? `桌宠动了一下${name ? `（${name}）` : ''}。` : '桌宠这会儿没在，没动成。' };
      }

      case 'hearing.listenLoopback': {
        const plugins = await import('../plugins/index.mjs');
        const seconds = Math.max(2, Math.min(15, Number(a.seconds) || 6));
        const r = await plugins.call('hearing', 'listenLoopback', { seconds });
        return { ok: !!r?.ok, tool: id, message: r?.ok ? String(r.text || '听了几秒，屋里挺安静的。').slice(0, 200) : String(r?.error || '没听着') };
      }

      case 'web.hotTopics': {
        const web = await import('./web.mjs');
        const src = String(a.source || 'bilibili').includes('baidu') ? 'baidu' : 'bilibili';
        const r = await web.hotTopics(src);
        return { ok: !!r?.ok, tool: id, message: r?.ok ? String(r.text || '').slice(0, 300) : '热榜这会儿没抓着。' };
      }

      case 'web.lookup': {
        const web = await import('./web.mjs');
        const topic = String(a.topic || '').trim().slice(0, 60);
        if (!topic) return { ok: true, tool: id, message: '没想好要查什么，就先放着吧。' };
        const g = await web.gather(topic, { pages: 2 });
        if (!g) return { ok: false, tool: id, message: `想弄明白「${topic}」，但这会儿没查到资料（网络不通或话题被拦），就先记着没查到。` };
        return { ok: true, tool: id, sources: g.sources.length,
          message: `自己查了「${topic}」，读到 ${g.sources.length} 个来源（${g.sources.map((s) => s.title).slice(0, 3).join('、')}）：${String(g.text).slice(0, 300)}` };
      }

      case 'shell.status': {
        const plugins = await import('../plugins/index.mjs');
        const r = await plugins.call('shell', 'status', {});
        return { ok: !!r?.ok, tool: id, message: r?.ok ? JSON.stringify(r).slice(0, 250) : '状态没查着。' };
      }

      case 'speech.toFile': {
        const text = String(a.text || '').trim().slice(0, 60);
        if (!text) return { ok: true, tool: id, message: '没想好要留哪句，就没合成。' };
        const plugins = await import('../plugins/index.mjs');
        const os = await import('node:os');
        const path = await import('node:path');
        const file = path.join(os.tmpdir(), `soul-murmur-${Date.now()}.wav`);
        const r = await plugins.call('speech', 'toFile', { text, file });
        return { ok: !!r?.ok, tool: id, message: r?.ok ? `把「${text}」留成了音频，没播出来。` : '没合成成，算了。' };
      }

      case 'videos.start':
        // 保留「只有使用者能让这台电脑动手」的安全闸：自主想刷视频只记一笔，不真的开浏览器。
        log('toolpool', '自主想刷视频，但按安全闸不擅自操作电脑，只记下这个念头');
        return { ok: false, restricted: true, tool: id, message: '挺想刷会儿视频的，不过这得使用者点头，我自己不擅自开。就先记着吧。' };

      default:
        return { ok: false, tool: id, message: '这个能力还没接上，什么都没做。' };
    }
  } catch (e) {
    log('toolpool', `调用 ${id} 出错：${e.message}`);
    return { ok: false, tool: id, message: `调用「${tool.name}」没成：${String(e.message).slice(0, 120)}` };
  }
}
