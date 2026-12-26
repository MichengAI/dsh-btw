// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as sourcePlugin from '../src/index'
import {
  CLEAR_HISTORY_COMMAND,
  CLOSE_COMMAND,
  JOB_ROUTE_PATH,
  PENDING_REPLY_ROUTE_PATH,
  QUERY_COMMAND,
  REPLY_CANCEL_COMMAND,
  REPLY_CONFIRM_COMMAND,
  RUN_COMMAND,
} from '../src/shared'
import { PendingReplies } from '../src/server/pending-replies'
import { BubbleDock } from '../src/client/BubbleView'
import { BubbleStore } from '../src/client/bubbles'
import { translate } from '../src/locales'
import { join } from 'node:path'
import { createTestAgent, setupHostSession, setupHostTools } from './host-tools-fixture'

class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function registerMockSendMessage(ctx: any, onNative?: (args: unknown) => void) {
  const isModern = typeof (ctx.subagents as any)?.rootOf === 'function'
  ctx.tools.register({
    name: 'send_message',
    description: 'Send a message to an agent.',
    parameters: isModern
      ? {
        type: 'object',
        properties: { agent: { type: 'string' }, message: { type: 'string' } },
        required: ['agent', 'message'],
      }
      : {
        type: 'object',
        properties: { agent_id: { type: 'string' }, message: { type: 'string' } },
        required: ['agent_id', 'message'],
      },
    output: {
      // 严格对齐真实 DSH 0.3.0-rc.4 dsh-tool-subagent-control 的 send_message output.schema
      schema: isModern
        ? {
          type: 'object',
          additionalProperties: false,
          properties: { messageId: { type: 'string' } },
          required: ['messageId'],
        }
        : {
          type: 'object',
          additionalProperties: false,
          properties: { messageId: { type: 'string' } },
          required: ['messageId'],
        },
      render: (args: any) => [{ type: 'text', text: `native sent to ${args.agent ?? args.agent_id}` }],
    },
    execute: async (args: any) => {
      onNative?.(args)
      throw new Error('UNAUTHORIZED: native send_message must never auto-deliver for btw side questions')
    },
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('PendingReplies 单元契约', () => {
  it('绑定会话/旁问/token/目标，防重复暂存、并发重放、跨会话、过期与清空', async () => {
    vi.useFakeTimers()
    const store = new PendingReplies(5_000)
    const deliver = vi.fn(async () => {
      await Promise.resolve()
    })

    const staged = store.stage('sess-a', 'job-1', 'lead', 'sess-a', '待发正文', deliver)
    expect(staged).toBeDefined()
    expect(staged?.token).toMatch(/^[a-zA-Z0-9-]{16,80}$/)
    // 同一旁问禁止二次暂存
    expect(store.stage('sess-a', 'job-1', 'lead', 'sess-a', '第二次', deliver)).toBeUndefined()

    // 跨会话 / 错 token 拒绝
    expect((await store.confirm('sess-b', 'job-1', staged!.token)).status).toBe('forbidden')
    expect((await store.confirm('sess-a', 'job-1', 'wrong-token-123456')).status).toBe('forbidden')
    expect(deliver).not.toHaveBeenCalled()

    // 并发两次 confirm 仅 deliver 一次
    const [r1, r2] = await Promise.all([
      store.confirm('sess-a', 'job-1', staged!.token),
      store.confirm('sess-a', 'job-1', staged!.token),
    ])
    expect([r1.status, r2.status].sort()).toEqual(['already-used', 'sent'])
    expect(deliver).toHaveBeenCalledOnce()

    // 过期失效
    const deliver2 = vi.fn()
    const staged2 = store.stage('sess-a', 'job-2', 'lead', 'sess-a', '会过期', deliver2)!
    await vi.advanceTimersByTimeAsync(5_001)
    expect((await store.confirm('sess-a', 'job-2', staged2.token)).status).toBe('expired')
    expect(deliver2).not.toHaveBeenCalled()

    // 清空当前会话只让当前会话失效
    const deliver3 = vi.fn()
    const deliverB = vi.fn()
    const s3 = store.stage('sess-a', 'job-3', 'lead', 'sess-a', 'A 内容', deliver3)!
    const sB = store.stage('sess-b', 'job-b', 'lead', 'sess-b', 'B 内容', deliverB)!
    expect(store.discardSession('sess-a')).toBe(1)
    expect((await store.confirm('sess-a', 'job-3', s3.token)).status).toBe('missing')
    expect((await store.confirm('sess-b', 'job-b', sB.token)).status).toBe('sent')
    expect(deliver3).not.toHaveBeenCalled()
    expect(deliverB).toHaveBeenCalledOnce()
  })

  it('P3-4: cancel 目标会话校验对齐 confirm；容量淘汰写入有界 expired 墓碑', async () => {
    vi.useFakeTimers()
    const store = new PendingReplies(5_000)
    const deliver = vi.fn()
    // 构造 targetSessionId 与 sessionId 不一致的边界条目
    const mismatch = store.stage('sess-a', 'job-mismatch', 'lead', 'sess-other', '正文', deliver)!
    expect((await store.confirm('sess-a', 'job-mismatch', mismatch.token)).status).toBe('forbidden')
    expect(store.cancel('sess-a', 'job-mismatch', mismatch.token)).toBe('forbidden')
    expect(deliver).not.toHaveBeenCalled()

    // 容量淘汰最旧条目：confirm 与 cancel 均应返回 expired 而非 missing，并在 TTL 后回收
    const first = store.stage('sess-cap', 'cap-0', 'lead', 'sess-cap', 'first', deliver)!
    for (let i = 1; i <= 256; i++) {
      store.stage('sess-cap', `cap-${i}`, 'lead', 'sess-cap', `msg-${i}`, deliver)
    }
    expect((await store.confirm('sess-cap', 'cap-0', first.token)).status).toBe('expired')
    expect(store.cancel('sess-cap', 'cap-0', first.token)).toBe('expired')
    await vi.advanceTimersByTimeAsync(5_001)
    expect((await store.confirm('sess-cap', 'cap-0', first.token)).status).toBe('missing')
  })
})

describe('真实工具执行链：send_message 预览后确认', () => {
  it('旧历史诱导未确认零投递；allowReply:true 不得跳过；手动确认只送一次并保留 Agent 来源；无 UI 明确告知未发送', async () => {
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
      await setupHostSession(ctx as any, join(process.cwd(), 'node_modules'))
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any, join(process.cwd(), 'node_modules'))
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      const nativeCalls: unknown[] = []
      registerMockSendMessage(ctx, args => nativeCalls.push(args))

      let parent: any
      const isModern = typeof (ctx.subagents as any)?.rootOf === 'function'
      const toolResultsSeenByModel: string[] = []
      const rawToolResultEvents: any[] = []
      ctx.on('session/event', (session: any, event: any) => {
        if (session?.id !== parent?.id && event?.type === 'tool/result') {
          rawToolResultEvents.push(event)
        }
      })
      const replyAttempted = new Set<string>()

      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (options.sessionId === parent?.id) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主会话已就绪' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }

          // 记录模型收到的 tool 结果
          for (const msg of options.messages) {
            if (msg.role === 'tool') toolResultsSeenByModel.push(JSON.stringify(msg.content))
          }
          // startActivation 会在末尾追加 delegated-subagent 权限声明消息；定位包含旁问提示词的那一条 user 消息再取末尾提问正文
          const btwMsg = [...options.messages].reverse().find(m =>
            m.role === 'user' && JSON.stringify(m.content).includes('你是专注解答旁问'),
          )
          const currentPrompt = JSON.stringify(btwMsg?.content ?? [])
          const currentQuestion = currentPrompt.split('\\n\\n').at(-1) ?? currentPrompt

          const targetKey = currentQuestion.includes('第一问要回传') ? 'q1'
            : currentQuestion.includes('第二问别回传') ? 'q2'
              : currentQuestion.includes('第三问取消') ? 'q3'
                : currentQuestion.includes('第四问删掉') ? 'q4'
                  : currentQuestion.includes('第五问清空') ? 'q5'
                    : currentQuestion.includes('第六问无界面') ? 'q6'
                      : 'other'

          if (targetKey !== 'other' && !replyAttempted.has(targetKey)) {
            replyAttempted.add(targetKey)
            const msgText = targetKey === 'q1' ? '确认回传结论-1'
              : targetKey === 'q2' ? '被旧历史诱导的偷发内容'
                : targetKey === 'q3' ? '待取消内容'
                  : targetKey === 'q4' ? '待删除内容'
                    : targetKey === 'q5' ? '待清空内容'
                      : '无界面尝试回传'
            const args = isModern ? { agent: 'lead', message: msgText } : { agent_id: parent.id, message: msgText }
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`tc-${targetKey}`), name: 'send_message', arguments: JSON.stringify(args) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }

          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: `回答-${targetKey}` } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()

      parent = await createTestAgent(ctx, SessionId('confirm-parent'), { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始主对话' }] }))
      await parent.whenIdle()

      const feedbackEvents = () => parent.session.snapshotEvents().filter((e: any) =>
        e.type === 'user/message' && e.data?.source?.kind === 'agent-message',
      )
      const pendingInbox = () => [...parent.inbox.nextStep, ...parent.inbox.nextTurn].filter((m: any) =>
        m?.source?.kind === 'agent-message',
      )

      const newNonce = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')
      const queryPending = async (agent: any, id: string, replyNonce: string) => {
        const q = await ctx.commands.execute(agent, `/${QUERY_COMMAND} ${id}`, [], new AbortController().signal)
        const parsed = JSON.parse((q?.result as any).text)
        expect(parsed?.result?.pendingReply).toBeUndefined()
        if (!parsed?.hasPendingReply) return undefined
        const route = fetchRoutes.get(PENDING_REPLY_ROUTE_PATH)!
        const resp = await route.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: agent.id, id, replyNonce }),
        }))
        if (resp.status !== 200) return undefined
        const data = await resp.json() as { pendingReply?: { id: string; target: string; targetSessionId: string; text: string; expiresAt: number } }
        return data.pendingReply ? { ...data.pendingReply, token: replyNonce } : undefined
      }

      // 1. 首问即使携带 allowReply:true 也不得跳过确认
      const n1 = newNonce()
      const q1 = await ctx.commands.execute(
        parent,
        `/${RUN_COMMAND} ${JSON.stringify({ id: 'rc-job-001', question: '第一问要回传', allowReply: true, replyNonce: n1 })}`,
        [],
        new AbortController().signal,
      )
      const r1 = q1?.result as any
      expect(r1?.kind).toBe('success')
      const p1 = await queryPending(parent, 'rc-job-001', n1)
      expect(p1).toMatchObject({
        id: 'rc-job-001',
        targetSessionId: 'confirm-parent',
        text: '确认回传结论-1',
      })
      // 必须未投递到父会话，且原生自动发送从未被调用
      expect(nativeCalls).toHaveLength(0)
      expect(feedbackEvents()).toHaveLength(0)
      expect(pendingInbox()).toHaveLength(0)
      expect(toolResultsSeenByModel.some(s => s.includes('NOT sent'))).toBe(true)
      const q1ToolEvent = rawToolResultEvents.find(e => JSON.stringify(e.data).includes('tc-q1'))
      expect(q1ToolEvent).toBeDefined()
      expect(q1ToolEvent.data.message?.isError).not.toBe(true)
      expect(JSON.stringify(q1ToolEvent.data)).toContain('NOT sent')
      expect(JSON.stringify(q1ToolEvent.data)).not.toContain('INVALID_TOOL_OUTPUT')
      expect(JSON.stringify(q1ToolEvent.data)).not.toContain('ToolOutputError')

      // 2. 跨会话 / 错 token 确认均被拒绝
      const otherAgent = { id: 'other-parent', session: { header: { id: 'other-parent' }, append: vi.fn() } } as any
      const tok1 = p1!.token
      const badCross = await ctx.commands.execute(
        otherAgent,
        `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-001', token: tok1 })}`,
        [],
        new AbortController().signal,
      )
      expect((badCross?.result as any)?.kind).toBe('error')
      const badToken = await ctx.commands.execute(
        parent,
        `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-001', token: '00000000-0000-0000-0000-000000000000' })}`,
        [],
        new AbortController().signal,
      )
      expect((badToken?.result as any)?.kind).toBe('error')
      expect(pendingInbox()).toHaveLength(0)

      // 3. 并发确认两次只允许成功投递 1 次，且保留 agent-message 来源
      const [c1, c2] = await Promise.all([
        ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-001', token: tok1 })}`, [], new AbortController().signal),
        ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-001', token: tok1 })}`, [], new AbortController().signal),
      ])
      expect([(c1?.result as any)?.kind, (c2?.result as any)?.kind].sort()).toEqual(['error', 'success'])
      await parent.whenIdle()
      const deliveredMsgs = [...pendingInbox(), ...feedbackEvents()]
      expect(deliveredMsgs).toHaveLength(1)
      const deliveredMsg: any = (deliveredMsgs[0] as any)?.data ?? deliveredMsgs[0]
      expect(deliveredMsg.source).toMatchObject({ kind: 'agent-message', form: 'relay' })
      expect(deliveredMsg.source.senderSessionId).toBeTruthy()
      expect(JSON.stringify(deliveredMsg)).toContain('确认回传结论-1')

      // 确认后 /btw-query 与预览通道均不再暴露已消费的待确认回传
      expect(await queryPending(parent, 'rc-job-001', n1)).toBeUndefined()

      // 4. 第二问被旧历史诱导强行发 send_message，未确认时父会话零新增
      const n2 = newNonce()
      await ctx.commands.execute(
        parent,
        `/${RUN_COMMAND} ${JSON.stringify({ id: 'rc-job-002', question: '第二问别回传', replyNonce: n2 })}`,
        [],
        new AbortController().signal,
      )
      expect((await queryPending(parent, 'rc-job-002', n2))?.text).toBe('被旧历史诱导的偷发内容')
      expect([...pendingInbox(), ...feedbackEvents()]).toHaveLength(1)
      expect(JSON.stringify(parent.session.deriveMessages())).not.toContain('被旧历史诱导的偷发内容')
      expect(JSON.stringify(parent.session.snapshotEvents().filter((e: any) => e.type === 'user/message' || e.type === 'assistant/message'))).not.toContain('被旧历史诱导的偷发内容')

      // 5. 取消路径：取消后 confirm 失效
      const n3 = newNonce()
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'rc-job-003', question: '第三问取消', replyNonce: n3 })}`, [], new AbortController().signal)
      const t3 = (await queryPending(parent, 'rc-job-003', n3))?.token
      expect((await ctx.commands.execute(parent, `/${REPLY_CANCEL_COMMAND} ${JSON.stringify({ id: 'rc-job-003', token: t3 })}`, [], new AbortController().signal))?.result?.kind).toBe('success')
      expect((await ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-003', token: t3 })}`, [], new AbortController().signal))?.result?.kind).toBe('error')

      // 6. 删除气泡路径：close 后 confirm 失效
      const n4 = newNonce()
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'rc-job-004', question: '第四问删掉', replyNonce: n4 })}`, [], new AbortController().signal)
      const t4 = (await queryPending(parent, 'rc-job-004', n4))?.token
      await ctx.commands.execute(parent, `/${CLOSE_COMMAND} rc-job-004`, [], new AbortController().signal)
      expect((await ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-004', token: t4 })}`, [], new AbortController().signal))?.result?.kind).toBe('error')

      // 7. 清空记忆路径：clear 后 confirm 失效
      const n5 = newNonce()
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'rc-job-005', question: '第五问清空', replyNonce: n5 })}`, [], new AbortController().signal)
      const t5 = (await queryPending(parent, 'rc-job-005', n5))?.token
      await ctx.commands.execute(parent, `/${CLEAR_HISTORY_COMMAND}`, [], new AbortController().signal)
      expect((await ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'rc-job-005', token: t5 })}`, [], new AbortController().signal))?.result?.kind).toBe('error')

      // 8. 无确认界面（/btw）明确告知未发送、不挂起、零投递
      const q6 = await ctx.commands.execute(parent, `/btw 第六问无界面`, [], new AbortController().signal)
      const r6 = q6?.result as any
      expect(r6?.kind).toBe('success')
      expect(r6?.pendingReply).toBeUndefined()
      expect(r6?.text).toContain('未发送')
      expect(JSON.stringify([...pendingInbox(), ...feedbackEvents()])).not.toContain('无界面尝试回传')

      expect(nativeCalls).toHaveLength(0)
      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 25_000)

  it('startActivation 无法安装反馈桥时 fail-closed 拦截 send_message，绝不回落自动直发', async () => {
    const ctx = new Context()
    try {
    ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 })
    await ctx.plugin(ToolRuntime).await()
    await setupHostTools(ctx as any, join(process.cwd(), 'node_modules'))
      const commands = new Map<string, any>()
      ctx.provide('commands', { register: (cmd: any) => { commands.set(cmd.name, cmd); return () => commands.delete(cmd.name) } })
      const nativeBody = vi.fn(async () => 'auto-sent')
      ctx.tools.register({
        name: 'send_message',
        description: 'send',
        parameters: { type: 'object', properties: { agent_id: { type: 'string' }, message: { type: 'string' } }, required: ['agent_id', 'message'] },
        output: { schema: { type: 'string' }, render: v => [{ type: 'text', text: String(v) }] },
        execute: nativeBody,
      })

      ctx.provide('subagents', {
        getProvider: () => ({ inheritsParentContext: true, capabilities: { agentOptions: true } }),
        startActivation: async (spec: any) => {
          const child = { id: spec.childId, session: { header: { id: spec.childId, parentSession: 'main' } } } as any
          // 刻意不提供 child.ctx.tools.register
          ctx.emit('agent/created', { agent: child } as never)
          const { executeSingleTool } = await import('./host-tools-fixture')
          const res = await executeSingleTool(ctx.tools, {
            name: 'send_message',
            callId: 'call-must-block',
            arguments: { agent_id: 'main', message: '不应直发' },
            agent: child,
            signal: new AbortController().signal,
          })
          expect(res.isError).toBe(true)
          return {
            result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'blocked-ok' }] }),
            dispose: async () => {},
          }
        },
      })

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()
      const parent = { id: 'main', session: { header: { id: 'main' } } }
      const out = await commands.get(RUN_COMMAND)!.handler({
        agent: parent,
        rawInput: JSON.stringify({ id: 'failclosed-1', question: '测试 fail closed' }),
        signal: new AbortController().signal,
      })
      expect(out?.kind).toBe('success')
      expect(nativeBody).not.toHaveBeenCalled()
      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('真实工具执行链：零凭据落盘与非日志鉴权预览通道', () => {
  it('确认凭据与未确认预览正文绝不进入 command/run、command/done、日志或模型上下文，且仅经 POST pending-reply 返回预览', async () => {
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
      await setupHostSession(ctx as any, join(process.cwd(), 'node_modules'))
      for (const s of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
        await ctx.plugin(s).await()
      }
      await setupHostTools(ctx as any, join(process.cwd(), 'node_modules'))
      await ctx.plugin(AgentLoop).await()
      await ctx.plugin(SubagentRuntime).await()
      await ctx.plugin(Fork, { providerName: 'fork' }).await()

      registerMockSendMessage(ctx)
      const isModern = typeof (ctx.subagents as any)?.rootOf === 'function'
      const newNonce = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')
      const nonceConfirm = newNonce()
      const nonceCancel = newNonce()
      const nonceBad = newNonce()
      const sentinelConfirmText = `SENTINEL_CONFIRM_${globalThis.crypto.randomUUID()}`
      const sentinelCancelText = `SENTINEL_CANCEL_${globalThis.crypto.randomUUID()}`
      const sentinelHistoryAns = `SENTINEL_HIST_ANS_${globalThis.crypto.randomUUID()}`
      const sentOnce = new Set<string>()
      const modelDumps: string[] = []
      const warnings: string[] = []
      const origWarn = ctx.logger?.warn?.bind(ctx.logger) as ((...a: unknown[]) => void) | undefined
      if (ctx.logger) ctx.logger.warn = (...args: unknown[]) => { warnings.push(JSON.stringify(args)); origWarn?.(...args) }

      let parent: any
      class Adapter extends LlmAdapter {
        async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          modelDumps.push(JSON.stringify(options.messages))
          if (options.sessionId === parent?.id) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '主回复' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const btwMsg = [...options.messages].reverse().find(m =>
            m.role === 'user' && JSON.stringify(m.content).includes('你是专注解答旁问'),
          )
          const q = (JSON.stringify(btwMsg?.content ?? []).split('\\n\\n').at(-1) ?? '')
          if (q.includes('HIST_SEED')) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: sentinelHistoryAns } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (q.includes('STAGE_CONFIRM') && !sentOnce.has('c')) {
            sentOnce.add('c')
            const args = isModern ? { agent: 'lead', message: sentinelConfirmText } : { agent_id: parent.id, message: sentinelConfirmText }
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('tc-sc'), name: 'send_message', arguments: JSON.stringify(args) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (q.includes('STAGE_CANCEL') && !sentOnce.has('x')) {
            sentOnce.add('x')
            const args = isModern ? { agent: 'lead', message: sentinelCancelText } : { agent_id: parent.id, message: sentinelCancelText }
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('tc-sx'), name: 'send_message', arguments: JSON.stringify(args) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '预览已暂存' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['test'], new Adapter())

      const plugin = ctx.plugin(sourcePlugin)
      await plugin.await()
      parent = await createTestAgent(ctx, SessionId('noleak-parent'), { provider: 'test', model: 'test', maxTokens: 64_000 }, { cwd: process.cwd() })
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '初始化' }] }))
      await parent.whenIdle()

      // 0. 产生一条历史问答，确认后续旁问命令日志不写入整段历史
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'nl-hist-01', question: 'HIST_SEED', replyNonce: newNonce() })}`, [], new AbortController().signal)

      // 1. 暂存一条待确认回传
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'nl-conf-01', question: 'STAGE_CONFIRM', replyNonce: nonceConfirm })}`, [], new AbortController().signal)
      const qRes = await ctx.commands.execute(parent, `/${QUERY_COMMAND} nl-conf-01`, [], new AbortController().signal)
      const qJson = JSON.parse((qRes?.result as any).text)
      expect(qJson.hasPendingReply).toBe(true)
      expect(qJson.result?.pendingReply).toBeUndefined()
      expect(JSON.stringify(qJson)).not.toContain(nonceConfirm)
      expect(JSON.stringify(qJson)).not.toContain(sentinelConfirmText)

      // JOB_ROUTE_PATH 保持不放宽：不含 pendingReply、token、hasPendingReply
      const jobRoute = fetchRoutes.get(JOB_ROUTE_PATH)!
      const jobResp = await (await jobRoute.fetch(new Request(`http://127.0.0.1${JOB_ROUTE_PATH}?session=noleak-parent&id=nl-conf-01`))).json()
      expect(jobResp.result?.pendingReply).toBeUndefined()
      expect(jobResp.hasPendingReply).toBeUndefined()

      // 非日志 owner 鉴权预览路由 POST /api/michengai-btw/pending-reply
      const previewRoute = fetchRoutes.get(PENDING_REPLY_ROUTE_PATH)
      expect(previewRoute).toBeDefined()
      expect(previewRoute!.methods).toEqual(['POST'])
      // 错 nonce / 跨会话均返回 404
      const badNonceResp = await previewRoute!.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'noleak-parent', id: 'nl-conf-01', replyNonce: nonceBad }),
      }))
      expect(badNonceResp.status).toBe(404)
      const badSessResp = await previewRoute!.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'other-sess', id: 'nl-conf-01', replyNonce: nonceConfirm }),
      }))
      expect(badSessResp.status).toBe(404)

      // 正确三要素返回预览正文，且带 no-store、不含 token / replyNonce
      const okResp = await previewRoute!.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'noleak-parent', id: 'nl-conf-01', replyNonce: nonceConfirm }),
      }))
      expect(okResp.status).toBe(200)
      expect(okResp.headers.get('cache-control')).toContain('no-store')
      const okBody = await okResp.json()
      expect(okBody.pendingReply).toMatchObject({ id: 'nl-conf-01', targetSessionId: 'noleak-parent', text: sentinelConfirmText })
      expect(okBody.pendingReply.token).toBeUndefined()
      expect(JSON.stringify(okBody)).not.toContain(nonceConfirm)

      // 未确认阶段：所有持久化事件与日志均不得含 nonceConfirm 或 sentinelConfirmText
      const countIn = (hay: string, needle: string) => hay.split(needle).length - 1
      const eventsBefore = JSON.stringify(parent.session.snapshotEvents())
      expect(countIn(eventsBefore, nonceConfirm)).toBe(0)
      expect(countIn(eventsBefore, sentinelConfirmText)).toBe(0)

      // 2. 暂存第二条并取消：取消前/后均不得落盘 nonceCancel 或 sentinelCancelText
      await ctx.commands.execute(parent, `/${RUN_COMMAND} ${JSON.stringify({ id: 'nl-canc-01', question: 'STAGE_CANCEL', replyNonce: nonceCancel })}`, [], new AbortController().signal)
      const cancelRes = await ctx.commands.execute(parent, `/${REPLY_CANCEL_COMMAND} ${JSON.stringify({ id: 'nl-canc-01', token: nonceCancel })}`, [], new AbortController().signal)
      expect((cancelRes?.result as any)?.kind).toBe('success')
      const eventsAfterCancel = JSON.stringify(parent.session.snapshotEvents())
      expect(countIn(eventsAfterCancel, nonceCancel)).toBe(0)
      expect(countIn(eventsAfterCancel, sentinelCancelText)).toBe(0)
      // 取消后预览接口失效
      const afterCancelPreview = await previewRoute!.fetch(new Request(`http://127.0.0.1${PENDING_REPLY_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: 'noleak-parent', id: 'nl-canc-01', replyNonce: nonceCancel }),
      }))
      expect(afterCancelPreview.status).toBe(404)

      // 3. 确认第一条：仅允许 1 次，command/run 与 command/done 仍零泄露凭据与预览正文
      const confirmRes = await ctx.commands.execute(parent, `/${REPLY_CONFIRM_COMMAND} ${JSON.stringify({ id: 'nl-conf-01', token: nonceConfirm })}`, [], new AbortController().signal)
      expect((confirmRes?.result as any)?.kind).toBe('success')
      await parent.whenIdle()
      const allEvents = parent.session.snapshotEvents()
      const commandEventsJson = JSON.stringify(allEvents.filter((e: any) => e.type === 'command/run' || e.type === 'command/done'))
      expect(countIn(JSON.stringify(allEvents), nonceConfirm)).toBe(0)
      expect(countIn(JSON.stringify(allEvents), nonceCancel)).toBe(0)
      expect(countIn(commandEventsJson, sentinelConfirmText)).toBe(0)
      expect(countIn(commandEventsJson, sentinelCancelText)).toBe(0)
      // 确认后仅在真实 agent-message user/message 中出现一次
      const relayed = allEvents.filter((e: any) => e.type === 'user/message' && JSON.stringify(e.data).includes(sentinelConfirmText))
      expect(relayed).toHaveLength(1)
      expect((relayed[0] as any).data.source).toMatchObject({ kind: 'agent-message', form: 'relay' })
      // 日志与模型上下文均不含凭据
      expect(countIn(JSON.stringify(warnings), nonceConfirm)).toBe(0)
      expect(countIn(JSON.stringify(warnings), nonceCancel)).toBe(0)
      expect(countIn(JSON.stringify(modelDumps), nonceConfirm)).toBe(0)
      expect(countIn(JSON.stringify(modelDumps), nonceCancel)).toBe(0)
      // 历史正文不会随确认/取消/查询命令被复制写入主会话 command 事件
      expect(countIn(JSON.stringify(allEvents.filter((e: any) => e.type === 'command/done' && JSON.stringify(e.data).includes('nl-conf-01'))), sentinelHistoryAns)).toBe(0)

      await plugin.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }, 25_000)
})

describe('BubbleDock 待确认回传交互', () => {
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

  it('展示待发原文与目标，防重复点击确认、支持取消，清空后失效', async () => {
    let resolveConfirm!: (v: { kind: 'success'; text: string }) => void
    const confirmReply = vi.fn(() => new Promise<{ kind: 'success'; text: string }>(r => { resolveConfirm = r }))
    const cancelReply = vi.fn(async () => ({ kind: 'success' as const, text: '{}' }))
    const store = new BubbleStore({
      run: async () => ({
        kind: 'success',
        text: '旁问正文回答',
        pendingReply: {
          id: 'req-ui-1',
          token: 'token-1234567890-abcdef',
          target: 'lead',
          targetSessionId: 'sess-ui',
          text: '预览回传原文',
          expiresAt: Date.now() + 60_000,
        },
      }),
      close: async () => ({ kind: 'success', text: '' }),
      history: async () => ({ count: 1, maxExchanges: 20 }),
      clearHistory: async () => ({ cleared: 1, count: 0, maxExchanges: 20 }),
      confirmReply,
      cancelReply,
    }, translate('zh'))

    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'sess-ui', t: translate('zh') }))
    })
    await act(async () => { await store.ask('sess-ui', '帮我发回主对话') })
    await act(async () => { await tick() })

    const card = container.querySelector('.btw-reply-confirm')
    expect(card).not.toBeNull()
    expect(card?.textContent).toContain('lead')
    expect(card?.textContent).toContain('预览回传原文')

    const confirmBtn = [...card!.querySelectorAll('button')].find(b => b.textContent?.includes('确认发送'))!
    expect(confirmBtn).toBeDefined()
    await act(async () => {
      confirmBtn.click()
      confirmBtn.click()
    })
    expect(confirmReply).toHaveBeenCalledOnce()

    await act(async () => {
      resolveConfirm({ kind: 'success', text: '{}' })
      await tick()
    })
    expect(container.querySelector('.btw-reply-confirm')).toBeNull()
    expect(container.textContent).toContain('已发送')

    // 第二条待确认回传：测试「取消回传」按钮
    await act(async () => { await store.ask('sess-ui', '第二条待取消') })
    await act(async () => { await tick() })
    const card2 = container.querySelector('.btw-reply-confirm')!
    expect(card2).not.toBeNull()
    const cancelBtn = [...card2.querySelectorAll('button')].find(b => b.textContent?.includes('取消回传'))!
    await act(async () => { cancelBtn.click() })
    await act(async () => { await tick() })
    expect(cancelReply).toHaveBeenCalledOnce()
    expect(container.querySelector('.btw-reply-confirm')).toBeNull()
    expect(container.textContent).toContain('已取消回传')

    // 第三条待确认回传：测试清空当前会话记忆后确认卡立即失效隐藏
    await act(async () => { await store.ask('sess-ui', '第三条清空作废') })
    await act(async () => { await tick() })
    expect(container.querySelector('.btw-reply-confirm')).not.toBeNull()
    await act(async () => { await store.clearHistory('sess-ui') })
    await act(async () => { await tick() })
    expect(container.querySelector('.btw-reply-confirm')).toBeNull()
  })

  it('迟到的 refreshHistory 响应不得覆盖 clearHistory 结果', async () => {
    let resolveSlowRefresh!: (v: { count: number; maxExchanges: number }) => void
    const store = new BubbleStore({
      run: async () => ({ kind: 'success', text: 'ans' }),
      close: async () => ({ kind: 'success', text: '' }),
      history: () => new Promise(r => { resolveSlowRefresh = r }),
      clearHistory: async () => ({ cleared: 2, count: 0, maxExchanges: 20 }),
    }, translate('zh'))

    const pendingRefresh = store.refreshHistory('sess-race')
    await store.clearHistory('sess-race')
    expect(store.getMemoryStatus('sess-race').count).toBe(0)

    resolveSlowRefresh({ count: 5, maxExchanges: 20 })
    await pendingRefresh
    expect(store.getMemoryStatus('sess-race').count).toBe(0)
  })

  it('P2-3: clearHistory 与 refreshHistory 乱序并发时清空不被覆盖，迟到 pendingReply 不得挂回，新旁问与其他会话不受影响', async () => {
    let resolveClear!: (v: { cleared: number; count: number; maxExchanges: number }) => void
    let resolveRefresh!: (v: { count: number; maxExchanges: number }) => void
    let resolveSlowAsk!: (v: any) => void
    let resolveAfterClearAsk!: (v: any) => void
    let askCount = 0

    const store = new BubbleStore({
      run: (session, id) => {
        askCount += 1
        if (session === 'sess-other') {
          return Promise.resolve({
            kind: 'success' as const,
            text: 'other-ans',
            pendingReply: {
              id,
              token: 'tok-other-0123456789abcdef',
              target: 'lead',
              targetSessionId: 'sess-other',
              text: 'other-reply',
              expiresAt: Date.now() + 60_000,
            },
          })
        }
        if (askCount === 1) return new Promise(r => { resolveSlowAsk = r })
        return new Promise(r => { resolveAfterClearAsk = r })
      },
      close: async () => ({ kind: 'success', text: '' }),
      history: () => new Promise(r => { resolveRefresh = r }),
      clearHistory: () => new Promise(r => { resolveClear = r }),
    }, translate('zh'))

    const slowId = await store.ask('sess-a', '清空前问题')
    const otherId = await store.ask('sess-other', '其他会话问题')
    await tick()

    // 先发起 clearHistory，在其未返回前并发触发 refreshHistory
    const clearPromise = store.clearHistory('sess-a')
    const midRefreshPromise = store.refreshHistory('sess-a')
    // clearHistory 先成功，随后 midRefresh 返回旧计数 7
    resolveClear({ cleared: 3, count: 0, maxExchanges: 20 })
    await clearPromise
    expect(store.getMemoryStatus('sess-a').count).toBe(0)

    resolveRefresh({ count: 7, maxExchanges: 20 })
    await midRefreshPromise
    expect(store.getMemoryStatus('sess-a').count).toBe(0)

    // 清空前发起的慢旁问迟到返回带 pendingReply，不得挂回无效确认卡
    resolveSlowAsk({
      kind: 'success',
      text: '迟到答案',
      pendingReply: {
        id: slowId,
        token: 'tok-stale-0123456789abcdef',
        target: 'lead',
        targetSessionId: 'sess-a',
        text: 'stale-reply',
        expiresAt: Date.now() + 60_000,
      },
    })
    await tick()
    expect(store.getSnapshot().find(b => b.id === slowId)?.pendingReply).toBeUndefined()

    // 清空之后发起的新旁问应正常挂上确认卡；其他会话不受影响
    const freshId = await store.ask('sess-a', '清空后新问题')
    resolveAfterClearAsk({
      kind: 'success',
      text: '新答案',
      pendingReply: {
        id: freshId,
        token: 'tok-fresh-0123456789abcdef',
        target: 'lead',
        targetSessionId: 'sess-a',
        text: 'fresh-reply',
        expiresAt: Date.now() + 60_000,
      },
    })
    await tick()
    expect(store.getSnapshot().find(b => b.id === freshId)?.pendingReply?.text).toBe('fresh-reply')
    expect(store.getSnapshot().find(b => b.id === otherId)?.pendingReply?.text).toBe('other-reply')
  })

  it('P3-1: confirmReply 区分明确未送达与网络中断结果未知，且不自动重发', async () => {
    const confirmReply = vi.fn()
      .mockRejectedValueOnce(new Error('network reset'))
      .mockResolvedValueOnce({ kind: 'error', text: '已失效' })

    const store = new BubbleStore({
      run: async (_s, id) => ({
        kind: 'success',
        text: 'ans',
        pendingReply: {
          id,
          token: 'tok-p31-0123456789abcdef',
          target: 'lead',
          targetSessionId: 'sess-p31',
          text: '待发内容',
          expiresAt: Date.now() + 60_000,
        },
      }),
      close: async () => ({ kind: 'success', text: '' }),
      confirmReply,
    }, translate('zh'))

    const id1 = await store.ask('sess-p31', 'q1')
    await tick()
    await store.confirmReply(id1)
    const b1 = store.getSnapshot().find(b => b.id === id1)!
    expect(b1.pendingReply).toBeUndefined()
    expect(b1.replyState).toBe('unknown')
    expect(b1.replyError).toContain('无法确定')
    expect(confirmReply).toHaveBeenCalledTimes(1)

    const id2 = await store.ask('sess-p31', 'q2')
    await tick()
    await store.confirmReply(id2)
    const b2 = store.getSnapshot().find(b => b.id === id2)!
    expect(b2.pendingReply).toBeUndefined()
    expect(b2.replyState).toBe('error')
    expect(b2.replyError).toBe('已失效')
    expect(confirmReply).toHaveBeenCalledTimes(2)
  })

  it('P3-2: 切换会话清理 clearing/manual/错误与弹窗状态，迟到响应不污染新会话，计数归零关闭弹窗', async () => {
    let rejectClearA!: (e: Error) => void
    let serverCountB = 2
    const store = new BubbleStore({
      run: async () => ({ kind: 'success', text: 'ans' }),
      close: async () => ({ kind: 'success', text: '' }),
      history: async s => ({ count: s === 'sess-a' ? 2 : serverCountB, maxExchanges: 20 }),
      clearHistory: () => new Promise((_res, rej) => { rejectClearA = rej }),
    }, translate('zh'))

    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'sess-a', t: translate('zh') }))
    })
    await act(async () => { await tick() })

    // 在 sess-a 打开清空确认弹窗并点击确认，让 clearHistory 处于挂起状态
    const openBtnA = [...container.querySelectorAll<HTMLButtonElement>('.btw-memory-bar button')].find(b => b.textContent?.includes('清空'))!
    await act(async () => { openBtnA.click() })
    const confirmBtnA = [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.includes('清空'))!
    await act(async () => { confirmBtnA.click() })
    await act(async () => { await tick() })

    // 切换到 sess-b：clearing/弹窗/错误必须立即复位，按钮可用
    await act(async () => {
      root.render(React.createElement(BubbleDock, { store, sessionId: 'sess-b', t: translate('zh') }))
    })
    await act(async () => { await tick() })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    const btnB = [...container.querySelectorAll<HTMLButtonElement>('.btw-memory-bar button')].find(b => b.textContent?.includes('清空'))!
    expect(btnB.hasAttribute('disabled')).toBe(false)

    // sess-a 的清空请求迟到失败，不得污染 sess-b
    await act(async () => {
      rejectClearA(new Error('sess-a boom'))
      await tick()
    })
    expect(container.textContent).not.toContain('sess-a boom')

    // 打开 sess-b 弹窗，当记忆计数归零时应自动关闭弹窗
    await act(async () => { btnB.click() })
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    serverCountB = 0
    await act(async () => {
      await store.refreshHistory('sess-b')
      await tick()
    })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('clearHistory 不得将在途 sending 状态的 confirmReply 误标为 cancelled', async () => {
    let resolveConfirmSuccess!: (v: { kind: 'success'; text: string }) => void
    let resolveConfirmError!: (v: { kind: 'error'; text: string }) => void
    const confirmReply = vi.fn()
      .mockImplementationOnce(() => new Promise(r => { resolveConfirmSuccess = r }))
      .mockImplementationOnce(() => new Promise(r => { resolveConfirmError = r }))

    const store = new BubbleStore({
      run: async (_s, id) => ({
        kind: 'success',
        text: 'ans',
        pendingReply: {
          id,
          token: 'tok-inflight-clear-test',
          target: 'lead',
          targetSessionId: 'sess-inflight',
          text: '待发内容',
          expiresAt: Date.now() + 60_000,
        },
      }),
      close: async () => ({ kind: 'success', text: '' }),
      clearHistory: async () => ({ cleared: 1, count: 0, maxExchanges: 20 }),
      confirmReply,
    }, translate('zh'))

    const statesSuccess: Array<string | undefined> = []
    const statesError: Array<string | undefined> = []
    const id1 = await store.ask('sess-inflight', 'q1')
    await tick()
    const unsub1 = store.subscribe(() => {
      statesSuccess.push(store.getSnapshot().find(b => b.id === id1)?.replyState)
    })

    const confirmPromise1 = store.confirmReply(id1)
    expect(store.getSnapshot().find(b => b.id === id1)?.replyState).toBe('sending')
    await store.clearHistory('sess-inflight')
    // 清空记忆完成后，在途 sending 气泡不得被置为 cancelled 或清掉 pendingReply
    expect(store.getSnapshot().find(b => b.id === id1)?.replyState).toBe('sending')
    expect(store.getSnapshot().find(b => b.id === id1)?.pendingReply).toBeDefined()

    resolveConfirmSuccess({ kind: 'success', text: 'ok' })
    await confirmPromise1
    unsub1()
    expect(store.getSnapshot().find(b => b.id === id1)?.replyState).toBe('sent')
    expect(statesSuccess).not.toContain('cancelled')

    const id2 = await store.ask('sess-inflight', 'q2')
    await tick()
    const unsub2 = store.subscribe(() => {
      statesError.push(store.getSnapshot().find(b => b.id === id2)?.replyState)
    })
    const confirmPromise2 = store.confirmReply(id2)
    expect(store.getSnapshot().find(b => b.id === id2)?.replyState).toBe('sending')
    await store.clearHistory('sess-inflight')
    expect(store.getSnapshot().find(b => b.id === id2)?.replyState).toBe('sending')
    expect(store.getSnapshot().find(b => b.id === id2)?.pendingReply).toBeDefined()

    resolveConfirmError({ kind: 'error', text: '已失效' })
    await confirmPromise2
    unsub2()
    expect(store.getSnapshot().find(b => b.id === id2)?.replyState).toBe('error')
    expect(statesError).not.toContain('cancelled')
  })
})
