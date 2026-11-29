# 回撤 / 恢复 / 编辑并重发 —— 逐项功能↔代码矩阵（2026-11-28 审计）

范围：`@240xu/dsh-message-ops` 0.28.x。本文件是审计记录，不是使用文档。
判定口径：**正确** = 代码与产品语义一致且有真执行测试；**已修** = 本轮修掉并加了回归锁；
**缺口** = 功能缺失或只覆盖一半；**债务** = 实现可用但结构不干净。

## 1. 回撤

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 单条回撤（铅笔） | `src/client.js · runUserRevert` | 正确 | node-key → seq 精确查表；POST /revert；成功后标遮蔽 + 回填 + `afterWrite` |
| 回撤目标必须是可见真实用户输入 | `pickRevertTarget` / `isRevertTarget` | 已修（0.27→0.28） | 0.27 要求 `row.sourceKind`，但行表没这个字段 → `/undo` 永不命中（假绿）；现由 `revertRowsOf` 单点构建行表 |
| /undo | `runUndo` | 已修 | 与按钮共用 `afterWrite` 收尾；回填失败现在会 warn（原先静默） |
| 重复点击 409 | `markRowsShadowedFrom` + `btn.disabled` | 正确 | 成功后立刻把该行及之后标 shadowed，刷新窗内再点选不到同一 seq |
| 遮蔽集（不是数值区间） | `src/ops-core.js · planRevert` / `markerShadowedSeqs` | 正确 | 宿主按节点序 splice；数值区间会把早已遮蔽的历史一起算进来（AB6F 事故） |
| 节点 0 护栏 | `planRevert` | 正确 | 回撤头节点（system prompt）本地先 409，不赌宿主 |
| 回撤 marker 文案 | `src/ops-core.js · buildMarkerText` 等 | 债务 | 中文 + `seq N` 仍会进模型上下文（宿主把 marker 当 system 消息） |

## 2. 恢复（重放）

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 恢复 = 重放 | `planRestore` / `applyRestore` | 正确 | 引擎无「取消遮蔽」原语；副本落在尾部、原区间保持遮蔽 |
| 恢复候选 = 真实用户输入 + 助手回复 | `isReplayableMessage` | 已修 | 注入行（runtime-context / skill-catalog / time-context / compact-checkpoint）原先被当消息：一条回撤在 dock 里冒出 `#35/#36/#37` 垃圾行，且恢复会把 `<system-reminder>` 再发一遍 |
| 候选 = marker 真正遮蔽的节点 | `markerShadowedSeqs` + `restoreProgress` | 正确 | 索引版与直算版同源（测试锁等价性） |
| 按轮步进（upToSeq） | `planRestore` 的 `stepCap` | 正确 | 被 cap 挡住的候选不计 skipped（它们仍遮蔽，不是「跳过」） |
| 空可重放区间 | `restoreNoticeText` / `complete` | 正确 | 0.5.6 语义：停用标记而不是 409 死按钮 |
| 恢复副本可见性 | `replayEventData` / `userReplaySource` | 正确 | 副本 `source.kind='user'` + `replayedFrom`；真机验证副本作为用户气泡出现 |
| 副本不算「已提交」 | `applyLiveCommitted` 的 `replayedFrom` 闸 | 正确 | 否则部分恢复后 dock 立刻消失、剩余轮无法再恢复 |
| live / disk 双路径 | `src/index.js · opsRestore` | 债务 | 两条路径各写一遍 append 序列；行为靠测试对齐，容易漂移（0.29 收成一个 service） |

## 3. 恢复 dock（展开框）

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 只显示活跃标记 | `activeMarkers` + `isActiveMarker` | 正确 | 排除已恢复、已提交、被后续回撤遮蔽、自噬 marker |
| 标题计数 | `RevertDock` 的 `shadowCount` | 正确 | 统计 range 内 `visible:false` 的消息（去重）；恢复是重放，不改变「仍遮蔽」的条数 |
| 折叠态预览 | `dockPreviewOf` | 已修 | 原显示 marker 自己的 notice（`[消息回滚] 已回滚到 seq 34…`）；现在显示第一条待恢复轮的内容，且不带 `(+n)` |
| 行文案 | `dockRowText` | 已修 | 无文本轮原显示 `#35 · #35`；同值只显示一次 |
| 行分组 | `groupPendingTurns` | 已修 | 原「user 就开新轮」会把一条消息后的助手回复拆开；改按 turn 号分组 |
| 行顺序 / 嵌套 marker | `dockRows` | 正确 | 按 marker seq、轮 seq 升序；自噬 marker 前端过滤 |
| 部分恢复后的状态 | `restoreRow` 重拉 + `restoreComplete` | 正确 | 已恢复的轮从列表消失，剩余轮仍可点 |
| 展开态保持 | 0.19 决定 | 正确 | 只由用户点击改变，操作不再自动折叠 |
| 恢复按钮可访问性 | 头部 | 已修 | 头部不再 `role=button` 套 `<button>`（嵌套交互元素） |
| 409 后行不刷新 | `restoreRow` catch | 已修 | 恢复失败（标记已被后续回撤取代）时原先不重拉，坏行留成死按钮；现在 catch 里 `emitChanged()` 触发 dock 重算 |

## 4. 编辑并重发

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 就地编辑（0.28.0） | `openInlineEdit` + `test/edit-inplace.test.js` | 正确 | 真 DOM 测试：挂载位置/预填全文/Enter/Esc/IME/运行态/失败语义/重建重挂 |
| 官方发送面 | `promptEditedText` | 正确 | `sessions.using` + `prompt([{type:text}], 'queue')`，source 自报 `messageEdit` |
| 失败语义 | `sendEditAndRevert` | 正确 | revert 失败保留编辑区与文本；send 失败把文本写回草稿并 warn |
| 宿主重建后重挂 | `rehydrateInlineEdit` | 正确 | 按 `data-mops-seq` 挂回新块，文本随元素保留 |
| 浮层残留 | — | 正确 | `EditResendOverlay` / `EDIT_EVENT` / `useAnchoredPosition` 依赖已删除（E1 回归锁） |

## 5. 回填 composer

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 单点回填 | `refillComposer` | 正确 | 写宿主草稿键 + 尽力更新活编辑器；失败诚实返回 |
| 行表判据 | `revertRowsOf` | 已修 | 以 `sourceKind` 为准（正则只兜无字段的旧载荷）；阴影行保留给配对/回填 |
| 跨会话保护 | `inputActionsFor(rawSid)` | 正确 | 绝不把别的会话的编辑器当自己的 |
| 回填失败提示 | `afterWrite(..., level)` | 已修 | `/undo` 原先静默；现在与按钮一致 warn |

## 6. 面板（OpsPanel）

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 列表 / 全文预览 / 键盘 | `OpsPanel` | 正确 | 前几轮审计已修（全文走 /text 或 fullText，缓存 + 防抖） |
| 面板回撤 | `runAction('revert')` | 债务 | 只对 user 行回填；对 assistant 行不回填（有意：该轮用户消息仍可见，回填会重复）；收尾是 emitChanged + 延迟重拉，与 `afterWrite` 两套 |
| 面板删除 | `runAction('delete')` | 正确 | 单条遮蔽；头节点/marker 自身由服务端 409 |
| 面板分叉 | `forkFromUserMessage` | 正确 | before 语义；原文回输入框 |
| 面板恢复 | — | 缺口 | 恢复只在 dock；面板没有 restore 动作（标记行只能看不能恢复） |
| 会话删除 | `deleteSession` | 正确 | 标题二次确认 + 409 运行中 |

## 7. 可见性与收尾

| 功能 | 代码位置 | 判定 | 证据 / 说明 |
| --- | --- | --- | --- |
| 遮蔽行隐藏 | `applySurfaceVisibility` | 正确 | 按 node-key ↔ seq 精确查表；append 语义下 DOM 仍有行，用 `hidden="until-found"` |
| 合成 turn 的宿主壳 | `syncSyntheticTurnStyle` | 已修 | 原先只在 dock 里调用、dock 卸载时清空 → 刷新/标记已提交后旧合成 turn 的「Completed in 1s」复活；现挂到 `fetchRows` 取数路径 |
| 写后收尾 | `afterWrite` | 已修 | 原 `runUserRevert` / `/undo` 各写一遍；现单点（notify → emitChanged → openSession → 重算隐藏） |

## 8. 死代码 / 假绿灯（本轮清理）

- `previewFirst`、`markerRange`：只写不读，已删。
- `installUserRevertInjector` 里的 `norm` 闭包：行表迁到 `revertRowsOf` 后无引用，已删。
- `runUserRevert` 里手写的 `rowsCache.at = 0`：`emitChanged` 已做，冗余删除。
- `syncSyntheticTurnStyle([])` 两处：导致旧合成 turn 复活，删除。
- 假绿灯教训：`pickRevertTarget` 的单元测试用手造行（带 `sourceKind`），而生产行表没有该字段 —— 测试全绿、功能全坏。凡「选择器依赖行表字段」的改动，必须同时锁行表构建函数（本次补 `revertRowsOf` 真执行）。

## 9. 收尾（0.29.0 已落地 / 有意不做）

1. **客户端模块化（已完成）**：`src/client/` 11 个有序片段 + `scripts/build-client.mjs`
   拼接成 `src/client.js`；`test/client-build-sync.test.js` 防漂移；
   `npm run build:client` / `prepack` 自动重建。选「闭包片段拼接」而不是打包器：
   宿主只加载一个模块文件，片段共享同一 factory 作用域，零构建依赖、产物可逐字节复现。
2. **服务端 live/disk 双路径**：说明文案（`restoreDiscardText`）、notice/replay 事件构造
   已共用；剩余差异是 seq/time 分配与 turn 游标对齐 —— 收成一个 service 需要重排
   `opsRestore` 的 150 行，排到下一轮（债务，不是缺陷）。
3. dock 409 后刷新列表：已修（catch 里 `emitChanged()`）。
4. 面板不补恢复动作：见 `docs/DECISIONS.md` D-7（恢复入口唯一，避免「选中一条 → 点按钮」
   的语义分叉）。
5. marker 文案保持中文纯文本：见 D-8（它解释上下文缺口，排障价值真实存在）。

## 10. 后续版本的实际状态（0.29.1 → 0.31.0）

| 版本 | 内容 | 证据 |
| --- | --- | --- |
| 0.29.1 | live 路径 postamble 双写（成功 + catch 各写一次）修复：`postWrote` 游标 + `closed` 标志；窗口关闭后再 flush | `test/revert-contract.test.js` + 真机 |
| 0.29.2 | 磁盘恢复路径首次有真执行测试（notice/replay/窗口/seq 连续/v3-v4）；返回值补 `discarded` | `test/restore-paths.test.js`（3 条） |
| 0.30.0 | UI 审计 P0：详情区 token、键盘导航降级 snippet → 分叉截断、Enter 提示与实现不一致；另修焦点/宽度/滚动/aria/restore 重复点击 | 486 tests |
| 0.31.0 | **反馈通道**：宿主 `__dshDevkit` 实为 undefined → `notifyDone` 全静默，补自绘 toast；贴条 header button/空列表/409 文案；编辑器 Esc 作用域/detach 存草稿/运行态可见；面板 running 自愈/超时/错误位置/tabs aria；`:first-of-type` → `data-mops-first` | 502 tests |

服务端 single-service（0.34.2 更新）：**M1–M3 已完成** ——
`src/ops-write.js` 提供 commit/restore 的语义脚本，`materializeDisk` 与
`applyScriptLive` 分别物化到磁盘/live；两条路径由同一份脚本驱动，逐事件等价
（test/ops-write-parity.test.js）。**剩余（M4–M6）**：`performWrite` 统一
错误/投影、`eventSeqs` 的 live/disk 同名不同义、旧 `applyRestore` 是否降级为
纯测试面。

## 11. 第二轮专家组（0.32.2 → 0.33.3）状态

七位只读专家（宿主契约 / 服务端 live / 磁盘 / 客户端 / 真机 UI / 安全 / 性能）并行审计，
本轮判定与落地：

| 领域 | 判定 | 关键证据 / 处理 |
| --- | --- | --- |
| marker/notice 正文进模型 | **缺陷（已修）** | 宿主 `SystemPromptProjection` 把每条 `system/message` 当系统提示节点；正文改 `data.text`、content `[]`（D-8 修订） |
| marker 身份误判 | **缺陷（已修）** | 宿主系统提示改写 227/234 条被当自有 marker；改为 `data.opsMarker` / 正文前缀正向身份 |
| 恢复副本候选 | **缺陷（已修）** | `replayedFrom` 一律排除导致「再回撤→恢复」丢用户提问（真机孤儿 assistant） |
| 零候选 marker | **缺陷（已修）** | 只遮蔽 tool/注入行的 marker 曾 restore/discard 双 409，标记无法清除 |
| 磁盘撕裂尾 | **缺陷（已修）** | 半帧后 append → 非法帧界 → 整份日志不可加载；写路径 409 |
| 磁盘并发 | **缺陷（已修）** | 并发写重复 seq → 宿主判不 dense；per-logPath 串行 + 锁内重读 |
| v3 磁盘写 | **缺陷（已修）** | v3 要求 plugin source，写一次就整份被拒；磁盘写只支持 v4 |
| live 失败路径游标 | **缺陷（已修）** | commit 失败只闭合不推进 → 下一轮重号；按 `windowOpened` 对齐 |
| flush 异步拒绝 | **缺陷（已修）** | 未 await 的 rejection 会打死 dsh 进程 |
| 工具越权 | **缺陷（已修）** | `message_ops` 无 workspace 授权、绕过沙箱；与宿主 session 工具同口径 |
| 工具回传 shadowed | **缺陷（已修）** | list 默认过滤已回滚内容 |
| 围栏与宿主漂移 | **缺陷（已修）** | 自研围栏只认回环 Host，`--trusted-host` 站点整站 403；改用 Connection.requestRejection |
| DoS 区间 | **缺陷（已修）** | 损坏 marker 数值回退可卡死 `/messages`；MAX_SPAN 上限 |
| 面板串会话 | **缺陷（已修）** | 面板不随会话切换关闭，可对旧会话执行写；dock 广播 session-changed |
| 贴条标题口径 | **债务（已修）** | 遮蔽数不随恢复减少；有 pending 时改为「N 轮待恢复（共 M 条）」 |
| tabs APG | **债务（已修）** | 补 aria-controls/tabpanel/roving/方向键 |
| 删除会话侧栏残留 | **缺陷（已修）** | 宿主无 delete API；改走 `workspaceRegistry.archiveSession()`（侧栏隐藏/视图关闭/刷新不反弹），live 会话只 archive 不搬文件 |
| 跨进程写互斥 | **已知限制** | 插件不参与宿主 flock；单宿主假设，文档化 |
| agents 服务不可见 | **已知限制** | 本机 profile 拿不到 agents（实测），游标对齐只能告警；已回退 fail-open |
| 性能：marker O(n²) / 面板滚动 | **债务** | `events.find`×marker、面板每帧全量 filter+sort；已在性能报告量化，排后续 |

测试基线：539 / 535 pass / 4 skip / 0 fail（新增五组真执行回归）。

### 11.1 第二轮后续（0.33.4 → 0.33.12）

| 版本 | 内容 |
| --- | --- |
| 0.33.4 | marker O(n²) 查表 → restoreIndex.bySeq；头帧只读 64KB；LRU 16→48；面板 memo+rAF |
| 0.33.5 | 符号链接会话目录/日志拒绝；diskAppend O_NOFOLLOW（agents 闸后被证明误判，0.33.10 回退） |
| 0.33.6 | host-gate.test.js 用安装版宿主校验器承接官方闸契约 |
| 0.33.7 | GET 去副作用；trash manifest 只认本会话投影键 |
| 0.33.8 | 真机 P0：useMemo 未解构 / ref TDZ（客户端 hooks 结构锁） |
| 0.33.9 | 真机 P0：OpsPanel 条件 return 后 hook（React #310） |
| 0.33.10 | agents 缺失回退 fail-open（本机 profile 恒缺失，硬拒绝堵死写路径） |
| 0.33.11 | 删除会话改 archive-first；live 会话延迟搬移；purge 仍 live → 409 |
| 0.33.12 | /search 语料缓存 + 预存小写；focusComposer 限定当前会话容器 |

### 11.2 0.34.0

| 项 | 内容 |
| --- | --- |
| ops-write M1/M2 | 新增语义脚本 + 磁盘物化单点；磁盘 commit/restore 不再各自拼事件 |
| Unarchive 保护 | `workspace/session-unarchiving` 拒绝放出回收站会话；插件 restore 放行 |
| 剩余 | live 路径接同一脚本（M3/M4）；eventSeqs parity；performWrite 统一错误/投影 |

### 11.3 0.34.2

| 项 | 内容 |
| --- | --- |
| ops-write M3 | live 也由语义脚本驱动；`applyScriptLive` 窗口开合单点、失败先闭合 |
| parity | `test/ops-write-parity.test.js`：commit/restore/discard 两条物化路径逐事件等价 |
| 剩余 | performWrite 统一错误/投影；旧 `applyRestore` 收编（仅测试面）；写路径合并 derived 缓存 |

### 11.4 真机冒烟（0.34.3，ui-live2）

| 项 | 结果 |
| --- | --- |
| 单条回撤 | PASS：200、composer 回填、19 行 hidden、贴条 4 轮/10 条 |
| 多 assistant 恢复 | PASS：replayed 4、`8:1/8:2/8:3` 三条分别显示 |
| 部分恢复 | PASS：逐轮 replayed 2，pending 3→2→1→0，无 409 |
| 面板删除单条 | PASS：200、列表 25→14、shadowed 10→11 |
| 就地编辑 | PASS：失败保留文本；成功回撤并提交新消息 |
| console/日志 | PASS：0 exception/warning/NETFAIL，无重复 system 气泡 |
| 宿主校验 | PASS：gate exit 0（events=120，turn 15/15、step 20/20 闭合） |

证据：`/tmp/mops-live2/REPORT.md`、`shots/`、`session-final.zstd`。

### 11.5 0.35.0

| 项 | 内容 |
| --- | --- |
| live 派生 | `derivedAndLive`：live 有事件时用内存派生，否则退回文件缓存；WeakMap 按数组+长度失效 |
| 基准 | 100k 事件 / 4.2MB：disk 770ms → live 286ms（冷进程首调）；131MB 日志避免全量解码 |
| 测试 | 磁盘写坏仍能 /messages /search /text；append 自动刷新；无 sessions 退回文件路径 |

### 11.6 0.35.2 · 对抗审计（ops-write-audit）

| 缺陷 | 严重度 | 根因 | 修复 |
| --- | --- | --- | --- |
| 失败闭合用 finalStep | P1（日志损坏） | closeWindow 不知道实际打开的 step | 跟踪 `state.stepOpened`，按它闭合；未开 step 不补 step/end |
| 未开窗口也闭合 | P2 | closeWindow 未判 windowOpened | 入口先判；turn/start 失败时零事件落盘 |
| 空重放通知省略字段 | P2（永久 409） | buildRestoreNoticeEvent 空数组省略 → restoreProgress 判 legacy | 非 discard 恒写 `restoredSourceSeqs: []` |

新增 4 个测试文件（parity-extended / failure-atomicity（宿主校验器）/ live-derived-parity /
empty-replay-recovery），并保留 ui-live3 的真机 6/6 PASS 记录（0.35.0）。

### 11.7 0.35.3–0.35.5

| 版本 | 内容 |
| --- | --- |
| 0.35.3 | `runDiskWrite`：磁盘分支的锁内重读/断言/规划/物化/append 单点编排（M5） |
| 0.35.4 | 回收站恢复 P1（第一步）：允许集合按 id 全变体登记；unarchive 失败不再静默 |
| 0.35.5 | 回收站恢复 P1（真因）：宿主 `unarchiveSession` 对未知拼写是静默 no-op → 按 archived 集合选拼写并校验结果；pending-move 允许官方 Unarchive |

真机证据（ui-verify4）：删除 → 侧栏隐藏/视图关闭/刷新不反弹 PASS；恢复行不回来
（archivedSessionIds 残留）→ 0.35.5 修复后用 archived 拼写 + 结果校验。

### 11.8 0.35.6 · 宿主限制：不能注册 session-unarchiving listener

真机 A/B：插件只要注册 `workspace/session-unarchiving`（即使 listener 立即返回、
不抛错），宿主 unarchive RPC 就失败（`gateway/internal`，listener 内日志从未执行）；
删除注册后立即恢复。因此插件的保护性拦截放弃：

- 回收站恢复走插件自己的 Restore（unarchive 按 archived 集合选拼写 + 校验结果）；
- 已搬进 trash 的会话若用户点官方 Unarchive，会出现打不开的行（宿主限制），
  可用插件 Restore 修复；
- 不在该事件上做任何注册。

### 11.9 0.36.0–0.36.1

| 版本 | 内容 |
| --- | --- |
| 0.36.0 | `message_ops` 工具 `upToSeq` 透传（此前声明未用，模型只能整段恢复）；`applyRestore` 标记 @deprecated（运行时用 applyScriptLive） |
| 0.36.1 | HTTP 路由契约测试：405/415/400/404、no-store/nosniff、GET 回收站零副作用 |

### 11.10 0.36.2 · 真机错误态/交互审计（ui-errors）

11 项全部 PASS（回撤/恢复/面板/回收站/删除 500、编辑双路径、Esc 分层/焦点/Tab 环、
双击防护、跨标签删除、console 0 未捕获异常）。唯一 P3 修复：

- dock Restore 遇 404（会话日志已不存在）原先只在 dock 内报错并留下死行；
  现在与 409 同分支摘行并隐藏 dock（toast 保留错误）。

### 11.11 0.37.1–0.37.2 · 宿主 0.2.3-alpha.3 兼容

| 项 | 结论 |
| --- | --- |
| 会话格式 | 仍为 v4；`assertV4RowAdmission` / `restoreReleasedV4Artifact` / `foldSurface` 导出不变，真实宿主校验器对拆旧夹具 14/14 PASS |
| 消息形状（新收紧） | `assertMessageEventShape`：`user/message` 的消息本体就是 `data`，必须有非空 `id`/`role`/`source.kind`/`content`；`assistant/message` 需 `data.message` 且 model source 带 provider/model。插件重放副本已全部合规（新增真执行用例用宿主校验器验证） |
| `connection.requestRejection` | 0.2.2-rc.2 起已移除（改为 `admit` + WebServer `auth`）。插件围栏自动退回 `isTrustedApiRequest` + 自有 cookie 校验（`dsh-auth-<sha256(authority)>` 语义早已对齐）：无 cookie → 401，带 `?token=` 登录后的 cookie → 200 |
| 真机（headless API） | 新宿主 0.2.3-alpha.3：revert 200（shadowed 16）→ 逐轮 restore 200 → 整段 restore 200；日志 dense、turn 8/8、step 18/18 全闭合，宿主校验器 `foldSurface` 通过 |
| 工具注册（0.37.3 修复） | 新宿主 apply 期 `sessions/agents/...` 全是 undefined，工具走「等 tools 出现」的 inject 分支；旧代码在该分支 `sub.get('tools')` 会抛 `targetCtx.get is not a function`。修复后真机日志出现 `[message-ops] tool registered: message_ops`，server.log 无 error |

### 11.12 0.37.5 · 新宿主真机复验（ui-0233，0.2.3-alpha.3）

8/8 PASS：启动面 + 三路由鉴权（无 cookie 401 / 带 cookie 200）、行内回撤→dock
（`3 pending (6 still rolled back)` 与 API 一致）、按轮恢复（3×200，pending 3→2→1→0，
9 条 assistant 各自独占 step 不折叠）、面板/计数/Trash/切会话关闭、面板单条删除 200、
三层宿主契约（97 行 dense、15 turn / 15 step 闭合、marker replace 合法）、
全新 Chrome console 全 0。

宿主差异（新 0.2.3）：
- boot 期 `ctx.get('sessions'/'agents')` 全 undefined（老宿主 sessions=object）→ 已在
  0.37.4 用 `ctx.inject` 预捕获解决，重启日志出现 `service captured: sessions/agents`，
  「agents not visible」警告消失。
- trash/unarchive 在老宿主的 `gateway/internal` 失败**未复现**（删除→回收站→恢复
  200、`archivedSessionIds` 清空、侧栏行回归），判断宿主侧已修。

### 11.13 0.39.x · 服务端专项审计（srv-audit）与修复

审计覆盖写入单点、静默失败、错误映射、并发/幂等、磁盘 vs live、大日志成本（27 条发现，证据在审计报告脚本）。

已修：

| 轮次 | 缺陷 | 修法 |
| --- | --- | --- |
| 0.39.4 (D1) | 0.37.4 只把 inject 捕获用于 resolveSession/游标对齐；isRunning、phase 闸、flush、回收站 live 判定仍只看 `ctx.get` → 隔离 fiber 下运行中会话被放行写入、live 会话被搬目录 | 新增 `src/host-services.js`（captureServices + serviceOf 唯一所有者），全部改为 serviceOf；flush 缺失补一次性诊断 |
| 0.39.4 (D5 同源) | live 会话 + workspace 服务不可见时仍搬目录（宿主 fd 指向被搬走的文件）；pending-move restore 无 registry 时假成功 | 前者 409 fail loud；后者 409 且保留清单 |
| 0.39.5 (D2) | postamble 被拒时 `closed` 恒 true、游标照常推进 → 宿主下一轮后整份日志不可加载 | 记账 `closeFailures`，`closed` 如实；有失败则不推进游标并返回 `partial`/`warning` |
| 0.39.2 | 标题兜底全量读日志（131MB 会话 +15–35s/请求） | `readSessionPrefix` 逐帧读前缀（实测 208ms） |
| 0.39.3 (D-P3-3) | 读路径裸 fetch 无超时（列表/搜索/详情/回收站永久 loading） | 统一 `__readTimeoutMs` + fetchWithTimeout（含 abort） |

待办（下轮优先级）：D3 恢复两阶段记账、D4 live 写锁、D6 大日志成本（137MB 会话冷读 19.5–34.9s、
写 26s、堆 1.7GB）、D7/D8 回收站与写入共享 per-session 锁、D9/D10 回收站生命周期、
D11/D12 幂等、D13/D16/D17 错误映射、D14 格式准入、D18–D24 P3 小修与 README 同步。

### 11.14 0.40.x · 审计 P1/P2 修复与真机复验

| 轮次 | 缺陷 | 修法 |
| --- | --- | --- |
| 0.40.0 (D3) | 恢复「先写 notice 后重放」：中途失败后 notice 已按计划记账 → 进度 complete=true → 剩余消息永久 409（数据丢失） | notice 移到脚本**最后**；失败路径按 `state.replayedSeqs` 补记账 notice（记账本身失败则记 accountingFailed） |
| 0.40.2 (D4) | live 分支无锁 → 两个并发 restore 双写副本；且宿主 live append 是异步批窗落盘，同批窗内二次读盘看不到刚写事件 | ① live 与磁盘共用 per-logPath 串行队列；② `pendingLiveWrites`（按 logPath，TTL 30s）读盘时按 seq 合并（读自己刚写的） |
| 0.40.3 (D7/D8) | 回收站模块无锁：并发双 delete 回滚掉成功方 archive 墓碑 + ghost 条目；delete 与 revert 并发丢写 | 新增 `src/write-lock.js`（session 锁 + log 锁，先 session 后 log）；commit/restore/trash delete/restore/purge 全部进锁 |
| 0.40.4 (D22/D23) | `partial` 计算了无人消费（大日志无提示）；撕裂尾每次读盘 warn | `/messages` 回 `frames`/`partial`（原地扩展保住文本索引 WeakMap）；warn 按文件去重 |

### 11.15 真机复验（ui-0397，宿主 0.2.3-alpha.3，0.39.7）

11 项全 PASS：启动面（`tool registered` + `service captured: sessions/agents`）、三路由 401/200、
discard 入口（确认条 N 与 API 遮蔽数一致 4/4、13/13；取消零 POST；确认 200；**重复 discard 409**、
事件数不变）、按轮恢复（`Restored: replayed 2`，pending 2→1→0；**重复 upToSeq 409**、日志不多写）、
面板/Trash/切会话/单条删除、**真实构造 running 时 revert/delete/restore 全 409**、三层宿主契约
（dense、turn/step 全闭合、重放 assistant 独立 step）、全新 Chrome console 全 0、
404（移走目录后 404 + toast）、读超时 15.33s（面板显示超时文案 + Retry）。
`partial`/`warning` 字段在正常路径 **0 次出现**（符合预期：仅闭合失败时才有）。

非阻塞观察：409 错误体带内部诊断 `[resolve: …]`（客户端已映射友好文案）；discard 后 marker 仍留
`pendingTurns`（`restoreComplete=true`，dock 正确隐藏）；全遮蔽时面板默认空列表属既有语义。

### 11.16 0.41.x–0.42.x · 审计 P3 与回收站生命周期

| 轮次 | 缺陷 | 修法 |
| --- | --- | --- |
| 0.41.0 (D14) | header 无 `version` / 字符串 `"4"` 的日志被放行磁盘写，按 v3 形状写 marker（正文进 message.content）→ v4 宿主当系统提示注入模型 | 只接受**明确的数值 v4**，其余 409 + 修复指引 |
| 0.41.1 (D16) | 宿主移除 `requestRejection` 后围栏退回「只认回环 Host」→ `--trusted-host` 整站 403 | 新增 `connection.admit` 分支（`{peer}` 放行、`{rejection}` 映射 401/403） |
| 0.41.2 (D18/D20) | `parseInt` 静默截断（`seq=3abc`→3）；`discard:"true"` 被当 false | `strictIntParam`；discard 仅接受布尔，非法 400 |
| 0.41.3 (D19) | 不存在的 seq 报 409「not visible」，与 `/text` 的 404 口径矛盾 | 不存在 → 404 `not found in this session log`；存在但不可见/非消息仍 409 |
| 0.42.0 (D9/D10) | 过期清理误删 `moving` 孤本；损坏清单条目永久隐身且无法 purge；回收站根不可读返回 200 `[]` | 自动清理只针对 `trashed`/`pending-move`；损坏条目以 `corrupt` 可见/可按 id purge/按 trashId 年龄清理；根读失败 500；`moving` 的 restore 明确 409；面板隐藏异常态 Restore 并显示说明 |

验收（2026-11-29 20:45）：704 tests / 699 pass / 4 skip / 1 todo / 0 fail。

### 11.17 真机回归（ui-0404，宿主 0.2.3-alpha.3，0.40.4）

9 项全 PASS：启动面；完整恢复（notice 在副本之后、assistant step 唯一）；**中途失败可恢复性**
（`chmod 444` 造 EACCES → 500 且事件数不变，恢复权限后同 marker 重试 200，不会永久 409；
「已写一部分再失败」的 partial 场景真实机不可构造，只有上游单测覆盖）；幂等 409（事件数不变）；
并发写（1×200+1×409，文件只 +7/+5 非双份；delete+revert 无 500）；回收站（标题非 null、
并发双 delete 1×200+1×404、仅 1 条目无 ghost）；`/messages` 的 `frames`/`partial`
（小会话 3/5 无 partial；1804 帧 big → partial:true）；全新 Chrome console 全 0；三层宿主契约全过。

观察与处置：live 派生不读盘 → 无 `frames`，已在 0.42.2 加 `derivedFrom: 'live'|'disk'` 显式说明来源；
409 错误体带内部诊断串（P3，保留：客户端已映射友好文案，字段级排障仍需要）；磁盘 I/O 失败 500 属预期。

### 11.18 0.43.x–0.44.x · 审计收尾与性能（D24/D15/D6/P3）

| 轮次 | 项 | 修法 |
| --- | --- | --- |
| 0.43.0 (D24) | 标题与宿主不一致：宿主折叠 `session/title` 事件（取最后一条），插件只用投影行/header/首条用户消息 | `deriveFromEvents` 内折叠 `sessionTitle`（零额外读盘）；`confirmTitle` 与回收站标题优先用它 |
| 0.43.1 (D15) | 元数据清理/恢复失败被逐个 `try/catch{}` 吞掉 → 「删除成功但列表还在」无法归因 | 统一 `noteMetaFailure` 收集 + 一行 warn；delete/restore 响应带 `warnings` |
| 0.43.2 (P3) | 500 响应原样回泄露绝对路径；409 体带内部 `[resolve: …]` 诊断 | 500 → 只说 internal error（细节进日志）；OpsError 剥掉诊断尾（诊断进 warn） |
| 0.44.0 (D6) | 写盘后缓存失效 → 下一次 GET 全量重读（137MB 会话 19.5s） | 新增 `src/derived-incremental.js`：写批次增量并入派生并替换缓存条目；20k 事件批次 1.3–2.6ms、写后 GET **零读盘**，与全量重建逐字段等价；不可等价输入 fail-closed 退回全量 |

验收（0.44.0 轮次）：**737 tests / 732 pass / 4 skip / 1 todo / 0 fail**；
真机证据见 [`verification/`](verification/README.md)。

### 11.19 0.45.0 · 写入单点不变量（D25/D26）

生产代码的 session 写入只经两条入口：磁盘 `runDiskWrite → diskAppend`（index.js）、
live `runLiveScript → applyScriptLive`（ops-write.js），replace 语义由
`applySurfaceReplace`（ops-core.js）唯一拥有。旧实现 `ops-core.applyRestore` 是第三条
直写路径（生产 0 调用、仅 parity 基线）—— 0.45.0 迁到 `test/_legacy-apply-restore.js`
作为测试资产，并新增 `test/write-entry-invariant.test.js` 静态门：

| 检查 | 允许清单 | 违规示例 |
| --- | --- | --- |
| `.append(` 调用 | index.js / ops-write.js / ops-core.js（replace 唯一所有者） | 新增第三个直写模块 |
| `applyRestore` 导出 | 不得从 src/ops-core.js 导出 | 旧基线被复制回 src |
| writeFileSync / appendFileSync / createWriteStream | index.js（diskAppend）/ session-file.js（编码器）/ session-trash.js（回收站 manifest） | 在别处直接写日志字节 |

白名单是显式契约：新增写入面必须修改清单并说明理由（提交里写清楚）。

### 11.20 0.46.x · 客户端取消语义与宿主 0.2.3 服务隔离 P0

| 版本 | 项 | 修法 |
| --- | --- | --- |
| 0.46.0 | 客户端 P3-1：防抖窗口内确认回滚 → 写操作清文本缓存把在途请求 `resolve(null)` → 详情显示「原文读取失败」，但 `/text` 请求数为 0 | `loadPanelText` 四态（全文 / null 真失败 / CANCELLED 哨兵 / TIMEOUT 哨兵）；取消不报错并自动重取一次，超时用专用文案；被作废请求的晚到结果不落地不回填 |
| 0.46.1 | **P0**：宿主 0.2.3 服务隔离 → `connection.admit` 内部读 `connection.authentication` 按调用方 fiber 校验 inject，插件 `inject=[]` → 抛错；旧适配把异常当 `{rejection:401}` → **全站 401**（GET 也挂） | admit 抛异常时记一次 warn 并降级到静态围栏（回环 + same-origin + webAuthGate）；真拒绝 `{rejection}` 仍按宿主判定；非回环仍 403 |

真机验证（0.46.1，宿主 0.2.3-alpha.3，`/tmp/mops-p0fix/REPORT.md`，9 项 PASS）：
降级告警只出现一次；`GET /messages` 200（修复前 401）；`POST /revert` 200 真实落盘 seq 13；
`POST /restore` 200 重放 3 条（seq 16..23）；写后 `GET /messages` **3.6ms** 且字段正确
（`markerCount/shadowedCount/turnEndSeq` 含合成 turn）；未知会话 404 语义不变。

已知限制：0.2.3 + `inject=[]` 时 trustedHosts 判定不可用（`--trusted-host` 站点仍只认回环）；
彻底修法需宿主提供 fiber 级 inject 或独立来源判定 API，见报告。

### 11.21 大日志真机验证（D6 增量派生，两轮实测）

| 环境 | 会话规模 | 冷读 | 缓存命中 | 写后首读 | 零读盘证据 | 等价性 |
| --- | --- | --- | --- | --- | --- | --- |
| 0.44.0 冻结树 + inject 增补副本（子代理） | 20161 事件 / 632 帧 / 28.19MB | 0.66–0.80s | 69–89ms（首轮 122.8ms） | 117ms（revert 后）/ 69ms（restore 后） | 写后 `chmod 000` → 200（47ms） | 重启全量重建逐行相等 |
| 0.46.1 HEAD（本机复验） | 同上（revert+restore 后 7572 行） | 598ms | 41/35ms | **39ms** | 写后 `chmod 000` → 200 / 44.6ms / 3.64MB | 重启全量重建 `JSON.stringify` 严格相等 |

结论：写后首读约为冷读的 1/15，且证明**零读盘**（只 stat）；增量派生与全量重建**完全等价**。
偏差：本机 tmpfs 偏快（28MB 冷读 0.6s vs 审计 137MB 19.5s 属正常缩放）；
重复 GET 有 ~+10MB RSS 抬升，未证明泄漏（建议 `--expose-gc` 采样）。
