import { soulTracked } from '../engine/store.mjs';
// 视觉插件 —— 她「看得见」。
// 复用 engine/vision.mjs（本地多模态模型 qwen3-vl，Ollama 本机推理，不联网不上云）。
// 这里只负责把它包装成标准插件接口，真正的实现还在 engine 里，避免两份代码各写一套。
//
// 2026-11-08：视觉不再只有「抓一帧」，还补了**屏幕内录**（连续录一段桌面画面）。
// 采集口统一登记在 engine/senses.mjs：
//   screen / image / video —— 设备内部或文件，免授权
//   camera                 —— 现实里的人和物，私密采集，必须使用者点头
// action 上的 `source` 指向登记表里的来源，许可由 plugins/index.mjs 统一执行，
// 插件本身不必（也不该）自己散着写一遍安全门。
import * as vision from '../engine/vision.mjs';
import * as recorder from '../engine/recorder.mjs';
import * as gate from '../engine/gate.mjs';
import * as env from '../engine/env.mjs';

export const manifest = {
  id: 'vision',
  name: '视觉',
  sense: 'sight',
  version: '1.2',
  desc: '看图片、看屏幕、看视频，也录一段屏幕（内录）；或用摄像头看/录现实里有什么（都走本机，不联网）',
  actions: [
    { name: 'see', source: 'image', desc: '看一张图片（file 路径 / base64 / url 三选一），可带 question', params: ['file', 'base64', 'url', 'question'] },
    { name: 'seeScreen', source: 'screen', desc: '截屏并描述使用者正在用什么应用、在做什么', params: ['question'] },
    { name: 'seeVideo', source: 'video', desc: '看一段视频文件：抽帧看画面 + 抽音轨转文字（本机完成）', params: ['file', 'question', 'frames'] },
    { name: 'seeCamera', source: 'camera', desc: '现实视觉：用摄像头看一眼（需使用者允许）', params: ['question', 'device'] },
    { name: 'cameras', source: 'camera', desc: '列出可用的摄像头', params: [] },
    { name: 'recordScreen', source: 'screen', desc: '屏幕内录：录一段桌面画面（可带系统声音），返回视频文件路径；免授权', params: ['seconds', 'fps', 'withAudio', 'out', 'question'] },
    { name: 'recordCamera', source: 'camera', desc: '摄像头内录：录一段现实画面（需使用者允许）', params: ['seconds', 'fps', 'device', 'out'] },
    { name: 'seeRecording', source: 'video', desc: '看刚录下来的那段视频：抽帧 + 抽音轨转文字', params: ['file', 'question', 'frames'] },
  ],
};

export async function isAvailable() {
  // 视觉依赖 Ollama 上的多模态模型。模型扫描是启动时后台跑的，早期可能还没结果，
  // 所以这里两路判断：扫描结果里有 → 可用；没有 → 退回看配置里指定了视觉模型没。
  // 真正的失败（模型没拉、Ollama 没起）会在调用时以 error 返回，不影响插件注册。
  try {
    // 注意：models.mjs 是命名空间导出（select / isReasoner …），没有叫 models 的成员，
    // 早先写成 const { models } = await import('./models.mjs') 拿到的是 undefined，
    // 一调用就抛错，被下面的 catch 吞掉，视觉就永远显示「不可用」。
    const models = await import('../engine/models.mjs');
    const m = models.select('vision');
    if (m && m.model) return true;
    const { soul } = await import('../engine/store.mjs');
    return !!(soulTracked().llm?.visionModel || soulTracked().llm?.vision);
  } catch {
    return false;
  }
}

export async function run(action, args = {}) {
  if (action === 'cameras') {
    const { cameras } = await import('../engine/capture.mjs');
    return cameras();
  }

  // ---------- 内录（连续采集，不只是抓一帧） ----------
  // 走统一派发：权限、来源声明、录制上限都在 recorder/senses 里，插件不重复实现。
  if (action === 'recordScreen' || action === 'recordCamera') {
    const sourceId = action === 'recordScreen' ? 'screen' : 'camera';
    const r = await recorder.record(sourceId, args);
    // 录完顺手「看懂」这段视频：抽帧看画面 + 抽音轨转文字，都在本机完成。
    if (r.ok && args.question !== false) {
      try {
        const seen = await vision.seeVideo(r.file, {
          question: args.question || '这是刚录下来的一段画面，按时间顺序客观描述里面在做什么、有没有文字。150 字以内。',
          frames: args.frames,
        });
        if (seen.ok) r.text = seen.text;
        else r.seeError = seen.error;
      } catch (e) { r.seeError = String(e.message).slice(0, 200); }
    }
    return r;
  }
  if (action === 'seeRecording') {
    if (!args.file) return { ok: false, error: '没有给录像路径（file）' };
    return vision.seeVideo(args.file, { question: args.question, frames: args.frames });
  }

  if (action === 'seeCamera') {
    // 摄像头照的是现实里的人和物 —— 私密采集，使用者在 Gate/permits.json 里点头才动。
    // 插件统一入口已经查过一次，这里再留一道是给「绕过 plugins.call 直接 import 本模块」的人。
    const v = gate.check('seeCamera', { level: 'private', dry: true });
    if (!v.ok) return { ok: false, blocked: true, need: v.need, reason: v.reason };
    if (!env.camera()) {
      const { cameras } = await import('../engine/capture.mjs');
      const c = await cameras();
      if (!c.cameras?.length) return { ok: false, error: '这台机器没有检测到摄像头，现实视觉暂时用不了' };
    }
    return vision.seeCamera(args.question, args.device);
  }

  // 截屏属于「看使用者的屏幕」，先过一道门：总闸拉下时不允许
  const v = gate.check(action === 'seeScreen' ? 'screenshot seeScreen' : 'vision see', { level: 'read', dry: true });
  if (!v.ok) return { ok: false, blocked: true, reason: v.reason };

  if (action === 'see') return vision.see(args);
  if (action === 'seeScreen') return vision.seeScreen(args.question);
  if (action === 'seeVideo') {
    if (!args.file) return { ok: false, error: '没有给视频路径（file）' };
    return vision.seeVideo(args.file, { question: args.question, frames: args.frames });
  }
  return { ok: false, error: `未知动作：${action}` };
}
