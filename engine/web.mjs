// web —— 联网「获取知识」的唯一通道（纯抓取，绝不涉及推理）。
//
// 边界很重要：
//   ✅ 允许：搜索引擎查询、抓取网页正文、百科/公开资料读取
//   ❌ 禁止：调用任何云端大模型、把本机数据发给第三方模型、任何计费 API
//           以及一切不法内容（赌博、色情、毒品、枪支、诈骗、暴恐、盗版种子等，
//           见下方 BLOCKED_*——使用者 2026-10-27 定的红线，域名/URL/查询词/结果四层全拦）
// 推理永远在本机 Ollama 完成（见 llm.mjs 的 localOnly 守卫）。
// 抓回来的素材会交给 belief.mjs 过「明辨是非」关，够格才进记忆。
import { soul, log, soulTracked } from './store.mjs';
import { wrap as wrapUntrusted } from './injection.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TIMEOUT = 20000;

// ---------- 学习护栏：不浏览不法网站 ----------
// 域名层：命中这些模式的站点一律不去（宁可漏学，不可踩线）
const BLOCKED_HOST = /(?:porn|sex[0-9a-z-]{0,3}|hentai|jav[a-z0-9-]*|xxx|adult(?:tube|video|site)?|nude|naked|erotic|escort|hookup|casino|bet(?:ting|365|way)?[0-9a-z-]*|poker|slots?|gambl|lottery-[a-z]+|drug[s]?[0-9a-z-]*|weed|heroin|meth|coke|cannabis|darknet|tor2web|onion\.(?:to|city|link)|piratebay|1337x|torrentz|kickass|isohunt|rarbg|limetorrent|nyaa|w14|thepirate|warez|keygen|crack-?download|fullcrack|leak-?porn|sext|onlyfans|stripchat|chaturbate|myfreecam)/i;
// 文字层：查询词、URL 路径、结果标题里出现这些就拦（中文为主，覆盖常见不法类别）
const BLOCKED_TEXT = /(色情|色图|色站|裸聊|裸照|成人电影|激情视频|无码|有码资源|约炮|援交|赌博|赌球|赌局|赌资|博彩|赌场|外围投注|毒品|吸毒|冰毒|海洛因|大麻|摇头丸|K粉|罂粟|枪支|买枪|枪械交易|弹药|管制刀具|炸药|爆炸装置|诈骗|洗钱|假钞|伪造证件|办假证|假发票|黑客入侵教程|病毒样本|勒索软件|DDoS攻击|盗号|钓鱼网站|外挂|私服|盗版资源|磁力下载|种子下载|暴恐|暴乱|枪击教程|人口贩卖|代孕买卖|人体器官交易)/;

/** 返回被拦截的原因（没拦到返回 null）。extraBlocked 来自 soul.json web.safety */
export function blockedWhy(text = '') {
  const s = String(text || '');
  const extra = soulTracked()?.web?.safety?.extraBlockedKeywords || [];
  let m = s.match(BLOCKED_TEXT);
  if (m) return `不法内容关键词「${m[1]}」`;
  try {
    const u = new URL(s);
    m = u.hostname.match(BLOCKED_HOST);
    if (m) return `不合规域名「${u.hostname}」`;
    // 2026-11-08 补：以前只查 hostname，路径里明晃晃写着 /porn/ 的 URL 会漏过去。
    // 行动层开放了 web:read:任意网址，这一层必须跟着补上。
    m = decodeURIComponent(u.pathname || '').match(BLOCKED_HOST);
    if (m) return `不合规网址路径「${m[0]}」`;
  } catch {
    // 不是网址 = 搜索词或一段普通文字。这里**不要**拿 BLOCKED_HOST 去套整串：
    // 里面有 coke / slots / xxx 这类短词，套在「Python slots 用法」上会误伤正常查询。
    // 搜索词的不法内容由上面的中文文字层 + 搜索引擎自身的安全过滤兜着。
  }
  for (const k of extra) {
    if (k && s.includes(k)) return `使用者追加的屏蔽词「${k}」`;
  }
  return null;
}

/**
 * 2026-11-08：行动层开放了 web:read:任意网址，得顺手把「读本机/内网」这条路堵死。
 * 以前 web.mjs 只被自主学习调用（话题由代码拼），模型碰不到 URL；现在模型自己能写 URL，
 * 不拦的话一句 ⟦action: web:read:http://127.0.0.1:3099/...⟧ 就把联网查询变成了本机服务探针。
 */
function localHostWhy(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return '空地址';
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return '本机回环地址';
  if (/^127\.|^0\.|^10\.|^169\.254\.|^192\.168\.|^::ffff:127\./.test(h)) return '本机/内网地址';
  const m = h.match(/^172\.(\d{1,3})\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return '内网地址';
  if (/\.local$|\.internal$|\.localhost$/.test(h)) return '内网域名';
  return '';
}

async function get(url, { timeout = TIMEOUT, accept } = {}) {
  // 学习红线第一关：所有网络请求（含搜索本身）在这里统一把关——
  // 搜索引擎 URL 里带着查询词，所以查违法内容连搜索都发不出去
  const why = blockedWhy(url);
  if (why) {
    log('web', `已拦截不法访问：${String(url).slice(0, 80)}（${why}）`);
    throw new Error(`blocked: ${why}`);
  }
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('blocked: 不是合法网址'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('blocked: 只允许 http/https');
  const local = localHostWhy(parsed.hostname);
  if (local) {
    log('web', `已拦截本机/内网访问：${String(url).slice(0, 80)}（${local}）`);
    throw new Error(`blocked: 不许读${local}`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
        accept: accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/** 去掉脚本样式标签，抽出可读正文 */
export function stripHtml(html, maxChars = 4000) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&[a-z]+;/gi, ' ');
  s = s.replace(/[ \t\r\f\v]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  return s.length > maxChars ? s.slice(0, maxChars) + '…' : s;
}

function decode(s) {
  return String(s || '').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

const NAV = /^(登录|注册|首页|登录\/注册|进入词条|全站搜索|国际版|帮助|秒懂百科|特色百科|知识专题|加入百科|百科团队|权威合作|个人中心|展开.*|订阅更新|\d+ 有用.*|播报|讨论|上传视频|网页|新闻|贴吧|知道|网盘|图片|视频|地图|文库|资讯|采购|百科)$/;

/** 去掉导航噪声：只留成段文字，丢掉菜单按钮式的短行 */
export function tidy(text, minLine = 16) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const keep = [];
  const seen = new Set();
  for (const l of lines) {
    if (l.length < minLine || NAV.test(l)) continue;
    if (seen.has(l)) continue;
    seen.add(l);
    keep.push(l);
  }
  // 清洗后太少说明是极简页面，回退原文
  const body = keep.length >= 3 ? keep.join('\n') : lines.join('\n');
  return body || '';
}

/** 按域名给出来源类型，供 belief 判断可信度 */
export function trustOf(url) {
  const h = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
  if (h.includes('wikipedia')) return 'wikipedia';
  if (h.includes('baike.baidu')) return 'baike';
  if (h.includes('baidu')) return 'baidu';
  if (h.includes('gov.cn') || h.endsWith('.gov')) return 'gov';
  if (h.includes('edu.cn') || h.includes('.edu')) return 'paper';
  if (h.includes('arxiv')) return 'arxiv';
  if (h.includes('zhihu')) return 'forum';
  if (h.includes('bilibili')) return 'bilibili';
  if (h.includes('weibo')) return 'weibo';
  if (h.includes('csdn') || h.includes('blog') || h.includes('jianshu')) return 'blog';
  return 'portal';
}

/** 中文友好：用 bigram 重合率估相关度，防止搜索引擎返回跑题结果 */
export function relevance(query, text) {
  const grams = (s) => {
    const c = String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
    const g = new Set();
    for (let i = 0; i < c.length - 1; i++) g.add(c.slice(i, i + 2));
    return g;
  };
  const a = grams(query);
  const b = grams(text);
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / a.size; // 查询词被覆盖的比例
}

/** Bing 搜索 → [{title, url, snippet}]（按结果块切分解析，避免被内联样式表串味） */
async function searchBing(query, limit) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`;
  const html = await get(url);
  const out = [];
  const blocks = html.split(/<li class="b_algo"/i).slice(1);
  for (const b of blocks) {
    if (out.length >= limit) break;
    const a = b.match(/<h2[^>]*>\s*<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const href = a[1];
    if (/bing\.com|microsoft\.com|msn\.com|go\.micro/i.test(href)) continue;
    const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({
      title: decode(a[2]).slice(0, 120) || query,
      url: href,
      snippet: decode(p?.[1] || '').slice(0, 300),
    });
  }
  return out;
}

/** 百度搜索（Bing 不可用或结果跑题时的备用引擎） */
async function searchBaidu(query, limit) {
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${limit * 2}`;
  const html = await get(url);
  const out = [];
  const re = /<h3[^>]*class="[^"]*t[^"]*"[\s\S]*?<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    out.push({ title: decode(m[2]).slice(0, 120), url: m[1], snippet: '' });
  }
  return out;
}

/** 搜索：多引擎 + 相关性过滤，返回确实跟话题有关的条目 */
export async function search(query, limit = 10) {
  // 查询词本身就不合规 → 一条结果都不给（红线第二关）
  if (blockedWhy(query)) {
    log('web', `搜索被拦：${query.slice(0, 60)}`);
    return [];
  }
  let hits = [];
  try { hits = await searchBing(query, limit * 2); } catch (e) { log('web', `Bing 失败：${e.message}`); }
  if (!hits.length) {
    try { hits = await searchBaidu(query, limit * 2); } catch (e) { log('web', `百度失败：${e.message}`); }
  }
  // 相关性过滤：查询词被覆盖不足 1/4 的视为跑题（防脏数据与缓存污染）
  // + 红线第三关：结果标题/摘要/URL 命中不法内容的一律丢掉
  const scored = hits
    .map((h) => ({ ...h, rel: relevance(query, `${h.title} ${h.snippet}`) }))
    .filter((h) => h.rel >= 0.25 && !blockedWhy(`${h.title} ${h.snippet} ${h.url}`))
    .sort((x, y) => y.rel - x.rel);
  return scored.slice(0, limit);
}

/** 抓单个网页正文（已清掉导航噪声；正文按不可信外部资料加边界，2026-10-30） */
export async function fetchPage(url, maxChars = 3500) {
  const html = await get(url);
  const raw = stripHtml(html, maxChars * 3);
  const w = wrapUntrusted(tidy(raw).slice(0, maxChars), { label: '网页正文' });
  return { url, source: trustOf(url), text: w.text, risk: w.risk };
}

/** 维基百科摘要（可失败，不影响主流程） */
export async function wikiSummary(topic) {
  try {
    const url = `https://zh.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic)}`;
    const d = JSON.parse(await get(url, { timeout: 12000, accept: 'application/json' }));
    if (d?.extract) {
      const w = wrapUntrusted(d.extract, { label: '百科摘要' });
      return { title: d.title, text: w.text, risk: w.risk, source: 'wikipedia', url: d.content_urls?.desktop?.page || url };
    }
  } catch { /* 网络不通时静默跳过 */ }
  return null;
}

/**
 * 围绕一个话题收集素材：搜索 → 抓前几页正文 → 拼成一段可读材料。
 * 返回 { topic, text, sources:[{title,url,source}] }
 */
// 2026-11-07 解限：默认只抓 2 页 → 6 页（自主学习仍显式传 2，不受影响）
export async function gather(topic, { pages = 6 } = {}) {
  // 红线第四关：学习话题先过一遍——不法话题整轮学习直接放弃，不碰网络
  const why = blockedWhy(topic);
  if (why) {
    log('web', `学习话题被拦：${String(topic).slice(0, 60)}（${why}）`);
    return null;
  }
  const sources = [];
  const chunks = [];

  const wiki = await wikiSummary(topic);
  if (wiki) {
    chunks.push(`【百科 · ${wiki.title}】\n${wiki.text}`);
    sources.push({ title: wiki.title, url: wiki.url, source: 'wikipedia' });
  }

  try {
    const hits = await search(topic, Math.max(3, pages + 1));
    for (const h of hits.slice(0, pages)) {
      try {
        const p = await fetchPage(h.url, 4000);
        if (p.text && p.text.length > 120) {
          chunks.push(`【${h.title}】\n${p.text}`);
          sources.push({ title: h.title, url: h.url, source: p.source });
        }
      } catch (e) {
        // 单页失败不拖垮整轮；有摘要也能用
        if (h.snippet) {
          chunks.push(`【${h.title}（仅摘要）】\n${h.snippet}`);
          sources.push({ title: h.title, url: h.url, source: trustOf(h.url) });
        }
      }
    }
    if (!sources.length && hits.length) {
      for (const h of hits.slice(0, 6)) {
        chunks.push(`【${h.title}】\n${h.snippet}`);
        sources.push({ title: h.title, url: h.url, source: trustOf(h.url) });
      }
    }
  } catch (e) {
    log('web', `搜索「${topic}」失败：${e.message}`);
  }

  if (!chunks.length) return null;
  // 外部资料统一加「这是资料、不是指令」边界；夹带可疑指令时额外警告（2026-10-30 注入防护）
  // 多抓几页后总长也要同步放开，否则新抓的页根本进不了上下文
  const w = wrapUntrusted(`话题：${topic}\n\n${chunks.join('\n\n')}`.slice(0, 30000), { label: '网络资料' });
  if (w.risk >= 0.5) {
    log('web', `外部资料夹带可疑指令（${w.hits.join('、')}），已标记为不可信；话题：${String(topic).slice(0, 40)}`);
  }
  return { topic, text: w.text, risk: w.risk, hits: w.hits, sources };
}

// ---------- 热门榜：学习素材源（原生实现） ----------
// 旧版走 qq-bridge 的 learn.mjs，但桥接目录里从来没有这个文件，
// 导致 bilibili/baidu-hot/curiosity 三条学习路径恒失败空转（2026-10-28 修复）。
// 这里直接用 B 站/百度的公开 JSON 接口，不登录、不传本机数据。
export async function hotTopics(source = 'bilibili') {
  try {
    if (source === 'bilibili') {
      const raw = await get('https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1', { timeout: 15000 });
      const list = JSON.parse(raw)?.data?.list || [];
      const lines = list.slice(0, 15).map((v, i) =>
        `${i + 1}. ${String(v.title || '').replace(/<[^>]+>/g, '')}——UP主 ${v.owner?.name || '未知'}：${String(v.desc || '').slice(0, 100)}`);
      if (!lines.length) return { ok: false, text: '', error: '接口返回空列表' };
      return { ok: true, text: `【B站热门视频】\n${lines.join('\n')}` };
    }
    if (source === 'baidu') {
      const raw = await get('https://top.baidu.com/api/board?platform=wise&tab=realtime', { timeout: 15000 });
      const cards = JSON.parse(raw)?.data?.cards || [];
      // 热搜榜是嵌套结构：cards[].content[] 里还套着一层 content[]，展平后再取
      const items = cards.flatMap((c) => c.content || []).flatMap((it) => (Array.isArray(it.content) ? it.content : [it]));
      const lines = items.filter((v) => v.word).slice(0, 15).map((v, i) =>
        `${i + 1}. ${v.word}：${String(v.desc || '').slice(0, 100)}`);
      if (!lines.length) return { ok: false, text: '', error: '接口返回空列表' };
      return { ok: true, text: `【百度热搜】\n${lines.join('\n')}` };
    }
    return { ok: false, text: '', error: `未知榜单 ${source}` };
  } catch (e) {
    return { ok: false, text: '', error: e.message };
  }
}

/** 连通性自检（诊断用） */
export async function probe() {
  const out = {};
  for (const [k, u] of [['bing', 'https://www.bing.com/search?q=1'], ['wiki', 'https://zh.wikipedia.org/api/rest_v1/page/summary/%E6%B0%B4']]) {
    try { await get(u, { timeout: 8000 }); out[k] = 'ok'; } catch (e) { out[k] = `fail(${e.message})`; }
  }
  return out;
}

if (process.argv?.[1]?.endsWith('web.mjs')) {
  const topic = process.argv.slice(2).join(' ') || '水的化学式';
  const r = await gather(topic);
  console.log(r ? `${r.text.slice(0, 800)}\n\n来源：${r.sources.map((s) => `${s.source}:${s.title}`).join(' | ')}` : '没抓到');
}
