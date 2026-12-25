// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index'
import { SideJobs, type ChildRequest } from '../src/server/jobs'
import { CLEAR_HISTORY_COMMAND, CLOSE_COMMAND, HISTORY_COMMAND, QUERY_COMMAND, RUN_COMMAND } from '../src/shared'
import { BubbleDock } from '../src/client/BubbleView'
import { BubbleStore } from '../src/client/bubbles'
import { translate } from '../src/locales'
import { join } from 'node:path'
import { setupHostTools } from './host-tools-fixture'

afterEach(() => {
  vi.useRealTimers()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const ok = (text: string) => ({ stopReason: 'completed', output: [{ type: 'text', text }] })

describe('SideJobs 与服务端短期记忆联动', () => {
  it('连续旁问带上此前成功问答且不包含当前问题，跨会话严格隔离', async () => {
    const seen: ChildRequest[] = []
    const jobs = new SideJobs(async req => {
      seen.push(req)
      return { result: Promise.resolve(ok(`答:${req.id}`)), dispose: async () => {} }
    })

    await jobs.ask('sess-A', 'a-1', '第一问')
    await jobs.ask('sess-A', 'a-2', '第二问', undefined, undefined, 'zh', { hadQuote: true, historyQuestion: '关于这段引用' })
    await jobs.ask('sess-B', 'b-1', 'B 会话首问')

    expect(seen[0]?.history).toEqual([])
    expect(seen[1]?.history).toEqual([{ id: 'a-1', question: '第一问', answer: '答:a-1' }])
    expect(seen[2]?.history).toEqual([])

    await jobs.ask('sess-A', 'a-3', '第三问')
    // 第二问的 historyQuestion 不含 8k 引用原文，只保留 compact 标记
    expect(seen[3]?.history).toEqual([
      { id: 'a-1', question: '第一问', answer: '答:a-1' },
      { id: 'a-2', question: '关于这段引用', answer: '答:a-2', hadQuote: true },
    ])
  })

  it('historySnapshot 提供可恢复气泡的完整载荷，单删移除条目，清空推进代次', async () => {
    const jobs = new SideJobs(async req => ({ result: Promise.resolve(ok(`答:${req.id}`)), dispose: async () => {} }))

    await jobs.ask('s1', 'restore-a', '第一问')
    await jobs.ask('s1', 'restore-b', '第二问')
    await jobs.ask('s2', 'restore-c', '其他会话')

    expect(jobs.historySnapshot('s1')).toMatchObject({
      count: 2,
      generation: 0,
      exchanges: [
        { id: 'restore-a', question: '第一问', answer: '答:restore-a' },
        { id: 'restore-b', question: '第二问', answer: '答:restore-b' },
      ],
    })

    await jobs.close('s1', 'restore-a')
    expect(jobs.historySnapshot('s1')).toMatchObject({
      count: 1,
      exchanges: [{ id: 'restore-b', question: '第二问', answer: '答:restore-b' }],
    })

    const before = jobs.historyStatus('s1').generation!
    expect(jobs.clearHistory('s1')).toBe(1)
    expect(jobs.historySnapshot('s1')).toMatchObject({ count: 0, exchanges: [], generation: before + 1 })
    expect(jobs.historySnapshot('s2')).toMatchObject({ count: 1, exchanges: [{ id: 'restore-c' }], generation: 0 })
  })

  it('失败、超时、显式关闭均不写入历史；传输断线保留恢复与写入语义', async () => {
    vi.useFakeTimers()
    const pendingTimeout = deferred<ReturnType<typeof ok>>()
    const pendingCancel = deferred<ReturnType<typeof ok>>()
    const pendingDisconnect = deferred<ReturnType<typeof ok>>()
    const jobs = new SideJobs(async req => {
      if (req.id === 'fail-1') return { result: Promise.reject(new Error('boom')), dispose: async () => {} }
      if (req.id === 'incomplete-1') return { result: Promise.resolve({ stopReason: 'length', output: [{ type: 'text', text: 'partial' }] }), dispose: async () => {} }
      if (req.id === 'empty-1') return { result: Promise.resolve(ok('   ')), dispose: async () => {} }
      if (req.id === 'timeout-1') return { result: pendingTimeout.promise, dispose: async () => {} }
      if (req.id === 'cancel-1') return { result: pendingCancel.promise, dispose: async () => {} }
      if (req.id === 'disconnect-1') return { result: pendingDisconnect.promise, dispose: async () => {} }
      return { result: Promise.resolve(ok('ok')), dispose: async () => {} }
    }, 5_000)

    await jobs.ask('s1', 'fail-1', '失败')
    await jobs.ask('s1', 'incomplete-1', '不完整')
    await jobs.ask('s1', 'empty-1', '空白')

    const tTask = jobs.ask('s1', 'timeout-1', '超时')
    await vi.advanceTimersByTimeAsync(5_001)
    expect((await tTask).kind).toBe('error')

    const cTask = jobs.ask('s1', 'cancel-1', '用户取消')
    await jobs.close('s1', 'cancel-1')
    expect((await cTask).kind).toBe('error')
    pendingCancel.resolve(ok('迟到取消答案'))
    await vi.advanceTimersByTimeAsync(0)

    // 模拟传输断线（调用方 signal abort，但未调用 jobs.close）
    const disconnectCtrl = new AbortController()
    const dTask = jobs.ask('s1', 'disconnect-1', '断线可恢复问题', disconnectCtrl.signal)
    disconnectCtrl.abort(new Error('network reset'))
    expect((await dTask).kind).toBe('error')
    expect(jobs.query('s1', 'disconnect-1')).toEqual({ state: 'running' })
    pendingDisconnect.resolve(ok('断线后恢复的答案'))
    await vi.advanceTimersByTimeAsync(0)

    expect(jobs.query('s1', 'disconnect-1')).toEqual({
      state: 'done',
      result: { kind: 'success', text: '断线后恢复的答案' },
    })
    expect(jobs.historyStatus('s1')).toMatchObject({ count: 1 })
    let seenHistory: readonly unknown[] = []
    const checkJobs = new SideJobs(async () => ({ result: Promise.resolve(ok('ok')), dispose: async () => {} }))
    void checkJobs
    const probe = jobs.listHistory('s1')
    seenHistory = probe
    expect(seenHistory).toEqual([{ id: 'disconnect-1', question: '断线可恢复问题', answer: '断线后恢复的答案' }])

    // 删除已完成气泡同步忘记
    await jobs.close('s1', 'disconnect-1')
    expect(jobs.historyStatus('s1').count).toBe(0)
    expect(jobs.listHistory('s1')).toEqual([])
    vi.useRealTimers()
  })

  it('清空记忆后，清空前启动的在途任务不会迟到复活历史；跨会话不受影响', async () => {
    const inFlight = deferred<ReturnType<typeof ok>>()
    const jobs = new SideJobs(async req => {
      if (req.id === 'slow-a') return { result: inFlight.promise, dispose: async () => {} }
      return { result: Promise.resolve(ok(`ans:${req.id}`)), dispose: async () => {} }
    })

    await jobs.ask('sess-a', 'done-a', '旧问题')
    await jobs.ask('sess-b', 'done-b', 'B 问题')
    const running = jobs.ask('sess-a', 'slow-a', '清空前启动的问题')
    await tick()

    expect(jobs.clearHistory('sess-a')).toBe(1)
    expect(jobs.historyStatus('sess-a').count).toBe(0)
    expect(jobs.historyStatus('sess-b').count).toBe(1)

    inFlight.resolve(ok('迟到的答案'))
    expect((await running).kind).toBe('success')
    expect(jobs.historyStatus('sess-a').count).toBe(0)
    expect(jobs.listHistory('sess-a')).toEqual([])
    expect(jobs.historyStatus('sess-b').count).toBe(1)
  })

  it('P2-1: close（执行中/cleanup 挂起）与 dispose 后迟到结果不得写回 completed 或干扰重用 ID', async () => {
    vi.useFakeTimers()
    const runClosing = deferred<ReturnType<typeof ok>>()
    const disposeHanging = deferred<void>()
    const runHanging = deferred<ReturnType<typeof ok>>()
    const runDisposed = deferred<ReturnType<typeof ok>>()
    let attempt = 0

    const jobs = new SideJobs(async req => {
      if (req.id === 'close-running') return { result: runClosing.promise, dispose: async () => {} }
      if (req.id === 'close-hanging') return { result: runHanging.promise, dispose: () => disposeHanging.promise }
      if (req.id === 'reused-id') {
        attempt += 1
        if (attempt === 1) return { result: runClosing.promise, dispose: () => disposeHanging.promise }
        return { result: Promise.resolve(ok('new-job-answer')), dispose: async () => {} }
      }
      if (req.id === 'dispose-running') return { result: runDisposed.promise, dispose: async () => {} }
      return { result: Promise.resolve(ok('ok')), dispose: async () => {} }
    }, 60_000, { cleanupTimeoutMs: 50 })

    // 1. 执行中 close
    const t1 = jobs.ask('s1', 'close-running', 'q1')
    await vi.advanceTimersByTimeAsync(0)
    await jobs.close('s1', 'close-running')
    runClosing.resolve(ok('late-after-close'))
    await t1
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.query('s1', 'close-running')).toEqual({ state: 'not-found' })

    // 2. cleanup 挂起期间 close 后迟到完成
    const t2 = jobs.ask('s1', 'close-hanging', 'q2')
    await vi.advanceTimersByTimeAsync(0)
    const closePromise = jobs.close('s1', 'close-hanging')
    await vi.advanceTimersByTimeAsync(60)
    await closePromise
    runHanging.resolve(ok('late-while-cleanup-hanging'))
    await t2
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.query('s1', 'close-hanging')).toEqual({ state: 'not-found' })
    disposeHanging.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.query('s1', 'close-hanging')).toEqual({ state: 'not-found' })

    // 3. 同一 ID 过期后重用，旧任务迟到不得覆盖新任务结果与待确认回传
    const oldRun = deferred<ReturnType<typeof ok>>()
    const oldDispose = deferred<void>()
    let reusedAttempt = 0
    const reusedJobs = new SideJobs(async req => {
      reusedAttempt += 1
      if (reusedAttempt === 1) return { result: oldRun.promise, dispose: () => oldDispose.promise }
      req.stageReply({ target: 'lead', targetSessionId: 's1', text: 'new-reply', deliver: () => {} })
      return { result: Promise.resolve(ok('fresh-answer')), dispose: async () => {} }
    }, 60_000, { cleanupTimeoutMs: 50 })
    const oldTask = reusedJobs.ask('s1', 'reuse-001', 'old')
    await vi.advanceTimersByTimeAsync(0)
    const oldClose = reusedJobs.close('s1', 'reuse-001')
    await vi.advanceTimersByTimeAsync(60)
    await oldClose
    // oldDispose 仍挂起期间，旧任务仍占槽位，重用 ID 必须被拒绝
    expect((await reusedJobs.ask('s1', 'reuse-001', 'blocked')).kind).toBe('error')
    oldDispose.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(301_000)
    const newRes = await reusedJobs.ask('s1', 'reuse-001', 'new')
    expect(newRes).toEqual({ kind: 'success', text: 'fresh-answer' })
    oldRun.resolve(ok('stale-answer'))
    await oldTask
    await vi.advanceTimersByTimeAsync(0)
    expect(reusedJobs.query('s1', 'reuse-001')).toMatchObject({
      state: 'done',
      result: { kind: 'success', text: 'fresh-answer' },
      hasPendingReply: true,
    })

    // 4. dispose 后迟到结果不可查
    const t4 = jobs.ask('s1', 'dispose-running', 'q4')
    await vi.advanceTimersByTimeAsync(0)
    const dispPromise = jobs.dispose()
    runDisposed.resolve(ok('late-after-dispose'))
    await dispPromise
    await t4
    expect(jobs.query('s1', 'dispose-running')).toEqual({ state: 'not-found' })
    vi.useRealTimers()
  })

  it('P3-2: 其他会话 300+ 次清空/活跃写入与 TTL 过期不得误拒未清空会话的历史和预览', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'))
    const clearedOld = deferred<ReturnType<typeof ok>>()
    const untouchedB = deferred<ReturnType<typeof ok>>()
    const untouchedC = deferred<ReturnType<typeof ok>>()

    const jobs = new SideJobs(async req => {
      if (req.id === 'a-old') {
        req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'old-a-reply', deliver: () => {} })
        return { result: clearedOld.promise, dispose: async () => {} }
      }
      if (req.id === 'b-inflight') {
        req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'b-reply', deliver: () => {} })
        return { result: untouchedB.promise, dispose: async () => {} }
      }
      if (req.id === 'c-inflight') {
        return { result: untouchedC.promise, dispose: async () => {} }
      }
      if (req.id === 'a-new') {
        req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'new-a-reply', deliver: () => {} })
        return { result: Promise.resolve(ok('a-new-ans')), dispose: async () => {} }
      }
      return { result: Promise.resolve(ok(`ans:${req.id}`)), dispose: async () => {} }
    }, 48 * 60 * 60 * 1_000)

    const taskAOld = jobs.ask('sess-a', 'a-old', 'A 旧在途问题')
    const taskB = jobs.ask('sess-b', 'b-inflight', 'B 未清空在途问题')
    const taskC = jobs.ask('sess-c', 'c-inflight', 'C 跨 TTL 在途问题')
    await vi.advanceTimersByTimeAsync(0)

    // 仅清空 sess-a，sess-b 与 sess-c 从未清空
    jobs.clearHistory('sess-a')

    // 300+ 个其他会话清空并写入 300 个活跃会话
    for (let i = 0; i < 300; i++) {
      jobs.clearHistory(`other-clear-${i}`)
      await jobs.ask(`active-${i}`, `act-${i}`, `q-${i}`)
    }

    // sess-b 从未清空：应正常写入历史并保留待确认预览
    untouchedB.resolve(ok('b-ans'))
    await taskB
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.historyStatus('sess-b').count).toBe(1)
    expect(jobs.hasPendingReply('sess-b', 'b-inflight')).toBe(true)

    // 推进超过 24 小时 SIDE_HISTORY_TTL_MS：清空的 sess-a 旧任务仍不得复活历史或预览，未清空的 sess-c 仍正常写入
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000 + 1)
    clearedOld.resolve(ok('a-old-ans'))
    untouchedC.resolve(ok('c-ans'))
    await Promise.all([taskAOld, taskC])
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.historyStatus('sess-a').count).toBe(0)
    expect(jobs.hasPendingReply('sess-a', 'a-old')).toBe(false)
    expect(jobs.historyStatus('sess-c').count).toBe(1)

    // sess-a 清空后发起的新任务正常记录历史与待确认预览
    const taskANew = await jobs.ask('sess-a', 'a-new', 'A 新问题')
    expect(taskANew.kind).toBe('success')
    expect(jobs.historyStatus('sess-a').count).toBe(1)
    expect(jobs.hasPendingReply('sess-a', 'a-new')).toBe(true)

    await jobs.dispose()
    vi.useRealTimers()
  })

  it('P2-2: 大量其他会话清空及 TTL 后，清空前在途任务仍永久失去写回与暂存资格，新问题与他会话不受影响', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'))
    const inFlightA = deferred<ReturnType<typeof ok>>()
    const inFlightB = deferred<ReturnType<typeof ok>>()
    let stageLateA: boolean | undefined
    let stageNewA: boolean | undefined
    let stageOtherB: boolean | undefined

    const jobs = new SideJobs(async req => {
      if (req.id === 'slow-a') {
        return {
          result: inFlightA.promise.then(res => {
            stageLateA = req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'late-a', deliver: () => {} })
            return res
          }),
          dispose: async () => {},
        }
      }
      if (req.id === 'slow-b') {
        return {
          result: inFlightB.promise.then(res => {
            stageOtherB = req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'ok-b', deliver: () => {} })
            return res
          }),
          dispose: async () => {},
        }
      }
      if (req.id === 'new-a') {
        stageNewA = req.stageReply({ target: 'lead', targetSessionId: req.scope, text: 'new-a-reply', deliver: () => {} })
      }
      return { result: Promise.resolve(ok(`ans:${req.id}`)), dispose: async () => {} }
    }, 48 * 60 * 60 * 1_000)

    const taskA = jobs.ask('sess-a', 'slow-a', '清空前 A')
    const taskB = jobs.ask('sess-b', 'slow-b', '未清空 B')
    await vi.advanceTimersByTimeAsync(0)

    jobs.clearHistory('sess-a')
    // 挤爆 clearedEpochs 并跨过 TTL
    for (let i = 0; i < 300; i++) {
      jobs.clearHistory(`noise-${i}`)
    }
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000 + 1)

    inFlightA.resolve(ok('迟到 A'))
    await taskA
    expect(stageLateA).toBe(false)
    expect(jobs.listHistory('sess-a')).toEqual([])
    expect(jobs.hasPendingReply('sess-a', 'slow-a')).toBe(false)

    // 未清空的会话 B 仍可正常写回与暂存
    inFlightB.resolve(ok('正常 B'))
    await taskB
    expect(stageOtherB).toBe(true)
    expect(jobs.listHistory('sess-b').map(x => x.id)).toEqual(['slow-b'])
    expect(jobs.hasPendingReply('sess-b', 'slow-b')).toBe(true)

    // 清空后的新问题 A 可正常记录与暂存
    await jobs.ask('sess-a', 'new-a', '清空后 A')
    expect(stageNewA).toBe(true)
    expect(jobs.listHistory('sess-a').map(x => x.id)).toEqual(['new-a'])
    expect(jobs.hasPendingReply('sess-a', 'new-a')).toBe(true)
    vi.useRealTimers()
  })
})

describe('宿主命令鉴权与隐藏契约（btw-history / btw-clear）', () => {
  it('从宿主 invocation.agent.session.header.id 决定会话，忽略参数伪造，且对用户隐藏', async () => {
    const ctx = new Context()
    ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
    new ToolRuntime(ctx)
    await setupHostTools(ctx, join(process.cwd(), 'node_modules'))
    const commands = new Map<string, CommandDefinition>()
    ctx.provide('commands', {
      list: () => [...commands.values()],
      register: (c: CommandDefinition) => { commands.set(c.name, c); return () => { commands.delete(c.name) } },
    })
    const seenPrompts: string[] = []
    ctx.provide('subagents', {
      getProvider: () => ({ inheritsParentContext: true, capabilities: { agentOptions: true } }),
      startActivation: async (spec: any) => {
        seenPrompts.push(spec.request?.prompt?.[0]?.text ?? spec.prompt?.[0]?.text ?? '')
        return {
          result: Promise.resolve(ok(`ans-${seenPrompts.length}`)),
          dispose: async () => {},
        }
      },
    })

    const plugin = ctx.plugin(apply)
    await plugin.await()

    // 内部命令均隐藏
    const visible = (ctx.commands as any).list().map((c: CommandDefinition) => c.name)
    expect(visible).not.toContain(HISTORY_COMMAND)
    expect(visible).not.toContain(CLEAR_HISTORY_COMMAND)
    expect(visible).not.toContain(RUN_COMMAND)
    expect(visible).not.toContain(CLOSE_COMMAND)
    expect(visible).not.toContain(QUERY_COMMAND)

    const longRef = 'R'.repeat(6_000)
    await commands.get(RUN_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-a' } } },
      rawInput: JSON.stringify({ id: 'req-a-001', question: '解释第一处', reference: longRef, locale: 'zh' }),
    } as never)
    await commands.get(RUN_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-a' } } },
      rawInput: JSON.stringify({ id: 'req-a-002', question: '追问刚才那个', locale: 'zh' }),
    } as never)

    // 第二问看到历史里的第一问，但不重复携带 6000 字符的引用原文
    expect(seenPrompts[1]).toContain('解释第一处')
    expect(seenPrompts[1]).toContain('ans-1')
    expect(seenPrompts[1]).not.toContain('R'.repeat(100))

    // 试图在 rawInput 传入 sess-real-a 来查看/清空 sess-real-b 必须无效
    const statusB = await commands.get(HISTORY_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-b' } } },
      rawInput: JSON.stringify({ sessionId: 'sess-real-a' }),
    } as never)
    expect(JSON.parse((statusB as any).text).count).toBe(0)

    const clearB = await commands.get(CLEAR_HISTORY_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-b' } } },
      rawInput: 'sess-real-a',
    } as never)
    expect(JSON.parse((clearB as any).text).cleared).toBe(0)

    const statusA = await commands.get(HISTORY_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-a' } } },
      rawInput: '',
    } as never)
    expect(JSON.parse((statusA as any).text).count).toBe(2)

    // 真正清空 sess-real-a
    const clearA = await commands.get(CLEAR_HISTORY_COMMAND)!.handler({
      agent: { session: { header: { id: 'sess-real-a' } } },
      rawInput: '',
    } as never)
    expect(JSON.parse((clearA as any).text)).toMatchObject({ cleared: 2, count: 0 })

    // 关闭插件后再次检查
    await plugin.dispose()
    await ctx.fiber.dispose()
  })
})

describe('BubbleDock 短期记忆展示与确认清空交互', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('刷新后无气泡但仍有保留记忆时显示记忆条，点击清空弹确认框并执行清空', async () => {
    let serverCount = 3
    const clearHistory = vi.fn(async () => {
      serverCount = 0
      return { cleared: 3, count: 0, maxExchanges: 20 }
    })
    const queryHistory = vi.fn(async () => ({ count: serverCount, maxExchanges: 20 }))
    const store = new BubbleStore({
      run: async () => ({ kind: 'success', text: 'ans' }),
      close: async () => ({ kind: 'success', text: '' }),
      history: queryHistory,
      clearHistory,
    }, translate('zh'))

    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'sess-reload', t: translate('zh') }))
    })
    await act(async () => { await tick() })

    expect(queryHistory).toHaveBeenCalledWith('sess-reload', false, expect.any(AbortSignal))
    const bar = container.querySelector('.btw-memory-bar')
    expect(bar).not.toBeNull()
    expect(bar?.textContent).toContain('3')
    expect(bar?.textContent).toContain('20')

    // 点击「清空记忆」先弹出确认 Modal，未确认前不调用 clearHistory
    const clearBtn = [...bar!.querySelectorAll('button')].find(btn => btn.textContent?.includes('清空'))
    expect(clearBtn).toBeDefined()
    await act(async () => { clearBtn!.click() })
    expect(clearHistory).not.toHaveBeenCalled()

    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('主对话')

    // 点击确认清空
    const confirmBtn = [...dialog!.querySelectorAll('button')].find(btn => btn.textContent?.includes('清空') && !btn.textContent?.includes('取消'))
    expect(confirmBtn).toBeDefined()
    await act(async () => { confirmBtn!.click() })
    await act(async () => { await tick() })

    expect(clearHistory).toHaveBeenCalledWith('sess-reload')
    expect(container.querySelector('.btw-dock')).toBeNull()
  })
})
