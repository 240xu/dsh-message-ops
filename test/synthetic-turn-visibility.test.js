import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client.js'), 'utf8')

function extractArrow(name) {
  const start = src.indexOf(`const ${name} =`)
  assert.ok(start >= 0, `找不到 ${name}`)
  const bodyStart = src.indexOf('{', src.indexOf('=>', start))
  let depth = 0
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1)
  }
  throw new Error(`${name} 函数体不完整`)
}

function fakeDocument() {
  const head = {
    children: [],
    appendChild(el) { this.children.push(el); el.parent = this },
  }
  return {
    head,
    getElementById(id) { return head.children.find((el) => el.id === id) || null },
    createElement() {
      return {
        id: '',
        textContent: '',
        remove() {
          const at = head.children.indexOf(this)
          if (at >= 0) head.children.splice(at, 1)
        },
      }
    },
  }
}

test('隐藏规则挂在取数路径（不依赖 dock 挂载）—— dock 卸载后旧合成 turn 不复活', () => {
  // 0.28.x 审计：这条规则原先只在 dock 组件里调用，dock 卸载时还主动清空 style，
  // 于是「刷新页面 / 标记已提交（dock 不渲染）」时旧合成 turn 的「Completed in 1s」又露出来。
  const fetchStart = src.indexOf('var fetchRows = (sidIn, opts) =>')
  assert.ok(fetchStart >= 0, '找不到 fetchRows')
  const adoptStart = src.indexOf('var adoptSurfaceRows =')
  assert.ok(adoptStart >= 0, '找不到 adoptSurfaceRows（0.59.0 取数路径的唯一落地点）')
  const adoptBlock = src.slice(adoptStart, fetchStart)
  assert.match(adoptBlock, /syncSyntheticTurnStyle\(/, '取数路径必须应用合成 turn 隐藏')
  const fetchBlock = src.slice(fetchStart, src.indexOf('// ═══ 0.9.1', fetchStart))
  assert.match(fetchBlock, /adoptSurfaceRows\(/, 'fetchRows 必须经由 adoptSurfaceRows（规则不在取数路径上就等于没挂）')
  assert.doesNotMatch(src, /syncSyntheticTurnStyle\(\[\]\)/, '不得在挂载/卸载时清空 style（会复活旧合成 turn）')
})

test('客户端按 syntheticTurn 隐藏旧/新合成 turn 的宿主过程行', () => {
  const doc = fakeDocument()
  const idLine = src.match(/const SYNTHETIC_TURN_STYLE_ID = '[^']+'/)[0]
  // 0.32.2 起规则带会话维度，状态变量与函数同处一个闭包；抽取时一并带上。
  const stateLine = 'let syntheticStyleSid = null'
  const factory = new Function('document', `${idLine}; ${stateLine}; ${extractArrow('syncSyntheticTurnStyle')}; return syncSyntheticTurnStyle`)
  const sync = factory(doc)

  sync([
    { syntheticTurn: true, turn: 121 },
    { syntheticTurn: true, turn: 123 },
    { syntheticTurn: false, turn: 5 },
  ])

  assert.equal(doc.head.children.length, 1)
  const css = doc.head.children[0].textContent
  assert.match(css, /data-chat-flow-kind="turn-process"\]\[data-chat-turn="121"\]/)
  assert.match(css, /data-chat-flow-kind="turn-process"\]\[data-chat-turn="123"\]/)
  assert.doesNotMatch(css, /data-chat-turn="5"/)

  sync([{ syntheticTurn: false, turn: 121 }])
  assert.equal(doc.head.children.length, 0)

  // 0.32.2：切会话必须丢弃上一个会话的 turn 号规则（turn 号每会话从 1 起，
  // 否则新会话同号 turn-process 行会被误藏到下一次取数）。
  sync([{ syntheticTurn: true, turn: 121 }], 'session-a')
  assert.match(doc.head.children[0].textContent, /data-chat-turn="121"/)
  sync([{ syntheticTurn: true, turn: 5 }], 'session-b')
  assert.equal(doc.head.children.length, 1, '旧会话规则必须被移除')
  assert.doesNotMatch(doc.head.children[0].textContent, /data-chat-turn="121"/)
  assert.match(doc.head.children[0].textContent, /data-chat-turn="5"/)
})
