import path from 'node:path'
import { ClaudeHookTracker, type ClaudeHookEvent, type SecondaryActivity } from './hooks.mts'
import { ClaudeTerminalChat } from './input.mts'
import { isPickerAction } from './commandPicker.mts'
import { isClaudeSessionId, readTerminalTranscript } from './transcript.mts'
import { TranscriptWatch } from './transcriptWatch.mts'
import type { TerminalChatRpc } from './controller.mts'
import type { TermAgentStatus, TerminalChatReadParams } from './protocol.mts'

export type HostOptions = {
  termId: string
  sessionId: string
  /** Absolute path of the specific authorized projects/<project> transcript directory. */
  projectDir: string
  /** Accepts exactly one PTY write. Throw synchronously if the write cannot be queued. */
  write(bytes: Buffer): void
  /** Optional capabilities. Both require explicit support from the embedding application. */
  allowImage?: (absolutePath: string) => boolean
  fastModeCommand?: boolean
  includeImages?: boolean
}

type Listener = (event: string, binding: Readonly<{ termId: string; sessionId: string }>) => void

/** Bind one trusted local PTY and its hooks to one immutable transcript identity. */
export function createTerminalHost(options: HostOptions) {
  const { termId, sessionId, projectDir, write, allowImage, includeImages } = options
  if (!termId || !isClaudeSessionId(sessionId) || !path.isAbsolute(projectDir) ||
      path.basename(path.dirname(projectDir)) !== 'projects') throw new Error('Invalid PTY binding')
  const binding = Object.freeze({ termId, sessionId })
  const input = new ClaudeTerminalChat(options.fastModeCommand)
  const tracker = new ClaudeHookTracker()
  const listeners = new Set<Listener>()
  let closed = false
  let secondary: SecondaryActivity = null

  function emit(name: string) {
    for (const listener of listeners) listener(name, binding)
  }

  function assertBound(request: TerminalChatReadParams) {
    if (closed || request.termId !== termId || request.sessionId !== sessionId) throw new Error('Inactive PTY binding')
  }

  function status(): TermAgentStatus | undefined {
    const current = tracker.resolve(secondary)
    return current ? { ...current, source: 'hook' } : undefined
  }

  const watcher = new TranscriptWatch(() => emit('term.chatChanged'))
  function close() {
    if (closed) return
    closed = true
    watcher.close()
    input.exit()
    tracker.reset()
    emit('term.exit')
    listeners.clear()
  }

  const rpc: TerminalChatRpc = {
    subscribe(listener) {
      assertBound(binding)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) watcher.close()
      }
    },
    async read(request) {
      assertBound(request)
      const { before, after, subagentCursor } = request
      if (before !== undefined && after !== undefined ||
          [before, after, subagentCursor].some(v => v !== undefined && (typeof v !== 'string' || v.length > 1024))) {
        throw new Error('Invalid transcript cursor')
      }
      let watching = false
      const { reportedModel, reportedEffort, reportedFastMode, ...page } = await readTerminalTranscript(
        sessionId, projectDir, { before, after, subagentCursor, includeImages: includeImages ? true : undefined },
        (file, children) => {
          if (!closed && listeners.size) watching = watcher.follow(file, children)
        },
      )
      assertBound(binding)
      if (page.unavailable) watcher.close()
      const current = status()
      const writable = !!current && current.state !== 'blocked' && current.state !== 'error' &&
        input.confirmed === sessionId && input.acceptsNewInput
      return {
        ...page, writable, status: current, revision: input.revision, submitted: input.submitted,
        deliveryCheck: true, chatEvents: watching ? true : undefined, queueTurn: input.queueBinding(current),
        modelIds: true, effortPicker: true, commandPicker: true, rewindPicker: true, permissionCycle: true,
        model: input.currentModel(reportedModel), effort: input.currentEffort(reportedEffort),
        fastMode: input.currentFastMode(reportedFastMode), fastModeCommand: input.fastModeCommand,
      }
    },
    async input(request) {
      assertBound(request)
      const { sendId, action, text } = request
      const current = status()
      if (!current || current.state === 'error' || typeof sendId !== 'string' || !sendId || sendId.length > 100 ||
          (!['command', 'paste', 'image', 'submit', 'stop', 'cyclePermission'].includes(action) && !isPickerAction(action)) ||
          (text !== undefined && typeof text !== 'string') ||
          (action === 'image' && (!text || !path.isAbsolute(text) || allowImage?.(text) !== true))) {
        throw new Error('Unsupported input')
      }
      return input.input(request, current, (bytes) => {
        if (action === 'stop') tracker.input('\x1b')
        write(bytes)
      })
    },
  }

  return {
    binding, rpc, close,
    /** Supply events from this PTY's trusted Hook channel only. */
    hook(event: ClaudeHookEvent) {
      if (closed) return
      if (event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== sessionId)) return close()
      if (event.agentId && !['PermissionRequest', 'Elicitation', 'Notification'].includes(event.name)) return
      if (event.name === 'SessionStart' || event.name === 'UserPromptSubmit') {
        if (event.sessionId !== sessionId) return
      }
      secondary = null
      tracker.event(event)
      input.hook(event)
      emit('term.activity')
    },
    /** Call after feeding each PTY chunk to the terminal emulator. */
    output(chunk: Buffer | string) {
      if (closed) return
      input.output(chunk)
      emit('term.data')
    },
    /** Call before forwarding actual user keystrokes from the raw terminal. */
    takeOver(data: string) {
      if (closed) return
      secondary = null
      tracker.input(data)
      input.takeOver()
      emit('term.activity')
    },
    activity(value: SecondaryActivity) {
      if (closed || value === secondary) return
      secondary = value
      emit('term.activity')
    },
  }
}
