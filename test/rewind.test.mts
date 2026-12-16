import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { closeTerminalRewind, createTerminalChat, createTerminalHost, terminalRewindStep, type TerminalChatState } from '../src/index.mts'

// Layout observed in Claude Code 2.1.348. Narrow terminals omit the arrow-key hint.
const border = '▔'.repeat(42)
const rule = '─'.repeat(42)
const idle = ['❯ Earlier question', rule, '❯ ', rule, '  ⏵⏵ auto mode on']
const list = [border, '  Rewind', '', '  Restore the code and/or conversation', '  to the point before…', '',
  '    Earlier question', '    No code changes', '', '  ❯ (current)', '', '  enter to continue · esc to cancel']
const confirm = [border, '  Rewind', '', '  Restore to the point before you sent this message:', '', '  │ Earlier question', '',
  '  ❯ 1. Restore conversation', '    2. Summarize from here', '    4. Never mind', '', '  enter to confirm · esc to go back', '']

test('only a complete rewind menu at the end of the screen is recognized', () => {
  assert.equal(terminalRewindStep(list), 'list')
  assert.equal(terminalRewindStep(confirm), 'confirm')
  for (const lines of [null, idle, list.slice(0, -1), list.slice(1), [...list, ...idle], [border, '  Effort', '  esc to cancel']]) {
    assert.equal(terminalRewindStep(lines), undefined)
  }
})

test('closing backs out one level per Escape and never presses for a stale frame', async () => {
  let screen: string[] | null = null
  let presses = 0
  const done = closeTerminalRewind(() => screen, () => { presses++ }, () => false)
  await wait(200)
  assert.equal(presses, 0)
  screen = confirm
  await wait(300)
  assert.equal(presses, 1)
  screen = list
  await wait(300)
  assert.equal(presses, 2)
  screen = idle
  assert.equal(await done, true)
  assert.equal(presses, 2)
})

test('closing sends nothing without a menu or after cancellation', async () => {
  const press = () => assert.fail('unexpected Escape')
  assert.equal(await closeTerminalRewind(() => idle, press, () => false), true)
  assert.equal(await closeTerminalRewind(() => list, press, () => true), false)
})

test('an abandoned rewind returns the chat to a writable prompt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tui-rewind-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, 'projects', 'demo')
  mkdirSync(projectDir, { recursive: true })
  const sessionId = randomUUID()
  const writes: string[] = []
  let screen = idle
  const write = (data: string) => {
    writes.push(data)
    if (data.includes('/rewind')) screen = [rule, '❯ /rewind', rule]
    else if (data === '\r') screen = list
    else if (data === '\x1b') screen = idle
  }
  const host = createTerminalHost({ termId: 'one', sessionId, projectDir, write: bytes => write(bytes.toString()) })
  let state!: TerminalChatState
  const chat = createTerminalChat(host.rpc, () => screen, next => { state = next }, host.binding)
  t.after(() => { chat.dispose(); host.close() })
  host.hook({ name: 'SessionStart', sessionId })
  chat.start()
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await wait(30)
    assert.ok(ready())
  }
  await until(() => state.writable)
  assert.equal(state.rewindPicker, true)
  assert.equal(await chat.send('/rewind 2'), false)
  assert.equal(await chat.send('/rewind'), true)
  await until(() => !state.writable && !state.sending)

  const pressEscape = () => { host.takeOver('\x1b'); write('\x1b') }
  assert.equal(await closeTerminalRewind(() => screen, pressEscape, () => false), true)
  await until(() => state.writable)
  assert.deepEqual(writes, ['\x1b[200~/rewind\x1b[201~', '\r', '\x1b'])
})

test('rewind cannot be opened during a turn', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tui-rewind-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessionId = randomUUID()
  const host = createTerminalHost({ termId: 'one', sessionId, projectDir: join(root, 'projects', 'demo'), write: () => assert.fail('unexpected write') })
  t.after(() => host.close())
  host.hook({ name: 'SessionStart', sessionId })
  host.hook({ name: 'UserPromptSubmit', sessionId })
  const { revision } = await host.rpc.read(host.binding)
  await assert.rejects(host.rpc.input({ ...host.binding, revision, sendId: 'x', action: 'command', text: '/rewind' }))
})
