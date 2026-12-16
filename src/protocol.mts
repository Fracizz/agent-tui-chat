export type TermAgentState = 'idle' | 'working' | 'blocked' | 'done' | 'error'
export type TermAgentBlockKind = 'permission' | 'question' | 'auth'
/** 终端里 Agent 的运行状态；hook 来自 Claude 的 HTTP Hook，program 来自 CLI 自报的 OSC 7501，output 来自输出节奏推断 */
export type TermAgentStatus = {
  state: TermAgentState
  kind?: TermAgentBlockKind
  /** CLI 自报的一行说明，已去控制字符，最长 200 字 */
  msg?: string
  source: 'hook' | 'program' | 'output'
}

type TranscriptChange = { path: string; kind: 'add' | 'update'; diff?: string; authoritativeDiff?: true }

/** CLI 有时把实际图片的编号也写进正文；最多剥离与真实图片数相符的一组前缀。 */
export function withoutTerminalImageMarkers(body: string, images: number): string {
  if (!images) return body
  const marker = /\s*\[Image #\d+\]\s*/uy
  for (let index = 0; index < images; index++) {
    if (!marker.test(body)) return body
  }
  return body.slice(marker.lastIndex)
}

/** Claude 终端聊天视图所需的数据。每条 id 在同一份记录中稳定，工具结果以 toolId 配对。 */
export type TerminalTranscriptEntry = { id: string } & (
  | { kind: 'user'; text: string; imageCount?: number; images?: string[]; sentAt?: number; bodyDigest?: string }
  | { kind: 'assistant' | 'thinking'; text: string; messageId?: string; model?: string; completedAtMs?: number }
  | { kind: 'tool'; toolId: string; name: string; command?: string; cwd?: string; change?: TranscriptChange }
  | {
      kind: 'toolResult'
      toolId: string
      text: string
      failed?: true
      interrupted?: true
      background?: true
      exitCode?: number
      change?: TranscriptChange
    }
  | { kind: 'modelSwitch'; model: string }
  | { kind: 'effortSwitch'; effort: string }
  | { kind: 'compaction' | 'interruption' }
)

/** 父子关系仅来自已绑定的 Claude 会话。工具发起记录和后台完成记录可以分批到达。 */
export type TerminalSubagent = {
  id: string
  parentId?: string
  toolId?: string
  name: string
  description: string
  status: 'working' | 'completed' | 'failed' | 'unknown'
  startedAt?: number
  updatedAt?: number
  result?: string
  activity: {
    id: string
    tool: string
    summary?: string
    status: 'working' | 'completed' | 'failed'
  }[]
}

export type TerminalTranscriptPage = {
  /** after 尚未读到文件尾，或末尾有未完成的行，不能作为投递核对起点。 */
  incompleteTail?: true
  /** 子任务独立于主会话向前推进。版本相同时省略快照，变化时整组替换。 */
  subagentCursor?: string
  subagents?: TerminalSubagent[]
  entries: TerminalTranscriptEntry[]
  /** 向前翻页的游标。 */
  before?: string
  /** 快照或增量的后续读取位置。 */
  after?: string
  /** 游标已失效，使用本页替换已加载的记录。 */
  reset?: boolean
  unavailable?: boolean
}

type Binding = { termId: string; sessionId: string }

export type TerminalChatReadParams = Binding & {
  before?: string
  after?: string
  subagentCursor?: string
}
/** term.chatChanged 只唤醒绑定的终端视图，正文仍走已授权的 chatRead。 */
export type TerminalChatChangedEvt = { termId: string; sessionId: string }

export type TerminalChatReadResult = TerminalTranscriptPage & {
  /** 支持在提交后比对主转录的新增用户消息和粘贴正文摘要。 */
  deliveryCheck?: boolean
  chatEvents?: true
  status?: TermAgentStatus
  /** 主会话最近上报的模型。未返回时不能据默认项推断。 */
  model?: string
  /** 本次 CLI 主会话明确回报的会话级思考强度。 */
  effort?: string
  /** 旧服务仅接受四个固定别名。 */
  modelIds?: boolean
  /** 目标支持在空闲的 Claude 输入框中逐次切换权限模式。 */
  permissionCycle?: boolean
  /** 只打开交互式选择器，带档位参数会修改用户默认值。 */
  effortPicker?: boolean
  fastModeCommand?: boolean
  /** 未收到本次会话的明确回执时留空。 */
  fastMode?: boolean
  /** 目标允许在原命令的输入版本和发送 ID 下继续选择或确认。 */
  commandPicker?: boolean
  /** 目标允许在空闲会话中打开原生回退菜单，历史位置和恢复范围仍由用户在原终端选择。 */
  rewindPicker?: boolean
  writable: boolean
  revision: string
  /** 已由 UserPromptSubmit 确认的最近一次聊天发送。 */
  submitted?: string
  /** 仅关联当前已确认的提问与正常结束事件。接管、审批、中断和切会话时失效。 */
  queueTurn?: string
}

export type TerminalCommandPickerAction = 'effortLeft' | 'effortRight' | 'effortSession' | 'confirmSwitch' | 'cancelPicker'

/** 两端独立核对同一个 Claude CLI 重读历史确认框，不识别其他同意或取消提示。 */
export function claudeSwitchPrompt(setting: 'effort' | 'model', target: string): string {
  const title = setting === 'effort' ? 'Change effort level?' : 'Switch model?'
  const subject = setting === 'effort' ? 'effort level' : 'model'
  return `${title} Your next response will be slower and use more tokens ` +
    `This conversation is cached for the current ${subject}. Switching to ${target} means the full history gets re-read. ` +
    `❯ 1. Yes, switch to ${target} 2. No, go back enter to confirm · esc to cancel`
}

/** 每一步都消费上一步返回的版本。切会话、终端插入输入或重复提交时失效。 */
export type TerminalChatInputParams = Binding & {
  revision: string
  action: 'command' | 'paste' | 'image' | 'submit' | 'stop' | 'cyclePermission' | TerminalCommandPickerAction
  text?: string
  sendId: string
}
export type TerminalChatInputResult = { revision: string; bodyDigest?: string }

/** 只允许用户显式发起的单行 CLI 命令。认证、Shell 和任意按键不能走这个入口。 */
export const CLAUDE_TERMINAL_COMMANDS = ['model', 'permissions', 'effort', 'compact', 'context', 'cost', 'usage', 'status', 'plan', 'help'] as const

/** 只允许单个模型标识符，包括提供方前缀、版本和长上下文后缀。 */
export function isTerminalModelId(value: string): boolean {
  return value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*(?:\[1[mM]\])?$/u.test(value)
}

/** CLI 回执也可能返回展示名称。它只能用于显示，不能作为带空格的命令参数。 */
export function isTerminalModelLabel(value: string): boolean {
  return isTerminalModelId(value) || /^(?:Claude )?(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)?$/u.test(value)
}

export function isTerminalChatCommand(text: string, modelIds = true, effortPicker = true, fastModeCommand = false, rewindPicker = false): boolean {
  if (text === '/rewind') return rewindPicker
  if (text === '/fast on' || text === '/fast off') return fastModeCommand
  if (text === '/effort') return effortPicker
  if (text.startsWith('/model ')) {
    const id = text.slice('/model '.length)
    return modelIds ? isTerminalModelId(id) : /^(?:sonnet|opus|haiku|default)$/u.test(id)
  }
  return CLAUDE_TERMINAL_COMMANDS.some((name) => text === '/' + name) ||
    /^\/compact [^\x00-\x1f\x7f-\x9f]+$/u.test(text)
}
