import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { MAX_FEEDBACK_LENGTH } from '../limits'

const FEEDBACK_TOOL = 'send_message'
const PENDING_NOTICE = 'Feedback was NOT sent to the main conversation. It is awaiting explicit user confirmation in the side-question bubble. Do not claim it was already sent.'
const PENDING_RENDER_TEXT = 'Feedback was NOT sent to the main conversation; awaiting explicit user confirmation in the side-question bubble.'

const PENDING_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['pending_confirmation'] },
    delivered: { type: 'boolean', const: false },
    message: { type: 'string' },
  },
  required: ['status', 'delivered', 'message'],
} as const

export type CreateUserMessageFn = (input: {
  source: {
    readonly kind: 'agent-message'
    readonly form: 'relay'
    readonly senderSessionId: Agent['id']
  }
  content: readonly { readonly type: 'text'; readonly text: string }[]
}) => unknown

export interface StagedReplyRequest {
  readonly target: string
  readonly targetSessionId: string
  readonly text: string
  readonly deliver: () => void | Promise<void>
}

export interface FeedbackBridgeOptions {
  /** 展示给用户的直接父会话目标（如 `'lead'` 或父会话 ID）。 */
  readonly target: string
  /** 将待发回传暂存至服务端确认队列；返回 false 表示当前旁问已暂存或已失效。 */
  readonly stage: (request: StagedReplyRequest) => boolean
  /** 确认投递时重新解析在线父 Agent，避免向已卸载/已销毁的旧引用投递。 */
  readonly resolveParent?: () => Agent | undefined
}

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
 * 统一在 `0.2.x` 与 `0.3.x` 两条旁问通路拦截 `send_message`：
 * - 严格保留工具名称、描述与参数定义（不破坏主会话 prompt cache 前缀）；
 * - 替换 `output` 为与真实待确认返回体严格匹配的 schema，绝不伪造已发送的 `messageId`；
 * - 目标归属校验仍由 `AnswerOnlyGuard` 独占把关；
 * - **绝不在模型工具执行期直接投递父会话**，而是把待发正文与真实 `AgentMessageSource`
 *   暂存到服务端确认队列，仅在用户通过已鉴权确认命令明确确认后单次投递；
 * - 仅允许暂存一次；若 `tools.register` 失败直接抛错，由调用方 fail-closed 拦截。
 */
export function installFeedbackBridge(
  childCtx: Context,
  child: Agent,
  parent: Agent,
  createUserMessage: CreateUserMessageFn,
  senderName: string,
  options: FeedbackBridgeOptions,
): (() => void) | undefined {
  const tools = childCtx.tools as unknown as {
    get(name: string, scope?: unknown): ToolDefinition | undefined
    register(tool: ToolDefinition): () => void
  }
  if (typeof tools?.get !== 'function' || typeof tools?.register !== 'function') return undefined
  const original = tools.get(FEEDBACK_TOOL, child) ?? tools.get(FEEDBACK_TOOL)
  if (original === undefined) return undefined

  let staged = false
  const childSessionId = child.id
  const parentSessionId = String((parent as { session?: { header?: { id?: unknown } }; id?: unknown }).session?.header?.id ?? parent.id)
  const label = senderName.trim() || String(childSessionId)
  const schemaType = (original.output as { schema?: { type?: unknown } } | undefined)?.schema?.type

  const wrapped: ToolDefinition = {
    ...original,
    async execute(args, exec) {
      if (staged) throw new Error('feedback was already staged or sent for this side question')
      if (exec.signal.aborted) throw new Error('side question cancelled')
      const text = feedbackText(args)
      const deliver = () => {
        const liveParent = options.resolveParent ? options.resolveParent() : parent
        if (!liveParent || typeof liveParent.steer !== 'function') {
          throw new Error('parent session is unavailable')
        }
        const message = createUserMessage({
          source: {
            kind: 'agent-message',
            form: 'relay',
            senderSessionId: childSessionId,
          },
          content: [
            { type: 'text', text: `Agent ${label} sent a message: ` },
            { type: 'text', text },
          ],
        })
        liveParent.steer(message as never)
      }
      const accepted = options.stage({
        target: options.target,
        targetSessionId: parentSessionId,
        text,
        deliver,
      })
      if (!accepted) throw new Error('feedback was already staged or sent for this side question')
      staged = true
      if (schemaType === 'string') return PENDING_NOTICE
      return {
        status: 'pending_confirmation',
        delivered: false,
        message: PENDING_NOTICE,
      }
    },
    output: {
      schema: (schemaType === 'string' ? { type: 'string' } : PENDING_OUTPUT_SCHEMA) as ToolDefinition['output']['schema'],
      render: () => [{
        type: 'text',
        text: PENDING_RENDER_TEXT,
      }],
    },
  }

  // 清除可能依赖原工具 { messageId } 形状的后处理/展示钩子
  delete (wrapped as { presentResult?: unknown }).presentResult
  delete (wrapped as { projectContent?: unknown }).projectContent
  delete (wrapped as { finalizeContent?: unknown }).finalizeContent

  return tools.register(wrapped)
}
