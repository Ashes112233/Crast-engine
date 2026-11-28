// 命令规范化 —— 「比较之前先把话说到同一个口径上」。
//
// 【为什么必须有这一层】
// 命令表（Gate/safety.json 的 commands.allow / commands.deny）以前是按
// **字符串前缀**匹配的，于是有两类漏：
//
//   黑名单漏（更危险 —— 硬禁直接失效）：
//     规则写 `format *`，真正跑的是 `FORMAT.COM` —— 扩展名没剥，
//     前缀匹配不上 → 这条命令不被黑名单命中，只会被当成「不认识的动作」
//     去请示使用者；请示一关（或被自动同意），就真执行了。
//     同理 `format.com` / `Format.exe` / `C:\Windows\System32\format.com`。
//
//   白名单漏（放行了不该放行的）：
//     规则写 `shutdown /s`（只批准关机），前缀匹配会把
//     `shutdown /s /r`（其实是重启，硬禁那一档）也一起放行 ——
//     使用者点一次头同意关机，下次连重启一起开闸。
//     根因：参数是**集合**，`/s` 和 `/r` 是两个不同的集合，
//     用字符串前缀比就分不出「多了个 /r」。
//
// 【规范化做四件事】
//   1) 剥可执行扩展名：.exe / .com / .bat / .cmd（还有 .ps1/.vbs，一并剥）
//      → `FORMAT.COM` 与 `format` 归成同一个 exe 名
//   2) 大小写折叠：Windows 命令不区分大小写
//   3) 短横线/斜杠风格归一：`-s` 与 `/s` 都是 `/s`
//      （只有**开关型**参数才这么归一，操作数不动；`-1` 是负数不是开关）
//   4) 参数按集合比较：开关收进 flags 集合，不再按字符串位置比
//
// 【一条命令被拆成什么】
//   { exe: 'shutdown', flags: {'/s','/t'}, args: ['0'], raw: '原串' }
//   exe   —— 去掉路径和扩展名的程序名（小写）
//   flags —— 所有开关的集合（`/s` `-s` `/S` 归一后都是 `/s`）
//   args  —— 操作数（`/t 0` 里的 0 归到 args，不算开关）
//
// 【匹配规则的两面性】
//   黑名单（deny）要「真硬」：程序名对上就拦（宁可多拦），
//     规则里写了开关时，那几个开关必须都在命令里（`/s` ≠ `/r`，两个不同的集合）。
//   白名单（allow）要「真窄」：规则里写了开关，命令就**不许带别的动作开关**
//     （只允许 /t /f /c 这类只改「怎么做」、不改「做哪件事」的修饰开关）。
//   规则里没写开关时（如 `taskkill`），只按程序名匹配 —— 跟以前的语义一致，
//   白名单「写 taskkill 就能 kill 任意进程」这条使用者明说的用法不受影响。
//
// 【刻意的取舍：操作数不比】
//   规则里记的是「哪个程序 + 做哪件事」（见 canonicalEntry），
//   参数值（路径、文件名）每天都不一样，拿来比等于没法用。
//   比的是**开关集合**——那才是决定「做哪件事」的东西。

const EXE_EXT = /\.(exe|com|bat|cmd|ps1|vbs|psm1)$/i;

/** 不改变「做哪件事」、只改变「怎么做」的开关。白名单允许命令额外带这些。 */
const MODIFIER_FLAGS = new Set([
  '/t',   // 定时 / 终止时间
  '/f',   // 强制
  '/c',   // 备注
  '/d',   // 原因
  '/m',   // 内存 / 监控间隔
  '/y',   // 同意
  '/q',   // 安静
  '/n',   // 试运行
]);

/**
 * 互斥开关族：同一族里换一个开关，就是**另一件事**。
 *
 * 只有这一族才需要记到「开关」级别 —— 因为只有这里换了开关会变危险：
 *   shutdown /s（关机）→ 使用者点头同意过
 *   shutdown /r（重启）→ 另一件事，白名单不该顺带放行
 *
 * 别的命令（taskkill 的 /im 和 /pid 只是选目标的方式）不属任何族，
 * 记到程序名那一级就够，跟以前的行为一致。
 */
const SWITCH_FAMILIES = {
  shutdown: { '/s': 'shutdown', '/r': 'restart', '/l': 'logoff' },
};

/**
 * 这条命令「做哪件事」的那个关键开关（没有族就返回空串）。
 * 用它来把白名单记到足够窄的粒度：记 exe + 这个开关。
 */
export function keySwitchOf(cmd) {
  const c = typeof cmd === 'string' ? normalizeCommand(cmd) : cmd;
  const fam = SWITCH_FAMILIES[c.exe];
  if (!fam) return '';
  for (const f of c.flags) if (fam[f]) return f;
  return '';
}

/**
 * 记白名单时的规范形式：程序名 + 关键开关。
 *   `taskkill /IM notepad.exe /F` → `taskkill`
 *   `shutdown.exe /s /t 60`      → `shutdown /s`
 *   `FORMAT.COM D:`             → `format`
 */
export function canonicalEntry(cmd) {
  const c = typeof cmd === 'string' ? normalizeCommand(cmd) : cmd;
  if (!c.exe) return '';
  const k = keySwitchOf(c);
  return k ? `${c.exe} ${k}` : c.exe;
}

/** 修饰开关集合（给外部判断用） */
export const MODIFIER_FLAG_LIST = [...MODIFIER_FLAGS];

/** 把一个 token 切成「开关 or 操作数」。 */
function classify(tok) {
  const t = String(tok || '');
  if (!t) return null;
  // 只有单个短横线/斜杠开头且后面还有内容的才算开关；
  // 单独的 `-` 或 `--` 归操作数（那是标准输入/参数终止符，不是开关）。
  if (/^[-\/][^\s]+$/.test(t)) {
    const body = t.slice(1).toLowerCase();
    // `-` 后面如果紧跟数字（-1、-5），那是负数操作数，不是开关。
    if (/^\d/.test(body)) return { kind: 'arg', value: t };
    return { kind: 'flag', value: '/' + body };
  }
  return { kind: 'arg', value: t };
}

/**
 * 拆一条命令。
 * @param {string} raw
 * @returns {{exe:string, flags:Set<string>, args:string[], raw:string}}
 */
export function normalizeCommand(raw) {
  const s = String(raw || '').trim();
  const out = { exe: '', flags: new Set(), args: [], raw: s };
  if (!s) return out;

  // 引号感知的分词：`"C:\Program Files\x.exe" -a "b c"` 不能被空格切开
  const tokens = [];
  let cur = '';
  let quote = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) { quote = null; tokens.push(cur); cur = ''; }
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  if (!tokens.length) return out;

  // 第一个 token 是程序名：去掉路径、剥扩展名、折叠大小写
  let exe = String(tokens[0] || '');
  exe = exe.replace(/^["']|["']$/g, '');
  const slash = Math.max(exe.lastIndexOf('\\'), exe.lastIndexOf('/'));
  if (slash >= 0) exe = exe.slice(slash + 1);
  exe = exe.replace(EXE_EXT, '');
  out.exe = exe.toLowerCase();

  for (let i = 1; i < tokens.length; i++) {
    const c = classify(tokens[i]);
    if (!c) continue;
    if (c.kind === 'flag') out.flags.add(c.value);
    else out.args.push(c.value);
  }
  return out;
}

/**
 * 拆一条规则（白名单/黑名单条目）。
 * 规则里的通配符照旧支持，但只在「程序名」这一段有意义。
 * @returns {{kind:'shell'|'glob', exe:string, flags:Set<string>, args:string[], argsWild:boolean, raw:string}}
 */
export function parseRule(pattern) {
  const s = String(pattern || '').trim();
  const out = { kind: 'shell', exe: '', flags: new Set(), args: [], argsWild: false, raw: s };
  if (!s) return out;

  // 带冒号的老式内部动作串（`kill:*`、`restart:*qq*`）不是 shell 命令，
  // 走原来的整串通配匹配，别拿 shell 规则去拆它。
  if (/^[a-z][a-z0-9_-]*:/i.test(s) && !/\s/.test(s)) {
    out.kind = 'glob';
    return out;
  }

  const tokens = s.split(/\s+/).filter(Boolean);
  if (!tokens.length) { out.kind = 'glob'; return out; }

  const head = String(tokens[0] || '');
  if (/[*?]/.test(head)) {
    // 程序名带通配（如 `diskpart*`）：保留通配语义，但参数照样拆出来
    out.kind = 'glob';
    out.exe = head.toLowerCase();
    for (let i = 1; i < tokens.length; i++) {
      const c = classify(tokens[i]);
      if (!c) continue;
      if (c.kind === 'flag') out.flags.add(c.value);
      else { out.args.push(c.value); if (/[*?]/.test(c.value)) out.argsWild = true; }
    }
    return out;
  }

  let exe = head.replace(EXE_EXT, '');
  out.exe = exe.toLowerCase();
  for (let i = 1; i < tokens.length; i++) {
    const c = classify(tokens[i]);
    if (!c) continue;
    if (c.kind === 'flag') out.flags.add(c.value);
    else { out.args.push(c.value); if (/[*?]/.test(c.value)) out.argsWild = true; }
  }
  return out;
}

/** 程序名匹配：精确相等，或规则侧带通配时按通配比 */
function exeMatch(ruleExe, cmdExe, globKind) {
  if (!ruleExe) return false;
  if (globKind) {
    const esc = ruleExe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('^' + esc.replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$', 'i').test(cmdExe);
  }
  return ruleExe === cmdExe;
}

/**
 * 规则是否命中命令。
 * @param {string|object} rule  规则原文或 parseRule 的结果
 * @param {string|object} cmd   命令原文或 normalizeCommand 的结果
 * @param {'allow'|'deny'} mode
 *        allow —— 白名单：要「窄」。规则写了开关，命令不许带别的动作开关。
 *        deny  —— 黑名单：要「硬」。程序名对上就拦。
 */
export function ruleMatches(rule, cmd, mode = 'allow') {
  const r = typeof rule === 'string' ? parseRule(rule) : rule;
  const c = typeof cmd === 'string' ? normalizeCommand(cmd) : cmd;
  if (!r || !c || !c.exe) return false;

  // 内部动作串（kill:* / restart:*qq*）：跟原来一样整串通配
  if (r.kind === 'glob' && !r.exe) {
    return globWhole(r.raw, c.raw);
  }

  if (!exeMatch(r.exe, c.exe, r.kind === 'glob')) return false;

  // 规则里一个开关都没写 → 只看程序名
  //   deny ：程序名对上就拦（「真硬」：宁可多拦，也不能漏掉 FORMAT.COM 这类变体）
  //   allow：跟老语义一致（写 taskkill 就能 kill 任意进程）
  if (!r.flags.size) return true;

  // 规则写了开关：那几个开关必须都在命令里。
  //   这是「参数按集合比较」——`/s` 和 `/r` 是不同集合，
  //   规则写 `shutdown /s` 就不会命中 `shutdown /r`。
  for (const f of r.flags) if (!c.flags.has(f)) return false;

  if (mode === 'allow') {
    // 白名单要「真窄」：命令不许带规则之外的动作开关。
    // 修饰开关（/t /f /c…）只改「怎么做」，放行 —— 不然 `shutdown /s /t 60`
    // 这种使用者点头同意过的正常用法会被反复拦下。
    for (const f of c.flags) {
      if (r.flags.has(f)) continue;
      if (MODIFIER_FLAGS.has(f)) continue;
      return false;
    }
  }
  return true;
}

/** 整串通配匹配（老式内部动作串走这条） */
function globWhole(pattern, text) {
  const esc = String(pattern || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('^' + esc.replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$', 'i');
  return re.test(String(text || ''));
}

/**
 * 在一张表里找命中的那条规则。
 * @param {string[]} list
 * @param {string|object} cmd
 * @param {'allow'|'deny'} mode
 * @returns {string|null} 命中的规则原文
 */
export function matchRule(list, cmd, mode = 'allow') {
  const c = typeof cmd === 'string' ? normalizeCommand(cmd) : cmd;
  for (const raw of list || []) {
    const pat = String(raw || '').trim();
    if (!pat) continue;
    try {
      if (ruleMatches(pat, c, mode)) return pat;
    } catch { /* 规则写坏了就跳过 */ }
  }
  return null;
}

/** 便于日志/人看的可读形式 */
export function describe(cmd) {
  const c = typeof cmd === 'string' ? normalizeCommand(cmd) : cmd;
  return `${c.exe}${c.flags.size ? ' ' + [...c.flags].sort().join(' ') : ''}${c.args.length ? ' ' + c.args.join(' ') : ''}`;
}
