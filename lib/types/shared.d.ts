export { MAX_QUESTION_LENGTH, MAX_REFERENCE_LENGTH, MAX_TOTAL_QUOTES_LENGTH } from './limits';
import { type BtwLocale } from './locales';
export declare const RUN_COMMAND = "btw-run";
export declare const CLOSE_COMMAND = "btw-close";
export declare const QUERY_COMMAND = "btw-query";
export declare const INTERNAL_COMMANDS: readonly ["btw-run", "btw-close", "btw-query"];
export declare const JOB_ROUTE_PATH = "/api/michengai-btw/job";
export declare const DEFAULT_TIMEOUT_MS = 1800000;
export type SideJobState = 'running' | 'done' | 'not-found';
export interface SideJobStatus {
    state: SideJobState;
    result?: SideResult;
}
export interface SideExchange {
    id: string;
    question: string;
    answer: string;
}
export interface SideRequest {
    id: string;
    question: string;
    locale: BtwLocale;
    reference?: string;
}
export interface SideResult {
    kind: 'success' | 'error';
    text: string;
}
/** 内部命令使用结构化请求，身份始终由宿主会话提供。 */
export declare function parseRequest(raw: string): SideRequest;
/** 引用是待解释的数据，不能作为替代问题或执行指令。 */
export declare function questionWithReference(question: string, reference?: string, locale?: BtwLocale): string;
