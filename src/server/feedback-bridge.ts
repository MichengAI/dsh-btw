import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { MAX_FEEDBACK_LENGTH } from '../limits'

const FEEDBACK_TOOL = 'send_message'
const FEEDBACK_PREFIX = '[旁问反馈 / BTW feedback]\n'

function feedbackText(args: unknown): string {
  if (typeof args !== 'object' || args === null) throw new Error('feedback message is required')
  const raw = (args as { message?: unknown }).message
  if (typeof raw !== 'string') throw new Error('feedback message is required')
  const text = raw.trim()
  if (text.length === 0) throw new Error('feedback message is empty')
  if (text.length > MAX_FEEDBACK_LENGTH) throw new Error(`feedback message exceeds ${MAX_FEEDBACK_LENGTH} characters`)
  return text
}

/**
 * 完整上下文子 Agent 由插件直接创建，不在 subagent 管理器的事件树里。
 * 因此用同 schema 的 send_message 遮蔽把用户明确要求的反馈直接送回父会话；
 * 工具列表和参数定义保持不变，目标校验仍由 AnswerOnlyGuard 负责。
 */
export function installFeedbackBridge(childCtx: Context, child: Agent, parent: Agent): (() => void) | undefined {
  const tools = childCtx.tools as unknown as {
    get(name: string, scope?: unknown): ToolDefinition | undefined
    register(tool: ToolDefinition): () => void
  }
  if (typeof tools.get !== 'function' || typeof tools.register !== 'function') return undefined
  const original = tools.get(FEEDBACK_TOOL, child) ?? tools.get(FEEDBACK_TOOL)
  if (original === undefined) return undefined

  let sent = false
  const wrapped: ToolDefinition = {
    ...original,
    async execute(args, exec) {
      if (sent) throw new Error('feedback was already sent for this side question')
      if (exec.signal.aborted) throw new Error('side question cancelled')
      const text = feedbackText(args)
      parent.steer(createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `${FEEDBACK_PREFIX}${text}` }],
      }))
      sent = true
      return { messageId: globalThis.crypto.randomUUID() }
    },
    output: {
      ...original.output,
      render: () => [{ type: 'text', text: 'feedback delivered to the main conversation' }],
    },
  }

  try {
    return tools.register(wrapped)
  } catch {
    return undefined
  }
}
