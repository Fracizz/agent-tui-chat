# Host and client integration

The [replay](examples/replay.mts) is an executable example. The following sketch assumes the embedding app already owns a dedicated PTY, a terminal emulator and a trusted event channel for that PTY.

## Wire one session

```ts
import { createTerminalChat, createTerminalHost, terminalChatScreen } from './src/index.mts'

const host = createTerminalHost({
  termId,                       // stable ID assigned by your application
  sessionId,                    // UUID of the active CLI session
  projectDir,                   // absolute path ending in projects/<project>
  write: bytes => pty.write(bytes.toString('utf8')),
})

const chat = createTerminalChat(
  host.rpc,
  () => terminalChatScreen(terminal.buffer.active, terminal.rows),
  state => render(state),
  host.binding,
)

const output = pty.onData(chunk => terminal.write(chunk, () => host.output(chunk)))
const keys = terminal.onData(data => {
  host.takeOver(data)
  pty.write(data)
})
const unhook = onTrustedSessionHook(event => host.hook(event))
chat.start()

function dispose() {
  output.dispose()
  keys.dispose()
  unhook()
  chat.dispose()
  host.close()
}
```

Use the emulator's actual **user input** stream for `takeOver`. If it combines user input with automatic terminal responses, separate them in your host. An automatic reply can otherwise invalidate a paste. Never echo a PTY chunk back as input. Invoke `dispose` at CLI exit, even if a parent shell stays alive. A different session ID requires a new binding.

## Hook contract

Pass only normalized events for this terminal. The host is responsible for validating their provenance. Forward the event name and session ID plus the minimal fields needed for status, such as `toolName`, `notificationType` or `agentId`. The full type is [ClaudeHookEvent](src/hooks.mts). Do not forward raw hook bodies or credentials.

| Event | Effect |
| --- | --- |
| SessionStart | Enables input for the matching session when the prompt is empty |
| UserPromptSubmit | Confirms the pending send ID and begins a turn |
| PreToolUse / PostToolUse | Updates progress. AskUserQuestion marks the turn blocked |
| PermissionRequest / Elicitation | Stops chat input and leaves the decision in the original terminal |
| Stop / StopFailure | Ends a turn. Only a normal stop can release a user-created queue |
| SessionEnd | Closes the binding |

Never synthesize hooks in production. The replay uses simulated events for offline testing only. If the terminal exposes a reliable secondary activity signal, pass it to `host.activity('working' | 'idle' | null)` so a manual interruption can be reconciled.

## Render and send

Render `state.items` as transcript rows keyed by `id`. Pair tools and results by `toolId`. Derive the child tree with `terminalTaskTree(state.subagents ?? [])`. Keep `state.preview` and `state.panel` transient and render all untrusted text safely. Call `chat.earlier()` when `state.hasEarlier` is true and `chat.setVisible(false)` when hiding the view.

```ts
async function sendCurrentDraft() {
  const draft = editor.snapshot() // include a unique revision, even for the same text
  const confirmed = () => editor.clearIfRevision(draft.revision)
  if (await chat.send(draft.text, [], confirmed)) confirmed()
}
```

| Delivery value | Meaning |
| --- | --- |
| sending | Waiting for a matching submission hook |
| submitted | Submitted, waiting for transcript evidence |
| verified | One new matching user entry and a matching receipt |
| accepted | Receipt only, typically before the first transcript exists |
| mismatch / unknown | Keep the draft and ask the user to inspect the terminal |

The late confirmation callback can run after `send` returns false. Never retry automatically. A successful slash command submission still needs a visible result. Call `chat.stop()` only on explicit user request. A user can enqueue a plain prompt with `chat.enqueue(text)` when `state.canQueue` is true. A hidden view, manual takeover or unresolved decision pauses the queue.

## Open and abandon rewind

When `state.rewindPicker` is true, `chat.send('/rewind')` opens the native menu. Show the original terminal so the user can choose a message and a restore scope. The library never chooses either.

The CLI stays in that menu until it is closed, and the chat cannot send. If the user returns to the chat without finishing, for example by clicking outside the terminal, call `closeTerminalRewind`:

```ts
let cancelled = false // set to true if the terminal is shown again or disconnects
const settled = await closeTerminalRewind(
  () => terminalChatScreen(terminal.buffer.active, terminal.rows),
  () => { host.takeOver('\x1b'); pty.write('\x1b') },
  () => cancelled,
)
```

It presses Escape once per level, only after recognizing a complete rewind menu. A second Escape at an empty prompt would reopen the menu. The screen reader should return `null` while the emulator is replaying or disconnected. A `false` result means the call was cancelled, so repeat it when the chat is visible again. Only close menus opened from the same view. A conversation the user has already restored stays restored.

## Files and boundaries

- Set `projectDir` from a trusted project selection. The host reads only `<projectDir>/<sessionId>.jsonl` and the corresponding `<sessionId>/subagents` directory. The project path is the CLI's **transcript directory**, separate from the source project.
- Keep the host in a trusted process. Its in-memory RPC interface assumes a trusted caller. Authenticate and authorize each binding before forwarding any request across a process or network boundary. Do not expose this interface directly to the internet.
- Image input defaults to disabled. Supply `allowImage` only for files the user explicitly selected and authorized on the target. Set `includeImages: true` at host creation to expose embedded bitmap data. Delivery checks the number of images, not their contents.
- File notifications carry terminal and session IDs. The host falls back to polling when watching is unavailable. An invalid cursor triggers a fresh page. Child discovery considers up to 512 directory entries and tracks up to 24 recent candidates. Rebuilds read up to 2 MiB of main history and 256 KiB per child. Child summaries retain up to 12 tool activities and 2048 characters of response.
- Treat transcripts, screen previews, commands, file paths and tool output as sensitive. Use fabricated rows for issues and tests. Keep the original terminal available when CLI output differs from the known patterns.
