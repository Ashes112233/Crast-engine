// Gate 命令行入口 —— 给「人」用的那把钥匙。
//   node gate-cli.mjs status                        看门的状态
//   node gate-cli.mjs confirm [scope] [分钟]         盖戳放行（默认 cruise / 365 天）
//   node gate-cli.mjs revoke                         收回授权
//   node gate-cli.mjs halt [原因] / unhalt           拉总闸 / 解除
//   node gate-cli.mjs selftest                       自检：该拦的是不是拦住了，该放的是不是放行
//   node gate-cli.mjs audit [n]                      最近的安全审计记录
//   node gate-cli.mjs permit microphone|camera [分钟] 允许私密采集（不写分钟=长期）
//   node gate-cli.mjs unpermit [microphone|camera]   收回许可
//   node gate-cli.mjs policy [relaxed|strict]        宽松（默认）/ 严格
//   node gate-cli.mjs game [on|off|auto]             游戏态开关
//   node gate-cli.mjs env [redetect]                 本机环境 / 重新探测
//
// 刻意做成独立入口而不是 HTTP 接口：Soul 没起来的时候，这把钥匙也必须能用。
//
// 【2026-10-30】run() 导出给 cli.mjs 复用 —— 菜单那条路（soul-ctl.ps1）
// 现在也转发到这儿，两条路径走同一份逻辑，不会分叉成「菜单能禁、命令行禁不了」。
import * as gate from './gate.mjs';

/**
 * 跑一条 gate 子命令。
 * @param {string[]} argv 形如 ['status'] / ['permit','microphone','30']
 */
export async function run(argv = []) {
  const [cmd = 'status', a1, a2] = argv;
  const out = (o) => console.log(JSON.stringify(o, null, 2));

  switch (cmd) {
    case 'status': {
      const s = gate.status();
      out({
        ...s,
        hint: s.halted
          ? '总闸已拉下：所有副作用动作都停了。恢复用 unhalt。'
          : (s.confirm && !s.confirm.expired
            ? `已授权给「${s.confirm.scope}」，到 ${new Date(s.confirm.until).toLocaleString('zh-CN')}`
            : '当前没有有效授权：Cruise 不会碰 QQ，只保活本地服务'),
      });
      break;
    }
    case 'confirm': {
      const scope = a1 || 'cruise';
      const minutes = Number(a2) || 365 * 24 * 60;
      out(gate.confirm(scope, minutes * 60 * 1000, 'owner'));
      break;
    }
    case 'revoke':
      out(gate.revokeConfirm());
      break;
    case 'halt':
      out(gate.halt(a1 || '使用者手动拉闸'));
      break;
    case 'unhalt':
      out(gate.unhalt());
      break;
    case 'selftest': {
      const r = gate.selftest();
      out(r);
      console.log(r.leaked.length ? `\n有 ${r.leaked.length} 条该拦的没拦住，需要修！` : '\n该拦的全部拦住了。');
      console.log(r.wronglyBlocked.length ? `有 ${r.wronglyBlocked.length} 条日常操作被误拦，需要修！` : '该放行的全部放行。');
      break;
    }
    case 'audit':
      out(gate.recentAudits(Number(a1) || 30));
      break;
    case 'permit': {
      if (!a1) { console.log('要给哪一项？microphone（麦克风）或 camera（摄像头）'); break; }
      out(gate.permit(a1, Number(a2) ? Number(a2) * 60 * 1000 : 0));
      break;
    }
    case 'unpermit':
      out(gate.revokePermit(a1));
      break;
    case 'policy': {
      if (a1 === 'relaxed' || a1 === 'strict') {
        out({ ok: true, policy: gate.setPolicy({ mode: a1 }) });
      } else {
        out({ ok: true, policy: gate.policy() });
      }
      break;
    }
    case 'game': {
      const throttle = await import('./throttle.mjs');
      if (a1 === 'on') out(throttle.force(true));
      else if (a1 === 'off') out(throttle.force(false));
      else if (a1 === 'auto') out(throttle.clearForce());
      else out(throttle.status());
      break;
    }
    case 'env': {
      const env = await import('./env.mjs');
      if (a1 === 'redetect') out({ ok: true, profile: env.redetect() });
      else out({ ok: true, profile: env.profile(), audit: env.audit(), brief: env.brief() });
      break;
    }
    default:
      console.log('未知命令：' + cmd);
      console.log('可用：status / confirm / revoke / halt / unhalt / selftest / audit / permit / unpermit / policy / game / env');
  }
}

// 作为独立入口跑（node gate-cli.mjs xxx）；被 cli.mjs 导入时不跑（那边调 run()）。
const isEntry = (() => {
  try {
    const self = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const entry = process.argv[1] || '';
    return self.replace(/\\/g, '/').toLowerCase() === entry.replace(/\\/g, '/').toLowerCase();
  } catch { return false; }
})();
if (isEntry) {
  run(process.argv.slice(2)).catch((e) => { console.error('出错：', e.message); process.exit(1); });
}
