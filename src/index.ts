import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import { CLOSE_COMMAND, JOB_ROUTE_PATH, MAX_QUESTION_LENGTH, parseRequest, questionWithReference, QUERY_COMMAND, RUN_COMMAND } from './shared'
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
import { canStartFullContext, startFullContextChild } from './server/full-context-child'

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
  const childGuards = new WeakMap<object, () => void | Promise<void>>()
  const arm = (agent: GuardedAgent) => {
    // child 级 guard 只是纵深防御：确定性拦截已由 ownId 预登记承担（agent.id === childId），
    // 因此 agent.ctx 尚未就绪时静默跳过不影响拦截能力；不要往这里加唯一的必要限制。
    protection.own(agent)
    if (!agent.ctx || childGuards.has(agent)) return
    childGuards.set(agent, agent.ctx.tools.guard(protection))
  }
  const releaseChild = async (agent: object | undefined) => {
    if (!agent) return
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
    if (parentAgent === undefined || parentId === undefined) throw new Error(t('error.provider'))

    const settings = settingsNow()
    // 自定义提示词替换内置前缀；工具权限句始终追加，配置不能让模型误以为「什么都能调」。
    const permissions = settings.allowedTools.length === 0 ? '' : `\n\n${t('agent.toolsAllowed', { tools: settings.allowedTools.join(', ') })}`
    const prefix = settings.promptPrefix === '' ? t('agent.promptPrefix') : settings.promptPrefix
    const parentMaxTokens = parentAgent.options?.maxTokens
    const maxTokens = typeof parentMaxTokens === 'number' && parentMaxTokens > 0
      ? Math.min(SIDE_MAX_OUTPUT_TOKENS, parentMaxTokens)
      : SIDE_MAX_OUTPUT_TOKENS
    const childId = SessionId(globalThis.crypto.randomUUID())

    // 新宿主上直接以父会话完整快照建立子 Agent，让宿主的 Agent Loop 负责组装
    // system prompt、运行时上下文、消息与工具定义；进行中的 turn 也随 seed 进入请求。
    // 无法使用该通路时保留原有 subagent provider + 摘要文本回退。
    const fullContextPrompt = `${prefix}${permissions}\n\n${t('agent.replyHint', { field: 'agent', parent: JSON.stringify(parentId) })}\n\n${request.question}`
    if (canStartFullContext(ctx)) {
      const fullContextRun = await startFullContextChild({
        ctx,
        parent: parentAgent,
        childId,
        prompt: fullContextPrompt,
        maxTokens,
        signal: request.signal,
        guard: protection,
      })
      if (fullContextRun !== undefined) return fullContextRun
    }

    // >=0.2.2-rc.1 宿主统一使用 startActivation 激活子代理。
    // 优先使用上下文完整版 provider（包含进行中的 step）；宿主不支持时回退官方 `fork`。
    const providerName = sideAskProviderName
    const provider = ctx.subagents.getProvider(providerName)
    if (!provider?.inheritsParentContext) {
      throw new Error(t('error.provider'))
    }
    const label = t('agent.name')
    retainLabel(label)
    const subagents = ctx.subagents as unknown as {
      rootOf?: (caller: Agent) => Agent
      namesOf?: (agent: Agent) => SubagentMemberNamesLike | undefined
      startActivation?: (spec:
        | {
          provider: string
          label: string
          childId: ReturnType<typeof SessionId>
          parent: Agent
          prompt: readonly { type: string; text: string }[]
          agentOptions?: { maxTokens?: number }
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

    // 回传参数字段判定：
    // 优先通过当前宿主中实际注册的 send_message 工具参数定义动态识别目标参数字段名（'agent' 或 'agent_id'）；
    // 若工具定义不可读取，则按当前宿主代际（isFlatActivation）安全回退默认字段名。
    let replyField: 'agent' | 'agent_id' = isFlatActivation ? 'agent' : 'agent_id'
    try {
      const sendTool = (ctx.tools as unknown as {
        get?(name: string, agent?: Agent): { parameters?: { properties?: Record<string, unknown> } } | undefined
      }).get?.('send_message', parentAgent)
      const props = sendTool?.parameters?.properties
      if (props && typeof props === 'object') {
        if ('agent' in props && !('agent_id' in props)) replyField = 'agent'
        else if ('agent_id' in props) replyField = 'agent_id'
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
    const replyHint = replyTarget === undefined
      ? ''
      : `\n\n${t('agent.replyHint', { field: replyField, parent: JSON.stringify(replyTarget) })}`
    // 宿主代际探测：官方 fork provider 声明 `continuable` 即由 subagent 管理器自己选历史
    // （0.3.0-alpha.1+，只 fork 到最后一个 turn/end）。此时进行中的轮次进不了种子，
    // 只能作为只读参考文本随提问注入，旁问才看得到「主会话现在在做什么」。
    // 老宿主走 provider 自返 seed，不注入（否则同一轮内容会出现两次）。
    const hostFork = (ctx.subagents.getProvider?.('fork') ?? undefined) as { continuable?: boolean } | undefined
    const hostSelectsHistory = hostFork?.continuable === true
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
    const promptText = `${prefix}${permissions}${replyHint}${openTurnBlock}\n\n${request.question}`
    if (typeof subagents.startActivation !== 'function') {
      releaseLabel(label)
      throw new Error(t('error.provider'))
    }

    const releaseChildId = protection.ownId(childId)
    let childAgent: object | undefined
    try {
      const stopCreated = ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== childId) return undefined
        childAgent = agent
        // 只挂执行期拦截，不改系统提示、不过滤工具定义：请求前缀与主会话逐字节一致，
        // 才能复用主会话的 prompt cache（与 Claude Code /btw 一致）。
        arm(agent as GuardedAgent)
        return undefined
      })
      let activation
      try {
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
      // 结果落地即释放预登记 id：dispose 可能因 cleanup 超时未被调用，
      // 释放放在两处（此处与 dispose）保证 ownedIds 不会只增不减；重复释放无副作用。
      void activation.result.then(() => releaseChildId(), () => releaseChildId())
      return {
        result: activation.result,
        dispose: async () => {
          try { await activation.dispose() }
          finally {
            try { await releaseChild(childAgent) }
            finally { releaseChildId(); releaseLabel(label) }
          }
        },
      }
    } catch (error) {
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
      const task = jobs.ask(sessionId, id, question, invocation.signal, invocation.agent)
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
        return jobs.ask(invocation.agent.session.header.id, request.id, questionWithReference(request.question, request.reference, request.locale), invocation.signal, invocation.agent, request.locale)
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
          const status = jobs.query(session, id)
          return new Response(JSON.stringify(status), { status: 200, headers: { 'Content-Type': 'application/json' } })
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
