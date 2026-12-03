# 完整计划（0.66.1 → 0.68）：opencode 语义收口 + 删除 UX + 剩余遗留

> 本文是**唯一执行清单**：合并此前三份文档（`2026-12-02-opencode-parity-and-delete-ux.md`
> 的 D1–D8、审计附录 A，以及 `2026-12-03-opencode-semantic-parity.md` 的对照与缺口）。
> 每项都写明「改哪里、怎么算完成、怎么证明」。已完成项标注 ✅ 并给出证据位置。

## 0 · 状态基线

| 版本 | 状态 | 内容 |
| --- | --- | --- |
| 0.65.0 | 已发布 | 精确遮蔽集、免重拉、seq 撞号「第一半」、离线修复工具 |
| 0.66.0 | 已发布 | 服务端 stage（opencode 级回撤）、seq 撞号三道防线、`agent/pre-step` 闸 |
| 0.66.1 | 已发布 | running 闸、回填前移、`/undo` 走 stage、opencode 语义审计 |
| 0.66.2 | 已发布 | marker 带 `sections:[]`（系统提示零改动）、stage 不再打断增量缓存 |
| 0.66.3（本轮） | 工作树 | 规范审计整改：服务端不再打行级 `staged`、撤销精确还原、stage 计数本地推导、tmp 撞名/清理、提交单飞、pre-step 磁盘路径 reject、测试去假绿 |
| 0.67.0 | 待做 | 删除 UX（官方 danger seam + 勾选确认）、批量删除 + 子代理级联、一键清空回收站、`/redo` 取消 stage、`view=rows`、增量日志索引、`opId` 幂等表 |
| 0.68.0 | 待做 | 批量还原、持久 seq 索引、R9 遮蔽口径、可观测性 |

测试基线：**1267 tests / 1263 pass / 4 skip / 0 fail**；三闸 PASS；client 构建字节可复现。
产物已装进 profile **0.66.0**（用户需重启 `dsh web` 生效）。

## 1 · opencode 语义：已达成的部分（✅）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| stage 只标记不删消息 | ✅ | `test/stage-endpoints.test.js`「日志字节零变化」；真机 ① |
| UI 按 stage 截断 | ✅ | 同上「/messages 叠加 staged」；真机 ② |
| 撤销免费（= `/redo`） | ✅ | 同上「cancel」；真机 ③ 日志 sha 不变 |
| 提交时机 = 发消息前 | ✅ | `agent/pre-step` 顺序断言；真机 ④（commit 落 marker） |
| 同会话单 stage | ✅ | 真机 ⑤ 覆盖语义 |
| 忙时拒绝 | ✅ | 本轮加 `isRunning` → 409；单测 + 真机 ⑦ 判据 |
| 回填在回滚那一刻 | ✅ | 本轮前移；`composer-refill` 用例 |
| `/undo` 与按钮同语义 | ✅ | 本轮 `postStageOrDirect`；`client-render-slots` 三个端到端用例 |
| 老接口保留 | ✅ | 真机 ⑨ |
| 跨重启持久 | ✅ | 真机：重启后同一 `createdAt`；启动清扫 4s 内自动提交，日志健康 |

**不可对齐的差异**（文档已写明，不再尝试）：提交是写遮蔽 marker 而非删行（append-only
无「取消遮蔽」原语）；无 part 级回滚；无 git 文件快照。

## 2 · 0.67.0 施工清单

### 2.1 回撤收口（G1–G4）

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| A1 | `/redo` 优先取消 stage | `src/client/85-sidebar.js` | 有 stage → `POST /stage/cancel`（免费还原）；无 stage → 现有 restore；用例：stage→/redo→行恢复可见 |
| A2 | 横幅倒计时 + 暂停自动提交 | `src/client/30-panel.js`、i18n | 显示「N 秒后自动提交」；点暂停 → `POST /stage` 更新 `ttlMs=0`（服务端不排定时器）；用例：50 次 tick 不误提交 |
| A3 | 多标签 stage 覆盖提示 | `src/client/30-panel.js` | `stage.createdAt` 变化且本地持有旧值 → 横幅加一句「另一处已更新」；用例红→绿 |
| A4 | `view=rows` 载荷瘦身 | `src/index.js`（opsList 视图）、`src/client/70-revert.js`、`src/client/80-inject.js` | 注入器/贴条改 `view=rows`；6001 行响应 ≤1.5MB（现在 6.95MB full）；用例：`test/client-view-rows.test.js` |
| A5 | 增量日志索引（提交提速） | 新 `src/log-index-cache.js` | 6k 行提交 ≤120ms、12k ≤200ms、30MB 第二次 ≤400ms；与全量逐字段对拍；三重校验（size+mtime+前缀指纹），任何不一致回落全量 |

### 2.2 删除 UX（用户明确要求）

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| B1 | 菜单换宿主官方 danger seam | `src/client/90-apply.js` | `ctx.inject(['contextMenus'])` + `register({target:'session',danger:true,separatorBefore:true,afterContent:true})`；有服务时不装 DOM 注入器；真机：红字（`--dsw-alias-state-error-primary`）、危险 hover、`role=separator`、行高 34 |
| B2 | 修 DOM 兜底（老宿主） | `src/client/80-inject.js` | 用 trigger 的 `aria-controls` 精确定位（不再取文档第一个菜单）；点后主动关菜单；判重按菜单 id |
| B3 | 勾选式确认（去掉抄标题） | `src/client/86-session-delete.js` | `RiskConfirmation` 优先（0.2.3）+ 自绘降级（0.2.2）；未勾选确认键 disabled；running/加载失败禁用 + 原因；服务端仍校验 `confirmTitle`（保留陈旧目标保护），400 文案改「会话标题已变化，请重新打开确认」 |
| B4 | live/deferred 文案 | 同上 + `src/index.js` `/session/info` 增 `live`、`alreadyInTrash` | 打开即说明「文件在宿主重启后清理」；用例：`live:true` → 文案含「重启后」 |
| B5 | 焦点与层级 | `86-session-delete.js` | Esc/取消焦点回会话行（行已卸载→侧栏）；遮罩 z ≤1200；背景 inert；用例：`document.activeElement` 断言 |
| B6 | 面板与侧栏共用确认组件 | `30-panel.js` + `86` | 抽 `DeleteConfirm` 状态机，两处复用；用例：两入口文案一致 |
| B7 | 标题缺失不再要抄 UUID | `src/session-trash.js` | 标题缺失 → 显示「ID 后 8 位」+ 勾选；用例 |

### 2.3 批量删除 + 子代理级联

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| C1 | 级联索引 | 新 `src/session-cascade.js` | `buildLineageIndex(sessions.list())` + BFS（防环、深度 ≤64）；只认 `origin==='subagent'`；一次请求只建一次 |
| C2 | 批量路由 | `src/index.js` | `POST /session/delete-batch {items[], cascade, opId}`；逐条串行复用 `deleteOneUnderLock`；上限 200、去重、空 items 400；返回 `{results[], summary}` |
| C3 | 部分成功 + 失败重试 | 同上 | 单条失败不影响其它；运行中跳过并上报；manifest 记 `cascadeOf` |
| C4 | 设置页「会话清理」UI | `src/client/89-settings-section.js` | 多选/全选/indeterminate/过滤（运行中、子代理、归档）；两步确认（影响面 + 勾选）；逐条状态与进度 `aria-live`；结束汇总 + 重试失败项 |
| C5 | fork 语义显式 | 确认层 + 结果 | 「N 个 fork 会话不受影响」；级联默认开、可取消 |

### 2.4 回收站一键清空（用户要求）

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| D1 | `POST /session/purge-all` | `src/index.js`、`src/session-trash.js` | `{confirm:true, force?}`；`confirm!==true` → 400；逐条部分成功；`trashed`/`pending-move`/孤儿/损坏 分类；live+force → 强删；运行中 → 记 failed 不中断；>500 条 413；空回收站 200 |
| D2 | 客户端入口 | `87-trash-shared.js`、`89-settings-section.js`、`30-panel.js` | 设置页 + 面板共用按钮；空态禁用；勾选确认；`清空中… x/N`；结果 `已清空 N / 延后 M / 失败 K（可重试）` |

### 2.5 opId 幂等（写操作可重试）

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| E1 | 进程内 opId 表 | `src/index.js` | LRU 512 / TTL 10min；同 opId 返回首次结果；revert/delete/restore/purge + batch 每条 |
| E2 | 客户端复用 opId | `src/client/60-session.js` | 超时重试带同一 opId；提示「可能仍在写入，重试不会重复」 |

### 2.6 剩余正确性

| # | 项 | 文件 | 完成判据 |
| --- | --- | --- | --- |
| F1 | R8 副本 id | `src/ops-core.js` `replayEventData` | 副本生成新 id（保留 `replayedFrom`）；`buildIndex` 不再让原文块被标成副本 seq |
| F2 | R9 遮蔽口径 | `src/session-file.js` `computeShadowed` | 改为「fold 遮蔽集 ∪ marker 区间」或输出 `shadowed` + `shadowedNumeric` 双字段；用例：tool 行不再被多罩 |
| F3 | 恢复进度过期（R2 另一半） | `src/index.js` restore 规划 | 锁内重读；`nextSeqFrom` 变化则重规划；用例：两次 restore 第二次 409 且零写入 |

## 3 · 每项的验收方式（统一）

1. **单测**：每个条目至少 1 条行为用例（真执行，不 mock 盘）；
2. **变异**：关键条目做「改坏必红」（如去掉 `danger`、确认键不看勾选、级联连 fork 一起删、
   缓存不校验 size、opId 不查表）；
3. **真机**：隔离端口（3103/3104/3105，绝不 3080）+ Chrome MCP 截图；API 级脚本断言；
4. **文档**：README 变更摘要 + 端点表（新路由必须进表）+ `docs/verification/<date>-<ver>-*.md`；
5. **发布**：`npm test` 全绿 → `build-client` 字节可复现 → 三闸 PASS → 中文多行提交 →
   push → tag → Release → `publish.yml` → registry 轮询 → profile `remove`+`add` → 提醒重启。

## 4 · 执行顺序

| 轮次 | 内容 | 产出 |
| --- | --- | --- |
| R1（本轮收尾） | A1 `/redo` 取消 stage、A2 倒计时、A3 多标签提示；0.66.1 发布 | 提交 + 版本 + 证据 |
| R2 | B1–B7 删除 UX（菜单 seam + 勾选确认 + 焦点/层级 + `/session/info` 扩展） | 0.67.0 第一批 |
| R3 | C1–C5 批量删除 + 级联；D1–D2 一键清空 | 0.67.0 第二批（发版） |
| R4 | A4 `view=rows`、A5 增量索引、E1–E2 幂等 + 超时自适应 | 0.67.1（性能） |
| R5 | F1–F3 剩余正确性；0.68 的可选项（批量还原、持久索引） | 0.68.0 |

## 5 · 风险与回滚（更新）

| 风险 | 缓解 |
| --- | --- |
| stage 覆盖别的标签页动作 | A3 提示 + 单 stage 语义（与 opencode 一致） |
| 自动提交延迟太长导致别的客户端看到旧历史 | 默认 10s；可配 0（关闭）；`agent/pre-step` 强制提交 |
| 级联误删 fork | 默认只带 subagent 后代；fork 在确认层与结果里点名 |
| 批量删除部分失败 | 逐条事务 + 回收站 7 天 + 失败项保留可重试 |
| 索引缓存读到陈旧 nodes | 三重校验，任何不一致直接全量 |
| 老宿主无 `contextMenus`/`RiskConfirmation` | DOM 兜底（已修正）+ 自绘勾选；feature-detect |
