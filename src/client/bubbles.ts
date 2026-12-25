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
  history?(session: string, periodic?: boolean, signal?: AbortSignal): Promise<SideHistoryStatus | SideHistorySnapshot>
  clearHistory?(session: string): Promise<SideHistoryStatus>
  confirmReply?(session: string, id: string, token: string): Promise<SideResult>
  cancelReply?(session: string, id: string, token: string): Promise<SideResult>
}

const EMPTY_MEMORY: SideHistoryStatus = { count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES }

function invalidatePendingReply(item: Bubble): Bubble {
  if (item.pendingReply === undefined || item.replyState === 'sending') return item
  return { ...item, pendingReply: undefined, replyState: item.replyState === 'sent' ? 'sent' : 'cancelled', replyError: undefined }
}

function sameBubble(a: Bubble, b: Bubble): boolean {
  if (a === b) return true
  return a.id === b.id
    && a.sessionId === b.sessionId
    && a.question === b.question
    && a.reference === b.reference
    && a.answer === b.answer
    && a.phase === b.phase
    && a.error === b.error
    && a.closeFailed === b.closeFailed
    && a.replyState === b.replyState
    && a.replyError === b.replyError
    && a.pendingReply === b.pendingReply
}

function sameSnapshot(a: readonly Bubble[], b: readonly Bubble[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameBubble(a[i]!, b[i]!)) return false
  }
  return true
}

function sameMemoryStatus(a: SideHistoryStatus | undefined, b: SideHistoryStatus): boolean {
  if (a === undefined) return false
  if (a === b) return true
  return a.count === b.count
    && a.maxExchanges === b.maxExchanges
    && a.totalChars === b.totalChars
    && a.maxSessionChars === b.maxSessionChars
    && a.generation === b.generation
}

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
  private readonly lastSeenGeneration = new Map<string, number>()
  private readonly suppressedEvictions = new Map<string, Set<string>>()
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

  async refreshHistory(sessionId: string, periodic = false, signal?: AbortSignal): Promise<SideHistoryStatus> {
    if (!this.transport.history || this.disposed || signal?.aborted) return this.getMemoryStatus(sessionId)
    const version = (this.refreshVersions.get(sessionId) ?? 0) + 1
    const startClearEpoch = this.clearEpochOf(sessionId)
    this.refreshVersions.set(sessionId, version)
    try {
      const result = signal !== undefined
        ? await this.transport.history(sessionId, periodic, signal)
        : periodic
          ? await this.transport.history(sessionId, true)
          : await this.transport.history(sessionId)
      if (
        this.disposed
        || signal?.aborted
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
      const prevStatus = this.memoryBySession.get(sessionId)
      const statusChanged = !sameMemoryStatus(prevStatus, statusOnly)
      if (statusChanged) this.memoryBySession.set(sessionId, statusOnly)
      if (Array.isArray(exchanges)) this.hydrate(sessionId, exchanges, status.generation, statusChanged)
      else if (statusChanged) this.notify()
      return statusChanged ? statusOnly : prevStatus!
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
      this.suppressedEvictions.delete(sessionId)
      if (status.generation !== undefined) {
        const prevGeneration = this.lastSeenGeneration.get(sessionId)
        if (prevGeneration === undefined || status.generation >= prevGeneration) {
          this.lastSeenGeneration.set(sessionId, status.generation)
        }
      }
      // 清空只释放模型记忆，已打开的气泡转为本地保留直至用户关闭或页面刷新。
      this.detachSessionBubbles(sessionId)
      this.memoryBySession.set(sessionId, status)
      // 清空当前会话记忆会同步作废服务端待确认回传，立即移除清空前气泡上已失效的确认卡；跳过已在途发送中的 confirmReply 避免状态跳变。
      this.publish(this.snapshot.map(item => (
        item.sessionId === sessionId && (this.bubbleClearEpoch.get(item.id) ?? 0) < nextEpoch
          ? invalidatePendingReply(item)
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
    const need = Math.max(0, sessionBubbles.length - (MAX_BUBBLES_PER_SESSION - 1))
    if (need > 0) {
      // 先判定可淘汰总数是否足够，不足时不触发任何本地移除或闪烁，直接拒绝。
      const evictableBacked = sessionBubbles.filter(item => this.isEvictableBacked(item))
      const evictableLocal = sessionBubbles.filter(item => this.isEvictableLocal(item))
      if (evictableBacked.length + evictableLocal.length < need) {
        throw new Error(this.t('error.bubbleCapacity'))
      }
      const remaining = Math.max(0, need - evictableBacked.length)
      const localToEvict = remaining > 0 ? evictableLocal.slice(0, remaining) : []
      if (localToEvict.length > 0) {
        this.admitting.add(sessionId)
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          // 先确认非托管旧气泡关闭完成再移除已托管气泡，避免关闭失败时产生本地闪删。
          const closeAll = Promise.all(localToEvict.map(candidate => this.close(candidate.id)))
          await Promise.race([closeAll, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(this.t('error.bubbleCapacity'))), 5_000)
          })])
        } finally {
          clearTimeout(timer)
          this.admitting.delete(sessionId)
        }
      }
      if (this.disposed) throw new Error(this.t('error.stopped'))
      // close() 失败时只标记 closeFailed 并 resolve，须显式确认已全部移除，否则直接拒绝且不动已托管气泡。
      if (localToEvict.length > 0 && localToEvict.some(candidate => this.snapshot.some(item => item.id === candidate.id))) {
        throw new Error(this.t('error.bubbleCapacity'))
      }
      const currentSessionBubbles = this.snapshot.filter(item => item.sessionId === sessionId)
      const currentNeed = Math.max(0, currentSessionBubbles.length - (MAX_BUBBLES_PER_SESSION - 1))
      if (currentNeed > 0) {
        // 异步等待后基于最新快照重选可淘汰已托管气泡，确保足额再批量移除，防止先删后抛错。
        const liveBacked = currentSessionBubbles.filter(item => this.isEvictableBacked(item))
        if (liveBacked.length < currentNeed) {
          throw new Error(this.t('error.bubbleCapacity'))
        }
        const evictedIds = new Set<string>()
        for (const candidate of liveBacked.slice(0, currentNeed)) {
          // 本地视觉淘汰不提前删除服务端短期记忆，登记抑制标记防止后续轮询把该气泡回填。
          this.suppressEviction(sessionId, candidate.id)
          this.forgetBubble(candidate.id)
          evictedIds.add(candidate.id)
        }
        if (evictedIds.size > 0) {
          this.publish(this.snapshot.filter(item => !evictedIds.has(item.id)))
        }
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
      this.clearSuppressedEviction(item.sessionId, id)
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
  private hydrate(sessionId: string, exchanges: readonly SideExchange[], generation: number | undefined, statusChanged: boolean): void {
    const serverById = new Map(exchanges.map(exchange => [exchange.id, exchange]))
    const suppressed = this.suppressedEvictions.get(sessionId)
    if (suppressed) {
      for (const id of [...suppressed]) {
        if (!serverById.has(id)) suppressed.delete(id)
      }
      if (suppressed.size === 0) this.suppressedEvictions.delete(sessionId)
    }
    const prevGeneration = this.lastSeenGeneration.get(sessionId)
    const generationReliable = generation !== undefined && (prevGeneration === undefined || generation >= prevGeneration)
    const generationAdvanced = generationReliable && prevGeneration !== undefined && generation > prevGeneration
    if (generationReliable) {
      this.lastSeenGeneration.set(sessionId, generation)
    }
    const current = this.snapshot.filter(item => item.sessionId === sessionId)
    const nextSession: Bubble[] = []
    const seen = new Set<string>()
    for (const item of current) {
      const exchange = serverById.get(item.id)
      if (exchange) {
        seen.add(item.id)
        this.detachedBubbles.delete(item.id)
        if (generationReliable) this.backedGenerations.set(item.id, generation)
        nextSession.push(item.phase === 'error' && !item.closeFailed
          ? { id: exchange.id, sessionId, question: exchange.question, answer: exchange.answer, phase: 'done' }
          : item)
        continue
      }
      // 代次未知（服务端发生过 LRU 淘汰）或倒退（服务端重启/回退）时，跳过清空/删除推断，避免误删或误标 detached。
      if (!generationReliable) {
        nextSession.push(item)
        continue
      }
      const backed = this.backedGenerations.get(item.id)
      // 已入史旧代次气泡，或代次严格推进时的非在途未入史气泡，均按远端清空语义保留并失效待确认回传。
      const retainedFromClear = (backed !== undefined && backed !== generation)
        || (generationAdvanced && item.phase !== 'answering' && item.phase !== 'closing')
      if (retainedFromClear) this.detachedBubbles.add(item.id)
      if (this.detachedBubbles.has(item.id) || retainedFromClear || backed === undefined
        || item.phase === 'answering' || item.phase === 'closing' || item.phase === 'error' || item.closeFailed
        || item.replyState === 'sending') {
        nextSession.push(retainedFromClear ? invalidatePendingReply(item) : item)
      } else {
        this.forgetBubble(item.id)
      }
    }
    const activeSuppressed = this.suppressedEvictions.get(sessionId)
    for (const exchange of exchanges) {
      if (seen.has(exchange.id) || activeSuppressed?.has(exchange.id)) continue
      seen.add(exchange.id)
      this.detachedBubbles.delete(exchange.id)
      if (generationReliable) this.backedGenerations.set(exchange.id, generation)
      nextSession.push({ id: exchange.id, sessionId, question: exchange.question, answer: exchange.answer, phase: 'done' })
    }
    const next = [...this.snapshot.filter(item => item.sessionId !== sessionId), ...nextSession]
    if (sameSnapshot(next, this.snapshot)) {
      if (statusChanged) this.notify()
      return
    }
    this.publish(next)
  }
  private suppressEviction(sessionId: string, id: string): void {
    let ids = this.suppressedEvictions.get(sessionId)
    if (!ids) {
      ids = new Set<string>()
      this.suppressedEvictions.set(sessionId, ids)
    }
    ids.add(id)
  }
  private clearSuppressedEviction(sessionId: string, id: string): void {
    const ids = this.suppressedEvictions.get(sessionId)
    if (!ids) return
    ids.delete(id)
    if (ids.size === 0) this.suppressedEvictions.delete(sessionId)
  }
  private isEvictable(item: Bubble): boolean {
    return !this.detachedBubbles.has(item.id)
      && item.phase === 'done'
      && item.pendingReply === undefined
      && item.replyState !== 'sending'
      && !this.active.has(item.id)
      && !this.closing.has(item.id)
      && !item.closeFailed
  }
  private isEvictableBacked(item: Bubble): boolean {
    return this.backedGenerations.has(item.id) && this.isEvictable(item)
  }
  private isEvictableLocal(item: Bubble): boolean {
    return !this.backedGenerations.has(item.id) && this.isEvictable(item)
  }
  private dropIfCloseCannotFinish(id: string): void {
    if (!this.closeFenced.has(id)) return
    const end = this.runEnd.get(id)
    if (end === 'not-started' || end === 'aborted') this.remove(id)
  }
  private forgetBubble(id: string): void {
    this.notStarted.delete(id)
    this.runEnd.delete(id)
    this.closeFenced.delete(id)
    this.bubbleClearEpoch.delete(id)
    this.detachedBubbles.delete(id)
    this.backedGenerations.delete(id)
  }
  private remove(id: string): void {
    this.forgetBubble(id)
    this.publish(this.snapshot.filter(item => item.id !== id))
  }
  private update(id: string, patch: Partial<Bubble>): void { this.publish(this.snapshot.map(item => item.id === id ? { ...item, ...patch } : item)) }
  private publish(snapshot: readonly Bubble[]): void { this.snapshot = snapshot; this.notify() }
  private notify(): void { for (const listener of this.listeners) listener() }
}
