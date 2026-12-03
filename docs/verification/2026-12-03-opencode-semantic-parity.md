# opencode 语义对齐审计（0.66.x）

> 目的：不是「看起来像」，而是逐条对比 opencode 的**语义**，用可复跑的证据判定
> 我们做到哪一步、哪里有不可消除的差异、哪些是待补的缺口。
> opencode 侧依据：`packages/opencode/src/session/revert.ts` 与
> `packages/opencode/src/session/prompt.ts`（sst/opencode，commit `c7b35342`）；
> 官方文档 <https://opencode.ai/docs/snapshots/>。
> DSH 侧：本仓库 0.66.0 + 本轮补丁；真机证据来自隔离宿主（端口 3104，真实盘真实 HTTP）。

## 1 · 语义对照表

| # | opencode 行为 | 证据（源码） | 我们 | 判定 |
| --- | --- | --- | --- | --- |
| 1 | `revert()` **不删消息**，只写 `session.revert = {messageID, partID, snapshot, diff}` | `revert.ts` `Session.setRevert` | `POST /stage` 只写 `<DSH_HOME>/message-ops/stage/<id>.json`；日志**字节不变** | ✅ 对齐 |
| 2 | 标记存在时 UI 截断（消息仍在库里） | 同上（渲染层过滤） | `/messages` 叠加 `staged`；真机：目标及以后 394 行标 `staged`、`full:true` | ✅ 对齐 |
| 3 | `unrevert()` 清标记 = `/redo`，**免费**（因为没删） | `revert.ts` `unrevert()` | `POST /stage/cancel` 删文件；真机：日志 sha256 与 stage 前一致 | ✅ 对齐 |
| 4 | 提交发生在 `prompt()` **首行** `await SessionRevert.cleanup(session)` | `prompt.ts` | `ctx.on('agent/pre-step')`：有 stage 先提交再 `next()`；失败返回 `{kind:'reject'}` | ✅ 对齐（单测锁顺序；真机未跑真实模型回合） |
| 5 | 提交 = 逐 id `DELETE` 消息/part 行 | `revert.ts` `cleanup()` | 提交写 replace marker（append-only 无法删行）；真机：marker `eventSeq=1403`、394 行转 `shadowed` | ⚠️ **机制差异**（见 §2.1） |
| 6 | 同一会话只有一个 revert 状态 | `session.revert` 单字段 | 同会话只有一个 stage 文件（后者覆盖）；真机：`revert@11` → `delete@11` 覆盖 | ✅ 对齐 |
| 7 | 会话忙时拒绝回滚 | `assertNotBusy`（`BusyError`） | `POST /stage` 检查 `isRunning` → 409 `session is running; stop it before staging a rollback`；客户端同样禁用 | ✅ 对齐（本轮新增） |
| 8 | 回滚后原文回到 composer | `/undo` 行为（文档 + TUI） | stage 那一刻即 `refillComposer`（本轮从「提交时」前移）；`/undo` 同样 | ✅ 对齐（本轮修正） |
| 9 | `/redo` 取消尚未提交的回滚 | `unrevert()` | `/redo` 仍是「恢复已提交的 marker」；**stage 存在时应优先取消**（缺口 G1） | ⚠️ 部分 |
| 10 | 回滚精确到 `partID`（消息的一部分） | `RevertInput.partID` | 只到消息级（seq） | ❌ 不可对齐（见 §2.2） |
| 11 | 回滚同时还原**文件**（git 快照） | `Snapshot.track/revert` | 无文件快照能力 | ❌ 不在本插件范围（见 §2.3） |
| 12 | 提交后消息从「对话视图」消失，持久历史保留 | 官方文档明写 | marker 遮蔽 + 原文留在日志、可恢复（重放副本） | ✅ 语义一致（实现不同） |
| 13 | 多次 `/undo` 逐条回退 | 每次 revert 覆盖标记 | `/undo` 选「最后一条可见真实用户消息」，可连按；已提交后重复 /undo 继续回退 | ✅ 对齐 |
| 14 | 非法输入按 schema 拒绝 | zod `RevertInput` | `/stage` 非法 kind/seq → 400；真机验证 | ✅ 对齐 |
| 15 | 老接口仍在（脚本可编程调用） | server route `session.revert` | `/revert` `/delete` `/restore` 保留；真机 409/200 语义不变 | ✅ 对齐 |

**真机自动校验（9/9 PASS）**：脚本对隔离宿主跑 ①–⑨（stage 不改日志字节、UI 截断、
撤销免费、提交才落盘、单 stage 覆盖、无 stage 不重复提交、running 判据、非法参数 400、
直接写接口保留）。另外两项手工验证：

- **跨重启持久**：stage 后杀掉宿主重启 → `GET /stage/state` 仍返回同一个 stage
  （`createdAt` 一致）→ 启动清扫随后在 4s 内自动提交，stage 清空、行转 `shadowed`、
  日志仍「seq 密集递增」（1411 事件健康）。
- **stage 文件权限**：`-rw------- (0600)`，233 bytes。

## 2 · 三处**不可消除**的差异（如实说明）

### 2.1 提交是「写 marker」，不是「删行」

opencode 的消息在 SQLite 里按 id 随机访问，`cleanup()` 直接 `DELETE`，之后这些消息
**真的不在了**（只有 `snapshot` 能还原文件，消息本身靠 `/redo` 快照也不回来）。
DSH 的会话日志是 append-only 的事件流 + 派生 surface：模型可见性由 `surfaceOp: replace`
决定，**没有「取消遮蔽」原语**。所以我们提交只能写一条遮蔽区间，原文仍在日志。

影响：
- 相同点：模型与 UI 都不再看到这些消息；用户可继续对话；`/messages` 语义一致。
- 不同点：日志体积继续增长；"恢复"只能靠**重放副本**（`replayedFrom` 标记），
  副本不是原文本身；opencode 里"提交后再也回不去"，我们这里仍可恢复（更宽容）。

### 2.2 不能回滚到「消息的一部分」（partID）

DSH 的 replace 粒度是 surface **节点**（一条消息一个节点），part 级没有对应语义；
强行拆会破坏宿主 `assertSystemHeadRewrite` 等约束。判定：**不做**，并在 UI 只提供消息级入口。

### 2.3 没有文件快照 / 工作树还原

opencode 的快照依赖 git worktree（`Snapshot.track()`），DSH 无此机制。插件若自己实现
git 快照，等于在用户工作区里另起一套状态，风险远大于收益。判定：**不做**，
文档明确「回撤只影响会话内容，不影响已改的文件」。

## 3 · 本轮修正的三个语义偏差

| 偏差 | 修正 |
| --- | --- |
| stage 未校验 running | `POST /stage` 增加 `isRunning` → 409（对齐 `assertNotBusy`） |
| 回填发生在提交时 | 前移到 stage 那一刻（对齐 opencode 的 `/undo` 立即回填） |
| `/undo` 仍走同步直写 | `/undo` 改走 `postStageOrDirect`（stage 优先，旧服务端自动退回直写）；文案改为「已回撤 · 尚未写入日志」 |

## 4 · 待补缺口（进 0.67.0）

| 编号 | 缺口 | 计划 |
| --- | --- | --- |
| G1 | stage 存在时 `/redo` 应**取消 stage**（现在只找已提交的 marker） | `/redo` 先查 stage → `cancel`；无 stage 再走 restore |
| G2 | 面板「待提交」横幅没有倒计时（用户不知道 10s 后会自动提交） | 横幅显示 `N 秒后自动提交`，可点「暂停自动提交」 |
| G3 | 多标签页同时操作 stage 时后者覆盖没有提示 | `/messages` 的 `stage.createdAt` 与本地持有值不一致 → 提示「另一个标签页刚更新了待提交动作」 |
| G4 | `view=rows` 载荷瘦身未做（注入器仍拉 `fullText`） | 0.67 计划 §D5 |
| G5 | 增量日志索引（免全量解压）未做 → 提交仍是 215ms（6k 行）/ 2.3s（30MB） | 0.67 计划 §D2 |

## 5 · 复跑方式

```sh
# 起隔离宿主（3104）并 link 本仓库插件，然后：
node /home/dsh/tmp/r18/semantics.mjs     # 9 条语义自动校验（真机 HTTP）
node scripts/repair-log.mjs --scan <DSH_HOME>/sessions   # 写后日志健康
```

单测侧对应锁：`test/stage-endpoints.test.js`（stage/commit/cancel/pre-step/定时）、
`test/client-stage.test.js`（面板 stage 交互）、`test/seq-writer-conflict.test.js`（写前冲突）、
`test/undo-*`（/undo 目标与会话守卫）、`test/client-render-slots.test.js`（/undo 端到端）。
