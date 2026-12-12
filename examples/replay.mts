/** One simulated PTY, real filesystem, real adapter. No network and no CLI required. */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createTerminalChat, createTerminalHost, type TerminalChatState } from '../src/index.mts'

const root = mkdtempSync(join(tmpdir(), 'tui-chat-'))
const projectDir = join(root, 'projects', 'example')
const sessionId = randomUUID()
const file = join(projectDir, sessionId + '.jsonl')
mkdirSync(projectDir, { recursive: true })
writeFileSync(file, '')

function append(type: 'user' | 'assistant', content: string) {
  const record = { uuid: randomUUID(), sessionId, type, message: { content } }
  appendFileSync(file, JSON.stringify(record) + '\n')
}

const rule = '─'.repeat(40)
const prompt = (text = '') => [rule, '❯ ' + text, rule]
let screen = prompt()
let draft = ''
const host = createTerminalHost({
  termId: 'demo', sessionId, projectDir,
  write(bytes) {
    // A real application would write these bytes to the existing PTY.
    const text = bytes.toString()
    if (text.startsWith('\x1b[200~') && text.endsWith('\x1b[201~')) {
      draft = text.slice(6, -6)
      screen = prompt(draft)
      host.output(text)
    } else if (text === '\r' && draft) {
      append('user', draft)
      screen = ['❯ ' + draft, '⏺ Reading the project', ...prompt()]
      host.hook({ name: 'UserPromptSubmit', sessionId })
      host.output(screen.join('\n'))
    } else {
      throw new Error('Unexpected terminal input')
    }
  },
})

let state: TerminalChatState
const chat = createTerminalChat(host.rpc, () => screen, next => { state = next }, host.binding)
async function until(predicate: (s: TerminalChatState) => boolean) {
  const deadline = Date.now() + 6000
  while (!predicate(state)) {
    if (Date.now() >= deadline) throw new Error(state.error ?? 'Demo timed out')
    await wait(20)
  }
}

try {
  host.hook({ name: 'SessionStart', sessionId })
  chat.start()
  await until(s => s.writable)
  if (!await chat.send('Review this project')) throw new Error('Delivery failed')
  await until(s => s.delivery === 'verified')
  console.log('Delivery verified against the new user row.')
  await until(s => !!s.preview)
  console.log('Preview:', state!.preview)
  append('assistant', 'Reading the project is complete.')
  host.hook({ name: 'Stop', sessionId })
  await until(s => !s.preview && s.items.at(-1)?.kind === 'assistant')
  console.log('Saved transcript:')
  for (const row of state!.items) if ('text' in row) console.log(row.kind, row.text)
} finally {
  chat.dispose()
  host.close()
  rmSync(root, { recursive: true, force: true })
}
