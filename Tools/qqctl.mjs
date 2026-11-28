// QQ 接管的一站式命令行：登录小号 / 看状态 / 收起或恢复 QQ 窗口
//
// 全部通过 Soul 的 HTTP 接口完成 —— 不再自己 import cruise，
// 否则会多起一个巡航实例（两个巡航同时管 QQ，各种打架）。
//
//   node Tools\qqctl.mjs login     登录 AI 小号（必要时重启一次 QQ）
//   node Tools\qqctl.mjs status    看接管状态
//   node Tools\qqctl.mjs hide      收起 QQ 窗口（AI 小号用，不抢焦点）
//   node Tools\qqctl.mjs show      恢复 QQ 窗口
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

function cfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8')); } catch { return {}; }
}

async function call(action, extra = {}) {
  const c = cfg();
  const port = c?.service?.port || 3099;
  const r = await fetch(`http://127.0.0.1:${port}/qq`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: c?.service?.token || '', action, ...extra }),
    signal: AbortSignal.timeout(240000),
  });
  return r.json();
}

const cmd = String(process.argv[2] || 'status').toLowerCase();

if (cmd === 'status') {
  try {
    const j = await call('status');
    console.log('QQ 接入');
    console.log(`  小号 ${j.self}｜使用者 ${j.master}｜开关 ${j.enabled ? '开' : '关'}`);
    console.log(`  收发连接：${j.connected ? '已连上' : '未连上'}${j.selfName ? `（我是 ${j.selfId} ${j.selfName}）` : ''}`);
    console.log(`  已收 ${j.inCount} 条 / 已发 ${j.outCount} 条`);
    if (j.lastText) console.log(`  最后收到：${String(j.lastText).slice(0, 40)}`);
    if (j.lastReply) console.log(`  最后回复：${String(j.lastReply).slice(0, 40)}`);
    if (j.lastError) console.log(`  最近错误：${j.lastError}`);
  } catch (e) {
    console.log(`连不上 Soul（3099）：${e.message}。先跑 Soul.cmd → 2 启动`);
  }
} else if (cmd === 'login') {
  try {
    const j = await call('login');
    console.log(j.ok ? `成功：${j.message}` : `没成：${j.message}`);
    if (j.html) console.log(`二维码网页：${j.html}`);
    if (j.qrcode) console.log(`二维码地址：${j.qrcode}`);
  } catch (e) {
    console.log(`登录调用失败：${e.message}`);
  }
} else if (cmd === 'hide' || cmd === 'show') {
  try {
    const j = await call(cmd === 'hide' ? 'hide' : 'show');
    console.log(j.ok ? (cmd === 'hide' ? 'QQ 窗口已收起（进程仍在后台运行）' : 'QQ 窗口已恢复') : `失败：${j.reason || j.message}`);
  } catch (e) {
    console.log(`失败：${e.message}`);
  }
} else {
  console.log('用法：node Tools\\qqctl.mjs <login|status|hide|show>');
}
