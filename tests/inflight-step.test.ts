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
import { buildSideAskSeed, CONTEXT_INCLUSIVE_FORK_PROVIDER } from '../src/server/inflight-seed'
import { RUN_COMMAND } from '../src/shared'
import { setupHostSession, setupHostTools } from './host-tools-fixture'

class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

const ensureExecutor = (ctx: any) => setupHostTools(ctx)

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

      parent = await ctx.agentLoop.create(SessionId('btw-inflight-parent'), { provider: 'test', model: 'test' }, { cwd: process.cwd() })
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
      // 严禁 interrupted 崩溃收尾（那是 crash recovery 语义，不是分支继承）。
      expect(dumped).not.toContain('The tool call was interrupted after it was recorded')

      if (hostOwnsSeed) {
        // 0.3.0-alpha.1+：管理器只 fork 到最后一个 turn/end，进行中的轮次不进种子。
        // 这里锁住既定降级，避免有人误以为新宿主也能看到 open turn。
        expect(dumped).not.toContain('slow_tool')
      } else {
        // 0.2.2-rc.1 ~ 0.2.3-alpha.4：provider 自建种子，进行中的工具调用必须进入上下文，
        // 并用宿主 buildForkSeed 的 forked 语义收尾。
        expect(dumped).toContain('请执行慢任务并观察')
        expect(dumped).toContain('slow_tool')
        expect(dumped).toContain('"type":"tool-call"')
        expect(dumped).toContain('inherited by this branch')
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
