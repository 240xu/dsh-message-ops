/**
 * 0.79.1 · 视觉审计回归锁。
 *
 * 真机浅色主题 `--dsw-alias-label-tertiary` 为 #81858c（对白底 3.71:1），
 * 10–13px 的元信息/提示文字低于 WCAG AA 4.5:1。审计把面板、内联编辑、
 * 回撤贴条与合并设置页里承担信息的小字统一升到 `label-secondary`（#61666b，5.8:1）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSource } from './_source.js'

const src = readSource()

const TEXT_RULES = [
  'mopsIeHint',
  'mopsRdPreview',
  'mopsRdDiscardLink',
  'ssm-search::placeholder',
  'ssm-count',
  'ssm-groupCount',
  'ssm-rowSub',
  'ssm-time',
  'ssm-detailLabel',
  'ssm-agentToolsHint',
  'ssm-toggleDetail',
  'ssm-toggleState',
  'ssm-hint',
  'ssm-empty',
  'sdel-metaLabel',
]

test('浅色主题信息小字：统一 label-secondary，不回落 label-tertiary', () => {
  for (const cls of TEXT_RULES) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const rule = src.match(new RegExp('\\.' + escaped + '\\{[^}]*\\}'))?.[0] || ''
    assert.ok(rule, `找不到 .${cls} 的样式规则`)
    assert.match(rule, /var\(--dsw-alias-label-secondary,#61666b\)/, `.${cls} 必须使用 label-secondary (#61666b)`)
    assert.doesNotMatch(rule, /label-tertiary/, `.${cls} 不得使用 label-tertiary`)
  }
})
