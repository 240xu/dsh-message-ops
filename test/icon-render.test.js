import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function block(startMarker, endMarker = '\n    }') {
  const start = src.indexOf(startMarker)
  assert.ok(start >= 0, `找不到 ${startMarker}`)
  return src.slice(start, src.indexOf(endMarker, start))
}

test('侧栏删除图标不得在任何 innerHTML 里手写（必须走 trashIconMarkup）', () => {
  // 其它图标（如重试）自带 stroke，不在本规则范围内；这里只钉删除图标的唯一来源。
  const sites = [...src.matchAll(/innerHTML\s*=\s*([\s\S]{0,120})/g)]
  const handWritten = sites.filter(
    m => !m[1].startsWith('trashIconMarkup') && m[1].includes('M5.5 4.5h5M3.5 4.5h9M4.5'))
  assert.equal(handWritten.length, 0,
    `删除 path 被手写进 innerHTML ${handWritten.length} 次，应改用 trashIconMarkup`)
  assert.match(src, /item\.innerHTML = trashIconMarkup\(16\)/, '侧栏菜单项必须用工厂')
})

test('其它图标若含零宽线段，必须带 stroke（回归防线）', () => {
  for (const m of src.matchAll(/innerHTML\s*=\s*'([^']*<svg[^']*)'/g)) {
    const html = m[1]
    if (!/[vhVH][-\d.]/.test(html)) continue
    assert.ok(html.includes('stroke'), '含零宽线段的 innerHTML 图标缺 stroke：' + html.slice(0, 60))
  }
})

test('trashIconMarkup 生成的标记必须带 stroke 且 fill:none', () => {
  // 0.62.0：侧栏菜单项换成「删除会话」，图标工厂随之换成 trashIconMarkup。
  const body = block('function trashIconMarkup')
  assert.match(body, /stroke="currentColor"/, '缺 stroke → 图标不可见')
  assert.match(body, /fill="none"/, 'fill 必须 none')
  assert.match(body, /stroke-linecap="round"/)
  assert.match(body, /stroke-linejoin="round"/)
  assert.doesNotMatch(body, /fill="currentColor"/, '描边几何不能用 fill 上色')
})

test('trashIconMarkup 是删除几何的唯一入口（分叉图标已随侧栏改造删除，0.62.0）', () => {
  // 0.62.0：侧栏菜单项由「消息操作」换成「删除会话」，分叉图标失去唯一消费方，
  // 常量与工厂一并删除（留着就是死代码），删除图标工厂成为新的唯一入口。
  assert.match(src, /const TRASH_PATH\s*=\s*'M5\.5 4\.5h5/, 'TRASH_PATH 必须存在且为原始 path')
  assert.doesNotMatch(src, /BRANCH_PATHS/, '旧的分叉常量 BRANCH_PATHS 必须彻底移除')
  assert.doesNotMatch(src, /function BranchIcon\(/, 'React 组件 BranchIcon 必须已删（0 处渲染）')
  assert.doesNotMatch(src, /function branchIconMarkup/, '分叉图标工厂已无消费方，必须删除')
  const markup = block('function trashIconMarkup')
  assert.ok(markup.includes('TRASH_PATH'), 'markup 生成器必须引用唯一常量')
})

test('不得留下 d="undefined" 的隐患：所有拼接 path 的变量都必须已定义', () => {
  // 抓出所有 `" + VAR + "` 形式注入到 path d 属性的变量名
  const injected = [...src.matchAll(/<path d="' \+ (\w+) \+ '"/g)].map(m => m[1])
  for (const name of new Set(injected)) {
    assert.ok(new RegExp(`const ${name}\\s*=`).test(src), `注入的 ${name} 未定义 → d="undefined"`)
  }
  // 旧回归形态：直接用已改名的 BRANCH_PATHS[0] 拼进 innerHTML
  assert.doesNotMatch(src, /BRANCH_PATHS\[0\]/, '禁止再引用旧名')
})

test('图标不得使用零宽线段却只填色（几何契约）', () => {
  // 删除图标的 trash path 含 `M5 4.5v8` 这类零宽线段：只用 fill 渲染会整条消失。
  const ICON = 'M5 4.5v8a.5.5'
  assert.ok(src.includes(ICON) || src.includes('M5 4.5v8a.5.5 0 0 1-.5.5h-.5'), 'path 数据应存在')
  const strokeCount = (src.match(/stroke\w*[=:]\s*['"]?currentColor|stroke="currentColor"/g) || []).length
  assert.ok(strokeCount >= 1, `stroke 声明只有 ${strokeCount} 处，图标入口必须有`)
})
