import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { AnswerOnlyGuard } from './tool-guard'
import { installFeedbackBridge } from './feedback-bridge'

export interface ChildResult {
  stopReason: string
  output: readonly ContentBlock[]
}

export interface ChildRun {
  result: Promise<ChildResult>
  dispose(): Promise<void>
}

export interface FullContextChildInput {
  ctx: Context
  parent: Agent
  childId: SessionId
  prompt: string
  maxTokens: number
  signal: AbortSignal
  guard: AnswerOnlyGuard
}

type SessionModule = typeof import('@deepseek-ai/dsh-session')
type SubagentModule = typeof import('@deepseek-ai/dsh-subagent')
type LlmModule = typeof import('@deepseek-ai/dsh-llm')

interface FullContextRuntime {
  session: SessionModule
  subagent: SubagentModule
  llm: LlmModule
}

/** 同步判断宿主是否同时具备真实 AgentRegistry 与完整 SubagentRuntime。 */
export function canStartFullContext(ctx: Context): boolean {
  const agents = ctx.get('agents') as { create?: unknown } | undefined
  const subagents = ctx.get('subagents') as {
    capacityOf?: unknown
    resolveName?: unknown
  } | undefined
  return typeof agents?.create === 'function'
    && typeof subagents?.capacityOf === 'function'
    && typeof subagents.resolveName === 'function'
}

let runtimePromise: Promise<FullContextRuntime | undefined> | undefined

/** 旧宿主缺少完整上下文所需的导出时返回 undefined，由调用方回退原 provider 通路。 */
function loadRuntime(): Promise<FullContextRuntime | undefined> {
  runtimePromise ??= Promise.all([
    import('@deepseek-ai/dsh-session'),
    import('@deepseek-ai/dsh-subagent'),
    import('@deepseek-ai/dsh-llm'),
  ]).then(([session, subagent, llm]) => {
    const sessionExports = ['buildForkSeed', 'SessionLogOffset', 'SessionSeq'] as const
    const subagentExports = [
      'appendDelegatedPolicyOverrides',
      'applyChildComposition',
      'captureDelegatedPolicyOverrides',
      'childSessionMeta',
      'finalAssistantOutput',
      'resolveChildAgentOptions',
      'resolveChildDepth',
    ] as const
    if (sessionExports.some(name => typeof (session as Record<string, unknown>)[name] !== 'function')) return undefined
    if (subagentExports.some(name => typeof (subagent as Record<string, unknown>)[name] !== 'function')) return undefined
    if (typeof llm.createUserMessage !== 'function') return undefined
    return { session, subagent, llm }
  }).catch(() => {
    runtimePromise = undefined
    return undefined
  })
  return runtimePromise
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('side question cancelled')
}

function turnEndReason(event: SessionEvent): string {
  return event.type === 'turn/end' ? event.data.reason.kind : 'error'
}

async function collectResult(
  child: Agent,
  stopReason: string,
  finalOutput: SubagentModule['finalAssistantOutput'],
): Promise<ChildResult> {
  await child.whenIdle()
  return { stopReason, output: finalOutput(child.session.ownEvents()) ?? [] }
}

function createRun(
  handle: AgentHandle,
  prompt: string,
  signal: AbortSignal,
  releaseGuard: (() => void) | undefined,
  finalOutput: SubagentModule['finalAssistantOutput'],
  createUserMessage: LlmModule['createUserMessage'],
): ChildRun {
  const child = handle.agent
  let resolveDone!: (result: ChildResult) => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<ChildResult>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  let settled = false
  let stopListening: (() => void) | undefined
  let disposing: Promise<void> | undefined

  const settle = (operation: () => void): void => {
    if (settled) return
    settled = true
    stopListening?.()
    stopListening = undefined
    signal.removeEventListener('abort', onAbort)
    operation()
  }

  const onAbort = (): void => {
    try {
      child.cancel({ kind: 'parent' })
    } catch {
      // The result is already failing; disposal still owns teardown.
    }
    settle(() => rejectDone(abortReason(signal)))
  }

  signal.addEventListener('abort', onAbort, { once: true })
  stopListening = child.ctx.on('session/event', (session, event) => {
    if (session !== child.session || event.type !== 'turn/end') return
    settle(() => {
      void collectResult(child, turnEndReason(event), finalOutput).then(resolveDone, rejectDone)
    })
  })

  try {
    child.followup(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }],
    }))
  } catch (error) {
    settle(() => rejectDone(error))
  }

  if (signal.aborted) onAbort()

  return {
    result: done,
    dispose: () => (disposing ??= (async () => {
      try {
        child.cancel({ kind: 'parent' })
      } catch {
        // Disposal is best-effort; the handle teardown below is authoritative.
      }
      try {
        await child.whenIdle()
      } catch {
        // Teardown still proceeds if the loop's idle wait fails.
      }
      try {
        await handle.dispose()
      } finally {
        releaseGuard?.()
        if (!settled) settle(() => rejectDone(new Error('side question disposed')))
      }
    })()),
  }
}

/**
 * 以父会话完整日志为 seed 建立一次性子 Agent，让宿主的 Agent Loop 负责
 * 组装 system prompt、运行时上下文、消息和工具定义。返回 undefined 表示当前
 * 宿主不具备所需 API，调用方应回退原有 subagent provider。
 */
export async function startFullContextChild(input: FullContextChildInput): Promise<ChildRun | undefined> {
  if (!canStartFullContext(input.ctx)) return undefined
  const runtime = await loadRuntime()
  if (runtime === undefined) return undefined
  const agents = input.ctx.get('agents') as {
    create: (options: unknown) => Promise<AgentHandle>
  }

  const { ctx, parent, signal } = input
  let events: readonly SessionEvent[]
  let seed: readonly SessionEvent[]
  try {
    events = parent.session.snapshotEvents()
    if (events.length === 0) return undefined
    seed = runtime.session.buildForkSeed(events, runtime.session.SessionSeq(events.length - 1))
  } catch (error) {
    ctx.logger?.warn?.(error)
    return undefined
  }

  const {
    appendDelegatedPolicyOverrides,
    applyChildComposition,
    captureDelegatedPolicyOverrides,
    childSessionMeta,
    finalAssistantOutput,
    resolveChildAgentOptions,
    resolveChildDepth,
  } = runtime.subagent
  const delegatedPolicies = captureDelegatedPolicyOverrides(parent)
  const childDepth = resolveChildDepth(parent, undefined)
  const agentOptions = resolveChildAgentOptions(parent, { maxTokens: input.maxTokens }, childDepth)
  const inheritedEventCount = runtime.session.SessionLogOffset(events.length)
  const cwd = parent.session.header.cwd
  const releaseGuard = input.guard.ownId?.(input.childId)

  let handle: AgentHandle
  try {
    handle = await agents.create({
      sessionId: input.childId,
      meta: {
        ...childSessionMeta(parent, childDepth),
        isSeeded: true,
      },
      seed,
      inheritedEventCount,
      parentSource: { sessionId: parent.id, endSeq: inheritedEventCount },
      agentOptions,
      signal,
      setup: async (childCtx: Context, child: Agent) => {
        await applyChildComposition(childCtx, parent, {})
        input.guard.own?.(child)
        childCtx.tools.guard(input.guard)
        installFeedbackBridge(childCtx, child, parent)
        appendDelegatedPolicyOverrides(child.session, delegatedPolicies)
        if (cwd !== undefined) {
          const workingDirectory = childCtx.get('workingDirectory') as {
            set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
          } | undefined
          if (workingDirectory !== undefined) await workingDirectory.set(child, cwd, signal)
        }
      },
    } as never)
  } catch (error) {
    releaseGuard?.()
    throw error
  }

  return createRun(handle, input.prompt, signal, releaseGuard, finalAssistantOutput, runtime.llm.createUserMessage)
}
