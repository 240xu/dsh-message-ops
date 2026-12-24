# 独立编辑线与回撤贴条布局设计（0.80.0）

> 日期：2026-12-24
> 范围：`@240xu/dsh-message-ops` 0.80.0；不改官方宿主 / 官方插件文件。
> 前置调研：四组只读专家（回撤贴条布局、编辑链路、DSH 0.4.0-alpha.1 兼容、工程规范/测试）。

## 1. 背景与已确认问题

### 1.1 回撤贴条位置与宽度

- `conversation.input.dock` 槽按 `priority → order` 升序渲染；**order 越大越靠近输入卡**。
  官方/已装 dock：Todo `0`、Forge `5`、Goal `10`、Queue `20`、Timeline `20`。
- message-ops 注册 `order: 10`，与 Goal 同值，因此实机顺序为
  `回撤贴条 → Goal → Timeline → 输入框`，永远不会紧贴输入框。
- `.mopsRd` 宽度使用 `width:100%; max-width:var(--dsh-composer-card-max-width)` 且默认
  `content-box` + 0.5px 实边框；没有像官方 dock 卡片那样扣除
  `--dsh-composer-side-clearance` 与 `--dsh-composer-dock-inset`。
  真机 1295×810 DPR2（右栏开）：输入卡 393px，贴条 427px（左 −16 / 右 +18，总宽 +34），
  Goal/Timeline 卡片 361px；390px 窄屏时贴条 385px、输入卡 351px，并超出 stack 2px。
- 贴条在浅色主题使用 `bg-layer-1` + `border-l1`，几乎没有卡片外观；官方 dock 使用
  `--dsw-specific-menu` + `--dsw-elevation-panel` + 0.5px hairline。

### 1.2 「笔」（就地编辑）复用了回撤线

- 入口/按钮同一动作行；文案全是「编辑并回撤重发 / 撤销并发送 / 已回撤…」。
- 提交时 `sendEditAndRevert` 先 POST `/api/message-ops/revert`，服务端写入与手动回撤
  完全同形的 marker：`system/message` + `data.opsMarker='message-ops/v1'` + `[消息回滚]`
  + `surfaceOp:{op:'replace',startSeq,endSeq}`。
- 之后走同一套 `markRowsShadowedFrom → emitChanged → openSession`，并触发回撤 dock、
  面板「已回滚」计数/徽标、`/restore` 可恢复；prompt 失败时 dock 会一直挂着。
- 0.79.1 成功主路径已经直接 `session.prompt(...,'queue')`（不经过输入框），但失败/老宿主
  降级才会把文本放回 composer；UI/状态/日志层面仍让用户明显感知为「回撤 + 回填 + 再发」。

### 1.3 DSH 0.4.0-alpha.1 兼容

- 当前 `package.json` peer 范围止于 `^0.3.0-alpha.1`；0.4 的 `evaluatePluginCompatibility`
  会拒绝 0.79.1。
- 0.4 workspace domain v3 移除 `Workspace.path`；`src/merged/manager/session-data.js`
  的 `workspaceRoots()` 调用 `resolve(workspace.path)` 会崩。
- workspace v3 新增 `environments` 表，global 字段仍保留 `sessionIds` /
  `archivedSessionIds` / `pinnedSessionIds`；0.4 还有新 `environment/change` 事件。
  同一 `DSH_HOME` 升级后 0.3.0-rc.3 无法读取（不可直接降级，升级前需备份）。
- 其余用到的 slot、DOM 属性、动作行 hash 形状、`--dsh-composer-*`/`--dsw-*` 变量、
  `sessions.using/prompt`、`session/state` + `session/updateQueue`、日志 v4 格式、
  `connection.admit`/cookie 鉴权、locale 在两版一致。

### 1.4 工程基线

- `test/_host.js` 只识别 `/opt/dsh-<数字>`，不认 `/opt/dsh-0300rc`，导致宿主契约测试
  静默 skip；强制 `DSH_HOST=/opt/dsh-0300rc` 时 `host-gate` 等因 `foldSurface`/`Session`
  已从 `dsh-session` 移到 `dsh-session-store` 而失败。

## 2. 目标 / 非目标 / 反目标

### 目标

1. 编辑（笔）成为独立线：独立端点、独立 marker 身份、独立派生语义、独立 UI 文案与
   操作结果，不再产生回撤 dock / 面板「已回滚」/ `/restore` 可恢复等回撤副作用。
2. 回撤贴条固定为输入卡正上方最近的一条 dock，宽度不超出输入卡，并采用官方 dock
   卡片外观；既有回撤/恢复/丢弃/展开/无回滚 marker 行为不变。
3. 插件兼容 DSH 0.3.0-rc.3 与 0.4.0-alpha.1（兼容声明 + workspaceRoots 修复 + 双宿主
   验证），真实宿主保持 0.3.0-rc.3。
4. 修复宿主契约测试基线（不再静默 skip），完成工程级测试与真机验收后再发 0.80.0。

### 非目标

- 不做「原地只改文字不动后续消息」的编辑（宿主引擎没有该原语，只有 append/replace）。
- 不引入新的宿主事件类型或修改宿主 `SessionEventMap` / 日志格式。
- 不让编辑替换的旧历史在界面上可恢复（原文仍在本地会话日志文件，界面不提供恢复；
  旧版本写下的回撤 marker 仍按回撤可恢复）。
- 不改变官方/第三方 dock 自身的实现（Queue/Timeline/Goal 等）。
- 本次不升级真实宿主到 0.4.0-alpha.1，也不改官方安装目录。

### 反目标（失败条件）

- 编辑后仍出现回撤 dock / 面板「已回滚」计数 / `/restore` 能恢复本次编辑。
- 贴条在任意视口（含右栏开、窄屏）宽于输入卡或盖住/错位其它 dock。
- 旧版本写下的回撤 marker 不能恢复；新版本读旧日志行为变化。
- 插件在 0.3.0-rc.3 上回归，或 0.4.0-alpha.1 上安装/加载失败。
- 把 skip 当 pass、修改官方文件、测试用 sleep 掩盖竞态。

## 3. 方案（已选定）

### 3.1 编辑独立线：方案 A（独立端点 + 独立 edit marker 身份）

- 新端点 `POST /api/message-ops/edit`，请求 `{sessionId, seq}`，响应形状与 `/revert`
  相同（`ok/mode:'edit'/seq/shadowedCount/shadowedSeqs/startSeq/endSeq/eventSeq/cursor/...`），
  复用同一写锁、session lock、running 409、opId 幂等、live/disk 双路径、合成 turn 窗口。
- 事件仍必须是 `system/message` + `surfaceOp:{op:'replace',startSeq,endSeq}`（宿主引擎
  唯一能力），但身份独立：
  - `data.opsMarker = 'message-ops/edit/v1'`
  - `data.text = '[消息编辑] 已编辑 seq <N>（含）之后的 <M> 个节点'`
  - `data.message.content = []`、`source.kind='system-prompt'`（模型不可见，D-8）
  - `sourceEventSeqs` 覆盖被遮蔽节点；`turn/start` 仍带 `reason:'message-ops'`。
- 读侧：
  - `looksLikeOwnMarker` 只认回撤/删除（`message-ops/v1` 或 `[消息回滚]`/`[消息删除]`），
    保持不变 → `/restore` 拒绝 edit marker、`/redo`/dock 不含它。
  - 新增 `looksLikeEditMarker`（`message-ops/edit/v1` 或 `[消息编辑]`）。
  - `listMessages`：edit marker 行 `marker:false`、`editMarker:true`（仍为 system 行，
    面板列表按 role 排除 system 行）。
  - `computeEditShadowed(events)`：与 `computeShadowed` 同口径（正向区间按数值展开，含区间内
    非 surface 的 tool/call 行；反向区间取 `sourceEventSeqs`）算出被编辑替换的 seq 集合；
    `deriveFromEvents` 将其纳入派生结果
    `editShadowed`；增量派生 `derived-incremental.js` 同步接受 edit marker 并维护
    `editShadowed`（不进入 `markers`/`markerRowSeqs`）。
  - `/api/message-ops/messages`（全量与 compact）每行新增 `editShadowed:boolean`；
    `shadowedCount` 只统计「回撤/删除遮蔽」（`shadowed && !editShadowed`），新增
    `editShadowedCount`；`visible`/`shadowed` 隐藏语义不变。
  - 面板：`editShadowed` 行徽标显示「已编辑替换」，不计入「已回滚」计数；详情区同样
    显示「已编辑替换」；`includeShadowed` 开关仍包含两类隐藏行。
  - 旧日志兼容：旧版本编辑产生的 `[消息回滚]` marker 保持回撤身份，可继续恢复；
    0.79.1 读新日志：edit marker 不是 own marker → 不提供恢复，但 `computeShadowed`
    仍隐藏对应行（旧版本不崩溃、不误改）。
- 写侧：
  - `buildMarkerEvent` / `applySurfaceReplace` 增加可选 `opsMarker` 参数（默认旧值）。
  - `commitNoticeText` / `buildCommitScript` / `materializeDisk` / `applyScriptLive`
    透传 `opsMarker`，mode 增加 `'edit'`。

### 3.2 客户端编辑流程

- 铅笔入口保留（D-1），UI 仍为就地编辑（`50-inline-edit.js`），不新增第二个编辑器。
- 提交编排（`40-edit.js`，改名 `sendEditAndResend`）：
  1. POST `/api/message-ops/edit`；失败（409/超时/断网等）零副作用（不标记、不广播、
     不建视图、不 prompt、不写草稿），编辑器保留文本并报错。
  2. 成功后本地按精确遮蔽集/`markRowsShadowedFrom` 更新、`emitChanged()`、
     `openSessionById(rawSessionId)`；随后官方 `sessions.using(rawSessionId, {source:'messageEdit'},
     ref => ref.binding.session.prompt([{type:'text',text}], 'queue'))`。
  3. prompt 被拒：返回 `stage:'send'`，编辑器/提示诚实说明「编辑已生效，但发送被拒」；
     重试只重发 prompt，不再 POST `/edit`；文本经既有 stageDraft 回退到该会话草稿并提示
     （仅失败路径；正常路径不写草稿、不 setDraft、不经过输入框）。
  4. 老宿主无 `sessions`：唯一降级为写草稿并提示按回车。
- 文案（zh/en 同步，键名可保留、值去回撤化）：`编辑并重新发送`、`保存并发送`、
  `编辑已生效，但发送被拒：`、`编辑失败：`、`已编辑，改后的消息已发送`、
  `已编辑，改后的文本已放进输入框——请按回车发送`、`这条消息已被编辑替换或删除，…` 等；
  `edit.replaceHint`/`slot.editHint` 不再出现「回撤/回滚/撤销」，保留 D-3 的诚实告知：
  不是删除、原文仍在本地会话文件、界面不提供恢复。
- 新增 i18n `panel.editedBadge`（中：已编辑替换；英：Edited）。

### 3.3 回撤贴条布局

- `90-apply.js`：`conversation.input.dock` 注册 `order` 从 10 提到 **100**（官方最大 20）；
  保持 `id: INPUT_DOCK_ID`、`locale` 等。
- `70-revert.js` `.mopsRd` 改为官方独立卡片配方（全带 fallback）：
  - `box-sizing:border-box; flex:none; width:calc(100% - 2*side-clearance - 4*dock-inset);
    max-width:calc(card-max-width - 4*dock-inset); margin-inline:auto;`
  - `margin-bottom:calc(1px - var(--dsh-composer-stack-gap,6px))` 保留（贴条在最后一条
    dock 时与输入卡保持 1px 贴附）；
  - 卡片外观：`border:0`、`--dsw-elevation-stroke-color: var(--dsw-alias-border-l1)`、
    `border-radius: var(--dsw-radius-md)`、`background: var(--dsw-specific-menu)`、
    `backdrop-filter: var(--dsw-menu-backdrop-filter)`、`box-shadow: var(--dsw-elevation-panel)`；
    补 `--dsh-scrollbar-thumb*` 变量。
- 处理 QueueDock（order 20，负 bottom margin）位于贴条上方时的 3px 重叠：在注入样式里
  对紧邻 `.mopsRd` 之前的 composerStack dock 中和负 margin（使用 `:has()` 选择器，
  限定 composerStack 作用域；若某浏览器不支持则不影响主功能）。实施时以真实 DOM 结构为准
  验证。
- 说明：order 没有「永远最后」的宿主 API；100 为当前官方/已装 dock 之上的安全余量，
  并在注释中记录。新加第三方 dock 若 order>100 可能重新排到下方，列入已知限制。

### 3.4 DSH 0.4.0-alpha.1 兼容

- `package.json`：`engines.dsh = "^0.3.0-alpha.1 || ^0.4.0-alpha.1"`；两个 peer 范围追加
  `|| ^0.4.0-alpha.1`；删除死的 `dsh.client.inject`。
- `workspaceRoots(ctx)`：老宿主用 `workspace.path`；0.4 用
  `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`（抛错跳过该
  workspace）；realpath 失败保留声明路径。
- 构建/测试：修复 `test/_host.js` 识别 `/opt/dsh-*` 与 `DSH_HOST`；宿主契约测试从
  `dsh-session-store` 加载 `foldSurface`/`Session`，在 0.3.0-rc.3 与 0.4.0-alpha.1
  上均运行（0 skip）。
- 真机验证：0.3.0-rc.3（真实宿主 3080 只读 + 隔离 profile）+ 0.4.0-alpha.1（隔离
  `DSH_HOME`、独立端口）安装/启动/API/真实浏览器；真实 web profile 继续跑 0.3.0-rc.3。

## 4. 工程级规范

### 4.1 写入与隔离

- 只改 `/home/dsh/src/dsh-message-ops`；禁止修改 `/opt/dsh-0300rc` 及官方包；真实
  `web` profile 在验证通过前保持 0.79.1，验证期间只用隔离 `DSH_HOME` + 独立端口。
- 并行实现按写集隔离（编辑服务端 / 编辑客户端 / 贴条 / 兼容 / 宿主测试），Lead 唯一
  负责 `package.json` 版本、README、docs、生成物最终构建与发布。
- 不改 `src/client/80-inject.js` 的 pending steering 逻辑；不动 D-1（铅笔保留）、D-2
  （面板保留）、D-3（不是删除的诚实告知）、D-4/D-5（引用/分叉让位）、D-7（恢复贴条
  按轮）、D-8（marker 正文不进 content）。

### 4.2 TDD 与测试层次

1. **L1 单测/真执行**：`node:test`，独立 `mkdtemp`/临时 home，不 mock 磁盘/锁；服务端
   edit 路径、派生、增量 parity、双宿主校验器。
2. **L2 静态锁**：构建同步、dock order/width 公式、i18n 去回撤词、peer/engines 范围、
   i18n/端点/安装闸；负控用纯函数/临时副本，改坏必须红。
3. **L3 客户端真执行**：`_render.js`/`_dom.js` 挂载编辑流程，断言 fetch 调用 `/edit`
   而非 `/revert`、失败/重试/IME/焦点/单次提交；面板 `editShadowed` 徽标与计数。
4. **L4 真机浏览器**：隔离宿主 + 真实 Chrome；贴条几何断言（`mopsRd.right <= card.right`、
   `left >= card.left`、为 dock 最后一项、与输入卡间距、展开态、明暗/中英/窄屏）；
   编辑后无回撤 dock / 无「已回滚」、prompt 正常；双宿主（0.3.0-rc.3、0.4.0-alpha.1）。
- 测试可靠性（`dsh-ci-test-reliability`）：临时目录/原子端口/显式就绪信号/清理到静默；
  不新增固定 sleep；负控证明回归会红；如实报告 skip 及原因。

### 4.3 验收命令

```sh
npm run build:client && git diff --exit-code -- src/client.js
node --check src/client.js && node --check src/index.js
npm test                          # 0 fail；宿主契约测试在 DSH_HOST=/opt/dsh-0300rc 下 0 skip
npm run verify:i18n && npm run verify:endpoints && npm run verify:install
npm run bench:gate                # 14/14
git diff --check
DSH_HOST=/opt/dsh-0300rc node --test test/host-gate.test.js test/ops-write-failure-atomicity.test.js \
  test/round12-server-bughunt.test.js test/dock-restore-audit.test.js test/host-session-lease.test.js \
  test/restore-empty-notice-contract.test.js test/revert-contract.test.js
DSH_HOST=/tmp/dsh-0400a1 node --test <同上>
```

### 4.4 发布与回退

- 版本 **0.80.0**；更新 README 安装命令/版本摘要/端点表（新增 `/edit`、`/messages`
  字段）、验证报告及索引、`docs/DECISIONS.md`。
- 提交顺序：`git commit` → `git tag v0.80.0` → `git push github main v0.80.0`
  （`origin` 为失效 handoff bundle，不推）。`npm publish --registry=https://registry.npmjs.org`；
  等 tarball 200 后再对真实 `web` profile `remove` + `add @240xu/dsh-message-ops@0.80.0`，
  核对版本/bundles/路由/真实页面。
- 回退：`dsh plugin --profile web remove @240xu/dsh-message-ops` →
  `add @240xu/dsh-message-ops@0.79.1`；需要时重启宿主清 client graph。0.80 写出的新
  edit marker 在 0.79.1 下不进入恢复/dock，不破坏读/恢复旧回滚 marker（隔离演练）。
- 真实宿主若未来升级 0.4：先备份 `storages/workspace.json` 与相关会话日志；升级后
  0.3.0-rc.3 不能读该 home。
