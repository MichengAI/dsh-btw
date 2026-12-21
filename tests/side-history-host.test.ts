import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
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

// 仅模型输出可控；AgentLoop、fork、命令与生命周期均使用真实宿主。
class HistoryAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  parentId = ''
  sideCalls = 0
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const text = options.sessionId === this.parentId
      ? '主任务背景已确认'
      : ++this.sideCalls === 1 ? '第一次旁问答案' : '第二次旁问答案'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

// alpha.3+：SubagentRuntime / 本地 fork 依赖 workingDirectory（ensure/set）。
class MemoryWorkingDirectory extends Service {
  constructor(ctx: Context) { super(ctx, 'workingDirectory') }
  get(session: { header: { cwd?: string } }) { return session.header.cwd }
  async ensure(agent: { session: { header: { cwd?: string } } }) { return agent.session.header.cwd ?? process.cwd() }
  async set(_agent: unknown, path: string) { return path }
}

it('真实宿主下连续旁问携带上一组问答，且不写入主会话', async () => {
  const ctx = new Context()
  try {
    new MemoryWorkingDirectory(ctx)
    await setupHostSession(ctx as any)
    for (const service of [LlmRuntime, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry, CommandRuntime]) await ctx.plugin(service).await()
    await setupHostTools(ctx as any)
    await ctx.plugin(AgentLoop).await()
    await ctx.plugin(SubagentRuntime).await()
    await ctx.plugin(Fork, { providerName: 'fork' }).await()

    const adapter = new HistoryAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const parent = await ctx.agentLoop.create(SessionId('btw-history-parent'), { provider: 'test', model: 'test' }, { cwd: process.cwd() })
    adapter.parentId = parent.id
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '主任务背景' }] }))
    await parent.whenIdle()

    const plugin = ctx.plugin(sourcePlugin)
    await plugin.await()
    const execute = (line: string) => ctx.commands.execute(parent, line, [], new AbortController().signal)

    const first = await execute(`/${RUN_COMMAND} ${JSON.stringify({ id: 'history-req-01', question: '第一次旁问的问题' })}`)
    expect(first?.result).toMatchObject({ kind: 'success', text: '第一次旁问答案' })
    const second = await execute(`/${RUN_COMMAND} ${JSON.stringify({ id: 'history-req-02', question: '第二次旁问的问题' })}`)
    expect(second?.result).toMatchObject({ kind: 'success', text: '第二次旁问答案' })

    const childRequests = adapter.requests.filter(request => request.sessionId !== adapter.parentId)
    expect(childRequests).toHaveLength(2)
    const [firstRequest, secondRequest] = childRequests
    expect(JSON.stringify(firstRequest!.messages)).not.toContain('<side-question-history>')
    expect(JSON.stringify(firstRequest!.messages)).toContain('第一次旁问的问题')

    const parentMessages = parent.session.deriveMessages()
    expect(parentMessages.length).toBeGreaterThan(1)
    for (const [index, message] of parentMessages.entries()) {
      expect(JSON.stringify(secondRequest!.messages[index])).toBe(JSON.stringify(message))
    }
    const historyIndex = secondRequest!.messages.findIndex(message => JSON.stringify(message).includes('<side-question-history>'))
    expect(historyIndex).toBeGreaterThanOrEqual(parentMessages.length)
    const beforeHistory = JSON.stringify(secondRequest!.messages.slice(0, historyIndex))
    expect(beforeHistory).not.toContain('第一次旁问的问题')
    expect(beforeHistory).not.toContain('第一次旁问答案')

    const historyText = JSON.stringify(secondRequest!.messages[historyIndex])
    expect(historyText).toContain('<side-question-history>')
    expect(historyText).toContain('第一次旁问的问题')
    expect(historyText).toContain('第一次旁问答案')
    expect(historyText).toContain('第二次旁问的问题')
    expect(historyText.indexOf('<side-question-history>')).toBeLessThan(historyText.indexOf('第二次旁问的问题'))

    const parentText = JSON.stringify(parentMessages)
    expect(parentText).toContain('主任务背景')
    expect(parentText).not.toContain('第一次旁问的问题')
    expect(parentText).not.toContain('第一次旁问答案')
    expect(parentText).not.toContain('第二次旁问的问题')
    expect(parentText).not.toContain('第二次旁问答案')
    expect(parentText).not.toContain('<side-question-history>')

    await plugin.dispose()
  } finally { await ctx.fiber.dispose() }
}, 15_000)
