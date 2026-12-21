import { DEFAULT_TIMEOUT_MS, type SideExchange, type SideJobStatus, type SideResult } from '../shared';
export { DEFAULT_TIMEOUT_MS };
import { type BtwLocale } from '../locales';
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
    /** 本次启动前的历史快照；成功完成后由 SideJobs 追加当前问答。 */
    history: readonly SideExchange[];
    signal: AbortSignal;
    context?: unknown;
    locale: BtwLocale;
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
    private readonly retired;
    private readonly completed;
    private disposed;
    private idleNotified;
    constructor(start: StartChild, timeoutMs?: number, options?: JobOptions);
    get size(): number;
    ask(scope: string, id: string, question: string, signal?: AbortSignal, context?: unknown, locale?: BtwLocale): Promise<SideResult>;
    query(scope: string, id: string): SideJobStatus;
    /** 当前主会话的旁问历史快照，供客户端刷新后回填气泡。 */
    historyOf(scope: string): readonly SideExchange[];
    /** 关闭可先于启动到达；短期墓碑阻止网络乱序重新启动请求。forget 仅在清理成功后删历史。 */
    close(scope: string, id: string, forget?: boolean): Promise<SideResult>;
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
