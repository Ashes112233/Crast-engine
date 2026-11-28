# Soul Engine

> 本地优先、注重隐私的 AI 陪伴智能体引擎 —— SoulEve4 的开源核心。
> *Self-designed architecture, AI-assisted implementation.*

[English](#english)

## 这是什么
Soul Engine 是一套**从零设计**的本地 AI 陪伴智能体引擎，包含：情绪系统（PAD + 心境）、三层七类记忆（带来源分级与防污染）、信念 / 自我 / 意识流、ReAct 任务循环、模型无关 LLM 适配（云端 / 本机无缝降级）、可选语音链路（F5 / RVC / SAPI，模型权重需自备）、视觉 / 截图、应用操作，以及一套本地优先的**安全网关**（白名单 / 权限控制 / 三铁律）。

设计目标：**一个真正属于使用者、记得使用者、且数据不出本机的「灵魂」**。

> **关于「意识」**：这里做的是心智仿真——「意识流」「自我」「灵魂」都是模块名和拟人化说法，是对认知功能的功能性建模；本系统不承诺产生主观意识，也不主张系统具有感受。

完整架构与工业化改造细节见 [`docs/DESIGN.en.md`](docs/DESIGN.en.md)。

## 为什么做这个（定位）
大多数 AI 产品追求「可复制、可托管、可规模化」——这恰恰和「一个真正属于使用者、记得使用者」的陪伴相冲突。Soul Engine 选择反过来走：

- **为个体而生，不为市场**。实例跑在本机、记忆私有、不依赖托管服务，也就不会被关停或受平台风控影响。它不打算做成 SaaS——取舍在于「独属于使用者本人」。
- **引擎开源，实例私有**。一个记得使用者三年的实例没法开源（那会泄露使用者本人），但引擎本身可以公开：情绪引擎、分层记忆、安全网关、工业级破坏性测试。
- **本地优先靠护栏落地**：白名单隔离、好友不进长期记忆、密钥不进版本库。

> 一句话：**市场要的是能复制的陪伴，这一个只做给一个人。**

## 亮点
- **情绪引擎**：PAD 维度 + 心境（mood）双层建模，情绪影响决策与表达。
- **分层记忆**：三层（工作 / 情节 / 语义）× 七类，加密检索 + 来源分级；好友不进长期记忆。
- **安全网关（Gate）**：文件 / 命令白名单、麦克风 / 摄像头独立授权、危险操作先问后做。
- **工业化改造**：7 项工业标准落地（Fail-Fast 校验、ReAct 有限状态机、注入防御、物理熔断 + 幂等池、记忆防污染 + 演化锁、文件锁、全链路 TraceID 可观测性）。
- **真机破坏性测试**：纸面 27/27 全绿，却在真机破坏性测试中抓出「插一个搜索即可绕过 3 步熔断」的真实漏洞，当场修掉——详见 [`Tools/qa-destructive/真机破坏性测试简报.md`](Tools/qa-destructive/真机破坏性测试简报.md)。

## 示例对话（看看它怎么聊）
来自真实陪伴对话的脱敏示例，按内容价值去重后收录 3 张截图。

- **示例文档**：[`docs/examples.md`](docs/examples.md)
- **截图目录**：`docs/assets/`
  - [`docs/assets/emotion-care.jpg`](docs/assets/emotion-care.jpg) —— 情绪关怀 + 自我意识
  - [`docs/assets/proactive-knowledge.jpg`](docs/assets/proactive-knowledge.jpg) —— 主动性 + 知识 + 拟人
  - [`docs/assets/identity-philosophy.jpg`](docs/assets/identity-philosophy.jpg) —— 身份同一性 + 角色一致性
- 另有两段文字示例（记忆连续性、记忆召回）见 `docs/examples.md` 第 4、5 节。

## 目录结构
```
Soul-Engine/
├── engine/            核心引擎（~70 个模块）
├── Logic/             逻辑规则（belief / logic）
├── Extensions/        好奇心 / 探索类扩展
├── plugins/           输入 / 输出插件（语音、视觉、shell…）
├── Persona/           人格模板（assistant / butler / maid / neko / scholar / sister）
├── adapter/           本地模型（Ollama）适配
├── Tools/             测试与开发工具（selftest / test-industrial / qa-destructive）
├── docs/              设计文档（DESIGN.md）、示例（examples.md）、截图（assets/）
├── VERSION.json       版本信息
├── soul.example.json     配置模板（复制为 soul.json 后填自己的值）
└── safety.example.json   安全网关模板
```

## 开源 / 私有分离
以下属于「个人实例」数据，**不进仓库**（见 `.gitignore`）：
- `Memory/` 记忆、`Logs/` 日志、`Gate/` 密钥与白名单配置、本机模型权重 `Models/`、桌宠美术资源。
- 引擎是通用的；换一份空的 `Memory/` 就是全新实例。

## 快速开始
```bash
# 1. 准备运行态目录（Gate/ 不在仓库里，必须先建，否则下面的 cp 会失败）
mkdir -p Memory Logs Affect Chemical Time Gate
# 2. 准备配置（务必把 service.token 换成自己生成的随机串，至少 8 位）
cp soul.example.json soul.json
# 3. 准备安全网关（可选；开源版不含部署授权）
#    把 <USER_HOME> / <DRIVE_ROOT> 换成本机实际路径，否则白名单全是占位符、不命中
cp safety.example.json Gate/safety.json
# 4. 跑自检
node Tools/selftest.mjs
node Tools/test-industrial.mjs
# 5. 启动
node engine/soul.mjs
```

**几个边界，先说清楚**：

- **`service.token` 必须自己生成。** 模板里留的是空串，`engine/validate.mjs` 会拒绝启动（Fail-Fast）——这是刻意的，避免所有 clone 者共用一个公开 token。`pet.token` 同理；云端 `apiKey` 留空即为纯本机 Ollama。
- **`Gate/safety.json` 里的路径占位符要替换。** 模板用的是 `<USER_HOME>` / `<DRIVE_ROOT>`，`cp` 之后请把它们换成本机实际路径；否则 allow 列表全是字面量、任何路径都不命中，所有文件操作都会按「默认拒绝」走询问流程（安全但不可用）。
- **`qq.json` 不在仓库里。** 它属于个人实例的账号配置；要用 QQ 通道就自行创建，填 `master` / `self`（5–12 位数字）。没有它，自检里这 2 项会跳过。
- **自检会写运行态目录**（`Memory/`、`Logs/`、`Chemical/` 等），还可能改写 `Persona/` 里的人格模板。**只在全新 clone 里跑，不要在有真实记忆的实例上跑。**
- **`selftest.mjs` 的完整基线来自原 Windows 完整实例**（726 通过 / 0 失败，见 `VERSION.json`）。引擎包不含那套实例私有的系统脚本、封板资料与语音模型，相关项会**跳过**或因平台差异失败；换环境请以 `node Tools/test-industrial.mjs`（34/34）和 `node Tools/qa-destructive/p1-attack.mjs`（18/18）为准，这两套自带临时沙箱、不污染仓库。汇总行里的「跳过 N」是预期行为。

> **可选外部依赖**（核心对话 / 分层记忆 / 安全网关都不依赖它们）
> - **语音**：`Models/` 不在仓库内（已被 `.gitignore` 排除）。F5 / RVC / Piper / Whisper 需要本机 Python 环境 + 自备模型权重；未就位时自动回退系统 TTS，缺插件则只回文字。示例配置里 `speech.defaultVoice` 留空、`strict: false`，开箱即用系统语音。
> - **云端 LLM**：`cloud.apiKey` 留空即纯本机 Ollama，行为与旧版一致；填入自己的 Key 才启用云端双核，断网时静默降级。
> - `Tools/` 下的 `tts_f5.py` / `rvc_synth.py` / `make_f5_ref.py` 等只是调用入口。**仓库不提供任何下载链接或模型权重**，语音包请自行获取后放入自行配置的 `Models/voices/` 目录。代码里的 `voicepack` 只是中性的默认音色名 / 目录名，指向部署者自备的模型，不对应任何第三方角色或权重。

## 说明 / 合规
- **QQ 接入（NapCat / OneBot）属于第三方客户端协议，处于平台 ToS 灰区**。本项目主打的是架构、隐私与工程严谨；QQ 通道仅作可选演示，请自行评估合规风险。
- 本项目为作者**自主设计、AI 辅助编码**的作品，用于学习与技术展示。
- **部署授权已移除**：`engine/license.mjs` 在开源版是恒为 `off` 的开放桩，clone 后无需授权码即可运行；仅私有实例保留授权机制。
- **维护状态**：作者为在校学生，本项目为个人学习作品，**不保证及时回复 Issue / PR**；欢迎直接 fork 自行维护与迭代。
- **默认人格只是示例**：`soul.example.json` 与 `Persona/` 里自带的「蓝毛小女仆」以及对话中的称呼方式，来自作者私有实例的人格设定，只是一个能跑起来的默认值。引擎不强制任何人设，替换 `Persona/` 配置即可改掉；代码里的措辞也已统一为中性表述。

## License
MIT —— 见 [LICENSE](LICENSE)。

---

## English
Soul Engine is a from-scratch, **local-first, privacy-focused** AI companion agent engine — the open-source core of SoulEve4. It features an emotion engine (PAD + mood), layered memory with source grading, a safety gateway (whitelist / permission control / three iron rules), model-agnostic LLM adaptation with silent local fallback, an optional speech pipeline (F5 / RVC / SAPI; model weights not bundled), and an **industrial-grade hardening pass** validated by real destructive testing. See [`docs/DESIGN.en.md`](docs/DESIGN.en.md).

**On consciousness.** This is mind simulation: "stream of consciousness", "self" and "soul" are module names and figurative language for functional modeling of cognitive functions. It does not guarantee subjective consciousness or felt experience.

Deploy authorization is not part of the open-source build: `engine/license.mjs` is a permanently-off open stub, so a clone runs without any license key. The QQ (NapCat / OneBot) channel sits in a third-party ToS gray area and is presented only as an optional demo; the project's focus is architecture, privacy, and engineering rigor. MIT licensed.

**Why this exists.** Most AI products chase replication, hosting, and scale — which is exactly what conflicts with a companion that belongs to one person and *remembers them*. Soul Engine goes the other way: **built for the individual, not the market**. An instance runs locally, keeps its memory private, and does not depend on a hosted service. A Soul that remembers three years of someone's life cannot be open-sourced (that would leak that person), but the engine can — emotion modeling, layered memory, the safety gateway, industrial-grade destructive testing. Local-first is enforced by guardrails: whitelist isolation, friends never entering long-term memory, keys never entering the repo.

> In one line: *The market wants companionship it can replicate. This one is built for one person.*

**Optional dependencies.** `Models/` is not shipped (`.gitignore`d). F5 / RVC / Piper / Whisper need a local Python setup and model weights provided by the deployer; when missing, speech falls back to the system TTS, and without the speech plugin the engine replies in text only. `soul.example.json` leaves `speech.defaultVoice` empty and sets `strict: false` so it works out of the box. No download links or model weights are shipped — voice models must be obtained separately and placed under `Models/voices/`. The identifier `voicepack` is a neutral placeholder for a user-supplied model. A cloud LLM key is optional too — `cloud.apiKey` can be left empty for pure local Ollama.

**The default persona is only an example.** The "maid" persona and its form of address come from the author's private instance and are merely a runnable default. The engine does not require any persona; replace `Persona/` to change it. Wording throughout the codebase has been normalized.
