// License —— 部署授权（开源版已移除 / Open-source build: deploy auth removed）
//
// 【开源版说明】原版 SoulEve 用「部署授权」防止文件夹被拷到别的机器冒充运行
// （注册表密钥 + 机器指纹 + Gate/license.json + 核心程序只读锁）。
// 开源版把整套机制替换成本「开放桩」：所有导出接口保持不变（cli/soul/vault/qqbot
// 无需改动），但内部永远按 mode=off 走 —— 不校验、不加密、QQ 账号走明文、
// 核心文件不锁。任何人 clone 下来即可运行，不需要任何授权码或密钥。
//
// 这样一来：
//   - license.enabled() 恒为 false → vault.mjs 的 shouldEncrypt() 直接返回 false
//     → 核心设定始终明文常驻（等于原版「高级授权」的开放态）。
//   - guard() 永远放行，启动不会被锁死。
//   - QQ 账号走 qq.json 明文（向后兼容），不密文存储。
//
// 想重新启用部署授权，请在你自己的私有仓库里恢复原版 license.mjs。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readJSON, writeJSON, log, soul as soulCfg } from './store.mjs';

const QQ_JSON_REL = 'qq.json';

// 让 keyFromCode 仍能派生子密钥（给 vault 手动解封用），但不依赖任何本机密钥/注册表。
const SALT = 'soul-license-v1';
function keyFromCode(code) {
  return crypto.scryptSync(String(code ?? '').trim(), SALT, 32);
}

/** 本机授权密钥：开源版无注册表密钥 → 永远 null */
export function rawSecret() {
  return null;
}

export { keyFromCode };

// ---------- 授权码 → 级别（开源版：任何码都不认，永远返回 null） ----------
export function levelOf() {
  return null;
}

/** 改授权码：开源版无意义，直接拒绝 */
export function setCode() {
  return { ok: false, reason: '开源版已移除部署授权，无法设置授权码' };
}

// ---------- 查询 ----------

/** 授权策略：开源版恒为 off */
export function modeOf() {
  return 'off';
}
export function mode() {
  return 'off';
}
/** 本机是否开启了授权：开源版永远 false */
export function present() {
  return false;
}
/** 授权机制是否生效中：开源版永远 false（→ vault 不加密、QQ 不密文） */
export function enabled() {
  return false;
}

/** 当前状态：永远「已关闭 / 开放」 */
export function status() {
  return {
    mode: 'off',
    enabled: false,
    ok: true,
    level: null,
    note: '开源版默认开放，无部署授权（clone 即可运行，无需授权码）',
  };
}

/**
 * 启动守卫：开源版直接放行。
 * 原版在 enforce 模式下会写 LICENSE-LOCKED.txt 并阻止启动；这里永不触发。
 */
export function guard() {
  log('license', '开源版：部署授权已移除，启动放行（不校验、不加密）');
  return { ok: true, enabled: false, mode: 'off', level: null };
}

// ---------- 授权管理（开源版全部为友好空操作） ----------

/** 首次启用 / 新机授权：开源版无需授权 */
export async function grant() {
  throw new Error('开源版已移除部署授权：clone 即可运行，无需授权码。如需启用请在私有仓库恢复原版 license.mjs。');
}

/** 还原加密的 QQ 账号：开源版无密文，直接成功 */
export function restoreQQ() {
  return { ok: true, moved: false };
}

/** 切换授权策略：开源版恒为 off，忽略入参 */
export function setMode() {
  return { ok: true, mode: 'off' };
}

/** 关闭授权机制：开源版本就开放，无操作成功 */
export function disable() {
  return { ok: true, mode: 'off' };
}

// ---------- QQ 账号（明文兼容，开源版不走密文） ----------

/** qq.json 若有明文 master/self → 开源版不做加密搬运，原样保留 */
export function migrateQQ() {
  return { ok: true, moved: false };
}

/** 读取 QQ 账号：开源版只读 qq.json 明文 */
export function qqAccounts() {
  const q = readJSON(QQ_JSON_REL, null) || {};
  return {
    master: q.master || '',
    self: q.self || '',
    encrypted: false,
  };
}

// ---------- 核心程序保护：开源版不锁文件 ----------

export function sealCore() {
  return 0;
}
export function openCore() {
  return 0;
}

/** 当前级别：开源版永远 null */
export function currentLevel() {
  return null;
}

/**
 * 设置 QQ 账号（开源版）：直接写 qq.json 明文，不加密。
 * 引擎在 license.enabled() 为 false 时不会调用本函数；保留它以便手动/CLI 直接设置。
 */
export function setQQAccounts({ master, self } = {}) {
  const q = readJSON(QQ_JSON_REL, null) || {};
  if (master != null) {
    if (!/^\d{5,12}$/.test(String(master).trim())) return { ok: false, reason: '大号格式不对（5-12 位数字）' };
    q.master = String(master).trim();
  }
  if (self != null) {
    if (!/^\d{5,12}$/.test(String(self).trim())) return { ok: false, reason: '小号格式不对（5-12 位数字）' };
    q.self = String(self).trim();
  }
  try {
    writeJSON(QQ_JSON_REL, q);
    log('license', `QQ 账号已写入 ${QQ_JSON_REL}（明文，开源版默认）`);
    return { ok: true, master: q.master || '', self: q.self || '' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
