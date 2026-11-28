// 听觉插件 —— 她「听得见」。
// 复用 engine/audio.mjs（faster-whisper / CTranslate2 int8，模型在 Models\asr），
// 全程本机推理：不联网、不调云端 API、不消耗 token。
//
// 2026-11-08：听觉不再只有「听一句」，还补了**声音内录**（连续录一段系统内部在放的声音）。
// 采集口统一登记在 engine/senses.mjs：
//   loopback / file —— 设备内部或文件，免授权
//   microphone      —— 房间里使用者说话，私密采集，必须使用者点头
// action 上的 `source` 指向登记表里的来源，许可由 plugins/index.mjs 统一执行。
import * as audio from '../engine/audio.mjs';
import * as recorder from '../engine/recorder.mjs';
import * as gate from '../engine/gate.mjs';

export const manifest = {
  id: 'hearing',
  name: '听觉',
  sense: 'hearing',
  version: '1.3',
  desc: '听音频文件、听/录电脑内部在放的声音，或经使用者允许后用麦克风听/录他说话（本机语音识别与录制）。识别用的语言/模型/麦克风在 soul.json → listening 段单独设置，跟她说话的声音(speech 段)互不相干',
  actions: [
    { name: 'transcribe', source: 'file', desc: '识别一个音频文件（wav/mp3/m4a/silk 等）', params: ['file', 'lang'] },
    { name: 'listenLoopback', source: 'loopback', desc: '听电脑内部正在放的声音（音乐/视频/游戏声），不用使用者允许', params: ['seconds', 'lang'] },
    { name: 'recordLoopback', source: 'loopback', desc: '声音内录：把电脑内部正在放的声音录成 wav 存下来；免授权', params: ['seconds', 'out', 'device'] },
    { name: 'listen', source: 'microphone', desc: '用麦克风听几秒（需使用者允许；秒数/语言/设备默认按 listening 配置，可临时指定）', params: ['seconds', 'lang', 'device'] },
    { name: 'recordMicrophone', source: 'microphone', desc: '麦克风内录：录一段房间里的声音存成 wav（需使用者允许）', params: ['seconds', 'out', 'device'] },
    { name: 'devices', source: 'loopback', desc: '列出可用的录音设备（麦克风 / 内录分开）', params: [] },
  ],
};

export function isAvailable() {
  return audio.isAvailable();
}

export async function run(action, args = {}) {
  // 语言/时长/设备一律不在这里写死 —— 交给 engine/listening.mjs 按 soul.json 的 listening 段定。
  // 使用者临时指定（args.lang / args.seconds / args.device）才覆盖配置。
  if (action === 'transcribe') return audio.transcribeFile(args.file, { lang: args.lang });

  if (action === 'devices') return audio.devices();

  // ---------- 内录（连续采集，不只是听一句） ----------
  if (action === 'recordLoopback' || action === 'recordMicrophone') {
    const sourceId = action === 'recordLoopback' ? 'loopback' : 'microphone';
    const r = await recorder.record(sourceId, args);
    // 录下来之后顺便转文字：她就知道这段声音里说了什么，而不只是拿到一个文件
    if (r.ok && args.transcribe !== false) {
      try {
        const t = await audio.transcribeFile(r.file, { lang: args.lang });
        if (t.ok) r.text = t.text;
        else r.asrError = t.error;
      } catch (e) { r.asrError = String(e.message).slice(0, 200); }
    }
    return r;
  }

  // 听电脑内部的声音：采的是系统播出去的音频，不涉及使用者在房间里说什么，直接听
  if (action === 'listenLoopback') {
    return audio.listenLoopback(Number(args.seconds) || undefined, { lang: args.lang });
  }

  if (action === 'listen') {
    // 开麦克风 = 采集使用者身边的声音，必须使用者点头（Gate/permits.json 里的 microphone）。
    // 插件统一入口已查过一次，这里只做 dry 复查：防「绕过 plugins.call 直接 import」。
    const v = gate.check('microphone listen', { level: 'private', dry: true });
    if (!v.ok) return { ok: false, blocked: true, need: v.need, reason: v.reason };
    // 她自己正在念出声的时候不收音：麦克风会把扬声器里她自己的声音录进来，
    // 结果「听使用者说话」听到的是她刚念的内容（跟内录同一个毛病，只是路径不同）。
    const vm = await import('../engine/voicemode.mjs');
    if (vm.isSpeaking()) {
      const wait = Number(args.waitIfSpeaking ?? 8000);
      const t0 = Date.now();
      while (vm.isSpeaking() && Date.now() - t0 < wait) await new Promise((r) => setTimeout(r, 300));
      if (vm.isSpeaking()) {
        return { ok: false, error: '她还在说话，等她说完再听（免得把自己的声音听成使用者的）' };
      }
    }
    return audio.listen(Number(args.seconds) || undefined, { lang: args.lang, device: args.device });
  }

  return { ok: false, error: `未知动作：${action}` };
}
