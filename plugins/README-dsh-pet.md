# dsh-pet 不在这里：它是 DSH 插件，不是 Soul 插件

如果你在找桌面上的小女仆（桌宠）本体：**它不在 `Soul\plugins\` 里**，这里是 Soul 的感官/表达插件层（speech、vision、hearing、shell、petMood）。

## 三层关系

| 层 | 位置 | 作用 |
|---|---|---|
| 桌宠本体（DSH 插件） | 源码：`<项目目录>\dsh-pet`<br>运行：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-pet` | 独立进程，监听 `127.0.0.1:3080`，负责桌宠动画/气泡 |
| Soul 侧 HTTP 客户端 | `Soul\engine\pet.mjs` | 带 token 调桌宠的 `/anim`、`/broadcast`、`/bubble/clear` |
| Soul 侧插件桥 | `Soul\plugins\petMood.mjs` | 把情绪同步成桌宠动作/气泡，向 Soul 注册 `mood / sync / say / motion / table` |

**“插件栏目里的桌宠能力”就是 `petMood` 这个桥**；桌宠程序本身归 DeepSeek Harness（DSH）管。

## 为什么不放进 Soul\plugins

1. 插件协议不同：Soul 的插件必须导出 `manifest / isAvailable / run`；`dsh-pet` 是 DSH/Cordis 插件，Soul 的加载器扫到会报错。
2. 生命周期不同：桌宠是独立进程，能单独重启/崩溃；Soul 只通过 HTTP 调它，不该拥有它。
3. 更新路径不同：DSH 认的是 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-pet`；源码放在 `<项目目录>\dsh-pet` 是为了改完 `src/` 后跑
   `node scripts/patch-bundle-category.mjs` 同步进 `lib/`。
4. Soul 的插件加载器只扫描 `plugins/*.mjs`；本文件是 `.md`，不会被当成插件加载。

契约细节（端点、`pet`/`surface` 查询串、失败是 HTTP 200 + `ok:false`、动画分类表）见
`设计文档.md` 的「7.2 桌宠这条链的契约」（旧编号 5.2）。
