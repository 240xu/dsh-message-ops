/**
 * 0.31.0 · 反馈通道的真执行锁。
 *
 * 背景：本机宿主 0.2.2-rc.5 的 `window.__dshDevkit` **是 undefined**（真机实测），
 * 而 `notifyDone` 只走 devkit → 所有回滚/恢复/编辑反馈在真实 UI 里都是**静默**的。
 * 现在 devkit 缺席时自绘 toast；这里锁住两条路径（宿主优先 / 自绘兜底）。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { withDom, loadPlugin } from './_dom.js'
import { quarantineTimers } from './_timers.js'

// 文件级定时器隔离：mount 时排出的 toast（3.5s）/ dock note（4s）定时器不是断言对象，
// 留着只会让测试进程等满 4s 才退出（实测每个文件白付 ~3.9s）。
let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
after(() => {
  fileTimers.restore()
})

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('devkit 缺席 → 自绘 toast 出现在 body 里（role=alert / status）', () => {
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    __test.notifyDone('已回滚', undefined)
    __test.notifyDone('恢复失败', 'error')
    const host = g.document.getElementById('dsh-message-ops-toasts')
    assert.ok(host, '必须创建 toast 容器（否则反馈全静默）')
    assert.equal(host.children.length, 2)
    assert.equal(host.children[0].getAttribute('role'), 'status')
    assert.equal(host.children[0].textContent, '已回滚')
    assert.equal(host.children[1].getAttribute('role'), 'alert', 'error 必须是 alert（读屏立即播报）')
    assert.ok(host.children[1].className.includes('err'))
    // 最多 3 条
    for (let i = 0; i < 5; i++) __test.notifyDone('第 ' + i + ' 条')
    assert.equal(host.children.length, 3, '同时最多 3 条，防止刷屏')
  })
})

test('宿主提供 devkit.toast 时优先用宿主（不创建自绘容器）', () => {
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    const calls = []
    g.window.__dshDevkit = { toast: (msg, opts) => calls.push([msg, opts && opts.kind]) }
    __test.notifyDone('宿主通道', 'warn')
    assert.deepEqual(calls, [['宿主通道', 'warn']])
    assert.equal(g.document.getElementById('dsh-message-ops-toasts'), null, '有宿主通道时不要叠一层自绘')
  })
})

test('空消息不进 toast（避免空气泡）', () => {
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    __test.notifyDone('')
    __test.notifyDone(null)
    assert.equal(g.document.getElementById('dsh-message-ops-toasts'), null)
  })
})
