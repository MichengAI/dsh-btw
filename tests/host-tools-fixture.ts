import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

type LegacyTools = {
  setExecutor?: (executor: unknown) => void
  setRoot?: (registry: unknown) => () => void
}

/**
 * 为真实 ToolRuntime 挂载跨版本工具执行器。
 * - `0.2.2-rc.1` ~ `0.2.3-alpha.2`：通过 `setExecutor` 挂载 `ToolExecutionPipeline` + `executeToolBatch`。
 * - `0.2.3-alpha.3` 及以后：`setExecutor` 已移除，改用 `setRoot(new NativeToolRegistry())`。
 */
export async function setupHostTools(
  ctx: { tools?: unknown },
  runtimeRoot = fileURLToPath(new URL('../node_modules', import.meta.url)),
): Promise<(() => void) | void> {
  const tools = ctx.tools as LegacyTools | undefined
  if (!tools) {
    throw new Error('setupHostTools: ctx.tools is missing')
  }
  const pipelinePath = pathToFileURL(join(runtimeRoot, '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js')).href
  if (typeof tools.setRoot === 'function') {
    const { NativeToolRegistry } = await import(/* @vite-ignore */ pipelinePath) as {
      NativeToolRegistry: new (label?: string) => unknown
    }
    return tools.setRoot(new NativeToolRegistry())
  }
  if (typeof tools.setExecutor === 'function') {
    const toolsPath = pathToFileURL(join(runtimeRoot, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')).href
    const { ToolExecutionPipeline, executeToolBatch } = await import(/* @vite-ignore */ pipelinePath)
    const { projectToolSchema } = await import(/* @vite-ignore */ toolsPath) as {
      projectToolSchema: (definition: unknown, full: boolean) => unknown
    }
    const pipeline = new ToolExecutionPipeline(ctx)
    tools.setExecutor({
      describe: (list: unknown[]) => ({ schemas: list.map(item => projectToolSchema(item, false)) }),
      execute: (input: unknown) => executeToolBatch(input, pipeline, () => 10),
    })
    return
  }
  throw new Error('setupHostTools: unsupported ToolRuntime API (expected setRoot or setExecutor)')
}

/**
 * 以 `ToolBatchInput` 批量格式调用单条工具并解包结果，兼容 `0.2.2-rc.1` 至 `0.2.3-alpha.3+` 的 `ToolsService.execute`。
 */
export async function executeSingleTool(
  tools: unknown,
  input: {
    name: string
    callId: unknown
    arguments?: unknown
    agent?: unknown
    signal: AbortSignal
  },
): Promise<{ isError?: boolean; content?: unknown }> {
  const executor = tools as {
    execute(batch: {
      calls: readonly { id: unknown; name: string; arguments: string }[]
      agent?: unknown
      signal: AbortSignal
    }): Promise<{ results?: readonly { result: { isError?: boolean; content?: unknown } }[] }>
  }
  const outcome = await executor.execute({
    calls: [{
      id: input.callId,
      name: input.name,
      arguments: JSON.stringify(input.arguments ?? {}),
    }],
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    signal: input.signal,
  })
  const first = outcome?.results?.[0]
  if (!first) {
    throw new Error(`executeSingleTool: missing batch result for ${input.name}`)
  }
  return first.result
}

/**
 * 为真实宿主上下文挂载跨版本的 SessionStore 与 SessionData 服务：
 * - `0.2.2-rc.1` ~ `0.2.3-alpha.3`：`@deepseek-ai/dsh-session` 默认导出 `SessionStore` 插件。
 * - `0.2.3-alpha.4` 及以后：`SessionStore` 迁移至 `@deepseek-ai/dsh-session-store`，
 *   且 `AgentLoop` 需要由 `@deepseek-ai/dsh-session-data-persisted` 提供的 `ctx.sessionData`。
 */
export async function setupHostSession(
  ctx: { plugin: (plugin: unknown, config?: unknown) => { await(): Promise<unknown> } },
  runtimeRoot = fileURLToPath(new URL('../node_modules', import.meta.url)),
): Promise<void> {
  const sessionPath = pathToFileURL(join(runtimeRoot, '@deepseek-ai', 'dsh-session', 'lib', 'index.js')).href
  const sessionMod = await import(/* @vite-ignore */ sessionPath) as { default?: unknown }
  if (sessionMod.default) {
    await ctx.plugin(sessionMod.default).await()
    return
  }
  const sessionDataPath = pathToFileURL(join(runtimeRoot, '@deepseek-ai', 'dsh-session-data-persisted', 'lib', 'index.js')).href
  const sessionDataMod = await import(/* @vite-ignore */ sessionDataPath) as {
    default?: unknown
    PersistedSessionDataService?: unknown
  }
  const SessionDataPlugin = sessionDataMod.default ?? sessionDataMod.PersistedSessionDataService
  if (!SessionDataPlugin) {
    throw new Error('setupHostSession: missing PersistedSessionDataService in @deepseek-ai/dsh-session-data-persisted')
  }
  const sessionStorePath = pathToFileURL(join(runtimeRoot, '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js')).href
  const sessionStoreMod = await import(/* @vite-ignore */ sessionStorePath) as {
    default?: unknown
    SessionStore?: unknown
  }
  const SessionStorePlugin = sessionStoreMod.default ?? sessionStoreMod.SessionStore
  if (!SessionStorePlugin) {
    throw new Error('setupHostSession: missing SessionStore plugin in @deepseek-ai/dsh-session-store')
  }
  await ctx.plugin(SessionDataPlugin).await()
  await ctx.plugin(SessionStorePlugin).await()
}

/**
 * 跨版本创建测试用 Agent，兼容 `0.4.0-alpha.2` 移除 `ctx.agentLoop.create()` 后的宿主：
 * - `<0.4.0-alpha.2`：优先使用原有的 `ctx.agentLoop.create(sessionId, agentOptions, meta)`；
 * - `>=0.4.0-alpha.2`：改用 `ctx.agents.create({ sessionId, agentOptions, meta })` 并返回 `handle.agent`。
 */
export async function createTestAgent(
  ctx: { agentLoop?: unknown; agents?: unknown },
  sessionId: unknown,
  agentOptions: unknown,
  meta: unknown,
): Promise<any> {
  const agentLoop = ctx.agentLoop as { create?: (sessionId: unknown, agentOptions: unknown, meta: unknown) => Promise<any> } | undefined
  if (typeof agentLoop?.create === 'function') {
    return agentLoop.create(sessionId, agentOptions, meta)
  }
  const agents = ctx.agents as { create?: (options: { sessionId: unknown; agentOptions: unknown; meta: unknown }) => Promise<{ agent: any; dispose?: () => Promise<void> }> } | undefined
  if (typeof agents?.create === 'function') {
    const handle = await agents.create({ sessionId, agentOptions, meta })
    return handle.agent
  }
  throw new Error('createTestAgent: neither ctx.agentLoop.create nor ctx.agents.create is available')
}
