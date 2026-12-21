import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { AnswerOnlyGuard } from './tool-guard';
import { type StagedReplyRequest } from './feedback-bridge';
export declare const FULL_CONTEXT_EXTERNAL_PROVIDER = "michengai-btw-live-fork";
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
    label: string;
    prompt: string;
    maxTokens: number;
    signal: AbortSignal;
    guard: AnswerOnlyGuard;
    replyTarget: string;
    replyField?: 'agent' | 'agent_id';
    allowedTools?: () => readonly string[];
    stageReply: (request: StagedReplyRequest) => boolean;
    resolveParent?: () => Agent | undefined;
}
/** 判断父会话事件流尾部是否存在尚未以 `turn/end` 收尾的开放 turn。 */
export declare function hasOpenTurnEvents(events: readonly {
    type?: string;
}[]): boolean;
/** 同步判断宿主是否同时具备真实 AgentRegistry 与完整 SubagentRuntime。 */
export declare function canStartFullContext(ctx: Context): boolean;
/**
 * 构造基于公开 `subagents.startActivation`（external provider）的完整上下文运行 provider。
 * 与官方子代理共享同一套容量池（maxActiveSubagents）、父树 drainDescendants 与生命周期追踪。
 */
export declare function createFullContextExternalProvider(): {
    name: string;
    capabilities: {
        agentOptions: boolean;
        agentPreset: boolean;
        outputSchema: boolean;
        depthLimit: boolean;
    };
    inheritsParentContext: boolean;
    start(request: {
        prompt: readonly unknown[];
        signal: AbortSignal;
    }): Promise<{
        id: string;
        result: Promise<ChildResult>;
        dispose: () => Promise<void>;
    }>;
};
/**
 * 仅在 0.3.x 宿主存在进行中轮次（open turn）时调用：
 * 通过官方 `subagents.startActivation`（external provider）托管创建一次性子 Agent，
 * 以父会话完整快照构造 forked seed（不重放在途工具调用）。
 * - 返回 `undefined`：仅表示当前宿主不具备条件或无需直建（且未取消），调用方应以**全新 childId** 安全回退原 provider 通路；
 * - 抛错：取消、容量耗尽、深度超限、权限/排水或反馈桥注册冲突等硬错误，调用方必须安全终止、禁止回退绕过。
 */
export declare function startFullContextChild(input: FullContextChildInput): Promise<ChildRun | undefined>;
