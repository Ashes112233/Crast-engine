# 插件目录（她的感官与表达能力）

放在这里的一个 `.mjs` 就是一个插件。Soul 启动时会扫描这个目录自动加载，
**不需要改任何注册代码** —— 丢进来就生效。

## 写一个插件

新建 `Soul 根目录\plugins\我的插件.mjs`，导出三样东西：

```js
export const manifest = {
  id: 'myplugin',        // 唯一标识，调用时用
  name: '我的插件',
  sense: 'sight',        // 感官类别：sight / hearing / speech / touch / action
  version: '1.0',
  desc: '一句话说明这个插件能干什么',
  actions: [
    { name: 'doSomething', desc: '干点什么', params: ['x', 'y'] },
  ],
};

export async function isAvailable() {
  return true;           // 现在能不能用（缺依赖就返回 false）
}

export async function run(action, args = {}) {
  if (action === 'doSomething') return { ok: true, result: args.x };
  return { ok: false, error: `未知动作：${action}` };
}
```

重启 Soul 后就会被发现。可用性会写进系统提示词，她因此知道自己能干什么。

## 已有的插件

| 插件 | 感官 | 能力 | 实现 |
|------|------|------|------|
| `vision.mjs` | sight（视觉） | `see` 看一张图、`seeScreen` 看一眼屏幕、`seeVideo` 看视频、`seeCamera` 看摄像头、**`recordScreen` 屏幕内录**、`recordCamera` 摄像头内录、`seeRecording` 看录像 | 包装 `engine/vision.mjs` + `engine/recorder.mjs`，走本机 Ollama 多模态模型（qwen3-vl:4b）与 ffmpeg，不联网 |
| `hearing.mjs` | hearing（听觉） | `transcribe` 听音频文件、`listen` 用麦克风听几秒、`listenLoopback` 听电脑内部声音、**`recordLoopback` 声音内录**、`recordMicrophone` 麦克风内录、`devices` 列录音设备 | 包装 `engine/audio.mjs`（faster-whisper 本机推理）+ `engine/recorder.mjs`，不联网 |
| `speech.mjs` | speech（发声） | `say` 朗读文字、`toFile` 合成 wav、`voices` 列可用语音 | Windows 自带语音引擎（System.Speech / SAPI），本机合成 |
| `petMood.mjs` | expression（表达） | `mood` 把当前情绪同步成桌宠表情、`sync` 情绪+气泡、`say`/`motion`/`table` | 包装 `engine/pet.mjs`，把 Chemical 的情绪映射成桌宠的动作。（dsh Q版 桌宠） |
| `shell.mjs` | action（外壳） | `status` 桌宠/桥/守护整体状态、`start`/`stop` 起停桌宠、`talk` 备用对话通道、`open` 打开外壳目录 | 把 `<用户目录>\.dsh`（她的连线）正式挂进插件栏。**桌宠起停走 `pet-launcher`（dsh Q版）** |

前两个是「把原有的集成进来」——真正的实现仍在 `engine/` 下，插件只做标准接口包装，
避免同一套逻辑出现两份。发声、桌宠情绪同步是全新写的（后者包装 pet.mjs 的同步层）。
巡航（cruise.mjs）每 10 分钟还会自动调一次 `mood`：不聊天的时候，心情变了桌宠的表情也跟着变。

**桌宠开关只有一份**：`Soul/Gate/PET_STATE.json` 的 `petOn` 字段。
直接跑 `node <项目目录>\pet-switch.mjs --on|--off` 改的就是它；5 分钟一次的
计划任务 `SoulEve-PetSwitch` 会照着它把 dsh Q版 桌宠拉起/收起。
Soul 控制台的 `shell start|stop` 是即时手动起停（只动 dsh Q版，不碰 Live2D）。
**Live2D 形象已彻底停用并从 Soul 里拆掉，不再由这个开关控制。**
（注意：`shell stop` 只停进程；`petOn` 还是 true 时，5 分钟内的巡检会把它拉回来。要长期收起请用 `pet-switch --off`。）

**Live2D 相关代码已全部移出 Soul**（`plugins/_live2d.mjs`、`engine/petctl.mjs`、
`<PROJECT_ROOT>\drive-pet.mjs`），备份在 `<BACKUP_DIR>\`。
桌宠只剩 dsh Q版，由 `pet-launcher` 起停；启动/停止 Soul 不再影响任何 Live2D 进程。

## 调用方式

- HTTP：`POST http://127.0.0.1:3099/plugin` → `{ "id": "speech", "action": "say", "args": { "text": "你好" } }`
- 代码：`import * as plugins from '../plugins/index.mjs'; await plugins.call('speech', 'say', { text: '你好' })`
- 查清单：`GET /status` 里的 `plugins` 字段，或 `POST /plugins`
- 感官与采集口：`GET /senses`（每个来源的许可状态、是否支持内录）；`GET /status` → `senses.sources`
- 统一内录：`POST /record` → `{ "source": "screen", "seconds": 6, "fps": 8 }`（也可 `withAudio: true` 合流系统声音）；
  `source` 换成 `loopback` 就是声音内录。两者都是设备内部状态，**免授权**；
  `camera` / `microphone` 必须使用者在 `Gate/permits.json` 点头。

## 感官注册表（2026-11-08）

`engine/senses.mjs` 把「感官」和「来源」分开登记，一处定义，四处共用：

| 感官 | 免授权来源 | 需使用者点头的来源 |
|------|-----------|-----------------|
| 视觉 sight | `screen`（截屏/**屏幕内录**）、`image`、`video` | `camera`（现实视觉 / 摄像头内录） |
| 听觉 hearing | `loopback`（**声音内录**）、`file` | `microphone`（开麦 / 麦克风内录） |

**权限是来源的一个属性**（`permit: 'camera' | 'microphone' | null`），不再是散落在
`gate.mjs`、各插件、`/status` 里的字符串匹配。`gate.mjs` 从这里生成私密动作表，
`plugins/index.mjs` 按 action 上的 `source: '<来源 id>'` 统一过门，
`recorder.mjs` 按来源派发内录实现，`/status` 与 `/senses` 从这里出状态。

以后加一种感官 / 采集口，只要：

1. 在 `senses.mjs` 的 `SOURCES` 加一条（或运行时 `registerSource()`），声明 `permit` / `recording` / `aliases` / `available()`；
2. 若要连续内录，在 `recorder.mjs` 加一个同名 handler（或 `registerHandler()`）；
3. 插件 action 上写 `source: '<新 id>'`。

安全门、状态面板、提示词摘要都不用改。

## 安全约束

插件里凡是「对外输出或采集」的动作（开麦克风、朗读、截屏）都要过 `gate.check()`：
总闸（`Soul 根目录\Gate\HALT`）一拉，这些动作立刻停 —— 她会闭嘴、不会偷听、不会截屏。

**私密动作现在不用每个插件自己写 `gate.check`**：在 manifest 的 action 上加
`source: 'camera'` / `source: 'microphone'`，`plugins/index.mjs` 会统一替它过门。
免授权来源（屏幕内录、声音内录、文件）直接放行。插件里再留一道 `dry: true` 复查，
是为了防「绕过 `plugins.call` 直接 import 插件」的调用方；正式入口已经记过账，
不会重复计配额。

新增插件如果会动系统（起进程、写系统目录、改配置），请务必先过安全门：

```js
const v = gate.check('描述你要干的事');
if (!v.ok) return { ok: false, blocked: true, reason: v.reason };
```

## 几个坑（已经踩过）

- **Windows 上动态 `import()` 绝对路径必须转成 file:// URL**：
  `await import(pathToFileURL(file).href)`，否则报
  `Only URLs with a scheme in: file, data, and node are supported`。
- **`models` 这个导出名来自 `llm.mjs` 而不是 `models.mjs`**。
  从 `models.mjs` 解构 `const { models } = ...` 拿到的是 `undefined`，
  一调用就抛错，被 try/catch 吞掉后表现为「插件永远不可用」。
- PowerShell 里传中文脚本，用 `-EncodedCommand`（UTF-16LE base64），别拼命令行。
