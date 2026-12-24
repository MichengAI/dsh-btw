// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BubbleDock } from '../src/client/BubbleView'
import { BubbleStore, type SideTransport } from '../src/client/bubbles'
import { translate } from '../src/locales'
import { MAX_SIDE_HISTORY_EXCHANGES, MAX_SIDE_HISTORY_SESSION_CHARS } from '../src/limits'
import type { SideExchange, SideHistorySnapshot, SideHistoryStatus } from '../src/shared'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const success = (text: string) => ({ kind: 'success' as const, text })
const snapshotOf = (exchanges: readonly SideExchange[], generation = 0): SideHistorySnapshot => ({
  count: exchanges.length,
  maxExchanges: MAX_SIDE_HISTORY_EXCHANGES,
  totalChars: exchanges.reduce((sum, item) => sum + item.question.length + item.answer.length, 0),
  maxSessionChars: MAX_SIDE_HISTORY_SESSION_CHARS,
  generation,
  exchanges: exchanges.map(item => ({ ...item })),
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('刷新后按服务端顺序恢复已完成气泡，只影响当前会话并去除传输扩展字段', async () => {
  const server: Record<string, SideHistorySnapshot> = {
    'session-a': snapshotOf([
      { id: 'restore-old', question: '较早的问题', answer: '较早的回答' },
      { id: 'restore-new', question: '最新的问题', answer: '最新的回答' },
    ]),
    'session-b': snapshotOf([{ id: 'other-session', question: '其他会话问题', answer: '其他会话回答' }]),
  }
  const history = vi.fn(async (session: string) => server[session]!)
  const store = new BubbleStore({ run: async () => success(''), close: async () => success(''), history })

  await store.refreshHistory('session-a')
  expect(store.getSnapshot()).toEqual([
    { id: 'restore-old', sessionId: 'session-a', question: '较早的问题', answer: '较早的回答', phase: 'done' },
    { id: 'restore-new', sessionId: 'session-a', question: '最新的问题', answer: '最新的回答', phase: 'done' },
  ])
  expect(store.getMemoryStatus('session-a')).toEqual({
    count: 2,
    maxExchanges: MAX_SIDE_HISTORY_EXCHANGES,
    totalChars: 20,
    maxSessionChars: MAX_SIDE_HISTORY_SESSION_CHARS,
    generation: 0,
  })
  expect('exchanges' in store.getMemoryStatus('session-a')).toBe(false)

  await store.refreshHistory('session-b')
  expect(store.getSnapshot().filter(item => item.sessionId === 'session-a').map(item => item.id)).toEqual(['restore-old', 'restore-new'])
  expect(store.getSnapshot().filter(item => item.sessionId === 'session-b').map(item => item.id)).toEqual(['other-session'])
  expect(history).toHaveBeenCalledWith('session-a')
})

it('本地成功气泡保留完整答案、引用与待确认回传，不被历史截断文本覆盖', async () => {
  const fullAnswer = `完整回答-${'细'.repeat(200)}`
  const fullQuestion = `完整问题-${'长'.repeat(200)}`
  let requestId = ''
  const store = new BubbleStore({
    run: async (_session, id) => {
      requestId = id
      return {
        ...success(fullAnswer),
        pendingReply: {
          id,
          token: 'tok-local-full-0123456789abcdef',
          target: 'lead',
          targetSessionId: 'session-full',
          text: '待确认回传原文',
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    history: async () => snapshotOf([{ id: requestId, question: `${fullQuestion.slice(0, 5)}…`, answer: `${fullAnswer.slice(0, 5)}…` }]),
  })

  const id = await store.ask('session-full', fullQuestion, '引用原文')
  await tick()
  expect(store.getSnapshot()).toHaveLength(1)
  expect(store.getSnapshot()[0]).toMatchObject({
    id,
    question: fullQuestion,
    reference: '引用原文',
    answer: fullAnswer,
    phase: 'done',
    pendingReply: { id, text: '待确认回传原文' },
    replyState: 'pending',
  })
})

it('跨标签页同步：远端完成的旁问出现为气泡，远端删除后气泡与记忆计数一起消失', async () => {
  let exchanges: SideExchange[] = []
  let generation = 0
  const transport = (): SideTransport => ({
    run: async (_session, id, question) => {
      const answer = `回答:${question}`
      exchanges.push({ id, question, answer })
      return success(answer)
    },
    close: async (_session, id) => {
      exchanges = exchanges.filter(item => item.id !== id)
      return success('')
    },
    history: async () => snapshotOf(exchanges, generation),
    clearHistory: async () => {
      const cleared = exchanges.length
      exchanges = []
      generation += 1
      return { count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, generation, cleared }
    },
  })
  const firstTab = new BubbleStore(transport(), translate('zh'))
  const secondTab = new BubbleStore(transport(), translate('zh'))
  await secondTab.refreshHistory('shared')
  expect(secondTab.getSnapshot()).toEqual([])

  const id = await firstTab.ask('shared', '主任务进展？')
  await tick()
  await secondTab.refreshHistory('shared', true)
  expect(secondTab.getSnapshot()).toMatchObject([{ id, sessionId: 'shared', question: '主任务进展？', answer: '回答:主任务进展？', phase: 'done' }])
  expect(secondTab.getMemoryStatus('shared').count).toBe(1)

  await firstTab.close(id)
  expect(exchanges).toEqual([])
  expect(firstTab.getSnapshot()).toEqual([])
  await secondTab.refreshHistory('shared', true)
  expect(secondTab.getSnapshot()).toEqual([])
  expect(secondTab.getMemoryStatus('shared').count).toBe(0)
})

it('单条删除只移走对应气泡；并发保留的回答中气泡不被刷新覆盖或重排', async () => {
  let resolveSlow!: () => void
  let exchanges: SideExchange[] = [{ id: 'old-remote', question: '旧问题', answer: '旧回答' }]
  const store = new BubbleStore({
    run: async (_session, id, question) => new Promise(resolve => {
      resolveSlow = () => {
        exchanges.push({ id, question, answer: '本地最终回答' })
        resolve(success('本地最终回答'))
      }
    }),
    close: async () => success(''),
    history: async () => snapshotOf(exchanges),
  }, translate('zh'))
  await store.refreshHistory('order')
  const slowId = await store.ask('order', '仍在回答的问题')
  await store.refreshHistory('order', true)
  expect(store.getSnapshot().map(item => [item.id, item.phase])).toEqual([['old-remote', 'done'], [slowId, 'answering']])

  exchanges = [{ id: 'new-remote', question: '远端新问题', answer: '远端新回答' }]
  await store.refreshHistory('order', true)
  expect(store.getSnapshot().map(item => [item.id, item.phase])).toEqual([[slowId, 'answering'], ['new-remote', 'done']])

  resolveSlow()
  await tick()
  expect(store.getSnapshot().find(item => item.id === slowId)).toMatchObject({ phase: 'done', answer: '本地最终回答' })
})

it('清空记忆保留当前与其它标签页已打开的气泡，只解除它们与历史的绑定；新问答仍同步', async () => {
  let exchanges: SideExchange[] = [{ id: 'cleared-old', question: '清空前问题', answer: '清空前回答' }]
  let generation = 0
  const transport = (): SideTransport => ({
    run: async (_session, id, question) => {
      const answer = `新回答:${question}`
      exchanges.push({ id, question, answer })
      return success(answer)
    },
    close: async (_session, id) => {
      exchanges = exchanges.filter(item => item.id !== id)
      return success('')
    },
    history: async () => snapshotOf(exchanges, generation),
    clearHistory: async () => {
      const cleared = exchanges.length
      exchanges = []
      generation += 1
      return { count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, generation, cleared }
    },
  })
  const firstTab = new BubbleStore(transport(), translate('zh'))
  const secondTab = new BubbleStore(transport(), translate('zh'))
  await firstTab.refreshHistory('clear')
  await secondTab.refreshHistory('clear')

  await firstTab.clearHistory('clear')
  expect(firstTab.getSnapshot().map(item => item.id)).toEqual(['cleared-old'])
  expect(firstTab.getMemoryStatus('clear').count).toBe(0)
  expect(firstTab.getMemoryStatus('clear').generation).toBe(1)

  await secondTab.refreshHistory('clear', true)
  expect(secondTab.getSnapshot().map(item => item.id)).toEqual(['cleared-old'])
  expect(secondTab.getMemoryStatus('clear').count).toBe(0)

  const newId = await firstTab.ask('clear', '清空后问题')
  await tick()
  await secondTab.refreshHistory('clear', true)
  expect(secondTab.getSnapshot().map(item => item.id)).toEqual(['cleared-old', newId])
  expect(secondTab.getMemoryStatus('clear').count).toBe(1)

  // 旧气泡已成为本地气泡；关闭它只移除本页显示，不误删清空后产生的新历史。
  await firstTab.close('cleared-old')
  expect(firstTab.getSnapshot().map(item => item.id)).toEqual([newId])
  expect(exchanges.map(item => item.id)).toEqual([newId])

  // 全新页面只恢复仍在短期记忆中的问答；已清空且仅本地保留的旧气泡不会复活。
  const freshTab = new BubbleStore(transport(), translate('zh'))
  await freshTab.refreshHistory('clear')
  expect(freshTab.getSnapshot().map(item => item.id)).toEqual([newId])
})

it('远端清空后本页新建并完成的气泡不会误脱钩，随后远端删除仍同步消失', async () => {
  let exchanges: SideExchange[] = [{ id: 'before-clear', question: '清空前问题', answer: '清空前回答' }]
  let generation = 0
  const transport = (): SideTransport => ({
    run: async (_session, id, question) => {
      const answer = `回答:${question}`
      exchanges.push({ id, question, answer })
      return success(answer)
    },
    close: async (_session, id) => {
      exchanges = exchanges.filter(item => item.id !== id)
      return success('')
    },
    history: async () => snapshotOf(exchanges, generation),
  })
  const laggingTab = new BubbleStore(transport(), translate('zh'))
  await laggingTab.refreshHistory('lag')
  expect(laggingTab.getSnapshot().map(item => item.id)).toEqual(['before-clear'])

  // 另一个标签页清空记忆，本页尚未轮询到新代次。
  exchanges = []
  generation = 1
  const freshId = await laggingTab.ask('lag', '清空后本页新问')
  await tick()
  expect(laggingTab.getSnapshot().map(item => item.id)).toEqual(['before-clear', freshId])
  expect(laggingTab.getMemoryStatus('lag').count).toBe(1)

  // 新气泡仍由当前代次历史托管；远端删除后应当消失，旧气泡按清空语义留在本页。
  exchanges = exchanges.filter(item => item.id !== freshId)
  await laggingTab.refreshHistory('lag', true)
  expect(laggingTab.getSnapshot().map(item => item.id)).toEqual(['before-clear'])
  expect(laggingTab.getMemoryStatus('lag').count).toBe(0)
})

it('从未进入历史的在途气泡在远端清空后仍保留完成结果，不被后续快照误删', async () => {
  let exchanges: SideExchange[] = []
  let generation = 0
  let appendOnFinish = true
  let finishRun!: () => void
  const store = new BubbleStore({
    run: async (_session, id, question) => new Promise(resolve => {
      finishRun = () => {
        if (appendOnFinish) exchanges.push({ id, question, answer: '清空前开始的长回答' })
        resolve(success('清空前开始的长回答'))
      }
    }),
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))

  const inFlightId = await store.ask('no-baseline', '清空前开始的问题')
  expect(store.getSnapshot()).toMatchObject([{ id: inFlightId, phase: 'answering' }])
  // 首次历史刷新发生在远端清空之后；该任务已被服务端标记为清空前启动，完成后不再入史。
  generation = 1
  appendOnFinish = false
  await store.refreshHistory('no-baseline', true)
  expect(store.getSnapshot()).toMatchObject([{ id: inFlightId, phase: 'answering' }])

  finishRun()
  await tick()
  await tick()
  expect(store.getSnapshot()).toMatchObject([{ id: inFlightId, phase: 'done', answer: '清空前开始的长回答' }])
  expect(store.getMemoryStatus('no-baseline').count).toBe(0)

  // 清空后新完成的旁问进入当前代次历史，仍可被远端删除同步移除。
  appendOnFinish = true
  let freshId = ''
  const storeWithFresh = new BubbleStore({
    run: async (_session, id, question) => {
      freshId = id
      exchanges.push({ id, question, answer: '清空后回答' })
      return success('清空后回答')
    },
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))
  await storeWithFresh.refreshHistory('no-baseline')
  await storeWithFresh.ask('no-baseline', '清空后新问题')
  await tick()
  expect(storeWithFresh.getSnapshot().map(item => item.id)).toEqual([freshId])
  exchanges = exchanges.filter(item => item.id !== freshId)
  await storeWithFresh.refreshHistory('no-baseline', true)
  expect(storeWithFresh.getSnapshot()).toEqual([])
})

it('仅返回计数与代次的回退通道不会清空气泡，且清空后失败的在途回传仍保留原状态', async () => {
  let status: SideHistoryStatus = { count: 1, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, generation: 0 }
  let historyHasExchanges = true
  let inflightId = ''
  let resolveConfirm!: (value: { kind: 'success'; text: string }) => void
  const confirmReply = vi.fn(() => new Promise<{ kind: 'success'; text: string }>(resolve => { resolveConfirm = resolve }))
  const store = new BubbleStore({
    run: async (_session, id) => {
      inflightId = id
      return {
        ...success('待确认答案'),
        pendingReply: {
          id,
          token: 'tok-clear-inflight-0123456789abcdef',
          target: 'lead',
          targetSessionId: 'fallback',
          text: '待发内容',
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    history: async () => historyHasExchanges
      ? snapshotOf([
        { id: 'restored-before-fallback', question: '恢复的问题', answer: '恢复的回答' },
        ...(inflightId === '' ? [] : [{ id: inflightId, question: '清空时正在确认回传', answer: '待确认答案' }]),
      ], status.generation)
      : status,
    clearHistory: async () => ({ count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, generation: 1, cleared: 1 }),
    confirmReply,
  }, translate('zh'))
  await store.refreshHistory('fallback')
  await store.ask('fallback', '清空时正在确认回传')
  await tick()
  const pendingPromise = store.confirmReply(inflightId)
  expect(store.getSnapshot().find(item => item.id === inflightId)?.replyState).toBe('sending')

  await store.clearHistory('fallback')
  historyHasExchanges = false
  status = { count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, generation: 1 }
  await store.refreshHistory('fallback', true)
  expect(store.getSnapshot().map(item => item.id)).toEqual(['restored-before-fallback', inflightId])
  expect(store.getSnapshot().find(item => item.id === inflightId)).toMatchObject({ replyState: 'sending', pendingReply: { text: '待发内容' } })
  expect(store.getMemoryStatus('fallback').count).toBe(0)

  resolveConfirm(success('{}'))
  await pendingPromise
  expect(store.getSnapshot().find(item => item.id === inflightId)?.replyState).toBe('sent')
})

describe('BubbleDock 历史恢复与跨标签页刷新', () => {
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
  })

  it('挂载后从历史快照恢复气泡与展开状态，并显示记忆条', async () => {
    const history = vi.fn(async () => snapshotOf([
      { id: 'dock-old', question: '旧旁问', answer: '旧旁问答案' },
      { id: 'dock-new', question: '新旁问', answer: '新旁问答案' },
    ]))
    const store = new BubbleStore({ run: async () => success(''), close: async () => success(''), history }, translate('zh'))
    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'dock-session', t: translate('zh') }))
      await tick()
    })
    const bubbles = [...container.querySelectorAll<HTMLElement>('.btw-bubble')]
    expect(bubbles).toHaveLength(2)
    expect(bubbles.map(item => item.querySelector('.btw-question')?.textContent)).toEqual(['旧旁问', '新旁问'])
    expect(bubbles.every(item => item.getAttribute('data-btw-phase') === 'done')).toBe(true)
    expect(bubbles[0]?.querySelector('.btw-answer')).toBeNull()
    expect(bubbles[1]?.querySelector('.btw-answer')?.textContent).toContain('新旁问答案')
    expect(container.querySelector('.btw-memory-bar')?.textContent).toContain('2/20')
  })

  it('定时轮询同步其他标签页新增与删除的气泡，卸载后停止轮询', async () => {
    vi.useFakeTimers()
    let exchanges: SideExchange[] = [{ id: 'sync-one', question: '同步问题一', answer: '同步回答一' }]
    const history = vi.fn(async () => snapshotOf(exchanges))
    const store = new BubbleStore({ run: async () => success(''), close: async () => success(''), history }, translate('zh'))
    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'sync-session', t: translate('zh') }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(container.querySelectorAll('.btw-bubble')).toHaveLength(1)

    exchanges = [...exchanges, { id: 'sync-two', question: '同步问题二', answer: '同步回答二' }]
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect([...container.querySelectorAll('.btw-question')].map(item => item.textContent)).toEqual(['同步问题一', '同步问题二'])
    expect(history.mock.calls.at(-1)).toEqual(['sync-session', true])

    exchanges = exchanges.filter(item => item.id !== 'sync-one')
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect([...container.querySelectorAll('.btw-question')].map(item => item.textContent)).toEqual(['同步问题二'])
    expect(container.querySelector('.btw-memory-bar')?.textContent).toContain('1/20')

    const callsBeforeUnmount = history.mock.calls.length
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(history).toHaveBeenCalledTimes(callsBeforeUnmount)
  })
})
