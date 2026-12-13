/**
 * 0.74.0 · 会话删除入口收口：message-ops 不再贡献侧栏删除项 / 设置分区。
 *
 * 0.67.0 曾同时维护两条路径（宿主的 `contextMenus` 官方 seam + 自绘 DOM 兜底），
 * 0.73.0 又加了 message-ops 自己的设置分区。两者都已由 dsh-session-delete/
 * dsh-session-manager 接管，本用例锁死「不再注册、不再注入」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-65656565-1111-4222-8333-444455556666'
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })

test('apply 不再注册 contextMenus 会话贡献，也不再注册设置分区', async () => {
  const registrations = []
  const h = mountClient(src, {
    fetch: okFetch,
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
    assert.equal(registrations.length, 0, 'message-ops 不得再注册 contextMenus 删除项')
    assert.equal(h.slots.has('message-ops-settings'), false, '设置分区已移交给 dsh-session-manager')
  } finally {
    h.dispose()
  }
})

test('打开会话行菜单也不再注入自绘删除项（无侧栏安装记录）', async () => {
  const h = mountClient(src, { fetch: okFetch })
  try {
    const body = h.document.body
    const menu = h.document.createElement('div')
    menu.setAttribute('role', 'menu')
    body.appendChild(menu)
    const row = h.document.createElement('div')
    row.className = 'sessionRow menuOpen'
    row.setAttribute('data-row-key', 'session:' + SID)
    body.appendChild(row)
    if (typeof h.document._flushMutations === 'function') {
      h.document._flushMutations([{ type: 'childList', addedNodes: [menu] }])
    }
    await new Promise(r => setTimeout(r, 20))
    assert.equal(h.document.body.querySelectorAll('[data-dsh-message-ops-delete]').length, 0)
    assert.equal(h.g.window.__dshMessageOpsSidebarInstalled, undefined, '侧栏观察器/安装记录已随入口删除')
  } finally {
    h.dispose()
  }
})

test('代码级合并：session-manager / session-delete 客户端的槽在同一模块内注册', () => {
  const h = mountClient(src, { fetch: okFetch })
  try {
    assert.equal(h.slots.has('session-manager'), true, '设置「会话管理」分区必须由本模块注册')
    assert.equal(h.slots.has('session-delete'), true, '侧栏删除菜单必须由本模块注册')
    assert.equal(h.slots.has('session-delete-dialog'), true, '删除确认弹窗必须由本模块注册')
  } finally {
    h.dispose()
  }
})
