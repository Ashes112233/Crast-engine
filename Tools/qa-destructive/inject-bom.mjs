// QA 破坏性测试 · 测试一：往 soul.json 头部强行注入/剥离 UTF-8 BOM（EF BB BF）
// 用法：node Tools/qa-destructive/inject-bom.mjs inject|strip|check
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const FILE = path.join(ROOT, 'soul.json');
const BOM = Buffer.from([0xEF, 0xBB, 0xBF]);
const mode = String(process.argv[2] || 'check');

const buf = fs.readFileSync(FILE);
const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;

if (mode === 'inject') {
  if (hasBom) {
    console.log('[qa] soul.json 已带 BOM，未重复注入');
  } else {
    fs.writeFileSync(FILE, Buffer.concat([BOM, buf]));
    console.log('[qa] 已强行注入 BOM 字节：EF BB BF（原文件大小 ' + buf.length + ' → ' + (buf.length + 3) + '）');
  }
} else if (mode === 'strip') {
  if (hasBom) {
    fs.writeFileSync(FILE, buf.subarray(3));
    console.log('[qa] 已剥离 BOM');
  } else {
    console.log('[qa] 无 BOM，无需剥离');
  }
}

const now = fs.readFileSync(FILE);
console.log('[qa] 当前 soul.json 前 3 字节 = ' + now.subarray(0, 3).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim());
console.log('[qa] Node JSON.parse 能否吃下这份文本 = ' + (() => {
  try { fs.readFileSync(FILE, 'utf8'); JSON.parse(fs.readFileSync(FILE, 'utf8')); return true; }
  catch (e) { return 'false (' + e.message.slice(0, 60) + ')'; }
})());
