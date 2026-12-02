# 2026-12-02 · round12 · 服务端错误面与数据一致性 bug 猎场

**范围**：worktree `/home/dsh/worktrees/mops-r12`，分支 `round12`，HEAD `f2b7514`（0.60.0）。
**宿主**：`/opt/dsh-0233`（DSH 0.2.3-alpha.3），Node v24.22.2。
**基线**：`npm test` 1141 tests / 1137 pass / 4 skip / 0 fail。
**本轮改动**：`src/session-trash.js`（2 个修复）+ `test/round12-server-bughunt.test.js`（16 条回归锁）。
**结论**：找到并修复 **2 个用户数据/语义缺陷**（回收站恢复假成功、删除确认标题两套口径）；
七条面逐条实测，其中 5 条无缺陷（含 `since` 全边界、写幂等、尾窗零写、并发与密度闸、
工具/HTTP 一致）；`live` vs `disk` 逐字段一致（单测，用宿主真实 fold 的 surface 节点）。

---

## 1. 逐条实测

### 1.1 `since` 增量协议边界（无 bug）

夹具：3 轮 v4 会话（18 事件，消息 6 行），`GET /messages?view=compact`。

| `since` | 实际返回 |
| --- | --- |
| 缺省 | `200 full:true cursor:17`，6 行 |
| `0` / `1` / `cursor-1`（不可验证的游标） | `200 full:true cursor:17`，6 行（安全方向） |
| `17`（= 水位，已登记） | `200`，`full` 缺省，`messages:[]`，`cursor:17`，`total:6` |
| `18` / `999999` / `9007199254740991`（> 水位） | `200 full:true cursor:17`（绝不发空增量） |
| `-1` / `1.5` / `1e3` / `9007199254740992` / 空串 | `400 {"ok":false,"error":"invalid since"}` |

真机（隔离宿主 3100，见 §4）：首拉 `cursor=19` → revert 后 `cursor=22`，带**旧游标** `since=19`
再请求 → `200 full:true` 且 `messages` 里有 `shadowed:true` 行（非追加变更必须整表替换）。
会话不存在 → `404 session log not found`（不是 400/500）。

**前缀摘要碰撞**：`since` 的校验摘要（32 位 FNV）只由**服务端自己登记**的
`(logPath, since) → digest` 参与比较，客户端无法注入摘要；命中的前提是「同一 since 的
前缀行身份/可见性状态逐位不变」。唯一理论缺口是「日志被改写成同样 seq/id/time + 同样
header 但改了正文」——宿主持久化是 append-only，正常路径构造不出；手工篡改日志属于
已知限制（见 §6），本轮不扩大机制。

**客户端合并逻辑**：服务端对回滚/恢复/重写/截断一律 `full:true`，且 `total` 仍是全量行数；
客户端 `full:true` 分支整表替换（`client-panel-since` 既有测试锁住）。未发现「拿着 cursor
拿到错误行集」的构造。

### 1.2 写操作幂等与重放（无 bug；语义取舍已记录）

| 构造 | 实际 | 日志 |
| --- | --- | --- |
| 同一 revert 连发两次（磁盘路径） | `200` → `409 surface replace: start seq 2 not found in surface` | sha256 第二次不变，marker 恒 1 条 |
| 同一 delete 连发两次 | `200` → `409 seq 2 not visible on current surface` | 1 条 marker |
| 并发 5 个相同 revert | 恰好 1×200 + 4×409 | 1 条 marker |
| restore 已恢复完的 marker | `409 restore: this marker has already been restored`，零事件写入 | — |
| restore 非 marker seq | `409 ... is not a revert/delete marker event` | — |
| revert → restore → 再 revert 原区间 | `409 not found in surface`（原 seq 已被 replace 遮蔽） | 每步通过宿主四校验器 |
| 恢复后 revert **重放副本**（新 surface 节点） | `200`，宿主校验通过 | — |

`discard` 在「已完整恢复」的 marker 上仍返回 `200` 并写一条停用 notice（不是数据不一致，
只是多 5 条事件；dock 已按 `restoreComplete` 隐藏该 marker）。**未改**：语义取舍，见 §6。

### 1.3 回收站一致性（**发现并修复 1 个 bug**）

删除会话后手工改动回收站载荷，旧实现行为（复现）：

| 构造 | 旧行为（0.60.0） | 新行为（本轮） |
| --- | --- | --- |
| 载荷 `data/` 目录被整份移走 | `404 trash payload missing`（无出口；条目仍在） | `409 trash entry is corrupt (its payload directory is missing); ... restore the log back ... or purge the entry by id` |
| 载荷目录在、文件被清空 | **`200 ok`** → 把空目录搬回 `sessions/`、删掉清单 → 会话永久变成无日志空壳（`/messages` 404，无法重试） | `409 (its payload has no session log file)`，条目与目录均不动 |
| 载荷日志换成另一条会话（header 可读） | `200` → 把别的会话搬到本会话目录名下 | `409 (its session log belongs to a different session)` |
| 载荷日志损坏（字节还在） | `200` | `200`（有意保留：坏会话删掉后要能找回文件；读侧另有 409 + 修复指引） |
| 完好载荷 | `200` | `200`，字节逐字节一致 |

`/session/trash` 在「索引有、磁盘载荷不一致」时仍把条目列为 `state:"trashed"`
（没有 `payloadMissing` 标记）——恢复现在给 409 + 出口，列表只保证条目可见（客户端未改，见 §6）。

### 1.4 尾窗 + 写（无 bug）

配置 `maxLogBytes: 1048576`（1MB），1.11MB 真实日志（隔离宿主实测）：

- `GET /messages` → `200 partial:true partialReason:"log-too-large" cursor:null`；
- `POST revert` → `413`（标准大小闸文案）；
- 写前后 sha256 **逐字节相同**（`926d3264…`），帧数不变；`/search` 仍可用（200，不回 413）。
- 单测另断言 `delete`/`restore` 同样 413 且 sha256/帧数不变。
- 「另一个请求正在读时把部分结果写进派生缓存」：`adoptIncrementalCache` 的增量接管入口
  由 `derived-incremental.buildState` 对 `derived.shadowed / turnEndSeq / 行数 / marker 进度`
  与 `ctx.events` 逐项校验（不一致 → `NotIncrementalError` → 放弃增量、下次全量），
  构造的「并发读使缓存条目带新内容但旧 stat」场景被该校验挡住；见 §6 的残余 TOCTOU 说明。

### 1.5 并发同会话 + seq 密度闸（无 bug，**未出现假阳性**）

- 5 个不同 seq 的 revert 并发（磁盘路径）：单测与真机都观察到**串行成功**
  （真机一轮 5/5 `200`，另一轮 `200/200/409/200/200`），每步后的日志都通过宿主
  四层校验器（`assertV4RowAdmission → restoreReleasedV4Artifact → adoptSessionEvent →
  foldSurface/Session`），`checkEventSeqDensity` 全 ok。
- 5 个相同 seq：恰好 1 个 200、4 个 409，marker 1 条。
- **密度闸假阳性反证**：并发写完成后追加一次正常 revert 仍 `200`（没有被误判成
  「日志已损坏」）；真机写后 `events=63 dense=true markers=5` 且宿主可加载。
  结论：0.60.0 的闸只在磁盘写前读入的 events 上判 0..n-1 稠密，与宿主 v4
  「event seq 必须等于下标」一致，正常并发被进程内会话锁 + 日志锁串行化，不产生缺口。

### 1.6 live vs disk 双路径一致性（无 bug）

同一事件集（含 1 个 revert marker），disk 派生 vs 用宿主 `foldSurface` 得到真实
`surface.nodes` 的 live 派生，逐字段比较（`seq/visible/marker/shadowed/role/type/turn/step/
committed/restoreComplete/superseded/range/pendingTurns/turnStartSeq/id/time/replayed...`）
**完全一致**（含 `cursor`、`total`、计数字段）；compact 视图与
`since=<cursor>` 增量结果也逐行一致。差异只有 `derivedFrom`（"disk" vs "live"），属来源标签。

真机限制：隔离宿主没有把种子会话加载进内存，真机项只覆盖磁盘路径；live 面用
「宿主真实 fold 节点 + 假 session」在单测中覆盖（§6）。

### 1.7 工具面 vs HTTP 面（无 bug）

同一失败在两边同码同文案（工具面加前缀 `action failed (status):`）：

| 构造 | HTTP | 工具面 |
| --- | --- | --- |
| 损坏日志 list/revert | `409 session log is corrupt or unreadable; open it once…` | 同码同文案，日志零字节写入 |
| 运行中会话 revert | `409 session is running; stop it first` | 同 |
| 尾窗过大 delete | `413 session log too large…` | 同 |
| 非法 seq | `400 invalid seq` | 同 |

未观察到「一边 409 一边 500」。

---

## 2. 修了什么（`src/session-trash.js`，+130/−3）

1. **回收站恢复载荷校验**（`assertRestorablePayload` + `corruptPayloadError`）：
   搬动前要求「载荷目录里有会话日志文件」，header 可读时其 id 必须与清单 sessionId 同会话；
   失败 → `409` + 「条目保留、可手工补回、或 purge by id」；`payload missing / 非目录`
   从 `404/500` 统一为这条 409。header 读不出来时**不拒绝**（坏日志字节仍可搬回）。
2. **删除确认标题与 `/messages` 同源**（`eventTitleOf`）：
   删除标题链改为 `投影行 → header → session/title 事件（最后一条非空） → 首条用户消息`，
   与 `/messages` 的 `resolveSessionTitle` 完全一致；≤16MB 读全量取最后标题，更大日志读
   前缀 64 帧（避免为取标题读 131MB）。回收站条目标题也随之变成宿主同源的标题。

**未改**：`src/xproc-lock.js` / `src/write-lock.js`（另一代理正在改，本轮按要求避开；
工作树里同时存在其未提交改动，与本报告的两个修复不冲突）。`package.json` 版本未动（禁止改），
本报告对应 0.60.0 + round12 未提交改动。

---

## 3. 新增测试（`test/round12-server-bughunt.test.js`，16 条）

| 组 | 条数 | 锁住的行为 |
| --- | --- | --- |
| 回收站 | 5 | 载荷缺失/清空/换会话 → 409 可操作、条目保留、无空壳目录；坏日志仍可恢复；完好载荷字节一致 |
| 标题链 | 4 | 事件标题可删除（旧 400）、header 优先、首条用户兜底、错误标题仍 400 |
| since | 1 | 边界表 + 只追加非消息事件的水位语义 |
| 尾窗写 | 1 | revert/delete/restore 413 + sha256/帧数不变 |
| 并发 | 2 | 5 不同 seq 全串行成功、5 相同 seq 一成一败；宿主四层校验 + 密度闸无假阳性 |
| live/disk | 2 | 逐字段一致（含 cursor/compact/since）；revert→restore→re-revert 每步宿主校验 |
| 工具/HTTP | 1 | 损坏日志/运行中/413/400 同码同文案 |

宿主校验器缺失时相关用例 skip（沿用 `test/_host.js` 探测，不硬红）。

---

## 4. 真机验证（隔离宿主，30/30 PASS）

环境：`DSH_HOME=/home/dsh/tmp/r12-server/home`（新 home，`dsh plugin --profile web add
/home/dsh/worktrees/mops-r12` → link:0.60.0），端口 **3100**（3098 被另一代理占用；避开
3080/3085/3091/3092/3093/3096/3097），`cordis.patch.yml` 配 `maxLogBytes:1048576`。
启动 `dsh web: http://127.0.0.1:3100/?token=…`，`curl -c` 换 BrowserAuth cookie；
种子会话用真实 v4 zstd 日志（含 `session/title` 事件 `{title, messageSeqs, source}`）。

逐项 PASS（证据文件 `/home/dsh/tmp/r12-server/real-verify.out`）：

| # | 项 | 实测 |
| --- | --- | --- |
| 0 | 鉴权 / 未知会话 | cookie 200；`GET /messages` 未知 sid → `404` |
| 1 | 标题链修复 | confirmTitle=`宿主事件标题`；用它 POST delete → `200`（旧实现 400）；回收站条目标题同名；目录已移走 |
| 2 | 载荷清空 | restore → `409` + `no session log file` + `purge the entry by id`；无路径/文件名/堆栈；条目不删、无空壳目录、列表仍可见 |
| 3 | 载荷缺失 | restore → `409 payload directory is missing` |
| 4 | since | 首拉 `full:true cursor=19`；`since=19` 0 行；`since=-1/1.5/2^53` → 400；`since=24`（越过）`full:true`；真机 revert `200 eventSeq=22` 后 cursor 前进；旧游标 → `full:true` + shadowed 行 |
| 5 | 尾窗 | 1.11MB 日志 `partial:true cursor:null`；revert `413`；写前后 sha256 均为 `926d3264…`；search 200 |
| 6 | 并发 | 5 个不同 seq revert：`[200,200,200,200,200]`（另一轮含 409）；`validate-log` 输出 `OK ... events=63 nodes=5 dense=true markers=5` |

结束：`kill` 宿主，确认 `3100` 释放、进程退出（`ss`/`ps` 复核）。

---

## 5. 改坏验证（4/4：红 → 还原 sha256 一致 → 复绿）

脚本 `/home/dsh/tmp/r12-server/mutation.py`（只动 `src/session-trash.js` / `src/incremental.js`）。

| 变异 | 红的用例 | 还原 sha256 | 复绿 |
| --- | --- | --- | --- |
| M1 去掉「载荷必须有会话日志」校验 | 回收站：载荷目录被清空（旧 200 假成功） | 一致 | ✔ |
| M2 载荷缺失退回旧 `404 trash payload missing` | 回收站：载荷目录被移走 | 一致 | ✔ |
| M3 删除标题链去掉 `session/title` 事件 | 标题链：标题只存在于 session/title | 一致 | ✔ |
| M4 `since` 去掉十进制整数校验（负数不再 400） | since 边界 | 一致 | ✔ |

---

## 6. 已知限制 / 取舍（未修）

1. **`removedSeqs` 依旧未实现**：增量协议用「前缀摘要 + `full:true`」替代；非追加变更
   （回滚/恢复/宿主重写/截断）一律整表替换。客户端没有「按 seq 删除行」的入口，因此不会
   出现「服务端删行、客户端保留」的双向漂移——本轮继续成立。
2. **`since` 仍不暴露给 agent 工具**：`message_ops` 参数表没有 `since/cursor`，工具 list 永远
   全量（测试断言模型可见文本不含 cursor）。本轮维持。
3. **前缀摘要不含正文**：摘要覆盖 seq/time/id/visible/shadowed/marker/range/committed/
   superseded/replay 进度，不覆盖 snippet/fullText。正常 append-only 日志改写必改
   seq/id/time/header；**手工篡改日志**（保留上述身份字段只改正文）可让带旧游标的客户端
   短暂拿到旧正文，直到某次 `full:true`。属蓄意篡改，本轮不扩大机制。
4. **`adoptIncrementalCache` 的异步 stat 残余窗口**：写后派生增量接管用
   `fs.promises.stat` 回填缓存身份；若另有**外部写者**恰好在本插件 append 与该 stat 之间
   追加字节，缓存可能被贴上「更新的文件身份 + 稍旧的派生」。进程内并发写已被
   `withWriteLock` 串行且 `buildState` 一致性校验挡住；跨进程宿主写同一 lazy-view 会话属
   0.60.0 锁文件之外的场景，本轮只记录、不修。
5. **`discard` 在已完整恢复的 marker 上仍 200**：会多写一条停用 notice（无数据不一致，
   dock 已隐藏）。若要改成语义 409，需要客户端相应处理，属于产品取舍。
6. **回收站列表不标记「载荷缺失」**：`/session/trash` 仍把条目列为 `trashed`，只有 restore
   会 409。给列表加 `payloadMissing` 并让客户端置灰「恢复」是更好的 UI，但本轮禁止改
   `src/client/**`，故只保证服务端出口可操作。
7. **live vs disk 真机未覆盖**：隔离宿主不加载种子会话，真机只走磁盘路径；live 面用宿主
   真实 `foldSurface.nodes` 的单测对拍（§1.6）。旧宿主 0.2.2 的 live 行为沿用其既有测试。
8. **工作树并发**：`src/xproc-lock.js`、`src/write-lock.js`、`src/errors.js`、`src/index.js`
   存在另一代理（跨进程锁对抗审计）的未提交改动；本轮未触碰这些文件，也未把其改动回滚。
9. **版本表**：`package.json` 禁止修改，未升版；报告编号沿用 round12 / 0.60.0。
10. **观察到的文案混排**：`planRevert` 对「目标是受保护 system 头」的 409 里夹中文括注
    （既有实现），不在本轮范围，未改。
