import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createTerminalHost, readTerminalTranscript } from '../src/index.mts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tui-core-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, 'projects', 'demo')
  const sessionId = randomUUID()
  const file = join(projectDir, sessionId + '.jsonl')
  const children = join(projectDir, sessionId, 'subagents')
  mkdirSync(children, { recursive: true })
  writeFileSync(file, '')
  const writes: string[] = []
  const host = createTerminalHost({
    termId: 'one', sessionId, projectDir,
    write(bytes) { writes.push(bytes.toString()) },
  })
  t.after(() => host.close())
  const read = (after?: string) => host.rpc.read({ ...host.binding, after })
  const row = (type: string, content: unknown) => JSON.stringify({ type, uuid: randomUUID(), sessionId, message: { content } }) + '\n'
  return { root, projectDir, sessionId, file, children, host, writes, read, row }
}

test('one bound terminal, one owner, separate paste and submit', async t => {
  const { host, sessionId, writes, read } = fixture(t)
  assert.equal((await read()).writable, false)
  host.hook({ name: 'SessionStart', sessionId })
  const { revision, writable } = await read()
  assert.equal(writable, true)
  const request = { ...host.binding, revision, sendId: 'first', action: 'paste', text: 'hello' } as const
  const receipt = await host.rpc.input(request)
  await assert.rejects(host.rpc.input(request))
  const submit = { ...host.binding, revision: receipt.revision, sendId: 'other', action: 'submit' } as const
  await assert.rejects(host.rpc.input(submit))
  await host.rpc.input({ ...submit, sendId: 'first' })
  assert.deepEqual(writes, ['\x1b[200~hello\x1b[201~', '\r'])
  assert.equal((await read()).writable, false)
  host.hook({ name: 'UserPromptSubmit', sessionId })
  assert.equal((await read()).submitted, 'first')
  assert.equal((await read()).status?.state, 'working')
  host.hook({ name: 'Stop', sessionId })
  assert.equal((await read()).status?.state, 'done')
})

test('manual takeover, approvals, control bytes and foreign bindings fail closed', async t => {
  const { host, sessionId, writes, read, file } = fixture(t)
  host.hook({ name: 'SessionStart', sessionId })
  const request = { ...host.binding, revision: (await read()).revision, sendId: 'x', action: 'paste', text: 'test' } as const
  for (const text of ['!echo', '/login', 'a\x1b[201~b']) await assert.rejects(host.rpc.input({ ...request, text }))
  await assert.rejects(host.rpc.input({ ...request, action: 'image', text: file + '.png' }))
  await assert.rejects(host.rpc.input({ ...request, termId: 'other' }))
  host.takeOver('a')
  await assert.rejects(host.rpc.input(request))
  host.hook({ name: 'PermissionRequest', sessionId })
  const page = await read()
  assert.equal(page.status?.kind, 'permission')
  await assert.rejects(host.rpc.input({ ...request, revision: page.revision }))
  host.hook({ name: 'SessionStart', sessionId: randomUUID() })
  await assert.rejects(read())
  assert.deepEqual(writes, [])
})

test('partial JSONL writes wait for a newline and a forged cursor resets', async t => {
  const { row, file, read } = fixture(t)
  const first = await read()
  appendFileSync(file, row('user', 'hello').trimEnd())
  const pending = await read(first.after)
  assert.equal(pending.incompleteTail, true)
  assert.deepEqual(pending.entries, [])
  appendFileSync(file, '\n')
  const ready = await read(pending.after)
  assert.equal(ready.entries[0]?.kind, 'user')
  assert.deepEqual((await read(ready.after)).entries, [])
  assert.equal((await read('forged')).reset, true)
})

test('only the bound session is read and images are opt-in', async t => {
  const { sessionId, row, projectDir, file, read } = fixture(t)
  appendFileSync(file, row('user', 'foreign').replace(sessionId, randomUUID()))
  appendFileSync(file, row('user', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]))
  const { entries } = await read()
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.ok(entry?.kind === 'user')
  assert.equal(entry.imageCount, 1)
  assert.equal(entry.images, undefined)
  assert.equal((await readTerminalTranscript('../invalid', projectDir)).unavailable, true)
})

test('a hard-linked transcript is rejected', async t => {
  const { file, root, read } = fixture(t)
  linkSync(file, join(root, 'alias'))
  assert.equal((await read()).unavailable, true)
})

test('child completion advances independently of the main cursor', async t => {
  const { sessionId, host, children, read } = fixture(t)
  const child = join(children, 'agent-a.jsonl')
  writeFileSync(join(children, 'agent-a.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Read', spawnDepth: 1 }))
  writeFileSync(child, '')
  const page = await read()
  assert.equal(page.subagents?.[0]?.status, 'unknown')
  const params = { ...host.binding, after: page.after, subagentCursor: page.subagentCursor }
  assert.equal((await host.rpc.read(params)).subagents, undefined)
  appendFileSync(child, JSON.stringify({ type: 'assistant', sessionId, agentId: 'a', isSidechain: true,
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] } }) + '\n')
  const changed = await host.rpc.read(params)
  assert.deepEqual(changed.entries, [])
  assert.equal(changed.subagents?.[0]?.result, 'Done')
  assert.equal(changed.subagents?.[0]?.status, 'completed')
})

test('file notifications contain only the binding and stop after unsubscribe', async t => {
  const { host, read, row, file } = fixture(t)
  const changes: unknown[] = []
  const off = host.rpc.subscribe!((name, data) => { if (name === 'term.chatChanged') changes.push(data) })
  if (!(await read()).chatEvents) return t.skip('watch unavailable on this filesystem')
  async function changed() {
    for (let i = 0; i < 100 && !changes.length; i++) await wait(20)
    assert.deepEqual(changes.shift(), host.binding)
  }
  await changed()
  appendFileSync(file, row('assistant', 'test data'))
  await changed()
  off()
  appendFileSync(file, row('assistant', 'after detach'))
  await wait(250)
  assert.deepEqual(changes, [])
})
