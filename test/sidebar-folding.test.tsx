// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSearchItem, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  TEAM_MUTATION_METHODS,
  buildTeamFoldingSnapshot,
  projectSearchResults,
  projectSessionList,
  projectSessionStatuses,
  registerSidebarTeamFolding,
} from '../src/client/sidebar-folding.js'
import type { Run, Ui } from '../src/client/ui.js'

afterEach(() => cleanup())

function sid(value: string): SessionId {
  return value as SessionId
}

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    title: id,
    running: false,
    blank: false,
    updatedAt: 1000,
    retainedBy: {},
    ...overrides,
  } as SessionSummary
}

function teamRun(overrides: Partial<Run> = {}): Run {
  return {
    runId: 'run-1',
    title: 'mistletoe photo booth1',
    workspaceCwd: '/work/mistletoe',
    rootSessionId: 'rt-root-leader',
    leaderSeatId: 'seat-leader',
    status: 'active',
    locale: 'zh',
    createdAt: '2026-12-20T12:00:00Z',
    updatedAt: '2026-12-20T12:00:00Z',
    engine: 'federated-roots-v1',
    memberCount: 3,
    memberSessionIds: ['rt-root-leader', 'rt-root-coder', 'rt-root-ui'],
    hiddenSessionIds: ['rt-root-coder', 'rt-root-ui', 'rt-root-leader-gen1'],
    ...overrides,
  }
}

describe('sidebar team folding projections', () => {
  it('folds non-leader seats and old generations out of list.ids while rolling up activity onto the leader', () => {
    const index = buildTeamFoldingSnapshot([teamRun()])
    const list: SessionListState = {
      phase: 'ready',
      ids: [
        sid('rt-root-leader'),
        sid('rt-root-coder'),
        sid('rt-root-ui'),
        sid('rt-root-leader-gen1'),
        sid('ordinary-chat'),
      ],
      byId: {
        [sid('rt-root-leader')]: summary('rt-root-leader', { updatedAt: 1000, running: false }),
        [sid('rt-root-coder')]: summary('rt-root-coder', { updatedAt: 5000, running: true }),
        [sid('rt-root-ui')]: summary('rt-root-ui', { updatedAt: 3000, running: false }),
        [sid('rt-root-leader-gen1')]: summary('rt-root-leader-gen1', { updatedAt: 500, running: false }),
        [sid('ordinary-chat')]: summary('ordinary-chat', { updatedAt: 2000, running: false }),
      },
      projectionsBySession: {},
    }

    const projected = projectSessionList(list, index)
    expect(projected.ids).toEqual([sid('rt-root-leader'), sid('ordinary-chat')])
    expect(projected.byId[sid('rt-root-leader')].updatedAt).toBe(5000)
    expect(projected.byId[sid('rt-root-leader')].running).toBe(true)
    expect(projected.byId[sid('rt-root-coder')].origin).toBe('side')
    expect(projected.byId[sid('rt-root-coder')].parentId).toBe(sid('rt-root-leader'))
    expect(projected.byId[sid('rt-root-leader-gen1')].origin).toBe('side')
    expect(projected.byId[sid('ordinary-chat')]).toBe(list.byId[sid('ordinary-chat')])

    // Referentially stable for useSyncExternalStore when inputs are unchanged.
    expect(projectSessionList(list, index)).toBe(projected)
  })

  it('keeps a freshly reset blank leader row visible while any active member has non-blank history', () => {
    const index = buildTeamFoldingSnapshot([teamRun({ rootSessionId: 'rt-root-leader-gen2', memberSessionIds: ['rt-root-leader-gen2', 'rt-root-coder'] })])
    const list: SessionListState = {
      phase: 'ready',
      ids: [sid('rt-root-leader-gen2'), sid('rt-root-coder')],
      byId: {
        [sid('rt-root-leader-gen2')]: summary('rt-root-leader-gen2', { blank: true, updatedAt: 1000 }),
        [sid('rt-root-coder')]: summary('rt-root-coder', { blank: false, updatedAt: 4000 }),
      },
      projectionsBySession: {},
    }

    const projected = projectSessionList(list, index)
    expect(projected.ids).toEqual([sid('rt-root-leader-gen2')])
    expect(projected.byId[sid('rt-root-leader-gen2')].blank).toBe(false)
    expect(projected.byId[sid('rt-root-leader-gen2')].updatedAt).toBe(4000)
  })

  it('rolls up member running and approval priority onto the leader row while keeping completionUnread/completionFailed leader-only', () => {
    const index = buildTeamFoldingSnapshot([teamRun()])
    const statuses: SessionStatusSnapshot = new Map<SessionId, SessionStatus>([
      [sid('rt-root-leader'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [sid('rt-root-coder'), { running: true, pendingInteraction: { sessionId: sid('rt-root-coder'), key: 'q1', kind: 'question' }, completionUnread: false, completionFailed: false }],
      [sid('rt-root-ui'), { running: false, pendingInteraction: { sessionId: sid('rt-root-ui'), key: 'a1', kind: 'approval' }, completionUnread: true, completionFailed: true }],
    ])

    const projected = projectSessionStatuses(statuses, index)
    const leader = projected.get(sid('rt-root-leader'))
    expect(leader?.running).toBe(true)
    expect(leader?.pendingInteraction?.kind).toBe('approval')
    expect(leader?.completionUnread).toBe(false)
    expect(leader?.completionFailed).toBe(false)
    expect(projectSessionStatuses(statuses, index)).toBe(projected)

    // While any member is still running, suppress intermediate false-completion unread dots on the leader
    // (preserving completionFailed if the leader itself errored).
    const leaderUnreadWhileBusy: SessionStatusSnapshot = new Map<SessionId, SessionStatus>([
      [sid('rt-root-leader'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }],
      [sid('rt-root-coder'), { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ])
    const projectedUnreadWhileBusy = projectSessionStatuses(leaderUnreadWhileBusy, index)
    expect(projectedUnreadWhileBusy.get(sid('rt-root-leader'))).toMatchObject({
      running: true,
      completionUnread: false,
      completionFailed: true,
    })

    // Once all members are idle and no delegations remain, preserve the leader's true completionUnread white dot.
    const leaderTrulyDone: SessionStatusSnapshot = new Map<SessionId, SessionStatus>([
      [sid('rt-root-leader'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [sid('rt-root-coder'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ])
    expect(projectSessionStatuses(leaderTrulyDone, index).get(sid('rt-root-leader'))).toMatchObject({
      running: false,
      completionUnread: true,
    })

    // Even when all sessions look idle, activeDelegationCount > 0 suppresses false completionUnread
    // and keeps the team marked active; pendingApprovalCount > 0 bubbles up an approval interaction.
    const asyncIndex = buildTeamFoldingSnapshot([
      teamRun({ activeDelegationCount: 2, pendingApprovalCount: 1 }),
    ])
    const projectedAsync = projectSessionStatuses(leaderTrulyDone, asyncIndex)
    expect(projectedAsync.get(sid('rt-root-leader'))).toMatchObject({
      running: true,
      completionUnread: false,
      pendingInteraction: expect.objectContaining({ kind: 'approval' }),
    })

    // Host-reported busySessionIds (e.g. private subagents or background jobs running while root session is idle)
    // must also keep the leader row projected as running: true and suppress false completionUnread.
    const subworkIndex = buildTeamFoldingSnapshot([
      teamRun({ busySessionIds: ['rt-root-coder'] }),
    ])
    expect(subworkIndex.leaderHasBusySubwork.has(sid('rt-root-leader'))).toBe(true)
    expect(projectSessionStatuses(leaderTrulyDone, subworkIndex).get(sid('rt-root-leader'))).toMatchObject({
      running: true,
      completionUnread: false,
    })
    const idleList: SessionListState = {
      phase: 'ready',
      ids: [sid('rt-root-leader'), sid('rt-root-coder')],
      byId: {
        [sid('rt-root-leader')]: summary('rt-root-leader', { running: false }),
        [sid('rt-root-coder')]: summary('rt-root-coder', { running: false }),
      },
      projectionsBySession: {},
    }
    expect(projectSessionList(idleList, subworkIndex).byId[sid('rt-root-leader')].running).toBe(true)

    // Member-only unread/failed with no running or pending interaction does not even mutate the map.
    const idleMemberUnread: SessionStatusSnapshot = new Map<SessionId, SessionStatus>([
      [sid('rt-root-leader'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [sid('rt-root-ui'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }],
    ])
    expect(projectSessionStatuses(idleMemberUnread, index)).toBe(idleMemberUnread)
  })

  it('updates visibility seamlessly after leader transfer (换帅)', () => {
    const afterSwap = buildTeamFoldingSnapshot([
      teamRun({
        rootSessionId: 'rt-root-coder',
        memberSessionIds: ['rt-root-coder', 'rt-root-leader', 'rt-root-ui'],
        hiddenSessionIds: ['rt-root-leader', 'rt-root-ui', 'rt-root-leader-gen1'],
      }),
    ])
    expect(afterSwap.hiddenToLeader.has(sid('rt-root-coder'))).toBe(false)
    expect(afterSwap.hiddenToLeader.get(sid('rt-root-leader'))).toBe(sid('rt-root-coder'))
    expect(afterSwap.hiddenToLeader.get(sid('rt-root-ui'))).toBe(sid('rt-root-coder'))
  })

  it('remaps and deduplicates sidebar search hits from non-leader seats onto the leader row across streaming batches', () => {
    const index = buildTeamFoldingSnapshot([teamRun()])
    const batch1 = [
      { sessionId: sid('rt-root-coder'), snippet: 'coder hit' },
      { sessionId: sid('ordinary-chat'), snippet: 'ordinary hit' },
    ] as unknown as SessionSearchItem[]
    const batch2 = [
      { sessionId: sid('rt-root-ui'), snippet: 'ui hit' },
      { sessionId: sid('rt-root-leader'), snippet: 'leader hit' },
    ] as unknown as SessionSearchItem[]

    const seen = new Set<SessionId>()
    expect(projectSearchResults(batch1, index, seen).map((h) => h.sessionId)).toEqual([
      sid('rt-root-leader'),
      sid('ordinary-chat'),
    ])
    // Second batch hits for members of the same team are deduplicated against batch 1.
    expect(projectSearchResults(batch2, index, seen)).toEqual([])
  })
})

describe('registerSidebarTeamFolding slot shadowing', () => {
  it('shadows sidebar.workspaces at priority -1, folds non-leader rows, mirrors child slots, and restores on dispose', async () => {
    const listState: SessionListState = {
      phase: 'ready',
      ids: [sid('rt-root-leader'), sid('rt-root-coder'), sid('rt-root-ui'), sid('ordinary-chat')],
      byId: {
        [sid('rt-root-leader')]: summary('rt-root-leader', { updatedAt: 1000 }),
        [sid('rt-root-coder')]: summary('rt-root-coder', { updatedAt: 9000, running: true }),
        [sid('rt-root-ui')]: summary('rt-root-ui', { updatedAt: 2000 }),
        [sid('ordinary-chat')]: summary('ordinary-chat', { updatedAt: 1500 }),
      },
      projectionsBySession: {},
    }
    const statusMap: SessionStatusSnapshot = new Map([
      [sid('rt-root-leader'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [sid('rt-root-coder'), { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ])

    type Entry = {
      name: string
      options: { name: string; priority?: number; id?: string; order?: number }
      component: React.ComponentType<any>
      locale?: string
      store?: object
      inject?: () => Record<string, unknown>
      children?: Record<string, unknown>
    }
    const entriesBySlot = new Map<string, Entry[]>()
    const slotSubs = new Map<string, Set<() => void>>()
    const notifySlot = (name: string) => {
      for (const fn of [...(slotSubs.get(name) ?? [])]) fn()
    }
    const slots = {
      entries(name: string) {
        return [...(entriesBySlot.get(name) ?? [])].sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
      },
      entriesOfSlot(name: string) {
        const list = slots.entries(name)
        return name === 'sidebar.workspaces' || name.endsWith('directoryFlow') ? list.slice(0, 1) : list
      },
      subscribe(name: string, fn: () => void) {
        const set = slotSubs.get(name) ?? new Set()
        slotSubs.set(name, set)
        set.add(fn)
        return () => { set.delete(fn) }
      },
      inject(_name: string, setup: () => (() => void) | void) {
        return setup() ?? (() => {})
      },
      register(options: Entry['options'] & { locale?: string; store?: object; inject?: () => Record<string, unknown>; children?: Record<string, unknown> }, component: Entry['component']) {
        const list = entriesBySlot.get(options.name) ?? []
        const entry: Entry = {
          name: options.name,
          options,
          component,
          locale: options.locale,
          store: options.store,
          inject: options.inject,
          children: options.children,
        }
        list.push(entry)
        entriesBySlot.set(options.name, list)
        notifySlot(options.name)
        return () => {
          const cur = entriesBySlot.get(options.name)
          if (!cur) return
          const idx = cur.indexOf(entry)
          if (idx >= 0) cur.splice(idx, 1)
          notifySlot(options.name)
        }
      },
    }

    const store = { getSnapshot: () => ({}), subscribe: () => () => {}, actions: {} }
    function NativeWorkspaceBrowser(props: any) {
      const visible = props.useSessions((s: SessionListState) => s)
      const statuses = props.useSessionStatus((s: SessionStatusSnapshot) => s)
      return (
        <div>
          <div data-testid="dir-flow">{props.renderSlot('sidebar.workspaces.directoryFlow', {})}</div>
          <ul>
            {visible.ids.map((id: SessionId) => (
              <li key={id} data-testid={'row-' + id} data-running={String(Boolean(statuses.get(id)?.running))}>
                {id}
                {props.renderSlot('sidebar.session.row.trailing', { sessionId: id })}
              </li>
            ))}
          </ul>
        </div>
      )
    }

    // Native priority-0 workspace browser + child slot contributors.
    slots.register({ name: 'sidebar.workspaces', locale: 'workspace', store, inject: () => ({}) }, NativeWorkspaceBrowser)
    slots.register({ name: 'sidebar.workspaces.directoryFlow' }, () => <span>native-picker</span>)
    slots.register({ name: 'sidebar.session.row.trailing', id: 'team-badge' }, ({ sessionId }: { sessionId: string }) =>
      sessionId.startsWith('rt-root-') ? <span>team-icon</span> : null)

    const ctx = new Context()
    const cleanups: (() => void)[] = []
    const fakeCtx = Object.assign(Object.create(ctx), {
      slots,
      sessions: {
        list: {
          getSnapshot: () => listState,
          subscribe: () => () => {},
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const stop = fn()
        if (stop) cleanups.push(stop)
      },
    })

    const call = vi.fn(async (method: string) => {
      if (method === 'listTeams') return [teamRun()]
      return []
    }) as unknown as Ui['call']

    registerSidebarTeamFolding(fakeCtx, call)

    const winning = slots.entriesOfSlot('sidebar.workspaces')[0]
    expect(winning.options.priority).toBe(-1)
    expect(winning.component).not.toBe(NativeWorkspaceBrowser)
    expect(winning.store).toBe(store)
    expect(winning.locale).toBe('workspace')

    const renderSlot = (key: string, owner: any) =>
      slots.entriesOfSlot(key).map((e, i) => <e.component key={i} {...owner} />)

    const Winner = winning.component
    render(
      <Winner
        useSessions={(sel: any) => sel(listState)}
        useSessionStatus={(sel: any) => sel(statusMap)}
        searchSessions={async () => ({ items: [], hasMore: false })}
        renderSlot={renderSlot}
      />,
    )

    await waitFor(() => {
      expect(screen.queryByTestId('row-rt-root-coder')).toBeNull()
      expect(screen.queryByTestId('row-rt-root-ui')).toBeNull()
    })
    expect(screen.getByTestId('row-rt-root-leader').getAttribute('data-running')).toBe('true')
    expect(screen.getByTestId('row-rt-root-leader').textContent).toContain('team-icon')
    expect(screen.getByTestId('row-ordinary-chat')).toBeTruthy()
    expect(screen.getByTestId('dir-flow').textContent).toBe('native-picker')

    for (const stop of cleanups) stop()
  })

  it('refreshes folding when a team session is removed via the native sidebar or after a cross-tab reorg on window focus without looping', async () => {
    let listState: SessionListState = {
      phase: 'ready',
      ids: [sid('rt-root-leader'), sid('rt-root-coder'), sid('ordinary-chat')],
      byId: {
        [sid('rt-root-leader')]: summary('rt-root-leader'),
        [sid('rt-root-coder')]: summary('rt-root-coder'),
        [sid('ordinary-chat')]: summary('ordinary-chat'),
      },
      projectionsBySession: {},
    }
    const listSubs = new Set<() => void>()
    const emitList = () => { for (const fn of listSubs) fn() }

    const slots = {
      entries: () => [],
      entriesOfSlot: () => [],
      subscribe: () => () => {},
      inject: (_name: string, setup: () => (() => void) | void) => setup() ?? (() => {}),
      register: () => () => {},
    }
    const ctx = new Context()
    const cleanups: (() => void)[] = []
    const fakeCtx = Object.assign(Object.create(ctx), {
      slots,
      sessions: {
        list: {
          getSnapshot: () => listState,
          subscribe: (fn: () => void) => {
            listSubs.add(fn)
            return () => { listSubs.delete(fn) }
          },
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const stop = fn()
        if (stop) cleanups.push(stop)
      },
    })

    let runs: Run[] = [teamRun()]
    const call = vi.fn(async (method: string) => {
      if (method === 'listTeams') return runs
      return []
    }) as unknown as Ui['call']

    registerSidebarTeamFolding(fakeCtx, call)
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))

    // Unrelated updates to existing sessions (e.g. running flag toggles) do not re-fetch.
    listState = {
      ...listState,
      byId: {
        ...listState.byId,
        [sid('rt-root-coder')]: summary('rt-root-coder', { running: true }),
      },
    }
    emitList()
    expect(call).toHaveBeenCalledTimes(1)

    // Deleting/archiving a known team session from the native sidebar triggers a single refresh.
    runs = []
    listState = {
      ...listState,
      ids: [sid('ordinary-chat')],
      byId: { [sid('ordinary-chat')]: summary('ordinary-chat') },
    }
    emitList()
    await waitFor(() => expect(call).toHaveBeenCalledTimes(2))
    emitList()
    expect(call).toHaveBeenCalledTimes(2)

    // Cross-tab reorg refreshes on window focus once the short cooldown elapses.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
    try {
      window.dispatchEvent(new Event('focus'))
      await waitFor(() => expect(call).toHaveBeenCalledTimes(3))
    } finally {
      nowSpy.mockRestore()
      for (const stop of cleanups) stop()
    }
  })

  it('registers roleTeam.forkTeam on sidebar contextMenus exclusively for federated team leaders', async () => {
    expect(TEAM_MUTATION_METHODS.has('forkTeam')).toBe(true)

    const federated = teamRun({ runId: 'fed-1', rootSessionId: 'rt-root-fed', engine: 'federated-roots-v1', title: 'Alpha Team' })
    const legacy = teamRun({ runId: 'leg-1', rootSessionId: 'rt-root-leg', engine: 'native-tree-v1', title: 'Legacy Team' })
    const snap = buildTeamFoldingSnapshot([federated, legacy])
    expect(snap.leaderToFederatedRun.get(sid('rt-root-fed'))).toEqual({ runId: 'fed-1', title: 'Alpha Team' })
    expect(snap.leaderToFederatedRun.has(sid('rt-root-leg'))).toBe(false)

    type Contribution = {
      id: string
      target: string
      order: number
      resolve: (target: { sessionId: SessionId }) => readonly { id: string; label: string; run: () => void }[]
    }
    const contributions: Contribution[] = []
    const notify = vi.fn()
    const selectPanel = vi.fn()
    const cleanups: (() => void)[] = []

    const fakeScope = {
      get: (key: string) => {
        if (key === 'contextMenus') {
          return {
            register: (c: Contribution) => {
              contributions.push(c)
              return () => {}
            },
            notify,
          }
        }
        if (key === 'layout') return { selectPanel }
        return undefined
      },
      effect: (fn: () => (() => void) | void) => {
        const stop = fn()
        if (stop) cleanups.push(stop)
      },
    }
    const fakeCtx = {
      slots: {
        entries: () => [],
        entriesOfSlot: () => [],
        subscribe: () => () => {},
        inject: (_name: string, setup: () => (() => void) | void) => setup() ?? (() => {}),
        register: () => () => {},
      },
      sessions: {
        list: { getSnapshot: () => ({ phase: 'ready', ids: [], byId: {}, projectionsBySession: {} }), subscribe: () => () => {} },
      },
      effect: fakeScope.effect,
      inject: (_deps: string[], fn: (scope: typeof fakeScope) => void) => fn(fakeScope),
    }

    const call = vi.fn(async (method: string, req: unknown) => {
      if (method === 'listTeams') return [federated, legacy]
      if (method === 'forkTeam') {
        expect(req).toEqual({ runId: 'fed-1' })
        return {
          runId: 'fed-2',
          rootSessionId: 'rt-root-fed-2',
          title: 'Alpha Team（分叉）',
          workspaceCwd: '/work/mistletoe',
          forkedSeatCount: 2,
          freshSeatCount: 1,
        }
      }
      return []
    }) as unknown as Ui['call']

    const t = ((key: string) =>
      key === 'forkTeam' ? '分叉团队' : key === 'forkTeamSuccess' ? '已分叉团队「{title}」' : key) as Ui['t']

    registerSidebarTeamFolding(fakeCtx as unknown as Context, call, t)
    await waitFor(() => expect(call).toHaveBeenCalledWith('listTeams', { includeMemberCounts: true }))

    const contrib = contributions.find(c => c.id === 'roleTeam.forkTeam')
    expect(contrib).toBeDefined()
    expect(contrib?.target).toBe('session')
    expect(contrib?.order).toBe(310)

    // Only federated leader rows show the action
    expect(contrib!.resolve({ sessionId: sid('ordinary-chat') })).toEqual([])
    expect(contrib!.resolve({ sessionId: sid('rt-root-leg') })).toEqual([])
    const actions = contrib!.resolve({ sessionId: sid('rt-root-fed') })
    expect(actions).toHaveLength(1)
    expect(actions[0].label).toBe('分叉团队')

    actions[0].run()
    await waitFor(() => expect(notify).toHaveBeenCalledWith('已分叉团队「Alpha Team（分叉）」', true))
    expect(selectPanel).toHaveBeenCalledWith('role-team')

    for (const stop of cleanups) stop()
  })

  it('shows error toast without navigating when sidebar forkTeam fails on a busy team, and still exposes fork on archived federated teams', async () => {
    const archivedFed = teamRun({
      runId: 'fed-arch',
      rootSessionId: 'rt-root-arch',
      engine: 'federated-roots-v1',
      status: 'archived',
      title: 'Archived Fed',
    })
    type Contribution = {
      id: string
      resolve: (target: { sessionId: SessionId }) => readonly { id: string; label: string; run: () => void }[]
    }
    const contributions: Contribution[] = []
    const notify = vi.fn()
    const selectPanel = vi.fn()
    const cleanups: (() => void)[] = []

    const fakeScope = {
      get: (key: string) => {
        if (key === 'contextMenus') {
          return {
            register: (c: Contribution) => {
              contributions.push(c)
              return () => {}
            },
            notify,
          }
        }
        if (key === 'layout') return { selectPanel }
        return undefined
      },
      effect: (fn: () => (() => void) | void) => {
        const stop = fn()
        if (stop) cleanups.push(stop)
      },
    }
    const fakeCtx = {
      slots: {
        entries: () => [],
        entriesOfSlot: () => [],
        subscribe: () => () => {},
        inject: (_name: string, setup: () => (() => void) | void) => setup() ?? (() => {}),
        register: () => () => {},
      },
      sessions: {
        list: { getSnapshot: () => ({ phase: 'ready', ids: [], byId: {}, projectionsBySession: {} }), subscribe: () => () => {} },
      },
      effect: fakeScope.effect,
      inject: (_deps: string[], fn: (scope: typeof fakeScope) => void) => fn(fakeScope),
    }

    const call = vi.fn(async (method: string) => {
      if (method === 'listTeams') return [archivedFed]
      if (method === 'forkTeam') {
        throw Object.assign(new Error('TEAM_BUSY_REORG_BLOCKED'), {
          code: 'TEAM_BUSY_REORG_BLOCKED',
          details: { blockingSeatNames: ['Dev 1'] },
        })
      }
      return []
    }) as unknown as Ui['call']

    const t = ((key: string) => {
      if (key === 'forkTeam') return '分叉团队'
      if (key === 'orgTreeBusyBanner') return '成员 {names} 正在工作'
      if (key === 'liveTreeNameSeparator') return '、'
      return key
    }) as Ui['t']

    registerSidebarTeamFolding(fakeCtx as unknown as Context, call, t)
    await waitFor(() => expect(call).toHaveBeenCalledWith('listTeams', { includeMemberCounts: true }))

    const contrib = contributions.find(c => c.id === 'roleTeam.forkTeam')!
    const actions = contrib.resolve({ sessionId: sid('rt-root-arch') })
    expect(actions).toHaveLength(1)
    actions[0].run()

    await waitFor(() => expect(notify).toHaveBeenCalledWith('成员 Dev 1 正在工作', false))
    expect(selectPanel).not.toHaveBeenCalled()

    for (const stop of cleanups) stop()
  })
})
