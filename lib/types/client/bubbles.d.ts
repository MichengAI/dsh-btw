import { type PendingReplyInfo, type SideHistorySnapshot, type SideHistoryStatus, type SideResult } from '../shared';
import { type BtwTranslate } from '../locales';
export interface Bubble {
    id: string;
    sessionId: string;
    question: string;
    reference?: string;
    answer: string;
    phase: 'answering' | 'done' | 'error' | 'closing';
    error?: string;
    closeFailed?: boolean;
    pendingReply?: PendingReplyInfo;
    replyState?: 'pending' | 'sending' | 'sent' | 'cancelled' | 'error' | 'unknown';
    replyError?: string;
}
export interface SideTransport {
    run(session: string, id: string, question: string, signal: AbortSignal, reference?: string): Promise<SideResult>;
    close(session: string, id: string): Promise<SideResult>;
    history?(session: string, periodic?: boolean, signal?: AbortSignal): Promise<SideHistoryStatus | SideHistorySnapshot>;
    clearHistory?(session: string): Promise<SideHistoryStatus>;
    confirmReply?(session: string, id: string, token: string): Promise<SideResult>;
    cancelReply?(session: string, id: string, token: string): Promise<SideResult>;
}
/** 宿主在进入 handler 前明确拒绝启动；没有后台任务需要清理。 */
export declare class SideRequestNotStartedError extends Error {
}
/** 仅内存 UI 状态；关闭请求与答案返回按请求身份分别收敛。 */
export declare class BubbleStore {
    private readonly transport;
    private readonly t;
    private snapshot;
    private readonly listeners;
    private readonly active;
    private readonly closing;
    private readonly notStarted;
    private readonly runEnd;
    private readonly closeFenced;
    private readonly admitting;
    private readonly memoryBySession;
    private readonly backedGenerations;
    private readonly lastSeenGeneration;
    private readonly suppressedEvictions;
    private readonly detachedBubbles;
    private readonly refreshVersions;
    private readonly clearEpochs;
    private readonly clearInFlightVersions;
    private readonly bubbleClearEpoch;
    private disposed;
    constructor(transport: SideTransport, t?: BtwTranslate);
    getSnapshot: () => readonly Bubble[];
    getMemoryStatus: (sessionId: string) => SideHistoryStatus;
    subscribe: (listener: () => void) => (() => void);
    private clearEpochOf;
    refreshHistory(sessionId: string, periodic?: boolean, signal?: AbortSignal): Promise<SideHistoryStatus>;
    clearHistory(sessionId: string): Promise<SideHistoryStatus>;
    confirmReply(id: string): Promise<void>;
    cancelReply(id: string): Promise<void>;
    /** 返回已接收请求的标识；满额先等待旧气泡关闭，失败时拒绝且不发送新问题。 */
    ask(sessionId: string, question: string, reference?: string): Promise<string>;
    close(id: string): Promise<void>;
    dispose(): Promise<void>;
    private detachSessionBubbles;
    /**
     * 用服务端短期记忆校准当前会话的已完成气泡：
     * - 本地已有的成功气泡保留完整答案、引用和回传确认状态，不被历史截断文本覆盖；
     * - 服务端新增的问答按时间顺序恢复为已完成气泡；
     * - 服务端已删除或淘汰的问答移除对应气泡，实现跨标签页同步遗忘；
     * - 回答中/关闭中/出错及已脱离历史的气泡留在本地，直到各自流程收敛或被用户关闭。
     */
    private hydrate;
    private suppressEviction;
    private clearSuppressedEviction;
    private isEvictable;
    private isEvictableBacked;
    private isEvictableLocal;
    private dropIfCloseCannotFinish;
    private forgetBubble;
    private remove;
    private update;
    private publish;
    private notify;
}
