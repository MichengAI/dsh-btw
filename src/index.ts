import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import { CLEAR_HISTORY_COMMAND, CLOSE_COMMAND, HISTORY_COMMAND, HISTORY_ROUTE_PATH, JOB_ROUTE_PATH, MAX_QUESTION_LENGTH, parsePendingReplyPreviewRequest, parseReplyAction, parseRequest, PENDING_REPLY_ROUTE_PATH, questionWithReference, QUERY_COMMAND, REPLY_CANCEL_COMMAND, REPLY_CONFIRM_COMMAND, RUN_COMMAND } from './shared'
import { SIDE_MAX_OUTPUT_TOKENS } from './limits'
import { DEFAULT_TIMEOUT_MS, SideJobs } from './server/jobs'
import {
  createAnswerOnlyGuard,
  identityOfFromContext,
  parentNameOfFromContext,
  type SubagentMemberNamesLike,
} from './server/tool-guard'
import { readSettings } from './server/settings'
import { translate } from './locales'
import { hideInternalCommands } from './server/command-visibility'
import { CONTEXT_INCLUSIVE_FORK_PROVIDER, OPEN_TURN_DIGEST_HEADING, buildOpenTurnDigest, createContextInclusiveForkProvider } from './server/inflight-seed'
import { formatSideHistory } from './server/side-history'
import {
  canStartFullContext,
  createFullContextExternalProvider,
  FULL_CONTEXT_EXTERNAL_PROVIDER,
  hasOpenTurnEvents,
  startFullContextChild,
} from './server/full-context-child'
import { installFeedbackBridge, type CreateUserMessageFn } from './server/feedback-bridge'

let cachedCreateUserMessage: CreateUserMessageFn | undefined
let createUserMessagePromise: Promise<CreateUserMessageFn | undefined> | undefined

/** 动态探测宿主 `@deepseek-ai/dsh-llm` 的 createUserMessage；严禁顶层静态导入破坏老宿主降级。 */
function loadCreateUserMessage(): Promise<CreateUserMessageFn | undefined> {
  if (cachedCreateUserMessage !== undefined) return Promise.resolve(cachedCreateUserMessage)
  createUserMessagePromise ??= import('@deepseek-ai/dsh-llm')
    .then(mod => {
      const fn = typeof (mod as { createUserMessage?: unknown }).createUserMessage === 'function'
        ? (mod as unknown as { createUserMessage: CreateUserMessageFn }).createUserMessage
        : undefined
      if (fn) cachedCreateUserMessage = fn
      return fn
    })
    .catch(() => {
      createUserMessagePromise = undefined
      return undefined
    })
  return createUserMessagePromise
}

/** 统一组装各通路旁问提示词：历史块始终放在父会话消息之后、当前提问之前。 */
function buildSidePrompt(parts: {
  prefix: string
  permissions: string
  replyHint: string
  historyBlock: string
  openTurnBlock: string
  question: string
}): string {
  return `${parts.prefix}${parts.permissions}${parts.replyHint}${parts.openTurnBlock}${parts.historyBlock}\n\n${parts.question}`
}

export const name = 'michengai-btw'
export const inject = ['commands', 'subagents', 'tools']
export { Config } from './server/settings'

interface GuardedAgent {
  ctx?: {
    tools: {
      guard(guard: ReturnType<typeof createAnswerOnlyGuard>): () => void | Promise<void>
    }
  }
}

/** 宿主代际无法判定时的告警开关：进程内只提示一次，避免每条旁问都刷日志。 */
let warnedUnknownHostGeneration = false

/** 宿主命令只负责接入与身份绑定，不创建 HTTP 或持久侧聊接口。 */
export function apply(ctx: Context, config?: unknown): void {
  void loadCreateUserMessage()
  ctx.effect(() => hideInternalCommands(ctx.commands))
  const labels = new Set<string>()
  // 配置每读一次都重新解包：设置面板改完立即对下一次旁问生效，不需要重载插件。
  const settingsNow = () => readSettings(config)
  // 保护挂在子代理自己的上下文上，随子代理释放，不借用宿主根 fiber。
  // dsh-tui 会拒绝插件激活期间的 root.effect / root.events。
  const protection = createAnswerOnlyGuard(
    labels,
    identityOfFromContext(ctx),
    () => settingsNow().allowedTools,
    parentNameOfFromContext(ctx),
  )
  const releasePluginGuard = ctx.tools.guard(protection)
  // 注册上下文完整版 fork provider：让旁问种子包含主会话当前尚未完成的 step。
  // 旧宿主若不支持自定义 provider，或注册失败，则安全回退到官方 `fork`（只含已完成轮次）。
  // 0.3.0-alpha.1 起宿主移除了 `prepareContinuable()`，改由 provider 声明 `continuable: true`
  // 让 subagent 管理器自行选历史；provider 侧已同时声明两套接口，这里无需分流。
  let sideAskProviderName = 'fork'
  ctx.effect(() => {
    const subagents = ctx.subagents as unknown as {
      registerProvider?: (provider: unknown) => () => void
      getProvider?: (providerName: string) => unknown
    }
    if (typeof subagents.registerProvider !== 'function') return () => {}
    if (typeof subagents.getProvider === 'function' && subagents.getProvider(CONTEXT_INCLUSIVE_FORK_PROVIDER) !== undefined) {
      sideAskProviderName = CONTEXT_INCLUSIVE_FORK_PROVIDER
      return () => {}
    }
    try {
      const dispose = subagents.registerProvider(
        createContextInclusiveForkProvider(error => {
          ctx.logger?.warn?.(error)
        }),
      )
      sideAskProviderName = CONTEXT_INCLUSIVE_FORK_PROVIDER
      return () => {
        sideAskProviderName = 'fork'
        try { dispose?.() } catch (err) { ctx.logger?.warn?.(err) }
      }
    } catch (error) {
      ctx.logger?.warn?.(error)
      return () => {}
    }
  })
  // 在支持 external provider 的 0.3.x 宿主注册受管的进行中完整上下文 provider，
  // 让旁问子代理共享官方容量池、父树 drainDescendants 与生命周期追踪。
  ctx.effect(() => {
    const subagents = ctx.subagents as unknown as {
      registerProvider?: (provider: unknown) => () => void
      getProvider?: (providerName: string) => unknown
    }
    const hostFork = typeof subagents.getProvider === 'function'
      ? (subagents.getProvider('fork') as { continuable?: boolean } | undefined)
      : undefined
    if (hostFork?.continuable !== true || typeof subagents.registerProvider !== 'function') return () => {}
    if (typeof subagents.getProvider === 'function' && subagents.getProvider(FULL_CONTEXT_EXTERNAL_PROVIDER) !== undefined) {
      return () => {}
    }
    try {
      const dispose = subagents.registerProvider(createFullContextExternalProvider())
      return () => {
        try { dispose?.() } catch (err) { ctx.logger?.warn?.(err) }
      }
    } catch (error) {
      ctx.logger?.warn?.(error)
      return () => {}
    }
  })
  const childGuards = new WeakMap<object, () => void | Promise<void>>()
  const childBridges = new WeakMap<object, () => void>()
  const arm = (agent: GuardedAgent) => {
    // child 级 guard 只是纵深防御：确定性拦截已由 ownId 预登记承担（agent.id === childId），
    // 因此 agent.ctx 尚未就绪时静默跳过不影响拦截能力；不要往这里加唯一的必要限制。
    protection.own(agent)
    if (!agent.ctx || childGuards.has(agent)) return
    childGuards.set(agent, agent.ctx.tools.guard(protection))
  }
  const releaseChild = async (agent: object | undefined) => {
    if (!agent) return
    const releaseBridge = childBridges.get(agent)
    childBridges.delete(agent)
    try { releaseBridge?.() } catch (err) { ctx.logger?.warn?.(err) }
    const release = childGuards.get(agent)
    childGuards.delete(agent)
    await release?.()
  }
  const stopWatch = ctx.on('session/event', (session, event) => protection.recognize(session, event))
  const activeLabels = new Map<string, number>()
  const retainLabel = (l: string) => {
    activeLabels.set(l, (activeLabels.get(l) ?? 0) + 1)
    labels.add(l)
  }
  const releaseLabel = (l: string) => {
    const count = (activeLabels.get(l) ?? 1) - 1
    if (count <= 0) {
      activeLabels.delete(l)
      labels.delete(l)
    } else {
      activeLabels.set(l, count)
    }
  }

  const jobs = new SideJobs(async request => {
    const t = translate(request.locale)
    const parentAgent = request.context as Agent | undefined
    const parentId = parentAgent?.session?.header?.id
    const subagents = ctx.subagents as unknown as {
      rootOf?: (caller: Agent) => Agent
      namesOf?: (agent: Agent) => SubagentMemberNamesLike | undefined
      resolveMaxDepth?: (configured?: undefined) => number | undefined
      startActivation?: (spec:
        | {
          provider: string
          label: string
          childId: ReturnType<typeof SessionId>
          parent: Agent
          prompt: readonly { type: string; text: string }[]
          agentOptions?: { maxTokens?: number }
          maxDepth?: number
          signal: AbortSignal
          delivery: 'caller'
        }
        | {
          provider: string
          label: string
          childId: ReturnType<typeof SessionId>
          request: { parent: Agent; prompt: readonly { type: string; text: string }[]; agentOptions?: { maxTokens?: number } }
          signal: AbortSignal
          delivery: 'caller'
        }
      ) => Promise<{ result: Promise<{ stopReason: string; output: readonly { type: string; text?: string }[] }>; dispose(): Promise<void> }>
    }
    // DSH 0.2.2-rc.2 扁平激活契约探测依据：
    // 官方在 0.2.2-rc.2 随 subagent 协作树与命名机制重构，将 startActivation 的 spec 改为扁平结构并移除了 spec.request。
    // 在已验证宿主矩阵中，rootOf 与扁平 spec 均且仅在 0.2.2-rc.2+ 同时出现，故以 rootOf 作为扁平启动的代际分流依据。
    const isFlatActivation = typeof subagents.rootOf === 'function'

    // 回传参数字段判定：统一在分流前计算，确保完整上下文与 provider 两条通路完全一致。
    // 优先通过当前宿主中实际注册的 send_message 工具参数定义动态识别目标参数字段名（'agent' 或 'agent_id'）；
    // 若工具定义不可读取，则按当前宿主代际（isFlatActivation）安全回退默认字段名。
    let replyField: 'agent' | 'agent_id' = isFlatActivation ? 'agent' : 'agent_id'
    let sendMessageAvailable = true
    try {
      const tools = ctx.tools as unknown as {
        get?(name: string, agent?: Agent): { parameters?: { properties?: Record<string, unknown> } } | undefined
      } | undefined
      if (typeof tools?.get === 'function') {
        const sendTool = tools.get('send_message', parentAgent)
        if (sendTool === undefined) {
          sendMessageAvailable = false
        } else {
          const props = sendTool?.parameters?.properties
          if (props && typeof props === 'object') {
            if ('agent' in props && !('agent_id' in props)) replyField = 'agent'
            else if ('agent_id' in props) replyField = 'agent_id'
          }
        }
      }
    } catch {
      // 保留基于 subagents 能力探测的默认字段名
    }
    // replyTarget 判定：
    // 当字段为 'agent' 时，优先使用 parentAgent 在协作树中的模型侧名称（如 'lead' 或路径别名）以便与模型提示词规范严格对齐；
    // 若名称未声明，也可安全保留父会话 ID（宿主 resolveName 机制将单一 token 直接作为 SessionId 解析）。
    let replyTarget: string | undefined = parentId
    if (parentId !== undefined && replyField === 'agent' && parentAgent) {
      let resolvedName: string | undefined
      if (typeof subagents.namesOf === 'function') {
        try {
          const self = subagents.namesOf(parentAgent)?.self
          if (typeof self === 'string' && self.length > 0) resolvedName = self
        } catch {}
      }
      if (resolvedName === undefined && typeof subagents.rootOf === 'function') {
        try {
          if (subagents.rootOf(parentAgent) === parentAgent) resolvedName = 'lead'
        } catch {}
      }
      if (resolvedName !== undefined) replyTarget = resolvedName
    }
    const settings = settingsNow()
    const replyHint = !sendMessageAvailable || replyTarget === undefined
      ? ''
      : `\n\n${t('agent.replyHint', { field: replyField, parent: JSON.stringify(replyTarget) })}`
    // 自定义提示词替换内置前缀；工具权限句始终追加，配置不能让模型误以为「什么都能调」。
    // 若父会话作用域已限制 list_agents，从 user prompt 白名单提示中过滤，与 subagent:identity 的 disabled 文案保持一致。
    let effectiveAllowedTools = settings.allowedTools
    if (parentAgent !== undefined && effectiveAllowedTools.includes('list_agents')) {
      try {
        const parentTools = (parentAgent.ctx as { tools?: { get?(name: string, scope?: unknown): unknown } } | undefined)?.tools
        const toolsForParent = typeof parentTools?.get === 'function'
          ? parentTools
          : (ctx.tools as unknown as { get?(name: string, scope?: unknown): unknown } | undefined)
        if (typeof toolsForParent?.get === 'function' && toolsForParent.get('list_agents', parentAgent) === undefined) {
          effectiveAllowedTools = effectiveAllowedTools.filter(name => name !== 'list_agents')
        }
      } catch {
        // 忽略探测异常，保持原有白名单提示
      }
    }
    const permissions = effectiveAllowedTools.length === 0 ? '' : `\n\n${t('agent.toolsAllowed', { tools: effectiveAllowedTools.join(', ') })}`
    const prefix = settings.promptPrefix === '' ? t('agent.promptPrefix') : settings.promptPrefix
    const formattedHistory = formatSideHistory(request.history)
    const historyBlock = formattedHistory === '' ? '' : `\n\n${formattedHistory}`
    const parentMaxTokens = parentAgent?.options?.maxTokens
    const maxTokens = typeof parentMaxTokens === 'number' && parentMaxTokens > 0
      ? Math.min(SIDE_MAX_OUTPUT_TOKENS, parentMaxTokens)
      : SIDE_MAX_OUTPUT_TOKENS

    // 宿主代际探测：官方 fork provider 声明 `continuable` 即由 subagent 管理器自己选历史
    // （0.3.0-alpha.1+，只 fork 到最后一个 turn/end）。
    const hostFork = (ctx.subagents.getProvider?.('fork') ?? undefined) as { continuable?: boolean } | undefined
    const hostSelectsHistory = hostFork?.continuable === true
    const label = t('agent.name')
    retainLabel(label)
    let childId = SessionId(globalThis.crypto.randomUUID())

    const resolveParent = parentId !== undefined
      ? () => {
        const agents = ctx.get('agents') as { get?(id: string): Agent | undefined } | undefined
        if (typeof agents?.get === 'function') return agents.get(parentId)
        return parentAgent
      }
      : undefined

    // 仅当 0.3.x 宿主存在进行中轮次且具备直建能力时，才通过官方 external provider 托管创建一次性子 Agent，
    // 完整保留当轮提问、工具调用与超过摘要上限的工具结果（不重放在途工具调用）。
    // 空闲会话与旧宿主继续走官方 startActivation 通路。
    let parentHasOpenTurn = false
    try {
      const parentEvents = parentAgent?.session?.snapshotEvents?.()
      parentHasOpenTurn = Array.isArray(parentEvents) && hasOpenTurnEvents(parentEvents)
    } catch {
      parentHasOpenTurn = false
    }
    let attemptedFullContext = false
    if (hostSelectsHistory && parentHasOpenTurn && parentAgent && parentId !== undefined && canStartFullContext(ctx)) {
      attemptedFullContext = true
      const fullContextPrompt = buildSidePrompt({
        prefix,
        permissions,
        replyHint,
        historyBlock,
        openTurnBlock: '',
        question: request.question,
      })
      let fullContextRun
      try {
        fullContextRun = await startFullContextChild({
          ctx,
          parent: parentAgent,
          childId,
          label,
          prompt: fullContextPrompt,
          maxTokens,
          signal: request.signal,
          guard: protection,
          replyTarget: replyTarget ?? parentId,
          replyField,
          allowedTools: () => settingsNow().allowedTools,
          stageReply: request.stageReply,
          resolveParent,
        })
      } catch (error) {
        releaseLabel(label)
        throw error
      }
      if (request.signal.aborted) {
        if (fullContextRun !== undefined) {
          try { await fullContextRun.dispose() } finally { releaseLabel(label) }
        } else {
          releaseLabel(label)
        }
        throw request.signal.reason instanceof Error ? request.signal.reason : new Error(t('error.cancelled'))
      }
      if (fullContextRun !== undefined) {
        return {
          result: fullContextRun.result,
          dispose: async () => {
            try { await fullContextRun.dispose() }
            finally { releaseLabel(label) }
          },
        }
      }
      // 允许降级时更换全新 childId，避免复用失败尝试可能残留的授权或会话标识。
      childId = SessionId(globalThis.crypto.randomUUID())
    }
    if (attemptedFullContext && request.signal.aborted) {
      releaseLabel(label)
      throw request.signal.reason instanceof Error ? request.signal.reason : new Error(t('error.cancelled'))
    }

    // >=0.2.2-rc.1 宿主统一使用 startActivation 激活子代理。
    // 优先使用上下文完整版 provider（包含进行中的 step）；宿主不支持时回退官方 `fork`。
    const providerName = sideAskProviderName
    const provider = ctx.subagents.getProvider(providerName)
    if (!provider?.inheritsParentContext) {
      releaseLabel(label)
      throw new Error(t('error.provider'))
    }
    // 官方 `fork` provider 整个缺失时无法判断代际（例如某代宿主改名或裁剪了它）：
    // 保守按「老宿主」处理，但把渲染结果作为探测信号，命中一次就提示一次，
    // 避免某天静默退化成「旁问看不到进行中的轮次」却毫无线索。
    const openTurnDigest = hostSelectsHistory || hostFork === undefined ? buildOpenTurnDigest(parentAgent) : ''
    if (hostFork === undefined && openTurnDigest !== '' && !warnedUnknownHostGeneration) {
      warnedUnknownHostGeneration = true
      ctx.logger?.warn?.('btw: the host exposes no `fork` subagent provider, so the host generation cannot be detected; the in-flight turn of the main conversation is omitted from side questions')
    }
    const openTurnBlock = hostSelectsHistory && openTurnDigest !== ''
      ? `\n\n${OPEN_TURN_DIGEST_HEADING}\n${openTurnDigest}`
      : ''
    const promptText = buildSidePrompt({
      prefix,
      permissions,
      replyHint,
      historyBlock,
      openTurnBlock,
      question: request.question,
    })
    if (typeof subagents.startActivation !== 'function') {
      releaseLabel(label)
      throw new Error(t('error.provider'))
    }

    const createUserMessage = cachedCreateUserMessage ?? await loadCreateUserMessage()
    if (request.signal.aborted) {
      releaseLabel(label)
      throw request.signal.reason instanceof Error ? request.signal.reason : new Error(t('error.cancelled'))
    }
    const releaseChildId = protection.ownId(childId)
    let releaseDenyReply: (() => void) | undefined
    let bridgeInstalled = false
    let childAgent: object | undefined
    try {
      const stopCreated = ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== childId) return undefined
        childAgent = agent
        // 只挂执行期拦截，不改系统提示、不过滤工具定义：请求前缀与主会话逐字节一致，
        // 才能复用主会话的 prompt cache（与 Claude Code /btw 一致）。
        arm(agent as GuardedAgent)
        // startActivation 通路同样必须用待确认暂存桥拦截 send_message；
        // 若宿主不支持或注册失败则 fail-closed 硬拒 send_message，绝不回落自动直发。
        const guarded = agent as GuardedAgent
        if (guarded.ctx && parentAgent && parentId !== undefined && replyTarget !== undefined && createUserMessage) {
          try {
            const disposeBridge = installFeedbackBridge(
              guarded.ctx as unknown as Context,
              agent as Agent,
              parentAgent,
              createUserMessage,
              label,
              {
                target: replyTarget,
                stage: request.stageReply,
                resolveParent,
              },
            )
            if (disposeBridge) {
              childBridges.set(agent, disposeBridge)
              bridgeInstalled = true
            }
          } catch (error) {
            ctx.logger?.warn?.(error)
          }
        }
        if (!bridgeInstalled) {
          releaseDenyReply = protection.denyReply(childId)
        }
        return undefined
      })
      let activation
      try {
        // 对齐宿主配置的 maxDepth（0.3.x 提供 resolveMaxDepth；旧版 0.2.x 返回 undefined 保持兼容）。
        const resolvedMaxDepth = typeof subagents.resolveMaxDepth === 'function'
          ? subagents.resolveMaxDepth(undefined)
          : undefined
        const providerSupportsDepthLimit = (provider as { capabilities?: { depthLimit?: boolean } }).capabilities?.depthLimit === true
        if (resolvedMaxDepth !== undefined && (!isFlatActivation || !providerSupportsDepthLimit) && parentAgent) {
          const subagentMod = await import('@deepseek-ai/dsh-subagent') as {
            resolveChildDepth?: (parent: Agent, maxDepth: number | undefined) => number
          }
          if (request.signal.aborted) {
            throw request.signal.reason instanceof Error ? request.signal.reason : new Error(t('error.cancelled'))
          }
          if (typeof subagentMod.resolveChildDepth === 'function') {
            subagentMod.resolveChildDepth(parentAgent, resolvedMaxDepth)
          }
        }
        // 0.2.2-rc.2+（存在 rootOf）使用扁平 SubagentActivationSpec；0.2.1-rc.1 ~ 0.2.2-rc.1 仍包装在 request 内。
        activation = await subagents.startActivation(
          isFlatActivation
            ? {
              provider: providerName,
              label,
              childId,
              parent: request.context as Agent,
              // 旁问只需一次性只读回答：收紧继承来的过大输出预算，避免长会话溢出；
              // 同时取 min 避免反向抬高小预算路由。
              agentOptions: { maxTokens },
              ...(resolvedMaxDepth !== undefined && providerSupportsDepthLimit ? { maxDepth: resolvedMaxDepth } : {}),
              prompt: [{ type: 'text', text: promptText }],
              signal: request.signal,
              delivery: 'caller',
            }
            : {
              provider: providerName,
              label,
              childId,
              request: {
                parent: request.context as Agent,
                agentOptions: { maxTokens },
                prompt: [{ type: 'text', text: promptText }],
              },
              signal: request.signal,
              delivery: 'caller',
            },
        )
      } finally {
        stopCreated()
      }
      // 若 startActivation 未触发 agent/created（如极简测试替身），同样 fail-closed 拦截 send_message。
      if (!bridgeInstalled && !releaseDenyReply) {
        releaseDenyReply = protection.denyReply(childId)
      }
      // 结果落地即释放预登记 id：dispose 可能因 cleanup 超时未被调用，
      // 释放放在两处（此处与 dispose）保证 ownedIds 不会只增不减；重复释放无副作用。
      const releaseIds = () => {
        releaseDenyReply?.()
        releaseDenyReply = undefined
        releaseChildId()
      }
      void activation.result.then(() => releaseIds(), () => releaseIds())
      return {
        result: activation.result,
        dispose: async () => {
          try { await activation.dispose() }
          finally {
            try { await releaseChild(childAgent) }
            finally { releaseIds(); releaseLabel(label) }
          }
        },
      }
    } catch (error) {
      releaseDenyReply?.()
      releaseDenyReply = undefined
      releaseChildId()
      releaseLabel(label)
      throw error
    }
  }, DEFAULT_TIMEOUT_MS, {
    onError: error => ctx.logger.warn(error),
    onIdle: async () => { stopWatch(); await releasePluginGuard() },
  })
  ctx.effect(() => () => jobs.dispose())

  ctx.effect(() => ctx.commands.register({
    name: 'btw',
    description: translate()('command.description'),
    input: { hint: translate()('command.hint') },
    recordInput: false,
    handler: invocation => {
      const question = invocation.rawInput.trim()
      if (!question) return { kind: 'error', text: translate()('error.empty') }
      if (question.length > MAX_QUESTION_LENGTH) return { kind: 'error', text: translate()('error.length') }
      const sessionId = invocation.agent.session.header.id
      const id = globalThis.crypto.randomUUID()
      const task = jobs.ask(sessionId, id, question, invocation.signal, invocation.agent).then(result => {
        if (result.kind === 'success' && jobs.discardReply(sessionId, id)) {
          return {
            kind: 'success' as const,
            text: `${result.text}\n\n${translate()('reply.noUiNotSent')}`,
          }
        }
        return result
      })
      if (invocation.signal) {
        const onAbort = () => {
          void jobs.close(sessionId, id)
        }
        invocation.signal.addEventListener('abort', onAbort, { once: true })
        void task.finally(() => {
          invocation.signal?.removeEventListener('abort', onAbort)
        })
      }
      return task
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: RUN_COMMAND,
    description: translate()('command.internalRun'),
    recordInput: false,
    handler: invocation => {
      try {
        const request = parseRequest(invocation.rawInput)
        return jobs.ask(
          invocation.agent.session.header.id,
          request.id,
          questionWithReference(request.question, request.reference, request.locale),
          invocation.signal,
          invocation.agent,
          request.locale,
          { historyQuestion: request.question, hadQuote: request.reference !== undefined, ...(request.replyNonce ? { replyNonce: request.replyNonce } : {}) },
        )
      } catch (error) { return { kind: 'error', text: error instanceof Error ? error.message : translate()('error.request') } }
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: CLOSE_COMMAND,
    description: translate()('command.internalClose'),
    recordInput: false,
    handler: invocation => {
      const id = invocation.rawInput.trim()
      if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) return { kind: 'error', text: translate()('error.id') }
      return jobs.close(invocation.agent.session.header.id, id)
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: QUERY_COMMAND,
    description: translate()('command.internalQuery'),
    recordInput: false,
    handler: invocation => {
      const id = invocation.rawInput.trim()
      if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) return { kind: 'error', text: translate()('error.id') }
      const status = jobs.query(invocation.agent.session.header.id, id)
      return { kind: 'success', text: JSON.stringify(status) }
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: HISTORY_COMMAND,
    description: translate()('command.internalHistory'),
    recordInput: false,
    handler: invocation => {
      const status = jobs.historyStatus(invocation.agent.session.header.id)
      return { kind: 'success', text: JSON.stringify(status) }
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: CLEAR_HISTORY_COMMAND,
    description: translate()('command.internalClear'),
    recordInput: false,
    handler: invocation => {
      const sessionId = invocation.agent.session.header.id
      const cleared = jobs.clearHistory(sessionId)
      const status = jobs.historyStatus(sessionId)
      return { kind: 'success', text: JSON.stringify({ ...status, cleared }) }
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: REPLY_CONFIRM_COMMAND,
    description: translate()('command.internalReplyConfirm'),
    recordInput: false,
    handler: async invocation => {
      // 严禁旁问子代理自行触发确认。
      if (protection.isOwned(invocation.agent)) {
        return { kind: 'error', text: translate()('error.request') }
      }
      try {
        const { id, token } = parseReplyAction(invocation.rawInput)
        const sessionId = invocation.agent.session.header.id
        const outcome = await jobs.confirmReply(sessionId, id, token)
        if (outcome.status === 'sent') {
          return { kind: 'success', text: JSON.stringify(outcome) }
        }
        if (outcome.status === 'expired' || outcome.status === 'missing' || outcome.status === 'already-used') {
          return { kind: 'error', text: translate()('reply.expired') }
        }
        return { kind: 'error', text: translate()('error.request') }
      } catch (error) {
        return { kind: 'error', text: translate()('reply.unavailable', { detail: error instanceof Error ? error.message : String(error) }) }
      }
    },
  }))
  ctx.effect(() => ctx.commands.register({
    name: REPLY_CANCEL_COMMAND,
    description: translate()('command.internalReplyCancel'),
    recordInput: false,
    handler: invocation => {
      if (protection.isOwned(invocation.agent)) {
        return { kind: 'error', text: translate()('error.request') }
      }
      try {
        const { id, token } = parseReplyAction(invocation.rawInput)
        const sessionId = invocation.agent.session.header.id
        const outcome = jobs.cancelReply(sessionId, id, token)
        if (outcome === 'cancelled') {
          return { kind: 'success', text: JSON.stringify({ status: 'cancelled' }) }
        }
        if (outcome === 'expired' || outcome === 'missing') {
          return { kind: 'error', text: translate()('reply.expired') }
        }
        return { kind: 'error', text: translate()('error.request') }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : translate()('error.request') }
      }
    },
  }))

  const registerConnectionFetch = (connection: unknown, scope: Context) => {
    const conn = connection as { fetch?: { register: (route: unknown) => () => void } } | undefined
    if (conn?.fetch) {
      scope.effect(() => conn.fetch!.register({
        path: JOB_ROUTE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request: Request) => {
          const url = new URL(request.url)
          const session = url.searchParams.get('session')
          const id = url.searchParams.get('id')
          if (!session || !id) return new Response(JSON.stringify({ error: 'missing session or id' }), { status: 400, headers: { 'Content-Type': 'application/json' } })
          const rawStatus = jobs.query(session, id)
          // 保持原有 GET /job 路由契约不变：不返回 pendingReply、token 或 hasPendingReply。
          const status = rawStatus.result
            ? { state: rawStatus.state, result: { kind: rawStatus.result.kind, text: rawStatus.result.text } }
            : { state: rawStatus.state }
          return new Response(JSON.stringify(status), { status: 200, headers: { 'Content-Type': 'application/json' } })
        },
      }))
      scope.effect(() => conn.fetch!.register({
        path: HISTORY_ROUTE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request: Request) => {
          const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
          const session = new URL(request.url).searchParams.get('session')
          if (!session || session.length > 200) return new Response(JSON.stringify({ error: 'invalid session' }), { status: 400, headers })
          return new Response(JSON.stringify(jobs.historySnapshot(session)), { status: 200, headers })
        },
      }))
      scope.effect(() => conn.fetch!.register({
        path: PENDING_REPLY_ROUTE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request: Request) => {
          const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
          let payload: unknown
          try { payload = await request.json() } catch { return new Response(JSON.stringify({ error: 'invalid request' }), { status: 400, headers }) }
          const parsed = parsePendingReplyPreviewRequest(payload)
          if (!parsed) return new Response(JSON.stringify({ error: 'invalid request' }), { status: 400, headers })
          // 非日志 owner 鉴权通道：严格校验 (session, id, replyNonce)，响应绝不回显凭据。
          const preview = jobs.pendingReplyPreview(parsed.session, parsed.id, parsed.replyNonce)
          if (!preview) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers })
          return new Response(JSON.stringify({ pendingReply: preview }), { status: 200, headers })
        },
      }))
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], scope => registerConnectionFetch(scope.get('connection'), scope))
  } else {
    registerConnectionFetch(ctx.get('connection'), ctx)
  }
}
