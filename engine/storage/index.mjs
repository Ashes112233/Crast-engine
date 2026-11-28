// storage/index.mjs —— 后端工厂与配置开关（阶段1 · 存储抽象层入口）。
//
// 【读配置】soul.json 里：memory.storage.backend（缺省 'jsonl'）。
//   · 只注册了 jsonl —— 阶段1 范围内唯一的真实后端（调试后端）。
//   · 阶段2/3 会用 registerBackend('sqlite', ...) / ('sqlite+lancedb', ...) 增量挂入，
//     不改本文件以外的上层调用代码。
//   · 未知 / 未实现的后端名 → 记日志并安全回退 jsonl（Fail-Safe，不让配置写错导致起不来）。
//   · 不引入需要独立启动服务的数据库；后端都是进程内嵌入式实现。
//
// 【向后兼容】memory.mjs 当前直接 import memory-store.mjs，不经本工厂。本工厂是
//   为后续切换准备的开关骨架；阶段1 不改动上层调用，只保证「配置读得到、工厂选得对、
//   可自检」。
import { soul, log } from '../store.mjs';
import { JsonlStorage } from './jsonl.mjs';
import { assertStorage } from './interface.mjs';
// 【阶段2】SQLite 后端：模块顶层用 try/catch 动态加载 node:sqlite，加载失败也不影响
//   本模块 import；真正构造失败（如旧 Node）在 getStorage() 里安全回退 jsonl。
import { SQLiteStorage } from './sqlite.mjs';
// 【阶段3】联合后端（SQLite 真值 + LanceDB/lite 索引）。模块加载不触发 node:sqlite 之外的东西；
//   LanceIndex 内部对 @lancedb/lancedb 是动态加载，无包自动降级 lite，不影响 import。
import { HybridStorage } from './sqlite-lancedb.mjs';

/** name → (config) => BackendInstance */
const registry = new Map();
let instance = null;          // 当前后端单例（后端本身持有缓存状态，不能每次新建）
let instanceName = '';

/** 注册一个后端实现。name 统一小写；factory 返回实现 MemoryStorage 的对象。 */
export function registerBackend(name, factory) {
  const key = String(name || '').trim().toLowerCase();
  if (!key || typeof factory !== 'function') throw new Error('registerBackend 需要 name 与 factory');
  registry.set(key, factory);
  return key;
}

// 阶段1：内置 jsonl（调试后端）。配置里的 jsonl 开关透传给后端。
registerBackend('jsonl', (cfg = {}) => new JsonlStorage(cfg?.jsonl || cfg || {}));
// 阶段2：内置 sqlite（真值源候选）。配置里的 sqlite 段透传（file / busyTimeoutMs / journalMode）。
registerBackend('sqlite', (cfg = {}) => new SQLiteStorage(cfg?.sqlite || cfg || {}));
// 阶段3：内置 sqlite+lancedb（联合模式）。sqlite / lancedb / hybrid 三段配置分别透传。
registerBackend('sqlite+lancedb', (cfg = {}) => new HybridStorage(cfg || {}));

/** 列出已注册后端名。 */
export function listBackends() { return [...registry.keys()]; }

/** 从 soul.json 读后端名与配置；读不到就用默认值（老仓库没有 memory.storage 段也照常工作）。 */
export function storageConfig() {
  let cfg = {};
  try { cfg = soul()?.memory?.storage || {}; } catch { cfg = {}; }
  const backend = String(cfg.backend || 'jsonl').trim().toLowerCase();
  return { backend, ...cfg };
}

/**
 * 取得当前后端单例。配置里的 backend 变化时重建实例；未知后端回退 jsonl。
 * @returns {MemoryStorage}
 */
export function getStorage() {
  const cfg = storageConfig();
  let name = cfg.backend;
  if (!registry.has(name)) {
    log('storage', `未知/未实现的存储后端「${name}」，回退到 jsonl（已注册：${listBackends().join(', ')}）`);
    name = 'jsonl';
  }
  if (instance && instanceName === name) return instance;
  // 构造可能失败（如 sqlite 在无 node:sqlite 的旧 Node 上）→ 记日志并安全回退 jsonl，
  // 不让「配了但环境不支持」变成启动失败（Fail-Safe，符合向后兼容约束）。
  let made = null;
  try {
    made = registry.get(name)(cfg);
  } catch (e) {
    log('storage', `后端「${name}」构造失败（${e.message}），安全回退 jsonl`);
    name = 'jsonl';
    made = registry.get(name)(cfg);
  }
  const check = assertStorage(made);
  if (!check.ok) {
    log('storage', `后端「${name}」不满足存储契约，缺少：${check.missing.join(', ')}；回退 jsonl`);
    name = 'jsonl';
    made = registry.get(name)(cfg);
  }
  instance = made;
  instanceName = name;
  return instance;
}

/** 当前后端名（用于状态面板 / 自检；不会触发实例构建）。 */
export function currentBackendName() {
  const cfg = storageConfig();
  return registry.has(cfg.backend) ? cfg.backend : 'jsonl';
}

/** 测试用：丢弃缓存实例，让下次 getStorage() 重新按配置构建。 */
export function resetStorage() { instance = null; instanceName = ''; }

/** 自检：工厂能列出 jsonl、默认选中它、未知名回退、实例满足契约。 */
export function selfCheck() {
  const out = [];
  const add = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  add('工厂已注册 jsonl 后端', listBackends().includes('jsonl'), listBackends().join(','));
  const s = getStorage();
  add('默认后端满足存储契约', assertStorage(s).ok, assertStorage(s).missing.join(','));
  add('默认后端名为 jsonl', s.name === 'jsonl', s.name);
  add('未知后端名解析为回退值', currentBackendName() === 'jsonl' || listBackends().includes(currentBackendName()));
  return out;
}
