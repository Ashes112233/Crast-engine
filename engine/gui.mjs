// Gui —— 「手」（鼠标 / 键盘 / 窗口）。
//
// 以前她只能开软件、截图写字，不能真的去点：按钮看得见却按不了，
// 于是「帮我关掉那个弹窗」「把这段文字粘进去」这类事她只能干瞪眼。
// 这一层把鼠标、键盘、窗口三个控制器补齐，她操作电脑才算完整。
//
// 规矩：
//   · 全程本机 user32 / Windows.Forms，不联网、不装东西、不依赖外部工具
//   · 坐标一律用屏幕物理像素（与截图那套 VirtualScreen 一致），
//     包含 DPI 缩放，不用操心缩放比例
//   · 每个动作都是「一次调用一件事」，方便她在 ⟦action⟧ 里一步一步编排
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { PS, PS_UTF8 } from './env.mjs';
import { log } from './store.mjs';

const execFileP = promisify(execFile);

/** PS 脚本走 -EncodedCommand（Base64 UTF-16LE）：不用管命令行怎么解析，也不会有编码坑。
 *  注意它只管「进」不管「出」——输出还是 GBK，所以每个脚本开头都要带 PS_UTF8。 */
function encoded(script) {
  return Buffer.from(PS_UTF8 + script, 'utf16le').toString('base64');
}

/** 跑一段 PS，取它最后印出来的 JSON */
async function runPs(script, timeout = 20000) {
  let stdout;
  try {
    ({ stdout } = await execFileP(PS(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(script)],
      { timeout, windowsHide: true, maxBuffer: 1024 * 1024 * 4 }));
  } catch (e) {
    // DSH_GUI_DEBUG=1 时把 PowerShell 的原始报错打出来。
    // 没有这个开关，UIA 脚本一旦失败就只剩「读不到控件」四个字，
    // 分不清是程序自绘还是脚本本身挂了（2026-11-08 踩过）。
    if (process.env.DSH_GUI_DEBUG) {
      console.error('[gui:ps]', String(e?.stderr || e?.message || e).slice(0, 1500));
    }
    throw e;
  }
  const txt = String(stdout || '').trim();
  if (process.env.DSH_GUI_DEBUG) console.error('[gui:ps] 原始输出:', txt.slice(0, 700) || '(空)');
  // 以前只从「最后一个 { 或 [」开始截：单个小 JSON 没问题，
  // 但 UIA 控件树是一个包含几十个内嵌对象的大 JSON —— lastIndexOf('{') 落在
  // 最后一个控件的开头，截出来必然 parse 失败，上层还以为「窗口是空的」。
  // 现在从最早的那个起始符开始试，逐个候选解析，第一个能 parse 的就是它。
  const first = txt.search(/[{[]/);
  const starts = [...new Set([0, first, txt.lastIndexOf('{'), txt.lastIndexOf('[')]
    .filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
  for (const s of starts) {
    try { return JSON.parse(txt.slice(s)); } catch { /* 试下一个起点 */ }
  }
  if (process.env.DSH_GUI_DEBUG) console.error('[gui:ps] JSON 解析失败，返回空结果');
  return { ok: true };
}

// 公共前奏：把 user32 的 mouse_event / keybd_event 挂进来，供后面调用
const USER32_PRELUDE = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$k = Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint dt, int ex);
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte sc, uint fl, int ex);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
'@ -Name U -Namespace Dsh -PassThru
`.trim();

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };

/** 鼠标挪到某处 */
export async function moveTo(x, y) {
  const script = `${USER32_PRELUDE}
[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new(${num(x)}, ${num(y)})
'{"ok":true}'
`;
  await runPs(script);
  log('gui', `鼠标移到 (${num(x)}, ${num(y)})`);
  return { ok: true, message: `鼠标挪到了 (${num(x)}, ${num(y)})` };
}

/**
 * 点一下。
 * @param {string} button left | right | middle
 * @param {number} times  1 单击 / 2 双击
 */
export async function click(x, y, { button = 'left', times = 1 } = {}) {
  const down = { left: 0x0002, right: 0x0008, middle: 0x0020 }[String(button).toLowerCase()] ?? 0x0002;
  const up = { left: 0x0004, right: 0x0010, middle: 0x0040 }[String(button).toLowerCase()] ?? 0x0004;
  const n = Math.max(1, Math.min(3, Number(times) || 1));
  const script = `${USER32_PRELUDE}
$x = ${num(x)}; $y = ${num(y)}
[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new($x, $y)
Start-Sleep -Milliseconds 60
1..${n} | % {
  $k::mouse_event(${down}, 0, 0, 0, 0)
  Start-Sleep -Milliseconds 40
  $k::mouse_event(${up}, 0, 0, 0, 0)
  Start-Sleep -Milliseconds 40
}
'{"ok":true}'
`;
  await runPs(script);
  log('gui', `点击 (${num(x)}, ${num(y)}) ${button} ×${n}`);
  return { ok: true, message: `在 (${num(x)}, ${num(y)}) ${n === 2 ? '双击' : '点击'}了` };
}

/** 拖：从起点按住拖到终点 */
export async function drag(x1, y1, x2, y2) {
  const script = `${USER32_PRELUDE}
[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new(${num(x1)}, ${num(y1)})
$k::mouse_event(0x0002, 0, 0, 0, 0)
Start-Sleep -Milliseconds 80
[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new(${num(x2)}, ${num(y2)})
Start-Sleep -Milliseconds 80
$k::mouse_event(0x0004, 0, 0, 0, 0)
'{"ok":true}'
`;
  await runPs(script);
  return { ok: true, message: `从 (${num(x1)}, ${num(y1)}) 拖到了 (${num(x2)}, ${num(y2)})` };
}

/** 滚轮：正数向上，负数向下 */
export async function wheel(delta = -120) {
  const script = `${USER32_PRELUDE}
$k::mouse_event(0x0800, 0, 0, ${num(delta)}, 0)
'{"ok":true}'
`;
  await runPs(script);
  return { ok: true, message: '滚了一下滚轮' };
}

/** 组合键：「ctrl+c」「alt+tab」「alt+f4」「alt+n」之类 */
export async function hotkey(combo) {
  const parts = String(combo || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { ok: false, error: '没给按键' };
  const script = `${USER32_PRELUDE}
[System.Windows.Forms.SendKeys]::SendWait('${toSendKeys(parts)}')
'{"ok":true}'
`;
  await runPs(script);
  log('gui', `按键 ${combo}`);
  return { ok: true, message: `按了 ${combo}` };
}

// 修饰键/按键 → SendKeys 记号（2026-10-31 收尾优化：补齐 del/esc/方向键等常用键，
// 并把这个纯映射导出去给 selftest 断言 —— 发真实按键有副作用，测试只测映射、不真按键）。
const SENDKEY_MAP = {
  ctrl: '^', control: '^', alt: '%', shift: '+',
  win: '^{ESC}',           // SendKeys 没有单独的 Win 键；沿用旧的 Alt+Esc 行为
  enter: '~', return: '~',
  esc: '{ESC}', escape: '{ESC}',
  tab: '{TAB}', space: ' ',
  backspace: '{BACKSPACE}', bs: '{BACKSPACE}',
  del: '{DEL}', delete: '{DEL}',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  home: '{HOME}', end: '{END}',
  pageup: '{PGUP}', pagedown: '{PGDN}',
  insert: '{INSERT}', ins: '{INSERT}',
  printscreen: '{PRTSC}', prtsc: '{PRTSC}',
};

/** 修饰键/按键 → SendKeys 记号（导出：只做纯映射，不真按键） */
export function toSendKeys(parts) {
  const out = parts.map((p) => {
    const k = String(p ?? '').trim().toLowerCase();
    if (SENDKEY_MAP[k]) return SENDKEY_MAP[k];
    if (k.length === 1) {
      // SendKeys 里 + ^ % ~ ( ) { } [ ] 有特殊含义，单字符要先转义
      return /[+^%~(){}[\]]/.test(k) ? `{${k}}` : k;
    }
    return `{${k.toUpperCase()}}`;
  });
  return out.join('').replace(/'/g, "''");
}

/** 往当前焦点窗口里敲字。中文走剪贴板粘贴，避免输入法/编码各种坑。 */
export async function typeText(text) {
  const t = String(text || '');
  if (!t) return { ok: false, error: '没有要输入的内容' };
  const hasWide = /[^\x00-\x7F]/.test(t);
  const script = hasWide
    // 中文（或有全角字符）：先放进剪贴板再粘贴 —— SendKeys 对 Unicode 不可靠
    ? `${USER32_PRELUDE}
Set-Clipboard -Value ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(t, 'utf8').toString('base64')}')))
Start-Sleep -Milliseconds 100
[System.Windows.Forms.SendKeys]::SendWait('^v')
'{"ok":true}'
`
    : `${USER32_PRELUDE}
[System.Windows.Forms.SendKeys]::SendWait('${String(t).replace(/([+^%~(){}[\]])/g, '{$1}').replace(/'/g, "''")}')
'{"ok":true}'
`;
  await runPs(script, 30000);
  log('gui', `输入了 ${t.length} 个字`);
  return { ok: true, message: `输入了 ${t.length} 个字` };
}

/** 当前有哪些看得见的窗口（她要操作谁，得先知道谁在屏幕上） */
export async function windows() {
  const script = `
$ErrorActionPreference='Stop'
$list = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } |
  ForEach-Object { [pscustomobject]@{ pid=$_.Id; name=$_.ProcessName; title=$_.MainWindowTitle } }
$list | ConvertTo-Json -Compress -Depth 3
`;
  const { stdout } = await execFileP(PS(),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(script)],
    { timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 * 8 });
  const txt = String(stdout || '').trim();
  const i = txt.indexOf('[');
  const j = txt.indexOf('{');
  const k = (i >= 0 && (j < 0 || i < j)) ? i : j;
  if (k < 0) return [];
  try {
    const v = JSON.parse(txt.slice(k));
    const arr = Array.isArray(v) ? v : [v];
    return arr.filter((w) => w && w.title).map((w) => ({ pid: num(w.pid), name: w.name || '', title: w.title || '' }));
  } catch { return []; }
}

/** 把某个窗口提到最前面（按标题模糊找，中文标题也找得到） */
export async function focusWindow(title) {
  const t = String(title || '').trim();
  if (!t) return { ok: false, error: '没说是哪个窗口' };
  const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName Microsoft.VisualBasic
$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(t, 'utf8').toString('base64')}'))
$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "*$($t.Replace('[','[]').Replace('*','[*]').Replace('?','[?]'))*" } | Select-Object -First 1
if ($p) { [Microsoft.VisualBasic.Interaction]::AppActivate($p.Id) | Out-Null; Start-Sleep -Milliseconds 250 }
if ($p) { '{"ok":true,"title":"' + $p.MainWindowTitle.Replace('"','') + '"}' } else { '{"ok":false}' }
`;
  const r = await runPs(script);
  if (!r.ok) {
    return { ok: false, error: `没找到标题含「${t}」的窗口（也许它还没打开，或标题不完全匹配）` };
  }
  log('gui', `窗口置顶：${r.title || t}`);
  return { ok: true, message: `把「${r.title || t}」提到前面了` };
}

/**
 * 关窗口（2026-10-31 收尾优化）：先切到目标窗口，再按 Alt+F4。
 *
 * 为什么不直接 taskkill：记事本这类窗口有未保存内容时，Alt+F4 会正常弹「是否保存」——
 * 这是模型能看见、能接着处理的正常流程；taskkill /F 是硬杀，会丢数据（「不保存直接关闭」
 * 要的是「按不保存」，不是「把进程炸掉」）。
 * 弹保存框后紧接着用 key:alt+n 选「不保存」（中文 Windows 的按钮加速键），key:alt+s 选保存。
 *
 * @param {string} [title] 窗口标题（模糊匹配）；不传 = 关当前前台窗口
 */
export async function closeWindow(title = '') {
  const t = String(title || '').trim();
  if (t) {
    const f = await focusWindow(t);
    if (!f.ok) {
      // 标题对不上别死磕：多半是外语/无标题窗口（Win11 记事本标题是「无标题 - Notepad」）。
      // 直接提示模型走「关当前前台窗口」那条路，比反复猜标题有用。
      return {
        ok: false,
        error: `没找到标题含「${t}」的窗口（它可能就在前台、只是标题不含这几个字）。`
          + '可以直接用 key:alt+f4 关当前前台窗口；不确定是谁就先 window:list 看一眼。',
      };
    }
  }
  const script = `${USER32_PRELUDE}
[System.Windows.Forms.SendKeys]::SendWait('%{F4}')
'{"ok":true}'
`;
  await runPs(script);
  log('gui', `关窗口${t ? `：${t}` : '（前台窗口）'}`);
  return {
    ok: true,
    message: `按了 Alt+F4 关${t ? `「${t}」` : '当前窗口'}；`
      + '如果弹出「是否保存」，用 key:alt+n 选不保存、key:alt+s 选保存。',
  };
}

// ---------- UI Automation：打开软件之后，能「读懂」窗口里有什么 ----------
//
// 之前的应用操作只有「打开」+ 盲点坐标：模型看不见窗口里写着什么、哪个按钮叫啥，
// 只能靠截图猜坐标，于是使用者一句「帮我在 XX 里搜一下」她多半就卡在打开那一步。
// 这里用 Windows 自带的 UIAutomationClient 读控件树（Name / 类型 / 中心坐标），
// 让「打开 → 读窗口 → 按名字点 → 输入 → 再读结果」成为闭环。
//
// 诚实降级是硬要求：Electron / 自绘界面 / 游戏窗口常常给不出控件树，
// 这时必须如实说「读不到控件」，让模型改走 see:screen 看屏幕 + mouse:click 坐标，
// 绝不能编一个「窗口里写着…」出来。
const UIA_PRELUDE = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$fg = Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
'@ -Name Fg -Namespace DshUia -PassThru
$root = [System.Windows.Automation.AutomationElement]::RootElement
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.Condition]::TrueCondition
`.trim();

/** 定位窗口：给了标题就在顶层窗口里模糊找，没给就取当前前台窗口。PS 里注入 base64 防中文/引号炸掉 */
function uiaLocate(title) {
  const b64 = Buffer.from(String(title || ''), 'utf8').toString('base64');
  return `
$title = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
$win = $null
if ($title -ne '') {
  $wins = $root.FindAll($TS::Children, $CT)
  foreach ($w in $wins) { if ($w.Current.Name -like ("*" + $title + "*")) { $win = $w; break } }
} else {
  $h = $fg::GetForegroundWindow()
  if ($h -ne [IntPtr]::Zero) { $win = [System.Windows.Automation.AutomationElement]::FromHandle($h) }
}
if ($null -eq $win) { '{"ok":false,"error":"没找到窗口（可能还没打开，或标题对不上）"}'; exit }
`;
}

/**
 * 读窗口里的文字与可点控件。
 * @returns {{ok:boolean, title?:string, text?:string, controls?:Array, error?:string}}
 */
export async function readWindow(title = '', { maxControls = 70 } = {}) {
  const script = `${UIA_PRELUDE}
${uiaLocate(title)}
$all = $win.FindAll($TS::Descendants, $CT)
$out = New-Object System.Collections.ArrayList
$lines = New-Object System.Collections.ArrayList
foreach ($e in $all) {
  if ($out.Count -ge ${Math.max(1, Math.min(200, num(maxControls) || 70))}) { break }
  try { $c = $e.Current } catch { continue }
  if ($c.IsOffscreen) { continue }
  $n = [string]$c.Name
  if ([string]::IsNullOrWhiteSpace($n)) { continue }
  if ($n.Length -gt 160) { $n = $n.Substring(0,160) }
  # 有些窗口（实测 QQ）会给 BoundingRectangle 返回 NaN / Infinity，
  # [int] 一转就把整段 PS 脚本炸掉 —— 那个控件跳过就好，别让一个坏控件毁掉整棵树。
  $x = 0; $y = 0; $hasRect = $false
  try {
    $r = $c.BoundingRectangle
    if (-not ([double]::IsNaN($r.X) -or [double]::IsNaN($r.Y) -or [double]::IsNaN($r.Width) -or [double]::IsNaN($r.Height))) {
      $x = [int]($r.X + $r.Width / 2); $y = [int]($r.Y + $r.Height / 2)
      $hasRect = ($r.Width -gt 0 -and $r.Height -gt 0)
    }
  } catch { $hasRect = $false }
  [void]$out.Add([pscustomobject]@{ name=$n; type=$c.ControlType.ProgrammaticName.Replace('ControlType.',''); x=$x; y=$y })
  if ($hasRect) { [void]$lines.Add($n) }
}
@{ ok=$true; title=$win.Current.Name; count=$out.Count; text=(($lines | Select-Object -Unique) -join ' | '); controls=@($out) } | ConvertTo-Json -Compress -Depth 5
`;
  try {
    const r = await runPs(script, 30000);
    if (!r?.ok) return { ok: false, error: r?.error || '读不到这个窗口' };
    // runPs 解析不出 JSON 时会兜底回 {ok:true} —— 那是「没读到」，不是「窗口里没控件」。
    // 两种情况的处置完全不同，混为一谈会让模型把脚本故障说成「这个程序是自绘界面」。
    if (!Array.isArray(r.controls)) {
      return { ok: false, error: '这次没读到窗口控件（脚本没给出有效结果）；改用 see:screen 看屏幕，或稍后重试。' };
    }
    const controls = r.controls;
    // 控件树为空 = 这个程序是自绘界面 / 不给 UIA。如实说，别让模型以为「窗口是空的」。
    if (!controls.length) {
      return { ok: true, title: r.title || '', text: '', controls: [],
        degraded: true, error: '这个窗口没给出可读的控件文字（自绘界面或权限限制）；改用 see:screen 看屏幕、mouse:click 点坐标。' };
    }
    log('gui', `读窗口「${r.title}」：${controls.length} 个控件`);
    // QQ / 桌宠这类自绘界面只给一两个壳控件，别让模型以为「窗口里就这些」——
    // 明说读不全，并给出替代办法。
    const degraded = controls.length < 3;
    return { ok: true, title: r.title || '', text: String(r.text || '').slice(0, 3000), controls, degraded,
      ...(degraded ? { hint: '这个窗口大部分内容读不出来（自绘界面）；配合 see:screen 看屏幕、mouse:click 点坐标更靠谱。' } : {}) };
  } catch (e) {
    return { ok: false, error: `读窗口控件失败（这台机器上 UIAutomation 可能不可用）：${String(e.message).slice(0, 160)}；改用 see:screen 看屏幕。` };
  }
}

/** 按控件名字点一下：优先走 InvokePattern，不行再用控件中心坐标点。 */
export async function clickControl(name, title = '') {
  const n = String(name || '').trim();
  if (!n) return { ok: false, error: '没说要点哪个控件' };
  const b64 = Buffer.from(n, 'utf8').toString('base64');
  const script = `${UIA_PRELUDE}
${uiaLocate(title)}
$needle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
$all = $win.FindAll($TS::Descendants, $CT)
$hit = $null
foreach ($e in $all) { if ($e.Current.Name -eq $needle) { $hit = $e; break } }
if ($null -eq $hit) { foreach ($e in $all) { if ($e.Current.Name -like ("*" + $needle + "*")) { $hit = $e; break } } }
if ($null -eq $hit) { '{"ok":false,"error":"窗口里没找到叫这个的控件"}'; exit }
$p = $null
if ($hit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
  $p.Invoke()
  '{"ok":true,"how":"invoke"}'; exit
}
$r = $hit.Current.BoundingRectangle
if ($r.Width -le 0 -or $r.Height -le 0) { '{"ok":false,"error":"这个控件没有可点的位置"}'; exit }
[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new([int]($r.X + $r.Width/2), [int]($r.Y + $r.Height/2))
Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint dt, int ex);
'@ -Name M -Namespace DshUia | Out-Null
[DshUia.M]::mouse_event(0x0002,0,0,0,0); [DshUia.M]::mouse_event(0x0004,0,0,0,0)
'{"ok":true,"how":"coordinate"}'
`;
  try {
    const r = await runPs(script, 30000);
    if (!r?.ok) return { ok: false, error: r?.error || `没点到「${n}」` };
    log('gui', `点控件「${n}」（${r.how}）`);
    return { ok: true, message: `点了「${n}」` };
  } catch (e) {
    return { ok: false, error: `点控件失败：${String(e.message).slice(0, 140)}` };
  }
}

/** 往指定名字的输入框里写文字（ValuePattern 优先；不支持就聚焦后用已有 type: 兜底） */
export async function setControlValue(name, text, title = '') {
  const n = String(name || '').trim();
  const v = String(text ?? '');
  if (!n) return { ok: false, error: '没说要填哪个输入框' };
  const b64n = Buffer.from(n, 'utf8').toString('base64');
  const b64v = Buffer.from(v, 'utf8').toString('base64');
  const script = `${UIA_PRELUDE}
${uiaLocate(title)}
$needle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64n}'))
$val = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64v}'))
$all = $win.FindAll($TS::Descendants, $CT)
$hit = $null
foreach ($e in $all) { if ($e.Current.Name -eq $needle -and $e.Current.IsKeyboardFocusable) { $hit = $e; break } }
if ($null -eq $hit) { foreach ($e in $all) { if ($e.Current.Name -like ("*" + $needle + "*") -and $e.Current.IsKeyboardFocusable) { $hit = $e; break } } }
if ($null -eq $hit) { '{"ok":false,"error":"没找到这个输入框"}'; exit }
$p = $null
if ($hit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
  $p.SetValue($val)
  '{"ok":true,"how":"value"}'; exit
}
$hit.SetFocus()
'{"ok":false,"how":"focused","error":"这个输入框不支持直接设值，已经聚焦；接着用 type:内容 输入"}'
`;
  try {
    const r = await runPs(script, 30000);
    if (!r?.ok) {
      // focused 是一种「半个成功」：让上层接着 type:，别把话写成「输入失败」
      return { ok: false, focused: !!r?.how, error: r?.error || `没能把内容填进「${n}」` };
    }
    log('gui', `填输入框「${n}」`);
    return { ok: true, message: `往「${n}」里写了 ${v.length} 个字` };
  } catch (e) {
    return { ok: false, error: `填输入框失败：${String(e.message).slice(0, 140)}` };
  }
}
