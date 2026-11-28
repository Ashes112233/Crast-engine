// QA 破坏性测试 · 启动探针：spawn `node engine/soul.mjs`，捕获 stdout/stderr/exitCode，
// 超时强杀防挂死，并在启动前后探测 3099 端口，用来判定「HTTP 服务到底起没起来」。
// 结果同时写 t1-result-<tag>.json 供简报取证。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const ENTRY = path.join(ROOT, 'engine', 'soul.mjs');
const TAG = String(process.argv[2] || 'run');
const PORT = Number(process.env.QA_PORT || 3099);
const TIMEOUT = Number(process.env.QA_TIMEOUT || 30000);

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.setTimeout(1500);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

const portBefore = await portOpen(PORT);
const t0 = Date.now();
const child = spawn(process.execPath, [ENTRY], {
  cwd: ROOT,
  env: { ...process.env },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stdout = '';
let stderr = '';
child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}, TIMEOUT);

const exit = await new Promise((resolve) => {
  child.on('exit', (code, signal) => resolve({ code, signal }));
  child.on('error', (e) => resolve({ code: null, signal: 'spawn-error: ' + e.message }));
});
clearTimeout(timer);
const elapsedMs = Date.now() - t0;
await new Promise((r) => setTimeout(r, 300));
const portAfter = await portOpen(PORT);

const result = {
  tag: TAG,
  portBefore, portAfter,
  timedOut, elapsedMs,
  exitCode: exit.code, exitSignal: exit.signal,
  hasAnsiRed: stderr.includes('\x1b[31m') || stdout.includes('\x1b[31m'),
  hasFatalConfigError: /FatalConfigError/.test(stderr + stdout),
  hasBomMessage: /BOM/i.test(stderr + stdout),
  stdout, stderr,
};
const outFile = path.join(HERE, `t1-result-${TAG}.json`);
fs.writeFileSync(outFile, JSON.stringify(result, null, 2), 'utf8');

console.log('===== 启动探针结果 [' + TAG + '] =====');
console.log(JSON.stringify({
  portBefore: result.portBefore, portAfter: result.portAfter,
  timedOut: result.timedOut, elapsedMs: result.elapsedMs,
  exitCode: result.exitCode, exitSignal: result.exitSignal,
  hasAnsiRed: result.hasAnsiRed, hasFatalConfigError: result.hasFatalConfigError,
  hasBomMessage: result.hasBomMessage,
}, null, 2));
console.log('----- STDOUT (尾部 4000 字符) -----\n' + stdout.slice(-4000));
console.log('----- STDERR (尾部 4000 字符) -----\n' + stderr.slice(-4000));
console.log('===== 完整取证文件：' + outFile + ' =====');
