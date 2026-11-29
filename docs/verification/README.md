# 真机验证记录

本目录保存**可复核的真机验证报告**：环境、被测版本、逐项判定与证据路径。
不是设计文档（设计见 [`../revert-restore-audit.md`](../revert-restore-audit.md)），
也不是变更日志（变更见 [`../../README.md`](../../README.md) 的版本表）。

## 验证环境基线

| 项 | 值 |
| --- | --- |
| 宿主 | `/opt/dsh-0233`（DSH **0.2.3-alpha.3**，web profile） |
| 安装 | `DSH_HOME=<隔离 home> dsh plugin --profile web add /home/dsh/src/dsh-message-ops` |
| 服务 | `DSH_HOME=<home> nohup dsh --profile web --no-open --port <309x> > server.log 2>&1 &` |
| 鉴权 | 启动日志里的 `http://127.0.0.1:<port>/?token=…` → `curl -c jar.txt` 换 cookie |
| 浏览器 | headless Chrome CDP **9346**（仅 UI/console 项需要） |
| 隔离 | 每次验证独立 `DSH_HOME` + 独立端口；结束按 pid 精确 kill 并确认端口释放 |

约定：报告只写**可复核**的结论与数字；判定用 PASS/FAIL；证据文件放在报告里的路径下
（`/tmp` 会被外部清理，因此结论与关键数字必须落到本目录）。

## 报告索引

| 日期 | 版本 | 主题 | 报告 |
| --- | --- | --- | --- |
| 2026-11-27 | 0.39.7 | 回撤/恢复/丢弃全流程 11 项 + 面板计数 | [2026-11-27-0.39.7-revert-restore.md](2026-11-27-0.39.7-revert-restore.md) |
| 2026-11-29 | 0.40.4 | 并发写锁、部分失败可重试、回收站、frames/partial、console 0 | [2026-11-29-0.40.4-concurrency-trash.md](2026-11-29-0.40.4-concurrency-trash.md) |
| 2026-11-29 | 0.46.1 | **P0**：0.2.3 服务隔离致 admit 抛错 → 全站 401；修复后 9 项 PASS | [2026-11-29-0.46.1-p0-service-isolation.md](2026-11-29-0.46.1-p0-service-isolation.md) |
| 2026-11-29 | 0.46.1 | 大日志增量派生（D6）：写后首读 1/15、`chmod 000` 零读盘、全量重建严格相等 | [2026-11-29-0.46.1-biglog-incremental.md](2026-11-29-0.46.1-biglog-incremental.md) |

## 通用复核手法（可复制）

- **零读盘**：写操作成功后把会话日志 `chmod 000`，再 GET `/messages`：仍 200 且内容为写后
  状态 → 只 stat 未读盘（读会抛 EACCES → 500）。
- **等价性**：重启服务（进程内派生缓存清空）后冷读一次，与写后缓存响应逐行逐字段比较；
  行级字段取 `seq/visible/marker/shadowed/role/type/turn/step/committed/restoreComplete/superseded`。
- **宿主契约**：用宿主四校验器（`assertV4RowAdmission` → `restoreReleasedV4Artifact` →
  `adoptSessionEvent` → `foldSurface`）验证写入后的日志：dense、turn/step 全闭合。
- **并发**：同一目标并行发两次写请求，期望恰好 `1×200 + 1×409`，且文件事件数只增一份。
