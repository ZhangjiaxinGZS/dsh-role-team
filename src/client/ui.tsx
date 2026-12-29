import {
  Menu,
  Modal as NativeModal,
  IconEllipsisOutlineRegular,
  IconEditOutlineRegular,
  IconCopyOutlineRegular,
  IconTrashOutlineRegular,
  IconArchiveOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
} from 'react'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { RoleTeamRpc, IndexRecord } from '../shared/index.js'
import type { PromoteDebriefDraft } from './coach-roundtrip.js'
import type en from '../../locales/en-US.json'

export type Labels = keyof typeof en.ui
export type Seat = IndexRecord<'team_seats'>
export type Run = IndexRecord<'team_runs'> & {
  engine?: 'native-tree-v1' | 'federated-roots-v1'
  memberCount?: number
  memberSessionIds?: string[]
  hiddenSessionIds?: string[]
  busySessionIds?: string[]
  activeDelegationCount?: number
  pendingApprovalCount?: number
  pendingApprovalSeatIds?: string[]
}
export type Training = IndexRecord<'training_sessions'>
export type Team = { engine?: 'native-tree-v1' | 'federated-roots-v1'; run: Run; seats: Seat[]; formalSessionIds?: string[]; capabilities?: { schedules: boolean } }
export type FederatedTeamDetail = Awaited<ReturnType<RoleTeamRpc['getFederatedTeam']>>
export type SessionTarget = Parameters<ISessions['retain']>[0]
export type PreviewState = 'unavailable' | 'closed' | 'open'
export interface WorkspacePreview {
  activate(target: SessionTarget): void
  openFile?(target: SessionTarget, path: string, line?: number): void
  leave(id: string): void
  setDefault(target: SessionTarget): () => void
  subscribe(listener: () => void): () => void
  state(): PreviewState
  shortcut(): { readonly keys?: readonly string[]; readonly aria?: string } | undefined
  toggle(): void
}
export interface Ui {
  cache?: Map<string, unknown>
  sessions?: import('./workbench/session-cache.js').WorkspaceSessions
  language?: 'zh' | 'en'
  call<K extends keyof RoleTeamRpc>(
    method: K,
    ...args: Parameters<RoleTeamRpc[K]>
  ): ReturnType<RoleTeamRpc[K]>
  prefillTrainingDraft(binding: SessionReference['binding'], draft: PromoteDebriefDraft): void
  sendTrainingMessage(sessionId: string, text: string, signal?: AbortSignal): Promise<void>
  waitTrainingSession(sessionId: string, signal?: AbortSignal): Promise<'running' | 'idle' | 'input-required'>
  retain(target: SessionTarget): SessionReference
  sessionList: ISessions['list']
  SessionProvider: SessionProviderComponent
  sessionStatus?: Pick<import('@deepseek-ai/dsh-client-ui-session-status/client').UiSessionStatus, 'subscribe' | 'getSnapshot'> &
    Partial<Pick<import('@deepseek-ai/dsh-client-ui-session-status/client').UiSessionStatus, 'mark' | 'readingReady'>>
  pluginUpdate?: ReturnType<typeof import('./plugin-update.js').createPluginUpdate>
  preview?: WorkspacePreview
  chat(): ReactNode
  presets?: {
    list(): Promise<{ id: string; label: string; isDefault: boolean; broken?: string }[]>
    select(sessionId: SessionReference['sessionId'], preset: string): Promise<string>
  }
  permissions?: {
    list(): Promise<{ options: { value: string; name: string }[]; defaultPreset: string } | null>
  }
  pick?: () => Promise<string | null | undefined>
  settings?: {
    read(): Promise<{ revision: number; writable: boolean }>
    write(path: string, revision: number): Promise<void>
  }
  t: (key: Labels) => string
}
export const Client = createContext<Ui | null>(null)
export function useUi() {
  const ctx = useContext(Client)
  if (!ctx) throw new Error('Missing role team client')
  return ctx
}
export const topologyConflictCode = 'TOPOLOGY_REVISION_CONFLICT'
export function isTopologyConflict(error: unknown) {
  // unwrap preserves the remote code on cause even when the message is localized.
  const cause = error instanceof Error ? error.cause : undefined
  return (error instanceof Error && error.message === topologyConflictCode) ||
    [error, cause].some(e => e && typeof e === 'object' && 'code' in e && e.code === topologyConflictCode)
}

export function teamError(t: Ui['t'], code?: string, details?: unknown): string | undefined {
  if (code === topologyConflictCode) return t('orgTreeRevisionConflict')
  if (code === 'BRIEF_TARGET_MUST_HAVE_REPORTS') return t('orgTreeLeafBriefReject')
  if (code === 'ADDRESS_UNAVAILABLE') return t('teamAddressUnavailable')
  if (code === 'TURN_OR_GENERATION_CHANGED') return t('errorTurnChanged')
  if (code === 'RUN_ARCHIVED') return t('errorTeamArchived')
  if (code === 'TEAM_BUSY_REORG_BLOCKED') {
    const names = details && typeof details === 'object' && 'blockingSeatNames' in details && details.blockingSeatNames
    const list = Array.isArray(names) ? names.filter(n => typeof n === 'string' && n.trim()) : []
    return list.length ? t('orgTreeBusyBanner').replace('{names}', () => list.join(t('liveTreeNameSeparator'))) : t('liveTreeBusyNotice')
  }
  if (code === 'BRIEF_CONFLICT' || code === 'BRIEF_TARGET_OCCUPIED') {
    const parts = [t(code === 'BRIEF_CONFLICT' ? 'briefConflict' : 'briefTargetOccupied')]
    for (const key of ['source', 'target'] as const) {
      const item = details && typeof details === 'object' && Reflect.get(details, key)
      if (typeof item?.preview === 'string' && item.preview.trim())
        parts.push(t(key === 'source' ? 'briefSourcePreview' : 'briefTargetPreview') + ' · ' + item.preview)
    }
    return parts.join(' — ')
  }
}

export function friendlyError(t: Ui['t'], error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined
  for (const source of [error, cause]) {
    if (source && typeof source === 'object' && 'code' in source && typeof source.code === 'string') {
      const details = 'details' in source ? source.details : undefined
      const mapped = teamError(t, source.code, details)
      if (mapped) return mapped
      if (source.code === 'gateway/input-invalid') return `${t('errorInvalidInput')} (${source.code})`
    }
  }
  const raw = (error instanceof Error ? error.message : String(error ?? ''))
    .replace(/^(?:Error|TypeError|RangeError):\s*/u, '')
    .split(/\r?\n/u)[0]
    .trim()
  if (!raw) return t('errorConnectionLost')
  const direct = teamError(t, raw)
  if (direct) return `${direct} (${raw})`
  if (/^sessions\.retain:\s*unknown session\b/i.test(raw)) {
    const detail = raw.replace(/^sessions\.retain:\s*/i, '')
    return `${t('errorSessionNotFound')} (${detail})`
  }
  if (/^Team is archived\b/i.test(raw)) return t('errorTeamArchived')
  if (/Failed to fetch|ECONNREFUSED|ECONNRESET|ENOTFOUND|NetworkError|ERR_NETWORK|WebSocket/i.test(raw)) {
    const detail = raw.length > 60 ? raw.slice(0, 59).trimEnd() + '…' : raw
    return `${t('errorConnectionLost')} (${detail})`
  }
  if (/AbortError|timed?\s*out|ETIMEDOUT/i.test(raw)) return t('errorRequestTimeout')
  if (/gateway\/input-invalid|Invalid input/i.test(raw)) return t('errorInvalidInput')
  return raw.length > 180 ? raw.slice(0, 179).trimEnd() + '…' : raw
}

export function unwrap<T>(r: RemoteResult<T>, t?: Ui['t']): T {
  if (!r.ok) throw new Error((t && teamError(t, r.error.code, r.error.details)) ?? r.error.message, { cause: r.error })
  return r.value
}
export function useAction() {
  const ui = useContext(Client)
  const lock = useRef(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const run = async (work: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(ui ? friendlyError(ui.t, e) : e instanceof Error ? e.message : String(e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, error, run, clear: () => setError('') }
}
/** Keep only results for the visible identity. Overlapping refreshes cannot publish stale data. */
export function useLoad<T>(key: string, read: () => Promise<T>, interval = 0, revision?: string, cacheKey?: string) {
  const ui = useContext(Client)
  const sharedCache = ui?.cache
  const cache = cacheKey && key ? sharedCache : undefined
  type LoadState = { key: string; data?: T; error?: string }
  const cached = (): LoadState | undefined => cacheKey && cache?.has(cacheKey)
    ? { key, data: cache.get(cacheKey) as T } : undefined
  const reader = useRef(read)
  reader.current = read
  const sequence = useRef(0),
    [version, setVersion] = useState(0)
  const [state, setState] = useState<LoadState>(() => cached() ?? { key: '' })
  useEffect(() => {
    let alive = true,
      pending = false
    const refresh = async () => {
      if (pending) return
      const seq = ++sequence.current
      pending = true
      try {
        const data = await reader.current()
        if (alive && seq === sequence.current) {
          if (cacheKey) cache?.set(cacheKey, data)
          setState({ key, data })
        }
      } catch (e) {
        if (alive && seq === sequence.current)
          setState((last) => ({
            key,
            data: last.key === key ? last.data : cached()?.data,
            error: ui ? friendlyError(ui.t, e) : String(e instanceof Error ? e.message : e),
          }))
      } finally {
        pending = false
      }
    }
    void refresh()
    const timer = interval
      ? window.setInterval(() => {
          if (!document.hidden) void refresh()
        }, interval)
      : undefined
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [key, interval, version, revision, cache, cacheKey])
  return {
    ...(state.key === key ? state : cached() ?? {}),
    refresh: useCallback(() => setVersion((v) => v + 1), []),
  }
}
export function Notice({ children }: { children?: ReactNode }) {
  return children ? (
    <div className="rt-error" role="alert">
      {children}
    </div>
  ) : null
}
export function CopyButton({ text, label }: { text: string; label: string }) {
  const { t } = useUi()
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<number>()
  useEffect(() => () => window.clearTimeout(resetTimer.current), [])
  const copy = (button: HTMLButtonElement) => {
    void navigator.clipboard?.writeText(text).then(() => {
      if (!button.isConnected) return
      window.clearTimeout(resetTimer.current)
      setCopied(true)
      resetTimer.current = window.setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }
  return <button type="button" disabled={!navigator.clipboard?.writeText} onClick={e => copy(e.currentTarget)}>
    {copied ? t('copiedPath') : label}
  </button>
}
export function Modal({
  title,
  children,
  close,
  locked = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  locked?: boolean
}) {
  const { t } = useUi()
  return (
    <NativeModal
      open
      title={title}
      closeLabel={t('close')}
      onClose={() => {
        if (!locked) close()
      }}
      className="rt-modal"
      contentClassName="rt-modal-content"
    >
      {children}
    </NativeModal>
  )
}
function StopIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <rect x="5.5" y="5.5" width="5" height="5" rx="0.9" fill="currentColor" />
    </svg>
  )
}
function RestoreIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M3.5 7.8A4.8 4.8 0 1 1 5 11.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M2.6 5.2v2.9h2.9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
function ForkIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="4.5" cy="3.5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.5" cy="3.5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="8" cy="12.5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
      <path d="M4.5 5v1.4c0 1.2 1.2 2 3.5 2.4M11.5 5v1.4c0 1.2-1.2 2-3.5 2.4V11" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
function ModelRoutingIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <line x1="2.5" y1="4.25" x2="13.5" y2="4.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <line x1="2.5" y1="8" x2="13.5" y2="8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <line x1="2.5" y1="11.75" x2="13.5" y2="11.75" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="5.5" cy="4.25" r="1.5" fill="var(--dsw-alias-bg-layer-1, #fff)" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="10.5" cy="8" r="1.5" fill="var(--dsw-alias-bg-layer-1, #fff)" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="6.5" cy="11.75" r="1.5" fill="var(--dsw-alias-bg-layer-1, #fff)" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  )
}
export function StopTeamModal({
  runId,
  teamName,
  close,
  onStopped,
}: {
  runId: string
  teamName?: string
  close: () => void
  onStopped?: (result: { interruptedSeatIds: string[]; interruptedCount: number }) => void
}) {
  const { call, t } = useUi()
  const action = useAction()
  const hint = teamName
    ? t('stopTeamConfirmHint').replace('{name}', () => teamName)
    : t('stopTeamConfirmHintFallback')
  return (
    <Modal title={t('stopTeamConfirmTitle')} close={close} locked={action.busy}>
      <p>{hint}</p>
      <Notice>{action.error}</Notice>
      <footer>
        <button type="button" data-modal-autofocus disabled={action.busy} onClick={close}>
          {t('cancel')}
        </button>
        <button
          type="button"
          className="rt-destructive"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              const result = await call('interruptTeam', { runId })
              close()
              onStopped?.(result)
            })
          }
        >
          {t('stopTeam')}
        </button>
      </footer>
    </Modal>
  )
}
type MenuAction = 'deleteRole' | 'renameTeam' | 'assignModels' | 'copyTeamLineup' | 'forkTeam' | 'stopTeam' | 'unarchiveTeam' | 'deleteTeam' | 'archiveTeam' | 'edit' | 'deleteMemory'
const actionIcons = {
  renameTeam: IconEditOutlineRegular,
  assignModels: ModelRoutingIcon,
  copyTeamLineup: IconCopyOutlineRegular,
  forkTeam: ForkIcon,
  stopTeam: StopIcon,
  unarchiveTeam: RestoreIcon,
  deleteRole: IconTrashOutlineRegular,
  deleteTeam: IconTrashOutlineRegular,
  archiveTeam: IconArchiveOutlineRegular,
  edit: IconEditOutlineRegular,
  deleteMemory: IconTrashOutlineRegular,
}
export function MoreMenu({
  name,
  actions,
  children,
}: {
  name: string
  actions: Partial<Record<MenuAction, () => void>>
  children?: ReactNode
}) {
  const { t } = useUi()
  const [open, setOpen] = useState<boolean | { x: number; y: number }>(false)
  const label = t('moreActions') + ' · ' + name
  const menu = (
    <Menu
      open={!!open}
      anchorPoint={typeof open === 'object' ? open : undefined}
      contextual={typeof open === 'object'}
      align="end"
      portal
      autoFocus
      anchor={
        <button
          type="button"
          className="rt-icon"
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={!!open}
          onClick={() => setOpen(!open)}
        >
          <IconEllipsisOutlineRegular size={16} />
        </button>
      }
      items={(Object.keys(actions) as MenuAction[]).map((id) => {
        const Icon = actionIcons[id]
        return {
          id,
          label: t(id),
          icon: <Icon size={16} />,
          danger: id === 'stopTeam' || id === 'deleteRole' || id === 'deleteTeam' || id === 'deleteMemory',
        }
      })}
      onClose={() => setOpen(false)}
      onSelect={(id) => {
        setOpen(false)
        actions[id as MenuAction]?.()
      }}
    />
  )
  if (!children) return menu
  return <div className="rt-list-row" onContextMenu={e => {
    e.preventDefault()
    setOpen({ x: e.clientX, y: e.clientY })
  }}>{children}{menu}</div>
}
function DirectoryPickerModal({ initial, select, close }: {
  initial: string
  select: (path: string) => void
  close: () => void
}) {
  const { t, call } = useUi()
  const [path, setPath] = useState(initial)
  const { data, error } = useLoad(path, () => call('browseDirectories', { path }))
  return <Modal title={t('browseDirTitle')} close={close}>
    <div className="rt-directory-picker">
      <Notice>{error}</Notice>
      {!data && !error && <p role="status">{t('loading')}</p>}
      {data && <>
        {data.workspaces.length > 0 && <fieldset className="rt-directory-workspaces">
          <legend>{t('browseDirWorkspaces')}</legend>
          {data.workspaces.map(ws => <button key={ws} type="button" onClick={() => setPath(ws)}>{ws}</button>)}
        </fieldset>}
        <div className="rt-directory-current">
          <button type="button" disabled={!data.parent} onClick={() => data.parent && setPath(data.parent)}>{t('browseDirUp')}</button>
          <span>{data.current}</span>
        </div>
        <div className="rt-directory-list">
          {data.directories.map(dir => <button type="button" key={dir.path} onClick={() => setPath(dir.path)}>{dir.name}</button>)}
          {!data.directories.length && <small>{t('browseDirEmpty')}</small>}
        </div>
        <button type="button" onClick={() => select(data.current)}>{t('browseDirSelectHere')}</button>
      </>}
    </div>
  </Modal>
}
export function PathInput({ value, onChange }: { value: string; onChange: (path: string) => void }) {
  const { t, pick } = useUi()
  const a = useAction()
  const [browsing, setBrowsing] = useState(false)
  return (
    <>
      <label>
        {t('directory')}
        <span className="rt-inline">
          <input
            required
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="/workspace/project"
          />
          <button type="button" disabled={a.busy} onClick={() => {
            void a.run(async () => {
              const path = await pick?.()
              if (path === undefined) setBrowsing(true)
              else if (path) onChange(path)
            })
          }}>{t('browse')}</button>
        </span>
      </label>
      {browsing && <DirectoryPickerModal initial={value} close={() => setBrowsing(false)} select={path => {
        onChange(path)
        setBrowsing(false)
      }} />}
      <Notice>{a.error}</Notice>
    </>
  )
}
