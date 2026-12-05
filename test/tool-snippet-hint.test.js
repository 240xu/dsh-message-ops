/**
 * 0.72.0 · 工具行的列表摘要要能看出「工具在干什么」。
 *
 * 旧行为：`[tool] bash` —— 面板里一整列全是 `[tool] bash`，完全无法区分。
 * 新行为：带白名单实参摘要（command/query/url/file_path/pattern/path/name），
 * 单行化 + 截断 80 字符；**不做**通用 JSON 序列化（体积 + 可能带出密钥）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
const { listMessages } = await import('../src/session-file.js')

const snippetOf = data => listMessages([{ type: 'tool/call', seq: 3, time: 1, data }])[0].snippet

test('常见工具：命令/路径/查询都进摘要，空白被压成单行', () => {
  assert.equal(snippetOf({ name: 'bash', arguments: JSON.stringify({ command: 'ls  -la\n /tmp' }) }), '[tool] bash · ls -la /tmp')
  assert.equal(snippetOf({ name: 'read', arguments: JSON.stringify({ file_path: '/a/b.ts' }) }), '[tool] read · /a/b.ts')
  assert.equal(snippetOf({ name: 'websearch', arguments: { query: 'dsh plugin' } }), '[tool] websearch · dsh plugin')
  assert.equal(snippetOf({ name: 'grep', arguments: JSON.stringify({ pattern: 'TODO' }) }), '[tool] grep · TODO')
})

test('实参是字符串形态的 JSON（旧格式）也能解析', () => {
  assert.equal(snippetOf({ name: 'bash', arguments: '{"command":"echo hi"}' }), '[tool] bash · echo hi')
})

test('超长实参截断到 80 字符并加省略号（列表不被一行撑爆）', () => {
  const long = 'x'.repeat(500)
  const out = snippetOf({ name: 'bash', arguments: JSON.stringify({ command: long }) })
  assert.match(out, /^\[tool\] bash · x{79}…$/)
  assert.ok(out.length <= 100)
})

test('没有可读实参 / 实参非法：退回 `[tool] <name>`，不抛错', () => {
  assert.equal(snippetOf({ name: 'bash' }), '[tool] bash')
  assert.equal(snippetOf({ name: 'bash', arguments: 'not json' }), '[tool] bash')
  assert.equal(snippetOf({ name: 'bash', arguments: JSON.stringify({ unrelated: 1 }) }), '[tool] bash')
  // 不可见实参（只读白名单之外的字段）也不泄漏
  assert.doesNotMatch(snippetOf({ name: 'bash', arguments: JSON.stringify({ apiKey: 'sk-secret' }) }), /sk-secret/)
})
