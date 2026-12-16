# agent-tui-chat

[中文说明](README.zh-CN.md) · [Runnable demo](examples/replay.mts) · [Integration guide](INTEGRATION.md)

Build a chat view over a running Claude Code terminal. Keep one interactive process, let the user switch back to the original terminal for decisions, and reconcile temporary screen text with the saved conversation.

This TypeScript library extracts the terminal adapter from [QingCode](https://github.com/Fracizz/QingCode). The host uses only Node.js built-ins. The client has no filesystem, React or Electron imports. The current adapter understands Claude Code's prompt, hooks and transcript format. Other TUIs will need their own parsers.

## Run it

Use Node.js 26. No package installation, credentials, network or CLI are needed for the demo.

```sh
node examples/replay.mts
node --test test/*.test.mts
```

The demo uses a simulated terminal and a real temporary JSONL file. It removes the fixture on exit.

```text
Delivery verified against the new user row.
Preview: Reading the project
Saved transcript:
user Review this project
assistant Reading the project is complete.
```

## How the pieces fit

```mermaid
flowchart LR
  UI[Chat view] -->|send| C[Controller]
  C -->|paste, check echo, submit| H[Local host]
  H -->|write| P[Existing PTY]
  P -->|screen| C
  P -->|hook events| H
  J[Session JSONL] -->|cursor reads| H
  H -->|status and entries| C
  C -->|preview and saved rows| UI
```

- **Input** checks the active session, input revision, empty prompt and paste echo before sending Enter. When the user takes over, pending input becomes stale.
- **Delivery** correlates the submission hook with one new user row. The adapter checks text and image count, using a digest for clipped text. A failed check leaves the draft with the caller.
- **Rendering** keeps live previews outside history. The transcript supplies saved messages, tool calls, results, file changes and interruptions. Read-only panels can show usage, context, compaction and pending questions.
- **Updates** use coalesced file notifications and incremental reads with a polling fallback. Child transcripts have a separate cursor so a background task can finish after the main turn.
- **Rewind** opens the native menu on request and can back out of it safely when the user returns to the chat without choosing.
- **User control** keeps approvals and questions in the original terminal. Input stays disabled until the host receives a matching session hook.

## Embed it

Import [src/index.mts](src/index.mts) in the local host or [src/client.mts](src/client.mts) in a browser bundle. Supply your PTY writer, an emulator screen reader, a trusted hook stream and the specific authorized transcript directory. See [the integration guide](INTEGRATION.md) for lifecycle and event wiring.

```ts
import { createTerminalChat, createTerminalHost } from './src/index.mts'

const host = createTerminalHost({ termId, sessionId, projectDir, write: writeToPty })
const chat = createTerminalChat(host.rpc, readVisibleLines, renderChat, host.binding)
chat.start()
```

## Scope

The library ships source, tests and an offline replay. Your application owns process launch, terminal emulation, authentication, access control and UI. It must supply a dedicated PTY and disable the binding as soon as the CLI exits or switches sessions. The library never opens network ports or starts another CLI. Appearance and file formats can change across CLI versions. When a screen is ambiguous, show the original terminal.

This is an independent project. Claude Code is a product of Anthropic.

## License

[MIT](LICENSE) © 2026 Fracizz
