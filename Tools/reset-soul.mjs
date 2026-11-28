#!/usr/bin/env node
// ============================================================
// 重新初始化（2026-10-29 加；2026-10-31 加 --full 出厂模式）
//
// 用法：
//   node Tools/reset-soul.mjs                  # 预览（只说要动什么，不动）
//   node Tools/reset-soul.mjs --apply          # 普通清理：清记忆（留核心）、情绪回基线
//   node Tools/reset-soul.mjs --full --apply   # 出厂初始化：清**全部**记忆 + 人格回出厂 + 情绪回基线
//
// 普通模式（--apply）做的是：
//   1) 备份 Memory/ 到 <BACKUP_DIR>\（**放在 Soul 目录之外**，
//      不会进成品包、也不会进 git —— 成品包里不该有旧记忆）
//   2) 清空所有记忆层，**只留核心记忆**（使用者亲口定的那些）
//   3) 清空意识流 / 搁置区 / 会话状态 / 检索索引（索引不清会留幽灵缓存）
//   4) 人际档案只留 master 一条，亲密度回到默认值
//   5) 情绪、心境、对使用者的判断回到基线
//
// 出厂模式（--full）额外做的是：
//   6) 核心记忆也一起清空（**全部**记忆文件）
//   7) 人格回出厂：删掉 Persona/*.json 的 _drift（漂移记录），旋钮/大五恢复 baseline
//   8) 清掉 Memory 下的旧备份目录、双核运行态（brain-state / pending-evolution）
//
// 不动：配置、代码、Extensions、Progress（成长日志）
// 备份里不含 API Key：Key 只在 Gate/deepseek-key.txt，本工具的备份范围（Memory/Persona/情绪）不包含它。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APPLY = process.argv.includes('--apply');
const FULL = process.argv.includes('--full') || process.argv.includes('--factory');
const BACKUP_ROOT = path.join(path.dirname(ROOT), '备份');   // 母目录\备份（不进包）
const memDir = path.join(ROOT, 'Memory');

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const backupDir = path.join(BACKUP_ROOT, `${FULL ? '初始化' : '记忆'}-${stamp}`);

const steps = [];

function copyTree(rel) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) return;
  const dst = path.join(backupDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

/** 备份：记忆 + 人格 + 情绪（都不含 Key；Key 在 Gate/，不在此列） */
function backupAll() {
  for (const rel of ['Memory', 'Persona', 'Chemical/chemical.json', 'Affect']) copyTree(rel);
}

async function main() {
  // 密室（核心设定加密）在普通授权机器上是密文：先解到内存，否则读 Persona 会读到占位符。
  try { const v = await import('../engine/vault.mjs'); v.load(); } catch { /* 没密室/没授权时按老样子 */ }

  const store = await import('../engine/store.mjs');
  const memory = await import('../engine/memory.mjs');
  const chemical = await import('../engine/chemical.mjs');
  const { readJSON, writeJSON } = store;

  // ---- 1. 备份（先备份，再动；预览阶段不建目录） ----
  steps.push([`备份 Memory/Persona/情绪 → ${backupDir}`, () => backupAll()]);

  // ---- 2. 清记忆（出厂模式连核心一起清） ----
  steps.push([
    FULL ? '清空全部记忆层（含核心记忆）' : '清空所有记忆层（保留核心记忆）',
    () => { memory.clearAll({ keepCore: !FULL, backup: false }); },
  ]);

  // ---- 3. 人际档案 ----
  steps.push([FULL ? '人际档案清空（重新认识使用者）' : '人际档案只留 master（亲密度回默认 0.6）', () => {
    const f = path.join(ROOT, 'Memory', 'people.json');
    if (FULL) { fs.writeFileSync(f, '{}\n', 'utf8'); return; }
    const cur = (() => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } })();
    const master = cur.master || {};
    const out = {
      master: {
        ...master,
        known: master.known || {},
        guessed: master.guessed || {},
        moods: [],
        mood: '',
        need: '',
        affinity: 0.6,
        updatedAt: new Date().toISOString(),
      },
    };
    fs.writeFileSync(f, JSON.stringify(out, null, 2), 'utf8');
  }]);

  // ---- 4. 自我叙事重置 ----
  steps.push(['自我叙事重置', () => {
    const f = path.join(ROOT, 'Memory', 'self.json');
    try {
      fs.writeFileSync(f, JSON.stringify({
        narrative: '我是蓝毛小女仆，住在这台设备里。',
        updatedAt: new Date().toISOString(),
        discovered: [],
      }, null, 2), 'utf8');
    } catch { /* 没有就算了 */ }
  }]);

  // ---- 5. 人格回出厂（仅 --full）----
  if (FULL) {
    steps.push(['人格回出厂（删 _drift，旋钮/大五恢复 baseline）', () => {
      const dir = path.join(ROOT, 'Persona');
      if (!fs.existsSync(dir)) return;
      let n = 0;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json') || f === 'index.json') continue;
        const rel = `Persona/${f}`;
        const p = readJSON(rel, null);
        if (!p) continue;
        // 没有漂移记录的人格本来就在出厂状态 → 一个字节都不动（避免给 git 制造无意义的行尾改动）
        if (!p._drift) continue;
        const base = p._drift.baseline;
        if (base?.knobs) p.knobs = { ...base.knobs };
        if (base?.ocean) p.ocean = { ...base.ocean };
        delete p._drift;
        writeJSON(rel, p);
        n += 1;
      }
      return n;
    }]);
  }

  // ---- 6. 清掉 Memory 下的旧备份目录与双核运行态（仅 --full）----
  if (FULL) {
    steps.push(['清掉 Memory 下的旧备份目录 + 双核运行态', () => {
      if (fs.existsSync(memDir)) {
        for (const f of fs.readdirSync(memDir)) {
          if (f.startsWith('backup-')) fs.rmSync(path.join(memDir, f), { recursive: true, force: true });
        }
      }
      for (const rel of ['Memory/brain-state.json', 'Memory/pending-evolution.jsonl', 'Memory/media-state.json']) {
        const p = path.join(ROOT, rel);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
    }]);
  }

  // ---- 7. 情绪 / 心境 / 对使用者的判断回基线 ----
  steps.push(['情绪回基线', () => { chemical.reset(); }]);
  steps.push(['Affect 状态重置', () => {
    const f = path.join(ROOT, 'Affect', 'state.json');
    if (fs.existsSync(f)) {
      fs.writeFileSync(f, JSON.stringify({
        other: { emotion: 'calm', intensity: 0.2, valence: 0.5, confidence: 0.15, reason: '', at: Date.now() },
        relation: { closeness: 0, trust: 0.5, safety: 0.5, tension: 0 },
        lastText: '',
        updatedAt: Date.now(),
      }, null, 2), 'utf8');
    }
    const p = path.join(ROOT, 'Affect', 'profile.json');
    if (fs.existsSync(p)) {
      try {
        const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
        for (const k of Object.keys(cur)) {
          if (k.startsWith('_')) continue;
          if (cur[k] && typeof cur[k] === 'object' && !Array.isArray(cur[k])) {
            for (const k2 of Object.keys(cur[k])) if (typeof cur[k][k2] === 'number') cur[k][k2] = 0;
          }
        }
        fs.writeFileSync(p, JSON.stringify(cur, null, 2), 'utf8');
      } catch { /* ignore */ }
    }
  }]);

  // ---- 8. 重建向量索引 ----
  steps.push(['向量索引重建（删掉旧的，等她下次检索时增量补）', () => {
    for (const name of ['search-index.json', 'vectors.bin']) {
      const f = path.join(ROOT, 'Memory', name);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }]);

  console.log(APPLY
    ? (FULL ? '开始出厂初始化（清全部记忆 + 人格回出厂 + 情绪回基线）：' : '开始重新初始化：')
    : `将要做的（加 --apply 才真做${FULL ? '；当前是 --full 出厂模式' : ''}）：`);
  for (const [what] of steps) console.log('  · ' + what);
  console.log('');
  if (!APPLY) {
    console.log('（预览结束，什么都没动）');
    return;
  }
  for (const [what, fn] of steps) {
    try { fn(); console.log('  ✓ ' + what); }
    catch (e) { console.log('  ✗ ' + what + ' —— ' + e.message); }
  }
  console.log('\n完成。备份在：' + backupDir);
  console.log('提示：重启服务后生效（Soul.cmd stop → Soul.cmd start）。');
}

main().catch((e) => { console.error('出错了：', e.message); process.exit(1); });
