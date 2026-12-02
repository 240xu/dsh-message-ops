# 0.66.0 – 0.68.0 实施计划：opencode 级回撤 + 删除 UX 与批量删除

> 依据：0.65.0 已发布的正确性修复；三位专家 agent 的只读审计（回撤 bug/性能、删除菜单
> UX、宿主与社区能力调研）；宿主 `/opt/dsh-0233`（0.2.3-alpha.3）与 `/opt/dsh-0222`
> （0.2.2-rc.5）源码核对。
> 本计划只描述「要做什么、做到什么程度、怎么证明」，不含时间承诺。

---

## 1. 范围与版本切分

| 版本 | 内容 | 为什么单独发 |
| --- | --- | --- |
| **0.66.0** | 删除菜单换官方 seam（红字/危险项）+ 勾选式确认 + 设置页批量删除（含子代理级联）+ `/session/info` 扩展 | 用户最可见、风险最高（删数据），独立发版便于回滚 |
| **0.67.0** | opencode 级回撤：stage→commit、`opId` 幂等、增量读盘与规划缓存、`view=rows` 载荷瘦身、写超时自适应 | 纯内部机制改造，需要长时真机压测 |
| **0.68.0**（可选） | 跨标签页 stage 同步、持久 seq 索引、批量还原 | 依赖前两版的观测数据再定 |

**不在本计划内**：宿主级会话删除 API（宿主 0.2.3 明确没有，且无 issue 通道）、
文件快照/回滚（opencode 的 git snapshot 能力，DSH 无对应机制）、附件字节回收
（内容寻址、多会话共享，属独立插件范畴）。

---

## 2. 当前基线（0.65.0 已交付）

- 回撤/删除响应带 `shadowedSeqs/startSeq/endSeq/cursor`；面板与行内按钮按服务端集合打补丁。
- 精确集合到达后跳过 650ms 整表重拉。
- 磁盘写路径先等宿主刷盘，撞号风险已封死（409 `still flushing`）。
- 贴条恢复有 in-flight 防重。
- 离线修复工具 `scripts/repair-log.mjs`（renumber 零丢失 / truncate / scan）。
- 删除仍是**自绘 DOM 菜单项 + 抄标题确认**（0.62.0 实现），已知 4 个真机 bug（见 §4.D）。

---

## 3. 目标（可测验收）

### 3.1 回撤（0.67.0）

| 指标 | 现状（实测） | 目标 |
| --- | --- | --- |
| 点击 → 界面可见变化 | 乐观更新已即时，但 `busy` 会禁用整个动作区 | **≤ 100ms** 且不锁界面（只显示「写入中」小指示） |
| 6k 行会话写盘 | 354ms（读盘 326ms） | **≤ 120ms**（增量读盘命中时） |
| 12k 行会话写盘 | 552ms（读盘 500ms） | **≤ 200ms** |
| 30MB 真日志写盘 | ≈2.3s | **≤ 400ms**（第二次起；首次仍全量） |
| 写后客户端重拉 | 0（0.65.0 已去） | 保持 0；`view=rows` 让首次打开也减 80% 载荷 |
| 恢复幂等 | 同 marker 二次恢复会重放两份副本（R2） | 同 `opId` 重试返回首次结果；锁内重读发现已完成 → 200 no-op |

### 3.2 删除（0.66.0）

- 菜单项是**宿主官方 danger 项**：红字、危险 hover、分隔符、方向键可达、`Enter` 触发、点后立即关菜单。
- 确认只有**一个勾选**（不再抄标题）；未勾选时确认键 disabled；running 会话直接禁用并说明。
- live 会话文案准确说明「宿主重启后清理文件」，与 `pending-move` 状态一致。
- 焦点：Esc/取消后回到会话行；行已卸载则回侧栏；不再落到 `<body>`。
- 批量：设置页可多选、逐条状态、失败可重试、结果汇总；**每条都可从回收站恢复**。

---

## 4. 设计决策（含被否方案）

### D1 · 回撤改为 stage → commit（对齐 opencode 语义）

opencode：`revert()` 只写暂存标记，UI 读标记截断；下次提交才 `DELETE` 消息行。
DSH 是 append-only，**最终必须落一条 replace 事件**，否则模型/其它客户端看到未截断历史。

方案：
1. **stage（纯客户端，0 网络）**：隐藏 `>= 目标` 的行、顶部出现「已回撤 N 条 · 撤销 · 提交」条。
2. **commit 触发点**（固定顺序）：
   a. 用户点「提交」；
   b. **下一条消息发送前**（拦截 composer 发送：先 commit，成功才放行，失败阻断并提示）；
   c. 离开会话 / 关闭面板 / 标签页 `pagehide`（`sendBeacon` 兜底）；
   d. 12s 无操作自动提交。
3. stage 状态持久化到 `localStorage`（会话级），刷新后可恢复；超过 24h 丢弃并提示。
4. 提交失败：保留 stage、显示原因、给「重试/放弃」；**不静默回滚**。

被否：
- 纯 UI 隐藏不落盘 → 模型会看到未截断历史，语义错。
- 完全照抄 opencode「等到下次发送才落盘」 → 若用户在别处（另一标签页/桌面端）发消息，
  宿主会用完整历史；因此必须加 (c)(d) 两个兜底。

风险：stage 期间其它客户端看到旧视图（可接受，UI 明示「待提交」）；页面崩溃丢 stage（本地持久化兜底）。

### D2 · 增量读盘（回撤/删除写路径不再全量解压）

现状：`runDiskWrite` 每次 `readSessionLog` 解压全部帧 → 12k 行 500ms、30MB ≈2.2s。

方案：新增 `src/log-index-cache.js`
- 条目：`{logPath, mtimeMs, size, offset, maxSeq, nodes, bySeqType, turnEndSeq, progress}`。
- 命中判据：`stat(size,mtime)` 与条目一致 → 直接复用 `nodes`（规划只需 surface 节点列表与目标类型）；
  文件变大且**前缀字节未变**（用 `offset` 处读 64B 指纹校验）→ 只解压 `[offset, size)` 的新帧，
  用 `applyDerivedBatch` 同一套增量逻辑更新 nodes。
- 失效：任何校验失败 → 全量读（现路径），并重建条目。
- 写后更新：`diskAppend` 成功后把本批事件增量并入条目（复用 `derived-incremental.js` 的 batch 语义）。
- 内存预算：条目只存 seq 数组与 type map（12k 行 ≈ 300KB），纳入现有 `trimDerivedCache` 预算口径。
- restore 规划仍需 `restoreProgress`：第一版**只加速 revert/delete**，restore 保持全量读（并在计划里标注）。

被否：
- 持久化 seq 索引到磁盘 → 跨进程一致性与失效处理复杂，0.68 再评估。
- 只缓存派生的 messages（现有 `derivedCache`）→ 规划需要 surface 节点顺序，messages 里没有完整 nodes。

### D3 · `opId` 幂等（写操作可安全重试）

- 客户端每次用户动作生成一个 `opId`（UUID），重试复用同一个。
- 服务端 `withSessionLock` 内先查 `opIdStore`（LRU 512，TTL 10min）：命中返回首次结果（200）；
  未命中执行并在成功后登记。
- 覆盖 `revert`/`delete`/`restore`/`purge`；`delete-batch` 每条自带 `opId`。
- 存储：进程内（重启丢失 → 退化为普通请求，安全方向）。

被否：把 opId 写进日志（占 seq、污染会话）——不做。

### D4 · 客户端写超时自适应

- 现状固定 15s；30MB+ 会超时，用户重试 → 与 D3 组合后安全，但仍应减少误报。
- 规则：`timeout = clamp(15000, 60000, 15000 + ceil(logMB) * 4000)`，并在等待 >2s 时显示「已用时 Ns」；
  超时提示改为「可能仍在写入，点重试会复用同一 opId（不会重复）」。

### D5 · `view=rows`（载荷瘦身）

- 现状：注入器/贴条取 `view=full`（6.95MB @12k 行），其中 `fullText` 占大头，但注入器只用
  `seq/type/turn/step/visible/shadowed/marker/range/replayed/turnStartSeq`。
- 新增 `view=rows`：不带 `fullText`（文本按需走 `GET /text`），预计 6.95MB → ~1.2MB。
- 兼容：`view=full` 保留（面板/调试用），`/text` 已有单条全文接口。

### D6 · 删除菜单迁移到宿主官方 seam

宿主 0.2.2 与 0.2.3 **都**提供 `contextMenus`（`ctx.provide('contextMenus')`），
`MenuAction` 都支持 `danger` / `separatorBefore` / `afterContent` / `icon`，target `session`
= `{sessionId, displayTitle}`，选中时**宿主先关菜单再执行 run**。

方案：
```js
ctx.inject(['contextMenus'], sub => {
  const menus = sub.contextMenus
  ctx.effect(() => menus.register({
    id: 'message-ops.delete-session', target: 'session', order: 700,
    resolve: ({ sessionId, displayTitle }) => [{
      id: 'delete-session', label: __t('menu.deleteSession'),
      danger: true, separatorBefore: true, afterContent: true,
      icon: { key: 'message-ops.trash' },
      run: () => openSessionDeleteDialog({ sessionId, title: displayTitle }),
    }],
  }), 'message-ops: session delete menu')
})
```
- 图标走 `contextMenu.icon` keyed slot（`ctx.slots.register({ name:'contextMenu.icon', key:'message-ops.trash', ... })`）。
- **DOM 兜底保留但修正**（老宿主/服务未就绪时）：用 trigger 的 `aria-controls` 精确定位菜单，
  注入后主动模拟 select（关菜单），并修复「先开别的菜单会注入错菜单」的判重缺陷。
- 兜底开关：启动时探测 `ctx.contextMenus` 是否存在，存在则**不再安装** DOM 注入器。

被否：继续自绘并靠内联样式仿 danger —— 行几何、图标尺寸、焦点/hover 都拿不到宿主 token，
且无法修「菜单归属」问题。

### D7 · 勾选式确认

- 优先复用宿主 primitives `RiskConfirmation`（「勾选才可确认」的官方实现）：
  `package.json` 的 `dsh.client.inject` 增加 `@deepseek-ai/dsh-client-ui-primitives`，
  客户端 `require('@deepseek-ai/dsh-client-ui-primitives/client')`。
- **0.2.2 没有该导出** → 必须 feature-detect：`try { ({ RiskConfirmation } = require(...)) } catch {}`，
  缺失时用自绘勾选组件（同一状态机、同一 token：`--dsw-alias-state-error-primary` 文字 +
  `--dsw-alias-interactive-bg-hover-danger` 悬停，不用大面积红底）。
- 两种实现共用一个 `DeleteConfirm` 状态机（`idle → armed(勾选) → submitting → done/failed`），
  由 `RiskConfirmation` 或自绘壳渲染。
- 确认键：勾选前 disabled；running/加载失败 disabled + 原因可见。
- 服务端仍校验 `confirmTitle`（保留「陈旧目标」保护）：勾选只是 UI，POST 仍带 `/session/info` 的标题；
  `title mismatch` 文案改为「会话标题已变化，请重新打开确认」。

### D8 · 批量删除

**入口**：设置 →「消息操作」→「会话清理」块（现有 `settings.section`）。

**数据源**（客户端已有）：`sessions.list`（sessionId/title/updatedAt/running/blank/origin/parentSessionId/cwd）、
`workspaces.list`（archivedSessionIds/pinnedSessionIds）；子代理计数取
`projectionsBySession[parent].values.subagentCatalog`（缺失显示「—」，不阻塞）。

**UI**：
- 表格：`checkbox | 标题 | 状态 chips（运行中/子代理 N/已归档/回收站中）| 更新时间 | 工作区`。
- 过滤：全部 / 仅已归档 / 仅运行中 / 有子代理；搜索；全选（当前过滤集，indeterminate）。
- 运行中的行默认不可勾选，hover 给原因；「先停止再删除」。
- 动作条：`已选 N` + `删除所选的会话`（danger 文字按钮）。
- 两步确认：①影响面清单（标题前 5 + 等 N 个、运行中 M 个将跳过、7 天可恢复）②勾选确认。
- 执行：逐条串行，行内状态 `等待/删除中/已移入回收站/失败(原因)/延后清理`；进度 `x/N`；
  `aria-live=polite`；可「停止剩余」；结束后汇总 + 失败重试（复用 opId）。

**服务端**：
```
POST /api/message-ops/session/delete-batch
{ items: [{ sessionId, expectedTitle }], cascade?: boolean, opId?: string }
→ 200 { ok, results: [{ sessionId, ok, status, trashId?, deferred?, error?, cascaded?: [ids], skipped?: 'running'|'missing' }],
        summary: { deleted, deferred, skipped, failed } }
```
- 上限 200 条/次；`sessionId` 去重；空 items → 400。
- 逐条走现有 `deleteSessionToTrash`（同一把锁、同一套状态机），**部分成功**语义，不做事务。
- 级联（`cascade:true`，默认 **true**，可在确认框取消）：
  - 枚举：`sessionPersistence.list()` 建 `parentSession → children` 索引（一次请求只建一次），BFS；
  - 只自动带 `origin === 'subagent'` 的后代；`origin === undefined` 的 **fork 后代不删**，在结果里列出「N 个 fork 未受影响」；
  - 深先删（先子后根）；每个后代单独问活动（`agents.get(id)`），运行中跳过并上报；
  - 回收站 manifest 记 `cascadeOf: 根 sessionId`，还原时可按组恢复（0.68）。
- 广播：每完成一条 `emitChanged({sessionId, kind:'session-delete'})`；批量结束再发一次汇总事件，避免 200 帧。

**被否**：给单条接口开 `confirm:true` 后门取代标题校验（弱化陈旧目标保护）；一次事务全或无（ENOSPC 会全回滚，用户白等）。

---

## 5. 工作分解（按文件）

### 5.1 0.66.0 · 删除 UX + 批量删除

| # | 文件 | 改动 |
| --- | --- | --- |
| 1 | `src/client/90-apply.js` | 注册 `contextMenus` 贡献 + `contextMenu.icon` slot；探测到服务时不装 DOM 注入器 |
| 2 | `src/client/80-inject.js` | 兜底路径修正归属（`aria-controls`）、注入后关菜单、判重按菜单 id 而非首个菜单 |
| 3 | `src/client/86-session-delete.js` | 改为「勾选确认」状态机；`RiskConfirmation` 优先 + 自绘降级；文案分支（普通/live/running/归档）；焦点归还目标 |
| 4 | `src/client/89-settings-section.js` | 新增「会话清理」块：列表、多选、过滤、两步确认、逐条进度、结果汇总、重试 |
| 5 | `src/client/10-i18n.js` | 新增 delete.* / batch.* 中英键（含 running/live/deferred/fork 说明） |
| 6 | `src/client/20-host-state.js` | 清理 `mopsDelete*` 旧样式，补 `mopsBatch*`；统一 danger token |
| 7 | `src/index.js` | `/session/info` 增 `live`/`alreadyInTrash`；新增 `/session/delete-batch`；`opId` 幂等表 |
| 8 | `src/session-trash.js` | 抽出 `deleteOneUnderLock`（单条与批量共用）；manifest 增 `cascadeOf`；级联枚举 helper |
| 9 | `src/session-cascade.js`（新） | `buildLineageIndex` / `descendantsOf`（BFS、防环、深度上限 64、只认 subagent） |
| 10 | `package.json` | `dsh.client.inject` 增 `@deepseek-ai/dsh-client-ui-primitives` |

### 5.2 0.67.0 · opencode 级回撤

| # | 文件 | 改动 |
| --- | --- | --- |
| 11 | `src/client/30-panel.js`、`src/client/80-inject.js`、`src/client/85-sidebar.js` | stage 状态机：隐藏行 + 顶部条（撤销/提交）+ 发送前拦截 + `pagehide` 兜底 + 本地持久化 |
| 12 | `src/client/00-core.js` | `postWithLockRetry` 支持 `opId` 复用与自适应超时；`view=rows` 请求 |
| 13 | `src/log-index-cache.js`（新） | 增量日志索引（D2）：stat 校验、前缀指纹、增量合并、预算淘汰 |
| 14 | `src/index.js` | `runDiskWrite` 接入索引缓存（revert/delete）；`opId` 幂等；`view=rows` |
| 15 | `src/derived-incremental.js` | 导出可复用的「增量更新 nodes」纯函数（与 GET 派生共用） |
| 16 | `src/client/70-revert.js` | 贴条与注入器改用 `view=rows`；副本徽标与 /undo 提示 |
| 17 | `scripts/bench-revert.mjs`（新） | 1k/6k/12k 行 + 真实日志的分阶段基准，输出 JSON 供报告引用 |

### 5.3 兼容与降级

- `contextMenus` 缺失 → DOM 兜底（已修正）；两者互斥安装。
- `RiskConfirmation` 缺失（0.2.2）→ 自绘勾选（同 token）。
- `view=rows` 不被旧客户端使用（同版本内自洽，无需兼容）。
- `opId` 旧客户端不带 → 服务端按无幂等处理（现有语义）。
- `delete-batch` 旧客户端不认识 → 无影响。

---

## 6. 测试计划

### 6.1 新增用例文件

| 文件 | 覆盖 |
| --- | --- |
| `test/delete-menu-contextmenus.test.js` | 注册参数（target/order/danger/separatorBefore/icon/run）；有服务时**不**注入 DOM；无服务时兜底仍只注入会话菜单（B1） |
| `test/delete-confirm-checkbox.test.js` | 未勾选 disabled、勾选后恰好一次 POST（body 带 `/session/info` 标题）、running 禁用、live/deferred 文案、焦点回运行、Esc 只关对话框 |
| `test/session-delete-batch.test.js`（服务端） | 部分成功；单条失败不影响其它；上限 200；重复 id 去重；运行中跳过；`cascade` 只带 subagent 后代、fork 不动；manifest `cascadeOf` |
| `test/session-cascade.test.js` | BFS 防环/深度上限/缺失父/孤儿；一次请求只建一次索引 |
| `test/client-settings-batch.test.js` | 全选/indeterminate/过滤/运行中不可选/逐条结果/失败重试/进度 aria-live |
| `test/revert-stage.test.js` | stage 不写网络；提交只写一次；发送前拦截（commit 失败阻断发送）；`pagehide` 兜底；本地持久化恢复 |
| `test/log-index-cache.test.js` | 命中/失效/追加增量/前缀被改写 → 全量回退；与全量结果逐字段对拍 |
| `test/opid-idempotency.test.js` | 同 opId 重试只写一次；不同 opId 正常写；LRU 淘汰后正常写 |
| `test/client-view-rows.test.js` | 注入器/贴条只用 `view=rows`，`fullText` 缺失时不渲染文本块、点击走 `/text` |

### 6.2 变异验证（每个都要变红）

1. 菜单注册去掉 `danger` → 样式断言红；
2. 确认键不看勾选 → 未勾选也能提交 → 用例红；
3. 批量把 `cascade` 当成无条件级联（连 fork 一起删）→ 用例红；
4. 索引缓存不校验 size → 写后读到旧 nodes → 用例红；
5. opId 不查表直接写 → 重试用例红。

### 6.3 性能闸

- `scripts/bench-revert.mjs` 输出阈值断言（6k ≤120ms、12k ≤200ms、30MB 第二次 ≤400ms），
  作为 `npm run verify:perf` 的软闸（超阈值告警，不阻断 CI；报告写入证据文件）。

---

## 7. 真机验收矩阵（隔离实例 3103，绝不动 3080）

| # | 场景 | 通过判据 |
| --- | --- | --- |
| 1 | 会话右键菜单 | 红字、危险 hover、分隔符、`↑↓` 可达、`Enter` 打开；点后菜单立即关 |
| 2 | 先开账号菜单再右键会话 | 删除项只在会话菜单（B1 不复现） |
| 3 | 取消 / Esc | 焦点回会话行；无残留菜单/高亮 |
| 4 | running 会话 | 打开即禁用并说明；零 POST |
| 5 | live 会话 | 文案含「宿主重启后清理」；回收站显示 `pending-move` |
| 6 | 设置页批量 | 勾选 3 个（含 1 个 running）→ 结果 2 成功 1 跳过；失败项可重试；回收站可见 2 条 |
| 7 | 级联 | 父会话带 2 个 subagent 子会话 + 1 个 fork → 子会话进回收站，fork 保留且结果里点名 |
| 8 | 回撤 stage | 点击立即隐藏；点提交才发写请求；发送前拦截：提交失败时发送被阻断且提示 |
| 9 | 回撤性能 | 12k 行会话第二次回撤 ≤200ms（Chrome Performance 面板 + 服务端日志时间戳） |
| 10 | 载荷 | 注入器 `/messages` 响应 ≤1.5MB @12k 行 |
| 11 | 明暗两主题截图 | 红字对比度 ≥4.5:1（沿用 `contrast` 测试的算法复核） |

---

## 8. 发布计划

每个版本：
1. `npm test` 全绿（含新用例）+ 三条文档闸 + `build-client` 字节可复现；
2. README 变更摘要 + 端点表；（新增端点必须进表）
3. 证据报告 `docs/verification/<date>-<version>-*.md` + 截图；
4. 中文多行提交（含测试计数）→ push `github main` → tag → Release → `publish.yml` → 轮询 registry → profile `remove`+`add`（必要时 `--registry=https://registry.npmjs.org`）；
5. 提醒用户重启；真机验证一律在隔离端口，不改用户 3080。

---

## 9. 风险与回滚

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| stage 期间其它客户端看到旧历史 | 语义不一致 | 12s 自动提交 + 发送前强制提交 + 顶部明示 |
| `pagehide` 的 `sendBeacon` 太小/被拒 | 丢 stage | 本地持久化 + 下次打开提示恢复 |
| `contextMenus` API 在小版本间变动 | 菜单消失 | 启动探测 + DOM 兜底；兜底本身已修正 |
| primitives 依赖导致激活失败 | 整个客户端不可用 | feature-detect `require`，失败降级自绘 |
| 批量删除误删 | 数据丢失 | 回收站 7 天 + 两步勾选 + 运行中跳过 + 上限 200 + `opId` 防重 |
| 级联误删 fork | 用户会话消失 | 默认只级联 `origin==='subagent'`；fork 在确认框与结果里点名 |
| 索引缓存读到陈旧 nodes | 写错区间 | 三重校验（size+mtime+前缀指纹）；**任何不一致直接全量重读** |
| renumber 修复后旧引用失效 | 会话打不开 | 工具已覆盖 6 类交叉引用字段；修后立即用宿主校验器复检（0.66.0 给工具加 `--verify`） |

---

## 10. 待定产品决策（默认值已选，可改）

| 问题 | 默认 | 备选 |
| --- | --- | --- |
| stage 自动提交窗口 | 12s | 8s / 30s / 不自动（仅发送前） |
| 批量删除默认级联 subagent 后代 | 是（可取消勾选） | 否，需手动展开勾选 |
| 批量删除是否含「永久删除」 | 否（只进回收站） | 是的第二个动作 |
| `/undo` 遇到恢复副本 | 保持现状（可回撤）+ 加「恢复副本」徽标 | 排除副本 |

---

## 11. 执行顺序（每轮产出可验证增量）

1. **轮 A**：0.66.0 菜单 seam + 勾选确认 + `/session/info` 扩展（先解决用户最痛的可见问题）。
2. **轮 B**：0.66.0 批量删除 + 级联 + 设置页 UI；真机验收；发版。
3. **轮 C**：0.67.0 索引缓存 + opId + 超时；基准与阈值；发版。
4. **轮 D**：0.67.0 stage→commit + `view=rows`；真机压测；发版。
5. **轮 E**：剩余正确性（R8 副本 id、R9 数值遮蔽口径、R7 决策）+ 文档收尾。

每轮结束都必须留下：测试计数、变异结果、真机截图、证据报告、新版本。

---

## 附录 A · 审计发现逐条落位（防遗漏）

### A.1 回撤/恢复（revert-bughunt 报告）

| 编号 | 发现 | 落位 |
| --- | --- | --- |
| R1 | seq 双基准导致撞号（真机日志 duplicate seq） | **0.65.0 已修**（等宿主刷盘 + 409 + 发号自检） |
| R1b | 撞号后该会话消息级写全 409 | **0.65.0 已给修复工具**；0.66.0 加 `--verify`（用宿主校验器复检） |
| R2 | 同一 marker 恢复两次 → 两份副本 | 0.67.0：`opId` 幂等 + 锁内重读比对 `nextSeqFrom`，进度已完整则 200 no-op |
| R3 | seq 不唯一 → 点 3 命中 1 | 0.65.0：服务端回精确集合 + 新建日志不再撞号；存量坏日志用修复工具 |
| R4 | 客户端按 `>= 目标` 猜遮蔽 | **0.65.0 已修**（面板 + 行内 + 贴条统一用服务端集合） |
| R5 | 每次回撤两次全量解压 + 全量重拉 | 0.67.0：D2 增量索引 + D5 `view=rows` + D4 超时；0.65.0 已去掉重拉 |
| R6 | 贴条恢复双击发两发 | **0.65.0 已修**（模块级 in-flight 集合） |
| R7 | `/undo` 可能选中恢复副本 | 0.66.0 末决策（默认保留可回撤 + 副本徽标/提示），见 §10 |
| R8 | 重放副本复用原消息 id → `data-mops-seq` 归属不唯一 | 0.67.0：`replayEventData` 生成新 id（保留 `replayedFrom`），补 buildIndex 用例 |
| R9 | `computeShadowed` 数值区间会多罩 tool 行（实测多 1795–3561 条） | 0.67.0：改为「fold 遮蔽集 ∪ marker 区间」或区分 `shadowed`/`shadowedNumeric` 字段，先补量化测试 |

### A.2 删除菜单与确认（delete-ux-audit 报告）

| 编号 | 发现 | 落位 |
| --- | --- | --- |
| S1 | 不是红字（用了 label-primary） | 0.66.0：官方 `danger:true`（红字 + 危险 hover） |
| S2–S5 | 图标尺寸/颜色、hover、focus-visible、行几何与宿主不一致 | 0.66.0：交给宿主 MenuRow（不再内联样式） |
| S6 | 分隔符没有 `role=separator` | 0.66.0：`separatorBefore:true` 由宿主渲染 |
| S7 | 项挂在 `[role=menu]` 卡片外（不在 viewport/footer 内） | 0.66.0：官方 seam 渲染在正确容器 |
| S8 | 对话框危险按钮语汇不统一 | 0.66.0：error 文字 + danger hover（不用大面积红底） |
| S9 | 遮罩 z-index 2147483000 越过宿主层级 | 0.66.0：≤1200，与面板同层、低于 Toast |
| B1 | 先开别的菜单 → 注入到错误菜单，会话菜单反而没有 | **P0** 0.66.0：官方 seam 消除；兜底路径改用 `aria-controls` 精确定位 |
| B2 | 点项后菜单不关、行高亮残留、删完仍可点 | **P0** 0.66.0：宿主 select 先关再 run；兜底显式关菜单 |
| B3 | Esc 双关 + 焦点掉到 body | 0.66.0：焦点回会话行（行已卸载→侧栏） |
| B4 | running 被忽略，走完两级才 409 | 0.66.0：打开即禁用 + 说明 |
| B5 | 运行中菜单项未禁用/无原因 | 0.66.0：`disabled` + 行内说明 |
| B6 | 对话框背景无 inert/aria-hidden | 0.66.0：背景 inert + 焦点陷阱 |
| B7 | 要抄的标题对读屏隐藏 | 0.66.0：改勾选后自然消失（勾选有可访问名） |
| B8 | 焦点归还目标不可靠 | 0.66.0：见 B3 |
| B9 | `data-row-key` 带 `session:` 前缀，未走 `bareSessionId` | 0.66.0：统一 bare id（清单/manifest/广播） |
| B10 | 依赖 CSS-module 可读后缀（`sessionRow`/`menuOpen`） | 0.66.0：官方 seam 后不再依赖；兜底加 `aria-controls` |
| B11 | 加载阶段 409/其它错误显示英文原文 | 0.66.0：本地化映射 |
| B12 | z-index 越过宿主 Modal/Toast | 0.66.0：见 S9 |
| B13 | `pending-move`（live）在对话框里没说清 | 0.66.0：`/session/info` 增 `live`，文案分支 |
| B14 | 面板与侧栏两套删除流程体验不一致 | 0.66.0：抽共享确认组件，两处复用 |
| B15 | 标题缺失时要求抄 sessionId | 0.66.0：标题缺失改为「显示 ID 后 8 位 + 勾选」，不要求抄 UUID |
| B16 | 面板与侧栏两个模态可同时存在 | 0.66.0：同一模态栈/单例（后开者先关前者） |

### A.3 宿主与社区调研（research-delete 报告）

| 结论 | 落位 |
| --- | --- |
| 宿主无删除 API；archive 是唯一墓碑 | 沿用现有模型（archive 先于移动，运行期不 unarchive） |
| 子代理父删子留 → 三重失联（无侧栏行 / catalog 读不到 / 通用路由拒绝） | 0.66.0 级联（默认只带 `origin==='subagent'`） |
| fork（有 parentSession、无 origin）是独立会话 | 级联**不**连带；确认框与结果里点名 |
| 社区路线：archive→rename 进回收站、逐会话问活动、深先删、`cascadeOf`、失败隔离 | 全部采纳进 §4.D8 |
| 不要用私有 API（`locate()`/`detachEntered()`），用 `stat()/list().location` | 计划约束；现有 `sessionsRoot()` 兜底保留 |
| 批量接口形状 `roots+descendants` / `{items}` | 采用 `{items, cascade}` + 逐条结果 |
| 批量 broadcast 会每 id 一帧（未实测） | 0.66.0 真机抓 WS 帧确认，必要时合并发布 |

### A.4 性能实测基线（写进证据，供 0.67.0 对比）

| 场景 | POST /revert | 读盘 | 写后首 GET | full 载荷 |
| --- | --- | --- | --- | --- |
| 1,001 行 | 55ms | 43.9ms | 159ms | — |
| 6,001 行 | 354ms | 326ms | 434ms | — |
| 12,001 行 | 552ms | 500ms | 826ms | 6.95MB / 187ms |
| 真实 29MB | ≈2.3s | 2.2s | ≈2.4s | — |
| 真实 131MB | >15s（超客户端超时） | 19.5s | — | — |
