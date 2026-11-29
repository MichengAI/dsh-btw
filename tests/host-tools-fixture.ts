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
