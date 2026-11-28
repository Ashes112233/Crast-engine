// Secrets —— 本机 API Key 的落盘加密（AES-256-GCM，零依赖）。
//
// 背景：授权/密室整套拆掉后，QQ 账号可以明文，但模型 API Key 不能裸奔：
// soul.json 会进备份/版本快照，Gate/deepseek-key.txt 也可能被整目录拷走。
// 这里给 Key 做一层「本机可解」的静态加密 —— 防的是“拷走文件夹就能看到 Key”，
// 不是防本机进程（进程本来就有权读 Key，这点和任何本地密钥方案一致）。
//
// 密钥文件：Gate/.secret.key（首次自动生成 32 字节随机值，权限 0600）。
// 加密格式：enc:v1:<iv hex>:<tag hex>:<cipher hex>；解密对明文原样返回（向后兼容）。
// 密钥丢了 = 加密值解不开 → 调用方按“未配置 Key”降级（不会崩），重新填一次即可。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, readJSON, writeJSON, log } from './store.mjs';

const KEY_REL = 'Gate/.secret.key';
const API_KEY_FILE_REL = 'Gate/deepseek-key.txt';
const PREFIX = 'enc:v1:';
let _key = null;

/** 读取/生成本机主密钥（32 字节） */
function key() {
  if (_key) return _key;
  const p = path.join(ROOT, KEY_REL);
  try {
    const buf = fs.readFileSync(p);
    _key = buf.length === 32 ? buf : crypto.createHash('sha256').update(buf).digest();
  } catch {
    _key = crypto.randomBytes(32);
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, _key, { mode: 0o600 });
      log('secrets', `已生成本机密钥 ${KEY_REL}（用于 API Key 落盘加密）`);
    } catch (e) {
      log('secrets', `本机密钥落盘失败（本次仅内存加密）：${e.message}`);
    }
  }
  return _key;
}

/** 是否已是密文格式 */
export function isEncrypted(v) {
  return typeof v === 'string' && v.startsWith(PREFIX);
}

/** 加密一段字符串；空值/已加密原样返回 */
export function encrypt(value) {
  if (value == null || value === '') return value;
  if (isEncrypted(value)) return value;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
  return `${PREFIX}${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${ct.toString('hex')}`;
}

/** 解密；明文原样返回；密文解不开返回空串（调用方按未配置处理） */
export function decrypt(value) {
  if (value == null) return '';
  const s = String(value);
  if (!isEncrypted(s)) return s;
  try {
    const parts = s.slice(PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    const [ivHex, tagHex, ctHex] = parts;
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivHex, 'hex'));
    d.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([d.update(Buffer.from(ctHex, 'hex')), d.final()]).toString('utf8');
  } catch (e) {
    log('secrets', `解密失败（密钥可能已更换，请重新填写 Key）：${e.message}`);
    return '';
  }
}

/**
 * 把 soul.json 里遗留的明文 API Key 加密（幂等，可每次启动调用）。
 * 只处理 cloud.apiKey 与 llm.apiKey —— 服务 token / QQ 账号按需求保持明文。
 * @returns {{ok:boolean, changed:boolean}}
 */
export function migrateSoul() {
  try {
    const s = readJSON('soul.json', null);
    if (!s || typeof s !== 'object') return { ok: false, changed: false };
    let changed = false;
    if (s.cloud && s.cloud.apiKey && !isEncrypted(s.cloud.apiKey)) {
      s.cloud.apiKey = encrypt(s.cloud.apiKey);
      changed = true;
    }
    if (s.llm && s.llm.apiKey && !isEncrypted(s.llm.apiKey)) {
      s.llm.apiKey = encrypt(s.llm.apiKey);
      changed = true;
    }
    if (changed) {
      writeJSON('soul.json', s);
      log('secrets', 'soul.json 中的明文 API Key 已加密（cloud.apiKey / llm.apiKey）');
    }
    // Key 文件同样加密：磁盘上不留明文 sk-...
    try {
      const kp = path.join(ROOT, API_KEY_FILE_REL);
      if (fs.existsSync(kp)) {
        const raw = fs.readFileSync(kp, 'utf8').trim();
        if (raw && !isEncrypted(raw)) {
          fs.writeFileSync(kp, encrypt(raw) + '\n', { encoding: 'utf8', mode: 0o600 });
          log('secrets', `${API_KEY_FILE_REL} 中的明文 Key 已加密`);
          changed = true;
        }
      }
    } catch { /* 文件不可写就保持原状，下次再试 */ }
    return { ok: true, changed };
  } catch (e) {
    log('secrets', `Key 加密迁移失败：${e.message}`);
    return { ok: false, changed: false };
  }
}
