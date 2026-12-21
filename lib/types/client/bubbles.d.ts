import { type SideExchange, type SideResult } from '../shared';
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
}
export interface SideTransport {
    run(session: string, id: string, question: string, signal: AbortSignal, reference?: string): Promise<SideResult>;
    close(session: string, id: string, forget?: boolean): Promise<SideResult>;
    history?(session: string, allowCommandFallback?: boolean): Promise<readonly SideExchange[]>;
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
    private readonly historySeq;
    private disposed;
    constructor(transport: SideTransport, t?: BtwTranslate);
    getSnapshot: () => readonly Bubble[];
    subscribe: (listener: () => void) => (() => void);
    /** 返回已接收请求的标识；满额先等待旧气泡关闭，失败时拒绝且不发送新问题。 */
    ask(sessionId: string, question: string, reference?: string): Promise<string>;
    close(id: string, forget?: boolean): Promise<void>;
    dispose(): Promise<void>;
    private invalidateHistory;
    /** 以服务端历史为唯一真源回填；回答中、关闭中和错误提示的本地气泡保留到各自结束。 */
    refreshHistory(sessionId: string, allowCommandFallback?: boolean): Promise<void>;
    private hydrate;
    private dropIfCloseCannotFinish;
    private remove;
    private update;
    private publish;
}
