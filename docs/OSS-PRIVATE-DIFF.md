# OSS / 私有版差异清单

本文只记录**可核对的事实**，用于回答三个问题：开源版（本仓库 `SoulEve-OSS`）与作者私有实例（`D:/SoulEve/Soul`）差在哪、差的东西有什么风险、今后怎么避免再次代码分叉。

核对来源：

- `engine/license.mjs`、`engine/vault.mjs`、`engine/soul.mjs`（`serve()` 的授权守卫）、`engine/burst.mjs`
- `soul.example.json`（`license` 段、`output.burst` 段）、`.gitignore`、`VERSION.json`
- `README.md`（「开源 / 私有分离」「说明 / 合规」）、`docs/DESIGN.md`（§7.1 两把锁、§10 开源范围）
- `docs/examples.md`
- `git log`（`3555b24` 初始开源、`c1e80ae` 阶段 4-10 工业化与「engine 写死话术中性化」）

> 私有实例的实际配置值（例如 `Gate/license.json` 里当前是 `enforce` 还是 `warn`）不在本仓库内，本文不臆测；凡属私有侧现状，均标注依据。

## 总览

| 类别 | 差异载体 | 是否会随代码同步而漂移 | 当前处理 |
|---|---|---|---|
| A 措辞 | 引擎提示词 / 注释 / 示例文档 / `Persona/*.json` | 会（字符串层面） | 引擎侧已中性化，称呼交给人格配置 |
| B 授权与加密 | `license.mjs`、`vault.mjs`、`soul.json → license`、`Gate/license.json`、`Gate/vault/` | 会（实现分叉） | 开源版用开放桩；私有版保留 enforce |
| C 私有功能 | `burst.mjs` 节奏层、私有探针（如 `_probe_soul_head.mjs`） | 会（能力有无） | burst 已用配置开关落地；探针不进引擎 |

---

## A. 措辞差异：「主人 / 使用者」

### 现状

| 位置 | 开源版 | 私有版 | 依据 |
|---|---|---|---|
| 引擎运行时提示词 | 中性「使用者」 | 「主人」 | `README.md`「默认人格只是示例」称代码措辞已统一为中性；`docs/examples.md` 保留的私有实例原话使用「主人」 |
| 称呼来源 | `Persona/<id>.json → voice.callMaster`、`soul.json → identity.speakingStyle` | 同左，值不同 | 引擎不硬编码称呼，由配置注入 |
| 引擎源码残留 | 3 个文件出现「主人」：`burst.mjs`（注释）、`output-consistency.mjs`（否定检测的主语正则）、`qqbot.mjs`（注释） | 私有侧注释可能更多 | `engine/` 检索结果；除正则外不影响生成文本 |
| `Persona/*.json` | 示例人格（无私有数据） | 私有实例人格与漂移记录，细节不在 OSS | `README.md`；`DESIGN.md` §10 |
| `docs/examples.md` | 保留真实对话原话「主人」 | 同 | 文档开头已声明「引擎不预设任何称呼」 |

### 风险

1. **提示词漂移**：同一段引擎代码 + 不同人格配置，会让模型对「谁是谁」的指代不同，`output-consistency` 等文本类断言可能出现只在单侧复现的差异。
2. **私有语料外泄**：把私有 `Persona/`、`Memory/`、`docs/examples` 的称呼或原话直接同步进 OSS，会泄露作者实例信息。
3. **正则误伤**：「主人」出现在否定检测主语正则里是功能性的，不能为了措辞统一盲目删除。

### 收敛方式

- **配置默认值**：称呼只走 `voice.callMaster` / `identity.speakingStyle`；引擎字符串保持「使用者」，不新增任何硬编码称呼。
- **归档**：真实对话原话只保留在 `docs/examples.md`，并保留「来自私有实例、引擎不预设称呼」的声明；不把私有 `Persona` 整份复制进 OSS。
- **不做**：不为称呼差异增加运行时分支（称呼本来就不是分支，是配置）。

### 同步检查清单

- [ ] `engine/**` 新增字符串中不出现「主人 / 女仆 / 蓝毛 / 小女仆」等私有称呼。
- [ ] `Persona/` 只提交脱敏基线；`_drift.log`、`_drift.baseline` 中的真实漂移记录不进入 OSS。
- [ ] `docs/` 中的真实对话原话保留出处声明。
- [ ] 文本类测试（`test-golden-pure`、`test-golden-process`、`test-output-consistency`）在两侧各自跑通，不共享含私有称呼的快照。

---

## B. 授权与加密

### 现状

| 项 | 开源版现状 | 私有版现状 | 依据 |
|---|---|---|---|
| `engine/license.mjs` | 开放桩：`mode()/modeOf()` 恒 `'off'`，`enabled()` 恒 `false`，`guard()` 永远放行，`setCode()` 拒绝，`grant()` 抛「已移除」 | `enforce`（默认，未授权拒绝启动）/ `warn` / `off` 三档 | `license.mjs` 头注释与各导出；`DESIGN.md` §7.1 |
| 启动守卫 | `soul.mjs serve()` 仍调用 `license.guard()`；桩返回 `ok:true`，启动继续 | 未通过时写 `Gate/LICENSE-LOCKED.txt` 并拒绝启动 | `soul.mjs` `serve()` 内注释与分支 |
| `engine/vault.mjs` | `license.enabled()===false` → `decideProtection()` 返回 `false` → 走 `loadPlain()`，核心设定明文常驻；AES-256-GCM 的 `sealBlob/openBlob` 代码仍在但默认不启用 | 核心设定密封到 `Gate/vault/core.vault`（AES-256-GCM），授权后解密到内存；高级授权（`high`）则明文常驻 | `vault.mjs` 的 `PROTECT` 判定、`sealBlob/openBlob`、`loadPlain()`；`DESIGN.md` §3 模块表 |
| `soul.json → license` | `enabled:false`、`mode:"off"`，仅保留结构兼容 | 启用授权，具体 `mode/level` 以实例配置为准（本仓库未包含） | `soul.example.json` |
| `Gate/license.json` | 不需要存在；桩不读取 | 授权状态/级别材料，部署时生成 | `license.mjs` 头注释；`VERSION.json` 的 Gate 排除清单 |
| `Gate/vault/` | 不产生 | `core.vault` / `core.vault.bak` 密文包与快照 | `vault.mjs` 的 `BUNDLE_REL`；`DESIGN.md` §10 |
| QQ 凭据 / 云端 Key | `qq.json` 明文；`setQQAccounts()` 直接写明文的 `master/self` | 加密 QQ 凭据（`qq-enc.json` 等）、`deepseek-key.txt` | `license.mjs` 注释；`VERSION.json` 排除清单 |
| 仓库边界 | `Gate/`、`Memory/`、`Logs/`、`Models/` 全部 `.gitignore` | 运行时才存在 | `.gitignore`；`README.md`「开源 / 私有分离」 |

### 风险

1. **实现分叉**：`license.mjs` 是两套实现（OSS 开放桩 / 私有 `enforce` 版），任何一侧修 bug 都可能漏同步；`vault.mjs` 虽同源，但行为取决于 `license.enabled()`，两侧实际走的分支不同。
2. **误以为开源版有保护**：开源版 `vault` 默认明文，若使用者以为「有保险箱」而把核心设定放进 OSS 实例，会被直接读到。
3. **运行时数据误入库**：`Gate/` 一旦被误提交，授权材料、密文包、Key 会随仓库公开；`.gitignore` 已挡，但新增打包/同步脚本可能绕开。
4. **桩被误改**：为了「本地测试」把 `enabled()` 改成 `true`，会让 `vault` 转入密封态而本机没有密钥，核心设定被写成占位符。

### 收敛方式

- **配置默认值**：开源版保持 `license.enabled=false`、`mode=off`（`soul.example.json` 已如此）；私有版通过配置启用，而不是改接口。
- **单实现 + 策略开关**：长期应让 `license.mjs` 只有一份，用 `mode` 决定 `enforce/warn/off`；开源默认 `off`，私有默认 `enforce`。`vault.mjs` 保留同一套 AES-GCM 代码，由 `license.enabled()` 决定是否启用，不做第二份。
- **删除 / 归档**：私有 `Gate/` 材料永不进 OSS；若需要演示，只放 `.example` 模板并明确「无授权材料」。
- **不做**：不在 OSS 里保留 `enforce` 可执行路径的复制粘贴版；需要时由同一实现按配置打开。

### 同步检查清单

- [ ] `engine/license.mjs`、`engine/vault.mjs` 的导出签名两侧一致（`guard/status/enabled/keyFromCode/...`）。
- [ ] `soul.example.json` 的 `license` 段仍为 `enabled:false` / `mode:"off"`，并有「开源版开放桩」说明。
- [ ] `git status` / 打包脚本确认没有 `Gate/`、`*.vault`、`qq-enc.json`、`deepseek-key.txt`。
- [ ] 在 OSS 上启动：日志出现「授权已关闭（mode=off）」；`/status` 不报密室错误。
- [ ] 在私有实例上启动：`enforce` 下未授权确实拒绝启动；`vault` 解密后核心设定可读。
- [ ] 修改 `vault.mjs` 的加密/快照逻辑后，两侧都要跑一遍 `vault status` 与一次恢复演练。

---

## C. 私有功能

### 现状

| 功能 | 开源版现状 | 私有版现状 | 依据 |
|---|---|---|---|
| burst 连发节奏层 | `engine/burst.mjs` 已落地；`DEFAULTS.enabled=false`，`soul.example.json → output.burst.enabled=false`；纯函数、不读写文件 | 是否开启以实例配置为准（本次未核实其默认值） | `burst.mjs` 头注释与 `DEFAULTS`；`soul.example.json`；`Tools/test-burst.mjs`（43/43） |
| 私有探针 `_probe_soul_head.mjs` | **仓库中不存在**（全仓 glob 与 git 历史均无）；引擎代码也没有对它的 import | 据任务说明为私有侧探针；OSS 内无文件，具体实现未核对 | 全仓检索 / `git log --all -- *_probe_soul_head.mjs` 无结果 |
| 其他下划线工具 | `Tools/_verify-live-readonly.mjs`、`Tools/_verify-switch-e2e.mjs` 已随 `c1e80ae` 进入 OSS | 同 | `git show --stat c1e80ae` |
| 实例数据 / 模型 | `Memory/`、`Logs/`、`Gate/`、`Models/` 不入库 | 真实记忆、密钥、模型权重、桌宠资源 | `.gitignore`；`README.md`；`DESIGN.md` §10 |
| 增强模块（9 个） | 全部以配置开关落地；OSS 模板默认开启 `beliefConflict`、`outputConsistency`，其余默认关；`test-switch-matrix` 验证全关/推荐/全开三档 | 可按需开启 | `soul.example.json`；`Tools/test-switch-matrix.mjs`（41/41） |

### 风险

1. **能力反向合入**：把私有探针或私有默认值直接搬进 OSS，会让开源包出现「作者本机专用」的路径、账号、模型名。
2. **探针依赖**：若引擎运行路径 import 私有探针，私有侧文件缺失或改名会让开源版直接启动失败。
3. **默认值分叉**：同一功能在 OSS 默认关、私有默认开，但只靠代码里的 `if` 区分，久而久之变成两套逻辑。
4. **无法复现**：私有探针不在 OSS，外部无法复现作者的某些验证结论；需要在文档里说明「该项未开源」而不是静默缺失。

### 收敛方式

- **feature flag**：burst 及同类能力只保留一份实现，用配置键（`output.burst.enabled`、`modules.*`）控制默认值；OSS 模板写 `false`，私有实例写 `true`。
- **配置默认值**：默认值只出现在 `soul.example.json` / `soul.schema.json` 与模块 `DEFAULTS`，不在业务代码里写死版本判断。
- **删除或归档**：私有探针、一次性验证脚本留在私有仓库的 `Tools/`，不进入引擎运行链路；确需公开时，改写成带临时沙箱、无私有路径的通用测试后再入库。
- **文档标注**：OSS 文档中明确「该项为私有，不在开源包内」，避免读者误以为功能缺失是 bug。

### 同步检查清单

- [ ] 新增私有能力先加配置开关，OSS 模板默认 `false`，并补 `soul.schema.json`。
- [ ] `engine/**` 不 import `Tools/**` 中的探针或一次性脚本。
- [ ] `Tools/test-switch-matrix.mjs` 覆盖「全关 / 推荐 / 全开」三档；全关档必须等于 OSS 默认。
- [ ] 私有探针文件不进入 OSS 打包清单；若进入，先脱敏路径、账号、模型名。
- [ ] `Tools/test-burst.mjs`、`Tools/test-input-surface.mjs` 在 OSS 侧保持通过（当前 43/43、24/24）。
- [ ] 发布前检索 OSS 是否出现私有盘符、真实 QQ 号、`<USER_HOME>` 之外的绝对路径。

---

## feature flag 原则

新私有能力一律走配置开关，**OSS 默认关、私有默认开**，不再按版本分叉代码。

1. **单一实现**：同一功能只有一份代码；差异只允许出现在配置值与运行时数据里。
2. **默认值落模板**：OSS 的 `soul.example.json` / `soul.schema.json` 明确写 `false`；私有实例的 `soul.json` 写 `true`。
3. **缺失即关闭**：配置键缺失、类型不对、读不到，都按 `false` 处理（与 `burst.normalizeConfig` 的收敛方式一致）。
4. **无副作用导入**：开关关掉时，模块不得在 import 阶段读写文件、起定时器、发网络请求。
5. **双向可测**：每个开关至少有一个「默认关」基线测试和一个「打开」测试；`test-switch-matrix` 是模板。
6. **文档同步**：新增开关必须同时更新示例配置、schema 与设计文档；未文档化的开关视为私有实现，不得进入 OSS。
7. **数据不进代码**：授权材料、密钥、真实记忆、模型权重、私有探针只存在于运行态或私有仓库，不通过代码分支携带。

> 一句话：**代码同源，差异进配置；配置有默认，默认分 OSS / 私有。**

---

## 附：本文相关验证命令

```bash
node Tools/test-industrial.mjs        # 34/34
node Tools/test-golden-process.mjs    # 3/3
node Tools/test-golden-pure.mjs       # 33/33
node Tools/test-burst.mjs             # 43/43
node Tools/test-switch-matrix.mjs     # 41/41
node Tools/test-input-surface.mjs     # 24/24
```

以上均为本轮在 OSS 仓库实跑结果；私有实例未在本次核对范围内。
