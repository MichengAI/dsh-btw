import React, { type ReactNode, type ReactElement } from 'react'

export function Modal({
  open,
  onClose,
  title,
  closeLabel,
  children,
  footer,
  className,
}: {
  open: boolean
  onClose?: () => void
  title?: string
  closeLabel?: string
  children?: ReactNode
  footer?: ReactNode
  className?: string
}): ReactElement | null {
  if (!open) return null
  return (
    <dialog
      open
      className={`dsh-modal-mock btw-selection-dialog ${className ?? ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="dsh-modal-header">
        <h2>{title}</h2>
        <button type="button" aria-label={closeLabel} onClick={onClose}>×</button>
      </div>
      <div className="dsh-modal-body">{children}</div>
      {footer && <div className="dsh-modal-footer">{footer}</div>}
    </dialog>
  )
}

export function Button({
  variant,
  size,
  icon,
  disabled,
  onClick,
  onPointerDown,
  onMouseDown,
  onPointerCancel,
  onBlur,
  children,
  className,
  type = 'button',
  'aria-label': ariaLabel,
  title,
  'data-btw-input-button': dataBtwInputButton,
  ...rest
}: {
  variant?: string
  size?: 'md' | 'sm'
  icon?: ReactNode
  disabled?: boolean
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  onPointerDown?: React.PointerEventHandler<HTMLButtonElement>
  onMouseDown?: React.MouseEventHandler<HTMLButtonElement>
  onPointerCancel?: React.PointerEventHandler<HTMLButtonElement>
  onBlur?: React.FocusEventHandler<HTMLButtonElement>
  children?: ReactNode
  className?: string
  type?: 'button' | 'submit' | 'reset'
  'aria-label'?: string
  title?: string
  'data-btw-input-button'?: string
  [key: string]: unknown
}): ReactElement {
  return (
    <button
      type={type}
      disabled={disabled}
      aria-label={ariaLabel}
      title={title}
      data-btw-input-button={dataBtwInputButton}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onMouseDown={onMouseDown}
      onPointerCancel={onPointerCancel}
      onBlur={onBlur}
      className={`dsh-button-mock ${variant ? `dsh-button-${variant}` : ''} ${size ? `dsh-button-${size}` : ''} ${className ?? ''}`}
      {...rest}
    >
      {icon != null && <span className="dsh-button-icon-mock">{icon}</span>}
      {children}
    </button>
  )
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  title,
  className,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      title={title}
      className={`dsh-switch-mock ${className ?? ''}`}
      onClick={() => { if (!disabled) onChange(!checked) }}
    />
  )
}

export function Tooltip({
  label,
  side,
  portal,
  children,
}: {
  label: string | (() => string)
  side?: string
  delayMs?: number
  disabled?: boolean
  portal?: boolean
  children: ReactElement
}): ReactElement {
  const text = typeof label === 'function' ? label() : label
  return React.cloneElement(children as ReactElement<Record<string, unknown>>, {
    'data-tooltip-label': text,
    'data-tooltip-side': side,
    'data-tooltip-portal': portal ? 'true' : undefined,
  })
}

export function ReferenceChip({
  appearance,
  label,
  title,
  onActivate,
}: {
  appearance: 'session' | 'file' | 'folder' | 'skill' | 'command'
  label: string
  title?: string
  onActivate?: () => void
}): ReactElement {
  return (
    <button
      type="button"
      data-ref-chip={appearance}
      title={title}
      onClick={onActivate}
      className="dsh-reference-chip-mock"
    >
      <span className="dsh-ref-label">{label}</span>
    </button>
  )
}

export function QuotePreview({ text }: { text: string }): ReactElement {
  return (
    <span className="dsh-quote-preview-mock" data-quote-preview="" title={text}>
      {text}
    </span>
  )
}
