// 换电脑后修路径 —— 把配置里写死的旧根目录改成当前这台机器的（2026-10-29）
//
// 为什么需要这个：
//   · `Gate/safety.json` 的路径白名单里写着**绝对路径**（`<旧项目根>\Soul`）——
//     拷到别的电脑上，那条就指不到新位置了 → 她的文件操作全被拦。
//   · `Device/profile.json` 是自动探测的（删掉重跑就会重生成），顺手一起改。
//   · `soul.json` 里那处是**说明文字**，也一起改（免得文档跟现实对不上）。
//
// ⚠️ 做法要点：**按 JSON 结构改值，不做字符串替换**。
//    之前用字符串替换，把 JSON 里转义的 `<旧项目根>\\Soul` 换成了未转义的
//    `<旧项目根>\Soul` → 三个配置文件全变成非法 JSON。现在解析→改值→重新序列化。
//
// 用法：
//   node Tools/fix-paths.mjs            # 预览：只说要改什么
//   node Tools/fix-paths.mjs --apply    # 真改
//
// 只改**路径值**，白名单条目、开关一个都不碰。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APPLY = process.argv.includes('--apply');

// 要检查的配置文件（相对 ROOT）
const TARGETS = [
  'Gate/safety.json',
  'Device/profile.json',
  'soul.json',
  'Logic/belief.json',
  'Progress/progress.json',
];

// 「像 Soul 根目录」的路径特征：盘符开头 + 末段是 Soul / Soul-Lab
const ROOTLIKE = /^[A-Za-z]:[\\/][^\\/]*(?:[\\/][^\\/]*)*[\\/](?:Soul|Soul-Lab)$/i;

/** 递归找出所有「像旧根目录」的字符串值 */
function findOldPaths(node, trail = [], out = []) {
  if (typeof node === 'string') {
    if (ROOTLIKE.test(node) && node.toLowerCase() !== ROOT.toLowerCase()) {
      out.push({ trail: trail.join('.'), value: node });
    }
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => findOldPaths(v, [...trail, i], out));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) findOldPaths(v, [...trail, k], out);
  }
  return out;
}

/** 按路径写回值（trail 里的数组下标是数字，键是字符串） */
function setPath(obj, trail, value) {
  let cur = obj;
  for (let i = 0; i < trail.length - 1; i++) {
    const k = trail[i];
    cur = cur[k];
    if (cur === undefined || cur === null) return false;
  }
  const last = trail[trail.length - 1];
  if (cur[last] === undefined) return false;
  cur[last] = value;
  return true;
}

console.log(`当前根目录：${ROOT}`);
console.log(APPLY ? '模式：真改\n' : '模式：预览（加 --apply 才真改）\n');

let totalHits = 0;
let changed = 0;

for (const rel of TARGETS) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) { console.log(`  — ${rel}（不存在，跳过）`); continue; }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (e) {
    console.log(`  !! ${rel} 解析失败（跳过）：${e.message}`);
    continue;
  }
  const hits = findOldPaths(data);
  if (!hits.length) { console.log(`  ✓ ${rel}：没有写死的旧路径`); continue; }
  totalHits += hits.length;
  console.log(`  ⚠ ${rel}：发现 ${hits.length} 处旧路径`);
  for (const h of hits) console.log(`      ${h.trail} = ${h.value}`);
  if (!APPLY) continue;
  for (const h of hits) setPath(data, h.trail, ROOT);
  try {
    fs.writeFileSync(full, JSON.stringify(data, null, 2) + '\n', 'utf8');
    // 回读验一次：不能写坏了
    JSON.parse(fs.readFileSync(full, 'utf8'));
    changed++;
    console.log(`      → 已改成 ${ROOT}`);
  } catch (e) {
    console.log(`      !! 写回失败：${e.message}`);
  }
}

// 另外确保 ROOT 在路径白名单里（换机器后最常见的「她什么都读写不了」）
const SF = path.join(ROOT, 'Gate', 'safety.json');
if (fs.existsSync(SF)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(SF, 'utf8'));
    const allow = (cfg.paths?.allow || []).map((x) => String(x).replace(/\//g, '\\'));
    if (!allow.some((x) => x.toLowerCase() === ROOT.toLowerCase())) {
      console.log(`\n  ⚠ 路径白名单里没有当前根目录（换电脑后最常见的症状：她什么都读写不了）`);
      if (APPLY) {
        cfg.paths = cfg.paths || {};
        cfg.paths.allow = [ROOT, ...allow];
        fs.writeFileSync(SF, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
        JSON.parse(fs.readFileSync(SF, 'utf8'));
        changed++;
        console.log(`      → 已把 ${ROOT} 加进白名单`);
      }
    }
  } catch (e) {
    console.log(`  !! ${SF} 解析失败：${e.message}`);
  }
}

console.log(`\n共发现 ${totalHits} 处旧路径，${APPLY ? `改了 ${changed} 个文件` : '未改动（加 --apply 才真改）'}`);
if (!APPLY && totalHits) {
  console.log('确认无误就跑：node Tools/fix-paths.mjs --apply');
}
