import { MAX_QUESTION_LENGTH, MAX_REFERENCE_LENGTH, type PendingReplyInfo, type SideExchange, type SideHistorySnapshot, type SideHistoryStatus, type SideResult } from '../shared'
import { translate, type BtwTranslate } from '../locales'
import { MAX_SIDE_HISTORY_EXCHANGES } from '../limits'

const MAX_BUBBLES_PER_SESSION = 20

/** 局域网明文 HTTP 等非安全上下文不暴露 crypto.randomUUID，getRandomValues 不受该限制。 */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface Bubble {
  id: string
  sessionId: string
  question: string
  reference?: string
  answer: string
  phase: 'answering' | 'done' | 'error' | 'closing'
  error?: string
  closeFailed?: boolean
  pendingReply?: PendingReplyInfo
  replyState?: 'pending' | 'sending' | 'sent' | 'cancelled' | 'error' | 'unknown'
  replyError?: string
}
export interface SideTransport {
  run(session: string, id: string, question: string, signal: AbortSignal, reference?: string): Promise<SideResult>
  close(session: string, id: string): Promise<SideResult>
  history?(session: string, periodic?: boolean): Promise<SideHistoryStatus | SideHistorySnapshot>
  clearHistory?(session: string): Promise<SideHistoryStatus>
  confirmReply?(session: string, id: string, token: string): Promise<SideResult>
  cancelReply?(session: string, id: string, token: string): Promise<SideResult>
}

const EMPTY_MEMORY: SideHistoryStatus = { count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES }

/** 宿主在进入 handler 前明确拒绝启动；没有后台任务需要清理。 */
export class SideRequestNotStartedError extends Error {}

/** 仅内存 UI 状态；关闭请求与答案返回按请求身份分别收敛。 */
export class BubbleStore {
  private snapshot: readonly Bubble[] = []
  private readonly listeners = new Set<() => void>()
  private readonly active = new Map<string, AbortController>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly notStarted = new Set<string>()
  private readonly runEnd = new Map<string, 'pending' | 'success' | 'not-started' | 'aborted' | 'failed'>()
  private readonly closeFenced = new Set<string>()
  private readonly admitting = new Set<string>()
  private readonly memoryBySession = new Map<string, SideHistoryStatus>()
  private readonly backedGenerations = new Map<string, number>()
  private readonly detachedBubbles = new Set<string>()
  private readonly refreshVersions = new Map<string, number>()
  private readonly clearEpochs = new Map<string, number>()
  private readonly clearInFlightVersions = new Map<string, number>()
  private readonly bubbleClearEpoch = new Map<string, number>()
  private disposed = false
  constructor(private readonly transport: SideTransport, private readonly t: BtwTranslate = translate()) {}
  getSnapshot = (): readonly Bubble[] => this.snapshot
  getMemoryStatus = (sessionId: string): SideHistoryStatus => this.memoryBySession.get(sessionId) ?? EMPTY_MEMORY
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }

  private clearEpochOf(sessionId: string): number {
    return this.clearEpochs.get(sessionId) ?? 0
  }

  async refreshHistory(sessionId: string, periodic = false): Promise<SideHistoryStatus> {
    if (!this.transport.history || this.disposed) return this.getMemoryStatus(sessionId)
    const version = (this.refreshVersions.get(sessionId) ?? 0) + 1
    const startClearEpoch = this.clearEpochOf(sessionId)
    this.refreshVersions.set(sessionId, version)
    try {
      const result = periodic ? await this.transport.history(sessionId, true) : await this.transport.history(sessionId)
      if (
        this.disposed
        || (this.refreshVersions.get(sessionId) ?? 0) !== version
        || this.clearEpochOf(sessionId) !== startClearEpoch
      ) return this.getMemoryStatus(sessionId)
      const { exchanges, ...status } = result as SideHistoryStatus & { exchanges?: readonly SideExchange[] }
      const statusOnly: SideHistoryStatus = {
        count: status.count,
        maxExchanges: status.maxExchanges,
        ...(status.totalChars === undefined ? {} : { totalChars: status.totalChars }),
        ...(status.maxSessionChars === undefined ? {} : { maxSessionChars: status.maxSessionChars }),
        ...(status.generation === undefined ? {} : { generation: status.generation }),
      }
      this.memoryBySession.set(sessionId, statusOnly)
      if (Array.isArray(exchanges)) this.hydrate(sessionId, exchanges, status.generation ?? 0)
      else this.notify()
      return statusOnly
    } catch {
      return this.getMemoryStatus(sessionId)
    }
  }

  async clearHistory(sessionId: string): Promise<SideHistoryStatus> {
    if (!this.transport.clearHistory || this.disposed) return this.getMemoryStatus(sessionId)
    const clearSeq = (this.clearInFlightVersions.get(sessionId) ?? 0) + 1
    this.clearInFlightVersions.set(sessionId, clearSeq)
    const status = await this.transport.clearHistory(sessionId)
    if (!this.disposed && (this.clearInFlightVersions.get(sessionId) ?? 0) === clearSeq) {
      const nextEpoch = this.clearEpochOf(sessionId) + 1
      this.clearEpochs.set(sessionId, nextEpoch)
      // 推进 refresh 版本使并发在途的旧刷新失效，清空结果不会被旧计数覆盖。
      this.refreshVersions.set(sessionId, (this.refreshVersions.get(sessionId) ?? 0) + 1)
      // 清空只释放模型记忆，已打开的气泡转为本地保留直至用户关闭或页面刷新。
      this.detachSessionBubbles(sessionId)
      this.memoryBySession.set(sessionId, status)
      // 清空当前会话记忆会同步作废服务端待确认回传，立即移除清空前气泡上已失效的确认卡；跳过已在途发送中的 confirmReply 避免状态跳变。
      this.publish(this.snapshot.map(item => (
        item.sessionId === sessionId
          && (this.bubbleClearEpoch.get(item.id) ?? 0) < nextEpoch
          && item.pendingReply !== undefined
          && item.replyState !== 'sending'
          ? { ...item, pendingReply: undefined, replyState: item.replyState === 'sent' ? 'sent' : 'cancelled', replyError: undefined }
          : item
      )))
    }
    return status
  }

  async confirmReply(id: string): Promise<void> {
    if (this.disposed || !this.transport.confirmReply) return
    const item = this.snapshot.find(bubble => bubble.id === id)
    if (!item?.pendingReply) return
    if (item.replyState === 'sending' || item.replyState === 'sent' || item.replyState === 'cancelled' || item.replyState === 'unknown') return
    if (Date.now() > item.pendingReply.expiresAt) {
      this.update(id, { pendingReply: undefined, replyState: 'error', replyError: this.t('reply.expired') })
      return
    }
    const token = item.pendingReply.token
    this.update(id, { replyState: 'sending', replyError: undefined })
    try {
      const result = await this.transport.confirmReply(item.sessionId, id, token)
      if (result.kind === 'error') {
        this.update(id, { pendingReply: undefined, replyState: 'error', replyError: result.text })
        return
      }
      this.update(id, { pendingReply: undefined, replyState: 'sent', replyError: undefined })
    } catch (error) {
      // 确认请求发出后连接中断，服务端可能已投递；绝不自动重发，也不误报为肯定未发送。
      this.update(id, {
        pendingReply: undefined,
        replyState: 'unknown',
        replyError: this.t('reply.confirmUnknown', { detail: error instanceof Error ? error.message : String(error) }),
      })
    }
  }

  async cancelReply(id: string): Promise<void> {
    if (this.disposed) return
    const item = this.snapshot.find(bubble => bubble.id === id)
    if (!item?.pendingReply) return
    if (item.replyState === 'sending' || item.replyState === 'sent' || item.replyState === 'cancelled') return
    const token = item.pendingReply.token
    this.update(id, { pendingReply: undefined, replyState: 'cancelled', replyError: undefined })
    if (!this.transport.cancelReply) return
    try {
      await this.transport.cancelReply(item.sessionId, id, token)
    } catch {
      // 取消以本地失效为准，服务端 TTL/关闭/清空同样会兜底失效。
    }
  }

  /** 返回已接收请求的标识；满额先等待旧气泡关闭，失败时拒绝且不发送新问题。 */
  async ask(sessionId: string, question: string, reference?: string): Promise<string> {
    if (this.disposed) throw new Error(this.t('error.stopped'))
    if (!question.trim()) throw new Error(this.t('error.empty'))
    if (question.length > MAX_QUESTION_LENGTH) throw new Error(this.t('error.length'))
    if (reference !== undefined && (!reference.trim() || reference.length > MAX_REFERENCE_LENGTH)) throw new Error(this.t('error.reference'))
    if (this.admitting.has(sessionId)) throw new Error(this.t('error.bubbleCapacity'))
    if (this.active.size >= 8) throw new Error(this.t('error.capacity'))
    const sessionBubbles = this.snapshot.filter(item => item.sessionId === sessionId)
    if (sessionBubbles.length >= MAX_BUBBLES_PER_SESSION) {
      const oldest = sessionBubbles.find(item => !this.active.has(item.id) && !this.closing.has(item.id) && !item.closeFailed)
      if (!oldest) throw new Error(this.t('error.bubbleCapacity'))
      this.admitting.add(sessionId)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // 先确认关闭再接收；传输挂起时有界返回，后续关闭仍由原 Promise 接管。
        await Promise.race([this.close(oldest.id), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(this.t('error.bubbleCapacity'))), 5_000)
        })])
      } finally {
        clearTimeout(timer)
        this.admitting.delete(sessionId)
      }
    }
    if (this.disposed) throw new Error(this.t('error.stopped'))
    if (this.snapshot.filter(item => item.sessionId === sessionId).length >= MAX_BUBBLES_PER_SESSION) throw new Error(this.t('error.bubbleCapacity'))
    if (this.active.size >= 8) throw new Error(this.t('error.capacity'))
    const id = newRequestId()
    const controller = new AbortController()
    const startClearEpoch = this.clearEpochOf(sessionId)
    this.bubbleClearEpoch.set(id, startClearEpoch)
    this.active.set(id, controller)
    this.runEnd.set(id, 'pending')
    this.publish([...this.snapshot, { id, sessionId, question, ...(reference === undefined ? {} : { reference }), answer: '', phase: 'answering' }])
    void Promise.resolve().then(() => reference === undefined ? this.transport.run(sessionId, id, question, controller.signal) : this.transport.run(sessionId, id, question, controller.signal, reference)).then(result => {
      if (result.kind === 'success') {
        this.runEnd.set(id, 'success')
        if (!this.snapshot.some(item => item.id === id)) return
        const failedClose = this.closeFenced.has(id) || Boolean(this.snapshot.find(item => item.id === id)?.closeFailed)
        const invalidatedByClear = this.clearEpochOf(sessionId) !== startClearEpoch
        const pendingReply = !failedClose && !this.closing.has(id) && !invalidatedByClear ? result.pendingReply : undefined
        const previewError = !failedClose && !this.closing.has(id) && !invalidatedByClear && !pendingReply ? result.pendingReplyError : undefined
        this.update(id, {
          phase: failedClose ? 'error' : this.closing.has(id) ? 'closing' : 'done',
          answer: result.text,
          ...(failedClose ? {} : { error: undefined }),
          ...(pendingReply ? { pendingReply, replyState: 'pending', replyError: undefined } : {}),
          ...(previewError ? { replyState: 'error', replyError: previewError } : {}),
        })
        if (!failedClose && !this.closing.has(id) && !invalidatedByClear) void this.refreshHistory(sessionId)
        return
      }
      if (controller.signal.aborted) {
        if (this.runEnd.get(id) === 'pending') this.runEnd.set(id, 'aborted')
        this.dropIfCloseCannotFinish(id)
        return
      }
      this.runEnd.set(id, 'failed')
      if (!this.closing.has(id)) this.update(id, { phase: 'error', answer: '', error: result.text })
    }).catch(error => {
      if (this.runEnd.get(id) === 'success') return
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof SideRequestNotStartedError && this.snapshot.some(item => item.id === id)) {
        this.runEnd.set(id, 'not-started')
        this.notStarted.add(id)
        if (this.closeFenced.has(id) || this.closing.has(id)) { this.remove(id); return }
        this.update(id, { phase: 'error', error: message })
        return
      }
      if (controller.signal.aborted) {
        if (this.runEnd.get(id) === 'pending') this.runEnd.set(id, 'aborted')
        this.dropIfCloseCannotFinish(id)
        return
      }
      this.runEnd.set(id, 'failed')
      if (!this.closing.has(id)) this.update(id, { phase: 'error', error: message })
    }).finally(() => { this.active.delete(id) })
    return id
  }

  close(id: string): Promise<void> {
    const existing = this.closing.get(id)
    if (existing) return existing
    const item = this.snapshot.find(bubble => bubble.id === id)
    if (!item) return Promise.resolve()
    if (this.notStarted.has(id)) { this.remove(id); return Promise.resolve() }
    this.update(id, { phase: 'closing', error: undefined, closeFailed: false })
    this.active.get(id)?.abort()
    const operation = Promise.resolve().then(() => this.transport.close(item.sessionId, id)).then(result => {
      if (result.kind === 'error') throw new Error(result.text)
      this.remove(id)
      void this.refreshHistory(item.sessionId)
    }).catch(error => {
      if (this.notStarted.has(id) || this.runEnd.get(id) === 'not-started') { this.remove(id); return }
      if (error instanceof SideRequestNotStartedError) {
        // 关闭被围栏拒绝只说明这次关闭没进 handler，不能说明启动没开始。
        this.closeFenced.add(id)
        const end = this.runEnd.get(id)
        if (end === 'aborted' || end === 'not-started') { this.remove(id); return }
      }
      this.update(id, { phase: 'error', closeFailed: true, error: error instanceof Error ? error.message : String(error) })
    }).finally(() => { this.closing.delete(id); this.active.delete(id) })
    this.closing.set(id, operation)
    return operation
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.all(this.snapshot.map(item => this.close(item.id)))
  }

  private detachSessionBubbles(sessionId: string): void {
    for (const item of this.snapshot) {
      if (item.sessionId === sessionId) this.detachedBubbles.add(item.id)
    }
  }

  /**
   * 用服务端短期记忆校准当前会话的已完成气泡：
   * - 本地已有的成功气泡保留完整答案、引用和回传确认状态，不被历史截断文本覆盖；
   * - 服务端新增的问答按时间顺序恢复为已完成气泡；
   * - 服务端已删除或淘汰的问答移除对应气泡，实现跨标签页同步遗忘；
   * - 回答中/关闭中/出错及已脱离历史的气泡留在本地，直到各自流程收敛或被用户关闭。
   */
  private hydrate(sessionId: string, exchanges: readonly SideExchange[], generation: number): void {
    const serverById = new Map(exchanges.map(exchange => [exchange.id, exchange]))
    const current = this.snapshot.filter(item => item.sessionId === sessionId)
    const nextSession: Bubble[] = []
    const seen = new Set<string>()
    for (const item of current) {
      const exchange = serverById.get(item.id)
      if (exchange) {
        seen.add(item.id)
        this.detachedBubbles.delete(item.id)
        this.backedGenerations.set(item.id, generation)
        nextSession.push(item.phase === 'error' && !item.closeFailed
          ? { id: exchange.id, sessionId, question: exchange.question, answer: exchange.answer, phase: 'done' }
          : item)
        continue
      }
      const backed = this.backedGenerations.get(item.id)
      // 只有已在本代次历史中出现、随后消失的气泡才视为被远端删除；从未入史或属于旧代次的气泡按清空语义本地保留。
      const retainedFromClear = backed !== undefined && backed !== generation
      if (retainedFromClear) this.detachedBubbles.add(item.id)
      if (this.detachedBubbles.has(item.id) || retainedFromClear || backed === undefined
        || item.phase === 'answering' || item.phase === 'closing' || item.phase === 'error' || item.closeFailed) {
        nextSession.push(item)
      } else {
        this.backedGenerations.delete(item.id)
        this.detachedBubbles.delete(item.id)
        this.bubbleClearEpoch.delete(item.id)
      }
    }
    for (const exchange of exchanges) {
      if (seen.has(exchange.id)) continue
      seen.add(exchange.id)
      this.detachedBubbles.delete(exchange.id)
      this.backedGenerations.set(exchange.id, generation)
      nextSession.push({ id: exchange.id, sessionId, question: exchange.question, answer: exchange.answer, phase: 'done' })
    }
    const next = [...this.snapshot.filter(item => item.sessionId !== sessionId), ...nextSession]
    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) {
      this.notify()
      return
    }
    this.publish(next)
  }
  private dropIfCloseCannotFinish(id: string): void {
    if (!this.closeFenced.has(id)) return
    const end = this.runEnd.get(id)
    if (end === 'not-started' || end === 'aborted') this.remove(id)
  }
  private remove(id: string): void {
    this.notStarted.delete(id)
    this.runEnd.delete(id)
    this.closeFenced.delete(id)
    this.bubbleClearEpoch.delete(id)
    this.detachedBubbles.delete(id)
    this.backedGenerations.delete(id)
    this.publish(this.snapshot.filter(item => item.id !== id))
  }
  private update(id: string, patch: Partial<Bubble>): void { this.publish(this.snapshot.map(item => item.id === id ? { ...item, ...patch } : item)) }
  private publish(snapshot: readonly Bubble[]): void { this.snapshot = snapshot; this.notify() }
  private notify(): void { for (const listener of this.listeners) listener() }
}
