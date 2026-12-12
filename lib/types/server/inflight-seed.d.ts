import type { Agent } from '@deepseek-ai/dsh-agent';
/**
 * 上下文完整版 fork provider 的名称。
 * 与官方 `fork` 同契约，区别在于：种子不只截到最后一个 `turn/end`，
 * 还会把父会话当前**尚未完成**的 turn（正在执行的工具调用）
 * 一并纳入，并使用宿主官方 `buildForkSeed` 产出的 `forked` 语义收尾事件补齐成合法的会话前缀。
 */
export declare const CONTEXT_INCLUSIVE_FORK_PROVIDER = "michengai-btw-fork";
/**
 * 用宿主的 forked 语义把「进行中轮次」渲染成随提问注入的参考文本。
 *
 * 与 {@link buildSideAskSeed} 是同一件事的两条通路，按宿主代际二选一：
 * - 老宿主能用 provider 自返 seed → 进行中轮次进种子，不需要这段文本；
 * - `0.3.0-alpha.1` 起宿主自己选历史（只到最后一个 `turn/end`）→ 只能作为
 *   *参考数据* 追加到提问里，才能让旁问看到「主会话现在在做什么」。
 *
 * 渲染刻度刻意保守：只取已完成轮次之后的事件（已完成轮次已由宿主继承，避免重复），
 * 单条截断、整段封顶；任何异常都返回空串（旁问宁可少一点背景，也不能因此失败）。
 *
 * 已知的极小竞态：本函数在**发起**旁问时取快照，宿主在**激活**子会话时选继承历史，
 * 两个时刻之间 open turn 若恰好收尾，同一轮会既进继承历史又进参考文本——表现为
 * 内容重复而非错乱，窗口为毫秒级，因此不做跨时刻加锁。
 *
 * @param parent - 触发旁问的父 Agent。
 * @param maxChars - 整段文本上限，默认 {@link MAX_OPEN_TURN_DIGEST_LENGTH}。
 * @returns 参考文本；父会话空闲、无父会话或渲染失败时为空串。
 */
export declare function buildOpenTurnDigest(parent: Agent | undefined, maxChars?: number): string;
/**
 * 参考文本的引导语：与提问正文之间保持清晰边界，并显式声明「只读参考」，
 * 避免模型把父会话未完成的计划当成自己的任务继续执行。
 * 采用中英双语：模型侧上下文不随界面语言切换，双语能同时覆盖中英路由。
 */
export declare const OPEN_TURN_DIGEST_HEADING: string;
/**
 * 计算一次旁问的 fork 种子事件。
 *
 * - 父会话空闲（没有开放 turn）：与官方 fork 逐字节一致——只取到最后一个 `turn/end`，
 *   保持与主会话的 prompt cache 前缀一致。
 * - 父会话正处于未完成的 turn：在完整事件前缀之后追加宿主 `forked` 收尾事件
 *   （未产生结果的工具调用 → 「forked 结果未知」的合成工具结果，再补 `step/end`、`turn/end (reason: forked)`），
 *   并规整 seq 保持连续递增，让种子成为合法、平衡的会话前缀，从而使旁问能看到当前轮次的提问与进行中的工具调用。
 *
 * @param parent - 触发旁问的父 Agent。
 * @returns 种子事件；父会话尚无任何内容时为空数组。
 */
export declare function buildSideAskSeed(parent: Agent | undefined, onFallback?: (error: unknown) => void): Promise<readonly unknown[]>;
/**
 * 构造上下文完整版 fork provider。
 *
 * 能力与官方 fork 完全一致，差别只在「种子延伸到进行中的 step」这件事上，
 * 而宿主两代对这件事的契约不同，因此同一个对象同时声明两套接口：
 *
 * 1. `0.2.2-rc.1` ~ `0.2.3-alpha.4`：宿主用 `prepareContinuable()` 取种子，
 *    我们的实现返回含进行中 step 的自建种子（`buildSideAskSeed`）。
 * 2. `0.3.0-alpha.1` 起：`@deepseek-ai/dsh-subagent` 移除了
 *    `SubagentProvider.prepareContinuable()`，改为要求 provider 声明
 *    `continuable: true`，由 subagent 管理器自己从父会话日志选历史
 *    （只 fork 到最后一个 `turn/end`，且不再接受 provider 自返 seed）。
 *    旧实现只带 `prepareContinuable`，会被 `registerProvider` 以
 *    `UNSUPPORTED_CAPABILITY` 拒绝，插件因此只能回退官方 `fork`。
 *
 * 所以这里补上 `continuable: true`：新宿主注册随即成功，旁问回到自家的
 * provider 上（继承上下文、caller 投递、回传路由都由管理器按官方语义处理），
 * 唯一退化的只是「父会话正在执行的 open turn」不再进入种子——这是宿主
 * 移除了自返 seed 契约后的既定行为，不是本插件可以绕过的。老宿主不认识该
 * 字段，仍然走 `prepareContinuable()` 分支，行为保持不变。
 */
export declare function createContextInclusiveForkProvider(onFallback?: (error: unknown) => void): {
    name: string;
    capabilities: {
        agentOptions: boolean;
        agentPreset: boolean;
        outputSchema: boolean;
        depthLimit: boolean;
    };
    inheritsParentContext: boolean;
    continuable: true;
    prepareContinuable(request: {
        parent?: Agent;
    }): Promise<{
        seed: readonly unknown[];
    } | {
        seed?: undefined;
    }>;
};
