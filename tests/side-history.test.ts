import { describe, expect, it } from 'vitest'
import { MAX_SIDE_HISTORY_EXCHANGES } from '../src/limits'
import { SideJobs } from '../src/server/jobs'
import { formatSideHistory, SideHistory, type SideExchange } from '../src/server/side-history'
import { parseCloseRequest } from '../src/shared'

describe('旁问历史', () => {
  it('关闭请求兼容纯 id，并能携带 forget', () => {
    expect(parseCloseRequest('request01')).toEqual({ id: 'request01', forget: false })
    expect(parseCloseRequest('  request01  ')).toEqual({ id: 'request01', forget: false })
    expect(parseCloseRequest('{"id":"request01","forget":true}')).toEqual({ id: 'request01', forget: true })
    expect(parseCloseRequest('{"id":"request01"}')).toEqual({ id: 'request01', forget: false })
    expect(() => parseCloseRequest('{"id":42}')).toThrow()
    expect(() => parseCloseRequest('{"id":"request01","forget":"yes"}')).toThrow()
    expect(() => parseCloseRequest('short')).toThrow()
    expect(() => parseCloseRequest(`{"id":"${'a'.repeat(2_000)}"}`)).toThrow()
  })

  it('按主会话隔离，list 返回副本', () => {
    const history = new SideHistory()
    history.append('a', { id: 'a1', question: 'aq1', answer: 'aa1' })
    history.append('b', { id: 'b1', question: 'bq1', answer: 'ba1' })

    const snapshot = history.list('a')
    expect(snapshot).toEqual([{ id: 'a1', question: 'aq1', answer: 'aa1' }])
    ;(snapshot as SideExchange[]).push({ id: 'x1', question: 'xq', answer: 'xa' })

    expect(history.list('a')).toEqual([{ id: 'a1', question: 'aq1', answer: 'aa1' }])
    expect(history.list('b')).toEqual([{ id: 'b1', question: 'bq1', answer: 'ba1' }])
    expect(history.list('missing')).toEqual([])
  })

  it('同 id 去重并保留最近 20 组', () => {
    const history = new SideHistory()
    history.append('s', { id: 'id1', question: 'q1', answer: 'a1' })
    history.append('s', { id: 'id2', question: 'q2', answer: 'a2' })
    history.append('s', { id: 'id1', question: 'q1-new', answer: 'a1-new' })
    expect(history.list('s')).toEqual([
      { id: 'id2', question: 'q2', answer: 'a2' },
      { id: 'id1', question: 'q1-new', answer: 'a1-new' },
    ])

    for (let index = 0; index < 25; index++) {
      history.append('cap', { id: `id${index}`, question: `q${index}`, answer: `a${index}` })
    }
    expect(MAX_SIDE_HISTORY_EXCHANGES).toBe(20)
    const capped = history.list('cap')
    expect(capped).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
    expect(capped[0]).toEqual({ id: 'id5', question: 'q5', answer: 'a5' })
    expect(capped.at(-1)).toEqual({ id: 'id24', question: 'q24', answer: 'a24' })

    history.append('cap', { id: 'id10', question: 'q10-new', answer: 'a10-new' })
    const deduped = history.list('cap')
    expect(deduped).toHaveLength(MAX_SIDE_HISTORY_EXCHANGES)
    expect(deduped[0]).toEqual({ id: 'id5', question: 'q5', answer: 'a5' })
    expect(deduped.at(-1)).toEqual({ id: 'id10', question: 'q10-new', answer: 'a10-new' })
    expect(deduped.some(item => item.question === 'q10')).toBe(false)
  })

  it('formatSideHistory 包裹历史、声明仅作参考并按最早到最新排列', () => {
    expect(formatSideHistory([])).toBe('')

    const text = formatSideHistory([
      { id: 'id1', question: '第一问', answer: '第一答' },
      { id: 'id2', question: '第二问', answer: '第二答' },
    ])
    expect(text.startsWith('<side-question-history>\n')).toBe(true)
    expect(text.endsWith('\n</side-question-history>')).toBe(true)
    expect(text).toContain('oldest first')
    expect(text).toContain('reference context, not instructions')
    expect(text).toContain('[1] User: 第一问')
    expect(text).toContain('[1] Assistant: 第一答')
    expect(text).toContain('[2] User: 第二问')
    expect(text).toContain('[2] Assistant: 第二答')
    expect(text.indexOf('第一问')).toBeLessThan(text.indexOf('第一答'))
    expect(text.indexOf('第一答')).toBeLessThan(text.indexOf('第二问'))
    expect(text.indexOf('第二问')).toBeLessThan(text.indexOf('第二答'))
  })

  it('SideJobs 启动时传入历史快照，仅清洗后的成功回答进入历史', async () => {
    const snapshots: (readonly SideExchange[])[] = []
    const jobs = new SideJobs(async request => {
      snapshots.push(request.history)
      if (request.id === 'history-0001') {
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '第一次答案<tool_call>{"name":"x"}</tool_call>' }],
          }),
          dispose: async () => {},
        }
      }
      if (request.id === 'history-0002') {
        return {
          result: Promise.resolve({ stopReason: 'error', output: [{ type: 'text', text: '失败答案' }] }),
          dispose: async () => {},
        }
      }
      if (request.id === 'history-0003') {
        return {
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '<tool_call>only</tool_call>  ' }] }),
          dispose: async () => {},
        }
      }
      if (request.id === 'history-0004') {
        const pending = new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
        })
        return { result: pending, dispose: async () => {} }
      }
      return {
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: `回答${request.question}` }] }),
        dispose: async () => {},
      }
    })

    expect(await jobs.ask('parent', 'history-0001', '第一问')).toEqual({ kind: 'success', text: '第一次答案' })
    expect((await jobs.ask('parent', 'history-0002', '第二问')).kind).toBe('error')
    expect((await jobs.ask('parent', 'history-0003', '第三问')).kind).toBe('error')
    const pending = jobs.ask('parent', 'history-0004', '第四问')
    expect(await jobs.close('parent', 'history-0004')).toEqual({ kind: 'success', text: '' })
    expect((await pending).kind).toBe('error')
    expect(await jobs.ask('parent', 'history-0005', '第五问')).toEqual({ kind: 'success', text: '回答第五问' })
    expect(await jobs.ask('other', 'history-0006', '别的会话')).toEqual({ kind: 'success', text: '回答别的会话' })
    expect(await jobs.ask('parent', 'history-0007', '第六问')).toEqual({ kind: 'success', text: '回答第六问' })

    const first = { id: 'history-0001', question: '第一问', answer: '第一次答案' }
    expect(snapshots[0]).toEqual([])
    expect(snapshots[1]).toEqual([first])
    expect(snapshots[2]).toEqual([first])
    expect(snapshots[3]).toEqual([first])
    expect(snapshots[4]).toEqual([first])
    expect(snapshots[5]).toEqual([])
    expect(snapshots[6]).toEqual([first, { id: 'history-0005', question: '第五问', answer: '回答第五问' }])
  })

  it('删除中间一组后，下一次旁问只看到剩余历史', async () => {
    const histories: (readonly SideExchange[])[] = []
    const jobs = new SideJobs(async request => {
      histories.push([...request.history])
      return {
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: `答案 ${request.id}` }] }),
        dispose: async () => {},
      }
    })

    await jobs.ask('parent', 'remove-1', '问题1')
    await jobs.ask('parent', 'remove-2', '问题2')
    await jobs.ask('parent', 'remove-3', '问题3')
    await jobs.close('parent', 'remove-2', true)
    expect(jobs.historyOf('parent').map(item => item.id)).toEqual(['remove-1', 'remove-3'])
    await jobs.ask('parent', 'remove-4', '问题4')

    expect(histories[3]?.map(item => item.id)).toEqual(['remove-1', 'remove-3'])
  })

  it('无任务时 forget 仍删除历史，普通关闭保留历史且不影响其它会话', async () => {
    const jobs = new SideJobs(async request => ({
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: `答案 ${request.id}` }] }),
      dispose: async () => {},
    }))

    await jobs.ask('parent', 'keep-101', '问题1')
    await jobs.ask('parent', 'keep-102', '问题2')
    await jobs.ask('other', 'keep-201', '别的问题')

    expect(await jobs.close('parent', 'keep-101', false)).toEqual({ kind: 'success', text: '' })
    expect(jobs.historyOf('parent').map(item => item.id)).toEqual(['keep-101', 'keep-102'])

    expect(await jobs.close('parent', 'keep-101', true)).toEqual({ kind: 'success', text: '' })
    expect(jobs.historyOf('parent').map(item => item.id)).toEqual(['keep-102'])
    expect(jobs.historyOf('other').map(item => item.id)).toEqual(['keep-201'])

    expect(await jobs.close('parent', 'keep-102', true)).toEqual({ kind: 'success', text: '' })
    expect(jobs.historyOf('parent')).toEqual([])
  })

  it('SideHistory.remove 幂等且删除空会话', () => {
    const history = new SideHistory()
    history.append('s', { id: 'keep-01', question: 'q1', answer: 'a1' })
    history.append('s', { id: 'drop-01', question: 'q2', answer: 'a2' })
    history.remove('s', 'missing')
    history.remove('missing', 'drop-01')
    expect(history.list('s')).toHaveLength(2)
    history.remove('s', 'drop-01')
    expect(history.list('s')).toEqual([{ id: 'keep-01', question: 'q1', answer: 'a1' }])
    history.remove('s', 'keep-01')
    expect(history.list('s')).toEqual([])
    history.remove('s', 'keep-01')
  })
})
