import React, { useEffect, useRef, useSyncExternalStore } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { MessageCircle } from 'lucide-react'
import type { BtwTranslate } from '../locales'
import { triggerAskModal } from './NativeBtwAsk'
import { captureSelectionDetails } from './selection'
import type { BtwSettingsHolder } from './settings-scope'

/** 从输入框按钮出发，仅捕获同一 `[data-conversation-scroll]` 正文容器内的合法消息选区。 */
export function captureSelectionFromComposer(buttonEl: Element): string | undefined {
  const scope = buttonEl.closest<HTMLElement>('[data-conversation-scroll]')
  if (!scope) return undefined
  const selection = scope.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return undefined
  const startNode = selection.getRangeAt(0).startContainer
  const target = startNode.nodeType === 1 ? startNode as Element : startNode.parentElement
  if (!target) return undefined
  return captureSelectionDetails(scope, target)?.text
}

/**
 * 输入框右侧可选旁问图标按钮（`conversation.input.right`）。
 *
 * 仅在 `showInputButton === true` 且非子代理会话时渲染，使用宿主原生 `Button` + `Tooltip`；
 * 按下指针时阻止默认失焦并先行捕获当前合法正文选区，点击后复用现有旁问弹窗。
 */
export function BtwInputButton({
  sessionId,
  hidden,
  settings,
  t,
}: {
  sessionId: string
  hidden: boolean
  settings: BtwSettingsHolder
  t: BtwTranslate
}): React.JSX.Element | null {
  const enabled = useSyncExternalStore(
    settings.subscribe,
    settings.getShowInputButton,
    settings.getShowInputButton,
  )
  const pendingRef = useRef<{ text: string | undefined; active: boolean }>({ text: undefined, active: false })
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const releaseRef = useRef<{ doc: Document; onRelease: () => void; onCancel: () => void } | undefined>(undefined)

  const clearTimer = () => {
    if (clearTimerRef.current !== undefined) {
      clearTimeout(clearTimerRef.current)
      clearTimerRef.current = undefined
    }
  }

  const detachReleaseListeners = () => {
    const current = releaseRef.current
    if (!current) return
    releaseRef.current = undefined
    current.doc.removeEventListener('pointerup', current.onRelease)
    current.doc.removeEventListener('mouseup', current.onRelease)
    current.doc.removeEventListener('pointercancel', current.onCancel)
  }

  const clearPending = () => {
    clearTimer()
    detachReleaseListeners()
    pendingRef.current = { text: undefined, active: false }
  }

  useEffect(() => () => {
    clearPending()
  }, [])

  if (hidden || !enabled) return null

  const scheduleClearAfterRelease = (doc: Document) => {
    if (releaseRef.current?.doc === doc) return
    detachReleaseListeners()
    const onRelease = () => {
      detachReleaseListeners()
      clearTimer()
      clearTimerRef.current = setTimeout(() => {
        clearPending()
      }, 0)
    }
    const onCancel = () => {
      clearPending()
    }
    releaseRef.current = { doc, onRelease, onCancel }
    doc.addEventListener('pointerup', onRelease)
    doc.addEventListener('mouseup', onRelease)
    doc.addEventListener('pointercancel', onCancel)
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    clearTimer()
    pendingRef.current = {
      text: captureSelectionFromComposer(event.currentTarget),
      active: true,
    }
    scheduleClearAfterRelease(event.currentTarget.ownerDocument)
  }

  const handleMouseDown = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    // 真实浏览器会先派发 pointerdown 再派发 mousedown，仅在尚未捕获时补充读取以兼容只派发 mousedown 的环境。
    if (!pendingRef.current.active) {
      pendingRef.current = {
        text: captureSelectionFromComposer(event.currentTarget),
        active: true,
      }
      scheduleClearAfterRelease(event.currentTarget.ownerDocument)
    }
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    const cached = event.detail > 0 && pendingRef.current.active ? pendingRef.current.text : undefined
    clearPending()
    const reference = cached ?? captureSelectionFromComposer(event.currentTarget) ?? ''
    if (!triggerAskModal(sessionId, reference)) {
      console.debug?.('[dsh-btw] input button ask handler unavailable for session:', sessionId)
    }
  }

  const label = t('composer.askButton')

  return (
    <Tooltip label={label} side="top" delayMs={500} portal>
      <Button
        variant="ghost"
        size="sm"
        icon={<MessageCircle size={16} />}
        aria-label={label}
        data-btw-input-button=""
        onPointerDown={handlePointerDown}
        onMouseDown={handleMouseDown}
        onBlur={clearPending}
        onClick={handleClick}
      />
    </Tooltip>
  )
}
