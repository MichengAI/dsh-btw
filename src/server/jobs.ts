import { DEFAULT_TIMEOUT_MS, type SideExchange, type SideJobStatus, type SideResult } from '../shared'
export { DEFAULT_TIMEOUT_MS }
import { translate, type BtwLocale, type BtwTranslate } from '../locales'
import { SideHistory } from './side-history'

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
  /** 本次启动前的历史快照；成功完成后由 SideJobs 追加当前问答。 */
  history: readonly SideExchange[]
  signal: AbortSignal
  context?: unknown
  locale: BtwLocale
}
export type StartChild = (request: ChildRequest) => Promise<ChildRun>

interface Job {
  key: string
  controller: AbortController
  starting?: Promise<ChildRun>
  run?: ChildRun
  cleanup?: Promise<void>
  finished: Promise<SideResult>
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
  private readonly retired = new Map<string, number>()
  private readonly completed = new Map<string, { result: SideResult; time: number }>()
  private disposed = false
  private idleNotified = false

  constructor(private readonly start: StartChild, private readonly timeoutMs = DEFAULT_TIMEOUT_MS, private readonly options: JobOptions = {}) {}

  get size(): number { return this.jobs.size }

  ask(scope: string, id: string, question: string, signal?: AbortSignal, context?: unknown, locale: BtwLocale = 'zh'): Promise<SideResult> {
    const key = JSON.stringify([scope, id])
    const t = translate(locale)
    this.prune()
    if (signal?.aborted) return Promise.resolve(failure(t('error.cancelled')))
    if (this.disposed) return Promise.resolve(failure(t('error.stopped')))
    if (this.jobs.has(key) || this.retired.has(key)) return Promise.resolve(failure(t('error.duplicate')))
    if (this.jobs.size >= 8) return Promise.resolve(failure(t('error.capacity')))
    const job: Job = { key, controller: new AbortController(), finished: Promise.resolve({ kind: 'success', text: '' }), t }
    this.jobs.set(key, job)
    const timer = this.timeoutMs > 0
      ? setTimeout(() => job.controller.abort(new Error(t('error.timeout'))), this.timeoutMs)
      : undefined
    timer?.unref?.()
    job.finished = this.execute(job, {
      scope,
      id,
      question,
      history: this.history.list(scope),
      signal: job.controller.signal,
      context,
      locale,
    })
      .then(result => {
        this.completed.set(key, { result, time: Date.now() })
        return result
      })
      .finally(() => {
        if (timer) clearTimeout(timer)
        this.release(job)
      })
    return signal ? this.interruptible(job.finished, signal).catch(error => failure(error)) : job.finished
  }

  query(scope: string, id: string): SideJobStatus {
    const key = JSON.stringify([scope, id])
    this.prune()
    if (this.jobs.has(key)) return { state: 'running' }
    const cached = this.completed.get(key)
    if (cached) return { state: 'done', result: cached.result }
    return { state: 'not-found' }
  }

  /** 当前主会话的旁问历史快照，供客户端刷新后回填气泡。 */
  historyOf(scope: string): readonly SideExchange[] {
    return this.history.list(scope)
  }

  /** 关闭可先于启动到达；短期墓碑阻止网络乱序重新启动请求。forget 仅在清理成功后删历史。 */
  async close(scope: string, id: string, forget = false): Promise<SideResult> {
    const key = JSON.stringify([scope, id])
    this.retire(key)
    this.completed.delete(key)
    const job = this.jobs.get(key)
    if (!job) {
      if (forget) this.history.remove(scope, id)
      return { kind: 'success', text: '' }
    }
    job.controller.abort(new Error(job.t('error.cancelled')))
    try {
      await this.cleanup(job)
      if (forget) this.history.remove(scope, id)
      return { kind: 'success', text: '' }
    } catch (error) {
      this.report(job, error)
      return failure(job.t('error.cleanup', { detail: '' }).trim())
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.all([...this.jobs.values()].map(async job => {
      job.controller.abort(new Error(job.t('error.cancelled')))
      try { await this.cleanup(job) }
      catch (error) { this.report(job, error) }
    }))
    this.notifyIdle()
  }

  private async execute(job: Job, request: ChildRequest): Promise<SideResult> {
    let result: SideResult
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
      this.history.append(request.scope, { id: request.id, question: request.question, answer: text })
      result = { kind: 'success', text }
    } catch (error) { result = failure(error) }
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
