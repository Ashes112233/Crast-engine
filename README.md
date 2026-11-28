# Soul Engine

> 本地优先、注重隐私的 AI 陪伴智能体引擎 —— SoulEve4 的开源核心。
> 一个真正属于使用者、记得使用者、数据不出本机的「灵魂」。
> *Local-first, privacy-focused AI companion agent engine.*

[English](#english) · [设计文档](docs/DESIGN.en.md) · [对话示例](docs/examples.md) · [V5 路线图](docs/ROADMAP.md)


## 这是什么

Soul Engine 是一套从零设计、本地优先的 AI 陪伴智能体引擎。它不是聊天壳：情绪、记忆、意识流、信念、自我与自我改进各自成模块，最后融合成一次回复。V4 核心能力：

- **情绪引擎**：PAD 维度 + 心境（mood）双层建模，情绪影响表达与决策。
- **分层记忆**：三层（工作 / 情节 / 语义）× 七类，来源分级 + 防污染；好友不进长期记忆；**存储可插拔**（JSONL / SQLite / SQLite+LanceDB，默认 JSONL）。
- **安全网关（Gate）**：白名单 / 权限控制 / 三铁律，危险操作先问后做；HALT 分级停机。
- **模型无关双核**：云端 / 本机 Ollama 无缝降级；分角色模型（快 / 深 / 判定 / 视觉）。
- **ReAct 任务循环**：显式有限状态机 + 注入防御 + 物理熔断 + 幂等。
- **学术研讨能力**：讨论线程 + 意图路由 + 知识沉淀 + 发散思维引擎 + 假设池。
- **拟人节奏层（burst）**：秒级短句连发 + 会话隔离思维链 + 插话接续 + 指代感知。
- **十个心智增强模块**（阶段 4-10）：信念冲突裁决、输出一致性校验默认开启，其余（显著性打分、预测误差、元表征、人格基线校准、记忆增强、记忆完整性）默认关。
- **工业化工程**：7 项工业标准 + 真机破坏性测试 + golden 回归 + 配置 JSON Schema + 开关矩阵 + 全链路 TraceID。

> 关于「意识」：这里做的是心智仿真——「意识流」「自我」「灵魂」都是模块名和拟人化说法，是对认知功能的功能性建模；本系统不承诺产生主观意识，也不主张系统具有感受。

完整架构见 `docs/DESIGN.en.md`。


## 为什么做这个

大多数 AI 产品追求「可复制、可托管、可规模化」——这恰恰和「一个真正属于使用者、记得使用者」的陪伴相冲突。Soul Engine 反过来走：

- **为个体而生，不为市场**。实例跑在本机、记忆私有、不依赖托管服务。
- **引擎开源，实例私有**。一个记得使用者三年的实例没法开源（那会泄露使用者本人），但引擎本身可以公开。
- **本地优先靠护栏落地**：白名单隔离、好友不进长期记忆、密钥不进版本库。

> 一句话：**市场要的是能复制的陪伴，这一个只做给一个人。**

## 快速开始

    # 需要 Node.js 22+
    mkdir -p Memory Logs Affect Chemical Time Gate
    cp soul.example.json soul.json
    cp safety.example.json Gate/safety.json
    node Tools/test-industrial.mjs
    node engine/soul.mjs

**几个边界，先说清楚**：

- `service.token` 必须自己生成（≥8 位随机串），模板留空，Fail-Fast 会拒绝启动。
- `Gate/safety.json` 的路径占位符要换成本机实际路径。
- `qq.json` 不在仓库里。要用 QQ 通道就自行创建，填 `master` / `self`。
- 自检会写运行态目录，只在全新 clone 里跑。

## 目录结构

    Soul-Engine/
    ├── engine/            核心引擎（~90 个模块）
    ├── plugins/           输入 / 输出插件（语音、视觉、shell…）
    ├── Persona/           人格模板
    ├── Tools/             测试与开发工具（含破坏性测试、迁移脚本）
    ├── docs/              设计文档、示例、截图
    ├── VERSION.json       版本信息
    ├── soul.example.json  配置模板（含 V4 全部配置段）
    └── safety.example.json 安全网关模板


## 说明 / 合规

- **QQ 接入（NapCat / OneBot）属于第三方客户端协议，处于平台 ToS 灰区**。本项目主打架构、隐私与工程严谨；QQ 通道仅作可选演示，请自行评估合规风险。
- **部署授权已移除**：`engine/license.mjs` 在开源版是恒为 `off` 的开放桩，clone 后无需授权码即可运行。
- **默认人格只是示例**：替换 `Persona/` 配置即可改掉。
- **维护状态**：作者为在校学生，本项目为个人学习作品，不保证及时回复 Issue / PR；欢迎 fork 自行维护与迭代。

## License

MIT —— 见 `LICENSE`。


---

## English

Soul Engine is a from-scratch, **local-first, privacy-focused** AI companion agent engine — the open-source core of SoulEve4. It features an emotion engine (PAD + mood), layered memory with source grading, a safety gateway (whitelist / permission control / three iron rules), model-agnostic LLM adaptation with silent local fallback, an optional speech pipeline (F5 / RVC / SAPI; model weights not bundled), and an **industrial-grade hardening pass** validated by real destructive testing. See `docs/DESIGN.en.md`.

**V4 highlights:**

- **Pluggable storage**: JSONL (default) / SQLite source-of-truth / SQLite+LanceDB joint backend.
- **Academic discussion**: discussion threads + intent routing + knowledge distillation + divergent thinking + hypothesis pool.
- **Burst rhythm layer**: second-level short-sentence bursts + session-isolated chain-of-thought + interruption-aware continuation + coreference.
- **Ten mind-enhancement modules (phases 4-10)**: belief-conflict adjudication and output-consistency check on by default, the rest off by default.
- **Engineering**: 7 industrial standards + real destructive testing + golden regression + config JSON Schema + switch matrix + end-to-end TraceID.

**On consciousness.** This is mind simulation: 'stream of consciousness', 'self' and 'soul' are module names and figurative language for functional modeling of cognitive functions. It does not guarantee subjective consciousness or felt experience.

**Why this exists.** Most AI products chase replication, hosting, and scale — which is exactly what conflicts with a companion that belongs to one person and *remembers them*. Soul Engine goes the other way: **built for the individual, not the market**. An instance runs locally, keeps its memory private, and does not depend on a hosted service. A Soul that remembers three years of someone's life cannot be open-sourced (that would leak that person), but the engine can.

> In one line: *The market wants companionship it can replicate. This one is built for one person.*

**Notes.** Deploy authorization is not part of the open-source build: `engine/license.mjs` is a permanently-off open stub. The QQ (NapCat / OneBot) channel sits in a third-party ToS gray area and is presented only as an optional demo. The default persona is only an example. MIT licensed.

**Optional dependencies.** `Models/` is not shipped. F5 / RVC / Piper / Whisper need a local Python setup and model weights provided by the deployer; when missing, speech falls back to the system TTS. A cloud LLM key is optional — `cloud.apiKey` can be left empty for pure local Ollama.
