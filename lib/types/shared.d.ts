export { MAX_QUESTION_LENGTH, MAX_REFERENCE_LENGTH, MAX_TOTAL_QUOTES_LENGTH } from './limits';
import { type BtwLocale } from './locales';
export declare const RUN_COMMAND = "btw-run";
export declare const CLOSE_COMMAND = "btw-close";
export declare const QUERY_COMMAND = "btw-query";
export declare const HISTORY_COMMAND = "btw-history";
export declare const CLEAR_HISTORY_COMMAND = "btw-clear";
export declare const REPLY_CONFIRM_COMMAND = "btw-reply-confirm";
export declare const REPLY_CANCEL_COMMAND = "btw-reply-cancel";
export declare const INTERNAL_COMMANDS: readonly ["btw-run", "btw-close", "btw-query", "btw-history", "btw-clear", "btw-reply-confirm", "btw-reply-cancel"];
export declare const JOB_ROUTE_PATH = "/api/michengai-btw/job";
export declare const HISTORY_ROUTE_PATH = "/api/michengai-btw/history";
export declare const PENDING_REPLY_ROUTE_PATH = "/api/michengai-btw/pending-reply";
export declare const DEFAULT_TIMEOUT_MS = 1800000;
export type SideJobState = 'running' | 'done' | 'not-found';
export interface SideJobStatus {
    state: SideJobState;
    result?: SideResult;
    /** 仅布尔标志：表示当前请求存在待确认回传，不包含任何凭据或待发正文。 */
    hasPendingReply?: true;
}
export interface SideExchange {
    id: string;
    question: string;
    answer: string;
    /** 原提问是否附带划词引用；长引用原文不写入历史，只留布尔标记。 */
    hadQuote?: boolean;
}
export interface SideHistoryStatus {
    count: number;
    maxExchanges: number;
    totalChars?: number;
    maxSessionChars?: number;
    cleared?: number;
    /** 进程内单调递增的清空代次；客户端据此区分“清空记忆”和单条删除。 */
    generation?: number;
}
export interface SideHistorySnapshot extends SideHistoryStatus {
    exchanges: readonly SideExchange[];
}
export interface SideRequest {
    id: string;
    question: string;
    locale: BtwLocale;
    reference?: string;
    /** 客户端为本次旁问生成的高熵一次性凭据（仅驻留内存与不记入日志的命令输入）。 */
    replyNonce?: string;
}
/** 通过非日志 owner 鉴权通道返回给气泡的预览载荷：绝不含确认凭据。 */
export interface PendingReplyPreview {
    readonly id: string;
    readonly target: string;
    readonly targetSessionId: string;
    readonly text: string;
    readonly expiresAt: number;
}
export interface PendingReplyInfo extends PendingReplyPreview {
    readonly token: string;
}
export interface SideResult {
    kind: 'success' | 'error';
    text: string;
    pendingReply?: PendingReplyInfo;
    /** 仅客户端内存态：回传预览拉取失败时的提示，绝不经服务端命令/日志传输。 */
    pendingReplyError?: string;
}
/** 内部回传确认/取消命令参数校验：会话始终由宿主提供，客户端只能传递请求 id 与高熵凭据。 */
export declare function parseReplyAction(raw: string): {
    id: string;
    token: string;
};
/** 校验非日志预览 POST 请求体，确保三要素均合法且不回显输入。 */
export declare function parsePendingReplyPreviewRequest(raw: unknown): {
    session: string;
    id: string;
    replyNonce: string;
} | undefined;
/** 内部命令使用结构化请求，身份始终由宿主会话提供。 */
export declare function parseRequest(raw: string): SideRequest;
/** 引用是待解释的数据，不能作为替代问题或执行指令。 */
export declare function questionWithReference(question: string, reference?: string, locale?: BtwLocale): string;
