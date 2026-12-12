import type { TermAgentBlockKind, TermAgentState } from './protocol.mts'

export const CLAUDE_HOOK_EVENTS = [
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Elicitation',
  'ElicitationResult',
  'Stop',
  'StopFailure',
] as const
export type ClaudeHookEventName = (typeof CLAUDE_HOOK_EVENTS)[number] | 'SessionStart'

export type ClaudeHookEvent = {
  name: ClaudeHookEventName
  toolName?: string
  /** 子 Agent 的事件带 agent_id：它的工具调用不代表主会话的状态 */
  agentId?: string
  notificationType?: string
  /** SessionEnd 的原因：clear、resume、logout、prompt_input_exit 等 */
  reason?: string
  /** SessionStart 的来源：startup、resume、clear、compact */
  source?: string
  model?: string
  /** 事件所属会话；CLI 里 /clear、/resume 后换成新会话，据此让终端跟随 */
  sessionId?: string
  /** CLI 当前工作目录；CLI 里 /cd 后随之变化，客户端据此解析输出里的相对路径 */
  cwd?: string
}

const ASK_USER_QUESTION = 'AskUserQuestion'

/** 终端标题或 OSC 7501 给出的另一路活动判断；null 表示无从判断。 */
export type SecondaryActivity = 'working' | 'idle' | null

// eslint-disable-next-line no-control-regex
const TERMINAL_REPLY_RE = /^(?:\x1b\[[\d;?>]*[A-Za-z~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/

/**
 * xterm 自动回给程序的查询应答（光标位置、设备属性、颜色）、焦点进出与方向键都是转义序列，
 * 不代表用户回到终端处理了结果。
 */
export function isTerminalReply(data: string): boolean {
  return TERMINAL_REPLY_RE.test(data)
}

/** 一个 Claude 终端的 Hook 状态。没有收到过 Hook（旧版 CLI、被策略禁用）时 resolve 返回 null，退回其他来源。 */
export class ClaudeHookTracker {
  private state: TermAgentState | null = null
  private kind: TermAgentBlockKind | undefined
  /** 用户在运行或等待途中按了键：Esc/Ctrl+C 可能中断这一轮，回车或数字键可能回答了对话框 */
  private pending: 'answer' | 'interrupt' | null = null

  get active(): boolean {
    return this.state !== null
  }

  /** 读入一个 Hook 事件；状态可能变化时返回 true。 */
  event(event: ClaudeHookEvent): boolean {
    const before = this.key()
    const sub = Boolean(event.agentId)
    switch (event.name) {
      case 'SessionStart':
        // 压缩在同一会话里继续，状态由后续事件决定；启动、/clear、/resume 后都在等输入。
        if (event.source !== 'compact') this.set('idle')
        break
      case 'SessionEnd':
        // /clear 结束旧会话后立即开始新会话，回到空闲。
        this.set('idle')
        break
      case 'UserPromptSubmit':
        this.set('working')
        break
      case 'PreToolUse':
        // 后台子 Agent 在主会话结束后仍会调用工具，不能把已完成改回运行中。
        if (sub) break
        if (event.toolName === ASK_USER_QUESTION) this.set('blocked', 'question')
        else this.set('working')
        break
      case 'PostToolUse':
      case 'PostToolUseFailure':
        if (!sub) this.set('working')
        break
      case 'PermissionRequest':
        // 子 Agent 请求审批同样要等用户处理。
        this.set('blocked', event.toolName === ASK_USER_QUESTION ? 'question' : 'permission')
        break
      case 'Notification':
        if (this.state !== 'working' && this.state !== 'blocked') break
        if (event.notificationType === 'permission_prompt' && this.state !== 'blocked') this.set('blocked', 'permission')
        else if (event.notificationType === 'elicitation_dialog') this.set('blocked', 'question')
        break
      case 'Elicitation':
        this.set('blocked', 'question')
        break
      case 'ElicitationResult':
        this.set('working')
        break
      case 'Stop':
        this.set('done')
        break
      case 'StopFailure':
        if (!sub) this.set('error')
        break
    }
    // 中断正在运行的工具会先补发 PostToolUseFailure，此时仍要等另一路证实中断。
    const toolEnded = event.name === 'PostToolUse' || event.name === 'PostToolUseFailure'
    if (!(toolEnded && this.pending === 'interrupt')) this.pending = null
    return this.key() !== before
  }

  /** 记录用户输入，等标题或 OSC 7501 证实后再改状态（见 resolve）。 */
  input(data: string): void {
    if (this.state !== 'working' && this.state !== 'blocked') return
    if (data === '\x1b' || data === '\x03') this.pending = 'interrupt'
    else if (this.state === 'blocked' && /[\r\d]/.test(data) && !isTerminalReply(data)) this.pending = 'answer'
  }

  /**
   * 合并另一路活动判断：
   * - 按 Esc/Ctrl+C 中断时 Claude 不发 Stop，另一路转为空闲即视为中断，回到空闲；
   * - 审批通过后工具运行期间没有 Hook，另一路转为工作即视为已回答；
   * - Hook 认为空闲或完成、另一路却在工作（如手动 /compact、后台任务唤醒），显示运行中。
   */
  resolve(secondary: SecondaryActivity): { state: TermAgentState; kind?: TermAgentBlockKind } | null {
    if (this.state === null) return null
    if (this.pending === 'interrupt' && (this.state === 'working' || this.state === 'blocked') && secondary === 'idle') {
      this.set('idle')
      this.pending = null
    } else if (this.pending === 'answer' && this.state === 'blocked' && secondary === 'working') {
      this.set('working')
      this.pending = null
    }
    if ((this.state === 'idle' || this.state === 'done') && secondary === 'working') return { state: 'working' }
    return this.state === 'blocked' && this.kind ? { state: 'blocked', kind: this.kind } : { state: this.state }
  }

  /** CLI 退出：清空，之后若用户在同一 Shell 里手动再开 Claude 则退回推断。 */
  reset(): void {
    this.state = null
    this.kind = undefined
    this.pending = null
  }

  private set(state: TermAgentState, kind?: TermAgentBlockKind): void {
    this.state = state
    this.kind = state === 'blocked' ? kind : undefined
  }

  private key(): string {
    return `${this.state ?? ''}:${this.kind ?? ''}`
  }
}
