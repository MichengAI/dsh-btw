import { type PendingReplyInfo, type SideHistoryStatus, type SideResult } from '../shared';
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
    history?(session: string): Promise<SideHistoryStatus>;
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
    refreshHistory(sessionId: string): Promise<SideHistoryStatus>;
    clearHistory(sessionId: string): Promise<SideHistoryStatus>;
    confirmReply(id: string): Promise<void>;
    cancelReply(id: string): Promise<void>;
    /** 返回已接收请求的标识；满额先等待旧气泡关闭，失败时拒绝且不发送新问题。 */
    ask(sessionId: string, question: string, reference?: string): Promise<string>;
    close(id: string): Promise<void>;
    dispose(): Promise<void>;
    private dropIfCloseCannotFinish;
    private remove;
    private update;
    private publish;
    private notify;
}
