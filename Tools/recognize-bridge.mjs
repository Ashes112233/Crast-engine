// ============================================================
// 外部识别软件 ↔ Soul 对话桥
//
// 用法：
//   1) 把下面 RECOG_CMD 改成你的识别软件启动命令
//   2) 把 RECOG_ARGS 改成参数（没有就留空 []）
//   3) node Tools\recognize-bridge.mjs
//
// 它会：启动识别软件 → 每读到一行文字就发给 Soul → 把她的回复打印到这里
// 她的回复同时也会发到你的 QQ（因为 Soul 本来就会推给使用者）。
//
// 【2026-10-29 改】原来这里的 token 是写死的 —— 那是她服务的凭据，
// 跟着文件夹一起拷走就等于把钥匙递出去了。现在改成运行时自己读：
//   ① 先走 engine/store.mjs（核心设定进密室时也能读出来）
//   ② 再退回直接读 soul.json
//   ③ 都没有就用环境变量 SOUL_TOKEN
// ============================================================
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ===== 在这里改你的识别软件 =====
const RECOG_CMD  = 'python';                       // 你的识别软件（exe/python/bat 都行）
const RECOG_ARGS = ['C:\\path\\to\\your_recognizer.py'];  // 路径和参数，改成你自己的
// ============================================================

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOUL_URL = 'http://127.0.0.1:3099/chat';

/** 运行时取 token：密室在、密室不在都能取到；取不到就明说，不硬编一个上去 */
async function loadToken() {
  // ① 走 store（soul.json 进了密室时，它会负责解密）
  try {
    await import(pathToFileURL(path.join(ROOT, 'engine', 'vault.mjs')).href);   // 注册密室钩子
    const store = await import(pathToFileURL(path.join(ROOT, 'engine', 'store.mjs')).href);
    const t = store.soul?.()?.service?.token;
    if (t) return { token: t, from: 'store' };
  } catch { /* 没密室 / 没授权 → 走下一条 */ }
  // ② 直接读 soul.json
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
    if (raw && !raw._vaulted && raw.service?.token) return { token: raw.service.token, from: 'soul.json' };
  } catch { /* 读不到 → 走下一条 */ }
  // ③ 环境变量
  if (process.env.SOUL_TOKEN) return { token: process.env.SOUL_TOKEN, from: 'env' };
  return { token: null, from: null };
}

const { token: TOKEN, from: tokenFrom } = await loadToken();

console.log('=== 识别桥已启动 ===');
console.log('识别软件:', RECOG_CMD, RECOG_ARGS.join(' '));
console.log('Soul 地址:', SOUL_URL, tokenFrom ? `（token 取自 ${tokenFrom}）` : '');
if (!TOKEN) {
  console.log('\n【取不到 service.token】三选一：');
  console.log('  1) node engine/cli.mjs vault unseal   # 解开密室再读');
  console.log('  2) set SOUL_TOKEN=<soul.json 里的 service.token>');
  console.log('  3) 确认 soul.json 里 service.token 还在');
  process.exit(1);
}
console.log('按 Ctrl+C 退出\n');

const child = spawn(RECOG_CMD, RECOG_ARGS, {
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// 识别软件的报错也打出来，方便调试
child.stderr.on('data', (d) => process.stderr.write('[识别软件] ' + d));

// 逐行读识别软件的 stdout
const rl = readline.createInterface({ input: child.stdout });
rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;
  console.log('\n【识别到】' + text);
  try {
    const res = await fetch(SOUL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: TOKEN,
        text,
        who: '识别软件',
        channel: 'external',
      }),
    });
    const j = await res.json().catch(() => ({}));
    if (j.ok) {
      console.log('【她回了】' + j.text);
    } else {
      console.log('【错误】' + (j.error || JSON.stringify(j)));
    }
  } catch (e) {
    console.log('【连不上 Soul】' + e.message + ' —— Soul 开着吗？');
  }
});

child.on('exit', (code) => {
  console.log('\n识别软件退出了（code=' + code + '），桥关闭。');
  process.exit(0);
});

process.on('SIGINT', () => { child.kill(); process.exit(0); });
