// AppResolver —— 「一个名字/一条网址，到底该开哪个」的唯一裁决处（2026-11-08）
//
// 以前这件事散在两处，而且互相打架：
//   · action.planForTask 里有一份 WEBSITE_ALIAS，只对「打开XX」这一种句型生效；
//   · 模型自己写 ⟦action: open:url:https://music.163.com⟧ 时没人管，
//     明明本机装着网易云客户端，她还是去开了网页版。
// 现在所有入口（规则层预判、模型指令、/action、提示词说明）都问这里。
//
// 使用者的规矩：**同一个应用既有本机软件又有网页版时，优先用本机软件。**
// 这条不是硬编码的 if，而是配置里的一个开关（appRoutes.preferInstalled），
// 网页别名、网址→软件的反查、只走网页的例外名单也都在配置里，换台机器改 soul.json 即可。
//
// 优先级（默认）：本机已装软件 > 网页版 > 联网搜官网
//   · 输入是网址 → 先按 host 反查有没有对应的本机软件，有就改开软件；
//   · 输入是名字 → 先查 apps.mjs 的软件索引（登记 + 自动扫描 + D:\软件 等目录）；
//   · 都没有 → 才用网页别名；连别名都没有 → 交给联网搜索找官网。
//
// 「保留接口」：加新的解析来源用 registerProvider(fn)，fn 返回 decision 或 null；
// 所有 provider 按注册顺序问，谁先给出答案谁说话。内置这条只是默认 provider。
import { soulTracked, log } from './store.mjs';
import * as apps from './apps.mjs';

/** 归一化：小写、去空格与常见分隔符 —— 和 apps.mjs 用同一套口径 */
export const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_（）()·！!、]/g, '');

// 内置的「最小常识」。故意只有几条：真正该认得哪些站点由使用者往 soul.json 里加，
// 代码不替他决定他装了什么、常去哪儿。
const DEFAULT_SITES = {
  'b站': 'https://www.bilibili.com', 'bilibili': 'https://www.bilibili.com', '哔哩哔哩': 'https://www.bilibili.com',
  '腾讯视频': 'https://v.qq.com', '爱奇艺': 'https://www.iqiyi.com', '优酷': 'https://youku.com',
  '网易云音乐': 'https://music.163.com', '网易云': 'https://music.163.com', 'qq音乐': 'https://y.qq.com',
  '百度': 'https://www.baidu.com', '知乎': 'https://www.zhihu.com', '微博': 'https://weibo.com',
  '淘宝': 'https://www.taobao.com', '京东': 'https://www.jd.com', '抖音': 'https://www.douyin.com',
  '贴吧': 'https://tieba.baidu.com', '豆瓣': 'https://www.douban.com', '小红书': 'https://www.xiaohongshu.com',
  'github': 'https://github.com', 'csdn': 'https://www.csdn.net', '掘金': 'https://juejin.cn',
  '虎牙': 'https://www.huya.com', '斗鱼': 'https://www.douyu.com', '必应': 'https://www.bing.com',
};
// 网址 → 本机软件名。给的是 URL、但本机装了客户端时，用来把 decision 翻成 app。
const DEFAULT_HOST_APPS = {
  'bilibili.com': 'B站', 'music.163.com': '网易云音乐', 'y.qq.com': 'QQ音乐',
  'douyin.com': '抖音', 'v.qq.com': '腾讯视频', 'iqiyi.com': '爱奇艺',
  'zhihu.com': '知乎', 'weibo.com': '微博', 'taobao.com': '淘宝', 'jd.com': '京东',
  'github.com': 'GitHub', 'csdn.net': 'CSDN', 'juejin.cn': '掘金',
};

const DEFAULTS = {
  preferInstalled: true,
  searchFallback: true,
  sites: {},        // 追加/覆盖网页别名：{ 名字: 网址 }
  hostApps: {},     // 追加/覆盖网址反查：{ host: 软件名 }
  webOnly: [],      // 明确只走网页的名字（例如某些纯 SaaS）
  appFirst: [],     // 即使没索引到也强制按软件名去开的名字（使用者自己担保装了）
};

export function cfg() {
  const raw = soulTracked()?.appRoutes || {};
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return {
    preferInstalled: raw.preferInstalled === undefined ? DEFAULTS.preferInstalled : !!raw.preferInstalled,
    searchFallback: raw.searchFallback === undefined ? DEFAULTS.searchFallback : !!raw.searchFallback,
    sites: { ...DEFAULT_SITES, ...obj(raw.sites) },
    hostApps: { ...DEFAULT_HOST_APPS, ...obj(raw.hostApps) },
    webOnly: Array.isArray(raw.webOnly) ? raw.webOnly.map(norm) : [],
    appFirst: Array.isArray(raw.appFirst) ? raw.appFirst.map((s) => String(s)) : [],
  };
}

/** 扫出来的「已安装软件」里有不少其实是卸载程序/安装器，不能拿它当「装了客户端」 */
const NOT_A_REAL_APP = /(unins|uninstall|setup|installer|crash|report|updater|helper|readme|手册|帮助|卸载|修复)/i;
function installed(name) {
  let hit = null;
  try { hit = apps.find(name); } catch { return null; }
  if (!hit?.target) return null;
  if (NOT_A_REAL_APP.test(pathTail(hit.target))) return null;
  return hit;
}
const pathTail = (p) => String(p || '').split(/[\\/]/).pop() || '';

function hostOf(url) {
  const m = String(url || '').match(/^(?:https?:\/\/)?(?:www\.)?([^/:?#]+)/i);
  return m ? m[1].toLowerCase() : '';
}
const looksLikeUrl = (s) => /^(https?:\/\/|www\.)/i.test(String(s || '').trim());
function fullUrl(s) {
  const t = String(s || '').trim();
  return /^www\./i.test(t) ? `https://${t}` : t;
}

/** 在 sites 里按名字找网页版（全等优先，再包含） */
function siteFor(name) {
  const c = cfg();
  const n = norm(name);
  if (!n) return null;
  const keys = Object.keys(c.sites);
  const k = keys.find((x) => norm(x) === n)
    || keys.find((x) => norm(x).includes(n) || (n.includes(norm(x)) && norm(x).length >= 2));
  return k ? { name: k, url: c.sites[k] } : null;
}

/** 扩展点：以后要接「注册表 App Paths」「运行中的窗口」「商店应用」都注册到这里 */
const PROVIDERS = [];
export function registerProvider(fn) {
  if (typeof fn === 'function') PROVIDERS.push(fn);
  return () => {
    const i = PROVIDERS.indexOf(fn);
    if (i >= 0) PROVIDERS.splice(i, 1);
  };
}

/**
 * 统一裁决。同步、纯查询（不联网、不启动进程），规则层预判也用它。
 * @returns {{kind:'app'|'web'|'search', input, name, target?, url?, query?, why, candidates, preferInstalled}}
 */
export function resolve(input, opts = {}) {
  const raw = String(input || '').trim().replace(/[「」『』"']/g, '');
  const c = cfg();
  const prefer = opts.preferInstalled === undefined ? c.preferInstalled : !!opts.preferInstalled;
  const base = { input: raw, preferInstalled: prefer, candidates: {} };

  // 自定义 provider 优先（异步的另走 resolveDeep）
  for (const p of PROVIDERS) {
    try {
      const d = p(raw, { ...base, cfg: c });
      if (d) return d;
    } catch { /* 一个来源坏了不该让整条链路瘫掉 */ }
  }

  if (!raw) return { ...base, kind: 'search', name: '', query: '', why: '没给名字' };

  // ---- 输入是网址：反查 host 有没有对应的本机软件 ----
  if (looksLikeUrl(raw)) {
    const url = fullUrl(raw);
    const host = hostOf(url);
    const appName = Object.entries(c.hostApps).find(([h]) => host === h || host.endsWith(`.${h}`))?.[1] || '';
    const app = prefer && appName ? installed(appName) : null;
    base.candidates = { web: url, app: app ? app.name : '' };
    if (app) {
      return { ...base, kind: 'app', name: app.name, target: app.target, url,
        why: `这个网址对应「${app.name}」，本机装着客户端，按软件优先开客户端` };
    }
    return { ...base, kind: 'web', name: appName || host, url,
      why: appName ? `本机没找到「${appName}」客户端，走网页版` : '这是网址、也没对应的本机软件，走浏览器' };
  }

  // ---- 输入是名字 ----
  const n = norm(raw);
  const webOnly = c.webOnly.includes(n);
  const site = siteFor(raw);
  const forced = c.appFirst.find((x) => norm(x) === n);
  let app = (prefer && !webOnly) ? installed(raw) : null;
  if (!app && forced) app = { name: forced, target: forced, source: 'appFirst' };
  base.candidates = { app: app?.name || '', web: site?.url || '' };

  if (app) {
    return { ...base, kind: 'app', name: app.name, target: app.target, url: site?.url || '',
      why: `本机已装「${app.name}」，按软件优先用客户端${site ? '（也有网页版，但没用）' : ''}` };
  }
  if (site) {
    return { ...base, kind: 'web', name: site.name, url: site.url,
      why: webOnly ? '这个名字被标成只走网页' : '本机没装对应软件，用网页版' };
  }
  if (c.searchFallback) {
    return { ...base, kind: 'search', name: raw, query: `${raw} 官网`,
      why: '本机没有这个软件、也没有登记网页版，联网找一下官网' };
  }
  return { ...base, kind: 'app', name: raw, target: raw,
    why: '没查到索引，按软件名原样交给启动器试一次' };
}

/**
 * 异步深解析：同步裁决之上，再允许 provider 联网/查窗口补充。
 * 目前唯一的内置补充是「search 回退」——真去搜一下，把第一条结果当网页版地址。
 */
export async function resolveDeep(input, opts = {}) {
  const d = resolve(input, opts);
  if (d.kind !== 'search' || !opts.online) return d;
  try {
    const web = await import('./web.mjs');
    const hits = await web.search(d.query, 3);
    if (!hits.length) return { ...d, why: `${d.why}；联网也没搜到` };
    return { ...d, kind: 'web', url: hits[0].url, name: d.name,
      why: `${d.why}；搜到 ${hits[0].title}` };
  } catch (e) {
    log('appresolver', `联网找官网失败：${e.message}`);
    return d;
  }
}

/** 给系统提示词的一句话规则（不放软件清单：清单靠 app:list 按需查，免得把预算吃光） */
export function brief() {
  const c = cfg();
  return c.preferInstalled
    ? '【有软件就别开网页】要打开或用某个应用时，一律写 ⟦action: app:open:名字⟧（或直接把网址交给它）；'
      + '我会自己查本机装没装客户端，装了就开软件，没装才用网页版。别自己拼 open:url 去开网页版。'
      + '不确定本机有哪些软件，先用 ⟦action: app:list⟧ 看一眼。'
    : '【打开应用】用 ⟦action: app:open:名字⟧；当前配置是网页版优先。';
}

/** 给 /status 与排错看：配置摘要 + 几个例子的实际裁决 */
export function status(examples = []) {
  const c = cfg();
  const names = examples.length ? examples : ['B站', '网易云音乐', '知乎'];
  return {
    preferInstalled: c.preferInstalled,
    searchFallback: c.searchFallback,
    webOnly: c.webOnly,
    sites: Object.keys(c.sites).length,
    hostApps: Object.keys(c.hostApps).length,
    providers: PROVIDERS.length,
    examples: names.map((n) => {
      const d = resolve(n);
      return { input: n, kind: d.kind, name: d.name, target: d.target || d.url || d.query || '', why: d.why };
    }),
  };
}
