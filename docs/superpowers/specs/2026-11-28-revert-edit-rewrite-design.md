# 回撤 + 编辑重发 · 重写设计（2026-11-28）

> 触发：用户「仔细打磨这个回撤……还有和这个相关联的那个修改并发送，仔细调研 dsh 代码，
> 现在这屎山堆得太厉害了，可以重写」→ 选定 **A：就地编辑 + 模块化重写**。

## 1 · 意图

把「消息回撤」与「编辑并重发」做成一条可信赖的操作链：点铅笔 → 就地改 → 撤销并发送；
回撤/恢复的语义、文案、可见性、可恢复性都如实。代码从「4700 行单闭包 + DOM 补丁」
收敛到「核心数据层 / 宿主适配层 / UI 层」三段，后续修 bug 不再靠猜。

## 2 · 目标 / 非目标

**目标**
- 就地编辑：铅笔点下去，消息气泡下方原地出现编辑区（不是浮层、不依赖定位 API）。
- 保存 = 回撤 + 官方 `sessions.prompt(..., 'queue')`，沿用现有编排 `sendEditAndRevert`。
- 去掉对 `useAnchoredPosition` 的依赖（当前宿主已移除该导出 → 浮层永久不可见，实测复现）。
- 回撤/恢复的既有语义与 D-1..D-6 决策不变。

**非目标**
- 不改宿主 append-only / surface replace 机制，不做「真删除」。
- 不删面板（D-2）、不删铅笔（D-1）、不删 D-3 的诚实告知。
- 本轮不做整仓模块化（见 §6 分期）。

## 3 · 约束（调研所得，决定实现方式）

| 约束 | 依据 |
|---|---|
| 宿主 0.2.2-rc.5 **没有** `useAnchoredPosition` 导出 | 实测 `dsh-web-frontend` 产物只有 `useAnchoredMaxHeight`；插件 `\|\| (()=>null)` 静默降级 → 浮层 `visibility:hidden` 永久停留 |
| 用户消息**没有**官方动作槽 | 宿主只注册 `conversation.chat.assistant-actions`；行内按钮只能 DOM 注入 |
| 回撤/恢复没有宿主 API | 唯一写口 `append` + `surfaceOp: replace`；恢复只能重放 |
| 编辑保存必须走官方 prompt | `sessions.using(...).prompt([...], 'queue')`，回撤成功后视图会重建 |

## 4 · 就地编辑（替代 `EditResendOverlay`）

**挂载**：`runUserEdit` 解析 seq 后，直接在用户消息块内挂一个纯 DOM 编辑区
（`div.mopsIeWrap`），插在气泡栈 `.…_userStack` 之后、动作行之前；`width:100%`。
不使用 React 树、不使用 portal、不计算任何绝对坐标。

**内容**：`textarea`，预填 `/messages` 返回的 `row.fullText`（user 行本就是 `messageTextFull`），
**绝不用 snippet**；打开即聚焦、光标置于末尾。

**键盘**：Enter 保存、Shift+Enter 换行、Esc 取消、Ctrl/⌘+Enter 保存；
IME composing / keyCode 229 时 Enter 不提交。

**保存**：调 `sendEditAndRevert({ sessionId, rawSessionId, seq, text })`
- 成功（submitted / manual）→ 关闭编辑区并提示；
- `stage:'revert'` 失败 → 编辑区保留，显示 `edit.failed`（文本不丢）；
- `stage:'send'`（回撤已成功、发送被拒）→ 编辑区宿主节点此时已被视图重建销毁 →
  文本写入会话草稿（`writeSessionDraft`）并提示「回撤已成功，发送被拒，原文已放回输入框」。
  删掉旧的「sendOnly 重新发送」状态机（它依赖浮层在重建后继续存在）。

**重建兜底**：宿主重渲染可能换掉消息块。插件保留 `inlineEdit = { seq, el, text, block }`，
注入循环里发现 `el` 脱离文档就把它重新挂到 `data-mops-seq` 匹配的新块上（文本保留）。

**运行中**：允许打开与编辑（纯本地），发送按钮禁用并显示 `edit.running`。

**删除**：`EditResendOverlay`、`EDIT_EVENT`/`EDIT_ID`、`editSeatOf`、`EDIT_PANEL_*`、
浮层 CSS、`shell.overlay` 里的编辑注册。

## 5 · 分期（本轮 vs 之后）

本轮（0.28.0，已完成）：
1. 就地编辑落地 + 删除浮层（解决当前 P0：铅笔打开不可见）；客户端 4719 → 4508 行（删浮层约 600 行、就地编辑约 390 行），
   `@deepseek-ai/dsh-client-ui-primitives` 依赖一并删除。
2. `src/auth.js` 从 `ops-core.js` 拆出（纯移动 + 兼容 re-export；`ops-core` 1461 → 1211 行）。
3. 测试与真机验收（新增 `test/edit-inplace.test.js` 17 条 + `test/_dom.js` 垫片）。

之后（0.29）：
4. 客户端模块化 + esbuild 打包（`src/client/*.js` → `dist/client.js`），入口仍单文件；
   先拆 i18n / styles / seat / visibility，再拆 dock / panel。
5. 服务端回撤收成一个 service（live/disk 单一路径）。

## 6 · 验收

- 单测：就地编辑行为（挂载、预填全文、Enter/Esc、失败保留、重建重挂），删浮层相关锁。
- 全量 `npm test` 绿。
- 真机：点铅笔 → 消息下方出现编辑区并可输入 → Esc 无副作用 → 保存触发回撤 + 发送；
  浮层相关 DOM 不再出现。
