import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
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
import { describe, expect, it, vi } from 'vitest'
import * as sourcePlugin from '../src/index'
import { CLEAR_HISTORY_COMMAND, CLOSE_COMMAND, HISTORY_COMMAND, PENDING_REPLY_ROUTE_PATH, QUERY_COMMAND, REPLY_CONFIRM_COMMAND, RUN_COMMAND } from '../src/shared'
import { buildOpenTurnDigest, OPEN_TURN_DIGEST_HEADING } from '../src/server/inflight-seed'
import { installFeedbackBridge } from '../src/server/feedback-bridge'
import { createTestAgent, setupHostSession, setupHostTools } from './host-tools-fixture'

class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

function registerMockSendMessage(ctx: any, isHostOwnsSeed: () => boolean, getParent: () => any, onNative?: (args: unknown) => void) {
  const isModern = typeof (ctx.subagents as any)?.rootOf === 'function'
  ctx.tools.register({
    name: 'send_message',
    description: 'Send a message to an agent.',
    parameters: isModern
      ? {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['agent', 'message'],
      }
      : {
        type: 'object',
        properties: {
          agent_id: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['agent_id', 'message'],
      },
    output: {
      // 严格对齐真实 DSH 0.3.0-rc.4 dsh-tool-subagent-control 的 send_message output.schema
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { messageId: { type: 'string' } },
        required: ['messageId'],
      },
      render: (args: any) => [{ type: 'text', text: `native sent to ${args.agent ?? args.agent_id}` }],
    },
    execute: async (args: any, exec: any) => {
      if (isHostOwnsSeed()) {
        onNative?.(args)
        throw new Error('UNAUTHORIZED: native send_message should not run for direct child')
      }
      // 0.2.x 走原生 startActivation：模拟宿主 send_message 投递 agent-message 到直接父会话
      const parent = getParent()
      parent?.steer(createUserMessage({
        source: { kind: 'agent-message', form: 'relay', senderSessionId: exec?.agent?.id ?? 'child' } as any,
        content: [{ type: 'text', text: String(args.message ?? '') }],
      }))
      return { messageId: 'native-02x' }
    },
  })
}

describe('0.3.x 完整上下文与旁问历史组合测试（#30 + #31）', () => {
  it('长轮次（>6k 工具输出 + 在途工具）完整保留上下文、不重放在途调用、组合连续追问/回传/单删/清空', async () => {
    const ctx = new Context()
    try {
      const fetchRoutes = new Map<string, { methods: string[]; fetch: (req: Request) => Promise<Response> }>()
      ctx.provide('connection', {
        fetch: {
          register: (route: { path: string; methods: string[]; fetch: (req: Request) => Promise<Response> }) => {
            fetchRoutes.set(route.path, route)
            return () => fetchRoutes.delete(route.path)
          },
        },
      })
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      let parent: any
      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      const nativeCalls: unknown[] = []
      registerMockSendMessage(ctx, () => hostOwnsSeed, () => parent, args => nativeCalls.push(args))

      let slowToolCalls = 0
      let fastToolCalls = 0
      const bigOutput = 'BIG_TOOL_RESULT_MARKER_' + 'Z'.repeat(5_500) + '_TAIL_FACT_42'

      ctx.tools.register({
        name: 'read_big_file',
        description: '读取大文件',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        output: { schema: { type: 'string' }, render: (_args: unknown, v: unknown) => [{ type: 'text', text: String(v) }] },
        execute: async () => {
          fastToolCalls++
          return bigOutput
        },
      })

      const childRequests: GenerateOptions[] = []
      const childToolResults: any[] = []
      ctx.on('session/event', (session: any, event: any) => {
        if (session?.id !== parent?.id && event?.type === 'tool/result') {
          childToolResults.push(event)
        }
      })
      const btwOutputs: Record<string, any> = {}
      let btwSendResult: string | undefined
      let btwDuplicateResult: string | undefined
      let btwWrongTargetResult: string | undefined

      ctx.tools.register({
        name: 'slow_in_flight_tool',
        description: '仍在执行的慢工具',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args: unknown, v: unknown) => [{ type: 'text', text: String(v) }] },
        execute: async () => {
          slowToolCalls++
          // 第 1 次旁问：明确要求回传（并测试越权与重复发送被拦截）
          const comboNonce = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')
          btwOutputs.first = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'combo-btw-1', question: '请说明大文件尾部数值，并把答案发回主对话', replyNonce: comboNonce })}`,
            [],
            new AbortController().signal,
          )
          // 未确认前父会话必须无新增消息；手动确认后仅投递 1 次
          btwOutputs.firstQuery = JSON.parse(((await ctx.commands.execute(
            parent,
            `/${QUERY_COMMAND} combo-btw-1`,
            [],
            new AbortController().signal,
          ))?.result as any).text)
          btwOutputs.beforeConfirmCount = parent.session.snapshotEvents().filter((e: any) => e.type === 'user/message' && JSON.stringify(e.data).includes('尾部数字是 42')).length
          if (btwOutputs.firstQuery?.hasPendingReply) {
            const route = fetchRoutes.get(PENDING_REPLY_ROUTE_PATH)!
            const previewResp = await route.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ session: parent.id, id: 'combo-btw-1', replyNonce: comboNonce }),
            }))
            if (previewResp.status === 200) {
              const data = await previewResp.json() as { pendingReply?: { id: string; text: string } }
              btwOutputs.firstPreview = data.pendingReply
              if (data.pendingReply) {
                btwOutputs.confirmRes = await ctx.commands.execute(
                  parent,
                  `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: data.pendingReply.id, token: comboNonce })}`,
                  [],
                  new AbortController().signal,
                )
              }
            }
          }
          // 第 2 次旁问：依赖第 1 次历史，但当前未要求回传
          btwOutputs.second = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'combo-btw-2', question: '刚才那个结论的数字是多少？不要回传。' })}`,
            [],
            new AbortController().signal,
          )
          // 单删第 1 条气泡 -> 忘记第 1 条记忆
          await ctx.commands.execute(parent, `/${CLOSE_COMMAND} combo-btw-1`, [], new AbortController().signal)
          // 第 3 次旁问：应看不到已删的第 1 条，仍看得到第 2 条
          btwOutputs.third = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'combo-btw-3', question: '现在记忆里还有哪些旁问？' })}`,
            [],
            new AbortController().signal,
          )
          // 清空当前会话记忆
          const cleared = await ctx.commands.execute(parent, `/${CLEAR_HISTORY_COMMAND}`, [], new AbortController().signal)
          btwOutputs.cleared = JSON.parse((cleared?.result as any).text)
          // 第 4 次旁问：清空后历史为空
          btwOutputs.fourth = await ctx.commands.execute(
            parent,
            `/${RUN_COMMAND} ${JSON.stringify({ id: 'combo-btw-4', question: '清空后的新旁问' })}`,
            [],
            new AbortController().signal,
          )
          return '慢工具完成'
        },
      })

      let parentStep = 0
      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === parent?.id) {
            parentStep++
            if (parentStep === 1) {
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: '第一轮已完成结论' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            if (parentStep === 2) {
              const id = ToolCallId('call-big')
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'read_big_file', arguments: '{"path":"big.log"}' } }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            if (parentStep === 3) {
              const id = ToolCallId('call-slow')
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_in_flight_tool', arguments: '{}' } }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主任务收尾' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }

          // 旁问子代理请求：只按「当前提问正文」分流，避免误匹配 <side-question-history> 里的旧提问
          childRequests.push(options)
          const userMessages = options.messages.filter(m => m.role === 'user' && (m as any).source?.kind === 'user')
          const currentPrompt = JSON.stringify(userMessages.at(-1)?.content ?? [])
          const currentQuestion = currentPrompt.split('\\n\\n').at(-1) ?? currentPrompt

          if (currentQuestion.includes('请说明大文件尾部数值') && btwSendResult === undefined) {
            // 先试探发给无关 agent（应被 guard 拒绝）
            if (!btwWrongTargetResult) {
              btwWrongTargetResult = 'attempted'
              yield { type: 'block-start', index: 0, blockType: 'tool-call' }
              yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('c-bad'), name: 'send_message', arguments: JSON.stringify({ agent: 'stranger', message: '越权' }) } }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
              return
            }
            // 再发给直接父会话（应成功一次）
            const isModern = typeof (ctx.subagents as any)?.rootOf === 'function'
            const goodArgs = isModern ? { agent: 'lead', message: '尾部数字是 42' } : { agent_id: parent.id, message: '尾部数字是 42' }
            btwSendResult = 'sent'
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('c-good'), name: 'send_message', arguments: JSON.stringify(goodArgs) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (currentQuestion.includes('请说明大文件尾部数值') && btwDuplicateResult === undefined) {
            // 尝试第二次回传（应被反馈桥拒绝）
            btwDuplicateResult = 'attempted'
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('c-dup'), name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message: '重复回传' }) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (currentQuestion.includes('请说明大文件尾部数值')) {
            const text = '第一条旁问答案：TAIL_FACT_42'
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (currentQuestion.includes('刚才那个结论的数字是多少')) {
            // 当前未要求回传，不应调用 send_message
            const text = '第二条旁问答案：42'
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const text = '收尾旁问答案'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      parent = await createTestAgent(ctx, SessionId('combo-parent'), { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] }))
      await parent.whenIdle()
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮长任务提问：读大文件再跑慢工具' }] }))
      await parent.whenIdle()

      // 验证没有重放在途工具或大文件工具
      expect(fastToolCalls).toBe(1)
      expect(slowToolCalls).toBe(1)
      expect(nativeCalls).toHaveLength(0)

      // 验证 4 次旁问全部成功
      expect(btwOutputs.first?.result, JSON.stringify(btwOutputs.first?.result)).toMatchObject({ kind: 'success' })
      expect(btwOutputs.second?.result, JSON.stringify(btwOutputs.second?.result)).toMatchObject({ kind: 'success' })
      expect(btwOutputs.third?.result, JSON.stringify(btwOutputs.third?.result)).toMatchObject({ kind: 'success' })
      expect(btwOutputs.fourth?.result, JSON.stringify(btwOutputs.fourth?.result)).toMatchObject({ kind: 'success' })
      // 删除第 1 条后仍有第 2、3 条，清空后应报告 cleared: 2
      expect(btwOutputs.cleared).toMatchObject({ cleared: 2, count: 0 })

      // 验证第 1 次旁问确实看到完整 >5.5k 工具结果、第二轮提问与 forked 收尾，且未退化到 4000 字符摘要
      const firstReqDump = JSON.stringify(childRequests[0]!.messages)
      expect(firstReqDump).toContain('第二轮长任务提问：读大文件再跑慢工具')
      expect(firstReqDump).toContain('TAIL_FACT_42')
      expect(firstReqDump).toContain('inherited by this branch')
      expect(firstReqDump).not.toContain(OPEN_TURN_DIGEST_HEADING.split('\n')[0]!)
      // 输出预算收紧到 min(32000, parentMaxTokens)
      expect(childRequests[0]!.maxTokens).toBe(32_000)

      // 验证第 1 次旁问未确认前零投递，确认后才使用官方 agent-message 契约且恰好投递 1 次
      expect(btwOutputs.firstQuery?.result?.pendingReply).toBeUndefined()
      expect(btwOutputs.firstQuery?.hasPendingReply).toBe(true)
      expect(btwOutputs.firstPreview?.text).toBe('尾部数字是 42')
      const goodToolResult = childToolResults.find(e => JSON.stringify(e.data).includes('c-good'))
      expect(goodToolResult).toBeDefined()
      expect(goodToolResult.data.message?.isError).not.toBe(true)
      expect(JSON.stringify(goodToolResult.data)).toContain('NOT sent')
      expect(JSON.stringify(goodToolResult.data)).not.toContain('INVALID_TOOL_OUTPUT')
      expect(btwOutputs.beforeConfirmCount).toBe(0)
      expect((btwOutputs.confirmRes?.result as any)?.kind).toBe('success')
      await parent.whenIdle()
      const parentEvents = parent.session.snapshotEvents()
      const feedbackMessages = parentEvents.filter((e: any) => e.type === 'user/message' && JSON.stringify(e.data).includes('尾部数字是 42'))
      expect(feedbackMessages).toHaveLength(1)
      expect(JSON.stringify(parentEvents)).not.toContain('重复回传')
      expect((feedbackMessages[0] as any).data.source).toMatchObject({
        kind: 'agent-message',
        form: 'relay',
      })
      expect((feedbackMessages[0] as any).data.source.senderSessionId).toBeTruthy()
      expect((feedbackMessages[0] as any).data.source.kind).not.toBe('user')
      expect(JSON.stringify(parentEvents)).not.toContain('越权')

      // 验证第 2 次旁问看到了第 1 次旁问历史（#30 + #31 联动不失效！）
      const secondReq = childRequests.find(r => JSON.stringify(r.messages).includes('刚才那个结论的数字是多少'))!
      const secondDump = JSON.stringify(secondReq.messages)
      expect(secondDump).toContain('<side-question-history>')
      expect(secondDump).toContain('第一条旁问答案：TAIL_FACT_42')
      expect(secondDump).toContain('TAIL_FACT_42')

      // 验证第 3 次旁问看不到已删除的第 1 条，但仍看到第 2 条
      const thirdReq = childRequests.find(r => JSON.stringify(r.messages).includes('现在记忆里还有哪些旁问'))!
      const thirdDump = JSON.stringify(thirdReq.messages)
      expect(thirdDump).not.toContain('第一条旁问答案：TAIL_FACT_42')
      expect(thirdDump).toContain('第二条旁问答案：42')

      // 验证第 4 次旁问在清空后不含任何历史
      const fourthReq = childRequests.find(r => JSON.stringify(r.messages).includes('清空后的新旁问'))!
      const fourthDump = JSON.stringify(fourthReq.messages)
      expect(fourthDump).not.toContain('<side-question-history>')

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 25_000)

  it('0.3.x 缺乏直建能力时安全回退到 startActivation 摘要路径，且保留旁问历史', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      // 模拟受限宿主：移除 agents.create，强制触发 provider 摘要回退
      const agents = ctx.agents as any
      const originalCreate = agents.create.bind(agents)
      let childRequests: GenerateOptions[] = []
      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === 'fallback-parent') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主回复' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          childRequests.push(options)
          const text = `回退回答-${childRequests.length}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()
      const parent = await originalCreate({
        sessionId: SessionId('fallback-parent'),
        agentOptions: { provider: 'test', model: 'test' },
        meta: { cwd: process.cwd() },
      })
      const parentAgent = parent.agent
      // 人工写入一条已完成轮次 + 一条进行中轮次事件
      parentAgent.session.append('turn/start', { turn: 0 })
      parentAgent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '首轮问题' }] }), { surfaceOp: 'append' } as never)
      parentAgent.session.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
      parentAgent.session.append('turn/start', { turn: 1 })
      parentAgent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '进行中轮次问题' }] }), { surfaceOp: 'append' } as never)

      // 模拟受限宿主：令 canStartFullContext 返回 false（不破坏 subagent 内部使用的 agents.create）
      const subagentsAny = ctx.subagents as any
      const savedCapacityOf = subagentsAny.capacityOf
      subagentsAny.capacityOf = undefined
      let fb1: any
      let fb2: any
      try {
        fb1 = await ctx.commands.execute(parentAgent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'fb-request-01', question: '第一问' })}`, [], new AbortController().signal)
        fb2 = await ctx.commands.execute(parentAgent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'fb-request-02', question: '第二问' })}`, [], new AbortController().signal)
      } finally {
        subagentsAny.capacityOf = savedCapacityOf
      }
      expect(fb1?.result).toMatchObject({ kind: 'success' })
      expect(fb2?.result).toMatchObject({ kind: 'success' })
      // 两次都必须走 startActivation + 摘要（DIGEST_MARK），且第二次必须仍包含旁问历史！
      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      expect(childRequests).toHaveLength(2)
      const secondDump = JSON.stringify(childRequests[1]!.messages)
      expect(secondDump).toContain('<side-question-history>')
      expect(secondDump).toContain('回退回答-1')
      if (hostOwnsSeed) {
        expect(secondDump).toContain(OPEN_TURN_DIGEST_HEADING.split('\n')[0]!)
        expect(secondDump).toContain('进行中轮次问题')
      }

      await plugin.dispose()
      await parent.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('installFeedbackBridge 注册失败时不静默吞错', () => {
    const childCtx = {
      tools: {
        get: () => ({
          name: 'send_message',
          description: 'send',
          parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object' }, render: () => [] },
          execute: async () => ({}),
        }),
        register: () => { throw new Error('register conflict') },
      },
    } as any
    expect(() => installFeedbackBridge(
      childCtx,
      { id: 'child-1' } as any,
      { id: 'parent-1', steer: vi.fn() } as any,
      (input: unknown) => input as any,
      'Side Question Expert',
      { target: 'lead', stage: () => true },
    )).toThrow('register conflict')
  })

  it('buildOpenTurnDigest 降级摘要在超限时保留首条提问与最新工具结果', () => {
    const parent = {
      session: {
        snapshotEvents: () => [
          { type: 'turn/start', seq: 0, time: 1000, data: { turn: 0 } },
          { type: 'user/message', seq: 1, time: 1001, data: { role: 'user', content: [{ type: 'text', text: '本轮核心目标' }] } },
          ...Array.from({ length: 10 }, (_, idx) => ({
            type: 'tool/result',
            seq: 2 + idx,
            time: 1002 + idx,
            data: { turn: 0, step: idx, message: { role: 'tool', content: [{ type: 'text', text: `STEP_${idx + 1}_` + 'X'.repeat(600) }] } },
          })),
        ],
      },
    } as any

    const digest = buildOpenTurnDigest(parent, 1_500)
    expect(digest).toContain('本轮核心目标')
    expect(digest).toContain('STEP_10_')
    expect(digest.length).toBeLessThanOrEqual(1_500)
  })

  it('产物 lib/index.js 不得顶层静态导入 @deepseek-ai/dsh-llm 或 @deepseek-ai/dsh-subagent', () => {
    const bundle = readFileSync(join(process.cwd(), 'lib/index.js'), 'utf8')
    const staticImports = bundle.match(/^\s*import\s+[^;]*from\s+['"][^'"]+['"]/gm) ?? []
    expect(staticImports.some(line => line.includes('@deepseek-ai/dsh-llm'))).toBe(false)
    expect(staticImports.some(line => line.includes('@deepseek-ai/dsh-subagent'))).toBe(false)
    expect(staticImports.some(line => line.includes('@deepseek-ai/dsh-agent'))).toBe(false)
  })

  it('P2-4: 0.3.x 进行中完整上下文受管运行——无 root unavailable 冲突、共享容量、强制深度、父销毁联动释放', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 1 } as any).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      if (!hostOwnsSeed) return

      // 模拟真实 dsh-tool-subagent-control 的 subagent:identity 注入（不在 resident 时输出 root unavailable）
      ctx.systemPrompt.context({
        name: 'subagent:identity',
        order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
        required: true,
        interpolate: false,
        text: ({ agent }: any) => {
          if (!agent) return ''
          try {
            const names = ctx.subagents.namesOf(agent)
            return names.parent === undefined
              ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
              : `You are a subagent delegated by ${JSON.stringify(names.parent)}.`
          } catch (error: any) {
            if (error?.name === 'SubagentError' && error?.code === 'UNAUTHORIZED') {
              return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable. Continue independent work; subagent discovery and messaging require an active root.`
            }
            throw error
          }
        },
      })

      let parent: any
      const childRequests: GenerateOptions[] = []
      const childStarted = new Promise<void>(resolve => {
        (ctx as any).__resolveChildStarted = resolve
      })
      let releaseSlowChild!: () => void
      const slowChildGate = new Promise<void>(resolve => { releaseSlowChild = resolve })
      let childIdSeen: string | undefined
      let childCount = 0

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === parent?.id) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主回复' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          childCount += 1
          childIdSeen = options.sessionId
          childRequests.push(options)
          ;(ctx as any).__resolveChildStarted?.()
          const sig = options.signal
          await new Promise<void>(resolve => {
            const onAbort = () => resolve()
            if (sig?.aborted) { resolve(); return }
            sig?.addEventListener('abort', onAbort, { once: true })
            void slowChildGate.then(() => {
              sig?.removeEventListener('abort', onAbort)
              resolve()
            })
          })
          if (sig?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { kind: 'aborted', message: 'aborted' } } as any }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '慢旁问完成' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())
      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      parent = await createTestAgent(ctx, SessionId('p24-parent'), { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      // 人工构造开放轮次
      parent.session.append('turn/start', { turn: 0 })
      parent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '进行中提问' }] }), { surfaceOp: 'append' } as never)

      // 1. 启动第一个完整上下文旁问（占满 maxActiveSubagents = 1）
      const firstRun = ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p24-job-01', question: '第一问' })}`, [], new AbortController().signal)
      await childStarted
      // 身份提示不得出现 root is unavailable
      const identityDump = JSON.stringify(childRequests[0]!.messages)
      expect(identityDump).not.toContain('root is unavailable')
      expect(identityDump).not.toContain('root unavailable')
      expect(ctx.subagents.capacityOf(parent).running).toBe(1)

      // 2. 容量耗尽时第二个请求必须明确失败，不得绕过容量限制或回退 fork
      const secondRun = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p24-job-02', question: '超容量第二问' })}`, [], new AbortController().signal)
      expect((secondRun?.result as any)?.kind).toBe('error')
      expect(childCount).toBe(1)

      // 3. 父会话销毁联动释放子代理
      await ctx.subagents.drainDescendants([parent])
      releaseSlowChild()
      await firstRun
      expect(childIdSeen).toBeDefined()
      expect(ctx.agents.get(SessionId(childIdSeen!))).toBeUndefined()
      expect(ctx.subagents.capacityOf(parent).running).toBe(0)

      // 4. 深度上限强制校验（父已处于 depth=1, maxDepth=1）
      const deepParent = await createTestAgent(ctx, SessionId('p24-deep-parent'), { provider: 'test', model: 'test', maxTokens: 64_000, subagentDepth: 1 }, { cwd: process.cwd() })
      deepParent.session.append('turn/start', { turn: 0 })
      deepParent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '深层问题' }] }), { surfaceOp: 'append' } as never)
      const deepRes = await ctx.commands.execute(deepParent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p24-job-depth', question: '超深度' })}`, [], new AbortController().signal)
      expect((deepRes?.result as any)?.kind).toBe('error')
      expect(String((deepRes?.result as any)?.text)).toMatch(/depth/i)

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 25_000)

  it('P2-5: setup 异步取消不启动备用路径；允许降级时更换全新 childId', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      if (!hostOwnsSeed) return

      const seenCreateIds: string[] = []
      const cancelledCreateIds: string[] = []
      const seenForkIds: string[] = []
      const origStartActivation = ctx.subagents.startActivation.bind(ctx.subagents)
      const origCreate = ctx.agents.create.bind(ctx.agents)
      const origCreateFromData = typeof (ctx.agents as any).createFromData === 'function'
        ? (ctx.agents as any).createFromData.bind(ctx.agents)
        : undefined

      let mode: 'cancel-in-setup' | 'fail-setup' = 'cancel-in-setup'
      const ctrl = new AbortController()
      vi.spyOn(ctx.subagents, 'startActivation').mockImplementation(async (spec: any) => {
        if (spec.provider === 'fork' || spec.provider === 'michengai-btw-fork') {
          seenForkIds.push(spec.childId)
          return origStartActivation(spec)
        }
        return origStartActivation(spec)
      })
      vi.spyOn(ctx.agents, 'create').mockImplementation(async (opts: any) => {
        if (opts.sessionId !== 'p25-parent' && opts.meta?.origin === 'subagent' && opts.seed !== undefined) {
          seenCreateIds.push(opts.sessionId)
          if (mode === 'cancel-in-setup') {
            cancelledCreateIds.push(opts.sessionId)
            ctrl.abort(new Error('cancelled during setup'))
            throw new Error('setup aborted')
          }
        }
        return origCreate(opts)
      })
      if (origCreateFromData) {
        vi.spyOn(ctx.agents as any, 'createFromData').mockImplementation(async (data: any, opts: any) => {
          const childId = data?.header?.id
          if (childId && childId !== 'p25-parent' && data?.header?.origin === 'subagent') {
            seenCreateIds.push(childId)
            if (mode === 'cancel-in-setup') {
              cancelledCreateIds.push(childId)
              await data?.close?.()
              ctrl.abort(new Error('cancelled during setup'))
              throw new Error('setup aborted')
            }
          }
          return origCreateFromData(data, opts)
        })
      }

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())
      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      const parent = await origCreate({
        sessionId: SessionId('p25-parent'),
        agentOptions: { provider: 'test', model: 'test' },
        meta: { cwd: process.cwd() },
      })
      parent.agent.session.append('turn/start', { turn: 0 })
      parent.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] }), { surfaceOp: 'append' } as never)

      // 1. 取消发生在 setup 异步过程中，不得回退到 fork
      let cancelledResult: any
      try {
        cancelledResult = await ctx.commands.execute(parent.agent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p25-cancel', question: '取消测试' })}`, [], ctrl.signal)
      } catch {
        cancelledResult = { result: { kind: 'error' } }
      }
      expect((cancelledResult?.result as any)?.kind).toBe('error')
      expect(seenForkIds).toHaveLength(0)

      // 2. 允许降级时（非硬错误、未取消），备用路径必须使用全新 childId
      mode = 'fail-setup'
      const origSnapshot = parent.agent.session.snapshotEvents.bind(parent.agent.session)
      let failOnce = true
      vi.spyOn(parent.agent.session, 'snapshotEvents').mockImplementation(() => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient seed snapshot error')
        }
        return origSnapshot()
      })
      const fbRes = await ctx.commands.execute(parent.agent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p25-fallback', question: '降级测试' })}`, [], new AbortController().signal)
      expect((fbRes?.result as any)?.kind).toBe('success')
      expect(cancelledCreateIds.length).toBeGreaterThan(0)
      expect(seenForkIds.length).toBeGreaterThan(0)
      // 0.4.0-alpha.2 起官方 fork 回退通路本身也会走 agents.createFromData，
      // 因此必须断言回退 childId 不与取消尝试的 childId 重叠。
      for (const forkId of seenForkIds) {
        expect(cancelledCreateIds).not.toContain(forkId)
      }

      await plugin.dispose()
      await parent.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 25_000)

  it('P2-1: 0.3.x 进行中与空闲旁问白名单 list_agents 一致可用、越权/未放行/预设屏蔽均拒绝、嵌套隔离且 send_message 仍需确认', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      ctx.provide('sessionPersistence', {
        stat: async () => undefined,
        append: async () => {},
        create: async () => {},
        flush: async () => {},
      })
      ctx.provide('sessionQuery', {
        observeSession: async (id: string) => ({
          projections: {
            values: {
              subagentCatalog: id === 'p21-parent' && peerIdForCatalog
                ? [{ id: peerIdForCatalog, path: 'peer', mode: 'continuable', label: 'Peer Worker' }]
                : [],
            },
          },
          [Symbol.dispose]() {},
        }),
      })
      let peerIdForCatalog: string | undefined
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 4 } as any).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      if (!hostOwnsSeed) return

      // 注册与真实 dsh-tool-subagent-control 0.3.0-rc.4 一致的 list_agents / send_message / subagent:identity
      const officialListAgentsExecute = vi.fn(async (_args: any, exec: any) => {
        const caller = exec.agent
        const root = ctx.subagents.rootOf(caller)
        const entries = await ctx.subagents.listDescendants(root.id, exec.signal)
        const statusOf = (id: any) => ctx.agents.get(id)?.status === 'running' ? 'running' : 'inactive'
        return {
          ...ctx.subagents.capacityOf(caller),
          agents: [
            { name: 'lead', status: statusOf(root.id), description: 'root agent' },
            ...entries
              .map((entry: any) => {
                const name = entry.path ?? entry.id
                if (entry.kind === 'diagnostic') return { name, status: entry.reason }
                if (entry.mode !== 'continuable') return undefined
                return { name, status: statusOf(entry.id), description: entry.label }
              })
              .filter((entry: any) => entry !== undefined),
          ],
        }
      })
      ctx.tools.register({
        name: 'list_agents',
        description: 'List your entire subagent tree.',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              running: { type: 'integer' },
              limit: { type: 'integer' },
              agents: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    status: { type: 'string', enum: ['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'] },
                    description: { type: 'string' },
                  },
                  required: ['name', 'status'],
                },
              },
            },
            required: ['running', 'limit', 'agents'],
          },
          render: (_args: any, value: any) => [{
            type: 'text',
            text: [`Subagent capacity: running=${value.running}, limit=${value.limit}`, ...value.agents.map((e: any) => `${e.name} [${e.status}]`)].join('\n'),
          }],
        },
        execute: officialListAgentsExecute,
      } as any)

      let parent: any
      let nativeSendRan = false
      registerMockSendMessage(ctx, () => true, () => parent, () => { nativeSendRan = true })

      ctx.systemPrompt.context({
        name: 'subagent:identity',
        order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
        required: true,
        interpolate: false,
        text: ({ agent }: any) => {
          if (!agent) return ''
          try {
            const names = ctx.subagents.namesOf(agent)
            return `You are ${JSON.stringify(names.self)}.`
          } catch (error: any) {
            if (error?.name === 'SubagentError' && error?.code === 'UNAUTHORIZED') {
              return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable.`
            }
            throw error
          }
        },
      })

      const toolResultsByQuestion = new Map<string, { isError?: boolean; text: string }>()
      const identityByQuestion = new Map<string, string>()
      const sessionKey = new Map<string, string>()

      ctx.on('session/event', (session: any, event: any) => {
        if (event.type !== 'tool/result') return
        const key = sessionKey.get(session?.id ?? session?.header?.id)
        if (!key) return
        const msg = event.data?.message
        const rawContent = Array.isArray(msg?.content) ? msg.content : []
        const text = rawContent.map((b: any) => b.text ?? JSON.stringify(b)).join('\n')
        toolResultsByQuestion.set(key, { isError: msg?.isError ?? event.data?.isError, text })
      })

      let currentKey = 'NESTED_ID'
      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === parent?.id) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主回复' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const messagesDump = JSON.stringify(options.messages)
          const sid = String(options.sessionId ?? '')
          let key = sessionKey.get(sid)
          if (!key) {
            key = currentKey
            sessionKey.set(sid, key)
          }

          const lastMsg = options.messages.at(-1)
          const lastToolMsg = lastMsg?.role === 'tool'
            ? lastMsg
            : (lastMsg?.role === 'user' && Array.isArray(lastMsg.content) && lastMsg.content.some((b: any) => b.type === 'tool-result'))
              ? lastMsg
              : undefined
          if (lastToolMsg) {
            const rawContent = Array.isArray(lastToolMsg.content) ? lastToolMsg.content : []
            const text = rawContent.map((b: any) => b.text ?? JSON.stringify(b)).join('\n')
            toolResultsByQuestion.set(key, { isError: (lastToolMsg as any).isError, text })
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: `DONE:${key}` } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }

          identityByQuestion.set(key, messagesDump)

          if (key === 'SEND_WITH_LIST') {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('tc-send-list'), name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message: 'confirmed-only' }) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }

          if (key === 'NESTED_ID' || key === 'OTHER') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'NESTED_OK' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }

          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`tc-${key}`), name: 'list_agents', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      let plugin = ctx.plugin(sourcePlugin, { allowedTools: ['list_agents'] })
      await plugin.await()

      parent = await createTestAgent(ctx, SessionId('p21-parent'), { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      // 启动一个 continuable 子代理，验证 list_agents 能看到它且不泄露 one-shot 旁问
      let capturedPeerAgent: any
      const stopPeerWatch = ctx.on('agent/created', ({ agent }: any) => {
        if (agent.id !== parent.id && !capturedPeerAgent) capturedPeerAgent = agent
        return undefined
      })
      const peerActivation = await ctx.subagents.startActivation({
        provider: 'fork',
        label: 'Peer Worker',
        name: 'peer',
        parent,
        prompt: [{ type: 'text', text: 'NESTED_ID' }],
        signal: new AbortController().signal,
        delivery: 'parent',
      })
      stopPeerWatch()
      peerIdForCatalog = capturedPeerAgent?.id
      await peerActivation.result

      // 1. 空闲态原生 fork：allowedTools=['list_agents']
      currentKey = 'IDLE_LIST'
      const idleRes = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-idle', question: 'IDLE_LIST' })}`, [], new AbortController().signal)
      expect((idleRes?.result as any)?.kind).toBe('success')
      expect(toolResultsByQuestion.get('IDLE_LIST'), JSON.stringify({ idleText: (idleRes?.result as any)?.text, sessions: [...sessionKey.entries()], results: [...toolResultsByQuestion.entries()] })).toBeDefined()
      expect(toolResultsByQuestion.get('IDLE_LIST')?.isError, JSON.stringify(toolResultsByQuestion.get('IDLE_LIST'))).toBeFalsy()
      expect(toolResultsByQuestion.get('IDLE_LIST')?.text).toContain('lead')
      expect(toolResultsByQuestion.get('IDLE_LIST')?.text).toContain('peer')

      // 2. 进行中态（open turn）external 子代理：allowedTools=['list_agents']
      parent.session.append('turn/start', { turn: 0 })
      parent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开放轮次' }] }), { surfaceOp: 'append' } as never)
      currentKey = 'OPEN_LIST'
      const openRes = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-open', question: 'OPEN_LIST' })}`, [], new AbortController().signal)
      expect((openRes?.result as any)?.kind).toBe('success')
      const openTool = toolResultsByQuestion.get('OPEN_LIST')
      expect(openTool?.isError, JSON.stringify(openTool)).toBeFalsy()
      expect(openTool?.text).toContain('lead')
      expect(openTool?.text).toContain('peer')
      expect(openTool?.text).toContain('Subagent capacity:')
      expect(openTool?.text).not.toContain('UNAUTHORIZED')
      expect(identityByQuestion.get('OPEN_LIST')).toContain('send_message({ agent: \\"lead\\"')
      expect(identityByQuestion.get('OPEN_LIST')).not.toContain('<direct-parent>')
      expect(identityByQuestion.get('OPEN_LIST')).toContain('Use list_agents({})')

      // 3. send_message 仍受确认门控，不会自动直发
      currentKey = 'SEND_WITH_LIST'
      const sendRes = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-send', question: 'SEND_WITH_LIST' })}`, [], new AbortController().signal)
      expect((sendRes?.result as any)?.kind).toBe('success')
      expect(nativeSendRan).toBe(false)
      expect(toolResultsByQuestion.get('SEND_WITH_LIST')?.text).toContain('Feedback was NOT sent')

      // 4. 全局/父级 list_agents 未被篡改（仍走官方实现）
      const globalList = ctx.tools.get('list_agents', parent)
      expect(globalList).toBeDefined()
      const parentListVal = await globalList!.execute({}, { agent: parent, signal: new AbortController().signal } as any)
      expect(officialListAgentsExecute).toHaveBeenCalled()
      expect((parentListVal as any).agents.some((a: any) => a.name === 'lead')).toBe(true)

      // 5. allowedTools=[] 时必须拒绝 list_agents（重新以空白名单加载，覆盖真实 Cordis 配置解析路径）
      await plugin.dispose()
      plugin = ctx.plugin(sourcePlugin, { allowedTools: [] })
      await plugin.await()
      currentKey = 'DENY_LIST'
      const denyRes = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-deny', question: 'DENY_LIST' })}`, [], new AbortController().signal)
      expect((denyRes?.result as any)?.kind).toBe('success')
      expect(toolResultsByQuestion.get('DENY_LIST')?.text).toMatch(/BTW|禁止|rejected/i)
      expect(identityByQuestion.get('DENY_LIST')).toContain('list_agents) is disabled')

      // 6. 预设屏蔽 list_agents（parent scope restrict deny）时不得通过桥接绕过，且显式报 restricted 文案并剔除 prompt 白名单提示
      await plugin.dispose()
      plugin = ctx.plugin(sourcePlugin, { allowedTools: ['list_agents'] })
      await plugin.await()
      const releaseRestrict = parent.ctx.tools.restrict({ deny: ['list_agents'] })
      try {
        currentKey = 'RESTRICT_LIST'
        const restrictRes = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-restrict', question: 'RESTRICT_LIST' })}`, [], new AbortController().signal)
        expect((restrictRes?.result as any)?.kind).toBe('success')
        const restrictTool = toolResultsByQuestion.get('RESTRICT_LIST')
        expect(restrictTool?.isError).toBeTruthy()
        expect(restrictTool?.text).toContain('list_agents is restricted for the parent session')
        expect(restrictTool?.text).not.toContain('agent has no active runtime owner')
        expect(restrictTool?.text).not.toContain('Subagent capacity:')
        const restrictPrompt = identityByQuestion.get('RESTRICT_LIST') ?? ''
        expect(restrictPrompt).toContain('list_agents) is disabled')
        expect(restrictPrompt).not.toMatch(/(?:额外放行|additionally allowed)(?:(?!\\n).)*list_agents/i)
      } finally {
        releaseRestrict()
      }

      // 7. 嵌套子代理（peer2，保持真实运行态）的 open-turn 身份提示使用真实父名称 "peer2"，而不是 "lead" 或 <direct-parent>
      let releaseNestedPeer!: () => void
      const nestedPeerGate = new Promise<void>(resolve => { releaseNestedPeer = resolve })
      let nestedPeerReady!: () => void
      const nestedPeerStarted = new Promise<void>(resolve => { nestedPeerReady = resolve })
      let nestedPeerAgent: any
      const stopNestedWatch = ctx.on('agent/created', ({ agent }: any) => {
        if (agent.id !== parent.id && !nestedPeerAgent) nestedPeerAgent = agent
        return undefined
      })
      const origStream = Adapter.prototype.stream
      Adapter.prototype.stream = async function* (options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (nestedPeerAgent && options.sessionId === nestedPeerAgent.id) {
          nestedPeerReady()
          await nestedPeerGate
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'PEER2_DONE' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield* origStream.call(this, options)
      }
      const nestedPeerAct = await ctx.subagents.startActivation({
        provider: 'fork',
        label: 'Live Nested Peer',
        name: 'worker',
        parent,
        prompt: [{ type: 'text', text: 'HOLD_OPEN' }],
        signal: new AbortController().signal,
        delivery: 'parent',
      })
      stopNestedWatch()
      await nestedPeerStarted
      expect(nestedPeerAgent).toBeDefined()
      currentKey = 'NESTED_ID'
      const nestedRes = await ctx.commands.execute(nestedPeerAgent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p21-nested', question: 'NESTED_ID' })}`, [], new AbortController().signal)
      Adapter.prototype.stream = origStream
      releaseNestedPeer()
      await nestedPeerAct.result
      await nestedPeerAct.dispose()
      expect((nestedRes?.result as any)?.kind).toBe('success')
      const nestedIdentity = identityByQuestion.get('NESTED_ID') ?? ''
      expect(nestedIdentity).toContain('send_message({ agent: \\"worker\\"')
      expect(nestedIdentity).not.toContain('<direct-parent>')

      await peerActivation.dispose()
      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('P3-1: maxDepth 政策在 idle-fork、open-turn 与默认配置下严格对齐且不静默降级启动', async () => {
    const runScenario = async (subagentConfig: Record<string, unknown>, parentDepth: number, openTurn: boolean) => {
      const ctx = new Context()
      try {
        new MemoryWorkingDirectory(ctx)
        await setupHostSession(ctx as any)
        for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
          await ctx.plugin(s).await()
        }
        await setupHostTools(ctx as any)
        await ctx.plugin(AgentLoop).await()
        await ctx.plugin(SubagentRuntime, subagentConfig as any).await()
        await ctx.plugin(Fork, { providerName: 'fork' }).await()

        const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
        if (!hostOwnsSeed) return { skipped: true as const, kind: 'success', text: '', starts: 0 }

        let childStarts = 0
        let parentId = SessionId(`p31-parent-${parentDepth}-${openTurn ? 'open' : 'idle'}`)
        class Adapter extends LlmAdapter {
          async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
          async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
            if (options.sessionId !== parentId) childStarts += 1
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
        ctx.llm.registerAdapter(['test'], new Adapter())
        const plugin = ctx.plugin(sourcePlugin)
        await plugin.await()

        const parent = await createTestAgent(ctx, 
          parentId,
          { provider: 'test', model: 'test', maxTokens: 64_000, ...(parentDepth > 0 ? { subagentDepth: parentDepth } : {}) },
          { cwd: process.cwd() },
        )
        if (openTurn) {
          parent.session.append('turn/start', { turn: 0 })
          parent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'in-flight' }] }), { surfaceOp: 'append' } as never)
        }
        const res = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: `p31-job-${parentDepth}-${openTurn ? 'o' : 'i'}`, question: 'depth check' })}`, [], new AbortController().signal)
        await plugin.dispose()
        return {
          skipped: false as const,
          kind: (res?.result as any)?.kind,
          text: String((res?.result as any)?.text ?? ''),
          starts: childStarts,
        }
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // maxDepth: 0 -> idle-fork 与 open-turn 都拒绝，且实际启动次数均为 0
    const zeroIdle = await runScenario({ maxDepth: 0 }, 0, false)
    if (zeroIdle.skipped) return
    expect(zeroIdle.kind).toBe('error')
    expect(zeroIdle.text).toMatch(/depth/i)
    expect(zeroIdle.starts).toBe(0)

    const zeroOpen = await runScenario({ maxDepth: 0 }, 0, true)
    expect(zeroOpen.kind).toBe('error')
    expect(zeroOpen.text).toMatch(/depth/i)
    expect(zeroOpen.starts).toBe(0)

    // 默认配置（maxDepth: 1）：根会话允许，depth=1 已到上限拒绝且启动次数为 0
    const defaultRootIdle = await runScenario({}, 0, false)
    expect(defaultRootIdle.kind).toBe('success')
    expect(defaultRootIdle.starts).toBe(1)

    const defaultCapIdle = await runScenario({}, 1, false)
    expect(defaultCapIdle.kind).toBe('error')
    expect(defaultCapIdle.text).toMatch(/depth/i)
    expect(defaultCapIdle.starts).toBe(0)

    const defaultCapOpen = await runScenario({}, 1, true)
    expect(defaultCapOpen.kind).toBe('error')
    expect(defaultCapOpen.text).toMatch(/depth/i)
    expect(defaultCapOpen.starts).toBe(0)

    // maxDepth: 2：depth=1 允许二级嵌套旁问
    const twoIdle = await runScenario({ maxDepth: 2 }, 1, false)
    expect(twoIdle.kind).toBe('success')
    expect(twoIdle.starts).toBe(1)

    const twoOpen = await runScenario({ maxDepth: 2 }, 1, true)
    expect(twoOpen.kind).toBe('success')
    expect(twoOpen.starts).toBe(1)
  }, 45_000)

  it('P3-2: 缺失 send_message 的极简宿主下 open-turn 的 replyHint 置空，与 subagent:identity 一致', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      if (!hostOwnsSeed) return

      const parentId = SessionId('p32-parent-no-send')
      let capturedMessages = ''
      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId !== parentId) {
            capturedMessages = JSON.stringify(options.messages)
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())
      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      const parent = await createTestAgent(ctx, parentId, { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      parent.session.append('turn/start', { turn: 0 })
      parent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'open turn without send_message' }] }), { surfaceOp: 'append' } as never)

      const res = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'p32-open', question: 'check reply hint' })}`, [], new AbortController().signal)
      expect((res?.result as any)?.kind).toBe('success')
      expect(capturedMessages).toContain('Returning messages to the parent session (send_message) is unavailable')
      expect(capturedMessages).not.toMatch(/提交到确认预览|stage one self-contained complete answer/i)

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('0.3.x 与 0.4.x 开放轮次旁问不消费父会话已记录的排队输入（inbox 隔离）', async () => {
    const ctx = new Context()
    try {
      new MemoryWorkingDirectory(ctx)
      await setupHostSession(ctx as any)
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any)
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const hostOwnsSeed = (ctx.subagents.getProvider('fork') as { continuable?: boolean } | undefined)?.continuable === true
      if (!hostOwnsSeed) return

      const parentId = SessionId('queued-parent-04x')
      const childRequests: GenerateOptions[] = []
      const childInboxSnapshots: number[] = []
      let childStarted = false
      const queuedText = 'QUEUED_PARENT_TASK_SHOULD_NOT_RUN_IN_BTW'

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId !== parentId) {
            childStarted = true
            childRequests.push(options)
            const childAgent = ctx.agents.get(SessionId(String(options.sessionId)))
            if (childAgent) {
              childInboxSnapshots.push(childAgent.inbox.nextStep.length + childAgent.inbox.nextTurn.length)
            }
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'side answer' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())
      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      const parent = await createTestAgent(ctx, parentId, { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      // 人工构造开放轮次并向父级 inbox 塞入一条排队输入，模拟首轮运行中用户继续排队的场景。
      parent.session.append('turn/start', { turn: 0 })
      parent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first turn active' }] }), { surfaceOp: 'append' } as never)
      parent.inbox.append('next-turn', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: queuedText }] }))
      expect(parent.inbox.nextTurn.length + parent.inbox.nextStep.length).toBeGreaterThan(0)

      const res = await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'queued-btw-01', question: 'side question only' })}`, [], new AbortController().signal)
      expect((res?.result as any)?.kind).toBe('success')
      expect(childStarted).toBe(true)
      expect(childRequests).toHaveLength(1)
      expect(childInboxSnapshots).toEqual([0])
      expect(childRequests.every(req => !JSON.stringify(req.messages).includes(queuedText))).toBe(true)
      // 父会话自身的排队输入必须完好保留。
      expect(parent.inbox.nextTurn.length + parent.inbox.nextStep.length).toBeGreaterThan(0)

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)
})
