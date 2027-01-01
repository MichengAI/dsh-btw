import React from 'react';
import type { BtwTranslate } from '../locales';
import type { BtwSettingsHolder } from './settings-scope';
/** 从输入框按钮出发，仅捕获同一 `[data-conversation-scroll]` 正文容器内的合法消息选区。 */
export declare function captureSelectionFromComposer(buttonEl: Element): string | undefined;
/**
 * 输入框右侧可选旁问图标按钮（`conversation.input.right`）。
 *
 * 仅在 `showInputButton === true` 且非子代理会话时渲染，使用宿主原生 `Button` + `Tooltip`；
 * 按下指针时阻止默认失焦并先行捕获当前合法正文选区，点击后复用现有旁问弹窗。
 */
export declare function BtwInputButton({ sessionId, hidden, settings, t, }: {
    sessionId: string;
    hidden: boolean;
    settings: BtwSettingsHolder;
    t: BtwTranslate;
}): React.JSX.Element | null;
