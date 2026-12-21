import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
export type CreateUserMessageFn = (input: {
    source: {
        readonly kind: 'agent-message';
        readonly form: 'relay';
        readonly senderSessionId: Agent['id'];
    };
    content: readonly {
        readonly type: 'text';
        readonly text: string;
    }[];
}) => unknown;
export interface StagedReplyRequest {
    readonly target: string;
    readonly targetSessionId: string;
    readonly text: string;
    readonly deliver: () => void | Promise<void>;
}
export interface FeedbackBridgeOptions {
    /** 展示给用户的直接父会话目标（如 `'lead'` 或父会话 ID）。 */
    readonly target: string;
    /** 将待发回传暂存至服务端确认队列；返回 false 表示当前旁问已暂存或已失效。 */
    readonly stage: (request: StagedReplyRequest) => boolean;
    /** 确认投递时重新解析在线父 Agent，避免向已卸载/已销毁的旧引用投递。 */
    readonly resolveParent?: () => Agent | undefined;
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
export declare function installFeedbackBridge(childCtx: Context, child: Agent, parent: Agent, createUserMessage: CreateUserMessageFn, senderName: string, options: FeedbackBridgeOptions): (() => void) | undefined;
