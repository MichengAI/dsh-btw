import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { AnswerOnlyGuard } from './tool-guard';
export interface ChildResult {
    stopReason: string;
    output: readonly ContentBlock[];
}
export interface ChildRun {
    result: Promise<ChildResult>;
    dispose(): Promise<void>;
}
export interface FullContextChildInput {
    ctx: Context;
    parent: Agent;
    childId: SessionId;
    prompt: string;
    maxTokens: number;
    signal: AbortSignal;
    guard: AnswerOnlyGuard;
}
/** 同步判断宿主是否同时具备真实 AgentRegistry 与完整 SubagentRuntime。 */
export declare function canStartFullContext(ctx: Context): boolean;
/**
 * 以父会话完整日志为 seed 建立一次性子 Agent，让宿主的 Agent Loop 负责
 * 组装 system prompt、运行时上下文、消息和工具定义。返回 undefined 表示当前
 * 宿主不具备所需 API，调用方应回退原有 subagent provider。
 */
export declare function startFullContextChild(input: FullContextChildInput): Promise<ChildRun | undefined>;
