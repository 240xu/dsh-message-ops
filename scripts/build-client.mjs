#!/usr/bin/env node
/**
 * 把 `src/client/*.js` 的有序片段拼成宿主可加载的**单文件**客户端 `src/client.js`。
 *
 * 为什么还要单文件：宿主 client-modules 只加载一个模块文件（`window.__ModuleLoader__.load`
 * 一次调用），没有多文件入口；而按功能分文件是本仓库可维护性的硬需求。
 * 折中：片段全部是**同一个 factory 闭包里的顺序代码**（没有 import/export，共享作用域），
 * 由本脚本按文件名排序拼接 —— 零打包器、零运行时开销、产物可逐字节复现。
 *
 * 约定：
 *   · 只改 `src/client/` 下的片段；`src/client.js` 是生成物，`test/client-build-sync.test.js`
 *     会在漂移时失败。
 *   · 片段缩进保持 factory 体内的 4 空格；文件名前缀决定顺序（00、10、20…）。
 *   · 片段之间不得互相 `import`：它们本来就在同一个闭包里。
 *
 * 用法：npm run build:client（prepack 也会自动跑）。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const PARTS_DIR = join(ROOT, 'src', 'client')
export const OUTPUT = join(ROOT, 'src', 'client.js')
export const MERGED_PART = join(PARTS_DIR, '86-merged-clients.js')
export const MERGED_SOURCES = [
  ['manager', join(ROOT, 'src', 'merged', 'manager', 'client.js'), '__mergedManagerClient'],
  ['delete', join(ROOT, 'src', 'merged', 'delete', 'client.js'), '__mergedDeleteClient'],
]

const HEADER = `/* global window, document, fetch, navigator */
/**
 * dsh-message-ops 客户端 —— **生成文件，勿直接编辑**。
 *
 * 源片段：src/client/*.js（按文件名排序，拼接进同一个 factory 闭包）。
 * 重新生成：npm run build:client（prepack 自动执行）。
 *
 * 结构：会话头部按钮 + 操作面板 + 用户消息动作行（回撤 / 编辑）+ 恢复贴条；
 * 日志 append-only，回撤靠 surface replace 遮蔽、恢复靠重放。
 */
window.__ModuleLoader__.load({
  id: '@240xu/dsh-message-ops',
  factory: require => {
`

const FOOTER = `  },
})
`

/**
 * 从合并进来的 manager/delete 浏览器源生成一个客户端片段。
 *
 * 这两个客户端原本是独立包的 `window.__ModuleLoader__.load(...)` 包装；合并后
 * 必须变成同一 factory 内的两个独立 IIFE，才能共享宿主注入的 `require` 而不
 * 互相污染作用域。生成物 `src/client/86-merged-clients.js` 由构建脚本重写，
 * 避免手工复制后源改动不生效。
 * @returns {string} 片段源码
 */
export function buildMergedClientsPart() {
  const parts = MERGED_SOURCES.map(([name, path, variable]) => {
    const text = readFileSync(path, 'utf8')
    const marker = 'factory: (require) => {'
    const start = text.indexOf(marker)
    if (start < 0) throw new Error(`找不到 ${name} client factory：${path}`)
    const bodyStart = start + marker.length
    const end = text.lastIndexOf('\n  },\n})')
    if (end < bodyStart) throw new Error(`找不到 ${name} client factory 结束：${path}`)
    const body = text.slice(bodyStart, end).replace(/\n+$/u, '')
    return `    // ── merged ${name} client plugin ──\n    const ${variable} = (() => {\n${body}\n    })()`
  })
  return `    // ══ 86-merged-clients · 会话管理 / 侧栏删除客户端（代码级并入 message-ops） ══\n${parts.join('\n\n')}\n`
}

/**
 * 生成客户端源码（纯函数，供构建与漂移测试共用）。
 * @returns {string} `src/client.js` 的完整内容
 */
export function buildClientSource() {
  const files = readdirSync(PARTS_DIR)
    .filter(name => name.endsWith('.js') && name !== '86-merged-clients.js')
    .sort()
  if (files.length === 0) throw new Error('src/client/ 下没有片段')
  const parts = files.map(name => {
    const text = readFileSync(join(PARTS_DIR, name), 'utf8').replace(/\n+$/u, '')
    if (text.trim() === '') throw new Error(`片段为空：${name}`)
    return { name, text }
  })
  // 合并客户端由 src/merged/*/client.js 现场生成；不读取磁盘上的 86 片段，
  // 否则源改了而生成物没重跑时会静默带旧 UI。
  parts.push({ name: '86-merged-clients.js', text: buildMergedClientsPart().replace(/\n+$/u, '') })
  parts.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  return HEADER + parts.map(part => part.text).join('\n\n') + '\n' + FOOTER
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(MERGED_PART, buildMergedClientsPart())
  writeFileSync(OUTPUT, buildClientSource())
  process.stdout.write('built src/client.js from ' + readdirSync(PARTS_DIR).filter(n => n.endsWith('.js')).length + ' parts\n')
}
