import { isTerminalChatCommand } from './protocol.mts'
import type {
  TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult, TerminalCommandPickerAction,
} from './protocol.mts'
import type { TerminalSubagent, TerminalTranscriptEntry } from './protocol.mts'
import { matchesPromptBody, readTerminalPanel, replyFrame, stablePreview, type TerminalPanel } from './terminalLive.mts'
import { TerminalDeliveryCheck, type TerminalDelivery } from './terminalDelivery.mts'
import { terminalCommandPicker, terminalCommandResult, terminalEffortLevels, terminalScreenEffort, type TerminalCommandPicker } from './terminalCommandPicker.mts'
import { terminalPermissionMode, terminalPermissionModes, type TerminalPermissionMode } from './terminalPermissions.mts'

export type { TerminalCommandPicker } from './terminalCommandPicker.mts'

export type TerminalChatRpc = {
  subscribe?(listener: (name: string, payload: unknown) => void): () => void
  read(params: TerminalChatReadParams): Promise<TerminalChatReadResult>
  input(params: TerminalChatInputParams): Promise<TerminalChatInputResult>
}
export type TerminalChatState = {
  subagents?: TerminalSubagent[]
  preview?: string
  panel?: TerminalPanel
  delivery?: TerminalDelivery
  model?: string
  modelIds?: boolean
  effortPicker?: boolean
  fastModeCommand?: boolean
  fastMode?: boolean
  commandPicker?: boolean
  /** The session is idle and `send('/rewind')` can open the native rewind menu. */
  rewindPicker?: boolean
  commandNotice?: string
  picker?: TerminalCommandPicker
  effort?: string
  permissionMode?: TerminalPermissionMode
  permissionTarget?: TerminalPermissionMode
  canCyclePermission?: boolean
  canQueue?: boolean
  queued?: readonly string[]
  queuePaused?: boolean
  items: readonly TerminalTranscriptEntry[]
  loading: boolean
  hasEarlier: boolean
  historyBefore?: string
  sending: boolean
  working: boolean
  blocked: boolean
  writable: boolean
  error: string | null
  notice: string | null
}

/** 聊天只提示命令已提交，用户自行决定何时切换视图。 */
export function terminalCommandNotice(text: string): string {
  const command = text.trim()
  // 不带参数的 /model 需要在 CLI 里选择。提交指定模型不代表 CLI 已经切换成功。
  return command.startsWith('/model ')
    ? 'Sent ' + command + '. Waiting for model confirmation.'
    // /compact 可附带用户正文，提示里只展示命令名。
    : 'Sent ' + command.split(' ', 1)[0] + '. Check the terminal.'
}

export type TerminalModelSetting = { effort: string } | { fastMode: boolean }

type PickerSession = {
  command: string
  revision: string
  sendId: string
  expires: number
  effortTarget?: string
}

function samePicker(a: TerminalCommandPicker, b?: TerminalCommandPicker): boolean {
  return a.kind === 'effort' ? b?.kind === 'effort' && a.selected === b.selected
    : b?.kind === 'confirm' && a.setting === b.setting && a.target === b.target
}

type PendingSubmission = { check: TerminalDeliveryCheck; revision?: string; confirm?: () => void }

function deliveryError(result: TerminalDelivery) {
  if (result === 'mismatch') return 'Transcript text or image count differs. Keep the draft and inspect the terminal before retrying.'
  if (result === 'unknown' || result === 'submitted') return 'Submitted but unverified. Keep the draft and check the terminal.'
  return 'Delivery unconfirmed. Keep the draft and check the terminal.'
}

export type TerminalChatController = {
  start(): void
  setVisible(visible: boolean): void
  dispose(): void
  /** 返回 false 后仍可能收到同一提交的回执。调用方仅可清除未再编辑的原草稿。 */
  send(text: string, images?: string[], onLateConfirmation?: () => void): Promise<boolean>
  setModelOption(model: string, setting: TerminalModelSetting): Promise<boolean>
  pickCommand(choice: string): Promise<boolean>
  setPermissionMode(mode: TerminalPermissionMode): Promise<boolean>
  stop(): Promise<void>
  earlier(): Promise<void>
  enqueue(text: string): boolean
  removeQueued(index: number): void
}

// 只查最后两条分隔线之间的输入区。上方的历史消息可能包含提示符和审批文案。
export function claudePrompt(lines: string[] | null, command?: string): string | null {
  if (!lines) return null
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s*─{8}/u.test(lines[i]!)) continue
    if (bottom < 0) {
      bottom = i
      continue
    }
    const input = lines.slice(i + 1, bottom).join('\n').trim()
    if (!/^❯(?:\s|$)/u.test(input)) return null
    // 只移除提示符和它自带的一格，保留首行缩进。
    const value = input.slice(2)
    const footer = lines.slice(bottom + 1)
    if (footer.some((line) => /enter to (?:select|confirm)|esc to cancel/iu.test(line))) return null
    // Claude 也会把命令补全画在输入框下方。只放行本次命令、回显和唯一选中项三者完全相同的情况。
    const selected = footer.filter((line) => line.includes('❯'))
    if (selected.length && (selected.length !== 1 || value !== command ||
      /^\s*❯\s+(\/\S+)(?:\s+[^❯]*)?$/u.exec(selected[0]!)?.[1] !== command)) return null
    return value
  }
  return null
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function echoed(before: string, next: string, text: string, image: boolean) {
  if (!next.startsWith(before) || next === before) return false
  const added = next.slice(before.length)
  if (image) return /^\[Image #\d+\]$/u.test(added.trim())
  if (/^\[Pasted text #\d+(?: \+\d+ lines?)?\]$/iu.test(added.trim())) return true
  return matchesPromptBody(added, text) || (!!before && added.startsWith(' ') && matchesPromptBody(added.slice(1), text))
}

export function createTerminalChat(
  rpc: TerminalChatRpc, screen: () => string[] | null, onState: (state: TerminalChatState) => void,
  binding: { termId: string; sessionId: string },
): TerminalChatController {
  let disposed = false
  let started = false
  let visible = true
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  let subagentCursor: string | undefined
  let liveCommand: { name: string; expires: number; revision: string; prior?: string } | undefined
  let priorReply: string | undefined
  let stoppedAt: string | undefined
  let sampleTimer: ReturnType<typeof setTimeout> | undefined
  let previousFrame: string | undefined
  let pollGeneration: number | undefined
  let dirty = false
  let before: string | undefined
  let after: string | undefined
  let entries: TerminalTranscriptEntry[] = []
  let latest: TerminalChatReadResult | undefined
  let actionError: string | null = null
  let unconfirmed: PendingSubmission | undefined
  let deliveryTimer: ReturnType<typeof setTimeout> | undefined
  function delivered(result: 'accepted' | 'verified') {
    unconfirmed = undefined
    actionError = null
    update({ delivery: result, error: null })
    clearTimeout(deliveryTimer)
    if (!disposed) deliveryTimer = setTimeout(() => update({ delivery: undefined }), 4000)
  }
  let pickerSession: PickerSession | undefined
  let modelNotice: { text: string; expires: number } | undefined
  let queuedTurn: string | undefined
  function pauseQueue() {
    if (!queuedTurn) return
    queuedTurn = undefined
    update({ queuePaused: true, canQueue: false })
  }
  let reading: Promise<void> | undefined
  let state: TerminalChatState = {
    items: [], loading: true, hasEarlier: false, sending: false, working: false,
    blocked: false, writable: false, error: null, notice: null,
  }
  function update(patch: Partial<TerminalChatState>) {
    if (disposed) return
    if ((Object.keys(patch) as (keyof TerminalChatState)[]).every((key) => state[key] === patch[key])) return
    state = { ...state, ...patch }
    onState(state)
  }

  // 终端重绘只在本地采样，不能为每一帧向 SSH 目标发 RPC。
  function sample(lines: string[] | null) {
    if (disposed || !visible) return
    const status = latest?.status
    if (liveCommand && (liveCommand.expires < Date.now() || status?.state === 'blocked')) liveCommand = undefined
    const last = entries.findLast((entry) => entry.kind !== 'thinking')
    if (last?.id !== stoppedAt) stoppedAt = undefined
    const candidate = lines && status?.state === 'working' && status.source === 'hook' && !latest?.unavailable &&
      !stoppedAt && !state.sending ? replyFrame(lines, last) : undefined
    // 连续发送相同提问时，旧的完整回复可能仍在屏幕上。
    const frame = candidate !== priorReply ? candidate : undefined
    const preview = stablePreview(previousFrame, frame)
    previousFrame = frame
    // SSH 上屏幕可比提交后的首次回读先到。仅等新版本确认，不能按上一版取消命令。
    const command = liveCommand?.revision === latest?.revision ? liveCommand?.name : undefined
    const current = lines ? readTerminalPanel(lines, status, command) : undefined
    const panel = current?.text !== liveCommand?.prior ? current : undefined
    update({ preview, panel: panel && panel.kind === state.panel?.kind && panel.text === state.panel.text ? state.panel : panel })
    if (frame && frame !== preview) scheduleSample()
  }

  function scheduleSample() {
    if (sampleTimer || disposed || !visible) return
    sampleTimer = setTimeout(() => {
      sampleTimer = undefined
      sample(screen())
    }, 100)
  }

  function clearLive() {
    clearTimeout(sampleTimer)
    sampleTimer = previousFrame = liveCommand = priorReply = undefined
    update({ preview: undefined, panel: undefined })
  }

  function onEvent(name: string, payload: unknown) {
    if (disposed || (!visible && name !== 'term.exit') || !payload || typeof payload !== 'object') return
    const event = payload as { termId?: string; sessionId?: string }
    if (event.termId !== binding.termId || (event.sessionId !== undefined && event.sessionId !== binding.sessionId)) return
    if (name === 'term.data') {
      if (state.working || state.blocked || liveCommand) scheduleSample()
      return
    }
    if (name === 'term.chatChanged') {
      if (event.sessionId !== binding.sessionId) return
    } else if (name !== 'term.activity' && name !== 'term.exit') return
    if (name === 'term.exit') {
      clearLive()
      pauseQueue()
      update({ writable: false, working: false, blocked: false, sending: false, loading: false,
        canQueue: false, canCyclePermission: false, picker: undefined, notice: 'Terminal session ended.' })
      dispose()
      return
    }
    // 合并同一批 Hook 和文件通知。读取过程中到来的变化保留一次补读。
    if (dirty) return
    dirty = true
    if (pollGeneration === generation) return
    clearTimeout(timer)
    timer = setTimeout(poll, 50)
  }

  async function read(earlier = false) {
    if (disposed) return
    try {
      const page = await rpc.read({ ...binding, ...(earlier ? { before } : { after, subagentCursor }) })
      if (disposed) return
      const revisionChanged = latest?.revision !== page.revision
      // 会话文件可能晚于本次 CLI 回显。旧回执不能盖掉刚确认的档位，后续以新回执为准。
      const samePickerInput = pickerSession?.command === '/effort' && pickerSession.revision === page.revision
      let effort = (revisionChanged && !samePickerInput) || page.model !== latest?.model || page.effort !== latest?.effort
        ? page.effort : state.effort ?? page.effort
      latest = page
      if (liveCommand && liveCommand.revision !== page.revision) liveCommand = undefined
      // 超时后继续用原发送 ID 对账。接管或切换版本本身不能算作发送成功。
      if (unconfirmed) {
        const { check, confirm } = unconfirmed
        check.observe(page, after, entries, earlier, unconfirmed.revision)
        const result = check.result(page.submitted)
        if (result === 'accepted' || result === 'verified') {
          delivered(result)
          if (!state.sending) confirm?.()
        } else if (result === 'submitted' && state.sending) {
          update({ delivery: result })
        } else if (result === 'mismatch' || result === 'unknown') {
          // 边界失效或正文不符后，即使下一条正文完全相同也不能再补认本次发送。
          unconfirmed = undefined
          actionError = deliveryError(result)
          update({ delivery: result })
        }
      }
      let subagents = state.subagents
      if (!page.unavailable) {
        if (!earlier || page.reset) {
          if (page.reset || page.subagents || page.subagentCursor !== subagentCursor) subagents = page.subagents
          subagentCursor = page.subagentCursor
        }
        const replace = page.reset || (!earlier && !after)
        if (replace || page.entries.length) {
          entries = replace ? page.entries : earlier ? [...page.entries, ...entries] : [...entries, ...page.entries]
        }
        if (replace || earlier) before = page.before
        if (replace || !earlier) after = page.after
      }
      const working = page.status?.state === 'working'
      const blocked = page.status?.state === 'blocked'
      const lines = screen()
      let picker: TerminalCommandPicker | undefined
      const idle = page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
      const commandPicker = !!page.commandPicker && idle
      // 聊天记录中的切换提示可随历史回看。只有回执尚未写入时才需要短暂显示终端回显。
      const switched = !earlier && page.entries.some((entry) => entry.kind === 'modelSwitch' || entry.kind === 'effortSwitch')
      if (switched || revisionChanged || page.model !== state.model || (modelNotice && modelNotice.expires <= Date.now())) modelNotice = undefined
      if (pickerSession) {
        const active = pickerSession
        if (!commandPicker || !page.writable || active.revision !== page.revision || Date.now() >= active.expires) {
          pickerSession = undefined
        } else if (lines) {
          picker = terminalCommandPicker(lines, active.command, active.effortTarget)
          if (picker && state.picker && samePicker(state.picker, picker)) picker = state.picker
          if (!picker && claudePrompt(lines) === '') {
            const result = terminalCommandResult(lines, active.command)
            if (active.command === '/effort') {
              const confirmed = result ?? terminalScreenEffort(lines, 'confirmation')
              if (active.effortTarget && confirmed === active.effortTarget) {
                effort = confirmed
                if (!switched) modelNotice = {
                  text: 'Effort changed to ' + confirmed, expires: Date.now() + 4500,
                }
              }
            } else if (!switched) {
              const text = result ? 'Current model: ' + result : terminalCommandNotice(active.command)
              modelNotice = { text, expires: Date.now() + 4500 }
            }
            pickerSession = undefined
          }
        }
      }
      // 旧 daemon 的 writable 不含待确认状态。版本未改变时禁止重复提交或切权限。
      const prompt = claudePrompt(lines)
      if (lines && prompt === '' && idle && !page.effort && !effort) effort = terminalScreenEffort(lines)
      const awaitingHook = unconfirmed?.revision === page.revision && unconfirmed.check.sendId !== page.submitted
      const ready = page.writable && !awaitingHook && !!lines && (working || prompt === '')
      const notice = prompt || picker || modelNotice ? null : !blocked && !state.sending && !ready && !actionError
        ? 'Check the terminal for a prompt or pending input.'
        : page.unavailable ? 'Transcript unavailable. Check the terminal for live output.' : null
      const permissionMode = terminalPermissionMode(lines)
      const canCyclePermission = !!permissionMode && !!page.permissionCycle && ready && idle
      const canQueue = !!page.queueTurn && working && ready && page.status?.source === 'hook'
      if (queuedTurn && (queuedTurn !== page.queueTurn || !ready || page.status?.source !== 'hook' ||
          (!working && page.status.state !== 'done'))) pauseQueue()
      update({ picker: state.sending && picker?.kind === 'effort' ? undefined : picker, commandPicker, rewindPicker: !!page.rewindPicker && idle,
        commandNotice: modelNotice?.text, effort, canQueue, items: entries, subagents, model: page.model,
        fastModeCommand: !!page.fastModeCommand && idle, fastMode: page.fastMode,
        modelIds: page.modelIds, effortPicker: page.effortPicker, permissionMode, canCyclePermission,
        loading: false, hasEarlier: !!before, historyBefore: before, working, blocked, writable: ready && !blocked, error: actionError, notice })
      if (page.reset) clearLive()
      else sample(lines)
    } catch {
      clearLive()
      subagentCursor = undefined
      latest = undefined
      pickerSession = modelNotice = undefined
      pauseQueue()
      update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined, canQueue: false, loading: false, writable: false, canCyclePermission: false, permissionMode: undefined, error: 'Could not read the transcript. Retrying.' })
    }
  }

  // 向前翻页与增量读取串行，防止后到的快照覆盖已接收的消息。
  async function refresh(earlier = false) {
    while (reading) await reading
    if (disposed || (earlier && !before)) return
    reading = read(earlier).finally(() => { reading = undefined })
    await reading
  }
  async function poll() {
    const current = generation
    if (disposed || !visible || pollGeneration === current) return
    pollGeneration = current
    dirty = false
    if (!state.sending) await refresh()
    // 只在可见界面、原轮正常结束且提示符为空时提交一次。先摘除自动触发标记，失败不重试。
    if (!disposed && visible && generation === current && queuedTurn && !state.sending &&
        latest?.queueTurn === queuedTurn && latest.status?.source === 'hook' && latest.status.state === 'done') {
      const turn = queuedTurn
      const batch = state.queued
      queuedTurn = undefined
      if (batch?.length) {
        const confirmed = () => {
          if (state.queued === batch) update({ queued: [], queuePaused: false })
        }
        if (await submit(batch.join('\n\n'), { onLateConfirmation: confirmed, turn })) confirmed()
        else if (state.queued === batch) update({ queuePaused: true })
      }
    }
    if (pollGeneration === current) pollGeneration = undefined
    if (disposed || !visible || generation !== current) return
    // 未声明事件能力的服务、选择器及输入不稳定时仍保持原频率。
    const push = latest?.chatEvents && unsubscribe && !pickerSession && !modelNotice && !unconfirmed &&
      !state.sending && (state.writable || state.working) && !state.blocked
    const interval = push ? (state.working ? 2500 : 8000) : state.working ? 550 : 1200
    timer = setTimeout(poll, dirty ? 50 : interval)
  }

  async function switchPermission(target: TerminalPermissionMode, initial: TerminalPermissionMode,
    cycle: () => Promise<void>, cancelled: () => boolean) {
    // Shift+Tab 的循环取决于 CLI。只有确认屏幕切到新档位后，才允许继续下一步。
    const visited = new Set<TerminalPermissionMode>()
    let mode = initial
    while (mode !== target) {
      const lines = screen()
      if (cancelled() || claudePrompt(lines) !== '' || terminalPermissionMode(lines) !== mode) throw new Error()
      if (visited.has(mode)) return false
      visited.add(mode)
      await cycle()
      const deadline = Date.now() + 3000
      let candidate: TerminalPermissionMode | undefined
      for (;;) {
        await delay(80)
        if (cancelled() || Date.now() >= deadline) throw new Error()
        const next = screen()
        // xterm 正在回放时读屏会暂时为空，等待两次连续一致的结果，不补发按键。
        if (!next) {
          candidate = undefined
          continue
        }
        if (claudePrompt(next) !== '') throw new Error()
        const changed = terminalPermissionMode(next)
        if (candidate && changed !== candidate) throw new Error()
        if (!changed || changed === mode) continue
        if (!candidate) {
          candidate = changed
          continue
        }
        mode = changed
        break
      }
    }
    return true
  }

  async function pickCommand(choice: string, initial?: TerminalCommandPicker): Promise<boolean> {
    const active = pickerSession
    let picker = initial ?? state.picker
    if (!active || !picker || disposed || !visible || (!initial && state.sending) || state.blocked) return false
    if (choice !== 'cancel' && (picker.kind === 'confirm' ? choice !== 'confirm' : !picker.levels.includes(choice))) return false
    const valid = () => !disposed && visible && active === pickerSession && Date.now() < active.expires
    const write = async (action: TerminalCommandPickerAction) => {
      // 每一步都核对同一用户点选的面板与输入版本，防止切到审批、接管或断线后继续发键。
      await refresh()
      // 高档位动画持续刷新。xterm 尚未渲染到最新序号时只等待读屏，不重发上一键。
      let frame = screen()
      for (let retry = 0; !frame && valid() && retry < 10; retry++) {
        await delay(40)
        frame = screen()
      }
      if (!valid() || !picker || latest?.revision !== active.revision ||
          !samePicker(picker, terminalCommandPicker(frame, active.command, active.effortTarget))) throw new Error()
      const result = await rpc.input({ ...binding, revision: active.revision, sendId: active.sendId, action })
      if (!valid()) throw new Error()
      active.revision = result.revision
      const deadline = Date.now() + 3000
      // 屏幕可能滞后于写入回执。等到面板确实改变或退回空提示符，不重发超时的按键。
      for (;;) {
        await delay(80)
        if (!valid() || Date.now() >= deadline) throw new Error()
        const lines = screen()
        if (!lines) continue
        const next = terminalCommandPicker(lines, active.command, active.effortTarget)
        if (!next && claudePrompt(lines) !== '') throw new Error()
        if (!next && active.effortTarget && action !== 'cancelPicker') {
          // 退回输入框本身不代表保存成功。只认本次命令回执，终端太矮时核对输入框旁的真实档位。
          const reported = terminalCommandResult(lines, active.command)
          if (reported && reported !== active.effortTarget) throw new Error()
          if (!reported && terminalScreenEffort(lines, 'confirmation') !== active.effortTarget) continue
        }
        if (!samePicker(picker, next)) return next
      }
    }
    actionError = null
    update({ sending: true, error: null })
    try {
      if (choice === 'cancel') {
        const next = await write('cancelPicker')
        // 强度确认框的 Esc 会退回选择器；只有确认已回到原菜单才继续退出。
        if (picker.kind === 'confirm' && picker.setting === 'effort' && next?.kind === 'effort') {
          picker = next
          await write('cancelPicker')
        }
        pickerSession = undefined
        return true
      } else if (picker.kind === 'confirm') {
        await write('confirmSwitch')
      } else {
        const levels = picker.levels
        let at = levels.indexOf(picker.selected)
        const to = levels.indexOf(choice)
        while (at !== to) {
          const step = Math.sign(to - at)
          const next = await write(step < 0 ? 'effortLeft' : 'effortRight')
          at += step
          if (next?.kind !== 'effort' || next.selected !== levels[at]) throw new Error()
          picker = next
        }
        // 只写当前会话的保存键，不改默认档位。缓存变更提示必须再由用户确认。
        active.effortTarget = choice
        await write('effortSession')
      }
      return valid()
    } catch {
      pickerSession = undefined
      actionError = 'Command unconfirmed. Check the terminal before retrying.'
      return false
    } finally {
      // 从模型菜单直接切档时，外层 submit 负责解除发送锁并回读最终结果。
      if (!initial) {
        update({ sending: false, picker: undefined, error: actionError })
        if (!disposed && visible) void refresh()
      } else {
        update({ picker: undefined })
      }
    }
  }

  async function submit(text: string, { images = [], stop = false, permission, onLateConfirmation, turn, setting }: {
    images?: string[]
    stop?: boolean
    permission?: TerminalPermissionMode
    onLateConfirmation?: () => void
    turn?: string
    setting?: TerminalModelSetting
  }) {
    if (disposed || !visible || state.sending || !state.writable || state.working !== stop) return false
    if (!stop && !permission && !text.trim() && !images.length) return false
    const initialMode = state.permissionMode
    if (permission && (!state.canCyclePermission || !terminalPermissionModes.includes(permission))) return false
    const speed = setting && 'fastMode' in setting
    const effort = setting && 'effort' in setting ? setting.effort : undefined
    if (effort !== undefined && (!state.commandPicker || !state.effortPicker || !terminalEffortLevels.includes(effort))) return false
    if (speed && !state.fastModeCommand) return false
    const command = !stop && !images.length && isTerminalChatCommand(text.trim(), !!state.modelIds, !!state.effortPicker, speed, !!state.rewindPicker)
    if (command) text = text.trim()
    if (!stop && !command && /^[!/]/u.test(text.trimStart())) {
      actionError = 'Enter this command in the terminal.'
      update({ error: actionError })
      return false
    }
    if (!turn) pauseQueue()
    clearLive()
    pickerSession = modelNotice = undefined
    const previous = latest
    // 切回终端即放弃未写出的按键，即便在一次 RPC 期间切走又切回也不能继续。
    const current = generation
    const cancelled = () => disposed || !visible || generation !== current
    unconfirmed = undefined
    actionError = null
    let attempted: PendingSubmission | undefined
    clearTimeout(deliveryTimer)
    update({ sending: true, delivery: !stop && !permission && !command ? 'sending' : undefined, permissionTarget: permission, error: null })
    try {
      await refresh()
      if (cancelled() || !latest || !previous || !state.writable || latest.revision !== previous.revision || state.working !== stop) throw new Error()
      const start = latest
      if (turn && (turn !== start.queueTurn || start.status?.source !== 'hook' || start.status.state !== 'done')) return false
      if (setting && (start.model !== previous.model || (speed ? !state.fastModeCommand : !state.commandPicker))) throw new Error()
      if (command && !isTerminalChatCommand(text, !!start.modelIds, !!start.effortPicker, speed, !!start.rewindPicker && !!state.rewindPicker)) throw new Error()
      const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
      let bodyDigest: string | undefined
      let revision = start.revision
      const write = async (action: TerminalChatInputParams['action'], body?: string) => {
        if (cancelled() || !screen()) throw new Error()
        const result = await rpc.input({ ...binding, revision, sendId, action, text: body })
        if (action === 'paste') bodyDigest = result.bodyDigest
        revision = result.revision
      }
      if (permission) {
        if (!initialMode || !state.canCyclePermission || initialMode !== state.permissionMode) throw new Error()
        const reached = await switchPermission(permission, initialMode, () => write('cyclePermission'), cancelled)
        // 最后一次按键后没有下一次写入校验版本，须排除另一端接管或 Hook 已变更的情况。
        await refresh()
        if (cancelled() || !latest || latest.revision !== revision || !state.canCyclePermission) throw new Error()
        if (!reached) {
          actionError = 'Mode unavailable: ' + permission
          return false
        }
        if (state.permissionMode !== permission) throw new Error()
        return true
      }
      if (stop) {
        stoppedAt = entries.findLast((entry) => entry.kind !== 'thinking')?.id
        await write('stop')
        return true
      }
      const initial = screen() ?? []
      const panelCommand = command && /^\/(?:usage|compact|context)(?: |$)/u.test(text) ? text.split(' ', 1)[0] : undefined
      const prior = panelCommand ? readTerminalPanel(initial, start.status, panelCommand)?.text : undefined
      if (!command) priorReply = replyFrame(initial, { kind: 'user', id: sendId, text, imageCount: images.length })
      let expected = ''
      const paste = async (body: string, image: boolean) => {
        if (claudePrompt(screen()) !== expected) throw new Error()
        await write(command ? 'command' : image ? 'image' : 'paste', body)
        // PTY 写入成功只代表排队。确认 xterm 已画出本次粘贴，再单独发回车。
        const deadline = Date.now() + 5000 + Math.min(20000, body.length / 32)
        do {
          await delay(80)
          if (cancelled()) throw new Error()
          const next = claudePrompt(screen(), command ? text : undefined)
          if (next !== null && (command ? matchesPromptBody(next, body) : echoed(expected, next, body, image))) {
            expected = next
            return
          }
        } while (Date.now() < deadline)
        throw new Error()
      }
      for (const image of images) await paste(image, true)
      if (text.trim()) await paste(text, false)
      await delay(100)
      if (cancelled() || claudePrompt(screen(), command ? text : undefined) !== expected) throw new Error()
      if (!command) {
        const check = new TerminalDeliveryCheck(sendId, start, text, images.length, bodyDigest)
        attempted = unconfirmed = { check, confirm: onLateConfirmation }
      }
      await write('submit')
      if (panelCommand && !cancelled()) {
        liveCommand = { name: panelCommand, expires: Date.now() + 120_000, prior, revision }
        scheduleSample()
      }
      // 写入成功不代表选择或审批已经完成。
      if (command) {
        if (!cancelled() && state.commandPicker && (text === '/effort' || text.startsWith('/model '))) {
          pickerSession = { command: text, revision, sendId, expires: Date.now() + 120000 }
          // 刚写回车时屏幕可能仍是命令补全。稍等 CLI 重绘，再读最后一个面板。
          await delay(200)
          update({ writable: false, canCyclePermission: false })
          if (effort) {
            // 菜单中点选的档位仅对刚发出的 /effort 有效。等待重绘期间不重发命令，也不自动确认重读历史。
            const deadline = Date.now() + 3000
            while (!cancelled() && pickerSession?.sendId === sendId && Date.now() < deadline) {
              const panel = terminalCommandPicker(screen(), text)
              if (panel?.kind === 'effort') return await pickCommand(effort, panel)
              await delay(80)
            }
            if (cancelled()) return false
            pickerSession = undefined
            throw new Error()
          }
        }
        return true
      }
      if (attempted) attempted.revision = revision
      // 只接受官方提交事件作为确认。回执丢失时保留草稿，禁止自动重发。
      for (let i = 0; i < 12 && !disposed; i++) {
        await delay(250)
        await refresh()
        if (!latest) break
        const result = attempted?.check.result(latest.submitted)
        if (result === 'accepted' || result === 'verified') return true
        if (result === 'unknown' || result === 'mismatch') break
      }
      throw new Error()
    } catch {
      const result = attempted?.check.result(latest?.submitted) ?? 'sending'
      unconfirmed = result === 'sending' || result === 'submitted' ? attempted : undefined
      if (attempted) update({ writable: false, canCyclePermission: false, delivery: result === 'mismatch' ? 'mismatch' : 'unknown' })
      actionError = stop ? 'Stop unconfirmed. Check the terminal.'
        : permission ? 'Permission mode unconfirmed. Check the terminal.'
        : command ? 'Command unconfirmed. Check the terminal before retrying.'
        : deliveryError(result)
      return false
    } finally {
      update({ sending: false, delivery: state.delivery === 'sending' ? undefined : state.delivery,
        permissionTarget: undefined, error: actionError ?? state.error })
      if (!disposed && visible && (!permission || actionError)) void refresh()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    unsubscribe?.()
    clearLive()
    clearTimeout(timer)
    clearTimeout(deliveryTimer)
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      unsubscribe = rpc.subscribe?.(onEvent)
      onState(state)
      if (visible) void poll()
    },
    setVisible(next) {
      if (disposed || visible === next) return
      visible = next
      if (!visible) {
        clearLive()
        dirty = false
        subagentCursor = undefined
        pauseQueue()
        pickerSession = modelNotice = undefined
        update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined })
      }
      generation++
      clearTimeout(timer)
      if (visible && started) void poll()
    },
    dispose,
    send: (text, images = [], onLateConfirmation) => submit(text, { images, onLateConfirmation }),
    async setModelOption(model, setting) {
      if (!model || model !== state.model) return false
      const command = 'effort' in setting ? '/effort' : setting.fastMode ? '/fast on' : '/fast off'
      return submit(command, { setting })
    },
    pickCommand: (choice) => pickCommand(choice),
    setPermissionMode: (mode) => submit('', { permission: mode }),
    async stop() { await submit('', { stop: true }) },
    earlier: () => refresh(true),
    enqueue(text) {
      if (disposed || !visible || !state.canQueue || state.sending || state.queuePaused || !latest?.queueTurn ||
          !text.trim() || /^[!/]/u.test(text.trimStart())) return false
      queuedTurn = latest.queueTurn
      update({ queued: [...(state.queued ?? []), text] })
      return true
    },
    removeQueued(index) {
      if (disposed || state.sending || !state.queued?.[index]) return
      const queued = state.queued.filter((_, i) => i !== index)
      if (!queued.length) queuedTurn = undefined
      update({ queued, queuePaused: !!queued.length && state.queuePaused })
    },
  }
}
