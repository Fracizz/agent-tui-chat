export const terminalPermissionModes = ['default', 'acceptEdits', 'plan', 'auto'] as const
export type TerminalPermissionMode = typeof terminalPermissionModes[number]

const modes = new Map<string, TerminalPermissionMode>([
  ['manual mode on', 'default'], ['accept edits on', 'acceptEdits'],
  ['plan mode on', 'plan'], ['auto mode on', 'auto'],
])

// 只认输入区下方的 Claude 原生状态标记。缺少标记不能推断是默认模式。
export function terminalPermissionMode(lines: string[] | null): TerminalPermissionMode | undefined {
  if (!lines) return
  let current: TerminalPermissionMode | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (/^─{8}/u.test(line)) return current
    // 本地斜杠命令执行期间，Hook 仍可能处于 idle，底栏却已显示可以中断。
    if (/esc to interrupt/iu.test(line)) return
    const label = /^(?:⏸|⏵⏵)\uFE0F?\s+(.+? on)(?:\s|$)/u.exec(line)?.[1]
    if (!label) continue
    if (current || !modes.has(label)) return
    current = modes.get(label)
  }
}
