// 配置可观测性 —— 「配置项到底有没有被读到」。
//
// 【为什么要有这一层】
// 使用者 2026-10-30 提的问题，文档里就有三处现成的例子：
//   「桌宠接口以前不生效」「num_ctx 改了没反应」「safety.json 某项写了没用」
// 共同点是：**配置项写进文件了，但代码里没有真的去读它**。
// 于是：
//   · 日志里没有任何报错（没人读，自然没人报错）；
//   · 调用返回 200，看着一切正常；
//   · 你以为改了一个开关，实际什么都没发生。
//
// 插件优先级排序解决的是「谁先谁后」，解决不了「到底读没读」。
//
// 【这一层做三件事】
//   1) 每次读到配置项，打一个标记：路径、读到的值、是谁读的（哪个模块）。
//      —— store.mjs 的 soul() 返回带追踪的深 Proxy，属性一取就自动记上，
//         不用挨个模块改代码（39 个读取点，一个都不用动）。
//   2) 声明集合 vs 实际读取集合做差集：
//      soul.json 里写了、但**从来没被任何代码读过**的项 → 写日志告警。
//      （这类项就是「改了没反应」的元凶 —— 配置静默失效。）
//   3) 反向也查：代码读了、但 soul.json 里根本没有的项 → 告警
//      （这类是拼错了路径，配置改了也不会生效）。
//
// 【为什么要区分「声明」和「读取」】
//   声明集合 = soul.json 里所有叶子配置项（`_` 开头的说明文字不算）。
//   读取集合 = 运行中真正被取过的**完整路径**（如 speech.defaultVoice）。
//   差集 = 声明了没人读 → 使用者改了它以为有用，其实没有。
//
// 【路径级追踪怎么做到的】
//   深 Proxy：取 `soul().speech` 拿到的是**代理**而不是原对象，
//   再取它的 `.defaultVoice` 时路径就接成了 `speech.defaultVoice`。
//   代码把这一段整个拿去用（`const c = soul().speech`）也没关系 ——
//   代理跟着走，后面读哪个子项都记得住完整路径。
//
// 【代价与取舍】
//   · 每个属性访问多一次记账（Map 查找 + 计数），比读一次 395 行 JSON 便宜得多。
//   · 「谁读的」靠抓调用栈，**只在一个路径第一次被读到时抓一次**
//     （取栈不便宜，不能每次都抓）。

const readMarks = new Map();   // 路径 → { value, count, lastAt, by }
const enumerated = new Set();  // 被整体枚举（展开/JSON 序列化）过的容器路径
let enabled = true;
let startedAt = Date.now();

// 「数据区」不是配置：apps.auto / apps.aliases 是软件扫描写进去的清单，
// 没有代码去读它们才是正常的（代码走 apps.mjs 的索引）。2026-10-30 之前
// 它们被算进「200 个配置项写了没人读」，把真正的静默失效淹掉了。
const DATA_PREFIXES = ['apps.auto.', 'apps.aliases.', 'hardware.'];
// 纯元数据（时间戳/版本），没有代码会读它做行为
const META_KEYS = new Set(['createdAt', 'version']);

// ---------------- 记录 ----------------

/**
 * 记一次「读到了某个配置项」。
 * @param {string} path  形如 speech.defaultVoice
 * @param {*} value      读到的值
 * @param {string} who    谁读的（模块名/文件名）
 */
export function markRead(path, value, who = '') {
  if (!enabled) return;
  const key = String(path || '');
  if (!key) return;
  const prev = readMarks.get(key);
  if (prev) {
    prev.value = summarize(value);
    prev.count += 1;
    prev.lastAt = Date.now();
    return;
  }
  readMarks.set(key, {
    path: key,
    value: summarize(value),
    count: 1,
    lastAt: Date.now(),
    by: who || callerTag(),
  });
}

/** 从调用栈里找出「是谁在读」——取第一个不是追踪自身的调用方 */
function callerTag() {
  try {
    const st = new Error().stack || '';
    const lines = st.split('\n').slice(1);
    for (const l of lines) {
      const m = l.match(/([\\/][^\\/]+?\.(?:mjs|js|cjs))/);
      if (!m) continue;
      const f = m[1].replace(/\\/g, '/').split('/').pop();
      if (f === 'cfgtrace.mjs' || f === 'store.mjs') continue;
      return f;
    }
  } catch { /* 取不到栈就留空 */ }
  return '';
}

/** 值太大不适合记日志（整个对象）→ 只记摘要 */
function summarize(v) {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === 'object') {
    if (Array.isArray(v)) return `[${v.length} 项]`;
    return '{…}';
  }
  if (t === 'string' && v.length > 120) return v.slice(0, 120) + '…';
  return v;
}

/** 标记「这一段被整体枚举了」——展开/序列化算读到了它下面所有项 */
export function markEnumerated(path) {
  if (!enabled) return;
  const p = String(path || '');
  if (p) enumerated.add(p);
}

// ---------------- 声明集合 ----------------

/**
 * 把配置对象摊平成「路径 → 值」。
 * `_` 开头的键是给人看的说明文字，不算配置项。
 */
export function flatten(obj, prefix = '', out = {}) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (String(k).startsWith('_')) continue;          // 说明文字，不算配置项
    const p = prefix ? `${prefix}.${k}` : String(k);
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, p, out);
    else out[p] = v;
  }
  return out;
}

/** soul.json 里声明了哪些配置项 */
export function declared(cfg) {
  return flatten(cfg || {});
}

// ---------------- 审计 ----------------

/**
 * 差集审计：声明了没人读 / 读了没声明。
 * @param {object} cfg  soul.json 的内容（调用方传，方便测试）
 * @returns {{declared:number, read:number, unused:string[], unknown:string[], reads:object[]}}
 */
export function audit(cfg) {
  const dec = declared(cfg);
  const decKeys = new Set(Object.keys(dec));
  const readKeys = new Set(readMarks.keys());

  /** 这个路径是不是被「整体」读掉了（枚举过 → 它下面所有项都算读过） */
  const covered = (p) => {
    if (readKeys.has(p)) return true;
    // 找有没有祖先被枚举过
    let i = p.lastIndexOf('.');
    while (i > 0) {
      if (enumerated.has(p.slice(0, i))) return true;
      i = p.lastIndexOf('.', i - 1);
    }
    return false;
  };

  // 声明了但没人读 → 配置静默失效（元凶）。数据区（软件清单）不算配置。
  // 标了 _lazy 的段是「用到才读」的（apps 扫描、cover 指令），60 秒时没读过不代表失效。
  const lazyPrefixes = Object.entries(cfg || {})
    .filter(([, v]) => v && typeof v === 'object' && v._lazy)
    .map(([k]) => k + '.');
  const unused = [...decKeys].filter((k) => !covered(k)
    && !DATA_PREFIXES.some((p) => k.startsWith(p))
    && !META_KEYS.has(k)
    && !lazyPrefixes.some((p) => k.startsWith(p))).sort();
  // 读了但没声明 → 拼错路径 / 配置被删了（改了也不会生效）
  // 注意：容器路径（speech、listening 这种「段」本身）不是配置项，
  // 它是代理中间层产生的痕迹，不该报成「读了不存在的项」。
  const unknown = [...readKeys].filter((k) => {
    if (decKeys.has(k)) return false;
    // 容器（有下级声明）→ 放过
    if ([...decKeys].some((d) => d.startsWith(k + '.'))) return false;
    // 是某个声明项的前缀（读了一个还没读完的分支）→ 放过
    if ([...decKeys].some((d) => k.startsWith(d + '.'))) return false;
    // 兼容两代格式的「回读」：如 llm.num_ctx 是旧格式，真声明在 llm.options.num_ctx。
    // 代码故意两处都认（llm.mjs 的 OPT_KEYS），不是拼错 → 放过。
    const last = k.slice(k.lastIndexOf('.') + 1);
    const prefix = k.includes('.') ? k.slice(0, k.lastIndexOf('.')) : '';
    if ([...decKeys].some((d) => d.endsWith('.' + last) && (!prefix || d.startsWith(prefix + '.')))) return false;
    return true;
  }).sort();

  return {
    at: new Date().toISOString(),
    declared: decKeys.size,
    read: readKeys.size,
    unused,
    unknown,
    reads: [...readMarks.values()],
  };
}

/**
 * 审计结果写进日志。差集非空 → 明确告警（这就是「静默失效」变「有声失效」）。
 * @param {object} cfg soul.json 原始对象
 * @param {fn} logFn 写日志
 * @param {{warnUnused?:boolean}} [opts] 启动初期（<30 分钟）懒加载项还没被读，
 *        这时 unused 大多是误报 → warnUnused=false，只报 unknown（拼错路径）。2026-10-30 加。
 */
export function report(cfg, logFn, opts = {}) {
  const a = audit(cfg);
  const write = logFn || (() => {});
  const warnUnused = opts.warnUnused !== false;
  if (a.unused.length && warnUnused) {
    write('cfg', `⚠ 有 ${a.unused.length} 个配置项在 soul.json 里写了但**没有任何代码读过**`
      + `（改了它们不会有任何效果）：${a.unused.slice(0, 20).join('、')}${a.unused.length > 20 ? ' …' : ''}`);
  }
  if (a.unknown.length) {
    write('cfg', `⚠ 代码读了 ${a.unknown.length} 个 soul.json 里不存在的配置项`
      + `（多半是路径拼错了，改配置不会生效）：${a.unknown.slice(0, 20).join('、')}`);
  }
  if (!a.unknown.length && (!a.unused.length || !warnUnused)) {
    write('cfg', `配置读取自检：${a.declared} 项声明，${a.read} 项被读过`
      + (warnUnused ? '，没有静默失效的项' : `（启动初期，${a.unused.length} 项还没被读到，30 分钟后再看）`));
  }
  return a;
}

/** 手动触发一次审计（控制台用） */
export function snapshot() {
  return {
    at: new Date().toISOString(),
    uptimeMs: Date.now() - startedAt,
    count: readMarks.size,
    reads: [...readMarks.values()].sort((x, y) => y.count - x.count),
  };
}

/** 清空记录（测试用） */
export function reset() {
  readMarks.clear();
  enumerated.clear();
  startedAt = Date.now();
}

export function setEnabled(v) { enabled = !!v; }
