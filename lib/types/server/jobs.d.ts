import { DEFAULT_TIMEOUT_MS, type SideExchange, type SideHistorySnapshot, type SideHistoryStatus, type SideJobStatus, type SideResult } from '../shared';
export { DEFAULT_TIMEOUT_MS };
import { type BtwLocale } from '../locales';
import { type CancelReplyOutcome, type ConfirmReplyOutcome } from './pending-replies';
import type { StagedReplyRequest } from './feedback-bridge';
export interface ChildResult {
    stopReason: string;
    output: readonly {
        type: string;
        text?: string;
    }[];
}
export interface ChildRun {
    result: Promise<ChildResult>;
    dispose(): Promise<void>;
}
export interface ChildRequest {
    scope: string;
    id: string;
    question: string;
    /** 本次启动前该主会话的短期旁问历史快照。 */
    history: readonly SideExchange[];
    /** 将 send_message 待确认回传暂存至服务端；不会直接投递父会话。 */
    stageReply: (request: StagedReplyRequest) => boolean;
    signal: AbortSignal;
    context?: unknown;
    locale: BtwLocale;
}
export interface AskOptions {
    /** 写入短期记忆时的提问正文（剥离长引用原文，避免每轮重复膨胀）。 */
    historyQuestion?: string;
    /** 原提问是否附带了引用片段。 */
    hadQuote?: boolean;
    /** 客户端生成的高熵一次性凭据，仅驻留内存，绝不回显到命令事件、日志或模型上下文。 */
    replyNonce?: string;
}
export type StartChild = (request: ChildRequest) => Promise<ChildRun>;
interface JobOptions {
    cleanupTimeoutMs?: number;
    onError?: (error: Error) => void;
    /** 卸载后所有实际资源均释放时调用；用于释放执行保护。 */
    onIdle?: () => void | Promise<void>;
}
/** 清洗模型可能因上下文 toolcall 惯性残留的裸露工具调用标记与代码块伪影，保留纯文字回答 */
export declare function sanitizeModelAnswer(raw: string): string;
/** 管理一次性任务；父会话和请求标识共同构成所有权边界。 */
export declare class SideJobs {
    private readonly start;
    private readonly timeoutMs;
    private readonly options;
    private readonly jobs;
    private readonly history;
    private readonly pendingReplies;
    private readonly retired;
    private readonly completed;
    private disposed;
    private idleNotified;
    constructor(start: StartChild, timeoutMs?: number, options?: JobOptions);
    get size(): number;
    listHistory(scope: string): readonly SideExchange[];
    historyStatus(scope: string): SideHistoryStatus;
    historySnapshot(scope: string): SideHistorySnapshot;
    clearHistory(scope: string): number;
    confirmReply(scope: string, id: string, token: string): Promise<ConfirmReplyOutcome>;
    cancelReply(scope: string, id: string, token: string): CancelReplyOutcome;
    discardReply(scope: string, id: string): boolean;
    pendingReplyPreview(scope: string, id: string, replyNonce: string): import("../shared").PendingReplyPreview | undefined;
    hasPendingReply(scope: string, id: string): boolean;
    ask(scope: string, id: string, question: string, signal?: AbortSignal, context?: unknown, locale?: BtwLocale, askOptions?: AskOptions): Promise<SideResult>;
    query(scope: string, id: string): SideJobStatus;
    /** 关闭可先于启动到达；短期墓碑阻止网络乱序重新启动请求，同时同步忘记已完成的记忆条目。 */
    close(scope: string, id: string): Promise<SideResult>;
    dispose(): Promise<void>;
    private execute;
    private cleanup;
    private cleanupLater;
    private interruptible;
    private bounded;
    private release;
    private report;
    private notifyIdle;
    private retire;
    private prune;
}
