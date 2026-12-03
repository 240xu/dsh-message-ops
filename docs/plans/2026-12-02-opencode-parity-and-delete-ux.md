> ⚠️ **已被 `2026-12-03-complete-plan.md` 取代**（唯一执行清单）；本文件保留作历史决策记录，
> 其中「stage 变化 → `/messages` 回 full」的说法在 0.66.2 起已废弃。

# 0.66.0 – 0.68.0 实施计划：opencode 级回撤 + 删除 UX 与批量删除

> 依据：0.65.0 已发布的正确性修复；三位专家 agent 的只读审计（回撤 bug/性能、删除菜单
> UX、宿主与社区能力调研）；宿主 `/opt/dsh-0233`（0.2.3-alpha.3）与 `/opt/dsh-0222`
> （0.2.2-rc.5）源码核对。
> 本计划只描述「要做什么、做到什么程度、怎么证明」，不含时间承诺。

---

## 1. 范围与版本切分

| 版本 | 内容 | 为什么这样排 |
| --- | --- | --- |
| **0.66.0** | **opencode 级回撤**：服务端 stage（即时响应 + 免费 redo）、`agent/pre-step` 提交、`opId` 幂等、增量日志索引、`view=rows`；外加回收站**一键清空**（小改动顺手带上） | 用户当前最痛的是回撤体感（0.35–2.3s 阻塞），先解决它；一键清空与回收站同域，顺带 |
| **0.67.0** | 删除菜单换官方 seam（红字）+ 勾选式确认 + 设置页批量删除（含子代理级联）+ `/session/info` 扩展 + 删除侧 a11y/层级修复 | 删数据风险最高，独立发版便于回滚 |
| **0.68.0**（可选） | 跨标签页 stage 广播细化、持久 seq 索引、批量还原、R9 遮蔽口径 | 依赖前两版观测数据再定 |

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
| **交互响应**（stage 写入 + UI） | 现在是同步写盘：354ms–2.3s，期间动作区禁用 | **≤ 30ms**（p95）：`POST /stage` 落 1 个 JSON + 本地渲染；用 6k/12k 夹具在隔离实例测 20 次取 p95 |
| 撤销/redo | 恢复要重放（0.3–2.3s） | stage 期间**≤ 10ms**（删一个 JSON 文件） |
| 6k 行会话**提交**（后台） | 354ms | ≤ 120ms（增量读盘命中时） |
| 12k 行会话提交 | 552ms | ≤ 200ms |
| 30MB 真日志提交 | ≈2.3s | ≤ 400ms（第二次起；首次仍全量） |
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

### D1（v2）· 回撤改为「服务端 stage → 提交时落盘」，对齐 opencode v1 的 undo/redo

**opencode v1 的真实机制**（源码核对）：

- `SessionRevert.revert()` 只把 `session.revert = {messageID, partID, snapshot, diff}` 写进**会话行**
  （服务端状态，所有客户端可见），消息一条都没删；
- `SessionPrompt.prompt()` 的第一行就是 `await SessionRevert.cleanup(session)` —— **下一次发消息时**
  才真正 `DELETE` 掉 `>= messageID` 的消息（SQLite 按 id 删行）；
- `SessionRevert.unrevert()` 清掉标记并还原文件快照 —— 这就是 `/redo`：**因为此刻什么都没删，所以是免费的**。

**DSH 的等价物**：DSH 没有「会话行状态」，但有两样东西可以组合出同样的语义：

1. **插件自有的一小块服务端状态**（与 `prefs.json` 同一类元数据，不进会话日志）：
   `<DSH_HOME>/message-ops/stage/<bareSessionId>.json`
   ```json
   { "v": 1, "sessionId": "session-…", "kind": "revert|delete|restore",
     "seq": 23822, "upToSeq": null, "opId": "…",
     "createdAt": 1796…, "expiresAt": 1796…, "reason": "user" }
   ```
   原子写（tmp + rename、0600），**不读会话日志**，成本约 1ms。

2. **`agent/pre-step` 瀑布 = opencode 的 `prompt() → cleanup()`**：
   宿主契约（`dsh-agent/lib/types/runtime-types.d.ts:333`）：
   `'agent/pre-step'(payload: {agent, messages, turn, step, signal, modelSelection}, next): Promise<PreStepDecision>`；
   宿主自带的归档闸就是这么用的（`archived-session-gate.ts:29`）。
   我们的注册：
   ```js
   ctx.on('agent/pre-step', async (payload, next) => {
     const sid = payload.agent.session.header.id
     if (!stageStore.has(sid)) return next()
     await commitStage(ctx, sid)   // 失败会抛出
     return next()
   })
   ```
   - **失败策略**：提交失败时返回 `{ kind: 'reject', reason: … }`（宿主据此把该轮判 `blocked`，不发模型请求），
     并给客户端一个可见提示「回撤尚未提交，请重试」。宁可这一轮不发，也不让模型看到用户已回撤的内容。
   - **自环防护**：提交本身走 `applySurfaceReplace`，不再触发 `agent/pre-step`（只在 step 开始前触发）；
     即便如此也加一个 `committing` 标记，避免重入。
   - **开销**：无 stage 时只有一次 `Map.has`（纳秒级），对本机所有会话零影响。

**交互（用户视角）**：

```
点「回撤到这条」
  ├─ 0ms       海报式即时反馈：行立刻隐藏、顶部出现「已回撤 N 条 · 撤销 · 提交」
  ├─ ~5ms      POST /stage 落一个 stage 文件（界面此刻已定稿，不阻塞）
  ├─ 0–10s     「撤销」= 删 stage 文件，零成本（opencode 的 /redo）
  └─ 三种提交：① 点「提交」 ② 该会话下一次 agent/pre-step（= 发消息前，自动）
              ③ 10s 兜底定时器（会话一直不发消息时也保证最终一致）
```

**为什么这能「秒响应」**：慢的是「解压日志 + 写 marker（0.35–2.3s）」，而它现在**完全不在交互路径上**。
交互路径只有一次 1ms 的文件写 + 本地渲染。提交在后台完成；真正需要等提交的只有
「回撤后 10s 内又发消息」这一种情况（`agent/pre-step` await），而那时通常用户还在打字。

**恢复（opencode 的 /redo）在 DSH 的边界**：
- stage 存在时的「撤销」= 免费 redo（删文件）。
- **已经提交**的回撤要恢复 → DSH 引擎没有「取消遮蔽」原语（`docs/revert-restore-audit.md` §2），
  只能走重放（append 副本）。所以：恢复同样做成 **stage-kind=restore**（先 stage、提交时重放），
  让恢复的体感也变成瞬时；但「恢复后原文仍是遮蔽态、内容是副本」这一点无法消除，UI 已用
  `replayed` 徽标说明。

**过期与异常**：
- stage 超过 `expiresAt`（默认 24h）→ 下次启动或下一次访问时**自动提交**（用户点过回撤，意图明确），
  并写一条可见提示；
- 宿主在 stage 期间崩溃 → 重启后 apply 期 `sweepStages()` 统一处理（提交或按 `reason` 丢弃）；
- 提交失败 → stage 保留、返回可重试错误（复用 `opId` 幂等）；UI 横幅给「重试 / 撤销」。

**被否方案**：
- 客户端 localStorage stage（本计划 v1 的写法）→ 多标签页/桌面端不可见，且无法在 `agent/pre-step`
  环节拦截提交；换成服务端 stage 后两者都解决。
- 只做客户端乐观更新、写盘照旧同步 → 大日志仍要 0.5–2.3s，达不到「秒响应」。
- 纯 UI 隐藏永不落盘 → 模型会看到未截断历史，语义错。

### D1b · stage 的接口契约（0.67.0）

| 方法/路径 | 请求 | 响应 | 说明 |
| --- | --- | --- | --- |
| `POST /api/message-ops/stage` | `{sessionId, kind:'revert'\|'delete'\|'restore', seq, upToSeq?, opId?}` | `{ok, stage:{…}}` | 只写 stage 文件；**不读日志**；同会话已有 stage → 覆盖（返回旧的 `replaced:true`） |
| `GET /api/message-ops/stage?sessionId=` | — | `{ok, stage:null\|{…}}` | 多客户端/刷新后同步 |
| `POST /api/message-ops/stage/commit` | `{sessionId, opId?}` | 与现有 `/revert` `/delete` `/restore` 同形 + `cursor` | 读日志、规划、写 marker/replay；成功后删 stage；失败保留 stage |
| `POST /api/message-ops/stage/cancel` | `{sessionId}` | `{ok, cancelled:boolean}` | 删 stage 文件（免费 redo） |

- `/messages` 响应新增 `stage`（当前 stage 摘要）与行级 `staged:true`（kind=revert 时 `seq >= stage.seq`）；
  前缀摘要把 stage 纳入 → stage 变化时自动回 `full:true`（安全方向）。
- 与现有同步接口的关系：`/revert` `/delete` `/restore` **保留**（脚本/agent 工具/旧客户端用，同步语义不变）。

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

### 5.1b 0.66.0 · 回收站「一键清空」

**目标**：设置页回收站块与面板回收站页各有一个「清空回收站」入口；一次调用清掉全部条目，
逐条结果可见，不因单条失败中断。

**服务端** `POST /api/message-ops/session/purge-all`
```
{ confirm: true, force?: boolean }
→ 200 { ok, total, purged: [trashId], deferred: [trashId], forced: [trashId],
        failed: [{ trashId, status, error }] }
```
- `confirm !== true` → 400 `invalid confirm (boolean expected)`：清空是不可逆动作，必须有显式确认字段
  （与「输入标题」同一防线，但由 UI 的勾选产生）。
- 逐条复用现有 `purgeTrash`（各自持锁），**部分成功语义**：单条失败只记入 `failed`，继续下一条。
- 状态分支与单条一致：
  - `trashed` → 立即删除；
  - `pending-move` + 会话 live + 未 `force` → 写 `purgePending`，归入 `deferred`（宿主下次启动 sweep）；
  - `pending-move` + live + `force:true` → 走强删；会话正在运行 → 归入 `failed`（409，不中断整批）；
  - `moving`（孤儿）/`corrupt` → 尽力删除，失败记 `failed` 并保留条目（绝不静默丢弃清单）。
- 幂等：空回收站 → `{total:0,purged:[],deferred:[],failed:[]}`，200。
- 上限：一次最多处理 500 条；超过则 413 并提示「先分批清理」。

**客户端**
- 设置分区回收站块头部：`清空回收站`（danger 文字按钮），空回收站时 disabled；
- 面板回收站页：同一按钮（共用 `87-trash-shared.js` 的 action outlet）；
- 二次确认层：显示 `将永久删除 N 条（其中 M 条需等宿主重启后清理；K 条强删）` + 一个勾选
  `我知道清空后无法恢复` → 确认键启用；确认键在途显示「清空中… x/N」；
- 结果横幅：`已清空 N 条；M 条延后；K 条失败（可重试）`，失败项保留在列表（重新拉取回收站），
  给「重试失败项」按钮（带同一 `opId`？—— 清空是幂等的，重试直接再发一次即可）。

**测试**
| 文件 | 覆盖 |
| --- | --- |
| `test/trash-empty.test.js` | 缺 `confirm` 400；空回收站 200 且零写；混合状态（trashed/pending-move/孤儿）逐类结果；单条失败不中断；force 强删；运行中 409 记 failed；超过 500 条 413 |
| `test/client-trash-empty.test.js` | 空态 disabled；勾选门；在途进度；结果汇总；失败项重试；`aria-live` 播报 |

### 5.2 0.67.0 · opencode 级回撤

| # | 文件 | 改动 |
| --- | --- | --- |
| 11 | `src/client/30-panel.js`、`src/client/80-inject.js`、`src/client/85-sidebar.js` | stage 交互：隐藏行 + 顶部「撤销/提交」条；读 `/messages.stage` 同步多客户端；提交走 `/stage/commit` |
| 11b | `src/stage-store.js`（新） | 服务端 stage 文件（原子写、0600、过期、扫描）；`sweepStages()` 在 apply 期处理残留 |
| 11c | `src/stage-hooks.js`（新） | `agent/pre-step` 钩子：该会话有 stage → await 提交再 `next()`（DSH 版 `prompt() → cleanup()`）；定时兜底 |
| 11d | `src/index.js` | 四条 stage 路由 + `/messages` 叠加 stage（行级 `staged`、响应 `stage`、前缀摘要纳入 stage） |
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
| `test/stage-store.test.js` | 原子写/读取/过期/覆盖/损坏回退；`sweepStages` 对残留的处理（提交 vs 丢弃） |
| `test/stage-endpoints.test.js` | `POST /stage` 不读日志（用只读目录验证：日志不可读仍能 stage）；`commit` 落 marker 且清 stage；`cancel` 删除；同会话覆盖返回 `replaced` |
| `test/stage-pre-step.test.js` | `agent/pre-step` 触发提交后才 `next()`（断言调用顺序）；提交失败时 stage 保留且错误可见；无 stage 时零副作用 |
| `test/client-stage.test.js` | 点击后立即隐藏且不 busy；多客户端从 `/messages.stage` 同步；撤销/提交按钮；提交失败横幅 + 重试 |
| `test/messages-stage-overlay.test.js` | `staged` 行标记；前缀摘要把 stage 纳入（stage 变化 → `full:true`） |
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
| stage 期间其它客户端看到旧历史 | 语义不一致 | stage 存服务端，`/messages` 叠加后所有客户端一致；10s 定时 + `agent/pre-step` 强制提交 |
| 宿主崩溃留下 stage | 下次打开时状态不一致 | apply 期 `sweepStages()`：按 `expiresAt`/`createdAt` 决定提交；提交走幂等 `opId` |
| `pagehide` 的 `sendBeacon` 太小/被拒 | 丢 stage | 本地持久化 + 下次打开提示恢复 |
| `contextMenus` API 在小版本间变动 | 菜单消失 | 启动探测 + DOM 兜底；兜底本身已修正 |
| primitives 依赖导致激活失败 | 整个客户端不可用 | feature-detect `require`，失败降级自绘 |
| 批量删除误删 | 数据丢失 | 回收站 7 天 + 两步勾选 + 运行中跳过 + 上限 200 + `opId` 防重 |
| 级联误删 fork | 用户会话消失 | 默认只级联 `origin==='subagent'`；fork 在确认框与结果里点名 |
| 索引缓存读到陈旧 nodes | 写错区间 | 三重校验（size+mtime+前缀指纹）；**任何不一致直接全量重读** |
| renumber 修复后旧引用失效 | 会话打不开 | 工具已覆盖 6 类交叉引用字段；修后立即用宿主校验器复检（0.66.0 给工具加 `--verify`） |

---

## 10. 待定产品决策（默认值已选，可改）

| 问题 | 默认 | 备选 | 一句话解释 |
| --- | --- | --- | --- |
| **① 反悔窗口**（stage 自动提交） | **12s** | 8s / 30s / 不自动（仅发送前） | 点回撤后界面立刻变，但**磁盘写延后**；这段延迟里可以点「撤销」零成本反悔。12s 内没有其它动作就自动落盘，避免崩溃/关页面丢操作，也避免别的窗口长时间看到未截断历史 |
| ② 批量删除默认级联 subagent 后代 | 是（可取消勾选） | 否，需手动展开勾选 | 删父会话时，默认把它派生的子代理会话一起删；fork 出来的独立会话不连带 |
| ③ 批量是否含「永久删除」 | 否（只进回收站） | 是的第二个动作 | 批量只做「移入回收站」，永久删除仍是单条 + 二次确认 |
| ④ `/undo` 遇到恢复副本 | **保持可回撤 + 加「恢复副本」徽标与提示** | 排除副本 | 见下方 §10.1 审计结论：**排除会复发 0.33.3 修过的数据丢失**，所以不改判据 |

### 10.1 决策④审计结论（保留副本可回撤）

**结论：不改 `isRevertTarget` 判据。** 依据三份独立证据：

1. **历史回归**：`docs/revert-restore-audit.md` §11 记录，0.32.2 曾把 `replayedFrom` 一律排除，
   真机后果是「再回撤 → 恢复」丢失用户提问（留下孤儿 assistant），0.33.3 专门修回。
   现有测试 `test/client-injector-hmr.test.js` §8 明确锁住「副本仍是合法回滚目标」。
2. **引擎无「取消遮蔽」原语**：`docs/revert-restore-audit.md` §2「恢复 = 重放」——恢复只能追加副本，
   原区间永远保持遮蔽。因此「排除副本」并不能让原文复活，只会让 /undo 落到更早的一条真实消息上，
   造成更大幅度的误回撤。
3. **真正的缺陷在别处（R8）**：`replayEventData` 复用原消息 id（`src/ops-core.js:265/278`
   `id: item.id ?? randomUUID()`），而 `buildIndex.byMessageId` 只保留同一 id 的最新 seq
   （`src/client/80-inject.js`）→ 原文块与副本块的 `data-chat-node-key` 相同，原文块被标成副本的 seq。
   这才是「点 3 命中 1」家族的另一半根因。

**因此本轮做三件事，而不是改判据**：
- `replayEventData` 为副本生成**新 id**（保留 `source.replayedFrom` 用于识别），0.67.0 真机验证
  宿主仍渲染两条气泡、`/messages` 两行 id 不重复；
- 当 `/undo` 命中 `replayed:true` 的行时，先给一条**区别化提示**（「这是恢复出的副本；
  回撤后内容会再次消失，可在贴条里再恢复」），不阻断；
- 回撤副本后贴条必须仍提供「恢复」入口（回归用例：回撤副本 → 恢复 → 内容回来）。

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

### A.3b 0.66.0 新增需求（用户追加）

| 需求 | 落位 |
| --- | --- |
| 回收站一键清空 | §5.1b：`POST /session/purge-all`（`confirm:true` 必填）+ 设置页/面板共用按钮 + 勾选确认 + 逐条结果；混合状态（trashed/pending-move/孤儿）逐类处理，单条失败不中断 |

### A.3c opencode v1 机制映射（源码核对）

| opencode v1 | 证据 | DSH 对应实现 |
| --- | --- | --- |
| `revert()` 只写 `session.revert = {messageID, partID, snapshot, diff}` | `packages/opencode/src/session/revert.ts`（`Session.setRevert`） | `POST /stage` 写 `<DSH_HOME>/message-ops/stage/<sid>.json` |
| 标记存在时 UI 截断，消息未删 | 同上；`Session.messages()` 读出的 `revert` 由 UI 过滤 | `/messages` 叠加 `staged` 行 + 响应带 `stage` |
| `prompt()` 首行 `await SessionRevert.cleanup(session)` | `packages/opencode/src/session/prompt.ts` `export const prompt = fn(PromptInput, async input => { … await SessionRevert.cleanup(session) … })` | `ctx.on('agent/pre-step', (payload, next) => hasStage ? commit().then(next) : next())` |
| `cleanup()` 逐 id `DELETE` 消息/part 行 | `revert.ts` `cleanup()`（`MessageTable`/`PartTable`） | 提交时写 replace marker（DSH 的删除语义，append-only 不可删） |
| `unrevert()` 清标记 + 还原快照 = `/redo` | `revert.ts` `unrevert()`；文档 `/redo` | `POST /stage/cancel` 删 stage 文件（免费） |
| 文件回滚靠 git snapshot | `Snapshot.track()/revert()` | **不做**（DSH 无快照机制；不在本插件范围） |
| 提交后消息从"对话视图"消失，但持久历史仍保留 | 官方文档「Committing a rollback removes messages from the active conversation view, not from durable session history」 | 同：marker 遮蔽 + 原文仍在日志里，可恢复（重放副本） |

### A.4 性能实测基线（写进证据，供 0.67.0 对比）

| 场景 | POST /revert | 读盘 | 写后首 GET | full 载荷 |
| --- | --- | --- | --- | --- |
| 1,001 行 | 55ms | 43.9ms | 159ms | — |
| 6,001 行 | 354ms | 326ms | 434ms | — |
| 12,001 行 | 552ms | 500ms | 826ms | 6.95MB / 187ms |
| 真实 29MB | ≈2.3s | 2.2s | ≈2.4s | — |
| 真实 131MB | >15s（超客户端超时） | 19.5s | — | — |
