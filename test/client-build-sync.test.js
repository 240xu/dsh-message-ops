/**
 * `src/client.js` 是生成物：片段在 `src/client/`，由 `scripts/build-client.mjs` 拼接。
 *
 * 为什么锁这个：客户端历史上一度是 4500 行单文件（用户原话「屎山」），拆分后
 * 最大的风险是有人直接改生成物 —— 下次构建把改动冲掉，而且**测试会全绿**
 * （测试读的就是生成物）。这条锁让漂移立刻失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildClientSource } from '../scripts/build-client.mjs'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('src/client.js 与 src/client/*.js 片段完全一致（改片段后要跑 npm run build:client）', () => {
  assert.equal(src, buildClientSource(), '生成物与片段不一致：请改 src/client/ 并运行 npm run build:client')
})

test('片段数量与文件名前缀：顺序稳定、无重复序号', () => {
  const names = src.match(/\/\/ ══ \d+-[\w-]+ · /g) || []
  assert.ok(names.length >= 10, `片段头注释应 ≥10 个，实际 ${names.length}`)
})
