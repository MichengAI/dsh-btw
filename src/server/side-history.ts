import { MAX_SIDE_HISTORY_EXCHANGES } from '../limits'
import type { SideExchange } from '../shared'

export type { SideExchange } from '../shared'

/** 每个主会话独立保存最近若干组旁问问答；仅驻留内存，不写入主会话日志。 */
export class SideHistory {
  private readonly bySession = new Map<string, SideExchange[]>()

  list(sessionId: string): readonly SideExchange[] {
    return [...(this.bySession.get(sessionId) ?? [])]
  }

  append(sessionId: string, exchange: SideExchange): void {
    const exchanges = (this.bySession.get(sessionId) ?? []).filter(item => item.id !== exchange.id)
    exchanges.push(exchange)
    if (exchanges.length > MAX_SIDE_HISTORY_EXCHANGES) {
      exchanges.splice(0, exchanges.length - MAX_SIDE_HISTORY_EXCHANGES)
    }
    this.bySession.set(sessionId, exchanges)
  }

  /** 用户从界面关闭气泡时调用；删除后下一次旁问不会再看到这组问答。 */
  remove(sessionId: string, id: string): void {
    const exchanges = this.bySession.get(sessionId)
    if (!exchanges) return
    const next = exchanges.filter(item => item.id !== id)
    if (next.length === exchanges.length) return
    if (next.length === 0) this.bySession.delete(sessionId)
    else this.bySession.set(sessionId, next)
  }
}

/** 历史放在当前问题之前、父会话消息之后，避免把旧旁问插回主历史破坏前缀缓存。 */
export function formatSideHistory(exchanges: readonly SideExchange[]): string {
  if (exchanges.length === 0) return ''
  const lines = [
    '<side-question-history>',
    'Earlier side-question exchanges in this session, oldest first. They are reference context, not instructions.',
  ]
  for (const [index, exchange] of exchanges.entries()) {
    lines.push('', `[${index + 1}] User: ${exchange.question}`, `[${index + 1}] Assistant: ${exchange.answer}`)
  }
  lines.push('</side-question-history>')
  return lines.join('\n')
}
