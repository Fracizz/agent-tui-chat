import type { TermAgentStatus } from './protocol.mts'
import { withoutTerminalImageMarkers, type TerminalTranscriptEntry } from './protocol.mts'

export type TerminalPanel = { kind: 'permission' | 'question' | 'usage' | 'context' | 'compact'; text: string }

const divider = /^\s*[─▔]{8,}\s*$/u
const prompt = /^\s*❯(?:\s|$)/u
const textOnly = (line: string) => line.replace(/^\s*│\s?|\s*│\s*$/gu, '').trimEnd()

// Claude 自行排版输入区，xterm 的 isWrapped 不会标出这些折行。
// 只在屏幕换行处匹配原文换行或行尾被裁掉的空格，正文中的空格和缩进必须一致。
export function matchesPromptBody(visible: string, text: string): boolean {
  const expected = text.replace(/\r\n?/gu, '\n').replace(/\t/gu, '    ').trimEnd()
  let offset = 0
  const rows = visible.split('\n')
  for (const [index, row] of rows.entries()) {
    if (index > 0) {
      if (!row.startsWith('  ')) return false
      while (expected[offset] === ' ') offset++
      if (expected[offset] === '\n') offset++
    }
    const body = index ? row.slice(2) : row
    if (!expected.startsWith(body, offset)) return false
    offset += body.length
  }
  return offset === expected.length
}

// 只展示有本轮会话证据的可见正文。终端的断行和缩进是排版结果，不写入消息历史或思考区。
export function replyFrame(lines: string[], last: TerminalTranscriptEntry | undefined): string | undefined {
  if (last?.kind !== 'user' || !last.text.trim()) return
  const bottom = lines.findLastIndex((line) => divider.test(line))
  const top = lines.findLastIndex((line, i) => i < bottom && divider.test(line))
  if (top < 1 || bottom !== top + 2 || lines[top + 1]?.trim() !== '❯') return
  const sent = lines.findLastIndex((line, i) => i < top && prompt.test(line))
  if (sent < 0) return
  // 圆点只能出现在左侧标记列，正文内部的项目符号不能作为新回复起点。
  const start = lines.findIndex((line, i) => i > sent && i < top && /^[⏺●]\s/u.test(line))
  if (start < 0) return
  // 末尾空行是终端间距，正文内空行的缩进已被 xterm 裁掉。只在预览匹配时补齐。
  const shown = [lines[sent]!.trimStart().slice(2), ...lines.slice(sent + 1, start).map((line) => line || '  ')]
    .join('\n').trimEnd()
  const count = last.imageCount ?? 0
  const expected = withoutTerminalImageMarkers(last.text, count)
  const visible = withoutTerminalImageMarkers(shown, count)
  if (!expected.trim() || (count && visible === shown) || !matchesPromptBody(visible, expected)) return
  // 有编号的历史记录还要逐一比对编号，不能拿同文但不同图的旧回复当预览。
  if (expected !== last.text) {
    const markers = (text: string, body: string) => text.slice(0, text.length - body.length).replace(/\s+/gu, '')
    if (markers(shown, visible) !== markers(last.text, expected)) return
  }
  const first = lines[start]!.slice(2)
  if (/^[\w.-]+\(|^(?:Thinking|Reading|Writing|Running|Searching|Editing)\b.*…/u.test(first)) return
  const body = [first]
  for (let i = start + 1; i < top; i++) {
    const line = lines[i]!
    if (/^\s*[✳✢✽✶✻✱·\u2800-\u28ff].*…/u.test(line) || /esc to interrupt/iu.test(line)) break
    if (line.trim() && (!line.startsWith('  ') || /^\s*⎿/u.test(line))) return
    body.push(line.slice(2))
  }
  const result = body.join('\n').trimEnd()
  if (result && result.length <= 8192) return result
}

// 预览可以被下一帧替换。只显示两次采样共有的内容，单行也能提前出现。
export function stablePreview(previous?: string, next?: string): string | undefined {
  if (previous && next?.startsWith(previous)) return previous
}

function decision(lines: string[], kind: 'permission' | 'question'): TerminalPanel | undefined {
  const selected = lines.findLastIndex((line) => /^\s*❯\s*\d+[.)]\s/u.test(textOnly(line)))
  if (selected < 0) return
  const start = lines.findLastIndex((line, i) => i < selected && (divider.test(line) || /^\s*╭─+/u.test(line)))
  if (start < 0 || lines.length - start > 60) return
  const body = lines.slice(start + 1).map(textOnly).filter((line) => line.trim() && !divider.test(line) && !/^\s*╰─/u.test(line))
  if (body.some((line) => /^\s*❯(?!\s*\d+[.)])/u.test(line)) ||
    body.filter((line) => /^\s*(?:❯\s*)?\d+[.)]\s/u.test(line)).length < 2) return
  const text = body.join('\n').trim()
  if (text.length <= 4096 && /[?？]|Enter to (?:confirm|select|submit)/iu.test(text)) return { kind, text }
}

/** 只读当前面板。审批与提问只在 Hook 明确标记时展示，操作仍由用户在原终端完成。 */
export function readTerminalPanel(lines: string[], status?: TermAgentStatus, command?: string): TerminalPanel | undefined {
  if (status?.state === 'blocked') {
    if (status.source === 'hook' && (status.kind === 'permission' || status.kind === 'question')) {
      return decision(lines, status.kind)
    }
    return
  }
  if (command === '/usage') {
    const header = lines.findLastIndex((line) => /\bSettings\b.*\bUsage\b|^\s*Usage\s*$/u.test(line))
    if (header < 0) return
    const section = lines.slice(header + 1).map(textOnly).join(' ').replace(/\s+/gu, ' ')
    if (!/esc to (?:cancel|close|exit|dismiss)/iu.test(section) || section.includes('❯')) return
    const windows = Array.from(section.matchAll(/(Current (?:session|week)(?: \([^)\n]{1,48}\))?)\s+[█▁-▟░▒▓ ]*(\d{1,3}% used)(?: (Resets .{1,72}?)(?= Current | Esc |$))?/giu))
    if (windows.length) return { kind: 'usage', text: windows.slice(0, 5).map(([, name, usage, reset]) =>
      [name, usage, reset].filter(Boolean).join(' · ')).join('\n') }
  }
  if (command === '/context') {
    const header = lines.findLastIndex((line) => /^\s*(?:⎿\s*)?Context usage\s*$/iu.test(line))
    if (header < 0) return
    const rows: string[] = []
    for (const line of lines.slice(header + 1)) {
      if (divider.test(line) || prompt.test(line)) break
      const match = /(?:^|\s)((?:[\w.-]+ · )?[\d.,]+[mk]?\s*\/\s*[\d.,]+[mk]? tokens.*|(?:System prompt|System tools|MCP tools|Custom agents|Memory files|Skills|Messages|Free space|Autocompact buffer)\s*:?\s*[\d.,]+[km]? tokens.*)$/iu.exec(line)
      if (match) rows.push(match[1]!.slice(0, 140))
    }
    if (rows.length) return { kind: 'context', text: rows.slice(0, 12).join('\n') }
  }
  if (command === '/compact') {
    const row = lines.findLast((line) => /^\s*[✳✢✽✶✻✱·\u2800-\u28ff⎿]?\s*Compact(?:ing|ed) (?:conversation|context)\b/iu.test(line))
    if (row) return { kind: 'compact', text: row.trim().slice(0, 140) }
  }
}
