import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { Check, ChevronDown, ChevronUp, Copy, LoaderCircle, MessageCircle, Square, Trash2, X } from 'lucide-react'
import { AnswerMarkdown } from './answer-markdown'
import type { Bubble, BubbleStore } from './bubbles'
import type { BtwTranslate } from '../locales'

const HISTORY_POLL_MS = 5_000

export function BubbleView({ item, close, t, collapsed, onToggleCollapse, onConfirmReply, onCancelReply }: {
  item: Bubble
  close: () => void
  t: BtwTranslate
  collapsed: boolean
  onToggleCollapse: () => void
  onConfirmReply?: () => void
  onCancelReply?: () => void
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const busy = item.phase === 'answering' || item.phase === 'closing'
  const labels = useMemo(() => ({
    code: { copyLabel: t('action.copyCode'), copiedLabel: t('action.copiedCode') },
    footnotes: t('bubble.footnotes'),
  }), [t])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(item.answer)
      setCopied(true)
      setCopyError(false)
    } catch { setCopyError(true) }
  }
  const stopOrCloseTitle = item.closeFailed
    ? t('action.retryClose')
    : t(item.phase === 'answering' ? 'action.stop' : 'action.close')
  return <article className="btw-bubble" data-btw-phase={item.phase} aria-label={t('bubble.label')}>
    <div className="btw-header">
      <span className="btw-symbol"><MessageCircle size={16} /></span>
      <span className="btw-question">{item.question}</span>
      <div className="btw-actions">
        {item.answer && <button type="button" title={t(copied ? 'action.copied' : 'action.copy')} aria-label={t('action.copy')} onClick={() => { void copy() }}>{copied ? <Check size={16} /> : <Copy size={16} />}</button>}
        <button type="button" title={t(collapsed ? 'action.expand' : 'action.collapse')} aria-label={t(collapsed ? 'action.expand' : 'action.collapse')} aria-expanded={!collapsed} onClick={onToggleCollapse}>{collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</button>
        <button
          type="button"
          className={item.phase === 'answering' ? 'btw-action-stop' : undefined}
          title={stopOrCloseTitle}
          aria-label={stopOrCloseTitle}
          disabled={item.phase === 'closing'}
          onClick={close}
        >
          {item.phase === 'answering' ? <Square size={14} /> : <X size={16} />}
        </button>
      </div>
    </div>
    {!collapsed && item.reference && <details className="btw-reference"><summary>{t('selection.reference')}</summary><blockquote>{item.reference}</blockquote></details>}
    {busy && <div className="btw-status" role="status"><LoaderCircle size={14} className="btw-spinner" />{t(item.phase === 'closing' ? 'status.closing' : 'status.answering')}</div>}
    {!collapsed && item.answer && <div className="btw-answer"><AnswerMarkdown text={item.answer} labels={labels} imageLabel={t('bubble.image')} /></div>}
    {!collapsed && item.pendingReply && (item.replyState === 'pending' || item.replyState === 'sending') && (
      <div className="btw-reply-confirm" role="region" aria-label={t('reply.confirmTitle', { target: item.pendingReply.target })}>
        <div className="btw-reply-confirm-title">{t('reply.confirmTitle', { target: item.pendingReply.target })}</div>
        <pre className="btw-reply-preview">{item.pendingReply.text}</pre>
        <p className="btw-reply-confirm-note">{t('reply.confirmNote')}</p>
        <div className="btw-confirm-actions">
          <Button variant="ghost" size="sm" disabled={item.replyState === 'sending'} onClick={onCancelReply}>
            {t('reply.cancel')}
          </Button>
          <Button variant="primary" size="sm" disabled={item.replyState === 'sending'} onClick={onConfirmReply}>
            {t(item.replyState === 'sending' ? 'reply.sending' : 'reply.confirmAction')}
          </Button>
        </div>
      </div>
    )}
    {!collapsed && item.replyState === 'sent' && <p className="btw-reply-status" role="status">{t('reply.sent')}</p>}
    {!collapsed && item.replyState === 'cancelled' && <p className="btw-reply-status" role="status">{t('reply.cancelled')}</p>}
    {(item.replyState === 'error' || item.replyState === 'unknown') && item.replyError && <p className="btw-error" role="alert">{item.replyError}</p>}
    {item.error && <p className="btw-error" role="alert">{item.closeFailed ? t('error.close', { detail: item.error }) : item.error}</p>}
    {copyError && <p className="btw-error" role="alert">{t('error.copy')}</p>}
  </article>
}

export function BubbleDock({ store, sessionId, t }: { store: BubbleStore; sessionId: string; t: BtwTranslate }): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const memory = useSyncExternalStore(store.subscribe, () => store.getMemoryStatus(sessionId), () => store.getMemoryStatus(sessionId))
  const items = snapshot.filter(item => item.sessionId === sessionId)
  const latestId = items.at(-1)?.id
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState('')
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId

  // 手动覆盖状态：记录用户手动指定的展开 id（或 null 全部收起），同时记录设置该偏好时见到的气泡集合
  const [manual, setManual] = useState<{ id: string | null; knownIds: readonly string[] } | undefined>()

  useEffect(() => {
    const controller = new AbortController()
    setConfirmOpen(false)
    setClearing(false)
    setClearError('')
    setManual(undefined)
    void store.refreshHistory(sessionId, false, controller.signal)
    const poll = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void store.refreshHistory(sessionId, true, controller.signal)
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void store.refreshHistory(sessionId, true, controller.signal)
    }
    const onFocus = () => { void store.refreshHistory(sessionId, true, controller.signal) }
    const timer = typeof setInterval === 'function' ? setInterval(poll, HISTORY_POLL_MS) : undefined
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    return () => {
      controller.abort()
      if (timer !== undefined) clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
    }
  }, [store, sessionId])

  useEffect(() => {
    if (memory.count === 0 && confirmOpen && !clearing) {
      setConfirmOpen(false)
      setClearError('')
    }
  }, [memory.count, confirmOpen, clearing])

  // 仅当新气泡产生时（当前列表出现以往未见的新 id），才抢走展开焦点；单纯删除气泡不重置用户的手动偏好
  const hasNewlyAddedBubble = manual !== undefined && items.some(item => !manual.knownIds.includes(item.id))
  const currentIds = items.map(item => item.id)

  const isPinnedValid = manual !== undefined && !hasNewlyAddedBubble && manual.id !== null
    ? items.some(item => item.id === manual.id)
    : false

  const effectiveExpandedId = manual === undefined || hasNewlyAddedBubble
    ? latestId
    : (manual.id === null ? null : (isPinnedValid ? manual.id : latestId))

  const handleConfirmClear = async () => {
    const targetSession = sessionId
    setClearing(true)
    setClearError('')
    try {
      await store.clearHistory(targetSession)
      if (activeSessionRef.current === targetSession) {
        setConfirmOpen(false)
      }
    } catch (error) {
      if (activeSessionRef.current === targetSession) {
        setClearError(t('history.clearError', { detail: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      if (activeSessionRef.current === targetSession) {
        setClearing(false)
      }
    }
  }

  if (!items.length && memory.count === 0) return null
  return <div className="btw-dock">
    {memory.count > 0 && (
      <div className="btw-memory-bar" role="region" aria-label={t('history.label', { count: memory.count, max: memory.maxExchanges })}>
        <span className="btw-memory-count">{t('history.label', { count: memory.count, max: memory.maxExchanges })}</span>
        <Button
          variant="ghost"
          size="sm"
          disabled={clearing}
          onClick={() => { setClearError(''); setConfirmOpen(true) }}
        >
          <Trash2 size={13} />
          {t(clearing ? 'history.clearing' : 'history.clear')}
        </Button>
      </div>
    )}
    {clearError && !confirmOpen && <p className="btw-memory-error" role="alert">{clearError}</p>}
    {items.map(item => (
      <BubbleView
        key={item.id}
        item={item}
        t={t}
        collapsed={item.id !== effectiveExpandedId}
        onToggleCollapse={() => {
          if (item.id === effectiveExpandedId) setManual({ id: null, knownIds: currentIds })
          else setManual({ id: item.id, knownIds: currentIds })
        }}
        close={() => { void store.close(item.id) }}
        onConfirmReply={() => { void store.confirmReply(item.id) }}
        onCancelReply={() => { void store.cancelReply(item.id) }}
      />
    ))}
    <Modal
      open={confirmOpen}
      onClose={() => { if (!clearing) setConfirmOpen(false) }}
      title={t('history.confirmTitle')}
      closeLabel={t('selection.cancel')}
      footer={
        <div className="btw-confirm-actions">
          <Button variant="ghost" disabled={clearing} onClick={() => setConfirmOpen(false)}>{t('selection.cancel')}</Button>
          <Button variant="primary" disabled={clearing} onClick={() => { void handleConfirmClear() }}>
            {t(clearing ? 'history.clearing' : 'history.confirmAction')}
          </Button>
        </div>
      }
    >
      <p className="btw-confirm-body">{t('history.confirmBody', { count: memory.count })}</p>
      {clearError && <p className="btw-error" role="alert">{clearError}</p>}
    </Modal>
  </div>
}
