// Vault —— 核心设定的密室 + 迭代快照（2026-10-28，需求）。
//
// 【使用者真正要防的】不只是「别人拿去用」，而是「别人看得懂、照着抄」。
// 所以最核心的设定（人格原型、她的配方、模式定义）在磁盘上**永远是密文**：
//   没通过部署授权 → 解不开 → 整个文件夹拷走也只是一堆读不懂的字节。
// 授权通过后一次性解进内存，之后读写都走内存 —— 比读磁盘还快，
// 所以「加密」和「别拖慢她」两件事并不冲突：磁盘慢、内存快，我们只是把磁盘藏起来了。
//
// 【三件套】
//   Gate/vault/core.vault   核心设定的密文包（AES-256-GCM）
//                           明文 *.vault 只是 JSON 外层，内容全在 data 里
//   <用户目录>\SoulVault\ 每次设定变动留一份本地快照（一样是密文）
//   <云盘>\SoulVault\        检测到 OneDrive / OurDrive 就同步一份上去
// 密文的钥匙 = 部署授权的密钥（注册表里那把；丢了它，用授权码也能重算出来）。
//
// 【密室里装什么】soul.json（她的配方）、mode.json（工作模式）、Persona/*.json（人格原型）。
// 刻意不放进来的：记忆、情绪、日志、裁决 —— 那些是她自己的流水，且天天在写。
//
// 命令（cli.mjs vault ...）：status / seal / unseal / snapshot / list / restore
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, readJSON, writeJSON, log,
  overlayHas, overlayGet, overlaySet, overlaySize, overlayKeys, registerVault,
} from './store.mjs';
import { fingerprint, machineKey } from './env.mjs';
import * as license from './license.mjs';

const BUNDLE_REL = 'Gate/vault/core.vault';
const BUNDLE_BAK = 'Gate/vault/core.vault.bak';
const META_REL = 'Gate/soul.meta.json';
const LOCAL_VAULT_NAME = 'SoulVault';

// 动态文件名单里这两类是固件的：Persona 下其它 json 由目录扫描补上
const STATIC_PROTECTED = ['soul.json', 'mode.json', 'Persona/index.json'];

const STUB_NOTE = '核心设定已加密封存于 Gate/vault/core.vault。未经部署授权无法解析'
  + '（这是防抄袭的保护层，不是文件损坏）。在本机已授权的环境里由 Soul 自动解密到内存；'
  + '手动解封：node engine/cli.mjs vault unseal <授权码>';

let loaded = false;

// ---------- 该不该加密（高级授权 → 不加密） ----------
// 使用者要的是「别人不经我同意用不了、也抄不走」，不是「我自己也别扭」。
// 所以拿到**高级授权**的这台机器就是自家的：核心设定明文常驻磁盘，
// 密室整套停用 —— 不加解密、不留占位符、不打密文快照，读写还更快一点。
// 普通授权 / 未授权 / 授权状态不明 时，密室照常启用。
//
// 这里刻意放在模块加载时算一次：此刻 store 还没把密室注册进去，
// 所以 license 内部读 soul.json 读到的是磁盘原样，不会绕回本模块造成死递归。
let PROTECT = decideProtection();

function decideProtection() {
  try {
    if (!license.enabled()) return false;         // 压根没启用授权 → 不用加密
    return license.currentLevel() !== 'high';     // 高级授权 → 停用密室
  } catch {
    return true;                                  // 判不出来就按「要保护」处理
  }
}

/** 授权变动后重新判定一次（换密钥、改级别时由 license 调用） */
export function refreshPolicy() {
  const before = PROTECT;
  PROTECT = decideProtection();
  if (before !== PROTECT) {
    log('vault', PROTECT ? '授权级别下调 → 密室已启用（核心设定转为密文）' : '高级授权 → 密室停用（核心设定明文常驻，不再加密）');
  }
  return { protect: PROTECT, changed: before !== PROTECT };
}

/** 当前是否在走密室（给 /status、cli 显示用） */
export function protectionOn() { return PROTECT; }

// ---------- 文件的原子读写（沿用 Soul 一贯做法：tmp + rename） ----------

function atomicWrite(rel, text) {
  const full = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, full);
}

// ---------- AES-256-GCM ----------

function sealBlob(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('hex'), data: Buffer.concat([body, c.getAuthTag()]).toString('base64') };
}

function openBlob(key, blob) {
  try {
    const raw = Buffer.from(blob.data, 'base64');
    const tag = raw.subarray(-16);
    const body = raw.subarray(0, -16);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'hex'));
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString('utf8'));
  } catch { return null; }
}

/** 授权密钥：注册表里那把（= scrypt(授权码, 'soul-license-v1')） */
function currentKey() {
  try {
    const k = license.rawSecret();
    return k && Buffer.isBuffer(k) ? k : null;
  } catch { return null; }
}

// ---------- 名单 ----------

function normRel(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/** 核心设定清单：固定三项 + Persona 下所有人格文件 */
export function protectedList() {
  const out = [...STATIC_PROTECTED];
  const dir = path.join(ROOT, 'Persona');
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.json') && f !== 'index.json') out.push(`Persona/${f}`);
    }
  } catch { /* 目录还不存在 */ }
  return [...new Set(out)];
}

export function isProtected(rel) {
  if (!PROTECT) return false;                    // 高级授权：明文常驻，不走密室
  const r = normRel(rel);
  return STATIC_PROTECTED.includes(r) || /^Persona\/[^/]+\.json$/.test(r);
}

const isStub = (obj) => !!(obj && typeof obj === 'object' && obj._vaulted === true);

// ---------- 装填 / 解封 ----------

function readBundle() { return readJSON(BUNDLE_REL, null); }

/** 读一份文件的内容：优先内存（已解密），否则磁盘明文 */
function readPlain(rel) {
  const t = overlayGet(rel);
  if (t != null) return t;
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return null; }
}

/**
 * 把核心设定收进密室磁盘包。
 * 首次调用会把现有明文加密入库；之后再调用是把内存里的最新内容回写。
 */
/**
 * 该进密室的完整名单：目录里扫到的 + 已经在内存里的（新人格这种还没落盘过的文件）。
 * 少了后者，「新建一个人格」会因为落盘前不在名单上而漏进密室。
 */
function unionList() {
  return [...new Set([...protectedList(), ...overlayKeys()])];
}

export function seal({ code = '' } = {}) {
  if (!PROTECT) return { ok: false, why: '高级授权的机器不加密（核心设定明文常驻）；想加密就先用普通码授权' };
  const key = code ? license.keyFromCode(code) : currentKey();
  if (!key) return { ok: false, why: '本机没有授权密钥（先在已授权的机器上授权）' };
  const files = {};
  let n = 0;
  for (const rel of unionList()) {
    const txt = readPlain(rel);
    if (txt == null) continue;
    if (isStub(safeParse(txt))) continue;          // 已经是占位符，别再把它当内容收进去
    files[rel] = txt;
    n += 1;
  }
  if (!n) return { ok: false, why: '没有可封存的核心设定' };
  try {
    if (fs.existsSync(path.join(ROOT, BUNDLE_REL))) {
      fs.copyFileSync(path.join(ROOT, BUNDLE_REL), path.join(ROOT, BUNDLE_BAK));
    }
  } catch { /* 备份失败不影响主流程 */ }
  atomicWrite(BUNDLE_REL, JSON.stringify(sealBlob(key, {
    files, at: new Date().toISOString(), machine: machineKey(fingerprint()),
  }), null, 2));
  for (const rel of Object.keys(files)) {
    overlaySet(rel, files[rel]);
    writeStub(rel);
  }
  loaded = true;
  writeMeta();
  log('vault', `已封存 ${n} 项核心设定进 ${BUNDLE_REL}（磁盘上只剩密文）`);
  return { ok: true, n, files: Object.keys(files) };
}

function safeParse(t) { try { return JSON.parse(t); } catch { return null; } }

/** 磁盘上的明文换成占位符：别人拷走也看不到内容 */
function writeStub(rel) {
  try {
    atomicWrite(rel, JSON.stringify({ _vaulted: true, note: STUB_NOTE }, null, 2));
  } catch { /* 写不了就算了，密文本身已经保护住内容了 */ }
}

/** 给外部脚本（ps1/cmd）留的最小可读信息：端口与几个开关，不含任何创意内容 */
function writeMeta() {
  try {
    const t = overlayGet('soul.json')
      || (fs.existsSync(path.join(ROOT, 'soul.json')) ? fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8') : null);
    const cfg = t ? safeParse(t) : null;
    if (!cfg || isStub(cfg)) return;
    atomicWrite(META_REL, JSON.stringify({
      _doc: '给 Soul 之外的脚本读的最小信息（端口/电源策略等），不含任何核心设定。由 engine/vault.mjs 自动生成，别手改。',
      service: cfg.service, power: cfg.power, license: { enabled: !!cfg.license?.enabled },
      updatedAt: new Date().toISOString(),
    }, null, 2));
  } catch { /* ignore */ }
}

/**
 * 启动时装填：把密室里的东西解到内存。
 * 没有密室就当场建一个（首次迁移），已经有就直接解。
 */
export function load() {
  if (loaded && (overlaySize() || !PROTECT)) return { ok: true, how: 'cached', n: overlaySize(), mode: modeName() };
  if (!PROTECT) return loadPlain();
  const bundle = readBundle();
  if (!bundle) {
    const r = seal();
    return r.ok ? { ok: true, how: 'created', n: r.n } : r;
  }
  const key = currentKey();
  if (!key) return { ok: false, why: '本机没有授权密钥，密室解不开' };
  const data = openBlob(key, bundle);
  if (!data?.files) return { ok: false, why: '密室解不开（密钥不是封存时的那把）' };
  let n = 0;
  for (const [rel, txt] of Object.entries(data.files)) { overlaySet(rel, txt); n += 1; }
  loaded = true;
  // 磁盘上若还留着旧明文，一并换成占位符
  for (const rel of Object.keys(data.files)) writeStub(rel);
  writeMeta();
  log('vault', `已从密室还原 ${n} 项核心设定到内存（磁盘上仍是密文）`);
  return { ok: true, how: 'load', n, mode: 'sealed' };
}

const modeName = () => (PROTECT ? 'sealed' : 'plain');

/**
 * 明文模式（高级授权）：把密室里的内容搬回磁盘，然后彻底停用密室。
 * 之前已经封存过的部署会在这里自动「落地」—— 使用者不用手动解封。
 */
function loadPlain() {
  const bundle = readBundle();
  if (bundle) {
    const key = currentKey();
    const data = key ? openBlob(key, bundle) : null;
    if (data?.files) {
      let n = 0;
      for (const [rel, txt] of Object.entries(data.files)) {
        atomicWrite(rel, txt);
        overlaySet(rel, txt);       // 内存与磁盘保持一致，避免两个来源打架
        n += 1;
      }
      try { fs.rmSync(path.join(ROOT, BUNDLE_REL), { force: true }); } catch { /* 删不掉也不影响 */ }
      loaded = true;
      writeMetaFromDisk();
      log('vault', `高级授权：${n} 项核心设定已还原为明文，密室停用（不再加解密）`);
      return { ok: true, how: 'plain', n, mode: 'plain' };
    }
    log('vault', '这台机器是高级授权（不加密），但密室包解不开 → 保持磁盘原样，不动它');
  } else if (isStub(safeParse(readPlain('soul.json') || ''))) {
    log('vault', '警告：磁盘上是占位符但密室包不见了 —— 核心设定需要手动恢复（Logs 或云盘快照里有一份）');
  }
  loaded = true;
  writeMetaFromDisk();
  return { ok: true, how: 'plain', n: 0, mode: 'plain' };
}

/** 明文模式下 meta 直接从磁盘那份 soul.json 生成 */
function writeMetaFromDisk() {
  try {
    const cfg = safeParse(fs.readFileSync(path.join(ROOT, 'soul.json'), 'utf8'));
    if (!cfg || isStub(cfg)) return;
    atomicWrite(META_REL, JSON.stringify({
      _doc: '给 Soul 之外的脚本读的最小信息（端口/电源策略等），不含任何核心设定。由 engine/vault.mjs 自动生成，别手改。',
      service: cfg.service, power: cfg.power, license: { enabled: !!cfg.license?.enabled },
      updatedAt: new Date().toISOString(),
    }, null, 2));
  } catch { /* ignore */ }
}

/** readJSON / writeJSON 第一触碰时兜底装填（防止有人还没 load 就先读了） */
function ensureLoaded() {
  if (loaded) return;
  const r = load();
  if (!r.ok && r.why) log('vault', `装填失败：${r.why}`);
}

/** 手动解封：把密室内容写回明文文件（一般不需要；只给换设备、排查用） */
export function unseal({ code = '' } = {}) {
  const bundle = readBundle();
  if (!bundle) return { ok: false, why: '还没有密室（Gate/vault/core.vault 不存在）' };
  const key = code ? license.keyFromCode(code) : currentKey();
  if (!key) return { ok: false, why: '没有可用密钥' };
  const data = openBlob(key, bundle);
  if (!data?.files) return { ok: false, why: '解不开（密钥不对）' };
  let n = 0;
  for (const [rel, txt] of Object.entries(data.files)) {
    overlaySet(rel, txt);
    atomicWrite(rel, txt);
    n += 1;
  }
  loaded = true;
  log('vault', `已解封 ${n} 项核心设定到明文文件`);
  return { ok: true, n, note: '注意：现在磁盘上是明文了。重新封存：node engine/cli.mjs vault seal' };
}

/** 写完 core.vault 每次都顺手打个备份，包坏了还能捞回来 */
function persistBundle(obj) {
  try {
    if (fs.existsSync(path.join(ROOT, BUNDLE_REL))) {
      fs.copyFileSync(path.join(ROOT, BUNDLE_REL), path.join(ROOT, BUNDLE_BAK));
    }
  } catch { /* ignore */ }
  const key = currentKey();
  if (!key) return false;
  atomicWrite(BUNDLE_REL, JSON.stringify(sealBlob(key, {
    files: obj, at: new Date().toISOString(), machine: machineKey(fingerprint()),
  }), null, 2));
  return true;
}

/** 换授权码之后把密室重加密一遍（内容不变，只换锁） */
export function reencrypt(oldKey, newKey) {
  const bundle = readBundle();
  if (!bundle || !oldKey || !newKey) return { ok: false, skipped: true };
  const data = openBlob(oldKey, bundle);
  if (!data?.files) return { ok: false, why: '旧钥匙解不开密室' };
  atomicWrite(BUNDLE_REL, JSON.stringify(sealBlob(newKey, {
    files: data.files, at: new Date().toISOString(), machine: machineKey(fingerprint()),
  }), null, 2));
  loaded = true;
  log('vault', '密室已用新密钥重加密');
  return { ok: true, n: Object.keys(data.files).length };
}

// ---------- 迭代快照 ----------

let lastSnapshot = 0;
const SNAP_MIN_GAP_MS = 20 * 1000;      // 同一个写入风暴里只留一份
const SNAP_KEEP_LOCAL = 60;
const SNAP_KEEP_CLOUD = 30;

function localDir() {
  return path.join(os.homedir(), LOCAL_VAULT_NAME);
}

/** 云盘目录：OneDrive / OurDrive / 任何名字带 drive 的用户目录 */
export function cloudDirs() {
  const out = [];
  const home = os.homedir() || '';
  const cands = [
    process.env.OneDrive, process.env.OneDriveConsumer, process.env.OurDrive,
    home ? path.join(home, 'OneDrive') : '', home ? path.join(home, 'OurDrive') : '',
    'C:\\OurDrive',
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c) && !out.includes(c)) out.push(c); } catch { /* ignore */ }
  }
  // 用户目录里名字含 drive 的也算（大小写不敏感）
  if (home) {
    try {
      for (const e of fs.readdirSync(home, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const full = path.join(home, e.name);
        if (/drive/i.test(e.name) && !out.includes(full)) out.push(full);
      }
    } catch { /* ignore */ }
  }
  return out;
}

function rotate(dir, keep) {
  try {
    const files = fs.readdirSync(dir).filter((f) => /^core-\d{8}-\d{6}\.(vault|json)$/.test(f)).sort();
    while (files.length > keep) {
      fs.rmSync(path.join(dir, files.shift()), { force: true });
    }
  } catch { /* ignore */ }
}

/**
 * 打一份快照。她是每次「自我迭代」都会写到核心设定，
 * 所以写核心 = 迭代 = 存一份，这里不做别的事，随叫随到。
 */
export function snapshot({ reason = '', force = false } = {}) {
  if (!force && Date.now() - lastSnapshot < SNAP_MIN_GAP_MS) return { ok: true, skipped: true };
  const key = PROTECT ? currentKey() : null;
  if (PROTECT && !key) return { ok: false, why: '没有密钥，快照无从加密' };
  const files = {};
  for (const rel of protectedList()) {
    const txt = overlayGet(rel);
    if (txt != null) files[rel] = txt;
  }
  if (!Object.keys(files).length) return { ok: false, why: '内存里没有核心设定' };
  lastSnapshot = Date.now();
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  // 高级授权：快照也是明文（密室整套停用，不留任何加解密痕迹）
  const blob = PROTECT
    ? JSON.stringify(sealBlob(key, { files, at: d.toISOString(), machine: machineKey(fingerprint()), reason }), null, 2)
    : JSON.stringify({ plain: true, files, at: d.toISOString(), machine: machineKey(fingerprint()), reason }, null, 2);
  const name = `core-${stamp}.${PROTECT ? 'vault' : 'json'}`;
  const wrote = [];
  try {
    const dir = localDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), blob, 'utf8');
    fs.writeFileSync(path.join(dir, 'latest.vault'), blob, 'utf8');
    rotate(dir, SNAP_KEEP_LOCAL);
    wrote.push(dir);
  } catch (e) {
    log('vault', `本地快照失败：${e.message}`);
  }
  for (const c of cloudDirs()) {
    try {
      const dir = path.join(c, LOCAL_VAULT_NAME);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), blob, 'utf8');
      fs.writeFileSync(path.join(dir, 'latest.vault'), blob, 'utf8');
      rotate(dir, SNAP_KEEP_CLOUD);
      wrote.push(dir);
    } catch (e) {
      log('vault', `云盘快照失败（${c}）：${e.message}`);
    }
  }
  if (!wrote.length) return { ok: false, why: '快照目录一个都写不进去' };
  log('vault', `核心设定快照 ${name}（${reason || '迭代'}）→ ${wrote.length} 处`);
  return { ok: true, file: name, dirs: wrote, n: Object.keys(files).length };
}

export function listSnapshots() {
  const out = [];
  const scan = (dir, where) => {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!/\.(vault|json)$/.test(f) || !f.startsWith('core-')) continue;
        const st = fs.statSync(path.join(dir, f));
        out.push({ file: f, where, dir, size: st.size, at: st.mtime.toISOString() });
      }
    } catch { /* ignore */ }
  };
  scan(localDir(), 'local');
  for (const c of cloudDirs()) scan(path.join(c, LOCAL_VAULT_NAME), 'cloud');
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** 从快照恢复：默认取本地最新版，也可以指定文件路径 */
export function restoreSnapshot({ file = '', code = '' } = {}) {
  const dir = localDir();
  let target = file;
  if (!target) {
    const all = listSnapshots().filter((s) => s.file !== 'latest.vault');
    if (!all.length) return { ok: false, why: '没有可用的快照' };
    target = path.join(all[0].dir, all[0].file);
  }
  if (!fs.existsSync(target)) return { ok: false, why: `快照不存在：${target}` };
  const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  let data = raw;
  if (raw && raw.data) {                       // 密文快照
    const key = code ? license.keyFromCode(code) : currentKey();
    if (!key) return { ok: false, why: '没有可用密钥' };
    data = openBlob(key, raw);
  }
  if (!data?.files) return { ok: false, why: '解不开（密钥不对或快照损坏）' };
  let n = 0;
  for (const [rel, txt] of Object.entries(data.files)) { overlaySet(rel, txt); n += 1; }
  if (PROTECT) {
    persistBundle(data.files);
    for (const rel of Object.keys(data.files)) writeStub(rel);
  } else {
    for (const rel of Object.keys(data.files)) atomicWrite(rel, data.files[rel]);
  }
  loaded = true;
  writeMeta();
  log('vault', `已从快照 ${path.basename(target)} 恢复 ${n} 项核心设定`);
  return { ok: true, n, from: target };
}

// ---------- 状态 ----------

export function status() {
  const bundle = readBundle();
  const snaps = listSnapshots().filter((s) => s.file !== 'latest.vault');
  return {
    sealed: !!bundle,
    mode: modeName(),                                  // 'sealed' = 密室启用；'plain' = 高级授权，明文常驻
    encryption: PROTECT ? 'on' : 'off（高级授权，明文常驻）',
    bundle: BUNDLE_REL,
    inMemory: overlaySize(),
    protectedFiles: protectedList(),
    local: localDir(),
    cloud: cloudDirs().map((c) => path.join(c, LOCAL_VAULT_NAME)),
    snapshots: snaps.length,
    lastSnapshotAt: snaps[0]?.at || null,
    lastSnapshotFile: snaps[0]?.file || null,
  };
}

// ---------- 与 store 的接线 ----------
// readJSON/writeJSON 走到核心设定时，全部改道到这里：读内存、写密文。

registerVault({
  isProtected,
  ensureLoaded,
  /**
   * 写核心设定：更新内存 → 落密文 → 顺手打快照（= 每次迭代留一份）。
   * @returns {boolean} true 表示内容已被接收（磁盘不能也不该再有明文）
   */
  persist(rel, text) {
    try {
      // 高级授权：直接写明文，顺手打快照（迭代留档照旧）
      if (!PROTECT) {
        atomicWrite(rel, text);
        if (rel === 'soul.json' || /^Persona\//.test(rel)) writeMetaFromDisk();
        snapshot({ reason: /^Persona\/[^/]+\.json$/.test(rel) ? `人格迭代 ${rel}` : `核心设定写入 ${rel}` });
        return true;
      }
      overlaySet(rel, text);
      const files = {};
      for (const r of unionList()) {
        const t = overlayGet(r);
        if (t != null) files[r] = t;
      }
      // 从没建过密室的新部署：所有内容此刻都在内存里，直接打成第一份密室
      let fresh = false;
      if (!readBundle()) { fresh = true; seal(); }
      else if (!persistBundle(files)) return true;   // 写不进密室也不许它落到明文
      if (!fresh) writeStub(rel);
      if (/^Persona\//.test(rel) || rel === 'soul.json') writeMeta();
      if (/^Persona\/[^/]+\.json$/.test(rel)) snapshot({ reason: `人格迭代 ${rel}` });
      else snapshot({ reason: `核心设定写入 ${rel}` });
      return true;
    } catch (e) {
      log('vault', `落密室失败：${e.message}`);
      return true;                                  // 宁可丢这一次写，也不落明文
    }
  },
  /** 能不能写：密室里的文件在没解出来之前不许被「半吊子」改写掉；明文模式随便写 */
  writable(rel) {
    return PROTECT ? overlayHas(rel) : true;
  },
});
