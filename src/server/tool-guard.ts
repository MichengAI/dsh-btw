export interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

export interface SessionIdentityHint {
  snapshotEvents?(): readonly SessionEventLike[]
}

export interface AgentIdentity {
  id?: string
  session?: {
    id?: string
    header?: { id?: string }
    snapshotEvents?(): readonly SessionEventLike[]
  } | object
}

export interface SubagentIdentityHint {
  readonly label?: string
}

export type IdentityOf = (session: object) => SubagentIdentityHint | null | undefined

/** 读取当前旁问在协作树中的直接父代理名（如 `'lead'` 或路径名），仅在宿主提供命名路由时存在。 */
export type ParentNameOf = (agent: AgentIdentity, parentSession: string) => string | undefined

export interface SubagentMemberNamesLike {
  readonly self?: unknown
  readonly parent?: unknown
}

export interface AnswerOnlyGuard {
  (execution: { agent?: AgentIdentity; name?: string; arguments?: unknown }): string | undefined
  own(agent: object): void
  ownId(id: string): () => void
  denyReply(id: string): () => void
  isOwned(agent?: AgentIdentity): boolean
  recognize(session: object, event: SessionEventLike): void
}

const DENY = 'BTW 仅允许文字回答，禁止执行任何工具。 / BTW allows text responses only; tool execution is strictly prohibited.'

/**
 * 白名单非空时的拒绝文案。
 *
 * 默认（白名单为空）保持 `DENY` 原文不变，既让既有提示语与测试断言逐字节稳定，
 * 也避免在什么都没配置时给出一段「允许了某些工具」的误导说明。
 */
function denyFor(allowed: readonly string[]): string {
  if (allowed.length === 0) return DENY
  const list = allowed.join(', ')
  return `BTW 仅允许文字回答与白名单工具（${list}），其余工具一律禁止。 / BTW allows text responses plus the whitelisted tools (${list}); every other tool call is rejected.`
}

/**
 * 工具白名单的读取函数。
 *
 * 用 getter 而不是快照：配置项在设置面板里是可写的，用户在面板里改完就应在下一次
 * 旁问里生效，不需要重载插件。返回空数组表示「只放行 send_message」。
 */
export type AllowedToolsOf = () => readonly string[]

/**
 * 唯一放行的继承工具，且只能发给自己的父会话。复用宿主的 `send_message`
 * 而不是新注册工具，才能保持旁问请求的工具列表与主会话逐字节一致
 * （`tests/cache-prefix.test.ts` 的 prompt cache 复用护栏）。
 */
const REPLY_TOOL = 'send_message'

/** 本次旁问所属父会话的 id；没有父会话时不存在回传通道。 */
function parentSessionOf(agent: AgentIdentity | undefined): string | undefined {
  const parent = (agent?.session as { header?: { parentSession?: unknown } } | undefined)?.header?.parentSession
  return typeof parent === 'string' && parent.length > 0 ? parent : undefined
}

/**
 * 解析 `send_message` 的目标参数：兼容 `0.2.2-rc.2+` 的 `agent` 与旧版 `agent_id`。
 * 若两字段同时出现但值不一致，一律视为无效参数并拒绝。
 */
function replyTargetOf(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const record = args as { agent?: unknown; agent_id?: unknown }
  const hasAgent = record.agent !== undefined
  const hasAgentId = record.agent_id !== undefined
  if (hasAgent && typeof record.agent !== 'string') return undefined
  if (hasAgentId && typeof record.agent_id !== 'string') return undefined
  if (hasAgent && hasAgentId && record.agent !== record.agent_id) return undefined
  const target = hasAgent ? (record.agent as string) : (record.agent_id as string | undefined)
  return typeof target === 'string' && target.length > 0 ? target : undefined
}

/**
 * 仅当工具是 `send_message` 且目标指向当前旁问的直接父会话时放行，其余一律拒绝。
 * 二级子代理触发旁问时，绝不把 `"lead"` 误放行给祖父/树根。
 */
function isReplyToParent(
  name: string | undefined,
  args: unknown,
  agent: AgentIdentity | undefined,
  parentNameOf?: ParentNameOf,
): boolean {
  if (name !== REPLY_TOOL) return false
  const target = replyTargetOf(args)
  if (target === undefined) return false
  const parent = parentSessionOf(agent)
  if (parent === undefined) return false
  if (target === parent) return true
  if (!parentNameOf || !agent) return false
  const parentName = parentNameOf(agent, parent)
  return typeof parentName === 'string' && parentName.length > 0 && target === parentName
}

function descriptorLabel(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('label' in data) || typeof data.label !== 'string') return undefined
  return data.label
}

/** 有 sessionProjections 时优先读 subagent；投影未返回合法标签时回退同步快照事件。 */
function lastDescriptorLabel(session: object | undefined, identityOf?: IdentityOf): string | undefined {
  if (!session) return undefined
  if (identityOf) {
    const identity = identityOf(session)
    if (typeof identity?.label === 'string') return identity.label
  }
  const events = (session as SessionIdentityHint).snapshotEvents
  if (typeof events !== 'function') return undefined
  // 回退路径对每个「投影为 null」的会话都会执行（含主会话每次工具调用）：
  // 快照读取抛错时按既有 fail-open 语义放行，不让异常冒进工具执行链。
  try { return descriptorLabel(events().findLast(item => item.type === 'subagent/descriptor')?.data) }
  catch { return undefined }
}

/** 官方替换同步事件扫描：ctx.sessionProjections.snapshot(session, ['subagent']).values.subagent */
export function identityOfFromContext(ctx: { get(name: string): unknown }): IdentityOf | undefined {
  try {
    const projections = ctx.get('sessionProjections') as { snapshot?(session: object, keys: readonly ['subagent']): { values?: { subagent?: SubagentIdentityHint | null } } } | undefined
    const snapshot = projections?.snapshot
    if (typeof snapshot !== 'function') return undefined
    return session => {
      try { return snapshot(session, ['subagent']).values?.subagent ?? null }
      catch { return null }
    }
  } catch { return undefined }
}

/**
 * 从宿主 `subagents` 服务读取旁问直接父会话的模型侧名称（0.2.2-rc.2+）。
 * 必须通过服务实例方法调用以保留 Cordis 代理的 `this` 上下文；当 `namesOf` 不可用时，
 * 仅在 `rootOf(agent)` 确认为直接父会话（`root !== agent && root.id === parentSession`）时返回 `'lead'`，
 * 避免二级子代理误将 `'lead'` 解析到祖父/树根。
 */
export function parentNameOfFromContext(ctx: { get(name: string): unknown }): ParentNameOf | undefined {
  try {
    const subagents = ctx.get('subagents') as {
      namesOf?(agent: object): SubagentMemberNamesLike | undefined
      rootOf?(agent: object): { id?: unknown }
    } | undefined
    if (!subagents || (typeof subagents.namesOf !== 'function' && typeof subagents.rootOf !== 'function')) {
      return undefined
    }
    return (agent, parentSession) => {
      if (typeof subagents.namesOf === 'function') {
        try {
          const names = subagents.namesOf(agent)
          if (typeof names?.parent === 'string' && names.parent.length > 0) return names.parent
        } catch {
          // 直接创建的完整上下文子 Agent 不在 subagent 树内，退到直接父 Agent 自身名称。
        }
        try {
          const agents = ctx.get('agents') as { get?(id: string): object | undefined } | undefined
          const parentAgent = agents?.get?.(parentSession)
          if (parentAgent !== undefined) {
            const names = subagents.namesOf(parentAgent)
            if (typeof names?.self === 'string' && names.self.length > 0) return names.self
          }
        } catch {
          // 继续回退 rootOf 判定
        }
      }
      if (typeof subagents.rootOf === 'function') {
        try {
          const root = subagents.rootOf(agent)
          if (root && root !== agent && typeof root.id === 'string' && root.id === parentSession) {
            return 'lead'
          }
        } catch {
          return undefined
        }
      }
      return undefined
    }
  } catch {
    return undefined
  }
}

/** 空白名单过滤继承工具；本保护额外拒绝 PTC 及子作用域自注册工具。 */
export function createAnswerOnlyGuard(
  labels: ReadonlySet<string>,
  identityOf?: IdentityOf,
  allowedTools: AllowedToolsOf = () => [],
  parentNameOf?: ParentNameOf,
): AnswerOnlyGuard {
  const allowedNow = (): string[] => {
    const names = allowedTools()
    if (!Array.isArray(names)) return []
    // 回传工具由 `isReplyToParent` 单独把关（含父会话归属校验），不进白名单：
    // 否则用户把 send_message 写进白名单就能让旁问把答案发给任意 agent。
    return names.filter(name => typeof name === 'string' && name.length > 0 && name !== REPLY_TOOL)
  }

  const owned = new WeakSet<object>()
  const ownedIds = new Set<string>()
  const deniedReplyIds = new Set<string>()
  const claim = (value: object | undefined) => {
    if (value && typeof value === 'object') owned.add(value)
  }
  const claimAgent = (agent: object | undefined) => {
    if (!agent) return
    claim(agent)
    if (typeof agent === 'object' && 'session' in agent) {
      claim((agent as { session?: object }).session)
    }
  }
  const matchesIdSet = (agent: AgentIdentity, ids: ReadonlySet<string>): boolean => {
    if (ids.size === 0) return false
    if (typeof agent.id === 'string' && ids.has(agent.id)) return true
    const session = agent.session as { id?: unknown; header?: { id?: unknown } } | undefined
    if (session && typeof session === 'object') {
      if (typeof session.id === 'string' && ids.has(session.id)) return true
      if (typeof session.header?.id === 'string' && ids.has(session.header.id)) return true
    }
    return false
  }
  const isOwnedId = (agent: AgentIdentity): boolean => matchesIdSet(agent, ownedIds)
  const isReplyDenied = (agent: AgentIdentity): boolean => matchesIdSet(agent, deniedReplyIds)

  const guard: AnswerOnlyGuard = ({ agent, name, arguments: args }) => {
    if (!agent) return undefined
    // 放行集合：把答案发回自己的父会话，加上用户配置的白名单工具。
    // 其余工具、以及发给其它 agent 的 send_message 一律拒绝。
    // 若当前旁问未能挂载待确认暂存桥，则 fail-closed 硬拒 send_message，防止绕过确认自动直发。
    // 三条认领路径（预登记 id / 已认领对象 / 投影或快照 label）都必须返回 verdict，
    // 否则 isOwnedId 先短路会让回传通道在生产主路径上失效。
    const allowed = allowedNow()
    // 白名单只覆盖普通工具；回传工具的父会话归属校验由 `isReplyToParent` 独占，
    // 配置无法把「只能交回自己的主会话」放宽成「发给任意 agent」。
    const permitted = (!isReplyDenied(agent) && isReplyToParent(name, args, agent, parentNameOf))
      || (name !== undefined && allowed.includes(name))
    const verdict = permitted ? undefined : denyFor(allowed)
    if (isOwnedId(agent)) return verdict
    if (owned.has(agent) || (agent.session !== undefined && owned.has(agent.session))) return verdict
    const label = lastDescriptorLabel(agent.session, identityOf)
    if (!label || !labels.has(label)) return undefined
    claimAgent(agent)
    return verdict
  }
  guard.own = agent => { claimAgent(agent) }
  guard.ownId = id => {
    ownedIds.add(id)
    return () => { ownedIds.delete(id) }
  }
  guard.denyReply = id => {
    deniedReplyIds.add(id)
    return () => { deniedReplyIds.delete(id) }
  }
  guard.isOwned = agent => {
    if (!agent) return false
    if (isOwnedId(agent)) return true
    if (owned.has(agent) || (agent.session !== undefined && owned.has(agent.session))) return true
    const label = lastDescriptorLabel(agent.session, identityOf)
    return Boolean(label && labels.has(label))
  }
  guard.recognize = (session, event) => {
    if (event.type !== 'subagent/descriptor') return
    const label = descriptorLabel(event.data)
    if (label && labels.has(label)) claim(session)
  }
  return guard
}
