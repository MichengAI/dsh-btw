/**
 * UTF-16 长度上限约束，供协议校验、界面文案与状态机共享：
 * - MAX_QUESTION_LENGTH: 单次提问文本上限（8,000 字符）
 * - MAX_REFERENCE_LENGTH: 单次划词选区原文上限（8,000 字符，单条引用与旁问共用）
 * - MAX_TOTAL_QUOTES_LENGTH: 会话草稿内多条引用合计总长度上限（16,000 字符，最多容纳多条选区参考）
 */
export declare const MAX_QUESTION_LENGTH = 8000;
export declare const MAX_REFERENCE_LENGTH = 8000;
export declare const MAX_TOTAL_QUOTES_LENGTH = 16000;
/**
 * 旁问子代理的输出预算上限（completion tokens）。
 *
 * 旁问会继承整段主任务上下文；如果同时继承主任务的 max_tokens（例如 1M 窗口路由上的
 * 256,000），「继承的历史 + 输出预留」很容易越过上游窗口，表现为 HTTP 400
 * (`requested N tokens (X in the messages, Y in the completion)`)。
 * 旁问只做一次性只读回答，不需要主任务级别的输出预算，因此固定压到 32,000：
 * 既够写长答案，也给历史留出余量；确需更大预算时可在此调整。
 */
export declare const SIDE_MAX_OUTPUT_TOKENS = 32000;
/**
 * 进行中轮次（open turn）参考文本上限。
 *
 * 0.3.0-alpha.1 起宿主不再接受 provider 自返 seed，由 subagent 管理器自己选历史
 * （只 fork 到最后一个 `turn/end`），进行中的轮次因此进不了种子。为了让旁问在
 * 「主会话正在干活」这个主场景下仍然看得到上下文，插件把这部分事件渲染成参考文本
 * 随提问一起注入（见 `buildOpenTurnDigest`）。
 *
 * - MAX_OPEN_TURN_DIGEST_LENGTH: 整段参考文本的 UTF-16 总长上限（约 1–2k tokens）
 * - MAX_OPEN_TURN_ITEM_LENGTH: 单条消息/工具结果的截断上限，避免一条巨型工具输出吃掉整个预算
 */
export declare const MAX_OPEN_TURN_DIGEST_LENGTH = 4000;
export declare const MAX_OPEN_TURN_ITEM_LENGTH = 800;
/**
 * 设置项输入上限，Host 解析与客户端卡片共用，避免两侧各写一份而漂移：
 * - MAX_TOOL_NAME_LENGTH: 单个放行工具名的字符上限
 * - MAX_PROMPT_LENGTH: 自定义提示词的 UTF-16 长度上限（与提问文本同量级）
 */
export declare const MAX_TOOL_NAME_LENGTH = 120;
export declare const MAX_PROMPT_LENGTH = 8000;
/** 旁问历史按主会话保留的最近问答组数，与 Claude Code 的 20 组上限一致。 */
export declare const MAX_SIDE_HISTORY_EXCHANGES = 20;
