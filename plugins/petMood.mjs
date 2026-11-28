// 桌宠情绪同步插件 —— 把 Soul 此刻的情绪同步到 .dsh 桌宠（小女仆）身上。
//
// 她一直有「情绪」，桌宠一直是她的「身体」，但以前这个能力藏在 engine/pet.mjs
// 内部，插件层看不见。现在按插件标准接口包装出来：她（以及使用者经 HTTP）都能调，
// 可用性会进系统提示词，她因此知道自己有身体、会做表情。
//
// 真实实现仍在 engine/pet.mjs（同一套逻辑不写两份），这里只做标准接口 + 情绪读取。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as pet from '../engine/pet.mjs';
import * as chemical from '../engine/chemical.mjs';
import * as gate from '../engine/gate.mjs';
import { soul, log, soulTracked } from '../engine/store.mjs';

const RUNTIME = path.join(process.env.USERPROFILE || os.homedir(), '.dsh', 'dsh-pet', 'standalone-runtime.json');

export const manifest = {
  id: 'petmood',
  name: '桌宠情绪同步',
  sense: 'expression',
  version: '1.0',
  desc: '把此刻的情绪同步到 .dsh 桌宠（小女仆）：心情变表情动作，话变气泡——她的身体跟着心走',
  actions: [
    { name: 'mood', desc: '把当前情绪同步成桌宠的表情动作（不用说话）', params: [] },
    { name: 'sync', desc: '同步情绪 + 让桌宠冒一句话（动作 + 气泡）', params: ['text', 'emotion', 'intensity'] },
    { name: 'say', desc: '让桌宠冒一句气泡', params: ['text', 'seconds'] },
    { name: 'motion', desc: '让桌宠播一个指定动作', params: ['name'] },
    { name: 'table', desc: '列出情绪到动作的映射表', params: [] },
  ],
};

export function isAvailable() {
  try {
    const rt = JSON.parse(fs.readFileSync(RUNTIME, 'utf8'));
    return !!(rt?.token && soulTracked()?.pet?.enabled);
  } catch { return false; }
}

/** 当前情绪 + 强度（唤醒度换算，压到 0.2~1 的区间） */
function currentMood() {
  const st = chemical.snapshot();
  const intensity = Math.min(1, Math.max(0.2, Math.abs(st.pad?.a ?? 0) * 0.7 + (st.stress ?? 0) * 0.4 + 0.2));
  return { emotion: st.emotion, emotionName: st.emotionName, intensity };
}

export async function run(action, args = {}) {
  // 桌宠是她自己的身体，动作本身不算危险；但总闸拉下时她该「僵住」不动
  if (action === 'mood' || action === 'sync' || action === 'say' || action === 'motion') {
    const v = gate.check(`petmood ${action}`, { level: 'read' });
    if (!v.ok) return { ok: false, blocked: true, reason: v.reason };
  }

  if (action === 'table') {
    const m = currentMood();
    const out = {};
    // 分类表在桌宠插件那边（assets/config.jsonc → animations.categories），
    // 这里读回来显示 —— 情绪对应哪个分类、那个分类下有哪些动画，定义都在插件里。
    const cats = await pet.categories();
    for (const emo of ['calm', 'joy', 'sad', 'anger', 'fear']) {
      const cat = pet.categoryFor(emo);
      out[emo] = { category: cat, animations: cats[cat] || [] };
    }
    out.talk = { category: 'talk', animations: cats.talk || [] };
    return { ok: true, current: m, table: out };
  }

  if (action === 'mood') {
    const m = currentMood();
    const r = await pet.sync({ emotion: m.emotion, intensity: m.intensity });
    log('petmood', `情绪同步：${m.emotionName}（${m.emotion}，强度 ${m.intensity.toFixed(2)}）`);
    return { ok: r.ok !== false, mood: m, ...r };
  }

  if (action === 'sync') {
    const m = currentMood();
    const emotion = args.emotion || m.emotion;
    const intensity = args.intensity != null ? Math.min(1, Math.max(0, Number(args.intensity))) : m.intensity;
    const r = await pet.sync({ text: args.text, emotion, intensity });
    return { ok: r.ok !== false, mood: { emotion, intensity }, ...r };
  }

  if (action === 'say') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: '没有要说的文字' };
    return pet.say(text, Number(args.seconds) || undefined);
  }

  if (action === 'motion') {
    const name = String(args.name || '').trim();
    if (!name) return { ok: false, error: '没有指定动作名（可用动作见 table）' };
    return pet.motion(name);
  }

  return { ok: false, error: `未知动作：${action}（可用：mood/sync/say/motion/table）` };
}
