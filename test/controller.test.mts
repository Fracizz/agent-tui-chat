import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createTerminalChat, type TerminalChatRpc, type TerminalChatState } from '../src/client.mts'

const binding = { termId: 'one', sessionId: 'fixed' }
const rule = '─'.repeat(40)
const prompt = (text = '') => [rule, '❯ ' + text, rule]

function setup(mismatch = false) {
  let screen = prompt()
  let state: TerminalChatState
  let revision = 0
  let receipt: string | undefined
  let events!: (name: string, data: unknown) => void
  const writes: string[] = []
  let detached = false
  const rpc: TerminalChatRpc = {
    subscribe(handler) {
      events = handler
      return () => { detached = true }
    },
    async read({ after }) {
      const changed = !!receipt && after === '0'
      return {
        revision: String(revision), submitted: receipt,
        after: receipt ? '1' : '0', deliveryCheck: true, writable: true,
        status: { state: receipt ? 'working' : 'idle', source: 'hook' },
        entries: changed ? [{ kind: 'user', id: 'id', text: mismatch ? 'wrong' : 'hello' }] : [],
      }
    },
    async input(request) {
      writes.push(request.action)
      if (request.action === 'paste') screen = prompt(request.text)
      if (request.action === 'submit') {
        receipt = request.sendId
        screen = prompt()
      }
      return { revision: String(++revision) }
    },
  }
  const chat = createTerminalChat(rpc, () => screen, s => { state = s }, binding)
  chat.start()
  return { chat, writes, state: () => state, emit: events, detached: () => detached }
}

for (const mismatch of [true, false]) {
  test(mismatch ? 'wrong transcript preserves draft without retry' : 'verified receipt clears only the sent draft', async t => {
    const f = setup(mismatch)
    t.after(() => f.chat.dispose())
    await wait(0)
    let draft = 'hello'
    if (await f.chat.send(draft)) draft = ''
    assert.equal(f.state().delivery, mismatch ? 'mismatch' : 'verified')
    assert.equal(draft, mismatch ? 'hello' : '')
    assert.deepEqual(f.writes, ['paste', 'submit'])
  })
}

test('hiding while a paste is in flight cancels the pending Enter', async t => {
  const f = setup()
  t.after(() => f.chat.dispose())
  await wait(0)
  const pending = f.chat.send('hello')
  await wait(0)
  f.chat.setVisible(false)
  assert.equal(await pending, false)
  assert.deepEqual(f.writes, ['paste'])
})

test('exit events are bound to one session and close a hidden view too', async t => {
  const f = setup()
  t.after(() => f.chat.dispose())
  await wait(0)
  f.emit('term.exit', { ...binding, sessionId: 'foreign' })
  assert.ok(f.state().writable)
  f.chat.setVisible(false)
  f.emit('term.exit', binding)
  assert.equal(f.state().writable, false)
  assert.ok(f.detached())
  assert.equal(await f.chat.send('hello'), false)
})
