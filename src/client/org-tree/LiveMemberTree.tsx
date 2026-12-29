import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { RoleTeamRpc } from '../../shared/index.js'
import { canReport, ReportOption } from '../workbench/ReportOption.js'
import { BriefConflictDialog } from './BriefConflictDialog.js'
import {
  isTopologyConflict, topologyConflictCode, Notice, StopTeamModal, friendlyError, teamError, useAction, useUi,
  type Seat, type FederatedTeamDetail as Detail, type Ui,
} from '../ui.js'
import {
  briefChanges,
  projectBriefs,
  type BriefMove,
  children,
  fromDetail,
  middleManagerMissingDuty,
  mime,
  relocate,
  topology,
  uniqueId,
  validate,
  type Destination,
  type Item,
  type ScheduleChange,
  type Tree,
} from './model.js'
import { useActivitySummary } from '../workbench/activity.js'
import { formatElapsed } from '../workbench/TaskBoard.js'
import { RolePicker, RowPopover } from './RolePicker.js'
import type { OrgRoleChoice } from './types.js'

export interface LiveMemberTreeProps {
  runId: string
  teamTitle?: string
  seats: Seat[]
  active: boolean
  target: string
  selected?: Seat
  roles: OrgRoleChoice[]
  mobile?: boolean
  forceOpenTick?: number
  seatMenuOpen?: boolean
  activeDelegations?: Detail['activeDelegations']
  busySeatIds?: readonly string[]
  backgroundJobSeatIds?: readonly string[]
  hostBusySessionIds?: ReadonlySet<string>
  hostBgJobSessionIds?: ReadonlySet<string>
  pendingApprovalSeatIds?: readonly string[]
  interruptedSnapshot?: Detail['interruptedSnapshot']
  select(seatId: string): void
  openContext?(event: MouseEvent<HTMLElement>, seat: Seat): void
  onOpenBrief?: (target: { kind: 'charter' } | { kind: 'group'; seatId: string }) => void
  onOpenEditor?(): void
  onChanged(): void
  renderSeatLabel(
    seat: Seat,
    badge?: 'orgTreeLeaderBadge' | 'orgTreeManagerBadge',
    extraWorkingIds?: ReadonlySet<string>,
    backgroundJobIds?: ReadonlySet<string>,
  ): ReactNode
}

// Compare settled layout coordinates, independently of in-flight ancestor/child translations.
export function useTreeFlip(layout: string, keepHiddenPositions = false, suppressAnimate = false) {
  const container = useRef<HTMLDivElement>(null)
  const previous = useRef(new Map<string, { x: number; y: number; parent?: string }>())
  const motions = useRef(new WeakMap<HTMLElement, Animation>())
  useLayoutEffect(() => {
    const root = container.current
    if (!root) {
      previous.current.clear()
      return
    }
    const origin = root.getBoundingClientRect()
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const next = new Map<string, { x: number; y: number; parent?: string }>()
    const offsets = new Map<string, { x: number; y: number }>()
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-flip-id]')).filter(
      (node) => !node.closest('[hidden]'),
    )
    // Batch reads before starting animations. A transferred chip can have a new DOM node but the same ID.
    for (const node of nodes) {
      const id = node.dataset.flipId!
      const parent = node.parentElement?.closest<HTMLElement>('[data-flip-id]')?.dataset.flipId
      const ancestor = parent && offsets.get(parent)
      let x = ancestor ? ancestor.x : 0,
        y = ancestor ? ancestor.y : 0
      if (motions.current.get(node)?.playState === 'running') {
        const transform = getComputedStyle(node).transform
        if (transform && transform !== 'none') {
          const matrix = new DOMMatrixReadOnly(transform)
          x += matrix.m41
          y += matrix.m42
        }
      }
      offsets.set(id, { x, y })
      const rect = node.getBoundingClientRect()
      next.set(id, {
        x: rect.left - origin.left + root.scrollLeft - x,
        y: rect.top - origin.top + root.scrollTop - y,
        parent,
      })
    }
    const starts = new Map<string, { x: number; y: number }>()
    for (const node of nodes) {
      const id = node.dataset.flipId!,
        pos = next.get(id)!,
        old = previous.current.get(id)
      const offset = offsets.get(id)!
      const inherited = pos.parent ? starts.get(pos.parent) : undefined
      let dx = offset.x,
        dy = offset.y
      if (
        !suppressAnimate &&
        old &&
        (Math.abs(pos.x - old.x) > 0.25 || Math.abs(pos.y - old.y) > 0.25 || pos.parent !== old.parent)
      ) {
        const newParentOffset = pos.parent ? offsets.get(pos.parent) : undefined
        const oldParentOffset = old.parent ? offsets.get(old.parent) : undefined
        dx += old.x - pos.x + (oldParentOffset?.x ?? 0) - (newParentOffset?.x ?? 0)
        dy += old.y - pos.y + (oldParentOffset?.y ?? 0) - (newParentOffset?.y ?? 0)
        const localX = dx - (inherited?.x ?? 0),
          localY = dy - (inherited?.y ?? 0)
        motions.current.get(node)?.cancel()
        if (!reduced && node.animate && (localX || localY)) {
          const animation = node.animate(
            [{ transform: 'translate(' + localX + 'px,' + localY + 'px)' }, { transform: 'translate(0,0)' }],
            { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
          motions.current.set(node, animation)
        }
      }
      starts.set(id, { x: dx, y: dy })
    }
    if (keepHiddenPositions) {
      for (const [id, pos] of previous.current) if (!next.has(id)) next.set(id, pos)
    }
    previous.current = next
  }, [layout, keepHiddenPositions, suppressAnimate])
  return container
}

export function dropKey(dest: Destination) {
  return dest.kind === 'parent' ? 'parent:' + dest.id : dest.kind
}
export function unchangedSeatDrop(tree: Tree | undefined, item: Item, dest: Destination) {
  if (!tree || item.kind !== 'seat') return false
  if (dest.kind === 'leader') return tree.leader === item.id
  if (dest.kind !== 'parent') return false
  return dest.id === item.id || tree.seats.find((s) => s.seatId === item.id)?.parentSeatId === dest.id
}

export function subtreeDragLabel(tree: Tree | undefined, item: Item, label: string, t: Ui['t']) {
  if (item.kind !== 'seat' || !tree) return label
  const branch = new Set([item.id])
  for (const id of branch) for (const child of children(tree, id)) branch.add(child.seatId)
  return branch.size === 1
    ? label
    : t('liveTreeDragSubtree')
        .replace('{name}', () => label)
        .replace('{n}', String(branch.size - 1))
}

export type Insertion = { row: string; edge: 'above' | 'below'; promote: boolean }
type Hit = { dest: Destination; line?: Insertion }
export function InsertionLine({ line, invalid, label }: { line: Insertion; invalid: boolean; label: string }) {
  return (
    <span
      aria-hidden="true"
      className="rt-tree-insertion"
      data-edge={line.edge}
      data-invalid={invalid || undefined}
    >
      {line.promote && <small>{label}</small>}
    </span>
  )
}
type PointerDragOptions = {
  blocked: boolean
  isItemBlocked?: (item: Item) => boolean
  onBlockedDrag?: (item: Item) => void
  start(item: Item): void
  hover(item: Item, dest?: Destination, line?: Insertion): void
  finish(item: Item, dest?: Destination): void
}
// Native DnD is a fallback. Once a primary pointer owns a gesture, only its release can commit it.
export function usePointerTreeDrag(options: PointerDragOptions) {
  const latest = useRef(options)
  latest.current = options
  const release = useRef<() => void>()
  const clearClick = useRef<() => void>()
  useEffect(
    () => () => {
      release.current?.()
      clearClick.current?.()
    },
    [],
  )

  const pointerOnly = typeof window !== 'undefined' && typeof window.PointerEvent === 'function'
  function bind(item: Item, label: () => string) {
    const itemBlocked = options.blocked || !!options.isItemBlocked?.(item)
    return {
      'data-tree-drag-source': true,
      'data-drag-disabled': itemBlocked || undefined,
      draggable: !pointerOnly && (!itemBlocked || !!options.onBlockedDrag),
      onPointerDown(e: ReactPointerEvent<HTMLElement>) {
        const nowBlocked = latest.current.blocked || !!latest.current.isItemBlocked?.(item)
        if (e.button !== 0 || e.isPrimary === false || (nowBlocked && !latest.current.onBlockedDrag) || release.current) return
        const source = e.currentTarget
        const target = e.target instanceof Element ? e.target : null
        const control = target?.closest('button,input,textarea,select,a,[contenteditable=true]')
        if (
          target?.closest('[data-tree-drag-source]') !== source ||
          (control && control !== source && source.contains(control))
        )
          return
        const root = source.closest<HTMLElement>('[data-tree-drag-root]')
        if (!root) return
        e.stopPropagation()
        clearClick.current?.()
        const id = e.pointerId,
          startX = e.clientX,
          startY = e.clientY
        let ghost: HTMLDivElement | undefined
        let denied = false
        let lastKey: string | undefined
        let frame = 0,
          x = startX,
          y = startY
        const controller = new window.AbortController()
        const listen = { capture: true, signal: controller.signal }
        const hit = (px: number, py: number): Hit | undefined => {
          const hits = document.elementsFromPoint?.(px, py) ?? [document.elementFromPoint?.(px, py)]
          for (const element of hits) {
            if (!element || element === ghost) continue
            if (!root.contains(element)) return
            const zone = element.closest<HTMLElement>('[data-drop-dest]')
            if (!zone) {
              const leader = root.querySelector<HTMLElement>('[data-tree-leader=true]')
              const rect = leader?.getBoundingClientRect()
              if (
                item.kind === 'seat' &&
                leader &&
                rect &&
                rect.height &&
                py < rect.top &&
                py >= rect.top - 14 &&
                px >= rect.left &&
                px <= rect.right
              ) {
                return {
                  dest: { kind: 'leader' },
                  line: { row: leader.dataset.seat!, edge: 'above', promote: true },
                }
              }
              continue
            }
            if (zone.closest('[data-tree-drag-root]') !== root) continue
            const key = zone.dataset.dropDest!
            if (key === 'leader' || key === 'tray') return { dest: { kind: key } }
            if (key.startsWith('parent:')) {
              const row = key.slice(7)
              if (item.kind === 'seat') {
                const rect = zone.getBoundingClientRect()
                const leader = zone.dataset.treeLeader === 'true'
                const above = rect.height > 0 && py < rect.top + rect.height * (leader ? 0.4 : 0.28)
                if (above && leader)
                  return { dest: { kind: 'leader' }, line: { row, edge: 'above', promote: true } }
                if (above && zone.dataset.parentSeat)
                  return {
                    dest: { kind: 'parent', id: zone.dataset.parentSeat },
                    line: { row, edge: 'above', promote: false },
                  }
                if (rect.height)
                  return { dest: { kind: 'parent', id: row }, line: { row, edge: 'below', promote: false } }
              }
              return { dest: { kind: 'parent', id: row } }
            }
          }
        }
        const paint = () => {
          frame = 0
          if (!ghost) return
          const target = hit(x, y)
          const key = target && JSON.stringify(target)
          ghost.style.transform = 'translate3d(' + (x + 12) + 'px,' + (y + 12) + 'px,0) scale(1.025)'
          if (key !== lastKey) {
            lastKey = key
            latest.current.hover(item, target?.dest, target?.line)
          }
        }
        function cleanup() {
          controller.abort()
          if (frame) window.cancelAnimationFrame(frame)
          ghost?.remove()
          release.current = undefined
        }
        function abort() {
          const active = !!ghost
          cleanup()
          if (active) latest.current.finish(item)
        }
        function move(event: PointerEvent) {
          if (id !== event.pointerId) return
          x = event.clientX
          y = event.clientY
          if (!ghost && !denied && Math.hypot(x - startX, y - startY) < 6) return
          const nowBlocked = latest.current.blocked || !!latest.current.isItemBlocked?.(item)
          if (nowBlocked || denied) {
            event.preventDefault()
            if (!denied) {
              denied = true
              latest.current.onBlockedDrag?.(item)
              if (ghost) {
                ghost.remove()
                ghost = undefined
                latest.current.finish(item)
              }
            }
            return
          }
          if (!ghost) {
            ghost = document.createElement('div')
            ghost.className = 'rt-live-ghost'
            ghost.textContent = label()
            ghost.setAttribute('aria-hidden', 'true')
            document.body.appendChild(ghost)
            latest.current.start(item)
            paint()
          } else if (!frame) frame = window.requestAnimationFrame(paint)
          event.preventDefault()
        }
        function end(event: PointerEvent) {
          if (id !== event.pointerId) return
          if ((!ghost && !denied) || event.type === 'pointercancel') {
            abort()
            return
          }
          event.preventDefault()
          const targetHit = hit(event.clientX, event.clientY)
          const dest = targetHit?.dest
          const drop = dest && dropKey(dest)
          const originalZone = source.closest<HTMLElement>('[data-drop-dest]')?.dataset.dropDest
          cleanup()
          // Suppress the compatibility click even when reparenting replaces its original DOM target.
          const clickController = new window.AbortController()
          const opts = { capture: true, signal: clickController.signal }
          const clear = () => {
            clickController.abort()
            window.clearTimeout(timeout)
            clearClick.current = undefined
          }
          const timeout = window.setTimeout(clear, 500)
          clearClick.current = clear
          window.addEventListener(
            'click',
            (click) => {
              const target = click.target instanceof Element ? click.target : null
              const zone = target?.closest<HTMLElement>('[data-drop-dest]')?.dataset.dropDest
              if (
                target &&
                root!.contains(target) &&
                (source.contains(target) ||
                  target.contains(source) ||
                  target === root ||
                  (zone &&
                    (zone === originalZone || zone === drop || zone === 'parent:' + targetHit?.line?.row)))
              ) {
                click.preventDefault()
                click.stopImmediatePropagation()
              }
              clear()
            },
            opts,
          )
          window.addEventListener('pointerdown', clear, opts)
          window.addEventListener('keydown', clear, opts)
          if (ghost) latest.current.finish(item, latest.current.blocked ? undefined : dest)
        }
        release.current = cleanup
        window.addEventListener('pointermove', move, { ...listen, passive: false })
        window.addEventListener('pointerup', end, listen)
        window.addEventListener('pointercancel', end, listen)
        window.addEventListener('blur', abort, { signal: controller.signal })
      },
      onMouseDown(e: MouseEvent<HTMLElement>) {
        const target = e.target instanceof Element ? e.target : null
        if (
          e.button === 0 &&
          (!latest.current.blocked || !!latest.current.onBlockedDrag) &&
          (pointerOnly || release.current) &&
          target?.closest('[data-tree-drag-source]') === e.currentTarget &&
          !target.closest('input,select,textarea,[contenteditable=true]') &&
          (!target.closest('button,a') || target.closest('button,a') === e.currentTarget)
        ) {
          e.preventDefault()
          if (e.currentTarget.matches('button')) e.currentTarget.focus({ preventScroll: true })
        }
      },
    }
  }
  return { bind, pointerOnly, ownsPointer: () => !!release.current }
}

// Keep exiting surfaces mounted only while the browser can play their CSS animation.
export function useTreePresence(visible: boolean, duration: number) {
  const [present, setPresent] = useState(visible)
  const animated =
    typeof AnimationEvent !== 'undefined' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  useLayoutEffect(() => {
    if (visible || !animated) {
      setPresent(visible)
      return
    }
    const timer = window.setTimeout(() => setPresent(false), duration)
    return () => window.clearTimeout(timer)
  }, [visible, duration, animated])
  return visible || (animated && present)
}

// An explicit null dismisses immediately instead of retaining the previous value for its exit animation.
function useExitingValue<T>(value: T | undefined | null) {
  const previous = useRef(value)
  const present = useTreePresence(value != null, 160)
  useLayoutEffect(() => {
    if (value !== undefined) previous.current = value
  }, [value])
  return value === undefined && present ? previous.current : value
}

type Preview = Awaited<ReturnType<RoleTeamRpc['previewTeamReorg']>>
type Draft = {
  dirty: true
  baseRevision: number
  tree: Tree
  schedules: ScheduleChange[]
  briefPlan?: { initial: Detail['briefs']; moves: BriefMove[] }
  submitting?: boolean
  review?: Review
}
const drafts = new Map<string, Draft>()
const draftListeners = new Set<() => void>()
function subscribeDraft(listener: () => void) {
  draftListeners.add(listener)
  return () => {
    draftListeners.delete(listener)
  }
}
function publishDraft(runId: string, draft?: Draft) {
  if (draft) drafts.set(runId, draft)
  else drafts.delete(runId)
  for (const listener of draftListeners) listener()
}

type Review = {
  schedules: ScheduleChange[]
  base: Detail
  preview: Preview
}
function scheduleProjection(base: Detail, leader: string, moves: ScheduleChange[]) {
  return base.schedules.map(s => {
    const move = moves.find(m => m.scheduleId === s.scheduleId)
    return {
      ...s,
      ownerSeatId: s.scope === 'team' ? leader : move?.toSeatId ?? s.ownerSeatId,
      reportToParent: move?.reportToParent ?? s.reportToParent,
    }
  })
}
function moveSchedule(moves: ScheduleChange[], source: Detail['schedules'][number], dest: string) {
  const rest = moves.filter((m) => m.scheduleId !== source.scheduleId)
  if (source.ownerSeatId === dest) return rest
  const prior = moves.find((m) => m.scheduleId === source.scheduleId)
  return [
    ...rest,
    {
      scheduleId: source.scheduleId,
      reportToParent: prior?.reportToParent ?? source.reportToParent,
      fromSeatId: prior?.fromSeatId ?? source.ownerSeatId,
      expectedBindingRevision: prior?.expectedBindingRevision ?? source.bindingRevision,
      toSeatId: dest,
    },
  ]
}
// Freeze the resource bindings being reviewed as well as the reporting lines.
function briefStamp(rows: Detail['briefs']) {
  return JSON.stringify(rows.map(b => [b.briefId, b.ownerSeatId, b.hash, b.bindingRevision, b.archived]))
}
function reviewStamp(detail: Detail) {
  return JSON.stringify([
    detail.run.topologyRevision,
    detail.tasks.revision,
    briefStamp(detail.briefs),
    detail.schedules.map((s) => [s.scheduleId, s.bindingRevision, s.status, s.scope, s.ownerSeatId]),
  ])
}
type Picker = { seatId: string; anchor: HTMLButtonElement } & (
  { kind: 'add' | 'menu' | 'rename' | 'role' } | { kind: 'move'; item: Item }
)
type Toast = { text: string }

const pickerLabels = {
  add: 'orgTreeAddChild',
  menu: 'orgTreeMoreActions',
  move: 'orgTreeMoveTo',
  rename: 'orgTreeRename',
  role: 'orgTreeChangeRole',
} as const

const actionPaths = {
  add: 'M8 2.5v11M2.5 8h11',
  rename: 'm9.8 3.6 2.6 2.6M2.3 13.7l3.3-.7 7.5-7.5a1.85 1.85 0 0 0-2.6-2.6L3 10.4z',
  role: 'M3.2 5.4h9.2m0 0-2.2-2.2m2.2 2.2-2.2 2.2M12.8 10.6H3.6m0 0 2.2-2.2m-2.2 2.2 2.2 2.2',
  remove: 'M2.5 4.5h11M6 4.5V2.7h4v1.8M4.3 4.5l.6 8.2a1 1 0 0 0 1 1h4.2a1 1 0 0 0 1-1l.6-8.2M6.8 7v4.2M9.2 7v4.2',
}

export function ActionIcon({ kind }: { kind: keyof typeof actionPaths }) {
  return (
    <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={actionPaths[kind]} />
    </svg>
  )
}

export function preferredScrollBehavior(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
}

export function scrollActivePillIntoView(
  container: HTMLElement | null,
  selector: string,
  behavior: ScrollBehavior = preferredScrollBehavior(),
) {
  if (!container) return
  const active = container.querySelector<HTMLElement>(selector)
  if (!active) return
  const containerRect = container.getBoundingClientRect()
  const activeRect = active.getBoundingClientRect()
  if (containerRect.width > 0 && activeRect.width > 0) {
    const viewLeft = containerRect.left + container.clientLeft
    const viewWidth = container.clientWidth || containerRect.width
    const viewRight = viewLeft + viewWidth
    if (activeRect.left >= viewLeft - 1 && activeRect.right <= viewRight + 1) return
    const itemLeft = activeRect.left - viewLeft + container.scrollLeft
    const itemRight = itemLeft + activeRect.width
    const maxScroll = Math.max(container.scrollWidth - viewWidth, itemRight - viewWidth, 0)
    const targetLeft =
      activeRect.width >= viewWidth ? itemLeft : itemLeft + activeRect.width / 2 - viewWidth / 2
    const nextLeft = Math.max(0, Math.min(maxScroll, Math.round(targetLeft)))
    if (typeof container.scrollTo === 'function') container.scrollTo({ left: nextLeft, behavior })
    else container.scrollLeft = nextLeft
    return
  }
  if (active.offsetWidth > 0 && container.clientWidth > 0) {
    const itemLeft = active.offsetLeft
    const itemRight = itemLeft + active.offsetWidth
    if (itemLeft >= container.scrollLeft - 1 && itemRight <= container.scrollLeft + container.clientWidth + 1) return
    const maxScroll = Math.max(container.scrollWidth - container.clientWidth, itemRight - container.clientWidth, 0)
    const targetLeft =
      active.offsetWidth >= container.clientWidth
        ? itemLeft
        : itemLeft + active.offsetWidth / 2 - container.clientWidth / 2
    const nextLeft = Math.max(0, Math.min(maxScroll, Math.round(targetLeft)))
    if (typeof container.scrollTo === 'function') container.scrollTo({ left: nextLeft, behavior })
    else container.scrollLeft = nextLeft
    return
  }
  active.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior })
}

const STRIP_SETTLE_MS = 350

export function LiveMemberTree(props: LiveMemberTreeProps) {
  return <MemberTree key={props.runId} {...props} />
}
function MemberTree(props: LiveMemberTreeProps) {
  const { t, call } = useUi()
  const action = useAction()
  const [expanded, expand] = useState(false)
  const draft = useSyncExternalStore(subscribeDraft, () => drafts.get(props.runId))
  const open = props.mobile || expanded || !!draft
  const [detail, setDetail] = useState<Detail>()
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<{ move: BriefMove; base: Detail }>()
  const [stopConfirm, setStopConfirm] = useState(false)
  function busyNotice(team: Detail, ids = [...team.busySeatIds, ...team.pendingApprovalSeatIds]) {
    const blockingSeatNames = team.seats.filter(s => s.status === 'active' && ids.includes(s.seatId)).map(s => s.displayName)
    return teamError(t, 'TEAM_BUSY_REORG_BLOCKED', { blockingSeatNames })!
  }
  const [busyAttempt, setBusyAttempt] = useState(0)
  function showBusyNotice(ids?: readonly string[]) {
    if (!detail) return
    setError(busyNotice(detail, ids && ids.length ? [...ids] : undefined))
    setBusyAttempt(count => count + 1)
  }
  const [fetchError, setFetchError] = useState('')
  const [drag, setDrag] = useState<Item>()
  const [over, setOver] = useState<{ id: string; reason?: string; line?: Insertion }>()
  const rejected = useRef('')
  const [picker, setPicker] = useState<Picker>()
  function togglePicker(next: Picker) {
    setHoverTag(undefined)
    setPicker(current => current?.anchor === next.anchor ? undefined : next)
  }
  const [rename, setRename] = useState('')
  const skipRenameBlur = useRef(false)
  function commitRename(seatId: string, refocus?: HTMLButtonElement) {
    const trimmed = rename.trim()
    const current = name(seatId)
    if (!tree || frozen || !trimmed || trimmed === current) {
      setPicker(undefined)
      refocus?.focus({ preventScroll: true })
      return
    }
    stage({
      ...tree,
      seats: tree.seats.map((s) => (s.seatId === seatId ? { ...s, displayName: trimmed } : s)),
    })
    refocus?.focus({ preventScroll: true })
  }
  const review = draft?.review
  const [toast, setToast] = useState<Toast>()
  const [hoverTag, setHoverTag] = useState<{ key: string; x: number; y: number; above: boolean } | null>()
  const shownTag = useExitingValue(hoverTag)
  const shownToast = useExitingValue(toast)
  useEffect(() => {
    if (!toast) return
    const id = window.setTimeout(() => setToast(undefined), 2800)
    return () => window.clearTimeout(id)
  }, [toast])
  useEffect(() => {
    if (!error) return
    const id = window.setTimeout(() => setError(''), 2600)
    return () => window.clearTimeout(id)
  }, [error, busyAttempt])
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const footer = useRef<HTMLElement>(null)
  const remindOnOutsidePress = !!draft && !!open && !props.mobile && !drag
  useEffect(() => {
    const bar = footer.current
    const root = bar?.closest('.rt-live-tree')
    if (!remindOnOutsidePress || !bar || !root) return
    let nudge: Animation | undefined
    const remind = (event: PointerEvent) => {
      if (event.composedPath().includes(root)) return
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      const frames: PropertyIndexedKeyframes = {
        backgroundColor: ['transparent', 'var(--rt-soft)', 'transparent'],
      }
      if (!reduced) frames.transform = [0, -5, 5, -3, 3, 0].map(x => `translateX(${x}px)`)
      nudge?.cancel()
      nudge = bar.animate?.(frames, { duration: 360, easing: 'ease-out' })
    }
    document.addEventListener('pointerdown', remind, { capture: true, passive: true })
    return () => {
      document.removeEventListener('pointerdown', remind, true)
      nudge?.cancel()
    }
  }, [remindOnOutsidePress])
  const locked = !!(draft || drag || picker || conflict || review || stopConfirm || props.seatMenuOpen || action.busy)
  const lock = useRef(false)
  lock.current = locked
  const timer = useRef<number>()
  const tick = useRef(props.forceOpenTick)
  const epoch = useRef(0)
  const inside = useRef(false)
  const clearTimer = () => window.clearTimeout(timer.current)
  const suppressHover = useRef(false)
  const [hoveredSeat, setHoveredSeat] = useState<{ seatId: string; source: 'strip' | 'tree' }>()
  const hoveredSeatRef = useRef(hoveredSeat)
  hoveredSeatRef.current = hoveredSeat
  const strip = useRef<HTMLDivElement>(null)
  const stripHovered = useRef(false)
  const stripInteracting = useRef(false)
  const stripSettleTimer = useRef<number>()
  const clearStripSettle = useCallback(() => {
    window.clearTimeout(stripSettleTimer.current)
    stripSettleTimer.current = undefined
  }, [])
  const ensureActivePillVisible = useCallback(
    (behavior?: ScrollBehavior) => {
      if (props.mobile) return
      clearStripSettle()
      scrollActivePillIntoView(strip.current, '.rt-live-pill[aria-pressed="true"]', behavior)
    },
    [props.mobile, clearStripSettle],
  )
  const scheduleStripSettle = useCallback(
    (delay = STRIP_SETTLE_MS) => {
      clearStripSettle()
      stripSettleTimer.current = window.setTimeout(() => {
        stripSettleTimer.current = undefined
        if (!stripHovered.current && !stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
          ensureActivePillVisible()
        }
      }, delay)
    },
    [clearStripSettle, ensureActivePillVisible],
  )
  function clearHover() {
    setHoveredSeat(undefined)
  }
  function hoverBar(delay: number) {
    clearTimer()
    if (!open && !suppressHover.current) timer.current = window.setTimeout(() => expand(true), delay)
  }
  function selectMember(id: string) {
    suppressHover.current = true
    clearTimer()
    if (!props.mobile && !locked) expand(false)
    props.select(id)
  }
  function openPanel() {
    clearTimer()
    expand(true)
  }
  function openBrief(target: Parameters<NonNullable<LiveMemberTreeProps['onOpenBrief']>>[0]) {
    setHoverTag(null)
    clearTimer()
    if (!props.mobile && !locked && !draft) expand(false)
    props.onOpenBrief?.(target)
  }
  function leave() {
    inside.current = false
    stripHovered.current = false
    const hadHover = !!hoveredSeatRef.current
    clearHover()
    clearTimer()
    if (!hadHover && !stripInteracting.current) ensureActivePillVisible()
    if (!props.mobile && !lock.current)
      timer.current = window.setTimeout(() => {
        if (!lock.current && !inside.current) expand(false)
      }, 220)
  }
  useEffect(() => {
    if (!open) clearHover()
  }, [open])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const wasLocked = useRef(false)
  useEffect(() => {
    if (wasLocked.current && !locked && !inside.current) leave()
    wasLocked.current = locked
  }, [locked])
  useEffect(() => {
    if (props.forceOpenTick !== tick.current) {
      tick.current = props.forceOpenTick
      clearTimer()
      expand(true)
    }
  }, [props.forceOpenTick])
  useEffect(() => {
    if (!open) return
    let alive = true,
      reading = false
    async function refresh() {
      if (reading) return
      reading = true
      const generation = epoch.current
      try {
        const next = await call('getFederatedTeam', { runId: props.runId })
        if (alive && generation === epoch.current) {
          setDetail(next)
          setFetchError('')
        }
      } catch (e) {
        if (alive && generation === epoch.current) setFetchError(friendlyError(t, e))
      } finally {
        reading = false
      }
    }
    void refresh()
    const interval = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, 4000)
    return () => {
      alive = false
      window.clearInterval(interval)
    }
  }, [open, call, props.runId])
  const tree = draft?.tree ?? (detail && fromDetail(detail))
  // The workbench already has the roster while the detail request is in flight.
  const displayTree: Tree = tree ?? {
    leader: props.seats.find((s) => s.status === 'active' && s.parentSeatId === null)?.seatId ?? '',
    seats: props.seats.filter((s) => s.status === 'active'),
  }
  // Keep both sides of an approved merge pinned to what the user actually saw.
  const plan = draft?.briefPlan
  const shownBriefs = plan ? projectBriefs(plan.initial, plan.moves) : review?.base.briefs ?? detail?.briefs ?? []
  const draftOrphans = draft ? shownBriefs.filter(b => !b.archived && !children(draft.tree, b.ownerSeatId).length) : []
  const staleBriefs = !!plan && !!detail && briefStamp(plan.initial) !== briefStamp(detail.briefs)
  const staleChoice = !!conflict && !!detail && reviewStamp(conflict.base) !== reviewStamp(detail)
  const undo = detail?.undoableOperationIds.at(-1)
  const shownSchedules = detail && tree ? scheduleProjection(detail, tree.leader, draft?.schedules ?? []) : []
  const showPanel = useTreePresence(!!open, 170)
  const leaderDrop = drag?.kind === 'seat' && drag.id !== tree?.leader
  const showLeaderDrop = useTreePresence(leaderDrop, 160)
  const runChange = action.run
  const busySeatSet = useMemo(
    () => new Set([...(detail?.busySeatIds ?? []), ...(detail?.pendingApprovalSeatIds ?? [])]),
    [detail?.busySeatIds, detail?.pendingApprovalSeatIds],
  )
  const busy = busySeatSet.size > 0
  const unavailable = !props.active || !detail || !!fetchError || action.busy || detail.meta.status !== 'active'
  const revisionConflict = !!draft && !!detail && draft.baseRevision !== detail.run.topologyRevision
  const editsDisabled = unavailable || staleBriefs || !!review || revisionConflict || !!draft?.submitting
  const blocked = unavailable
  const frozen = editsDisabled
  const subtreeBusyIds = (seatId: string): string[] => {
    const found: string[] = []
    const queue = [seatId]
    const seen = new Set<string>()
    while (queue.length) {
      const current = queue.shift()!
      if (seen.has(current)) continue
      seen.add(current)
      if (busySeatSet.has(current)) found.push(current)
      for (const child of children(displayTree, current)) queue.push(child.seatId)
    }
    return found
  }
  const itemBusyIds = (item: Item): string[] => {
    if (!busy) return []
    if (item.kind === 'seat') return subtreeBusyIds(item.id)
    if (item.kind === 'brief') {
      const b = shownBriefs.find((row) => !row.archived && row.briefId === item.id)
      return b && busySeatSet.has(b.ownerSeatId) ? [b.ownerSeatId] : []
    }
    const s = shownSchedules.find((row) => row.scheduleId === item.id)
    return s && busySeatSet.has(s.ownerSeatId) ? [s.ownerSeatId] : []
  }
  const name = (id: string) =>
    displayTree.seats.find((s) => s.seatId === id)?.displayName ??
    (review?.base ?? detail)?.seats.find((s) => s.seatId === id)?.displayName ??
    id
  const count = t('orgTreeMemberTreeCount').replace('{n}', String(displayTree.seats.length))
  const [folded, setFolded] = useState(new Set<string>())
  const ordered: { id: string; depth: number }[] = []
  function visit(id: string, depth: number) {
    ordered.push({ id, depth })
    if (folded.has(id) || (drag?.kind === 'seat' && drag.id === id)) return
    for (const child of children(displayTree, id)) visit(child.seatId, depth + 1)
  }
  if (showPanel && displayTree.seats.some((s) => s.seatId === displayTree.leader)) visit(displayTree.leader, 0)
  const selectedPath: string[] = []
  for (
    let parent = displayTree.seats.find((s) => s.seatId === props.target)?.parentSeatId;
    parent;
    parent = displayTree.seats.find((s) => s.seatId === parent)?.parentSeatId
  )
    selectedPath.push(parent)
  const path = JSON.stringify(selectedPath)
  useLayoutEffect(() => {
    setFolded((old) =>
      selectedPath.some((id) => old.has(id))
        ? new Set([...old].filter((id) => !selectedPath.includes(id)))
        : old,
    )
  }, [props.target, path])
  // Opening and loading a snapshot establish layout coordinates. Animate subsequent edits.
  const lastLayout = useRef<{ open: boolean; detail?: Detail }>({ open: false })
  const suppressFlip = !open || !lastLayout.current.open || !detail || lastLayout.current.detail !== detail
  useLayoutEffect(() => {
    lastLayout.current = { open: !!open, detail }
  }, [open, detail])
  const list = useTreeFlip(
    JSON.stringify([
      showPanel,
      !!detail,
      ordered,
      shownBriefs.filter((b) => !b.archived).map((b) => [b.briefId, b.ownerSeatId]),
      shownSchedules.filter((s) => s.status !== 'ended').map((s) => [s.scheduleId, s.ownerSeatId]),
    ]),
    drag?.kind === 'seat',
    suppressFlip,
  )
  const op = useRef({ signature: '', id: '' })
  function operation(payload: unknown) {
    const signature = JSON.stringify(payload)
    if (op.current.signature !== signature) op.current = { signature, id: uniqueId() }
    return op.current.id
  }
  function accepted(next: Detail, text: string) {
    epoch.current++
    setDetail(next)
    setFetchError('')
    setToast({ text })
    setPicker(undefined)
    setError('')
    op.current.signature = ''
    props.onChanged()
  }
  function stage(next: Tree, schedules = draft?.schedules ?? [], keepPicker = false, briefPlan = plan) {
    if (!detail || frozen || drafts.get(props.runId) !== draft) return
    const issue = validate(next)
    if (issue) {
      setError(issue === 'orgTreeDepthLimit' ? t(issue).replace('{max}', String(next.maxDepth)) : t('conflict'))
      return
    }
    if (!briefPlan && !schedules.length && JSON.stringify(next) === JSON.stringify(fromDetail(detail))) {
      discard()
      return
    }
    publishDraft(props.runId, {
      dirty: true,
      baseRevision: draft?.baseRevision ?? detail.run.topologyRevision,
      tree: next,
      briefPlan,
      schedules,
    })
    if (!keepPicker) setPicker(undefined)
    setError('')
    action.clear()
  }
  async function confirmDraft() {
    const approved = draft?.review
    if (!draft || draft.submitting || drafts.get(props.runId) !== draft || blocked || revisionConflict) return
    const pending = { ...draft, submitting: true }
    publishDraft(props.runId, pending)
    try {
      const base = await call('getFederatedTeam', { runId: props.runId })
      epoch.current++
      setDetail(base)
      if (base.run.topologyRevision !== draft.baseRevision) throw Error(topologyConflictCode)
      if (approved && reviewStamp(approved.base) !== reviewStamp(base)) throw Error(t('conflict'))
      if (base.meta.status !== 'active') throw Error(t('errorTeamArchived'))
      if (plan && briefStamp(plan.initial) !== briefStamp(base.briefs)) throw Error(t('briefConflict'))
      const schedules = (approved?.schedules ?? draft.schedules).map(move => ({
        ...move, reportToParent: canReport(draft.tree.seats, draft.tree.leader, move.toSeatId) && !!move.reportToParent,
      }))
      for (const move of schedules) {
        const timer = base.schedules.find((s) => s.scheduleId === move.scheduleId)
        if (
          !timer ||
          timer.scope === 'team' ||
          timer.status === 'ended' ||
          timer.ownerSeatId !== move.fromSeatId ||
          timer.bindingRevision !== move.expectedBindingRevision
        )
          throw Error(t('conflict'))
      }
      const input = topology(draft.tree, base)
      const preview =
        approved?.preview ?? (await call('previewTeamReorg', { runId: props.runId, draft: input, schedules }))
      if (preview.revision !== draft.baseRevision) throw Error(topologyConflictCode)
      if (preview.busySeatIds.length) throw Error(busyNotice(base, preview.busySeatIds))
      const moves = plan?.moves ?? []
      const orphans = projectBriefs(base.briefs, moves).filter((b) => !b.archived && !children(draft.tree, b.ownerSeatId).length)
      if (
        orphans.some(b => !draftOrphans.some(seen => seen.briefId === b.briefId && seen.hash === b.hash && seen.ownerSeatId === b.ownerSeatId)) ||
        // The host previews the topology before the staged brief moves.
        preview.orphanedBriefs.some(b => !(plan ? plan.initial : orphans).some(o =>
          !o.archived && o.briefId === b.briefId && o.hash === b.hash && o.ownerSeatId === b.ownerSeatId))
      )
        throw Error(t('conflict'))
      // A timer may have been added to a removed seat since editing began. Show its proposed owner before writing.
      for (const removed of preview.removalResources) {
        for (const timer of removed.schedules) {
          if (timer.scope === 'team' || schedules.some((m) => m.scheduleId === timer.scheduleId)) continue
          let parent = base.seats.find((s) => s.seatId === removed.seatId)?.parentSeatId
          while (parent && !draft.tree.seats.some((s) => s.seatId === parent))
            parent = base.seats.find((s) => s.seatId === parent)?.parentSeatId
          schedules.push({
            scheduleId: timer.scheduleId,
            fromSeatId: timer.ownerSeatId,
            expectedBindingRevision: timer.bindingRevision,
            toSeatId: parent ?? draft.tree.leader,
            reportToParent: !!parent && parent !== draft.tree.leader && timer.reportToParent,
          })
        }
      }
      if (
        !approved &&
        (schedules.length !== draft.schedules.length ||
          preview.removalResources.some((r) => r.tasks.length))
      ) {
        publishDraft(props.runId, {
          ...draft,
          review: {
            base, preview, schedules,
          },
        })
        return
      }
      const body = {
        runId: props.runId,
        expectedTopologyRevision: draft.baseRevision,
        draft: preview.draft,
        schedules,
        briefs: await briefChanges(base.briefs, [...moves, ...orphans.map(b => ({ id: b.briefId, target: null }))]),
        transferLeaderSchedules: false,
      }
      const next = await call('commitTeamReorg', { ...body, operationId: operation(body) })
      expand(true)
      publishDraft(props.runId)
      accepted(next, t('saved'))
    } catch (e) {
      if (!isTopologyConflict(e) || drafts.get(props.runId) !== pending) throw e
      // Evict the shared draft before refreshing so neither finally nor a remount can resubmit it.
      expand(true)
      publishDraft(props.runId)
      setPicker(undefined)
      setConflict(undefined)
      op.current.signature = ''
      epoch.current++
      try {
        const latest = await call('getFederatedTeam', { runId: props.runId })
        epoch.current++
        setDetail(latest)
        setFetchError('')
        props.onChanged()
      } catch (refreshError) {
        setFetchError(String(refreshError))
      }
      throw Error(t('orgTreeRevisionConflict'))
    } finally {
      if (drafts.get(props.runId) === pending) publishDraft(props.runId, draft)
    }
  }
  function discard() {
    if (drafts.get(props.runId)?.submitting) return
    publishDraft(props.runId)
    setPicker(undefined)
    setError('')
    action.clear()
    expand(true)
  }
  function reason(item: Item, dest: Destination) {
    if (!tree) return
    if (item.kind !== 'seat') {
      if (dest.kind !== 'parent') return t('orgTreeMoveTo')
      if (item.kind === 'brief' && !children(tree, dest.id).length) return t('orgTreeLeafBriefReject')
    } else
      try {
        relocate(tree, item.id, dest)
      } catch (e) {
        const code = (e as Error).message
        if (code === 'orgTreeDepthLimit') return t(code).replace('{max}', String(tree.maxDepth))
        if (code === 'orgTreeCycleReject' || code === 'removeLeadBlocked') return t(code)
        return code
      }
  }
  function stageBrief(move: BriefMove) {
    if (!tree || !detail || frozen || staleChoice) return
    setConflict(undefined)
    stage(tree, draft?.schedules, false, {
      initial: plan?.initial ?? detail.briefs,
      moves: [...(plan?.moves ?? []), move],
    })
  }
  function apply(item: Item, dest: Destination) {
    if (frozen || !tree || !detail) return
    setPicker(undefined)
    setError('')
    if (unchangedSeatDrop(tree, item, dest)) return
    const invalid = reason(item, dest)
    if (invalid) {
      setError(invalid)
      return
    }
    if (item.kind === 'seat') {
      stage(relocate(tree, item.id, dest))
    } else if (item.kind === 'brief' && dest.kind === 'parent') {
      const source = shownBriefs.find(b => !b.archived && b.briefId === item.id)
      if (!source || source.ownerSeatId === dest.id) return
      const move = { id: item.id, target: dest.id }
      if (shownBriefs.some(b => !b.archived && b.ownerSeatId === dest.id)) setConflict({ move, base: detail })
      else stageBrief(move)
    } else if (item.kind === 'schedule' && dest.kind === 'parent') {
      const source = detail.schedules.find(
        (s) => s.scheduleId === item.id && s.status !== 'ended' && s.scope !== 'team',
      )
      if (source && shownSchedules.find((s) => s.scheduleId === item.id)?.ownerSeatId !== dest.id)
        stage(tree, moveSchedule(draft?.schedules ?? [], source, dest.id))
    }
  }
  function feedback(item: Item, dest?: Destination, line?: Insertion) {
    if (!dest || unchangedSeatDrop(tree, item, dest)) return
    return { id: dropKey(dest), reason: reason(item, dest), line }
  }
  const pointer = usePointerTreeDrag({
    blocked: frozen,
    isItemBlocked: (item) => itemBusyIds(item).length > 0,
    onBlockedDrag: (item) => {
      const ids = itemBusyIds(item)
      if (ids.length) showBusyNotice(ids)
    },
    start(item) {
      setDrag(item)
      setPicker(undefined)
      setError('')
      action.clear()
      setHoverTag(undefined)
      clearHover()
      setOver(undefined)
      rejected.current = ''
      clearTimer()
    },
    hover(item, dest, line) {
      setOver(feedback(item, dest, line))
    },
    finish(item, dest) {
      setDrag(undefined)
      setOver(undefined)
      if (dest && !frozen) apply(item, dest)
    },
  })
  function dragging(item: Item, label = name(item.id)) {
    return {
      ...pointer.bind(item, () => subtreeDragLabel(tree, item, label, t)),
      'data-dragging': (drag?.kind === item.kind && drag.id === item.id) || undefined,
      onDragStart(e: DragEvent) {
        e.stopPropagation()
        const busyIds = itemBusyIds(item)
        if (frozen || busyIds.length > 0 || pointer.pointerOnly || pointer.ownsPointer()) {
          if (busyIds.length > 0 && !frozen && !pointer.pointerOnly && !pointer.ownsPointer()) showBusyNotice(busyIds)
          e.preventDefault()
          return
        }
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(mime[item.kind], item.id)
        setDrag(item)
        setPicker(undefined)
        setError('')
        setHoverTag(undefined)
        clearHover()
        rejected.current = ''
        clearTimer()
      },
      onDragEnd() {
        if (rejected.current) setError(rejected.current)
        setDrag(undefined)
        setOver(undefined)
      },
    }
  }
  function landing(dest: Destination) {
    const id = dropKey(dest)
    const local = (e: DragEvent) =>
      drag &&
      !frozen &&
      e.dataTransfer.types.includes(mime[drag.kind]) &&
      !e.dataTransfer.types.includes('Files')
    return {
      'data-drop-dest': id,
      'data-drop': !over?.line && over?.id === id ? (over.reason ? 'invalid' : 'valid') : undefined,
      onDragOver(e: DragEvent) {
        if (!local(e)) return
        e.preventDefault()
        e.stopPropagation()
        const next = feedback(drag!, dest)
        rejected.current = next?.reason || ''
        setOver(next)
        e.dataTransfer.dropEffect = next?.reason ? 'none' : 'move'
      },
      onDrop(e: DragEvent) {
        if (!local(e) || e.dataTransfer.getData(mime[drag!.kind]) !== drag!.id) return
        e.preventDefault()
        e.stopPropagation()
        rejected.current = ''
        setOver(undefined)
        setDrag(undefined)
        apply(drag!, dest)
      },
      onDragLeave(e: DragEvent) {
        const hit = e.relatedTarget ?? document.elementFromPoint?.(e.clientX, e.clientY)
        if (hit instanceof Node && !e.currentTarget.contains(hit)) {
          setOver((previous) => (previous?.id === id ? undefined : previous))
          rejected.current = ''
        }
      },
    }
  }
  function add(parent: string, role?: OrgRoleChoice) {
    if (!tree || frozen) return
    const member = {
      seatId: uniqueId(),
      parentSeatId: parent,
      roleId: role?.id ?? null,
      displayName: role?.name ?? t('temporarySeat'),
    }
    stage({ ...tree, seats: [...tree.seats, member] }, draft?.schedules, true)
  }
  function changeRole(id: string, role?: OrgRoleChoice) {
    if (!tree || frozen) return
    if (busySeatSet.has(id)) {
      showBusyNotice([id])
      return
    }
    const nextRoleId = role?.id ?? null
    const current = tree.seats.find((s) => s.seatId === id)
    if (!current || current.roleId === nextRoleId) {
      setPicker(undefined)
      return
    }
    const seats = tree.seats.map((s) => (s.seatId === id ? { ...s, roleId: nextRoleId } : s))
    stage({ ...tree, seats })
  }
  function remove(id: string) {
    const parent = tree?.seats.find((s) => s.seatId === id)?.parentSeatId
    if (!tree || !detail || !parent || frozen) return
    const busyIds = subtreeBusyIds(id)
    if (busyIds.length) {
      showBusyNotice(busyIds)
      return
    }
    const seats = tree.seats
      .filter((s) => s.seatId !== id)
      .map((s) => (s.parentSeatId === id ? { ...s, parentSeatId: parent } : s))
    let moves = draft?.schedules ?? []
    for (const schedule of shownSchedules.filter(
      (s) => s.ownerSeatId === id && s.scope !== 'team' && s.status !== 'ended',
    )) {
      const source = detail.schedules.find((s) => s.scheduleId === schedule.scheduleId)!
      moves = moveSchedule(moves, source, parent)
    }
    stage({ ...tree, seats }, moves)
  }
  function chip(
    item: Item | { kind: 'charter'; id: string },
    label: string,
    content: string[],
    hint: string,
    onClick: (event: MouseEvent<HTMLButtonElement>) => void,
    draggable = false,
    orphan = false,
  ) {
    const key = item.kind + ':' + item.id
    const show = (anchor: HTMLElement) => {
      if (!panel.current) return
      const base = panel.current.getBoundingClientRect(),
        rect = anchor.getBoundingClientRect()
      const width = Math.min(320, base.width - 16)
      const above = rect.bottom + 175 > window.innerHeight && rect.top > 175
      setHoverTag({
        key,
        x: Math.max(8, Math.min(rect.left - base.left, base.width - width - 8)),
        y: (above ? rect.top - 4 : rect.bottom + 4) - base.top,
        above,
      })
    }
    const visible = hoverTag?.key === key && !drag
    return (
      <span
        key={key}
        data-flip-id={key}
        className="rt-live-chip-wrap"
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={() => setHoverTag(undefined)}
      >
        <button
          type="button"
          className="rt-live-chip"
          {...(item.kind !== 'charter' && draggable
            ? dragging(item, label)
            : {
                draggable: false,
                onDragStart: (e: DragEvent) => {
                  e.stopPropagation()
                  e.preventDefault()
                },
              })}
          data-orphan-warning={orphan || undefined}
          onClick={onClick}
          onFocus={(e) => show(e.currentTarget)}
          onBlur={() => setHoverTag(undefined)}
          aria-describedby={visible ? key : undefined}
        >
          <span aria-hidden="true">{item.kind === 'brief' ? '📄' : item.kind === 'charter' ? '📌' : '⏰'}</span>{' '}
          {label}
        </button>
        {shownTag?.key === key && !drag && (
          <span
            data-open={!!visible}
            aria-hidden={!visible || undefined}
            className="rt-live-tooltip"
            style={{
              left: shownTag.x,
              top: shownTag.y,
              transform: shownTag.above ? 'translateY(-100%)' : undefined,
            }}
            id={key}
            role="tooltip"
          >
            {content.filter(Boolean).map((line, i) => (
              <span key={i}>{line}</span>
            ))}
            <small>{hint}</small>
          </span>
        )}
      </span>
    )
  }
  const excerpt = (text = '') => {
    const chars = Array.from(text.trim())
    return chars.length > 240 ? chars.slice(0, 239).join('') + '…' : chars.join('')
  }
  const stale = !!review && !!detail && reviewStamp(detail) !== reviewStamp(review.base)
  const separator = t('liveTreeNameSeparator')
  const lostBriefs = draftOrphans.filter(b => tree?.seats.some(s => s.seatId === b.ownerSeatId))
    .map(b => name(b.ownerSeatId)).join(separator)
  // Compare the published seats with the final draft, including chained removals
  // and explicit reassignments made after the first removal.
  const removalBase = review?.base ?? detail
  const removalNotices = draft && removalBase && !revisionConflict ? removalBase.seats.flatMap(seat => {
    const id = seat.seatId
    if (seat.status !== 'active' || draft.tree.seats.some(s => s.seatId === id)) return []
    const parts: string[] = []
    function transfers(label: string, destinations: string[]) {
      const grouped = new Map<string, number>()
      for (const dest of destinations) grouped.set(dest, (grouped.get(dest) ?? 0) + 1)
      for (const [dest, n] of grouped) parts.push(t('liveTreeRemovalTransfer')
        .replace('{items}', label.replace('{n}', String(n))).replace('{names}', () => name(dest)))
    }
    const reports = removalBase.seats.filter(s => s.status === 'active' && s.parentSeatId === id)
    transfers(t('liveTreeRemovalReports'), reports.flatMap(s =>
      draft.tree.seats.find(next => next.seatId === s.seatId)?.parentSeatId ?? []))
    const archives = draftOrphans.filter(b => b.ownerSeatId === id)
    if (archives.length) parts.push(t('liveTreeRemovalBriefs').replace('{n}', String(archives.length)))
    const timers = (review?.schedules ?? draft.schedules).filter(m => m.fromSeatId === id)
    transfers(t('liveTreeRemovalSchedules'), timers.map(m => m.toSeatId))
    return parts.length ? [<p key={id}>{t('orgTreeRemovedImpact')
      .replace('{summary}', () => parts.join(separator)).replace('{name}', () => name(id))}</p>] : []
  }) : []
  const unfinishedTasks = review?.preview.removalResources.flatMap(r => r.tasks.map(task => task.title)).join(separator)
  const newSchedules = review?.schedules.slice(draft?.schedules.length).map(move => {
    const timer = review.base.schedules.find(s => s.scheduleId === move.scheduleId)
    return (timer?.title || move.scheduleId) + ' → ' + name(move.toSeatId)
  }).join(separator)
  const roleLabel = (roleId: string | null) =>
    roleId ? (props.roles.find((r) => r.id === roleId)?.name ?? roleId) : t('temporarySeat')
  const roleChanges = useMemo(() => {
    if (review?.preview.roleChanged) return review.preview.roleChanged
    if (!draft || !detail) return []
    return draft.tree.seats.flatMap((next) => {
      const prev = detail.seats.find((s) => s.seatId === next.seatId && s.status === 'active')
      return prev && prev.roleId !== next.roleId ? [{ seatId: next.seatId, from: prev.roleId, to: next.roleId }] : []
    })
  }, [review, draft, detail])
  const roleChangeNotices = roleChanges.map((change) => (
    <p key={'role:' + change.seatId}>
      {t('liveTreeRoleChangedNotice')
        .replace('{name}', () => name(change.seatId))
        .replace('{from}', () => roleLabel(change.from))
        .replace('{to}', () => roleLabel(change.to))}
    </p>
  ))
  const pills = useMemo(() => {
    const ordered: { seat: Seat; manager: boolean }[] = []
    if (props.mobile) return ordered
    const byParent = new Map<string | null, Seat[]>()
    for (const seat of props.seats) {
      if (seat.status !== 'active') continue
      const siblings = byParent.get(seat.parentSeatId)
      if (siblings) siblings.push(seat)
      else byParent.set(seat.parentSeatId, [seat])
    }
    function visit(parent: string | null) {
      for (const seat of byParent.get(parent) ?? []) {
        ordered.push({ seat, manager: byParent.has(seat.seatId) })
        visit(seat.seatId)
      }
    }
    visit(null)
    return ordered
  }, [props.seats, props.mobile])
  const activeSeatsList = useMemo(
    () => (props.active ? props.seats.filter((s) => s.status === 'active') : []),
    [props.active, props.seats],
  )
  const activeSessionIds = useMemo(
    () => activeSeatsList.map((s) => s.currentSessionId),
    [activeSeatsList],
  )
  const hostBusySessionIds = useMemo(() => {
    if (!props.active) return undefined
    const seatIds = new Set<string>([
      ...(props.busySeatIds ?? []),
      ...(detail?.busySeatIds ?? []),
    ])
    const set = new Set<string>(props.hostBusySessionIds ?? [])
    if (seatIds.size) {
      for (const seat of activeSeatsList) {
        if (seatIds.has(seat.seatId)) set.add(seat.currentSessionId)
      }
    }
    return set.size ? set : undefined
  }, [props.active, props.busySeatIds, props.hostBusySessionIds, detail?.busySeatIds, activeSeatsList])
  const { working, approval, workingIds, approvalIds } = useActivitySummary(activeSessionIds, hostBusySessionIds)
  const activeDelegations = props.activeDelegations ?? detail?.activeDelegations ?? []
  const approvalSeatIds = useMemo(() => {
    if (!props.active) return []
    const sessionToSeat = new Map(activeSeatsList.map((s) => [s.currentSessionId, s.seatId]))
    const raw = new Set<string>([
      ...approvalIds.flatMap((sid) => {
        const seatId = sessionToSeat.get(sid)
        return seatId ? [seatId] : []
      }),
      ...(props.pendingApprovalSeatIds ?? detail?.pendingApprovalSeatIds ?? []),
      ...activeDelegations.filter((d) => d.waitingUser).map((d) => d.toSeatId),
    ])
    return activeSeatsList.map((s) => s.seatId).filter((seatId) => raw.has(seatId))
  }, [props.active, activeSeatsList, approvalIds, props.pendingApprovalSeatIds, detail?.pendingApprovalSeatIds, activeDelegations])
  const approvalSeatSet = useMemo(() => new Set(approvalSeatIds), [approvalSeatIds])
  const backgroundJobSeatSet = useMemo(() => {
    if (!props.active) return new Set<string>()
    return new Set<string>([
      ...(props.backgroundJobSeatIds ?? []),
      ...(detail?.backgroundJobSeatIds ?? []),
    ])
  }, [props.active, props.backgroundJobSeatIds, detail?.backgroundJobSeatIds])
  const hostBgJobSessionIds = useMemo(() => {
    if (!props.active) return undefined
    const set = new Set<string>(props.hostBgJobSessionIds ?? [])
    if (backgroundJobSeatSet.size) {
      for (const seat of activeSeatsList) {
        if (backgroundJobSeatSet.has(seat.seatId)) set.add(seat.currentSessionId)
      }
    }
    return set.size ? set : undefined
  }, [props.active, props.hostBgJobSessionIds, backgroundJobSeatSet, activeSeatsList])
  const interruptedSnapshot = props.interruptedSnapshot ?? detail?.interruptedSnapshot ?? null
  const [resumingInterrupted, setResumingInterrupted] = useState(false)
  const workingSeatSet = useMemo(() => {
    if (!props.active) return new Set<string>()
    const sessionToSeat = new Map(activeSeatsList.map((s) => [s.currentSessionId, s.seatId]))
    const set = new Set<string>([...(props.busySeatIds ?? []), ...(detail?.busySeatIds ?? [])])
    for (const sid of workingIds) {
      const seatId = sessionToSeat.get(sid)
      if (seatId) set.add(seatId)
    }
    return set
  }, [props.active, activeSeatsList, workingIds, props.busySeatIds, detail?.busySeatIds])
  const activeThinkingCount = useMemo(
    () => [...workingSeatSet].filter((id) => !backgroundJobSeatSet.has(id)).length,
    [workingSeatSet, backgroundJobSeatSet],
  )
  const bgJobOnlyCount = backgroundJobSeatSet.size
  const hasRunning = props.active && (working > 0 || approval > 0 || approvalSeatIds.length > 0 || activeDelegations.length > 0 || bgJobOnlyCount > 0)
  const canResumeInterrupted = props.active && !hasRunning && !!interruptedSnapshot?.entries.length
  const handleResumeInterrupted = useCallback(() => {
    if (resumingInterrupted) return
    setResumingInterrupted(true)
    void call('resumeInterruptedTeam', { runId: props.runId })
      .then(() => {
        const leaderSeat = activeSeatsList.find((s) => s.parentSeatId === null)
        if (leaderSeat) props.select(leaderSeat.seatId)
        props.onChanged()
      })
      .catch(() => {})
      .finally(() => setResumingInterrupted(false))
  }, [resumingInterrupted, call, props.runId, activeSeatsList, props.select, props.onChanged])
  const handleDismissInterrupted = useCallback(() => {
    if (resumingInterrupted) return
    setResumingInterrupted(true)
    void call('dismissInterruptedSnapshot', { runId: props.runId })
      .then(() => props.onChanged())
      .catch(() => {})
      .finally(() => setResumingInterrupted(false))
  }, [resumingInterrupted, call, props.runId, props.onChanged])
  useEffect(() => {
    const element = strip.current
    if (!element || props.mobile) return
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientWidth : 1
      const before = element.scrollLeft
      element.scrollLeft += event.deltaY * unit
      if (element.scrollLeft !== before) {
        event.preventDefault()
        if (!stripHovered.current && !stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
          scheduleStripSettle()
        }
      }
    }
    const onScroll = () => {
      if (!stripHovered.current && !stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
        scheduleStripSettle()
      }
    }
    const onScrollEnd = () => {
      if (!stripHovered.current && !stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
        ensureActivePillVisible()
      }
    }
    const onTouchStart = () => {
      stripInteracting.current = true
      stripHovered.current = false
      clearStripSettle()
    }
    const onTouchEnd = () => {
      stripInteracting.current = false
      if (!stripHovered.current && hoveredSeatRef.current?.source !== 'tree') {
        scheduleStripSettle()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      stripInteracting.current = true
      if (event.pointerType && event.pointerType !== 'mouse') stripHovered.current = false
      clearStripSettle()
    }
    const onPointerEnd = () => {
      if (!stripInteracting.current) return
      stripInteracting.current = false
      if (!stripHovered.current && hoveredSeatRef.current?.source !== 'tree') {
        scheduleStripSettle()
      }
    }
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (!stripHovered.current && !stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
              ensureActivePillVisible()
            }
          })
    observer?.observe(element)
    element.addEventListener('wheel', wheel, { passive: false })
    element.addEventListener('scroll', onScroll, { passive: true })
    element.addEventListener('scrollend', onScrollEnd, { passive: true })
    element.addEventListener('touchstart', onTouchStart, { passive: true })
    element.addEventListener('touchend', onTouchEnd, { passive: true })
    element.addEventListener('touchcancel', onTouchEnd, { passive: true })
    element.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerEnd, { passive: true })
    window.addEventListener('pointercancel', onPointerEnd, { passive: true })
    return () => {
      observer?.disconnect()
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('scroll', onScroll)
      element.removeEventListener('scrollend', onScrollEnd)
      element.removeEventListener('touchstart', onTouchStart)
      element.removeEventListener('touchend', onTouchEnd)
      element.removeEventListener('touchcancel', onTouchEnd)
      element.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
      clearStripSettle()
    }
  }, [props.mobile, ensureActivePillVisible, scheduleStripSettle, clearStripSettle])
  useEffect(() => {
    ensureActivePillVisible()
  }, [props.target, props.mobile, pills.length, ensureActivePillVisible])
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !open && !stripInteracting.current) {
      ensureActivePillVisible()
    }
    wasOpen.current = !!open
  }, [open, ensureActivePillVisible])
  const prevHoveredSeat = useRef<typeof hoveredSeat>(undefined)
  useEffect(() => {
    const prev = prevHoveredSeat.current
    prevHoveredSeat.current = hoveredSeat
    if (props.mobile) return
    if (!hoveredSeat) {
      if (prev && !stripHovered.current && !stripInteracting.current) {
        ensureActivePillVisible()
      }
      return
    }
    if (!open) return
    const behavior = preferredScrollBehavior()
    if (hoveredSeat.source === 'strip') {
      const targetRow = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-seat]') ?? [])
        .find((el) => el.dataset.seat === hoveredSeat.seatId)
      targetRow?.scrollIntoView?.({ block: 'nearest', behavior })
    } else {
      const targetPill = Array.from(strip.current?.querySelectorAll<HTMLElement>('.rt-live-pill[data-seat]') ?? [])
        .find((el) => el.dataset.seat === hoveredSeat.seatId)
      targetPill?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior })
    }
  }, [open, hoveredSeat, props.mobile, ensureActivePillVisible])
  const cancel = () => {
    if (draft?.review && !draft.submitting && drafts.get(props.runId) === draft)
      publishDraft(props.runId, { ...draft, review: undefined })
    setPicker(undefined)
    setStopConfirm(false)
  }
  return (
    <div
      data-tree-drag-root=""
      data-pointer-drag={pointer.pointerOnly || undefined}
      onClickCapture={() => setError('')}
      className={'rt-live-tree' + (props.mobile ? ' rt-live-mobile' : '')}
      onMouseEnter={() => {
        inside.current = true
        clearTimer()
      }}
      onMouseLeave={() => { suppressHover.current = false; leave() }}
      onBlur={(e) => {
        if (!inside.current && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) leave()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open && !action.busy) {
          if (!props.mobile) {
            e.preventDefault()
            e.stopPropagation()
          }
          if (locked) cancel()
          else {
            trigger.current?.focus({ preventScroll: true })
            clearTimer()
            expand(false)
          }
        }
      }}
    >
      {!props.mobile && (
        <div className="rt-live-bar" data-open={!!open || undefined} onMouseEnter={() => hoverBar(350)}>
          <button
            type="button"
            ref={trigger}
            className="rt-live-trigger"
            aria-expanded={!!open}
            aria-label={t(open ? 'members' : 'orgTreeExpandMemberTree')}
            onMouseEnter={() => { suppressHover.current = false; hoverBar(140) }}
            onFocus={openPanel}
            onClick={openPanel}
          >
            <svg className="rt-live-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="m3.5 6 4.5 4.5L12.5 6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <strong>{count}</strong>
            {approvalSeatIds.length === 0 && (activeThinkingCount > 0 || bgJobOnlyCount > 0 || activeDelegations.length > 0) && (
              <small className="rt-live-status">
                <span
                  className="rt-seat-dot"
                  aria-hidden="true"
                  data-status={activeThinkingCount > 0 ? 'seatWorking' : bgJobOnlyCount > 0 ? 'seatBackgroundJob' : 'seatDelegated'}
                />
                {t(activeThinkingCount > 0 ? 'liveTreeRunningCount' : bgJobOnlyCount > 0 ? 'liveTreeBgJobCount' : 'liveTreeDelegatedCount')
                  .replace('{n}', String(activeThinkingCount || bgJobOnlyCount || activeDelegations.length))}
              </small>
            )}
          </button>
          {canResumeInterrupted && interruptedSnapshot && (
            <span className="rt-live-resume-group">
              <button
                type="button"
                className="rt-live-resume-team"
                disabled={resumingInterrupted}
                title={t('resumeInterruptedTeamHint')}
                onClick={handleResumeInterrupted}
              >
                {t('resumeInterruptedTeam').replace('{n}', String(interruptedSnapshot.entries.length))}
              </button>
              <button
                type="button"
                className="rt-live-resume-dismiss"
                disabled={resumingInterrupted}
                aria-label={t('dismissInterruptedSnapshot')}
                title={t('dismissInterruptedSnapshot')}
                onClick={handleDismissInterrupted}
              >
                ×
              </button>
            </span>
          )}
          {approvalSeatIds.length > 0 && (
            <button
              type="button"
              className="rt-live-status rt-live-approval-jump"
              title={t('liveTreeApprovalJumpTitle')}
              onClick={() => selectMember(approvalSeatIds[0])}
            >
              <span className="rt-seat-dot" aria-hidden="true" data-status="seatApproval" />
              <span>{t('liveTreeApprovalCount').replace('{n}', String(approvalSeatIds.length))}</span>
              <span aria-hidden="true">→</span>
            </button>
          )}
          <div
            className="rt-live-strip"
            ref={strip}
            onMouseEnter={() => {
              stripHovered.current = true
              clearStripSettle()
              hoverBar(350)
            }}
            onMouseLeave={() => {
              stripHovered.current = false
              if (!stripInteracting.current && hoveredSeatRef.current?.source !== 'tree') {
                ensureActivePillVisible()
              }
            }}
          >
            {pills.map(({ seat, manager }) => (
              <button
                key={seat.seatId}
                type="button"
                className="rt-chip rt-live-pill"
                data-seat={seat.seatId}
                data-linked-hover={(hoveredSeat?.source === 'tree' && hoveredSeat.seatId === seat.seatId) || undefined}
                aria-pressed={props.target === seat.seatId}
                onMouseEnter={() => setHoveredSeat({ seatId: seat.seatId, source: 'strip' })}
                onMouseLeave={() => setHoveredSeat((prev) => (prev?.seatId === seat.seatId && prev.source === 'strip' ? undefined : prev))}
                onFocus={() => setHoveredSeat({ seatId: seat.seatId, source: 'strip' })}
                onBlur={() => setHoveredSeat((prev) => (prev?.seatId === seat.seatId && prev.source === 'strip' ? undefined : prev))}
                onClick={() => selectMember(seat.seatId)}
                onContextMenu={e => props.openContext?.(e, seat)}
              >
                {props.renderSeatLabel(seat, !seat.parentSeatId ? 'orgTreeLeaderBadge' : manager ? 'orgTreeManagerBadge' : undefined, hostBusySessionIds, hostBgJobSessionIds)}
              </button>
            ))}
          </div>
        </div>
      )}
      {showPanel && (
        <section
          ref={panel}
          className="rt-live-panel"
          data-open={!!open}
          aria-hidden={!open || undefined}
          {...(!open && { inert: '' })}
          aria-label={t('orgTreeTitle')}
        >
          <header>
            <strong>{t('members')}</strong>
            {props.active && <small className="rt-live-drag-hint">{t('liveTreeDragHint')}</small>}
            {hasRunning && (
              <button
                type="button"
                className="rt-live-stop-team"
                onClick={() => setStopConfirm(true)}
              >
                {t('stopTeam')}
              </button>
            )}
            {props.active && !props.mobile && undo && (
              <button type="button" disabled={!!draft || unavailable} onClick={() => {
                if (busy) return showBusyNotice()
                void runChange(async () => {
                  accepted(await call('undoTeamReorg', { runId: props.runId, operationId: undo }), t('orgTreeUndoDone'))
                })
              }}>{t('orgTreeUndo')}</button>
            )}
          </header>
          {staleBriefs && <Notice>{t('briefConflict')}</Notice>}
          {revisionConflict && <Notice>{t('orgTreeRevisionConflict')}</Notice>}
          {(over?.reason || error || action.error || fetchError || shownToast) && (
            <div
              className="rt-live-overlay-notice"
              data-kind={over?.reason || error || action.error || fetchError ? 'error' : 'status'}
            >
              {over?.reason || error || action.error || fetchError ? (
                <Notice>{over?.reason || error || action.error || fetchError}</Notice>
              ) : (
                shownToast && (
                  <small
                    className="rt-live-result"
                    role="status"
                    data-open={!!toast}
                    aria-hidden={!toast || undefined}
                  >
                    {shownToast.text}
                  </small>
                )
              )}
            </div>
          )}
          {showLeaderDrop && !pointer.pointerOnly && (
            <div className="rt-tree-leader-zone" data-open={leaderDrop} aria-hidden={!leaderDrop}>
              <div>
                <div className="rt-org-target" {...(leaderDrop && landing({ kind: 'leader' }))}>
                  {t('liveTreeDropLeader')}
                </div>
              </div>
            </div>
          )}
          <div className="rt-live-scroll" onScroll={() => setHoverTag(undefined)} ref={list}>
            <ul className="rt-live-list" aria-label={t('members')}>
              {ordered.map(({ id, depth }) => {
                const member = props.seats.find((s) => s.seatId === id)
                const node = displayTree.seats.find((s) => s.seatId === id)!
                const manager = children(displayTree, id).length > 0
                const lead = displayTree.leader === id
                const missingDuty = middleManagerMissingDuty(displayTree, node, props.roles)
                return (
                  <li
                    key={id}
                    {...dragging({ kind: 'seat', id })}
                    data-flip-id={id}
                    data-seat={id}
                    data-tree-leader={lead}
                    data-parent-seat={node.parentSeatId ?? undefined}
                    style={{ '--rt-depth': depth } as CSSProperties}
                    {...landing({ kind: 'parent', id })}
                  >
                    {over?.line?.row === id && (
                      <InsertionLine line={over.line} invalid={!!over.reason} label={t('orgTreeSetLeader')} />
                    )}
                    <div
                      className="rt-live-row"
                      data-actions-open={picker?.seatId === id || undefined}
                      data-selected={props.target === id || undefined}
                      data-selectable={(!!member && !(picker?.kind === 'rename' && picker.seatId === id)) || undefined}
                      data-linked-hover={(hoveredSeat?.source === 'strip' && hoveredSeat.seatId === id) || undefined}
                      onMouseEnter={() => setHoveredSeat({ seatId: id, source: 'tree' })}
                      onMouseLeave={() => setHoveredSeat((prev) => (prev?.seatId === id && prev.source === 'tree' ? undefined : prev))}
                      onClick={(e) => {
                        if (!member || (picker?.kind === 'rename' && picker.seatId === id)) return
                        const target = e.target instanceof Element ? e.target : null
                        if (target?.closest('button,input,textarea,select,a,[contenteditable=true],.rt-live-actions,.rt-live-chip-wrap')) return
                        selectMember(id)
                      }}
                      onContextMenu={member && ((e) => props.openContext?.(e, member))}
                    >
                      {manager ? (
                        <button
                          type="button"
                          className="rt-tree-fold"
                          aria-expanded={!folded.has(id)}
                          aria-label={t(folded.has(id) ? 'expandBranch' : 'collapseBranch') + ' · ' + name(id)}
                          onClick={() =>
                            setFolded((prev) => {
                              const next = new Set(prev)
                              if (next.has(id)) next.delete(id)
                              else next.add(id)
                              return next
                            })
                          }
                        >
                          {folded.has(id) ? '▸' : '▾'}
                        </button>
                      ) : (
                        <span className="rt-tree-spacer" />
                      )}
                      {picker?.kind === 'rename' && picker.seatId === id ? (
                        <form
                          className="rt-live-rename"
                          onSubmit={(e) => {
                            e.preventDefault()
                            skipRenameBlur.current = true
                            commitRename(id, picker.anchor)
                          }}
                        >
                          <input
                            autoFocus
                            aria-label={t('orgTreeRename')}
                            maxLength={160}
                            value={rename}
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setRename(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return
                              if (e.key === 'Escape') {
                                e.stopPropagation()
                                skipRenameBlur.current = true
                                setPicker(undefined)
                                picker.anchor.focus({ preventScroll: true })
                              }
                            }}
                            onBlur={() => {
                              if (skipRenameBlur.current) {
                                skipRenameBlur.current = false
                                return
                              }
                              commitRename(id)
                            }}
                          />
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="rt-chip rt-live-name"
                          aria-pressed={props.target === id}
                          {...dragging({ kind: 'seat', id })}
                          onFocus={() => setHoveredSeat({ seatId: id, source: 'tree' })}
                          onBlur={() => setHoveredSeat((prev) => (prev?.seatId === id && prev.source === 'tree' ? undefined : prev))}
                          onClick={() => {
                            if (member) selectMember(id)
                          }}
                          onContextMenu={member && ((e) => props.openContext?.(e, member))}
                        >
                          {member
                            ? props.renderSeatLabel(
                                { ...member, displayName: node.displayName, parentSeatId: node.parentSeatId },
                                lead ? 'orgTreeLeaderBadge' : manager ? 'orgTreeManagerBadge' : undefined,
                                hostBusySessionIds,
                              )
                            : name(id)}
                        </button>
                      )}
                      {lead &&
                        detail?.charter &&
                        chip(
                          { kind: 'charter', id: 'team' },
                          t('charterTab'),
                          [excerpt(detail.charter.text)],
                          t('liveTreeBriefClickHint'),
                          () => openBrief({ kind: 'charter' }),
                        )}
                      {shownBriefs
                        .filter((b) => !b.archived && b.ownerSeatId === id)
                        .map((b) => {
                          const orphan = !!draft && !manager
                          return chip(
                            { kind: 'brief', id: b.briefId },
                            t('groupBriefTab'),
                            [excerpt(b.text), ...(orphan ? [t('liveTreeOrphanBriefLoss').replace('{names}', () => name(id))] : [])],
                            t('liveTreeBriefClickHint') + ' · ' + t('liveTreePreviewBrief'),
                            () => openBrief({ kind: 'group', seatId: id }),
                            true,
                            orphan,
                          )
                        })}
                      {shownSchedules
                        .filter((s) => s.status !== 'ended' && s.ownerSeatId === id)
                        .map((s) =>
                          chip(
                            { kind: 'schedule', id: s.scheduleId },
                            (s.scope === 'team' ? t('liveTreeTeamScheduleTag') + ' · ' : '') +
                              (s.title || s.scheduleId),
                            [
                              s.title || s.scheduleId,
                              s.timingSummary || '',
                              s.reportToParent && s.ownerSeatId !== tree?.leader ? t('scheduleReporting') : '',
                              t(s.status === 'paused' ? 'pausedTimer' : 'active'),
                              excerpt(s.prompt),
                            ],
                            t(s.scope === 'team' ? 'liveTreeTeamScheduleFixed' : 'liveTreePreviewSchedule'),
                            (e) => {
                              if (s.scope !== 'team' && busySeatSet.has(s.ownerSeatId)) showBusyNotice([s.ownerSeatId])
                              else if (s.scope !== 'team' && !frozen)
                                togglePicker({
                                  kind: 'move',
                                  seatId: id,
                                  item: { kind: 'schedule', id: s.scheduleId },
                                  anchor: e.currentTarget,
                                })
                            },
                            s.scope !== 'team',
                          ),
                        )}
                      {props.active && (() => {
                        const incoming = activeDelegations.find((d) => d.toSeatId === id)
                        const outgoing = activeDelegations.filter((d) => d.fromSeatId === id)
                        if (approvalSeatSet.has(id)) {
                          return (
                            <button
                              type="button"
                              className="rt-live-row-status"
                              data-status="approval"
                              onClick={() => selectMember(id)}
                            >
                              {t('liveTreeStatusApprovalJump')}
                            </button>
                          )
                        }
                        if (incoming) {
                          if (incoming.settledBuffered) {
                            return <small className="rt-live-row-status" data-status="buffered">{t('liveTreeStatusBuffered')}</small>
                          }
                          const elapsed = formatElapsed(incoming.startedAt)
                          if (backgroundJobSeatSet.has(id)) {
                            return (
                              <small className="rt-live-row-status" data-status="bg-job">
                                {elapsed ? `${t('liveTreeStatusBackgroundJob')} · ${elapsed}` : t('liveTreeStatusBackgroundJob')}
                              </small>
                            )
                          }
                          return (
                            <small className="rt-live-row-status" data-status="working">
                              {elapsed ? `${t('liveTreeStatusWorking')} · ${elapsed}` : t('liveTreeStatusWorking')}
                            </small>
                          )
                        }
                        if (backgroundJobSeatSet.has(id)) {
                          return <small className="rt-live-row-status" data-status="bg-job">{t('liveTreeStatusBackgroundJob')}</small>
                        }
                        if (outgoing.length > 0 && !workingSeatSet.has(id)) {
                          const done = outgoing.filter((d) => d.settledBuffered).length
                          return (
                            <small className="rt-live-row-status" data-status="delegated">
                              {t('liveTreeStatusWaitingReports')
                                .replace('{done}', String(done))
                                .replace('{total}', String(outgoing.length))}
                            </small>
                          )
                        }
                        if (workingSeatSet.has(id)) {
                          return <small className="rt-live-row-status" data-status="working">{t('liveTreeStatusWorking')}</small>
                        }
                        return null
                      })()}
                      {(props.active || (!props.mobile && props.openContext && member)) && (
                        <span className="rt-live-actions">
                          {props.active && (
                            <button
                              type="button"
                              disabled={editsDisabled}
                              title={t('orgTreeAddChild')}
                              aria-label={t('orgTreeAddChild') + ' · ' + name(id)}
                              aria-expanded={picker?.kind === 'add' && picker.seatId === id}
                              onClick={(e) => togglePicker({ kind: 'add', seatId: id, anchor: e.currentTarget })}
                            >
                              <ActionIcon kind="add" />
                            </button>
                          )}
                          {props.mobile ? (
                            props.active && (
                              <button
                                type="button"
                                disabled={editsDisabled}
                                aria-label={t('orgTreeMoreActions') + ' · ' + name(id)}
                                aria-expanded={picker?.kind === 'menu' && picker.seatId === id}
                                onClick={(e) => togglePicker({ kind: 'menu', seatId: id, anchor: e.currentTarget })}
                              >
                                ···
                              </button>
                            )
                          ) : (
                            <>
                              {props.active && (
                                <button
                                  type="button"
                                  disabled={editsDisabled}
                                  title={t('orgTreeRename')}
                                  aria-label={t('orgTreeRename') + ' · ' + name(id)}
                                  aria-expanded={picker?.kind === 'rename' && picker.seatId === id}
                                  onMouseDown={(e) => {
                                    if (picker?.kind === 'rename' && picker.seatId === id) {
                                      e.preventDefault()
                                      skipRenameBlur.current = true
                                    }
                                  }}
                                  onClick={(e) => {
                                    if (picker?.kind === 'rename' && picker.seatId === id) {
                                      skipRenameBlur.current = false
                                      commitRename(id, e.currentTarget)
                                      return
                                    }
                                    skipRenameBlur.current = false
                                    setRename(name(id))
                                    togglePicker({ kind: 'rename', seatId: id, anchor: e.currentTarget })
                                  }}
                                >
                                  <ActionIcon kind="rename" />
                                </button>
                              )}
                              {props.active && props.roles.length > 0 && (
                                <button
                                  type="button"
                                  disabled={editsDisabled}
                                  data-busy-blocked={busySeatSet.has(id) || undefined}
                                  title={t('orgTreeChangeRole')}
                                  aria-label={t('orgTreeChangeRole') + ' · ' + name(id)}
                                  aria-expanded={picker?.kind === 'role' && picker.seatId === id}
                                  onClick={(e) => {
                                    if (busySeatSet.has(id)) {
                                      showBusyNotice([id])
                                      return
                                    }
                                    togglePicker({ kind: 'role', seatId: id, anchor: e.currentTarget })
                                  }}
                                >
                                  <ActionIcon kind="role" />
                                </button>
                              )}
                              {props.active && !lead && (
                                <button
                                  type="button"
                                  disabled={editsDisabled}
                                  data-busy-blocked={subtreeBusyIds(id).length > 0 || undefined}
                                  title={t('orgTreeRemove')}
                                  aria-label={t('orgTreeRemove') + ' · ' + name(id)}
                                  data-danger="true"
                                  onClick={() => remove(id)}
                                >
                                  <ActionIcon kind="remove" />
                                </button>
                              )}
                              {props.openContext && member && (
                                <button
                                  type="button"
                                  data-seat-menu="true"
                                  title={t('moreActions') + ' · ' + name(id)}
                                  aria-label={t('moreActions') + ' · ' + name(id)}
                                  aria-haspopup="menu"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    props.openContext?.(e, member)
                                  }}
                                >
                                  <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                                    <circle cx="3.2" cy="8" r="1.25" />
                                    <circle cx="8" cy="8" r="1.25" />
                                    <circle cx="12.8" cy="8" r="1.25" />
                                  </svg>
                                </button>
                              )}
                            </>
                          )}
                        </span>
                      )}
                    </div>
                    {missingDuty && <small className="rt-org-duty-hint rt-live-duty-hint">{t('orgTreeManagerDutyHint')}</small>}
                  </li>
                )
              })}
            </ul>
          </div>
          {picker && picker.kind !== 'rename' && (
            <RowPopover
              anchor={picker.anchor}
              close={() => setPicker(undefined)}
              label={t(pickerLabels[picker.kind])}
            >
              <div className="rt-live-controls">
                {picker.kind === 'add' && (
                  <RolePicker
                    mode="popover"
                    roles={props.roles}
                    disabled={frozen}
                    onPick={(role) => add(picker.seatId, role)}
                  />
                )}
                {picker.kind === 'role' && (
                  <RolePicker
                    mode="popover"
                    roles={props.roles}
                    disabled={frozen}
                    onPick={(role) => changeRole(picker.seatId, role)}
                  />
                )}
                {picker.kind === 'menu' && props.mobile && (
                  <>
                    <button
                      autoFocus
                      disabled={frozen}
                      onClick={() => {
                        skipRenameBlur.current = false
                        setRename(name(picker.seatId))
                        setPicker({ ...picker, kind: 'rename' })
                      }}
                    >
                      {t('orgTreeRename')}
                    </button>
                    {props.roles.length > 0 && (
                      <button
                        disabled={frozen}
                        onClick={() => {
                          if (busySeatSet.has(picker.seatId)) {
                            setPicker(undefined)
                            showBusyNotice([picker.seatId])
                            return
                          }
                          setPicker({ ...picker, kind: 'role' })
                        }}
                      >
                        {t('orgTreeChangeRole')}
                      </button>
                    )}
                    {picker.seatId !== tree?.leader && (
                      <>
                        <button
                          disabled={frozen}
                          onClick={() => {
                            const busyIds = subtreeBusyIds(picker.seatId)
                            if (busyIds.length) {
                              setPicker(undefined)
                              showBusyNotice(busyIds)
                              return
                            }
                            setPicker({
                              ...picker,
                              kind: 'move',
                              item: { kind: 'seat', id: picker.seatId },
                            })
                          }}
                        >
                          {t('orgTreeMoveTo')}
                        </button>
                        <button
                          disabled={frozen}
                          onClick={() => {
                            const busyIds = subtreeBusyIds(picker.seatId)
                            if (busyIds.length) {
                              setPicker(undefined)
                              showBusyNotice(busyIds)
                              return
                            }
                            apply({ kind: 'seat', id: picker.seatId }, { kind: 'leader' })
                          }}
                        >
                          {t('orgTreeSetLeader')}
                        </button>
                        <button data-danger="true" disabled={frozen} onClick={() => remove(picker.seatId)}>
                          {t('orgTreeRemove')}
                        </button>
                      </>
                    )}
                  </>
                )}
                {picker.kind === 'move' && (
                  <select
                    autoFocus
                    aria-label={t('orgTreeMoveAction')}
                    disabled={frozen}
                    value=""
                    onChange={(e) => apply(picker.item, { kind: 'parent', id: e.target.value })}
                  >
                    <option value="">{t('orgTreeMoveAction')}</option>
                    {tree?.seats.map((s) => (
                      <option
                        key={s.seatId}
                        value={s.seatId}
                        disabled={!!reason(picker.item, { kind: 'parent', id: s.seatId })}
                      >
                        {s.displayName}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </RowPopover>
          )}
          {draft && (
            <footer ref={footer} className="rt-live-draft" role="group" aria-label={t(review ? 'orgTreePreviewTitle' : 'liveTreeDraftPending')}>
              {(review || removalNotices.length > 0 || roleChangeNotices.length > 0) && (
                <div className="rt-live-draft-notices">
                  {removalNotices}
                  {roleChangeNotices}
                  {review && lostBriefs && <p>{t('liveTreeOrphanBriefLoss').replace('{names}', () => lostBriefs)}</p>}
                  {unfinishedTasks && <p>{t('liveTreeRemoveTasksNotice').replace('{tasks}', () => unfinishedTasks)}</p>}
                  {newSchedules && <p>{t('liveTreeRemoveSchedulesNotice').replace('{schedules}', () => newSchedules)}</p>}
                  {stale && !revisionConflict && <Notice>{t('conflict')}</Notice>}
                </div>
              )}
              {draft.schedules.length > 0 && !review && <div className="rt-live-draft-notices">
                {draft.schedules.map(move => {
                  const timer = detail?.schedules.find(s => s.scheduleId === move.scheduleId)
                  if (!canReport(draft.tree.seats, draft.tree.leader, move.toSeatId)) return null
                  return <ReportOption key={move.scheduleId} label={(timer?.title || move.scheduleId) + ' → ' + name(move.toSeatId)}
                    checked={!!move.reportToParent} disabled={frozen}
                    change={reportToParent => stage(draft.tree, draft.schedules.map(s => s === move ? { ...s, reportToParent } : s))} />
                })}
              </div>}
              <button data-primary="true" disabled={review ? blocked || stale || draft.submitting : frozen} onClick={() => runChange(confirmDraft)}>
                {t(review ? 'liveTreeConfirmApply' : 'liveTreeDraftConfirm')}
              </button>
              <button disabled={!!draft.submitting} onClick={review && !revisionConflict ? cancel : discard}>
                {t(revisionConflict ? 'orgTreeDiscardStale' : review ? 'cancel' : 'liveTreeDraftCancel')}
              </button>
              {!review && <small className={lostBriefs ? 'rt-live-draft-warn' : undefined}>
                {lostBriefs ? t('liveTreeOrphanBriefLoss').replace('{names}', () => lostBriefs) : t('liveTreeDraftPending')}
              </small>}
            </footer>
          )}
        </section>
      )}
      {conflict && <BriefConflictDialog move={conflict.move} briefs={plan ? shownBriefs : conflict.base.briefs}
        name={name(conflict.move.target!)} blocked={frozen || staleChoice}
        warning={staleChoice ? t('briefConflict') : undefined}
        cancel={() => setConflict(undefined)} choose={mode => stageBrief({ ...conflict.move, mode })} />}
      {stopConfirm && (
        <StopTeamModal
          runId={props.runId}
          teamName={props.teamTitle ?? detail?.meta.title}
          close={() => setStopConfirm(false)}
          onStopped={() => {
            setToast({ text: t('stopTeamDone') })
            props.onChanged()
          }}
        />
      )}
    </div>
  )
}
