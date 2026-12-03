/**
 * 0.67.0 · 删除会话菜单改用宿主官方 `contextMenus` seam。
 *
 * 为什么必须走官方：自绘 DOM 项挂在 `[role=menu]` 卡片外（拿不到 `.viewport` 的行几何），
 * 且会被注入到「先打开的那个菜单」；`danger:true` / `separatorBefore:true` 只有官方
 * 菜单才会渲染成红字 + 危险 hover + `role=separator`，并且「选中后宿主先关菜单再执行」。
 *
 * 本用例用假 ctx 提供 `contextMenus` 服务，断言：
 *   ① 注册的参数（target/order/danger/separatorBefore/icon/run）；
 *   ② 图标 keyed slot 注册；
 *   ③ 有官方服务时**不再**注入自绘 DOM 项。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-65656565-1111-4222-8333-444455556666'

test('官方 seam：注册一个 target=session 的 danger 项（红字/分隔符/危险 hover 由宿主渲染）', async () => {
  const registrations = []
  const slotRegistrations = []
  const h = mountClient(src, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    services: {
      contextMenus: {
        register: input => {
          registrations.push(input)
          return () => {}
        },
        resolve: () => ({ source: { getSnapshot: () => [] }, dispose() {}, ready: Promise.resolve(), select() {} }),
      },
    },
  })
  try {
    // mountClient 内部已经用 services 跑过 apply —— 注册是**同步**完成的，
    // 不需要 settle（settle 要求先 mount 一个组件）。
    assert.equal(registrations.length, 1, '必须注册一个菜单贡献')
    const reg = registrations[0]
    assert.equal(reg.id, 'message-ops.delete-session')
    assert.equal(reg.target, 'session', '必须挂在会话行菜单上（不是工作区/文件）')
    assert.ok(reg.order > 0, '必须有排序值，避免与官方项抢位')
    const actions = reg.resolve({ sessionId: SID, displayTitle: '并发生会话' })
    assert.equal(actions.length, 1, '只贡献一个项')
    const item = actions[0]
    assert.equal(item.danger, true, '必须是危险项（宿主据此渲染红字 + 危险 hover）')
    assert.equal(item.separatorBefore, true, '必须带分隔符（宿主渲染 role=separator）')
    assert.equal(item.afterContent, true, '必须排在官方内容之后（footer）')
    assert.deepEqual(item.icon, { key: 'message-ops.trash' }, '图标走 keyed slot，不在项里塞 SVG')
    assert.equal(typeof item.run, 'function', '必须有执行回调（宿主选中后先关菜单再 run）')
    assert.ok(String(item.label || '').length > 0, '必须带本地化标签')
  } finally {
    h.dispose()
  }
})

test('有官方服务时不得再注入自绘菜单项（避免两份删除项）', async () => {
  const h = mountClient(src, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    services: {
      contextMenus: { register: () => () => {} },
    },
  })
  try {
    const body = h.document.body
    const menu = h.document.createElement('div')
    menu.setAttribute('role', 'menu')
    body.appendChild(menu)
    const row = h.document.createElement('div')
    row.className = 'sessionRow menuOpen'
    row.setAttribute('data-row-key', 'session:' + SID)
    body.appendChild(row)
    h.document._flushMutations([{ type: 'childList', addedNodes: [menu] }])
    await new Promise(r => setTimeout(r, 20))
    assert.equal(
      body.querySelectorAll('[data-dsh-message-ops-delete]').length,
      0,
      '官方 seam 已接管时不得注入自绘项',
    )
  } finally {
    h.dispose()
  }
})
