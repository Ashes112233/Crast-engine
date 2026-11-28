// 好友管理 —— 把某个 QQ 号加进「能聊天的名单」，并在她的记忆里登记成好友。
//
//   node Tools/friend.mjs add <QQ号> [--nickname <昵称>]       # 加入 allow 名单 + 登记好友
//   node Tools/friend.mjs remove <QQ号>                       # 移出 allow 名单 + 标记不再往来
//   node Tools/friend.mjs list                              # 看当前名单
//   node Tools/friend.mjs mode allowlist|all|off            # 切换私聊准入模式
//
// 说明：
//  · 「名单」存在 qq.json → access.private.allow（allowlist 模式下只有名单里的人能聊；
//    all 模式下所有人都能聊，名单只是标记/备用）。
//  · 「好友」登记在 Memory/people.json（relation:'friend'），她会在提示词里知道这是使用者认可的好友；
//    好友依然**不能操作电脑**（action.execute 只放行 master），也不能写核心记忆。
//  · 改完立即生效（qqbot.cfg() 每条消息重读 qq.json），不用重启。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const QQ_FILE = path.join(ROOT, 'qq.json');
const PEOPLE = path.join(ROOT, 'Memory', 'people.json');
const DEFAULTS = { private: { mode: 'all', allow: [] }, group: { mode: 'at', allow: [] } };

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, f);
};
const okQQ = (s) => /^\d{5,12}$/.test(String(s || '').trim());

function cfg() {
  const c = readJSON(QQ_FILE, {}) || {};
  const access = { ...DEFAULTS, ...(c.access || {}) };
  access.private = { ...DEFAULTS.private, ...(access.private || {}) };
  access.private.allow = (access.private.allow || []).map(String);
  access.group = { ...DEFAULTS.group, ...(access.group || {}) };
  access.group.allow = (access.group.allow || []).map(String);
  return { c, access };
}

function saveCfg(c, access) {
  const next = { ...c, access };
  writeJSON(QQ_FILE, next);
}

function markFriend(qq, { nickname = '', remove = false } = {}) {
  const p = readJSON(PEOPLE, {}) || {};
  const cur = p[qq] || {};
  if (remove) {
    p[qq] = { ...cur, relation: 'removed', updatedAt: new Date().toISOString() };
  } else {
    p[qq] = {
      ...cur,
      relation: 'friend',
      relationNote: '使用者的好友（使用者亲自加的名单）',
      ...(nickname ? { nickname: String(nickname).slice(0, 30) } : {}),
      updatedAt: new Date().toISOString(),
    };
  }
  writeJSON(PEOPLE, p);
}

function main() {
  const [action, arg, ...rest] = process.argv.slice(2);
  const nicknameIdx = rest.indexOf('--nickname');
  const nickname = nicknameIdx >= 0 ? (rest[nicknameIdx + 1] || '') : '';
  const { c, access } = cfg();

  if (!action || action === 'list') {
    console.log(`私聊模式：${access.private.mode}${access.private.mode === 'all' ? '（所有人都能聊；名单仅作标记）' : access.private.mode === 'allowlist' ? '（只有名单里的人能聊）' : '（都不回）'}`);
    console.log('私聊名单：', access.private.allow.length ? access.private.allow.join(', ') : '（空）');
    console.log(`群聊模式：${access.group.mode}${access.group.allow.length ? `；群名单 ${access.group.allow.join(', ')}` : ''}`);
    const p = readJSON(PEOPLE, {}) || {};
    const friends = Object.entries(p).filter(([, v]) => v?.relation === 'friend').map(([qq, v]) => `${qq}${v.nickname ? `（${v.nickname}）` : ''}`);
    console.log('她记下的好友：', friends.length ? friends.join('、') : '（无）');
    return 0;
  }

  if (action === 'mode') {
    const m = String(arg || '').toLowerCase();
    if (!['all', 'allowlist', 'off'].includes(m)) { console.error('模式只能是 allowlist / all / off'); return 1; }
    access.private.mode = m;
    saveCfg(c, access);
    console.log(`私聊模式已改成 ${m}${m === 'allowlist' ? '（只有名单里的人能聊）' : m === 'all' ? '（所有人都能聊）' : '（都不回）'}`);
    return 0;
  }

  if (!okQQ(arg)) { console.error('QQ 号格式不对（5-12 位数字）'); return 1; }
  const qq = String(arg).trim();

  if (action === 'add') {
    if (!access.private.allow.includes(qq)) access.private.allow.push(qq);
    saveCfg(c, access);
    markFriend(qq, { nickname: nickname || undefined });
    console.log(`已加入名单并登记为好友：${qq}${nickname ? `（${nickname}）` : ''}`);
    console.log(`当前私聊模式：${access.private.mode}${access.private.mode === 'all' ? '（所有人仍可聊；想让名单生效就把模式改成 allowlist：node Tools/friend.mjs mode allowlist）' : ''}`);
    return 0;
  }
  if (action === 'remove') {
    access.private.allow = access.private.allow.filter((x) => x !== qq);
    saveCfg(c, access);
    markFriend(qq, { remove: true });
    console.log(`已移出名单并标记不再往来：${qq}`);
    return 0;
  }
  console.error('用法：node Tools/friend.mjs <add|remove|list|mode> [QQ号] [--nickname 名字]');
  return 1;
}

process.exit(main());
