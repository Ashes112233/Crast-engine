// Soul 命令行：手动对话、查看状态、模拟运行、时间同步、人格与模型管理。
// 用法：node cli.mjs <status|cloud|chat|speak|mood|sim|sync|reflect|learn|persona|models|self|stream|mode|web|voice|sound|listen>
import readline from 'node:readline';
import { soul as soulCfg, log, readJSON } from './store.mjs';
import * as time from './time.mjs';
import * as chemical from './chemical.mjs';
import * as logic from './logic.mjs';
import * as memory from './memory.mjs';
import * as progress from './progress.mjs';
import * as pet from './pet.mjs';
import * as persona from './persona.mjs';
import * as consciousness from './consciousness.mjs';
import * as selfMod from './self.mjs';
import * as belief from './belief.mjs';
import { models } from './llm.mjs';
import * as brain from './brain.mjs';
import * as web from './web.mjs';
import * as mode from './mode.mjs';
import * as core from './soul.mjs';
import * as audio from './audio.mjs';
import * as vision from './vision.mjs';
import * as license from './license.mjs';
import * as secrets from './secrets.mjs';

globalThis.__soul_consciousness = consciousness;

/**
 * 交互式读一段密钥：输入不回显，不写日志、不进历史。
 *
 * 2026-10-31 修「总控台 K→1 没有提示、看起来卡死」：
 * 以前只判断 stdin.isTTY，且外层 PowerShell 用 `| Out-Host` 接管道 —— 隐藏输入的回显关掉了，
 * 提示又不带换行，被管道一缓冲就什么都看不见，人以为卡死。
 * 现在：只有 stdin+stdout 都是交互终端才走隐藏输入；一旦被管道/重定向，就退回**可见输入**，
 * 并且先把提示连换行一起打出来（`> ` 提示符单独一行），保证任何终端都能看见、能输入。
 */
function askSecret(prompt) {
  const proc = globalThis.process;
  const interactive = !!(proc?.stdin?.isTTY && proc?.stdout?.isTTY);
  // 3 分钟没人输入就取消：宁可明确报「超时」，也不留一个看起来卡死的进程（安全网）。
  const TIMEOUT_MS = 180000;
  if (!interactive) {
    return new Promise((resolve) => {
      let rl = null;
      let done = false;
      let timer = null;
      const finish = (v) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try { rl?.close(); } catch { /* ignore */ }
        resolve(String(v || '').trim());
      };
      try { proc.stdout.write(`${prompt}（当前不是交互终端：输入会显示出来，直接回车取消）：\n`); } catch { /* ignore */ }
      timer = setTimeout(() => { try { proc.stdout.write('\n（3 分钟没有输入，已取消）\n'); } catch { /* ignore */ } finish(''); }, TIMEOUT_MS);
      rl = readline.createInterface({ input: proc.stdin, output: proc.stdout });
      rl.on('close', () => finish(''));
      rl.question('> ', (ans) => finish(ans));
    });
  }
  return new Promise((resolve) => {
    const out = proc.stdout;
    const stdin = proc.stdin;
    const DEL = String.fromCharCode(127);
    const CTRL_C = String.fromCharCode(3);
    const CTRL_D = String.fromCharCode(4);
    let buf = '';
    let timer = null;
    const finish = (cancel) => {
      if (timer) clearTimeout(timer);
      try { stdin.setRawMode(false); } catch { /* ignore */ }
      stdin.removeListener('data', onData);
      try { stdin.pause(); } catch { /* ignore */ }
      out.write('\n');
      resolve(cancel ? '' : buf);
    };
    const onData = (chunk) => {
      const c = String(chunk);
      if (c === '\n' || c === '\r' || c === CTRL_D) { finish(false); return; }
      if (c === CTRL_C) { finish(true); return; }
      if (c === DEL || c === '\b') { if (buf.length) { buf = buf.slice(0, -1); out.write('\b \b'); } return; }
      buf += c;
    };
    out.write(`${prompt}（输入不显示，粘贴后回车）：`);
    try { stdin.setRawMode(true); } catch { /* 有些终端不支持 raw：继续按行读也行 */ }
    stdin.resume();
    stdin.on('data', onData);
    timer = setTimeout(() => { try { out.write('\n（3 分钟没有输入，已取消）\n'); } catch { /* ignore */ } finish(true); }, TIMEOUT_MS);
  });
}

const [cmd, ...args] = (globalThis.process?.argv || []).slice(2);

async function main() {
  // 命令行也是独立进程，先把密室解到内存，否则读 soul.json 只能读到占位符。
  // 少了这一步，cli 里所有要读主设置的命令（qq login 的端口与 token 等）都会失灵。
  try {
    const v = await import('./vault.mjs');
    v.load();
  } catch { /* 没密室/没密钥时按老样子工作，不拦着 */ }
  // API Key 落盘加密（幂等）：CLI 也可能先于服务启动，顺手把明文 Key 换成密文。
  try { secrets.migrateSoul(); } catch { /* 加密失败不影响命令执行 */ }
  switch (cmd) {
    case 'status': {
      const ch = chemical.loadState();
      const t = time.load();
      const mem = memory.stats();
      const p = progress.load();
      const b = logic.loadBelief();
      const snap = chemical.snapshot();
      console.log(`Soul 状态`);
      console.log(`  身份：${selfMod.identity().name}（${selfMod.identity().selfConcept}）｜人格：${persona.current()?.name} [${persona.loadIndex().current}]`);
      console.log(`  内部时间：${time.internalDate().toLocaleString('zh-CN')}（${t.clock.mode}，速度 ${t.clock.speed}x）`);
      console.log(`  情绪：${ch.dominant}｜PAD 愉悦 ${snap.pad.p} 唤醒 ${snap.pad.a} 支配 ${snap.pad.d}｜心境 ${JSON.stringify(snap.mood)}｜压力 ${snap.stress}`);
      console.log(`  情绪分布：`, snap.levels);
      console.log(`  意识焦点：${consciousness.workspace().focus?.content?.slice(0, 50) || '（空）'}`);
      console.log(`  模型：chat=${models.select('chat').model} / fast=${models.select('fast').model} / vision=${models.select('vision').model}`);
      console.log(`  记忆：`, Object.entries(mem).map(([k, v]) => `${memory.dims()[k]?.name || k} ${v}`).join('｜'));
      console.log(`  目标进度：${b.prime.statement} → ${(b.prime.progress * 100).toFixed(1)}%`);
      console.log(`  学习轮次：${p.state?.cycles ?? 0}，补丁 ${p.state?.patchesApplied ?? 0}，今日改写 ${p.state?.rewritesToday ?? 0}/${p.policy?.maxRewritesPerDay}`);
      console.log(`  特质：`, Object.fromEntries(Object.entries(chemical.loadTraits().traits || {}).map(([k, v]) => [k, v.value])));
      break;
    }
    case 'cloud': {
      // 云端大脑（DeepSeek）Key 与路由。Key 只存 Gate/deepseek-key.txt：
      // 不进 soul.json（版本库）、不进任何备份/快照/同步包；换设备后由使用者手动粘贴一次。
      const [act, ...rest] = args;
      const ks = brain.keyStatus();
      const c = brain.cfg();
      const bs = brain.status();
      if (!act || act === 'status') {
        console.log('双核大脑（DeepSeek）');
        console.log(`  Key：${ks.configured ? `已配置 ${ks.masked}（来源 ${ks.source}）` : '未配置 → 纯本机模式'}`);
        console.log(`  存放：${ks.path}（Gate/，不进备份、不进 git；总控台：Soul.cmd cloud set）`);
        console.log(`  模型：chat=${c.chatModel} / reasoner=${c.reasonerModel}`);
        console.log(`  超时：云端 ${c.timeoutMs}ms / reasoner ${c.reasonerTimeoutMs}ms / 本机兜底 ${c.localTimeoutMs}ms`);
        console.log(`  上限：chat max_tokens=${c.maxTokens} / reasoner=${c.maxTokensReasoner}`);
        console.log(`  路由：${bs.mode}${bs.degraded ? '（断网降级，人格演化已锁）' : ''}`);
        console.log(`  最近成功：${bs.lastOkAt || '—'}｜最近错误：${bs.lastError || '—'}`);
        break;
      }
      if (act === 'set') {
        // 优先读 PowerShell 用 Read-Host -AsSecureString 读好后塞进环境变量的 Key（粘贴最稳、不回显）；
        // 其次是命令行显式传参；最后才是本进程交互盲输。这样总控台粘贴绝不会混进控制字符。
        const k = process.env.SOUL_DEEPSEEK_KEY?.trim() || rest[0] || await askSecret('粘贴 DeepSeek API Key');
        const r = brain.setApiKeyFile(k);
        console.log(r.ok ? `已保存：${r.masked} → ${r.path}` : `保存失败：${r.reason}`);
        if (r.ok) {
          console.log('  · 只存在本机 Gate/ 下，备份/回滚/换设备都不会带上它（新设备重新粘贴一次即可）。');
          console.log('  · 下一个请求就生效，不用重启服务；用 cloud test 可探活。');
        }
        break;
      }
      if (act === 'clear' || act === 'delete' || act === 'rm') {
        const r = brain.clearApiKeyFile();
        console.log(r.ok ? '已清除本机 Key → 回到纯本机模式。' : `清除失败：${r.reason}`);
        break;
      }
      if (act === 'test') {
        if (!ks.configured) { console.log('还没配置 Key：先 Soul.cmd cloud set'); break; }
        console.log('正在探活（GET /user/balance，不消耗 token）…');
        const ok = await brain.probe({ force: true });
        const after = brain.status();
        console.log(ok ? `连接正常，当前路由：${after.mode}` : `连接失败：${after.lastError || '未知原因'}（断网时会自动降级本机）`);
        break;
      }
      console.log('用法：cloud [status|set|clear|test]');
      break;
    }
    case 'persona': {
      const [act, id, ...rest] = args;
      if (!act || act === 'list') {
        console.log('可用人格：');
        for (const p of persona.list()) console.log(`  ${p.id}${p.id === persona.loadIndex().current ? ' ← 当前' : ''}｜${p.name}${p.native ? '（内置）' : ''}｜${p.desc}`);
        break;
      }
      if (act === 'use') { console.log(persona.use(id)); break; }
      if (act === 'show') { console.log(JSON.stringify(persona.get(id || persona.loadIndex().current), null, 1)); break; }
      if (act === 'copy') { console.log(persona.create(id, { name: rest.join(' ') || id }, { from: args[2] || persona.loadIndex().current })); break; }
      // 手动催一次人格漂移（正常情况下她自己按节奏来，这里只是使用者想看她现在会怎么变）
      if (act === 'drift') { console.log(await progress.personaDrift({ force: true })); break; }
      // 看她自己改过自己哪些地方
      if (act === 'log') {
        const cur = persona.current();
        const d = cur?._drift;
        if (!d) { console.log(`${cur?.id} 还没发生过人格漂移`); break; }
        console.log(`初始样子：${JSON.stringify(d.baseline)}`);
        console.log(`已漂移 ${d.rounds || d.log?.length || 0} 轮，最近几轮：`);
        for (const e of (d.log || []).slice(-5)) {
          console.log(`  ${e.at.slice(0, 16)}｜${(e.applied || []).map((a) => `${a.field}${a.delta > 0 ? '+' : ''}${a.delta}`).join('，')}｜${e.note || ''}`);
        }
        break;
      }
      // 回到出厂人格：删掉 _drift（baseline 与漂移记录一起清掉）
      if (act === 'reset') {
        const cur = persona.current();
        const base = cur?._drift?.baseline;
        if (!base) { console.log(`${cur?.id} 没有漂移记录，本来就是初始样子`); break; }
        persona.update(cur.id, { knobs: base.knobs, ocean: base.ocean, _drift: null });
        const pp = progress.load();
        pp.state = { ...(pp.state || {}), lastPersonaDriftAt: null, personaDriftDialogsAt: null };
        progress.save(pp);
        console.log(`${cur.id} 已恢复到初始人格`);
        break;
      }
      console.log('用法：persona list｜use <id>｜show [id]｜copy <新id> <来源id>｜drift｜log｜reset');
      break;
    }
    case 'models': {
      const [act, a, b2] = args;
      if (act === 'refresh') {
        await models.refresh({ force: a === 'force' });
      } else if (act === 'pin') {
        models.setManual(a, b2);
        console.log(`已钉住 ${a} → ${b2}`);
      }
      const s = models.summary();
      console.log('本地模型（按能力排序，谁聪明用谁）：');
      for (const m of s.models) console.log(`  ${String(m.score).padStart(3)} 分｜${m.name}｜${m.tps} tok/s｜${(m.tags || []).join(',')}`);
      console.log('  择优：chat →', s.best.model, '｜fast →', s.fast.model, '｜vision →', s.vision.model);
      break;
    }
    case 'self': {
      const [act, ...rest] = args;
      if (act === 'introspect') { console.log(selfMod.introspect(rest.join(' '))); break; }
      if (act === 'narrative') { console.log(selfMod.buildNarrative()); break; }
      if (act === 'master') { console.log(selfMod.modelOf('master') || '（还没建立对使用者的模型）'); break; }
      const s = selfMod.snapshot();
      console.log(`自我：${s.name} @ ${s.device}（${s.selfConcept}）`);
      console.log(`自我叙事：${s.narrative}`);
      console.log(`自我观察 ${s.discoveries} 条，自认盲区 ${s.blindSpots} 条`);
      console.log(`对使用者的模型：`, s.master || '（暂无）');
      console.log(`内省：`, selfMod.introspect(rest.join(' ')));
      break;
    }
    case 'stream': {
      console.log('意识流（最近）：');
      for (const s of consciousness.stream(Number(args[0] || 10))) {
        console.log(`  ${new Date(s.ts).toLocaleTimeString('zh-CN')} 焦点：${s.focus?.content?.slice(0, 60) || '—'}`);
      }
      console.log('当前工作空间：', consciousness.workspace().items.map((i) => `[${i.source}]${i.content.slice(0, 40)}`));
      break;
    }
    case 'judge': {
      // 明辨是非：看看她会怎么对待一条待学内容
      const ev = await belief.learn({ text: args.join(' '), source: 'unknown', confidence: 0.6, useModel: true });
      console.log(ev);
      break;
    }
    case 'chat': {
      const out = await core.process(args.join(' ') || '（无输入）', { who: 'master', channel: 'cli' });
      console.log(`[${out.emotionName}｜${out.motion}]\n${out.text}`);
      if (out.pending?.length) console.log('待确认操作：', out.pending);
      // 语音模式开着、或使用者刚说了「念一下XX」→ 这条在本机念出来（QQ 通道由 qqbot 自己发）
      if (out?.voice === true) {
        const vm = await import('./voicemode.mjs');
        const r = await vm.speakLocal(out.text, { once: out.voiceOnce === true });
        if (!r.ok) console.log(`（没念成：${r.reason}）`);
      }
      break;
    }
    case 'speak': {
      // 使用者在命令行明确敲了 speak = 直接指令，不走自主开口的 [SKIP] 自由否决权。
      const out = await core.speak({ channel: 'cli', hint: args.join(' '), force: true });
      console.log(`[${out.emotionName}｜${out.motion}]\n${out.text || ''}`);
      break;
    }
    case 'mood': {
      const e = chemical.expression();
      console.log(e);
      break;
    }
    case 'learn': {
      const r = await progress.learnCycle({ forced: true, source: args[0] });
      console.log('学习结果：', r);
      break;
    }
    case 'fit': {
      // 体检本机配置并把本地 AI 调到最适合这台电脑的状态（--apply 写入，--bench 测速）
      const { main } = await import('../adapter/fit.mjs');
      await main(args);
      break;
    }
    case 'memory': {
      const a = (args[0] || '').trim();
      if (a === 'clear' || a === 'reset') {
        const keepCore = args.includes('--keep-core');
        const r = memory.clearAll({ keepCore });
        console.log(`记忆已清空：${r.removed} 个文件${keepCore ? '（保留核心记忆）' : ''}${r.backupDir ? `，旧记忆备份在 ${r.backupDir}` : ''}`);
      } else if (a === 'stats') {
        console.log('记忆统计：', memory.stats());
      } else if (a === 'consolidate') {
        const r = await Promise.resolve(memory.consolidate());
        r.forgetHooks = await memory.flushForgetHooks();
        console.log('整理结果：', r);
      } else if (a === 'core') {
        const list = memory.coreList(50);
        console.log(`核心记忆 ${list.length} 条：`);
        for (const c of list) console.log(`  - ${c.text || c.trigger}`);
      } else if (a === 'promote' || a === 'demote') {
        // 手动改层级：node cli.mjs memory promote 年糕 core
        // （以前 setTier 写了却没有入口，使用者想把某条升进核心只能手工改文件）
        const kw = String(args[1] || '').trim();
        const tier = String(args[2] || (a === 'promote' ? 'core' : 'short')).trim();
        if (!kw) { console.log('用法：node cli.mjs memory promote <关键词> <core|long|short>'); break; }
        const r = memory.setTier((rec) => JSON.stringify(rec).includes(kw), tier);
        console.log(`已把含「${kw}」的 ${r.moved} 条记忆移到 ${r.tier} 层`);
      } else if (a === 'retract') {
        // A12：使用者说「你记错了」的入口。默认只预览，加 --apply 才真删。
        //   Soul.cmd memory retract 年糕          → 看看会删掉什么
        //   Soul.cmd memory retract 年糕 --apply   → 确认后真删
        const kw = String(args[1] || '').trim();
        if (!kw) { console.log('用法：Soul.cmd memory retract <关键词> [--apply]'); break; }
        const r = memory.retractMatch(kw, { apply: args.includes('--apply') });
        if (!r.ok) { console.log(r.error); break; }
        if (r.preview) {
          console.log(`含「${kw}」的记忆 ${r.total} 条（预览，未删除）：`);
          for (const h of r.hits) console.log(`  [${h.kind}] ${h.text}`);
          console.log(r.total ? `\n确认要删就加 --apply：Soul.cmd memory retract ${kw} --apply` : '（没有匹配的）');
        } else {
          console.log(`已撤回 ${r.removed} 条含「${kw}」的记忆`);
        }
      } else {
        console.log('用法：node cli.mjs memory <stats|consolidate|core|clear [--keep-core]|retract <关键词> [--apply]>');
      }
      break;
    }
    case 'optimize': {
      console.log('优化：', await progress.optimizeCycle());
      break;
    }
    case 'mode': {
      const a = (args[0] || '').trim();
      if (a === 'work' || a === 'companion') console.log(mode.set(a));
      else if (a === 'toggle') console.log(mode.toggle());
      else console.log('当前状态：', mode.status(), '｜可用模式：', Object.keys(mode.load().modes || {}),
        '\n用法：node cli.mjs mode <work|companion|toggle>');
      break;
    }
    case 'voice': {
      // 语音模式：默认关（打字聊天）。使用者点名「接下来请用语音进行对话」才开，
      // 说「切换回文本对话」再关 —— 控制台这里可以手动看状态 / 直接切。
      const vm = await import('./voicemode.mjs');
      await vm.main(args);
      break;
    }
    case 'sound': {
      // 声音设置总览 + 改「听」的参数。叫 sound 不叫 listen 是因为 listen 已经被
      // 「开麦克风听几秒」这个动作占了（node cli.mjs listen 6），两个不能重名。
      //   node cli.mjs sound                   看两套（她的音色 / 识别你的声音）
      //   node cli.mjs sound set lang zh|en|auto
      //   node cli.mjs sound set seconds 8 / set device "麦克风名" / set model base / set onBattery lite
      const lis = await import('./listening.mjs');
      await lis.main(args);
      break;
    }
    case 'speech': {
      // 「她说什么语言」这一侧（跟 sound 的「她听什么」分开）。
      //   node cli.mjs speech                  看设置
      //   node cli.mjs speech set lang zh      强制用中文念
      //   node cli.mjs speech set lang auto    按文本自动判断
      //   node cli.mjs speech set defaultVoice voicepack
      const sl = await import('./speechlang.mjs');
      await sl.main(args);
      break;
    }
    case 'gate': {
      // 安全门总控（2026-10-30 收拢）。
      //
      // 【为什么要搬到这里】Soul.cmd 的菜单和命令行以前是两条路：
      //   菜单 → Tools/soul-ctl.ps1 → engine/gate-cli.mjs
      //   命令行 → 没法用（gate-cli 只在 soul-ctl 里被调）
      // 于是出现「菜单能禁、命令行禁不了」的分叉。
      // 现在 cli.mjs 是**唯一事实源**：菜单那几条也改成转发到这儿，
      // 两条路径永远走同一份逻辑。
      //
      // 直接复用 gate-cli 的实现（gate-cli.mjs 是独立入口，Soul 没起来时也要能用）。
      const gc = await import('./gate-cli.mjs');
      await gc.run(args);
      break;
    }
    case 'permit': {
      // 麦克风 / 摄像头许可。
      //   node cli.mjs permit microphone [分钟]   允许（不给分钟=长期）
      //   node cli.mjs permit camera [分钟]
      //   node cli.mjs unpermit microphone        收回
      const gc = await import('./gate-cli.mjs');
      // 2026-11-07 修：以前把 'permit' 这个命令词丢了，转发成 gc.run(['microphone','60'])，
      // gate-cli 的 switch 根本匹配不上，等于这个入口一直是坏的。
      await gc.run(['permit', String(args[0] || '').toLowerCase(), ...args.slice(1)]);
      break;
    }
    case 'voicepack': {
      // 语音包状态说明：模型由部署者自行获取，仓库不提供下载链接或权重。
      console.log('语音模型请自行下载，放到 soul.json 里配置的 Models/voices/<音色名>/ 目录（含 .pth 与可选 .index）。');
      console.log('未就位时发声会自动回退系统语音，不影响核心对话。');
      break;
    }
    case 'web': {
      const q = args.join(' ') || '人工智能';
      const g = await web.gather(q, { pages: 6 });
      if (!g) { console.log('没抓到相关内容（网络不通或被过滤）'); break; }
      console.log(`话题：${g.topic}`);
      console.log(g.text.slice(0, 1200));
      console.log('\n来源：');
      for (const s of g.sources) console.log(`  [${s.source}] ${s.title} — ${s.url}`);
      break;
    }
    case 'reflect': {
      const r = await progress.reflect();
      console.log(r || '（还没有足够对话可以反思）');
      break;
    }
    case 'sync': {
      time.syncToReal();
      console.log('已与现实时间同步：', new Date().toLocaleString('zh-CN'));
      break;
    }
    case 'sim': {
      const hours = Number(args[0] || 12);
      await simulate(hours);
      break;
    }
    case 'pet': {
      const r = await pet.sync({ text: args.join(' ') || '使用者，我在呢。', emotion: chemical.loadState().dominant, intensity: 0.5 });
      console.log('桌宠同步：', r);
      break;
    }
    case 'listen': {
      const sec = Number(args[0] || 6);
      const r = await audio.listen(sec);
      console.log(r.ok ? `听到了：${r.text || '（没听到说话声）'}` : `听失败：${r.error}`);
      if (r.ok && r.text) {
        const out = await core.process(r.text, { who: 'master', channel: 'voice' });
        console.log(`她说：${out.text}`);
        // 使用者在麦克风这头说话，她该用声音回 —— 语音模式开着或点名「念一下」都念出来
        if (out?.voice === true) {
          const vm = await import('./voicemode.mjs');
          const rr = await vm.speakLocal(out.text, { once: out.voiceOnce === true });
          if (!rr.ok) console.log(`（没念成：${rr.reason}）`);
        }
      }
      break;
    }
    case 'transcribe': {
      const r = await audio.transcribeFile(args[0]);
      console.log(r.ok ? r.text : `失败：${r.error}`);
      break;
    }
    case 'see': {
      const r = await vision.see({ file: args[0], question: args.slice(1).join(' ') || undefined });
      console.log(r.ok ? r.text : `失败：${r.error}`);
      break;
    }
    case 'see-screen': {
      const r = await vision.seeScreen(args.join(' ') || undefined);
      console.log(r.ok ? r.text : `失败：${r.error}`);
      break;
    }
    // QQ：看一眼接入情况 / 登录小号 / 手动发一条
    // ---------- 软件清单：她能开哪些软件（路径不写死在代码里，都在这儿登记） ----------
    case 'apps': {
      const a = await import('./apps.mjs');
      const o = a.overview();
      console.log(`已认得 ${o.total} 项（手工登记 ${Object.keys(o.aliases).length}，自动搜到 ${o.autoCount}，目录扫出 ${o.scanned}）`);
      console.log(`上次自动搜索：${o.autoAt}`);
      console.log(`扫描目录：${o.dirs.length ? o.dirs.join('\n          ') : '（还没配，用 app-dir-add <目录> 加）'}`);
      console.log(`往下看 ${o.scanDepth} 层`);
      if (Object.keys(o.aliases).length) {
        console.log('手工登记：');
        for (const [k, v] of Object.entries(o.aliases)) console.log(`  ${k}  →  ${v}`);
      }
      const list = a.appIndex();
      if (list.length) {
        console.log('能直接叫名字打开的前 40 个：');
        for (const i of list.slice(0, 40)) console.log(`  ${i.name}${i.source === 'alias' ? '（登记）' : ''}`);
        if (list.length > 40) console.log(`  …还有 ${list.length - 40} 个`);
      }
      console.log('\n用法：app-autoscan / app-dir-add <目录> / app-dir-rm <目录> / app-add <名字> <目标> / app-rm <名字>');
      break;
    }
    case 'app-autoscan': {
      // 自己把整机上装了什么找出来登记（读注册表的「已安装程序」+「App Paths」）
      const a = await import('./apps.mjs');
      const dry = args.includes('--dry');
      console.log(dry ? '先看看能搜到什么（不写入）…' : '正在搜整机的已安装软件…');
      const r = a.autoScan({ apply: !dry });
      if (!r.ok) { console.error(r.error); break; }
      console.log(`搜到 ${r.found} 个${dry ? '（没写入，去掉 --dry 才会登记）' : '，已写进 soul.json → apps.auto'}`);
      if (r.sample?.length) console.log(`例如：${r.sample.join('、')}`);
      console.log('手工登记的永远优先，重扫不会覆盖；名字不满意用 app-add 自己登记一个即可。');
      break;
    }
    case 'app-dir-add': {
      const a = await import('./apps.mjs');
      const dir = args[0];
      if (!dir) { console.error('用法：node cli.mjs app-dir-add <目录>'); break; }
      const r = a.addDir(dir);
      if (!r.ok) { console.error(`没加成：${r.error}`); break; }
      const idx = a.appIndex({ force: true });
      console.log(`已登记目录 ${dir}${r.already ? '（本来就有）' : ''}`);
      console.log(`现在一共认得 ${idx.length} 个软件。用 apps 看清单，或 app-add <名字> <目标> 手工补个别名。`);
      break;
    }
    case 'app-dir-rm': {
      const a = await import('./apps.mjs');
      const r = a.rmDir(args[0] || '');
      console.log(r.ok ? `已移除目录，还剩：${r.dirs.join('、') || '（空）'}` : `没移除：${r.error}`);
      break;
    }
    case 'app-add': {
      const a = await import('./apps.mjs');
      // 目标可能是含空格的路径，后面几段拼回去
      const name = args[0];
      const target = args.slice(1).join(' ');
      const r = a.addAlias(name, target);
      if (!r.ok) { console.error(r.error); break; }
      console.log(`登记好了：「${r.name}」→ ${r.target}`);
      console.log(`（现在手工登记 ${r.count} 个。它是最高优先级——同名的话先认登记的。）`);
      break;
    }
    case 'app-rm': {
      const a = await import('./apps.mjs');
      const r = a.rmAlias(args[0] || '');
      console.log(r.ok ? `已删掉「${r.name}」，还剩 ${r.count} 个` : r.error);
      break;
    }

    case 'safety': {
      // 使用者自己说了算的安全白名单（2026-10-28 定的）：
      //   碰上不许做的事 → 先问使用者，同意了才做，并把这一条自动加进白名单
      const s = await import('./safety.mjs');
      const a = (args[0] || 'status').trim();
      try {
        if (a === 'init') {
          const r = s.materialize();
          console.log(r.existed ? `配置文件已经有了：${r.file}` : `已生成：${r.file} —— 用记事本打开就能改，每一项下面都写了作用。`);
        } else if (a === 'reload') {
          s.reload();
          console.log('已重新读取 Gate/safety.json（改完文件不用重启 Soul，下次判定就生效）');
        } else if (a === 'allow') {
          // safety allow paths "D:\某目录"  |  safety allow commands "taskkill"
          const r = s.allow(args[1], args.slice(2).join(' '));
          console.log(r.ok ? `已加入白名单（${r.kind}）：${r.entry}\n以后这类操作不再问你了。` : `失败：${r.error}`);
        } else if (a === 'deny') {
          const r = s.deny(args[1], args.slice(2).join(' '));
          console.log(r.ok ? `已加入黑名单（${r.kind}）：${r.entry}\n这条白名单也救不了，永远不做。` : `失败：${r.error}`);
        } else if (a === 'rm') {
          const r = s.rm(args[1], args.slice(2).join(' '));
          console.log(r.ok ? `已移除（${r.kind}）：${r.entry}` : `失败：${r.error}`);
        } else if (a === 'pending') {
          const list = s.pendings();
          if (!list.length) { console.log('没有在等使用者点头的请示。'); break; }
          for (const x of list) {
            console.log(`\n[${x.id}] ${x.why}  已等 ${Math.round((Date.now() - new Date(x.askedAt).getTime()) / 60000)} 分钟`);
            console.log(`  动作：${x.action.slice(0, 140)}`);
            console.log(`  同意后自动加进白名单：${x.kind} → ${x.entry}`);
          }
          console.log(`\n答复：node engine/cli.mjs safety agree ${list[list.length - 1].id}`);
        } else if (a === 'agree' || a === 'ok') {
          const list = s.pendings();
          const id = args[1] || (list.length ? list[list.length - 1].id : '');
          if (!id) { console.log('没有等待中的请示可以答复。'); break; }
          const r = s.answer(id, true);
          console.log(r.ok ? r.message : `失败：${r.error}`);
        } else if (a === 'reject' || a === 'no') {
          const list = s.pendings();
          const id = args[1] || (list.length ? list[list.length - 1].id : '');
          if (!id) { console.log('没有等待中的请示可以答复。'); break; }
          const r = s.answer(id, false);
          console.log(r.ok ? r.message : `失败：${r.error}`);
        } else {
          const p = s.summary();
          console.log(`安全白名单：${p.enabled ? '启用' : '停用'}    配置：${p.file}`);
          console.log('\n路径白名单（这些地方她能自由读写）：');
          for (const x of p.paths.allow) console.log(`  + ${x}`);
          console.log('路径黑名单（白名单写了也不管用）：');
          for (const x of p.paths.deny) console.log(`  - ${x}`);
          console.log('\n命令白名单（跳过配额限制，直接放行）：');
          for (const x of p.commands.allow) console.log(`  + ${x}`);
          console.log('命令黑名单（永远不执行）：');
          for (const x of p.commands.deny) console.log(`  - ${x}`);
          const w = s.pendings();
          if (w.length) console.log(`\n有 ${w.length} 件事在等你点头：node engine/cli.mjs safety pending`);
        }
      } catch (e) { console.log('出错：', e.message); }
      if (a === 'status' || a === '') {
        console.log('\n用法：node engine/cli.mjs safety <status|init|allow|deny|rm|pending|agree|reject|reload>');
        console.log('  init                          生成 Gate/safety.json（每项都带说明，可用记事本改）');
        console.log('  allow paths "D:\\目录"          让她能读写这个目录（支持通配符 * ?）');
        console.log('  allow commands "taskkill"     让她能跑这类命令，不再请示');
        console.log('  deny <paths|commands> 内容    按死某项，白名单也救不了');
        console.log('  rm   <paths|commands> 内容    从两张表里都删掉');
        console.log('  pending                       看她在等哪些事点头');
        console.log('  agree [编号] / reject [编号]  答复她（不给编号就是最新那件）');
        console.log('  reload                        改完文件后立刻重新载入');
        console.log('\n平时不必手动配：她碰上不许做的事会自己来问你，你回「同意」就自动加进白名单。');
      }
      break;
    }

    case 'license': {
      // 部署授权：级别由「你出示的是哪一个密钥」决定，不是命令行给的。
      //   高级密钥 → 本机解锁，核心可改、不做加密
      //   普通密钥 → 核心只读、QQ 号转密文
      //   没密钥   → 锁死，一个功能都跑不起来
      const a = (args[0] || '').trim();
      const rest = args.slice(1);
      const explicit = rest.find((x) => x && !x.startsWith('--'));
      const TTY_HINT = '这里读不到你的输入（不是交互式终端）。请在自己的 cmd/终端里直接跑这条命令，后面跟密钥。';
      try {
        if (a === 'status') {
          const s = license.status();
          const modeTxt = { enforce: 'enforce（未过就锁死）', warn: 'warn（只警告）', off: 'off（已关闭）' }[s.mode] || s.mode;
          console.log(`策略：${modeTxt}`);
          if (s.mode === 'off') console.log('授权状态：已关闭（一切照旧：不校验、不加密）');
          else if (!s.enabled) console.log(`授权状态：未启用${s.note ? `（${s.note}）` : ''}`);
          else console.log(`授权状态：${s.ok ? `通过（${s.level} 级${s.level === 'high' ? '，本机不受限' : '，核心只读'}，授权于 ${s.licensedAt}）` : `失败 —— ${s.why}`}`);
        } else if (a === 'mode') {
          // 切换授权策略：off / warn / enforce（enforce 要求当前校验通过）
          const want = (rest[0] || '').toLowerCase();
          const r = license.setMode(want);
          console.log(`授权策略已切到 ${r.mode}${r.mode === 'off' ? '（重启后不再校验/加密）' : r.mode === 'warn' ? '（未通过也只警告）' : '（未通过会锁死）'}`);
        } else if (a === 'init' || a === 'grant') {
          const code = process.env.SOUL_LICENSE_CODE?.trim() || explicit || (await askSecret('授权密钥'));
          if (!code) { console.log(TTY_HINT); break; }
          const prevKey = license.rawSecret();        // 换码前密室的老锁
          const r = await license.grant(code);
          // 密室（核心设定的密文包）是用老钥匙锁的，授权码一换就得换锁，
          // 不然下次启动新钥匙解不开 —— 趁两把钥匙都在，重锁一遍。
          try {
            const v = await import('./vault.mjs');
            const nowKey = license.rawSecret();
            if (prevKey && nowKey && prevKey.toString('hex') !== nowKey.toString('hex')) {
              const rr = v.reencrypt(prevKey, nowKey);
              if (rr.ok) console.log(`（密室已用新密钥重新加密，${rr.n} 项核心设定）`);
            }
            await v.load();
          } catch (e) { console.log(`（密室处理跳过：${e.message}）`); }
          if (r.level === 'high') console.log('已授权本机（高级）：这台机器不受限，可以改所有 Soul 文件、改 QQ 号、管理授权。');
          else console.log('已授权本机（普通）：核心程序已设为只读，QQ 号转加密存储；她的自我迭代不受影响。');
          console.log('以后每次启动都会校验；拷到别的机器没有密钥会直接锁死。');
        } else if (a === 'setcode') {
          // 换密钥：只有当前处于高级授权的机器能改（其它机器改不了）
          const lv = (rest[0] === 'normal') ? 'normal' : 'high';
          const newCode = process.env.SOUL_LICENSE_CODE?.trim() || rest[1] || (await askSecret(`${lv === 'high' ? '高级' : '普通'}的新密钥`));
          if (!newCode) { console.log(TTY_HINT); break; }
          const r = license.setCode(lv, newCode);
          console.log(r.ok ? `已更新${lv === 'high' ? '高级' : '普通'}授权密钥。旧密钥立即失效。` : `失败：${r.reason}`);
        } else if (a === 'disable' || a === 'remove') {
          // 「拆掉授权」：先把密室用授权码解开（不然核心设定会锁在密文里），
          // 再关校验、QQ 账号还原明文、核心文件恢复可写。之后启动只看 mode=off。
          const code = process.env.SOUL_LICENSE_CODE?.trim() || explicit || (await askSecret('高级授权密钥'));
          if (!code) { console.log(TTY_HINT); break; }
          try {
            const v = await import('./vault.mjs');
            const u = v.unseal({ code });
            console.log(u && u.ok === false ? `（密室解开失败：${u.reason || '未知'}；先继续关授权）` : '（密室已解开）');
          } catch (e) { console.log(`（密室处理跳过：${e.message}）`); }
          license.disable(code);
          console.log('授权已关闭：mode=off。以后启动不再校验、不再加密；QQ 账号已写回 qq.json 明文。');
          console.log('（Gate/ 下的授权文件可以留着也可以删，不影响运行；要彻底清掉就删 Gate/license.json 与 Gate/LICENSE-LOCKED.txt。）');
        } else {
          console.log('用法：node engine/cli.mjs license <status|mode|init|grant|setcode|disable|remove> [密钥]');
          console.log('  status          看本机授权状态');
          console.log('  mode <m>        切策略：enforce（默认，未过锁死）/ warn（只警告）/ off（关闭）');
          console.log('  init/grant      用密钥授权本机（级别由密钥决定，不给密钥则会请你盲输）');
          console.log('  setcode <级别>  换密钥：node cli.mjs license setcode high   (需本机已是高级授权)');
          console.log('  disable/remove  拆掉授权（需高级密钥；会先解密室、QQ 号还原明文、核心恢复可写）');
          console.log('密钥只存在你脑子里：磁盘上只有加盐哈希，猜不出原文。');
        }
      } catch (e) { console.log('出错：', e.message); }
      break;
    }
    // 核心设定的密室：防抄袭的最后一道锁 —— 磁盘上永远只有密文
    case 'vault': {
      const v = await import('./vault.mjs');
      const a = (args[0] || '').trim();
      const code = args.slice(1).find((x) => x && !x.startsWith('--'));
      if (a === 'status' || !a) {
        const s = v.status();
        console.log(`密室状态：${s.sealed ? '已封存' : '尚未建立'}（${s.bundle}）`);
        console.log(`  内存中：${s.inMemory} 项｜保护文件：${s.protectedFiles.length} 个`);
        console.log(`  ${s.protectedFiles.join('、')}`);
        console.log(`  本地快照：${s.local}（${s.snapshots} 份${s.lastSnapshotFile ? `，最新 ${s.lastSnapshotFile}` : ''}）`);
        console.log(`  云盘快照：${s.cloud.length ? s.cloud.join('、') : '（没检测到 OneDrive / OurDrive）'}`);
      } else if (a === 'seal') {
        const r = v.seal({ code });
        console.log(r.ok ? `已封存 ${r.n} 项核心设定。` : `失败：${r.why}`);
      } else if (a === 'unseal') {
        const c = code || process.env.SOUL_LICENSE_CODE?.trim() || (await askSecret('授权密钥'));
        const r = v.unseal({ code: c });
        console.log(r.ok ? `已解封 ${r.n} 项到明文。${r.note || ''}` : `失败：${r.why}`);
      } else if (a === 'snapshot') {
        const r = v.snapshot({ reason: '手动', force: true });
        console.log(r.ok ? `快照已存：${r.file}\n  → ${r.dirs.join('\n  → ')}` : `失败：${r.why}`);
      } else if (a === 'list') {
        const all = v.listSnapshots();
        if (!all.length) { console.log('还没有快照。'); break; }
        console.log(`共 ${all.length} 份快照：`);
        for (const s of all.slice(0, 30)) {
          console.log(`  ${String(s.at).slice(0, 19).replace('T', ' ')}  ${String(s.where).padEnd(5)}  ${(s.size / 1024).toFixed(1).padStart(6)}KB  ${s.file}`);
        }
      } else if (a === 'restore') {
        const r = v.restoreSnapshot({ file: args[1] || '', code });
        console.log(r.ok ? `已从 ${r.from} 恢复 ${r.n} 项核心设定。` : `失败：${r.why}`);
      } else {
        console.log('用法：node engine/cli.mjs vault <status|seal|unseal|snapshot|list|restore [文件]> [密钥]');
      }
      break;
    }
    case 'qq': {
      const sub = (args[0] || 'status').toLowerCase();
      const nc = await import('./napcat.mjs');
      const qb = await import('./qqbot.mjs');
      if (sub === 'status') {
        const s = qb.status();
        const c = qb.cfg();
        let login = { uin: '', nick: '' };
        try { login = await nc.loginInfo(); } catch { /* 没连上 NapCat 就算了 */ }
        console.log('QQ 接入');
        console.log(`  小号配置 ${c.self}｜使用者 ${c.master}｜开关 ${s.enabled ? '开' : '关'}`);
        console.log(`  NapCat 当前登录：${login.uin ? `${login.uin}（${login.nick}）` : '（读不到，QQ 可能没带 NapCat）'}`);
        console.log(`  收发连接：${s.connected ? '已连上' : '未连上'}${s.selfName ? `（我是 ${s.selfId} ${s.selfName}）` : ''}`);
        console.log(`  已收 ${s.inCount} 条 / 已发 ${s.outCount} 条${s.lastInAt ? `｜最后一条 ${new Date(s.lastInAt).toLocaleString('zh-CN')}` : ''}`);
        if (s.lastText) console.log(`  最后收到：${s.lastText.slice(0, 40)}`);
        if (s.lastReply) console.log(`  最后回复：${s.lastReply.slice(0, 40)}`);
        if (s.lastError) console.log(`  最近错误：${s.lastError}`);
        if (login.uin && c.self && login.uin !== String(c.self)) {
          console.log(`  ⚠ QQ 现在登的是 ${login.uin}，不是小号 ${c.self} —— 发给小号的消息收不到。`);
          console.log('    到 QQ 里切换账号登录一次小号（或跑：node cli.mjs qq login）');
        }
        break;
      }
      if (sub === 'login') {
        // 登录必须交给常驻的 Soul 去做：napimain 拉起的 QQ 会跟着「拉起它的那个进程」一起没，
        // 用一次性命令行去拉，就是经典的「QQ 亮一下就没」。所以这里只转发。
        const { ROOT } = await import('./store.mjs');
        const fsx = await import('node:fs');
        const pjx = await import('node:path');
        try {
          const cfg = await (async () => {
            const st = await import('./store.mjs');
            return st.readJSON('soul.json', null) || {};
          })();
          const r = await fetch(`http://127.0.0.1:${cfg.service?.port || 3099}/qq`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: cfg.service?.token || '', action: 'login' }),
            signal: AbortSignal.timeout(240000),
          });
          const j = await r.json();
          console.log(j.ok ? `成功：${j.message}` : `没成：${j.message}`);
          if (j.html) console.log(`二维码网页：${j.html}`);
          if (j.qrcode) console.log(`二维码：${j.qrcode}`);
        } catch {
          console.log('连不上 Soul（3099）。先用 Soul.cmd → 2 启动，然后 Soul.cmd → 6 登录。');
        }
        break;
      }
      if (sub === 'send') {
        const target = args[1] || qb.cfg().master;
        const text = args.slice(2).join(' ');
        if (!text) { console.log('用法：node cli.mjs qq send <QQ号> <要说的话>'); break; }
        const r = await qb.send(target, text);
        console.log(r.ok ? `已发给 ${target}：${text}` : `发送失败：${r.error}`);
        break;
      }
      if (sub === 'hide' || sub === 'show') {
        // 收起/恢复 QQ 窗口（AI 小号用，别抢焦点）。走 Soul 的 HTTP 接口，
        // 不自己 import cruise —— 多起一个巡航实例会和常驻的那个打架。
        const { readJSON } = await import('./store.mjs');
        const c = readJSON('soul.json', {}) || {};
        try {
          const r = await fetch(`http://127.0.0.1:${c.service?.port || 3099}/qq`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: c.service?.token || '', action: sub }),
            signal: AbortSignal.timeout(60000),
          });
          const j = await r.json();
          console.log(j.ok
            ? (sub === 'hide' ? 'QQ 窗口已收起（进程仍在后台运行）' : 'QQ 窗口已恢复')
            : `失败：${j.reason || j.message}`);
        } catch {
          console.log(`连不上 Soul（${c.service?.port || 3099}）。先跑 Soul.cmd → 2 启动。`);
        }
        break;
      }
      if (sub === 'set-account' || sub === 'setqq') {
        // 设定使用者号 / AI 小号（2026-10-31 新增）。
        // 启用了部署授权（enforce）时走 license.setQQAccounts：加密存 Gate/qq-enc.json，
        // 普通授权机复制走也读不出来；未启用授权时才写 qq.json（老部署兼容）。
        //   node engine/cli.mjs qq set-account --master <使用者QQ> [--self <小号QQ>]
        const flagOf = (...names) => {
          for (const name of names) {
            const i = args.indexOf(name);
            if (i >= 0) return String(args[i + 1] || '').trim();
          }
          return '';
        };
        const master = flagOf('--master', '-m');
        const self = flagOf('--self', '-s');
        if (!master && !self) {
          console.log('用法：node cli.mjs qq set-account --master <使用者QQ> [--self <AI小号QQ>]');
          break;
        }
        const lic = await import('./license.mjs');
        const r = lic.enabled()
          ? lic.setQQAccounts({ master: master || undefined, self: self || undefined })
          : qb.setAccounts({ master: master || undefined, self: self || undefined });
        if (!r.ok) { console.log(`设置失败：${r.reason || '未知原因'}`); break; }
        console.log(`已设置：使用者 ${master || '（未改）'}｜小号 ${self || '（未改）'}`);
        console.log(lic.enabled()
          ? '  账号已加密存储（Gate/qq-enc.json）；普通授权机复制走也读不出来。'
          : '  账号写在 qq.json（当前未启用部署授权）。');
        if (self) console.log('  小号改完还要跑一次 Soul.cmd → 6（或 Soul.cmd qqlogin）让它真的登上那个号。');
        break;
      }
      console.log('用法：node cli.mjs qq <status|login|hide|show|send <QQ号> <话>|set-account --master <QQ> [--self <QQ>]>');
      break;
    }
    case 'divergent': {
      // 发散思维开关 + 待验证假设池查看。状态持久化在 Memory/divergent-state.json（重启保留）。
      const sub = String(args[0] || 'status').toLowerCase();
      const d = await import('./divergent.mjs');
      const hy = await import('./hypotheses.mjs');
      if (sub === 'on') { d.setEnabled(true); console.log('发散思维：已开启（仅学习模式 + 现有知识不足时触发）'); }
      else if (sub === 'off') { d.setEnabled(false); console.log('发散思维：已关闭'); }
      else if (sub === 'hypotheses' || sub === 'hy') {
        const rows = hy.list({ limit: 20 });
        if (!rows.length) console.log('假设池：空');
        else { console.log('假设池（最近 20 条）：'); for (const h of rows) console.log(`  [${h.status}] ${h.topic} · ${String(h.hypothesis).slice(0, 60)}（证据 ${(h.evidence || []).length}）`); }
      } else if (sub === 'status') {
        const s = d.state();
        const c = hy.counts();
        console.log(`发散思维：${s.enabled ? '开启' : '关闭'}${s.updatedAt ? `（更新于 ${new Date(s.updatedAt).toLocaleString('zh-CN')}）` : ''}`);
        console.log(`假设池：待验证 ${c.pending} / 已确认 ${c.confirmed} / 已否定 ${c.rejected}`);
      } else if (sub === 'verify') {
        // node cli.mjs divergent verify <id> confirmed|rejected
        const [id, st] = args.slice(1);
        if (!id || !['confirmed', 'rejected'].includes(st)) {
          console.log('用法：node cli.mjs divergent verify <id> confirmed|rejected');
        } else {
          const r = hy.verify(id, { status: st, by: 'master' });
          console.log(r ? `假设 ${id} → ${st}` : '未找到该假设或状态非法');
        }
      } else {
        console.log('用法：node cli.mjs divergent <on|off|status|hypotheses|verify <id> confirmed|rejected>>');
      }
      break;
    }
    default:
      console.log('用法：node cli.mjs <status|chat 文本|speak|mood|learn|optimize|reflect|sync|sim 小时|pet 文本|persona|models|self|stream|judge 文本|mode work|mode companion|voice [on|off]|sound [set 键 值]|web 话题|listen 秒|transcribe 音频|see 图片 [问题]|see-screen|fit [--apply] [--bench]|memory <...>|license <...>|vault <...>|divergent <on|off|status|hypotheses>|qq <status|login|send|set-account>>');
  }
}

/**
 * 模拟运行：让内部时钟推进指定小时数，期间她会按节律学习、优化、反思、自言自语、情绪演化。
 * 跑完自动把时间同步回现实。
 */
async function simulate(hours) {
  const SPEED = 1;
  console.log(`开始模拟 ${hours} 小时的内部生活……`);
  time.setSimulation(SPEED);
  const t0 = Date.now();
  const report = [];

  for (let h = 1; h <= hours; h++) {
    const t = time.load();
    t.clock.internalEpochMs += 3600_000;
    t.clock.realAnchorMs = Date.now();
    time.save(t);
    const per = time.perceive();
    const phaseName = per.phase.name;

    // 节律影响：深夜疲惫升高、好奇略降；清晨恢复
    if (phaseName === 'night') chemical.nudgeTrait('fatigue', 0.05);
    else if (phaseName === 'dawn' || phaseName === 'morning') chemical.nudgeTrait('fatigue', -0.08);
    if (phaseName === 'evening') chemical.nudgeTrait('affinity', 0.01);

    const hourLog = { h, phase: phaseName, clock: per.clockText };

    // 情绪自然演化
    chemical.decay(1);
    hourLog.emotion = chemical.loadState().dominant;

    // 每小时多半学一轮；每隔几小时优化/反思一次
    if (h % 2 === 1 || Math.random() < 0.5) {
      try { hourLog.learn = await progress.learnCycle(); } catch (e) { hourLog.learn = { error: e.message }; }
    }
    if (h % 3 === 0) {
      try { hourLog.optimize = await progress.optimizeCycle(); } catch (e) { hourLog.optimize = { error: e.message }; }
    }
    if (h % 4 === 0) {
      try {
        const r = await progress.reflect();
        // V2.0：降级模式下 reflect() 返回 {deferred:true,...} 而不是文本，别再 String() 成 [object Object]
        hourLog.reflect = typeof r === 'string' ? r.slice(0, 120)
          : (r?.reason || (r?.deferred ? 'deferred（降级模式，已暂存）' : '')) || null;
      } catch (e) { hourLog.reflect = 'error: ' + e.message; }
    }
    // 偶尔自己嘟囔一句（写进情景记忆，不打扰使用者）
    if (h % 3 === 2) {
      try {
        const thought = await core.speak({ channel: 'log', force: true });
        hourLog.thought = thought.text.slice(0, 80);
      } catch (e) { hourLog.thought = 'error'; }
    }

    report.push(hourLog);
    console.log(`  [${h}/${hours}] ${per.clockText} ${phaseName}｜情绪 ${hourLog.emotion}`
      + `${hourLog.learn ? '｜学 ' + (hourLog.learn.notes ?? 0) + ' 条' : ''}`
      + `${hourLog.optimize ? '｜优化' : ''}${hourLog.reflect ? '｜反思' : ''}`);
  }

  const t = time.load();
  t.simulation = { lastRun: new Date().toISOString(), simulatedHours: (t.simulation?.simulatedHours || 0) + hours };
  time.save(t);
  const syncTime = time.syncToReal();
  const mem = memory.stats();
  const ch = chemical.loadState();

  console.log(`\n模拟完成：真实耗时 ${((Date.now() - t0) / 60000).toFixed(1)} 分钟`);
  console.log(`  记忆：情景 ${mem.episodic} 条 / 知识 ${mem.semantic} 条`);
  console.log(`  结束时情绪：${ch.dominant}`);
  console.log(`  特质：`, Object.fromEntries(Object.entries(chemical.loadTraits().traits || {}).map(([k, v]) => [k, +v.value.toFixed(3)])));
  console.log(`  目标进度：${(logic.loadBelief().prime.progress * 100).toFixed(2)}%`);
  console.log(`  时间已同步回现实：${new Date(syncTime.clock.internalEpochMs).toLocaleString('zh-CN')}`);

  progress.journal('simulation', { hours, report: report.slice(-40) });
  log('cli', `模拟 ${hours} 小时完成`);
}

main().catch((e) => { console.error('失败：', e); process.exit(1); });
