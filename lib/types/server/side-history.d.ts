import type { SideExchange } from '../shared';
export type { SideExchange } from '../shared';
/** 每个主会话独立保存最近若干组旁问问答；仅驻留内存，不写入主会话日志。 */
export declare class SideHistory {
    private readonly bySession;
    list(sessionId: string): readonly SideExchange[];
    append(sessionId: string, exchange: SideExchange): void;
    /** 用户从界面关闭气泡时调用；删除后下一次旁问不会再看到这组问答。 */
    remove(sessionId: string, id: string): void;
}
/** 历史放在当前问题之前、父会话消息之后，避免把旧旁问插回主历史破坏前缀缓存。 */
export declare function formatSideHistory(exchanges: readonly SideExchange[]): string;
