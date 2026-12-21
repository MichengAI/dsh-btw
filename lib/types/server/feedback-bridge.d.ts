import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/**
 * 完整上下文子 Agent 由插件直接创建，不在 subagent 管理器的事件树里。
 * 因此用同 schema 的 send_message 遮蔽把用户明确要求的反馈直接送回父会话；
 * 工具列表和参数定义保持不变，目标校验仍由 AnswerOnlyGuard 负责。
 */
export declare function installFeedbackBridge(childCtx: Context, child: Agent, parent: Agent): (() => void) | undefined;
