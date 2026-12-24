/**
 * dsh-message-ops — 新功能零依赖测试（node --test）。
 * 覆盖：export Markdown、restore 重放规划/落定、message_ops 工具构造与
 * 容错注册（缺 tools 服务 / 缺 dsh-tools 包均不 fatal）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { applyRestore } = await import('./_legacy-apply-restore.js')
const { OpsError, planRestore, messageText, restoreProgress, pendingRestoreTurns, buildRestoreIndex, restoreProgressFromIndex, pendingRestoreTurnsFromIndex } =
  await import('../src/ops-core.js')
const { createMessageOpsTool, apply } = await import('../src/index.js')

function msg(type, seq, text, role) {
  const resolved = role || (type === 'user/message' ? 'user' : 'assistant')
  return {
    type, seq, time: Date.now(), surfaceOp: 'append',
    data: {
      turn: 1,
      message: {
        role: resolved,
        source: resolved === 'assistant'
          ? { kind: 'model', provider: 'test', model: 'test' }
          : { kind: 'user' },
        content: [{ type: 'text', text }],
      },
    },
  }
}

function sampleEvents() {
  return [
    msg('user/message', 0, '第一问'),
    msg('assistant/message', 1, '第一答'),
    { type: 'tool/call', seq: 2, data: { name: 'bash', call: { name: 'bash', arguments: { command: 'ls' } } } },
    msg('user/message', 3, '第二问'),
    msg('assistant/message', 4, '第二答'),
    // 一次 revert 落定：遮蔽 3..4，sourceEventSeqs 覆盖被遮蔽节点
    {
      type: 'system/message', seq: 5, time: Date.now(),
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 },
      sourceEventSeqs: [3, 4],
      data: { message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 已回滚到 seq 3（含）之后的 2 个节点' }] } },
    },
  ]
}

const header = { type: 'session', version: 3, id: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', createdAt: 1, cwd: '/tmp/x' }

// --- exportMarkdown ----------------------------------------------------------




// --- planRestore / applyRestore ----------------------------------------------

test('planRestore：从 revert 标记事件规划重放（含 user/assistant，跳过 tool）', () => {
  const plan = planRestore(sampleEvents(), 5)
  assert.equal(plan.startSeq, 3)
  assert.equal(plan.endSeq, 4)
  assert.equal(plan.replayable.length, 2)
  assert.equal(plan.skipped, 0)
  assert.deepEqual(plan.replayable.map((r) => [r.role, r.seq, r.text]), [
    ['user', 3, '第二问'],
    ['assistant', 4, '第二答'],
  ])
})

test('planRestore：兼容 start/end 拼写（dsh-src 较新引擎形状）', () => {
  const events = [
    msg('user/message', 0, 'a'),
    { type: 'system/message', seq: 1, data: { opsMarker: 'message-ops/v1' }, surfaceOp: { op: 'replace', start: 0, end: 0 }, sourceEventSeqs: [0] },
  ]
  const plan = planRestore(events, 1)
  assert.equal(plan.startSeq, 0)
  assert.equal(plan.replayable[0].text, 'a')
})

test('planRestore：非标记事件 / 越界 seq 拒绝；空可重放区间改为接受（0.5.6 停用语义）', () => {
  const events = sampleEvents()
  assert.throws(() => planRestore(events, 99), (e) => e instanceof OpsError && e.status === 404)
  assert.throws(() => planRestore(events, 0), (e) => e instanceof OpsError && e.status === 409) // 普通消息非标记
  assert.throws(() => planRestore(events, -1), (e) => e instanceof OpsError && e.status === 400)
  // 0.5.6：区间内只有 tool 事件 → 不再 409，返回空可重放计划（停用语义）
  const onlyTool = [
    { type: 'tool/call', seq: 0, data: { name: 'bash' } },
    { type: 'system/message', seq: 1, data: { opsMarker: 'message-ops/v1' }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] },
  ]
  const plan = planRestore(onlyTool, 1)
  assert.equal(plan.replayable.length, 0, '空可重放 = 接受为停用计划')
  assert.equal(plan.startSeq, 0)
})

test('索引化恢复进度与逐标记语义一致（含部分恢复 notice）', () => {
  const events = sampleEvents()
  events.push({
    type: 'system/message', seq: 6, data: { restoresSeq: 5, restoredSourceSeqs: [3] },
  })
  const index = buildRestoreIndex(events)
  for (const markerSeq of [5, 6]) {
    const oldProgress = restoreProgress(events, markerSeq)
    const newProgress = restoreProgressFromIndex(index, markerSeq)
    assert.deepEqual(newProgress, oldProgress)
    assert.deepEqual(
      pendingRestoreTurnsFromIndex(index, markerSeq, newProgress),
      pendingRestoreTurns(events, markerSeq, oldProgress),
    )
  }
  assert.deepEqual(restoreProgressFromIndex(index, 5).pendingSeqs, [4])
  assert.equal(restoreProgressFromIndex(index, 5).complete, false)
})

test('旧 applyRestore 基线：重放 append 干净文本（0.6.0 无前缀）+ system 说明，flush 被调用', () => {
  const appended = []
  let seq = 10
  const session = {
    append(type, data, opts) {
      const event = { seq: seq++, type, data, opts }
      appended.push(event)
      return event
    },
  }
  const plan = planRestore(sampleEvents(), 5)
  let flushed = 0
  const result = applyRestore(session, plan, { flush: () => flushed++ })
  assert.equal(flushed, 1)
  assert.equal(result.restoredCount, 2)
  assert.equal(result.skipped, 0)
  assert.equal(appended.length, 3)
  // 0.40.0（srv-audit D3）：重放先写，记账 notice **最后**（中途失败不能谎报全部恢复）
  assert.equal(appended[0].type, 'user/message')
  // v4 契约：user/message 的消息本体字段直接摊在 data 上（0.8.1 P0 修正）
  assert.equal(appended[0].data.content[0].text, '第二问', '0.6.0 对齐 opencode：无前缀')
  assert.equal(appended[0].data.role, 'user')
  assert.equal(appended[1].data.message.content[0].text, '第二答', 'assistant/message 才包 data.message')
  assert.equal(appended[2].type, 'system/message')
  assert.deepEqual(appended[2].data.message.content, [], '说明正文不得写进 content')
  assert.match(appended[2].data.text, /\[消息恢复\] 重放 seq 3\.\.4 的 2 条消息/)
  for (const a of appended) assert.equal(a.opts.surfaceOp, 'append')
  for (const a of appended) {
    const m = a.type === 'user/message' ? a.data : a.data.message
    assert.ok(m.source && m.source.kind, 'v4 准入：每条消息带 producer-owned source')
  }
})

test('messageText：数组 content 提取首个非空 text；data.content 兼容', () => {
  assert.equal(messageText(msg('user/message', 0, 'hi')), 'hi')
  assert.equal(messageText({ type: 'user/message', data: { content: [{ type: 'text', text: 'legacy' }] } }), 'legacy')
  assert.equal(messageText({ type: 'user/message', data: {} }), '')
})

// --- message_ops 工具（桩 defineTool + 桩 ops） --------------------------------

function stubDefineTool(def) {
  def.__compiled = true
  return def
}

test('createMessageOpsTool：defineTool 桩拿到 name/parameters/execute，execute 分发到 ops', async () => {
  const calls = []
  const ops = {
    list: (ctx, id) => { calls.push(['list', id]); return { ok: true, session: { id }, running: false, total: 0, visibleCount: 0, messages: [] } },
    revert: (ctx, id, seq) => { calls.push(['revert', id, seq]); return { mode: 'revert', seq, shadowedCount: 2, eventSeq: 9 } },
  }
  const tool = createMessageOpsTool({ defineTool: stubDefineTool, ops, ctx: {}, authorizeTarget: async () => {} })
  assert.equal(tool.name, 'message_ops')
  assert.ok(tool.__compiled)
  // 0.9.0 移除 branch/export（用官方能力）；0.55.0 增只读的 search/text。
  assert.equal(tool.parameters.action.enum.length, 6, 'action 枚举：list/search/text/revert/delete/restore')
  assert.ok(tool.parameters.action.enum.includes('search') && tool.parameters.action.enum.includes('text'))
  assert.ok(tool.parameters.sessionId.required)
  const out = await tool.execute({ action: 'list', sessionId: 'session-x' })
  assert.match(out, /session session-x/)
  const out2 = await tool.execute({ action: 'revert', sessionId: 'session-x', seq: 3 })
  assert.match(out2, /revert ok: shadowed 2 node\(s\) from seq 3; marker event seq 9/)
  assert.deepEqual(calls[1], ['revert', 'session-x', 3])
})

test('createMessageOpsTool：execute 捕获 OpsError 为失败文本而非抛出', async () => {
  const ops = { delete: () => { throw new OpsError('seq 3 not visible on current surface', 409) } }
  const tool = createMessageOpsTool({ defineTool: stubDefineTool, ops, ctx: {}, authorizeTarget: async () => {} })
  const out = await tool.execute({ action: 'delete', sessionId: 'session-x', seq: 3 })
  assert.match(out, /^delete failed( \(409\))?: seq 3 not visible/)
})

// --- index.js apply：工具注册容错（不 fatal） ----------------------------------

function mockCtx({ tools, webServer } = {}) {
  const registrations = []
  const injects = []
  const host = { register: (route) => registrations.push(route) }
  return {
    registrations, injects, host,
    get(key) {
      if (key === 'webServer') return webServer === undefined ? undefined : webServer
      if (key === 'tools') return tools
      return undefined
    },
    inject(deps, fn) { injects.push([deps, fn]) },
    effect(fn) { return fn() },
  }
}

test('apply：无 webServer、无 tools 时走 inject 等待，不抛错', () => {
  const ctx = mockCtx()
  assert.doesNotThrow(() => apply(ctx))
  // 0.37.4：新增会话/agents 服务预捕获（inject 命名空间是唯一可靠取法）
  // 0.62.0：默认不注册 agent 工具 → 不再有 ['tools'] 注入等待。
  assert.deepEqual(ctx.injects.map((i) => i[0]), [
    ['sessions'],
    ['agents'],
    ['webServer'],
    // 代码级合并后的 session-manager 捕获（同一 ctx 内装配）
    ['sessions'],
    ['sessionPersistence'],
    ['workspaceRegistry'],
    ['storageDomain'],
    ['agents'],
    ['configEditor'],
    ['webServer'],
  ])
  assert.equal(ctx.registrations.length, 0)
})

test('apply：webServer 存在时注册全部 19 条路由；tools 缺失走 inject 等待', () => {
  const ctx = mockCtx({ webServer: { register: (route) => ctx.registrations.push(route) } })
  assert.doesNotThrow(() => apply(ctx))
  const paths = ctx.registrations.map((r) => r.path).sort()
  assert.deepEqual(paths, [
    '/api/message-ops/delete',
    '/api/message-ops/edit',
    '/api/message-ops/messages',
    '/api/message-ops/prefs',
    '/api/message-ops/restore',
    '/api/message-ops/revert',
    '/api/message-ops/search',
    '/api/message-ops/session/delete',
    '/api/message-ops/session/delete-batch',
    '/api/message-ops/session/purge',
    '/api/message-ops/session/purge-all',
    '/api/message-ops/session/restore',
    '/api/message-ops/session/restore-batch',
    '/api/message-ops/session/trash',
    '/api/message-ops/stage',
    '/api/message-ops/stage/cancel',
    '/api/message-ops/stage/commit',
    '/api/message-ops/stage/state',
    '/api/message-ops/text',
  ], '0.9.0：branch/export 路由已移除；0.66.0 新增 stage/commit/cancel')
  // 0.62.0：agent 工具默认关闭（config.exposeAgentTool=false）→ 不再等待 tools 服务。
  assert.equal(ctx.injects.some(([deps]) => deps[0] === 'tools'), false, '默认配置下不得注册/等待 agent 工具')
})

test('apply：tools 服务存在但默认配置仍不注册 agent 工具（0.62.0 默认关闭）', () => {
  const registered = []
  const ctx = mockCtx({ webServer: { register: () => {} }, tools: { register: (t) => registered.push(t) } })
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(registered.length, 0)
  assert.equal(ctx.injects.some(([deps]) => deps[0] === 'tools'), false, '默认配置不得进入 tools 注入等待')
})

test('apply：exposeAgentTool:true 时才进入工具注册路径（包缺失仍静默跳过）', () => {
  const registered = []
  const ctx = mockCtx({ webServer: { register: () => {} }, tools: { register: (t) => registered.push(t) } })
  assert.doesNotThrow(() => apply(ctx, { exposeAgentTool: true }))
  // 动态 import('@deepseek-ai/dsh-tools') 在本测试环境不可解析 → 工具跳过，
  // 但绝不能让插件 apply 抛错；异步分支也不能产生未处理拒绝。
  assert.equal(registered.length, 0)
})

// ── 0.5.2 回归：工具层必须 await async ops（0.2.1 改 async 后曾漏同步化，
//    list/restore 抛 TypeError、export 渲出空 text；旧桩是同步的故漏检）──────
test('工具 execute：async ops 被 await（list/revert/delete/restore 全路径）', async () => {
  let def
  const defineTool = (d) => { def = d; return d }
  const asyncOps = {
    list: async () => ({ session: { id: 'session-abc', parentSession: null }, running: false, total: 1, visibleCount: 1,
      messages: [{ seq: 10, role: 'user', visible: true, snippet: 'hello' }] }),
    revert: async () => ({ mode: 'revert', shadowedCount: 2, seq: 10, eventSeq: 99 }),
    delete: async () => ({ mode: 'delete', shadowedCount: 1, seq: 10, eventSeq: 98 }),
    restore: async () => ({ restoredCount: 1, skipped: 0, range: { startSeq: 5, endSeq: 6 }, eventSeqs: [7, 8] }),
  }
  createMessageOpsTool({ defineTool, ops: asyncOps, ctx: {}, authorizeTarget: async () => {} })
  assert.ok(def, 'tool defined')
  const outList = await def.execute({ action: 'list', sessionId: 'session-abc' })
  assert.match(String(outList), /session session-abc/)
  assert.doesNotMatch(String(outList), /failed:/)
  const outRevert = await def.execute({ action: 'revert', sessionId: 'session-abc', seq: 10 })
  assert.match(String(outRevert), /revert ok: shadowed 2 node\(s\) from seq 10/)
  const outDelete = await def.execute({ action: 'delete', sessionId: 'session-abc', seq: 10 })
  assert.match(String(outDelete), /delete ok: shadowed 1 node\(s\) from seq 10/)
  const outRestore = await def.execute({ action: 'restore', sessionId: 'session-abc', seq: 6 })
  assert.match(String(outRestore), /replayed 1 message/)
  // 0.9.0：branch / export 不再是本工具的动作（改用官方 session/fork 与 /api/session.export）
  for (const gone of ['branch', 'export']) {
    assert.equal(def.parameters.action.enum.includes(gone), false, gone + ' 不应出现在 enum')
  }
  // 同步抛出的 ops 仍走错误文案路径
  const errTool = await (async () => {
    let d2
    createMessageOpsTool({ defineTool: (x) => { d2 = x }, ops: { list: () => { throw new Error('boom') } }, ctx: {}, authorizeTarget: async () => {} })
    return d2.execute({ action: 'list', sessionId: 'session-abc' })
  })()
  // 0.57.0（error-surface）：工具面与 HTTP 面同一套投影 —— 未知异常只说
  // 「internal error (details in the dsh server log)」，不再把原始 message（可能带
  // 绝对路径/内部标识）喂给模型；状态码必须带上（模型据此区分「参数错」与「写冲突」）。
  assert.match(String(errTool), /^list failed \(500\): internal error \(details in the dsh server log\)$/)
})

// ── 0.5.4 P0 回归：system/message 必须带正 turn/step（0.2.0 v4 准入收紧，
//    缺字段 → 持久层 encodeEventBatch 未捕获 → **整个 dsh 进程 exit=1**）────
test('applySurfaceReplace/applyRestore 附带正整数 turn/step（v4 准入）', async () => {
  const { applySurfaceReplace, deriveTurnStep } = await import('../src/ops-core.js');
  const appended = [];
  const fakeSession = { append: (type, data, opts) => { appended.push({ type, data, opts }); return { seq: 999 }; } };
  // 1) deriveTurnStep：尾部回溯 / 兜底
  assert.deepEqual(deriveTurnStep([{ data: { turn: 7, step: 3 } }]), { turn: 7, step: 3 });
  assert.deepEqual(deriveTurnStep([{ data: {} }, { data: { turn: 2, step: 5 } }]), { turn: 2, step: 5 });
  assert.deepEqual(deriveTurnStep([]), { turn: 1, step: 1 });
  assert.deepEqual(deriveTurnStep(undefined), { turn: 1, step: 1 });
  // 2) revert/delete 通知
  applySurfaceReplace(fakeSession, 10, 20, [10], '[消息回滚] x', { turn: 9, step: 4 });
  assert.equal(appended[0].type, 'system/message');
  assert.ok(appended[0].data.turn > 0 && Number.isInteger(appended[0].data.turn), 'data.turn 正整数');
  assert.ok(appended[0].data.step > 0 && Number.isInteger(appended[0].data.step), 'data.step 正整数');
  assert.ok(typeof appended[0].data.message.id === 'string' && appended[0].data.message.id.length > 0, 'message.id 非空字符串（v4 准入第 3 关）');
  // 无坐标参数时兜底 1/1（调用方漏传不致崩）
  applySurfaceReplace(fakeSession, 10, 20, [10], 'x2');
  assert.ok(appended[1].data.turn >= 1 && appended[1].data.step >= 1);
  // 3) restore 通知（plan.turnStep）
  applyRestore(fakeSession, {
    restoreSeq: 5, startSeq: 1, endSeq: 3, skipped: 0, turnStep: { turn: 12, step: 6 },
    replayable: [{ type: 'user/message', role: 'user', text: 'hi' }],
  });
  // 0.40.0：notice 在重放之后（索引 3：replay + notice = 2 条）
  const notice = appended[appended.length - 1];
  assert.equal(notice.type, 'system/message');
  assert.equal(notice.data.turn, 12);
  assert.equal(notice.data.step, 6, '无 advance 时 notice 的 step 与重放同一步');
});

// 0.5.6 回归：空可重放区间 → 优雅停用而非 409（dock 死按钮修复）
test('planRestore 空可重放区间返回空计划；旧基线发停用 notice', async () => {
  const { planRestore } = await import('../src/ops-core.js');
  // 事件流：startSeq..endSeq 内只有一条 tool 事件（非 user/assistant）
  const events = [
    { seq: 1, type: 'system/message', data: { turn: 1, step: 1, message: {} } },
    { seq: 8, type: 'tool/result', data: { message: {} } },
    { seq: 9, type: 'system/message', data: { turn: 1, step: 2, opsMarker: 'message-ops/v1', message: {} },
      surfaceOp: { op: 'replace', startSeq: 8, endSeq: 8 } },
  ];
  const plan = planRestore(events, 9);
  assert.equal(plan.replayable.length, 0, '无可重放');
  assert.equal(plan.startSeq, 8);
  const appended = [];
  const fakeSession = { append: (type, data, opts) => { appended.push({ type, data, opts }); return { seq: 42 }; } };
  const out = applyRestore(fakeSession, plan);
  assert.equal(out.restoredCount, 0);
  // notice 停用 + restoresSeq 指向标记（dock 由此移除该行）
  assert.equal(appended.length, 1, '只发 notice');
  assert.equal(appended[0].data.restoresSeq, 9);
  assert.deepEqual(appended[0].data.message.content, [], '正文在 data.text，content 必须为空');
  assert.match(appended[0].data.text, /无可重放/);
  assert.ok(appended[0].data.turn > 0 && appended[0].data.message.id, 'v4 准入字段齐');
});

// ── 0.5.7 磁盘路径回归：字段镜像引擎金标准 + 计划语义一致 ──────────────────
test('磁盘计划/构建器：可见节点剔除遮蔽、marker 字段逐项镜像金标准', async () => {
  const core = await import('../src/ops-core.js');
  // 事件流：user10 → assistant11 → step/end12（非节点）→ 既有标记 13 遮蔽 11
  const events = [
    { type: 'user/message', seq: 10, data: { message: { role: 'user', content: [] } } },
    { type: 'assistant/message', seq: 11, data: { message: { role: 'assistant', content: [] } } },
    { type: 'step/end', seq: 12, data: {} },
    { type: 'system/message', seq: 13, data: { turn: 1, step: 1, message: {} },
      surfaceOp: { op: 'replace', startSeq: 11, endSeq: 11 }, sourceEventSeqs: [11] },
    { type: 'user/message', seq: 14, data: { message: { role: 'user', content: [] } } },
  ];
  // 可见节点 = [10, 14]（11 已遮蔽；12 非 message；13 是标记本身也是 system 可见）
  const nodes = core.diskVisibleNodes(events);
  assert.deepEqual(nodes, [10, 13, 14], '剔除遮蔽 + 只取 message 类: ' + JSON.stringify(nodes));
  // revert at 14 → 遮蔽 [14]（末尾）
  const plan = core.planRevertFromEvents(events, 14);
  assert.deepEqual(plan.shadowedSeqs, [14]);
  assert.equal(plan.endSeq, 14);
  // revert at 10 → 遮蔽 [10, 13, 14]
  const plan2 = core.planRevertFromEvents(events, 10);
  assert.deepEqual(plan2.shadowedSeqs, [10, 13, 14]);
  // 不可见 seq → 409
  assert.throws(() => core.planRevertFromEvents(events, 11), (e) => e.status === 409);
  // nextSeq
  assert.equal(core.nextSeqFrom(events), 15);
  // marker 构建器字段镜像（对照引擎金标准形状）
  const ev = core.buildMarkerEvent({
    seq: 15, time: 1791105740958, turnStep: { turn: 9, step: 6 }, text: 'x',
    startSeq: 14, endSeq: 14, shadowedSeqs: [14],
  });
  assert.deepEqual(Object.keys(ev), ['type', 'seq', 'time', 'data', 'sourceEventSeqs', 'surfaceOp'], '根键序镜像');
  assert.equal(ev.type, 'system/message');
  assert.equal(ev.data.turn, 9);
  assert.equal(ev.data.step, 6);
  assert.ok(ev.data.message.id.length > 0);
  assert.equal(ev.data.message.role, 'system');
  // 0.33.0（宿主 P0）：正文不得进 content（宿主会当系统提示更新），改放 data.text。
  assert.deepEqual(ev.data.message.content, []);
  assert.equal(ev.data.text, 'x');
  assert.equal(ev.data.opsMarker, 'message-ops/v1');
  assert.deepEqual(ev.sourceEventSeqs, [14]);
  assert.deepEqual(ev.surfaceOp, { op: 'replace', startSeq: 14, endSeq: 14 });
  assert.equal(Object.keys(ev.surfaceOp).length, 3, 'replace op 恰好 3 键（引擎 isReplaceOp）');
  // restore notice + replay 镜像
  const nt = core.buildRestoreNoticeEvent({ seq: 16, time: 2, turnStep: { turn: 9, step: 6 }, text: 'n', restoreSeq: 13 });
  assert.equal(nt.surfaceOp, 'append');
  assert.equal(nt.data.restoresSeq, 13);
  const rp = core.buildReplayEvent({ seq: 17, time: 3, turnStep: { turn: 3, step: 7 }, item: { type: 'user/message', role: 'user', text: 'hi' } })
  assert.equal(rp.surfaceOp, 'append')
  // 0.8.1 P0 修正：user/message 本体摊在 data 上（不是 data.message）
  assert.equal(rp.data.role, 'user')
  assert.deepEqual(rp.data.content, [{ type: 'text', text: 'hi' }]) // 0.6.0 无前缀
  assert.ok(!('message' in rp.data), 'user/message 不双重包裹')
  // 0.27.0：重放的用户消息必须保持 kind:'user'。宿主 messageDefinition 只把
  // kind==='user' 渲染成用户气泡，plugin:<name> 会被降级成 context 注入
  // （真机实测：恢复后提问整段不可见）。副本身份用 replayedFrom 自识别。
  assert.equal(rp.data.source.kind, 'user', '重放用户消息必须仍是 user source（否则界面上不可见）')
  assert.equal(rp.data.source.replayedFrom, null, '无原 seq 时显式落 null（仍算重放，不会被当成真实输入）')
  // assistant 必须带**打开的**坐标，且不是写死的 1/1
  const rp2 = core.buildReplayEvent({ seq: 18, time: 4, turnStep: { turn: 3, step: 7 }, item: { type: 'assistant/message', role: 'assistant', text: 'yo', source: { kind: 'model', provider: 'test', model: 'test' } } })
  assert.equal(rp2.data.turn, 3, 'replayed assistant must use the open turn')
  assert.equal(rp2.data.step, 7, 'replayed assistant must use the open step')
  assert.equal(rp2.data.message.role, 'assistant')
  assert.deepEqual(rp2.data.message.source, { kind: 'model', provider: 'test', model: 'test' }, 'must preserve the original model source')
  // v3 目标日志：user/message 同样用 kind:'user'（v3 只对 system/message 强制 plugin kind）
  const rp3 = core.buildReplayEvent({ seq: 20, time: 6, version: 3, turnStep: { turn: 1, step: 1 }, item: { type: 'user/message', role: 'user', text: 'v3' } })
  assert.equal(rp3.data.source.kind, 'user', 'v3 的 user/message 允许 user source')
  assert.equal(rp3.data.source.replayedFrom, null)
  // 缺 turnStep 必须抛错，绝不静默落 1/1
  assert.throws(() => core.buildReplayEvent({ seq: 19, time: 5, item: { type: 'assistant/message', role: 'assistant', text: 'z' } }), (e) => e.status === 500)
});


test('alignLiveTurnCursor：只推进 idle agent 的 lastTurn，不碰 running/已领先游标', async () => {
  const { alignLiveTurnCursor } = await import('../src/ops-core.js');
  const phases = [];
  const agent = { phase: { kind: 'idle', lastTurn: 4 }, setPhase(p) { phases.push(p); this.phase = p; } };
  const ctx = { agents: { get: () => agent } };
  assert.equal(alignLiveTurnCursor(ctx, { id: 's1' }, 5), true);
  assert.deepEqual(phases, [{ kind: 'idle', lastTurn: 5 }]);
  assert.equal(alignLiveTurnCursor(ctx, { id: 's1' }, 5), false);
  const running = { phase: { kind: 'running', turn: 6, step: 1, abort: {} }, setPhase() { throw new Error('must not run'); } };
  assert.equal(alignLiveTurnCursor({ agents: { get: () => running } }, { id: 's2' }, 7), false);
});
