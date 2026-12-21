import type { PendingReplyInfo, PendingReplyPreview } from '../shared';
export type ConfirmReplyOutcome = {
    readonly status: 'sent';
    readonly target: string;
    readonly targetSessionId: string;
} | {
    readonly status: 'missing' | 'expired' | 'forbidden' | 'already-used';
};
export type CancelReplyOutcome = 'cancelled' | 'missing' | 'expired' | 'forbidden';
/**
 * 服务端待确认回传队列（仅内存，重启自动失效）。
 * 所有权严格绑定 `(sessionId, id, token, targetSessionId, text, expiresAt)`：
 * - 客户端可传入每次旁问生成的高熵 `replyNonce`，服务端永不回显到任何命令事件、日志或 HTTP 查询响应；
 * - 每个旁问任务最多暂存一次；
 * - `confirm` 在真正调用 `deliver()` 前原子移除并写入墓碑，杜绝双击与并发重放；
 * - 取消、关闭/删除气泡、清空当前会话历史或超过 TTL 均立即失效。
 */
export declare class PendingReplies {
    private readonly ttlMs;
    private readonly pending;
    private readonly expiredKeys;
    private readonly consumedKeys;
    constructor(ttlMs?: number);
    private keyOf;
    stage(sessionId: string, id: string, historyEpoch: number, target: string, targetSessionId: string, text: string, deliver: () => void | Promise<void>, boundToken?: string): PendingReplyInfo | undefined;
    hasReady(sessionId: string, id: string, expectedEpoch?: number): boolean;
    takeReady(sessionId: string, id: string, expectedEpoch?: number): PendingReplyInfo | undefined;
    /** 仅返回预览正文与目标（不含 token）；严格校验会话与客户端凭据。 */
    getPreview(sessionId: string, id: string, replyNonce: string): PendingReplyPreview | undefined;
    discard(sessionId: string, id: string): boolean;
    discardSession(sessionId: string): number;
    confirm(sessionId: string, id: string, token: string): Promise<ConfirmReplyOutcome>;
    cancel(sessionId: string, id: string, token: string): CancelReplyOutcome;
    dispose(): void;
    private recordConsumed;
    private recordExpired;
    private prune;
}
