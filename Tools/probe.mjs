// 环境探测小脚本 —— 给 Tools\setup.ps1 调用，也方便手动看本机适配结果。
// 用法：node Tools\probe.mjs [redetect]
import * as env from '../engine/env.mjs';

const redetect = process.argv[2] === 'redetect';
const p = redetect ? env.redetect() : env.profile();
const a = env.audit();

console.log('  根目录 : ' + p.root);
console.log('  机器   : ' + (p.fingerprint.host || '?') + ' / ' + (p.fingerprint.cpu || '?')
  + ' / ' + (p.fingerprint.memGB || '?') + 'GB / ' + (p.fingerprint.arch || '?'));
console.log('  工具   : node=' + p.tools.node);
console.log('          python=' + p.tools.python);
console.log('          ffmpeg=' + p.tools.ffmpeg);
console.log('          ollama=' + p.tools.ollama);
console.log('  路径   : QQ=' + (p.paths.qq || '（没装）'));
console.log('          桥接=' + (p.paths.bridgeDir || '（没有）'));
console.log('          语音模型=' + p.paths.asrDir + (a.asr ? '（已就绪）' : '（缺模型，听觉不可用）'));
console.log('  感官   : 屏幕 ' + a.screens + ' 块；摄像头 ' + (a.camera || '无'));
console.log('          麦克风 ' + ((a.audio.mics || []).length) + ' 个'
  + ((a.audio.loops || []).length ? `；内录设备 ${a.audio.loops.length} 个` : '；内录走 WASAPI 回环'));
console.log('  显卡   : ' + (a.gpu.join('、') || '未知'));
console.log('  一句话 : ' + env.brief());
if (a.missing.length) {
  console.log('  缺什么 : ' + a.missing.join('；'));
} else {
  console.log('  缺什么 : 无');
}
