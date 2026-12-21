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
import { expect, it } from 'vitest'
import * as sourcePlugin from '../src/index'
import { RUN_COMMAND } from '../src/shared'
import { setupHostSession, setupHostTools } from './host-tools-fixture'

class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

it('父会话正在执行工具时，旁问通过 Agent Loop 继承完整历史与当前轮次', async () => {
  const ctx = new Context()
  try {
    new MemoryWorkingDirectory(ctx)
    await setupHostSession(ctx as any)
    for (const service of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) {
      await ctx.plugin(service).await()
    }
    await setupHostTools(ctx as any)
    await ctx.plugin(AgentLoop).await()
    await ctx.plugin(SubagentRuntime).await()
    await ctx.plugin(Fork, { providerName: 'fork' }).await()

    const requests: GenerateOptions[] = []
    let parentId = ''
    let parentStep = 0
    let asked = false
    let btwResult: any
    let childMessages: readonly unknown[] | undefined

    class Adapter extends LlmAdapter {
      async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
      async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(options)
        if (options.sessionId === parentId) {
          parentStep++
          if (parentStep === 1) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '第一轮完成' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (parentStep === 2) {
            const id = ToolCallId('call-slow-1')
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id, name: 'slow_tool', argumentsDelta: '{}' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_tool', arguments: '{}' } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '主任务完成' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        childMessages = options.messages
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '旁问回答' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['test'], new Adapter())

    let parent: any
    ctx.tools.register({
      name: 'slow_tool',
      description: '慢工具',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (value: unknown) => [{ type: 'text', text: String(value) }] },
      execute: async () => {
        asked = true
        btwResult = await ctx.commands.execute(
          parent,
          `/${RUN_COMMAND} ${JSON.stringify({ id: 'full-context-01', question: '现在在做什么？' })}`,
          [],
          new AbortController().signal,
        )
        return '慢工具完成'
      },
    })

    await ctx.plugin(sourcePlugin).await()
    parent = await ctx.agentLoop.create(SessionId('btw-full-context-parent'), { provider: 'test', model: 'test' }, { cwd: process.cwd() })
    parentId = parent.id
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮结论：保留完整历史' }] }))
    await parent.whenIdle()
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮请调用慢工具' }] }))
    await parent.whenIdle()

    expect(asked).toBe(true)
    expect(btwResult?.result).toMatchObject({ kind: 'success', text: '旁问回答' })
    expect(childMessages).toBeDefined()
    const dumped = JSON.stringify(childMessages)
    expect(dumped).toContain('第一轮结论：保留完整历史')
    expect(dumped).toContain('第二轮请调用慢工具')
    expect(dumped).toContain('slow_tool')
    expect(dumped).toContain('inherited by this branch')
    expect(dumped).toContain('现在在做什么')
    // 完整 seed 不应再走旧的 4k 只读参考文本通路。
    expect(dumped).not.toContain('still-running turn')

    const childRequest = requests.at(-1)!
    const parentRequest = requests.findLast((request, index) => index < requests.length - 1 && request.sessionId === parentId)!
    expect(JSON.stringify(childRequest.tools ?? [])).toBe(JSON.stringify(parentRequest.tools ?? []))
    expect(JSON.stringify(childRequest.messages[0])).toBe(JSON.stringify(parentRequest.messages[0]))
  } finally {
    await ctx.fiber.dispose()
  }
}, 20_000)
