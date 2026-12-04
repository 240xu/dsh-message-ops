/**
 * 0.68.4（冷启动审计 D7）· 数据目录「形状被篡改」必须是可操作的 4xx。
 *
 * 实测过的三种形态：`message-ops` 被换成普通文件（ENOTDIR）、`prefs.json` 是目录
 * （EISDIR）、要建目录处已有文件（EEXIST）。旧实现统一落 500「internal error」——
 * 用户既不知道是什么问题也没有下一步。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { storageError, writeFailureError } from '../src/errors.js'

const code = (c, msg = c) => Object.assign(new Error(msg), { code: c })

test('EEXIST / EISDIR / ENOTDIR / ELOOP → 409 且文案说清期望形状', () => {
  for (const c of ['EEXIST', 'EISDIR', 'ENOTDIR', 'ELOOP']) {
    const err = storageError('save the UI preference', 'the preference file', code(c))
    assert.equal(err.status, 409, c + ' 必须 409')
    assert.match(String(err.message), new RegExp(c), '必须带原始错误码（便于排障）')
    assert.match(String(err.message), /remove or rename the conflicting entry/, '必须给下一步')
  }
})

test('权限族仍是 403、磁盘满仍是 507 —— 新分支不得抢走它们', () => {
  for (const c of ['EACCES', 'EPERM', 'EROFS']) {
    assert.equal(storageError('read the trash', 'the trash directory', code(c)).status, 403, c)
  }
  for (const c of ['ENOSPC', 'EDQUOT']) {
    assert.equal(storageError('write the session log', 'the session log', code(c)).status, 507, c)
  }
})

test('未知错误码仍落 500（不把真故障伪装成用户可修）', () => {
  assert.equal(storageError('read', 'the thing', code('EWHATEVER')).status, 500)
})

test('写路径同族：形状冲突 → 409 且明确「日志未改动」', () => {
  const err = writeFailureError('revert', code('ENOTDIR'))
  assert.equal(err.status, 409)
  assert.match(String(err.message), /the session log is unchanged/, '必须明确数据安全')
})
