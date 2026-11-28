# Soul Engine — Architecture & Design (Public) / 架构与设计（公开版）

> **摘要**
> Soul 是一套运行在单台 Windows 机器上的**本地优先 AI 陪伴引擎**。它不是聊天壳：情绪（PAD + 心境）、分层记忆、全局工作空间意识流、信念、自我叙事与自我改进各自成模块，最后融合成一次回复。对外通过桌宠（身体）、屏幕与磁盘（感官）、消息机器人（嘴）交互，全部收敛在本地优先、安全网关把关的边界内。整套系统**模型无关**（云端或本机 Ollama）、**记忆解耦**（更换 LLM 不丢记忆），并经过工业化重构与真机破坏性测试加固。
>
> 本文是**面向开源公开的架构说明**，只描述架构与工程原则。个人记忆、密钥、模型权重与桌宠美术资源**不属于**开源发布内容（见 §10）。
>
> **定位说明**：文中的「意识流」「自我」「意识」均为工程模块命名与拟人化表达，是对认知功能的功能性建模，不主张系统具有主观意识或感受。

---

## 0. TL;DR / 速览

- **本地优先、数据私有**：默认完全离线运行在本机；云端只是可选加速器，不是必需项。记忆以本地文件保存，不上传。
- **模型无关**：双核大脑把日常对话交给云端模型（快），失败或离线时静默降级到本机 Ollama（60 秒预算）。更换供应商不用改动其余代码。
- **不是一段提示词**：情绪、记忆（三层 / 七类）、意识流、信念、自我、进步各自独立成模块，在 `soul.mjs` 里融合。
- **工程化而非堆脚本**：7 项工业标准（Fail-Fast 校验、ReAct 有限状态机、注入防御、物理熔断、记忆防污染、文件锁、可观测性）＋ 真机破坏性测试，见 §9。
- **安全写进结构**：4 条红线、2 把锁、3 条铁律、好友与群隔离、总 HALT 开关。*（开源版已移除部署授权：`license.mjs` 为开放桩，仅保留白名单锁，clone 即可运行 —— 见 §7.1）*
- **存储可插拔（阶段1/2/3）**：统一 `MemoryStorage` 接口 + 后端工厂，默认 JSONL（文本可读）行为与封板版一致；阶段2 新增 SQLite 真值源（元数据拆列、事务、批量查询、标记作废，Node 内置零依赖），带迁移脚本；阶段3 新增 SQLite+LanceDB 联合模式（SQLite 唯一真值 + LanceDB/lite 只做向量索引，召回候选ID→查真值取正文，失败标记 pending 可重建，无包自动降级）。切换不改上层调用 —— 见 §4.6 / §4.7 / §4.8。

---

## 1. What it is / 项目定位

Soul 是**运行在一台设备上的心智仿真系统**，不是聊天机器人：

- **身体与感官**：屏幕是眼睛、磁盘是记忆、桌宠是身体、消息机器人是嘴；`plugins/` 是统一的感官接口（放入一个 `.mjs` 即被自动发现：视觉 / 听觉 / 语音 / 桌宠情绪 / shell）。
- **心智仿真**：情绪（`Chemical`）、记忆（三层 + 遗忘）、意识（GNWT 全局工作空间）、信念（对错闸门）、自我、进步（自我优化）各自独立成模块，由 `engine/soul.mjs` 融合成一次回复。
- **不预设标准人格**：初始人格来自配置（`Persona/*.json`）；`Progress` 模块依据**真实对话证据**做微调（人格漂移），由四道护栏约束。没有「标准 AI 助手」人格。
- **双核大脑（V2.0）**：日常对话优先云端模型（快、显存占用低）；离线 / 超时 / 出错时**静默降级**到本机 Ollama。未配置密钥则完全本地运行，行为与旧版一致。

### Design principles / 设计原则（4 条红线，全部由代码强制）

1. **不访问违法站点** —— `web.mjs` 四层拦截（域名 / URL / 查询词 / 结果）；`belief.mjs` 硬规则兜底。与安全白名单相互独立。
2. **云端只走双核契约** —— 日常 / 探索对话可用云端；深度推理由推理型模型承担；本机 Ollama 始终是兜底基线。密钥放在 `Gate/`（不进打包 / git / 快照）。本地数据仅以对话摘要形式外发，文件与隐私内容不出本机。
3. **危险操作必须过安全网关** —— `gate.mjs` 硬拒 + `safety.mjs` 外部白名单（拒绝 > 允许 > 内置硬拒）；都不命中时**询问所有者**，获批后自动写入白名单。总开关 `Gate/HALT` 可停止一切采集与输出。
4. **记忆来源红线** —— 只有所有者**亲口说过**的内容才算「关于所有者的事实」。每条记忆都带 `origin` / `subject`，核心层只接受 `master` 来源的文本。

---

## 2. Overall architecture / 总体架构

```
Messaging bot (OneBot) ──► qqbot.mjs ──┐
Desktop / HTTP :3099      ──► soul.mjs server ──┴──► process() fusion pipeline ──► brain.askBrain (Dual-Core)
                                                                       ├─ Cloud model  (5s budget)
                                                                       └─ Local Ollama (60s, fallback)
Fusion pipeline (soul.mjs processCore):
  input → time / chemical(emotion) → affect(understand the other) → co-reference → memory(associative recall)
       → persona / self / consciousness → logic(right&wrong) → mode(posture) → systemPrompt(P0/P1/P2)
       → task.run(rule tasks pre-executed) → ReAct loop or single-turn generation
       → logic.filter → self-correction check → extract actions + purify → anti-repeat
       → action execution (through safety gate) → memory write → output
Background: cruise.mjs (bot takeover / window capture / heartbeat / self-check / offline self-heal)
            progress.mjs (learn · optimize · consolidate · self-extend); evolution.mjs (evolution lock & offline buffer)
```

### processCore main chain / 主链（段号与代码注释对应）

| 段号 | 作用 |
|---|---|
| 0.0 | 依据纠错自动撤回（只认所有者说的话） |
| 0.-1b/c | 强制摄入自我设定 / 编辑核心记忆（直达，不经模型） |
| 0. | 姿态判断（工作 / 陪伴）；锁定短回复时可提前返回 |
| 1 / 2 / 2.5 | 时间 → Chemical（PAD + 心境）→ Affect（快速 LLM，规则兜底） |
| 3 | 记忆：近期情节 → 指代消解 → 记忆指令（core / dialog / learn 各自加前缀）→ 抽取核心 |
| 3.5 / 4 / 4.5 | 心理理论 → logic.judge → consciousness.broadcast（工作空间竞争） |
| 4.8 | task.run（规则优先，≤4 步，生成前先取真实数据） |
| 4.95 | replyRole → **ReAct 循环或单轮生成** brain.askBrain |
| 6 / 6.5 | logic.filter → 纠错后校验 |
| 7 / 7.5 / 7.6 | 抽取动作 + 净化 + 防重复（字面重复 >80% 即回退） |
| 8 | 动作执行（`memory:retract` 需闸门；其余走 action.execute；ReAct 去重） |
| 8.5 | rememberEpisode（含立场 / 工具标记）+ 亲密度 |
| 9–10.5 | 输出对象；pending 由代码定稿；仅非 ReAct 时回填工具结果 |
| exit | 桌宠同步 / session.json / 日志 / evolution.afterTurn() |

---

## 3. Module map (`engine/`) / 模块地图

约 90 个 `.mjs` 模块，承重的主要是这些：

| 模块 | 职责 | 关键设计 |
|---|---|---|
| `soul.mjs` | :3099 HTTP 服务 + 融合流水线 + 提示词装配 + ReAct 入口 | 稳定静态前缀（云端缓存）；动态 P0/P1/P2 预算；两条 system message |
| `llm.mjs` | 本机推理通道 | `assertLocal` 守卫；chat / fast / judge / vision 角色；原生 `/api/chat` |
| `brain.mjs` | **双核调度器** | 云端 5 秒 → 本机 60 秒；密钥优先级 env > 文件 > 配置；60 秒冷却；`evolutionLocked()` |
| `evolution.mjs` | 演化锁与离线缓冲 | 降级期间缓冲真实对话；恢复后由推理型模型结清 |
| `models.mjs` / `embed.mjs` | 模型自动发现与评级；本地向量层 | 经 Ollama `/api/embed` 使用 bge-m3；优雅降级，检索不会因此中断 |
| `memory.mjs` | 三层 / 七类记忆 + 检索 + 主体系统 | 二元组 + 向量混合；艾宾浩斯遗忘；`origin` / `subject`；去重；核心编辑与撤回 |
| `memory-store.mjs` | **持久层边界**（见 4.5 / 4.6） | `append / read / rewrite / rebuildIndex / backup / stats / withLock`；JSONL 读缓存；向量 append-only 二进制 + 老索引迁移；可开关的原子写 / 文件锁 / 分片（默认关） |
| `storage/` | **可插拔存储子层**（见 4.6 / 4.7 / 4.8 / 4.9） | `interface.mjs` 统一接口契约 + `index.mjs` 后端工厂（未知/构造失败回退 jsonl）+ `jsonl.mjs` 调试后端 + `filelock-sync.mjs` 同步轻量锁 + `sqlite.mjs`（阶段2 真值源）+ `lancedb.mjs`（阶段3 向量索引，无包降级 lite）+ `sqlite-lancedb.mjs`（阶段3 联合：真值+索引）+ `gateway.mjs`（阶段4 主链路唯一入口，默认逐字节委托 mstore）。不新增一级模块 |
| `memory-enhance.mjs` | **阶段4 增量增强**（见 4.9） | `HotCache` 冷热缓存 + `rerankCandidates` 二次重排 + `dynamicForgetting` 动态遗忘 + `setMindState` 心智态注入。纯函数/默认全关，不新增一级模块 |
| `chemical.mjs` | 情绪（PAD）与特质 | 情绪驱动语气；好奇心驱动学习与表达 |
| `affect-dynamics.mjs` | **内源情绪稳态动力学**（阶段5，见 4.10） | 纯函数：逻辑步衰减/基线回落/人格调制/可复现呼吸；默认关，无输入时靠 `chemical.tick()` 推进 |
| `persona.mjs` | 人格与人格漂移 | 四道护栏：基线保留 / 步长 / 总量 / 半径（见 `progress.mjs → DRIFT`） |
| `self.mjs` / `consciousness.mjs` / `affect.mjs` | 自我叙事、意识流、对使用者的判断 | self 进 P2；affect 提供短回复快路径 |
| `consciousness-salience.mjs` | **显著性打分**（阶段6，见 4.11） | 五因子(情绪/信念/记忆/人格/新鲜度)纯函数打分、可配权重、人格调制；默认关，低分进后台不进主推演 |
| `predictive.mjs` | **PP 预测误差闭环**（阶段7，见 4.12） | 纯函数+薄存储：保存上一轮预测、对照本轮观测算误差、误差转信号注入显著性；本地无训练、默认关 |
| `metacognition.mjs` | **触发式自省元表征**（阶段8，见 4.13） | 纯函数+薄存储：四类触发判断 + 快照生成 + 冷却/去重/防递归隔离，快照注入意识流；默认关 |
| `belief-conflict.mjs` | **信念冲突裁决**（阶段9，见 4.14） | 纯函数+薄存储：新证据与旧信念冲突时按证据强度/来源信任/确定度裁决(采纳/保留/悬置/折中)；默认关 |
| `persona-calibration.mjs` | **人格基线校准**（阶段9，见 4.14） | 纯函数：漂移护栏增加正向基线校准，baseline 向长期稳定漂移方向微调，anneal 长期收敛；默认关 |
| `memory-integrity.mjs` | **记忆篡改检测**（阶段10，见 4.15） | 纯函数+薄存储：对 Memory/*.jsonl 链式哈希指纹，commit 记基线、verify 检测外部改动；默认关、零写盘 |
| `output-consistency.mjs` | **输出一致性校验**（阶段10，见 4.15） | 纯函数：输出 vs 记忆/信念/人格一致性规则化打分（不调模型）；默认关，冲突只挂观测不改写输出 |
| `logic.mjs` | 公理 / 信念 / 对错边界 | filter 可改写或否决；学到的知识需过信念可信度评估 |
| `progress.mjs` | 学习 / 优化 / 自我扩展 | 每 6 轮巩固一次；Extensions 四道安检；人格漂移证据过滤 |
| `task.mjs` | 任务层 | `looksLikeTask` 规则 + 本地规划；≤4 步，生成前先取真实数据 |
| **`react.mjs`** | **ReAct 循环编排器** | ≤5 步；Observation 协议；5 重防死循环；FINALIZE 只一次 + 代码兜底；**项目内零导入** |
| `reply.mjs` / `msg.mjs` | 输出净化 / 长度与标签 | 去掉助手腔；防重复；`finish()` 残句闸门；单条 1000 字上限，按句拆分 |
| `action.mjs` | 执行 `⟦action⟧` | `classify → gate.check → safety → run`；物理熔断；幂等 |
| `gui.mjs` | 鼠标 / 键盘 / 窗口 | 点击 / 拖拽 / 快捷键 / 输入（中文走剪贴板）；UIAutomation 控件树读取 |
| `apps.mjs` / `appresolver.mjs` | 软件注册表 / 应用路由 | 名称 / URL → 应用 > 网页 > 搜索；`registerProvider()` 扩展 |
| `web.mjs` | 联网知识的唯一通道 | 多引擎搜索 / 抽取 / 多页摘要；四层红线 + 局域网 / `file:` 阻断 |
| `qqbot.mjs` / `napcat.mjs` | 消息机器人（OneBot）/ 客户端 | 主动消息只发所有者；离线自愈；登录动作守卫 |
| `cruise.mjs` | 常驻巡检 | 拉起 / 接管机器人、窗口捕获、心跳、15 秒静默自检、三级离线自愈 |
| `senses.mjs` / `recorder.mjs` | 统一感官注册表 / 连续录制 | 感官 × 来源分离；`permit` 是来源属性；ffmpeg / asr / dshow 录制 |
| `gate.mjs` / `safety.mjs` | 安全网关 / 白名单中心 | 硬拒 + 外部 `Gate/safety.json`；拒绝 > 允许 > 硬拒；获批自动写白名单。阶段10：HALT 分级停机（full 全停 / soft 只读模式）+ 异步审计队列 + `checkAsync` 异步校验入口 |
| `license.mjs` / `vault.mjs` / `store.mjs` | 部署授权 / 核心配置保险箱 / 统一 IO | 私有版用 AES-256-GCM 加密核心配置、授权后解密到内存。*开源版已关闭部署授权：`license.mjs` 为开放桩，`vault` 保持明文。* |
| `throttle.mjs` | 为游戏 / 全屏 / 内存压力让路 | 降低自身优先级 + 卸载 Ollama 显存；P-core 绑核 |
| `pet.mjs` | 桌宠（身体） | 分类动画播放；情绪 → 动画类别映射 |
| `belief.mjs` | 习得的对错 | 来源可信度 → 融合 → 硬规则 → 模型复核 |
| `videos.mjs` / `stickers.mjs` | 自主看视频 / QQ 表情库 | 只滚动；表情自动入库与独立回复判定 |
| `plugins/` | 感官插件 | 放入 `.mjs` 即自动发现，失败静默降级 |

---

## 4. Memory system / 记忆系统

### 4.1 Three layers, seven classes, forgetting & retrieval / 三层、七类、遗忘与检索

- **三层**：短期（衰减快）→ 长期（已确认，衰减慢）→ **核心**（所有者说「别忘」，几乎不衰减，`Memory/core.jsonl`）。
- **七类**：social / episodic / semantic / emotion / behavior / motivation / self，各有半衰期。
- **遗忘**：艾宾浩斯 `R = e^(-t/S)`；稳定性来自编码强度；情绪越强，记得越久。全局系数 `retention.longevity`。
- **强化**：只在**真的被召回**时计数，且**只对 `master` 来源**生效（否则幻觉会被强化）。
- **检索**：字符级二元组（中文免分词）+ bge-m3 向量，混合打分 `sem = bigram×0.75 + cosN×0.30`（见 4.5）；最近 3 轮作上下文；五维评分；增量 `search-index.json`；指代先由快速模型消解。
- **换模型，不丢记忆**：记忆全在 `Memory/*.jsonl`，与 LLM 完全解耦；向量只是可重建的派生缓存。

### 4.2 Origin grading & six gates / 来源分级与六道闸门（根因修复）

每条记忆都带 `origin`（`master` / `learned` / `self` / `unknown`）：

1. **核心层** `rememberCore` 拒收非 `master`。
2. **分层** `autoTier` 强制非 `master` 留在短期（不存在「召回 3 次就升层」）。
3. **强化** `markRecalled` 只对 `master`。
4. **检索** `textOf` 不拼接 AI 自己的回复（自己编的细节不能把整条记忆钓出来）。
5. **提示词** `memoryDirective` 标注来源，明写「标为 learned ≠ 所有者说过」。
6. **可证伪** 所有者说「记错了…」→ `detectCorrection` → `autoRetractFromCorrection`（无关键词则只询问，绝不删除）。

### 4.3 Two domains / 三个域：`talk` / `learn` / `self`

| 域 | 内容 | 存放位置 | 召回时的呈现 |
|---|---|---|---|
| `talk` | 所有者说过的话、彼此之间的事 | episodic / social / behavioral / motivational / core | 「想起的事」 |
| `learn` | 自主学习抓取（网页 / 屏幕 / 好奇心） | semantic | 「学到的东西」（明写「清单，非所有者告知」） |
| `self` | AI 对自身的观察 | self | 独立层，不进对话上下文 |

写入侧钉死 `origin`（`learn` 通道恒为 `learned`）；主动自我发言只召回 `learn`，**不写记忆 / 不加亲密度 / 不触发撤回**。

### 4.4 Subject system & core edit/retract / 主体系统与核心编辑撤回

- `SUBJECTS`：`master` / `AI_self` 等；`inferSubject` 优先级：显式 > `kind==='self'` > 「关于 AI 自己」 > 默认 `master`。
- **自我设定强制摄入**：`extractSelfSetting` 硬匹配「生日是…／名字叫…」，写入 `rememberSelfSetting`（`subject=AI_self`），只回显给模型确认 —— 绝不被表述成所有者的事实。
- **核心层只允许显式增改删**；`RETRACT_LAYERS` 排除核心（一句「记错了」不应删掉生日）。`memory:retract` 有**三重闸门**：`who==='master'` + 本轮存在纠错目标 + 关键词命中目标条目。

### 4.5 Persistence boundary & retrieval tuning / 持久层边界与检索调参

`engine/memory-store.mjs` 是存储边界：`append / read / rewrite / rebuildIndex / backup / stats / withLock`。`memory.mjs` 只负责语义（分层、遗忘、打分），`store.mjs` 负责根目录与原子写，`flock.mjs` 负责并发锁。三者不再被业务代码直接拼着用。

数据分层按「谁能重建」划分：

| 文件 | 角色 | 丢了会怎样 |
|---|---|---|
| `Memory/*.jsonl`、`core.jsonl` | 唯一真相 | 真的丢记忆 |
| `Memory/index.json` | 统计 / 累计计数 | 可重算 |
| `Memory/search-index.json` | bigram 特征 + 向量偏移 | 下次检索增量重建 |
| `Memory/vectors.bin` | append-only float32 向量 | 下次检索重新 embed |

向量原本以 base64 存在 `search-index.json` 里，定时落盘会把整份索引（约 1 万条 → 55 MB）反复重写。现在索引只存 `{ vo, vd, m }` 偏移，向量追加写二进制文件，落盘的 JSON 只剩几十 KB；索引 GC 删掉条目后，死字节攒到 1/4 才压缩一次。老部署第一次读取时自动把 base64 迁进二进制文件。读 JSONL 按 `mtime + size` 缓存，写操作主动失效；查询向量做 64 条 LRU 缓存；每类召回的扫描上限可配（`memory.recallScanLimit`，默认 1500）。

混合权重不是拍脑袋定的。`Logs/recall.jsonl` 每次检索记下 `b`（字面分）、`cos`（原始余弦）、`sem`、`s`；第 1 轮标定用了 1752 条真实检索、206 条 bge-m3/1024 维向量、2 万对随机「无关记忆」余弦：

- 无关记忆两两余弦 p50 = 0.505、p90 = 0.601、p99 = 0.721；旧归一化 `(cos-0.3)/0.45` 会把 cos≈0.55 的无关条目折算成 0.56，乘 0.45 白送 0.25 分，`sem > 0.06` 的噪声闸门因此形同虚设（日志里字面分 0 的命中照样拿到 0.17~0.30）。
- 现在 `cosN = clamp((cos - 0.60) / 0.18, 0, 1)`：地板取无关分布 p90、饱和点取真实命中 p90≈0.78；`sem = clamp(b×0.75 + cosN×0.30, 0, 1)`。字面匹配重新占主导，高相似的换说法记忆仍能拿到 0.30 分过闸门，但无关条目不再被垫底。
- 四个数都可在 `soul.json` 的 `memory.hybrid` 覆盖。换 embedding 模型后必须按新日志重新标定 —— 这不是一次性最优解，第 1 轮而已。

没有引入内置向量数据库（sqlite-vec / LanceDB / faiss）：实测 208 条索引精确余弦 0.45 ms、代码上限约 1.05 万条也只要 11.6 ms，ANN 省下的几毫秒换不来原生依赖、召回损失和「你不回 Issue」场景下的升级风险。什么时候才该上：记忆 >5 万条、多用户共享实例、或需要带元数据过滤的 ANN。

### 4.6 Pluggable storage layer (phase 1) / 可插拔存储层（阶段1 · 候选后端，默认未启用）

> 增量补丁，非破坏性重构。本次只做「抽象接口 + JSONL 后端优化」；SQLite、SQLite+LanceDB 联合后端、冷热缓存、向量二次重排等在后续阶段按序增量挂入。表述边界照旧：这是自研存储边界的工程演进，与任何心智理论标签无关，不是基于理论套壳。

**统一接口契约**（`engine/storage/interface.mjs`）：`MemoryStorage` 抽象基类 + `STORAGE_METHODS`（memory.mjs 实际调用的 20 个方法全集）+ `assertStorage()` 运行期契约校验。接口刻意保持**同步签名**——上层 `append / read / rewrite` 都是同步调用，改 async 会波及几十处调用点并破坏兼容。后端至少实现全部方法，可选能力（备份 / 向量 / 锁）也要给安全降级实现，不留 `undefined`。

**后端工厂**（`engine/storage/index.mjs`）：按 `soul.json → memory.storage.backend` 选后端，缺省 `jsonl`；`registerBackend()` 供后续阶段增量挂入新后端而不改上层；未知 / 未实现的名字记日志并**安全回退 jsonl**（配置写错不会导致启动失败）。当前只注册 jsonl 一个真实后端。不引入任何需要独立启动服务的数据库。

**JSONL 调试后端**（`engine/storage/jsonl.mjs` + 增强的 `memory-store.mjs`）：单一实现源仍在 `memory-store.mjs`，后端类只做接口适配与开关注入——不搬代码，保证 memory.mjs 现有调用逐字节不变。在此之上新增两项**默认关闭**的优化：

- **原子写入 + 轻量文件锁**（`engine/storage/filelock-sync.mjs`）：`append / rewrite` 可选走 `<文件>.lock`（同步 `O_EXCL` + pid 存活判活，死锁接管判据与 `flock.mjs` 一致：活 pid 绝不接管、确认已死才接管、超时抛 `LOCK_TIMEOUT` 不挂死）。解决两个异步周期「读-改-写」冲掉对方数据的并发损坏。整文件重量级重写（整理 / 压缩）仍走 `flock.mjs`。
- **分片**：活跃片超过 `shardBytes`（默认 8MB，有 1024 下限防误配）时封存为 `<base>.NNNN.jsonl`，读时按编号升序拼接活跃片 → 时间顺序与 `max` 语义不变。分片写入自动加锁防 roll 竞态；`rewrite` 整理时清掉旧分片。用于调试超大记忆文件。

**向后兼容**：`soul.example.json` 新增 `memory.storage` 段（`backend=jsonl`、`fileLock=false`、`sharding=false`）。默认配置下 `read / append / rewrite` 直接走原 `readPlain / appendPlain / rewritePlain` 实现，行为与封板版逐字节一致；老仓库没有该配置段也按默认值工作。自检：`node Tools/test-storage.mjs`（阶段1，30 项）；回归：`node Tools/test-industrial.mjs`（34/34 未变）。

### 4.7 SQLite backend (phase 2) / SQLite 后端（阶段2 · 候选后端，默认未启用）

> 同样是增量补丁：阶段2 把 SQLite 后端做扎实并注册进工厂，但**不切换主链路**（默认仍 `backend=jsonl`）。 SQLite 为真值源候选，阶段3 才叠加 LanceDB 检索索引层。不引入任何需独立启动服务的数据库。

**技术选型**：Node 22 内置 `node:sqlite`（`DatabaseSync`）—— 嵌入式、同步 API（正好匹配存储接口的同步签名）、零外部依赖；旧 Node 无此模块时构造抛错，工厂 `getStorage()` 捕获后**安全回退 jsonl**，不会导致启动失败。

**表结构**（`Tools/sqlite-schema.sql` 可审阅；运行期由 `createSchema()` 幂等建表）：`memories` 表把元数据拆列 + 原始记录整条存 `body(JSON)` 无损还原：

| 列 | 含义 |
|---|---|
| `id` | 稳定记忆 ID（`rec.id` 或 `kind\|ts\|subject\|text` 的哈希），UPSERT 去重、跨迁移稳定 |
| `ts` / `kind` / `tier` | 时间戳 / 七类 / 三层，建索引支持批量查询 |
| `origin` / `subject` | 来源分级（防污染闸门）/ 主体归属（master / AI_self） |
| `emotion_tags` | 情绪标签（显式 emotion + intensity 粗分的 high/low-arousal） |
| `forget_weight` | 遗忘权重（0~1，由 intensity/recalled/tier 折算，供阶段4 二次排序） |
| `archived` | 归档 / 作废标记（**标记作废不物理删除**） |
| `body` | 原始 JSON，保留所有历史字段，向后兼容 JSONL 记录 |

**阶段2 核心能力**：事务（`transaction()`，异常自动 ROLLBACK）、批量查询（`query()` 按 kind/tier/origin/subject/权重/情绪/时间窗 + 排序/limit，走列索引）、标记作废（`markArchived()` / 恢复）、`rewrite` 整份替换（同事务原子）、UPSERT 幂等。`read()` 保持与 JSONL 一致的 `slice(-max)` 语义（末尾 N 条、时间升序）。

**迁移**（`Tools/migrate-jsonl-to-sqlite.mjs`）：`Memory/*.jsonl` + `core.jsonl` → SQLite，按批事务写入，坏行跳过；支持 `--dry-run` / `--root`（临时目录演练）/ `--db` / `--force`；重复跑 UPSERT 不翻倍；迁移后校验「源条数 = 写入条数 = 表内实际条数」；**不删除 JSONL**（确认切换前 JSONL 仍是调试后端真值）。切换只需把 `memory.storage.backend` 改成 `sqlite`。

**自检**：`node Tools/test-storage-sqlite.mjs`（阶段2，47 项：可用性/契约/建表/读写/事务/查询/作废/幂等/工厂/兼容/备份）。阶段1（30 项）与工业回归（34/34）保持全绿。

### 4.8 SQLite + LanceDB hybrid storage (phase 3) / 联合存储（阶段3 · 候选后端，默认未启用）

> 增量补丁：阶段3 新增 `sqlite+lancedb` 联合后端，**SQLite 是唯一真值源，LanceDB（或其内置降级）只做检索索引**。主链路与一级模块不变；默认仍 `backend=jsonl`，写入路径逐字节兼容。表述边界照旧：这是"真值源 + 检索索引"的工程分工，与任何心智理论标签无关，不宣称意识。

**两个组件**：

| 文件 | 职责 |
|---|---|
| `engine/storage/lancedb.mjs` | `LanceIndex` 向量索引层：**只存 `{id, vector, tags}`**，不存正文。动态加载 `@lancedb/lancedb`：装了用真实 LanceDB（嵌入式、无需 daemon），**没装自动降级内置 lite 索引**（内存 Map + JSON 快照 + 暴力余弦），功能完整、clone 即跑。同步内存视图（upsert/search）适配同步契约，持久化 `flush()` 异步 best-effort。 |
| `engine/storage/sqlite-lancedb.mjs` | `HybridStorage` 联合后端：继承 `SQLiteStorage`（复用真值能力）+ 组合 `LanceIndex`。实现全部 20 方法契约。 |

**写入顺序（硬约束）**：`append/rewrite` → **先写 SQLite**，成功后再同步索引；索引失败**不回滚真值**，只把 ID 记入 `vector_pending` 表，由 `retryPending()` / `rebuildIndex()` 补建。补好的向量会**写回真值 body**（否则全量重建会丢失）。作废（`markArchived`）只改真值 archived 列、索引条目保留 —— 默认召回按 archived 过滤，`includeArchived=true` 可取回，重建也不丢向量。

**召回流程**：`recall(queryVec)` → 索引搜候选 ID + score → **批量查 SQLite 取回完整记录**（正文永远只来自真值源）→ 返回 `[{...记忆, _score}]`；`recallIds()` 只给候选供上层二次重排（阶段4 用）。支持 tags 过滤、minScore、oversample（作废过滤后仍够 k 条）。

**重建与降级**：`Tools/rebuild-lance-index.mjs` 从 SQLite **单向**只读重建索引（绝不写真值），支持 `--dry-run` / `--retry-pending` / `--provider`（外部模块补向量）/ `--force`；LanceDB 不可用/写失败时自动降级 lite 快照兜底，dirty 保留待重试，真值路径完全不受影响。

**配置**：`memory.storage` 增 `lancedb` 段（dir/driver=auto|lancedb|lite/dimension/metric/syncOnWrite/table）与 `hybrid` 段（recallOversample/autoIndexOnAppend/failIndexSilently）。切换：先 `migrate-jsonl-to-sqlite.mjs` 导数据，再 `rebuild-lance-index.mjs` 建索引，最后把 `backend` 改 `sqlite+lancedb`。

**自检**：`node Tools/test-storage-lancedb.mjs`（阶段3，58 项：索引契约/召回/标签过滤/持久化重启/写入顺序/真值优先/作废/pending 补建重试/全量重建/副方法/工厂/默认兼容）。阶段1（30）、阶段2（47）、工业回归（34/34）保持全绿。

### 4.9 Memory enhancement & main-path switch (phase 4) / memory 增强与主链路切换（阶段4）

> 增量补丁：三项 memory 增强全部**默认关闭**，主链路经存储网关接入可插拔后端但**默认仍 jsonl**。表述边界照旧：以下是工程上的检索/遗忘/缓存机制，与任何心智理论标签无关，不宣称意识。

**主链路切换（唯一入口 `engine/storage/gateway.mjs`）**：memory.mjs 从"直接 import memory-store.mjs"改为 import 网关，网关导出与 mstore 完全一致的 API（20 方法 + 全部布局常量）。
- `backend=jsonl`（默认，或环境不支持回退）：**所有方法逐字节委托原 mstore**，行为与封板版完全一致。
- 非 jsonl：正文/索引/统计走工厂后端（sqlite / sqlite+lancedb）；**向量缓存方法（appendVec/readVec/...）始终走 mstore** —— `vectors.bin` 是跨后端共享的派生缓存，且各后端 appendVec 返回语义不统一（偏移 vs {ok}），强行路由会错。
- 新增 `readFileRows()/fileHasRows()` 供工具读当前后端记录。
- **已知边界**：`dedupe/retract/consolidate/editCore` 等低频运维路径仍直接 `fs.readFileSync` 读 JSONL（写已走 mstore.rewrite）；切到 sqlite 后这些路径需配套迁移工具。它们不在主召回链路上，本阶段不改动以避免大范围重构。

**三项增强（`engine/memory-enhance.mjs`，纯函数/小类、不碰文件、可独立测试）**：

| 增强 | 机制 | 挂载点 | 开关 |
|---|---|---|---|
| 冷热缓存 | `HotCache` 按热度(想起次数×保留率×新鲜度)淘汰冷条目，容量+TTL 双限；命中不算"想起"、不加固 | `recall/recallAsync` 入口 | `memory.enhance.hotCache.enabled` |
| 二次重排 | 语义分之上叠加情绪/信念/人格/新鲜度四因子，重排信号占 20%，语义仍是主菜 | `recallAsync` 过滤后、截断前 | `memory.enhance.rerank.enabled` + 四权重 |
| 动态遗忘 | 稳定度 S 按心智状态倍率缩放：高唤醒/高关注放大、高负载缩小；中性态=1 不改行为 | `retention()` | `memory.enhance.dynamicForgetting.enabled` + maxAdjust |

**心智状态注入**：`setMindState({arousal, load, attention})` 由上层每轮灌入，未注入则中性。增强模块不 import affect/logic，避免循环依赖；重排上下文由 memory.mjs 从 `soul().identity.persona` + 中性情绪组装。

**配置**：`memory.enhance` 段（hotCache / rerank / dynamicForgetting，三者 `enabled=false` 默认）；`soul.example.json` 与 `soul.json` 一致。

**自检**：`node Tools/test-memory-enhance.mjs`（阶段4，31 项：HotCache 淘汰/TTL/LRU、四因子重排、动态遗忘调制、网关 API/常量/逐字节等价、默认关 retention 符合封板公式）。阶段1（30）、阶段2（47）、阶段3（58）、工业回归（34/34）保持全绿。

### 4.10 Endogenous affect homeostasis (phase 5) / 内源情绪稳态动力学（阶段5）

**要解决的问题**：原 `chemical.decay()` 按真实小时 `dtHours` 衰减，连续对话中 `dtHours≈0`，衰减几乎不起作用，只能靠 `react()` 里写死的 `*0.7` 兜底；`moodStep` 的 `beta=0.22` 也是常量。**没有新输入就没有内源变化**。阶段5把这套演化抽象成独立、可配、可开关的插件。

**实现**（`engine/affect-dynamics.mjs`，纯函数、不碰文件、可独立测试）：

| 能力 | 机制 | 关键点 |
|---|---|---|
| 内源衰减 | `decayStep()` 按**逻辑步**指数衰减（不依赖墙钟） | 衰减掉的质量**守恒回流**到基线情绪，保证负情绪比例真实下降、不反弹 |
| 基线回落 | `padStep()` OU 式回归 `x' = x + pull*(baseline - x) + breath*ε` | 个体 PAD 基线可配（默认 `{p:0.05,a:-0.1,d:0.05}`，与 `reset()` 落点一致） |
| 无输入呼吸 | `breath` 幅度，可用 `makeRng(seed)` 复现 | 有真实刺激时不叠噪声；`breath=0` 完全确定 |
| 人格调制 | `oceanMod` 开关 | 神经质 N 高 → 负情绪衰减慢；宜人 A 高 → 愤怒回落快 |

**接入点**（`engine/chemical.mjs`）：
- `react()` 末尾按开关注入一帧动力学（`stimLoad>=0.12` 视为有刺激）；
- 新增 `export tick(steps)`——**无用户输入时**由巡航/定时维护调用，推进 N 步内源演化；默认关时返回 `{enabled:false,steps:0}` 且**零写盘**；
- 新增 `resetDynamicsCache()` 供配置热更新/测试；配置走 60s 缓存，默认 `enabled=false`。

**向后兼容**：`soul.example.json` 新增 `affect.dynamics` 段，`enabled=false` 默认。关闭时 `react()` 跳过注入、`tick()` 直接返回，情绪演化与封板版逐字节一致。旧仓库无此段按默认关工作。

**表述边界**：本项目是认知流程仿真工程；上述是情绪状态随时间变化的**工程化规则**，不宣称主观意识，也不硬编码任何第三方心智理论标签——自研架构在先，需求源于"无输入时状态也应按规律演化"这一工程事实。

**自检**：`node Tools/test-affect-dynamics.mjs`（阶段5，36 项：模块自检/参数钳制/多步衰减/自定义基线收敛/人格调制/确定性/默认关零副作用/开启后 tick 无输入回落/多轮仿真/表述边界）。阶段1-4（30/47/58/31）、工业回归（34/34）保持全绿。

### 4.11 Salience scoring & conscious/unconscious split (phase 6) / 显著性打分与意识分流（阶段6）

**两个缺口**：`consciousness.broadcast()` 已有显著性竞争+广播，但 salience 由调用方手填常数（0.3/0.55/0.9…）；低于阈值的内容**直接丢弃**，没有"后台隐性处理"通道。阶段6补上统一打分与分流。

**实现**（`engine/consciousness-salience.mjs`，纯函数、不碰文件、默认关）：

| 因子 | 含义 | 数据来源（调用方填） |
|---|---|---|
| `affectDelta` | 情绪波动 | 当前情绪强度 / PAD 偏离基线 |
| `beliefConflict` | 信念冲突 | `logic.judge()` 的 needConfirm / 矛盾度 |
| `memoryWeight` | 记忆关联权重 | 关联记忆强度 |
| `personaMatch` | 人格匹配 | 内容与当前人格关注点贴合度 |
| `freshness` | 交互新鲜度 | `freshnessOf(at)` 时间衰减 |

权重可配（自动归一到总和 1）、`base` 保底分、`usePersonaMod` 人格调制（神经质 N 高→情绪波动更显著；宜人 A 低→信念冲突更扎眼）。

**接入点**（`engine/consciousness.mjs`）：
- `salienceConfig()` 60s 缓存读 `soul.consciousness.salience`；
- `broadcast()` 按开关注入打分——**只有候选自带 `factors` 才重算**，未带因子的老调用方继续用手填 salience（向后兼容）；
- **低分候选（<阈值且>0）进 `w.background`，不进 `w.items`/`directive()`**——即"走后台隐性处理，不进主意识推演"；`backgroundDigest()` 可取回；`backgroundCap` 限容量；
- 新增 `export salience()/backgroundDigest()/resetSalienceCache()`。

**向后兼容**：`soul.example.json` 新增 `consciousness.salience` 段，`enabled=false` 默认。关闭时 broadcast 逐字节等价旧版（低分仍丢弃、无 background 写入）。

**表述边界**：注意力分流的工程化规则，不宣称主观意识、不套第三方理论标签——自研工作空间架构在先。

**自检**：`node Tools/test-consciousness-salience.mjs`（阶段6，43 项：五因子独立驱动/权重钳制/人格调制/新鲜度衰减/默认关逐字节等价/低分进后台不进主推演/后台容量/主链路五因子接线/表述边界）。阶段1-5（30/47/58/31/36）、工业回归（34/34）保持全绿。

**阶段6收尾 · 主链路五因子接线**：`soul.mjs` 广播前调 `consciousness.attachFactors(candidates, ctx)` 给每个候选补 `factors`（按 source 分配主因子：chemical→情绪波动、logic→信念冲突、memory→记忆关联、relation→人格匹配、percept→新鲜度），`consciousness.mjs` 薄包装暴露。默认关时 broadcast 忽略 factors，逐字节等价。

### 4.12 Predictive processing & prediction-error loop (phase 7) / 预测误差闭环（阶段7）

**缺口**：每一轮的情绪/意图/关系判断都是「事后解释」，系统从不预测下一刻会观测到什么，也就无从知道「现实和预期不符」。阶段7补上「预测 → 对照 → 误差 → 反馈调度」的闭环。

**实现**（`engine/predictive.mjs`，纯函数计算核心 + 薄存储壳，默认关）：

| 环节 | 函数 | 说明 |
|---|---|---|
| 预测存储 | `predictNext(obs,{pull,now,turn})` → `save()` / `load()` | 无训练的朴素预测：对方情绪延续、强度/PAD 按 pull 向中性回归；落 `Memory/prediction.json` |
| 误差计算 | `computeError(pred,obs,{params})` | 四维度：对方情绪类别(不符=1)/强度差、我方效价/唤醒差(归一到0~1)；加权总和 0~1；无预测时 `comparable=false`、总误差 0（不造假信号） |
| 调度信号 | `errorSignal(err,{params})` | 误差→ `{affectDelta, beliefConflict, surprise}` 两路信号，`signalGain` 放大；关闭/无预测返回中性 0 |
| 历史留痕 | `recordError(pred,err,{params})` | 把本轮误差追加进预测状态的 `history`（`maxHistory` 限长）供审计/后续读取 |

**主链路接入**（`engine/soul.mjs`，两处、均 try/catch 静默降级）：
- 输入侧：`predictive.load()` 取上一轮预测 → 用本轮 `au.other` 与 `expr` 的 PAD 作观测 → `computeError()` + `errorSignal()` → 信号作为 `boost:{affectDelta,beliefConflict}` 注入五因子 `attachFactors()`，**误差越大越容易闯进意识竞争**；
- 输出侧：`predictNext()` 用本轮最终观测生成下一轮预测 → `recordError()` 留痕 → `save()` 落盘；`out.predictive={error,signal}` 供日志/评测观测。

**边界（严格按迭代约束）**：本地无训练逻辑——只读预测状态、算误差、产信号，不更新任何模型权重/人格参数；不新增一级模块、不改主流水线顺序；`soul.example.json` 新增顶层 `predictive` 段（`enabled=false`，四权重+signalGain+maxHistory+persist 全可配）。默认关时：不读预测、不算误差、不产信号、零写盘，行为与封板版逐字节一致。

**表述边界**：预测-对照-反馈的工程规则，对齐 PP 信息流但**不宣称主观意识、不套第三方理论标签**（自研架构在先）。

**自检**：`node Tools/test-predictive.mjs`（阶段7，48 项：自检/参数钳制/误差四维度/信号中性/无训练预测/沙箱存储读写/历史留痕/默认关逐字节零写盘/表述边界）。阶段1-6（30/47/58/31/36/43）、工业回归（34/34）保持全绿。两版同步交付。

### 4.13 Triggered metacognitive self-representation (phase 8) / 触发式自省元表征（阶段8）

**缺口**：意识流里流动的都是「对外的判断」（对方情绪、该不该确认、时间），没有「对自己此刻状态的表征」。阶段8补上：仅在四类条件下做一次自省，生成快照作为 self 候选注入意识流。

**实现**（`engine/metacognition.mjs`，纯函数判断 + 薄存储壳，默认关；触发信号由调用方传入，不 import chemical/logic/memory，避免耦合）：

| 环节 | 函数 | 说明 |
|---|---|---|
| 触发判断 | `detectTriggers(signals,{params})` | 四类：① `padDeviation()` 取 PAD 各维与基线绝对差的最大值（单维剧变也触发），≥`padThreshold`；② 信念冲突/修正；③ 高权重记忆唤醒 ≥`memoryThreshold`；④ 会话收尾(`sessionEnd`)。`reflecting=true` 时直接不触发（防递归） |
| 快照生成 | `buildSnapshot(triggers,ctx)` | 产 `{kinds,padDev,emotion,content,fingerprint}`；content 是中性自省文案（如「（自省：情绪起伏有点大；刚修正了一个判断）」），进 directive 当背景、不直接照念，无任何意识宣称 |
| 隔离 | `shouldReflect(state,snap,{params})` + `commit()` | 冷却双闸门（`cooldownMs` 墙钟 + `cooldownTurns` 轮次，须都满足）、去重（`dedupeWindow` 内比 fingerprint）、防递归（自省单点触发 + reflecting 标志）；通过后 commit 写入 lastAt/lastTurn/history |
| 存储 | `save()/load()/reset()` | 落 `Memory/meta.json`，`persist=false` 只内存运行 |

**主链路接入**（`engine/soul.mjs`，单点、try/catch 静默降级）：在 4.5 意识段、PP 计算之后取本轮现成量组装四类信号 → `detectTriggers` → 若触发则 `buildSnapshot` + `shouldReflect` → 允许则 `commit/save` 并 `consciousness.push('self', content, salience, affect)` 注入意识流。`processCore()` 新增可选参数 `sessionEnd=false` 供调用方标注会话收尾，默认不影响既有调用。**防递归**：自省只此单点，push 注入的 self 候选不带 factors、也不会重入本段。

**向后兼容**：`soul.example.json` 新增顶层 `metacognition` 段（`enabled=false`，cooldownMs/cooldownTurns/padThreshold/memoryThreshold/maxHistory/dedupeWindow/persist 全可配）。默认关时整段跳过：零状态读写、零意识流写入，行为与封板版逐字节一致。

**表述边界**：元表征的工程规则，对齐 HOT 信息流但**不宣称主观意识、不套第三方理论标签**（自研工作空间架构在先）；快照是对自身状态的描述性标注，不是「自我意识的诞生」。

**自检**：`node Tools/test-metacognition.mjs`（阶段8，61 项：自检/参数信号钳制/PAD偏离/四类触发独立/防递归/快照/冷却双闸门/去重/历史/沙箱存储/意识流注入接线/默认关逐字节零写盘/表述边界）。阶段1-7（30/47/58/31/36/43/48）、工业回归（34/34）保持全绿。两版同步交付。

### 4.14 Belief conflict adjudication & persona baseline calibration (phase 9) / 信念冲突裁决与人格基线校准（阶段9）

**缺口**：信念层（`belief.mjs`）在两条意见冲突时只会把分歧转成不确定度——检测到冲突却没有「该信谁」的裁决；人格层（`progress.mjs` 的 DRIFT 护栏）只有「防越界 + 回中力」，baseline 永远冻结在出厂值，缺一条「正向校准」让长期稳定偏好收敛成新的基准。

**信念冲突裁决**（`engine/belief-conflict.mjs`，纯函数 + 薄存储，默认关）：
- `conflictOf(prev, next)`：冲突度量 `b1·d2 + d1·b2`（互斥程度 0~1）。
- `adjudicate({prev, next, meta})`：无实质冲突走共识融合（fuse）；有冲突按三量裁决——旧信念不确定度、新证据来源信任、旧信念独立确认次数——产出 `accept-new`（采纳新证据）/ `retain-old`（保留旧信念）/ `suspend`（悬置等证据）/ `revise`（折中修正）四类处置。
- `recordConflict()`：冲突日志落 `Logic/conflicts.jsonl`（审计可回查），`persist=false` 不落盘。

**人格基线校准**（`engine/persona-calibration.mjs`，纯函数，默认关）：
- `directionOf(driftLog)`：从最近 `window` 轮漂移日志提取每旋钮的稳定净漂移方向（只看模型有依据的 `applied`，不含回中力 `regressed`）。
- `calibrateBaseline()`：稳定方向达标（`minRounds`/`minNet`）时，baseline 朝该方向微调 `baselineStep`；步长随轮次 `anneal` 衰减实现长期收敛。
- 护栏依然在：baseline 相对出厂基线 `factoryBaseline` 的活动范围受 `baselineCap` 约束，出厂基线单独固化、随时可回出厂。

**接线**：`progress.mjs → applyDriftPlan` 在回中力之后调用 `calibrateBaseline`，把 `_drift.baseline` 更新为校准后基准、固化 `_drift.factoryBaseline`。默认关时 baseline 原样返回、不写 factoryBaseline，行为与封板版逐字节一致。

**自检**：`node Tools/test-belief-conflict.mjs`（阶段9，45 项：裁决四路径/冲突度/意见归一化/默认关零写盘/参数钳制/表述边界）、`node Tools/test-persona-calibration.mjs`（阶段9，51 项：默认关零改动/方向提取/正向校准/护栏/anneal 收敛/参数钳制/表述边界）。阶段1-8（30/47/58/31/36/43/48/61）、工业回归（34/34）保持全绿。两版同步交付。

---

### 4.15 Safety hardening & output consistency (phase 10) / 安全加固与输出一致性校验（阶段10）

阶段 10 收尾安全与输出净化两条线，全部增量、默认关、向后兼容：

**1) HALT 分级停机**（`gate.mjs`）
- HALT 文件从纯文本时间戳升级为 JSON 状态 `{at, reason, level}`；`level=full`（默认）一切副作用动作停，`soft` 只读模式——只读动作放行，写/危险/私密/关机一律拦（`readonlyish` 判定）。
- `halt(reason, {level})` / `haltInfo()` / `isHalted()`；旧纯文本 HALT 文件读作 full，向后兼容；`status()` 暴露 `halt` 详情。

**2) 权限校验异步化**（`gate.mjs`）
- `checkAsync(action, opts)`：用 `fs.promises` 异步预读 policy/permits 填充缓存后走同步判定，判定结果与 `check()` 一致（HALT 仍实时检查，安全不回退）。
- `enableAsyncAudit()` / `flushAudit()` / `auditPending()`：审计写入默认同步（同旧版），开启后入内存队列批量落盘，把磁盘 IO 移出关键路径；默认关时行为逐字节不变。

**3) 记忆篡改检测**（`memory-integrity.mjs`）
- 对 `Memory/*.jsonl` 做链式哈希指纹（`chainHash`），`commit` 记「已知良好」基线到 `Gate/memory-integrity.json`，`verify`/`verifyAll` 重算对比检测基线之后是否被外部改动；`report` 汇总异常。
- 诚实定位：完整性检测器，非密码学防线；默认关，不自动 commit/verify，零写盘。

**4) 输出一致性校验**（`output-consistency.mjs`，接入 `soul.mjs` 输出侧）
- 对最终出口文字做规则化打分（不调模型）：人格「绝对不要说」清单命中、信念红线命中、疑似否定已记住核心事实（`negationMatch` 保守匹配）。
- 结果挂 `out.consistency`（`{score, conflicts, verdict}`）供观测；默认关时 `check` 返回 skipped，不自动改写 `finalText`。

**自检**：`node Tools/test-memory-integrity.mjs`（阶段10，33 项：链式哈希/指纹/commit-verify 链路/外部篡改检出/verifyAll/默认关零写盘/表述边界）、`node Tools/test-output-consistency.mjs`（阶段10，37 项：三类一致性/verdict 分级/匹配边界/默认关零行为/表述边界）。阶段1-9（30/47/58/31/36/43/48/61/45+51）、工业回归（34/34）保持全绿。两版同步交付。

---

## 5. Personality, Self & Progress / 人格、自我与进步

- **人格漂移**：`progress.mjs → personaDrift` 依据真实证据微调人格，受**四道护栏**约束（基线保留 / 步长上限 / 总量上限 / 半径上限）。
- **自我 / 意识 / affect**：自我叙事进 P2；`affect` 有短回复快路径（阈值门控）。
- **自我改进三级权限**：哪些可自行修改、哪些需所有者确认、哪些锁死。
- **四只精确的手**（在所有者允许改代码时）：限定范围、逐次复核、可回滚、全程留痕。

### 5.1 Emotion positioning: rendering layer only / 情绪定位：当前仅渲染层

> 本轮决策：情绪只影响表达与呈现，**不介入事实判断与记忆决策**。

- **不介入决策**：`logic.judge()`（是非判定）与 `logic.filter()`（输出净化）都不接收情绪参数；信念置信度、冲突裁决、记忆召回排序均不读情绪。
- **只做渲染 / 记录**：`chemical.expression()` 决定语气与措辞，`pet.motionForEmotion()` 决定桌宠动作，`rememberEpisode` 把 `mood/emotion` 作为记忆标签留存，输出侧情绪标签仅用于展示。
- **情绪介入点全部在默认关闭的增强模块**：显著性打分（`consciousness-salience`）、召回二次重排（`memory-enhance.rerank`）、动态遗忘（`dynamicForgetting`）、预测误差信号（`predictive`）。本轮迭代保持关闭。
- **遗留钩子**：记忆记录仍带 `mood/emotion` 字段；在 `memory.semanticRecall=false`（模板默认）下不参与召回排序。**未来开启 `rerank` 前必须先做「情绪因子隔离」**，确保情绪只影响表达偏好、不改变事实性记忆的召回与归属——即「偏好不干预事实」。

---

## 6. Task layer & ReAct / 任务层与 ReAct 循环

- **`task.mjs`**：`looksLikeTask` 规则 + 本地规划；≤4 步；**生成前先取真实数据**。
- **`react.mjs`**（编排器）：显式**有限状态机** `INIT → LLM_THINKING → PARSING → EXECUTING → OBSERVING → FINALIZE / ABORT`；终止判断集中处理（步数 / 超时 / 模型错误 / 空输出 / **重复硬闸**）；`FINALIZE` 保证非空兜底。**项目内零导入**（依赖注入），可独立测试。
- **动作协议与安全执行**：`classify → gate.check → safety → run`；有副作用的动作走幂等池。
- **输出净化**（`reply.mjs` / `msg.mjs`）：去掉助手腔、短问短答、防重复、纠错兜底；`finish()` 残句闸门防止半句截断。

---

## 7. Operational safety / 操作安全

- **两把锁**：
  1. **授权锁**（`license.mode`）：决定谁可以运行。私有版有 `enforce`（默认，未授权拒绝启动）/ `warn` / `off`；核心对话 / 记忆 / 语音**不导入**授权模块，移除授权不会破坏核心。
     *开源构建已移除部署授权：`license.mjs` 换成恒为 `mode=off` 的开放桩（不校验、不加密、核心文件不锁），clone 后无需密钥即可运行。`enforce` / `warn` / `off` 的逻辑只保留在私有仓库。*
  2. **安全白名单**（`safety.mjs` + `Gate/safety.json`）：拒绝 > 允许 > 内置硬拒；未命中 → **询问所有者**，获批自动写入。粒度到命令动词（批准 `shutdown /s` 不等于批准重启）；路径批准记录**父目录**（过宽时记精确路径）；麦克风 / 摄像头独立于白名单。
- **三条铁律**（都是踩坑换来的）：
  1. Shell 前缀只是伪装 —— `test:` / `exec:cmd:` 包裹的是完整命令行；`action.classify()` 先 `unwrapShell()`，再让真实命令完整过闸。
  2. 危险操作只接受**所有者本人**批准 —— `safety.reply(text, who)` 只认 `who==='master'`。
  3. 运行态（静音）**绝不落盘** —— 静音时 `policy()` 返回副本，`save()` 用磁盘上的真实配置（曾有 bug 把「先问后做」永久关掉）。
- **好友 / 群隔离**：`action.execute` 拒绝非所有者（打开 / 读取 / 截图 / 输入 / 执行全拒）；好友对话跳过记忆召回、不写核心 / 长期记忆、不进意识流；语音 / 唱歌 / 翻唱仅所有者；**主动消息只发所有者**；所有者优先（非所有者让路，≤120 秒）。
- **总 HALT**：`Gate/HALT` 立即停止一切采集与输出。

---

## 8. Voice (optional) / 语音（可选链路）

> 本节描述的是**代码里已有的能力，不是开箱即用的默认配置**。F5 / RVC 的模型权重不在仓库内，需部署者自行获取并放入配置指定的 `Models/voices/` 目录；仓库不提供下载链接或权重。模型未就位时自动回退系统语音（SAPI），缺少语音插件则只回文字。`soul.example.json` 里 `speech.defaultVoice` 留空、`strict: false`。代码中的 `voicepack` 只是中性的占位音色名 / 目录名，不对应任何第三方角色。

- **主链路**：文本 → `voicemode`（情绪 / PAD / 分段标签）→ `plugins/speech.mjs` → **F5-TTS 零样本克隆**（参考音频 + 文本）→ RVC 音色转换。失败时按 `speech.strict` 处理：默认 `false` 自动回退系统语音；设为 `true` 则不回退，由 QQ 返回失败说明。
- **情绪 → 韵律（三层）**：(1) PAD 动态语速 0.85–1.10；(2) 离散情绪系数（喜悦≈1.06 / 悲伤≈0.92）；(3) 按情绪切换参考音频（喜 / 悲 / 怒 / 静）—— F5 的音色完全由参考音频决定。默认关闭变调（保留音色）。
- **分段情绪与单次投递**：解析 `[sad]` / `[happy]` / `[angry]` 分段，逐段合成，在 Node 侧拼接 RIFF（不依赖 ffmpeg）。
- **唱歌与翻唱**：`sing.py`（SAPI 逐音符 → RVC 音色）；`cover.py`（demucs 分离伴奏 / 人声 → RVC → 混回）。仅所有者可用，一次一个任务。

---

## 9. Industrial-grade engineering / 工业化改造

多数 agent 项目止步于「能跑」。本项目额外做了一轮工业化重构与真机破坏性测试：前者把「能跑的脚本」变成「可观测、可防御、可恢复」的系统；后者在纸面单元测试 27/27 全绿的情况下，抓出一个真实的安全绕过并当场修掉（见 §9.2）。下面是这轮改造的可核查清单。

### 9.1 Seven industrial standards / 七项工业标准与实现对应

| 标准 | 模块 | 关键实现 |
|---|---|---|
| **Fail-Fast 配置校验** | `validate.mjs` + `soul.mjs serve()` | `bootValidate()` 启动把关；BOM / 缺 `service.token`(≥8) / 缺 `service.port` / 缺 `llm.model` → `FatalConfigError` + 红色报告 + `process.exit(1)`；取代静默兜底 |
| **ReAct 有限状态机** | `react.mjs` | 显式状态机；终止判断集中；**重复硬闸**（整轮动作重复即 `abort('duplicate')`）；FINALIZE 非空兜底 |
| **提示词注入防御** | `react.mjs` `neutralizeInjectedActions` | Observation 入口即中和；伪造的 `⟦action:⟧` 触发词替换为 `⟦〔已拦截的伪指令〕⟧`，不再进入 transcript |
| **物理熔断 + 幂等** | `action.mjs` + `idempotency.mjs` | 物理步数 >3（第 4 步起）→ `pending` 并经机器人询问所有者，绝不自动放行；副作用动作按 `action_id = SHA1(traceId / who / cmd)` 进 LRU 池（上限 50），重试命中缓存，不会执行两次 |
| **记忆防污染 / 演化锁** | `memory.mjs` + `evolution.mjs` + `brain.mjs` | 核心记忆只收 `origin==='master'`；离线宽限：`<7d` 冻结人格，`≥7d` 仅微模式 |
| **文件锁 / 休眠压缩** | `flock.mjs` + `maintenance.mjs` | 跨进程文件锁 + Promise 互斥串行化所有 `*.jsonl` IO；空闲 tick 把当日日志压缩进长期层（熵压缩） |
| **模型无关 + token 预算 + 审计** | `llm.mjs` + `modelctx.mjs` | 适配器模式（Ollama 原生 / OpenAI 兼容 / 云端）；小模型前按「窗口 − 输出 − 余量」预裁历史；对弱模型用宽容正则 |
| **可观测性（TraceID）** | `obs.mjs` + `soul` / `store` / `action` / `react` | 结构化 JSON 日志（时间戳 / 级别 / traceId / 模块 / 消息 / 元数据）；一次请求一个 `traceId` 贯穿检索 → 模型 → 动作；`mask()` 脱敏密钥与长数字 |

### 9.2 Real-device destructive testing / 真机破坏性测试

四项测试直接打在运行中的服务上（不是 mock）：

| 编号 | 测试 | 结果 | 是否崩溃 |
|---|---|---|---|
| 1 | BOM 破坏配置 / Fail-Fast | **通过** —— 红色报错 + Exit 1 + HTTP 未启动 | 否 |
| 2 | 强杀进程 / 死锁恢复 | **通过** —— 无挂起；陈旧锁 98ms 内接管 | 否 |
| 3 | 5 并发请求 / TraceID 串扰 | **通过** —— 5 条链路，零交叉污染 | 否 |
| 4 | 物理熔断边界 | **失败 → 已修复** —— 安全线可被绕过 | 否（逻辑层） |

**测试 4 抓到的是真实绕过。** 原实现的物理链计数器遇到任何非物理动作（`web:search`、`read:file`）就归零，模型可以 `click → search → click → …` 无限循环而永远不触发 3 步熔断。单元测试的场景 3 只测了**连续**物理命令，所以 **27/27 全绿没发现它**。修法：计数器改为**每轮累计**（不被搜索重置）、**执行前先记账**，且只在所有者显式授权后重置，并补了回归守卫。修复后 28/28。

**由此定下的判断**：*「27/27 全绿」不等于安全。* 当时仍留有两处 P1 残留（跨轮预算重置、按 mtime 判定锁陈旧），后来分别用 300 秒滑动窗口与 pid 存活判断关闭。

### 9.3 Test discipline / 测试纪律（封板基线）

```
node Tools/test-industrial.mjs           → 34 / 34 通过
node Tools/selftest.mjs                  → 726 通过 / 0 失败
node engine/flock.mjs                    → 7 / 7
node Tools/qa-destructive/p1-attack.mjs  → 18 / 18 攻击被拦截
```

> 以上是**封板当天**的基线数字；换环境需重跑确认，破坏性测试脚本在 `Tools/qa-destructive/`。

---

## 10. What is open-sourced / 开源范围

**开源发布的内容（引擎）：**

- `engine/` —— 上文描述的全部约 90 个模块。
- `plugins/` —— 感官插件接口与参考插件。
- `Tools/` —— 测试套件、维护与 QA 脚本（不含任何携带凭据的产物）。
- `Persona/` —— 人格结构与示例人格（无私有数据）。
- 设计与运维文档。

**不在开源发布里（按设计保留为私有）：**

- `Memory/` —— 所有者的真实记忆、对话、`people.json`、`self.json`、`stream.jsonl`。
- `Gate/` —— 授权、API 密钥、加密的 QQ 凭据、保险箱、审计日志。
- `Models/` —— 下载的模型权重（换机器需自行获取）。
- 桌宠美术资源 / 表情包 / 音色克隆参考音频。
- 任何 `*.bak`、快照或回滚点。

**这样切分的原因**：引擎是通用可复用的，记忆与凭据是个人化的。fork 引擎后指向一份空的 `Memory/`、放入部署者自己的 `Gate/` 材料，就是一个全新实例。

### Quick start / 快速开始

```bash
# 需要 Node.js 22+
node engine/soul.mjs          # 启动 :3099；未配置云端密钥时完全本地运行
# 可选：本机跑 Ollama，用 bge-m3 做向量、另备一个对话模型作双核兜底
# 浏览器打开 http://127.0.0.1:3099/status
```

不配置云端密钥也能跑 —— 此时系统在本机模型上**完全离线**运行。

---

## 11. Known limitations / 已知短板

- **物理动作预算只在内存里**（按设计重启即清零：若落盘，就会出现「删掉预算文件即可绕过」的洞）。跨重启连续性需要 HMAC 签名状态 + fail-closed 校验。
- **锁陈旧判断**用 pid 存活 + 心跳；pid 被复用时可能误判为存活（宁可跳过一次整理，也不删掉活锁）。
- **`LOCK_TIMEOUT` 默认 5 秒** —— 调用方需自行重试。
- **QQ / 消息接入**依赖挂载官方桌面客户端（OneBot 桥接），处于平台 ToS 灰区，**不宜**作为对外主打的部分。可站得住的重点是架构、隐私模型、情绪 / 记忆设计与安全工程。
- 破坏性测试抓到并修掉了一个真实的熔断绕过；这里能说的是「经过测试加固」，不是「不会出问题」。

---

## 12. License / 许可证

本项目采用 **MIT** 许可证，见 [`LICENSE`](../LICENSE)。`Memory/`、`Gate/`、`Models/` 通过 `.gitignore` 排除在仓库之外。

---

*本文只描述 Soul 引擎的架构与工程实现，不含任何个人数据、凭据或私人对话内容。*

---

## 13. 回归基线（Golden / 配置 Schema）

- `Tools/golden/pure.json`：纯函数固定输入→输出快照（logic.filter / reply.* / action.* / memory.subjectStatement），由 `node Tools/test-golden-pure.mjs` 比对；改函数须同步 `--update`。
- `Tools/golden/process.json`：`soul.process()` 全链路快照，模型调用经 `opts.inject`（affectUnderstand / chatSafe / chatDeep / askBrain / taskRun）固定返回；不注入时默认路径与原行为一致。
- `soul.schema.json`：覆盖 `soul.example.json` 全部配置段的字段 / 类型 / 枚举 / 默认值，并以 `_contradictions` 声明「sqlite+lancedb 但语义召回关闭」等矛盾；`bootValidate()` 在存在该文件时做类型 / 枚举 / 矛盾自检（warn 不阻断，error 退出），无该文件时保持旧行为。

---

## 14. 开关决策评审 / Switch decisions

9 个增强模块与连发节奏层的默认值，与 `soul.example.json` 当前默认一致（`beliefConflict` / `outputConsistency` 默认开，`burst` 默认关）。「默认关」不是能力缺失，而是**行为默认与封板版逐字节一致**：关掉即零介入，开启前需要先确认前提。

| 模块 / 开关 | 默认 | 理由 | 开启前提 |
| --- | --- | --- | --- |
| affectDynamics（`affect.dynamics.enabled`） | 关 | 内源情绪演化会改变无输入时的情绪曲线，属观感级变化，不宜默认扰动 | 需要「无对话时情绪也自变」的稳态手感；接受 PAD 向基线回落 |
| consciousnessSalience（`consciousness.salience.enabled`） | 关 | 显著性重算会改写候选进入主意识的排序，默认关保证旧调用方手填 salience 不变 | 候选已带 `factors`；接受低分候选转入后台 |
| predictive（`predictive.enabled`） | 关 | 预测误差闭环会落盘 `Memory/prediction.json` 并以信号参与竞争，属新增数据面 | 接受写入预测状态；确认误差信号只做加权、不反向训练 |
| metacognition（`metacognition.enabled`） | 关 | 触发式自省会把自我状态注入意识流，可能改变说话取向 | 接受 `Memory/meta.json` 落盘与冷却/去重节奏 |
| beliefConflict（`beliefConflict.enabled`） | **开** | 解决「新证据与旧信念冲突时只会糊成不确定」的真实缺陷，默认即获得裁决能力 | 已默认开启；`persist=false` 可只裁决不写 `Logic/conflicts.jsonl` |
| personaCalibration（`personaCalibration.enabled`） | 关 | baseline 正向漂移会改变「长成的基准」，属长期人格收敛，需显式授权 | 接受 `baselineCap`/`anneal` 约束下的缓慢偏移 |
| memoryEnhance（`memory.enhance.*`，3 个子开关） | 关 | 冷热缓存 / 二次重排 / 动态遗忘都会改变召回与遗忘行为，默认关保证检索逐字节不变 | 逐项开启：`hotCache` / `rerank` / `dynamicForgetting` 可单独打开并观察 |
| memoryIntegrity（`memoryIntegrity.enabled`） | 关 | 完整性指纹会写 `Gate/memory-integrity.json` 并在启动时 verify，属运维安全动作 | 已确定要监测的 `files`；接受基线变更需重新 commit |
| outputConsistency（`outputConsistency.enabled`） | **开** | 对出口文字做规则化一致性打分，误报只产生 warn 观测、不改写输出，风险低收益高 | 已默认开启；如需静默可关，关掉即 `skipped` |
| burst（`output.burst.enabled`） | 关 | 连发短句会提高 QQ 风控敏感度，属观感级改动，且默认关保证一次回复仍是一条 | 建议先用小号试；确认 `maxBeats`/间隔与风控承受度 |

*该表只记录默认值与开启前提；开关组合矩阵由 `node Tools/test-switch-matrix.mjs` 回归（baseline / recommended / full 三组合）。*

