import type { TerminalChatReadResult } from './protocol.mts'
import { withoutTerminalImageMarkers, type TerminalTranscriptEntry } from './protocol.mts'

export type TerminalDelivery = 'sending' | 'submitted' | 'verified' | 'accepted' | 'mismatch' | 'unknown'

const normalize = (text: string) => text.replace(/\r\n?/gu, '\n').trim()

/** 只消费本次提交之后的增量页。回执和转录可能以任意顺序到达。 */
export class TerminalDeliveryCheck {
  private outcome: 'waiting' | 'verified' | 'mismatch' | 'unknown' | 'accepted'
  private cursor?: string
  private readonly expected: string
  private readonly previousSend?: string

  readonly sendId: string
  private readonly images: number
  private readonly digest?: string

  constructor(
    sendId: string,
    start: TerminalChatReadResult,
    text: string,
    images: number,
    digest?: string,
  ) {
    this.sendId = sendId
    this.images = images
    this.digest = digest
    this.cursor = start.after
    this.previousSend = start.submitted
    this.expected = normalize(text)
    // 旧 daemon 或首次启动还没有转录文件时，沿用 Hook 确认，不宣称核对过完整内容。
    this.outcome = !start.deliveryCheck || start.unavailable ? 'accepted'
      : !start.after || start.incompleteTail ? 'unknown' : 'waiting'
  }

  observe(page: TerminalChatReadResult, after: string | undefined, existing: TerminalTranscriptEntry[], earlier: boolean,
    revision?: string) {
    if (this.outcome === 'accepted' || this.outcome === 'unknown' || this.outcome === 'mismatch') return
    const takenOver = revision && page.revision !== revision && page.writable && page.submitted !== this.sendId
    if (page.reset || takenOver || (page.submitted && page.submitted !== this.previousSend && page.submitted !== this.sendId)) {
      this.outcome = 'unknown'
      return
    }
    if (earlier || page.unavailable) return
    if (!page.after || after !== this.cursor || !page.deliveryCheck) {
      this.outcome = 'unknown'
      return
    }
    this.cursor = page.after
    const users = page.entries.filter((entry) => entry.kind === 'user')
    const row = users[0]
    if (!row) return
    // 连续同文只认唯一的新记录。翻页、重放、同一批多条输入均不能替用户清稿。
    if (this.outcome !== 'waiting' || users.length !== 1 || page.after === after ||
        existing.some((entry) => entry.id === row.id)) {
      this.outcome = 'unknown'
      return
    }
    const same = row.bodyDigest
      ? row.bodyDigest === this.digest
      : normalize(row.text) === this.expected ||
        (this.images > 0 && normalize(withoutTerminalImageMarkers(row.text, this.images)) === this.expected)
    this.outcome = same && (row.imageCount ?? 0) === this.images ? 'verified' : 'mismatch'
  }

  result(submitted?: string): TerminalDelivery {
    if (submitted !== this.sendId) return 'sending'
    return this.outcome === 'waiting' ? 'submitted' : this.outcome
  }
}
