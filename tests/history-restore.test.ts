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

it('恢复满 20 条历史气泡后第 21 次 ask 自动淘汰最旧可淘汰历史气泡且不触发 close', async () => {
  const exchanges: SideExchange[] = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `restored-${String(i).padStart(2, '0')}`,
    question: `历史问题 ${i}`,
    answer: `历史回答 ${i}`,
  }))
  const run = vi.fn(async (_session: string, id: string, question: string) => {
    exchanges.push({ id, question, answer: '第 21 条回答' })
    while (exchanges.length > MAX_SIDE_HISTORY_EXCHANGES) exchanges.shift()
    return success('第 21 条回答')
  })
  const close = vi.fn(async () => success(''))
  const store = new BubbleStore({
    run,
    close,
    history: async () => snapshotOf(exchanges, 0),
  }, translate('zh'))

  await store.refreshHistory('full')
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)

  const newId = await store.ask('full', '第 21 个问题')
  await tick()
  expect(close).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'restored-00')).toBe(false)
  expect(store.getSnapshot().some(item => item.id === 'restored-01')).toBe(true)
  expect(store.getSnapshot().at(-1)).toMatchObject({ id: newId, phase: 'done', answer: '第 21 条回答' })
})

it('满 20 条气泡中跳过 detached 与 pendingReply 气泡，优先淘汰最旧可淘汰历史气泡', async () => {
  let generation = 0
  let exchanges: SideExchange[] = [{ id: 'detached-0', question: '清空前问题', answer: '清空前回答' }]
  const close = vi.fn(async () => success(''))
  let pendingId = ''
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      if (question === '带确认卡问题') {
        pendingId = id
        exchanges.push({ id, question, answer: '待确认回答' })
        return {
          ...success('待确认回答'),
          pendingReply: {
            id,
            token: 'token-keep-pending-1234',
            target: 'lead',
            targetSessionId: 'skip',
            text: '待发内容',
            expiresAt: Date.now() + 60_000,
          },
        }
      }
      exchanges = exchanges.filter(item => item.id !== 'evict-0')
      exchanges.push({ id, question, answer: '新回答' })
      return success('新回答')
    },
    close,
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))

  await store.refreshHistory('skip')
  // 推进代次使 detached-0 脱离历史并保留在本地
  exchanges = []
  generation = 1
  await store.refreshHistory('skip', true)
  // 第 2 条带 pendingReply
  await store.ask('skip', '带确认卡问题')
  await tick()
  // 再恢复 18 条普通历史气泡，凑满 20 条
  for (let i = 0; i < 18; i++) {
    exchanges.push({ id: `evict-${i}`, question: `可淘汰 ${i}`, answer: `答案 ${i}` })
  }
  await store.refreshHistory('skip', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)

  await store.ask('skip', '第 21 问')
  await tick()
  expect(close).not.toHaveBeenCalled()
  const ids = store.getSnapshot().map(item => item.id)
  expect(ids).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(ids).toContain('detached-0')
  expect(ids).toContain(pendingId)
  expect(ids).not.toContain('evict-0')
  expect(ids).toContain('evict-1')
})

it('满 20 条但全为不可淘汰气泡（detached / pendingReply / sending / answering）时 ask 仍拒绝', async () => {
  let generation = 0
  let exchanges: SideExchange[] = Array.from({ length: 17 }, (_, i) => ({
    id: `detached-${i}`,
    question: `脱离 ${i}`,
    answer: `答案 ${i}`,
  }))
  let pendingId = ''
  let sendingId = ''
  const close = vi.fn(async () => success(''))
  const run = vi.fn(async (_session: string, id: string, question: string) => {
    if (question === 'pending-bubble') {
      pendingId = id
      return {
        ...success('pending'),
        pendingReply: { id, token: 'token-pending-00001111', target: 'lead', targetSessionId: 'blocked', text: 'pending', expiresAt: Date.now() + 60_000 },
      }
    }
    if (question === 'sending-bubble') {
      sendingId = id
      return {
        ...success('sending'),
        pendingReply: { id, token: 'token-sending-00001111', target: 'lead', targetSessionId: 'blocked', text: 'sending', expiresAt: Date.now() + 60_000 },
      }
    }
    return new Promise<{ kind: 'success'; text: string }>(() => {})
  })
  const confirmReply = vi.fn(() => new Promise<{ kind: 'success'; text: string }>(() => {}))
  const store = new BubbleStore({
    run,
    close,
    history: async () => snapshotOf(exchanges, generation),
    confirmReply,
  }, translate('zh'))

  await store.refreshHistory('blocked')
  exchanges = []
  generation = 1
  await store.refreshHistory('blocked', true)
  await store.ask('blocked', 'pending-bubble')
  await store.ask('blocked', 'sending-bubble')
  await tick()
  void store.confirmReply(sendingId)
  await store.ask('blocked', 'answering-bubble')
  await tick()

  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().find(item => item.id === pendingId)?.pendingReply).toBeDefined()
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sending')

  await expect(store.ask('blocked', '第 21 问')).rejects.toThrow('上限')
  expect(close).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(3)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
})

it('远端清空记忆后清除已入史气泡的过期 pendingReply 并置为 cancelled，跳过 sending 气泡', async () => {
  let generation = 0
  let exchanges: SideExchange[] = []
  let pendingId = ''
  let sendingId = ''
  let resolveConfirm!: (value: { kind: 'success'; text: string }) => void
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      exchanges.push({ id, question, answer: `答案:${question}` })
      if (question === '待确认') pendingId = id
      if (question === '发送中') sendingId = id
      return {
        ...success(`答案:${question}`),
        pendingReply: {
          id,
          token: `token-${question === '待确认' ? 'pending' : 'sending'}-123456`,
          target: 'lead',
          targetSessionId: 'remote-clear',
          text: `原文:${question}`,
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, generation),
    confirmReply: () => new Promise(resolve => { resolveConfirm = resolve }),
  }, translate('zh'))

  await store.ask('remote-clear', '待确认')
  await store.ask('remote-clear', '发送中')
  await tick()
  const sendingPromise = store.confirmReply(sendingId)
  expect(store.getSnapshot().find(item => item.id === pendingId)?.replyState).toBe('pending')
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sending')

  // 远端清空记忆
  exchanges = []
  generation = 1
  await store.refreshHistory('remote-clear', true)

  const pendingAfter = store.getSnapshot().find(item => item.id === pendingId)
  const sendingAfter = store.getSnapshot().find(item => item.id === sendingId)
  expect(pendingAfter?.pendingReply).toBeUndefined()
  expect(pendingAfter?.replyError).toBeUndefined()
  expect(pendingAfter?.replyState).toBe('cancelled')
  expect(sendingAfter?.replyState).toBe('sending')
  expect(sendingAfter?.pendingReply).toBeDefined()

  resolveConfirm(success('{}'))
  await sendingPromise
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sent')
})

it('远端删除气泡时保留本页 replyState === sending 的气泡，确认完成后收敛为 sent', async () => {
  let exchanges: SideExchange[] = []
  let sendingId = ''
  let resolveConfirm!: (value: { kind: 'success'; text: string }) => void
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      sendingId = id
      exchanges.push({ id, question, answer: '答案' })
      return {
        ...success('答案'),
        pendingReply: {
          id,
          token: 'token-delete-sending-1234',
          target: 'lead',
          targetSessionId: 'remote-delete',
          text: '待发送内容',
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, 0),
    confirmReply: () => new Promise(resolve => { resolveConfirm = resolve }),
  }, translate('zh'))

  await store.ask('remote-delete', '删除时正在发送')
  await tick()
  const confirmPromise = store.confirmReply(sendingId)
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sending')

  // 另一标签页删除该气泡（同一代次）
  exchanges = []
  await store.refreshHistory('remote-delete', true)
  expect(store.getSnapshot().find(item => item.id === sendingId)).toMatchObject({
    id: sendingId,
    replyState: 'sending',
    pendingReply: { text: '待发送内容' },
  })

  resolveConfirm(success('{}'))
  await confirmPromise
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sent')

  // 确认完成后下一次轮询应将该已被远端删除的气泡移出快照。
  await store.refreshHistory('remote-delete', true)
  expect(store.getSnapshot().some(item => item.id === sendingId)).toBe(false)
})

it('周期刷新快照与记忆状态均未变化时不调用 JSON.stringify 也不重复通知订阅者', async () => {
  const exchanges: SideExchange[] = [{ id: 'stable-1', question: '稳定问题', answer: '稳定回答' }]
  const store = new BubbleStore({
    run: async () => success(''),
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, 0),
  }, translate('zh'))

  await store.refreshHistory('stable')
  const prevStatus = store.getMemoryStatus('stable')
  const listener = vi.fn()
  const unsubscribe = store.subscribe(listener)
  const stringifySpy = vi.spyOn(JSON, 'stringify')
  await store.refreshHistory('stable', true)
  expect(stringifySpy).not.toHaveBeenCalled()
  expect(listener).not.toHaveBeenCalled()
  expect(store.getMemoryStatus('stable')).toBe(prevStatus)

  // 气泡快照不变、仅 totalChars 变化时仍须通知订阅者并返回新状态引用。
  let customStatus = { ...snapshotOf(exchanges, 0), totalChars: 99 }
  const statusStore = new BubbleStore({
    run: async () => success(''),
    close: async () => success(''),
    history: async () => customStatus,
  }, translate('zh'))
  await statusStore.refreshHistory('status-diff')
  const beforeTotalChars = statusStore.getMemoryStatus('status-diff')
  const statusListener = vi.fn()
  statusStore.subscribe(statusListener)

  customStatus = { ...customStatus, totalChars: 120 }
  await statusStore.refreshHistory('status-diff', true)
  expect(statusListener).toHaveBeenCalledTimes(1)
  expect(statusStore.getMemoryStatus('status-diff')).not.toBe(beforeTotalChars)
  expect(statusStore.getMemoryStatus('status-diff').totalChars).toBe(120)

  const beforeGeneration = statusStore.getMemoryStatus('status-diff')
  customStatus = { ...customStatus, generation: 2 }
  await statusStore.refreshHistory('status-diff', true)
  expect(statusListener).toHaveBeenCalledTimes(2)
  expect(statusStore.getMemoryStatus('status-diff')).not.toBe(beforeGeneration)
  expect(statusStore.getMemoryStatus('status-diff').generation).toBe(2)

  unsubscribe()
})

it('clearHistory 会清理该会话的抑制标记，清空后重新出现的同 id 问答可恢复', async () => {
  const exchanges: SideExchange[] = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `reborn-${String(i).padStart(2, '0')}`,
    question: `历史问题 ${i}`,
    answer: `历史回答 ${i}`,
  }))
  const store = new BubbleStore({
    run: () => new Promise<{ kind: 'success'; text: string }>(() => {}),
    close: async () => success(''),
    history: async () => snapshotOf(exchanges, 0),
    clearHistory: async () => ({ count: 0, maxExchanges: MAX_SIDE_HISTORY_EXCHANGES, totalChars: 0, maxSessionChars: MAX_SIDE_HISTORY_SESSION_CHARS, generation: 1 }),
  }, translate('zh'))

  await store.refreshHistory('clear-suppressed')
  await store.ask('clear-suppressed', '第 21 问')
  await tick()
  expect(store.getSnapshot().some(item => item.id === 'reborn-00')).toBe(false)

  // 执行清空后若服务端快照仍含 reborn-00（如并发写入/重放），不得因清空前的抑制标记被永久忽略。
  await store.clearHistory('clear-suppressed')
  await store.refreshHistory('clear-suppressed', true)
  expect(store.getSnapshot().some(item => item.id === 'reborn-00')).toBe(true)
})

it('混合 local + backed 淘汰时 local close 失败，零误删 backed 且不写入抑制标记', async () => {
  let exchanges: SideExchange[] = []
  let localDoneId = ''
  const close = vi.fn(async () => ({ kind: 'error' as const, text: '关闭失败' }))
  const run = vi.fn(async (_session: string, id: string, question: string) => {
    if (question === 'local-done') {
      localDoneId = id
      return success('本地已完成')
    }
    if (question === 'backed-item') {
      exchanges = [{ id, question, answer: '已托管回答' }]
      return success('已托管回答')
    }
    return { kind: 'error' as const, text: '失败占位' }
  })
  const store = new BubbleStore({
    run,
    close,
    history: async () => snapshotOf(exchanges, 0),
  }, translate('zh'))

  // 19 个不可淘汰 error 气泡 + 1 个未入史 local done 气泡 = 20 条。
  for (let i = 0; i < MAX_SIDE_HISTORY_EXCHANGES - 1; i++) {
    await store.ask('mixed-fail', `err-${i}`)
  }
  await store.ask('mixed-fail', 'local-done')
  await tick()
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)

  // 通过服务端快照补入 1 条已托管气泡，使当前长度达到 21（need = 2：1 backed + 1 local）。
  exchanges = [{ id: 'backed-keep', question: '已托管问题', answer: '已托管回答' }]
  await store.refreshHistory('mixed-fail', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)

  await expect(store.ask('mixed-fail', '第 22 问')).rejects.toThrow('上限')
  expect(close).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledWith('mixed-fail', localDoneId)
  // backed-keep 不得被移除，也不得写入抑制标记；后续轮询仍保持完整。
  expect(store.getSnapshot().some(item => item.id === 'backed-keep')).toBe(true)
  expect(store.getSnapshot().find(item => item.id === localDoneId)?.closeFailed).toBe(true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)
  expect((store as unknown as { suppressedEvictions: Map<string, Set<string>> }).suppressedEvictions.size).toBe(0)

  await store.refreshHistory('mixed-fail', true)
  expect(store.getSnapshot().some(item => item.id === 'backed-keep')).toBe(true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)
})

it('混合淘汰等待 local close 期间快照变化导致 liveBacked 不足时，零误删 backed 并抛上限', async () => {
  let exchanges: SideExchange[] = []
  let localDoneId = ''
  let resolveLocalClose!: (value: { kind: 'success'; text: string }) => void
  let resolveBackedClose!: (value: { kind: 'success'; text: string }) => void
  const close = vi.fn((_session: string, id: string) => {
    if (id === localDoneId) {
      return new Promise<{ kind: 'success'; text: string }>(resolve => { resolveLocalClose = resolve })
    }
    return new Promise<{ kind: 'success'; text: string }>(resolve => { resolveBackedClose = resolve })
  })
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      if (question === 'local-done') {
        localDoneId = id
        return success('本地已完成')
      }
      return { kind: 'error' as const, text: '失败占位' }
    },
    close,
    history: async () => snapshotOf(exchanges, 0),
  }, translate('zh'))

  for (let i = 0; i < MAX_SIDE_HISTORY_EXCHANGES - 1; i++) {
    await store.ask('mixed-race', `err-${i}`)
  }
  await store.ask('mixed-race', 'local-done')
  await tick()

  // 初始有 2 条可淘汰 backed（总数 22，need = 3：先 close 1 条 local，还需淘汰 2 条 backed）。
  exchanges = [
    { id: 'race-backed-1', question: '托管 1', answer: '答案 1' },
    { id: 'race-backed-2', question: '托管 2', answer: '答案 2' },
  ]
  await store.refreshHistory('mixed-race', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 2)

  const askPromise = store.ask('mixed-race', '第 23 问')
  await tick()
  expect(close).toHaveBeenCalledTimes(1)

  // local close 在途期间，用户开始关闭 race-backed-1（挂起中 -> phase: closing 不可淘汰）；
  // local close 完成后快照长度 21（need = 2），liveBacked 仅剩 race-backed-2（1 < 2），必须零误删直接拒绝。
  const backedClosePromise = store.close('race-backed-1')
  await tick()
  resolveLocalClose(success(''))
  await expect(askPromise).rejects.toThrow('上限')
  expect(store.getSnapshot().some(item => item.id === 'race-backed-2')).toBe(true)
  expect(store.getSnapshot().some(item => item.id === 'race-backed-1')).toBe(true)
  expect((store as unknown as { suppressedEvictions: Map<string, Set<string>> }).suppressedEvictions.size).toBe(0)

  resolveBackedClose(success(''))
  await backedClosePromise
})

it('满 20 条第 21 次 ask 在途触发轮询时不回填成 21 条，完成后保持 20 条且自动清理抑制标记', async () => {
  const generation = 0
  let exchanges: SideExchange[] = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `restored-${String(i).padStart(2, '0')}`,
    question: `历史问题 ${i}`,
    answer: `历史回答 ${i}`,
  }))
  let resolveAsk!: (value: { kind: 'success'; text: string }) => void
  const close = vi.fn(async () => success(''))
  const store = new BubbleStore({
    run: async (_session, id, question) => new Promise(resolve => {
      resolveAsk = value => {
        if (value.kind === 'success') {
          exchanges = [...exchanges.slice(1), { id, question, answer: value.text }]
        }
        resolve(value)
      }
    }),
    close,
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))

  await store.refreshHistory('evict-inflight')
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)

  const askId = await store.ask('evict-inflight', '第 21 问')
  await tick()
  expect(close).not.toHaveBeenCalled()
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'restored-00')).toBe(false)

  // 在途期间服务端仍保留 restored-00，轮询不得将其回填为第 21 条。
  await store.refreshHistory('evict-inflight', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'restored-00')).toBe(false)
  expect(store.getSnapshot().some(item => item.id === askId)).toBe(true)

  // 第 21 次完成后服务端正式淘汰 restored-00，后续轮询自动清理抑制标记并保持 20 条。
  resolveAsk(success('第 21 回答'))
  await tick()
  await store.refreshHistory('evict-inflight', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'restored-00')).toBe(false)
  expect((store as unknown as { suppressedEvictions: Map<string, Set<string>> }).suppressedEvictions.size).toBe(0)
})

it('满 20 条第 21 次 ask 失败后轮询不回填，第 22 次 ask 不陷入先闪删再抛上限死锁', async () => {
  const generation = 0
  const exchanges: SideExchange[] = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `fail-restored-${String(i).padStart(2, '0')}`,
    question: `历史问题 ${i}`,
    answer: `历史回答 ${i}`,
  }))
  const close = vi.fn(async () => success(''))
  let runCount = 0
  const store = new BubbleStore({
    run: async () => {
      runCount++
      if (runCount === 1) return { kind: 'error' as const, text: '临时失败' }
      return success('第 22 次成功')
    },
    close,
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))

  await store.refreshHistory('evict-fail')
  const firstId = await store.ask('evict-fail', '第 21 问')
  await tick()
  expect(store.getSnapshot().find(item => item.id === firstId)?.phase).toBe('error')

  // 失败后轮询：服务端仍是旧 20 条，被抑制的 fail-restored-00 不得回填。
  await store.refreshHistory('evict-fail', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'fail-restored-00')).toBe(false)

  // 第 22 次提问应顺利淘汰 fail-restored-01 并启动，不抛上限也不调用 close。
  const secondId = await store.ask('evict-fail', '第 22 问')
  await tick()
  expect(close).not.toHaveBeenCalled()
  expect(runCount).toBe(2)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'fail-restored-01')).toBe(false)
  expect(store.getSnapshot().find(item => item.id === secondId)?.phase).toBe('done')
})

it('detached 气泡叠加服务端新 20 条使快照大于 20 时，ask 先判容量再变更', async () => {
  let generation = 0
  let exchanges: SideExchange[] = [{ id: 'detached-keep', question: '保留', answer: '保留回答' }]
  const close = vi.fn(async () => success(''))
  const store = new BubbleStore({
    run: async () => success('新回答'),
    close,
    history: async () => snapshotOf(exchanges, generation),
  }, translate('zh'))

  await store.refreshHistory('overflow-ok')
  generation = 1
  exchanges = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `fresh-${String(i).padStart(2, '0')}`,
    question: `新问题 ${i}`,
    answer: `新回答 ${i}`,
  }))
  await store.refreshHistory('overflow-ok', true)
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)

  // need = 2，有 20 条可淘汰新气泡，不误删 detached-keep，淘汰最旧 2 条后总数为 20。
  await store.ask('overflow-ok', '追加提问')
  await tick()
  expect(close).not.toHaveBeenCalled()
  expect(store.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
  expect(store.getSnapshot().some(item => item.id === 'detached-keep')).toBe(true)
  expect(store.getSnapshot().some(item => item.id === 'fresh-00')).toBe(false)
  expect(store.getSnapshot().some(item => item.id === 'fresh-01')).toBe(false)

  // 可淘汰不足场景：20 条 detached + 1 条新托管 => need = 2 > 1，零移除直接拒绝。
  let gen2 = 0
  let ex2: SideExchange[] = Array.from({ length: MAX_SIDE_HISTORY_EXCHANGES }, (_, i) => ({
    id: `d2-${i}`,
    question: `保留 ${i}`,
    answer: `答案 ${i}`,
  }))
  const store2 = new BubbleStore({
    run: async () => success('不应启动'),
    close,
    history: async () => snapshotOf(ex2, gen2),
  }, translate('zh'))
  await store2.refreshHistory('overflow-block')
  gen2 = 1
  ex2 = [{ id: 'single-backed', question: '仅一条可淘汰', answer: '答案' }]
  await store2.refreshHistory('overflow-block', true)
  expect(store2.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)
  const listener = vi.fn()
  store2.subscribe(listener)
  await expect(store2.ask('overflow-block', '应被拒绝')).rejects.toThrow('上限')
  expect(listener).not.toHaveBeenCalled()
  expect(store2.getSnapshot()).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES + 1)
  expect(store2.getSnapshot().some(item => item.id === 'single-backed')).toBe(true)
})

it('未入史气泡遇到远端清空代次推进时失效 pendingReply 为 cancelled，跳过 sending', async () => {
  let generation = 0
  let pendingId = ''
  let sendingId = ''
  let resolveConfirm!: (value: { kind: 'success'; text: string }) => void
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      if (question === '未入史待确认') pendingId = id
      if (question === '未入史发送中') sendingId = id
      return {
        ...success('答案'),
        pendingReply: {
          id,
          token: `token-${question === '未入史待确认' ? 'p' : 's'}-123456`,
          target: 'lead',
          targetSessionId: 'unbacked-clear',
          text: '正文',
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    // 故意返回空 exchanges，使两个气泡均保持 backed === undefined。
    history: async () => snapshotOf([], generation),
    confirmReply: () => new Promise(resolve => { resolveConfirm = resolve }),
  }, translate('zh'))

  await store.refreshHistory('unbacked-clear')
  await store.ask('unbacked-clear', '未入史待确认')
  await store.ask('unbacked-clear', '未入史发送中')
  await tick()
  const confirmPromise = store.confirmReply(sendingId)

  generation = 1
  await store.refreshHistory('unbacked-clear', true)
  expect(store.getSnapshot().find(item => item.id === pendingId)).toMatchObject({
    pendingReply: undefined,
    replyState: 'cancelled',
  })
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sending')

  resolveConfirm(success('{}'))
  await confirmPromise
  expect(store.getSnapshot().find(item => item.id === sendingId)?.replyState).toBe('sent')
})

it('客户端遇到代次倒退或未知（LRU 淘汰）时不误删已打开气泡也不误标 detached', async () => {
  let generation: number | undefined = 1
  let exchanges: SideExchange[] = [{ id: 'lru-bubble', question: '已打开问题', answer: '已打开回答' }]
  const store = new BubbleStore({
    run: async (_session, id, question) => {
      exchanges.push({ id, question, answer: '带确认答案' })
      return {
        ...success('带确认答案'),
        pendingReply: {
          id,
          token: 'token-lru-123456',
          target: 'lead',
          targetSessionId: 'lru-session',
          text: '待确认',
          expiresAt: Date.now() + 60_000,
        },
      }
    },
    close: async () => success(''),
    history: async () => ({
      count: exchanges.length,
      maxExchanges: MAX_SIDE_HISTORY_EXCHANGES,
      totalChars: exchanges.reduce((sum, item) => sum + item.question.length + item.answer.length, 0),
      maxSessionChars: MAX_SIDE_HISTORY_SESSION_CHARS,
      ...(generation === undefined ? {} : { generation }),
      exchanges: exchanges.map(item => ({ ...item })),
    }),
  }, translate('zh'))

  await store.refreshHistory('lru-session')
  const pendingId = await store.ask('lru-session', '待确认问题')
  await tick()
  await store.refreshHistory('lru-session', true)

  // 模拟代次倒退（1 -> 0）且服务端快照为空：不得误删已打开气泡，也不得失效 pendingReply。
  generation = 0
  exchanges = []
  await store.refreshHistory('lru-session', true)
  expect(store.getSnapshot().some(item => item.id === 'lru-bubble')).toBe(true)
  expect(store.getSnapshot().find(item => item.id === pendingId)?.replyState).toBe('pending')

  // 模拟代次未知（undefined）：同样保守保留。
  generation = undefined
  await store.refreshHistory('lru-session', true)
  expect(store.getSnapshot().some(item => item.id === 'lru-bubble')).toBe(true)
  expect(store.getSnapshot().find(item => item.id === pendingId)?.replyState).toBe('pending')

  // 恢复到可靠代次 1 后，仍未被标记 detached，可继续正常同步远端删除。
  generation = 1
  await store.refreshHistory('lru-session', true)
  expect(store.getSnapshot()).toEqual([])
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
    expect(history.mock.calls.at(-1)).toEqual(['sync-session', true, expect.any(AbortSignal)])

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

  it('页面 hidden 时跳过 5 秒轮询，切回 visible 与 window focus 时立即触发刷新', async () => {
    vi.useFakeTimers()
    let visibility: DocumentVisibilityState = 'hidden'
    const originalDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    try {
      const addDocSpy = vi.spyOn(document, 'addEventListener')
      const removeDocSpy = vi.spyOn(document, 'removeEventListener')
      const addWinSpy = vi.spyOn(window, 'addEventListener')
      const removeWinSpy = vi.spyOn(window, 'removeEventListener')
      const history = vi.fn(async () => snapshotOf([]))
      const store = new BubbleStore({ run: async () => success(''), close: async () => success(''), history }, translate('zh'))
      await act(async () => {
        root.render(React.createElement(BubbleDock, { store, sessionId: 'vis-session', t: translate('zh') }))
        await vi.advanceTimersByTimeAsync(0)
      })
      const initialCalls = history.mock.calls.length
      expect(initialCalls).toBe(1)

      const visibilityHandler = addDocSpy.mock.calls.find(([type]) => type === 'visibilitychange')?.[1]
      const focusHandler = addWinSpy.mock.calls.find(([type]) => type === 'focus')?.[1]
      expect(visibilityHandler).toBeDefined()
      expect(focusHandler).toBeDefined()

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(history).toHaveBeenCalledTimes(initialCalls)

      visibility = 'visible'
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(history).toHaveBeenCalledTimes(initialCalls + 1)

      await act(async () => { window.dispatchEvent(new Event('focus')) })
      expect(history).toHaveBeenCalledTimes(initialCalls + 2)

      await act(async () => root.unmount())
      root = createRoot(container)
      expect(removeDocSpy).toHaveBeenCalledWith('visibilitychange', visibilityHandler)
      expect(removeWinSpy).toHaveBeenCalledWith('focus', focusHandler)
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      expect(history).toHaveBeenCalledTimes(initialCalls + 2)
    } finally {
      if (originalDescriptor) Object.defineProperty(document, 'visibilityState', originalDescriptor)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it('卸载时 abort 在途刷新请求的 AbortSignal', async () => {
    let receivedSignal: AbortSignal | undefined
    const history = vi.fn((_session: string, _periodic?: boolean, signal?: AbortSignal) => {
      receivedSignal = signal
      return new Promise<SideHistorySnapshot>(() => {})
    })
    const store = new BubbleStore({ run: async () => success(''), close: async () => success(''), history }, translate('zh'))
    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'abort-session', t: translate('zh') }))
      await tick()
    })
    expect(receivedSignal).toBeInstanceOf(AbortSignal)
    expect(receivedSignal?.aborted).toBe(false)

    await act(async () => root.unmount())
    root = createRoot(container)
    expect(receivedSignal?.aborted).toBe(true)
  })
})
