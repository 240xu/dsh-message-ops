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
 * 生成客户端源码（纯函数，供构建与漂移测试共用）。
 * @returns {string} `src/client.js` 的完整内容
 */
export function buildClientSource() {
  const files = readdirSync(PARTS_DIR)
    .filter(name => name.endsWith('.js'))
    .sort()
  if (files.length === 0) throw new Error('src/client/ 下没有片段')
  const parts = files.map(name => {
    const text = readFileSync(join(PARTS_DIR, name), 'utf8').replace(/\n+$/u, '')
    if (text.trim() === '') throw new Error(`片段为空：${name}`)
    return text
  })
  return HEADER + parts.join('\n\n') + '\n' + FOOTER
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(OUTPUT, buildClientSource())
  process.stdout.write('built src/client.js from ' + readdirSync(PARTS_DIR).filter(n => n.endsWith('.js')).length + ' parts\n')
}
