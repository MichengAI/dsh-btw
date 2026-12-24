import { DEFAULT_TIMEOUT_MS, type SideExchange, type SideHistorySnapshot, type SideHistoryStatus, type SideJobStatus, type SideResult } from '../shared'
export { DEFAULT_TIMEOUT_MS }
import { translate, type BtwLocale, type BtwTranslate } from '../locales'
import { SideHistory } from './side-history'
import { PendingReplies, type CancelReplyOutcome, type ConfirmReplyOutcome } from './pending-replies'
import type { StagedReplyRequest } from './feedback-bridge'

export interface ChildResult {
  stopReason: string
  output: readonly { type: string; text?: string }[]
}
export interface ChildRun {
  result: Promise<ChildResult>
  dispose(): Promise<void>
}
export interface ChildRequest {
  scope: string
  id: string
  question: string
  /** 本次启动前该主会话的短期旁问历史快照。 */
  history: readonly SideExchange[]
  /** 将 send_message 待确认回传暂存至服务端；不会直接投递父会话。 */
  stageReply: (request: StagedReplyRequest) => boolean
  signal: AbortSignal
  context?: unknown
  locale: BtwLocale
}
export interface AskOptions {
  /** 写入短期记忆时的提问正文（剥离长引用原文，避免每轮重复膨胀）。 */
  historyQuestion?: string
  /** 原提问是否附带了引用片段。 */
  hadQuote?: boolean
  /** 客户端生成的高熵一次性凭据，仅驻留内存，绝不回显到命令事件、日志或模型上下文。 */
  replyNonce?: string
}
export type StartChild = (request: ChildRequest) => Promise<ChildRun>

interface Job {
  key: string
  scope: string
  controller: AbortController
  starting?: Promise<ChildRun>
  run?: ChildRun
  cleanup?: Promise<void>
  finished: Promise<SideResult>
  /** 仅在 close()/dispose() 时置位；区分正常完成（可断线恢复）与显式关闭（不可复活）。 */
  closed: boolean
  /** 清空当前会话历史时直接置位，确保清空前在途任务永久失去写回与暂存资格。 */
  historyCleared: boolean
  t: BtwTranslate
}

interface JobOptions {
  cleanupTimeoutMs?: number
  onError?: (error: Error) => void
  /** 卸载后所有实际资源均释放时调用；用于释放执行保护。 */
  onIdle?: () => void | Promise<void>
}

const failure = (error: unknown): SideResult => ({ kind: 'error', text: error instanceof Error ? error.message : String(error) })

/** 清洗模型可能因上下文 toolcall 惯性残留的裸露工具调用标记与代码块伪影，保留纯文字回答 */
export function sanitizeModelAnswer(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function_call>[\s\S]*?<\/function_call>/gi, '')
    .replace(/```(?:tool_call|function_call)[\s\S]*?```/gi, '')
    .trim()
}

/** 管理一次性任务；父会话和请求标识共同构成所有权边界。 */
export class SideJobs {
  private readonly jobs = new Map<string, Job>()
  private readonly history = new SideHistory()
  private readonly pendingReplies = new PendingReplies()
  private readonly retired = new Map<string, number>()
  private readonly completed = new Map<string, { result: SideResult; time: number }>()
  private disposed = false
  private idleNotified = false

  constructor(private readonly start: StartChild, private readonly timeoutMs = DEFAULT_TIMEOUT_MS, private readonly options: JobOptions = {}) {}

  get size(): number { return this.jobs.size }

  listHistory(scope: string): readonly SideExchange[] {
    return this.history.list(scope)
  }

  historyStatus(scope: string): SideHistoryStatus {
    return this.history.status(scope)
  }

  historySnapshot(scope: string): SideHistorySnapshot {
    return this.history.snapshot(scope)
  }

  clearHistory(scope: string): number {
    this.pendingReplies.discardSession(scope)
    for (const job of this.jobs.values()) {
      if (job.scope === scope) job.historyCleared = true
    }
    return this.history.clear(scope)
  }

  confirmReply(scope: string, id: string, token: string): Promise<ConfirmReplyOutcome> {
    return this.pendingReplies.confirm(scope, id, token)
  }

  cancelReply(scope: string, id: string, token: string): CancelReplyOutcome {
    return this.pendingReplies.cancel(scope, id, token)
  }

  discardReply(scope: string, id: string): boolean {
    return this.pendingReplies.discard(scope, id)
  }

  pendingReplyPreview(scope: string, id: string, replyNonce: string) {
    return this.pendingReplies.getPreview(scope, id, replyNonce)
  }

  hasPendingReply(scope: string, id: string): boolean {
    return this.pendingReplies.hasReady(scope, id)
  }

  ask(scope: string, id: string, question: string, signal?: AbortSignal, context?: unknown, locale: BtwLocale = 'zh', askOptions?: AskOptions): Promise<SideResult> {
    const key = JSON.stringify([scope, id])
    const t = translate(locale)
    this.prune()
    if (signal?.aborted) return Promise.resolve(failure(t('error.cancelled')))
    if (this.disposed) return Promise.resolve(failure(t('error.stopped')))
    if (this.jobs.has(key) || this.retired.has(key)) return Promise.resolve(failure(t('error.duplicate')))
    if (this.jobs.size >= 8) return Promise.resolve(failure(t('error.capacity')))
    const job: Job = { key, scope, controller: new AbortController(), finished: Promise.resolve({ kind: 'success', text: '' }), closed: false, historyCleared: false, t }
    this.jobs.set(key, job)
    const timer = this.timeoutMs > 0
      ? setTimeout(() => job.controller.abort(new Error(t('error.timeout'))), this.timeoutMs)
      : undefined
    timer?.unref?.()
    const historyQuestion = askOptions?.historyQuestion ?? question
    const hadQuote = askOptions?.hadQuote === true
    const replyNonce = askOptions?.replyNonce
    job.finished = this.execute(job, {
      scope,
      id,
      question,
      history: this.history.list(scope),
      stageReply: staged => {
        if (this.disposed || job.historyCleared || this.jobs.get(job.key) !== job || job.controller.signal.aborted || this.retired.has(job.key)) return false
        return this.pendingReplies.stage(
          scope,
          id,
          staged.target,
          staged.targetSessionId,
          staged.text,
          staged.deliver,
          replyNonce,
        ) !== undefined
      },
      signal: job.controller.signal,
      context,
      locale,
    }, historyQuestion, hadQuote)
      .then(result => {
        const current = this.jobs.get(key)
        if (!this.disposed && !job.closed && !job.controller.signal.aborted && (current === undefined || current === job)) {
          this.completed.set(key, { result, time: Date.now() })
        }
        return result
      })
      .finally(() => {
        if (timer) clearTimeout(timer)
        this.release(job)
      })
    return signal ? this.interruptible(job.finished, signal).catch(error => failure(error)) : job.finished
  }

  query(scope: string, id: string): SideJobStatus {
    if (this.disposed) return { state: 'not-found' }
    const key = JSON.stringify([scope, id])
    this.prune()
    const active = this.jobs.get(key)
    if (active) return active.closed ? { state: 'not-found' } : { state: 'running' }
    const cached = this.completed.get(key)
    if (cached) {
      const hasPending = this.pendingReplies.hasReady(scope, id)
      return {
        state: 'done',
        result: { kind: cached.result.kind, text: cached.result.text },
        ...(hasPending ? { hasPendingReply: true as const } : {}),
      }
    }
    return { state: 'not-found' }
  }

  /** 关闭可先于启动到达；短期墓碑阻止网络乱序重新启动请求，同时同步忘记已完成的记忆条目。 */
  async close(scope: string, id: string): Promise<SideResult> {
    const key = JSON.stringify([scope, id])
    this.retire(key)
    this.completed.delete(key)
    this.pendingReplies.discard(scope, id)
    this.history.remove(scope, id)
    const job = this.jobs.get(key)
    if (!job) return { kind: 'success', text: '' }
    job.closed = true
    job.controller.abort(new Error(job.t('error.cancelled')))
    try {
      await this.cleanup(job)
      return { kind: 'success', text: '' }
    } catch (error) {
      this.report(job, error)
      return failure(job.t('error.cleanup', { detail: '' }).trim())
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.completed.clear()
    this.pendingReplies.dispose()
    this.history.dispose()
    await Promise.all([...this.jobs.values()].map(async job => {
      job.closed = true
      job.controller.abort(new Error(job.t('error.cancelled')))
      try { await this.cleanup(job) }
      catch (error) { this.report(job, error) }
    }))
    this.notifyIdle()
  }

  private async execute(job: Job, request: ChildRequest, historyQuestion: string, hadQuote: boolean): Promise<SideResult> {
    let result: SideResult
    const ownsSlot = () => this.jobs.get(job.key) === job
    try {
      request.signal.throwIfAborted()
      const starting = this.start(request).then(run => {
        job.run = run
        // 取消可能先于句柄到达；仍接住结果拒绝，实际释放由 cleanup 负责。
        void run.result.catch(() => {})
        return run
      })
      job.starting = starting
      void starting.then(() => {
        job.starting = undefined
        if (request.signal.aborted) this.cleanupLater(job)
      }, error => {
        job.starting = undefined
        if (request.signal.aborted) this.report(job, error)
        this.release(job)
      })
      const run = await this.interruptible(starting, request.signal)
      const response = await this.interruptible(run.result, request.signal)
      request.signal.throwIfAborted()
      const rawText = response.output.filter(block => block.type === 'text').map(block => block.text ?? '').join('').trim()
      const text = sanitizeModelAnswer(rawText)
      if (response.stopReason !== 'completed') throw new Error(job.t('error.incomplete', { reason: response.stopReason, detail: text ? `\n\n${text}` : '' }))
      if (!text) throw new Error(job.t('error.noText'))
      if (ownsSlot()) {
        if (!this.disposed && !job.historyCleared && !request.signal.aborted && !this.retired.has(job.key)) {
          const appended = this.history.append(
            request.scope,
            { id: request.id, question: historyQuestion, answer: text, ...(hadQuote ? { hadQuote: true } : {}) },
          )
          if (!appended || !this.pendingReplies.hasReady(request.scope, request.id)) {
            this.pendingReplies.discard(request.scope, request.id)
          }
        } else {
          this.pendingReplies.discard(request.scope, request.id)
        }
      }
      // 绝不在 SideResult 中携带确认凭据或未确认预览正文，避免经 command/done 落盘。
      result = { kind: 'success', text }
    } catch (error) {
      if (ownsSlot()) {
        this.pendingReplies.discard(request.scope, request.id)
      }
      result = failure(error)
    }
    if (request.signal.aborted) {
      this.cleanupLater(job)
      return result
    }
    try { await this.cleanup(job) }
    catch (error) { this.report(job, error) }
    return result
  }

  private async cleanup(job: Job): Promise<void> {
    if (job.starting) {
      // 启动失败表示没有句柄；超时则继续保留额度，接管以后到达的句柄。
      await this.bounded(job.starting.then(() => {}, () => {}), job)
    }
    if (!job.run) { this.release(job); return }
    if (!job.cleanup) {
      const run = job.run
      job.cleanup = Promise.resolve().then(() => run.dispose()).then(() => { job.run = undefined; this.release(job) })
        .catch(error => { job.cleanup = undefined; throw error })
    }
    // 等待超时不清空仍在运行的 Promise，避免重试时并发调用 dispose。
    await this.bounded(job.cleanup, job)
  }

  private cleanupLater(job: Job): void {
    void this.cleanup(job).catch(error => this.report(job, error))
  }

  private async interruptible<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort = () => {}
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    try { return await Promise.race([promise, interrupted]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  private async bounded<T>(promise: Promise<T>, job: Job): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(job.t('error.cleanupTimeout'))), this.options.cleanupTimeoutMs ?? 5_000)
      timer.unref?.()
    })
    try { return await Promise.race([promise, timeout]) }
    finally { clearTimeout(timer) }
  }

  private release(job: Job): void {
    if (job.starting || job.run || this.jobs.get(job.key) !== job) return
    this.jobs.delete(job.key)
    this.retire(job.key)
    this.notifyIdle()
  }

  private report(job: Job, error: unknown): void {
    const issue = new Error(job.t('error.cleanup', { detail: error instanceof Error ? error.message : String(error) }))
    try {
      if (this.options.onError) this.options.onError(issue)
      else console.error(issue)
    } catch (error) { console.error(error) }
  }

  private notifyIdle(): void {
    if (!this.disposed || this.jobs.size || this.idleNotified) return
    this.idleNotified = true
    void Promise.resolve().then(() => this.options.onIdle?.()).catch(error => { console.error(error) })
  }

  private retire(key: string): void {
    this.retired.set(key, Date.now())
    this.prune()
  }
  private prune(): void {
    const now = Date.now()
    for (const [key, time] of this.retired) {
      if (now - time > 300_000 || this.retired.size > 1_000) this.retired.delete(key)
    }
    for (const [key, item] of this.completed) {
      if (now - item.time > 300_000) {
        this.completed.delete(key)
      }
    }
    let totalChars = 0
    for (const [, item] of this.completed) {
      totalChars += item.result.text.length
    }
    if (this.completed.size > 1_000 || totalChars > 2_000_000) {
      for (const [key, item] of this.completed) {
        if (this.completed.size <= 1_000 && totalChars <= 2_000_000) break
        totalChars -= item.result.text.length
        this.completed.delete(key)
      }
    }
  }
}
