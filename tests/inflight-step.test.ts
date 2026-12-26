import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as sourcePlugin from '../src/index'
import { buildSideAskSeed, CONTEXT_INCLUSIVE_FORK_PROVIDER, OPEN_TURN_DIGEST_HEADING, buildOpenTurnDigest } from '../src/server/inflight-seed'
import { RUN_COMMAND } from '../src/shared'
import { createTestAgent, setupHostSession, setupHostTools } from './host-tools-fixture'

class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

const ensureExecutor = (ctx: any) => setupHostTools(ctx)

/**
 * 参考文本引导语的可比较片段。
 *
 * 断言的 `dumped` 是 `JSON.stringify(messages)`，换行会被转义成 `\\n`，
 * 整段标题无法直接比对，因此取首个非空行作为标记。
 */
const DIGEST_MARK = OPEN_TURN_DIGEST_HEADING.split('\n')[0]!

describe('进行中轮次（In-flight step）旁问上下文支持', () => {
  /**
   * 复现：主会话第一轮已完成、第二轮正处于尚未完成的 step（工具仍在执行）时发起 /btw。
   *
   * 两代宿主的契约不同，断言必须按代际分开（口径见 src/server/inflight-seed.ts）：
   * - 0.2.2-rc.1 ~ 0.2.3-alpha.4：宿主调用 provider 的 `prepareContinuable()`，
   *   我们自建的种子会把进行中的 step 一并纳入。
   * - 0.3.0-alpha.1 起：宿主移除了该钩子、改为由 subagent 管理器选历史，
   *   只 fork 到最后一个 `turn/end`，进行中的轮次不再进入种子。
   *   此时仍必须满足：旁问照常成功、已完成轮次照常继承、绝不出现 interrupted 崩溃收尾。
   */
  it('旁问上下文继承已完成轮次，进行中 step 按宿主代际纳入', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await ensureExecutor(ctx)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      // 代际探测：官方 fork provider 声明 `continuable` 即由管理器自选历史（0.3.0-alpha.1+）。
      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true

      const requests: GenerateOptions[] = []
      let parentId = ''
      let parentStep = 0
      let asked = false
      let btwResult: any
      let btwChildMessages: readonly any[] | undefined

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          requests.push(options)
          if (options.sessionId === parentId) {
            parentStep++
            // 第 1 轮：正常完成，构成旁问种子里的「已完成轮次」。
            if (parentStep === 1) {
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'text-delta', index: 0, text: '第一轮已完成结论：配置项包含 debug: true' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: '第一轮已完成结论：配置项包含 debug: true' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            // 第 2 轮：在工具执行期间发起旁问，此时 turn 尚未 turn/end。
            if (!options.messages.some(m => m.role === 'tool')) {
              const id = ToolCallId('call-slow-1')
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'tool-call-delta', index: 0, id, name: 'slow_tool', argumentsDelta: '{}' }
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_tool', arguments: '{}' } }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: '主任务已完成' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主任务已完成' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          // 旁问子代理请求
          btwChildMessages = options.messages
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '旁问回答' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '旁问回答' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      let parent: any
      ctx.tools.register({
        name: 'slow_tool',
        description: '一个执行时间较长的工具',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (v: unknown) => [{ type: 'text', text: String(v) }] },
        execute: async () => {
          // 此刻主会话 turn 尚未结束：assistant(tool-call) 已提交，tool/result 尚未产生。
          asked = true
          btwResult = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'inflight-step-01', question: '主会话现在正在做什么？' })}`,
            [],
            new AbortController().signal,
          )
          return '慢工具执行完毕'
        },
      })

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      // 回归护栏：0.3.0-alpha.1 移除 prepareContinuable() 后，这个 provider 曾被
      // registerProvider 以 UNSUPPORTED_CAPABILITY 拒绝，插件只能静默回退官方 `fork`。
      expect(ctx.subagents.getProvider(CONTEXT_INCLUSIVE_FORK_PROVIDER)).toBeDefined()

      parent = await createTestAgent(ctx, SessionId('btw-inflight-parent'), { provider: 'test', model: 'test' }, { cwd: process.cwd() })
      parentId = parent.id
      // 第 1 轮：正常完成，成为旁问种子里的已完成轮次。
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '先给出第一轮结论' }] }))
      await parent.whenIdle()
      // 第 2 轮：慢工具执行期间发起旁问。
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请执行慢任务并观察' }] }))
      await parent.whenIdle()

      expect(asked).toBe(true)
      expect(btwResult?.result?.kind).toBe('success')
      expect(btwChildMessages).toBeDefined()
      const dumped = JSON.stringify(btwChildMessages)

      // 两代宿主都必须继承「已完成轮次」：这是 /btw 的基础上下文保证。
      expect(dumped).toContain('先给出第一轮结论')
      expect(dumped).toContain('第一轮已完成结论')
      // 两代宿主都必须看得到「进行中的工具调用」，区别只在通路：
      // 老代际进种子，0.3.0-alpha.1+ 由插件渲染成只读参考文本随提问注入。
      expect(dumped).toContain('slow_tool')
      // 严禁 interrupted 崩溃收尾（那是 crash recovery 语义，不是分支继承）。
      expect(dumped).not.toContain('The tool call was interrupted after it was recorded')

      if (hostOwnsSeed) {
        // 0.3.0-alpha.1+：在具备 ctx.agents.create 与 buildForkSeed 时，优先走完整上下文直建路径，
        // 进行中轮次直接进入 forked seed（不再注入 DIGEST_MARK 摘要）。
        expect(dumped).toContain('请执行慢任务并观察')
        expect(dumped).toContain('"type":"tool-call"')
        expect(dumped).toContain('inherited by this branch')
        expect(dumped).not.toContain(DIGEST_MARK)
      } else {
        // 0.2.2-rc.1 ~ 0.2.3-alpha.4：provider 自建种子，用宿主 buildForkSeed 的 forked 语义收尾，
        // 不再额外注入参考文本（否则同一轮内容会重复出现）。
        expect(dumped).toContain('请执行慢任务并观察')
        expect(dumped).toContain('"type":"tool-call"')
        expect(dumped).toContain('inherited by this branch')
        expect(dumped).not.toContain(DIGEST_MARK)
      }

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 20_000)

  /**
   * 评审 P2-1 的定向回归：父会话**首轮**仍在执行（没有任何已完成轮次）时发起 /btw。
   *
   * 这是最容易零上下文的情形：0.3.0-alpha.1 的 subagent 管理器找不到 `turn/end`
   * 就直接建空子会话，若不补参考文本，旁问会完全看不到主会话内容。
   * 老代际宿主走 provider 自返 seed，本来就能看到；两代都必须「看得到」。
   */
  it('父会话首轮仍在执行（无已完成轮次）时，旁问仍能看到该轮内容', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await ensureExecutor(ctx)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      let parentId = ''
      let asked = false
      let btwResult: any
      let btwChildMessages: readonly any[] | undefined

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === parentId) {
            // 首轮即调用工具，旁问在工具执行期间发生：此刻还没有任何 turn/end。
            if (!options.messages.some(m => m.role === 'tool')) {
              const id = ToolCallId('call-first-turn')
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_tool', arguments: '{}' } }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主任务已完成' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          btwChildMessages = options.messages
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '旁问回答' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      let parent: any
      ctx.tools.register({
        name: 'slow_tool',
        description: '一个执行时间较长的工具',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (v: unknown) => [{ type: 'text', text: String(v) }] },
        execute: async () => {
          asked = true
          btwResult = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'first-turn-01', question: '首轮现在在做什么？' })}`,
            [],
            new AbortController().signal,
          )
          return '慢工具执行完毕'
        },
      })

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      parent = await createTestAgent(ctx, SessionId('btw-first-turn-parent'), { provider: 'test', model: 'test' }, { cwd: process.cwd() })
      parentId = parent.id
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '首轮提问：请执行慢任务' }] }))
      await parent.whenIdle()

      expect(asked).toBe(true)
      expect(btwResult?.result?.kind).toBe('success')
      const dumped = JSON.stringify(btwChildMessages)
      // 核心断言：首轮尚未完成，旁问也必须看得到这一轮的内容。
      expect(dumped).toContain('首轮提问：请执行慢任务')
      expect(dumped).toContain('slow_tool')
      if (hostOwnsSeed) {
        // 0.3.x 在具备 ctx.agents.create 与 buildForkSeed 时，首轮进行中轮次也直接进入 forked seed。
        expect(dumped).toContain('inherited by this branch')
        expect(dumped).not.toContain(DIGEST_MARK)
      }

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 20_000)

  it('正在进行中的 open turn 采用 forked 语义生成种子，且 seq 严格连续', async () => {
    const mockParent = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'step/start', seq: 1, time: 1001, data: { turn: 0, step: 0 } },
          {
            type: 'assistant/message',
            seq: 2,
            time: 1002,
            data: {
              turn: 0,
              step: 0,
              message: {
                id: 'msg-call',
                role: 'assistant',
                content: [{ type: 'tool-call', id: 'call_live', name: 'read_file', arguments: '{}' }],
              },
            },
          },
          { type: 'tool/call', seq: 3, time: 1003, data: { callId: 'call_live' } },
        ],
      },
    } as unknown as Agent

    const seed = (await buildSideAskSeed(mockParent)) as any[]
    expect(seed.length).toBeGreaterThan(4)
    // 检查 seq 严格连续递增
    seed.forEach((event, idx) => {
      expect(event.seq).toBe(idx)
      expect(event.type).not.toBe('session/end-seed')
    })
    const lastEvent = seed.at(-1)
    expect(lastEvent.type).toBe('turn/end')
    expect(lastEvent.data?.reason?.kind).toBe('forked')

    const toolResultEvent = seed.find(e => e.type === 'tool/result')
    expect(toolResultEvent).toBeDefined()
    expect(toolResultEvent.data?.message?.content?.[0]?.text).toContain('The history inherited by this branch')
  })

  it('父会话空闲（无开放 turn）时，种子截取只到最后一个 turn/end', async () => {
    const mockParent = {
      session: {
        snapshotEvents: () => [
          { type: 'session/start', seq: 0, time: 1000, data: {} },
          { type: 'turn/start', seq: 1, time: 1001, data: { turn: 0 } },
          { type: 'user/message', seq: 2, time: 1002, data: { turn: 0, message: { role: 'user', content: [] } } },
          { type: 'turn/end', seq: 3, time: 1003, data: { turn: 0, reason: { kind: 'completed' } } },
        ],
      },
    } as unknown as Agent

    const seed = await buildSideAskSeed(mockParent)
    expect(seed).toHaveLength(4)
    expect((seed[3] as any).type).toBe('turn/end')
  })

  it('进行中轮次参考文本：无 open turn 时为空串，有 open turn 时渲染该轮的消息与工具调用', () => {
    const idle = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'user/message', seq: 1, time: 1001, data: { turn: 0, message: { role: 'user', content: [{ type: 'text', text: '已完成的提问' }] } } },
          { type: 'turn/end', seq: 2, time: 1002, data: { turn: 0, reason: { kind: 'completed' } } },
        ],
      },
    } as unknown as Agent
    // 已完成轮次由宿主继承，参考文本不得重复它。
    expect(buildOpenTurnDigest(idle)).toBe('')

    const running = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'user/message', seq: 1, time: 1001, data: { turn: 0, message: { role: 'user', content: [{ type: 'text', text: '已完成的提问' }] } } },
          { type: 'turn/end', seq: 2, time: 1002, data: { turn: 0, reason: { kind: 'completed' } } },
          // open turn：只这段该进参考文本
          { type: 'turn/start', seq: 3, time: 1003, data: { turn: 1 } },
          { type: 'user/message', seq: 4, time: 1004, data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: '正在进行的提问' }] } } },
          {
            type: 'assistant/message',
            seq: 5,
            time: 1005,
            data: {
              turn: 1,
              step: 0,
              message: {
                role: 'assistant',
                content: [
                  { type: 'text', text: '准备调用工具' },
                  { type: 'tool-call', id: 'call-live', name: 'read_file', arguments: '{"path":"a.ts"}' },
                ],
              },
            },
          },
          { type: 'tool/call', seq: 6, time: 1006, data: { callId: 'call-live' } },
        ],
      },
    } as unknown as Agent

    const digest = buildOpenTurnDigest(running)
    expect(digest).toContain('正在进行的提问')
    expect(digest).toContain('准备调用工具')
    expect(digest).toContain('call read_file')
    expect(digest).not.toContain('已完成的提问')
  })

  /**
   * `tool/result` 的真实载荷是 `{ turn, step, message: ToolResultMessage }`，
   * 与 `user/message`（`data` 本身就是消息）不同。这条用例锁住这条分支：
   * 否则宿主换一种载荷形态，工具结果会从参考文本里**静默消失**而测试仍绿。
   */
  it('进行中轮次的工具结果按 tool/result 真实载荷渲染', () => {
    const parent = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'user/message', seq: 1, time: 1001, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '查一下配置' }] } },
          {
            type: 'assistant/message',
            seq: 2,
            time: 1002,
            data: {
              turn: 0,
              step: 0,
              message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-cfg', name: 'read_file', arguments: '{"path":"config.json"}' }] },
            },
          },
          {
            type: 'tool/result',
            seq: 3,
            time: 1003,
            data: {
              turn: 0,
              step: 0,
              message: {
                role: 'tool',
                toolCallId: 'call-cfg',
                content: [{ type: 'text', text: 'config.json 里只有一个 key: debug' }],
              },
            },
          },
        ],
      },
    } as unknown as Agent

    const digest = buildOpenTurnDigest(parent)
    expect(digest).toContain('[user] 查一下配置')
    expect(digest).toContain('[assistant] → call read_file {"path":"config.json"}')
    expect(digest).toContain('[tool] config.json 里只有一个 key: debug')
    // 只含 tool-call 的助手行不应产生空行噪声
    expect(digest).not.toContain('[assistant] \n')
  })

  it('进行中轮次参考文本按整段上限截断，且渲染异常时安全返回空串', () => {
    const long = 'A'.repeat(500)
    const many = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          ...Array.from({ length: 20 }, (_, index) => ({
            type: 'user/message',
            seq: index + 1,
            time: 1001 + index,
            data: { turn: 0, message: { role: 'user', content: [{ type: 'text', text: long }] } },
          })),
        ],
      },
    } as unknown as Agent
    const digest = buildOpenTurnDigest(many, 1_000)
    expect(digest.length).toBeLessThanOrEqual(1_001)
    expect(digest.endsWith('…')).toBe(true)

    const broken = { session: { snapshotEvents: () => { throw new Error('corrupt session log') } } } as unknown as Agent
    expect(buildOpenTurnDigest(broken)).toBe('')
    expect(buildOpenTurnDigest(undefined)).toBe('')
  })

  it('空会话或者无 turn/end 会话返回空数组', async () => {
    const emptyParent = { session: { snapshotEvents: () => [] } } as unknown as Agent
    expect(await buildSideAskSeed(emptyParent)).toEqual([])
    expect(await buildSideAskSeed(undefined)).toEqual([])
  })

  it('当 open turn 的收尾构造触发异常时，优雅降级至最后一个已完成轮次并记录警告', async () => {
    // 构造一个包含异常事件结构的快照使得宿主收尾逻辑处理崩溃，测试其 try/catch 降级与告警路径
    const brokenParent = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'user/message', seq: 1, time: 1001, data: { turn: 0, message: { role: 'user', content: [] } } },
          { type: 'turn/end', seq: 2, time: 1002, data: { turn: 0, reason: { kind: 'completed' } } },
          // open turn
          { type: 'turn/start', seq: 3, time: 1003, data: { turn: 1 } },
          { type: 'assistant/message', seq: 4, time: 1004, data: null },
        ],
      },
    } as unknown as Agent

    let loggedError: unknown = null
    const seed = (await buildSideAskSeed(brokenParent, err => {
      loggedError = err
    })) as any[]
    // 降级截取到上一个 turn/end
    expect(seed).toHaveLength(3)
    expect(seed[2].type).toBe('turn/end')
    expect(loggedError).toBeDefined()
  })
})
