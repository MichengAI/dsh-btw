import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { AnswerOnlyGuard } from './tool-guard'
import { installFeedbackBridge, type CreateUserMessageFn, type StagedReplyRequest } from './feedback-bridge'

export const FULL_CONTEXT_EXTERNAL_PROVIDER = 'michengai-btw-live-fork'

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
  label: string
  prompt: string
  maxTokens: number
  signal: AbortSignal
  guard: AnswerOnlyGuard
  replyTarget: string
  replyField?: 'agent' | 'agent_id'
  allowedTools?: () => readonly string[]
  stageReply: (request: StagedReplyRequest) => boolean
  resolveParent?: () => Agent | undefined
}

interface PendingFullContextLaunch {
  readonly input: FullContextChildInput
  readonly events: readonly SessionEvent[]
  readonly seed: readonly SessionEvent[]
  readonly runtime: FullContextRuntime
}

const pendingLaunches = new WeakMap<object, PendingFullContextLaunch>()

type SessionModule = typeof import('@deepseek-ai/dsh-session')
type SubagentModule = typeof import('@deepseek-ai/dsh-subagent')
type LlmModule = typeof import('@deepseek-ai/dsh-llm')

interface FullContextRuntime {
  session: SessionModule
  subagent: SubagentModule
  llm: LlmModule
}

/** 判断父会话事件流尾部是否存在尚未以 `turn/end` 收尾的开放 turn。 */
export function hasOpenTurnEvents(events: readonly { type?: string }[]): boolean {
  let open = false
  for (const event of events) {
    if (event?.type === 'turn/start') open = true
    else if (event?.type === 'turn/end') open = false
  }
  return open
}

/** 同步判断宿主是否同时具备真实 AgentRegistry 与完整 SubagentRuntime。 */
export function canStartFullContext(ctx: Context): boolean {
  const agents = ctx.get('agents') as { create?: unknown; createFromData?: unknown } | undefined
  const subagents = ctx.get('subagents') as {
    capacityOf?: unknown
    resolveName?: unknown
    startActivation?: unknown
  } | undefined
  return (typeof agents?.createFromData === 'function' || typeof agents?.create === 'function')
    && typeof subagents?.capacityOf === 'function'
    && typeof subagents.resolveName === 'function'
    && typeof subagents.startActivation === 'function'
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
  cleanups: readonly (() => void | Promise<void>)[],
  finalOutput: SubagentModule['finalAssistantOutput'],
  createUserMessage: LlmModule['createUserMessage'],
): ChildRun & { id: SessionId } {
  const child = handle.agent
  let resolveDone!: (result: ChildResult) => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<ChildResult>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  let settled = false
  let cleaned = false
  let stopListening: (() => void) | undefined
  let disposing: Promise<void> | undefined

  const runCleanups = async () => {
    if (cleaned) return
    cleaned = true
    for (const cleanup of cleanups) {
      try { await cleanup() } catch { /* 清理尽力执行，避免遮蔽主错误 */ }
    }
  }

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
      // 已在终止路径中，实际释放仍由 dispose() 承担。
    }
    // dsh-subagent 的 external finishDisposal 会 await run.result；取消时以 aborted 结果收口，
    // 避免父树 drainDescendants 把正常取消误报为 ACTIVATION_TEARDOWN_FAILED。
    settle(() => resolveDone({ stopReason: 'aborted', output: [] }))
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
    id: child.id,
    result: done,
    dispose: () => (disposing ??= (async () => {
      try {
        child.cancel({ kind: 'parent' })
      } catch {
        // 取消尽力而为，句柄销毁才是最终收口。
      }
      try {
        await child.whenIdle()
      } catch {
        // 即使 loop idle 等待异常也继续释放句柄。
      }
      try {
        await handle.dispose()
      } finally {
        await runCleanups()
        if (!settled) settle(() => resolveDone({ stopReason: 'aborted', output: [] }))
      }
    })()),
  }
}

function unauthorizedError(message: string): Error {
  const error = new Error(message) as Error & { code?: string }
  error.name = 'SubagentError'
  error.code = 'UNAUTHORIZED'
  return error
}

function isEmptyPlainArgs(args: unknown): boolean {
  if (args === undefined) return true
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
  return Object.keys(args).length === 0
}

/**
 * 仅在官方 `list_agents` 对当前子作用域可见（预设未屏蔽）、且用户旁问白名单显式放行时，
 * 在 `childCtx` 自身工具层安装只读 `list_agents` 桥接：
 * - 不修改父级或全局工具定义；
 * - 完整保留原工具 `parameters` / `output` / `render`，不破坏主会话 prompt cache 前缀；
 * - 不伪造 `exec.agent` 或读写宿主私有表，仅通过公开只读 `subagents` 服务查询直接父代理所属协作树与容量；
 * - 任何非该子代理的调用直接委托原工具执行，避免权限外溢。
 */
function installListAgentsBridge(
  childCtx: Context,
  child: Agent,
  parent: Agent,
  rootAgentName: string,
  allowedTools: (() => readonly string[]) | undefined,
  resolveParent: (() => Agent | undefined) | undefined,
): { release: () => void; available: boolean } | undefined {
  if (!allowedTools?.().includes('list_agents')) return undefined
  const tools = childCtx.tools as unknown as {
    get?(name: string, scope?: unknown): {
      name: string
      execute(args: unknown, exec: { agent?: Agent; signal?: AbortSignal }): Promise<unknown>
      [key: string]: unknown
    } | undefined
    register?(tool: unknown): () => void
  } | undefined
  if (typeof tools?.get !== 'function' || typeof tools.register !== 'function') return undefined
  // 严格按 child 与 parent 双作用域读取可见性，绝不回退 unscoped tools.get，确保 preset 与 parent restrict 均生效。
  const original = tools.get('list_agents', child)
  if (!original || typeof original.execute !== 'function') return undefined
  const parentTools = (parent.ctx as { tools?: { get?(name: string, scope?: unknown): unknown } } | undefined)?.tools
  if (typeof parentTools?.get === 'function' && parentTools.get('list_agents', parent) === undefined) {
    // 启动前父会话已 restrict list_agents 时挂载轻量拒绝包装：
    // 保留原工具 schema 与 render（不污染父作用域与工具列表），阻止穿透至官方工具暴露内部错误。
    const denied = {
      ...original,
      async execute(args: unknown, exec: { agent?: Agent; signal?: AbortSignal }) {
        if (exec.agent !== child) {
          return original.execute(args, exec)
        }
        if (exec.signal?.aborted) throw abortReason(exec.signal)
        throw unauthorizedError('list_agents is restricted for the parent session')
      },
    }
    return {
      release: tools.register(denied),
      available: false,
    }
  }

  const subagents = childCtx.get('subagents') as {
    rootOf?: (caller: Agent) => Agent
    listDescendants?: (rootId: SessionId, signal?: AbortSignal) => Promise<readonly {
      id: SessionId
      path?: string
      kind?: string
      reason?: string
      mode?: string
      label?: string
    }[]>
    capacityOf?: (caller: Agent) => { running: number; limit: number }
  } | undefined
  const agents = childCtx.get('agents') as {
    get?: (id: SessionId) => { status?: string } | undefined
  } | undefined
  if (
    typeof subagents?.rootOf !== 'function'
    || typeof subagents.listDescendants !== 'function'
    || typeof subagents.capacityOf !== 'function'
    || typeof agents?.get !== 'function'
  ) {
    return undefined
  }

  const statusOf = (id: SessionId): 'running' | 'inactive' => (
    agents.get!(id)?.status === 'running' ? 'running' : 'inactive'
  )

  const wrapped = {
    ...original,
    async execute(args: unknown, exec: { agent?: Agent; signal?: AbortSignal }) {
      if (exec.agent !== child) {
        return original.execute(args, exec)
      }
      if (exec.signal?.aborted) throw abortReason(exec.signal)
      if (!allowedTools().includes('list_agents')) {
        throw unauthorizedError('list_agents is not enabled for this side question')
      }
      if (!isEmptyPlainArgs(args)) {
        throw new Error('list_agents accepts no arguments')
      }
      const liveParent = resolveParent ? resolveParent() : parent
      if (!liveParent || agents.get!(liveParent.id) !== (liveParent as unknown)) {
        throw unauthorizedError('subagent tree root is unavailable')
      }
      const liveParentTools = (liveParent.ctx as { tools?: { get?(name: string, scope?: unknown): unknown } } | undefined)?.tools
      if (typeof liveParentTools?.get === 'function' && liveParentTools.get('list_agents', liveParent) === undefined) {
        throw unauthorizedError('list_agents is restricted for the parent session')
      }
      const root = subagents.rootOf!(liveParent)
      const entries = await subagents.listDescendants!(root.id, exec.signal)
      const capacity = subagents.capacityOf!(liveParent)
      const projected = entries
        .map(entry => {
          const name = entry.path ?? entry.id
          if (entry.kind === 'diagnostic') {
            return { name, status: entry.reason }
          }
          if (entry.mode !== 'continuable') return undefined
          return { name, status: statusOf(entry.id), description: entry.label }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      return {
        ...capacity,
        agents: [
          { name: rootAgentName, status: statusOf(root.id), description: 'root agent' },
          ...projected,
        ],
      }
    },
  }

  return {
    release: tools.register(wrapped),
    available: true,
  }
}

/**
 * 在 childCtx 作用域内通过宿主公开 `systemPrompt.context` API 覆盖 `subagent:identity`，
 * 仅作用于该旁问子 Agent，避免全局 `dsh-tool-subagent-control` 注入
 * `"Your subagent tree root is unavailable"` 与待确认回传指引冲突。
 */
function shadowChildIdentityContext(
  childCtx: Context,
  options: {
    replyTarget: string
    replyField: 'agent' | 'agent_id'
    replyAvailable: () => boolean
    listAgentsAvailable: () => boolean
  },
): (() => void) | undefined {
  const systemPrompt = childCtx.get('systemPrompt') as {
    context?: (entry: {
      name: string
      order: number
      required?: boolean
      interpolate?: boolean
      text: () => string
    }) => () => void
    getContextOrder?: (name: string) => number
  } | undefined
  if (typeof systemPrompt?.context !== 'function' || typeof systemPrompt.getContextOrder !== 'function') {
    return undefined
  }
  const order = systemPrompt.getContextOrder('SUBAGENT_DELEGATION')
  if (!Number.isFinite(order)) return undefined
  const targetJson = JSON.stringify(options.replyTarget)
  return systemPrompt.context({
    name: 'subagent:identity',
    order,
    required: true,
    interpolate: false,
    text: () => [
      `You are a one-shot side-question subagent delegated by ${targetJson}.`,
      'Your answer stays in the side-question bubble by default.',
      options.replyAvailable()
        ? `Only when the user explicitly asks in the current side question to send the answer back to the direct parent session, call send_message({ ${options.replyField}: ${targetJson}, message: "..." }) to stage a preview for user confirmation. Calling it does NOT send immediately; do not claim it was already sent.`
        : 'Returning messages to the parent session (send_message) is unavailable for this side question.',
      options.listAgentsAvailable()
        ? 'Use list_agents({}) to inspect your collaboration tree and shared subagent capacity.'
        : 'Collaboration discovery (list_agents) is disabled for this one-shot side question.',
    ].join('\n'),
  })
}

async function launchManagedChild(
  launch: PendingFullContextLaunch,
  managedSignal: AbortSignal,
): Promise<ChildRun & { id: SessionId }> {
  const { input, events, seed, runtime } = launch
  const { ctx, parent } = input
  const agents = ctx.get('agents') as {
    create?: (options: unknown) => Promise<AgentHandle>
    createFromData?: (data: unknown, options: unknown) => Promise<AgentHandle>
  }
  const subagents = ctx.get('subagents') as {
    resolveMaxDepth?: (configured?: undefined) => number | undefined
  } | undefined

  const {
    appendDelegatedPolicyOverrides,
    applyChildComposition,
    captureDelegatedPolicyOverrides,
    childSessionMeta,
    finalAssistantOutput,
    resolveChildAgentOptions,
    resolveChildDepth,
    snapshotSubagentDescriptor,
    ROOT_AGENT_NAME,
  } = runtime.subagent as SubagentModule & {
    snapshotSubagentDescriptor?: (spec: { mode: 'one-shot'; provider: string; label: string }) => unknown
    ROOT_AGENT_NAME?: unknown
  }
  const rootAgentName = typeof ROOT_AGENT_NAME === 'string' && ROOT_AGENT_NAME.length > 0 ? ROOT_AGENT_NAME : 'lead'

  managedSignal.throwIfAborted()

  // startExternal 不会自行校验 maxDepth，必须显式调用官方 resolveChildDepth 与宿主配置上限对齐。
  const maxDepth = typeof subagents?.resolveMaxDepth === 'function'
    ? subagents.resolveMaxDepth(undefined)
    : undefined
  const childDepth = resolveChildDepth(parent, maxDepth)
  const delegatedPolicies = captureDelegatedPolicyOverrides(parent)
  const agentOptions = resolveChildAgentOptions(parent, { maxTokens: input.maxTokens }, childDepth)
  const inheritedEventCount = runtime.session.SessionLogOffset(events.length)
  const cwd = parent.session.header.cwd
  const releaseGuard = input.guard.ownId?.(input.childId)

  let releaseIdentityOverride: (() => void) | undefined
  let releaseDenyReply: (() => void) | undefined
  let releaseChildGuard: (() => void | Promise<void>) | undefined
  let releaseFeedbackBridge: (() => void) | undefined
  let releaseListAgentsBridge: (() => void) | undefined
  let listAgentsBridgeAvailable = false
  let bridgeRegisterError: unknown
  let parentDisposed = false
  let activeRun: (ChildRun & { id: SessionId }) | undefined

  const localController = new AbortController()
  const onParentSignalAbort = () => localController.abort(abortReason(managedSignal))
  if (managedSignal.aborted) onParentSignalAbort()
  else managedSignal.addEventListener('abort', onParentSignalAbort, { once: true })

  // 即使宿主未调用 drainDescendants 而直接销毁 parent，也联动终止并释放子代理及其 guard/bridge。
  const stopParentWatch = ctx.on('agent/disposed', ({ agent }) => {
    if (agent !== parent && agent.id !== parent.id) return
    parentDisposed = true
    localController.abort(new Error('parent session disposed'))
    if (activeRun) void activeRun.dispose()
  })

  const cleanupSetup = async () => {
    managedSignal.removeEventListener('abort', onParentSignalAbort)
    try { stopParentWatch() } catch { /* ignore */ }
    try { releaseIdentityOverride?.() } finally { releaseIdentityOverride = undefined }
    try { releaseListAgentsBridge?.() } finally { releaseListAgentsBridge = undefined }
    try { releaseFeedbackBridge?.() } finally { releaseFeedbackBridge = undefined }
    try { releaseDenyReply?.() } finally { releaseDenyReply = undefined }
    try { await releaseChildGuard?.() } finally { releaseChildGuard = undefined }
    releaseGuard?.()
  }

  // 0.4.0-alpha.1 起 agents.create() 拒绝非空 seed/inheritedEventCount/parentSource/meta.isSeeded，
  // 需改走 parent.session.readonlyView().fork() + agents.createFromData()；
  // 0.3.x 仍保持原 agents.create() 直建路径以维持老代兼容与既有测试契约。
  const parentView = typeof (parent.session as { readonlyView?: () => { fork?: unknown } }).readonlyView === 'function'
    ? (parent.session as { readonlyView: () => { fork?: (id: SessionId, options: unknown) => Promise<unknown> } }).readonlyView()
    : undefined
  const useForkData = appendDelegatedPolicyOverrides.length >= 3
    && typeof agents.createFromData === 'function'
    && typeof parentView?.fork === 'function'

  const setup = async (childCtx: Context, child: Agent) => {
    await applyChildComposition(childCtx, parent, {})
    // fork 出的子会话可能继承父会话已记录的排队输入（inbox 事件）；
    // 与官方 SubagentRuntime 一致在 setup 期清空子代理 inbox（0.3.x 与 0.4.x 均受影响），
    // 防止父级待处理输入混入一次性旁问。
    if (typeof child.inbox?.clear === 'function') {
      child.inbox.clear()
    }
    if (typeof snapshotSubagentDescriptor === 'function') {
      try {
        ;(child.session.append as (type: string, data: unknown) => unknown)('subagent/descriptor', snapshotSubagentDescriptor({
          mode: 'one-shot',
          provider: FULL_CONTEXT_EXTERNAL_PROVIDER,
          label: input.label,
        }))
      } catch {
        // 仅作元数据补充；不支持时不影响核心隔离。
      }
    }
    input.guard.own?.(child)
    releaseChildGuard = childCtx.tools.guard(input.guard)
    try {
      releaseFeedbackBridge = installFeedbackBridge(
        childCtx,
        child,
        parent,
        runtime.llm.createUserMessage as unknown as CreateUserMessageFn,
        input.label,
        {
          target: input.replyTarget,
          stage: input.stageReply,
          resolveParent: input.resolveParent,
        },
      )
    } catch (error) {
      // 注册冲突等硬错误不得静默吞掉或回退到普通旁问。
      bridgeRegisterError = error
      throw error
    }
    if (releaseFeedbackBridge === undefined) {
      releaseDenyReply = input.guard.denyReply(input.childId)
    }
    try {
      const listAgentsBridge = installListAgentsBridge(
        childCtx,
        child,
        parent,
        rootAgentName,
        input.allowedTools,
        input.resolveParent,
      )
      releaseListAgentsBridge = listAgentsBridge?.release
      listAgentsBridgeAvailable = listAgentsBridge?.available === true
    } catch (error) {
      bridgeRegisterError = error
      throw error
    }
    try {
      releaseIdentityOverride = shadowChildIdentityContext(childCtx, {
        replyTarget: input.replyTarget,
        replyField: input.replyField ?? 'agent',
        replyAvailable: () => releaseFeedbackBridge !== undefined,
        listAgentsAvailable: () => listAgentsBridgeAvailable && (input.allowedTools?.().includes('list_agents') ?? false),
      })
    } catch {
      // 旧版/极简宿主缺少上下文覆写能力时不阻断启动。
    }
    // 0.4.0-alpha.1 起 appendDelegatedPolicyOverrides 新增首个 childCtx 参数（3 参）；0.3.x 为 2 参。
    if (appendDelegatedPolicyOverrides.length >= 3) {
      ;(appendDelegatedPolicyOverrides as (ctx: Context, session: Agent['session'], overrides: unknown) => void)(childCtx, child.session, delegatedPolicies)
    } else {
      ;(appendDelegatedPolicyOverrides as unknown as (session: Agent['session'], overrides: unknown) => void)(child.session, delegatedPolicies)
    }
    if (cwd !== undefined) {
      const workingDirectory = childCtx.get('workingDirectory') as {
        set(agent: Agent, path: string, signal?: AbortSignal, host?: unknown): Promise<string>
      } | undefined
      if (workingDirectory !== undefined) {
        const delegatedHost = (delegatedPolicies as { execHosts?: { host?: unknown } }).execHosts?.host
        if (delegatedHost !== undefined) {
          await workingDirectory.set(child, cwd, localController.signal, delegatedHost)
        } else {
          await workingDirectory.set(child, cwd, localController.signal)
        }
      }
    }
    localController.signal.throwIfAborted()
  }

  let handle: AgentHandle
  try {
    if (useForkData) {
      const boundary = runtime.session.SessionSeq(events.length - 1)
      const data = await parentView!.fork!(input.childId, {
        at: boundary,
        meta: childSessionMeta(parent, childDepth),
        signal: localController.signal,
      })
      handle = await agents.createFromData!(data, {
        agentOptions,
        signal: localController.signal,
        setup,
      })
    } else {
      if (typeof agents.create !== 'function') {
        throw new Error('host agents service exposes neither createFromData+fork nor create')
      }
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
        signal: localController.signal,
        setup,
      } as never)
    }
  } catch (error) {
    await cleanupSetup()
    if (bridgeRegisterError !== undefined) throw bridgeRegisterError
    throw error
  }

  if (parentDisposed || localController.signal.aborted) {
    try { await handle.dispose() } finally { await cleanupSetup() }
    throw abortReason(localController.signal)
  }

  activeRun = createRun(
    handle,
    input.prompt,
    localController.signal,
    [cleanupSetup],
    finalAssistantOutput,
    runtime.llm.createUserMessage,
  )
  return activeRun
}

/**
 * 构造基于公开 `subagents.startActivation`（external provider）的完整上下文运行 provider。
 * 与官方子代理共享同一套容量池（maxActiveSubagents）、父树 drainDescendants 与生命周期追踪。
 */
export function createFullContextExternalProvider() {
  return {
    name: FULL_CONTEXT_EXTERNAL_PROVIDER,
    capabilities: {
      agentOptions: true,
      agentPreset: false,
      depthLimit: true,
    },
    inheritsParentContext: true,
    async start(request: { prompt: readonly unknown[]; signal: AbortSignal }) {
      const launch = pendingLaunches.get(request.prompt)
      if (!launch) {
        throw new Error('missing launch context for full-context side-question provider')
      }
      pendingLaunches.delete(request.prompt)
      const managed = await launchManagedChild(launch, request.signal)
      // dsh-subagent 的 external 分支会断言 run.id 未出现在 agents/sessions 表中；
      // 传入独立托管 run id 避免与已创建的子 Agent 自身 sessionId 冲突。
      return {
        id: `${managed.id}-run`,
        result: managed.result,
        dispose: managed.dispose,
      }
    },
  }
}

/**
 * 仅在 0.3.x 宿主存在进行中轮次（open turn）时调用：
 * 通过官方 `subagents.startActivation`（external provider）托管创建一次性子 Agent，
 * 以父会话完整快照构造 forked seed（不重放在途工具调用）。
 * - 返回 `undefined`：仅表示当前宿主不具备条件或无需直建（且未取消），调用方应以**全新 childId** 安全回退原 provider 通路；
 * - 抛错：取消、容量耗尽、深度超限、权限/排水或反馈桥注册冲突等硬错误，调用方必须安全终止、禁止回退绕过。
 */
export async function startFullContextChild(input: FullContextChildInput): Promise<ChildRun | undefined> {
  if (input.signal.aborted) throw abortReason(input.signal)
  if (!canStartFullContext(input.ctx)) return undefined
  const subagents = input.ctx.get('subagents') as {
    getProvider?: (name: string) => unknown
    startActivation?: (spec: unknown) => Promise<{
      result: Promise<ChildResult>
      dispose(): Promise<void>
    }>
  } | undefined
  if (typeof subagents?.getProvider !== 'function' || typeof subagents.startActivation !== 'function') return undefined
  if (subagents.getProvider(FULL_CONTEXT_EXTERNAL_PROVIDER) === undefined) return undefined

  const runtime = await loadRuntime()
  if (input.signal.aborted) throw abortReason(input.signal)
  if (runtime === undefined) return undefined

  let events: readonly SessionEvent[]
  let seed: readonly SessionEvent[]
  try {
    events = input.parent.session.snapshotEvents()
    if (events.length === 0 || !hasOpenTurnEvents(events)) return undefined
    seed = runtime.session.buildForkSeed(events, runtime.session.SessionSeq(events.length - 1))
  } catch (error) {
    if (input.signal.aborted) throw abortReason(input.signal)
    input.ctx.logger?.warn?.(error)
    return undefined
  }
  if (input.signal.aborted) throw abortReason(input.signal)

  const promptBlocks = [{ type: 'text', text: input.prompt }]
  pendingLaunches.set(promptBlocks, { input, events, seed, runtime })
  try {
    const activation = await subagents.startActivation({
      provider: FULL_CONTEXT_EXTERNAL_PROVIDER,
      label: input.label,
      parent: input.parent,
      agentOptions: { maxTokens: input.maxTokens },
      prompt: promptBlocks,
      signal: input.signal,
      delivery: 'caller',
    })
    return {
      result: activation.result,
      dispose: () => activation.dispose(),
    }
  } catch (error) {
    pendingLaunches.delete(promptBlocks)
    // setup 失败（取消、容量耗尽、权限/反馈桥注册冲突等）不静默回退绕过安全约束。
    throw error
  } finally {
    pendingLaunches.delete(promptBlocks)
  }
}
