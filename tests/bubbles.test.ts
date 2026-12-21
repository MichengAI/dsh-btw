import { webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { BubbleStore, SideRequestNotStartedError } from '../src/client/bubbles'
import { parseRequest } from '../src/shared'
import { translate } from '../src/locales'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('满额关闭挂起时五秒返回，迟到释放不会自动提交已拒绝的问题', async () => {
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '回答' })
  let finishClose!: (value: { kind: 'success'; text: string }) => void
  const pending = new Promise<{ kind: 'success'; text: string }>(resolve => { finishClose = resolve })
  const store = new BubbleStore({ run, close: () => pending })
  for (let index = 0; index < 20; index++) { await store.ask('A', '问题'); await tick() }
  vi.useFakeTimers()
  const rejected = expect(store.ask('A', '等待超时的问题')).rejects.toThrow('上限')
  await vi.advanceTimersByTimeAsync(5_000)
  await rejected
  expect(store.getSnapshot()).toHaveLength(20)
  expect(run).toHaveBeenCalledTimes(20)
  finishClose({ kind: 'success', text: '' })
  await vi.advanceTimersByTimeAsync(0)
  expect(store.getSnapshot()).toHaveLength(19)
  expect(run).toHaveBeenCalledTimes(20)
  await store.ask('A', '用户重新提交')
  await vi.advanceTimersByTimeAsync(0)
  expect(run).toHaveBeenCalledTimes(21)
})

it('等待腾出气泡空间时卸载，不启动等待中的问题', async () => {
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '回答' })
  let finishClose!: (value: { kind: 'success'; text: string }) => void
  const pending = new Promise<{ kind: 'success'; text: string }>(resolve => { finishClose = resolve })
  const store = new BubbleStore({ run, close: () => pending })
  for (let index = 0; index < 20; index++) { await store.ask('A', '问题'); await tick() }
  const rejected = expect(store.ask('A', '等待腾出空间')).rejects.toThrow('已停止')
  const unload = store.dispose()
  finishClose({ kind: 'success', text: '' })
  await unload
  await rejected
  expect(run).toHaveBeenCalledTimes(20)
  expect(store.getSnapshot()).toEqual([])
})

it('等待旧气泡关闭后重新检查全局八路额度', async () => {
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '回答' })
  let finishClose!: (value: { kind: 'success'; text: string }) => void
  const pending = new Promise<{ kind: 'success'; text: string }>(resolve => { finishClose = resolve })
  const store = new BubbleStore({ run, close: () => pending })
  for (let index = 0; index < 20; index++) { await store.ask('A', '问题'); await tick() }
  const rejected = expect(store.ask('A', '等待腾出空间')).rejects.toThrow('较多')
  run.mockImplementation(() => new Promise(() => {}))
  for (let index = 0; index < 8; index++) await store.ask('B', '等待回答')
  finishClose({ kind: 'success', text: '' })
  await rejected
  expect(run).toHaveBeenCalledTimes(28)
  expect(store.getSnapshot().filter(item => item.sessionId === 'A')).toHaveLength(19)
})

it.each(['zh', 'en'] as const)('持续关闭失败时总量有界，保留答案且只限制当前会话（%s）', async locale => {
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '需要保留的答案' })
  const close = vi.fn().mockResolvedValue({ kind: 'error', text: '清理失败' })
  const store = new BubbleStore({ run, close }, translate(locale))
  for (let index = 0; index < 20; index++) {
    await store.ask('A', `问题 ${index}`)
    await tick()
  }
  const first = store.getSnapshot()[0]!
  const message = locale === 'zh'
    ? '当前会话的旁问气泡已达上限，请先删除旧气泡；删除失败的气泡可重试。'
    : 'This session has reached its bubble limit. Delete older bubbles first; retry any failed deletions.'
  for (let index = 0; index < 100; index++) await expect(store.ask('A', '超额问题')).rejects.toThrow(message)
  await tick()
  expect(store.getSnapshot()).toHaveLength(20)
  expect(store.getSnapshot().every(item => item.answer === '需要保留的答案')).toBe(true)
  expect(store.getSnapshot()[0]).toMatchObject({ id: first.id, closeFailed: true })
  expect(run).toHaveBeenCalledTimes(20)
  await store.ask('B', '另一个会话')
  await tick()
  expect(store.getSnapshot().filter(item => item.sessionId === 'B')).toHaveLength(1)
  close.mockResolvedValue({ kind: 'success', text: '' })
  await store.close(first.id)
  await expect(store.ask('A', '清理后继续提问')).resolves.toEqual(expect.any(String))
  await tick()
  expect(run).toHaveBeenCalledTimes(22)
  expect(store.getSnapshot().some(item => item.id === first.id)).toBe(false)
})

it('传输断开时反复提问不会持续增加错误气泡', async () => {
  const run = vi.fn().mockRejectedValue(new Error('连接断开'))
  const close = vi.fn().mockRejectedValue(new Error('连接断开'))
  const store = new BubbleStore({ run, close })
  for (let index = 0; index < 20; index++) { await store.ask('A', '问题'); await tick() }
  for (let index = 0; index < 100; index++) await expect(store.ask('A', '问题')).rejects.toThrow('上限')
  await tick()
  expect(store.getSnapshot()).toHaveLength(20)
  expect(run).toHaveBeenCalledTimes(20)
})

it('总量包括关闭中与回答中气泡，迟到清理成功后恢复容量', async () => {
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '回答' })
  let finishClose!: (value: { kind: 'success'; text: string }) => void
  const pendingClose = new Promise<{ kind: 'success'; text: string }>(resolve => { finishClose = resolve })
  const store = new BubbleStore({ run, close: () => pendingClose })
  for (let index = 0; index < 19; index++) { await store.ask('A', '问题'); await tick() }
  run.mockImplementation(() => new Promise(() => {}))
  await store.ask('A', '等待回答')
  const admission = store.ask('A', '清理后才能启动的问题')
  await tick()
  expect(store.getSnapshot().filter(item => item.phase === 'closing')).toHaveLength(1)
  expect(store.getSnapshot().filter(item => item.phase === 'answering')).toHaveLength(1)
  await expect(store.ask('A', '超额问题')).rejects.toThrow('上限')
  expect(store.getSnapshot()).toHaveLength(20)
  expect(run).toHaveBeenCalledTimes(20)
  finishClose({ kind: 'success', text: '' })
  await admission
  await tick()
  expect(store.getSnapshot()).toHaveLength(20)
  expect(run).toHaveBeenCalledTimes(21)
  await tick()
})

it('关闭先于回答，迟到结果不能重新打开气泡', async () => {
  let answer!: (value: { kind: 'success'; text: string }) => void
  const store = new BubbleStore({
    run: () => new Promise(resolve => { answer = resolve }),
    close: async () => ({ kind: 'success', text: '' }),
  })
  const id = await store.ask('session', '问题')
  await store.close(id)
  answer({ kind: 'success', text: '迟到答案' })
  await new Promise(resolve => setImmediate(resolve))
  expect(store.getSnapshot()).toEqual([])
})

it('显式删除已完成气泡传 forget，卸载清理不删除历史', async () => {
  const run = vi.fn(async () => ({ kind: 'success' as const, text: '回答' }))
  const close = vi.fn(async () => ({ kind: 'success' as const, text: '' }))
  const store = new BubbleStore({ run, close })
  const id = await store.ask('session', '问题')
  await tick()
  await store.close(id, true)
  expect(close).toHaveBeenCalledWith('session', id, true)

  const second = await store.ask('session', '问题2')
  await tick()
  await store.dispose()
  expect(close).toHaveBeenLastCalledWith('session', second)
})

it('刷新历史时回填完成气泡，保留运行中气泡并清掉服务端已删除的气泡', async () => {
  let finish!: (value: { kind: 'success'; text: string }) => void
  const history = vi.fn()
    .mockResolvedValueOnce([{ id: 'old-1', question: '旧问题', answer: '旧回答' }])
    .mockResolvedValueOnce([])
  const store = new BubbleStore({
    run: () => new Promise(resolve => { finish = resolve }),
    close: async () => ({ kind: 'success', text: '' }),
    history,
  })

  await store.refreshHistory('session')
  expect(store.getSnapshot()).toMatchObject([{ id: 'old-1', question: '旧问题', answer: '旧回答', phase: 'done' }])

  const activeId = await store.ask('session', '运行中')
  await tick()
  await store.refreshHistory('session')
  expect(store.getSnapshot().map(item => ({ id: item.id, phase: item.phase }))).toEqual([{ id: activeId, phase: 'answering' }])

  finish({ kind: 'success', text: '完成' })
  await tick()
})

it('刷新历史保留本地错误与 closeFailed 状态，且不影响其它会话', async () => {
  const close = vi.fn().mockResolvedValueOnce({ kind: 'error', text: '连接已断开' }).mockResolvedValue({ kind: 'success', text: '' })
  let finishError!: (value: { kind: 'error'; text: string }) => void
  let runCall = 0
  const run = vi.fn(() => {
    runCall++
    if (runCall === 1) return Promise.resolve({ kind: 'success' as const, text: '原始回答' })
    if (runCall === 2) return new Promise<{ kind: 'error'; text: string }>(resolve => { finishError = resolve })
    return Promise.resolve({ kind: 'success' as const, text: '其它回答' })
  })
  let failedId = ''
  const history = vi.fn(async () => [{ id: failedId, question: '服务端问题', answer: '服务端回答' }])
  const store = new BubbleStore({ run, close, history })

  failedId = await store.ask('session', '待删除')
  await tick()
  await store.close(failedId)
  expect(store.getSnapshot()[0]).toMatchObject({ id: failedId, phase: 'error', closeFailed: true })

  const errorId = await store.ask('session', '本地错误')
  await tick()
  finishError({ kind: 'error', text: '本地失败' })
  await tick()
  const other = await store.ask('other', '其它会话')
  await tick()

  await store.refreshHistory('session')
  const snapshot = store.getSnapshot()
  expect(snapshot.find(item => item.id === failedId)).toMatchObject({
    question: '服务端问题',
    answer: '服务端回答',
    phase: 'error',
    closeFailed: true,
    error: '连接已断开',
  })
  expect(snapshot.find(item => item.id === errorId)).toMatchObject({ question: '本地错误', phase: 'error', error: '本地失败' })
  expect(snapshot.find(item => item.id === other)).toMatchObject({ question: '其它会话', answer: '其它回答', phase: 'done' })
  expect(snapshot.filter(item => item.sessionId === 'session').map(item => item.id)).toEqual([failedId, errorId])
})

it('关闭期间返回的旧历史不会把气泡重新加回来', async () => {
  let resolveHistory!: (value: readonly { id: string; question: string; answer: string }[]) => void
  const history = vi.fn(() => new Promise<readonly { id: string; question: string; answer: string }[]>(resolve => { resolveHistory = resolve }))
  const store = new BubbleStore({
    run: async () => ({ kind: 'success', text: '回答' }),
    close: async () => ({ kind: 'success', text: '' }),
    history,
  })
  const id = await store.ask('session', '问题')
  await tick()
  const refreshing = store.refreshHistory('session')
  await store.close(id, true)
  resolveHistory([{ id, question: '问题', answer: '回答' }])
  await refreshing
  expect(store.getSnapshot()).toEqual([])
})

it('关闭失败保留气泡并可重试', async () => {
  const close = vi.fn().mockResolvedValueOnce({ kind: 'error', text: '连接已断开' }).mockResolvedValue({ kind: 'success', text: '' })
  const store = new BubbleStore({ run: () => new Promise(() => {}), close })
  const id = await store.ask('session', '问题')
  await store.close(id)
  expect(store.getSnapshot()[0]?.error).toContain('连接已断开')
  await store.close(id)
  expect(store.getSnapshot()).toEqual([])
})

it('两个请求独立更新，不会覆盖先完成的回答', async () => {
  const completions: Array<(value: { kind: 'success'; text: string }) => void> = []
  const store = new BubbleStore({
    run: () => new Promise(resolve => completions.push(resolve)),
    close: async () => ({ kind: 'success', text: '' }),
  })
  await store.ask('session', 'A')
  await store.ask('session', 'B')
  await Promise.resolve()
  completions[1]?.({ kind: 'success', text: 'B 的回答' })
  completions[0]?.({ kind: 'success', text: 'A 的回答' })
  await new Promise(resolve => setImmediate(resolve))
  expect(store.getSnapshot().map(item => item.answer)).toEqual(['A 的回答', 'B 的回答'])
})

it('同步传输异常显示错误并释放请求额度', async () => {
  const store = new BubbleStore({
    run: () => { throw new Error('连接未就绪') },
    close: async () => ({ kind: 'success', text: '' }),
  })
  for (let index = 0; index < 9; index++) {
    await expect(store.ask('session', `问题 ${index}`)).resolves.toEqual(expect.any(String))
    await new Promise(resolve => setImmediate(resolve))
  }
  expect(store.getSnapshot().every(item => item.phase === 'error' && item.error?.includes('连接未就绪'))).toBe(true)
})

it('只裁剪当前会话的历史气泡，不淘汰其他会话的答案', async () => {
  const store = new BubbleStore({
    run: async () => ({ kind: 'success', text: '回答' }),
    close: async () => ({ kind: 'success', text: '' }),
  })
  await store.ask('A', '保留的回答')
  await new Promise(resolve => setImmediate(resolve))
  for (let index = 0; index < 25; index++) {
    await store.ask('B', `问题 ${index}`)
    expect(store.getSnapshot().filter(item => item.sessionId === 'B').length).toBeLessThanOrEqual(20)
    await new Promise(resolve => setImmediate(resolve))
  }
  expect(store.getSnapshot().filter(item => item.sessionId === 'A')).toHaveLength(1)
  expect(store.getSnapshot().filter(item => item.sessionId === 'B')).toHaveLength(20)
})

it('关闭期间被取消且没有成功结果时，围栏拒绝后本地移除', async () => {
  const store = new BubbleStore({
    run: (_session, _id, _question, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
    }),
    close: async () => { throw new SideRequestNotStartedError('子代理会话暂不支持旁问') },
  })
  const id = await store.ask('session', '会被取消')
  await store.close(id)
  await tick()
  expect(store.getSnapshot()).toEqual([])
})

it('关闭期间已经成功的请求，围栏拒绝后仍保留答案', async () => {
  let finish!: (value: { kind: 'success'; text: string }) => void
  const store = new BubbleStore({
    run: () => new Promise(resolve => { finish = resolve }),
    close: async () => { throw new SideRequestNotStartedError('子代理会话暂不支持旁问') },
  })
  const id = await store.ask('session', '会成功')
  const closing = store.close(id)
  finish({ kind: 'success', text: '迟到的回答' })
  await closing
  expect(store.getSnapshot()[0]).toMatchObject({ id, answer: '迟到的回答', closeFailed: true })
})

it('淘汰气泡先确认关闭，清理失败保留答案和重试入口', async () => {
  const close = vi.fn().mockResolvedValue({ kind: 'error', text: '清理仍在等待' })
  const store = new BubbleStore({ run: async () => ({ kind: 'success', text: '需要保留的答案' }), close })
  const first = await store.ask('A', '第一个问题')
  await new Promise(resolve => setImmediate(resolve))
  for (let index = 0; index < 19; index++) {
    await store.ask('A', `后续问题 ${index}`)
    await new Promise(resolve => setImmediate(resolve))
  }
  await expect(store.ask('A', '超额问题')).rejects.toThrow('上限')
  expect(close).toHaveBeenCalledWith('A', first, true)
  expect(store.getSnapshot().find(item => item.id === first)).toMatchObject({ answer: '需要保留的答案', closeFailed: true })
  close.mockResolvedValue({ kind: 'success', text: '' })
  await store.close(first)
  expect(store.getSnapshot().find(item => item.id === first)).toBeUndefined()
})

/** 局域网明文 HTTP 等非安全上下文不暴露 crypto.randomUUID，仅保留 getRandomValues。 */
function stubInsecureCrypto() {
  const getRandomValues = vi.fn((array: Uint8Array) => webcrypto.getRandomValues(array))
  vi.stubGlobal('crypto', { getRandomValues })
  return getRandomValues
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

it('局域网 HTTP 非安全上下文缺少 randomUUID 时旁问仍能启动', async () => {
  const getRandomValues = stubInsecureCrypto()
  const run = vi.fn().mockResolvedValue({ kind: 'success', text: '回答' })
  const store = new BubbleStore({ run, close: async () => ({ kind: 'success', text: '' }) })
  const id = await store.ask('session', '问题')
  expect(id).toMatch(UUID_V4)
  expect(getRandomValues).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledWith('session', id, '问题', expect.any(AbortSignal))
  await tick()
  expect(store.getSnapshot()).toMatchObject([{ id, answer: '回答' }])
})

it('非安全上下文生成的 id 互不重复且能通过服务端 parseRequest', async () => {
  stubInsecureCrypto()
  const store = new BubbleStore({ run: async () => ({ kind: 'success', text: '' }), close: async () => ({ kind: 'success', text: '' }) })
  const ids: string[] = []
  for (let index = 0; index < 20; index++) {
    const id = await store.ask('session', `问题 ${index}`)
    ids.push(id)
    expect(parseRequest(JSON.stringify({ id, question: `问题 ${index}`, locale: 'zh' })).id).toBe(id)
    await tick()
  }
  expect(new Set(ids).size).toBe(20)
})

it('安全上下文下旁问 id 仍是合法 UUID v4 格式', async () => {
  const store = new BubbleStore({ run: async () => ({ kind: 'success', text: '' }), close: async () => ({ kind: 'success', text: '' }) })
  const id = await store.ask('session', '问题')
  expect(id).toMatch(UUID_V4)
})
