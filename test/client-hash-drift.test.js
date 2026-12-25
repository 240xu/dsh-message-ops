/**
 * 0.48.1（社区 issue #1/#7/#9/#10 · PR #11）：动作行 CSS Module 哈希漂移兜底。
 *
 * 宿主类名恒为 `<6 位 base36>_actions`，换构建后写死的 `xzv4MW_actions` 会 0 命中；
 * 旧实现在每条消息下新建自建行 → 悬停/滚动时反复注入（「成排空白消息」/「一列回滚按钮」）。
 * 现在：精确 hash 优先，失配时按**形状**复用宿主动作行，且只有一处会建自建行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** 从打包后的 client.js 中抽取一段以 `anchor` 开头的块（花括号配平）。 */
function blockAt(source, anchor) {
  const start = source.indexOf(anchor)
  assert.notEqual(start, -1, '找不到代码块: ' + anchor)
  const from = source.indexOf('{', start)
  let depth = 0
  for (let i = from; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error('块未配平: ' + anchor)
}

const hostClsSrc = blockAt(src, 'const HOST_CLS = ')
// 0.54.0：`hostActionsClockSeen` / `isCredibleActionsRow` 是箭头函数（首个 `{` 在下一个
// 函数里），不能用花括号配平抽块 —— 按锚点切片。
const credSrc = src.slice(src.indexOf('const hostActionsClockSeen = '), src.indexOf('const actionsRowsIn = '))
const helpersSrc =
  blockAt(src, 'const isHostActionsRow = ') + '\n' + credSrc + '\n' + blockAt(src, 'const actionsRowsIn = ')
const ensureHostSrc = blockAt(src, 'var ensureActionsHost = ')

function loadHelpers() {
  const factory = new Function(
    hostClsSrc + '\n' + helpersSrc + '\nreturn { HOST_CLS, isHostActionsRow, isCredibleActionsRow, actionsRowsIn }',
  )
  return factory()
}

test('形状正则能覆盖当前快照里的 hash（兜底不是死配置）', () => {
  const { HOST_CLS } = loadHelpers()
  assert.ok(HOST_CLS.actionsShape.test(HOST_CLS.actions), 'actionsShape 必须匹配 HOST_CLS.actions')
  // 真实出现过的两种构建
  assert.ok(HOST_CLS.actionsShape.test('1KfHza_actions'), '0.2.2-rc.5 Desktop 的 hash 必须命中')
  assert.ok(HOST_CLS.actionsShape.test('xzv4MW_actions'), '0.2.3 web 的 hash 必须命中')
  // 宿主 CSS module 的 hash 字符集含 `-`（0.2.3 实测：`hHd-Xa_*` / `l_V-RG_*`）
  assert.ok(HOST_CLS.actionsShape.test('hHd-Xa_actions'), '带连字符的 hash 必须命中（宿主真实字符集）')
  // 不该误命中：包含 _actions 子串但不是 6 位前缀
  const { isHostActionsRow } = loadHelpers()
  for (const cls of [
    '_group_actions',
    'n_file_actions',
    'my-group_actions',
    'ab_cd_actions',
    'mopsUserActionsRow',
    'actions',
    'X_actions',
    '1234567_actions',
  ]) {
    assert.equal(isHostActionsRow({ nodeType: 1, getAttribute: () => cls }), false, '不得误判: ' + cls)
  }
  assert.equal(isHostActionsRow({ nodeType: 1, getAttribute: () => 'msgRow_7c1 8leB5q_actions' }), true)
})

test('用户行形状（*_userRow）用整段 token 比对：覆盖漂移 hash，不误命中子串', () => {
  const factory = new Function(
    hostClsSrc + '\n' + blockAt(src, 'const isHostUserRow = ') + '\nreturn { HOST_CLS, isHostUserRow }',
  )
  const { HOST_CLS, isHostUserRow } = factory()
  assert.ok(HOST_CLS.userRowShape.test(HOST_CLS.userRow), 'userRowShape 必须匹配 HOST_CLS.userRow')
  for (const cls of ['1KfHza_userRow', 'hHd-Xa_userRow']) {
    assert.equal(isHostUserRow({ nodeType: 1, getAttribute: () => cls }), true, '漂移 hash 必须命中: ' + cls)
  }
  for (const cls of ['foo_userRowBar', 'mopsUserActionsRow', 'userRow', '_userRow', 'Sixlwa_userRows']) {
    assert.equal(isHostUserRow({ nodeType: 1, getAttribute: () => cls }), false, '不得误命中: ' + cls)
  }
})

test('actionsRowsIn：精确 hash 排在前，形状兜底随后，去重', () => {
  const { actionsRowsIn } = loadHelpers()
  const exact = { nodeType: 1, getAttribute: () => 'xzv4MW_actions', id: 'exact' }
  const drifted = { nodeType: 1, getAttribute: () => 'q1w2e3_actions', id: 'drifted' }
  const noise = { nodeType: 1, getAttribute: () => '_group_actions', id: 'noise' }
  const root = {
    querySelectorAll: sel => {
      if (sel === '[class*="xzv4MW_actions"]') return [exact]
      if (sel === '[class*="_actions"]') return [drifted, exact, noise]
      return []
    },
  }
  const rows = actionsRowsIn(root)
  assert.deepEqual(rows.map(r => r.id), ['exact', 'drifted'], '精确优先 + 形状兜底 + 去重 + 噪声剔除')
})

test('ensureActionsHost：hash 漂移时复用宿主动作行，不新建自建行', () => {
  const { HOST_CLS } = loadHelpers()
  const created = []
  const document = {
    createElement: () => {
      const el = { className: '', nodeType: 1, children: [], get classNameValue() { return this.className } }
      created.push(el)
      return el
    },
  }
  const makeBlock = rows => ({
    appended: [],
    querySelector: () => null, // 精确 hash 0 命中
    querySelectorAll: () => rows,
    appendChild(el) {
      this.appended.push(el)
      return el
    },
  })
  const helpers = loadHelpers()
  const impl = new Function('document', 'HOST_CLS', 'isHostActionsRow', 'isCredibleActionsRow', ensureHostSrc + '\nreturn ensureActionsHost')(
    document,
    HOST_CLS,
    helpers.isHostActionsRow,
    helpers.isCredibleActionsRow,
  )
  // ① 漂移行存在 → 复用，且不创建任何元素
  const driftedRow = { nodeType: 1, getAttribute: () => 'msgRow_7c1 mW1xQ2_actions', children: [] }
  const b1 = makeBlock([driftedRow])
  const r1 = impl(b1)
  assert.equal(r1.host, driftedRow, 'hash 漂移时必须复用形状匹配到的宿主动作行')
  assert.equal(r1.created, false)
  assert.equal(created.length, 0, '不得新建自建行')
  assert.equal(b1.appended.length, 0)
  // ② 连漂移行都没有 → 建且只建一行，第二次调用复用同一行（幂等）
  const b2 = makeBlock([])
  const r2 = impl(b2)
  assert.equal(r2.created, true)
  assert.equal(created.length, 1, '只能建一个宿主行')
  b2.querySelector = sel => (String(sel).indexOf('mopsUserActionsRow') !== -1 ? created[0] : null)
  const r3 = impl(b2)
  assert.equal(r3.host, created[0], '第二次必须复用自建行')
  assert.equal(r3.created, false)
  assert.equal(created.length, 1)
})

test('ensureUserActions 只在一处建行（回滚按钮与铅笔共用宿主）', () => {
  // 静态不变量：`document.createElement('div')` + className mopsUserActionsRow 只出现在
  // ensureActionsHost 一处；两个按钮工厂都通过它拿 host（旧实现各自建一行 → 撑裂行高）。
  // 0.49.0（test-quality）：旧断言 `assert.ok(factoryCalls >= 0)` 恒真 ——
  // 两个按钮工厂各自调 ensureActionsHost，ensureUserActions 块里 count 恒为 0。
  // 改成点名两个工厂都必须走共享的宿主行工厂（删掉任一调用即红）。
  const ensureBtnSrc = blockAt(src, 'var ensureBtn =')
  const ensureEditBtnSrc = blockAt(src, 'var ensureEditBtn =')
  assert.ok(ensureBtnSrc && ensureEditBtnSrc, '找不到 ensureBtn / ensureEditBtn')
  assert.match(ensureBtnSrc, /ensureActionsHost\(block\)/, '回撤按钮必须走共享的宿主行工厂')
  assert.match(ensureEditBtnSrc, /ensureActionsHost\(block\)/, '铅笔按钮必须走共享的宿主行工厂')
  const createCount = (src.match(/createElement\('div'\)/g) || []).length
  const selfRowCreate = src.split('\n').filter(line => /className\s*=\s*'mopsUserActionsRow'/.test(line)).length
  assert.equal(selfRowCreate, 1, '自建动作行只允许一处创建（实际 ' + selfRowCreate + ' 处；createElement(div) 全局 ' + createCount + '）')
})


test('0.54.0：形状兜底要求 data-clock（0.2.3 有多条 *_actions，助手侧/代码块行不该被认）', () => {
  const { isCredibleActionsRow } = loadHelpers()
  // 带 data-clock 的宿主页面：只有用户消息动作行带该属性
  const hostRoot = { querySelector: sel => (sel === '[data-clock]' ? { nodeType: 1 } : null) }
  const withClock = { nodeType: 1, getAttribute: name => (name === 'class' ? 'AbCdEf_actions' : name === 'data-clock' ? 'start' : null) }
  const withoutClock = { nodeType: 1, getAttribute: name => (name === 'class' ? 'TS9iAW_actions' : null) }
  assert.equal(isCredibleActionsRow(withClock, hostRoot), true, '用户动作行（有 data-clock）必须可信')
  assert.equal(isCredibleActionsRow(withoutClock, hostRoot), false, '助手侧动作行（无 data-clock）必须被排除')

  // 老宿主（0.2.2-rc.5）：整页都没有 data-clock → 退回纯形状匹配，不能把旧宿主判死
  const oldHostRoot = { querySelector: () => null }
  assert.equal(isCredibleActionsRow(withoutClock, oldHostRoot), true, '老宿主无该属性时必须退回形状匹配')
  // 非动作行的形状依然不认
  const notActions = { nodeType: 1, getAttribute: name => (name === 'class' ? 'xzv4MW_msgRow' : null) }
  assert.equal(isCredibleActionsRow(notActions, oldHostRoot), false)
})
