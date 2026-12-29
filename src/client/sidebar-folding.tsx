import { useCallback, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionListState,
  SessionSearchFrame,
  SessionSearchItem,
  SessionSearchStreamRequest,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {
  LocaleNamespaceMap,
  SlotComponent,
  StoredEntry,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceBrowserProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openWorkspaceTeam } from './navigation.js'
import { friendlyError, type Run, type Ui } from './ui.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'roleTeam.ws.directoryFlow': SlotMap['sidebar.workspaces.directoryFlow']
    'roleTeam.ws.headerAction': SlotMap['sidebar.workspaces.header.action']
    'roleTeam.ws.rowAction': SlotMap['sidebar.workspaces.session.row.action']
    'roleTeam.ws.rowLeading': SlotMap['sidebar.session.row.leading']
    'roleTeam.ws.rowTrailing': SlotMap['sidebar.session.row.trailing']
    'roleTeam.ws.rowHover': SlotMap['sidebar.session.row.hover']
  }
}

const MIRROR_OUTLETS = {
  'sidebar.workspaces.directoryFlow': 'roleTeam.ws.directoryFlow',
  'sidebar.workspaces.header.action': 'roleTeam.ws.headerAction',
  'sidebar.workspaces.session.row.action': 'roleTeam.ws.rowAction',
  'sidebar.session.row.leading': 'roleTeam.ws.rowLeading',
  'sidebar.session.row.trailing': 'roleTeam.ws.rowTrailing',
  'sidebar.session.row.hover': 'roleTeam.ws.rowHover',
} as const

type NativeChildSlot = keyof typeof MIRROR_OUTLETS
type MirroredChildSlot = (typeof MIRROR_OUTLETS)[NativeChildSlot]

const SINGLE_CHILD_SLOTS = new Set<NativeChildSlot>(['sidebar.workspaces.directoryFlow'])

export interface TeamFoldingSnapshot {
  readonly hiddenToLeader: ReadonlyMap<SessionId, SessionId>
  readonly leaderToActiveMembers: ReadonlyMap<SessionId, readonly SessionId[]>
  readonly leaderToFederatedRun: ReadonlyMap<SessionId, { readonly runId: string; readonly title: string }>
  readonly leaderHasActiveDelegations: ReadonlySet<SessionId>
  readonly leaderHasPendingApproval: ReadonlySet<SessionId>
  readonly leaderHasBusySubwork: ReadonlySet<SessionId>
  readonly knownSessions: ReadonlySet<SessionId>
}

export const EMPTY_FOLDING_SNAPSHOT: TeamFoldingSnapshot = {
  hiddenToLeader: new Map(),
  leaderToActiveMembers: new Map(),
  leaderToFederatedRun: new Map(),
  leaderHasActiveDelegations: new Set(),
  leaderHasPendingApproval: new Set(),
  leaderHasBusySubwork: new Set(),
  knownSessions: new Set(),
}

export function buildTeamFoldingSnapshot(runs: readonly Run[]): TeamFoldingSnapshot {
  if (!runs.length) return EMPTY_FOLDING_SNAPSHOT
  const hiddenToLeader = new Map<SessionId, SessionId>()
  const leaderToActiveMembers = new Map<SessionId, readonly SessionId[]>()
  const leaderToFederatedRun = new Map<SessionId, { readonly runId: string; readonly title: string }>()
  const leaderHasActiveDelegations = new Set<SessionId>()
  const leaderHasPendingApproval = new Set<SessionId>()
  const leaderHasBusySubwork = new Set<SessionId>()
  const knownSessions = new Set<SessionId>()
  const leaders = new Set<SessionId>()

  for (const run of runs) {
    const leaderId = run.rootSessionId as SessionId
    leaders.add(leaderId)
    knownSessions.add(leaderId)
    if (run.engine === 'federated-roots-v1') {
      leaderToFederatedRun.set(leaderId, { runId: run.runId, title: run.title })
    }
    if (run.status === 'active') {
      if ((run.activeDelegationCount ?? 0) > 0) leaderHasActiveDelegations.add(leaderId)
      if ((run.pendingApprovalCount ?? 0) > 0) leaderHasPendingApproval.add(leaderId)
      if ((run as { busySessionIds?: readonly string[] }).busySessionIds?.length) {
        leaderHasBusySubwork.add(leaderId)
      }
      if (run.memberSessionIds?.length) {
        const activeMembers = run.memberSessionIds.filter((id) => id !== leaderId) as SessionId[]
        if (activeMembers.length) leaderToActiveMembers.set(leaderId, activeMembers)
      }
    }
    const hidden = new Set<string>([...(run.hiddenSessionIds ?? []), ...(run.memberSessionIds ?? [])])
    hidden.delete(leaderId)
    for (const sid of hidden) {
      const id = sid as SessionId
      hiddenToLeader.set(id, leaderId)
      knownSessions.add(id)
    }
  }
  // Never hide a session that is currently an active/archived team's own leader row.
  for (const leaderId of leaders) hiddenToLeader.delete(leaderId)

  if (
    !hiddenToLeader.size &&
    !leaderToActiveMembers.size &&
    !leaderToFederatedRun.size &&
    !leaderHasActiveDelegations.size &&
    !leaderHasPendingApproval.size &&
    !leaderHasBusySubwork.size
  ) {
    return EMPTY_FOLDING_SNAPSHOT
  }
  return {
    hiddenToLeader,
    leaderToActiveMembers,
    leaderToFederatedRun,
    leaderHasActiveDelegations,
    leaderHasPendingApproval,
    leaderHasBusySubwork,
    knownSessions,
  }
}

const listCache = new WeakMap<SessionListState, WeakMap<TeamFoldingSnapshot, SessionListState>>()

/**
 * Project a sidebar-only view of SessionListState where non-leader team member sessions
 * and historical seat generations fold into their team's single leader row.
 */
export function projectSessionList(
  list: SessionListState,
  index: TeamFoldingSnapshot,
): SessionListState {
  if (!index.hiddenToLeader.size && !index.leaderToActiveMembers.size && !index.leaderHasBusySubwork.size) return list
  let byIndex = listCache.get(list)
  const cached = byIndex?.get(index)
  if (cached) return cached

  let idsChanged = false
  const nextIds: SessionId[] = []
  for (const id of list.ids) {
    if (index.hiddenToLeader.has(id)) {
      idsChanged = true
      continue
    }
    nextIds.push(id)
  }

  let byId: Record<SessionId, SessionSummary> | undefined
  const ensureById = () => {
    if (!byId) byId = { ...list.byId }
    return byId
  }

  for (const [hiddenId, leaderId] of index.hiddenToLeader) {
    const summary = list.byId[hiddenId]
    if (!summary) continue
    if (summary.origin !== 'side' || summary.parentId !== leaderId) {
      ensureById()[hiddenId] = { ...summary, origin: 'side', parentId: leaderId }
    }
  }

  const listLeaders = new Set<SessionId>([
    ...index.leaderToActiveMembers.keys(),
    ...index.leaderHasBusySubwork,
  ])
  for (const leaderId of listLeaders) {
    const activeMembers = index.leaderToActiveMembers.get(leaderId) ?? []
    const leader = (byId ?? list.byId)[leaderId]
    if (!leader) continue
    let maxUpdatedAt = leader.updatedAt
    let anyRunning = leader.running || index.leaderHasBusySubwork.has(leaderId)
    let keepVisible = false
    for (const memberId of activeMembers) {
      const member = list.byId[memberId]
      if (!member) continue
      if (member.updatedAt > maxUpdatedAt) maxUpdatedAt = member.updatedAt
      if (member.running) anyRunning = true
      if (!member.blank) keepVisible = true
    }
    const nextBlank = leader.blank && keepVisible ? false : leader.blank
    if (maxUpdatedAt !== leader.updatedAt || anyRunning !== leader.running || nextBlank !== leader.blank) {
      ensureById()[leaderId] = { ...leader, updatedAt: maxUpdatedAt, running: anyRunning, blank: nextBlank }
    }
  }

  const result = !idsChanged && !byId
    ? list
    : { ...list, ids: idsChanged ? nextIds : list.ids, byId: byId ?? list.byId }
  if (!byIndex) {
    byIndex = new WeakMap()
    listCache.set(list, byIndex)
  }
  byIndex.set(index, result)
  return result
}

function interactionRank(kind: string | undefined): number {
  if (kind === 'approval') return 3
  if (kind === 'plan-review') return 2
  if (kind === 'question') return 1
  return 0
}

const statusCache = new WeakMap<SessionStatusSnapshot, WeakMap<TeamFoldingSnapshot, SessionStatusSnapshot>>()

/**
 * Roll up running and pending-interaction status from active team members onto the
 * team's single leader row in the sidebar. Completion unread/failed badges stay
 * leader-only (matching `activity.ts`) so hidden member sessions never leave
 * permanent phantom unread/failed dots.
 */
export function projectSessionStatuses(
  statuses: SessionStatusSnapshot,
  index: TeamFoldingSnapshot,
): SessionStatusSnapshot {
  if (
    !index.leaderToActiveMembers.size &&
    !index.leaderHasActiveDelegations.size &&
    !index.leaderHasPendingApproval.size &&
    !index.leaderHasBusySubwork.size
  ) {
    return statuses
  }
  let byIndex = statusCache.get(statuses)
  const cached = byIndex?.get(index)
  if (cached) return cached

  const leaders = new Set<SessionId>([
    ...index.leaderToActiveMembers.keys(),
    ...index.leaderHasActiveDelegations,
    ...index.leaderHasPendingApproval,
    ...index.leaderHasBusySubwork,
  ])
  let next: Map<SessionId, SessionStatus> | undefined
  for (const leaderId of leaders) {
    const members = index.leaderToActiveMembers.get(leaderId) ?? []
    const base = statuses.get(leaderId)
    let running = base?.running
    let pendingInteraction = base?.pendingInteraction
    let pendingRank = interactionRank(pendingInteraction?.kind)
    const hasDelegations = index.leaderHasActiveDelegations.has(leaderId)
    const hasPendingApproval = index.leaderHasPendingApproval.has(leaderId)
    const hasBusySubwork = index.leaderHasBusySubwork.has(leaderId)

    for (const memberId of members) {
      const m = statuses.get(memberId)
      if (!m) continue
      if (m.running) running = true
      const rank = interactionRank(m.pendingInteraction?.kind)
      if (rank > pendingRank) {
        pendingRank = rank
        pendingInteraction = m.pendingInteraction
      }
    }

    if (hasDelegations || hasBusySubwork) running = true
    if (hasPendingApproval && pendingRank < interactionRank('approval')) {
      pendingRank = interactionRank('approval')
      pendingInteraction = {
        sessionId: leaderId,
        key: 'team-approval',
        kind: 'approval',
      } as SessionStatus['pendingInteraction']
    }

    // Suppress intermediate false-completion unread dots while any member is
    // running, awaiting approval, or has open async delegations / subwork in flight.
    const teamStillInFlight = running === true || pendingInteraction !== undefined || hasDelegations || hasPendingApproval || hasBusySubwork
    const completionUnread = teamStillInFlight ? false : (base?.completionUnread ?? false)
    const completionFailed = base?.completionFailed ?? false

    const changed = !base
      ? (running === true || pendingInteraction !== undefined)
      : (base.running !== running ||
          base.pendingInteraction !== pendingInteraction ||
          (base.completionUnread ?? false) !== completionUnread)
    if (changed) {
      if (!next) next = new Map(statuses)
      next.set(leaderId, { running, pendingInteraction, completionUnread, completionFailed })
    }
  }

  const result: SessionStatusSnapshot = next ?? statuses
  if (!byIndex) {
    byIndex = new WeakMap()
    statusCache.set(statuses, byIndex)
  }
  byIndex.set(index, result)
  return result
}

export function projectSearchResults(
  items: readonly SessionSearchItem[],
  index: TeamFoldingSnapshot,
  seen: Set<SessionId> = new Set<SessionId>(),
): SessionSearchItem[] {
  if (!items.length) return []
  if (!index.hiddenToLeader.size) {
    const out: SessionSearchItem[] = []
    for (const item of items) {
      if (seen.has(item.sessionId)) continue
      seen.add(item.sessionId)
      out.push(item)
    }
    return out
  }
  const out: SessionSearchItem[] = []
  for (const item of items) {
    const mapped = index.hiddenToLeader.get(item.sessionId) ?? item.sessionId
    if (seen.has(mapped)) continue
    seen.add(mapped)
    out.push(mapped === item.sessionId ? item : { ...item, sessionId: mapped })
  }
  return out
}

function sameSnapshot(a: TeamFoldingSnapshot, b: TeamFoldingSnapshot): boolean {
  if (a === b) return true
  if (
    a.hiddenToLeader.size !== b.hiddenToLeader.size
    || a.leaderToActiveMembers.size !== b.leaderToActiveMembers.size
    || a.leaderToFederatedRun.size !== b.leaderToFederatedRun.size
    || a.leaderHasActiveDelegations.size !== b.leaderHasActiveDelegations.size
    || a.leaderHasPendingApproval.size !== b.leaderHasPendingApproval.size
    || a.leaderHasBusySubwork.size !== b.leaderHasBusySubwork.size
  ) return false
  for (const [k, v] of a.leaderToFederatedRun) {
    const bv = b.leaderToFederatedRun.get(k)
    if (!bv || bv.runId !== v.runId || bv.title !== v.title) return false
  }
  for (const [k, v] of a.hiddenToLeader) {
    if (b.hiddenToLeader.get(k) !== v) return false
  }
  for (const [k, v] of a.leaderToActiveMembers) {
    const bv = b.leaderToActiveMembers.get(k)
    if (!bv || bv.length !== v.length || v.some((id, i) => bv[i] !== id)) return false
  }
  for (const k of a.leaderHasActiveDelegations) {
    if (!b.leaderHasActiveDelegations.has(k)) return false
  }
  for (const k of a.leaderHasPendingApproval) {
    if (!b.leaderHasPendingApproval.has(k)) return false
  }
  for (const k of a.leaderHasBusySubwork) {
    if (!b.leaderHasBusySubwork.has(k)) return false
  }
  return true
}

function mirrorRootSlot(ctx: Context, source: NativeChildSlot, outlet: MirroredChildSlot) {
  return ctx.slots.inject(outlet, () => {
    const mounted = new Map<StoredEntry, () => void>()
    const single = SINGLE_CHILD_SLOTS.has(source)
    const sync = () => {
      const entries = ctx.slots.entriesOfSlot(source)
      for (const [entry, dispose] of mounted) {
        if (entries.includes(entry)) continue
        dispose()
        mounted.delete(entry)
      }
      for (const entry of entries) {
        if (mounted.has(entry)) continue
        const metadata = {
          ...entry.options,
          ...(entry.locale && { locale: entry.locale as keyof LocaleNamespaceMap }),
          ...(entry.store && { store: entry.store }),
          ...(entry.inject && { inject: entry.inject as () => Record<string, unknown> }),
        }
        const component = entry.component as SlotComponent<object>
        if (single) {
          mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet } as never, component as never))
        } else if (entry.options.id) {
          mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet, id: entry.options.id } as never, component as never))
        }
      }
    }
    sync()
    const unsubscribe = ctx.slots.subscribe(source, sync)
    return () => {
      unsubscribe()
      for (const dispose of mounted.values()) dispose()
    }
  })
}

export const TEAM_MUTATION_METHODS = new Set([
  'createFederatedTeam',
  'createTeam',
  'forkTeam',
  'commitTeamReorg',
  'undoTeamReorg',
  'resetSeat',
  'resetFederatedSeat',
  'addMember',
  'removeMember',
  'archiveTeam',
  'unarchiveTeam',
  'renameTeam',
  'deleteTeam',
])

type ContextMenusLike = {
  register(contribution: {
    id: string
    target: 'session'
    order: number
    observe?: (target: { readonly sessionId: SessionId }) => readonly unknown[]
    resolve: (target: { readonly sessionId: SessionId }) => readonly {
      id: string
      label: string
      icon?: { key: string }
      run: () => void | Promise<void>
    }[]
  }): () => void
  notify(text: string, success?: boolean): void
}

/**
 * Shadow `sidebar.workspaces` at priority -1 to fold non-leader team member sessions
 * and historical seat generations into each team's single leader row under its workspace,
 * while preserving all native workspace controls, child slots, and store state.
 */
export function registerSidebarTeamFolding(ctx: Context, call: Ui['call'], t?: Ui['t']): () => void {
  if (typeof ctx.slots.entries !== 'function' || typeof ctx.slots.subscribe !== 'function') {
    return () => {}
  }

  let snapshot: TeamFoldingSnapshot = EMPTY_FOLDING_SNAPSHOT
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const getSnapshot = () => snapshot

  let disposed = false
  let inflight: Promise<void> | undefined
  let queued = false
  let lastTriggeredKey = ''
  let lastRefreshAt = 0

  const refresh = () => {
    if (disposed) return
    if (inflight) {
      queued = true
      return
    }
    lastRefreshAt = Date.now()
    inflight = call('listTeams', { includeMemberCounts: true })
      .then((runs) => {
        if (disposed) return
        const next = buildTeamFoldingSnapshot(runs)
        if (!sameSnapshot(snapshot, next)) {
          snapshot = next
          for (const notify of listeners) notify()
        }
      })
      .catch(() => {})
      .finally(() => {
        inflight = undefined
        if (queued && !disposed) {
          queued = false
          refresh()
        }
      })
  }

  ctx.effect(() => {
    refresh()
    const listStore = ctx.sessions?.list
    const rootIdsOf = (list: SessionListState | undefined) =>
      (list?.ids ?? []).filter((id) => id.startsWith('rt-root-'))
    let prevRootSet = new Set<SessionId>(rootIdsOf(listStore?.getSnapshot()))
    const stopList = listStore?.subscribe?.(() => {
      const curRootIds = rootIdsOf(listStore.getSnapshot())
      const curRootSet = new Set<SessionId>(curRootIds)
      const unseen = curRootIds.filter((id) => !snapshot.knownSessions.has(id))
      const removed = [...prevRootSet].filter((id) => !curRootSet.has(id))
      prevRootSet = curRootSet
      if (!unseen.length && !removed.length) {
        lastTriggeredKey = ''
        return
      }
      const key = unseen.join(',') + '|' + removed.join(',')
      if (key === lastTriggeredKey) return
      lastTriggeredKey = key
      refresh()
    })
    const onForeground = () => {
      if (disposed || (typeof document !== 'undefined' && document.hidden)) return
      if (Date.now() - lastRefreshAt < 2000) return
      refresh()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onForeground)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onForeground)
    }
    return () => {
      disposed = true
      stopList?.()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onForeground)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onForeground)
      }
    }
  })

  const slot = 'sidebar.workspaces'
  ctx.slots.inject(slot, () => {
    let activeBase: StoredEntry | undefined
    let removeWrapper: (() => void) | undefined
    let removeMirrors: (() => void)[] = []

    const teardown = () => {
      for (const stop of removeMirrors) stop()
      removeMirrors = []
      removeWrapper?.()
      removeWrapper = undefined
      activeBase = undefined
    }

    function FoldedWorkspaceBrowser(props: WorkspaceBrowserProps) {
      const Native = activeBase?.component as ComponentType<WorkspaceBrowserProps> | undefined
      const rawUseSessions = props.useSessions
      const rawUseSessionStatus = props.useSessionStatus
      const rawSearchSessions = props.searchSessions
      const rawRenderSlot = props.renderSlot

      const useSessions = useCallback(
        <R,>(selector: (state: SessionListState) => R): R => {
          const index = useSyncExternalStore(subscribe, getSnapshot)
          return rawUseSessions((state) => selector(projectSessionList(state, index)))
        },
        [rawUseSessions],
      ) as WorkspaceBrowserProps['useSessions']

      const useSessionStatus = useCallback(
        <R,>(selector: (state: SessionStatusSnapshot) => R): R => {
          const index = useSyncExternalStore(subscribe, getSnapshot)
          return rawUseSessionStatus((state) => selector(projectSessionStatuses(state, index)))
        },
        [rawUseSessionStatus],
      ) as WorkspaceBrowserProps['useSessionStatus']

      const searchSessions = useCallback(
        (request: SessionSearchStreamRequest, signal: AbortSignal): AsyncIterable<SessionSearchFrame> => {
          const stream = rawSearchSessions(request, signal) as
            | AsyncIterable<SessionSearchFrame>
            | Promise<{ items: readonly SessionSearchItem[] }>
          // Graceful compatibility with DSH 0.3.x Promise-returning searchSessions.
          if (stream && typeof (stream as Promise<unknown>).then === 'function' && !(Symbol.asyncIterator in stream)) {
            return (stream as Promise<{ items: readonly SessionSearchItem[] }>).then((result) => ({
              ...result,
              items: projectSearchResults(result.items, snapshot),
            })) as unknown as AsyncIterable<SessionSearchFrame>
          }
          return (async function* () {
            const seen = new Set<SessionId>()
            for await (const frame of stream as AsyncIterable<SessionSearchFrame>) {
              if (frame.type === 'matches') {
                const items = projectSearchResults(frame.items, snapshot, seen)
                if (items.length) yield { ...frame, items }
              } else {
                yield frame
              }
            }
          })()
        },
        [rawSearchSessions],
      )

      const renderSlot = useCallback(
        (key: string, owner: unknown, opts?: unknown) => {
          const outlet = MIRROR_OUTLETS[key as NativeChildSlot] ?? key
          return rawRenderSlot(outlet as never, owner as never, opts as never)
        },
        [rawRenderSlot],
      ) as WorkspaceBrowserProps['renderSlot']

      if (!Native) return null
      return (
        <Native
          {...props}
          useSessions={useSessions}
          useSessionStatus={useSessionStatus}
          searchSessions={searchSessions}
          renderSlot={renderSlot}
        />
      )
    }

    const sync = () => {
      const base = ctx.slots.entries(slot).find(
        (e) => e.component !== FoldedWorkspaceBrowser && e.locale === 'workspace' && e.store && e.inject,
      )
      if (base === activeBase) return
      teardown()
      if (!base) return
      activeBase = base
      removeWrapper = ctx.slots.register(
        {
          name: slot,
          priority: -1,
          store: base.store,
          inject: base.inject,
          locale: base.locale as keyof LocaleNamespaceMap,
          children: {
            'roleTeam.ws.directoryFlow': { kind: 'single', scope: 'root' },
            'roleTeam.ws.headerAction': { kind: 'list', scope: 'root' },
            'roleTeam.ws.rowAction': { kind: 'list', scope: 'root' },
            'roleTeam.ws.rowLeading': { kind: 'list', scope: 'root', inline: true },
            'roleTeam.ws.rowTrailing': { kind: 'list', scope: 'root', inline: true },
            'roleTeam.ws.rowHover': { kind: 'list', scope: 'root' },
          },
        } as never,
        FoldedWorkspaceBrowser as never,
      )
      removeMirrors = (Object.entries(MIRROR_OUTLETS) as [NativeChildSlot, MirroredChildSlot][]).map(
        ([source, outlet]) => mirrorRootSlot(ctx, source, outlet),
      )
    }

    sync()
    const unsubscribe = ctx.slots.subscribe(slot, sync)
    return () => {
      unsubscribe()
      teardown()
    }
  })

  if (t && typeof ctx.inject === 'function') {
    const foldingStore = { subscribe, getSnapshot }
    const forkingRuns = new Set<string>()
    ctx.inject(['contextMenus' as never], (scope) => {
      const menus = scope.get('contextMenus' as never) as ContextMenusLike | undefined
      if (!menus || typeof menus.register !== 'function') return
      scope.effect(() => menus.register({
        id: 'roleTeam.forkTeam',
        target: 'session',
        order: 310,
        observe: () => {
          const locale = scope.get('locale')
          return locale ? [foldingStore, locale] : [foldingStore]
        },
        resolve: ({ sessionId }) => {
          const info = snapshot.leaderToFederatedRun.get(sessionId)
          if (!info) return []
          return [{
            id: 'forkTeam',
            label: t('forkTeam'),
            icon: { key: 'workspace.fork' },
            run: () => {
              if (forkingRuns.has(info.runId)) return
              forkingRuns.add(info.runId)
              void call('forkTeam', { runId: info.runId }).then(
                (created) => {
                  refresh()
                  menus.notify(t('forkTeamSuccess').replace('{title}', () => created.title), true)
                  openWorkspaceTeam(created.runId, created.rootSessionId)
                  scope.get('layout')?.selectPanel('role-team' as MainPanelId)
                },
                (error: unknown) => {
                  menus.notify(friendlyError(t, error), false)
                },
              ).finally(() => {
                forkingRuns.delete(info.runId)
              })
            },
          }]
        },
      }))
    })
  }

  return refresh
}
