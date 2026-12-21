import { timingSafeEqual } from 'node:crypto'
import { MAX_PENDING_REPLIES, PENDING_REPLY_TTL_MS } from '../limits'
import type { PendingReplyInfo, PendingReplyPreview } from '../shared'

interface StoredPendingReply {
  readonly preview: PendingReplyPreview
  readonly token: string
  readonly sessionId: string
  readonly historyEpoch: number
  readonly deliver: () => void | Promise<void>
}

export type ConfirmReplyOutcome =
  | { readonly status: 'sent'; readonly target: string; readonly targetSessionId: string }
  | { readonly status: 'missing' | 'expired' | 'forbidden' | 'already-used' }

export type CancelReplyOutcome = 'cancelled' | 'missing' | 'expired' | 'forbidden'

const MAX_CONSUMED_TOMBSTONES = 1_000

/** 恒定时间比对凭据，避免时序侧信道泄露。 */
function safeTokenEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 服务端待确认回传队列（仅内存，重启自动失效）。
 * 所有权严格绑定 `(sessionId, id, token, targetSessionId, text, expiresAt)`：
 * - 客户端可传入每次旁问生成的高熵 `replyNonce`，服务端永不回显到任何命令事件、日志或 HTTP 查询响应；
 * - 每个旁问任务最多暂存一次；
 * - `confirm` 在真正调用 `deliver()` 前原子移除并写入墓碑，杜绝双击与并发重放；
 * - 取消、关闭/删除气泡、清空当前会话历史或超过 TTL 均立即失效。
 */
export class PendingReplies {
  private readonly pending = new Map<string, StoredPendingReply>()
  private readonly expiredKeys = new Map<string, number>()
  private readonly consumedKeys = new Map<string, number>()

  constructor(private readonly ttlMs: number = PENDING_REPLY_TTL_MS) {}

  private keyOf(sessionId: string, id: string): string {
    return JSON.stringify([sessionId, id])
  }

  stage(
    sessionId: string,
    id: string,
    historyEpoch: number,
    target: string,
    targetSessionId: string,
    text: string,
    deliver: () => void | Promise<void>,
    boundToken?: string,
  ): PendingReplyInfo | undefined {
    this.prune()
    const key = this.keyOf(sessionId, id)
    if (this.pending.has(key) || this.consumedKeys.has(key)) return undefined
    if (this.pending.size >= MAX_PENDING_REPLIES) {
      const oldestKey = this.pending.keys().next().value
      if (oldestKey !== undefined) {
        this.pending.delete(oldestKey)
        this.recordExpired(oldestKey)
      }
    }
    const token = boundToken ?? globalThis.crypto.randomUUID()
    const preview: PendingReplyPreview = {
      id,
      target,
      targetSessionId,
      text,
      expiresAt: Date.now() + this.ttlMs,
    }
    this.pending.set(key, { preview, token, sessionId, historyEpoch, deliver })
    this.expiredKeys.delete(key)
    return { ...preview, token }
  }

  hasReady(sessionId: string, id: string, expectedEpoch?: number): boolean {
    this.prune()
    const key = this.keyOf(sessionId, id)
    const entry = this.pending.get(key)
    if (!entry) return false
    if (expectedEpoch !== undefined && entry.historyEpoch !== expectedEpoch) {
      this.pending.delete(key)
      return false
    }
    if (Date.now() > entry.preview.expiresAt) {
      this.pending.delete(key)
      this.recordExpired(key)
      return false
    }
    return true
  }

  takeReady(sessionId: string, id: string, expectedEpoch?: number): PendingReplyInfo | undefined {
    if (!this.hasReady(sessionId, id, expectedEpoch)) return undefined
    const entry = this.pending.get(this.keyOf(sessionId, id))
    if (!entry) return undefined
    return { ...entry.preview, token: entry.token }
  }

  /** 仅返回预览正文与目标（不含 token）；严格校验会话与客户端凭据。 */
  getPreview(sessionId: string, id: string, replyNonce: string): PendingReplyPreview | undefined {
    this.prune()
    const key = this.keyOf(sessionId, id)
    const entry = this.pending.get(key)
    if (!entry) return undefined
    if (entry.sessionId !== sessionId || entry.preview.targetSessionId !== sessionId) return undefined
    if (!safeTokenEqual(entry.token, replyNonce)) return undefined
    if (Date.now() > entry.preview.expiresAt) {
      this.pending.delete(key)
      this.recordExpired(key)
      return undefined
    }
    return { ...entry.preview }
  }

  discard(sessionId: string, id: string): boolean {
    const key = this.keyOf(sessionId, id)
    const existed = this.pending.delete(key)
    this.expiredKeys.delete(key)
    return existed
  }

  discardSession(sessionId: string): number {
    let removed = 0
    for (const [key, entry] of this.pending) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(key)
        this.expiredKeys.delete(key)
        removed += 1
      }
    }
    return removed
  }

  async confirm(sessionId: string, id: string, token: string): Promise<ConfirmReplyOutcome> {
    this.prune()
    const key = this.keyOf(sessionId, id)
    const entry = this.pending.get(key)
    if (!entry) {
      if (this.consumedKeys.has(key)) return { status: 'already-used' }
      if (this.expiredKeys.has(key)) return { status: 'expired' }
      for (const other of this.pending.values()) {
        if (other.preview.id === id && safeTokenEqual(other.token, token) && other.sessionId !== sessionId) {
          return { status: 'forbidden' }
        }
      }
      return { status: 'missing' }
    }
    if (entry.sessionId !== sessionId || entry.preview.targetSessionId !== sessionId || !safeTokenEqual(entry.token, token)) {
      return { status: 'forbidden' }
    }
    if (Date.now() > entry.preview.expiresAt) {
      this.pending.delete(key)
      this.recordExpired(key)
      return { status: 'expired' }
    }

    // 原子消费：在 await deliver() 之前删除并记墓碑，确保并发重放绝对只投递一次。
    this.pending.delete(key)
    this.recordConsumed(key)
    await entry.deliver()
    return { status: 'sent', target: entry.preview.target, targetSessionId: entry.preview.targetSessionId }
  }

  cancel(sessionId: string, id: string, token: string): CancelReplyOutcome {
    this.prune()
    const key = this.keyOf(sessionId, id)
    const entry = this.pending.get(key)
    if (!entry) {
      if (this.expiredKeys.has(key)) return 'expired'
      for (const other of this.pending.values()) {
        if (other.preview.id === id && safeTokenEqual(other.token, token) && other.sessionId !== sessionId) {
          return 'forbidden'
        }
      }
      return 'missing'
    }
    if (entry.sessionId !== sessionId || entry.preview.targetSessionId !== sessionId || !safeTokenEqual(entry.token, token)) {
      return 'forbidden'
    }
    this.pending.delete(key)
    this.recordConsumed(key)
    return 'cancelled'
  }

  dispose(): void {
    this.pending.clear()
    this.expiredKeys.clear()
    this.consumedKeys.clear()
  }

  private recordConsumed(key: string): void {
    this.consumedKeys.set(key, Date.now())
    if (this.consumedKeys.size > MAX_CONSUMED_TOMBSTONES) {
      const oldest = this.consumedKeys.keys().next().value
      if (oldest !== undefined) this.consumedKeys.delete(oldest)
    }
  }

  private recordExpired(key: string): void {
    this.expiredKeys.set(key, Date.now())
    if (this.expiredKeys.size > MAX_CONSUMED_TOMBSTONES) {
      const oldest = this.expiredKeys.keys().next().value
      if (oldest !== undefined) this.expiredKeys.delete(oldest)
    }
  }

  private prune(): void {
    const now = Date.now()
    for (const [key, entry] of this.pending) {
      if (now > entry.preview.expiresAt) {
        this.pending.delete(key)
        this.recordExpired(key)
      }
    }
    const tombstoneCutoff = now - this.ttlMs
    for (const [key, ts] of this.expiredKeys) {
      if (ts < tombstoneCutoff) this.expiredKeys.delete(key)
    }
    for (const [key, ts] of this.consumedKeys) {
      if (ts < tombstoneCutoff) this.consumedKeys.delete(key)
    }
  }
}
