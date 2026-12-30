# 真机验证记录

本目录保存**可复核的真机验证报告**：环境、被测版本、逐项判定与证据路径。
不是设计文档（设计见 [`../revert-restore-audit.md`](../revert-restore-audit.md)），
也不是变更日志（变更见 [`../../README.md`](../../README.md) 的版本表）。

## 验证环境基线

| 项 | 值 |
| --- | --- |
| 宿主 | `/opt/dsh-0300rc`（DSH **0.3.0-rc.3**）与 `/tmp/dsh-0400a1`（DSH **0.4.0-alpha.1**，只读安装） |
| 安装 | `DSH_HOME=<隔离 home> dsh plugin --profile web add /home/dsh/src/dsh-message-ops` |
| 服务 | `DSH_HOME=<home> nohup dsh --profile web --no-open --port <309x> > server.log 2>&1 &` |
| 鉴权 | 启动日志里的 `http://127.0.0.1:<port>/?token=…` → `curl -c jar.txt` 换 cookie |
| 浏览器 | headless Chrome CDP **9346**（仅 UI/console 项需要） |
| 隔离 | 每次验证独立 `DSH_HOME` + 独立端口；结束按 pid 精确 kill 并确认端口释放 |

> 注：CI 的 `test` job 不安装 DSH 宿主（只跑 Node 语法/构建同步/测试/闸/perf）；独立 `host-contract`
> job（0.80.4 起）分别安装 DSH 0.3.0-rc.3 与 0.4.0-alpha.1 的最小子包集合（`DSH_HOST`），运行
> 7 个核心宿主契约测试 + `host-gate-edit-marker`（两腿各 75/75，skip=0）与 0.4 兼容闸
> `package-compat-range`（4/4，skip=0），TAP 校验拒绝任何 skip。端点文档闸（0.80.5 起）同时
> 扫描 `/api/message-ops/*` 与合并的 `/session-manager/api` 方法白名单。本地 `/opt/dsh-0300rc` +
> `/tmp/dsh-0400a1` 的完整宿主验证结果仍记录在各报告中。

约定：报告只写**可复核**的结论与数字；判定用 PASS/FAIL；证据文件放在报告里的路径下
（`/tmp` 会被外部清理，因此结论与关键数字必须落到本目录）。

## 报告索引

| 日期 | 版本 | 主题 | 报告 |
| --- | --- | --- | --- |
| 2026-12-29 | 0.80.36 | 移除回收站读取失败胶囊/警告（静默重试）、面板重设计为居中悬浮卡片不全屏 | [2026-12-29-0.80.36-trash-chip-panel-redesign.md](2026-12-29-0.80.36-trash-chip-panel-redesign.md) |
| 2026-12-29 | 0.80.35 | 门禁性能阈值稳健化、Node22/24 全量 2110 pass 最终复核、0.80.32–35 整洁性汇总 | [2026-12-29-0.80.35-final-cleanliness-verification.md](2026-12-29-0.80.35-final-cleanliness-verification.md) |
| 2026-12-29 | 0.80.34 | 测试文件未使用 import/死声明清理（121 文件）、门禁 test/** unused-import 扩展（376 文件） | [2026-12-29-0.80.34-tests-clean-gate.md](2026-12-29-0.80.34-tests-clean-gate.md) |
| 2026-12-29 | 0.80.33 | engines.node ^22.15||>=23.8（zstd 版本证据）、门禁扩 scripts/bench+unused-declaration、客户端死 helper 清理 | [2026-12-29-0.80.33-engines-deadcode-gate.md](2026-12-29-0.80.33-engines-deadcode-gate.md) |
| 2026-12-29 | 0.80.32 | 静态代码质量门禁 verify:quality、http-body/private-dir 抽取、死代码/JSDoc/未使用 import/常量命名清理 | [2026-12-29-0.80.32-cleanliness-gate.md](2026-12-29-0.80.32-cleanliness-gate.md) |
| 2026-12-29 | 0.80.31 | 图标/UI 不变量静态锁、chevron aria-hidden、0.80.28–30 图标/UI/回收站/代码质量收尾汇总 | [2026-12-29-0.80.31-ui-invariants-final.md](2026-12-29-0.80.31-ui-invariants-final.md) |
| 2026-12-29 | 0.80.30 | 375 溢出复验、回收站胶囊/面板/Delete forever 真机、窄屏条目不挤压标题列 | [2026-12-29-0.80.30-trash-375-verify.md](2026-12-29-0.80.30-trash-375-verify.md) |
| 2026-12-29 | 0.80.29 | 375 列表行溢出（width:auto）、暗色 375 图标/贴条/编辑器/面板真机复核、label-secondary 与 color-mix fallback、debug 解析单点 | [2026-12-29-0.80.29-ui-375-contrast-debug.md](2026-12-29-0.80.29-ui-375-contrast-debug.md) |
| 2026-12-29 | 0.80.28 | 图标/UI 显示（搜索图标 currentColor、按钮配色、贴条 14px、共享 SVG、死图标/复制复用）、CLI 错误、未使用 import | [2026-12-29-0.80.28-icons-quality.md](2026-12-29-0.80.28-icons-quality.md) |
| 2026-12-29 | 0.80.27 | 审查修复：路径包含精确判断、目标非目录 409、runBatches 单在途覆盖 reload | [2026-12-29-0.80.27-review-fixes.md](2026-12-29-0.80.27-review-fixes.md) |
| 2026-12-29 | 0.80.26 | 回收站父级 symlink 越界写穿/递归删穿、snippet 代理对截断、manager 批量并发/abort | [2026-12-29-0.80.26-trash-symlink-snippets-bulk.md](2026-12-29-0.80.26-trash-symlink-snippets-bulk.md) |
| 2026-12-28 | 0.80.25 | 日志异步单 fd 读/尾窗 symlink 409、manager archive 写锁与 no-op 409、客户端 toggleAgentTool 并发/abort | [2026-12-28-0.80.25-read-safety-manager-locks-toggle.md](2026-12-28-0.80.25-read-safety-manager-locks-toggle.md) |
| 2026-12-28 | 0.80.24 | 磁盘故障注入（锁释放 EACCES、FIFO/symlink 安全读）、慢响应删除对话框代次、0.4 manager LH 100/100/75/100、暗色弹窗对比度 | [2026-12-28-0.80.24-fault-injection-mobile-lh.md](2026-12-28-0.80.24-fault-injection-mobile-lh.md) |
| 2026-12-28 | 0.80.23 | commitStage unreachable 代际保护、color-mix 纯色 fallback、Node22/24+高负载+pack/安装最终复核 | [2026-12-28-0.80.23-stage-unreachable-fallback-final.md](2026-12-28-0.80.23-stage-unreachable-fallback-final.md) |
| 2026-12-28 | 0.80.22 | xtab 广播/多 id/防抖/manager 刷新、stage 代际 upToSeq/opId、agent 工具畸形 args、boot-sweep 轮询、npm pack/安装冒烟 | [2026-12-28-0.80.22-xtab-stage-generation-tools.md](2026-12-28-0.80.22-xtab-stage-generation-tools.md) |
| 2026-12-28 | 0.80.21 | 客户端注入静态锁/undo 引用计数/HMR dispose 清理、尾窗前导损坏与增长 maxWindow、derived parity CPU 时间判据、Node22/24 复核 | [2026-12-28-0.80.21-inject-lifecycle-tail-fuzz.md](2026-12-28-0.80.21-inject-lifecycle-tail-fuzz.md) |
| 2026-12-28 | 0.80.20 | 0.4 manager 375px 真机、深色实底 danger 对比度、xproc .stale janitor、host-meta 源头脱敏、缺 storageDomain 降级、核心 fuzz 窗口真假值分歧 | [2026-12-28-0.80.20-dark-manager-stale-fuzz.md](2026-12-28-0.80.20-dark-manager-stale-fuzz.md) |
| 2026-12-28 | 0.80.19 | 会话级写代际、服务端核心 fuzz（增量被动 marker/非合成 restore/prefix 截断）、0.4 375px 贴条/编辑器 | [2026-12-28-0.80.19-sidgen-corefuzz.md](2026-12-28-0.80.19-sidgen-corefuzz.md) |
| 2026-12-28 | 0.80.18 | same-flight/回撤守卫、opId 迭代与深度、truncated fail-closed、0.3 剩余 LH 与 danger 对比度 | [2026-12-28-0.80.18-audit18-truncated-coalesce.md](2026-12-28-0.80.18-audit18-truncated-coalesce.md) |
| 2026-12-27 | 0.80.17 | 回撤贴条并发合并（修 stale 回归）、面板焦点归还触发入口、批量子代理孤儿、opId 指纹 SHA-256/__proto__、真机补验 | [2026-12-27-0.80.17-revert-dock-coalesce-focus.md](2026-12-27-0.80.17-revert-dock-coalesce-focus.md) |
| 2026-12-27 | 0.80.16 | 回收站胶囊错误态真机复验、stale 响应与 contenteditable 回焦、RevertDock 不抢焦点、测试 TMPDIR 迁移与守卫 | [2026-12-27-0.80.16-stale-tmpdir-focus.md](2026-12-27-0.80.16-stale-tmpdir-focus.md) |
| 2026-12-27 | 0.80.15 | Lighthouse 复测、回收站胶囊错误态与自动重试、批量 opId 归一/warnings 脱敏、xproc janitor、Node22/24 多轮 | [2026-12-27-0.80.15-a11y-retest-trash-error-server-tail.md](2026-12-27-0.80.15-a11y-retest-trash-error-server-tail.md) |
| 2026-12-27 | 0.80.14 | 0.4 Lighthouse/a11y 与 danger 对比度、批量端点/工具/xproc 审计、客户端代际封顶与 composer 回焦、CI 双 leg lockfile | [2026-12-27-0.80.14-a11y-batch-tools-ci-lock.md](2026-12-27-0.80.14-a11y-batch-tools-ci-lock.md) |
| 2026-12-27 | 0.80.13 | 客户端在途缓存/text 守卫、Trash chip 回焦刷新、0.4 批量/locale 真机、服务端 FIFO/symlink/0字节修复、测试稳健化 | [2026-12-27-0.80.13-tests-footprint-cache-guards.md](2026-12-27-0.80.13-tests-footprint-cache-guards.md) |
| 2026-12-27 | 0.80.12 | 自动提交失败计数代际去重（修 Node 22 CI D3 变体偶发失败） | [2026-12-27-0.80.12-auto-commit-generation.md](2026-12-27-0.80.12-auto-commit-generation.md) |
| 2026-12-27 | 0.80.11 | 0.3/0.4 真机收尾与 Trash chip、管理端 GET body/错误映射/xproc 清理、缓存预算审计、多轮测试与端点闸回归 | [2026-12-27-0.80.11-real-ui-closeout-edge.md](2026-12-27-0.80.11-real-ui-closeout-edge.md) |
| 2026-12-27 | 0.80.10 | 真机交互补完与弹窗焦点归还、quietArchive 侧栏 feed 澄清、xproc 文件加固/GET body、客户端缓存字节预算、慢测试拆分与 CI 可复现 | [2026-12-27-0.80.10-ui-focus-cache-xproc.md](2026-12-27-0.80.10-ui-focus-cache-xproc.md) |
| 2026-12-27 | 0.80.9 | 0.4 真机端到端、长会话性能与 RevertDock a11y、服务端 O_NOFOLLOW/慢流/权限加固、测试清理与 CI 固定依赖 | [2026-12-27-0.80.9-e2e-perf-hardening.md](2026-12-27-0.80.9-e2e-perf-hardening.md) |
| 2026-12-27 | 0.80.8 | 持续改进：fuzz/索引/增量派生修复、API 安全加固、客户端核心清理、隔离 0.3 真机交互与 RevertDock 竞态、0.4 worktree 全流程 | [2026-12-27-0.80.8-fuzz-sec-real-ui.md](2026-12-27-0.80.8-fuzz-sec-real-ui.md) |
| 2026-12-27 | 0.80.7 | 0.4 完整 profile + 真实 worktree 全流程（quietArchive 回收站墓碑、恢复、官方归档对比、独立隔离宿主）与文档对齐；修 quietArchive 非宿主拼写写入归档集 | [2026-12-27-0.80.7-0.4-full-flow.md](2026-12-27-0.80.7-0.4-full-flow.md) |
| 2026-12-27 | 0.80.7 | 残余清理：xproc-lock 双持锁竞态修复、解压高压缩大帧/文案/日志、客户端 LRU/请求代次/错误态、槽边界、0.4 worktree quiet archive | [2026-12-27-0.80.7-residual-cleanup.md](2026-12-27-0.80.7-residual-cleanup.md) |
| 2026-12-27 | 0.80.6 | 健壮性挖掘：损坏/炸弹日志、尾窗 O(n²)、回收站 symlink、chunked 413/管理端乱用、客户端畸形载荷；回撤/铅笔改走官方 user-actions 槽 | [2026-12-27-0.80.6-robustness-user-actions.md](2026-12-27-0.80.6-robustness-user-actions.md) |
| 2026-12-25 | 0.80.5 | 对齐关闭：fold 预算/正向 span、stage 幂等指纹、客户端补漏、批量恢复重执行/谱系截断/manifest 加固、端点闸覆盖合并路由、0.4 真机复核 | [2026-12-25-0.80.5-align-closure.md](2026-12-25-0.80.5-align-closure.md) |
| 2026-12-25 | 0.80.4 | 收尾：服务端反向凭据全路径统一、客户端 4 项回归、存储 purge/预检/预留重试、CI host-contract 双宿主契约 | [2026-12-25-0.80.4-final-cleanup-ci-host.md](2026-12-25-0.80.4-final-cleanup-ci-host.md) |
| 2026-12-25 | 0.80.3 | 剩余 P2 清理：服务端展开预算/尾窗降级/反向 pair、客户端贴条/搜索/生命周期/合并弹窗、存储回收站/管理端 | [2026-12-25-0.80.3-remaining-p2.md](2026-12-25-0.80.3-remaining-p2.md) |
| 2026-12-25 | 0.80.2 | 工作组缺陷挖掘修复：编辑失败独立重试、面板/缓存/并发竞态、服务端 P0/P1、0.4 生命周期与工作区兼容、GitHub CI 修复 | [2026-12-25-0.80.2-bugfix-round.md](2026-12-25-0.80.2-bugfix-round.md) |
| 2026-12-24 | 0.80.1 | 遮蔽归属三分（回滚/编辑/宿主压缩）修复面板「已回滚」计数；文案与工具死分支清理 | [2026-12-24-0.80.1-shadow-attribution.md](2026-12-24-0.80.1-shadow-attribution.md) |
| 2026-12-24 | 0.80.0 | 独立编辑线（`/edit` + `[消息编辑]` 标记）+ 回撤贴条固定输入卡上方/官方宽度 + DSH 0.4.0-alpha.1 兼容 + 宿主契约测试基线 | [2026-12-24-0.80.0-edit-dock-compat.md](2026-12-24-0.80.0-edit-dock-compat.md) |
| 2026-12-22 | 0.79.1 | 视觉审计（焦点环/回显/对比度）+ Node.js 性能审计（bench 闸/启动/API/CPU profile） | [2026-12-22-0.79.1-visual-perf-audit.md](2026-12-22-0.79.1-visual-perf-audit.md) |
| 2026-12-19 | 0.79.0 | 待发送插话（pending steering）撤回入口；不改官方插件 | —（未单独归档） |
| 2026-12-18 | 0.78.0 | 删除级联子代理 + 回收站成组恢复 + purge 标题校验修复 | —（未单独归档） |
| 2026-12-10 | 0.75.3 | 回撤后失败回合/注入上下文残留 | [2026-12-10-0.75.3-revert-turn-chrome.md](2026-12-10-0.75.3-revert-turn-chrome.md) |
| 2026-11-27 | 0.39.7 | 回撤/恢复/丢弃全流程 11 项 + 面板计数 | [2026-11-27-0.39.7-revert-restore.md](2026-11-27-0.39.7-revert-restore.md) |
| 2026-11-29 | 0.40.4 | 并发写锁、部分失败可重试、回收站、frames/partial、console 0 | [2026-11-29-0.40.4-concurrency-trash.md](2026-11-29-0.40.4-concurrency-trash.md) |
| 2026-11-29 | 0.46.1 | **P0**：0.2.3 服务隔离致 admit 抛错 → 全站 401；修复后 9 项 PASS | [2026-11-29-0.46.1-p0-service-isolation.md](2026-11-29-0.46.1-p0-service-isolation.md) |
| 2026-11-29 | 0.46.1 | 大日志增量派生（D6）：写后首读 1/15、`chmod 000` 零读盘、全量重建严格相等 | [2026-11-29-0.46.1-biglog-incremental.md](2026-11-29-0.46.1-biglog-incremental.md) |
| 2026-11-29 | 0.47.1 | E19 trustedHosts 配置：非回环站点可用、未配置 Host 仍拒绝 | [2026-11-29-0.47.1-e19-trusted-hosts.md](2026-11-29-0.47.1-e19-trusted-hosts.md) |
| 2026-11-29 | 0.47.2 | npm 发布产物自检：安装包与仓库字节一致、读写/回收站正常 | [2026-11-29-0.47.2-npm-artifact.md](2026-11-29-0.47.2-npm-artifact.md) |
| 2026-11-30 | 0.47.2 | 回收站异常态真机 UI（Chrome/CDP）：21/21 断言 + 2 个低危观感问题 | [2026-11-30-0.47.2-trash-abnormal-ui.md](2026-11-30-0.47.2-trash-abnormal-ui.md) |
| 2026-11-30 | 0.48.1 | 动作行 hash 漂移真机验证：改名后复用宿主行、自建行恒 0、36/36 断言 | [2026-11-30-0.48.1-hash-drift-ui.md](2026-11-30-0.48.1-hash-drift-ui.md) |
| 2026-11-30 | 0.48.1 | 旧宿主 DSH 0.2.2-rc.5 兼容冒烟：安装/读/写/回收站全部正常 | [2026-11-30-0.48.1-old-host-smoke.md](2026-11-30-0.48.1-old-host-smoke.md) |
| 2026-11-30 | 0.49.0 | 内存与重复计算：派生驻留 −89%、缓存压力 −77%、响应逐字节不变 | [2026-11-30-0.49.0-memory-perf.md](2026-11-30-0.49.0-memory-perf.md) |
| 2026-11-30 | 0.48.3 | 真机复验焦点：0.48.2 只修选择器没接调用点（焦点仍掉 BODY），0.48.3 补调用点后 6 个采样点全命中 composer | [2026-11-30-0.48.3-focus-after-revert.md](2026-11-30-0.48.3-focus-after-revert.md) |
| 2026-11-30 | 0.49.2 | **HMR 真机验证**（不用 dev:web）：改写已装 bundle 触发宿主 stat-poll rebuild；0.48.1 变异后 unmatched=9 / 按钮全禁用，0.49.2 正常 | [2026-11-30-0.49.2-hmr-realmachine.md](2026-11-30-0.49.2-hmr-realmachine.md) |
| 2026-11-30 | 0.49.2 | 旧宿主 0.2.2-rc.5 真机 GUI：按钮在宿主动作行、0 自建行、回滚后焦点进 composer | [2026-11-30-0.49.2-old-host-0222.md](2026-11-30-0.49.2-old-host-0222.md) |
| 2026-11-30 | 0.50.0 | **steering 插话块真机**：本地 mock 模型跑真实一轮 + 流中插话，宿主渲染 `flow-kind="steering"`，插件按钮/回滚全绿 | [2026-11-30-0.50.0-steering-realmachine.md](2026-11-30-0.50.0-steering-realmachine.md) |
| 2026-11-30 | 0.50.0 | 写后读合并精度：一次回滚的 `/messages` GET **2 → 1**（真机 A/B，同一夹具同一路径） | [2026-11-30-0.50.0-read-merge.md](2026-11-30-0.50.0-read-merge.md) |
| 2026-11-30 | 0.50.1 | 面板副本徽标真机（0.2.3 zh/en + 0.2.2 旧宿主）；顺带查清「手写夹具缺 system 头会让 0.2.2 判 corrupt」是夹具问题 | [2026-11-30-0.50.1-panel-replay-realmachine.md](2026-11-30-0.50.1-panel-replay-realmachine.md) |
| 2026-11-30 | 0.50.1 | 面板大会话性能：7.5k 行打开 249ms、只渲染 22 行、滚动 p50 16.8ms（p95 见报告） | [2026-11-30-0.50.1-panel-perf.md](2026-11-30-0.50.1-panel-perf.md) |
| 2026-11-30 | 0.51.0 | 超大会话读盘闸：131MB/1.0GB 真实会话从 **26.8s / 2.1GB** 降到 **10ms / 53MB / 413** | [2026-11-30-0.51.0-max-log-bytes.md](2026-11-30-0.51.0-max-log-bytes.md) |
| 2026-11-30 | 0.51.0 | **旧宿主 0.2.2-rc.5 全量 UI 矩阵 8/8 PASS**：动作行、回滚/贴条/回填/焦点、恢复、就地编辑、面板、`/undo` `/redo`、0 错误 | [2026-11-30-0.51.0-oldhost-ui-matrix.md](2026-11-30-0.51.0-oldhost-ui-matrix.md) |
| 2026-11-30 | 0.51.0 | 贴条/恢复/并发审计：13 条判定、**修 3 个缺陷**（零候选不幂等、discard+upToSeq 静默忽略、404 残留死行）+ 随机/并发 fuzz 0 失败 | [2026-11-30-0.51.0-dock-restore-audit.md](2026-11-30-0.51.0-dock-restore-audit.md) |
| 2026-11-30 | 0.51.0 | 面板滚动优化**负结果**：Δp95 中位 +5% → 回滚；瓶颈是原生布局/合成（面板 JS 仅占 0.2%） | [2026-11-30-0.51.0-panel-scroll-negative.md](2026-11-30-0.51.0-panel-scroll-negative.md) |
| 2026-11-30 | 0.52.0 | 超大会话**只读尾窗**：131MB/1.0GB 会话从 413 变为「最近 53 条 + partial」，热态 0.56s / RSS +68MB；写/搜索/全文仍 413 | [2026-11-30-0.52.0-tail-window.md](2026-11-30-0.52.0-tail-window.md) |
| 2026-11-30 | 0.52.0 | 空重放文案矛盾修复（区分「停用」与「仍待恢复」）、会话锁键规范化（两种拼写并发不再 500）、客户端韧性 9 用例 | [2026-11-30-0.52.0-notice-lock-client.md](2026-11-30-0.52.0-notice-lock-client.md) |
| 2026-11-30 | 0.53.0 | 尾窗缓存（131MB 会话热态 0.58s→**3–5ms**）、磁盘写路径 9 个缺陷、`/search` 尾窗、测试 15.3s→8.2s | [2026-11-30-0.53.0-cache-disk-tests.md](2026-11-30-0.53.0-cache-disk-tests.md) |
| 2026-11-30 | 0.54.0 | `/text` 尾窗 + 单飞（并发冷请求 rchar 0.49×）、宿主 23 个 DOM 锚点巡检（`data-clock` 加固）、**旧宿主 0.2.2 全 UI 7/7 PASS** + 回收站死路修复 | [2026-11-30-0.54.0-text-tail-hostcontract.md](2026-11-30-0.54.0-text-tail-hostcontract.md) |
| 2026-11-30 | 0.55.0 | 三入口一致性 8 个漂移（工具描述说谎、裸 partial 误判只读、search 忽略 live、工具缺 search/text…）、purge 宿主元数据正规清理、i18n/端点自动闸、/tmp 夹具清理 | [2026-11-30-0.55.0-gates-purge-tool.md](2026-11-30-0.55.0-gates-purge-tool.md) |
| 2026-12-01 | 0.56.0 | 面板规模基线：虚拟滚动**与行数无关**（12000 行渲染同 200 行），瓶颈是载荷（715B/行）；新增 compact 载荷预算回归锁 | [2026-12-01-0.56.0-panel-scale.md](2026-12-01-0.56.0-panel-scale.md) |
| 2026-12-01 | 0.56.0 | 面板 a11y 8 缺陷（已回滚行对比度 2.78→4.95:1、成功操作零播报…）、就地编辑 11 缺陷（IME/焦点/草稿竞态）、**0.2.3 真机 7/7 PASS** + 3 个真机问题修复 | [2026-12-01-0.56.0-a11y-inline-host023.md](2026-12-01-0.56.0-a11y-inline-host023.md) |
| 2026-12-01 | 0.57.0 | 嵌套确认层模态隔离（inert/aria-hidden + aria-modal 降级）、错误面 14 修复（坏日志 500→409、MAX_SPAN 404→409、ENOSPC 500→507、工具面与 HTTP 同投影…）、**14 项性能/内存闸进 CI**、配色按「不覆盖宿主主题」收敛 | [2026-12-01-0.57.0-error-paths-perf-gates.md](2026-12-01-0.57.0-error-paths-perf-gates.md) |
| 2026-12-01 | 0.58.0 | `?since=` 增量 `/messages`（重复打开 437B vs 全量 6.25MB）、写锁超时/取消（503+Retry-After）、**Chrome MCP 真机验收** + 两项 a11y 修复（对比度 3.7→5.8、label-in-name 改 describedby）、Chrome console 0 warn | [2026-12-01-0.58.0-messages-since.md](2026-12-01-0.58.0-messages-since.md) · [2026-12-01-0.58.0-session-lock-timeout.md](2026-12-01-0.58.0-session-lock-timeout.md) · [2026-12-01-0.58.0-chrome-acceptance-a11y.md](2026-12-01-0.58.0-chrome-acceptance-a11y.md) |
| 2026-12-01 | 0.58.0 | **跨进程写锁调研**：同 `DSH_HOME` 双宿主被允许（仅端口冲突）；宿主有跨进程 lease，但插件 lazy-view 磁盘追加不参与 → 15 对并发写中 14 份会话被宿主判 corrupt（重复 seq），建议本轮不造锁、下轮加探测拒写 + seq 密度闸 | [2026-12-01-0.58.0-xproc-lock-probe.md](2026-12-01-0.58.0-xproc-lock-probe.md) |
| 2026-12-01 | 0.58.0 | **并发写坏日志的拒写闸**：磁盘写路径在追加前校验事件 seq 稠密/唯一（复用同一次读盘），重复 seq/缺口 → 409 `CORRUPT_LOG_SEQ`、日志零字节变化；读侧保持 200；不做跨进程锁 | [2026-12-01-0.58.0-corrupt-log-refuse-write.md](2026-12-01-0.58.0-corrupt-log-refuse-write.md) |
| 2026-12-01 | 0.59.0 | **跨标签页失效同步**：写操作后 BroadcastChannel 广播（最小消息 + 250ms 防抖 + 实例去重 + 后台标签页可见性门控），其它标签页的面板走 `since` 增量、贴条/回收站胶囊/行按钮同步；真机两标签页 +457ms 生效 | [2026-12-01-0.59.0-xtab-sync.md](2026-12-01-0.59.0-xtab-sync.md) · [Lead 复核](2026-12-01-0.59.0-lead-xtab-recheck.md) |
| 2026-12-01 | 0.59.0 | **横幅正文对比度**（真机实测基线 1.99:1 → 混色变体 A：浅色 warn 5.16 / err 8.95，深色 9.51 / 7.59；@supports + 变量兜底，排版零变化） | [2026-12-01-0.59.0-banner-contrast.md](2026-12-01-0.59.0-banner-contrast.md) |
| 2026-12-02 | 0.60.0 | **客户端真机 bug 猎场**：12 项结论（连点回滚、广播竞态、焦点归属等），逐项给出真机证据与修复归属 | [2026-12-02-0.60.0-r12-client-bughunt.md](2026-12-02-0.60.0-r12-client-bughunt.md) |
| 2026-12-02 | 0.60.0 | **跨进程写锁对抗性**：双写探针 14/15 份日志损坏，推出「锁文件 + 租约」并给出反例矩阵 | [2026-12-02-0.60.0-xproc-lock-adversarial.md](2026-12-02-0.60.0-xproc-lock-adversarial.md) |
| 2026-12-02 | 0.60.0 (r12) | **服务端数据一致性**：状态码/工具面/并发写与宿主校验器对拍 | [2026-12-02-round12-server-data-consistency.md](2026-12-02-round12-server-data-consistency.md) |
| 2026-12-02 | 0.60.0 | **跨进程写互斥**（锁文件 + 30s 租约 + rename 抢占）：两轮探针 18/18 对并发写宿主校验全过，损坏日志 **0**（0.59.0 基线 93.3%）；锁忙 → 409 + `Retry-After`；与 seq 密度闸互补 | [2026-12-02-0.60.0-xproc-mutex.md](2026-12-02-0.60.0-xproc-mutex.md) |
| 2026-12-02 | 0.60.0 | **只读尾窗说明条 + 成功横幅对比度**（真机）：`.mopsPartial` 从「无形态普通文本」变为带 warn 边框/底色的说明条（浅 5.16 / 深 9.51:1）；`.mopsBanner.ok` 浅 2.11 → **5.38:1**、深 9.09:1；排版与行为零变化 | [2026-12-02-0.60.0-partial-ok-contrast.md](2026-12-02-0.60.0-partial-ok-contrast.md) |
| 2026-12-02 | 0.60.0 | **从 registry 真机安装验收**：`dsh plugin --profile web add @240xu/dsh-message-ops@0.59.0` → bundles 含插件、`@deepseek-ai/*` 副本 0、`cordis` 无副本、`--dump-config` 见层、宿主启动工具注册且日志 0 error；并提交用户 profile 只读审计 | [2026-12-02-0.60.0-install-from-registry.md](2026-12-02-0.60.0-install-from-registry.md) |
| 2026-12-07 | 0.74.0 | **会话管理入口收口**：移除「消息操作」设置分区（回收站/清理/位置）与侧栏删除项，会话删除统一由 `dsh-session-delete`；旧 `settings` 偏好归一为 `floating` 胶囊；删除仅对话框使用的 `/session/info`。真实 3080：头部垃圾桶 0、菜单恰 1 个 `Archive / delete session`、弹窗默认归档/勾选永久删除。1366/1362/4 | [2026-12-07-0.74.0-session-menu-dedup.md](2026-12-07-0.74.0-session-menu-dedup.md) |
| 2026-12-06 | 0.73.0 | **回撤/原地编辑按钮可用性**：未配对不再置灰（与官方 Copy 同为亮态可点）；缺锚点立即 `invalidateMessagesMemo()` + `since` 增量（后台 500ms 节流、点击 `force` 穿透）；`rev` 进配对签名；运行中点击本地提示、零 409 POST。真机采样未配对样本 `disabled=false`、2ms 后 `seq=8`；空闲点击回撤 200 + 回填。1390/1386/4 | [2026-12-06-0.73.0-action-availability.md](2026-12-06-0.73.0-action-availability.md) |
| 2026-12-05 | 0.72.0 | **面板按轮分组 + 工具行可读摘要**：每轮一个「第 N 轮」标签（组头按**显示顺序**判定，行高不变）；工具行从 `[tool] bash` 变为带白名单实参摘要（`command/query/url/file_path/…`，79 字符截断、不泄漏任意 arguments）。顺带修「`tool/call` 无 turnStartSeq → 一行一轮」与「组头按时间顺序 → 标签落到最底部」。1387/1383/0 | [2026-12-05-0.72.0-panel-turns-and-tool-hints.md](2026-12-05-0.72.0-panel-turns-and-tool-hints.md) |
| 2026-12-05 | 0.71.0 | **消息操作面板 UI/UX 重做**：居中弹窗 → 右侧抽屉；裸 id 双行 → 标题 + 可复制 id chip；单字母角色 → 彩色圆点 + 本地化角色词（列 74px）；已回滚改为可见胶囊；分段标签 + 数字徽标；筛选胶囊化；详情卡片化；底栏填充红危险按钮。顺带修「两套 .mopsRole 规则互相覆盖」与「标题回退成 36 位 id」。1381/1377/0 | [2026-12-05-0.71.0-panel-redesign.md](2026-12-05-0.71.0-panel-redesign.md) |
| 2026-12-05 | 0.70.1 | **内存实测 + 死代码清扫**：插件常驻 ≈1.4MB RSS、派生缓存 ≈8MB/6000 行会话且硬上限 96MB（估算偏保守）；清掉 3 处真死代码（0.47.1 遗留 Host 围栏纯函数等）；给浏览器侧 2 个无界缓存加上限（8 会话 / 400 条全文）。1381/1377/0 | [2026-12-05-0.70.1-memory-audit-and-dead-code.md](2026-12-05-0.70.1-memory-audit-and-dead-code.md) |
| 2026-12-05 | 0.70.0 | **删除对话框的勾选改为「永久删除」**：不勾=移入回收站（原行为），勾上=当场彻底删除、不进回收站、live 也不需要重启（flush → 摘除内存 store → 删目录/投影/记账 → 重扫两轮 → 残留即 500）。私有 API 受控例外 + 降级路径 + 真机「重启不复活」验证。1380/1376/0 | [2026-12-05-0.70.0-permanent-delete.md](2026-12-05-0.70.0-permanent-delete.md) |
| 2026-12-04 | 0.69.1 | **`logBytes` 名存实亡**：0.68.3 用了未导入的 `fs.statSync`，异常被吞 → 写超时自适应从未生效。修绑定 + 新增端到端用例（字段必须存在且等于磁盘大小、两条视图路径都带、日志消失时不阻断读）。附重启与生产核验记录。1372/1368/0 | [2026-12-04-0.69.1-logbytes-binding-fix.md](2026-12-04-0.69.1-logbytes-binding-fix.md) |
| 2026-12-04 | 0.69.0 | **写路径增量日志索引 + 冷启动极端条件整改**：revert/delete 磁盘提交第二次起 191ms→9ms（进程内 read 1083ms→0.9ms，21 万事件 28.8MB 也 ≤5ms），语义由逐字段对拍+变异验证锁定；同时修 7 项冷启动缺陷（deferred purge 元数据、stage 垃圾/毒丸/无限重试、诊断噪音、存储布局错误码、apply 重放 latch、降级文案）。1369/1365/0 | [2026-12-04-0.69.0-incremental-log-index.md](2026-12-04-0.69.0-incremental-log-index.md) |
| 2026-12-04 | 0.68.3 | **回撤极端条件整改**：100 例对抗扫射 → 4 个缺陷修复（D1 单节点头删除不可逆丢系统提示、D2 日志消失后被重建为无 header 文件、D3 restore 缺 MAX_SPAN 闸、D4 零进展重复恢复刷日志）+ 写超时自适应。1340/1336/0 | [2026-12-04-0.68.3-revert-extreme-hardening.md](2026-12-04-0.68.3-revert-extreme-hardening.md) |
| 2026-12-04 | 0.68.2 | **批量还原（按 cascadeOf 成组）+ 写操作幂等（opId）**：restore-batch 根先子后/部分成功；opId LRU 512/10min，重试返回首次结果（restore 不再追加第二份副本）。含两项「评估后不做」的测量结论。1315/1311/0 | [2026-12-04-0.68.2-restore-batch-and-opid.md](2026-12-04-0.68.2-restore-batch-and-opid.md) |
| 2026-12-04 | 0.68.0 | **批量删除（含子代理级联）+ 回收站一键清空**：`delete-batch`（逐条部分成功、subagent 深先级联、fork 点名、上限 200）+ `purge-all`（`confirm:true` 必填、四类结果）；设置页「会话清理」UI。1304/1300/0 | [2026-12-04-0.68.0-batch-delete-and-empty-trash.md](2026-12-04-0.68.0-batch-delete-and-empty-trash.md) |
| 2026-12-03 | 0.67.0 | **删除会话菜单改官方 danger seam + 勾选式确认**：红字/危险 hover/分隔符/角色归属全部交给宿主；确认从「抄标题」改单个勾选；`/redo` 免费取消待提交回滚；F14/F18 一并修。1283/1279/0 | [2026-12-03-0.67.0-delete-menu-and-checkbox.md](2026-12-03-0.67.0-delete-menu-and-checkbox.md) |
| 2026-12-03 | 0.66.4 | **stage 子系统对抗性整改**：F1 pre-step 不再丢弃 prompt（busy 闸按来源豁免）、F2 liveOnly 零字节、F3/F4 取消与代际单飞、F5 毒丸、F6 注入器、F7–F13 P2 一批。1281/1277/0 | [2026-12-03-0.66.4-prestep-stage-hardening.md](2026-12-03-0.66.4-prestep-stage-hardening.md) |
| 2026-12-03 | 0.66.3 | **规范审计整改**：服务端不再打行级 `staged`（撤销精确还原）、stage 计数本地推导、tmp 撞名与清理、提交单飞、pre-step 磁盘路径 reject、测试去假绿（5 条）、死导出/未用导入/静默吞错清理。1273/1269/0 | [2026-12-03-0.66.3-convention-fixes.md](2026-12-03-0.66.3-convention-fixes.md) |
| 2026-12-03 | 0.66.2 | **格式与缓存安全**：marker 带 `sections:[]`（宿主投影零改动，摘掉「每次回滚重写系统提示」的隐患，用宿主源码直测）；stage 不再强制全量（6001 行：增量 36.8KB/14ms vs 全量 3.69MB/509ms）；`applyStageToRows` 本地推导 + 撤销精确还原。1270/1266/0 | [2026-12-03-opencode-semantic-parity.md](2026-12-03-opencode-semantic-parity.md) §6 |
| 2026-12-03 | 0.66.x | **opencode 语义对齐审计**：15 项语义逐条对照（真机 9/9 + 跨重启持久），3 处不可消除差异（append-only 提交/无 part 级/无文件快照），本轮修正 3 个偏差（running 闸、回填前移、/undo 走 stage），列出 5 个待补缺口 | [2026-12-03-opencode-semantic-parity.md](2026-12-03-opencode-semantic-parity.md) |
| 2026-12-03 | 0.66.0 | **opencode 级回撤（服务端 stage）+ seq 撞号三道防线**：`/stage` 只写元数据（p95 0.05ms）立即响应，`agent/pre-step` 提交；磁盘/live 写前冲突校验；`repair-log --scan/renumber`。1267/1263/0 | [2026-12-03-0.66.0-stage-and-seq-conflict.md](2026-12-03-0.66.0-stage-and-seq-conflict.md) |
| 2026-12-02 | 0.65.0 | **README 首屏「快速安装」+ 回撤精确遮蔽/免重拉 + seq 单基准 + 离线修复工具**：一条可复制命令 + 重启说明 + 三条自检 + 三个入口表 + 卸载/升级提醒；版本说明下移、详细安装改名「安装细节」；安装闸 0 error / 0 warning（含代码：精确遮蔽集 / 免重拉 / seq 单基准 / 修复工具） | [2026-12-02-0.65.0-quick-install-and-revert-fixes.md](2026-12-02-0.65.0-quick-install-and-revert-fixes.md) |
| 2026-12-02 | 0.64.0 | **回收站迁入设置 + 显示位置切换 + 强制删除**：设置分区（settings.section）承载回收站列表与位置三选一（默认设置页，prefs.json 持久化）；延后横幅提供二次确认的立即强删（live 时删整个会话目录，无需重启）。真机 3102 全流程 PASS；1242/1238/0 | [2026-12-02-0.64.0-settings-trash-and-force-purge.md](2026-12-02-0.64.0-settings-trash-and-force-purge.md) |
| 2026-12-02 | 0.63.0 | **活会话「永久删除」改为重启后自动执行**：不再 409；`purgePending` 落盘 + apply 期 sweep 真删；回收站行标注占用状态。真机：live 删除→deferred→重启→swept，文件与条目都消失；1210/1206/0 | [2026-12-02-0.63.0-deferred-purge.md](2026-12-02-0.63.0-deferred-purge.md) |
| 2026-12-02 | 0.62.0 | **侧栏「删除会话」两级确认 + agent 工具默认关闭**：菜单项换成 Delete session（无宿主官方删除 API，仍走插件回收站）；新增只读 `GET /session/info`（与面板 confirmTitle 同源）；`config.exposeAgentTool`（默认 false）闸住模型工具；HTTP 27/27、UI 全流程真机 PASS | [2026-12-02-0.62.0-session-delete-menu-and-tool-optin.md](2026-12-02-0.62.0-session-delete-menu-and-tool-optin.md) |
| 2026-12-02 | 0.61.0 | **移除 HTTP 来源（Host/Origin）校验**：经 `--trusted-host` 暴露的站点（`dsh.sepic.space`）不再 403；来源信任交还宿主，跨站写由 SameSite=Strict 签名 cookie 挡；老宿主无 credentials 时来源不设防（已在 README 写明代价） | [2026-12-02-0.61.0-remove-origin-fence.md](2026-12-02-0.61.0-remove-origin-fence.md) |
| 2026-12-04 | 0.69.0 | **写路径增量日志索引**：revert/delete 的第二次及以后磁盘提交不再全量解压日志（6k 3–4ms / 12k 3–5ms / 28.8MB 3–4ms，验收线 120/200/400ms）；失效=ino/dev+size+mtime+首尾 64B 指纹，增量只解追加帧；规划与全量读全 seq 对拍 + 4 个变异全部有测试变红 | [2026-12-04-0.69.0-incremental-log-index.md](2026-12-04-0.69.0-incremental-log-index.md) |

## 审计项状态（服务端审计 E1–E20 + 性能）

| 证据 | 结论 | 修法/版本 |
| --- | --- | --- |
| E1 吞掉闭合失败仍报成功 | 已修 | 0.39.5 `closeFailures` + 不推进游标 |
| E2 并发 restore 双写 / discard 不幂等 | 已修 | 0.40.2 会话+日志双锁；0.39.7 幂等 409 |
| E3 无 version / 字符串 version 写日志 | 已修 | 0.41.0 只接受数值 v4 |
| E4 并发 delete 留 moving 孤儿/回滚掉归档 | 已修 | 0.40.3 会话锁 + 0.42.0 孤儿豁免清理 |
| E5 pending-move 假成功 / E6 元数据吞错 | 已修 | 0.42.0 明确 409；0.43.1 `warnings` 回报 |
| E7 损坏清单永久隐身/无法 purge | 已修 | 0.42.0 `corrupt` 可见 + 可按 id purge |
| E8 parseInt 截断 / 引擎拒绝 500 | 已修 | 0.41.2 严格整数；0.39.6 `errorStatusOf`→409 |
| E9 服务只经 inject 可见时护栏失效 | 已修 | 0.39.4 `serviceOf` 统一捕获 |
| E10/E17 并发 restore/commit | 无问题（锁后仍 1×200+1×409） | 0.40.2 |
| E11/E12 重复 upToSeq 误导恢复 / delete+revert 丢写 | 已修 | 0.39.7 幂等 409；0.40.3 会话锁 |
| E13/E14 部分恢复永久 409 / live 双恢复 | 已修 | 0.40.0 notice 最后写；0.40.2 双锁 |
| E15 moving 孤儿被过期清理 | 已修 | 0.42.0 只清理 trashed/pending-move |
| E16 闭合失败 + 游标推进致整份日志不可加载 | 已修 | 0.39.5 |
| E18 标题与宿主 `session/title` 不一致 | 已修 | 0.43.0 折叠事件标题 |
| E19 trusted-host 判定（0.2.3 无 requestRejection） | 已修（配置出口） | 0.41.1 admit 适配 + 0.46.1 降级 + 0.47.1 `config.trustedHosts` |
| E20 损坏日志 → 500 且被脱敏成 internal error | 已修 | 0.47.0 → 409 + 脱敏（诊断进日志） |
| 性能（137MB 冷读 19.5s） | 写后路径已解 | 0.44.0 增量派生（写后首读 39ms / 28MB 实测） |
| 冷读派生成本（listMessages 占 ~70%） | 已优化 | 0.48.0 摘要「边扫描边折叠」：20k 事件 132ms → 43ms，冷 GET 528ms → 473ms，语义逐字符等价 |

E19 的出口：宿主 0.2.3 + 本插件 `inject=[]` 时 `connection.admit` 不可调用 →
插件无法自动读取宿主 trustedHosts；部署方用 `config.trustedHosts` 显式声明（见
[E19 报告](2026-11-29-0.47.1-e19-trusted-hosts.md)）。若宿主提供 fiber 级 inject
或独立来源判定 API，围栏会优先用宿主判定。

## 通用复核手法（可复制）

- **零读盘**：写操作成功后把会话日志 `chmod 000`，再 GET `/messages`：仍 200 且内容为写后
  状态 → 只 stat 未读盘（读会抛 EACCES → 500）。
- **等价性**：重启服务（进程内派生缓存清空）后冷读一次，与写后缓存响应逐行逐字段比较；
  行级字段取 `seq/visible/marker/shadowed/role/type/turn/step/committed/restoreComplete/superseded`。
- **宿主契约**：用宿主四校验器（`assertV4RowAdmission` → `restoreReleasedV4Artifact` →
  `adoptSessionEvent` → `foldSurface`）验证写入后的日志：dense、turn/step 全闭合。
- **并发**：同一目标并行发两次写请求，期望恰好 `1×200 + 1×409`，且文件事件数只增一份。
