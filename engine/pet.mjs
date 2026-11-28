// Pet —— 桌宠同步层：把 Soul 的情绪与话语同步到桌面桌宠身上。
// 情绪 → 动作（anim）；话语 → 气泡（broadcast）。QQ 里说的话也会同步冒出来。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { soul, log, soulTracked } from './store.mjs';
import * as persona from './persona.mjs';
import { splitForSend, PET_BUBBLE_MAX, stripEmotionTags } from './msg.mjs';
import { isOn as voiceModeOn, singleMessage } from './voicemode.mjs';
import * as utterance from './utterance.mjs';

const TIMEOUT = 8000;

// 静默作用域：开机行为评测（/chat 带 eval:true）要拿真实回复做质量检查，
// 但那是测试输入，不该把回复真的冒到桌宠气泡、也不该进发言台账——
// 否则每次开机使用者都会看到「在吗 / 夸我一句 / 今天好累啊 / 晚安」的回复凭空冒出来，
// 像一段莫名其妙的过去对话。用 AsyncLocalStorage 按请求隔离，并发也不会串。
const silentScope = new AsyncLocalStorage();
/** 在 fn 的整个异步上下文里静默桌宠的对外副作用（返回值照常给调用方）。 */
export function runSilent(fn) { return silentScope.run(true, fn); }
/** 当前请求是不是「只算不播」 */
const isSilent = () => silentScope.getStore() === true;

// 桌宠就是 dsh Q版 桌宠（DeepSeek Harness 插件）：情绪/话语都同步到它。
// （Live2D 形象已停用：按需求回退到 dsh Q版 桌宠，相关分支已移除。）
const RUNTIME = path.join(process.env.USERPROFILE || os.homedir(), '.dsh', 'dsh-pet', 'standalone-runtime.json');

function cfg() {
  const s = soulTracked();
  let token = s.pet?.token || '';
  let base = s.pet?.baseUrl || 'http://127.0.0.1:3080';
  // token 可能变（standalone 重启后换新），每次都从运行时文件重新读一遍
  try {
    const rt = JSON.parse(fs.readFileSync(RUNTIME, 'utf8'));
    if (rt?.token) {
      token = rt.token;
      base = `http://127.0.0.1:${rt.port || 3080}`;
    }
  } catch { /* 用配置里的 */ }
  return { base, token, petId: s.pet?.petId || 'main', surface: s.pet?.surface || 'any' };
}

async function post(endpoint, body) {
  if (isSilent()) return { ok: false, skipped: true };
  const c = cfg();
  if (!c.token) return { ok: false, error: 'no-token' };
  // 桌宠 0.3.x 的宠物端点（/anim、/broadcast、/bubble/clear）要求两个**查询串**参数：
  //   ?pet=<id>      要指定操作哪只桌宠（放 body 里不算）
  //   ?surface=<s>   web / desktop / both / any，要和那只宠物的 display 对得上
  // 之前只把 pet 放在 body 里 → 一律被判 pet-required；而且失败也是 HTTP 200 + ok:false，
  // 只看状态码就当成功了 —— 于是气泡和动作**一直没生效**，还查不出报错。
  // surface 默认 any：对 web / desktop / both 三种 display 都成立，最省心。
  const url = endpoint.includes('/dsh-pet-7340/')
    ? `${c.base}${endpoint}${endpoint.includes('?') ? '&' : '?'}`
      + `pet=${encodeURIComponent(c.petId)}&surface=${encodeURIComponent(c.surface)}`
    : `${c.base}${endpoint}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    // 桌宠 standalone 用请求头鉴权（X-DSH-Pet-Token），且 Host 必须是 127.0.0.1:<port>
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-pet-token': c.token },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const txt = await res.text().catch(() => '');
    // 桌宠的失败是 **HTTP 200 + body.ok:false**，不看 body 就等于把失败当成功。
    let ok = res.ok;
    let error = '';
    let parsed = null;
    try {
      const j = JSON.parse(txt);
      parsed = j && typeof j === 'object' ? j : null;
      if (parsed && typeof parsed.ok === 'boolean') {
        ok = parsed.ok;
        if (!parsed.ok) error = parsed.message || parsed.reason || '桌宠拒绝了这次请求';
      }
    } catch { /* 不是 JSON，按状态码算 */ }
    // 把 body 一并带出去：插件会回「实际播了哪一段」（name 字段），用得上
    return { ok, status: res.status, error: error || (res.ok ? '' : txt.slice(0, 120)), ...(parsed || {}) };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(t);
  }
}

/**
 * A6：说话时"嘴在动" —— **分类表在桌宠插件那边**（2026-10-29 整件事移到插件里做）。
 *
 * 先把结论说清楚，免得后来的人再去挖一遍：
 * **桌宠没有独立的表情/口型 API**。dsh-pet 的 standalone 只暴露
 * /anim（点播一段动画）、/broadcast（气泡 + 动画联动开关）、/bubble/clear、/config、/state
 * 这几个路由 —— 没有表情帧、没有口型参数、没有骨骼。
 * 所谓"表情"就是那 106 段 webm 动画本身（人物是 Q 版立绘，表情=动作=一整段动画）。
 * 所以"表情+动作"双通道这条做不出来。
 *
 * 那就退一步：**把动画分成几类**（talk / work / rest / calm / joy / sad / anger / fear），
 * 分类表写在插件的 `assets/config.jsonc → animations.categories` 里（weight=0，
 * 不进随机链、只在被点名时播）。
 * Soul 这边**只报一个分类名，不堆动画名** —— 动画叫什么、怎么分，是插件自己的事；
 * 插件还会把"实际挑中了哪一段"回给你（`name` 字段）。
 */

/** 情绪 → 分类（分类名是插件那边定的） */
const EMOTION_CATEGORY = { calm: 'calm', joy: 'joy', sad: 'sad', anger: 'anger', fear: 'fear' };

export function categoryFor(emotion) { return EMOTION_CATEGORY[emotion] || 'calm'; }

/**
 * 插件那边实际有的动画名（从 /config 读，缓存起来）。
 *
 * 为什么要有这个：人设里钉的 `petMotions` 用的是**人话名**（「开心跃动」「安静待机」），
 * 而素材里的真名是「点击回应-开心跃动」「待机呼吸休闲」—— 对不上，
 * 插件会判 unknown-animation，动作就一直播不出来（人设的情绪动作其实从来没生效过）。
 * 现在拿插件的清单校验一遍：对不上就退回分类（分类表在插件那边，总是对的）。
 */
let animNames = null;
let animNamesAt = 0;
const ANIM_NAMES_TTL = 10 * 60 * 1000;

export async function loadAnimationNames(force = false) {
  if (!force && animNames && Date.now() - animNamesAt < ANIM_NAMES_TTL) return animNames;
  const c = cfg();
  const names = new Set();
  try {
    const res = await fetch(`${c.base}/dsh-pet-7340/config`, {
      headers: { 'x-dsh-pet-token': c.token },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (res.ok) {
      const j = await res.json().catch(() => ({}));
      const entries = j && typeof j === 'object' ? j : {};
      for (const key of Object.keys(entries)) {
        const anims = entries[key]?.animations;
        if (!anims || typeof anims !== 'object') continue;
        for (const pool of ['idle', 'turn', 'drag', 'clicks']) {
          for (const n of anims[pool] || []) if (typeof n === 'string') names.add(n);
        }
        for (const c2 of anims.categories || []) for (const n of c2?.actions || []) if (typeof n === 'string') names.add(n);
        for (const ev of Object.values(anims.events || {})) {
          for (const slot of ev || []) {
            if (typeof slot === 'string') names.add(slot);
            else for (const n of slot || []) if (typeof n === 'string') names.add(n);
          }
        }
      }
    }
  } catch { /* 读不到就先不校验 */ }
  if (names.size) { animNames = names; animNamesAt = Date.now(); }
  return animNames;
}

/** 这个动画名插件那边有没有 */
function animExists(name) {
  if (!animNames) return false;               // 清单还没拿到 → 不冒险点播
  return animNames.has(name);
}

/** 让桌宠自己挑一段播（给分类名）。插件会避开同分类上一次播的那段。 */
export async function motionCategory(category) {
  if (!category) return { ok: false };
  const r = await post('/dsh-pet-7340/anim', { category });
  if (!r.ok) log('pet', `分类 ${category} 播不了：${r.error || r.status}`);
  return r;
}

/**
 * 桌宠插件那边的分类表（分类名 → 该类下的动画）。
 * 表在插件的配置文件里，这里只是读回来给你看 —— 分类的定义不在 Soul 这边。
 */
export async function categories() {
  const c = cfg();
  if (!c.token) return {};
  try {
    const res = await fetch(`${c.base}/dsh-pet-7340/config`, {
      headers: { 'x-dsh-pet-token': c.token },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!res.ok) return {};
    const j = await res.json().catch(() => ({}));
    // /config 是按「条目」分的（{ main: {...} }），分类表在条目的 animations.categories 里
    const entries = j && typeof j === 'object' ? j : {};
    const out = {};
    for (const key of Object.keys(entries)) {
      const cats = entries[key]?.animations?.categories;
      if (!Array.isArray(cats)) continue;
      for (const it of cats) {
        if (it && typeof it === 'object' && Array.isArray(it.actions)) out[String(it.id)] = it.actions;
      }
      if (Object.keys(out).length) break;
    }
    return out;
  } catch {
    return {};
  }
}

/** 让桌宠播一个动作（点播具体那一段） */
export async function motion(name) {
  if (!name) return { ok: false };
  const r = await post('/dsh-pet-7340/anim', { name });
  if (!r.ok) log('pet', `动作失败 ${name}：${r.error || r.status}`);
  return r;
}

/**
 * 让桌宠说话（气泡）。
 * 气泡一次显示不了太多字（PET_BUBBLE_MAX），所以长话拆成一串气泡顺序播出去，
 * 而不是像以前那样直接砍到 200 字、后半截静悄悄丢掉。
 */
export async function say(text, seconds = 12, source = 'pet') {
  if (!text) return { ok: false };
  if (isSilent()) return { ok: false, skipped: true };  // 连发言台账都别写
  const s = soulTracked();
  // 语音模式：语音念的是一整段，气泡也只冒一条（2026-10-31 任务七：强制关闭多气泡）。
  // 气泡显示空间有限，只取第一段（≤PET_BUBBLE_MAX），剩下的不拆、不刷屏 —— 与使用者确认过。
  // 段内情绪标签永远不进气泡。
  const clean = stripEmotionTags(String(text));
  if (!clean) return { ok: false };
  const voiceSingle = voiceModeOn() && singleMessage();
  const parts = voiceSingle
    ? [splitForSend(clean, PET_BUBBLE_MAX)[0] || clean.slice(0, PET_BUBBLE_MAX)]
    : splitForSend(clean, PET_BUBBLE_MAX);
  if (!parts.length) return { ok: false };
  let last = null;
  // 说话动作：整段话只点一次（不是每条气泡都点，否则动作被反复打断，反而像抽搐）
  // 播的是「talk」分类 —— 具体哪一段由桌宠插件自己挑（分类表在插件那边）。
  if (s.output?.petTalkAnim !== false && s.output?.petMotionEnabled !== false) {
    try { await motionCategory('talk'); } catch { /* 播不了就算了，气泡照旧 */ }
  }
  for (let i = 0; i < parts.length; i++) {
    // 桌宠气泡：直接走 dsh Q版 桌宠（Live2D 形象已停用）。
    if (!last || !last.ok) {
      last = await post('/dsh-pet-7340/broadcast', {
        pet: cfg().petId,
        text: parts[i],
        duration: (s.output?.petBubbleSeconds ?? seconds) * 1000,
        anim: s.output?.petMotionEnabled !== false,
      });
      if (!last.ok) log('pet', `气泡失败：${last.error || last.status}`);
      // 2026-11-07：气泡也是「我说出口的话」，进统一台账。
      // 巡航陪伴模式用独立 LLM 生成气泡，以前对话人格完全查不到，使用者问起只能否认。
      // 成功也记（旧代码只有失败才 log），source 由上游透传以便判定归属。
      try {
        utterance.record({
          text: parts[i], source, channel: 'pet',
          target: String(cfg().petId || ''), ok: last.ok !== false,
        });
      } catch { /* 台账是旁路，绝不能拖垮气泡 */ }
      if (last.ok) log('pet', `气泡 [${source}]：${String(parts[i]).slice(0, 40)}`);
    }
    // 后一条等前一条差不多播完再上，不然一串气泡会互相盖掉
    if (parts.length > 1 && i < parts.length - 1) {
      await new Promise((r) => setTimeout(r, (Number(s.output?.petBubbleSeconds) || seconds) * 1000 * 0.8));
    }
  }
  return last || { ok: false };
}

/**
 * 情绪 → 动作。
 * 人格若钉了具体动画（`Persona/*.json → petMotions`），仍然点播那一段；
 * 没钉就走分类，让插件自己挑（分类表在插件那边）。
 */
export function motionTable(emotion) {
  const custom = persona.motionFor(emotion);
  if (Array.isArray(custom) && custom.length) return custom;
  return [categoryFor(emotion)];
}

// 表情差分：同一情绪不再固定播同一个动作——
// 人格钉了具体动画时，在候选表里随机挑并避开上一次播过的。
// 没钉（走分类）时由插件负责差分。
let lastMotionByEmotion = {};

export function motionForEmotion(emotion, intensity = 0.5) {
  const custom = persona.motionFor(emotion);
  // 人设钉的动作名要先对得上插件的素材清单；对不上就用分类（插件自己挑）。
  const usable = Array.isArray(custom) && custom.length
    ? custom.filter((m) => animExists(m))
    : [];
  if (!usable.length) return categoryFor(emotion);
  if (usable.length === 1) return usable[0];
  const last = lastMotionByEmotion[emotion];
  const fresh = usable.filter((m) => m !== last);
  const pool = fresh.length ? fresh : usable;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  lastMotionByEmotion[emotion] = pick;
  return pick;
}

/** 同步：说话 + 播动作（情绪决定动作） */
export async function sync({ text, emotion, intensity, source = 'reply' }) {
  if (isSilent()) return { ok: false, skipped: true };
  const s = soulTracked();
  if (!s.pet?.enabled) return { ok: false, skipped: true };

  // 桌宠（dsh Q版）情绪/话语同步（Live2D 形象已停用，这里只走 dsh 桌宠）。
  const results = {};
  if (s.output?.petMotionEnabled !== false && emotion) {
    const m = motionForEmotion(emotion, intensity ?? 0.5);
    // 分类名走分类接口，具体动画名走点播接口
    results.motion = EMOTION_CATEGORY[m] ? await motionCategory(m) : await motion(m);
    results.motionName = results.motion?.name || m;   // 插件回传它实际播了哪一段
  }
  if (s.output?.petBubbleEnabled !== false && text) {
    results.say = await say(text, 12, source);
  }
  return { ok: true, ...results };
}

export async function clearBubble() {
  return post('/dsh-pet-7340/bubble/clear', { pet: cfg().petId });
}
