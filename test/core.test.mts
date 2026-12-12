import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  claudePrompt, readTerminalPanel, replyFrame, stablePreview, TerminalDeliveryCheck,
  terminalPermissionMode, terminalTaskTree, type TerminalChatReadResult, type TerminalSubagent,
} from '../src/client.mts'

const rule = '─'.repeat(40)
const prompt = [rule, '❯ ', rule]
const user = { id: 'row', kind: 'user', text: 'Review' } as const

test('only an empty composer accepts a new paste', () => {
  assert.equal(claudePrompt(prompt), '')
  assert.equal(claudePrompt([rule, '❯ draft', rule]), 'draft')
  assert.equal(claudePrompt([...prompt, 'Enter to confirm']), null)
  assert.equal(claudePrompt(null), null)
})

test('a stable preview must match the visible question and stop before the spinner', () => {
  const screen = ['❯ Review', '⏺ In progress', '  ● list', '✻ Thinking…', ...prompt]
  const frame = replyFrame(screen, user)
  assert.equal(frame, 'In progress\n● list')
  assert.equal(stablePreview(undefined, frame), undefined)
  assert.equal(stablePreview(frame, frame + ' updated'), frame)
  assert.equal(replyFrame(screen, { ...user, text: 'Other' }), undefined)
  assert.equal(replyFrame(['❯ Review', '⏺ Bash(ls)', ...prompt], user), undefined)
  assert.equal(replyFrame(screen, { ...user, kind: 'assistant' }), undefined)
})

test('a stale approval, auth flow or inferred state cannot produce a decision panel', () => {
  const screen = [rule, 'Proceed?', '❯ 1. Yes', '  2. No']
  const status = { state: 'blocked', kind: 'permission', source: 'hook' } as const
  assert.equal(readTerminalPanel(screen, status)?.kind, 'permission')
  assert.equal(readTerminalPanel(screen, { ...status, kind: 'auth' }), undefined)
  assert.equal(readTerminalPanel(screen, { ...status, source: 'output' }), undefined)
  assert.equal(readTerminalPanel([...screen, ...prompt], status), undefined)
})

test('usage and context displays require a matching command', () => {
  const usage = ['Settings Usage', 'Current session', '██ 20% used', 'Esc to close']
  assert.equal(readTerminalPanel(usage), undefined)
  assert.equal(readTerminalPanel(usage, undefined, '/usage')?.text, 'Current session · 20% used')
  assert.equal(readTerminalPanel(['Context usage', 'Messages: 4k tokens', ...prompt], undefined, '/context')?.kind, 'context')
  assert.equal(terminalPermissionMode(['⏵⏵ plan mode on', ...prompt]), undefined)
  assert.equal(terminalPermissionMode([...prompt, '⏵⏵ plan mode on']), 'plan')
})

const base: TerminalChatReadResult = { deliveryCheck: true, writable: true, revision: 'r', entries: [], after: 'a' }
for (const [name, rows, expected] of [
  ['matching', [user], 'verified'],
  ['wrong body', [{ ...user, text: 'Wrong' }], 'mismatch'],
  ['extra image', [{ ...user, imageCount: 1 }], 'mismatch'],
  ['ambiguous', [user, { ...user, id: 'second' }], 'unknown'],
] as const) {
  test('delivery with ' + name + ' rows requires a matching receipt', () => {
    const id = randomUUID()
    const check = new TerminalDeliveryCheck(id, base, user.text, 0)
    assert.equal(check.result(id), 'submitted')
    check.observe({ ...base, after: 'b', entries: [...rows] }, 'a', [], false)
    assert.equal(check.result('unrelated'), 'sending')
    assert.equal(check.result(id), expected)
  })
}

test('old transcripts and reset cursors cannot prove delivery', () => {
  const check = new TerminalDeliveryCheck('id', base, user.text, 0)
  check.observe({ ...base, entries: [user], reset: true }, 'a', [], false)
  assert.equal(check.result('id'), 'unknown')
  const legacy = new TerminalDeliveryCheck('id', { ...base, unavailable: true }, user.text, 0)
  assert.equal(legacy.result('id'), 'accepted')
})

test('a task tree omits cycles, duplicate IDs and missing parents', () => {
  function task(id: string, parentId?: string): TerminalSubagent {
    return { id, parentId, status: 'working', name: id, description: id, activity: [] }
  }
  const tree = terminalTaskTree([task('a'), task('b', 'a'), task('c', 'missing'), task('x', 'y'), task('y', 'x'), task('d'), task('d')])
  assert.deepEqual(tree.map(n => n.task.id), ['a'])
  assert.equal(tree[0]?.children[0]?.task.id, 'b')
})
