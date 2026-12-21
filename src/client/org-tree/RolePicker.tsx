import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useUi } from '../ui.js'
import type { OrgRoleChoice } from './types.js'

// Keep row actions outside the scrolling tree. Position in the panel's coordinate
// system, but fit inside the viewport and any enclosing scrollable dialog.
export function RowPopover({
  anchor,
  close,
  children,
  label,
}: {
  anchor: HTMLButtonElement
  close(): void
  children: ReactNode
  label: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dismiss = useRef(close)
  dismiss.current = close
  useLayoutEffect(() => {
    const box = ref.current!
    const container = (box.offsetParent as HTMLElement | null) ?? box.parentElement!
    const layout = (event?: Event) => {
      if (event?.target instanceof Node && box.contains(event.target)) return
      if (!anchor.isConnected) {
        dismiss.current()
        return
      }
      const base = container.getBoundingClientRect()
      const button = anchor.getBoundingClientRect()
      const left = Math.max(0, base.left) + 4
      const right = Math.min(window.innerWidth, base.right) - 4
      let top = 0,
        bottom = window.innerHeight
      for (let el = box.parentElement; el; el = el.parentElement) {
        const style = getComputedStyle(el)
        if (/auto|hidden|scroll|clip/.test(style.overflowY)) {
          const rect = el.getBoundingClientRect()
          top = Math.max(top, rect.top)
          bottom = Math.min(bottom, rect.bottom)
        }
      }
      box.style.maxWidth = Math.max(0, right - left) + 'px'
      const below = bottom - button.bottom - 8,
        above = button.top - top - 8
      const desiredHeight = box.querySelector('.rt-role-picker') ? 350 : box.scrollHeight
      const up = below < desiredHeight && above > below
      const available = Math.max(0, up ? above : below) + 'px'
      box.style.maxHeight = available
      box.style.setProperty('--rt-popover-height', available)
      const width = box.offsetWidth
      const flip = button.left + width > right
      box.dataset.side = flip ? 'left' : 'right'
      const x = Math.max(left, Math.min(right - width, flip ? button.right - width : button.left))
      box.style.left = x - base.left - container.clientLeft + container.scrollLeft + 'px'
      const y = up ? button.top - box.offsetHeight - 4 : button.bottom + 4
      box.style.top = y - base.top - container.clientTop + container.scrollTop + 'px'
    }
    const outside = (event: Event) => {
      if (event.target instanceof Node && !box.contains(event.target) && !anchor.contains(event.target))
        dismiss.current()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      dismiss.current()
      anchor.focus({ preventScroll: true })
    }
    layout()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => layout()) : undefined
    observer?.observe(box)
    observer?.observe(container)
    window.addEventListener('resize', layout)
    window.addEventListener('scroll', layout, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('click', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', layout)
      window.removeEventListener('scroll', layout, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('click', outside, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [anchor])
  return (
    <div ref={ref} className="rt-row-popover" role="group" aria-label={label}>
      {children}
    </div>
  )
}

export function RolePicker({
  mode,
  roles,
  disabled,
  onPick,
}: {
  mode: 'inline' | 'popover'
  roles: OrgRoleChoice[]
  disabled?: boolean
  onPick(role?: OrgRoleChoice): void
}) {
  const { t } = useUi()
  const root = useRef<HTMLDivElement>(null)
  const dutyTip = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [hovered, setHovered] = useState<{ id: string; left: number; top: number; above?: number }>()
  const needle = query.trim().toLocaleLowerCase()
  const matches = roles.filter(
    (role) =>
      role.revision != null &&
      [role.name, role.summary ?? ''].some((text) => text.toLocaleLowerCase().includes(needle)),
  )
  const preview = hovered ? matches.find((role) => role.id === hovered.id) : undefined

  useLayoutEffect(() => {
    const tip = dutyTip.current
    if (!tip || !hovered) return
    const height = tip.getBoundingClientRect().height
    const bottom = window.innerHeight - 8
    const preferredTop = hovered.above !== undefined && hovered.top + height > bottom
      ? hovered.above - height
      : hovered.top
    tip.style.top = Math.max(8, Math.min(bottom - height, preferredTop)) + 'px'
    function dismiss() {
      setHovered(undefined)
    }
    window.addEventListener('resize', dismiss)
    return () => window.removeEventListener('resize', dismiss)
  }, [hovered, preview])

  function showDuty(roleId: string, button: HTMLButtonElement) {
    const btn = button.getBoundingClientRect()
    const card = root.current?.getBoundingClientRect()
    const tipWidth = Math.min(260, window.innerWidth - 16)
    const narrow = window.innerWidth <= 600
    if (mode === 'popover' && card && !narrow) {
      const rightSpace = window.innerWidth - card.right - 8
      const leftSpace = card.left - 8
      const left =
        rightSpace >= tipWidth || rightSpace >= leftSpace
          ? Math.min(window.innerWidth - tipWidth - 8, card.right + 8)
          : Math.max(8, card.left - tipWidth - 8)
      setHovered({ id: roleId, left, top: btn.top - 4 })
      return
    }
    const left = Math.max(8, Math.min(window.innerWidth - tipWidth - 8, btn.left))
    setHovered({ id: roleId, left, top: btn.bottom + 6, above: btn.top - 6 })
  }

  return (
    <div ref={root} className="rt-role-picker" data-mode={mode}>
      <div className="rt-role-search">
        <svg className="rt-role-search-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <input
          type="search"
          autoFocus={mode === 'popover'}
          value={query}
          disabled={disabled}
          placeholder={t('rolePickerSearch')}
          aria-label={t('rolePickerSearch')}
          onChange={(event) => {
            setQuery(event.target.value)
            setHovered(undefined)
          }}
        />
      </div>
      <div
        className="rt-role-list"
        onScroll={() => setHovered(undefined)}
        onMouseLeave={() => setHovered(undefined)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHovered(undefined)
        }}
      >
        {matches.map((role) => (
          <button
            key={role.id}
            type="button"
            className="rt-role-item"
            disabled={disabled}
            data-active={preview?.id === role.id || undefined}
            onMouseEnter={(event) => showDuty(role.id, event.currentTarget)}
            onMouseLeave={() => setHovered((cur) => (cur?.id === role.id ? undefined : cur))}
            onFocus={(event) => showDuty(role.id, event.currentTarget)}
            onClick={() => onPick(role)}
          >
            + {role.name}
          </button>
        ))}
        {!matches.length && (
          <small className="rt-role-empty" role="status">
            {t('rolePickerEmpty')}
          </small>
        )}
      </div>
      <div className="rt-role-footer">
        <button className="rt-role-temporary" type="button" disabled={disabled} onClick={() => onPick()}>
          + {t('temporarySeat')}
        </button>
      </div>
      {preview && hovered && typeof document !== 'undefined' && createPortal(
        <div ref={dutyTip} className="rt-role-duty-tip" role="tooltip" style={{ left: hovered.left }}>
          <span className="rt-role-duty-label">{t('rolePickerDutyTitle')}</span>
          <strong className="rt-role-duty-name">{preview.name}</strong>
          <p className={!preview.summary?.trim() ? 'rt-role-duty-empty' : undefined}>
            {preview.summary?.trim() || t('rolePickerNoSummary')}
          </p>
        </div>,
        document.body,
      )}
    </div>
  )
}
