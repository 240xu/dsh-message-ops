# @240xu/dsh-message-ops

DSH web 插件：**消息回滚 + 删除 + 恢复**。只补 dsh 官方**没有**的能力：
回滚到任意消息、只删一条、恢复、从用户消息分叉（opencode before 语义）、编辑并重新发送（独立编辑线）、整条会话移入回收站。
（Markdown 导出不重复实现 —— 用官方 `/api/session.export`。）

## 快速安装（10 秒）

**一条命令装好；全新安装 DSH 0.3.0-rc.1 实测热加载；从 ≤0.76 升级需重启一次（见下）。** 复制这一行到终端（`--profile` 按实际填：Web 端 `web`，桌面端 `desktop`）：

```sh
dsh plugin --profile web add @240xu/dsh-message-ops@0.80.36
```

装完先刷新页面；若设置页或 `/api/message-ops/session/trash` 仍未出现，再重启 DSH 进程
（Ctrl+C 停掉当前 `dsh web` 或桌面端，再按平时命令启动）。

装完自检（可选，30 秒；三条都应是期望值，在 `~/.dsh/profiles/web` 下执行）：

```sh
# ① 插件进了 bundles —— 没有它插件层根本不加载
node -e "console.log(require('./package.json').dsh.profile.bundles)"

# ② 没有双 Cordis —— 真正的判据是 cordis 本体 0 份（`@deepseek-ai/*` 计数可能因第三方插件非零）
ls -d node_modules/@deepseek-ai/cordis 2>/dev/null | wc -l   # 期望 0

# ③ 配置层能看到本插件
dsh --profile web --dump-config | grep "^# ==" | grep -i message-ops
```

装好后的三个入口：

| 位置 | 用途 |
| --- | --- |
| 会话头部 **Message ops** 按钮 | 消息面板：回滚到任意消息 / 只删一条 / 从用户消息分叉 / 搜索 / 回收站（恢复入口在输入框上方贴条） |
| 面板回收站 Tab / 浮层胶囊 | 回收站（恢复 / 永久删除 / 一键清空） |
| 设置 → **会话管理** | 全部/归档会话列表、搜索、归档/移出归档、批量删除、目录与文件管理 |

## 代码级合并（0.78.0，npm 单包）

0.78.0 起，安装一个 `@240xu/dsh-message-ops` 就同时得到消息操作、会话管理、侧栏删除
（安装命令见上方「快速安装」）。manager/delete 的 Host 与 Client 源码已直接并入本包，
不再作为 npm 依赖，也没有独立 bundle row：

- 内部源码：`src/merged/manager/`、`src/merged/delete/`；npm 安装时不会拉取额外的 session 插件包；
- 一个 bundle 同时提供 Message ops 面板、设置「会话管理」和侧栏「Archive / delete session」；
- 删除 message-ops 会同时移除这三个入口；不要单独安装/删除内部包；
- 已在全新 profile 上验证：一条命令安装后 `dsh.profile.bundles` 只有 message-ops，boot 只加载这一个 client 模块，设置页/侧栏入口由同一模块内的合并代码注册。
- **从 ≤0.76 升级**：旧 manager/delete client module 会被运行中的宿主进程缓存；`remove`/`add` 后必须重启 DSH 一次，否则 boot 仍可能同时带旧模块。

## 版本要点

> **最新版本 0.80.36**：按用户反馈移除右下角「回收站读取失败」错误胶囊/副作用警告（失败只静默重试，仅确有条目
> 时显示正常入口）；消息操作面板重设计为所有视口下保留边距与圆角的悬浮卡片（最大 600×720，桌面居中、≤560px 保留
> 12px 外边距与 14px 圆角），不再全屏/右侧贴边抽屉。详见
> [验证报告](docs/verification/2026-12-29-0.80.36-trash-chip-panel-redesign.md)。
> 兼容 **DSH 0.2.2-rc.5 / 0.2.3-alpha.x / 0.3.0-alpha.1 / 0.3.0-rc.3 / 0.4.0-alpha.1**，
> 见 [跨版本兼容性报告](docs/verification/2026-12-12-0.2.2-rc.5-compat.md) 与
> [0.80.36 验证报告](docs/verification/2026-12-29-0.80.36-trash-chip-panel-redesign.md)。
> 版本摘要按版本倒序 → [0.80.36](#08036-变更摘要) · [0.80.35](#08035-变更摘要) · [0.80.34](#08034-变更摘要) · [0.80.33](#08033-变更摘要) · [0.80.32](#08032-变更摘要) · [0.80.31](#08031-变更摘要) · [0.80.30](#08030-变更摘要) · [0.80.29](#08029-变更摘要) · [0.80.28](#08028-变更摘要) · [0.80.27](#08027-变更摘要) · [0.80.26](#08026-变更摘要) · [0.80.25](#08025-变更摘要) · [0.80.24](#08024-变更摘要) · [0.80.23](#08023-变更摘要) · [0.80.22](#08022-变更摘要) · [0.80.21](#08021-变更摘要) · [0.80.20](#08020-变更摘要) · [0.80.19](#08019-变更摘要) · [0.80.18](#08018-变更摘要) · [0.80.17](#08017-变更摘要) · [0.80.16](#08016-变更摘要) · [0.80.15](#08015-变更摘要) · [0.80.14](#08014-变更摘要) · [0.80.13](#08013-变更摘要) · [0.80.12](#08012-变更摘要) · [0.80.11](#08011-变更摘要) · [0.80.10](#08010-变更摘要) · [0.80.9](#0809-变更摘要) · [0.80.8](#0808-变更摘要) · [0.80.7](#0807-变更摘要) · [0.80.6](#0806-变更摘要) · [0.80.5](#0805-变更摘要) · [0.80.4](#0804-变更摘要) · [0.80.3](#0803-变更摘要) · [0.80.2](#0802-变更摘要) · [0.80.1](#0801-变更摘要) · [0.80.0](#0800-变更摘要) · [0.79.1](#0791-变更摘要) · [0.79.0](#0790-变更摘要) · [0.78.0](#0780-变更摘要) · [0.77.4](#0774-变更摘要) · [0.77.3](#0773-变更摘要) · [0.77.1](#0771-变更摘要) · [0.77.0](#0770-变更摘要) · [0.76.1](#0761-变更摘要) · [0.76.0](#0760-变更摘要) · [0.75.5](#0755-变更摘要) · [0.75.4](#0754-变更摘要) · [0.75.3](#0753-变更摘要)。
>
> **0.9.0 是破坏性变更**：移除了本插件的**磁盘分支实现**与 **Markdown 导出**。
> 两者 dsh 官方都已有（`session/fork` 与 `/api/session.export`），详见下方「为什么不重复造轮子」。
>
> **0.12.0**：消息动作收敛到用户消息（AI 消息的分支入口移除），用户消息动作行新增
> opencode 式 `Fork from here`，面板内新增「编辑并重发」。详见「用法」。
>
> **0.13.0**：代码风格对齐 dsh 官方（prettier：无分号、单引号、`printWidth = 140`、
> `arrowParens: as-needed`、`trailingComma: all`）。同时把 24 处**依赖源码排版**的
> 回归锁改成格式无关（按大括号配平抽取 + 空白归一断言）—— 在此之前任何人跑一次
> formatter 都会让 18 条测试失败，等于格式被测试冻住了。

## 社区贡献（Community credits）

本插件的问题大部分由**真实用户**发现并给出可复现证据。下面按「反馈 → 定位 → 落地版本」记录，
感谢每一位贡献者；如果你在 0.48.x 上仍能复现，欢迎在原 issue 里补环境与 DOM 证据。

| 贡献者 | 反馈 / 补丁 | 关键线索 | 落地 |
| --- | --- | --- | --- |
| [@ooseven-zh2013](https://github.com/ooseven-zh2013) | PR [#11](https://github.com/240xu/dsh-message-ops/pull/11)：动作行查找补 hash-agnostic 兜底 | 指出 0.2.2-rc.5 Desktop 的动作行 hash 是 `1KfHza_actions`，并给出「6 位 hash + `_actions` 形状」而非新快照的思路；其整段 class token 比对避免了裸 `[class*="_actions"]` 误命中其它行 | **0.48.1**（采纳该思路，扩到 `userAnchors` / `first` 标记 / 行内编辑 / MO 选择器） |
| [@M1ch1bata](https://github.com/M1ch1bata) | PR [#6](https://github.com/240xu/dsh-message-ops/pull/6)：换哈希后按钮重复注入 | 提出「先复用自家行再按后缀找官方行」，以及 **`apply` 幂等**的防护 | 0.48.1（自建行改为单点创建）；其 `apply` 幂等线索在 **0.48.2** 被验证为真问题并修掉（HMR 重新求值后新模块被布尔标记挡死、旧监听器残留） |
| [@Aqi77su](https://github.com/Aqi77su) | PR [#2](https://github.com/240xu/dsh-message-ops/pull/2)：停止哈希变化导致的重复回滚按钮 | 同源定位 + 指出 MutationObserver 选择器也应改成 hash 无关 | 0.48.1（MO_SEL 已加 `[class*="_actions"]`） |
| [@ZhangLumian](https://github.com/ZhangLumian) | PR [#5](https://github.com/240xu/dsh-message-ops/pull/5)：内部节点隐藏回滚/引用 | 指出 tool / thinking / system 节点不应有用户动作；给出按 `role`/`type` 收敛目标的写法 | 当前架构已不复现（按钮只注入用户消息块）；其判据被记为未来扩展助手行操作的前置约束 |
| [@cinast](https://github.com/cinast) | Issue [#1](https://github.com/240xu/dsh-message-ops/issues/1)：回滚按钮重复注入 | 首个完整定位：贴出 `div.mopsUserActionsRow` 增殖的 DOM 与「写死 `xzv4MW_actions`」根因 | 0.48.1 |
| [@allthewayeast](https://github.com/allthewayeast) | Issue [#7](https://github.com/240xu/dsh-message-ops/issues/7)：悬停时动作按钮无限复制 | 指出 **mouseover 自触发回环**（插件插入 DOM → 又触发扫描）这一非显而易见的第二层原因 | 0.48.1（用例锁 20 次悬停 + 10 次滚动）；0.48.2 量化确认插件自写入命中 `MO_SEL` 为 **0 条**（自触发 scan = 0） |
| [@allthewayeast](https://github.com/allthewayeast) | Issue [#8](https://github.com/240xu/dsh-message-ops/issues/8)：上下文折叠被当成用户回滚 | 用 303 份日志 / 1664 条 replace 事件给出数据面证据，指出「任何 replace 都算 marker」的错误，并强调幻影行的「恢复」按钮是**会改数据**的入口 | 0.33.0（`looksLikeOwnMarker` 要求正向身份证据；dock 只渲染自有 marker） |
| [@SeekerDexter](https://github.com/SeekerDexter) | Issue [#10](https://github.com/240xu/dsh-message-ops/issues/10)：0.24.0 在 0.2.2-rc.5 上「成排空白消息」 | 定量证据（5 条用户消息 → 440 个 28px 空行）+ **数据面反证**（10410 条消息无空节点）+ 源码级定位 | 0.48.1（并补真机验证：改名后按钮复用宿主行、自建行恒 0） |
| [@jiechhhhh](https://github.com/jiechhhhh) | Issue [#9](https://github.com/jiechhhhh)：聊天中出现大量空白消息 | 逐插件排除法确认归属，并提供截图 | 0.48.1（同 #10 根因） |
| [@yuloop](https://github.com/yuloop) | Issue [#4](https://github.com/240xu/dsh-message-ops/issues/4)：`--trusted-host` 反代下插件全 403 | 给出「同一部署里宿主 `/api` 放行、插件 403」的对照矩阵，说明这是判据不一致而非用户配置错误 | 0.47.1（`config.trustedHosts`：只放宽来源、不放宽认证） |
| [@godeity](https://github.com/godeity) | Issue [#3](https://github.com/240xu/dsh-message-ops/issues/3)：质疑「为什么限制本地回环」 | 直指「反代 + 自有安全机制」的合理部署被插件单方面阻断 | 0.47.1（同上；围栏优先复用宿主判定） |

修复的可复核证据（真机矩阵、`chmod 000` 零读盘、hash 漂移 36 条断言等）记录在
[`docs/verification/`](docs/verification/README.md)。

其中两条是本轮补的**真机**证据（不是 DOM harness）：

- **HMR**：宿主的 `client-hmr` 每 500ms stat-poll 各客户端 bundle，改写已安装的
  `src/client.js` 就能触发真 `rebuilt`（无需 `dev:web`）。0.48.1 在 HMR 后切会话
  → `data-mops-seq` 全 null、9 个 unmatched、按钮全禁用；0.48.2+ 正常。
  见 [HMR 真机报告](docs/verification/2026-11-30-0.49.2-hmr-realmachine.md)。
- **旧宿主**：DSH `0.2.2-rc.5` 上动作行 hash 与 0.2.3 相同（`xzv4MW_actions`）、
  `[data-composer-seat]` 存在，按钮/焦点全绿。见
  [旧宿主 GUI 报告](docs/verification/2026-11-30-0.49.2-old-host-0222.md)。

## 官方没有、本插件提供的

| 能力 | 官方 dsh 0.2.0-rc.2 | 本插件 |
|---|---|---|
| **消息回滚**（遮蔽该条及其后全部内容） | ❌ 没有。`SurfaceOp` 只有 `append\|replace`，**没有解除遮蔽的操作**；`undo` 仅指草稿编辑器的 Ctrl+Z | ✅ |
| **单条删除** | ❌ 没有。官方 README 明文 *"sessions can be archived but never deleted"* | ✅ |
| **恢复**（撤销一次回滚/删除） | ❌ 没有 | ✅ |

## 为什么不重复造轮子（0.9.0 的取舍）

- **分支** → 官方有完整实现：RPC `session/fork`（`atSeq` 任意）+ `SessionStore.fork()`
  + UI 消息级按钮 + 官方埋点就叫 `branch_session_click`。
  本插件原先还有一个磁盘实现（`applyBranch`）作为「官方失败时的回落」，但它语义是错的：
  删掉了 `isSeeded`（官方 fork 设 `true`）、不写 `inheritedEventCount`、
  也不补 fork closers → 产出的子会话边界可能悬空。**已删除**，失败时直接提示停止运行中的会话。
- **Markdown 导出** → 官方 `/api/session.export` 提供 ZIP 归档（原始 JSONL + 附件，面向迁移/复现）。
  格式确实不重叠，但本插件的导出**零 UI 入口**（实测路由可用但前端从不调用），等于死代码。**已删除**。

## 用法

- **会话头部**的 `Message ops` 按钮 → 右侧 `OpsPanel` 抽屉（消息 / 回收站双 tab）
- **用户消息**动作行：回撤、编辑并重新发送（笔，独立编辑线，见下）。0.80.6 起优先由官方
  `conversation.chat.user-actions` 槽渲染（回撤 → 铅笔，位于 Copy 与 Branch 之间）；旧宿主无槽或槽不可用时
  回落到官方动作行内的受控 DOM 注入，两者去重不重复
- **输入框正上方的回撤贴条**：展开后可逐条 `Restore`（消息级恢复入口）；固定在所有 dock
  最下方、紧贴输入卡上方
- **待发送插话（pending steering）气泡**：运行中插话可一键撤回
- **侧栏会话行**的 `...` 菜单：归档 / 删除会话

面板流程：**选一条消息 → 回滚 / 仅删除 / 从此条分叉 → 破坏性操作二次确认**；
整会话删除走面板底部按钮（输入会话标题确认）或「设置 → 会话管理」（批量/永久删除，勾选确认）。

**编辑（笔）是独立线（0.80.0）**：就地编辑并「保存并发送」调用 `POST /api/message-ops/edit`
写入独立编辑标记（`[消息编辑]`、`opsMarker:'message-ops/edit/v1'`），替换该条及其后可见消息，
再经官方 `sessions.using(...).prompt(..., 'queue')` 发出改后文本。它不进回撤 dock、不计面板
「已回滚」（被编辑替换的行显示「已编辑替换」）、不可被 `/restore` 恢复；旧版本写下的回撤标记
仍按回撤处理、可正常恢复。原文仍保留在本地会话文件，但界面不提供恢复。官方 prompt 被拒时
不会把文本放回输入框，而是在页面底部显示独立重试条（「重试发送 / 放弃发送」；重试只重发、
不再次写入编辑）。

### 0.12.0 · 动作收敛到用户消息（opencode 对齐）

四个决定，都来自「消息动作到底该挂在哪」这一个问题：

1. **分叉只属于用户消息。** fork 的目的不是「复制对话」，而是「这句话说错了，拿回
   输入框重说」；AI 消息没有可回填的原文，从那里分叉只会得到一个半截上下文。
   因此：
   - **助手消息**只剩 `Revert to here` / `Quote to composer`；
   - **官方 assistant turn-tail 上的 branch 按钮被隐藏**（官方无开关，`ui-chat` 的
     Config 只有折叠/性能/链接几项）。识别靠**图标几何**而非 aria-label 或哈希
     class：官方 `IconBranchOutline16` 的 `d` 是常量
     （`packages/client/ui-primitives/src/icons/index.tsx:149`），8 种语言的按钮
     文案各不相同，class 前缀每次发版都可能变。作用域限定在 `[data-turn-tail]`
     内，并排除我们自己注入的 `.mopsUserFork`（它故意复用同一 path）。
   - **用户消息**的动作行里同时有回滚与分叉，**回滚在前**（破坏性更高的排前面），
     两者都挂在官方 `.xzv4MW_actions` 里，可见性跟着宿主 hover 走，不做悬浮层。
2. **分叉是 before 语义，且按「轮」切 —— 不是 `seq - 1`。** opencode 的
   `POST /fork` 用 `before` 做**排他**边界（`projector.ts`:
   `type === "before" ? lt(seq, ...) : lte(...)`，issue #35786 也写明 exclusive）；
   dsh 官方 `sessions.fork(source, boundary)` 的 boundary 是**闭区间**。
   直觉做法是 `seq - 1`，但实测 40 份语料后否掉了：**真人输入的前一个事件恒是
   同一 turn 内的 `system/message`**（真实形状
   `turn/start → agent/inbox/spliced → step/start → system/message → user/message`），
   按 `seq - 1` 切会得到一个「turn/step 已开、却没有任何 user 消息」的悬空前缀，
   引擎只能补合成 closers，语义也不是「这条之前」。
   正确边界 = 该消息所在 turn 的 `turn/start` 的**前一个**事件：

   ```js
   forkBoundaryBefore(seq, turnStartSeq) {
     if (Number.isSafeInteger(turnStartSeq) && turnStartSeq > 0) return turnStartSeq - 1
     return Number.isSafeInteger(seq) && seq > 0 ? seq - 1 : -1   // 老服务端回退
   }
   ```

   `turnStartSeq` 由服务端在 `GET /messages?view=compact` 里给出（`src/index.js`
   `buildDerived`）。注意**真人 `user/message` 事件本身不带 `turn` 字段**——
   归属靠扫一遍事件、用「当前开着的 turn」判定；`system/message` /
   `assistant/message` 才自带 turn/step。没有 turn 信息时退回 `seq - 1`
   （边界可能落在 turn 内部，官方会补 closers，结果仍可加载）。
   返回 `-1` 表示不可分叉（首条消息没有「之前」）。
3. **原文回到新会话的输入框。** fork 成功后把该条用户消息原文写进
   `localStorage["dsh.conversation." + childId] = { draft: text }`，再
   `uiWorkspace.openSession(childId)`。直接写存储而不是 `inputActions.setDraft`，
   是因为 fork 出来的会话**还没挂载**，此刻 `inputActions` 仍绑在源会话上；宿主挂载
   新会话时会用 `readConversationDraft(sessionId)` 从同一键初始化编辑器
   （`dsh-client-ui-conversation:4539-4554`，`parseStoredDraft` 接受字符串形态的 draft）。
4. **编辑（笔）走独立编辑线。** 就地编辑框 → `POST /api/message-ops/edit` 写入独立编辑
   标记（`[消息编辑]` / `opsMarker:'message-ops/edit/v1'`）→ 官方
   `sessions.using(...).prompt(...,'queue')` 发出改后文本；不借用回退标记、主路径不经过
   composer（仅失败回退走草稿），原文仍保留在本地会话文件但界面不提供恢复。

## 安装细节（为什么必须用 dsh plugin，不要用 npm）

> **DSH 插件只能通过 `dsh plugin` 安装。不要用 `npm install` / `npm i` / `npm add` 装本插件。**
> 本包发布在 npm（`registry.npmjs.org`）**只是分发载体**，让 `dsh plugin add` 能取到包，
> 不构成 npm 安装的许可。

运行时只使用 Node 内建模块（`node:fs` / `node:zlib` / `node:path` / `node:url`；
zstd 压缩走 `zlib.zstdCompressSync`，需 **Node `^22.15.0 || >=23.8.0`**
（zstd 于 Node 22.15.0 / 23.8.0 引入，23.0–23.7 不可用；CI 覆盖 Node 22/24），Termux 与 Windows 通用）。
0.77.0 把 manager/delete 的源码并入本包，不再有额外的 npm 插件依赖。

```sh
# 正确：--profile 必须写在子命令 add 之前；推荐写确切版本
dsh plugin --profile web add @240xu/dsh-message-ops@0.80.36

# Windows / 本地目录：用绝对路径（dsh 会写成 link:；不要沿用 npm 留下的 file: 写法）
dsh plugin --profile web add C:/path/to/dsh-message-ops
```

`--profile` 的值按实际 profile 填（Web 端通常是 `web`，桌面端是 `desktop`）。写
`@latest` 不一定拿到你要的版本（作者可能把稳定线放在 latest），且 pnpm 会把版本存成 `^`；
**要精确版本就显式写 `@<版本>`**。全新安装后先刷新页面；DSH 0.3.0-rc.1 实测热加载，
若路由或设置页仍未出现再重启进程。从 ≤0.76 升级则直接重启一次，清掉旧的
manager/delete client graph。

```sh
# 卸载
dsh plugin --profile web remove @240xu/dsh-message-ops
```

`--profile` 的位置也有讲究：`dsh plugin add <包> --profile web` 会报
`required option '--profile <name>' not specified` ✗；正确写法是
`dsh plugin --profile web add <包>` ✓。

### 验收：三条命令都要是期望值

在 profile 目录（`~/.dsh/profiles/web`）里执行：

```sh
# ① bundles 必须包含本插件
node -e "console.log(require('./package.json').dsh.profile.bundles)"

# ② 宿主 peer 的重复副本计数：正确状态是 0（第三方硬依赖可能非零，见下方口径）
ls -d node_modules/@deepseek-ai/* 2>/dev/null | wc -l

# ③ 配置层必须出现本插件的 layer
dsh --profile web --dump-config | grep "^# =="
```

② 的口径是**没有宿主 peer 的重复副本**，不是「`@deepseek-ai/*` 目录必须绝对为 0」：
第三方插件若把 `cosmokit` / `schemastery` 这类声明成硬依赖，计数可能非零；关键判据是
**`cordis` 本体不能出现副本**——两份 `Context` 类才是「双实例」故障的根因：

```sh
ls -d node_modules/@deepseek-ai/cordis 2>/dev/null | wc -l   # 必须是 0
```

### 为什么不能用 npm 装

- **双 Cordis 实例**：npm 会自动安装 peer 依赖，往 profile 里塞进几十份 `@deepseek-ai/*`
  副本（实测 44 份；正确状态是不含宿主 peer 的重复副本，尤其 `cordis` 必须 0 份）；两份
  `cordis` 的 `Context` 不是同一个类，插件注册的能力落进另一套容器，宿主看不见——
  表现为「装了但功能不出现」。
- **静默丢失 pnpm patch**：npm 不读 `pnpm-workspace.yaml`，`patchedDependencies` 全部失效，
  而且不报错。
- **bundles 不追加**：DSH 只加载 `dsh.profile.bundles` 里的包；npm 只把依赖写进 `package.json`，
  插件层根本不会被加载。
- **没有兼容性预检 / 失败回滚**：`dsh plugin add` 在下载前检查 `engines.dsh`，失败回滚
  `package.json` + `pnpm-lock.yaml`；npm 两者都没有。

### 已经用 npm 装过？按这个顺序迁移

```sh
# 1) 确认被污染过：package-lock.json 存在 = 用过 npm（@deepseek-ai 副本数只作参考，见验收②）
cd ~/.dsh/profiles/web
ls package-lock.json && ls -d node_modules/@deepseek-ai/* 2>/dev/null | wc -l

# 2) 删掉 npm 产物（可再生产物，删了不心疼）
rm -rf node_modules package-lock.json

# 3) 检查 package.json 里 npm 写入的 file: 本地依赖；有就先删掉（pnpm 不认这种写法）

# 4) 用 pnpm 重装依赖
dsh plugin --profile web install

# 5) 已装过的包必须先 remove 再 add —— install 和重复 add 都不会把它加回 bundles
dsh plugin --profile web remove @240xu/dsh-message-ops
dsh plugin --profile web add @240xu/dsh-message-ops@0.80.36
```

**第 5 步不能省。** 实测 `dsh plugin install` 之后 bundles 仍是
`['@deepseek-ai/dsh-base']`；对已存在的依赖再 `add` 一次 bundles 也不变；
只有 `remove` → `add` 才会追加本插件。

> 开发时用 npm 跑测试（`npm test`、`npm run bench:*`）；**安装/升级插件必须用 `dsh plugin`**。
> 安装文档另有自动闸：`npm run verify:install`。

## 安全设计

- 回滚/删除不重写日志：通过一条承载 `surfaceOp: replace` 的 system 事件实现，
  约束由 DSH 引擎 `assertProvenance` 校验，违规如实上报（HTTP 409）。
- **破坏性操作的确认**：面板里回滚/仅删除需二次确认；面板底部的整会话删除需输入标题
  （`confirmTitle` 与 `/messages` 同源）；批量删除与清空回收站是「勾选 + 二次点击」。
  运行中的会话在打开删除确认时就被禁用。
  会话里**行内动作行**的回滚/铅笔按钮**单击即执行**（与 opencode 的手感一致）——
  误操作由「恢复贴条 / `/redo`」兜底，不是二次确认兜底。
- **服务端仍然校验 `confirmTitle`**（0.62.0 起）：
  客户端把会话标题原样回传，所以「对话框打开后会话被改名/替换」会 400 而不是删错版本。
- 运行中的会话一律拒绝（提示先停止）。
- 分支走官方 `sessions.fork`（要求先停止运行中的会话），插件不再写磁盘分支。
- 插件 GET 与宿主 `/api` 同条件校验 BrowserAuth cookie；有 `credentials` 服务但
  `client-connection/browser-session` 记录不可读时 401 fail-closed，无该服务的老宿主
  保留旧围栏。
- **反代 / 非回环入口（0.61.0 起不再拦截）**：围栏仍优先复用宿主判定
  （`connection.admit`）；当宿主没把该判定暴露给插件 fiber 时（0.2.3 服务隔离），
  **来源校验整体移除** —— 任何 Host / `Origin` 都不再 403，来源信任交还宿主
  （`--trusted-host` 与反代由部署方负责）。剩下的防线是宿主铸的 BrowserAuth cookie
  （HttpOnly + **SameSite=Strict** 签名 cookie）：跨站请求带不出它 → 写操作无法被 CSRF
  触发；无有效 cookie → 401。

  代价（如实说明）：**老宿主没有 `credentials` 服务**时没有 cookie 校验，此时任何能连到
  该端口的客户端都可读写 —— 这类部署请自行用反代鉴权/防火墙限制来源。

  `config.trustedHosts` 保留为兼容配置项（继续做形状校验），但**不再参与拦截**：

  ```yaml
  # <profile>/cordis.patch.yml（bundle 之后应用的补丁层）
  - id: dsh-message-ops
    config:
      trustedHosts: ['your.domain.example']   # 裸主机名；仅为部署自述，不决定 403
      # maxLogBytes: 134217728                # 可选：全量读盘上限（默认 64MB 压缩，1MB–1GB）
  ```

  配置形状 fail-loud：`trustedHosts` 必须是数组、元素非空、裸主机名；`maxLogBytes`
  必须是 1MB–1GB 的整数；未知键直接报错。
  历史判定矩阵见 [E19 报告](docs/verification/2026-11-29-0.47.1-e19-trusted-hosts.md)，
  移除原因见 [0.61.0 报告](docs/verification/2026-12-02-0.61.0-remove-origin-fence.md)。

- **超大会话：只读尾窗（0.52.0–0.54.0）**：会话日志压缩后超过 `config.maxLogBytes`
  （默认 64MB）时，**读**接口不再全量读盘，而是只解压尾部有界窗口（4→64MB，按 zstd
  帧边界对齐）：`/messages`、`/search`、`/text` 都返回最近内容并带 `partial*` 标记；
  **写**接口（revert/delete/restore）仍然 `413` —— 尾窗算不出窗口外的遮蔽区间，
  写出 marker 会是错的（例外：会话已被宿主加载，事件本体在内存，允许写）。
  实测一条 131MB（解压 1.0GB）的真实会话：全量读要 **26.8s / RSS 2.1GB**；
  尾窗冷读 **0.58s / +56MB**，命中缓存 **3–5ms / +0MB**，`/text` 命中 **1.9ms**。
  确实要完整处理这种会话，先把 `maxLogBytes` 放宽（或 /compact、导出后再用）。
- **回收站归档墓碑（0.80.7）**：回收站删除 / 级联预归档 / live pending-move 只把归档集
  当可见性墓碑。registry 具备 `requireState`/`setState` 时执行 **quiet archive**：按官方
  `archiveSession` 语义做 `workspace/session-activity` 活动检查、用宿主认识的 id 拼写写入
  `archivedSessionIds`、清 pin、串行经 `enqueueOperation` + `setState` 落盘，但**不派发**
  `workspace/session-archived`；因此 0.4 `WorktreeReclamation`（默认 `retainOnArchive=false`）
  不会在回收站删除/恢复时删除会话 worktree（目录与分支保留）。恢复走 `unarchiveSession`
  并按清单恢复 pin；用户主动归档（`/session-manager/api/archive`）仍走官方 `archiveSession`，
  保留官方清理语义。registry 缺原语时回退 `archiveSession`（0.3 老宿主兼容）。
- **资源与并发契约（0.80.6–0.80.7）**：解压帧上限
  `min(512MB, max(16MB, 压缩帧×64))`，仅当内容以 `{` 开头的 NDJSON 且未到 512MB 硬上限时允许二次解压，
  炸弹仍 409；尾窗帧链定位复用失败起点（尾部垃圾不再 O(n²)），超大会话只读尾窗只回最近内容并带
  `partial*`；跨进程写锁用独占 `<lock>.steal` 声明避免陈旧锁抢占双持，残留按死 pid/租约回收；
  chunked 超大请求体会先排空剩余流再返回 413（不 ECONNRESET），管理端畸形 URL/非对象 JSON 400。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET  | `/api/message-ops/messages?sessionId=<id>&since=` | 消息级列表（磁盘真相 + 可见性标注 + running 状态）。顶层：`ok/session/running/runningSource/total/visibleCount/shadowedCount/editShadowedCount/hostShadowedCount/markerCount/turnEndSeq/messages/derivedFrom/frames/logBytes`（`shadowedCount` 只计回退/删除标记遮蔽（own），`editShadowedCount` 计编辑替换，`hostShadowedCount` 计宿主压缩/系统重写；三者按 `messages` 全行统计，含 system 行；行上 `shadowed` 仍为任一 replace 遮蔽，`ownShadowed`/`editShadowed` 互斥且 edit 优先，宿主压缩由 `shadowed && !editShadowed && !ownShadowed` 推导），以及 0.66.0 起的 `stage`（待提交动作摘要，`null` = 没有）、`stageSupported`（服务端能力标记：客户端据此决定走「先 stage 再提交」还是直接写）；`logBytes` 用于客户端按日志大小放大写超时；行：`seq/type/role/id/marker/snippet/fullText/range/sourceKind/replayed/replayedFrom/restoresSeq/time/turn/syntheticTurn/step/turnStartSeq/visible/shadowed/editShadowed/ownShadowed`（marker 行另有 `restoreComplete/committed/superseded/pendingTurns`；0.80.0 编辑标记行 `marker:false`、`editMarker:true`）。`&view=compact`（**大小写不敏感**）只回 `seq/role/snippet/time/visible/shadowed/editShadowed/ownShadowed/turnStartSeq/id/marker/editMarker/range/restoreComplete/committed/superseded/replayed/replayedFrom`。**增量协议**（`&since=<cursor>` 可省略，省略 = 全量）：`cursor` = 该次派生看到的**日志最大事件 seq**（含 `turn/*` 等非消息事件，**不是**「最后一条消息的 seq」）。带 `since` 时只回 `seq > since` 的行并回新 `cursor`；`full:true` 表示 `messages` 是**全量**（首次请求 / 回滚·恢复·宿主重写·compaction 等**非追加变更** / 无法验证游标时出现，客户端必须整表替换而不是追加）；`cursor:null` 表示本次派生不可增量续传（超大会话的只读尾窗），客户端必须丢弃旧游标。非法 `since`（非整数 / 负数 / 超出安全整数）→ `400 invalid since`；会话不存在 → `404` |
| GET  | `/api/message-ops/search?sessionId=<id>&q=&role=&limit=` | 服务端检索（**超大会话**只在只读尾窗内检索，响应带 `partial/partialReason/partialWindowBytes/partialFromSeq`；窗口外的命中查不到，调用方必须据此判断「不是全库没有」）：匹配**消息行（含已回滚行，结果带 `shadowed:true`）**、marker 文案、`[tool] <name>` 摘要；**不含** tool/result 正文。`role` 限 `user/assistant/system/tool`；`limit` 默认 50、夹取 1–100；`total` 为过滤后命中总数，`truncated=true` 表示还有更多。返回 query 对齐片段（小写化改变长度的字符也保证片段含命中词），结果行带 `replayed/replayedFrom`（0.80.0 起还带 `editMarker/editShadowed`；0.80.1 起还带 `ownShadowed`） |
| GET  | `/api/message-ops/text?sessionId=<id>&seq=` | 单条消息全文（引用/铅笔按需取）。`seq` 必须是安全整数且 ≥1（`0` 是日志头哨兵 → 404），返回 `{ok,seq,text}`。**超大会话**（磁盘路径 + 超过 `maxLogBytes`）：`seq` 落在只读尾窗内 → `200` 且带 `partial:true/partialFromSeq`（`text` 与全量读取逐字节一致）；窗口外/窗口内非消息行 → `413` 并写明窗口起点（不是 404 —— 别让调用方以为消息不存在） |
| GET  | `/api/message-ops/session/trash` | 回收站列表（自动清理过期条目） |
| POST | `/api/message-ops/revert`  | `{sessionId, seq}` 回滚到该条（含） |
| POST | `/api/message-ops/edit`    | `{sessionId, seq}` 独立编辑：写入 `[消息编辑]` 编辑标记（`opsMarker:'message-ops/edit/v1'`）替换该条及其后可见消息；不进回退/恢复体系（`/restore` 对它 409），客户端随后用官方 prompt 发出改后文本 |
| POST | `/api/message-ops/delete`  | `{sessionId, seq}` 仅遮蔽该条 |
| POST | `/api/message-ops/restore` | `{sessionId, seq, upToSeq?}` 回滚恢复：`seq` 为某次 revert/delete **标记事件**的 seq（不是消息 seq）；`upToSeq` 指定只恢复到某一轮（贴条按轮恢复用它），省略=恢复该标记下所有待恢复轮；编辑标记（`[消息编辑]`）不可恢复（409） |
| POST | `/api/message-ops/stage` | `{sessionId, kind: revert\|delete\|restore, seq, upToSeq?}` 只写**待提交动作**元数据（`<DSH_HOME>/message-ops/stage/<id>.json`，不读日志、~1ms）；界面据此立即隐藏行。已有 stage 时覆盖 |
| GET | `/api/message-ops/stage/state` | `?sessionId=` 只读：当前待提交动作摘要（`kind/seq/upToSeq/createdAt/commitAt/expiresAt`），无则 `stage:null` |
| POST | `/api/message-ops/stage/commit` | `{sessionId}` 提交：真正写 marker/replay，返回与 `/revert`、`/delete`、`/restore` 同形（含 `shadowedSeqs`/`cursor`）；成功后清除 stage，失败保留以便重试（404 = 没有 stage） |
| POST | `/api/message-ops/stage/cancel` | `{sessionId}` 撤销（= opencode 的 `/redo`）：只删 stage 文件，日志零改动；返回 `{cancelled}`（无 stage 时 `false`） |
| GET | `/api/message-ops/prefs` | 只读：界面偏好（`trashLocation`: `settings`/`sidebar`/`floating`），默认 `settings` |
| POST | `/api/message-ops/prefs` | `{trashLocation}` 保存回收站入口显示位置（原子写偏好文件；非法值 400） |
| POST | `/api/message-ops/session/delete` | `{sessionId, confirmTitle, mode?}` 整会话删除：`mode:'trash'`（缺省）移入回收站（7 天保留）；`mode:'purge'` **永久删除**（不进回收站、当场彻底、live 会话也不需要重启宿主 —— 先 flush 再摘除内存 store，然后删目录/投影/工作区记账并重扫两轮）。**默认连带删除 `origin='subagent'` 的子代理后代**（深先，回收站条目带 `cascadeOf`；fork 独立会话不连带；子代理运行中 409 且不改动任何东西），响应带 `cascaded` 列表。`confirmTitle` 必须等于面板 `/messages` 给出的会话标题（仅 live、尚未落盘且无投影行时允许按 sessionId 确认，仍校验标题）；运行中 409；`mode` 非法 400；宿主不支持摘除时返回 `degraded:'detach-unavailable'` 并改为移入回收站；子代理已删后根失败/降级时错误或 warnings 会点名 `previously purged subagent session(s) were permanently removed before the failure: ...`。0.4 `reserveDeletion` 冲突时返回 409 `session-writer-held`（live 视图可能已摘除、文件未动，需重新打开会话） |
| POST | `/api/message-ops/session/restore` | `{trashId}` 从回收站恢复目录与投影/工作区元数据 |
| POST | `/api/message-ops/session/purge-all` | `{confirm: true, force?}` **一键清空回收站**：`confirm` 必须为 `true`（缺 → 400）；逐条部分成功，返回 `{total, purged[], deferred[], forced[], failed[]}`；`deferred` = 会话仍被宿主加载、重启后自动删；`force:true` 连这些也立即删；超过 500 条 → 413 |
| POST | `/api/message-ops/session/restore-batch` | `{trashIds: [...]}` **批量还原**：按 `cascadeOf` 把「根在前、后代在后」排序后逐条恢复，逐条部分成功（缺失/损坏条目只进 `failed`），上限 500 → 413 |
| POST | `/api/message-ops/session/delete-batch` | `{items: [{sessionId, expectedTitle}], cascade?}` **批量删除**：逐条串行、部分成功（单条失败不影响其它），返回 `{results[], summary}`；`summary` 按**请求项终态**计数：`total`、`deleted`（含经级联被删/延后的请求项）、`deferred`（`deleted` 子集）、`failed`（每请求项最多一次）、`skipped`、`degraded`（单列且不计 `deleted`，满足 `deleted + failed + skipped + degraded = total`），后代单列 `cascaded`/`descendantFailed`/`forks`/`rewinds`/`sides`；`cascade`（默认 true）连带 `origin='subagent'` 后代（深先），非 subagent 子会话不连带（`origin:'rewind'/'side'` 分别归 `rewinds`/`sides`，不再算 fork）；`kind:'note'` 行带 `rewinds`/`sides`，`kind:'warning'` 可含 `lineage-depth-truncated`（含谱系深度与 `MAX_SCAN_SESSIONS=5000` 扫描上限截断）/`subagent-already-gone`/`subagent-restored-after-root-failure`/`subagent-restore-failed`，结果行可带 `warnings`；根失败恢复的请求子代理不再计 `skipped`，按自身 `expectedTitle` 重新执行并计入 `deleted` 或 `failed`（其警告行保留）；`mode:'purge'` 时逐条永久删除（级联子会话同模式），根失败/降级会在错误/警告列出已永久删除子代理；上限 200 条 → 413 |
| POST | `/api/message-ops/session/purge` | `{trashId}` 永久删除（唯一 destructive 操作）；旧版 `state:'pending-move'` 清单（省略 `dirs`）按合法 `sessionId` 从 sessions 根定位，多目录歧义仍 409；损坏条目尽量恢复 sessionId 后清理宿主元数据并保留 warning；corrupt `pending-move` 条目 purge 返回 409 并保留条目/文件（说明文件未搬入回收站）；无载荷 corrupt 条目 purge 在 warnings 说明 sessions 文件保留；回收站 manifest 的 `<project>`/session 段须非空、非 `.`/`..`、无 NUL/控制字符、≤255 bytes，非法归 corrupt |
| POST | `/session-manager/api` | 合并的会话管理器端点（原 `dsh-session-manager`）：方法写在路径末尾 `/session-manager/api/<method>`，按 `API_METHODS` 白名单分发（非 POST → 405，未知方法 → 404），请求体为 JSON。方法：`list`（全部会话行）、`details`（单会话快照）、`archive`/`unarchive`（工作区归档集）、`delete`（共享删除实现）、`delete-file`（删除一个产出文件）、`open-folder`（在系统文件管理器打开记录目录）、`folder-path`（记录目录路径）、`session-file-path`（日志文件精确路径）、`agent-tools`（可选 agent 工具开关状态）、`set-agent-tool`（启用/禁用一个可选 agent 工具） |

### 0.11.5 · restore 进度落盘 + `turnAligned` 可观测

- **磁盘 restore 漏写 `restoredSourceSeqs`（数据正确性）**：`buildRestoreNoticeEvent`
  只写 `restoresSeq`，而 `restoreProgress` 靠 `restoredSourceSeqs` 累计已重放项。
  结果每次恢复都被判 `legacy`（`complete:true` 但 `restoredSeqs` 恒空）→ 进度不可见，
  且下一轮 `excludeSeqs` 为空 → **同一区间被反复重放**（实测 008f3759 两轮各 209 条）。
  磁盘路径改为把 `plan.replayable.map(i => i.seq)` 落进 notice；discard 时不写。
- `/revert` 与 `/restore` 响应新增 `turnAligned`：live 路径应为 `true`，
  disk/store-miss 路径没有内存 agent，`false` 属正常。便于运行时确认游标对齐是否生效。

### 0.11.4 · turn 游标对齐真正生效（会话损坏 P0 续）

- **`alignLiveTurnCursor` 此前从未执行**：插件 `export const inject = []`
  （tools 是可选增强，故意不声明硬依赖），因此 `ctx.agents` **属性恒为 undefined**，
  旧实现只读属性 → 恒返回 false。合成 turn 占用编号后宿主 idle agent 的
  `phase.lastTurn` 不推进，下一条真实消息复用同一 turn 号，日志落成
  `turn/start does not open the expected turn`，整份会话不可加载。
  改为属性优先、`ctx.get("agents")` 兜底（与 `resolveSession` 同取法）。
- 回归测试：`ctx.agents` 缺失必须走 `ctx.get`；游标已领先时不得回退。

### 0.11.3 · 区间编码、回填落盘与会话损坏修复

- **`sourceEventSeqs` 区间语义修正（数据正确性）**：宿主用 `encodeSeqRanges` 把连续
  ≥3 个 seq 无损压缩成 `[start, end]` 闭区间，读盘时 `decodeSeqRanges` 再展开。
  0.11.2 的 `flat(Infinity)` 会把 `[[3, 6]]` 变成 `3, 6`，丢掉 4、5，写出的 marker
  被引擎判 `missing 4, 5`。改为 `expandSourceSeqs()` 按闭区间展开并保持首次出现顺序。
- **`postamble` 幂等（会话损坏 P0）**：旧实现成功路径与 catch 各写一次
  `noticeWindowPostamble`；postamble/flush 自身抛错时 catch 再写一遍，落成
  `step/end,turn/end,step/end,turn/end`，宿主读盘直接判
  `step/end does not match an open turn and step`，整份会话变 corrupt。
  改为 `closeWindow()` 单点 + `closed` 标志。
- **composer 回填落盘（「回滚成功但输入框是空的」）**：宿主 `inputActions.setDraft()`
  只改编辑器、不写 `localStorage`；紧随其后的 `openSession()` 会用
  `readConversationDraft()` 从旧草稿重读并覆盖。回填后补 `persistDraft()`。
  对话框入口同理。
- **`lastRevertable` 排除 `shadowed`**：只判 `visible` 时，回滚刚落盘、索引未刷新的
  窗口里会再次选中同一 seq → 409 `surface replace: start seq N not found in surface`。
  `/undo` 成功后同时就地标记 `seq >= target` 行为 shadowed。

### 0.11.2 · 合成 turn 竞态与历史日志兼容修复

- 修复回滚在 live 会话中可能产生**重复 turn**：`opsCommit` / `opsRestore` 在取得
  live session 后改用 `session.log` 重算 turn 窗口，不再信任可能已过期的磁盘快照。
- 合成 turn 成功闭合后对齐宿主 idle agent 的 `lastTurn`，防止下一条真实消息复用同一 turn。
- `planNoticeWindow` 遇到「turn 已开但 step 未开」直接 409，不再嵌套非法合成 turn。
- `applySurfaceReplace` / `buildMarkerEvent` 对 `sourceEventSeqs` 去重和整数校验（0.11.3 起改为正确展开区间），
  区间成员不再丢失。
- 旧日志中的区间式 `sourceEventSeqs`（`[[start,end]]`）在 0.11.3 已确认是宿主合法编码，
  无需维护脚本；tool/result replacement 非 content 字段仍需按需修复。
- 契约测试在无本地 `sessionfix` 夹具时自动跳过，不再硬依赖个人绝对路径。

### 0.11.0 · 方向 A 面板 + 会话回收站

- `src/client.js` 新增右侧功能主义抽屉 `OpsPanel`（560px，≤760px 全屏）：
  消息/回收站双 tab、200ms 防抖搜索、角色过滤、含已回滚开关、46px 固定行高
  虚拟列表、`/text` 详情、回滚/仅删除/分支、整会话删除（**当时**是输入标题确认；0.67.0 起改为勾选）。
  旧 `OpsDialog` 保留为 `window.__MOPS_LEGACY_DIALOG === true` 回退。
- `GET /messages?view=compact` 为面板默认载荷；`GET /search` 提供 500 字符
  上限的服务端全文检索（LRU 8 corpus 缓存，按 logPath mtime+size 失效）。
- `src/session-trash.js`：删除 = 目录 `rename` + 投影行/工作区/归档/置顶元数据
  快照写 `manifest.json`；恢复拒绝覆盖已存在目录（409）；purge 才真正删除。
  恢复校验 `manifest.sessionId` 与 `rel`（必须是 sessions 根下两层、且与 id 匹配），
  delete 回滚失败时保留回收站唯一副本，不再无条件删除。
- 无标题会话取标题只解压首个 zstd header frame（`readSessionHeader`），损坏的正文
  不会阻塞列表；marker 恢复进度改为单次索引扫描。

## 0.2.4 UI GAP（ux-scout dsh-ui-spec G-M1）

- **S6 违规修复**：回滚/删除成功后不再 900ms 裸 `location.reload()`——改为
  devkit 标准 toast（`window.__dshDevkit.toast` 探测，无 devkit 时降级为对话框
  内完成文案）+ done 态新增「刷新页面」按钮由用户手动刷新；与 branch 路径
  （refreshList 不刷新页面）行为拉齐。

## 0.2.3 格式兼容（compat-audit + 用户实测紧急修复）

- **P0 旧单帧 `session.jsonl.zstd` 读取必崩**：`readSessionFile` 旧实现把帧 0
  整段 `JSON.parse`——旧单帧格式整个文件是一帧、解压出多行 NDJSON，直接抛异常，
  与「旧格式兼容」声明矛盾。现改为**逐行扫描统一路径**：全部帧解压后按行扫描，
  首个 `type:"session"` 行作 header、其余行作事件，v3 多帧 / v4 多帧 / 旧单帧
  三种格式一条代码路径（撕裂行仍按完整前缀语义跳过）。
- **P0 v4 会话格式（用户实测 3080 服务暴露）**：DSH 已升级 v4 持久化
  （`session.v4.jsonl.zstd`，结构同 v3，仅文件名与 `version` 数字不同）。
  `findSessionDirs` 探测序列改为 **v4 → v3 → 旧单帧**（此前只找 v3，最新会话
  全部 "session log not found"）；`readSessionFile` 不做 version 硬校验；
  `applyBranch` 分支写回沿用读到的原格式版本（`session.v<version>.jsonl.zstd`），
  不再写死 v3。
- **dedup**：`listMessages` 内联文本提取收敛到 `session-file.messageText`
  单点（ops-core 转出保持导入面兼容），消除双实现漂移面。
- 回归：40 项测试全绿，含旧单帧/ v4 fixture 往返、listMessages、
  findSessionDirs 三格式发现与 v4 分支写回；真实 v4 会话日志已实测通过。

## 0.2.2 前端收尾（评审 M1/M2）

- **M2 观察范围收窄**：侧栏行菜单注入的 `MutationObserver` 仍观察
  `document.body`（菜单由宿主 React 动态渲染，安装期无稳定锚点），但回调改为
  精确过滤——只有新增节点本身是（或包含）`[role=menu]` 时才调度探测；聊天流
  渲染、流式 chunk 等海量 mutation 零探测成本；同帧多次命中合并为一次探测。
- **M1 分批渲染**：消息列表先渲 50 条，顶部「显示更多（剩余 N 条）」按钮每次
  渐进展开 50 条（上限仍为最近 200 条），避免 200 行单选列表一次性进 DOM；
  打开新会话时分页重置。

## 0.2.1 评审修复（架构评审 arch-review）

- **P0 信任围栏**：全部 6 条 `/api/message-ops/*` 路由接入三层信任判定
  （回环 Host 挡 DNS rebinding + `sec-fetch-site: cross-site` 拒绝 + Origin
  同源校验），非回环/跨站请求一律 403。写操作（revert/delete/branch/restore）
  另要求 `Content-Type: application/json`（text/plain 绕预检的洞 → 415）。
  **（0.61.0 移除）** 该三道来源闸已整体下线：它们把经 `--trusted-host` 的正常部署
  整站 403，而来源信任本就是宿主的职责；跨站写改由宿主 SameSite=Strict 签名 cookie 挡。
  **为何不引入一次性 CSRF token**：浏览器对所有 POST（含 text/plain）都附带
  Origin 头，Origin 同源校验已覆盖跨站 POST；自定义头天然触发预检、与 Origin
  校验等价——token 只增加握手复杂度而不增加安全性，围栏已足够（论证见
  `src/ops-core.js` 的 `isJsonContentType` 注释）。
- **P1 写端 replace 拼写前向兼容**：`applySurfaceReplace` 写入时先按当前
  运行时 `{startSeq,endSeq}` 形状写；若引擎报 `invalid replace surfaceOp`
  （validateNext 在事件入 log 前抛出，无半写风险）自动降级 `{start,end}`
  重试并记住拼写。当前与未来 dsh cohort 都不炸；读端双拼写兼容已统一收敛到
  `session-file.readReplaceOp` 单点（computeShadowed / planRestore 共用）。
- **P1 大日志让出**：新增 `readSessionFileAsync`，逐帧解压每 8 帧
  `setImmediate` 让出事件循环；messages/export/restore 路由改走该路径。
  帧数超过 500 阈值的 export 在 Markdown 末尾追加耗时提示（partial 语义，
  内容完整无截断）。
- **P2**：`readJsonBody` 加 1MB 上限（超限 413）；`findSessionDirs` 多
  project slug 命中同一 id 时显式报 409 歧义而非静默取第一个；branch 产物
  不进会话注册表——需刷新会话列表后才可见（此为宿主扫描行为，见 branch 命令
  返回后请刷新列表）。

## 0.2.0 新增

### Agent 工具 `message_ops`（默认**不注册**）

> **0.62.0 起默认关闭**：工具只在显式配置后注册 ——
> `config.exposeAgentTool: true`（cordis.yml 的插件条目下）。默认关闭时插件照常
> 注册全部 HTTP 路由与面板，日志里会有一行
> `[message-ops] agent tool disabled (config.exposeAgentTool=false)`。
> 关闭是默认值，不是能力回退：工具实现与六种 action 一字未改，打开后行为同 0.61.0。

打开方式：

```yaml
# profile 的 cordis.patch.yml（或插件条目所在文件）
- id: dsh-message-ops
  config:
    exposeAgentTool: true
```

模型侧可调用六种操作：

| action | 语义 | 对应 HTTP 实现 |
| --- | --- | --- |
| `list` | 列出仍在上下文里的消息（已回滚行**不返回**；摘要约 160 字） | `GET /messages` |
| `search` | 会话内检索（`query`，可选 `limit`），命中带 `seq/role/snippet` | `GET /search` |
| `text` | 读某条消息**完整原文**（`seq`） | `GET /text` |
| `revert` | 回滚到该条（含）：surface replace 遮蔽其后内容 | `POST /revert` |
| `delete` | 仅遮蔽该条 | `POST /delete` |
| `restore` | 恢复某次回滚（`seq` = **标记事件**的 seq，不是消息 seq；可选 `upToSeq` 按轮） | `POST /restore` |

> 工具**不提供 `edit` action**：独立编辑线需要客户端在写入编辑标记后调用官方
> `sessions.using(...).prompt(...,'queue')` 发出改后文本；工具只写标记不发消息会留下
> 「旧消息被替换但没有新消息」的半成品语义，因此编辑仅由 UI/HTTP 入口发起。

参数：`sessionId`（必填）、`seq`、`query`、`limit`、`upToSeq`。工具与 HTTP 路由共用同一套
核心逻辑（`src/ops-core.js`、`opsList/opsSearch/opsText/opsCommit/opsRestore`），行为与错误
语义一致；失败以文本形式返回（**带状态码**，如 `revert failed (409): …`），不中断回合。
超大会话：只读动作走只读尾窗（响应里会被如实告知 `partial`），写动作按闸返回 413。

授予与安全边界（0.55.0 澄清）：工具的每次调用都要求**调用者 workspace cwd == 目标会话
header.cwd**（跨 workspace 403）；HTTP 面不做这层 cwd 校验 —— 它以宿主自身的 browser
admission（Host/Origin/BrowserAuth）为唯一边界，因此页面能打开的目标就是 HTTP 能操作的目标。

工具注册由 `config.exposeAgentTool` 闸住（默认 false，见上）；打开后注册仍是**容错**的：
本插件 `inject` 保持为空（tools 是可选增强而非硬依赖，
cordis 的 inject 是硬依赖声明，缺服务会让整个插件永不加载）。apply 时探测
`ctx.get('tools')`，有则注册；没有则通过 `ctx.inject(['tools'], …)` 等它出现；
`@deepseek-ai/dsh-tools` 包不可解析时静默跳过工具，HTTP 面完全不受影响。
因此 `@deepseek-ai/dsh-tools` 以 peerDependencies 形式声明（`^0.1.0-rc.6`）。

### 导出 Markdown

`GET /api/message-ops/export?sessionId=<id>&seq=<可选上界（含）>`，`Content-Disposition`
附件下载。user/assistant/system 消息按角色小节展开（`## [seq N] role`），工具调用折叠为
单行引用（含 80 字符参数摘要）；带 `parentSession` 的分支会话在头部标注来源。

### 回滚恢复（restore，重放语义）

`POST /api/message-ops/restore` 传 `{sessionId, seq}`，seq 指向一次 revert/delete 落定的
标记事件（`surfaceOp: replace`、携带 `sourceEventSeqs`）。

**引擎能力查证结论**（见 `src/ops-core.js` 头部注释）：安装的运行时
`@deepseek-ai/dsh-session` 的 SurfaceOp 只有 `append` 与 `replace` 两个变体，
**不存在「解除遮蔽」操作**——surface replace 是 append-only 的永久遮蔽。因此恢复实现为
**重放（replay）而非解除遮蔽**：把被遮蔽区间的 user/assistant 消息文本重新 append 为新
事件，文本加 `[恢复]` 前缀，并先 append 一条 system 说明；tool/call 等不可安全重放的事件
跳过并在结果中计数。原遮蔽区间保持不可见（磁盘日志原样保留）。

**语义差异须知**：恢复出来的消息 seq 是新的、时间戳是新的、措辞带 `[恢复]` 标记，且不是
「回到当时」——后续上下文（中间隔着的其他对话）不会被抹掉。若想「干净地回到某点」，
请用 branch 从该 seq 分叉。

**兼容性备注**：运行时引擎当前 replace 形状为 `{op:'replace', startSeq, endSeq}`；
dsh-src 仓库较新副本已改名为 `start`/`end`。本插件写入用 `startSeq/endSeq`（对齐安装的
运行时），restore 读取端两种拼写都兼容，前向迁移无需改动。

### 开发

```sh
npm test            # 全量测试（node --test，Node 26 起目录参数已弃用，改用 glob）
node --check src/*.js
```

开发时用 npm 跑测试与基准（`npm test` / `npm run bench:*`）；**安装插件必须用 `dsh plugin`**
（见「安装」一节），npm 只用于仓库开发，不是插件安装方式。

格式兼容性已对真实会话日志验证（多帧 v3 格式；旧单帧 `session.jsonl.zstd` 读取走同一帧扫描路径）。

## License

MIT

## 0.3.0 · 用户 UI 回撤体系（官方槽集成）

针对 dsh 0.2.0-rc.2 的用户级操作面（agent 工具保留，但 UI 为主推入口）：

- **每条 AI 消息旁的原生回撤按钮**：注入官方 `conversation.chat.assistant-actions`
  槽（0.2.0 正式扩展点，条目收持久化 messageId）——「回滚到此 / 删除此条 /
  从此分支」直接出现在消息操作行，与官方点赞/点踩并列；0.1.x 无此槽自动 no-op。
  messageId→seq 反查经 `/api/message-ops/messages`（每会话索引缓存）。
- **分支双路径**：0.2.0+ 优先官方 `sessions.fork({sessionId, atSeq, increaseTitle})`
  （子会话自动进宿主列表，成功后可一键 `uiWorkspace.openSession` 打开）；
  官方 fork 失败或 0.1.x 回退磁盘级 applyBranch（原路径保留）。
- **恢复（restore）补完**：选中 revert/delete 落定的 replace 标记行时，对话框
  提供「恢复」操作（重放语义：新 seq + `[恢复]` 前缀，不可重放事件计数跳过），
  确认弹窗内联语义说明（评审缺口销账）。
- 官方已有但易混淆的：0.2.0 原生分支按钮（仅限已完成轮次最后一条消息）与
  本插件的「任意位置分支/回滚」互补不冲突。

### 0.3.1 · 槽按钮重构（opencode 式一键 + 去重）

- **一键立即执行**：回滚/删除点击即生效（无对话框），devkit toast 反馈；宿主
  0.2.0 chat store 原生响应 surface replace——遮蔽即时呈现，无需刷新页面。
- **与官方去重**：槽内移除分支按钮——官方 0.2.0 已在消息操作行自带分支
  （限已完成轮次最后一条）；任意位置分支保留在对话框（官方没有的能力）。
- **原生观感**：按钮改用官方 primitives 图标（IconClockOutline/IconTrashOutline，
  require 失败回退内联 SVG）；S3 命中区 ≥44px；S11 双提交防护（busy 互斥）。

### 0.3.2 · 图标规范化

- 槽按钮去掉文字 emoji——0.2.0+ 直接用官方 primitives 图标（与原生操作行 1:1 同款）；
  回退路径的 SVG 也改为官方 IconClockOutline/IconTrashOutline 的精确 path 数据
  （1px stroke，与 Regular 变体一致），不再手绘。
- 字典文案去 emoji（label 仅用于 tooltip/aria，不参与渲染）。

### 0.4.0 · opencode 式回撤深化（composer 回填 + 回撤 dock）

- **Composer 回填**：回滚**用户消息**后，原文经官方 `InputActions.setDraft`
  自动回填输入框——「编辑重发」零按钮（opencode 招牌交互）。
- **结构化回撤 dock**：注入官方 `conversation.input.dock` 槽（composer 卡片上方
  全宽条目）——「已回撤 N 条（可恢复）」折叠面板，展开列出每个回撤/删除标记，
  逐条「恢复」（restoring 中间态禁用，S11）；无标记时 dock 不渲染。
- 数据链：messages 端点为 user 消息新增 `fullText` 字段（回填原文）。
- 0.1.x 宿主两个槽均不存在，inject 自动 no-op。

### 0.4.1 · dock 修复：统计口径 + 原生观感

- **统计修复**：旧版把历史累积的被遮蔽消息全算进「已回撤 N 条」（多次恢复重放后
  虚高到数百）。现在 dock 只列**手工回撤/删除标记**（排除 compaction checkpoint），
  每条标记显示其 range 内**当前不可见**的消息数；头部为标记计数。
- **原生观感**：样式改为官方 GoalDock/TodoDock 同款——36px 高毛玻璃条
  （`--dsw-specific-menu` + `--dsw-elevation-panel` + `--dsw-radius-md`）、
  composer 卡片对齐宽度（`--dsh-composer-dock-inset` 系列）、13px/500 label、
  28px 圆形切换钮——与目标/计划 dock 视觉完全一致。

### 0.4.2 · dock 像素级对齐 opencode + 回撤生命周期修正

- **回撤生命周期**（对齐 opencode clear 语义）：restore 的 notice 事件现携带
  `restoresSeq` 引用被恢复的标记——dock 只显示**活跃**标记，已恢复项自动消失
  （此前恢复过的标记永远挂在列表里，计数随之虚高）。
- **像素级对齐 opencode SessionRevertDock**（读其 dev 分支源码逐项落地）：
  42px 头部（reset 图标 + 13px/500 label + 折叠时第一条预览文本 + 180° 旋转
  chevron）、rounded-xl + 0.5px 边框 + bg-layer-01 容器、24px 行高 + neutral
  小按钮（非文字链）、items 变化自动折叠、Enter/Space 键盘切换、18px
  sacrificial 空间。

### 0.4.3 · dock 崩溃修复（Hooks 规则违规）

- 0.4.1 的自动折叠 useEffect 位于「无标记早退」之后——标记从 0 变非 0 时多出
  第 4 个 hook，React 抛出 hooks 顺序错误并卸载整个槽（dock 永远不可见，
  Playwright 抓到 React #310）。已把该 effect 移到早退之前（无条件 hook）。

## 0.5.0 · 「按钮没有用」根因修复 + 消息引用

- **根因**：宿主 live 投影只处理 compaction 类 surface replace——插件标记落盘后
  打开的会话视图不会收起，所以回撤/删除按钮点了「没反应」（0.3.x 引入的回归）。
- **修复**：回撤成功后经官方 `uiWorkspace.openSession(sessionId)` 重建会话视图，
  遮蔽立即呈现（无需刷新页面）；dock 的恢复同样触发视图重建。
- **消息引用（新）**：AI 消息操作行新增「引用到输入框」——经官方
  `InputActions.captureInsertion + insertText` 把消息全文以 markdown 引用块
  （`> ` 前缀）插入输入框，零 DOM hack。
- 槽按钮收敛为两个：**⏱ 回撤到此** 与 **❝ 引用**；删除/分支保留在对话框
  （官方分支按钮已覆盖最后一条消息场景）。

### 0.5.1 · 修复 0.5.0 客户端激活失败

- 0.4.2 的 dock 重写误删了 `INPUT_DOCK_SLOT/ID` 常量声明——apply() 引用未定义
  标识符导致**整个客户端激活失败**（页面横幅 Failed to load plugins）。
  已恢复常量；新增 vm 冒烟自测路径（见 .e2e/）。

## 0.5.2 · Bug 猎场第一轮修复（P0×1 + P1×3 + P2×6）

- **[P0] activeMarkers 被 0.5.0 误删**（与 INPUT_DOCK 同一 commit，0.5.1 只找回常量）：
  dock 100% 静默失效（ReferenceError 被 .catch 吞掉）。已恢复函数 + vm 冒烟守卫。
- **[P1] 工具层未 await async ops**（0.2.1 改 async 后漏同步化）：list/restore 必抛
  TypeError、export 渲出空 text。switch 全部 await + 回归测试（异步桩）。
- **[P1] 引用空块**：assistant 消息 fullText 恒 null，回退 `''` 通过 null 检查 →
  插入空 `> ` 块并报成功。改为按 seq 走新端点 `GET /text` 取单条全文，空串按不可用处理。
- **[P1] 侧栏菜单卡死**：dispatch 缺 sessionId → 对话框永久「正在读取…」。
  从 data-row-key 提取 sessionId 一并派发。
- **[P2] seq 索引缓存投毒**：失败必须 `delete`，否则该会话按钮/dock 到刷新前全失效。
- **[P2] 索引口径**：同 id 取最早 seq（对齐服务端 buildSeqIndex，不再内联取最大）。
- **[P2] branch 工具渲染**：读 keptEvents/parentSession（原读不存在的 kept/parentId）。
- **[P2] dock 标题口径**：改报标记 range 内被遮蔽消息数（原报标记数，严重低报）。
- **[P2] busy 卡死**：runRevert/restoreRow/对话框 run 全部 `Promise.resolve()` 包裹——
  同步抛出也落进 finally；restoreRow 补 finally 双保险。
- **[P2] dock 陈旧**：新增 `dsh-message-ops:changed` 广播，回滚/恢复成功后 dock 自动重拉。
- **[P3] 删 en 独有死键 dock.shadowedN；GET 端点补 405 方法校验。**

### 0.5.3 · 「打开即 Running」误报修复（实机 P0 级）

- isRunning 原查 agents 注册表——会话**在视图中打开**即有条目 → 打开即报
  running → 回撤/删除/分支全部 409 锁死（「按钮没有用」的又一层根因，Playwright
  闭环 e2e 实机抓到：curl 未打开时 false、UI 打开后恒 true）。
- 改读 `sessions.list.getSnapshot().byId[].running`（host-asserted，与官方侧栏
  spinner、官方分支按钮 disabled 同源）；老宿主回退 agents 注册表。

### 0.5.4 · 「点回撤打死整个 dsh」P0 修复（包装实测 exit=1 定位）

- **根因**：dsh 0.2.0 收紧 v4 行准入（`assertV4SystemMessageFields`）——每个
  `system/message` 的 `data` 必须带**正整数 `turn`/`step`**。回滚/删除/恢复的通知
  事件没带 → 持久层 `encodeEventBatch` 抛出的 SessionFormatError **没有任何层捕获
  → 整个 dsh 进程退出**（浏览器端表现为「Failed to fetch」，一切 revert 都静默失败；
  此前多次「实例无故死亡」全部是它）。
- **修复**：新增 `deriveTurnStep(events)`（尾部回溯最近正坐标，兜底 1/1）；
  revert/delete 通知与 restore 通知全部附带坐标；`opsCommit` 改 async 读日志派生，
  HTTP/tool 调用点已 await。回归测试断言三处 append 的 data.turn/step 均为正整数。
- 教训：宿主持久层对未知字段的编码失败会杀进程（记录于 hub——上游应给
  encodeEventBatch 加错误边界），插件侧必须严格遵守 v4 行结构。

### 0.5.5 · v4 准入第 3 关：`message.id` 非空字符串

- 0.5.4 补 turn/step 后实机复测仍崩：`assertV4SystemMessageFields` 继续要求
  `message.id` 为非空 string（`string(x, name, nonempty=true)`）。两处 notice
  append 的 message.id 现用 `randomUUID()`；回归测试断言三段（turn/step/id）。
- 行准入全貌（本轮实测三连击）：① `data.turn/step` 正整数 → ② `message.id`
  非空字符串 → ③ role=system + content 数组 + block 文本串。

### 0.5.6 · dock 死按钮修复：空可重放区间改优雅停用

- 实机闭环：dock 上标记若遮蔽区间只含 tool/system 事件（或遮蔽了另一个标记），
  恢复请求恒 409「no replayable user/assistant messages」——按钮永久死、dock
  计数永远清不掉（Playwright 8 连 409 复现）。
- 改为：planRestore 对空可重放返回空计划；applyRestore 追加**停用 notice**
  （含 restoresSeq → dock 移除该行）+ 如实文案「区间无可重放内容」。
  非标记/越界/非法 seq 仍按原语义 404/409/400。

### 0.5.7 · 第四层根因：store-miss 会话的磁盘追加路径

- **实机链**：lazy-view 让会话只在磁盘渲染、不进对象层（视图开着 dock 已渲染，
  但 `sessions.get(id)` 双变体 miss、`list()` 里只有别的会话）→ 变更操作 404。
  官方服务端**没有** retain/using 面（那是浏览器侧 ClientSessions 的）。
- **修复**：store-miss 时改为**直接向日志追加 zstd 帧**（等价持久层
  `appendLines`：encode → open('a') → write+sync+按 size 回滚），事件字段逐项
  镜像引擎金标准（根键序 `type/seq/time/data/sourceEventSeqs/surfaceOp`；
  restore notice `restoresSeq` + `surfaceOp:"append"`；重放无 id）。
  磁盘会话的视图/搜索/dock 全部按帧重读 → 追加即可见；成功后客户端
  openSession 强制重建视图（磁盘追加无 live 投影事件）。
- live 会话（对象层在册）仍走引擎路径；两条路径共用 turn/step/id 派生与
  空区间停用语义。新回归测试断言可见节点/计划语义/字段镜像（44/44）。

## 0.6.0 · opencode 对齐：回滚长在「我的消息」上 + 贴条化恢复 UI

用户定调「回滚信息怎么可能回滚的是 AI 的信息」——此前唯一一键入口挂在官方
`conversation.chat.assistant-actions` 槽（只渲染在助手消息上），方向整个反了。
Playwright 实测 opencode web（127.0.0.1:4096）后四项改造：

1. **用户消息 hover 注入「回滚」按钮**（核心）：官方无用户消息动作槽 →
   受控 DOM 注入，靶点用官方 `[data-chat-flow-kind="user"]` 属性。点击即回滚
   「这条及其之后」（范围语义与 opencode 实测一致，未动）。**防错锁**：DOM 块 ↔
   API 可见 user 行按序配对 + 文本归一化前缀互验，点击时复验一次，对不上拒绝
   执行（宁可不回滚，不回滚错消息）。
2. **恢复条贴合输入框**（opencode 实测规格：条→输入框 1px、同宽同列、折叠 42px）：
   `.mopsRd` 锁 `max-width:var(--dsh-composer-card-max-width)`（与 `uV2eYG_card`
   同源变量）+ `margin-inline:auto` + `margin-bottom:-5px` 把宿主 composerStack 的
   6px gap 压成 **1px**；实测 bar rect [468,751,776,42]、card top 794/前轮 772 →
   **gap=1、dx=-1、dw=2**；展开时列表向上涨（底边钉住，1px 不丢）。删 18px
   spacer hack。EN 文案改 `{n} rolled back messages`（opencode 语序）。
3. **对话框删「恢复」模式**：恢复唯一入口 = 贴条逐行按钮；对话框只留
   回滚/删除/分支（实测 modeCount=3、无恢复项）。顺手防呆：pick 列表排除
   `role=system`（引擎 node0 守卫本就 500 拒绝——不该给用户一个必然失败的选项）。
4. **恢复去 `[恢复]` 前缀**：重放干净文本（opencode 实测恢复无任何标记）；
   机制说明保留在 system notice。引擎 append-only 无法真正反遮蔽，重放语义不变。
- 附带修复：注入器成功/失败回调误用组件级 `t()`（模块作用域未定义 → ReferenceError
  吃掉刷新链：回滚 200 而贴条不出现）→ 改模块级 `__t`。
- 验证：单测 44/44；Playwright 全环（发消息 → hover 回滚 200 → 贴条 gap=1 →
  展开 → 恢复 → 条清空 + 消息回 + 无前缀）两条路径（注入器 / 对话框）各一遍。
- 已知观察：宿主 `dsh-client-ui-open-in-app` 的 event feed 订阅在**无 id 重放事件**
  （引擎原生 compaction 重放同形）上抛 `operation.kind` 读取错误——客户端已捕获、
  功能无损，属宿主脆读，不在本插件范围。

## 0.7.0 · 用户消息回滚按钮回归「官方动作行」（修布局乱/点不了）

用户实测反馈（0.6.0 的三处真问题，全部根因修复，非症状掩盖）：

1. **按钮压在消息文字上** → 0.6.0 用 `position:absolute; top/right` 覆盖气泡。
   官方用户消息的动作行是 `.xzv4MW_actions`（height28、消息下方 16px、
   `hWmORq_actions{margin-top:16px;margin-left:-6px}`，内含 Copy 按钮）。
   0.7.0 把按钮 **append 进该行**，与 Copy 同级同层（实测 `parentCls=xzv4MW_actions`、
   与 Copy 中心 y 差 ≤6px、与气泡矩形不相交）。
2. **触屏点不了** → 0.6.0 用 `opacity:0 + :hover` 显形。改由宿主动作行自身
   `[data-actions-reveal]` 统一控制（按钮作为其子元素天然继承），并加
   `@media (hover:none)` 兜底常显。
3. **点了没反应 / 有时没按钮** → 两个根因：
   - 锚点不稳：改为从 `.xzv4MW_actions` 反查最近消息容器（回退
     `[data-chat-flow-kind="user"]`），并用 MutationObserver + 滚动扫描覆盖
     虚拟列表动态追加（DOM 里没渲染的块本就无从注入）。
   - **宿主把 `<system-reminder>` / runtime context 也记为 role=user**，
     按序配对被这些"假用户消息"带偏（配对错位 / seq 打不上）。已过滤。
   - 打标是异步的：点击时先 `await` 完成配对再执行（早先点在未打标按钮上静默失败）。
- 沿用并保持：防错锁（文本互验、对不上拒绝执行）、范围语义（含目标到末尾）、
  贴条 gap=1、恢复干净无前缀、运行中 409 守卫（实测点运行中的会话返回
  409 "session is running; stop it first"，符合设计）。
- 验证：单测 44/44；Playwright 失败用例先红后绿（`inOfficialRow && sameRowAsCopy
  && !overlapsBubble` 全真 + `POST /revert 200` + 贴条出现）；对话框路径全环
  （回滚→贴条→展开→恢复→条清空+无前缀）复跑通过。

## 0.8.0 · 按轮步进恢复（对齐 opencode 展开行语义）

opencode 实测：展开行 = 每条被遮蔽消息一行，点行**只恢复该消息及其同轮回复**，
后续保持遮蔽。0.8.0 把"按标记整段恢复"升级为"按轮步进"：

- **服务端**：
  - `planRestore(events, seq, upToSeq?, excludeSeqs?)`：`upToSeq` 截断重放区间；
    `excludeSeqs` 排除已重放源 seq（**B1 修复**：此前每轮从区间头重放 →
    消息副本成倍刷屏，实测 seq8 被重放 5 次）。
  - 恢复 notice 新增 `restoredSourceSeqs`（本次重放的源 seq 列表）——
    引擎准入**不拒绝** data 未知字段（研究册 01 §8），且实测磁盘原样持久化。
  - `restoreProgress()`：标记的恢复进度（restored/pending/complete/legacy）；
    `pendingRestoreTurns()`：未重放轮切分（一个 user 及其后继 assistant 为一轮）。
  - `GET /messages` 为每个标记附 `restoreComplete` + `pendingTurns`
    （含 preview，一次建 seq→text 索引，避免每标记全量扫）。
  - `POST /restore` 接受可选 `upToSeq`（live 与磁盘两路径一致）。
- **客户端**：
  - 贴条行 = 待恢复轮（`#markerSeq · 首条预览 (+N)`），点击只回该轮；
  - 标记活跃判定收敛到服务端权威 `restoreComplete`（删除客户端 restoresSeq
    集合旧判——按轮下部分恢复的标记也带 restoresSeq，旧逻辑会误杀，
    实测：第一轮恢复后整条消失）；
  - 全部轮恢复完 → 标记不活跃 → 贴条消失；兼容旧 notice（视为整段已恢复）。
- **验证**：单测 **49/49**（新增 5 条：upToSeq 截断 / notice 字段 / 进度推进 /
  旧通知兼容 / B1 排除）；Playwright `v080.cjs` 全环 **GREEN**：
  5 行=5 轮 → 点第一行（S1 副本=1、余 4 轮、贴条保持）→ 逐轮清空 →
  `markerActive=false`、无前缀、贴条消失；0.7.0 布局用例复跑 GREEN；
  对话框路径复跑通过（恢复亦按轮）。

## 0.8.1 · discard 停用面 + 用户会话实查结论

- 新增 `POST /restore {discard:true}`：不重放内容、仅停用标记（notice 带
  `discarded:true`，进度判定视为完成）。适用场景：清掉"没有可重放内容/不希望
  重放"的惰性标记。
- 用户主会话（4e10c1a2）实查：8 个测试标记在 0.8.0 语义下全部 complete=True
  （区间无可重放消息内容——链式遮蔽的是其他标记），贴条不再显示，**无需丢弃**；
  hidden≈2710 的大头是 compact-checkpoint（引擎自身历史压缩设计），非测试污染
  （修正 0.8.0 时代"2709 条测试污染"的误判）。清理前已备份日志
  （~/.dsh/backups/session-4e10c1a2.*.zstd.bak，9.2MB）。
- 单测 50/50（+1 discard 语义）。

---

## 0.9.0 变更清单

### 移除（与官方重复或无入口）
- `src/branch.js` 整个删除；`/api/message-ops/branch` 路由、tool 的 `branch` 动作、
  客户端的磁盘回落（`diskBranch`）与 `fork.disk` 文案全部移除。**分支现在只走官方 `sessions.fork()`**，
  失败时提示「官方分支不可用，通常是会话正在运行」。
- `/api/message-ops/export` 路由、`exportMarkdown()`、tool 的 `export` 动作移除。
  **导出一律用官方 `/api/session.export`**（ZIP 归档）。
- 死代码清理：`IconTrash`/`TrashFallback`（零渲染点）、对话框内永不可达的 restore 分支、
  4 组 restore locale 文案（dock 用自己的 `dock.*` 键）。

### 修复（均为浏览器实测发现，静态审查无法发现）
1. **用户消息回滚按钮恒定失效**。四个 bug 叠在一起：
   - `userAnchors()` 匹配 CSS-module 生成的前缀 `Sixlwa_*`，而 dsh 0.2.0-rc.2 的哈希已变为
     `EvIC1a_*` → 锚点集为空；
   - 过滤了 `m.visible !== false`，但宿主聊天视图**不施加**遮蔽模型、照常渲染被回滚的消息
     → 配对候选与 DOM 块零交集；
   - `injected()` 的 `current\s+runtime\s+context` 跑在 `norm()`（`replace(/\s+/g,'')`，删掉**全部**空白）
     之后的串上 → 永远匹配不上，伪 user 行漏进配对；
   - 按钮可用性在 fetch 回调里做事后全局扫描，与 DOM 注入/重排竞态
     → 块已打上 seq 而按钮仍禁用。
   现在实测 `data-mops-seq=["8","54"]`、按钮可用；配不上的块会被**禁用并说明原因**，
   而不是留一个点了才报错的装饰按钮。
2. **对话区硬编码 `_flowItem` 会误收官方 `turn-tail`**（官方 branch 按钮所在行）→ 收紧为
   `data-chat-flow-kind="user"` + `_userRow|_userStack|_bubble`。
3. `defineTool` 注册失败原先 `catch(() => {})` 静默吞掉，无法诊断 → 改为 `console.warn`。

### 契约测试
新增 `test/revert-contract.test.js`：把 **dsh 官方三层闸**接进测试 ——
① 格式层 `assertV4RowAdmission` + `restoreReleasedV4Artifact`、
② 运行时层（role 匹配 / `source.kind` 非空 / `system/message` 必须 `system-prompt`）、
③ **UI 装配层**（`turn/end.data.reason` 必填）。
只��第 ① 层会得到「全绿但 UI 崩」的假象（0.8.x 实机踩过：`dsh-client-ui-trajectory`
的装配器无防护读 `reason.kind`，缺字段直接白屏）。

## 事件形状的三条硬规则（写错就是整份日志报废）

1. **`system/message` 的 `source.kind` 必须严格是 `"system-prompt"`** ——
   Session 运行时层（`dsh-session/lib/index.js:1206`）比格式闸更严。
2. **`turn/end.data.reason` 必填**（`types.d.ts:271-276`）——UI 装配器直接读 `reason.kind`。
3. **空闲会话要写 notice，必须自带一个合成 turn**（`turn/start`+`step/start`+notice+`step/end`+`turn/end`，
   带 `reason:{kind:"interrupted"}`）——v4 要求 `system/message` 匹配**打开的** turn/step，
   而正常会话都以 `turn/end` 收尾（实测 340/364 空闲时是关闭的）。引擎 append-only 插不进已有 step，
   但合成一整个 turn 合法。dsh 自己的崩溃恢复（`openTurnClosers`）用同一手法。

`surfaceOp: replace` 的 notice **不会**渲染成对话行（`dsh-client-ui-chat/lib/client.js:9370`
只渲染 `surfaceOp==="append"`），这是设计如此 —— 回撤提示由输入框上方的贴条负责。

---

## 0.9.1 / 0.9.2 · 回滚「真的生效了」

### 问题：回滚对用户是无效的（0.9.0 及以前）

浏览器实测发现：点回滚后 **dock 计数变了，但消息在界面上���行没变**。

根因（源码 + 实测双重证实）：**dsh 刻意把「模型可见」和「人类 transcript」分成两套**。
`surface.d.ts:51-63` 明写：

> *Append-origin events are that transcript's durable source material; **replacement copies stay model-only**.*

即 `surfaceOp: {op:'replace'}` 只折叠**模型 surface**（实测 393→13 节点，模型侧确实生效），
但前端 transcript **不施加遮蔽**，被遮蔽消息照常渲染且完全可见 —— 连我们的 replace
marker 自身都不渲染（`systemMessageDefinition.buildViewNode` 对 `surfaceOp !== 'append'`
直接 `return null`，`dsh-client-ui-chat/lib/client.js:9370`）。

所以之前那句「回滚已完成」是**误判**：只验了日志写入与 dock 计数，没验用户眼���。

### 解法：渲染层按 node-key 精确映射

每一行渲染节点带 `data-chat-node-key`，形态 `<len>:<kind><id>`，而 `<id>` 就是日志事件的字段：

| 行 kind | `<id>` | 查表 |
|---|---|---|
| `user` / `steering` | messageId | `byMessageId` |
| `assistant-step` | `<turn>:<step>` | `byTurnStep` |
| `tool-call` | callId | `byCallId` |
| `turn-tail` / `turn-process` / `turn-error` | turn 号 | `byTurn` ← **turn/end 的 seq** |
| `developer-message` | messageId | `byMessageId` |

配合服务端的 `revertFences` / `turnEndSeq`，客户端做**精确查表 + fence 比较**，
命中则 `row.setAttribute('hidden', 'until-found')`。

`hidden="until-found"` 与宿主 `useSearchableHidden` 同款：Ctrl+F 仍能搜到，
且宿主的分页锚点选择器 `[data-chat-paging-anchor]:not(:empty):not([hidden])`
会自动跳过，滚动恢复不受影响。

### 三个踩过的坑（都有回归测试锁住）

1. **不能用 `visible` 当隐藏判据**。`visible` 是「是否在模型 surface 上」，而
   `tool/call` / `turn/*` / `model/*` **根本不是 surface 节点**，它们永远 `visible=false`
   —— 照抄会把**所有**工具调用行永久藏掉（实测 3/3 全被误藏）。
   正确口径是 `reverted`（= opencode 的「边界及其后」：`messages.slice(0, boundaryIndex)`）。
2. **回合页脚不是消息**，锚到 `turn/end` 的 seq，永远不在 `reverted` 集合里，
   所以判据必须**直接对 fence 数组比较**。
   且要用 `turn/end` 而非 `turn/start` —— 回撤边界常落在某个 turn **内部**。
3. **旧的 40 字符前缀包含匹配**实测 4 条错 2 条（「继续」命中「继续，…」），
   已整体删除，改为 node-key 查表。

### 实测结果

```
回滚后： hidden 5（user + turn-process×2 + turn-tail×2）
        被回滚消息 disappears from DOM ✅
        该轮之后的助手回答也消失 ✅
        更早的消息完好 ✅
恢复后： hidden 0，dock 消失，消息全部回来 ✅
查表命中率： unresolved 0 / mismatch 0 / hiddenButNotReverted 0 ✅
```

### 已知限制

- **restore 是「重放」语义**（dsh 无 unshadow 原语，见 README 上文的机制说明），
  所以「恢复后再回滚」的复合场景下，重放副本的行可能不被识别为 user 行。
- `restore` 后界面需要触发刷新才更新（已接 `__refreshSurface` 钩子 + MutationObserver，
  但极少数情况下仍需重载页面）。

---

## 0.9.3 · `/undo` —— 复刻 opencode 的招牌交互

「我说的那句话不对」→ 打 `/undo` → 消息从 transcript 消失 + **原文回填输入框**。

走**官方斜杠管线**（`ctx.inputTriggers.registerSource`），不自己劫持键盘，
所以菜单分组、搜索、Enter 裁决、composer 状态机全由宿主负责。

```js
ctx.inject(['inputTriggers'], (sub) => {
  doRegisterUndoSlash(ctx, sub.inputTriggers || sub)   // ⚠️ 见下方坑 2
})
```

### 注册路径踩过的四个坑

1. **`candidates` 必须返回 Promise**。宿主在 `InputTriggerController.fetchCandidates`
   里直接 `source.candidates(...).then(...)`，同步返回数���会抛
   `source.candidates(...).then is not a function`，**整个菜单静默失效**。
2. **cordis `inject` 回调收到的是「注入命名空间」，服务在其同名字段下**
   （与本文件 `sub.uiWorkspace || sub` 同模式）。把 `sub` 直接当服务用会抛
   `cannot get property "registerSource" without inject`。
3. **`rowsCache` 是注入器闭包私有的**（`installUserRevertInjector()` 内）。
   `/undo` 的 `onPick` 在模块级作用域，直接引用会 ReferenceError，
   表现为「点菜单毫无反应」。需要 `__peekRowsCache()` 出口。
4. **`__currentSessionId` 来自 DOM dataset，可能带 `session-` 前缀**，
   而 API 只要裸 uuid → 请求静默失败。

### 目标必须挑 surface 上的那条

`restore` 是「重放」语义 → 原件被遮蔽、副本带**新 seq** 落在日志尾部。
无脑取最后一条会挑到副本，而副本不在模型 surface 上，服务端以
`surface replace: start seq N not found in surface` 拒绝（实测）。
回滚的前提就是「目标在 surface 上」，所以先筛 `visible`。

### 实测

```
composer 输入 /und → 官方菜单出现「回滚上一条消息 undo 移除最后一条用户消息，原文回填输入框」
点击 → 目标 = seq 8（surface 上的那条，不是重放副本）
      → 转��成功，dock 计数 13
      → 原文「分配几个子代理把模型广场的模型价格什么的做好…」回填进 composer ✅
      → transcript：24 行中 22 行 hidden，被回滚消息从正文消失 ✅
```

---

## 0.9.4 · 修「正文几乎空白」

### 症状

用户截图里 133 轮的会话正文几乎全空，只露出零星几个「工具已更新」标记。

### 根因

19 个 marker 是**离散区间**（`[9,9]`、`[10,4368]`、`[6830,8573]` …），
服务端把它们塌缩成 `revertFences = range.start 列表 = [10, 6830, 9829, 11429]`，
客户端判据 `seq >= fence`（任一命中）等价于 **`seq >= min(fences)` = `seq >= 10`**。

于是 **4792/4793 条被判为已回滚** → 全部 hidden → 正文空白。

### 量化验证（两条真实会话）

| 判据 | 隐藏数 | 与宿主 `visibleCount` 吻合？ |
|---|---|---|
| `seq >= min(fence)`（事故判据）| 4792 / 4793 | ✗ 只剩 1 条可见 |
| 未恢复 marker 区间并集 | 2707 | 部分吻合 |
| **`!visible`（模型 surface）** | **2710 / 4574** | ✓ **2083 / 464，精确吻合** |

顺带纠正一处旧断言：`tool/call` **并非**永远不在 surface 上
—— 实测 957 条 `tool/call` 是 visible 的，`visible` 对它同样有意义。

### 修复

- **消息类行**：`hide = !visible.has(seq)`（直接问模型 surface）
- **回合 chrome**（`turn-tail` / `turn-process` / `turn-error` / `model-retry`）：
  `hide = !visibleTurns.has(turn)` —— 该 turn 还有可见消息就露出，
  因为 `turn/end` 本身多半不在 surface 上
- 删除 `revertFences` / `m.reverted` 两个**编码了错误判据**的字段（已无消费者）

### 实测

```
修复前：  正文几乎空白（截图）
修复后：  113 行 → 可见 67 / 隐藏 46，可见字符 36,851
```

---

## 历史事故记录（从源码迁移）

一次性事故复盘 / 已过时的实现说明，从 `src/*.js` 搬到这里。行号 = **基线 `cff530a`（0.10.0）的原行号**；源码处只留一行指针。

**未搬（仍是当前约束，留在源码）**：`ops-core.js` 信任围栏三层论证、`buildReplayEvent` 的 turnStep 教训、`diskSurfaceNodes` vs `diskVisibleNodes`、`replaceShape` 写端拼写探测；`index.js` 的 `turnEndSeq` 定位注释（解释紧邻代码为何锚 turn/end 而非 turn/start，README「三个踩过的坑 #2」只有结论摘要）；`client.js` 的 `inputTriggers.registerSource` PickOutcome 契约、`afterWrite(rawSid)` 必须带 `session-` 前缀、`applySurfaceVisibility` 的 `seq == null ⇒ 移除 hidden`、不要把 `_flowItem` 当兜底、`injected` 正则「id 后必须跟得上具体形态 / 没证据就不猜」、`setDraft` 与藏行红线；`mcp-skill-hub` 的 `exports` / `return module.exports`。

### #1 `src/client.js:2-14` · 客户端模块头（含已过时的「整页刷新」）

```
dsh-message-ops 客户端：会话头部按钮 + 共享操作对话框 + 侧栏行菜单项。

一个对话框承载三种操作（回滚 / 删除 / 分支）：
  - 拉取 GET /api/message-ops/messages 展示消息级列表（可见性已标注）
  - 回滚/删除为破坏性操作：需勾选风险确认（回滚仍可通过再次发送恢复，
    删除为遮蔽语义；日志永远 append-only，原事件保留）
  - 分支为唯一非破坏操作：无需确认，成功后提示新会话 id 并刷新列表
回滚/删除成功后整页刷新（surface 变化需要会话重渲染）。

结构照抄 @huanlin/dsh-plugin-session-delete 的成熟模式：slots.inject
延迟注册（宿主晚声明也不白屏）、locale 服务 zh/en、DOM 注入侧栏菜单。
```

> ⚠️ 「整页刷新」这句**已经过时**：0.5.7 起成功路径是
> `notifyDone` + `emitChanged()` + `openSession()` + `150/700/1600ms` 三连
> `__refreshSurface`，不再 `location.reload`。

### #2 `src/client.js:1024-1025` · 0.6.0「absolute 覆盖压字」教训

```
0.6.0 的教训（用户实测反馈）：absolute 覆盖在气泡上 = 压住文字、布局乱；
且 opacity:0 + :hover 在触屏上永远不显形（点不了）。
```

→ 0.7.0 的解法是把按钮 append 进官方动作行 `.xzv4MW_actions`，可见性继承宿主。

### #3 `src/client.js:1074-1097` · `injected` 正则两轮事故 + 120 份日志普查

**0.9.0 两个实机 bug**（浏览器实测：4 个按钮 `data-mops-seq` 全为 `null`，点击必失败）：

```
① 正则跑在 norm() 之后的串上，而 norm 是 replace(/\s+/g,'') —— 删掉**全部**空白，
   `current\s+runtime\s+context` 永远匹配不上 → runtime-context 伪行漏进配对。
   修法：injected() 改判**原始 snippet**。
② 过滤了 `m.visible !== false`，但宿主聊天视图**不施加**遮蔽模型，照常渲染
   被回滚遮蔽的消息 → 配对候选与 DOM 块零交集。
   修法：DOM 配对必须覆盖全部 user 行（含遮蔽态）。
   注意：对话框的「可回滚目标」列表仍应过滤 visible（那是另一套语义）。
```

**0.9.6 通知行污染**：

```
原先只排 system-reminder / runtime context 两种，但宿主把 `background job …`、
`Agent … sent a message:`、`Background subagent … finished`、`[model changed: …]`
也记成 role=user，于是 /undo 会把**通知行**当目标 —— 回滚范围与回填文本都变成
通知内容（378 会话普查：38 个 10% 命中；实测 2188f4ac 目标是
"Background subagent f09a18f6… finished…"，而用户那句在 seq829）。
稳妥做法本该在服务端打 injected 标志，先在客户端补齐正则。
```

**120 份日志普查样本**（正则按真实样本收紧，不靠猜）：

```
 256 × <system-reminder>…        128 × background job bash-358 (…
  38 × [model changed: …         26 × Background subagent <uuid>
  21 × Agent <uuid> sent a message:
```

### #4 `src/client.js:1250-1256` · 隐藏判据「revertFences → visible → shadowed」演进史

```
演进：revertFences 塌缩（离散区间→min，全藏）→ visible（模型 surface，
live 路径下 tool/call 全藏）→ 现在的 shadowed（恒定、与会话活跃无关）。

0.9.4 判据（当时）：**模型 surface**。此前用 revertFences 塌缩成
`seq >= min(fences)`，在一个有 19 个**离散** marker 的会话里
min fence=10 → seq>=10 全藏 → 4792/4793 全被隐藏 → 正文几乎空白
（截图复现）。改用 visible 后与宿主 visibleCount 精确吻合。
```

结论（留在源码的一行）：**0.9.6 起藏行判据 = `shadowed`（replace 区间）**。

### #5 `src/client.js:1753-1755` · 「5 个入口只有 2 个回填」

```
0.9.6 统一出口 —— 此前 5 个回滚/恢复入口里只有 2 个回填
（对话框 :403 与 /undo :1495），悬停回滚按钮、AI 时钟按钮、dock Restore、
/redo **全部不回填**，表现正是「回滚成功了但消息框是空的」。
```

### 已在本 README 其它章节（源码同步压缩成指针，未新增重复内容）

| 源码位置（原行号） | 已有章节 |
|---|---|
| `src/client.js:404-408` 分支磁盘回落语义错误 | 「为什么不重复造轮子（0.9.0 的取舍）」 |
| `src/client.js:1116-1131` node-key 映射背景长文（`surface.d.ts:51-63`、40 字符前缀事故） | 「0.9.1 / 0.9.2 · 回滚「真的生效了」」 |
| `src/index.js:1-23` 模块头里的 0.9.0 分支/导出移除段 | 「为什么不重复造轮子（0.9.0 的取舍）」 |
| `src/index.js:336-340` `revertFences` 塌缩复盘 | 「0.9.4 · 修「正文几乎空白」」 |
| `src/ops-core.js:551-557` 0.5.7 磁盘路径复盘 | 「0.5.7 · 第四层根因：store-miss 会话的磁盘追加路径」 |

### 0.18.0 · 行内操作三项修复 + 面板唤起 UI

用户反馈（原话）：

> 「编辑重发的按钮可以和回撤放在同一个地方，就是用一个笔的那个图标」
> 「引用AI的话…我怎么还得点一下这个类似于复制的按钮，然后这个会话直接跳进输入框，
>   这UI做的怎么这么诡异？而且这样真的行吗？查点权威资料和官方代码」
> 「还有就是那个时间的图标，怎么点那个也是回撤啊？」
> 「消息操作的那个面板的，唤起它的UI显示明显有问题」

#### 1 · 行内编辑按钮（铅笔图标）

新增 `ensureEditBtn`，与回滚**同一动作行**，顺序 `回滚 → 编辑 → 分叉`
（破坏性从左到右递减）。图标用官方 `edit-outline` 几何。

回填**复用 `refillComposer`** —— 0.17.0 刚清理掉「同语义两套实现」，
这里绝不能另起一条。

#### 2 · 引用改用官方 `insertQuote`

**旧实现是错的**（用户直觉对：「这样真的行吗」）。查宿主源码：

```js
// dsh-client-ui-conversation:15369
insertQuote: (text) => this.insertQuote(text)
// → draftEditor.insertQuote(text, labels)
// → $replaceDetectSpanWithNodes({start, end}, [$createQuoteNode(text, labels), Go(" ")])
```

官方插入的是**结构化 QuoteNode**（带删除标签、独立 undo 编辑、自动补空格分隔）。

而 0.5.0 的旧实现是：

```js
text.split('\n').map(l => '> ' + l).join('\n') + '\n\n'   // ← 手工拼 markdown
inputActions.insertText(quoted, span)                        // ← 裸插文本
```

三个问题：
1. **不是引用** —— 宿主不会渲染成引用块，也没有删除按钮
2. `captureInsertion()` 返回的是**插入位置快照**，用户在菜单里点完到文本到达之间
   若改过草稿，位置就失效 → 文本插到奇怪的地方
3. 手工拼的 `> ` 会和已有内容粘连

已改为直接调 `inputActions.insertQuote(text)`。

#### 3 · 时间文本与回滚按钮的误触

用户说「点那个时间图标也是回撤」。核实后**不是绑定错误**
（插件代码里没有任何 `data-clock` / `timeStart` 的事件绑定），
而是**视觉与命中区相邻**：

```
宿主 DOM: div.actions[data-clock="start"] > span.timeStart + button(copy) + extraActions
                               ↑ 时间文本 padding-right:12px   ↑ 8px gap
我们: appendChild → [回滚][编辑][分叉] 紧跟在复制按钮后面
```

触屏上 28px 按钮的命中区紧贴时间文本，点时间很容易滑到回滚上。

修法：给插件按钮组加**视觉分隔**（首按钮左侧 10px 间距 + 1px 竖线），
把「消息元信息（时间/复制）」与「破坏性操作」在视觉和命中上分成两组。

#### 4 · 面板唤起 UI

**唤起按钮用的是分叉图标** —— 一个「消息操作」面板长着「分叉」的脸，
用户会以为点它是 fork。这就是「唤起它的 UI 显示明显有问题」。

改为官方 `list-pen-outline`（列表 + 笔）—— 同时表达「浏览消息列表」与「编辑」，
正是这个面板的用途（用户确认它可以当作「编辑 + AI 对话上下文面板」）。

圆角从写死的 `6` 改为 `4`，与行内按钮统一。

#### 主题自适应审计

逐行检查面板 CSS：**没有裸 hex**，所有颜色都是
`var(--dsw-alias-*, <浅色 fallback>)` 形式 → 深色模式自动跟随宿主 token。
新增测试锁定这条（防止以后有人图省事写死颜色）。

新增 `test/row-actions-v2.test.js`（11 条）。测试 309（305 pass / 4 skip）。

### 0.17.0 · 动作入口冲突清理

用户问：「那个编辑并重发是你的吗？你看看有多少是功能冲突的」

**是插件自造的**（`git log -S "panel.editDone"` 只有 `d699ddb` 一次提交），
opencode 没有消息级编辑。查下来三个真冲突，全部已修：

#### C1 · 回填有两条实现，可靠性不同

| 路径 | 旧实现 | 问题 |
|---|---|---|
| `refillComposer`（回滚） | `writeSessionDraft`（0.14.0 起） | 不依赖编辑器，可靠 |
| `startEdit`（面板编辑） | `__inputActions.setDraft` + `persistDraft`，且 `!__inputActions` **直接失败** | 依赖 `bindDraftPersistence` 绑定的 writer，视图未挂载时空转 |

同一语义两条实现、两种可靠性 → **合并**为同一条路径：
先 `writeSessionDraft` 落盘（权威值）→ 尽力 `setDraft`（立刻可见）→ 回读校验。

#### R2 · 「编辑并重发」文案误导

`startEdit` **完全不调服务端**（函数体内无 fetch）。它只把原文放回输入框，
**不遮蔽原消息**。用户改完发出后：

- 日志 **append 一条新 user/message**
- 原消息 **仍然 visible**，不被遮蔽
- 界面上出现**两条相似消息**，用户以为「改了」，实际「加了一条」

而旧文案 `编辑并重发` / `Edit and resend` 暗示的是「修改原消息」。
改为 **`复制到输入框`** / `Copy to composer`，提示补上
「发出后会新增一条消息，不会修改原消息」。

#### C2 · 防 409 护栏只有一条路径有

`/undo`（`runUndo`）在回滚成功后立刻把 `rowsCache` 里 `>= seq` 的行标成
`shadowed = true`，注释写明是为了防止刷新窗口内重复点击拿到已遮蔽的 seq。
**按钮路径 `runUserRevert` 漏了这段** —— 同一语义两套实现，其中一套少了护栏。

抽成共享函数 `markRowsShadowedFrom(boundarySeq)`，两条路径都调。

#### 没动的重复入口（故意的）

`/undo` vs 按钮、`/redo` vs dock 恢复、`message_ops` tool vs UI——
这些是不同上下文/不同调用方，共用 `ops-core.js` 同一个核，不算冲突。
详见 `design-demos/conflict-audit-lead.md`。

新增 `test/action-conflict.test.js`（6 条）。测试 298（294 pass / 4 skip）。

### 0.16.0 · 视觉对齐 opencode（有依据、有取舍）

**方法**：不是照着印象改，而是拉了 `sst/opencode` 源码
（commit `82229fb7`，version 2.2.5，sparse-checkout 取 `packages/app/src` +
`packages/session-ui` + `packages/client/src`），逐条读 CSS 与组件，产出
`design-demos/opencode-visual-spec.md`（912 行，64 处 `证据:` 标注）。

**三个反直觉的实证结论**（都做了反向验证）：

1. **opencode 没有「悬停浮出一排按钮」** —— 只有 1 枚 `chevron-down` 按钮
   （20×20，radius 4px，图标 14px，`ghost-muted` #808080），点击弹出下拉菜单，
   copy / fork / revert 全在菜单项里。
2. **revert 后没有任何「变灰 / 删除线 / 半透明」** —— 是**投影层直接过滤**
   （`message.id < revertMessageID`），被裁的行根本不进虚拟列表。
   全仓 `data-reverted` / `isReverted` 零命中。
3. **没有消息级 edit，也没有「已回滚」常驻提示** —— 只有 5s toast 带 Undo
   + `/undo` `/redo` 斜杠命令。

**本次改动（按用户拍板：保留横排按钮与 dock，只对齐视觉规格）**：

| 项 | 改前 | 改后 | 依据 |
|---|---|---|---|
| 图标尺寸 | 15px | **14px** | opencode `size="small"` |
| 按钮圆角 | 6px（宿主默认） | **4px** | `icon-button.css:29-33` |
| 图标颜色 | `label-tertiary`(#9a9aa0) | **#808080** | `--v2-icon-icon-muted` |
| hover 前景 | 不变色 | **转 `label-secondary`** | `icon-button.css:103-106` |
| 焦点可见 | 无 | **`focus-visible` 2px outline** | 无障碍补齐 |
| 淡入动画 | 宿主 80ms | **保持 80ms**（不改） | opencode 源码注释明写 "without a fade"；宿主 80ms 已足够短 |

**明确不改的（宿主约束，照抄反而更差）**：

- **20px 按钮尺寸做不到**：DSH 宿主动作行 `.xzv4MW_actions` 已定
  `height: 28px`，插件内嵌按钮改 20px 会撑裂行高。只能对齐图标与颜色。
- **不改成 chevron 菜单**：用户明确要「fork 与回撤在同一位置」，改成菜单会推翻
  这个诉求；且 DSH 无现成菜单浮层体系，要新建 `shell.overlay` 实现。
- **保留 RevertDock 与确认弹窗**：opencode 的 revert 是轻量 stage+redo，
  DSH 是 append-only 遮蔽 + 需刷新生效，代价高得多；且 DSH 没有 `/redo`
  那种便捷恢复入口，删了 dock 会让用户不知道如何恢复。
- **不引入 `--v2-*` token**：插件全部使用 `--dsw-alias-*`，深色模式自动跟随。
  引入第二套 token 会出现双轨配色。

### 0.15.0 · 回滚要「像干净请求」：工具清单变更必须一起消失

用户原话：「我说的撤回，只是不显示我重新发起的请求，就像干净请求。」

现象：回滚一条用户消息后，主对话流里「新增了 N 个工具」那行**还在**；
供应商报错（`llm/retry`）相关的重试行也留着。

**根因（全部在宿主实际下发的 bundle 里取证，不是推测）：**

```js
// 宿主 dsh-client-ui-chat：developerMessageDefinition
match: (event) => event.type === "developer/message" ? { ... } : null
```

对比 `user/message` 的 match：

```js
if (event.type === "user/message")
  return isAppendSurfaceEvent(event) && !isCompactionCheckpoint(event) ? ... : null
```

**`user/message` 有 `isAppendSurfaceEvent` 这道闸，`developer/message` 没有。**
再加上 `isVisibleChatNode` 里对含 `tool-addition`/`tool-removal` 的 context 节点
**强制可见**：

```js
node.kind !== "context" || node.data.content.some(b =>
  b.type === "tool-addition" || b.type === "tool-removal")
```

结果：surface replace 把工具清单变更事件正确遮蔽了（**模型上下文是干净的**），
但 UI 照样渲染那一行 —— 用户看到「回滚没撤回干净」。

**修法**（插件侧唯一抓手是渲染层遮蔽同步，宿主渲染器改不了）：

1. `listMessages` 收录 `developer/message`（此前只收 user/assistant/system）。
   不收 → 遮蔽状态传不到客户端 → `byMessageId` 查不到 → 调用方「保持可见」。
2. `textSegments` 把 `tool-addition`/`tool-removal` 渲染成 `+name`/`-name`。
   不转 → snippet 为空串 → 被 rows 的 `r.sn` 过滤条件当无效行丢掉。
3. compact 投影补 `id`。客户端用 `<kindLen>:<kind><id>`（实测
   `17:developer-message<uuid>`）拼 `data-chat-node-key` 反查 seq，
   没有 id 这条链就断了。

实机验证（3096，真实会话 1530 行）：

```
seq= 458 id=2a306c76-6 shadowed=true | +sidebar_open
seq= 471 id=deb0ed06-1 shadowed=true | -subagent_codex
seq= 552 id=b32cdc8b-8 shadowed=true | +subagent_codex
seq= 700 id=8ea41701-f shadowed=true | +import_chat
seq=3726 id=61b519dd-d shadowed=true | +browser_click
```

**没有做的（且不应该做）**：`llm/retry` / `assistant/attempt` 不是 surface 节点，
它们不进模型上下文，遮蔽它们没有语义意义。如果你在界面上看到重试痕迹，
那是宿主自己的 `model-retry` / `turn-error` 节点，不在本插件管辖范围。

新增 `test/developer-message-shadow.test.js`（6 条）。测试 292（288 pass / 4 skip）。

### 0.13.1 · 修第二轮对抗审查的两个 HIGH

**HIGH-1｜隐藏官方 branch 按钮在 0.2.2-alpha.2 上 100% 无效。**
0.12.0 用 `svg path` 的 `d` 前缀 `M13.0762…` 识别官方 branch 图标 —— 但该版本图标已改为
**sprite 复用**，官方组件（app bundle 里的工厂 `T(e,t)`）渲染的是：

```html
<svg data-icon="dsw-icon-branch-outline-regular" aria-hidden="true">
  <use href="#dsw-icon-branch-outline-regular"/>
</svg>
```

**DOM 里根本没有 `<path>`**，`M13.0762` 在整个已安装 dsh 里 0 次命中 → `d` 恒为空 →
`suppressHostBranch()` 一个按钮也藏不掉，且静默失效、无报错。
更糟的是 `test/fork-dom-behavior.test.js` 当时用自造的 `<path d="M13.0762…">` 夹具，
**测的是自己的假设，不是宿主现实**，所以一直绿。
修法：主判据改为 `svg[data-icon="dsw-icon-branch-outline-regular"]`（id 由工厂
`Qv(e,t)=`dsw-icon-${name}-${size}`` 生成，属契约级常量），保留内联 path 作为旧宿主兼容回退；
测试夹具换成真实的 `<use>` 形状。

**HIGH-2｜审查者认为面板分叉恒走坏回退 —— 复核后不成立。**
报告称 `OpsDialog` 没带 `&view=compact` 所以 `turnStartSeq` 恒 `undefined`。
实测（`_internals.opsList` 对同一会话跑 full / compact 两遍）：full view 同样返回
`turnStartSeq = 4`，因为 `buildDerived` 是把它挂在**消息对象本身**上，而非 compact
分支返回的就是这些完整消息对象 —— compact 只是挑了字段子集，不是唯一来源。
故未改动。

**其余三条 MED 的复核结论**：
- `seq - 1` 回退对 `inheritedEventCount` 会话不成立 → **不成立**。实测 9 个
  `isSeeded` 子会话，seq 均从 0 重新编号（`minSeq=0`），`inheritedEventCount` 只是日志
  长度统计，不偏移 seq；restore 副本同理（服务端按新 seq 重算 `turnStartSeq`）。
- `persistDraft` 空转却报成功 → **成立**，已修：写入后**回读** `dsh.conversation.<sid>`，
  对不上就报 `panel.editUnavailable` 且**不 close**。
- 160 字截断的 snippet 冒充原文 → **成立**，已修：新增显式 `detailFull` 状态，
  `/text` 失败即降级为 `false`，编辑按钮要求 `detailFull === true`。

**两条 LOW 均成立并已修**：`revert.unresolved` 从未定义（改用已有的
`slot.revertUnmatched`）；`OpsDialog` 的 `op.branch` 文案仍是旧「含该条」语义（改为 before）。

新增 `test/reviewer-round2.test.js`（8 条），其中 i18n 锁会扫出**任何**未定义的
`__t('…')` key。测试 276（272 pass / 4 skip）。

### 0.13.0 · 代码风格官方化 + 拆掉「格式被测试冻住」的问题

**风格**（与 `~/.dsh/deepseek-harness-master/.oxlintrc.json` 的 `@stylistic/*` 规则一致）：

| 规则 | 值 |
|---|---|
| `semi` | `never`（无行尾分号） |
| `quotes` | `single`（`avoidEscape`） |
| `printWidth` | `140` |
| `tabWidth` | `2` |
| `trailingComma` | `all` |
| `arrowParens` | `as-needed`（单参数去括号） |

`npx prettier --check "src/*.js"` 现在全绿；`npm test` 267（263 pass / 4 skip）。

**为什么这件事以前做不了**：仓库里有 24 处「回归锁」直接对源码原文做正则，而且用
`'\n    }'` 这类**固定缩进**当函数结尾标记。它们防的是真 bug（藏行不更新、会话损坏、
双提交防护…），但实现方式让**任何**格式化都会全线变红 —— 于是风格永远不敢动。
0.13.0 把它们改造成格式无关的两种原语：

```js
// test/_source.js —— 与缩进/换行/引号风格无关
flat(text)          // 空白归一：`a\n  b` → `a b`
blockAt(text, needle) // 从 needle 起按**大括号配平**切出整块
```

改造后每条锁**断言的仍是同一件事**（例如「`applySurfaceVisibility` 必须在门控 `if`
之外无条件执行」），只是不再依赖排版。新增 `lastFnBlock` 处理「先 `var x = null`
后 `x = …` 赋值」的同名情况。

**顺带修的**：`test/user-fork-edit.test.js` 等新测试从一开始就写成格式无关
（大括号配平 + 真执行），不再重蹈覆辙。

### 0.19.0 · 动作区收敛（审计后修订）

用户：「编辑并重发为什么还存在？把情况理清楚，逐项解决」+ 启用 superpowers。

审计发现决定性事实：profile 里**已安装并加载**
`@linxin666/dsh-client-ui-message-edit@0.4.14`，它注入 `conversation.chat.turnTail`
槽，提供的正是「编辑并重发」：回合末尾一个文字按钮 → 原地 textarea（radius 12px，
全 `--dsw-alias-*` token）→ `sessions.fork({atSeq: seq-1})` →
`reference.binding.session.prompt(editedText, "queue")`。源会话不动，Esc 取消、
Ctrl/Cmd+Enter 重发。也就是说**本插件从 0.12.0 起造的编辑入口全是重复的劣质轮子**。

设计文档：`docs/superpowers/specs/2026-11-06-message-actions-ux-design.md`（§9 修订）。

四项改动：

1. **收敛编辑入口**：删除行内铅笔 `mopsUserEdit` / `ensureEditBtn` / `runUserEdit`、
   面板 `panel.edit` 一组与 `startEdit`、`client.js` 里的老 `setDraft` 路径、
   相关 i18n 与派生状态。用户消息动作行收敛为 `时间 → 宿主Copy → ｜ 回撤 → 分叉`。
   编辑并重发交由已装的专门插件在 turn-tail 提供。

2. **删 AI 时钟按钮**：`client.js` 里那个 `IconClock` = `runRevert`（回滚到此条），
   与用户消息回撤重复。连 `runRevert` / `IconClock` 定义一并删除。
   AI 消息动作区**只留一个引用按钮**。

3. **引用重做**：
   - 图标不再回退 `IconCopyOutlineRegular`（会与宿主自带 Copy 撞脸）
   - 优先引用**用户在消息里选中的文字**；无选中才取整条，但截断到 600 字
     并标注 `引用自 seq N`（走 i18n `quote.sourcePrefix`）
   - 仍走宿主官方 `insertQuote`（结构化 QuoteNode → 模型可见 markdown
     blockquote + QuotePreview 可视化 + 删除按钮），不手工拼 `> `

4. **dock 不再自动折叠**：删掉「markers 变化 → setOpen(false)」的 effect。
   折叠只由用户点击改变；恢复=重放（新 seq、不回原位）的语义与文案不变。

测试 313（309 pass / 4 skip），`prettier --check` 全绿。

### 0.20.0 · 铅笔编辑框回归 + 真实浏览器验证 + bug 清扫

本轮启用智能体团队，两条线并行：
- 线 A（挖 bug / 官方行为 / 环境）：mops-reviewer、dsh-ui-parity、opencode-parity、
  npm-relay、verify-env
- 线 B（铅笔编辑框）：oc-visual（设计）、conflict-audit（实现）、audit-entry（测试）

#### 1 · 铅笔编辑框（用户明确要求「点笔给那个框」）
- `ensureEditBtn` 回归用户消息动作行，顺序 `回撤 → 铅笔 → 分叉`
- 新增 `EditResendOverlay`（`shell.overlay` 槽，order 102）：独立 textarea 编辑框，
  预填 `/api/message-ops/text` 返回的**全文**（不用 160 字 snippet）
- **时序（用户要求，有意区别于 opencode）**：打开/编辑/取消全程零写操作；
  点「发送并回撤」那一刻才 `POST /revert` → 合并写草稿 → `openSession` → 提交一次
- revert 失败保留编辑框与已输入文本；取消零副作用
- 与已装 `@linxin666/dsh-client-ui-message-edit`（turnTail 槽，fork 语义）物理隔离，
  同一用户动作只走自己的 `/revert` 链路，不调 fork / submitEdit

#### 2 · bug 清扫（来自 design-demos/bug-hunt-019.md）
- **H-2**：引用选区必须 anchor/focus 同属一个精确 `data-chat-node-key` 容器，
  跨消息选区回退到截断路径（防「选中 A 却引用成 B」）
- **M-1**：引用截断改按 Unicode code point + 空白边界收尾，不切坏 emoji / markdown 围栏
- **M-2**：来源标注移到 toast（`quote.doneWithSource`），不污染 QuoteNode 模型可见正文
- **H-1/M-3**：面板回滚按钮限定用户消息（`canRevert`），删除按钮不受限；
  AI 回滚彻底下线，消除「面板能回滚 AI 却不回填」的旁路
- **token**：修掉 `--dsw-alias-bg-primary` → `bg-layer-1`（前者宿主 theme 里不存在，
  深色模式会露馅），B-2 新编辑框 CSS 已用正确 token

#### 3 · 真实浏览器验证（重大突破）
`verify-env` 翻案：本机 Chromium **能跑** —— `headless_shell.android`（bionic 版）
+ `env -u LD_PRELOAD` + `--disable-dev-shm-usage`，CDP 9344 可用。
修复了「一直只能靠 bundle 符号指纹推断」的局限。

实测（3099 预览实例，真实 Chromium DOM）：
```
revert=6  edit=6  fork=6   seqTagged=6  disabled=0
点铅笔 → erNodes=12 / textarea=1 / 有「发送并回撤」+「取消」
textarea 预填真实全文 89 字（非 snippet）
点取消 → erNodes=0 / textarea=0（零副作用）
```
探针：`~/.dsh/tmp-mops/ui-probe.mjs`，环境文档 `design-demos/preview-env.md`。

#### 4 · 回撤的数据语义（用户新问，专项核查）
`design-demos/revert-data-semantics.md` 实证结论：
- **AI 看不到**：宿主 `deriveMessages()` 只读 `surface.nodes`，被 replace 的 seq 不在其中
- **翻会话文件拿得到**：实测 161 条被回撤消息原文逐字可读（append-only 日志，
  marker 只标记遮蔽，事件仍在）
- **彻底删除当前做不到**：宿主无 delete/truncate/rewrite API，硬删会破坏 seq 连续性
  使会话 corrupt。短期方案是「诚实告知」（回撤确认框写明内容仍在本地文件），
  中期需宿主提供 per-seq payload 重写。此项**未改代码**，仅出报告待决断。

测试 348（344 pass / 4 skip），`prettier --check` 全绿。

### 0.21.0 · 回撤隐私预期修正 + 宿主能力需求

用户问：「回撤的话 AI 还看得到吗？翻会话文件拿得到吗？我希望彻底删除，
但因为要恢复，至少在后续几次里能恢复」+「按 opencode 的真删时机来，看看有没有方法」。

**Spike 结论**（只读查证 + 一次性破坏性试验，未碰真实会话）：
- AI **看不到**（模型只读 `surface.nodes`）；但翻 `session.v4.jsonl.zstd` **拿得到**，
  实测 161 条被回撤消息原文逐字可读
- **物理删中间行会 corrupt**：宿主 `surface.js:425` 的 seq 连续性校验会抛
  `session event seq 12 is not contiguous; expected 8`（已用宿主 `foldSurface` 实测）
- **照抄 opencode 的尾部 DELETE 对不上几何**：opencode 删的是「边界之后的尾部」，
  而 DSH 真实数据里 49 个回撤 marker **全是中间型**（距末尾几千事件）
- **脱敏重写在磁盘冷数据层可行**（保留事件数/seq/类型、把 content 改 `[redacted]`，
  实测 `foldSurface` 通过），但宿主**没有 reload 入口**、且需持写锁 → 必须宿主来做

**本次落地（方案 1 + 2）**：

1. **诚实告知（纯插件，止住隐私预期落差）**
   - 回撤确认框常显告知条 `panel.revertPrivacyNote`：明确「这不是删除，
     AI 看不到，但原文仍在本地会话文件、可被恢复、翻文件仍能读到」
   - 行内回滚按钮 title `slot.revertPrivacyHint`（`syncEnabled` 统一，
     修掉了它覆盖 ensureBtn 初始值的问题）
   - 成功 toast `done.revert` 补上「原文仍保留、可恢复」
   - 真实 Chromium 验证：行内 title 与面板确认框告知条均正确渲染

2. **给宿主的正式需求文档**
   `docs/superpowers/specs/2026-11-10-host-per-seq-redaction-request.md`（203 行）：
   - 请求两个能力：**per-seq payload 重写**（改 data 不删行、不破坏 seq 连续性）
     + **在 commit 时机自动触发 + 内存 surface 重建**
   - 对标 opencode 的三个 commit 触发点（prompt / compact / 手动）
   - 含试验数据、源码行号、接口建议、验收标准
   - 语义：stage 期间可恢复（现状不变），用户继续对话后宿主脱敏 commit，
     之后翻文件也拿不到原文 —— 正好对上用户「后续几次能恢复、之后彻底删」的诉求

测试 353（349 pass / 4 skip），`prettier --check` 全绿。

### 0.22.0 · 深挖审计修复（grapheme 截断 / 全文口径 / 编辑框告知）

用户要求「分配多项专家子代理，对内容的 bug 还有 UX 进行深挖」。两轮 8 名专项成员
全部中途失败、无报告落盘，但半截结论与 `.audit-tmp/` 里的真执行脚本有效。
Lead 逐条复核后落地 3 个修复。汇总见 `design-demos/audit-round-summary.md`。

1. **引用截断按 grapheme 切**（真 bug）：`clipQuote` 原按 `Array.from`（code point）
   切 600 字，会拆散 grapheme cluster。真执行实测 `a×598 + 👨‍👩‍👧‍👦` 被切成
   `U+1f468 U+200d U+2026`（悬空 ZWJ + 半个家庭 emoji）。改用
   `Intl.Segmenter('zh', {granularity:'grapheme'})`，切点只落在 grapheme 边界。
2. **fullText 与 /text 同口径**（真 bug）：`listMessages` 的 `fullText` 原用
   `messageText`（首段），而 `/text` 用 `messageTextFull`（全段）。宿主把长文本拆成
   多段时，`refillComposer` / `forkFromUserMessage` 回填丢后半段。
   现 `snippet` 仍用首段（摘要本就该短），`fullText` 显式改用 `messageTextFull`。
3. **编辑框隐私告知覆盖**（UX 缺口）：0.21 的告知只覆盖面板确认框与行内按钮，
   但 `EditResendOverlay` 点「发送并回撤」也走 `/revert`。把 `edit.replaceHint`
   的 zh/en 文案补成「这不是删除——AI 看不到，但原文仍在本地会话文件、
   可被恢复、翻文件仍能读到」，不新增 UI 元素以免「一堵字」。

新增 `test/audit-deep-fixes.test.js`（4 条，含 3 条真执行）；更新 2 条过期的
0.20 契约（code point → grapheme）。测试 357（353 pass / 4 skip），
`prettier --check` 全绿。

### 0.23.0 · 引用让位宿主 + 恢复官方分支 + 深挖真 bug 修复

用户：「引用做得巧妙点，不要每次把整个上下文塞给 AI」+「把犯蠢做的东西全部审计
修一下」+「dsh 官方似乎已经有消息分支」。智能体团队 11 份专项报告，Lead 逐条
复核落地。汇总见 `design-demos/audit-round2-summary.md`。

1. **引用按钮删除（让位宿主划词引用）**：实证宿主 `dsh-message-quotes` 已有
   完整划词引用（`data-text-interaction-source` + `selectionchange` +
   `inputActions.insertQuote`），只在选中文字时、选中多少引多少。我们旧按钮
   选区体系不匹配 → 退化成塞 600 字全文；而 `deriveMessages()` 本就给出完整
   历史 → 引用未遮蔽消息 = 同一内容进 prompt 两遍。AI 动作槽改 `return null`，
   组件保留（它捕获 `inputActions`，删了会让编辑框/面板/回填失效）。
   真机：选中 20 字 → QuoteNode 正好 20 字，宿主 toolbar 出现，无重复注入。
2. **恢复官方消息分支**：官方 `TurnTailNodeView` 的 `MessageIconActions` 本就有
   `sessions.fork({atSeq: turn-tail seq})` 分支按钮。0.12 起我们把它藏了
   （`suppressHostBranch`）又自己造 `mopsUserFork`，是重复造轮子。
   删抑制 + 删行内 fork，恢复官方按钮；面板 branch 保留（底层本来就是官方 fork）。
   真机：`hostBranchIconBtns=3 / hidden=0 / mopsFork=0`。
3. **S-1 restore 重放丢段**（HIGH）：`planRestore` 用 `messageText`（首段），
   多段消息恢复后永久丢后半段，实测 898 条受影响、175 万字符。改 `messageTextFull`。
4. **S-2 dock 遮蔽计数恒 0**（HIGH）：服务端 range 是 `{startSeq,endSeq}`，
   client 只读 `{start,end}`。改成兼容两种形状。
5. **文案自我打脸**：`op.delete` 说「删除」但实现是遮蔽，而隐私告知自己写着
   「这不是删除」。6 个 key 改成「遮蔽此条」，去掉给外行看的 `append-only`。
6. **回填失败仍报成功**：`runUserRevert` 先报成功再回填且丢弃返回值。
   改成先回填、按结果报成功/`warn`（新增 `done.revertNoRefill`）。
7. **测试假绿灯**：变异测试抓到 3 类高危（submitEditedText 被 stub、
   `assert.ok(true)` 守卫、i18n 值语义盲区），补 3 条真执行提交测试 +
   硬失败守卫 + 反义值检测。

过程中 Lead 误删 `ensureBtn` 导致用户消息按钮全失效，已从 git 取回并真机复验
`mopsRevert=9 / mopsEdit=9`。测试 360（356 pass / 4 skip），`prettier --check` 全绿。

### 0.24.0 · 四项专项收敛（删 553 行死代码 / 文案瘦身 43% / 入口改名 / 跨会话隔离）

用户要求「分配专项专家子代理进行处理」，针对审计留下的 4 项待拍板问题。
4 个专项并行，各自独立改代码，Lead 统一收口。

1. **删 OpsDialog 死代码**：`src/client.js` **5115 → 4562 行（净减 553）**。
   OpsDialog 函数体 413 行 + 11 个独占样式常量 86 行 + `Modal` 导入 +
   24 个 i18n key（zh/en 各 24）。它只能通过一个**全仓库从未有人设置**的
   `window.__MOPS_LEGACY_DIALOG` 到达。保留 3 个名字带 `dialog.` 前缀但
   实际被 OpsPanel / MsgSlotActions 使用的 key（`dialog.title`/`cancel`/`runningWarn`）。
   功能无空洞：遮蔽单条、删整条会话、服务端 `/delete` 全在 OpsPanel。
2. **回撤确认瘦身 130 → 74 字（-43%）**：把独立的 56 字隐私告知条合并进
   确认正文，成功 toast 30 → 13 字。隐私信息一条没少，只是不再分四层说。
3. **入口改名消除同名不同义**：行内铅笔「编辑并重发」→ **「编辑并回撤重发」**
   （en `Edit & revert-resend`）。此前它和已装的第三方 message-edit 插件
   文案一字不差、后果却相反（我们毁源会话、它 fork 保留源会话）。
   现在名字差异 = 后果差异。`slot.editHint` 同步说清「会回撤此条及之后」。
4. **`__inputActions` 跨会话污染修复**（真 bug）：宿主 `assistant-actions` 是
   `scope: "session"` 且按 messageId 逐条渲染，每个会话的 InputActions 是
   不同对象；旧实现用模块级单变量，后挂载的覆盖先挂载的。反向验证实测
   `getOld('session-aaa')` 返回 B、未登记会话也串到别人 —— 最严重时
   `submitEditedText` 会把编辑后的文本**发进别的会话**。
   改成 `Map<sessionId, InputActions>` + 三个访问器，两个捕获点改
   `useEffect` 注册/卸载（顺带补上原来完全没有的清理），4 个读取点全部
   按会话取、取不到走明确失败。

测试 364（360 pass / 4 skip），新增 4 条跨会话隔离真执行测试（旧实现下会挂）。
`prettier --check` 全绿，i18n zh/en 115/115 序列一致。
真机 Chromium：`revert=9 / edit=9 / fork=0`、官方 branch=3、无隐藏。

### 0.26.0 · 第二轮清理与「官方基准」重做（-1050 / +1340 行）

用户诉求：**「继续优化，看看还有多少死代码，还有劣质代码」「最好能够官方化，按照官方基准」**
+ 铅笔的两个具体投诉（「运行时根本无法点击」「UI 上还要复现一遍回车并重发」）。
5 个专项并行 + Lead 收口，全部改动都以**真执行测试**与**真实 Chromium** 为准。

#### 1. 死代码清理（第二轮）

| 删除项 | 行数/数量 | 依据（先 grep 确认消费方为 0） |
|---|---|---|
| AI 消息动作区引用机械（`IconQuote`/`clipQuote`/`graphemes`/`ownerOf`/`selectionInMessage`/`runQuote`/`fullText` effect） | ~300 行 | 0.23.0 起该槽 `return null`，唯一渲染点早已不存在（D-4 让位宿主 `dsh-message-quotes`） |
| `__seqIndexCache` / `__fullTextCache` / `SEQ_INDEX_EVENT` / `syncSeqIndex` 双索引 | ~90 行 | 唯一读者随引用机械一起删；`refillComposer` 用的是 `rowsCache.rows[*].fullText`，不是这份缓存 |
| `__inputActions` 全局兜底变量（0.24.0 改 Map 后遗留） | 3 处 | 读取方 0，留着只会让后来者以为还有「最后一次已知」的退路 |
| `BranchIcon` React 组件 | 22 行 | 0 渲染；`branchIconMarkup()`（侧栏菜单用）保留为分叉几何唯一入口 |
| 行内分叉 6 组 i18n key（`slot.fork*` / `fork.*` / `toast.openNew`） | zh+en 12 条 | D-5 已让位官方分支；**`slot.forkUnavailable` 保留**（面板 branch 仍在用） |
| 零消费 key `done.delete` / `action.reload` / `dock.shadowedN` / `edit.done` / `dialog.runningWarn` | zh+en 10 条 | 逐个 grep 计数 = 2（只有 zh/en 定义本身） |
| `session-file.js` 的 `newSessionId()` 导出 | 5 行 | src/test 全仓 0 引用 |

面板的 `panel.all/user/assistant/tool` 是**活 key** —— 走 `t('panel.' + key)` 动态拼接
（key 来自代码里写死的 `['all','user','assistant','tool']`），扫描脚本会误报，已记录。

#### 2. 铅笔编辑重做（用户投诉的两条）

**改前**：`shell.overlay` 里的**全屏遮罩 + 居中 560px 模态**，把 composer 的输入框、
发送按钮、快捷键整套又演了一遍；提交靠 `writeSessionDraft` 写草稿 +
`8 × 120ms` 轮询等宿主重挂后 `inputActions.submit()`。

**改后**：
- **无遮罩、贴着那条消息**的 `z-index:60` 浮层。定位用**官方** `useAnchoredPosition`
  （`margin:12` / `gap:8` 与官方 `Menu` 同值），点外关闭用**官方** `useDismissOnOutsidePointer`。
  官方 hook 只 clamp **不翻转**，故本层补 `editSeatOf`（纯函数、可真执行）：
  锚点下方不足 260px 就上翻。宽度跟随消息块（280~560）。
- 尾巴砍掉：关闭 ×、独立快捷键行、两行长提示 → 一条 `[提示][取消][撤销并发送]`。
  `edit.replaceHint` 里 D-3 要求的「不是删除 / 原文仍在本地文件」**一字未删**。
- **发送改走官方面**：`sessions.using(raw, {source:'messageEdit'}, ref => ref.binding.session.prompt([...], 'queue'))`
  —— `using` 自带 `finally release()`，`prompt` 失败按 `error.code/message` 上抛。
  成功路径**不再写草稿、不再 setDraft、不再 submit**（那正是「发完输入框还留着同一段字」的根因）。
- 新增 `stage:'send'`：回撤成功但发送被拒时**不谎报「回撤失败」**（否则会引导用户重试回撤 → 必然 409）。
  配 `reverted` 短路，同 seq 重试只重发。

**运行态可点性（如实定级）**：用户投诉「运行时铅笔根本无法点击」。实测 138 个采样点
+ 运行中**原生鼠标点击**：0.25 现状**本来就可达**（`disabled=false`、命中铅笔本身、
编辑框能开），注入从未中断；唯一的空窗是新消息块**拿到 seq 之前**（实测 169ms）。
「0.24 及更早不可点」**未确证**（缺当时版本号与 DOM 快照）。改动：把「有 seq 就绝不禁用」
写成红线；`opacity .5 → .82`（不再读成禁用）；运行态信号进 `aria-label`/`data-mops-running`；
**只有发送按钮**在运行中 disabled 并给出原因。

真实浏览器证据（1100×900）：`gap=8px` / `panelW=560` / 水平重叠 / `z-index:60` /
无 `mopsErScrim` / Esc 关闭后 `data-chat-node-key` 31→61 不变 / 点外面关闭。
网络抓包一次完整链路：`POST /api/message-ops/revert {seq}` → `/messages` 刷新 →
**`POST /api/session/prompt`**（`mode:"queue"`、`content:[{type:"text"}]`），
**全程无 `inputActions.submit`**，composer 收尾为空。

#### 3. 响应手感（删绕路，不堆补丁）

| 项 | 改前 | 改后 | 实测 |
|---|---|---|---|
| 回滚后界面变灰 | 三处各排 `[150,700,1600]` 三连，防抖 1500ms ⇒ 落点钉在 1.6s | 三处改为写后**立即**一次，防抖 **300ms** 尾随 | 真执行：180ms 0 请求 / 400ms 恰 1 请求 ⇒ **~1.6s → ~0.3s** |
| `runUserRevert` 取数 | `ensureAssign` 后又 `fetchRows` | `.then(cache => cache \|\| fetchRows(sid))` | 命中缓存时 `fetchRows` = 0 次（冷缓存仍补 1 次，保 P0 语义） |
| `scroll` 触发的 `scan` | 每个 scroll 事件跑 3 次全文档 `querySelectorAll` | rAF 合并（无 rAF 退回 16ms 宏任务） | 同步连发 6 事件 → `scan` 计 1 次 |
| 面板选一条看详情 | 每条直连 `/text`，无缓存无防抖 | `loadPanelText`：Map 缓存 + 150ms 尾随 + 单飞；`emitChanged` 清表；**失败不缓存** | 回看同条 0 请求；快速划 6 条 6→1 请求 |

#### 4. 服务端绕路（真读盘次数实测）

| 项 | 改前 | 改后 |
|---|---|---|
| `/text`（面板/铅笔取全文） | **每次全量重读日志**：547.8ms / 1 次读盘 | 复用 `loadDerived` 的全文索引：**7.5ms / 0 读盘** |
| `opsSearch` 的语料 | 第二张 `searchCache`（同 key 却各自 stat/失效）⇒「先 /messages 再 /search」必**再读一遍盘** | 并入 `derivedCache`，语料重建 2.0ms：**661.6ms → 3.9ms** |
| `/messages` 全量浅拷 | — | **评估后不改**（省 0.4ms vs `JSON.stringify` 9.9ms；且会让 compact/full 两套行语义分裂） |

索引取舍按实测定：只索引 `listMessages` 的 3633 行（**+0.37MB**），
弃「全量 events 文本」变体（+3.39MB × 16 条 LRU = 54MB）。索引挂在
`WeakMap<derived, Map>` 而非 `derived` 字段（否则破 `Object.keys(derived)` 契约并泄进响应体）。

#### 5. 规划层语义修正（可能的数据损坏风险）

`planRestore` / `restoreProgress` / `buildRestoreIndex` 的候选集从**数值区间**改为
**该 marker 真正遮蔽的节点集**。实测 session-ab6f marker 1197：数值区间 `89..1191`
里数值候选 151 条，而宿主遮蔽集只有 `[89, 90, 1191]` —— 旧实现会把 **149 条早已被
其它 marker 遮蔽的历史消息**当作恢复对象重放出去（恢复的是别人回滚掉的内容）。
同时修 `planRevert` 的 **node-0 保护面**：头节点是 system prompt 时多节点回滚会被
宿主整份拒收（实测 243 份日志里 27 个可见头节点回滚目标，旧规划器全部放行 → 全部被拒）。

#### 6. 测试真实性（假绿灯清零）

| 修的假绿灯 | 原状 | 现状 |
|---|---|---|
| `test/undo-slash.test.js` 的 fences 断言 | 正则 `\n {6}\};` 恒不匹配 → `?? ''` 对空串**恒真** | 改用 `blockAt` 大括号配平抽取，真判函数体 |
| i18n 值语义锁 | 只 `doesNotMatch` 反向词；`edit.send → Cancel now` 仍能过 | 正向语义 + 反向词**独立求值**（原来 `else if` 让 weak 短路 banned）；用**伪造字典**自证判据 |
| `submitEditedText` 双发消息 | 组件调用被 stub，真实函数从未跑过 | 改为官方 `prompt(..., 'queue')` 真执行：**恰一次**、revert 失败零调用 |

新增测试文件 6 个：`dead-code-cleanup`(13) / `perf-handfeel`(17) / `server-text-cache`(10) /
`contract-hardening`(12) / `ops-core-hardening`(18) / `edit-overlay-anchored`(16)。
变异验证：6 个动作手感变异 + 5 个服务端变异 + 3 个契约变异 **全部被新测试杀死**。

#### 7. 代码风格与官方化

- `package.json` 的 `dsh.client` 补 `external: ["@deepseek-ai/dsh-client-ui-primitives"]`
  —— 官方 `client-modules` 的 `orderByModuleGraph` 对 static-table 名字**静默跳过不报错**，
  这是宿主 shell 的 platform seed，与 `@linxin666/*` 系列插件同一写法。
- 编辑框定位/关闭/发送全部改走**官方 primitives / 官方 sessions 面**，不再手搓。
- prettier（`~/.dsh/tmp-mops/pf.json`：2 空格、无分号、单引号、140 列、trailingComma all）：
  `src/*.js` **全绿**。（`test/` 目录仍有 31 个历史文件不合格式 —— 那是 0.13.0 之前
  就存在的存量，本轮未动，避免把数十个无关文件混进 diff。）

#### 8. 第二轮死代码审计（audit-f，只读）与其 top-5 落地

用户追加要求「继续优化，看看还有多少死代码，还有劣质代码」。`audit-f` 出只读清单
（`design-demos/deadcode-lvl2.md`，626 行，gitignored），定级 **P1 × 8 / P2 × 14 /
P0 × 0（限审计维度）**，预计可减 140~175 行。落地 top-5（另由 Lead 补 5 条真执行锁
`test/audit-lv2.test.js`）：

| # | 项 | 改前 → 改后 |
|---|---|---|
| 1 | `__resolveSource` 纯写不读（1 声明 + 9 赋值，0 读取） | 删进程级变量；原因改随 `diag` 出参进 `withResolveDiag` → **拼进 OpsError 消息**（不改 status、幂等、成功路径零字符串） |
| 2 | 三套「读响应体 + 校验 + 转文案」写法 | 抽 `readOpsJson` / `errText` / `opsError` 单点 → 写操作 500 **不再只报 `HTTP 500`**，能报出服务端 error 文案 |
| 3 | 6 处 `openSession` 静默吞错 | 统一 `safeOpenSession(id, where)`，失败**无条件 `console.warn` 带调用点**（原先 5 处 `catch {}` 全吞，`afterWrite` 那处还只在 `__MOPS_DEBUG` 下才 warn） |
| 4 | `hit.all` / `dupByMessageId` 生产 0 读者（「双索引」第二轮残留） | 删字段 + 同步 `seqOfNodeKey` doc；`test/surface-visibility.test.js` 原来锁的是**手抄副本**（假绿灯），改成真执行面 |
| 5 | 宿主 CSS module hash 散落 8 处（跨版本最脆依赖） | 抽 `HOST_CLS` 单点常量 + `ensureActionsHost()`；**红线**：`assert.match(src, /xzv4MW_actions/)` 类形状锁同步改成「常量值正确 + 被消费」，否则抽常量后仍绿 → 锁强度悄悄退化 |

第 5 条的红线是本轮实际发生的事：抽 `HOST_CLS` 后立刻有 3 条测试变红（形状锁没跟着改），
Lead 当场按「锁常量值 + 锁消费点」重写，并补变异验证（把 hash 字面量塞回消费点 → 测试必须红）。

#### 9. 0.26.1 · 审计 top-5 收尾（含 4 个「先假绿、修锁后才红」的实收）

top-5 落地由 `cleanup-h` 完成（工单 `task-8`），Lead 补强回归锁并修了 2 处它自己的错。

| # | 项 | 关键成果 | 变异验证 |
|---|---|---|---|
| 1 | `__resolveSource` 删净 | 代码引用归 0；原因经 `diag` → `withResolveDiag` **真进 OpsError 消息**（3 处失败出口），成功路径零字符串 | 还原 2 处 `throw` → 端到端红 1 条 |
| 2 | `readOpsJson` / `errText` / `opsError` 单点 | 9/13/13 处消费；修掉「写操作 500 只报 `HTTP xxx`」 | M6/M7/M10 各红 1~2 条（M6、M10 **首次假绿**，加形态锁后才红） |
| 3 | `safeOpenSession` | 6 处吞错统一，失败必 `console.warn` + 带点位标签；裸调用只剩 1 处 | M4/M8 各红 1 条 |
| 4 | `hit.all` / `dupByMessageId` | 生产删净；`test/surface-visibility` 从**手抄副本**改成**抽生产实现真执行** | M3 + SV-M1/M2/M3 红，其中 **SV-M3 是存活变异**（丢 `turn` 字段 9/9 全绿），已补双向锁 |
| 5 | `HOST_CLS` + `ensureActionsHost` | hash 单点（只收真有消费的 2 个，另 2 个判为不值得收 —— 收了就是新死配置）；**修出真 bug**：原版会造两排按钮 | M5（首次假绿）/ M2 红 |

**这轮最有价值的不是删了多少行，而是抓到 4 个「测试看着绿、其实什么都没守」的地方：**
1. `MO_SEL` 的形状锁只验**求值结果串** —— 有人把选择器改回字面量，串一模一样，测试照样绿。改为「声明语句必须消费 `HOST_CLS.actions`」。
2. 只统计「消费点数量」挡不住**漏改一处** —— 退回一处旧写法后总数仍 ≥9。改为按代码形态**封顶**（内联写法只许 1 处，且必须写清那 1 处为什么例外）。
3. `seqOfNodeKey` 的 `turn` 可选字段**没人守** —— 丢了它，回合 chrome 会被当成普通消息（拿 chrome 的 seq 去查 shadowed 集合，判据错位）。补正反双向断言。
4. `ensureActionsHost` 抽出来时发现**真 bug**：`ensureBtn` 与 `ensureEditBtn` 各自只查宿主动作行，宿主没该行时**各建一个** `mopsUserActionsRow` → 同一条消息两排按钮（0.16.0「撑裂行高」同形态）。修法是「查宿主行 → 查自己上一轮建的行 → 才建」。

Lead 另修了 2 处 `cleanup-h` 自己的错误：`test/surface-visibility.test.js` 的加载期语法错误（模板插值写进单引号 → 整文件加载失败、全量掉到 470/464/2），以及 3 处 hash 形状锁失效。

**最终状态**：`npm test` **470 tests / 466 pass / 4 skip / 0 fail**（0.24.0 时是 364，净增 106 条）；
`prettier --check src/*.js` 全绿；i18n zh/en **102/102** 序列一致且 en 无中文；
真实 Chromium 全链路验证通过（编辑框 gap=8px 贴着消息、无遮罩、Esc 零副作用、
运行中铅笔可点而发送按钮禁用、官方 `session/prompt` 恰一次）。

### 0.27.0 · 回撤语义修复（真机复现 4 条）

用户上一轮的原话：**「你需要十分注意一下这个消息回撤功能，它存在大量bug和逻辑语义问题」**。
这一轮不再靠读代码猜，而是**先搭真机环境复现**：临时 DSH_HOME + 官方 web profile +
插件 symlink 源码 + 真实 Chrome/CDP，3 轮对话依次「回撤 → 恢复 → 再回撤」。

#### 1. 恢复出来的**提问**在界面上消失（最严重）

| 项 | 内容 |
|---|---|
| 现象 | 回撤到第二条 → 恢复该轮 → 页面上只剩「第二条回答」，**「第二条：帮我数一下」整段不见了** |
| 根因 | `replayEventData` 把 user/message 副本的 source 写成 `plugin:@240xu/...`。宿主 `messageDefinition.start` 只把 `source.kind === 'user'` 渲染成用户气泡，其它 kind 一律降级成 **context 注入**，收进「过程」折叠区（`data-chat-flow-kind="context"`，`height:24`，正文为空） |
| 修法 | 副本 source 改回 `kind:'user'`，用 `replayedFrom`（原消息 seq）自识别；`markCommitted` / `applyLiveCommitted` 排除带 `replayedFrom` 的副本，否则「恢复」会被当成「用户又说了话」→ marker 立即提交、dock 消失 |
| 附带 | 注入行（`time-context` / `tool-jobs` …）的重放**保留原 kind** —— 否则恢复会把「Time sampled while preparing…」伪装成用户发言（真实 643KB 会话实测：6 条重放里 2 条是注入行） |

真机复验：恢复后该行 `data-chat-flow-kind="user"`、`height:76`、正文完整；注入行仍是 context。

#### 2. dock 每行显示同一个 seq

`'#' + row.seq` 用的是 **marker 自己的 seq**，同一个 marker 的每个待恢复轮都显示相同数字。
真机三行全是 `#44`，用户无法判断「恢复到哪」。改为 `dockRowLabel(row)`：优先本轮 `upTo`
（`#13` / `#19`），只有整段行（无 `upTo`）才退回 marker seq。

#### 3. undo 会拿 marker / 注入行当回撤目标

`lastRevertable` 只判 `visible && !shadowed`。回撤落盘后**最后一条可见节点就是 marker 自己**
（system/message）→ `/undo` 必 409；注入行（`role:'user'` + `source.kind!=='user'`）同样被选中。
改为 `pickRevertTarget(rows)`：`visible && !shadowed && role==='user' && sourceKind==='user'`。

#### 4. 已被后一次回撤取代的旧 marker 仍可恢复 → 把已回撤内容放回来

| 项 | 内容 |
|---|---|
| 现象 | 回撤到第二条（M1）→ 再回撤到第一条（M2，区间覆盖 M1）→ dock 仍列出 M1 的待恢复轮；点恢复把「第二/三条」重放到会话末尾 |
| 根因 | 客户端 `activeMarkers` 不看 marker 是否已被遮蔽；服务端 `planRestore` 也没有「marker 是否仍是当前 surface 节点」的闸 |
| 修法 | 服务端 `supersededByMarker(fold, seq)`：存在更大 seq 的 replace marker，其**节点序遮蔽集包含本 marker 且集合 >1 个节点** → 409「先恢复后一次回撤」；客户端 `activeMarkers` 直接排服务端投影的 `superseded` |
| 为什么要求 `>1` | 历史上的「自噬 marker」（`startSeq===endSeq===前一 marker seq`、content 空）只覆盖 marker 自己，不代表用户又回撤了一次；此时恢复前一条恰恰是唯一挽回路径 |

变体测试里 `ab6f` 真实拓扑的 1197 正是被自噬 1205 覆盖 → 仍允许恢复（不得误杀可恢复性）。

#### 验证

- 单测：新增 `test/revert-semantics.test.js`（11 条，先红后绿）；全量 **482 tests / 478 pass / 4 skip / 0 fail**。
- 真实日志：643KB / 634 事件会话上跑「回撤 66 节点 → 全量恢复 6 条」，
  用**宿主自己的** `foldSurface` + `decodeSeqRanges` 复验：折叠通过、surface 120 节点。
- 真机：dock 标签 `#13/#19`、恢复后提问可见、失效 marker 不再出现在 dock、服务端 409 文案可读。
- 遗留（未改）：marker 的 notice 文案是用户可见中文（含 `seq N`），它同时**在模型 surface 上**
  —— AI 每次请求都会看到「[消息回滚] 已回滚到 seq 6（含）之后的 6 个节点」。
  这是数据层设计（replace 必须由 surface 事件承载）与 UI 文案耦合的结果，动它要连 D-3 告知一起改。

### 0.28.0 · 回撤重写第一步：就地编辑（删掉浮动编辑层）

用户原话：**「仔细打磨这个回撤……还有和这个相关联的那个修改并发送，仔细调研 dsh 代码，
现在这屎山堆得太厉害了，可以重写」** → 选定「就地编辑 + 模块化重写」（设计稿：
`docs/superpowers/specs/2026-11-28-revert-edit-rewrite-design.md`）。

#### 1. 先查宿主：浮层在当前版本是**必现不可用**

| 事实 | 依据 |
|---|---|
| 0.2.2-rc.5 的客户端 primitives **没有** `useAnchoredPosition` | 构建产物只导出 `useAnchoredMaxHeight`（`dsh-web-frontend/dist` 全文检索） |
| 插件当时的写法是 `primitives.useAnchoredPosition \|\| (() => null)` | 静默降级 → `pos` 恒 null → 面板永远停在测量态 |
| 真机证据 | 点铅笔后 DOM：`visibility:hidden; left:0; top:0; data-mops-measure="1"` 永久停留 —— **用户什么也看不到** |

同一轮调研确认的其它宿主事实：没有原生回撤/编辑 API（只能 `append` + `surfaceOp`）；
用户消息**没有**官方动作槽（只有 `conversation.chat.assistant-actions`），行内按钮只能
DOM 注入；官方 `InlineEditor` primitive 存在（Enter 保存 / Shift+Enter 换行 / Esc 取消）。

#### 2. 就地编辑（替换 `EditResendOverlay`）

- 铅笔点击 → 在这条消息自己的 `userRow` 里（气泡下、动作行上）就地展开编辑区；
  **不计算任何坐标**，宿主滚动/重排自然带着它走。
- 预填 `row.fullText`（`/messages` 的 `messageTextFull` 全文），绝不拿 snippet 顶替。
- Enter 保存 / Shift+Enter 换行 / Esc 取消 / Ctrl·⌘+Enter 保存；IME 组词中的 Enter 不提交。
- 保存仍走**唯一编排** `sendEditAndRevert`：POST /revert → 标遮蔽 → emitChanged →
  openSession → 官方 `sessions.prompt(..., 'queue')`。
- 失败语义：`stage:'revert'`（回撤没成功）→ 编辑区与文本原样保留并显示原因；
  `stage:'send'`（回撤已成功、发送被拒）→ 文本写回会话草稿并在输入框提示，
  不再依赖「浮层活过视图重建」的 sendOnly 状态机。
- 宿主重建消息块 → `rehydrateInlineEdit()` 按 `data-mops-seq` 把编辑区挂回新块，文本不丢。
- 删除：`EditResendOverlay` / `EDIT_EVENT` / `editSeatOf` / `EDIT_PANEL_*` / 浮层 CSS /
  `shell.overlay` 里的编辑注册，以及 `@deepseek-ai/dsh-client-ui-primitives` 依赖
  （package.json `dsh.client.external` 一并删除）—— 客户端 4719 → 4508 行（删浮层约 600 行、新增就地编辑约 390 行）。

#### 3. 服务端拆分

`ops-core.js` 里混着的 HTTP 信任围栏 / cookie 鉴权（约 260 行）拆到 `src/auth.js`；
`ops-core` 只做转出，既有导入面不变。`ops-core.js` 1461 → 1211 行。

#### 4. 验证

- 新增 `test/edit-inplace.test.js`（17 条，真 DOM：挂载位置 / 预填全文 / Enter / Esc /
  IME / 运行态 / 回撤失败保留 / 发送失败回草稿 / 重建重挂 / 旧浮层删除锁）。
  配套 `test/_dom.js` 极小 DOM 垫片；旧的 `edit-overlay-anchored.test.js` 删除，
  `pencil-edit-overlay.test.js` 只留契约与编排锁。
- 全量 **471 tests / 467 pass / 4 skip / 0 fail**。
- 真机（Chrome/CDP）：铅笔 → 编辑区出现在消息下方（截图见交接记录）、Esc 关闭零副作用、
  「Undo and send」→ 回撤 10 行 + 新消息入 transcript（本机未配模型，回合按
  `MISSING_CREDENTIAL` 失败，属预览环境预期）。

### 0.28.1 · 回撤/恢复逐项审计：贴条垃圾行、折叠预览、`/undo` 假绿

用户：「撤销了之后它会有一个恢复，但这个恢复明显有问题，就是那个恢复的展开框，
还有那个撤销的逻辑相关的代码是否干净？仔细审计」。逐项矩阵见
`docs/revert-restore-audit.md`。

**真机复现的贴条问题**（回撤一条用户消息后，展开框出现 4 行）：

| 现象 | 根因 | 修法 |
|---|---|---|
| `#35` / `#36` / `#37` 三行没有内容 | 恢复候选把注入行（`agent-instructions` / `skill-catalog` / `time-context` / `compact-checkpoint`）当消息 | 候选取「真实用户输入 + 助手回复」（`isReplayableMessage`），注入行计入 `skipped` |
| 折叠态显示 `[消息回滚] 已回滚到 seq 34…` | 头部预览取了 marker 自己的 notice | 改取第一条待恢复轮的纯内容（`dockPreviewOf`），不带行内 `(+n)` |
| 行文案 `#35 · #35` | 无文本轮的 preview 就是 `#seq`，又拼了一次前缀 | `dockRowText` 同值只显示一次 |
| 一条消息的回复被拆到下一行 | 分组按「遇 user 就开新轮」 | 改按 turn 号分组（`groupPendingTurns`） |
| 失败后坏行不消失 | 409 catch 里不重拉 | catch 里 `emitChanged()`，dock 重算活跃标记 |

**`/undo` 的假绿灯**：0.27 的 `pickRevertTarget` 要求 `row.sourceKind === 'user'`，
但 `fetchRows` 的行表**没有这个字段** → 生产环境 `/undo` 永远选不到目标，而单元测试
用手造行（带字段）全绿。现在行表由 `revertRowsOf` 单点构建（带 `sourceKind`，
以它为准过滤注入行），并补了「行表 → 选择器」的真执行锁。

**收尾单点**：`runUserRevert` 与 `/undo` 原先各写一遍
`mark → refill → notify → emitChanged → openSession → refresh`，且 `/undo` 回填失败静默。
统一走 `afterWrite(rawSid, msg, level)`；回填失败两条路径都 warn。

**合成 turn 的宿主壳**（「Completed in 1s」）：隐藏规则原先只挂在 dock 组件里，
dock 卸载/页面刷新后旧合成 turn 复活；现挂到取数路径（`fetchRows`），
真机刷新验证 4 个合成 turn 全部 `display:none`。

验证：**477 tests / 473 pass / 4 skip / 0 fail**；真机（预览 DSH + CDP）：
折叠预览为消息内容、展开 1 行、Restore 后副本出现在末尾、`/undo` 正常回填。

### 0.29.0 · 客户端模块化（4500 行单文件 → 11 个闭包片段）

用户原话：「现在这屎山堆得太厉害了，可以重写」。0.28.0 删掉了浮层、0.28.1 修完了
回撤/恢复语义，这一版动结构。

**为什么不是打包器**：宿主 client-modules 只加载**一个**模块文件
（`window.__ModuleLoader__.load({ id, factory })`），没有多文件入口。用 esbuild 要把
`require('react')` 这类宿主注入的 require 保持为外部依赖，产物还得手工包回 factory ——
为了「看起来现代」引入一个构建链，收益不抵风险。采用**闭包片段拼接**：

```
src/client/
  00-core.js        常量 / 小工具 / 消息读缓存
  10-i18n.js        zh / en 字典
  20-host-state.js  locale / sessions / inputActions / __t / 面板样式
  30-panel.js       操作面板（1279 行，最大一块）
  40-edit.js        独立编辑线的官方发送面 + 编排
  50-inline-edit.js 就地编辑
  60-session.js     分叉 / 草稿 / safeOpenSession / 通知
  70-revert.js      回撤目标 + 恢复贴条
  80-inject.js      DOM 注入 / 可见性 / 扫描
  85-sidebar.js     侧栏菜单注入
  90-apply.js       装配 + __test
```

- 片段是**同一个 factory 闭包里的顺序代码**（无 import/export，共享作用域），
  按文件名排序拼进 `src/client.js`；
- `npm run build:client` 重建，`prepack` 自动执行，tarball 里同时带生成物与片段；
- `test/client-build-sync.test.js` 锁「生成物 == 片段」，直接改生成物会立刻失败。

**同轮收尾**：
- 服务端恢复说明的停用文案抽成 `restoreDiscardText`，live 与磁盘路径共用（原先各写一份）；
- `docs/DECISIONS.md` 新增 D-7（恢复贴条按轮累计、面板不造第二个恢复入口）与
  D-8（marker / 恢复说明保持中文纯文本进模型上下文）。

验证：**479 tests / 475 pass / 4 skip / 0 fail**；真机（预览 DSH + CDP）：
拆分后客户端正常加载，5 个铅笔 / 5 个回撤按钮注入正常、贴条在、面板可打开、
合成 turn 隐藏生效。

### 0.29.1 · 实机 UI/UX 巡检：焦点归还、chevron 方向、live 恢复的窗口闭合 P0

**服务端 P0（与 0.11.3 同型，但 restore 侧当时没修）**

`opsRestore` 的 live 路径把 postamble（`step/end` + `turn/end`）同时写在成功路径和
catch 里。成功路径的第二个 postamble 被引擎拒（或 flush 抛错）时，catch 会把已经落盘的
`step/end` 再写一遍 → 日志变成 `step/end, turn/end, step/end, turn/end`，宿主读盘判
`step/end does not match an open turn and step`，**整份会话 corrupt**。
现在用「已写游标 + closed 标志」只补未写的部分；flush 也移到窗口闭合之后
（否则落盘日志里会留下一个开着的合成 turn）。`opsCommit` 早已是这套写法，
两条路径现在同构。

**同轮修掉的服务端漂移**

- `discard` 的 `restoredCount`：live 返回 0、磁盘返回 `replayable.length` → 统一为 0；
- `opsRestore` 为拿 `header.version` 二次全量读盘 → 复用首次读盘的 header；
- `plan.window` 死写入（全仓无读者）删除。

**实机 UI/UX 巡检（预览 DSH + Chrome/CDP，逐项改）**

| 问题 | 证据 | 修法 |
|---|---|---|
| Esc 关闭编辑区后焦点掉到 `body` | `document.activeElement` = BODY | `closeInlineEdit('close')` 把焦点还给铅笔按钮（发送成功/切换会话不还原） |
| 回撤成功后焦点掉到 `body`（那一行被重建） | 同上 | 成功后 `focusComposer()`，并把回填文本一起交回输入框 |
| 贴条 chevron 方向反了：折叠时朝上、展开时朝下 | 真机截图 + `transform: rotate(180deg)` | 折叠朝下（点它展开）、展开朝上（点它收起） |
| chevron 没有 `aria-controls`，展开列表没有 id | 属性探针 | 列表加 `dsh-message-ops-revert-list`，chevron 指向它 |

验证：**482 tests / 478 pass / 4 skip / 0 fail**；新增 `test/restore-live-close.test.js`
（3 条真执行：成功只闭合一次 / 核心写入失败只闭合一次 / postamble 被拒不重试）。
真机复验：Esc 后焦点回到铅笔、回撤后焦点在输入框、chevron 两态方向正确。

### 0.29.2 · 磁盘恢复路径的真执行锁

磁盘路径（store-miss / lazy-view）是自己分配 seq/time、拼一个 zstd 帧写下去，
和 live 的 `session.append` 完全是两套代码 —— 之前没有一条测试真正跑过它。
新增 `test/restore-paths.test.js`（3 条真执行，直接调 `_internals.opsRestore`，
只伪造「拿不到 sessions 服务」）：

- ① 真的落盘 notice（`restoresSeq` + `restoredSourceSeqs`）+ 两条重放 + 合成窗口闭合；
  副本 source：user 仍是 `user` 且带 `replayedFrom`，assistant 保留 `model`；
- ② discard：零重放、notice 带 `discarded`、`restoredCount` 与 live 同口径（0）；
- ③ seq 连续且与返回的 `eventSeqs` 一致（裸 zstd 写、无引擎校验兜底）。

同轮补一个 live/disk 字段漂移：磁盘路径的返回值原先没有 `discarded`（只有 live 有）。

### 0.30.0 · UI/UX 审计落地（子代理清单逐项改）

专家子代理对 `70-revert` / `50-inline-edit` / `30-panel` + 主题令牌做了逐行审计（含本机
宿主 0.2.2-rc.5 的 CSS/组件核对），本轮按清单改动。

**P0（会误导或损坏用户数据）**

| 问题 | 证据 | 修法 |
|---|---|---|
| 面板详情区在暗色下与底色同色（正文不可见） | `--dsw-alias-bg-secondary` 在宿主主题里 **0 命中**，回退 `#fafafa` 永远生效 | 改 `--dsw-alias-bg-layer-2` |
| 面板方向键导航把「全文」降级成 160 字 snippet，随后「从此条分叉」把截断文本写进新会话 | 键盘走只塞 snippet 的实现，鼠标走取全文路径 | 键盘改走 `pick`（取全文）；分叉前再 `loadPanelText` 一次，取不到就报错取消（新增 `panel.textFail`） |
| 编辑区快捷键说明写「Ctrl/⌘+Enter 发送」，实际 Enter 直接发送 | 最重的破坏性动作，误按即回撤 | 说明改为「Enter 发送 · Shift+Enter 换行 · Esc 取消」，与实现一致 |

**交互/可达性**

- 编辑区：`readOnly` 代替 `disabled`（保存中不丢焦点）；Esc 后焦点回铅笔；宿主重建块后
  焦点与光标一起恢复；发送被拒 → 焦点回输入框；铅笔 `aria-expanded`/`aria-controls`；
  同一条再点铅笔**同步**收起（不再等 `/messages` 往返）；错误行移到按钮上方；
  挂载点用铅笔自己的 `userRow`（批量 steering 块里不会挂错气泡）；宽度对齐气泡；
  `scrollIntoView` 保证按钮可见；焦点环用 business-primary（原先 `outline:none` +
  更浅的边框 = 没有焦点指示）。
- 贴条：运行中按钮 title 说明原因；无可恢复行不再渲染空列表；行文本/预览补 `title`；
  `restoring` 只在 `finally` 复位（重拉窗口内不能重复点）；区间行前缀改用 `seq a..b`。
- 面板：Esc 先清搜索词/先关确认层，再关面板；遮罩点击在确认态不关；切回收站/恢复时
  撤销「再点一次永久删除」的 armed 态（原先可跨操作残留一次点击即真删）。
- 视觉：遮罩改用 `--dsw-alias-bg-mask-1`；选中行不再硬编码蓝色；详情区只保留一层滚动。
- 死代码：删除浮层时代遗留的 5 个 i18n key、`slot.editNoText`、`.mopsPrivacyNote`，
  并更新对应测试；面板里过期的「浮层/点外面关闭」契约注释重写。

验证：**486 tests / 482 pass / 4 skip / 0 fail**；真机复验：编辑区焦点环生效
（business-primary + 2px 环）、Enter 提示、贴条行 title、面板 Esc 清搜索词且不关窗、
详情区单层滚动。

### 0.31.0 · 反馈通道与交互细节（审计第二批）

**最重要的一条：宿主 `window.__dshDevkit` 在本机 0.2.2-rc.5 上是 `undefined`（真机实测），
而 `notifyDone` 只走 devkit → 回滚/恢复/编辑失败在真实 UI 里**全部静默**。**
现在 devkit 缺席时自绘 toast：底部/顶部居中、4s 消失、最多 3 条、`error` 用 `role="alert"`。
第一版放在 `bottom:104px`，截图发现它正好压在 composer 的草稿文字上（用户输入被遮挡），
已改到顶部居中（`top:64px`），不再和输入框/贴条抢位置。

其余：

- 贴条：头部改成真 `<button>`（键盘可达、`aria-expanded`/`aria-controls`），chevron 降级为
  `aria-hidden` 装饰；无待恢复行不再渲染空列表；行文本/预览补 `title`；`restoring` 只在
  `finally` 复位（重拉窗口内连点会重复重放）；409 映射成「已被后续回撤取代」而不是静默摘行；
  计数为 0 时不再从「消息数」静默切换成「记录数」；折叠/展开字色层级修正；间距去掉 `-5px` 魔数。
- 就地编辑：Esc 挂到整块（Tab 到按钮后仍有效）；切会话时把改动写回**原会话草稿**
  （原先 detach 直接丢字）；保存中 `readOnly` 不丢焦点；宿主重建块后恢复焦点+光标；
  运行态随 `scan()` 刷新并把原因写进可见 hint；错误行移到按钮上方；铅笔 `aria-expanded/controls`；
  同一条再点铅笔同步收起；挂载点用铅笔自己的 `userRow`；宽度对齐气泡；`scrollIntoView`；
  焦点环改用 business-primary；会话运行中发送按钮的 title/hint 说明原因。
- 面板：409 锁存的 running 用 1s/3s/8s 有限重查自愈；四个写请求加 15s 超时（不再永久锁死）；
  错误同时显示在确认块内；删除会话的禁用原因写进弹窗；tabs 补 `role=tab`/`aria-selected`；
  搜索框 Enter/↓ 直接进列表；回收站恢复/切 tab 撤销「再点一次永久删除」；Esc 先清搜索再关窗；
  确认态点遮罩不关。
- 分隔线：`.mopsUserRevert:first-of-type` 实测 **0 命中**（宿主动作行第一颗是时间文本/复制按钮），
  改为注入时打 `data-mops-first="1"`，分隔线与间距真正生效。

验证：**502 tests / 498 pass / 4 skip / 0 fail**；真机复验 toast 出现且不挡输入框、贴条头部键盘
可达、`data-mops-first` 生效、分叉全文、Esc 语义。

### 0.31.1 · 修复 0.31.0 引入的面板崩溃（hooks 顺序）

0.31.0 给面板加「409 后有限重查」时，`useCallback` 被插到了 `useEffect` 回调体内部 ——
React 报 **#321 Invalid hook call**，宿主直接丢弃整个 `shell.overlay` 插槽，
面板点了**完全打不开**（控制台可见 `slot entry crashed in 'shell.overlay'`）。
单测全绿也发现不了（无 React 渲染），是靠真机控制台抓到的。

修法：把 `scheduleRunningRecheck` 移到组件作用域（`loadMessages` 之后）。
并发锁：`test/ux-batch.test.js` 新增「按括号配平提取每个 useEffect 实参，禁止其中出现
use(Callback|Effect|Ref|State|Memo|LayoutEffect)」——这类错误以后在 `npm test` 就会红。

验证：502 tests / 498 pass / 4 skip / 0 fail；真机复验面板可打开、tabs `role=tab`/`aria-selected`、
搜索框 Enter 后焦点进入列表。

### 0.32.0 · 专家组审计落地（服务端 + 宿主契约 + 客户端状态 + 测试质量）

五个只读子代理并行审计（服务端写路径 / 宿主事件契约 / 客户端状态机 / 实机 UI / 测试质量），
本轮按严重度修可安全落地的部分，其余进 backlog。

**服务端（srv-audit）**

- **P0**：`opsCommit` / `opsRestore` 的 live 路径在宿主动机非 idle（`maintenance` 也算
  `status==='idle'`）时**禁止**写合成窗口 —— 写完推不动 `lastTurn`，宿主下一轮重号，
  加载端关系闸会拒绝整份日志（会话打不开）。新增 `livePhaseError` 前置闸。
- 恢复失败路径也执行 `alignLiveTurnCursor`（preamble 可能已落盘）。
- `store-miss` 磁盘路径若宿主仍持有 `session.lock` → 409，不再盲写（宿主租约未释放时
  盲写会让宿主下一次 append 重号）。
- **外来 replace 事件不再被当成回撤标记**：宿主自己写 compaction checkpoint
  （`user/message` + `replace`）、系统提示改写、tool 改写；旧实现会把压缩前的整段历史
  当"被回滚内容"重放进上下文（压缩白做、上下文回涨）。`planRestore` / `isOwnMarkerEvent`
  / `restoreProgress` 统一加归属闸。
- 已全部恢复的 marker 再恢复 → 409（不再写"区间无可重放"的假说明并污染上下文）。
- `discard` 的响应字段与落盘一致（`restoredSourceSeqs: []`）。
- 尾部撕裂帧不再让所有读路由 500：与宿主同口径丢弃最后一帧。
- live revert/delete 拒绝以 `tool/result` 为目标（遮蔽它会让 tool-call 失去配对，
  下一次请求被 provider 拒绝）。

**宿主契约（host-contract）**

- **严重**：恢复时多条助手回答原本共用一个 `(turn, step)` —— 宿主 UI 以 `turn:step`
  作为消息 id，同一步只保留最后一条，**恢复后只显示最后一条回答**（静默丢显）。
  现在每条助手单独占一个 step（step/end + step/start），postamble 闭合最后一个 step；
  live 与磁盘两条路径一致。

**客户端（client-state / ui-ux-2）**

- 贴条：切会话先清空旧 markers/running/note（首拉窗口内不会列出并可操作旧会话的行）；
  恢复成功的 `.then` 加会话守卫（用户已切走就不 `openSession` 把人拽回来）；
  成功后本地先摘掉该行（重拉失败也不留死行）；`reqSeq` 闸只保留"已落地序号"
  （旧条件会把先发成功、后发失败的响应丢掉）。
- 面板：`loadMessages` 加会话守卫；恢复后重查的 650ms 回调加会话守卫；
  搜索词变化不再展示上一轮结果；非分叉成功清 `childId`；确认态顶部不再重复渲染错误。
- 编辑器：保存中不再 `disabled`（Chrome 会让它立刻失焦，焦点掉到 BODY 后 Esc 也失效），
  改 `aria-disabled` + 点击守卫。
- 贴条标签/预览光标改为 pointer（整行可点）；`font-weight:600 → 500`。
- 新增 `panel.textFail` 文案 + "所有 `t(...)` 字面量 key 必须存在"的静态锁；
  `panelEscapeAction` 抽纯函数并真执行测试；`fetchWithTimeout` 可注入实现并真执行测试
  （49ms 不 abort / 到点 AbortError）。
- 测试质量：修掉恒真断言（`assert.ok([slice])`）、静默跳过（`if (seqOf)`）、
  只锁旧条件的形状锁；`data-mops-first` 锁改成方向敏感（变异取反会红）。

验证：**513 tests / 509 pass / 4 skip / 0 fail**。仍待办（backlog）：恢复 notice/marker
的 `system/message` 正文会被宿主在下一轮改写成空（建议正文改 `[]` + 数据字段承载文案，
涉及 D-8 决策）；磁盘写路径串行化与拼写探测；面板 tabs 的 roving tabindex/tabpanel；
回滚后 turn-process/turn-tail 空壳行。

### 0.32.1 · 撤回「session.lock 存在即拒绝」的猜测

0.32.0 为防磁盘路径与宿主写句柄竞速，加过一条「store-miss 且 `session.lock` 存在 → 409」。
真机发现宿主崩溃后锁文件会残留（文件在、flock 已释放），这条会把**所有磁盘写永久 409**，
比它想防的竞态更糟。撤回：不做存在性猜测；正确互斥需要 fcntl/flock（Node 无内建），
在拿到真锁之前保持现状并在 README 记录限制。

验证：513 tests / 509 pass / 4 skip / 0 fail；预览会话日志（95 事件）经宿主
`restoreReleasedV4Artifact` 复验 **HOST ACCEPTS**。

### 0.32.2 → 0.33.3 · 专家组第二轮（7 位并行）

这一轮按「宿主契约 / 服务端 live / 磁盘 / 客户端 / 真机 UI / 安全 / 性能」七条线并行审计，
落地了会**损坏会话文件**、**越权**、**模型上下文污染**的三类问题。

**0.32.2 客户端**
- `data-mops-busy` 只写不清（0.32.0 回归）：一次 409 就让该行回撤按钮永久禁用；
  改为整条写链 `finally(release)` 同时摘 busy 并重算 enabled，补外层 catch。
- `/undo` 不校验缓存会话：切会话后首次取数失败时会把 A 的 seq 写到 B；补 `cache.sid` 闸。
- 就地编辑/行内回撤//undo//redo/dock 恢复全部补 15s 超时（原仅面板有）。
- 面板详情在 `/text` 失败时用 `detailState='snippet'` 明示「只是前 160 字」。

**0.33.0 说明正文退出模型上下文（D-8 修订）**
- 宿主 `SystemPromptProjection` 把**每条** `system/message` 当系统提示节点：notice 会诱发
  重复 prompt、marker 会被改写成空。marker/notice 的 `message.content` 改为 `[]`，
  正文放 `data.text`（+ `data.opsMarker` 正向身份）；读侧回退 `data.text`。
- marker 身份从「有 replace 就算」收紧为「opsMarker 或正文前缀」：宿主系统提示改写
  （语料 227/234 条）、compaction checkpoint、user rewind 不再被误判（修掉必 409 的死行）。

**0.33.1 磁盘与 live 写路径**
- 撕裂尾后继续 append 会让残字节与新帧拼成非法帧界（整份日志不可加载）：写路径对
  tornTail / 完整帧内撕裂行一律 409，读路径只丢真正不完整的半帧（完整帧后的 1–3 字节
  残魔数不再连带丢掉最后一整帧）。
- 磁盘 read→plan→append 进 per-logPath 串行队列并在锁内重读：并发写不再产生重复 seq。
- v3 日志拒绝磁盘写（v3 要求 plugin source，写一次就让 v3 校验器拒绝整份日志）。
- live 失败路径补 turn 游标对齐（commit 原先只闭合不推进 → 下一轮重号 → 整份日志拒读）；
  restore 只在真的开过窗口时推进；`flushSessions` 改为 `await` + 吞 rejection
  （fsync 失败原会变成 unhandled rejection 打死进程）。

**0.33.2 恢复语义 + 安全 + DoS**
- 恢复副本（`replayedFrom`）不再一律排除出候选：「回撤→恢复→再回撤→恢复」
  不再丢掉用户提问（真机 P1：只剩 assistant 的孤儿回答）。
- 零候选 marker（只遮蔽 tool/注入行）不再被 complete 闸 409，restore/discard 都能停用；
  已全部恢复的 marker 仍允许 discard。
- 损坏 marker 的数值回退受 `MAX_SPAN=1e6` 约束（原本可把 `/messages` 卡死 8s+）。
- `message_ops` 工具新增与宿主 session 工具同口径的授权：调用者 cwd 必须等于目标会话
  `header.cwd`，无 workspace 绑定 → 403（此前任何模型/子代理可跨 workspace 读改会话，
  且 `node:fs` 写入绕过沙箱）。工具 `list` 不再回传 shadowed 原文。
- HTTP 围栏优先复用宿主 `Connection.requestRejection`（trustedHosts/BrowserAuth 同一判据）：
  经 `--trusted-host` 暴露的站点不再整站 403。`upToSeq` 严格整数；JSON 响应 `no-store`。

**0.33.3 真机 UI（62 张截图审计）**
- 面板随会话切换自动关闭（此前界面已是 B、面板仍对 A 执行写操作）。
- 面板动作错误与加载错误分开：409 横幅不再被 1s 后的静默重查清掉。
- 就地编辑超时走本地化文案；贴条标题改为「N 轮待恢复（共 M 条仍被回撤）」。
- tabs 补齐 APG（`aria-controls`/`role=tabpanel`/roving tabindex/方向键）。

验证：**539 tests / 535 pass / 4 skip / 0 fail**；新增磁盘硬化、live 失败对齐、
恢复边界、工具授权、副本恢复五组真执行测试。已知限制：跨进程写同一会话仍依赖单宿主
假设（插件不参与宿主 flock）；删除会话后的侧栏失效受宿主 session list 约束。

### 0.34.0 · 服务端写编排层 + Unarchive 保护

- 新增 `src/ops-write.js`：commit/restore 的语义脚本（replace / notice / replay / advance）
  与 `materializeDisk` 单点物化 —— seq/time 分配、窗口开合、多助手独占 step 只有一份实现。
  磁盘路径已收敛；live 路径下一轮接同一份脚本。
- 注册 `workspace/session-unarchiving`：回收站里的会话不能被官方 Unarchive 放出
  （文件可能已移走），插件自己的 Restore 正常放行并恢复 pin。

### 0.34.2 · live 路径接入同一份写脚本

- 新增 `applyScriptLive`：commit/restore 在 live 引擎上由与磁盘**同一份语义脚本**驱动，
  seq/time 由引擎分配、replace 仍走 `applySurfaceReplace` 的拼写探测；窗口开合
  「要么没开、要么恰好闭合一次」，失败时内部先闭合再抛出。
- 新增 live/disk 逐事件 parity 测试（commit / 恢复多助手 / discard）。

### 0.35.0 · live 会话内存派生（写后首屏不再重读全量日志）

- 新增 `deriveFromEvents` / `deriveFromLive`：`/messages`、`/search`、`/text` 在会话
  仍在宿主内存时直接用 `session.log` 派生（WeakMap 按事件数组 + 长度失效），
  写路径落盘后的首屏不再对 131MB 日志做全量解压+解析。
- 基准（100k 事件 / 4.2MB，冷进程）：disk 770ms → live 286ms；收益随单事件体积增长。
- 磁盘文件损坏时 live 路径仍可服务（新增测试锁定「不读盘」）；无 sessions 服务时退回文件缓存。

### 0.35.2 · 写路径缺陷修复（对抗审计）

- 失败闭合按**实际打开的 step**（`state.stepOpened`）而不是脚本 finalStep；否则中途失败会写出
  宿主拒绝的 `step/end`，整份日志不可加载。
- 窗口未打开时不再写任何闭合事件。
- 空重放通知非 discard 恒写 `restoredSourceSeqs: []`，避免 restoreProgress 判 legacy 后永久 409。

### 0.35.3–0.39.7 · 真机迭代（逐条证据见 `docs/revert-restore-audit.md` §11）

| 版本 | 变更 |
| --- | --- |
| 0.35.3 | 磁盘写入统一编排 `runDiskWrite`（锁内重读 → 断言 → 规划 → 物化 → 追加） |
| 0.35.4–0.35.6 | 回收站恢复的 unarchive 三连修：精确 id 才能 unarchive、宿主 `unarchiveSession` 对未知拼写静默 no-op、最终走「先查 archived 集合再校验」并移除会打死宿主 RPC 的 `workspace/session-unarchiving` 监听 |
| 0.36.0 | `message_ops` 工具支持 `upToSeq`（按轮恢复） |
| 0.36.1 | 10 条路由契约测试（405/415/400/404/响应头/空回收站） |
| 0.36.2 | 贴条恢复遇 404 摘行并隐藏（会话被外部删除后不留死按钮） |
| 0.37.0 | 客户端组件真执行测试基建 `test/_render.js`（极小 hooks 运行时，dock/面板可 mount、点按、断言） |
| 0.37.1–0.37.2 | 宿主 0.2.3-alpha.3 兼容：校验器路径自动探测、peer 范围、重放形状真执行校验、headless 真机 revert/restore 全通过 |
| 0.37.3–0.37.4 | 工具注册容错路径修复（inject 命名空间无 `.get`）；services 经 inject 预捕获（`service captured: sessions/agents`） |
| 0.37.5 | 未打开会话的确认/回收站标题退回「首条用户消息」 |
| 0.38.0 | `opsError` 挂 HTTP 状态（0.36.2 的 404 分支此前是死代码）；头栏按钮/折叠/404/409 真执行用例 |
| 0.39.0–0.39.7 | 贴条 discard 入口、404 闸门用 `reason.status`、标题兜底只读前缀、读路径统一超时、host-services 收敛（D1）、闭合失败上报（D2）、引擎拒绝映射 409、restore/discard 幂等 |

### 0.40.0–0.40.4 · 服务端审计 P1/P2 修复

| 版本 | 变更 |
| --- | --- |
| 0.40.0 | 恢复改为「先重放、成功后才记账」：中途失败不再谎报全部恢复（旧行为会让剩余消息永久 409） |
| 0.40.2 | live 写路径串行化 + 进程内「读自己刚写的」：并发 restore 不再双写副本 |
| 0.40.3 | 按会话写锁：回收站 delete/restore/purge 与 commit/restore 互斥（并发双 delete 不再回滚对方 archive 墓碑、不留 ghost 条目） |
| 0.40.4 | `/messages` 回 `frames`/`partial`（大日志可提示读取成本）；撕裂尾告警按文件去重 |

### 0.41.0–0.42.0 · 宿主契约与回收站生命周期

| 版本 | 变更 |
| --- | --- |
| 0.41.0 | 磁盘写只接受明确的数值 v4（无 version / 字符串 "4" 的日志一律 409，避免写出 v3 形状 marker 进模型系统提示） |
| 0.41.1 | 围栏适配宿主 `connection.admit`（0.2.2+ 移除 `requestRejection` 后 `--trusted-host` 不再整站 403） |
| 0.41.2 | 查询/请求体严格化：`seq`/`limit` 只接受纯整数、`discard` 只接受布尔 |
| 0.41.3 | 不存在的 seq → 404（与 `/text` 口径一致）；存在但不可见/非消息仍 409 |
| 0.42.0 | 回收站生命周期：过期清理不再误删 `moving` 孤本；损坏清单条目以 `corrupt` 可见/可按 id purge；面板隐藏异常态「恢复」并显示说明 |

### 0.43.0–0.44.0 · 审计收尾与性能

| 版本 | 变更 |
| --- | --- |
| 0.43.0 | 标题口径对齐宿主 `session/title` 事件（取最后一条，零额外读盘） |
| 0.43.1 | 元数据清理/恢复失败不再静默：delete/restore 响应带 `warnings` |
| 0.43.2 | 错误体不泄露内部信息（500 只说 internal error；剥掉 `[resolve: …]` 诊断） |
| 0.44.0 | **写盘后增量接管派生缓存**：写后 `/messages` 零读盘（137MB 会话 19.5s → 毫秒级），与全量重建逐字段等价；不可等价输入 fail-closed 退回全量 |

### 0.45.0 · 写入单点不变量

会话写入只允许两条入口（磁盘 `runDiskWrite → diskAppend`、live `runLiveScript →
applyScriptLive`），replace 语义由 `applySurfaceReplace` 唯一拥有。旧 parity 基线
`ops-core.applyRestore`（第三条直写路径、生产 0 调用）已迁到 `test/_legacy-apply-restore.js`；
新增静态门 `test/write-entry-invariant.test.js` 锁住「谁可以写」的白名单。

### 0.46.0–0.46.1

| 版本 | 变更 |
| --- | --- |
| 0.46.0 | 消息详情区分「取消」与「读取失败」：写操作作废了在途 `/text` 请求时不再误报失败（保持读取态并自动重取一次），超时用专用文案 |
| 0.46.1 | **P0**：宿主 0.2.3 服务隔离使 `connection.admit` 抛错，旧代码把异常当拒绝 → 全站 401。现降级到静态围栏（回环 + same-origin + BrowserAuth）：真机 `GET /messages` 200、`POST /revert` 200、`POST /restore` 200 全部复验 |
| 0.46.1 | 围栏在 `admit` 抛隔离错误时降级到静态围栏（不再全站 401） |
| 0.47.1 | 新增 `config.trustedHosts`：0.2.3 + `inject=[]` 时部署方可显式声明可信 Host（同源 + BrowserAuth cookie 条件不放宽），非回环站点重新可用 |

0.47.1 时规模：**744 tests / 740 pass / 4 skip / 0 todo / 0 fail**（`npm test`）。

基准：`npm run bench:incremental`（离线合成事件，可复现增量派生成本）；CI 每次在
Node 22/24 上跑 20k 事件档并设 200ms 宽松上限（本地 revert 批 1.5ms / restore 批 1.9ms，
全量重算 49ms 是增量合并的 14.4×）。冷读路径的组件成本可用
`npm run bench -- <会话日志路径>`（需设 `DSH_HOME`）复现。

0.48.0 摘要生成改为「边扫描边折叠、凑满上限即停」：`listMessages` 在 20k 事件 / 9.1MB
文本的会话上从 **132ms → 43ms**，冷 `/messages` 从 528ms → 473ms；新旧实现逐字符等价
（12000 组随机对拍 + 真实语料 5892 行 0 差异）。

真机验证记录见 [`docs/verification/`](docs/verification/README.md)（环境基线、复核手法、
每轮逐项判定与证据）。最近一轮：0.46.1 在宿主 0.2.3-alpha.3 上的 P0 修复复验（9 项 PASS）
与大日志增量派生实测。

性能实测（0.46.1 HEAD，宿主 0.2.3-alpha.3，20161 事件 / 632 帧 / 解压 28.19MB 会话）：
冷读 598ms、缓存命中 41/35ms、**写后首读 39ms**（约冷读 1/15）；写后把日志
`chmod 000` 仍能 200 返回（证明只 stat 不读盘）；重启后全量重建与增量派生结果
`JSON.stringify` 严格相等。

### 写操作幂等（`opId`）

所有写端点（`revert` / `delete` / `restore` / `stage/commit` / `session/delete` / `session/restore` /
`session/purge` / `session/delete-batch` / `session/restore-batch` / `session/purge-all`）都接受一个可选的
`opId` 字符串：客户端为**每个用户动作**生成一个，重试时复用同一个值。

- 命中（同一 opId 已成功执行过）→ 直接返回首次结果，附 `idempotent: true`，**不再执行第二遍**；
- 只缓存**成功**结果：失败照常重试（这次可能就好了）；
- 进程内 LRU（512 条 / TTL 10 分钟）：进程重启后重试会真的再执行一次（安全方向：最坏多写一次，绝不返回错结果）。

用途：「写已成功但响应丢了」（15s 超时 / 断连 / 宿主卡顿）时用户再点一次不会再写一条 marker；
`/restore` 尤其重要 —— 重复执行会追加两份重放副本。

### 配置项（cordis.patch.yml 的 plugin 配置）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `trustedHosts` | `[]` | 反代/`--trusted-host` 部署时放宽来源判定（0.61.0 起只作记录，宿主负责准入） |
| `maxLogBytes` | 64MB | 全量读盘上限（1MB–1GB）；超限的会话走只读尾窗 |
| `lockWaitTimeoutMs` | 10000 | 同会话写排队上限（0–300000；0=不限） |
| `exposeAgentTool` | `false` | 是否向模型注册 `message_ops` 工具（默认关闭） |
| `exposeSessionDeleteTool` | `false` | 是否向模型注册 `workbench_session_delete` 工具（0.77.1 起；默认关闭） |
| `stageCommitDelayMs` | 10000 | 待提交回撤的**自动提交**延迟（0–120000；**0 = 不自动提交**，只靠「立即提交」按钮与发消息前的 `agent/pre-step`） |

## 0.80.36 变更摘要

- **移除右下角错误胶囊（用户反馈）**：`TrashChip`/`TrashSidebarShortcut` 在读取失败且 `entries=0` 时直接返回 `null`，
  不再渲染「回收站读取失败」/`Trash failed to load` 文案；已有旧 entries 时刷新失败只保留普通 `回收站 · N` 入口，
  不显示 stale class / `data-stale` / 红色 `!` 警告 / 错误详情；后台 10s 自动重试与 5min 兜底/回焦刷新逻辑保持不变。
  删除 `chip.trashLoadFail`（zh/en）与 `.mopsTrashStale`/`.mopsTrashWarn` 死 CSS；更新相关测试为「零条目失败隐藏 +
  静默重试恢复后出现」「旧条目失败无警告/错误态」。
- **消息操作面板重设计**：所有视口统一为居中的悬浮卡片（不再右侧贴边抽屉/小屏全屏）：
  - scrim `align-items:center; justify-content:center; padding:20px; backdrop-filter:blur(6px)`；
  - `.mopsPanel` `width:min(600px,calc(100vw - 32px)); max-width:600px; height:min(720px,calc(100vh - 32px));
    max-height:calc(100vh - 32px); border-radius:18px; overflow:hidden; border; shadow`；
  - ≤560px：scrim padding 12px，panel `width:calc(100vw - 24px); height:min(720px,calc(100vh - 24px));
    border-radius:14px`，detail max-height 40%；桌面/移动都保留外边距与圆角；
  - 移除 0.71 右侧抽屉规则（`flex-end`/`height:100%`/`border-left`/`mopsSlideIn`）、720/760 全屏规则及头部/底栏
    特殊圆角；保留 mopsRise/mopsFade 与 prefers-reduced-motion。
  - 更新 `panel-layout.test.js` 与 `client-panel-a11y.test.js` 断言新卡片尺寸/边距/圆角/非全屏。
- **真机核对（隔离 0.3，当前工作区 tarball）**：桌面 1905×2053 面板 x=651.5 y=665.5 w=602 h=722（居中，radius 18px）；
  375×812 面板 x=12 y=45 w=351 h=722、right=363 bottom=767、scrollWidth=375 无溢出；截图目视桌面/移动均为
  干净悬浮卡片（非全屏）。
- 全量 **2108 tests / 0 fail / 0 skip**（约 67.5s）；`verify:quality` 376 files 0/0；三闸、bench 14/14、宿主契约全绿。

## 0.80.35 变更摘要

- **门禁性能断言稳健化**：`code-quality-gate-32.test.js` 全仓扫描耗时阈值由 6s 放宽至 9s（独立 CLI 约 2–3s，
  高并发测试/并行扫描时曾近 5.9s）；不削弱正确性断言。
- **最终稳定性复核**：Node24 全量 `npm test` 2110 tests / 2110 pass / 0 fail / 0 skip（64.3s）；Node22.20 全量
  `node --test "test/*.test.js"` 2110 pass / 0 fail / 0 skip（70.9s）；`verify:quality` 376 files 0 error/0 warning；
  三闸 PASS、bench 14/14、宿主契约 74/74×2 + 模拟 CI 75/75×2 + 4/4。
- **0.80.32–35 整洁性汇总**：新增 `verify:quality` 门禁（63→376 文件，语法/未使用 import/未使用顶层声明/debugger/TODO/
  /tmp/eval/console 白名单/SVG data-URI/aria-hidden/i18n 死 key/死图标/TRASH_PATH 重复）；拆分 `http-body.js`/
  `private-dir.js`、统一 `sourceExpansionBudgetError`/`purgedChildrenNote`、删除服务端与客户端 6 个死 helper/3 个测试死
  声明/121 测试文件 118 个未使用 import；`engines.node` 对齐 `^22.15.0 || >=23.8.0`（zstd 官方版本证据）；
  `TRASH_PATH` fill 改名 `TRASH_FILL_PATH`；xproc 测试 mode 断言改为相对写入模式。
- 残余：test 门禁仅 unused-import（不扫死声明/其它规则）；客户端片段未纳入门禁语法/死代码扫描（由生成物 build-sync
  保障）；`focusComposer`、基础/覆盖样式块、merged 独立 IIFE 重复 helper、`__MOPS_*` 全局桥接、`LOG_*` 副作用夹具
  按理由保留；Node 22.15–22.19 未本地实测。

## 0.80.34 变更摘要

- **测试文件整洁性**：用 `scripts/lib/scan-js.mjs` 词法扫描 `test/*.js`（含 `_*.js`）并对候选人工核对后，清理 121 个文件：
  118 个测试文件删除未使用 import（默认 `os` 110 处、`fs` 5 处、`path` 3 处；命名绑定 `flat`/`captureTimers`/
  `mountClient`/`isDeepStrictEqual`/`planNoticeWindow`/`browserAuthPayload` 等 7 个）；删除 3 个纯死顶层声明
  （`log-index-cache` `stripTime`、`storage-p2` `titleOfRow`、`contract-hardening` `clientFlat` 及其失效 `flat` import）。
  保留 `error-surface` 的 `LOG_OK/LOG_CORRUPT/LOG_LIVE` 与 `session-lock-timeout` 的 `LOG_ROUTE`（初始化器 seed 写盘有副作用）。
- **门禁扩展到 test/**：`verify-code-quality.mjs` 扫描范围加入 `test/**/*.js`，但测试只跑 `unused-import`（不延伸
  unused-declaration/debugger/TODO//tmp/eval/console/SVG/i18n，避免 fixture 误报）；test 文件不参与跨文件使用表、无 import
  的文件不 tokenize。当前 **376 files / 0 error / 0 warning**，约 2.5–3.1s；`code-quality-gate-32` 新增 test 目录负样本
  （unused-import 报错、fixture 规则不延伸），复用 `iso-qg32-` 前缀。
- 验证：全量（带 DSH_HOST/DSH_040_HOST）2110 tests / 0 fail / 0 skip（agent 无 env 运行时有 29 条件 skip，带环境 0 skip）；
  `verify:quality` PASS；三闸、bench 14/14、宿主契约 74/74×2 + 模拟 75/75×2 + 0.4 兼容 4/4。
- 残余：门禁 test 扫描不检查 test 内死顶层声明/其它卫生规则；gate 性能断言阈值 6s 在极端并发下可能贴近；`LOG_*` 夹具
  保留写盘副作用；`focusComposer` 等保留项同 0.80.33。

## 0.80.33 变更摘要

- **engines.node 对齐**：官方发布说明 Node 23.8.0 / 22.15.0 引入 `zlib` zstd（PR #52100），v22 zlib 文档标注常量
  `Added in: v22.15.0`；`package.json` 由 `>=23.5` 改为 `^22.15.0 || >=23.8.0`（覆盖 Node 22.15+ 与 23.8+，排除缺
  zstd 的 23.0–23.7，与 CI 22/24 矩阵一致）；README 运行时要求与 `src/session-file.js` 头注释同步；`package-compat-range`
  测试增加 semver 判定（22.15/22.20/22.24/23.8/23.9/24.0/24.22 接受，22.14.9/23.0/23.7.9 拒绝）。本地 Node22.20/24
  zstd 压缩+解压 roundtrip 实测通过。
- **质量门禁扩展**：`verify:quality` 的 unused-import 覆盖全部扫描文件（src+scripts+bench）；新增
  `unused-declaration`（非导出、本文件/跨文件零引用且非模板/简写/导出的顶层 const/let/function）并抓到删除
  `bench/memory.mjs` 死声明 `copyCount`（实际使用 `requestedCopies`）；门禁测试 9→11；当前 63 files 0 error/0 warning，
  约 1.6s；Node22.20 测试通过。README 两处“当前规模”改为历史版本口径。
- **客户端死代码清理**：删除全仓零调用 `roleCode`（20-host-state）、`isComposerRegion`（60-session）、
  `findOpenSessionRow`（80-inject）、`uiPrefs`/`saveUiPrefs`/`postRestoreEntry`（87-trash-shared）及已移除设置分区的
  过时注释；`client-lock-busy` postWithLockRetry 调用计数 17→15；新增 `client-clean-33.test.js`（2 条，锁死 helper 不复活
  与保留接缝）；客户端 643 pass。保留 `focusComposer`（测试真执行/文档引用）、`.mopsRow`/`.mopsSearch` 基础+覆盖样式
  （属性互补非重复）、merged 两个独立 IIFE 的重复 helper（共享需改构建契约，收益低）。
- **测试稳健性**：`xproc-lock-fs-hardening` symlink 用例原硬编码目标 0644，本轮运行环境实际 umask 0 导致文件 0666
  误报；改为记录写入时 mode 并与操作后比较（不执行 chmod），9/9 pass。
- 残余：测试文件仍有约 60 处历史未使用 import 与少量可疑顶层常量未清理（fixture/客户端测试混杂）；门禁未扫客户端片段
  （由生成物 build-sync 保障）；Node 22.15–22.19 未本地实测（依据官方发布说明）。
- 集成全量 **2109 tests / 0 fail / 0 skip**（约 65.7s）。

## 0.80.32 变更摘要

- **静态代码质量门禁**：新增 `scripts/verify-code-quality.mjs`（零外部依赖，仅 Node 标准库 + 现有 scan-js 词法扫描器）与
  `npm run verify:quality`；支持 `--root/--json/--help`，退出码 0 通过/1 error/2 参数错；扫描 `src/**`、`scripts/**`、
  `bench/**` 63 文件（排除生成物 client.js/86-merged-clients.js）；规则：独立模块语法（node --check）、未使用 import
  （词法跳注释/字符串，覆盖 default/named/alias/namespace/template；`src/**` 与 `scripts/**`、`bench/**` 同规则）、
  未使用顶层声明（非导出、无本文件引用且无跨文件引用/模板插值的简单 `const/let/function`；不扫客户端源片段）、
  无 debugger/TODO 注释/运行时 eval/new Function/
  src 字符串 `/tmp`、裸 console.log 白名单（debug 出口/功能性启动日志）、SVG data-URI、客户端 SVG aria-hidden、
  i18n 死 key（panel.purgedDirect 禁用、panel.all 必留）、manager 死图标、TRASH_PATH 重复（warning）。当前 0 error /
  0 warning / 63 files；约 1.6s。新增 `code-quality-gate-32.test.js` 11 条（当前仓库正样本、各规则负样本、CLI flags、
  性能）；`clean-test-residue` 加 `iso-qg32-`。
- **Node engines 对齐 zstd 真实下限**：`engines.node` 由 `>=23.5` 改为 `^22.15.0 || >=23.8.0`
  （zstd 在 Node 22.15.0 / 23.8.0 引入，排除缺 zstd 的 23.0–23.7；与 CI Node 22/24 矩阵一致）；
  同步 README 运行时要求与 `package-compat-range.test.js` 范围断言；Node 22.20.0 / 24.22.3 本地实测 zstd 压缩解压正常。
- **整洁性清理与安全去重**：删除无引用 `test/_source.js blockOrThrow`、`src/ops-core.js` 未使用 import
  `computeShadowed`、`ops-core.js` 悬空 JSDoc、`errors.js` 复制粘贴重复 JSDoc；`bench/tail-cache.mjs` 删未使用
  `import os`；manager/delete 的 `TRASH_PATH` 改名 `TRASH_FILL_PATH`（与 20-host-state 描边几何区分，门禁 warning 清零）。
  抽取 `src/http-body.js`（index.js 与 merged/manager/index.js 逐字相同的 declaredContentLength/hasRequestBody/
  guardBodylessRequest/jsonDepthExceeds）与 `src/private-dir.js`（prefs.js/stage-store.js 逐字相同的
  ensurePrivateDir/tightenPrivateDir）；`sourceExpansionBudgetError` 单点化到 session-file.js 并由 ops-core.js 复用；
  `purgedChildrenNote` 由 session-trash.js 导出、session-batch.js 复用并删本地副本。净减约 160 行重复代码。
  语义不同的 `sendJson/sendFailure/readJsonBody/bodyError`（主/manager 错误包络不同）、`groupPendingTurns`、
  `isRealDirectory` 判定不合并，公共 subpath 导出保持不变。
- 集成全量 **2105 tests / 0 fail / 0 skip**（约 66.3s）。

## 0.80.31 变更摘要

- **收尾静态锁**：贴条展开 chevron SVG 补 `aria-hidden`/`focusable=false`（外层 wrap 原已有 aria-hidden）；新增
  `client-ui-invariants-0.80.31.test.js` 3 条：全部内联 `<svg>`（字符串/React createElement）必须 `aria-hidden="true"`、
  客户端无 `data:image`、无死 key `panel.purgedDirect`、0.80.28–30 的搜索图标/行宽/回收站窄屏规则保持。
- **0.80.28–0.80.31 汇总**：图标/UI 显示从静态审计到真机核对：搜索图标改 currentColor 内联 SVG、OpsButton 改
  `label-secondary`、贴条图标 14px+aria-hidden、动作行 SVG 共用常量、manager 死图标删除/CopyIcon 复用、小字标签与
  chevron 升对比度、color-mix 旧引擎 fallback、遮罩主题 token；深色 375 真机确认头部按钮/动作图标/贴条/编辑器/搜索图标
  正常，发现并修复 `.mopsRow` 375 溢出 6px、回收站 Delete forever 确认挤压文本列；回收站胶囊/面板/双确认/Esc 焦点
  真机核对；代码质量修复 debug 解析单点、CLI 错误处理、未使用 import、README 命令、死代码/图标清理，新增 20+ 回归测试。
- 集成全量 **2096 tests / 0 fail / 0 skip**（约 58.8s）。

## 0.80.30 变更摘要

- **0.80.29 修复复验**：0.3 深色 375 实测 `.mopsList scrollWidth=375=clientWidth`、`.mopsRow x=6 width=363 right=369
  <=375`（修复前 width=375/right=381）、`.mopsPanel` 0..375 无横向溢出；截图目视布局正常。
- **回收站真机（0.3 深色 375，隔离 home）**：API 把 fixture 移入回收站返回 200（trashId/deferred/archived）；
  Trash 胶囊 rect x=263.42 y=764 w=95.58 h=32 right=359 bottom=796（16px 边距视口内），文本/aria `Trash · 1`，
  图标 16×16 可见、色 rgb(249,250,251) on rgb(35,35,36)；点胶囊打开面板默认 Trash tab，条目行 width=375 right=375
  无溢出、Restore/Delete forever aria-label 完整；Delete forever 首次点击变 `Click again to delete forever`（aria 含
  cannot be undone），危险色文字 ~rgb(245,162,162)/边框 rgb(242,90,90) 可读；Esc 关闭后焦点回 `.mopsTrashChip`；
  浅色 375 面板对比/无溢出正常。未实际执行永久删除或恢复（保持隔离数据）。
- **修复**：Delete forever 二次确认按钮宽 183px 在 375 下把 `.mopsTrashMain` 挤到 ~75px（标题截断、meta 折 10+ 行、
  条目高度膨胀）→ 新增 `@media(max-width:520px){.mopsTrashItem{flex-wrap:wrap;align-items:flex-start}
  .mopsTrashMain{flex:1 1 100%}.mopsTrashNote{max-width:none;text-align:left}}`：窄屏主信息独占一行、操作换行。
  新增 `client-trash-layout-0.80.30.test.js`（1 条静态回归）。
- 观察：隔离 profile 无 API key 时删除当前会话后宿主 "Get started" 引导弹窗覆盖面板（宿主/环境行为）；胶囊约 1.5s
  后出现，未确认是否插件稳定延迟。0.4 未测；删除/恢复完整提交未做。
- 集成全量 **2093 tests / 0 fail / 0 skip**（约 61.5s）。

## 0.80.29 变更摘要

- **375px 深色真机复核（0.3）**：6 张截图核对会话页/贴条折叠展开/内联编辑器/面板/Trash 空态。发现插件真实缺陷：
  `@media(max-width:720px)`/基础 `.mopsRow` 同时 `left:0;right:0;width:100%;margin:0 6px`（border-box）→ 行 `x=6,width=375,
  right=381`，`.mopsList scrollWidth=381 > clientWidth=375`，日期贴死右缘。修复：新版 `.mopsRow` 覆盖 `width:auto`
  （left/right + margin 得 363px）。其余核对正常：头部 OpsButton 28×28 有独立图标/aria/title，深色与宿主相邻按钮一致；
  revert/edit 28×28 SVG 14×14 `currentColor`（暗色 rgb(173,178,184)）无双图标；贴条主图标 14×14/aria-hidden，展开
  chevron 14×14，折叠 304×36/展开 304×101 无溢出；编辑器 249×273、Cancel/Save 无水平溢出；面板搜索框 347×34、
  搜索图标 14×14 `currentColor` 垂直居中、关闭按钮 aria-label；Trash 空态可读、危险按钮边框 error token。
- **静态 UI 对比度/旧引擎兜底**（quality-29 报告）：`.mopsDetailMeta`/`.mopsDetailHint` 与 `.mopsRdChevron` 由
  `label-tertiary` 升 `label-secondary`；`.mopsIeText:focus` 焦点环、`.sdel-warn` 背景、`.mopsRow.on`/`.mopsTab.on .mopsTabCount`
  选中背景与 `.mopsDanger` 边框/背景均先写朴素 fallback 再 color-mix；`.ssm-overlay`/`.sdel-overlay` 使用
  `var(--dsw-alias-bg-mask-1,rgba(15,17,21,.42))`。新增 `client-layout-0.80.29.test.js`（4 条）先验证。
- **代码质量**：`DSH_MESSAGE_OPS_DEBUG` 解析单点化到 `host-services.js` 导出 `parseDebugFlag`/`debugEnabled`，`index.js` 复用
  （纯空白由开改关；其余 truthy/falsy 语义保持，`maybe` 等非 falsy 仍开）；新增 `code-quality-29.test.js`（4 条，先 RED）。
  删除 index.js 残留重复启动清扫注释。Node 22.20 实测 zstd API/压缩+解压 roundtrip 正常、相关测试 12 pass；`engines.node`
  已在 0.80.32 对齐为 `^22.15.0 || >=23.8.0` 并同步 README/test。
  死代码/export 扫描无零引用导出；无 TODO/FIXME/debugger；硬编码 `/tmp` 仅 bench fixture 数据。
- 完整真机暗色 375 下回收站非空/胶囊/侧栏入口/Delete forever 弹窗、0.4 页面、浅色复测尚未做（后续批次）。
- 集成全量 **2092 tests / 0 fail / 0 skip**（约 63.2s）。

## 0.80.28 变更摘要

- **图标/UI 显示修复**：
  - 搜索框图标由硬编码 `#8b8b90` data-URI 改为 `.mopsSearchField` 内的内联 SVG（`.mopsSearchIcon`，`currentColor` +
    `label-secondary`），深/浅主题跟随；移除 `.mopsSearch` background-image。
  - 会话头 `OpsButton` `color` 由 `label-tertiary` 改为 `label-secondary`，与相邻宿主图标按钮（#61666b）一致。
  - 回撤贴条恢复图标 15×15 → 14×14，并加 `aria-hidden`/`focusable=false`。
  - `80-inject.js` 的 revert/edit SVG 收敛为 `REVERT_ICON_SVG`/`EDIT_ICON_SVG` 共享常量（统一 `aria-hidden="true"`），
    移除重复内联字符串；槽与 DOM 注入共用同一常量。
  - manager client 删除未使用死图标 `ICON_TRASH`/`ICON_CHECK`/`TrashIcon`/`CheckIcon`；行内复制 SVG 改用
    `CopyIcon size=12`；`10-i18n.js` 清理无引用 `panel.purgedDirect`（`panel.all` 保留，`t('panel.'+key)` 动态使用）。
  - 新增 `client-icons-0.80.28.test.js`（6 条：搜索图标 currentColor/no data-URI、OpsButton 色、贴条图标 14+aria、
    共享 SVG 常量、manager 死图标/复制复用、i18n 清理）；更新 `pencil-edit-overlay.test.js` 兼容共享常量。
- **代码质量检查修复**：`scripts/update-ci-host-lockfiles.mjs` 捕获参数解析/执行异常（一行错误 + exit 2/1，不再裸堆栈）；
  删除 `src/index.js`（`liveAgentOf`/`pendingRestoreTurns`/`resolveDeleteConfirmation`）与 `session-data.js`（`rm`）未使用
  import（新增 `code-quality-28.test.js` 4 条含未使用 import 静态扫描）；README `npm run bench:derive`（不存在）
  更正为 `npm run bench --`。
- **真机审查（0.3 浅色桌面）**：用户消息行 `.mopsUserRevert`/`.mopsUserEdit` 各 1（无双图标），均 28×28、SVG 14×14、
  与宿主 Copy 同排对齐、aria-label/title 完整；面板标签/搜索/chips/详情正常；发现的头部按钮偏淡（label-tertiary）与
  搜索图标硬编码色已修。深色/375×812/0.4/贴条/编辑器/回收站/manager 真机视觉留待后续批次。
- 全量测试 2084 pass / 0 fail / 0 skip；`verify:i18n` warning 6→5（`panel.purgedDirect` 移除）。

## 0.80.27 变更摘要

- **审查修复 · 回收站路径校验**：`sessionsPathEscapeProblem` 的包含判断由 `rel.startsWith('..')` 改为
  `rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)`，根内 `..proj-iso27` 这类合法 project slug
  不再被误判逃逸；已存在目标除 symlink 外要求 `isDirectory()`，普通文件/FIFO 目标在 purge/restore 返回 409、文件/条目
  保留。`restoreTrashUnderLock` 已存在正常目录仍走原 `session directory already exists` 409。新增
  `session-trash-review-0.80.27.test.js`（4 条：pending purge 普通文件 409、`..proj` slug 正常 purge、restore 目标
  symlink/dangling symlink 409；`iso-st27-` 登记 cleaner）。TOCTOU（lstat 检查后 rename/rmSync 前替换父链）仍为
  已知残余，需目录 fd/openat2 才能彻底封死。
- **审查修复 · manager 批量刷新窗口**：`runBatches` 把 `await reload()` 移入 `try` 块（循环之后、finally 之前），
  单在途保护覆盖批量 API 与尾部 `/list` 刷新；刷新期间 `busy` 保持 `archiving`/`deleting`（按钮/确认弹窗保持禁用），
  完成后才清 selected/confirm/ack、显示 `batchResult` notice 并释放 pending；卸载/abort 仍跳过 reload 且不写挂载状态。
  新增 `client-bulk-27.test.js`（1 条：刷新挂起时保持「归档中…」禁用、不发第二批；刷新完成后恢复可操作）。
- 更新 0.80.26 报告措辞（父链 symlink/非目录或目标 symlink；目标非目录由 0.80.27 补强）。
- 集成全量待验证/发布后见 0.80.27 验证报告。

## 0.80.26 变更摘要

- **回收站/删除 symlink 逃逸（安全）**：`restoreTrash` 只校验回收站内 data 目录、未校验 `sessions/<slug>` 父链，沿父级
  symlink 可把恢复目录 rename 写穿到 sessions 根外；`purgeTrash(pending-move)`/`purgeExpiredEntry`/`sweepDeferredPurges`
  仅字符串校验目标，`rmSync` 沿 `sessions/<slug>` symlink 递归删除外部目录。修复：`session-trash.js` 新增
  `sessionsPathEscapeProblem()` 校验 sessions 根/父链真实目录/目标非 symlink，`pendingMovePurgeTargets` 发现 symlink/
  非目录抛 409（无绝对路径；purgeTrash 保留条目，过期/启动清扫捕获保留），`restoreTrashUnderLock` 恢复前校验父链与
  lstat 目标（dangling symlink 也 409）。新增 `session-trash-symlink-iso26.test.js`（3 条，先 RED 3 fail：restore 写入
  外部哨兵、purge 删外部哨兵、sweep 删外部哨兵）；聚焦 161 pass。`clean-test-residue` 加 `iso-st26-`。
  审计确认 `deleteSessionToTrash`/`purgeSessionDirect`/manager delete-core/`deleteProducedFile`/trashId/manifest/FIFO
  已有防护；sweep 启动期无会话锁、`recoverCorruptEntryInfo` 无 4MB 有界读、EXDEV cpSync FIFO 未回归列残余。
- **snippet/搜索片段 UTF-16 代理对**：`collapsedSnippet` 按 160 码元硬截断，`'a'.repeat(159)+'😀'` 产出末尾孤立高代理项
  （`/messages` compact、标题/恢复预览、尾窗 fallback 均受影响）；`searchSnippet` 命中窗口 ±45 与 158 截断可切坏
  代理对（孤立低/高代理项）。修复：`session-file.js` 截断点落在合法高+低代理对中间时回退一码元停止（文本自身孤立
  代理项保持原样）；`index.js` 新增 `snapSurrogateStart/End` 对窗口起止与 158 截断统一回退配对边界，片段 ≤160 且含
  命中词。新增 `server-search-26.test.js`（3 条，先 RED）；聚焦 145 pass。`clean-test-residue` 加 `iso-ss26-`。
  审计确认查询/参数/过滤/尾窗/HTTP 错误脱敏等既有边界均通过；重复参数取首值为既有语义。
- **manager 批量操作客户端并发**：`runBatches` 无同步 in-flight 标志，同帧双击/键盘重入可并发两遍 archive/delete；
  批量在途关闭设置页（卸载）不取消请求，迟到响应仍写状态并 `/list`。修复：`batchPendingRef` 单在途；共享
  `AbortController` 传入 `api`，卸载 abort 清 pending；每步前后检查 mounted/signal，仅挂载时结算写状态与 reload。
  新增 `client-bulk-26.test.js`（2 条，先 RED 2 fail：archiveCalls 2≠1、signal.aborted false）；客户端回归 650 pass。
  残余：manager `selected` 在列表刷新后未按现存行清理（其他标签页删除后旧选中 ID 可能仍被提交，404 计成功）；
  `deleteFilesOf` 卸载后仍可能 setDetails/reload；面板 restoreEntry/purgeEntry 无 sessionRef 守卫（当前 busy 阻塞，
  暂不可达）。
- 集成全量 **2069 tests / 0 fail / 0 skip**（约 61.7s）。

## 0.80.25 变更摘要

- **服务端文件读取安全**：① `readSessionFileAsync` 由检查后按路径 `readFile` 改单次 `fs.promises.open(LOG_READ_FLAGS)`
  + 同一 FileHandle `handle.stat().isFile()` + `fs.promises.readFile(fh)`，消除检查后重开读到未校验 inode 的 TOCTOU
  （同时保留既有读盘计数/慢读钩子）；② `readSessionTail` 遇 symlink 日志原返回底层 `ELOOP` 并泄露绝对路径 → 入口
  lstat 拒绝 symlink/非普通文件，`readFileRange` 把 ELOOP/ENXIO/EINVAL/ENOTDIR/EISDIR 统一映射 409 可操作文案无路径。
  新增 `server-read-iso25.test.js`（2 条，先 RED 2 fail：TOCTOU 读到 SWAPPED-B、ELOOP 路径泄露）；聚焦 234 pass。
  审计确认 `prefs.js`/`stage-store.js`/`xproc-lock.js` 已有 lstat/O_NOFOLLOW|O_NONBLOCK/fstat/有界读+tmp O_EXCL rename
  防护；host-meta 无直接文件 IO；`clean-test-residue` 加 `iso-sr25-`。
- **manager 归档并发**：`archive`/`unarchive` 未纳入会话写锁，与并发 manager delete 竞争时会话目录已删且归档集合已清后，
  挂起的 archive 又把已删 id 写回 `archivedSessionIds` 返回 200 留下归档墓碑 → 两条路由改包 `withSessionLock(id)`，
  与 delete-core/trash/commit 共用按会话 FIFO 锁；`archiveSession` 后若 registry 暴露 `archivedSessionIds` 且两拼写均未
  生效不再谎报 200，重试仍失败返回 `409 archive-not-applied`（原始错误仅日志）。新增
  `manager-archive-concurrency.test.js`（3 条：archive+delete 无墓碑、archive→unarchive 串行、静默 no-op 409；先 RED）；
  聚焦 184 pass。`clean-test-residue` 加 `iso-sm25-`。残余：跨进程仅日志写用 xproc 锁，目录删除/恢复无跨进程锁；
  `unarchive` 返回 sessionId 用请求拼写（无功能错误）；purgeAllTrash 与单条竞争时已移走条目记 failed 404 视为幂等。
- **客户端工具开关并发**：`toggleAgentTool` 快速连点/同帧触发会并发两个 `set-agent-tool`，旧响应覆盖新状态、
  `finally setAgentToolBusy(null)` 提前解锁；卸载后迟到响应仍写状态/弹 toast。修复：`agentToolPendingRef` 单在途、
  `agentToolSeqRef` 代次只应用最新响应、请求带 `AbortController`，卸载 abort 并清理递增代次。新增
  `client-toggle-25.test.js`（2 条：并发连点只发 1 请求；卸载 abort 且迟到不落状态；先 RED 2 fail）；客户端回归
  648 pass。残余：manager/delete 批量、列表/详情、prefs 保存、mergeXtab 重拉仅走查未逐一补测试。
- 集成全量 **2061 tests / 0 fail / 0 skip**（约 97s，高负载时段）。

## 0.80.24 变更摘要

- **服务端磁盘/FS 故障注入**：① `xproc-lock` `releaseLock()` 读取锁文件遇 EACCES 会抛错覆盖已成功写入的返回值（
  500 但日志已写）→ readLock 纳入 try/catch，失败仅 warn，残留锁由租约过期回收；② 会话日志被 FIFO/符号链接占位时
  `readSessionFile`/`readSessionHeader`/`readSessionPrefix`/`readSessionFileAsync`/`readFileRange` 会永久阻塞或
  跟随到 sessions 外 → 统一 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` + fstat.isFile() 校验，非普通文件/符号链接抛 409
  `this session log is not a regular file or symbolic link; ...`；异步保留 fs.promises.readFile flag 兼容注入钩子。
  新增 `server-fault-08024.test.js`（3 条，先 RED 3 fail：锁 EACCES、FIFO 子进程 8s 超时、symlink 被跟随）；
  55 个服务端聚焦文件 455 tests：445 pass / 0 fail / 10 既有 skip。`clean-test-residue` 加 `iso-sf24-`。
- **客户端网络故障注入**：合并删除对话框 `DeleteSessionDialog` 缺请求代次守卫——会话 A 慢响应在途时打开 B：
  A 成功迟到关掉 B 对话框、A 失败把 alert 显示在 B、A finally 无条件释放 B 的 busy 锁 → 新增 `genRef`（OPEN/关闭
  递增），成功/失败/finally 仅当代次仍当前时写状态（A 已实际成功仍派发 CHANGED 与 refreshSessions）。新增
  `client-fault-24.test.js`（2 条慢响应成功/失败 + busy 防重，先 RED 2 fail）；客户端回归 646 pass。其它面板/贴条/
  注入器/Trash store/manager/prefs 失败路径核对未见新确定性 bug；`toggleAgentTool` 无并发防重列观察项。
- **0.4 manager Lighthouse（有 5 会话行）**：mobile 375×812 与 desktop 1280×800 均 Accessibility **100**、
  Best Practices **100**、SEO 75、Agentic **100**；仅余 failing audits 为宿主节点（Account menu / Choose workspace
  的 label-content-name-mismatch、缺 meta-description）；插件 tab 徽标/titleCell/`.ssm-danger` 全部消失。暗色确认弹窗
  375px：`.ssm-danger` 7.02:1、`.ssm-danger-solid` 5.42:1，弹窗 343px 无横向溢出，未勾选 checkbox 前 Confirm disabled；
  浅色 `.ssm-danger` 9.75:1 / solid 7.14:1。无代码改动。
- 集成全量 **2054 tests / 0 fail / 0 skip**（约 67.0s）。

## 0.80.23 变更摘要

- **stage 并发修复**：`commitStage()` 的 unreachable（404 / 409 not found/not visible）分支原无条件 `clearStage(sessionId)`、
  清 `stageTimers` 与 `autoCommitFailedGeneration`——当 A 提交在途（等锁）期间用户登记新 stage B，A 以目标失效失败会
  把不属于 A 的 B 静默删除并取消其自动提交。修复：与成功路径同口径先 `readStage` 比较 `stageGenerationOf(current)===generation`，
  仅仍属于 A 才清理；B 保留。新增 `server-final-23.test.js`（1 条，先 RED 复现 B 被删 → GREEN）；`clean-test-residue`
  加 `iso-sf23-`。manager 接口缺失 Content-Type 仍保持兼容接受（宿主来源信任终局，未改动）。
- **color-mix 旧浏览器 fallback**：0.80.20 实底 danger 按钮 `background`/`border-color` 直接换 color-mix 无纯色兜底，
  旧浏览器会丢声明；现先写原 error 纯色再写 color-mix（现代浏览器后者胜出，旧浏览器回落纯色）：`.ssm-danger-solid`
  （background/border + hover）、`.sdel-dangerSolid`（background/border + hover）、`.mopsRdDanger`、`.mopsTrashWarn`。
  新增 `ui-color-mix-fallback-0.80.23.test.js`（4 条，先 RED 4 fail），同步 `ui-dark-danger-solid-0.80.20` 断言；
  真实 0.4 Chrome computed 仍为混色（`color(srgb 0.694 0.0559 0.0559)` = #b10e0e）。
- **最终稳定性/打包**：0.80.22 干净副本 Node24 2044/2044、Node22 2044/2044、6 CPU hog Node24 2044/2044（114s），
  0 flake；`npm pack` 47 entries / 888,255 bytes（仅 src 43 + LICENSE/README/cordis.patch.yml/package.json），无
  .github/tests/docs/敏感项，解包逐文件一致，隔离 profile `dsh plugin add` rc=0、bundles 追加、dump-config 含插件层、
  `node --check` 入口通过；CI lockfile/workflow sha 未漂移、`ci-host-lockfile` Node22/24 7/7；clean-test-residue 5/5。
- 未完成：0.4 mobile manager Lighthouse（隔离 0.4 已启动/4 行显示，未进入 Settings → Session manager 取分）。
- 集成全量 **2049 tests / 0 fail / 0 skip**（约 65.3s）。

## 0.80.22 变更摘要

- **跨标签页/xtab 修复**：① 合并删除客户端直接派发本地 `CHANGED_EVENT` 未走 `emitChanged`，从未跨标签页广播 →
  00-core 本地 CHANGED 监听对非 emitChanged 派发补发 xtab（`__emittingChanged` 防重复）；② xtab 协议丢失
  `sessionIds`（多 id 删除对端当无 id 清空全部缓存/误关无关面板）与两拼写未归一 → 协议/合并支持 `sessionIds`
 归一去重，面板/注入器/贴条/Trash store 按 id 集合精确匹配；③ 250ms 防抖合并吞掉 `session-delete` 语义
  （后跟 revert/prefs 时只留后者 kind）→ `mergeXtabChange` 优先保留 `session-delete` 并保留 `kinds` 数组，解决
  prefs+数据写合并时两端订阅者漏刷；④ 管理端设置页列表不响应 xtab/本页删除/恢复/永久删除广播 → manager 客户端
  订阅本地 CHANGED + xtab，遇 `session-delete/restore/purge` 重拉 `/list`。新增 `client-xtab-22.test.js`（4 条，
 先 RED 4 fail）；客户端回归 644 pass。
- **stage 代际与服务端工具**：`stageCommits` 单飞键/成功后只清自己/调度/自动提交失败代际判断漏 `upToSeq`/`opId`
  → 同毫秒两份不同 stage 被当同一代（B 拿到 A 结果、A 完成后连坐删 B 文件）；新增 `stageGenerationOf(stage)`
 含 `createdAt|seq|kind|upToSeq|opId` 统一 4 处。agent 工具 `execute(args)` 在 try 外解引用 `args`（null/原始值
  抛未脱敏 TypeError、非字符串 action/sessionId 静默强转）→ `message_ops`/`workbench_session_delete` 移入 try 并
 校验，畸形返回 400 公共投影文案。新增 `server-audit-22.test.js`（2 条，先 RED 2 fail）；宽聚焦 311 tests
  304 pass / 0 fail / 7 既有 skip；真实 HTTP 19 路由矩阵无 500/路径泄漏/HEAD 带体/keep-alive 污染。`clean-test-residue`
  加 `iso-sa22-`。
- **稳定性/打包**：0.80.21 干净副本 Node24 2 轮 + Node22 2 轮全量 2038/2038（60–67s）；6 CPU hog 高负载首轮
  1 fail（`boot-sweep-hardening` D3 端到端固定 sleep 400ms）→ 改 25ms 轮询最长 8s（断言不削弱），修复后 Node24
  高负载全量 2038/2038（106s，loadavg→12.6）、Node24/22 全量各 2038/2038。`npm pack`：882,884 bytes / 47 entries
 （仅 src 43 文件 + LICENSE/README/cordis.patch.yml/package.json），不含 `.github`/tests/docs/scripts；解包逐文件与
 干净副本一致，隔离 0.3 `dsh plugin add` rc=0，启动 0.3 宿主页面含插件模块（client bundle 4.5MB）且 `/prefs`
  200、路由/404/405 正常。CI lockfile sha256 未漂移；`ci-host-lockfile` Node22/24 7/7。
- 集成全量 **2044 tests / 0 fail / 0 skip**（约 59.2s）。

## 0.80.21 变更摘要

- **客户端注入/生命周期审计**：全量扫描 `innerHTML`/`dangerouslySetInnerHTML`/`insertAdjacentHTML` 等——3 处 innerHTML
  与 2 处 dangerouslySetInnerHTML 均为静态 SVG 字面量/常量，业务数据均走 React 文本或 textContent，无动态
  href/src/on*；新增 `client-inject-21-static.test.js`（49 项静态注入锁 + 检测器自检）。修复 `/undo` `/redo` 斜杠源：
  原模块级布尔在卸载后不复位、双 ctx 共享时第一个卸载会摘掉仍在用的源 → 改按服务实例 + active owner 引用计数，
  经 `ctx.effect` 释放。修复 HMR/卸载后自建按钮沿用旧闭包：`80-inject.js` dispose 保留就地编辑草稿后关闭、摘除
  `.mopsUserRevert/.mopsUserEdit/.mopsPendingWithdraw/.mopsIeWrap`（跳过 React 槽 `data-mops-slot=1`）与两个样式标签；
  `client-injector-hmr.test.js` 新增 3 例（先 RED）。
- **核心 fuzz 第二角度**：修复 `session-file.readSessionTail` 两处：① 文件头有非帧/损坏字节但窗口覆盖整文件时仍报
  `complete:true` → 仅当帧链起点为 0 才 complete，否则返回可读尾部并标 partial；② 读取期间文件增长后 `maxWindow`
  仍按旧 size clamp，宿主追加帧大于旧文件时误报 `unavailable` → size 变化后重算 maxWindow 并约束 window。
  新增 `core-fuzz-21.test.js`（3 条：2 定向 + 24 组固定种子尾窗对拍，约 0.28s）。额外探针 150 组索引增长、200 组
  增量 rich、200 组 restoreProgress/索引/planRestore、120 组尾窗/前缀/async 随机文件，除上述无新分歧。
  `clean-test-residue` 加 `iso-cf21-`。
- **测试稳定性**：`derived-incremental-parity` 增量合并预算原用单次墙钟（高负载双跑可 303ms vs 预算 53ms 假红）→
  改用 `process.cpuUsage()` CPU 时间比值判据（预算保持 max(50ms, calibCpu×0.5)），墙钟保留 2s 数量级护栏；修复后
  Node24/Node22 定向 3/3、双跑定向 70/70。Node24 2 轮、Node22 2 轮全量 1983 tests 基线均通过（除修复前那次假红），
  6 CPU hog 高负载全量 1983/1983；CI lockfile sha256 未漂移、workflow/pin 一致。
- 集成全量 **2038 tests / 0 fail / 0 skip**（约 69.2s）。

## 0.80.20 变更摘要

- **0.4 manager 375px 真机**：选中 2 行 → Archive 确认弹窗 `16..359 w=343`、按钮 195..261/269..341 均在弹窗内、
  `scrollWidth=375`；Delete selected checkbox 门控（未勾选 Confirm disabled，勾选后 enabled）；真实 Esc 关闭 Archive
  弹窗后焦点回 `BUTTON.ssm-btn`（Archive）且选中保留；Cancel 后焦点回 Delete selected；确认归档 `POST archive` ×2
  200 → list 6→4、提示 `2 succeeded, 0 failed`。未发现插件缺陷。
- **深色危险色对比度**：0.4 暗色 token error-primary `#f25a5a` / label-primary `#f9fafb` / bg `#232324`。
  实底白字 `.ssm-danger-solid`/`.sdel-dangerSolid`/`.mopsRdDanger`/`.mopsTrashWarn` 原浅色 4.50:1、深色 3.29:1
  → 改为 75% error + 25% 黑：浅 `#b10e0e` **7.14:1**、深 `#b54444` **5.42:1**（含 hover）；`.ssm-danger`/
  `.ssm-error`/`.sdel-error`/`.sdel-warn`/`.mopsDanger`/`.mopsAction.danger` 55% 混色实机/公式暗色 7.91–8.38:1。
  新增 `ui-dark-danger-solid-0.80.20.test.js`（5 条，先 RED 4 fail）。0.4 mobile manager Lighthouse 未执行。
- **服务端硬化残余**：xproc 历史 `.stale-*`（0.60.0–0.80.7 旧抢占残留）纳入机会式 janitor（同目录本锁前缀、
  lstat 普通文件、O_NOFOLLOW+fstat dev/ino/mtime、>1h、上限 16、复核后 unlink、错误吞掉）；`host-meta`
  `noteMetaFailure` 源头套 `sanitizePublicWarning`（原始错误仅 console.warn）；`session-data.readTitles` 与
  `delete-core.stripProjection` 把 storageDomain 访问器链纳入 try，缺服务/异常时分别空标题降级/返回 false 不再 500。
  `workbench_session_delete` 无 cwd 授权按公开契约保留（证据同 0.80.14/17）。新增 `server-hard-20.test.js`
  （6 条，先 RED 6 fail）；聚焦 308 tests：301 pass / 0 fail / 7 既有 skip。`clean-test-residue` 加 `iso-sh20-`/`iso-cf20-`。
- **核心 fuzz 扩展**：400 固定种子 ×10–18 步真实命令序列（2452 批次）、索引逐帧 40 步、session-file 120 组
  尾窗/残魔数、20000 组畸形 data 事件对拍；修复 `log-index-cache` 窗口状态机对 falsy 非对象 `data`（`0`/`false`/
  `""`）与全量 `planNoticeWindow` 分歧（`applyWindowStep` 改 `data?.turn ?? null`，`sameWindow` 合成分支要求
  openTurn===null），避免索引误抛 409 `session is between steps`。新增 `core-fuzz-20.test.js`（2 条，先 RED）。
- 集成全量 **1983 tests / 0 fail / 0 skip**（约 70.6s）。

## 0.80.19 变更摘要

- **客户端会话级写代际**：`00-core.js` 新增 `__panelMessagesSidWriteGen`（LRU≤256 + 淘汰 epoch + 单调序号）；
  `setPanelMessagesStage(sid)` / `dropPanelMessages(sid, view)` 仅递增本会话写代际，无 sid 的 `dropPanelMessages()`
  仍全局递增并清全部；`loadPanelMessages` token/flightContext 纳入本会话写代际与 memoGen，无关会话写不再使在途读取
  stale 或破坏 same-flight 合并，同会话 stage/drop 仍作废旧读取。`70-revert.js` 恢复直读守卫改用
  `panelMessagesWriteSnapshot(sessionId)` + `reqSeq`，无关会话写不再跳过直读、同会话写仍跳过。`60-session.js`
  `composerEditor()` 真实 DOM 复用 `findComposerTextarea()`，写后回焦不落隐藏/面板 contenteditable。新增
  `client-sidgen-0.80.19.test.js`（11 条，先 RED）；客户端 580 pass。
- **服务端核心 fuzz 对拍**（`fuzz-server-0.80.19.test.js`，固定种子 120 组，约 320ms）：300 组派生/规划对拍
  （全量 vs 增量 vs 索引）、80 组 session-file 编解码/截断/位翻、40 组 ops-write 随机命令序列。修复 3 个真实
  问题：① 增量派生把非 own marker（`source.kind` 非 system*）写成 `{startSeq,endSeq}` 并按 pending 判完成，
  与全量 `restoreProgressFromIndex` 分歧（增量现区分 own/passive marker，字段与全量一致）；② `ops-write` 非合成
  窗口（已有打开 turn/step）restore 失败时不补记账、advance step 被拒后不重开 step，重试重复重放（从
  `plan.turnStep.step` 初始化 `stepOpened` 并允许非合成窗口重开）；③ `readSessionPrefix` 在文件全部读完且帧数
  恰等于 `maxFrames` 时误报 `truncated:true`（改为仅总帧数更大或未到文件尾读满才标截断）。聚焦 289 tests：
  283 pass / 0 fail / 6 既有 skip；`clean-test-residue` 加 `iso-cf19-`。
- **0.4 375px 真机**：回撤贴条展开/丢弃确认（dock 32..336、confirm 44..324，按钮无遮挡，`scrollWidth=375`；
  真实 Esc 后焦点回 `.mopsRdDiscardLink`）；铅笔编辑器（wrap 87..336，Cancel/Save and send 均视口内，Cancel 后
  焦点回 `.mopsUserEdit`）。丢弃后 API 仍 `markerCount:1` + 块 hidden/按钮 disabled 为既有 discard 语义（不再恢复），
  非缺陷。manager 批量确认弹窗 375px、深色主题危险色实机对比度未完成。
- 集成修复 `ux-batch.test.js` 对 `restoreRow` 的固定 4200 字符切片（sidgen 加长后截断 finally 断言）改为切到
  `cancelDiscard` 边界；集成全量 **1970 tests / 0 fail / 0 skip**。

## 0.80.18 变更摘要

- **same-flight / 回撤守卫**：`loadPanelMessages` 的合并上下文纳入 `__messagesMemoGen`（`invalidateMessagesMemo` 递增），
  失效后的读取独立发新请求不返回旧在途结果；增量失败内部降级全量时迁移在途 context，使恢复期间的新调用方合并到
  恢复取数、全部拿到非 stale 结果；RevertDock 恢复成功后直读前记录 `__panelMessagesGen` 与 `reqSeq`，晚到直读不覆盖
  新 markers。新增 `client-audit-18.test.js`（3 条，先 RED 3 fail）；客户端 569 pass。
- **服务端残余**：`opIdFingerprint` 改显式栈迭代 + 深度上限 64（循环引用/5000 层嵌套受控 400，不再 RangeError 500；
  正常指纹逐字节不变，导出纯函数/`_internals`）；`sanitizePublicWarning` 覆盖 `file://`/多重斜杠/UNC/`\\?\`/盘符/
  多种引号与控制字符、`what` 前缀清洗并限长 280；`session-trash` `agentRunning` 捕获 `agents.get` 异常→409 保守拒绝；
  `session-cascade` `truncated`（>5000 会话/深度 64）改为 fail-closed 409，单条回收站/永久删除、批量项与 manager
  `delete-core` 均不再删除根目录（批量保留 `lineage-depth-truncated` warning 与 failed 行）。新增
  `server-residual-18.test.js`（9 条，先 RED）；聚焦 197 + 193 tests 0 fail。`clean-test-residue` 加 `iso-sr18-`。
- **0.3 Lighthouse 全采样**：回撤贴条展开/丢弃确认 Desktop 95 / Mobile 98；侧栏删除弹窗 100/100；manager 批量确认
  弹窗 100/100；manager 列表 Mobile 修复前 96 → **100**（`.ssm-btn.ssm-danger` #ec1313 白底 4.49:1，与 0.80.14 同款
  color-mix 55% 混 `label-primary`；同时 `.ssm-error`/`.sdel-error`/`.sdel-warn` 同步）；Desktop manager 97；剩余失败
  节点均宿主（Account menu、缺 main、turn markers target-size、meta-description）。375px 贴条/侧栏删除/manager 批量
  确认无横向溢出、Esc 焦点分别归还 discard link/会话行/Delete selected。新增 `merged-danger-contrast-0.80.18.test.js`
  （2 条，先 RED 2 fail）。0.4 375px 贴条/编辑器/manager 批量确认未执行。
- 集成全量 **1954 tests / 0 fail / 0 skip**（约 57s）。

## 0.80.17 变更摘要

- **RevertDock 并发竞态（0.80.16 回归）**：0.80.16 的 stale 语义下，回撤后 RevertDock 与注入器几乎同时以
  `view=full` 重拉 `/messages`，后者递增 latestReq 将前者判 stale → 贴条检查 stale 后放弃，服务端 marker 已写入
  但 `.mopsRd` 不出现。修复：`loadPanelMessages` 对同 key、同代际（gen/globalDelete/sidDelete/readEpoch）在途
  读取做 single-flight 合并，两路共享同一请求与结果；写代际/删除/切会话变化后不合并仍各自独立。新增
  `client-load-coalesce-0.80.17.test.js`（2 条）；真实隔离 0.3 Chrome 点击 Revert 后 `.mopsRd` 正常出现
  `1 pending to restore (5 still rolled back)`。`client-dock-0.80.8` 旧失败晚到用例改为中间 drop 代际以继续验证。
- **面板焦点归还触发入口**：打开事件 detail 携带实际触发按钮（头部 `OpsButton`、Trash 胶囊/侧栏快捷入口），
  `30-panel` 优先采用已连接/可用/未隐藏/有尺寸且可聚焦的 trigger，否则回退 activeElement；关闭时再校验，
  触发元素已卸载/隐藏/失能则不抢焦到 composer。新增 `client-panel-focus-trigger-0.80.17.test.js`（8 条，先 RED
  5 fail → GREEN）；375×812 真机：焦点在 composer 时点击 0.3 头部入口/0.4 Trash 胶囊打开面板，Esc 后焦点分别
  回到 `Message ops (revert / delete / branch)` 按钮与 `Trash · 1` 胶囊，面板稳态 0..375 无溢出。
- **批量子代理孤儿**：`deleteSessionsBatch` 中同一批 `items` 子代理排在父会话前且自身校验失败（如 expectedTitle
  错）时，子代理被标 checked；父级联 `removeOne(child)` 返回 null 后仍删父目录 → 子目录留盘成孤儿。修复：
  级联循环仅在子项确实 `deleted` 时跳过，否则复用失败行挂到父会话、阻止删根并保留失败结果。新增 1 条测试。
- **opId 指纹硬化**：原指纹把整份规范化请求体（HTTP 上限 1MB）存入 512 条 LRU 可占数百 MB；改 route+规范串
  SHA-256 定长摘要（保留 `|stage:<identity>` 语义）；并直接用键值列表构建规范串，修复 `__proto__` 触发原型
  setter 被丢键导致不同参数误判同一动作。新增 2 条测试（200KB 填充指纹长度 ≤256；两次不同 `__proto__` 第二次 409）。
- **真机补验**：0.4 375px Delete forever 首次点击变 `Click again to delete forever`、第二次命中 `POST /session/purge`、
  面板 `Trash entry permanently deleted`+空态+胶囊消失；侧栏删除弹窗 343px 在视口内；0.3 铅笔编辑器 Mobile LH
  Accessibility 93（失败均宿主 Q51KRG_trigger/缺 main/meta）。`clean-test-residue` 加 `iso-sa17-`。
- 集成全量 **1940 tests / 0 fail / 0 skip**（约 59s）。

## 0.80.16 变更摘要

- **回收站胶囊真机复验**：0.4 隔离宿主拦截首次 `/session/trash` 500 且零条目 → 胶囊 `回收站读取失败`（无
  `读取失败：`/0 计数/`!`），aria/title 带错误详情；约 10.1s 后自动重试 200，胶囊消失；有旧 entries 时失败保留
  `回收站 · 1` + `!`，恢复后清除；英文 locale 为 `Trash failed to load`。修复错误态重挂载丢 retry timer：
  首订阅者加入时若 store 仍 error 重新 `armTrashRetry()`。
- **客户端作废响应/焦点**：`loadPanelMessages` 被新请求/删除/切会话/写代际作废时返回 `{stale:true,data,rows}`；
  `30-panel`/`70-revert`/`80-inject`（`fetchRows`/`refreshSurface`）忽略 stale，不更新 UI/缓存/错误态；
  正常响应 shape 不变。`findComposerTextarea` 改为支持宿主 0.3/0.4 实际的 `[data-composer-input][contenteditable]`
  并优先 `[data-composer-seat]`，跳过禁用/隐藏/面板/对话框/inert；RevertDock 重试成功仅在焦点确已丢失时归还
  头部/回 composer，不再抢用户输入。新增 `client-audit-16`（6 条）与 `client-ui16-remount-stale`（3 条）。
- **测试隔离**：7 个硬编码 `/tmp/iso-*` 测试改 `makeTempDir`（落在 TMPDIR 并自动清理）；`clean-test-residue` 补
  `iso-h9-`/`iso-se11-`/`iso-xh10-`；`clean-test-residue.test` 扩展静态守卫（makeTempDir 前缀登记、硬编码
  `/tmp` 创建/绝对前缀/绕过 os.tmpdir 的 mkdtemp 拒绝、合法数据/断言 `/tmp` 字面量放行 + 正负对照）；自定义
  TMPDIR 探针 40 次创建全部落于 TMPDIR、测试后 0 残留。
- **测试稳健性**：boot-sweep D3 变体改轮询 `autoAttempts`/文件消失（8s 上限）不再固定 350ms；FIFO 子进程
  timeout 2.5s→10s；消除并行高负载下的假红。
- 集成全量 **1927 tests / 0 fail / 0 skip**（约 79s，高负载并行时段）。

## 0.80.15 变更摘要

- **回收站胶囊错误态（手机真机反馈）**：`entries=0` 且加载失败时原渲染 `panel.loadFail`（「读取失败：」带冒号）
  + `!`；新增 i18n `chip.trashLoadFail`（zh「回收站读取失败」/en `Trash failed to load`），零条目错误态不再
  叠加 `!`/0 计数，title/aria 保留错误详情；有旧 entries 保持「回收站 · N」+ `!` 与点击重试语义。`87-trash-shared.js`
  新增 `TRASH_RETRY_MS=10000` 独立单 timer：有订阅者失败后延迟重拉，成功/卸载/无订阅者清除，与 5min 兜底、
  3s resume 节流互不冲突（瞬时 404/网络错误不再永久挂红）；新增 `client-trash-chip-error-retry.test.js`（5 条）。
- **Lighthouse 复测**：0.4 面板详情 96→**100**（danger 对比度修复生效）、Session manager 93→**97**（剩余仅宿主
  Account menu/target-size/meta-description）；面板初始/Trash/侧栏删除弹窗 100；编辑器 98、贴条 95 的 failing
  audits 全部为宿主节点（Account menu、缺 `<main>`、Turn nav target-size、meta description），插件侧无可修节点。
  0.3 采样：面板初始 Desktop/Mobile 100、编辑器 Desktop 98（宿主节点）；0.3 编辑器 Mobile/贴条/sidebar/manager 未采样。
- **批量 opId 与 warnings 脱敏**：`opIdFingerprint` 递归归一任意深度 `sessionId`（顶层与 `items[].sessionId`），
  `session-<uuid>`/裸 uuid 重试命中首次结果；真改参数/顺序/集合/跨端点仍 409。新增 `sanitizePublicWarning`
  /`publicWarningOf`/`sanitizePublicWarnings`：损坏条目 purge warnings 的已知 errno 改可操作文案、未知文本替换
  绝对路径/压平控制字符截断（`purgeTrash`/`purgeSessionDirect`/delete/restore 边界统一；`purgeAllTrash` 结构不变）。
- **xproc janitor**：覆盖 `<锁名>.steal.dead-*` 与 `<锁名>.dead-*`（历史/手工命名），仍限 1h、单次 16、lstat
  普通文件、O_NOFOLLOW+dev/ino/mtime；`.stale-*` 在 0.80.20 起也已纳入机会式 janitor；父目录 symlink TOCTOU 记录残余。`workbench_session_delete`
  按公开描述「仅拒绝非法/未知 id」保留无 cwd 授权（证据与后续建议见报告）。
- **稳定性/CI**：0.80.14 干净副本 Node24 2 轮、Node22 2 轮全量均 1905/1905、0 fail；6 CPU hog 高负载全量
  1905/1905；双份干净副本 21 高风险文件 ×6 轮（Node24×3+Node22×3）114/114；server-hardening 高负载专项 6 轮
  17/17；CI lockfile 重生成 sha256 逐字节一致、全新 npm ci 两 leg 各 64 包 6–7s、host-contract 75/75 + 4/4。
  集成全量 **1916 tests / 0 fail / 0 skip**（约 61s，并行负载下）。

## 0.80.14 变更摘要

- **a11y/Lighthouse（0.4 真机）**：manager 选中 tab / Current 徽标文字由 accent-strong（#4d6bfe 白底 4.33:1）
  改 `label-primary`（保留 accent 下划线/边框）；移除 `.ssm-titleCell` `aria-label` 让可访问名称由可见标题+id
  计算（修 `label-content-name-mismatch`）；新增 `merged-client-a11y` 断言。danger 按钮文本（`Hide this` 4.49:1）
  在 @supports color-mix 下与 `label-primary` 混 55%（浅 9.72:1、深 9.25:1），新增
  `test/client-danger-contrast.test.js`。0.4 快照分数：消息面板初始 100、Trash 空 100、侧栏删除弹窗 100、
  编辑器 98、贴条 95、manager 修复前 93/96；0.3 未采样，修复后未重跑 Lighthouse。
- **批量端点/agent tools/xproc 审计**：`session-batch`/`session-trash` 逐项失败统一 `publicErrorOf`（原先
  `delete-batch` 等回显绝对路径）；`normalizeBatchItems` 与内部计数按 `canonicalSessionId` 归一
  （`session-<uuid>` 与裸 uuid 去重/建键，行内仍回显原值）；`message_ops` 目标 header 无 cwd/非字符串改为 403
  （与宿主 `headerAuthorized` 同口径）；`workbench_session_delete` 错误经公共投影
  `delete failed (<status>): <public>`；xproc 新增 `sweepDeadXprocClaims()` 机会式清理本日志锁前缀的陈旧
  `.steal.dead-*`（lstat 普通文件、O_NOFOLLOW 打开核对 dev/ino/mtime、>1h、单次上限 16、错误吞掉），
  `.steal` 协议不变。新增 `server-audit-0.80.14.test.js`（5 条）。
- **客户端尾项**：per-session 文本/删除代际 Map LRU 上限 256，新增淘汰 epoch（`v:<gen>`/`m:<epoch>`）防止
  「记录→删除→淘汰→缺失」让旧在途 `/messages`/`/text` 写回；删除时清理 `latestReq`；`setPanelMessagesStage`
  递增全局代际（修复 stage 更新被旧在途响应覆盖）；`findComposerTextarea()` 跳过 disabled/hidden/面板/对话框/
  inert/aria-hidden 候选并优先 composer 区域，无目标不聚焦。新增 `client-residual-0.80.14.test.js`（8 条）。
- **CI 可复现**：新增 `.github/ci-host/{0.3,0.4}/{package.json,package-lock.json}`（lockfileVersion 3、
  88 包、全 registry.npmjs.org + sha512 integrity）、`.github/ci-host/README.md`、`scripts/update-ci-host-lockfiles.mjs`；
  workflow host-contract 改为复制 leg 文件后 `npm ci --prefix "$host_dir" --no-audit --no-fund --ignore-scripts`，
  cache key 含 lockfile hash；新增 `test/ci-host-lockfile.test.js`（7 条离线校验）。本地全新 `npm ci`：0.3/0.4
  各 64 包 4–5s，host-contract 75/75、0.4 兼容 4/4。`clean-test-residue` 加 `iso-sa14-`。
- 集成全量 **1905 tests / 0 fail / 0 skip**（约 47.2s）。

## 0.80.13 变更摘要

- **客户端在途守卫**：`loadPanelMessages` 全量/增量/错误回退统一请求令牌（写代际、无 id 删除代际、
  per-session 删除代际、切会话 epoch、同 key 最新序号，序号 Map 上限 64）并在缓存写入/清缓存前校验；
  会话删除递增代际并取消在途/防抖 `/text`，`/text` 写入前校验代际与 tombstone；`SESSION_EVENT` 切会话
  作废在途读取并递增面板请求序号；`session-delete` 命中当前会话时关闭面板/清空详情。RevertDock 重试成功
  但贴条消失时，仅在焦点确实丢失且存在 composer textarea 时归还焦点（用户在其他控件则不抢）。
  新增 `client-inflight-0.80.13.test.js`（13 条）。
- **Trash chip 回焦刷新**：`87-trash-shared.js` 在共享 store 有订阅者时监听 `window focus`/`pageshow`、
  `document visibilitychange(visible)`，3s 节流 + 在途首载不叠加，强制重拉 `/session/trash`（保留 5min 兜底、
  stale 警告、CHANGED/XTAB 语义），卸载移除监听；新增 `client-trash-resume-refresh.test.js`（8 条）。
  0.4 真机：直连 API 删除后 chip 仍 0，页面重聚焦后 GET 200、胶囊即时 `回收站 · 1`。
- **0.4 真机批量/locale/错误**：2 个 fixture 会话批量 Archive/Unarchive/Delete selected（各 POST ×2 200、
  `2 succeeded, 0 failed`、列表/计数/选中态刷新、空选中按钮 disabled、确认框 checkbox 门控、Esc 焦点归还
  触发按钮、成功后触发按钮失能回退当前 tab）；Settings → General Language 切中文（`lang=zh-CN`，导航/
  manager/确认弹窗全中文）；真实 404 `session not found` 无路径泄露、mock 500 中文失败汇总且不丢列表行；
  正常流程 console 0 error/warn。
- **服务端回归审计修复**：`stage-store`/`session-trash`/`prefs` 读取加 `O_NONBLOCK`（防 FIFO 永久阻塞）；
  `listStageFiles` 仅接受普通文件、`dropUnreadableStages` 用 `O_NOFOLLOW|O_NONBLOCK`+fstat 有界读且回填写走
  `O_NOFOLLOW` fd（防 symlink 写穿）；`writeAllFd` 0 字节写抛 EIO（防死循环）；管理端 415 仅在有 body 时关
  keep-alive（`Content-Length:0` 保持复用）；自动提交失败 Map 在 cancel/手动 commit/丢弃/过期/成功时清理并按
  代际比对删除（防同代新 stage 被旧记录抑制）。新增 `server-audit-08013.test.js`（7 条）；xproc 4 lane×20
  轮 80/80 无残留。
- **测试稳健性**：i18n/端点/安装闸改 3 次中位数上限 10s；client-cache 微基准 5 轮中位数+同进程基线校准；
  derived-fuzz 上限 120s；body keep-alive/close 断言放宽到 2.5–3s 并改响应轮询；session-lock 超时用 2s/5s
  提示上限 + 1.2s 慢写夹具 + `waitFor` 不变量；restore/max-log/extreme 改 `process.cpuUsage` 判 CPU 时间；
  xproc 回收/租约 5s/6s/8s；client-lock-busy 3s；search-race/purge-deferred 改 `waitFor`；Node22 的
  `revert-contract` 多帧 zstd 改按帧解码再拼接。高负载（10 hog）前 i18n 闸 2513ms>2000ms 假红，改后 27/27
  pass；Node24 2 轮、Node22 1 轮全量 1855 pass；`clean-test-residue` 加 `iso-sa13-`。
- 集成全量 **1883 tests / 0 fail / 0 skip**（约 44.7s）。

## 0.80.12 变更摘要

- **自动提交失败计数竞态**：Node 22 CI 上 `boot-sweep-hardening` 的 D3 变体偶发「第 2 次失败后即被清掉」
  ——同一 stage 代际因重复 sweep/重复 timer 共享单飞 rejection，多个 catch 各累加 `autoAttempts`
  （并可能由旧 timer 晚到失败误伤新登记的 stage）。修复：`scheduleStageCommit` 失败回调校验当前 stage
  代际（`createdAt|seq|kind` 与本次一致才统计）、按会话记录已计入的代际避免重复计数、成功后清理；
  `resetBootSweepLatchForTests` 同步清空（测试跨轮模拟重启仍每轮计 1 次）。新增/沿用 D3 变体验证
  （Node 24 ×5、Node 22 均 pass）；全量 1855 tests / 0 fail / 0 skip。

## 0.80.11 变更摘要

- **真机收尾**：0.3 隔离 0.3.0-rc.3 真机完整点击回归（槽 Copy→Revert→Edit、铅笔打开/修改/Cancel 焦点归还、
  回撤 200→hidden/贴条、丢弃确认 Tab/Esc、真实 discard/restore、console 0 error）；0.4 真机面板删除→
  Trash chip 立即 `Trash · 1`→Trash tab 条目/Restore 200→空态/胶囊消失；Delete forever 双确认→purge 200
  （运行中宿主加载的会话按 0.70.0 契约 deferred `pending-move`）；0.4 全程 console 0 error/warn。
  0.80.10 Trash chip 不即时观察确认为直接 `fetch POST /session/delete` 不派发插件 CHANGED，UI 删除路径
  `emitChanged(kind:'session-delete')` 触发共享 store 重拉；未改 87/88。
- **管理端/错误映射/xproc**：`src/merged/manager/index.js` 入口对 GET/HEAD/OPTIONS 声明 body 设
  `Connection: close`/`shouldKeepAlive=false`（11 条真实 socket 测试）；`src/errors.js` 在 storage/writeFailure
  映射 `ENAMETOOLONG→413`、`ENOENT→404`、`EACCES/EPERM/EROFS→403`（文案脱敏，4 条测试）；`src/xproc-lock.js`
  `tryCreate` 在 fchmod/writeSync/fsyncSync 失败时精准关闭 fd 并仅在 dev/ino 匹配时删除自己刚建的半成品锁，
  消除半写锁阻塞 5min 与 fd 泄漏；父目录 symlink realpath/锁 symlink fail-closed 测试（6 条）。
- **客户端缓存审计**：文本缓存按条数淘汰同步清理 `__panelTextMeta`；行表估算补 `turnEndSeq`/`stage`/
  `partialReason` 与 range/preview 字符串；`setPanelMessagesStage` 重算 size 并调用裁剪、WeakMap 丢失时
  重算回填；新增 `client-cache-audit-0.80.11.test.js`（3 条，先红后绿）。
- **测试/CI**：干净副本 3 轮全量（1823）R1/R2 稳定、R3 复现 >4MB chunked 测试等待 900ms 过短 flake
  （0.80.10 误改了另一处 waitMs；本轮实测改到正确用例 5000ms，前置 prefs 800→5000ms）；双跑负载下失败
  仅来自既有硬时间预算与极端 TCP RST 竞态（已记录）；新增端点闸 wrapper 纯函数/CLI 回归测试
  `test/gates-endpoint-wrapper.test.js`（8 条，含嵌套 sessionAction、动态路径告警、README 缺失/方法错）；
  `scripts/verify-endpoint-docs.mjs` 修复动态 wrapper path 告警抑制逻辑；`clean-test-residue.mjs` 加
  `iso-tr11-`。集成全量 1855 tests / 0 fail / 0 skip（约 46s）。

## 0.80.10 变更摘要

- **真机交互补完/UI 遗留**：合并 manager 与侧栏 DeleteSessionDialog 确认弹窗记录实际触发元素
  （`event.currentTarget`），关闭/取消/Esc 优先归还触发按钮，失能回退当前 tab，菜单项卸载回退会话行；
  0.4 真机验证铅笔 Save and send（`/edit` 200 → `/messages` → `/session/prompt` 200）、归档/取消归档、
  Tools 开关回读、Delete selected 弹窗 Esc 焦点归还到触发按钮、DeleteSessionDialog Esc 回退会话行与
  Move to archive 200；新增 5 条焦点归还测试。
- **quietArchive 侧栏刷新澄清**：真实 0.4 `registry.setState` → storage-domain `domain/changed` →
  `WorkspaceFeed` 推 `archived` 帧；真实 `workspace/follow` WS 与 Chrome 浏览器验证删除后约 1.5s 内
  侧栏隐藏且 worktree 不被回收（无需刷新页面；0.80.9 的“需刷新”观察系时序/误判；仅保留 Trash chip
  计数可能不即时的客户端小观察）——无生产代码改动。
- **xproc-lock / GET body 加固**：锁/`.steal`/`.dead-*` 创建走 `O_CREAT|O_EXCL|O_NOFOLLOW` + 0600 +
  fsync；读锁 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` + fstat + 4096 字节有界，symlink fail-closed，超长锁内容
  按不可读锁宽限；释放/回收前 lstat 确认普通文件；保留 `.steal` 独占协议与并发语义。主插件全部路由经
  `registerRoute` 包装：GET/HEAD/OPTIONS 声明 body 时 `Connection: close`（不消费不可信 body），正常无 body
  GET 保持 keep-alive；新增 `xproc-lock-fs-hardening` 与 `get-body-keepalive` 测试（13 条）。
- **客户端缓存字节预算/定时器**：`__panelTextCache` 48MiB、`__panelMessages` 96MiB 双上限 + LRU（保留最新/
  单条超预算项；O(1)/单趟估算存 WeakMap），行表 LRU 刷新修复；关闭回焦 `setTimeout(0)` 纳入可取消定时器；
  `loadPanelMessages` 共享行表引用契约与不污染 L1 回归测试；新增 `client-cache-budget-0.80.10.test.js`（7 条）。
- **慢测试拆分 / CI 可复现**：`server-align-0805` 拆 5 文件（12.61s→5.13s 并行）、`server-p2-followup`
  拆 4 文件（3.92s→2.60s），断言计数一致；固定 `cordisPlugins` 全新安装 0.3/0.4 各 64 包/17–18s 成功，
  host-contract 75/75、0.4 兼容闸 4/4；全量集成 1823 pass / 0 fail / 0 skip（约 44s）。端点文档闸支持
  `registerRoute({ path, handler })` wrapper 调用（19 路由 0 error/0 warning）；`server-hardening` 测试等待放宽（实际 >5MB chunked 用例在 0.80.11 修为 5000ms 并消除时序 flake）。

## 0.80.9 变更摘要

- **0.4 真实浏览器 E2E**：隔离 0.4 profile + 真实 git worktree，真机验证官方槽 Copy→回撤→铅笔、铅笔打开/
  Cancel/焦点归还、回撤 POST 200 与 hidden/贴条、丢弃确认 alertdialog Tab/Esc/焦点、真实 restore/discard、
  worktree 会话通过面板删除进回收站（worktree 目录/分支保留、归档集写入、刷新后侧栏隐藏+Trash chip 出现）、
  恢复后条目/侧栏/worktree 保持、设置页三 tabs/详情/删除确认弹窗焦点/inert/Esc、侧栏删除菜单、消息面板；
  console 0 error（仅宿主 composer 表单字段 issue）。0.3 隔离环境启动/插件加载/侧栏菜单已验证，点击回归未完成。
- **客户端性能/a11y**：`applyStageToRows` 无 stage 快路径（约 4×）；`mergePanelRows` 全量单趟拷贝/增量 append-only
  concat（全量 3.8×、增量 5.6×）并移除返回整表拷贝；`loadPanelText` 真 LRU；`turnInfo` O(n) 倒序扫描；
  面板选中行推导合并单趟 + useMemo；RevertDock 错误态重试按钮 aria-busy/aria-disabled 防重、成功焦点归还
  贴条头部、失败保留焦点、切会话复位（不抢初始焦点）。
- **服务端加固**：415/405/401/403 前置拒绝对声明 body 回 `Connection: close`（管理端 400/404/405/415 同）；
  `writeManifest` O_NOFOLLOW+0600+fsync、目录 0700；stage-store 读 O_NOFOLLOW+fstat+有界、写 O_EXCL|O_NOFOLLOW；
  trash manifest 读有界 4MB+O_NOFOLLOW；prefs 目录 0700/文件 0600+有界读；`deleteProducedFile` 拒 FIFO/socket/
  设备；auth 重探测失败退避防风暴；真实 HTTP 验证慢流 408、chunked 超限排空复用、>5MB 413+close 等。
- **测试/CI**：新增 `test/_tmp.js` 让 112 个测试文件的临时 DSH_HOME 自动清理（隔离 TMPDIR 残留 85→0，
  仅 Node compile cache）；`clean-test-residue` 导出 PREFIXES/`--dry-run` 并补 17 个 iso-* 前缀+覆盖测试；
  xproc 抢占/释放改文件握手不再固定睡眠；客户端三处 sleep(1100) 改 `withClockOffset`；CI host-contract
  固定 `cordis-plugin-{group,loader,include}` 版本（0.3→1.2.1、0.4→1.2.2-alpha.4）并加 npm 缓存/超时；
  `write-entry-invariant` 允许 prefs/stage 的 O_NOFOLLOW fd 写并保留标记/目标约束。
- 验证：全量 1795 pass / 0 fail / 0 skip；三闸 PASS；bench 14/14；宿主契约 74/74×2 + 模拟 75/75×2+4/4。

## 0.80.8 变更摘要

- **服务端 fuzz**：`planRevertFromIndex` 增加消息类型闸（`tool/result` 目标与全量一致 409）；
  索引记录 `edit` 身份并复刻 edit marker 专属拒绝文案（revert/delete 对拍）；`derived-incremental`
  为每个 marker 记录 `match`/`restored` 并在新批次补入落在旧 marker 区间内的未来 seq 候选，
  修复增量 `pendingTurns`/`restoreComplete` 与全量分歧。
- **API/安全**：主插件/管理端 `sendJson` 先序列化（BigInt/循环引用 → 500 标准错误）并加
  `headersSent/writableEnded/destroyed` 保护；请求体读取新增 30s 总 deadline（408）、chunked 超限
  排空上限 4MB + `Connection: close`、声明 `Content-Length > 1MB` 直接 413、JSON 深度上限 64；
  `auth.js` secret 轮换后按 1s 限频单飞重探测（新 cookie 不需重启）；`prefs` 改 lstat + `O_NOFOLLOW`；
  `setAgentTool`/archive 错误脱敏、`serviceOf` 忽略 null。
- **服务端残余**：`log-index-cache` 增量解压改走 `session-file.decompressFrame` 共享安全上限
  （索引路径不做高压缩比二次展开，超限丢索引回退全量）；`runDiskWrite` 在 `readFromIndex` 前先过
  `maxLogBytes` 413 闸；`buildEntry` 超 1MB 预算直接返回 null。
- **客户端核心**：`CHANGED_EVENT`/xtab/合并删除统一清理 per-session 缓存（支持 sessionId(s)、无 id 保守清空）；
  manager `reload`/`openDetails` 支持 AbortController 取消旧连接；面板关闭/切会话/卸载取消 rAF 与短定时器；
  回收站字段与 manager 列表/详情/lineage/fetches 畸形值安全归一化。
- **隔离 0.3 真机交互**：验证槽按钮、铅笔打开/取消/500 失败保留、保存中不可切换、回撤写入与 busy、
  贴条展开/丢弃键盘焦点/Esc/真实 discard/restore、`/messages` 首载 500 不渲染死按钮；修复编辑框
  textarea 缺 `id`/`name`（Chrome DevTools 表单字段 issue）。
- **RevertDock**：`RESTORE_IN_FLIGHT` 按会话隔离（含 discard 同步防重）；旧请求失败晚到不覆盖新请求在途/已落地态；
  旧恢复/丢弃响应不修改已切走会话的 markers/note/restoring。
- **0.4 worktree 全流程**：真实 0.4 profile + 真实 git worktree 验证回收站删除/恢复保留 worktree、用户主动归档
  仍清理；`quietArchiveVariant` 补 `sessionKnown` 规范拼写校验（裸 uuid → 重试 `session-<uuid>`），
  修复归档集/feed 不一致；README 对齐官方槽/quietArchive/已知限制。
- 验证：全量 1772 tests 全绿（最终复跑见下）；三闸 PASS；`bench:gate` 14/14；宿主契约 74/74×2 + 模拟
  host-contract 75/75×2 + 4/4。

## 0.80.7 变更摘要

- **跨进程锁真实竞态**：`xproc-lock.js` 陈旧锁抢占由「rename + inode 校验」改为独占创建
  `<lock>.steal` 声明 + 删除前逐字节复核 + 声明者身份校验 + `finally` 释放；修复两个抢占者在
  ext4 inode 复用/restore 窗口下「双持锁」或「双双 busy」的竞态（修复前 240 轮压力复现 5 次双持，
  修复后 320 轮同负载 0 失败）；`.steal` 残留在死 pid/租约下回收；测试增加每轮失败诊断与残留断言。
- **服务端 0.80.6 回归**：`decompressFrame` 不误伤合法高压缩大帧（先原上限，超限且未到 512MB 硬上限时
  二次解压并仅当内容以 `{` 开头 NDJSON 时接受；20MB 文本合法帧通过、炸弹仍 409）；解压/损坏错误文案改
  `this session log is corrupt: ...` 保留原因与修复指引；`host-meta`/`auth` 降级 catch 补 `console.warn`。
- **客户端**：`__logBytesBySession` 改 64 项/30 分钟 LRU+TTL 与会话删除清理；manager `reload`/`openDetails`
  加请求代次/取消（旧慢响应不覆盖新结果）；RevertDock 非 404 失败显示本地化错误横幅并可重试、期间禁用
  恢复/丢弃；面板会话 ID 复制加 execCommand 回退与清理；回收站胶囊/侧栏失败保留旧计数并显示 `!` 警告；
  面板 onScroll 用最新 `scrollTop`（同帧只调度一次）。
- **官方 user-actions 槽**：partial 只读/首个 `/messages` 失败时槽不渲染死按钮；`removeUserActions` 不摘
  React 槽按钮；无 dock 时槽点击从 `[data-conversation-session]` 取 sessionId；pending steering/本地回显
  不注入用户动作；stage 取消后按钮恢复；新增 8 条真执行测试。
- **0.4 worktree**：回收站删除/恢复的 archive 墓碑改为 `quietArchive`（0.3/0.4 registry 有
  `requireState`/`setState` 时按 `archiveSession` 持久化语义写归档集/清 pin，但不派发
  `workspace/session-archived`，避免触发 0.4 `WorktreeReclamation` 在默认 `retainOnArchive:false`
  下删除会话 worktree）；用户主动归档仍走官方 `archiveSession`；新增真实 git worktree 探针 5 条测试。
- 验证：全量 1740 pass / 0 fail / 0 skip；三闸 PASS；`bench:gate` 14/14；宿主契约 74/74×2 + 模拟
  host-contract 75/75×2 + 4/4；发布与真机见报告。

## 0.80.6 变更摘要

- **回撤/铅笔按钮与官方动作栏**：注册官方 `conversation.chat.user-actions` 槽（id `message-ops-user-actions`，
  order 20），React 与官方 `MessageIconActions` 同 commit 渲染回撤→铅笔按钮，位于 Copy 与 Branch 之间，
  不再依赖 200ms 扫描后 append；槽按钮按 `messageId` 对应 seq 复用 `runUserRevert`/`runUserEdit`。
  `slotOwnsHost` 在槽容器/槽按钮存在时禁止 DOM 注入重复；旧宿主无槽或槽不可用时保留 DOM fallback，
  官方行晚到/React 替换时 `reconcileUserActionHost` 迁移/补回按钮并移除空 `.mopsUserActionsRow`。
  `runUserRevert`/`runUserEdit` 支持 `sidOverride`（槽传入当前 sessionId）。
- **极端会话加载**：损坏 zstd 帧/校验和统一映射 409 `corrupt session log`（不再 500）；解压上限
  `min(512MB, max(16MB, 压缩帧×64))` 拦截解压炸弹；尾窗帧链定位复用失败起点，消除 ≥4 字节尾部垃圾下的
  O(n²) 卡死；回收站根/条目目录 symlink 写/读/清理全路径 409 零副作用。
- **用户乱用/API**：chunked 超大 body 排空剩余流后返回 413（不再 ECONNRESET）；管理端畸形 URL 400、
  500 不回显原始错误/加 no-store+nosniff、拒绝非对象 JSON；stage 文件 ≤64KB 且 lstat 拒 symlink/非普通/
  sessionId 与文件名一致；prefs ≤64KB 保留原文件回默认；host-meta storageDomain 访问异常降级；
  BrowserAuth credentials 形状异常 fail-closed。
- **客户端加载/渲染**：`/messages` 行表清洗（丢弃非对象/非法 seq、按 seq 去重）；`messages` 非数组抛错并
  失效 memo；缺 `AbortController` 时 fetchWithTimeout/manager API 走 Promise.race 超时；stage 响应校验
  kind/seq；manager `/list`/`/details`/`/agent-tools` 畸形响应清洗与可重试错误；回收站/marker/
  pendingTurns 畸形条目过滤；manager 复制失败回退与 textarea 清理；ResizeObserver 缺/抛错降级；
  RevertDock 恢复后切会话不污染新会话。
- 测试：全量 1706 tests；修复 `perf-handfeel` 对 `runUserRevert` 新签名的抽取锚点；新增
  `client-user-actions-slot.test.js`(9)、`extreme-load-robustness.test.js`(4)、`misuse-api-robustness.test.js`(12)、
  `client-load-robustness.test.js`(13)。

## 0.80.5 变更摘要

- **服务端**：新增 `createExpansionBudget`/`chargeForwardShadowRange`，`foldSurfaceNodes` 按事件顺序对
  正向区间宽度与反向凭据展开量共用全事件 4,000,000 上限、单事件 1,000,001；正向 `span > MAX_SPAN`
  在 fold 抛 404（HTTP 409）与 hidden 同判；`derived-incremental`/`log-index-cache` 持久化并校验
  `foldExpansionUsed`/`shadowExpansionUsed`/`expansionUsed`，超限或超 span 丢弃索引回退全量；
  `/stage/commit` 幂等指纹纳入 stage 代际（kind/seq/upToSeq/createdAt/opId），不同 stage 复用 opId 409、
  同 stage 重试仍幂等；幂等结果 `structuredClone` 深拷贝隔离（`set`/`get`/`run`/命中）。
- **客户端**：`useUiPrefs` 仅对 `kind==='prefs'` 或无 kind 事件重读 `/prefs`；面板 `partialInfo`/新增
  `searchPartial` 在切会话/关闭/失败时复位；合并 DeleteSessionDialog 增加 15s 超时（`ctx.config.deleteTimeoutMs`
  可配）成功后广播 `dsh-message-ops:changed` `{kind:'session-delete'}`；`partialReason:'derive-degraded'`
  专属提示 `panel.searchDegraded`（zh/en 同序 180 键）；`90-apply.js` active token 集合，仅最后一个 apply
  释放共享注入器/xtab/草稿（HMR 身份比对保留）。
- **存储/管理端**：批量回收根失败恢复的请求子代理不再计 skipped，按自身 expectedTitle 重新执行
  （deleted/failed，保持 `deleted+failed+skipped+degraded=total`）；`buildLineageIndex` 新增可选
  `maxSessions` 与 `truncated`，批量结果发出 `lineage-depth-truncated`（含 5000 扫描上限截断）；
  manifest `<project>`/session 段校验（非空、非 `.`/`..`、无 NUL/控制字符、≤255 bytes）；corrupt
  pending-move purge 返回 409 保留条目/文件并说明原因；无载荷 corrupt 条目 purge 的 warnings 明示
  sessions 文件保留；sessions/trash 根与条目/子目录/恢复链统一 lstat 拒绝 symlink；产出的 symlink→目录
  保持 403 `not-a-file` fail-closed（测试锁定）。
- **CI/文档闸/测试**：`verify-endpoint-docs.mjs` 新增扫描 `src/merged/**` 的 `/session-manager/api` 方法与
  白名单，README 补齐合并端点行，新增 `test/gates-endpoint-merged.test.js`（7 条，负控必红）；
  `test/audit-lv2.test.js` 宿主交叉校验改 `findHost()` + 显式 skip；0.4 隔离真机（Chrome MCP）面板
  6 条消息/0 rolled back、console 0 error/0 warn。
- 验证：全量 `npm test`（带 `DSH_040_HOST`）1668 pass / 0 fail / 0 skip；三闸 PASS；`bench:gate` 14/14；
  宿主契约三模式与 CI host-contract 见报告。

## 0.80.4 变更摘要

- **服务端**：`foldSurfaceNodes`/`derived-incremental`/`log-index-cache` 的反向 `sourceEventSeqs` 统一
  复用 `expandEditSourceSeqs`（pair 展开/去重/单事件预算/跨 marker 累计预算）；`markerShadowedSeqs`
  正向按数值区间、反向宽松凭据，与 hidden 一致且畸形凭据不再让读路径 500；工具 `search` 对
  `partialReason:'derive-degraded'` 输出专属不完整提示。
- **客户端**：RevertDock 确认条在标记清空/重建时复位（不自动重新武装危险确认）；搜索跨标签页
  `/messages` 失败后仍重跑查询（不再永久「搜索中」）；回收站共享 store 在途期间强制刷新补发不丢；
  `seqOfBlock` 仅接受规范非负整数；补 manager `Dialog` 独立真执行测试。
- **存储/管理端**：legacy `pending-move`（缺 `dirs`）清单 purge/sweep/过期清理按 sessionId 定位；
  purge 根运行期失败/降级在错误与 warnings 点名已永久删除子代理；管理端删除先非破坏预检根 live
  可摘除（不可摘除子代理零改动）；0.4 `reserveDeletion` 对自身 detach 关闭竞态做有界重试（外部
  冲突仍 409 并说明 live 已摘需重开）；根失败消息列出已永久删除子代理。
- **CI/测试**：新增 `host-contract` job（Node 24，matrix 0.3.0-rc.3 / 0.4.0-alpha.1），安装契约测试
  所需最小宿主子包集合（约 64 包 / 35MB），通过 `DSH_HOST` 运行 7 核心契约 + `host-gate-edit-marker`
  （75/75）与 0.4 `package-compat-range`（4/4），`scripts/check-host-contract-tap.mjs` 强制 skip=0；
  `test/_host.js` 去掉 `/opt`、`/tmp` 硬编码，条件宿主断言改显式 skip。
- 验证：全量 `npm test`（带 `DSH_040_HOST`）1637 pass / 0 fail / 0 skip；三闸 PASS；`bench:gate` 14/14；
  本地两端最小宿主契约 75/75×2 + 4/4；CI 双矩阵与 host-contract 双宿主见报告。

## 0.80.3 变更摘要

- **服务端**：`expandEditSourceSeqs`/`expandSourceSeqs` 去重并加单事件/全事件展开预算（超限 409）；
  尾窗 `deriveTailFallback` 标记 `degraded`，`/search` 返回 `partial:true, partialReason:'derive-degraded'`；
  own 反向 `sourceEventSeqs` 统一展开 `[start,end]` pair（hidden/restore 候选一致）；`/search` 结果补 `time`。
- **客户端面板/贴条/搜索**：RevertDock 丢弃确认条初始焦点/Tab 陷阱/Esc/焦点归还，`aria-controls` 仅展开时输出；
  `staged` 带 sessionId 且切会话/回收站/stage 状态失败时清残留；搜索按 query 戳防旧结果/竞态并在刷新后重跑；
  剪贴板失败不谎报成功；restore/discard/`/redo` 统一走 `postWithLockRetry` + 稳定 opId；清理重复 title 与
  待触发 timer。
- **客户端生命周期/合并客户端**：注入器卸载/HMR 安全 dispose（不误杀新实例）、关闭 xtab 通道；`__stagedDrafts`
  TTL/上限/会话删除清理；`__inputActionsBySession` 引用计数；回收站共享 store 单飞/防双份请求/5 分钟兜底续约；
  合并删除/设置弹窗焦点陷阱/inert/Esc/归还焦点、tabs roving tabindex 与 aria 关联、hooks 顺序修复、
  超时/HTTP 错误本地化与 locale 时间；`data-mops-seq` 缺失不再误当 0，`ensureActionsHost` 使用
  `isCredibleActionsRow`。
- **存储/管理端**：live 无目录会话 purge 确认回退（严格标题校验保留）；管理端 `unarchive` 校验真实移除；
  产出文件删除 `lstat` 只删 symlink 本身、`pruneEmptyDirs` 仅删本次新变空目录；回收站 manifest 形状校验 +
  corrupt 条目元数据清理/恢复；批量删除汇总按请求项口径（新增 `rewinds`/`sides`/`degraded`/`descendantFailed`/
  `deferred`）；`origin:'rewind'/'side'` 不再归为 fork；`metaAttempts` 归一化；symlink 会话目录统一 `lstat` 拒绝。
- 验证：全量 `npm test` 1613 pass / 0 fail / 0 skip；三闸 PASS；`bench:gate` 14/14；宿主契约 67/67×3；
  GitHub CI 双 Node 矩阵绿；详见 [验证报告](docs/verification/2026-12-25-0.80.3-remaining-p2.md)。

## 0.80.2 变更摘要

- **编辑线**：官方 prompt 发送被拒改为独立重试浮条（`#dsh-message-ops-edit-retry`，重试只重发不
  二次 `/edit`、可放弃并刷新到已编辑状态；**不再回填 composer 草稿**）；本地乐观遮蔽按
  `edit/revert` 归属更新并保留缓存行 `editShadowed`/`ownShadowed`；面板直接回滚/删除/stage/
  commit 与 `applyStageToRows` 正确维护归属与计数；`stage` 摘要纳入缓存；保存中拒绝切换消息
  编辑、结算不误关其它消息编辑器；铅笔 busy 标志/单次请求去重；steering 重建与 rehydrate 修复；
  回撤贴条「已回撤」计数只计回滚/删除归属。
- **服务端**：修复增量缓存与并发宿主追加快照竞态（P0）、写后自检与大尾帧校验盲区（P0）；
  `withOpId` 幂等键纳入路由/会话/参数并合并在途请求；agent 工具 `text` 不再泄露被遮蔽原文；
  live `planRevert` 对 system 头节点单节点也拒绝；增量摘要纳入 `editShadowed`/`ownShadowed`
  等归属字段；`restoreProgress` 反向无凭据对齐；own/edit marker 身份互斥；`readSessionPrefix`
  撕裂尾容错；空事件日志 `cursor:null`；edit marker 作目标的 409 文案修正。
- **DSH 0.4 / 生命周期**：workspace 元数据清理与恢复优先走 `workspaceRegistry` 官方 API
  （修复 0.4 内存实体缓存不一致/幽灵会话）；跳过 `~deleting-*` 残留避免父会话删除 404；
  `workspaceRoots` 覆盖 0.4 环境全部目录资源；级联删除根预检与失败补偿（永久删除不先丢子代理）；
  `purgePending` 过期清理执行真实 purge；`restoreTrash` archive 模式 registry 缺失 409 且
  投影恢复顺序修正；清理脚本补齐测试前缀；`deleteSession`/`DSH_HOME` 统一修复。
- **GitHub CI**：合并的 session-manager/session-delete 不再顶层静态导入宿主包（`schemastery`/
  `dsh-tools` 改为可选/按需动态加载），无 `node_modules` 的 GitHub runner 上 `ci.yml` 双
  Node 22/24 矩阵恢复绿色。
- 验证：全量 `npm test` 0 fail / 0 skip；三闸与 `bench:gate` 14/14；隔离 0.3/0.4 宿主与真实
  web profile 复核见 [验证报告](docs/verification/2026-12-25-0.80.2-bugfix-round.md)。

## 0.80.1 变更摘要

- **遮蔽归属三分，修复面板「已回滚」计数失真**：`/api/message-ops/messages` 行新增
  `ownShadowed`（本插件回滚/删除标记遮蔽），与 `editShadowed` 互斥（edit 优先）；顶层
  `shadowedCount` 只计回滚/删除、`editShadowedCount` 计编辑替换、新增 `hostShadowedCount`
  计宿主压缩/系统重写；`shadowed` 行字段仍表示任一 replace 遮蔽。真实会话
  `session-d8f0e19c…` 的「已回滚」口径从 285 行修正为 8 行（其余 277 行为宿主压缩/重写）。
  派生对象新增 `ownShadowed` Set（增量派生同步校验/合并）；`/search` 结果新增 `ownShadowed`。
- **面板三分徽标与筛选文案**：宿主压缩行显示「宿主压缩」（Compacted），编辑替换行「已编辑替换」，
  回滚/删除行「已回滚」；筛选开关文案「含已回滚」→「含已隐藏」；旧 payload 缺 `ownShadowed`
  时仍按「已回滚」回退。
- **文案与工具清理**：清理 README/注释中「编辑并回撤重发/发送并回撤/撤销并发送」等旧术语；
  删除 `message_ops` 工具 `renderResult` 中不可达的 `case 'edit'`（工具不暴露 edit，编辑仅 UI/HTTP）。
- 验证：全量 `npm test` 0 fail / 0 skip；三闸与 `bench:gate` 14/14；宿主契约测试在 0.3.0-rc.3 与
  0.4.0-alpha.1 双跑通过；0.3/0.4 隔离宿主与真实 3080 宿主复核见
  [验证报告](docs/verification/2026-12-24-0.80.1-shadow-attribution.md)。

## 0.80.0 变更摘要

- **「笔」成为独立编辑线**：新增 `POST /api/message-ops/edit` 与独立编辑标记
  （`[消息编辑]`、`data.opsMarker:'message-ops/edit/v1'`，仍是 `system/message + surfaceOp replace`）；
  编辑不再调用 `/api/message-ops/revert`、不写回滚标记、不进出回撤 dock、不计入面板
  「已回滚」（被编辑替换的行标「已编辑替换」）、不可被 `/restore` 恢复。客户端改为
  `sendEditAndResend`：`/edit` → 官方 `prompt(...,'queue')`；文案去回撤化（「编辑并重新发送」/
  「保存并发送」等），保留「不是删除、原文仍在本地会话文件、界面不提供恢复」的诚实告知。
  旧版本写下的 `[消息回滚]` 标记保持回撤语义、可恢复。
- **回撤贴条固定在输入卡正上方**：`conversation.input.dock` 注册 `order` 从 10 提到 100
  （官方最大 20），永远是输入卡前最后一条 dock；`.mopsRd` 宽度改为官方 dock 公式
  `calc(100% - 2*side-clearance - 4*dock-inset)` / `max-width: calc(card-max-width - 4*dock-inset)`
  + `box-sizing:border-box`，不再超出输入卡左右（实测 1295 宽右栏开：输入卡 393px、
  贴条 361px，与 Goal/Timeline 对齐）；采用官方卡片外观（`--dsw-specific-menu` +
  `--dsw-elevation-panel` + 0.5px hairline），并中和紧邻 QueueDock 的负 margin 防止重叠。
- **DSH 0.4.0-alpha.1 兼容**：`engines.dsh` 声明 `^0.3.0-alpha.1 || ^0.4.0-alpha.1` 并放宽
  peers；修复 0.4 workspace v3 移除 `Workspace.path` 导致的 `workspaceRoots` 崩溃
  （回退 `registry.environments.mainDirectory(defaultEnvironmentId)`）；删除死的
  `dsh.client.inject`。0.3.0-rc.3 与 0.4.0-alpha.1 双版本隔离真机验证；真实宿主保持
  0.3.0-rc.3。
- **宿主契约测试基线修复**：`test/_host.js` 识别 `/opt/dsh-*` 与 `DSH_HOST`；
  `foldSurface`/`Session` 改从 `dsh-session-store` 加载；宿主/契约测试恢复执行。
- 测试：新增 `test/edit-independent-line.test.js`、`test/client-edit-independent-line.test.js`、
  `test/client-dock-layout.test.js`、`test/workspace-roots-compat.test.js`、
  `test/package-compat-range.test.js`、`test/host-gate-edit-marker.test.js`；全量
  `npm test` 0 fail。

## 0.79.1 变更摘要

- **视觉审计修复**：
  - 行内动作按钮（回滚 / 编辑 / 撤回）的 `:focus-visible` 焦点环从
    `--dsw-alias-border-l2`（浅色 10% 黑 / 深色 12% 白，实测对比度约 1.2:1 / 1.5:1）
    改为 `--dsw-alias-brand-primary`（真机浅色 `#0f1115` / 深色 `#f9fafb`，2px 轮廓 +
    1px 偏移），键盘聚焦清晰可见。
  - 本地提交回显（`data-pending-steering` + `data-submission-echo`）悬停时不再注入
    撤回按钮，也不再被当成用户消息注入回滚 / 编辑按钮或 `data-mops-unmatched`。
  - 面板元信息小字（轮标签、会话 id chip、副标题统计、序号、时间）、内联编辑提示、
    回撤贴条预览/丢弃链接、合并设置页会话管理与删除弹窗的小字，从 `label-tertiary`
    （真机浅色 3.71:1，Lighthouse 判红）升到 `label-secondary`（5.8:1），
    浅色主题达到 WCAG AA 4.5:1；图标类保持 `label-tertiary`（非文本 3:1 已满足）。
- **行为/性能修复**：
  - 撤回目标优先取气泡最近的 `[data-conversation-session]` 容器（多面板或切换瞬间
    不再依赖 dock 缓存而串会话）。
  - `ensurePendingWithdrawBtn` 对已注入按钮走早返回，只在按钮缺失时清理旧标记与
    查询动作行；悬停单次成本约 68µs → 43µs（含宿主监听），1000 条 pending 的
    滚动扫描 p50 约 19.3ms → 11.5ms。
- 测试：`test/client-pending-steering-withdraw.test.js` 14 条、面板 a11y 新增
  元信息对比度 1 条、`test/client-visual-audit-0791.test.js` 1 条；全量 `npm test`
  1393 tests / pass 1374 / fail 0（19 skipped）。
  真机隔离 profile（DSH 0.3.0-rc.3）复验：浅/深主题、中/英文、桌面/移动端渲染正常，
  焦点环实测 `rgb(15,17,21)`（浅）/`rgb(249,250,251)`（深），Lighthouse 面板打开时
  `color-contrast` 通过；官方宿主/插件文件未修改。
  详见 [视觉与性能审计报告](docs/verification/2026-12-22-0.79.1-visual-perf-audit.md)。

## 0.79.0 变更摘要

- **待发送插话（pending steering）可撤回**：运行中插话（`next-step` 队列）渲染出的
  `data-pending-steering` 气泡此前只有 Copy、没有撤回入口（官方 QueueDock 只管
  `next-turn` 队列）。本插件在气泡的动作行注入「撤回」按钮，点击后用官方
  `session/state` 查到 pending 的 `placement:"steering"` 项，再调
  `session/updateQueue` 的 `{kind:"remove"}` 撤回（即宿主 `agent.inbox.remove`，
  写 `agent/inbox/spliced {outcome:"canceled"}`）。**不修改官方宿主或官方插件文件**。
- 匹配规则：优先按气泡文本与队列项文本精确匹配；同文本多条时按 DOM 顺序对应；
  文本不一致但气泡数与 steering 队列项数相等时按顺序对应；匹配不到时提示
  「找不到对应的待发送插话」，不发 `updateQueue`。
- 交互细节：请求在途禁用按钮防重复提交；`session/queue-item-not-found` 提示
  「已发送或已被撤回」；`session/state` 失败显示错误；本地提交回显
  （`data-submission-echo`）不注入撤回按钮；pending 气泡不再误注入回滚/编辑按钮。
- 测试：`test/client-pending-steering-withdraw.test.js` 11 条；隔离 profile 真机验证
  「注入按钮 → 点击 → 气泡消失 / 队列清空 / toast」通过。

## 0.78.0 变更摘要

- **会话删除级联子代理**：所有删除入口（面板「删除整条会话」、侧栏删除、设置页「会话管理」删除/删除选中、`mode:'purge'`、批量接口）默认连带删除 `origin='subagent'` 的后代，不再留下父会话已删、子代理会话还留在磁盘的孤儿；fork 独立会话不连带。
- 子代理按深先后删；根标题不符或任一子代理运行中时整个删除中止、零改动；批量删除中子代理失败也不删父会话。
- 回收站条目记录 `cascadeOf`；面板恢复父条目时自动成组恢复子代理；永久删除不留回收站条目。
- 修复批量永久删除（`mode:'purge'`）对子代理仍做标题校验导致失败的问题。
- 界面文案与 `workbench_session_delete` 工具描述同步说明级联行为。

## 0.77.4 变更摘要

- `message_ops` 工具描述按 agent-experience 规则收紧：先说明动作和各自可见效果，
  再给出 idle session / workspace cwd 限制与 restore 可恢复性；不再在描述里重复
  「marker event seq」——该规则留在 `seq` 参数说明里。
- 行为与 0.77.3 相同，仅模型可见的工具定义变化。

## 0.77.3 变更摘要

- 修复 manager「工具提供」开关写错配置键：现在 delete 开关写
  `exposeSessionDeleteTool`，message-ops 开关写 `exposeAgentTool`。
- 合并客户端片段由构建脚本从 `src/merged/*/client.js` 生成，避免手工副本漂移。
- 升级说明：从 ≤0.76 升级必须重启 DSH 一次，清掉旧 client graph。

## 0.77.1 变更摘要

- 恢复 `workbench_session_delete` 开关：manager 的「工具提供」页现在把 delete 开关写入
  message-ops 的 `exposeSessionDeleteTool` 配置；打开后仍按需注入 tools 服务注册。
- 合并客户端片段改为由 `scripts/build-client.mjs` 从 `src/merged/*/client.js` 现场生成，
  不再依赖手工复制的 86 片段。
- 文档补充：从 ≤0.76 升级需重启一次，清掉 host 进程里的旧 manager/delete client graph。

## 0.77.0 变更摘要

- **代码级合并**：`dsh-session-manager` / `dsh-session-delete` 的 Host 与 Client 源码
  已复制进 `src/merged/`，由 message-ops 同一个 Host ctx 和同一个 Client 模块装配；
  npm 不再依赖这两个 scoped 包，bundle 只有一条 `dsh-message-ops` row。
- 设置「会话管理」、侧栏删除菜单、会话头部 Message ops 都由同一个插件提供。
- 合并后 manager 的「工具提供」页不再能单独开关已移除的 delete 插件行；侧栏删除与
  `/session-manager/api/delete` 仍可用，`workbench_session_delete` 模型工具默认不注册。
  （**0.77.1 已通过 message-ops 的 `exposeSessionDeleteTool` 恢复该开关**。）

## 0.76.1 变更摘要

- 文档同步：修正安装热加载说明、内部依赖说明、manager/delete 的 scoped 包名与安装命令。
- 代码与 0.76.0 相同；此版本仅让 npm README 与 GitHub 文档一致。

## 0.76.0 变更摘要

- **npm 单包安装**：安装 `@240xu/dsh-message-ops@0.76.0` 即包含 manager/delete；
  内部包改为 `@240xu/dsh-session-manager@0.2.9`、`@240xu/dsh-session-delete@0.1.6`。
- 一个 profile bundle 注册三条 host row；全新 profile 实测一条命令安装，boot 同时加载三个 client。
- 仍复用 manager 的 `delete-core`，没有复制删除实现。

## 0.75.5 变更摘要

- **合并 bundle**：`@240xu/dsh-message-ops` 通过内部依赖和 `cordis.patch.yml`
  同时注册 message-ops、`dsh-session-manager`、`dsh-session-delete` 三条 host row；
  profile 只保留一个 bundle，客户端仍加载三个 client module。
- 目的是消除“删除、归档、会话管理分散在三个插件”的误删风险；会话管理/侧栏删除
  仍复用 `dsh-session-manager/delete-core`，没有复制删除实现。
- 兼容 DSH **0.3.0-rc.1**；本机部署使用本地 tarball，未发布 npm。

## 0.75.4 变更摘要

- 兼容声明扩展到 **DSH 0.3.0-alpha.1**；代码与 0.75.3 相同，仅放开 peer 范围，
  避免升级到 0.3.0 后被版本豁免保护。

## 0.75.3 变更摘要

- **回撤后失败回合不再残留**：整轮回撤后，`visibleTurns` 不再把
  `system/message`（系统提示）当成「本轮还有可见消息」，因此 `turn-process` /
  `turn-error` chrome（处理失败卡片、复制/点赞/分享/数据库/时间动作栏）会随回合隐藏。
- **「已注入上下文」过程组隐藏**：这类 `data-step-process` 组没有
  `data-chat-node-key`，只有 `data-chat-flow-key`；现在按 flow-key 里的
  `input-message` 命中 `shadowed` 时整组设为 `hidden="until-found"`，恢复时解除。
- 回归：`surface-visibility` 11/11、相关客户端锁 36/36 PASS；demo 失败回合回撤后
  只剩 `1 轮待恢复（共 4 条仍被回撤）`。

> [验证报告](docs/verification/2026-12-10-0.75.3-revert-turn-chrome.md)。

## 0.74.0 变更摘要

**会话管理入口收口**（按用户指令：设置页由「会话管理」代替「消息操作」；侧栏只留一个删除项）。

| 项 | 改法 |
| --- | --- |
| 设置分区移除 | 删除 `settings.section`「Message ops」分区（回收站列表 / 会话清理 / 入口位置切换）；设置页只保留 `dsh-session-manager` 的「会话管理」 |
| 侧栏删除项移除 | message-ops 不再注册 `contextMenus` 会话删除项、不再注入自绘兜底项、删除 86 对话框与侧栏观察器；会话删除统一由 `dsh-session-delete` 承担 |
| 回收站入口兜底 | 旧偏好 `settings` 归一为 `floating`，回收站胶囊默认常驻（否则最后一个会话删掉后无入口） |
| 死端点清理 | 删除仅被侧栏对话框使用的 `GET /api/message-ops/session/info` 路由 |
| 保留 | 面板、消息级回撤/编辑/删除、面板回收站 Tab、浮层胶囊、面板底部整会话删除与批量/清空 API 均保留 |

## 0.73.0 变更摘要

**回撤 / 原地编辑按钮的可用性**（用户反馈「按钮一直是暗的、回撤不了；亮暗时机不像官方 Copy」）。

| 项 | 改法 |
| --- | --- |
| 根因 A | `fetchRows` 把「普通发送前」的全量行表按 `cached.at >= __surfaceChangeAt` 一直复用（只有插件写 / 跨标签页才推进该时刻）→ 新消息不在索引 → `data-mops-seq` 永远打不上 → 按钮 `disabled`。改为：当前渲染的用户块有 id 不在索引 → 绕过 1s 读合并、带 `since` 增量刷新（后台 500ms 节流；点击路径 `force` 不受限） |
| 根因 B | 未配对不再置灰：按钮保持亮态可点，点击先补配对再取 seq；只有 busy（写请求在途）才禁用。与官方 Copy 的「可见即可用」一致 |
| 索引代数 | `adoptSurfaceRows` 记录 `rev`，`ensureAssign` 的 `dataSig` 含 rev：新索引落地必重跑一次配对，避免「签名相等 → 跳过 → unmatched 钉死」 |
| 运行中 | 运行中点击回撤给本地化「先停止会话再回撤」提示（不发必 409 的 POST）；服务端 409 文案也本地化 |
| 测试 | 新增 3 条真执行用例（缺锚点亮态 + `since` 增量 + 补齐打标、hidden 行不触发刷新、运行中零 POST）；全量 1390 项 |

## 0.72.0 变更摘要

| 项 | 改法 |
| --- | --- |
| **列表按轮分组** | 每轮首行显示「第 N 轮」+ 细分组线；行高仍 46px（标签塞进序号列）。轮号按时间顺序编号，**组头按显示顺序**判定 |
| **工具行可读** | `[tool] bash` → `[tool] bash · cd /path && grep -n …`：白名单实参（`command/query/url/file_path/pattern/path/name`），单行化 + 79 字符截断；**不做**通用 JSON 序列化（体积与泄密面） |
| 修 bug ① | `tool/call` 行此前没有 `turnStartSeq`（服务端只标了 user/assistant/system）→ 面板里**一行一轮**的怪相。两条派生路径（全量 + 增量）都补上，增量对拍用例防止再漏 |
| 修 bug ② | 组头若按时间顺序算，标签会落到列表**最底部**（降序列表）+ 单行轮直接滚出屏幕。改为按显示顺序 |

## 0.71.0 变更摘要

**消息操作面板 UI/UX 重做**（用户反馈「难看、体验差」）。改动前后截图见
[验证报告](docs/verification/2026-12-05-0.71.0-panel-redesign.md)。

| 项 | 改法 |
| --- | --- |
| 居中弹窗 → **右侧抽屉** | 贴右、满高、左侧圆角 + 反向投影、淡遮罩；≤720px 自动整宽 |
| 标题区噪音 | 三行（大写 kicker + **裸 sessionId 两遍**）→ 标题 + 可点复制的 id chip + 一行「132 条消息 · 0 条已回滚」 |
| 标签 | 裸文字下划线 → 分段控件（灰 track + 白活动块），计数独立数字胶囊 |
| 行 | `U/A/T/—` 单字母边框块 → **彩色圆点 + 本地化角色词**（列 74px）；栅格 `46/74/1fr/48`；行高仍 46px |
| 已回滚 | 只是变灰 → **可见胶囊「已回滚」**（眼睛能看到原因，且不重复念给读屏） |
| 筛选 | 黑块 + 文字混排 → 统一胶囊按钮；「包含已回滚」右对齐小开关 |
| 详情/底栏 | 空白带 + 孤立删除链 → 圆角详情卡（封顶 37% 自滚动）+ 贴底工具条（计数左 / **填充红**危险按钮右） |

顺带修两个真问题：① 样式表里**两套 `.mopsRole` 规则互相覆盖**（旧单字母框把新角色词裁成 2 字符）——
删掉 4 条旧行规则并确立「覆盖层放样式数组末尾」；② 标题缺失时**退回成 36 位 sessionId** → 按裸 id
归一比较后退回「消息操作」。a11y 不变量（名称=内容、触控目标 ≥24px、减少动效、详情封顶、行高 46px）
全部保持，其中「已回滚/角色词可读」是被**加强**的。

## 0.70.1 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **浏览器侧缓存无界增长** | `__panelMessages`（每会话整表行）与 `__panelTextCache`（全文）只增不减：一页里翻 N 个会话常驻 N 份行数据（6000 行 ≈ 0.7MB/会话），读过多少全文就留多少条 | 封顶：**行缓存 8 个会话、全文缓存 400 条**（插入序淘汰最旧），尾窗元数据同样封顶 |
| **死代码** | 0.47.1 自建 Host 围栏的遗留纯函数 `isConfiguredTrustedHost`（33 行）+ `__trustedHosts` 状态 + 一个未使用的 `_internalsClearStage`，以及 0.70.0 留下的未用常量 `PURGE_META_WHAT` —— 全部零调用 | 删除；复扫「定义即唯一出现」的符号 = **0** |

> 内存实测（详见验证报告）：插件常驻 **≈1.4 MB RSS**（宿主 315MB → 317MB）；
> 会话派生缓存 **≈8 MB heap / 6000 行会话**，硬上限 96MB 估算（估算偏保守，不会低估真实堆）；
> 写路径索引 ≤16MB；RSS 在批量读大日志时会一次性膨胀到数百 MB 但**heap 严格线性**，是分配器保留页而非泄漏。

## 0.70.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **删除只能进回收站，live 会话还要重启才能彻底删** | 侧栏「删除会话」的确认层是「我确认」式的必勾项，勾不勾都只能移入回收站；live 会话只做 archive 墓碑，文件要等宿主下次启动才清 —— 用户想「现在就删干净」没有出路 | 那个勾选改成**模式开关**：**不勾 = 移入回收站**（7 天可恢复，与旧行为一致），**勾上 = 永久删除**（不进回收站、当场彻底、live 也不需要重启）。设置页批量删除同样多一个「永久删除」勾选 |
| **永久删除的实现** | 宿主没有删除会话的公开 API（官方语义 archived but never deleted） | 照 `dsh-plugin-session-delete` 的链路顺序自写：会话锁 → 标题校验 → 运行中 409 → **flush** → **摘除内存 store** → 删目录（两种 id 拼写）→ 清投影 → **重扫两轮**（dispose 会重建目录）→ 仍有残留则 500 列路径 → 最后清工作区记账 → 全没动到则 404 |
| **唯一依赖私有成员的地方（如实记录）** | `sessions.store` / `detachEntered` 在 0.2.3 是 TS `private`（运行时可用）——这是「不重启就删干净」的唯一办法 | 全部 feature-detect + try/catch；`detachEntered` 不可用则退 `store.delete`+`attachments.delete`；两者都没有 → **降级为移入回收站**并返回 `degraded:'detach-unavailable'`，UI 明说「需重启清理」，**绝不假装删净** |

## 0.69.1 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **`logBytes` 名存实亡（写超时自适应从未生效）** | 0.68.3 计算该字段用了未导入的 `fs.statSync` → `ReferenceError` 被 `try/catch` 吞掉 → `logBytes` 恒缺失，客户端一直退回 15s 固定写超时。**不抛错、不改任何既有断言**，只在真机核验时以「字段是 None」暴露 | 补 `statSync` 显式导入；新增端到端用例：`logBytes` 必须存在且**等于磁盘真实大小**、紧凑与全量两条视图路径都带、日志消失时只少该字段不阻断读 |

> 同源问题一并修：0.69.0 的 `dropUnreadableStages` 也用了未导入的 `fs.rmSync`（stage 垃圾清理
> 全部静默跳过），现同样改成显式导入 —— 两处都是「字段/分支在源码里存在，但端到端没断言」的产物。
> 教训已写进报告：**服务端新增响应字段必须配一条真调路由的用例**。

## 0.69.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **回撤/删除的磁盘提交每次都要全量解压日志** | store-miss 会话每次 `revert`/`delete` 都 `readSessionLog` 整份日志（21k 事件 ≈1.1s、28.8MB ≈2s），其中读盘占 85–96%；连续两次回撤等于把这份成本全额再付一遍 | 新增 `src/log-index-cache.js`：按日志文件维护紧凑派生索引（类型表 + surface 节点序 + 替换区间 + turn/step 窗口终态），命中后只校验前缀指纹 + 只解最后一帧。**真机 HTTP：191ms → 9ms（≈21×）**；进程内 `read` 阶段 1083ms → 0.9ms。失效判据保守（ino/dev、size 变小、size 同但 mtime 变、首尾 64B 前缀逐字节、追加段必须是完整帧链且 seq 稠密延续），任一不符即丢弃索引退回全量读 |
| **冷启动 deferred purge 的元数据永远清不掉** | 启动清扫的 `setTimeout(0)` 常早于宿主注册 `storageDomain`/`workspaceRegistry`，宿主元数据（workspace.json 的 sessionIds/archived、projcache 行）随每次删除线性残留 | 改成「先清元数据、成功后才删回收站条目」；清不干净就把条目保留并标 `metaPending`，同一进程内 2s 后补扫一次（最多 2 次），跨启动累计 3 次仍不行则放弃条目并明确 warn 留下什么 |
| **损坏/缺字段的 stage 永不清理（静默毒丸）** | 非法 JSON 每次启动重复 warn、文件不删；缺 `sessionId` 的既不提交也不清理、**零日志**；过期且缺 `sessionId` 只 warn | 启动清扫按**磁盘文件名**兜底（`listStageFiles`）：能按文件名回填 `sessionId` 的回填并规范化为 `<bare>.json` 后正常提交，不能的按过期删除，每个文件最多 warn 一次 |
| **不可能成功的 stage 无限重试** | 目标指向 surface 头节点这类必然 409 的 stage，每次启动都重试、文件永久留盘 | 累计 `autoAttempts`，**第 3 次失败后清掉**并 warn（保留暂时性 409 如「会话运行中」的重试空间） |
| **启动日志噪音** | 每次启动固定打 6 行内部诊断，`sessions=undefined` 容易被当成故障 | 默认静默；`DSH_MESSAGE_OPS_DEBUG=1` 打开全部诊断 |
| **数据目录被篡改 → 500「internal error」** | `message-ops` 被换成文件（ENOTDIR）、`prefs.json` 是目录（EISDIR）、同名已存在（EEXIST）都落 500 泛化错误，用户看不到是什么形状问题 | 归入「存储布局冲突」→ **409** + 说清期望形状与下一步（`STORAGE_LAYOUT_CODES`），写路径同族也映射 |
| **apply 重放时启动清扫会重跑** | 宿主若重放 `apply`，清扫语义随重放时机漂移（服务可见性不同） | 进程级一次性 latch，清扫只跑一次 |
| **降级告警文案过期** | 提示「fallback to loopback/same-origin fence」，但 0.61.0 起已无该围栏 | 改为「only BrowserAuth cookie validation（source trust is the host's responsibility）」 |

> 本轮另有一份**冷启动/极端条件真机验证**（另一独立 DSH 实例，端口 3110–3126，全新 `DSH_HOME`、
> 旧宿主 0.2.2、只读目录、损坏 manifest、超大会话、配置极端等 100+ 场景）驱动了上表后 6 项，
> 详见验证报告。

## 0.68.3 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **删除/回撤 system prompt 头节点 = 不可逆丢数据** | 单节点遮蔽 system 头返回 200，宿主校验也 PASS；但此后 `restore` 只能返回 `restoredCount:0`——系统提示**永久不在 surface 上**，插件没有任何手段恢复，UI 还报成功（工具面还能把这个 seq 喂给模型） | 单/多节点**一律 409**（磁盘 + live 两条路径、revert + delete 两个动作）；live 面拿不到事件本体时按保守口径拒绝 |
| **日志被外部删掉后会「重建」成无 header 文件** | 若日志在「读盘规划」与「追加」之间被 `rm`，写入口返回 200 并**新建一个只有本批次事件、没有 header 的日志** → 此后读写全 409，`repair-log` 也救不回 | 预追加校验：`stat` 拿不到文件 → 409 零写入；`diskAppend` **去掉 `O_CREAT`**（追加绝不创建日志） |
| **restore 缺读路径那把闸** | 超过 `MAX_SPAN` 的伪造 marker 区间：读路径 409，`restore` 却 200 并写入 | 取候选前统一起闸（非负安全整数、`end-start <= MAX_SPAN`），与读路径同文案同状态码；反向区间沿用既有决策（不出候选、不抛错） |
| **零进展的重复恢复刷日志** | `upToSeq` 早于候选时每次请求都追加一条 notice（连发 5 次日志 1075→3647 B），marker 仍 pending | 同一「零进展」段已有记账 → 409，不再写事件 |
| **写超时自适应** | 固定 15s 在 30MB+ 会话上不够，超时后用户重试会撞上「其实已写成功」 | `/messages` 带 `logBytes`，客户端按 `clamp(15000, 60000, 15000 + ceil(MB)*4000)` 放大超时；超过 3s 提示「仍在写入，不要重复点击」 |

> 本轮另做了 **100 个用例的极端条件扫射**（日志规模 / seq 边界 / 头节点 / marker 套 marker /
> 并发 / 磁盘异常 / 日志损坏 / 会话状态 / stage / 时间跳变 / HTTP / 客户端时序 / opId），
> 其中 96 项符合期望，上表 4 项已修并加回归锁 —— 详见
> [验证报告](docs/verification/2026-12-04-0.68.3-revert-extreme-hardening.md)。

## 0.68.2 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **批量还原（按级联组）** | 级联删除后回收站里是「父 + 若干子」分散条目，只能逐条点恢复 | `POST /session/restore-batch {trashIds}`：按 `cascadeOf` 排序（根在前、后代在后）后逐条恢复、部分成功；设置页给每一组一个「恢复整组」按钮 |
| **写操作幂等（`opId`）** | 「已成功但响应丢了」的重试会再写一遍；`/restore` 重复执行会追加**两份重放副本** | 客户端为每个用户动作生成 `opId`，重试复用；服务端 LRU（512 / 10min）命中即返回首次结果并标 `idempotent:true`；只缓存成功结果 |
| 顺带 | 批量还原的排序比较函数里读清单会抛 404，一条坏 id 让整批失败 | 比较函数吞掉读取异常，坏 id 落到逐条 `failed` 里 |

## 0.68.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **设置页批量删除（会话清理）** | 只能一条条右键删；子代理会话不在侧栏、父会话删掉后它们变成「看不见也删不掉」的孤儿 | 设置 → 消息操作新增「会话清理」：多选（运行中不可勾）、全选、级联开关、两步确认；`POST /session/delete-batch` 逐条串行**部分成功**，单条失败不影响其它，上限 200 |
| **子代理级联** | 同上 | 谱系索引只读**会话头**（前 64KB，不解压正文）建 `parentSession → children`；`origin='subagent'` 的后代**深先**删除并在回收站清单记 `cascadeOf`；**fork 出来的独立会话不连带**，在结果与 UI 里点名「N 个 fork 未受影响」 |
| **回收站一键清空** | 条目多时要一条条点「永久删除」 | `POST /session/purge-all {confirm:true}`：逐条部分成功，四类结果分开返回（`purged` 真删 / `deferred` 宿主重启后删 / `forced` 强删 live / `failed` 逐条原因）；`confirm` 缺失 → 400，超过 500 条 → 413 |
| 顺带 | 回收站列表看不到「这条属于哪次级联删除」；会话清理列表曾用 `setInterval` 轮询（把测试进程挂住） | `listTrash` 透出 `cascadeOf`；去掉轮询，改「挂载读一次 + 手动刷新 + 删除后重读」 |

## 0.67.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **删除会话菜单不是红字（且会注入到错的菜单）** | 自绘 `button` 挂在 `[role=menu]` 卡片**外面**（拿不到宿主的行几何/图标尺寸/hover/focus 样式）；先打开别的菜单再右键会话时，项会被注入到**那个**菜单，会话菜单反而没有 | 改用宿主官方 `contextMenus.register({ target:'session', danger:true, separatorBefore:true, afterContent:true })`：红字、危险 hover、`role=separator`、方向键可达、**选中后宿主先关菜单再执行**全部由宿主负责；只有宿主没有该服务（极老版本）才回落到自绘项 |
| **确认要「把整个会话标题重新输入一遍」** | 长标题/中文输入法下极易输错，且对读屏不友好（期望标题放在 `aria-hidden` 里） | 改为**一个勾选**：`我知道该会话将被移入回收站，7 天后自动清理`；未勾选时删除键 disabled，勾选后才可提交。服务端仍校验 `confirmTitle`（保留「对话框打开后会话被改名/替换」的陈旧目标保护） |
| **运行中的会话要走到提交才报错** | 对话框不读 `running`，用户抄完标题才吃 409 | 打开即禁用并说明「会话正在运行：先在宿主里停止它」；live 会话额外说明「文件在宿主下次启动时清理」 |
| **焦点与层级** | Esc 后焦点掉到 `<body>`；遮罩 `z-index` 越过宿主 Modal/Toast | 对话框焦点回会话行（行已卸载则回侧栏）；层级降到与宿主 Toast 同层（1100） |
| `/redo` 不取消待提交回滚 | opencode 的 `unrevert()` 是免费取消，我们按 `/redo` 什么都不发生 | `/redo` 先看有没有 stage：有则 `POST /stage/cancel`（日志零改动）并提示「已撤销这次回撤」 |
| 其余 | `kind:'restore'` 的横幅文案/计数错位、`stageSupported` 只置 true 不清零 | 按 kind 区分文案；每次加载按响应重设能力标记 |

## 0.66.4 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **登记回撤后立刻发消息会丢 prompt（P0）** | `agent/pre-step` 提交时宿主正处于 running phase，写路径的 busy 闸 409 → 闸 `reject` → 宿主**丢弃已 claim 的用户消息**（界面表现为「发了没反应、输入框空了」） | pre-step 触发的提交**豁免** busy 闸（opencode 的 `cleanup()` 本就在 `prompt()` 内）；存储/宿主未加载等真失败才 reject |
| **pre-step 磁盘提交可能写坏日志（P1）** | 拿不到宿主内存面时走磁盘路径，先写字节再 reject，宿主随后按内存 max+1 发号 → duplicate seq | 新增 `liveOnly`：拿不到内存面就**一个字节都不写**，直接 409 |
| **撤销/新登记被在途提交吃掉（P1）** | 提交在途时 `/stage/cancel` 谎报「日志未改动」；提交成功又无条件删掉期间新登记的 stage | cancel 在途 → 409；单飞按 stage 代际分键，成功后只删本次那份 |
| **毒丸 stage（P1）** | 目标被别处遮蔽后提交永久 409，此后每条消息都被 pre-step 丢弃 | 「目标不可见/不存在」视为动作已失效：清 stage + 返回 `dropped:true`，如实提示 |
| **注入器不感知 stage（P1）** | 缓存命中等路径拿不到 stage，staged 行仍可点击、`/undo` 可能再选中它 | 三条刷新路径都并入 stage |
| P2 一批 | 迟到 `/stage/state` 擦横幅、过期 stage 文件永不清理、`ttlMs` 读回漂移 10s、配置 0 重启仍自动提交、提交 404 当错误、cancel 忽略 `cancelled:false`、非法 sessionId 三条路由不一致 | 逐项修复（详见验证报告） |

## 0.66.2 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **回滚标记会逼宿主重写系统提示** | marker 的 `source` 只有 `kind:'system-prompt'`；宿主 `dsh-system-prompt` 投影对 `sections === undefined` 会置 `sections:[] + needsRebuild:true`，下一轮**重写整个系统提示节点**（头部 replace），一旦任何 section 变化就打掉模型侧前缀缓存 | marker/notice 的 `source` 显式带 `sections: []`（宿主投影据此 `return state` 零改动）；用宿主源码直测新旧两种写法的投影结果，并入回归锁 |
| **stage 让增量缓存全部失效** | 有 stage 时 `/messages` 强制 `full:true` → 一个人点回滚，所有客户端的 `since` 缓存作废 | 服务端只下发 `stage` 摘要（**不再**在行上打 `staged`），客户端 `applyStageToRows` 本地推导；撤销时按 `stagedWasShadowed` 精确还原 |
| 实测 | — | 6001 行夹具：全量 3.69MB/509ms；增量 36.8KB/14ms；**有 stage 时仍 36.8KB/14ms（`full=false`）** |

## 0.66.1 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **对齐 opencode 的三个语义偏差** | ① stage 未校验「会话正在跑回合」（opencode 是 `assertNotBusy`）；② 原文回填发生在提交时（opencode 在回滚那一刻就回填）；③ `/undo` 仍走同步直写，比按钮慢一个数量级 | ① `POST /stage` 增加 `isRunning` → 409；② 回填前移到 stage 时刻；③ `/undo` 改走 `postStageOrDirect`（stage 优先，旧服务端自动退回直写），文案如实写「已回撤 · 尚未写入日志」 |
| **`/undo` 用精确遮蔽集** | `/undo` 仍按 `seq >= 目标` 猜遮蔽（0.65.0 只改了面板与行内按钮） | 传入响应里的 `shadowedSeqs`，与服务端逐 seq 一致 |
| 文档 | — | 新增 [opencode 语义对齐审计](docs/verification/2026-12-03-opencode-semantic-parity.md)（15 项对照、真机 9/9、不可消除差异 3 处、待补缺口 5 个）与[完整计划](docs/plans/2026-12-03-complete-plan.md) |

## 0.66.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **回撤「秒响应」（opencode 级）** | 每次回撤都要同步读盘+追加（6k 行 354ms、12k 行 552ms、30MB ≈2.3s），界面在等待期被锁 | 对齐 opencode v1：`POST /stage` 只写一小块元数据（实测 p95 0.05ms），界面立刻隐藏行；真正落盘由「立即提交 / 发消息前（`agent/pre-step`）/ 10s 定时」触发。撤销 = `POST /stage/cancel`（删文件，日志零改动，等于 opencode 的 `/redo`） |
| **seq 撞号根治** | 插件读盘算 max 后，宿主自己的 live flush（如 `session/end-seed`）可能插进来；磁盘直写与 live 写又互不可见 → duplicate seq → 此后该会话消息级写全 409 | 三道防线：磁盘写前校验（size 未变 + 尾部 max == `startSeq-1`，冲突重读重规划，最多 3 次）；live 写前校验「磁盘不领先于宿主内存」；写后完好性自检 |
| **数据自救** | 已被写坏的日志无法从 UI 恢复 | `scripts/repair-log.mjs`：`--scan` 扫全库；默认 `--mode=renumber` **零内容丢失**（重排 seq + 改写 6 类交叉引用），`--mode=truncate` 可显式截断；写前自动备份 |
| **兼容** | 旧服务端没有 stage | `/messages` 返回 `stageSupported`；旧服务端 → 客户端仍走原来的直接写路径 |

## 0.65.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **首屏快速安装** | 顶部原「10 秒速查」把版本说明、能力清单、安装命令混在一起，命令还停在 0.62.0 | 首位换成 **「快速安装（10 秒）」分区**：一条可复制命令 + 重启说明 + 三条自检 + 三个入口表 + 卸载/升级；版本说明下移为「版本要点」，详细安装改名「安装细节」 |
| **回撤精确遮蔽（错位修复）** | 客户端按 `seq >= 目标` 猜遮蔽范围，与服务端规划不一致时会把用户没点的行也标成「已回滚」（真机：点第 3 条，第 1 条也消失） | `/revert`、`/delete` 响应新增 `shadowedSeqs/startSeq/endSeq/cursor`；面板与行内按钮只按服务端集合打补丁 |
| **回撤提速** | 一次回撤 = 写盘 + 客户端 650ms 后整表重拉（大日志 4~9MB / 45~70ms 解析） | 拿到精确集合后**跳过整表重拉**（界面此刻已是权威状态；下次打开由前缀摘要不一致触发全量，安全方向）；写后水位随响应返回 |
| **seq 单基准（数据安全）** | 宿主 live 写有异步批窗，磁盘落后于引擎已分配 seq；磁盘路径按「文件 max+1」发号会**撞号**，写出 duplicate seq 的日志 → 宿主判 not dense → 该会话此后所有消息级写 409 | 磁盘路径先等宿主把批窗刷下来（2s 内轮询），追不上就 409 让用户重试；**绝不按旧 max 发号** |
| **恢复防重** | 贴条「恢复」的防重只有 React state，同一 tick 双击/双 Enter 可发两发 POST；恢复是追加语义 → 两份重放副本 | 加模块级 in-flight 集合同步占位（请求结束释放） |
| **离线修复工具** | 已经被写坏的日志无法自救（读 200 / 写全 409） | 新增 `scripts/repair-log.mjs`：`--scan` 扫全库；默认 `--mode=renumber` **零内容丢失**（按文件顺序重排 seq + 改写 `surfaceOp/sourceEventSeqs/restoresSeq/restoredSourceSeqs/replayedFrom/boundary`），`--mode=truncate` 可显式截断；写前自动备份 `.corrupt-<ts>.bak` |

本轮测试：**1253 tests / 1249 pass / 4 skip / 0 fail**；新增 4 个用例文件（精确遮蔽集、面板补丁+免重拉、seq 单基准、修复工具）。

## 0.64.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **回收站搬进设置** | 回收站入口是右下角浮层胶囊，占界面、也不在设置里；用户要求「丢设置里去」 | 设置导航新增「消息操作」分区（`settings.section`）：回收站列表（恢复 / 永久删除 / 状态注记）+「打开回收站」+「回收站入口显示位置」。默认位置改为**设置页**，浮层胶囊默认不再出现 |
| **显示位置切换** | 只有一种入口形态 | 三选一：`设置页（默认）` / `侧栏底部`（侧栏 footer 图标+计数）/ `浮层胶囊`（旧位置）。选择持久化到 `<DSH_HOME>/message-ops/prefs.json`（原子写、0600），换标签页/刷新/重启都生效；`GET|POST /api/message-ops/prefs` 为唯一读写口 |
| **永久删除可不重启** | 宿主仍加载着会话时（`pending-move`）只能延后到重启，用户点了「永久删除」还得等重启 | 延后横幅里提供 **`仍然立即删除`**（二次确认）：删掉整个会话目录（父目录消失 → 宿主下一次 `open(path,'a')` 得 ENOENT，不会长出半截日志），并清回收站条目与投影/工作区/归档元数据；运行中仍 409。默认仍是「重启后自动删除」 |

## 0.63.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **活会话永久删除改为延后** | 会话被侧栏删除时若宿主仍加载着它，文件不能立刻删（宿主可能按路径重开日志 → 半截日志），旧实现对此直接 409：`session is still loaded in the host; restart the host before deleting its files`，用户点了「永久删除」只看到报错 | `POST /session/purge` 遇到 live 的 `pending-move` 条目改为 **200 + `deferred:true`**：把意图写进清单（`purgePending`），宿主**下次启动**时由 apply 期 `sweepDeferredPurges()` 真删文件并清宿主元数据（启动日志 `deferred purge swept: <trashId>`）。响应/横幅说明「重启宿主后自动删除」，条目行提前标注「文件仍被宿主占用」 |
| 非 live 路径不变 | —— | 非 live 的 `pending-move` 仍立即删除；**未点过**永久删除的 `pending-move` 仍保留 7 天可恢复，不会被 sweep 误删 |

## 0.62.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **侧栏菜单换成「删除会话」** | 侧栏右键菜单里的「消息操作」与面板头部按钮重复，且用户要的是**删整条会话**（0.61.0 只做到了面板里的删除） | 菜单项改为「删除会话」（`data-dsh-message-ops-delete`，垃圾桶图标），移除「消息操作」项；面板入口仍在会话头部按钮 + 回收站胶囊。**没有**可用的宿主官方会话删除 API（`deleteSession`/`removeSession`/`purgeSession`/`trashSession` 全仓 0 命中，宿主 UI 只做归档），所以仍走插件自己的「移入回收站 + 7 天可恢复」流程 |
| **两级确认** ⚠️ **已被 0.67.0 取代**（改为单个勾选） | 一步确认框容易误删整条会话 | ①普通确认框列出影响（标题、7 天可恢复、可永久删除）→ ②展示标题、要求照抄才能提交（输入不匹配时按钮 disabled）；`aria-modal` + 焦点陷阱 + Esc 关闭并把焦点还给唤起元素。**现行为**：单层对话框 + 一个勾选（未勾选时删除键 disabled），服务端仍校验 `confirmTitle` |
| **删除所需信息单点** | 面板删除要 `confirmTitle`，对话框不该为此拉整段 `/messages` | 新增只读 `GET /api/message-ops/session/info`（`{sessionId, title, confirmTitle, running}`），标题链与面板 `/messages` 同源（`resolveDeleteConfirmation()` 与 `POST /session/delete` 共用唯一实现）；只读端点不搬动任何文件（有测试锁） |
| **agent 工具默认不注册** | 用户问「`message_ops` 为什么会给 agent 提供」——模型侧默认获得改写会话历史的能力，没必要 | 新增 `config.exposeAgentTool`（布尔，默认 **false**）。默认不注册、也不进入 `ctx.inject(['tools'])` 等待；打开后行为与 0.61.0 完全一致。HTTP 面与面板不受影响 |

## 0.61.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **移除 HTTP 来源校验** | 经 `--trusted-host` 暴露的站点（如 `dsh.sepic.space`）被插件自建围栏 403：`读取失败：untrusted request origin (loopback Host + same-origin only)`。成因是 0.2.3 的 `connection.admit` 因插件未声明 inject 抛隔离错误 → 降级到「只认回环 Host」的静态围栏，而宿主自己的 `/api` 对同一请求是放行的 | 来源（Host / `Origin` / `sec-fetch-site`）校验**整体移除**：来源信任交还宿主；剩下的防线是宿主铸的 HttpOnly + **SameSite=Strict** 签名 cookie（跨站请求带不出 → 401；DNS rebinding 的伪造 cookie 签名必失败）。`config.trustedHosts` 保留解析但不再决定 403 |

## 0.60.0 变更摘要

| 项 | 问题 | 改法 |
| --- | --- | --- |
| **跨进程写互斥** | 同 `DSH_HOME` 双宿主并发写同一会话：0.59.0 探针实测 **93.3%（14/15）** 日志被宿主判 corrupt（重复 seq），插件读侧看不出 | 插件级锁文件（`<日志>.mops-write.lock`，30s 租约 + `rename` 原子抢占 + token 比对释放），磁盘写路径固定「进程内锁 → 跨进程锁 → seq 密度闸 → 追加」；锁忙 → **409** + `Retry-After`。两轮探针 **18/18 对并发写宿主校验全过、损坏 0** |
| **只读尾窗说明条** | 超大会话只读时 `.mopsPartial` 没有 CSS 规则，继承正文色、无警示形态（「写操作全部禁用」看起来像普通文字） | 复用横幅级排版 + 3px warn 边框 + warn 底色/文字：浅色 **5.16:1**、深色 **9.51:1**（基线靠继承色「碰巧」18.9:1 但看不出严重性）；写按钮仍 disabled，DOM/i18n 零变化 |
| **成功横幅对比度** | `.mopsBanner.ok` 浅色正文 **2.11:1**（AA 不达标） | 同 0.59.0 的 `@supports` + `color-mix(ok 55% + label-primary)`：浅色 **5.38:1**、深色 9.09:1；每个 `var()` 带兜底 |
| **安装方式合规** | 宿主侧通知明确：DSH 插件只能用 `dsh plugin add`，npm 装会双 Cordis、丢 pnpm patch、不进 bundles | README 新增「安装（必须用 dsh plugin，不要用 npm）」章节（正确命令/精确版本/三条验收/误装迁移/卸载/重启），新增自动闸 `npm run verify:install` 进 `npm test`；并从 registry 真机验证 `dsh plugin add @240xu/dsh-message-ops@0.61.0` 可用 |

## 0.55.0 – 0.59.0 变更摘要

0.49–0.54 的过程记录见各轮 `docs/verification/` 报告；这里只列 0.55.0 之后对使用者可见的变化。

| 版本 | 变更 |
| --- | --- |
| 0.55.0 | 三入口（HTTP / 工具 / 面板）一致性 8 处漂移修复（工具描述不再声称「隐藏行没有正文」、裸 `partial` 不再被误判为只读、`/search` 用 live 面、工具新增 `search`/`text`）；purge 走宿主正规 seam 清理 `session_projcache` 与 `workspace.json`；i18n 键与端点文档两个自动闸进 `npm test` |
| 0.56.0 | 面板可访问性 8 缺陷（已回滚行对比度 2.78→4.95:1、恢复/永久删除成功有读屏播报、IDREF/aria-selected 修正…）；就地编辑 11 缺陷（IME 组词中 Esc 丢字、提交后焦点落 body、消息被别处回滚后编辑器残留…）；0.2.3 真机全流程 7/7；面板虚拟滚动与行数无关（12000 行同 200 行），compact 载荷预算回归锁 |
| 0.57.0 | 嵌套确认层模态隔离（`inert`/`aria-hidden` + `aria-modal` 降级）；错误面 14 修（坏日志 500→409、MAX_SPAN 404→409、ENOSPC 500→507、工具面与 HTTP 同投影、不泄绝对路径…）；14 项性能/内存闸进 CI；配色按「不覆盖宿主主题」收敛 |
| 0.58.0 | `GET /messages?since=<cursor>` 增量协议（重复打开 437B vs 全量 6.25MB）；写锁等待超时/断开取消（503 + `Retry-After`，`config.lockWaitTimeoutMs` 默认 10s）；Chrome 真机验收把面板 Lighthouse 从 96 拉到 **100**、console 0 warn |
| 0.59.0 | 跨标签页失效同步（BroadcastChannel + 250ms 防抖，其它标签页面板走 `since` 增量，真机 +457ms）；横幅正文对比度 1.99→5.16:1（深色 9.51）；并发写坏日志**拒写**（seq 稠密/唯一校验，重复或缺口 → 409 且零字节变化） |

0.59.0 时规模：**1242 tests / 1238 pass / 4 skip / 0 todo / 0 fail**（`npm test`）；
`npm run bench:gate` 14 项性能/内存闸全绿（派生缓存 4/48 条、热读 p50 <1ms、
尾窗命中 ~0.5ms、增量 4.6ms 且 10× 于全量、compact 504B/行）。

已知限制（详见各轮报告）：

- 跨标签页同步只覆盖**同源同浏览器进程**（`BroadcastChannel`）；Desktop↔Web、远程设备、
  不同宿主进程之间不会实时同步（要覆盖需服务端推送或轮询，属新契约）。
- 同一 `DSH_HOME` 起**两个宿主进程**并对同一会话做消息级写，宿主本身不阻止：
  0.59.0 已能检测到被写坏的日志并拒绝继续写（409），但**不会**替用户修复；
  多实例场景请只让一个实例写消息级操作。
- **0.4 quiet archive** 跳过其他监听 `workspace/session-archived` 的插件（0.4 全套检索仅
  worktree 一个监听者）；legacy 恢复原归档状态（无 registry 的原生 `archiveSession` 语义）
  仍走官方归档，可能触发 worktree 清理；用户主动归档保持宿主语义。
- 0.4 `session/list` 返回全部会话（含已归档）；侧栏隐藏由 workspace feed 的
  `archivedSessionIds` 决定。归档、worktree 回收与跨进程锁均以**单机单宿主**为前提，
  跨节点/远程执行宿主不在本轮验证范围。
- 超大会话（日志压缩后 > `config.maxLogBytes`）仍走只读尾窗：写操作 413、`/text` 窗口外 413。
- 宿主主题令牌层的对比度（如 `state-warn-primary` 被宿主自己当正文处 1.99:1）属宿主设计系统，
  本插件只覆盖自己的横幅/小字；disabled 按钮 2.27:1 属 WCAG 非活动组件豁免。
