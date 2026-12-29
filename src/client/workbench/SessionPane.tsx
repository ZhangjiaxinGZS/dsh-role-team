import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  Menu,
  Tooltip,
  IconChevronDownOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { ModelSelectInjected, ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  OwnerOf,
  PropsLocale,
  PropsRuntime,
  PropsRenderFactories,
  PropsRenderSlots,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConversationSessionHeaderSlotProps,
  ConversationWidthControlsProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { useUi, Notice, useLoad, useAction, friendlyError, type Seat, type SessionTarget } from '../ui.js'

import type {} from '@deepseek-ai/dsh-subagent/client'
import { SubagentPanel } from './SubagentPanel.js'
import { useActivity } from './activity.js'

import { useIsMobile } from '../mobile.js'
import { SessionCache } from './session-cache.js'
import { extractDroppedFiles, handleChildFileDrop, isImageOnlyDrop } from './child-file-drop.js'
import { useReadingScrollLock } from './reading-scroll-lock.js'

export const SingleColumnContext = createContext(false)

export type Pane = {
  draftOwner?: string
  formalSessionIds?: readonly string[]
  target: SessionTarget
  toolbarActions?: ReactNode
  chatHint?: string
  seat?: Seat
  leaderSessionId?: string
  followsLeaderPermission?: boolean
  workspaceCwd?: string
  readOnly?: boolean
  onSelection?: () => void
  defaultPreview?: boolean
  focusOnOpen?: boolean
  onToolResult?: () => void
}
export function targetId(target: SessionTarget) {
  return typeof target === 'string' ? target : target.childSessionId
}
export const sessionTarget = (id: string, parent?: string | null, mode: Exclude<SessionTarget, string>['mode'] = 'continuable'): SessionTarget =>
  parent
    ? { parentSessionId: parent as SessionId, childSessionId: id as SessionId, mode }
    : (id as SessionId)
export function SessionPane(props: Pane) {
  return <BoundPane key={targetId(props.target)} {...props} />
}
export function useRetainedSession(target: SessionTarget, draftOwner?: string) {
  const cache = useContext(SessionCache)
  const { retain, sessionList, t } = useUi()
  const [reference, setReference] = useState<SessionReference>(),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0)
  const id = targetId(target),
    parent = typeof target === 'string' ? null : target.parentSessionId,
    mode = typeof target === 'string' ? undefined : target.mode
  useLayoutEffect(() => {
    let live = true
    let release: (() => void) | undefined
    let unsubscribe: (() => void) | undefined
    setReference(undefined)
    setError('')
    try {
      const target = sessionTarget(id, parent, mode)
      const lease = draftOwner && cache ? cache.acquire(draftOwner, target, retain) : undefined
      const acquired = lease?.reference ?? retain(target)
      release = lease?.release ?? (() => acquired.release())
      if (lease?.ready) setReference(acquired)
      else void acquired.ready.then(
        () => {
          if (live) setReference(acquired)
        },
        (e) => {
          if (live) setError(friendlyError(t, e))
        },
      )
    } catch (e) {
      if (e instanceof Error && e.message === `sessions.retain: unknown session ${id}` &&
          !sessionList.getSnapshot().byId[id]) {
        const onListChange = () => {
          if (!live) return
          const { phase, byId } = sessionList.getSnapshot()
          if (byId[id]) {
            unsubscribe?.()
            unsubscribe = undefined
            retry((v) => v + 1)
          } else if (phase === 'ready') setError(friendlyError(t, e))
        }
        unsubscribe = sessionList.subscribe(onListChange)
        onListChange()
      } else setError(friendlyError(t, e))
    }
    return () => {
      live = false
      unsubscribe?.()
      release?.()
    }
  }, [id, parent, mode, retain, sessionList, t, attempt, cache, draftOwner])
  return { reference, error, retry: () => retry((v) => v + 1) }
}
function parseFileUrlHref(href: string): { path: string; line?: number } | undefined {
  if (!/^file:\/\//i.test(href)) return undefined
  let parsed: URL
  try {
    parsed = new URL(href)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'file:') return undefined
  let path: string
  try {
    path = decodeURIComponent(parsed.pathname)
  } catch {
    return undefined
  }
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
  if (!path) return undefined
  const match = /^#L(\d+)(?:-L(\d+))?$/.exec(parsed.hash)
  if (!match) return { path }
  const line = Number(match[1])
  const end = match[2] === undefined ? line : Number(match[2])
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || line < 1 || end < line) return { path }
  return { path, line }
}

const PREVIEW_TRIGGER_SELECTOR = [
  'a[href]',
  'button[data-ref-chip]',
  '[data-ref-chip="file"]',
  '[data-chat-flow] button[tabindex="0"]',
  '[data-chat-flow] button[class*="fileLink"]',
  '[data-chat-flow] button[class*="fileMention"]',
  '[data-presented-file] > button',
  '[data-changed-files] button:not([aria-expanded])',
  '[data-plan-card]',
  '[data-plan-review-key] button[class*="reviewLink"]',
  '[data-compaction-seq]',
  '[data-subagent-open-aside]',
  '[data-schedule-reminder-entry]',
].join(', ')

const BoundPane = memo(function BoundPane({
  target,
  draftOwner,
  seat,
  leaderSessionId,
  followsLeaderPermission,
  workspaceCwd,
  readOnly = false,
  onSelection,
  toolbarActions,
  chatHint,
  onToolResult,
  focusOnOpen,
  formalSessionIds,
  defaultPreview = true,
}: Pane) {
  const { SessionProvider, chat, t, preview } = useUi()
  const { reference, error, retry } = useRetainedSession(target, readOnly ? undefined : draftOwner)
  const id = targetId(target)
  const parent = typeof target === 'string' ? null : target.parentSessionId,
    mode = typeof target === 'string' ? undefined : target.mode
  const canInterceptDrop = !readOnly && parent !== null && id.startsWith('rt-child-')
  const [dropNotice, setDropNotice] = useState('')
  useEffect(() => { setDropNotice('') }, [id])
  useEffect(() => {
    if (reference && defaultPreview) return preview?.setDefault(sessionTarget(id, parent, mode))
  }, [preview, reference, defaultPreview, id, parent, mode])
  useEffect(() => () => preview?.leave(id), [preview, id])
  const preparePreview = (event: React.SyntheticEvent<HTMLElement>) => {
    const element = event.target
    if (!(element instanceof Element) || !event.currentTarget.contains(element)) return
    const anchor = element.closest('a[href]')
    if (anchor && event.type === 'click') {
      const mouse = event as React.MouseEvent<HTMLElement>
      if (mouse.button === 0 && !mouse.metaKey && !mouse.ctrlKey && !mouse.shiftKey && !mouse.altKey) {
        const localFile = parseFileUrlHref(anchor.getAttribute('href') ?? '')
        if (localFile && preview?.openFile) {
          event.preventDefault()
          event.stopPropagation()
          preview.openFile(target, localFile.path, localFile.line)
          return
        }
      }
    }
    // Native DSH chat cards and inline file/link triggers call ctx.sidebarRight.*
    // synchronously (or async on click), so mount this pane's session as the
    // foreground native Conversation before the click reaches their handlers.
    if (element.closest(PREVIEW_TRIGGER_SELECTOR)) {
      preview?.activate(target)
    }
  }
  const mobile = useIsMobile()
  const container = useRef<HTMLElement>(null)
  const { pillState, jumpToBottom } = useReadingScrollLock(container, reference, id)
  useEffect(() => {
    const pane = container.current
    if (mobile || !focusOnOpen || !reference || !pane) return
    const focusEditor = () => {
      const editor = pane.querySelector<HTMLElement>('[data-composer-input]')
      if (!editor) return false
      const active = document.activeElement
      if (
        editor.getClientRects().length &&
        (!active ||
          active === document.body ||
          active.matches(
            '.rt-top button, .rt-rolelist .rt-list-row > button, .rt-rolelist header button, .rt-chat-actions button, .rt-pane-status button',
          ))
      ) {
        editor.focus({ preventScroll: true })
      }
      return true
    }
    if (focusEditor()) return
    const observer = new MutationObserver(() => {
      if (focusEditor()) observer.disconnect()
    })
    observer.observe(pane, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [focusOnOpen, reference, mobile])
  useEffect(() => {
    if (!reference || !onToolResult) return
    const source = reference.binding.eventSource
    let last = source.getSnapshot().entries.at(-1)?.event.seq ?? -1
    return source.subscribe(() => {
      const entries = source.getSnapshot().entries
      const newest = entries.at(-1)?.event.seq ?? -1
      if (newest <= last) return
      const finished = entries.some(({ event }) => event.seq > last && event.type === 'tool/result')
      last = newest
      if (finished) onToolResult()
    })
  }, [reference, onToolResult])
  if (!reference || error)
    return (
      <div className="rt-pane-status">
        {toolbarActions}
        {error ? (
          <>
            <Notice>{error}</Notice>
            <button onClick={retry}>{t('retry')}</button>
          </>
        ) : (
          t('loading')
        )}
      </div>
    )
  return (
    <SessionProvider session={reference}>
      <section
        ref={container}
        className="rt-session"
        onClickCapture={preparePreview}
        onContextMenuCapture={preparePreview}
        onKeyDownCapture={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) preparePreview(event)
        }}
        onDragOverCapture={(event) => {
          if (!canInterceptDrop) return
          const types = event.dataTransfer?.types
          if (types && Array.from(types).includes('Files')) event.preventDefault()
        }}
        onDropCapture={(event) => {
          if (!canInterceptDrop) return
          const { files, directories } = extractDroppedFiles(event.dataTransfer)
          if (!files.length || isImageOnlyDrop(files, directories)) return
          event.preventDefault()
          event.stopPropagation()
          setDropNotice('')
          void handleChildFileDrop({
            binding: reference.binding,
            files,
            directories,
            workspaceCwd,
            t,
          }).then((result) => {
            if (result.notice && !result.notified) setDropNotice(result.notice)
          })
        }}
        aria-label={readOnly ? t('readOnly') : undefined}
      >
        <Notice>{dropNotice}</Notice>
        <PaneContext.Provider
          value={{
            reference,
            formalSessionIds,
            seat: readOnly ? undefined : seat,
            leaderSessionId,
            followsLeaderPermission,
            onSelection,
            toolbarActions,
            chatHint,
            readOnly,
          }}
        >
          {chat()}
        </PaneContext.Provider>
        {pillState !== 'hidden' && (
          <div className="rt-scroll-pill-slot">
            <button
              type="button"
              className="rt-scroll-pill"
              data-state={pillState}
              aria-label={
                pillState === 'streaming'
                  ? t('scrollGenerating')
                  : pillState === 'new'
                    ? t('scrollNewContent')
                    : t('scrollToBottom')
              }
              onClick={jumpToBottom}
            >
              {pillState === 'streaming' && <span className="rt-scroll-pill-dot" aria-hidden="true" />}
              {pillState !== 'bottom' && (
                <span>{t(pillState === 'streaming' ? 'scrollGenerating' : 'scrollNewContent')}</span>
              )}
              <IconChevronDownOutlineRegular size={15} />
            </button>
          </div>
        )}
      </section>
    </SessionProvider>
  )
})
const PaneContext = createContext<{
  formalSessionIds?: readonly string[]
  toolbarActions?: ReactNode
  chatHint?: string
  readOnly: boolean
  reference: SessionReference
  onSelection?: () => void
  seat?: Seat
  leaderSessionId?: string
  followsLeaderPermission?: boolean
} | null>(null)
const MAIN_WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'
const MAIN_CONTENT_MIN = 640
const MAIN_EDGE_BUDGET = 176

function readMainWidthPreference(): number | null {
  try {
    const raw = localStorage.getItem(MAIN_WIDTH_PREF_KEY)
    if (raw === null) return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function resolveMainColumnWidth(columnWidth: number, preference: number | null): number {
  if (columnWidth < 712) return Math.max(280, columnWidth - 32)
  const max = Math.max(MAIN_CONTENT_MIN, columnWidth - MAIN_EDGE_BUDGET)
  if (preference !== null) return Math.min(Math.max(preference, MAIN_CONTENT_MIN), max)
  return Math.max(680, Math.min(columnWidth * 0.64, 880))
}

/**
 * Keep single-column member panes aligned with DSH's native main conversation width
 * axis (`clamp(680px, 64%, 880px)` + user preference) so the native right-hand
 * Environment & Background Tasks session panel has the same docking room on laptops.
 */
function MainColumnWidthSync({ container }: ConversationWidthControlsProps) {
  useLayoutEffect(() => {
    if (container === null) return
    const applyWidth = (column: number) => {
      if (column <= 0) return
      container.style.setProperty('--dsh-conversation-column-width', `${column}px`)
      const preference = readMainWidthPreference()
      if (column < 712 || preference !== null) {
        container.style.setProperty('--dsh-chat-user-width', `${Math.round(resolveMainColumnWidth(column, preference))}px`)
      } else {
        container.style.removeProperty('--dsh-chat-user-width')
      }
    }
    const observer = typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver((entries) => {
          for (const entry of entries) {
            const width = entry.borderBoxSize?.[0]?.inlineSize ?? container.offsetWidth
            applyWidth(Math.round(width))
          }
        })
    observer?.observe(container, { box: 'border-box' })
    applyWidth(Math.round(container.offsetWidth))
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === MAIN_WIDTH_PREF_KEY) {
        applyWidth(Math.round(container.offsetWidth))
      }
    }
    window.addEventListener('storage', onStorage)
    return () => {
      observer?.disconnect()
      window.removeEventListener('storage', onStorage)
    }
  }, [container])
  return null
}

const MAIN_CONTENT_SLOTS = { widthControls: MainColumnWidthSync } as const

// Instantiated by the DSH renderer underneath the retained reference, including its scoped interaction hook.
export function SessionChat(
  props: PropsRuntime<'roleTeam.chat'> &
    PropsRenderSlots<'roleTeam.headerActions' | 'roleTeam.headerUtilities'> &
    PropsRenderFactories &
    Pick<
      ConversationSessionHeaderSlotProps,
      'actions' | 'selectView' | 'useStore' | 'useConversationViews'
    >,
) {
  const { t } = useUi()
  const { reference, seat, leaderSessionId, readOnly, toolbarActions, chatHint, formalSessionIds } = useContext(PaneContext)!
  const singleColumn = useContext(SingleColumnContext)
  const tabs = props
    .useConversationViews((views) => views)
    .filter((view) => view.id === 'chat' || view.id === 'trajectory')
  const mobile = useIsMobile()
  const useMainAxis = singleColumn && !mobile
  const factoryInput = {
    variant: useMainAxis ? 'main' : 'embedded',
    hero: false,
    phase: 'active',
    onWorkspaceSelected: async () => {},
  } as const
  const catalog = props.useProjection('subagentCatalog')
  const children = formalSessionIds && Array.isArray(catalog) ? catalog.filter(child => !formalSessionIds.includes(child.id)) : []
  const hasViews = tabs.length > 1 || children.length > 0
  const childStatus = useActivity(children.map(child => child.id), '', true)
  const [showChildren, setShowChildren] = useState(false)
  const viewingChildren = showChildren && children.length > 0
  useEffect(() => { if (!children.length) setShowChildren(false) }, [children.length])
  const selected = props.useStore((state) => state.view) ?? 'chat'
  function selectView(view: string) {
    setShowChildren(false)
    props.selectView(view)
    if (view !== 'trajectory' || selected === view) return
    // Focus the last dispatched call in this pane. The native ledger can otherwise open
    // on session setup rows, with the tool and its result outside the visible page.
    const entries = reference.binding.eventSource.getSnapshot().entries
    const latest = entries.findLast(
      ({ event }) => event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start',
    )?.event
    if (latest?.type === 'tool/call') props.actions.openView(view, { kind: 'tool-call', callId: String(latest.data.callId) })
    if (latest?.type === 'tool/ptc-dispatch-start') props.actions.openView(view, { kind: 'tool-call', callId: latest.data.subCallId })
  }
  if (props.sessionId !== reference.sessionId) throw new Error('Mismatched SessionProvider')
  return (
    <div
      className="rt-chat"
      data-read-only={readOnly || undefined}
      data-child={seat?.parentSeatId && leaderSessionId ? true : undefined}
    >
      <div className="rt-transcript">
        {(!mobile || hasViews || toolbarActions) && <div className="rt-session-bar">
          {hasViews && (
            <div className="rt-view-navigation rt-segment" role="tablist">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={!viewingChildren && tab.id === selected}
                  onClick={() => selectView(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
              {children.length > 0 && <button type="button" role="tab" aria-selected={viewingChildren} onClick={() => setShowChildren(true)}>
                {(childStatus === 'seatWorking' || childStatus === 'seatApproval') && <span className="rt-seat-dot" data-status={childStatus} aria-label={t(childStatus)} role="img" />}
                {t('subagents')} ({children.length})
              </button>}
            </div>
          )}
          {!mobile && (
            <div className="rt-header-actions">
              {props.renderSlot('roleTeam.headerActions', {})}
              {props.renderSlot('roleTeam.headerUtilities', {})}
            </div>
          )}
          {toolbarActions}
        </div>}
        {chatHint && selected === 'chat' && <p className="rt-intro">{chatHint}</p>}
        {viewingChildren
          ? <SubagentPanel parent={reference.sessionId}>{children}</SubagentPanel>
          : props.renderFactorySlot(
              'conversation.content',
              factoryInput,
              useMainAxis ? { slots: MAIN_CONTENT_SLOTS } : undefined,
            )}
      </div>
    </div>
  )
}

type PresetProps = Pick<PropsRuntime<'roleTeam.headerActions'>, 'sessionId' | 'useSession' | 'useProjection'> & { children: ReactNode }

// The host chip is read-only. An empty, writable embedded chat can still change
// its preset, so use that same chip as the selector's anchor until the first turn.
export function SessionPreset({ children, sessionId, useSession, useProjection }: PresetProps) {
  const { presets } = useUi()
  const pane = useContext(PaneContext)
  const blank = useSession(s => s.blank && !s.running && !s.awaitingFirstTurn && !s.removed)
  const current = useProjection('agentPreset')
  if (!blank || pane?.readOnly || !presets) return children
  return <EditablePreset {...{ children, sessionId, presets, current }} />
}

function EditablePreset({ children, sessionId, presets, current }: {
  children: ReactNode
  sessionId: SessionId
  presets: NonNullable<ReturnType<typeof useUi>['presets']>
  current?: string | null
}) {
  const { t } = useUi()
  const catalog = useLoad('presets', () => presets.list())
  const [open, setOpen] = useState(false)
  const action = useAction()
  const options = catalog.data ?? []
  const selected =
    options.find((p) => p.id === current) ?? (!current ? options.find((p) => p.isDefault) : undefined)
  const label = selected?.label ?? current
  if (!label) return <>{children}<Notice>{catalog.error}</Notice></>
  return (
    <>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        portal
        align="start"
        selectedId={selected?.id}
        items={options.map((p) => ({ id: p.id, label: p.label, disabled: !!p.broken }))}
        onSelect={(id) => {
          setOpen(false)
          void action.run(async () => {
            await presets.select(sessionId, id)
          })
        }}
        anchor={
          <button
            className="rt-preset-button"
            aria-label={t('agentMode') + ' · ' + label}
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={action.busy || !options.length}
            onClick={() => setOpen(!open)}
          >
            {current ? children : label}
            <IconChevronDownOutlineRegular size={12} />
          </button>
        }
      />
      <Notice>{action.error || catalog.error}</Notice>
    </>
  )
}

type PermissionSlot = PropsRuntime<'conversation.input.left'> &
  PropsRenderSlots<'roleTeam.leadPermission'>

export function ChildPermission(props: PermissionSlot) {
  const pane = useContext(PaneContext)
  if (!pane || pane.reference.sessionId !== props.sessionId) return null
  if (pane.seat?.parentSeatId && pane.leaderSessionId) {
    return (
      <LeaderPermission key={pane.leaderSessionId} {...props} leaderSessionId={pane.leaderSessionId} />
    )
  }
  if (pane.followsLeaderPermission && pane.seat) {
    return <FederatedPermissionHint />
  }
  return null
}

function FederatedPermissionHint() {
  const { t } = useUi()
  return (
    <Tooltip label={t('followLeaderHint')} side="top" delayMs={400} portal>
      <span className="rt-permission-hint">{t('followLeader')}</span>
    </Tooltip>
  )
}

function LeaderPermission({
  leaderSessionId,
  renderSlot,
  SessionProvider,
  useSession,
  useProjection,
}: PermissionSlot & { leaderSessionId: string }) {
  const { t } = useUi()
  const { reference, error, retry } = useRetainedSession(sessionTarget(leaderSessionId))
  const removed = useSession((s) => s.removed)
  const current = useProjection('permissions')?.currentValue
  const modes = {
    'workspace-write': t('workspaceWrite'),
    'danger-full-access': t('fullAccess'),
    'read-only': t('readOnlyMode'),
    auto: t('autoMode'),
  }
  const label = [current && (modes[current as keyof typeof modes] ?? current), t('followLeader')]
    .filter(Boolean)
    .join(' · ')
  if (error)
    return (
      <button title={error} onClick={retry}>
        {t('retry')}
      </button>
    )
  if (!reference) return null
  return (
    <Tooltip label={label} side="top" delayMs={500} portal>
      <span className="rt-permission">
        <SessionProvider session={reference}>
          {renderSlot('roleTeam.leadPermission', { locked: removed ?? true })}
        </SessionProvider>
      </span>
    </Tooltip>
  )
}

const modelSlots = {
  'conversation.input.model.label': 'roleTeam.modelLabel',
  'conversation.input.model.options': 'roleTeam.modelOptions',
  'conversation.input.model.pane': 'roleTeam.modelPane',
} as const

type MemberModelSlot = (typeof modelSlots)[keyof typeof modelSlots]
type NativePickerProps = ModelSelectInjected & PropsLocale<'model'> &
  Pick<PropsRuntime<'conversation.input.model'>, 'locked' | 'useMobile' | 'useDocumentPortal'> & {
  renderSlot: PropsRenderSlots<keyof typeof modelSlots>['renderSlot']
}
export type MemberPickerBinding = {
  Picker: ComponentType<NativePickerProps>
  modelFace: (id: SessionId) => ModelSelectInjected
  loadCatalog: (leader: SessionId) => Promise<unknown>
  save: (seat: Seat, selection: ModelSelection) => ReturnType<ModelSelectInjected['select']>
}
type MemberControls = PropsRuntime<'conversation.input.right'> & PropsLocale<'model'> & MemberPickerBinding
  & PropsRenderSlots<MemberModelSlot>

export function ChildControls(props: MemberControls) {
  const pane = useContext(PaneContext)
  if (!pane?.seat?.parentSeatId || !pane.leaderSessionId || pane.reference.sessionId !== props.sessionId) return null
  return <MemberPicker {...props} seat={pane.seat} leader={pane.leaderSessionId as SessionId} onSelection={pane.onSelection} />
}

function MemberPicker({ Picker, modelFace, save, loadCatalog, seat, leader, onSelection, sessionId, useSession, useMobile, useDocumentPortal, t, renderSlot }:
  MemberControls & { seat: Seat; leader: SessionId; onSelection?: () => void }) {
  const face = useMemo(() => modelFace(sessionId), [modelFace, sessionId])
  const [pending, setPending] = useState<ModelSelection | null>(null)
  const [error, setError] = useState('')
  const removed = useSession(state => state.removed)
  // A sleeping seat can have a durable next model before a live child emits its projection.
  const directory = useMemo(() => {
    let last: ModelDirectoryState | undefined
    let view: ModelDirectoryState
    return {
      ...face.directory,
      subscribe: face.directory.subscribe,
      getSnapshot() {
        const source = face.directory.getSnapshot()
        if (source !== last) {
          last = source
          const current = seat.selection ?? source.current
          view = { ...source, current, pending,
            routable: current && source.status === 'ready'
              ? source.groups.some(group => group.id === current.provider && group.models.some(model => model.id === current.model))
              : source.routable }
        }
        return view
      },
    }
  }, [face.directory, seat.selection, pending])
  return <>
    <span data-member-model="" style={{ display: 'contents' }}><Picker {...face} useMobile={useMobile} useDocumentPortal={useDocumentPortal} available directory={directory} t={t} locked={!!removed || !!pending}
      load={() => { setError(''); void loadCatalog(leader).catch(e => setError(String(e))) }}
      select={async selection => {
        setPending(selection)
        try {
          const result = await save(seat, selection)
          if (result?.ok) onSelection?.()
          return result
        } catch (e) {
          setError(String(e))
        } finally {
          setPending(null)
        }
      }}
      renderSlot={(slot, owner: object, options) =>
        renderSlot<MemberModelSlot>(modelSlots[slot], owner as OwnerOf<MemberModelSlot>, options)} /></span>
    <Notice>{error}</Notice>
  </>
}
