// Safety —— 可配置的安全白名单中心（2026-10-28，需求）。
//
// 【为什么不直接删掉那些拦截】
// 使用者原本说「把安全锁删掉」，后来改口：「保留，添加白名单让我来配置」+
// 「单独做安全程序放在 soul 里，要我能配置，在配置时写上提示」。
// 所以这里是把它从「写死在代码里的黑名单」升级成「使用者自己说了算的白名单」：
//   · 白名单里的路径 / 命令 → 直接放行，不再问，也不再被硬禁止清单拦下
//   · 白名单外的           → 照旧走原来的判定（该拦的还是拦）
//   · deny 优先级最高      → 白名单也救不了，用来按死真正不能碰的地方
//
// 【一句话概括优先级】deny > allow > 原有硬禁止
//
// 【配置在哪】Gate/safety.json —— 每条都带中文说明，直接用记事本改就行。
// 改完不需要重启：本模块每次判定都重读文件（有 1 秒缓存，避免高频抖动）。
//
// 【命令行】node engine/cli.mjs safety 查看 / 增删改，带中文提示。
//
// 【刻意没动的东西】联网内容红线在 engine/web.mjs，不属于本模块管辖。
// 那是使用者单独定的（赌博/色情/毒品/枪支/诈骗/暴恐/盗版种子，四层拦截），
// 而且自主学习也走那条通道——具体见《使用说明》「自主学习会不会逛到坏网站」。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, readJSON, writeJSON, log } from './store.mjs';
import { matchRule, normalizeCommand, canonicalEntry } from './cmdnorm.mjs';

const SAFETY_REL = 'Gate/safety.json';
const SAFETY_FILE = path.join(ROOT, SAFETY_REL);

const LOCK = 'safety';

// ---------------- 默认配置 ----------------
// 使用者第一次打开时看到的就是这份。预填的是「她本来就天天要用」的地方：
// Soul 自己的工作目录、软件盘、三个个人文件夹、以及 .dsh 外壳运行时。
// 想让她能碰别处，往 paths.allow 里加一行即可。
function defaultPolicy() {
  const home = (os.homedir?.() || '').replace(/[\\/]+$/, '');
  // 第一项必须是「此刻真正的工作根目录」，不能写死某个固定盘符路径。
  // 原因很实在：白名单是前缀匹配，写死 D:\Soul 的话，换成豪华拷贝出来的
  // D:\Soul-Lab（或 F 盘成品包）会被当成它的子孙目录而全部放行 ——
  // 两套隔离开的环境就共用一套安全边界了，隔离形同虚设。
  const allow = [
    ROOT,
    'D:\\软件',
    'D:\\',
  ];
  if (home) {
    allow.push(`${home}\\Desktop`, `${home}\\Downloads`, `${home}\\Documents`, `${home}\\.dsh`);
  }
  return {
    _doc: '安全策略总表。优先级：deny > allow > 内置硬禁止。改完即时生效，不用重启 Soul。删掉整个文件会按默认值重建。',
    enabled: true,
    '_enabled': '总开关。false = 本模块完全不介入，一切回到改动前的老样子（硬禁止清单照常生效）。',
    paths: {
      '_doc': '文件白名单。写在 allow 里的路径前缀，她可以自由读写（哪怕落在系统目录里）；不在 allow 里的照旧被拦。deny 优先级更高：deny 命中的地方，allow 写了也没用。',
      allow: allow,
      '_allow': '每一项是「路径前缀」，不是精确文件名：写 D:\\软件 就等于允许它下面所有东西。支持通配符 *（匹配任意字符）和 ?（匹配单个字符）。留空数组 = 不允许碰任何地方。',
      deny: [
        'C:\\Windows\\System32',
        'C:\\Windows\\SysWOW64',
        'C:\\Windows\\WinSxS',
        '?:\\System Volume Information',
        '?:\\$Recycle.Bin',
      ],
      '_deny': '兜底黑名单：无论如何都不许碰。默认按死的是真正会搞坏系统的地方，建议不要删；要临时放开就删掉对应那一行，用完加回来。',
    },
    commands: {
      '_doc': '命令白名单。写在 allow 里的命令放行，跳过「危险命令清单」和每小时配额的限制；不在 allow 里的照旧按老规则判定。',
      allow: [
        'taskkill',
        'Stop-Process',
        'restart:*qq*',
        'kill:*',
      ],
      '_allow': '按「命令开头」匹配：写 taskkill 就等于允许 taskkill /im xxx /f 这类。支持通配符 * 和 ?。这里默认放开的是「结束进程」——使用者说过要能执行自己的命令，而关软件、杀卡死的进程是最常用的。',
      deny: [
        'format *',
        'diskpart*',
        'bcdedit*',
        'vssadmin*',
        'wipe*',
      ],
      '_deny': '兜底黑名单：这些命令无论怎么写都不会执行。默认留的是「一旦执行就救不回来」的那几个（格式化、改引导、删卷影）。',
    },
    privateIO: {
      '_doc': '麦克风 / 摄像头。使用者的老规矩：动麦克风要问过他才用，听电脑内部的声音不用。这一项独立于上面的白名单——就算把 allow 写通天，这里不给许可她也不会自己开麦克风。',
      enforce: true,
      '_enforce': 'true = 严格按 Gate/permits.json 的许可来（每一项都要使用者点头）；false = 忽略许可，任何时候都能开。默认 true。',
    },
    asking: {
      '_doc': '碰上没被允许的危险行为时怎么办。使用者的要求：先问，同意了才做，而且同意过的自动进白名单，下次不再问。',
      enabled: true,
      '_enabled': 'true = 拦下来后先找使用者请示；false = 拦下来就是拦下来，不再请示（等于回到纯粹的黑名单模式）。',
      timeoutMinutes: 10,
      '_timeoutMinutes': '一个请示等多久作废。超时按「不同意」处理，她会自己另想办法。0 = 永久等待。',
      autoAllow: true,
      '_autoAllow': '使用者同意后，自动把这条加进白名单（paths / commands 里，看是路径还是命令），以后同样的事不再打扰。',
      autoAllowOnce: false,
      '_autoAllowOnce': 'true = 同意只这一次，不写进白名单，下次照旧再问；false = 按 autoAllow 办（写进白名单）。',
      notify: ['qq', 'pet'],
      '_notify': '请示通过哪些渠道发给你：qq = QQ 私聊；pet = 桌宠气泡；log = 只写日志不打扰。默认两个都发。',
    },
  };
}

// ---------------- 读写 ----------------

let cache = null;
let cacheAt = 0;

/**
 * 进程内临时关掉「请示」，只改内存里的副本，不碰磁盘。
 *
 * 这是给回归测试准备的：selftest 会故意拿 `rm -rf C:\Windows` 这类动作去试闸门，
 * 如果照常发请示，使用者 QQ 上会莫名其妙冒出一堆要他点头的危险请求，
 * 而 Gate/pending-safe.json 里也会留下一堆测试垃圾。
 * 正经跑的 Soul 永远不会调用它，所以不影响实际使用。
 */
let muted = false;
export function muteAsking(v = true) {
  muted = !!v;
  cache = null;
  cacheAt = 0;
  return muted;
}

/** 读策略（带 1 秒缓存：配置可能被外部改，但不能每次判定都打磁盘） */
export function policy() {
  if (cache && Date.now() - cacheAt < 1000) return cache;
  let onDisk = null;
  try { onDisk = JSON.parse(fs.readFileSync(SAFETY_FILE, 'utf8')); } catch { /* 没有就用默认 */ }
  cache = { ...defaultPolicy(), ...(onDisk || {}) };
  // 静音只影响**这一次判定**（不真的去打扰使用者），绝不能改 cache 本身 ——
  // cache 是 save() 要写回磁盘的对象，改了它就等于把「不问了」永久写进配置。
  // （2026-10-29 修：以前这里直接改 cache.asking.enabled，
  //   于是 selftest 每跑一次 muteAsking(true)，磁盘上的 asking.enabled 就变成 false ——
  //   生产环境的「先请示」机制被测试悄悄关掉了。）
  if (muted) cache = { ...cache, asking: { ...(cache.asking || {}), enabled: false } };
  cacheAt = Date.now();
  return cache;
}

/** 磁盘上的真实配置（不受静音影响）—— 要写回磁盘时必须用它 */
function diskPolicy() {
  let onDisk = null;
  try { onDisk = JSON.parse(fs.readFileSync(SAFETY_FILE, 'utf8')); } catch { /* 没有就用默认 */ }
  return { ...defaultPolicy(), ...(onDisk || {}) };
}

/** 丢弃缓存，下次判定重读磁盘（外部改了配置文件后调用） */
export function reload() {
  cache = null;
  cacheAt = 0;
  log(LOCK, '策略已重新加载');
  return policy();
}

function save(p) {
  // ⚠️ 写盘前把「静音造成的改动」摘掉（2026-10-29 修）。
  //   muted 时 policy() 返回的 asking.enabled 是 false（只是不真的去打扰使用者），
  //   那个值**绝不能落盘** —— 否则一次 selftest 就能把生产环境的「先请示」永久关掉。
  //
  //   做法：asking 这一段**整个以磁盘上的真实配置为准**，不采用传入对象里的值。
  //   （调用方改的是白名单/黑名单条目，不是「要不要问使用者」这个开关；
  //     真要改那个开关，使用者直接用记事本改 Gate/safety.json 就行。）
  const base = diskPolicy();
  const merged = {
    ...base,
    ...p,
    asking: { ...(base.asking || {}) },
  };
  // 缓存里也要保住「静音」这一层 —— 否则写一次盘就把静音状态冲掉，
  // 接下来 1 秒内 policy() 会返回一个 enabled=true 的缓存（静音形同失效）。
  cache = muted ? { ...merged, asking: { ...merged.asking, enabled: false } } : merged;
  cacheAt = Date.now();
  try {
    fs.mkdirSync(path.dirname(SAFETY_FILE), { recursive: true });
    fs.writeFileSync(SAFETY_FILE, JSON.stringify(merged, null, 2), 'utf8');
  } catch (e) {
    log(LOCK, `写配置失败：${e.message}`);
    return false;
  }
  return true;
}

/** 本模块是否介入判定 */
export function enabled() {
  const p = policy();
  return p.enabled !== false;
}

// ---------------- 通配符匹配 ----------------
// 只支持 * 和 ? 两个通配符，够用且不会把路径里的正则字符（比如 (x86) 的括号）
// 当成正则语法踩坑。

function globToRegExp(pat) {
  const esc = String(pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$', 'i');
}

/** 找到命中的那条规则；没命中返回 null */
function hit(list, text) {
  const t = String(text || '');
  for (const raw of list || []) {
    const pat = String(raw || '').trim();
    if (!pat) continue;
    try {
      if (globToRegExp(pat).test(t)) return pat;
    } catch { /* 规则本身写坏了就跳过 */ }
  }
  return null;
}

function normPath(s) {
  return String(s || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 从一条动作里把「真正要碰的路径」抠出来。
 *
 * 这一步是必须的：动作字符串通常是 `write <USER_HOME>\Desktop\a.txt hi` 这样
 * 带动词带谓语的一整句，直接拿整句去和 `<USER_HOME>\Desktop` 比前缀，
 * 开头就不一样，永远不可能命中 —— 白名单会形同虚设。
 */
export function pickPath(action) {
  // Soul 的指令用 :: 分隔内容（`write:file:C:\a.txt::这是正文`），
  // 路径只可能出现在它之前 —— 不先切开的话，会把正文一起当成路径的一部分，
  // 于是同一个文件换个内容就变成了另一条白名单，白名单形同虚设。
  const a = String(action || '').split('::')[0];
  // 盘符路径最优先：C:\xxx 或 D:/xxx，吃到第一个空白/引号/管道为止
  const m = a.match(/[a-z]:[\\/][^\s"'`|&;]+/i);
  if (m) return m[0].replace(/[\\/,;]+$/, '');
  // 其次认 UNC（\\server\share\x）
  const u = a.match(/\\\\[^\s"'`|&;]+/);
  if (u) return u[0].replace(/[\\/,;]+$/, '');
  return null;
}

/** 剥掉 exec:cmd: 这层马甲：它包着的才是真要跑的命令 */
function stripShell(cmd) {
  return String(cmd || '').replace(/^\s*(?:exec:cmd:)\s*/is, '').trim();
}

/** 剥掉 test: 外壳（2026-10-29）。它包着的是一条真命令，白名单要按真命令记。 */
function stripTestShell(cmd) {
  return String(cmd || '').replace(/^\s*test:\s*/is, '').trim();
}

/** 路径按「前缀」匹配。写到 D:\Soul 白的，D:\Soul 下面所有子孙都算白。 */
function pathHit(list, full) {
  const f = normPath(full);
  for (const raw of list || []) {
    const pat = String(raw || '').trim();
    if (!pat) continue;
    const p = normPath(pat);
    // 规则里带通配符 → 走通配匹配
    if (/[*?]/.test(pat)) {
      try {
        if (globToRegExp(p).test(f)) return pat;
      } catch { /* ignore */ }
      continue;
    }
    const head = p.replace(/[\\/]+$/, '');
    if (f === head) return pat;
    if (f.startsWith(head + '\\')) return pat;   // 必须是「目录边界」，D:\软 不该吃掉 D:\软件2
  }
  return null;
}

/**
 * 命令匹配 —— 先规范化，再比较（见 engine/cmdnorm.mjs 的说明）。
 *
 * 老实现是「按命令开头算」，有两个漏：
 *   · 黑名单写 `format` 拦不住 `FORMAT.COM`（扩展名没剥）；
 *   · 白名单写 `shutdown /s` 会连 `shutdown /s /r` 一起放行（参数是集合，/s 和 /r 不是一回事）。
 * 现在统一走规范化：剥扩展名、折叠大小写、短横线/斜杠归一、参数按集合比。
 *   · 黑名单（deny）命中即拦，宁可多拦 —— 要「真硬」；
 *   · 白名单（allow）规则里写了开关，命令就不许带别的动作开关 —— 要「真窄」。
 */
function cmdHit(list, cmd, mode = 'allow') {
  const c = normalizeCommand(cmd);
  if (!c.exe) return null;
  return matchRule(list, c, mode);
}

// ---------------- 判定 ----------------

/**
 * 这条动作碰的路径能不能读写。
 * @returns {{ok:boolean, by?:string, rule?:string, reason?:string}}
 *          ok=true  → 白名单放行，调用方应当跳过后续硬禁止判定
 *          ok=false → 被 deny 按死，或者压根不在名单里（by='default'，调用方走老逻辑）
 */
export function checkPath(action) {
  if (!enabled()) return { ok: false, by: 'unused' };
  const target = pickPath(action);
  if (!target) return { ok: false, by: 'default' };   // 动作里没有路径 → 不归我管
  const p = policy();
  const denied = pathHit(p.paths?.deny, target);
  if (denied) {
    return { ok: false, by: 'deny', rule: denied, reason: `安全策略黑名单：${denied}` };
  }
  const allowed = pathHit(p.paths?.allow, target);
  if (allowed) return { ok: true, by: 'allow', rule: allowed };
  return { ok: false, by: 'default' };
}

/**
 * 这条命令能不能执行。判定顺序同上（deny > allow）。
 *
 * 外壳先剥掉 —— 否则 `exec:cmd:taskkill ...` 永远命不中 `taskkill`，
 * `test:net user x` 也永远命不中 `net`。
 * 这里把 exec:cmd: 和 test: 两层都剥，**跟 extractEntry 记白名单时的口径完全一致**
 * （记进去的和判出来的是同一个东西，这条以前两边口径不同，白名单等于记了也白记）。
 *
 * deny 用「真硬」口径：程序名对上就拦（FORMAT.COM / format.com / Format.exe 全都拦下）。
 * allow 用「真窄」口径：规则里写了开关，命令不许带别的动作开关
 * （白名单写了 `shutdown /s`，就不会顺带放行 `shutdown /s /r`）。
 */
export function checkCommand(cmd) {
  if (!enabled()) return { ok: false, by: 'unused' };
  const c = stripShell(stripTestShell(cmd));
  if (!c) return { ok: false, by: 'default' };
  const p = policy();
  const denied = cmdHit(p.commands?.deny, c, 'deny');
  if (denied) {
    return { ok: false, by: 'deny', rule: denied, reason: `安全策略黑名单：${denied}` };
  }
  const allowed = cmdHit(p.commands?.allow, c, 'allow');
  if (allowed) return { ok: true, by: 'allow', rule: allowed };
  return { ok: false, by: 'default' };
}

/** 麦克风/摄像头这一类的私密许可要不要卡 */
export function enforcePrivateIO() {
  if (!enabled()) return true;
  const p = policy();
  return p.privateIO?.enforce !== false;
}

/**
 * 综合判定一个动作要不要被放行（给 gate.mjs 用）。
 * 动作里通常既有路径也有命令，两边都查一遍：
 * 只要被 deny 命中就一定不放行；allow 命中就放行。
 */
export function inspect(action) {
  if (!enabled()) return { ok: false, by: 'unused' };
  const a = String(action || '');
  const p = checkPath(a);
  if (p.by === 'deny') return p;
  const c = checkCommand(a);
  if (c.by === 'deny') return c;
  if (p.by === 'allow') return p;
  if (c.by === 'allow') return c;
  return { ok: false, by: 'default' };
}

// ---------------- 配置管理 ----------------

function listOf(key) {
  const p = policy();
  return Array.isArray(p[key]?.allow) ? p[key].allow : [];
}

/**
 * 往白名单里加一项。
 * @param {'paths'|'commands'} kind
 */
export function allow(kind, entry) {
  if (!['paths', 'commands'].includes(kind)) return { ok: false, error: `没有 ${kind} 这一类（可选：paths、commands）` };
  const v = String(entry || '').trim();
  if (!v) return { ok: false, error: '内容是空的' };
  const p = policy();
  p[kind] = p[kind] || {};
  const cur = Array.isArray(p[kind].allow) ? p[kind].allow : [];
  if (cur.some((x) => String(x).toLowerCase() === v.toLowerCase())) {
    return { ok: false, error: `${kind} 白名单里已经有「${v}」了` };
  }
  cur.push(v);
  p[kind].allow = cur;
  save(p);
  log(LOCK, `${kind} 白名单新增：${v}`);
  return { ok: true, kind, entry: v, allow: cur };
}

export function deny(kind, entry) {
  if (!['paths', 'commands'].includes(kind)) return { ok: false, error: `没有 ${kind} 这一类（可选：paths、commands）` };
  const v = String(entry || '').trim();
  if (!v) return { ok: false, error: '内容是空的' };
  const p = policy();
  p[kind] = p[kind] || {};
  const cur = Array.isArray(p[kind].deny) ? p[kind].deny : [];
  if (cur.some((x) => String(x).toLowerCase() === v.toLowerCase())) {
    return { ok: false, error: `${kind} 黑名单里已经有「${v}」了` };
  }
  cur.push(v);
  p[kind].deny = cur;
  save(p);
  log(LOCK, `${kind} 黑名单新增：${v}`);
  return { ok: true, kind, entry: v, deny: cur };
}

export function rm(kind, entry) {
  if (!['paths', 'commands'].includes(kind)) return { ok: false, error: `没有 ${kind} 这一类（可选：paths、commands）` };
  const v = String(entry || '').trim();
  const p = policy();
  let removed = 0;
  for (const tank of ['allow', 'deny']) {
    const cur = Array.isArray(p[kind]?.[tank]) ? p[kind][tank] : [];
    const next = cur.filter((x) => String(x).toLowerCase() !== v.toLowerCase());
    removed += cur.length - next.length;
    p[kind][tank] = next;
  }
  if (!removed) return { ok: false, error: `${kind} 里没有「${v}」这条` };
  save(p);
  log(LOCK, `${kind} 移除：${v}`);
  return { ok: true, kind, entry: v };
}

// ---------------- 请示：碰上不许做的事，先问使用者 ----------------
//
// 使用者的原话：「在做出危险行为时询问我，我同意后放行，自动将行为添加至白名单」。
//
// 所以流程变成三拍：
//   1) 她想做一件不在白名单里的事 → 拦下来，生成一张「请示单」，通过 QQ / 桌宠气泡问使用者
//   2) 使用者点头 → 这件事当场就做；同时按 autoAllow 把它写进白名单，以后同样的事不再打扰
//   3) 使用者摇头 / 超时不理 → 作废，她自己去想别的办法，绝不硬来
//
// 「请示单」只是一张纸条，本身不含任何可执行内容；真正放行靠的是「白名单被改写后重新判定」，
// 所以哪怕有人伪造一张纸条，也只能放行一条使用者已经批准过的规则，做不了别的。

const PENDING_REL = 'Gate/pending-safe.json';

/** 使用者答复用的关键词。放宽识别：回复里带上就算，不要求整句精确匹配。 */
const YES_WORDS = /(同意|允许|可以|好吧|准了|批准|ok|OK|okay|y|yes|许可|放行|搞吧|做吧|来吧|嗯行|行了)/i;
const NO_WORDS = /(不行|拒绝|不许|不可以|别|停|算了|取消|不要|不同意|no|n|NO|拉倒)/i;

/** 通知通道钩子：由启动层（soul.mjs）注册，避免本模块反向依赖 qqbot / pet 造成循环引用 */
let notifier = null;
export function setNotifier(fn) { notifier = typeof fn === 'function' ? fn : null; }

const loadPending = () => readJSON(PENDING_REL, []);
const savePending = (list) => writeJSON(PENDING_REL, list);

function cfg() {
  const p = policy();
  return {
    enabled: p.asking?.enabled !== false,
    timeoutMinutes: Number(p.asking?.timeoutMinutes ?? 10),
    autoAllow: p.asking?.autoAllow !== false,
    notify: Array.isArray(p.asking?.notify) ? p.asking.notify : ['qq', 'pet'],
  };
}

/** 一眼能认出的系统级命令（哪怕它带着路径参数，也按「命令」管） */
const SHELL_VERBS = /^(format|diskpart|bcdedit|bootrec|reg|regedit|sc|net|schtasks|taskkill|tasklist|shutdown|restart|logoff|vssadmin|wbadmin|cipher|wmic|powershell|cmd|stop-process|invoke-item|start-process|setx|enable|disable|install|uninstall|wipe)\b/i;

/** 文件操作类动词：真正敏感的是它动的那条路径，所以有路径时按「路径」管更准 */
const FILE_VERBS = /^(del|erase|rm|rmdir|rd|move|ren|rename|copy|xcopy|robocopy|mkdir|md|attrib|icacls|takeown|write|read|open|remove-item|new-item|set-content|add-content|out-file|clear-content|get-content)\b/i;

/**
 * 一条被拦下的动作该归到哪一类。
 * 归错类比不放行还糟：把 `del C:\x` 记成命令「del」，等于放开了整条删除命令；
 * 记成路径「C:\x」才只是这一处。
 */
function guessKind(action) {
  const c = stripShell(action);
  if (FILE_VERBS.test(c) && pickPath(action)) return 'paths';
  if (SHELL_VERBS.test(c)) return 'commands';
  return pickPath(action) ? 'paths' : 'commands';
}

/**
 * 太宽的目录：这些地方不能因为使用者同意一次就整个放开。
 * （盘根、用户主目录及其上一级、系统目录）
 */
function tooBroadDir(dir) {
  const d = normPath(dir);
  const home = normPath(os.homedir?.() || '');
  if (/^[a-z]:\\?$/i.test(d)) return true;                       // C:\ 、D:\
  if (home && (d === home || d === normPath(path.dirname(home)))) return true;  // 家目录本身及其上一级（用户目录的父目录）
  if (/^(c:\\)?(windows|program files|program files \(x86\)|programdata)(\\[^\\]+)?$/i.test(d)) return true;
  return false;
}

/**
 * 一条路径动作该记进白名单的**范围**（2026-10-29 使用者定：记父目录）。
 *
 * 为什么记父目录：以前记的是精确文件路径，同一个目录里的另一个文件又要再问一遍，
 * 烦。现在记父目录，这个目录下的东西以后都不再问。
 *
 * 但有两处不让放宽：
 * ① **目标本身就是目录** —— 放宽成它的上一级，可能一同意就把整棵树放开
 *    （比如删 `<项目根>\Soul\Memory`，放宽成 `<项目根>\Soul` 就太狠了）；
 * ② **父目录太宽**（盘根、用户主目录、系统目录）—— 那还是记精确路径安全。
 */
export function scopeOf(target) {
  const p = String(target || '').trim();
  if (!p) return p;
  // 归一化：Windows 路径里重复的分隔符（`C:\\a//b`）会让白名单条目长成怪样子，
  // 前缀匹配也对不上 —— 统一成一条干净的路径再算父目录。
  const full = /^[a-z]:[\\/]/i.test(p) ? path.win32.normalize(p) : p;
  let isDir = false;
  try { isDir = fs.existsSync(full) && fs.statSync(full).isDirectory(); } catch { /* ignore */ }
  if (isDir) return full;                  // 目标就是目录：保持原样，不往上放宽
  const dir = path.win32.dirname(full);
  if (!dir || dir === full) return full;
  if (tooBroadDir(dir)) return full;       // 父目录太宽：仍然记精确路径
  return dir;
}

/** 从动作里抽出「该加进白名单的那一条」——必须是可复判的最小单元 */
function extractEntry(action, kind) {
  // 路径记的是**父目录**（scopeOf）——同一个目录里的别的文件不必再问一次。
  if (kind === 'paths') return scopeOf(pickPath(action) || '') || String(action).slice(0, 120);
  // **先剥外壳前缀**（2026-10-29 修「test: 绕过门」的连带漏洞）。
  //   以前只剥 exec:cmd:，`test:net user hacker /add` 记进白名单就成了「test:net」——
  //   而 cmdHit 是前缀匹配，`test:net` 会把**整个 test: 外壳**变成白名单，
  //   使用者批准一次「用 test 跑一条危险命令」，以后所有 test: 命令都直通闸门。
  //   现在剥壳后取真命令的头一个词：记成 `net`，白名单只对 net 生效。
  const cmd = stripShell(stripTestShell(action));
  // 记成**规范形式**：剥掉扩展名 + 折叠大小写，必要时带上「做哪件事」的关键开关。
  //   `taskkill /IM notepad.exe /F` → `taskkill`
  //   `shutdown.exe /s /t 60`      → `shutdown /s`
  //   `FORMAT.COM D:`             → `format`
  // 这样白名单条目本身就是规范化的，跟 cmdHit 的比较口径一致 ——
  // 记进去的和判出来的是同一个东西，不会「记了却对不上」。
  const canon = canonicalEntry(cmd);
  if (canon) return canon.slice(0, 120);
  // 命令只记带头那个词：参数每天都不一样，记全句的话白名单等于没加
  return cmd.split(/[\s|;&]+/)[0].slice(0, 120);
}

/**
 * 生成一张请示单（幂等：同一件事在有效期内不会重复问第二遍）。
 * @returns {{asked:boolean, id?:string, question?:string, reason?:string}}
 *          asked=false 表示不必请示（开关关着 / 已经在问了 / 刚才已经批过）
 */
export function ask({ action, why = '', rule = '' } = {}) {
  const c = cfg();
  if (!c.enabled) return { asked: false, reason: '请示开关没开' };
  const a = String(action || '').trim();
  if (!a) return { asked: false, reason: '空动作' };

  const list = loadPending().filter((x) => !expired(x, c.timeoutMinutes));
  const dup = list.find((x) => x.action === a && x.state === 'waiting');
  if (dup) return { asked: true, id: dup.id, question: dup.question, duplicate: true };

  const kind = guessKind(a);
  const entry = extractEntry(a, kind);
  const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const item = {
    id,
    action: a,
    kind,
    entry,
    why,
    rule: String(rule || '').slice(0, 200),
    state: 'waiting',
    askedAt: new Date().toISOString(),
    expireAt: c.timeoutMinutes > 0 ? new Date(Date.now() + c.timeoutMinutes * 60000).toISOString() : null,
  };
  item.question = composeQuestion(item, c);
  list.push(item);
  savePending(list);
  log(LOCK, `请示：${why || '危险行为'} —— ${a.slice(0, 100)}`);

  // 通知使用者（钩子没注册就只写日志，不打扰）
  if (notifier) {
    try {
      const r = notifier(item);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) {
      log(LOCK, `通知使用者失败：${e.message}`);
    }
  }
  return { asked: true, id, question: item.question };
}

function expired(x, timeoutMinutes) {
  if (x.state !== 'waiting') return true;
  if (!x.expireAt) return false;
  return Date.now() > new Date(x.expireAt).getTime();
}

function composeQuestion(item, c) {
  const once = c.autoAllow ? '' : '（只这一次）';
  // 【P1 修复】物理熔断请示单不写白名单，不能再套用「以后不再问」的话术误导使用者。
  const physical = item.rule === 'physical-breaker';
  return [
    `使用者，这事我没被允许做，需要你点头：`,
    ``,
    `　动作：${item.action.slice(0, 160)}`,
    item.why ? `　风险：${item.why}` : '',
    // 放行范围要说明白：路径记的是**父目录**，使用者得知道以后这一片都不再问
    !physical && item.kind === 'paths' && item.entry ? `　放行范围：${item.entry}（这个目录下的东西以后都不再问）` : '',
    physical ? `　说明：这只重置本次物理操作预算，不会把这类动作加进白名单。` : '',
    ``,
    physical
      ? `同意的话回「同意」，我就重置物理操作预算让你继续；不同意回「不用」，我就作罢。`
      : `同意的话回「同意」${once}，我就去做，并且以后不再问；`,
    physical ? '' : `不同意回「不用」，我就作罢。`,
    item.expireAt ? `（${c.timeoutMinutes} 分钟不回我就当拒绝了）` : '',
  ].filter(Boolean).join('\n');
}

/** 列出还在等的请示 */
export function pendings() {
  const c = cfg();
  const all = loadPending();
  const live = all.filter((x) => !expired(x, c.timeoutMinutes));
  if (live.length !== all.length) savePending(live);   // 顺手清掉过期的
  return live;
}

/**
 * 使用者答复（同意 / 拒绝）。
 * @param {string} idOrAction 请示单号，或直接是那条动作
 * @param {boolean} yes
 */
export function answer(idOrAction, yes) {
  const c = cfg();
  const list = loadPending();
  const target = list.find((x) => x.state === 'waiting' && (x.id === idOrAction || x.action === idOrAction));
  if (!target) return { ok: false, error: `没有在等回复的请示「${idOrAction}」（可能已经超时作废）` };

  target.state = yes ? 'approved' : 'rejected';
  target.answeredAt = new Date().toISOString();
  savePending(list);

  if (!yes) {
    log(LOCK, `使用者拒绝：${target.action.slice(0, 80)}`);
    return { ok: true, approved: false, item: target, message: '知道了，那我不做。' };
  }

  // 【P1 修复 2026-11-09】物理熔断类请示：使用者点的是「这一次继续操作外设」，
  // 不是「以后所有 mouse:click 免检」。若照旧走 autoAllow，一句「同意」会把
  // 整类物理动作永久写进 commands 白名单 —— 属于过度放行，必须跳过。
  // 这类单据的放行语义由动作层兑现：重置滑动窗口预算（grantPhysicalBudget）。
  const grantPhysical = target.rule === 'physical-breaker';

  // 同意 → 当场放行（普通请示把这一条写进白名单，随后重新判定就能通过）
  let added = null;
  if (c.autoAllow && !grantPhysical) {
    const r = allow(target.kind, target.entry);
    added = r.ok ? r.entry : null;
  }
  const how = grantPhysical ? '（物理熔断：仅重置预算，不写白名单）'
    : added ? `（已加入白名单：${added}）` : '（仅此次）';
  log(LOCK, `使用者同意：${target.action.slice(0, 80)}${how}`);
  return {
    ok: true,
    approved: true,
    item: target,
    grantPhysical,
    addedTo: added ? target.kind : null,
    message: grantPhysical
      ? '好的，使用者点头了，物理操作预算已重置，可以继续了。'
      : added ? `好的，已放行，并把「${added}」加进白名单，以后不再问。要不要现在重做刚才那件事？` : '好的，这次放行。',
  };
}

/**
 * 使用者的自然语言答复 → 找到对应的请示并处理。
 * 「同意」放行最近一条等待中的请示；「不用」拒绝。
 *
 * ⚠️ **来源必须校验**（2026-10-29 修）。
 * 以前这个函数只看文本、不看是谁说的 —— 于是：
 *   · QQ 群里任何人发一句「好的」「可以」就批准了危险操作；
 *   · 任何能打到 `/chat` 的调用方（连同 token 泄漏）都能批准。
 * 现在只认「使用者」；别的人说什么都不算数（也不会消耗掉那张请示单）。
 */
export function reply(text, who = 'master') {
  const t = String(text || '').trim();
  const isMaster = who === 'master';
  const wantsYes = YES_WORDS.test(t);
  const wantsNo = NO_WORDS.test(t) && !wantsYes;
  if (!wantsYes && !wantsNo) return null;
  if (!isMaster) {
    // 不是使用者 → 不批准、也不拒绝，更不能把那张请示单消耗掉
    log(LOCK, `非使用者的「${String(text || '').slice(0, 20)}」不作为请示答复（来源 ${who || '未知'}）`);
    return { ok: false, notMaster: true, reason: '只有使用者能批准危险操作' };
  }
  const p = pendings();
  if (!p.length) return null;
  return answer(p[p.length - 1].id, wantsYes);
}

/** 有没有正在等使用者点头的请示 */
export function waiting() { return pendings().length > 0; }

/**
 * 把当前策略落成 Gate/safety.json（已经存在就不动它，避免覆盖使用者改过的东西）。
 * 第一次部署时调用一次，之后使用者直接用记事本改文件就行。
 */
export function materialize() {
  if (fs.existsSync(SAFETY_FILE)) return { ok: true, existed: true, file: SAFETY_REL };
  const ok = save(policy());
  log(LOCK, `已生成默认策略：${SAFETY_REL}`);
  return { ok, existed: false, file: SAFETY_REL };
}

/** 给 /status 与 cli 看的一句话摘要 */
export function summary() {
  const p = policy();
  return {
    enabled: p.enabled !== false,
    file: SAFETY_REL,
    paths: { allow: p.paths?.allow || [], deny: p.paths?.deny || [] },
    commands: { allow: p.commands?.allow || [], deny: p.commands?.deny || [] },
    privateIO: { enforce: enforcePrivateIO() },
  };
}
