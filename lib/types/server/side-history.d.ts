import type { SideExchange, SideHistoryStatus } from '../shared';
export type { SideExchange } from '../shared';
/**
 * 每个主会话独立维护的短期旁问记忆（仅内存，重启清空，不写入主会话记录）。
 * 支持单条截断、单会话总量上限、全局 LRU 与 TTL 过期淘汰。
 * 清空前在途任务的防写回与防暂存由 `SideJobs` 上的逐任务 `historyCleared` 标记负责，
 * 避免任何跨会话全局世代号污染或无界持久记账。
 */
export declare class SideHistory {
    private readonly bySession;
    get sessionCount(): number;
    list(sessionId: string): readonly SideExchange[];
    status(sessionId: string): SideHistoryStatus;
    /** 追加一条成功且非空的问答。 */
    append(sessionId: string, exchange: SideExchange): boolean;
    /** 按请求 id 移除单条历史（用于删除已完成气泡后同步忘记）。 */
    remove(sessionId: string, id: string): boolean;
    /** 清空指定主会话的全部短期记忆。 */
    clear(sessionId: string): number;
    dispose(): void;
    private touch;
    private pruneExpired;
    private evictOverflowSessions;
}
/**
 * 将旁问历史安全地格式化为受预算约束的 XML 块。
 * 放在当前提问之前、父会话继承消息之后，避免破坏主会话前缀缓存；
 * 超预算时优先丢弃最旧问答，保留最新上下文。
 */
export declare function formatSideHistory(exchanges: readonly SideExchange[], maxChars?: number): string;
