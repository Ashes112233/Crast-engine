// burst 拟人节奏层自检（V4）。
// burst.mjs 是纯函数、零依赖，不碰 SOUL_ROOT / 文件，直接 import 即可。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as burst from '../engine/burst.mjs';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('=== burst 拟人节奏层自检 ===\n');

// ---------- A. 模块自检与契约 ----------
console.log('--- A. 模块自检与契约 ---');
const EXPORTS = ['DEFAULTS', 'normalizeConfig', 'emotionMode', 'splitBeats', 'delaysFor', 'applyThinkBudget', 'plan', 'topicShift'];
check('导出齐全', EXPORTS.every((k) => burst[k] !== undefined));
check('DEFAULTS.enabled=false（默认关）', burst.DEFAULTS.enabled === false);
check('纯函数：无 fs/http/读写导出', !Object.keys(burst).some((k) => /fs|http|read|write|save|load/i.test(k)));
check('DEFAULTS 有硬上限 maxBeats≤5', burst.DEFAULTS.maxBeats <= 5);
check('DEFAULTS 间隔硬夹 1~10 秒', burst.DEFAULTS.minDelaySec >= 1 && burst.DEFAULTS.maxDelaySec <= 10);

// ---------- B. normalizeConfig 参数钳制 ----------
console.log('\n--- B. normalizeConfig 参数钳制 ---');
const cfg1 = burst.normalizeConfig({ maxBeats: 99, minDelaySec: 0, maxDelaySec: 999, enabled: 'true' });
check('enabled 字符串归一化', cfg1.enabled === true);
check('maxBeats 越界钳到 5', cfg1.maxBeats === 5);
check('minDelaySec 越界钳到 1 秒', cfg1.minDelayMs === 1000, `minDelayMs=${cfg1.minDelayMs}`);
check('maxDelaySec 越界钳到 10 秒', cfg1.maxDelayMs === 10000, `maxDelayMs=${cfg1.maxDelayMs}`);
check('缺省值回落 DEFAULTS', burst.normalizeConfig({}).maxBeats === burst.DEFAULTS.maxBeats);
check('幂等：normalized 结果再传不炸', burst.normalizeConfig(cfg1).__normalized === true);

// ---------- C. splitBeats 切句不丢字（核心约束） ----------
console.log('\n--- C. splitBeats 切句不丢字 ---');
const LONG = '第一句很长很长很长很长。第二句也长，也长也长。第三句。第四句收尾。';
const beats = burst.splitBeats(LONG, { config: { beatMaxChars: 12, maxBeats: 3 } });
check('拆出多条', beats.length > 1, `条数=${beats.length}`);
check('切句不丢字（拼接==原文）',
  beats.join('').replace(/\s/g, '') === LONG.replace(/\s/g, ''));
check('不超 maxBeats 上限', beats.length <= 3, `条数=${beats.length}`);
check('太短不拆', burst.splitBeats('你好', { config: { minChars: 10 } }).length === 1);
check('空文本返回空', burst.splitBeats('   ', { config: {} }).length === 0);

// ---------- D. emotionMode 情绪→长短句 ----------
console.log('\n--- D. emotionMode 情绪→模式 ---');
check('悲伤 → long', burst.emotionMode({ emotion: 'sad' }) === 'long');
check('低愉悦 → long', burst.emotionMode({ valence: -0.5, arousal: 0 }) === 'long');
check('喜悦 → burst', burst.emotionMode({ emotion: 'joy', arousal: 0.4 }) === 'burst');
check('高唤醒 → burst', burst.emotionMode({ arousal: 0.5, valence: 0 }) === 'burst');
check('愤怒 → burst', burst.emotionMode({ emotion: 'anger' }) === 'burst');
check('平静 → auto', burst.emotionMode({ emotion: 'neutral', arousal: 0, valence: 0, sentenceLen: '中' }) === 'auto');

// ---------- E. delaysFor 秒级间隔 ----------
console.log('\n--- E. delaysFor 秒级间隔 ---');
const parts3 = ['第一条', '第二条', '第三条'];
const delays = burst.delaysFor(parts3, { expression: { arousal: 0 }, config: {} });
check('第一条立即发（delay=0）', delays[0] === 0);
check('后续条有间隔', delays[1] > 0 && delays[2] > 0, `d1=${delays[1]} d2=${delays[2]}`);
check('间隔在 1~10 秒内', delays.every((d) => d === 0 || (d >= 1000 && d <= 10000)));
const dExcite = burst.delaysFor(parts3, { expression: { arousal: 0.8 }, config: {} });
check('兴奋时更急（间隔更短）', dExcite[1] <= delays[1], `平=${delays[1]} 兴奋=${dExcite[1]}`);

// ---------- F. applyThinkBudget 思考抵扣 ----------
console.log('\n--- F. applyThinkBudget 思考抵扣 ---');
const paced0 = burst.applyThinkBudget([{ text: 'a', delayMs: 0 }, { text: 'b', delayMs: 3000 }], 0, { config: {} });
check('无思考（thinkMs=0）不改', paced0.parts[1].delayMs === 3000);
const paced = burst.applyThinkBudget([{ text: 'a', delayMs: 0 }, { text: 'b', delayMs: 3000 }], 1000, { config: { thinkBudget: true } });
check('思考抵扣间隔', paced.parts[1].delayMs === 2000, `after=${paced.parts[1].delayMs}`);
const hard = burst.applyThinkBudget([{ text: 'a', delayMs: 0 }, { text: 'b', delayMs: 3000 }], 10000, { config: { thinkBudget: true, thinkSkipSec: 5 } });
check('超过阈值整条不等', hard.dropped === true && hard.parts[1].delayMs <= 150, `dropped=${hard.dropped} gap=${hard.parts[1].delayMs}`);

// ---------- G. plan 执行计划 ----------
console.log('\n--- G. plan 执行计划 ---');
const off = burst.plan('今天天气不错，出去走走吧。', { enabled: false });
check('enabled=false → off 整段', off.mode === 'off' && off.parts.length === 1);
const longPlan = burst.plan('今天有点难过，不想说话。', { expression: { emotion: 'sad', valence: -0.6 }, config: { enabled: true } });
check('低沉 → long 整段', longPlan.mode === 'long' && longPlan.parts.length === 1);
const burstPlan = burst.plan('太开心啦！今天遇到好多好事！我们一起庆祝吧！', { expression: { emotion: 'joy', arousal: 0.6 }, config: { enabled: true } });
check('兴奋 → burst 拆条', burstPlan.mode === 'burst' && burstPlan.parts.length > 1, `条数=${burstPlan.parts.length}`);

// ---------- H. topicShift 话题切换（方法4 指代感知） ----------
console.log('\n--- H. topicShift 话题切换 ---');
check('指代追问「那明天呢」→ 接续(不换话题)', burst.topicShift('今天天气不错', '那明天呢') === false);
check('指代追问「这个呢」→ 接续', burst.topicShift('我喜欢猫', '这个呢') === false);
check('继续词「然后呢」→ 接续', burst.topicShift('我先去吃饭', '然后呢') === false);
check('换话题「你吃饭了吗」→ 退出', burst.topicShift('今天天气不错', '你吃饭了吗') === true);
check('同话题接续 → 不换', burst.topicShift('今天天气不错，很暖和', '确实挺暖和的') === false);

// ---------- I. 表述边界（读模板配置，而不是查空字符串） ----------
console.log('\n--- I. 表述边界 ---');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const example = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'soul.example.json'), 'utf8'));
const burstDoc = String(example?.output?.burst?._doc || '');
check('模板存在 output.burst._doc', burstDoc.length > 0);
check('_doc 定位为「拟人节奏层」', /拟人节奏层/.test(burstDoc));
check('_doc 声明不影响生成内容', /不影响生成内容/.test(burstDoc));
check('_doc 不宣称提高准确性', !/提高.*准确|准确.*提高|事实.*正确/.test(burstDoc));
check('_doc 不宣称主观意识', !/主观意识|拥有感受/.test(burstDoc));
check('模板默认 enabled=false', example?.output?.burst?.enabled === false);

// ---------- 汇总 ----------
console.log(`\n=== burst 自检结果：通过 ${pass}，失败 ${fail} ===`);
if (fail > 0) process.exit(1);
