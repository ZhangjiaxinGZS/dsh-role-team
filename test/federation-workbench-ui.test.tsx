// @vitest-environment jsdom
import type { LeaderPolicy } from '../src/shared/index.js'
import { policyEditorTemplates } from '../src/shared/policy-editor-templates.js'
import { runtimeMethods } from '../src/shared/runtime.js'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { Context } from '@deepseek-ai/cordis'
import { createContext, useContext, type ComponentProps, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import en from '../locales/en-US.json' with { type: 'json' }
import zh from '../locales/zh-CN.json' with { type: 'json' }
import { Client, PathInput, type Seat, type Ui } from '../src/client/ui.js'
import { App } from '../src/client/App.js'
import { WorkspaceSessions } from '../src/client/workbench/session-cache.js'
import { Workbench } from '../src/client/workbench/Workbench.js'
import { SessionChat, targetId } from '../src/client/workbench/SessionPane.js'
import { TeamMessageCard } from '../src/client/workbench/TeamTrigger.js'
import { foldTurnReports, teamMessage } from '../src/client/workbench/team-report-folding.js'
import { orderSeatsInTree } from '../src/client/org-tree/model.js'
import { TeamSetup } from '../src/client/team-setup/TeamSetup.js'
import { openWorkspaceTeam, rememberNavigation, rememberRoleWorkspace } from '../src/client/navigation.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const icon = () => null
  return {
    extractMarkdownPlainText: (markdown: string) => markdown.split('\n')[0].replaceAll('**', ''),
    useModalLayer: () => {}, MarkdownText: ({ text }: { text: string }) => <p>{text}</p>, Button: 'button', HoverCard: ({ anchor }: { anchor: ReactNode }) => anchor,
    Tooltip: ({ children }: { children: ReactNode }) => children,
    Menu: ({ open, anchor, children, items, onSelect }: {
      open: boolean; anchor: ReactNode; children?: ReactNode;
      items?: { id: string; label: ReactNode; danger?: boolean }[]; onSelect?: (id: string) => void
    }) => (
      <>
        {anchor}
        {open && (
          <div role="menu">
            {children}
            {items?.map(item => (
              <button key={item.id} role="menuitem" data-danger={item.danger ? 'true' : undefined} onClick={() => onSelect?.(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
        )}
      </>
    ),
    MenuItemButton: ({ children, onSelect, disabled }: { children: ReactNode; onSelect(): void; disabled?: boolean }) =>
      <button role="menuitem" onClick={onSelect} disabled={disabled}>{children}</button>,
    Modal: ({ title, children, closeLabel, onClose }: { title: string; children: ReactNode; closeLabel: string; onClose(): void }) =>
      <section role="dialog" aria-label={title}>{children}<button aria-label={closeLabel} onClick={onClose} /></section>,
    IconUsersOutlineRegular: icon, IconEditOutlineRegular: icon, IconTrashOutlineRegular: icon, IconArchiveOutlineRegular: icon,
    IconCopyOutlineRegular: icon, IconChevronRightOutlineRegular: icon, IconChevronLeftOutlineRegular: icon,
    IconPanelLeftOutlineRegular: icon, IconPlusOutlineRegular: icon, IconChevronDownOutlineRegular: icon,
    IconEllipsisOutlineRegular: icon, IconSettingsOutlineRegular: icon, IconFlatListOutlineRegular: icon,
    IconRefreshOutlineRegular: icon, IconCloseOutlineRegular: icon, IconClockOutlineRegular: icon,
  }
})

const roles = [{ id: 'operator', name: 'Operator', revision: 1 }]
function fixture(leaderPolicy?: LeaderPolicy, locale: 'en' | 'zh' = 'en', withBriefs = false,
  engine: 'federated-roots-v1' | 'native-tree-v1' = 'federated-roots-v1') {
  rememberNavigation('team', 'org')
  rememberNavigation('layout', 'focus')
  function seat(seatId: string, parentSeatId: string | null): Seat {
    return { seatId, runId: 'org', parentSeatId, roleId: 'operator', displayName: seatId, nativeAgentName: seatId,
      currentGeneration: 2, currentSessionId: 'rt-root-' + seatId, status: 'active',
      adoptedRoleRev: 1, adoptedMemoryRev: 1, pendingRoleRev: null, pendingMemoryRev: null }
  }
  const seats = [seat('Dev', 'Manager'), seat('Director', null), seat('Manager', 'Director')]
  const run = { runId: 'org', leaderPolicy, locale, engine, title: 'Release', status: 'active' as const, leaderSeatId: 'Director',
    rootSessionId: 'rt-root-Director', workspaceCwd: '/work/release', createdAt: '2026-01-01T00:00:00Z', memberSessionIds: seats.map(s => s.currentSessionId) }
  const team = { run, seats, engine: run.engine }
  const doc = { runId: 'org', updatedAt: run.createdAt, updatedBy: 'user', hash: 'original' }
  const detail = { run: { ...run, topologyRevision: 3, maxDepth: 5 }, meta: run, seats, generations: [],
    charter: withBriefs ? { ...doc, revision: 1, text: 'Charter text' } : null,
    briefs: withBriefs ? [{ ...doc, briefId: 'brief-manager', ownerSeatId: 'Manager', bindingRevision: 1, archived: false, text: 'Manager brief' }] : [],
    schedules: [{ scheduleId: 'alarm', ownerSeatId: 'Manager', status: 'paused', scope: 'seat' }],
    tasks: { revision: 0, tasks: [] }, busySeatIds: [], pendingApprovalSeatIds: [], undoableOperationIds: [], capabilities: { schedules: false } }
  const call = vi.fn(async (method: string, _input: unknown) => {
    switch (method) {
      case 'listTeams': return [run]
      case 'getTeam': return team
      case 'teamSchedules': return [{ id: 'alarm', title: 'Daily', status: 'paused', prompt: 'Check', timing: { kind: 'every', every_seconds: 120 } }]
      case 'updateLeaderPolicy': {
        run.leaderPolicy = runtimeMethods.updateLeaderPolicy[0].parse(_input).policy
        return run
      }
      case 'createFederatedTeam':
      case 'getFederatedTeam': return detail
      default: return []
    }
  })
  const retain = vi.fn((target: Parameters<Ui['retain']>[0]) => ({
    sessionId: targetId(target), ready: Promise.resolve(), release: vi.fn(), binding: {
      eventSource: { subscribe: () => () => {}, getSnapshot: () => ({ entries: [{ event: { type: 'turn/start', data: { turn: 9 } } }] }) },
      session: { projections: { faceOf: () => undefined } },
    },
  }))
  const ui = {
    t: (key: keyof typeof en.ui) => en.ui[key], call, retain, supportsFederatedCreation: true,
    SessionProvider: ({ children }: { children: ReactNode }) => children, chat: () => null,
    sessionList: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} },
  } as unknown as Ui
  return { ui, team, call, retain, seat, mount: (child: ReactNode) => render(<Client.Provider value={ui}>{child}</Client.Provider>) }
}

afterEach(() => {
  cleanup()
  openWorkspaceTeam('')
  rememberRoleWorkspace(false)
})

async function openMemberTree() {
  const nav = within(await screen.findByRole('navigation', { name: en.ui.members }))
  fireEvent.mouseEnter(await nav.findByRole('button', { name: en.ui.orgTreeExpandMemberTree }))
  return within(await nav.findByRole('region', { name: en.ui.orgTreeTitle }))
}

const reportSource = { kind: 'agent-message', deliveryKind: 'settlement', senderSessionId: 'rt-root-Mentor',
  senderSeatId: '2a283a0096f85db9d8f10c8f38cc847f' }
const reportText = (text: string) => ({ type: 'text' as const, text })
const completedHeader = `${reportSource.senderSeatId} · turn 4 · agent · completed`

it.each([completedHeader, '[商业化导师 (gen 2) · turn 4 · agent · completed]'])(
  'shows the completed federation report body in summary and Markdown for %s', header => {
  const summary = '认错：我把 Prompt Sift 读错了。'
  const firstLine = '**认错：**我把 Prompt Sift 读错了。'
  const details = '\n\n    first line\n    second line'
  const attachment = { type: 'image', attachment: { attachmentId: 'image-1' as import('@deepseek-ai/dsh-attachment').AttachmentId,
    mediaType: 'image/png', bytes: 1024, width: 32, height: 32 } } as const
  const row = { seq: 2, source: reportSource, content: [reportText(header + '\r\n'), reportText(firstLine),
    reportText(details), attachment, reportText('补充内容')] }
  const report = foldTurnReports([], [row]).get(row.seq)!
  expect(report.consumed).toBeUndefined()
  expect(report.message).toMatchObject({ settled: false, parts: [{ text: firstLine + details }, { block: attachment }, { text: '补充内容' }] })
  const { container } = render(<TeamMessageCard message={report.message} name="商业化导师" time={0} t={key => zh.ui[key]} />)
  const button = screen.getByRole('button', { name: /^来自 商业化导师 认错：我把 Prompt Sift 读错了。/ })
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(button.querySelector('.rt-report-summary')?.textContent).toBe(summary)
  expect(button.querySelector('.rt-report-status')).toBeNull()

  fireEvent.click(button)
  expect(container.querySelector('.rt-team-trigger-body p')?.textContent).toBe(firstLine + details)
  expect(screen.getByText('补充内容')).toBeTruthy()
  expect(container.textContent).not.toContain(reportSource.senderSeatId)
  expect(container.textContent).not.toMatch(/turn 4|gen 2|\bagent\b|completed|已完成/)
})

it.each([['error', zh.ui.reportError], ['interrupted', zh.ui.reportAborted], ['blocked', zh.ui.reportEnded]])(
  'keeps the federation %s report visible with its localized alert', (reason, label) => {
    const body = '已保留部分结果。'
    const earlier = { seq: 1, source: { ...reportSource, deliveryKind: 'direct' }, content: [reportText('前一条消息')] }
    const row = { seq: 2, source: reportSource,
      content: [reportText(`${reportSource.senderSeatId} · turn 4 · mixed · ${reason} · 部分结果\n${body}`)] }
    const report = foldTurnReports([earlier], [row]).get(row.seq)!
    expect(report.consumed).toBeUndefined()
    expect(report.message).toMatchObject({ settled: true, status: reason })
    const { container } = render(<TeamMessageCard message={report.message} name="商业化导师" time={0} t={key => zh.ui[key]} />)
    const button = screen.getByRole('button', { name: new RegExp(`^来自 商业化导师 · ${label} ${body}`) })
    expect(button.closest('section')?.dataset.alert).toBe('true')
    fireEvent.click(button)
    expect(screen.getByText(body)).toBeTruthy()
    expect(container.textContent).not.toContain(reportSource.senderSeatId)
    expect(container.textContent).not.toContain('turn 4')
  },
)

it('strips the new bracketed header, including the short suffix and error status', () => {
  const body = '返工前的结果'
  const header = '[Operator#seat-1 (gen 2) · turn 4 · mixed · error · 部分结果]'
  const content = [reportText(header + '\n' + body)]
  const source = { ...reportSource, senderName: 'Operator', senderGeneration: 2 }
  expect(teamMessage({ source, content }))
    .toMatchObject({ senderName: 'Operator', settled: true, status: 'error', parts: [{ text: body }] })
  expect(teamMessage({ source: { ...source, deliveryKind: 'direct' }, content }))
    .toMatchObject({ settled: false, parts: [{ text: header + '\n' + body }] })
})

it('preserves header-like text in direct messages or settlements with a different sender', () => {
  const body = completedHeader + '\n正文内容'
  const content = [reportText(body)]
  for (const source of [{ ...reportSource, deliveryKind: 'direct' }, { ...reportSource, senderSeatId: 'other-seat' }]) {
    expect(teamMessage({ source, content })).toMatchObject({ settled: false, parts: [{ text: body }] })
  }
})

it('preserves leading Markdown indentation in a settlement without a sender seat field', () => {
  const source = { kind: 'agent-message', deliveryKind: 'settlement', senderSessionId: reportSource.senderSessionId }
  const body = '\n    first line\n    second line\n'
  const content = [reportText(completedHeader + '\n' + body)]
  expect(teamMessage({ source, content })).toMatchObject({ settled: false, parts: [{ text: body }] })
})

it('loads teams while the role catalog is pending and applies the migration gate when the catalog arrives', async () => {
  const f = fixture()
  rememberNavigation('page', 'teams')
  const roles = Promise.withResolvers<{ roleId: string; publishedRevision: number }[]>()
  const call = vi.fn(async (method: string, input: unknown) => {
    if (method === 'listRoles') return roles.promise
    if (method === 'readSnapshot') return {
      role: { meta: { name: 'Operator' }, body: 'Operate' }, memories: [{ meta: { id: 'legacy', title: 'Old card' } }],
    }
    return f.call(method, input)
  })
  f.ui.call = call as Ui['call']
  f.mount(<App />)
  expect(call).toHaveBeenCalledWith('listRoles')
  expect(call).toHaveBeenCalledWith('listTeams', { includeMemberCounts: true })
  expect(await screen.findByRole('button', { name: 'Release' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => roles.resolve([{ roleId: 'operator', publishedRevision: 1 }]))
  expect(await screen.findByRole('dialog', { name: en.ui.migrationTitle })).toBeTruthy()
})

it('immediately restores the team list on remount, refreshes it once and reuses unchanged role snapshots', async () => {
  const f = fixture()
  rememberNavigation('page', 'teams')
  f.ui.cache = new Map()
  const nextTeams = Promise.withResolvers<(typeof f.team.run)[]>()
  const listTeams = vi.fn().mockResolvedValueOnce([f.team.run]).mockReturnValue(nextTeams.promise)
  const call = vi.fn(async (method: string, input: unknown) => {
    if (method === 'listTeams') return listTeams()
    if (method === 'listRoles') return [{ roleId: 'operator', publishedRevision: 1 }]
    if (method === 'readSnapshot') return { role: { meta: { name: 'Operator' }, body: 'Operate' }, memories: [] }
    return f.call(method, input)
  })
  f.ui.call = call as Ui['call']
  const first = f.mount(<App />)
  await screen.findByRole('article', { name: 'Director' })
  expect(call.mock.calls.filter(([method]) => method === 'readSnapshot')).toHaveLength(1)
  first.unmount()

  f.mount(<App />)
  const teamList = within(screen.getByRole('complementary', { name: en.ui.teamsList }))
  expect(teamList.getByRole('button', { name: 'Release' })).toBeTruthy()
  expect(teamList.queryByText(en.ui.loading)).toBeNull()
  expect(listTeams).toHaveBeenCalledTimes(2)
  await act(async () => nextTeams.resolve([{ ...f.team.run, title: 'Updated release' }]))
  expect(screen.getByRole('button', { name: 'Updated release' })).toBeTruthy()
  expect(f.ui.cache.get('runs')).toMatchObject([{ title: 'Updated release' }])
  expect(call.mock.calls.filter(([method]) => method === 'listRoles')).toHaveLength(2)
  expect(call.mock.calls.filter(([method]) => method === 'readSnapshot')).toHaveLength(1)
})

it('restores the team list and ready chat columns synchronously from the shared session pool', async () => {
  const f = fixture()
  rememberNavigation('page', 'teams')
  rememberNavigation('layout', 'columns')
  f.ui.cache = new Map()
  const pool = new WorkspaceSessions()
  f.ui.sessions = pool
  f.ui.chat = () => <p>Ready chat</p>

  const first = f.mount(<App />)
  await waitFor(() => expect(screen.getAllByText('Ready chat')).toHaveLength(f.team.seats.length))
  const refs = f.retain.mock.results.map(({ value }) => value)
  first.unmount()
  for (const ref of refs) expect(ref.release).not.toHaveBeenCalled()

  const second = f.mount(<App />)
  expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  for (const seat of f.team.seats) {
    const column = within(screen.getByRole('article', { name: seat.displayName }))
    expect(column.getByText('Ready chat')).toBeTruthy()
  }
  expect(screen.queryByText(en.ui.loading)).toBeNull()
  expect(f.retain).toHaveBeenCalledTimes(refs.length)
  second.unmount()
  pool.clear()
  for (const ref of refs) expect(ref.release).toHaveBeenCalledTimes(1)
})

it('shows the DFS roster, selected seat and live activity before opening the tree', async () => {
  const f = fixture()
  const dev = 'rt-root-Dev' as SessionId, manager = 'rt-root-Manager' as SessionId
  const running: SessionStatus = { running: true, completionUnread: false, completionFailed: false, pendingInteraction: undefined }
  let snapshot = new Map<SessionId, SessionStatus>([[dev, running], [manager, running]])
  const listeners = new Set<() => void>()
  f.ui.sessionStatus = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  f.mount(<Workbench roles={roles} />)
  const nav = await screen.findByRole('navigation', { name: en.ui.members })
  const trigger = await within(nav).findByRole('button', { name: en.ui.orgTreeExpandMemberTree })
  const pills = Array.from(nav.querySelectorAll<HTMLButtonElement>('.rt-live-pill'))
  expect(pills.map(p => p.dataset.seat)).toEqual(['Director', 'Manager', 'Dev'])
  expect(pills[0].getAttribute('aria-pressed')).toBe('true')
  expect(within(trigger).getByText('2 running')).toBeTruthy()
  expect(pills[1].querySelector('[data-status=seatWorking]')).toBeTruthy()
  expect(pills[2].querySelector('[data-status=seatWorking]')).toBeTruthy()
  const tree = await openMemberTree()
  const managerRow = document.querySelector('.rt-live-panel [data-seat="Manager"] .rt-live-name')!
  const devRow = document.querySelector('.rt-live-panel [data-seat="Dev"] .rt-live-name')!
  expect(tree.getByText('Manager', { selector: '.rt-seat-name' })).toBeTruthy()
  expect(managerRow.querySelector('[data-status=seatWorking]')).toBeTruthy()
  expect(devRow.querySelector('[data-status=seatWorking]')).toBeTruthy()
  act(() => {
    snapshot = new Map(snapshot)
    snapshot.set(manager, { ...running, pendingInteraction: { sessionId: manager, key: 'a1', kind: 'approval' } })
    for (const notify of [...listeners]) notify()
  })
  expect(within(nav).getByText('1 pending')).toBeTruthy()
  expect(pills[1].querySelector('[data-status=seatApproval]')).toBeTruthy()
  expect(managerRow.querySelector('[data-status=seatApproval]')).toBeTruthy()
  fireEvent.click(pills[2])
  expect(pills[2].getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('article', { name: 'Dev' })).toBeTruthy()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

it('does not render the redundant full-preview button inside the desktop live tree', async () => {
  const f = fixture()
  f.mount(<Workbench roles={roles} />)
  const tree = await openMemberTree()
  expect(tree.queryByRole('button', { name: en.ui.orgTreeFullPreview })).toBeNull()
})

it('opens the live member tree from the member bar and switches to a nested Root chat', async () => {
  const f = fixture()
  f.mount(<Workbench roles={roles} />)
  const tree = await openMemberTree()
  expect(screen.queryByRole('button', { name: en.ui.orgTreeEditButton })).toBeNull()
  expect(tree.getByText(en.ui.orgTreeLeaderBadge, { selector: '.rt-lead-badge' })).toBeTruthy()
  expect(tree.getByText(en.ui.orgTreeManagerBadge, { selector: '.rt-lead-badge' })).toBeTruthy()
  fireEvent.click(tree.getByRole('button', { name: en.ui.collapseBranch + ' · Manager' }))
  expect(tree.queryByTitle('Dev')).toBeNull()
  fireEvent.click(tree.getByRole('button', { name: en.ui.expandBranch + ' · Manager' }))
  fireEvent.click(tree.getByText('Dev', { selector: '.rt-seat-name' }))
  expect(screen.getByRole('article', { name: 'Dev' })).toBeTruthy()
  expect(f.retain).toHaveBeenCalledWith('rt-root-Dev')
  expect(f.retain.mock.calls.every(([target]) => typeof target === 'string')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en.ui.boardSettings }))
  expect(screen.getByRole('heading', { name: en.ui.policyTitle })).toBeTruthy()
  fireEvent.click(within(screen.getByRole('dialog')).getByLabelText(en.ui.close))
})

it('retains the conversation facet and follows late session status activation and disposal', async () => {
  const f = fixture()
  rememberNavigation('page', 'teams')
  const registration = vi.spyOn(await import('../src/client/preview.js'), 'registerPreviewWorkspace')
  const { apply } = await import('../src/client/registration.js')
  const empty = async () => ({ ok: true, value: [] })
  const roleTeam = {
    listRoles: empty, listTrainings: empty, createFederatedTeam: vi.fn(),
    checkUpdate: async () => ({ ok: true, value: { enabled: false } }),
    listTeams: async () => ({ ok: true, value: [f.team.run] }),
    getTeam: async () => ({ ok: true, value: f.team }),
  }
  let activate!: (ctx: Context) => void
  let statusInjectKeys: string[] | undefined
  let dispose!: () => void
  let store: Ui['sessionStatus']
  const ctx = {
    remote: { $mount: vi.fn(), roleTeam },
    locale: { bind: () => f.ui.t, getLocale: () => ({ active: 'en' }) },
    sessions: { list: f.ui.sessionList, retain: f.retain }, slots: { inject: vi.fn() }, effect: vi.fn(),
    get: (key: string) => key === 'uiSession.sessionStatus' ? store : undefined,
    inject: (keys: string[], install: (ctx: Context) => void) => {
      if (keys.includes('remote.roleTeam')) install(ctx as unknown as Context)
      if (keys.includes('uiSession.sessionStatus')) {
        statusInjectKeys = keys
        activate = install
      }
    },
  }
  try {
    await apply(ctx as unknown as Context)
    // Cordis rejects `scope.uiSession.sessionStatus` unless both `uiSession` and `uiSession.sessionStatus` are injected.
    expect(statusInjectKeys).toEqual(expect.arrayContaining(['uiSession', 'uiSession.sessionStatus']))
    const Main = registration.mock.calls[0][1]
    render(<Main SessionProvider={f.ui.SessionProvider} renderSlot={() => null} t={key => en.ui[key as keyof typeof en.ui]} />)
    const nav = await screen.findByRole('navigation', { name: en.ui.members })
    const trigger = await within(nav).findByRole('button', { name: en.ui.orgTreeExpandMemberTree })
    await waitFor(() => expect(f.retain).toHaveBeenCalledWith(expect.anything(), { source: 'roleTeam', facets: { conversation: true } }))
    const snapshot = new Map<SessionId, SessionStatus>([['rt-root-Dev' as SessionId,
      { running: true, completionUnread: false, completionFailed: false, pendingInteraction: undefined }]])
    const listeners = new Set<() => void>()
    store = { getSnapshot: () => snapshot, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
    act(() => activate({ uiSession: { sessionStatus: store },
      effect: (start: () => () => void) => { dispose = start() } } as unknown as Context))
    expect(within(trigger).getByText('1 running')).toBeTruthy()
    act(() => { store = undefined; dispose() })
    expect(within(trigger).queryByText('1 running')).toBeNull()
    expect(listeners.size).toBe(0)
  } finally { registration.mockRestore() }
})

it('resolves the host directory picker on click after the registered workspace has mounted', async () => {
  const preview = await import('../src/client/preview.js')
  const registration = vi.spyOn(preview, 'registerPreviewWorkspace')
  const { apply } = await import('../src/client/registration.js')
  const f = fixture()
  rememberNavigation('page', 'teams')
  const services = new Map<string, unknown>()
  const empty = async () => ({ ok: true, value: [] })
  const browseDirectories = vi.fn()
  const ctx = {
    remote: { $mount: vi.fn(), roleTeam: { listRoles: empty, listTrainings: empty, listTeams: empty,
      checkUpdate: async () => ({ ok: true, value: { enabled: false } }), browseDirectories } },
    locale: { bind: () => f.ui.t, getLocale: () => ({ active: 'en' }) }, sessions: { list: f.ui.sessionList },
    get: (key: string) => services.get(key), slots: { inject: vi.fn() }, effect: vi.fn(),
    inject: (keys: string[], install: (ctx: Context) => void) => {
      if (keys.includes('remote.roleTeam')) install(ctx as unknown as Context)
    },
  }
  try {
    await apply(ctx as unknown as Context)
    const Main = registration.mock.calls[0][1]
    render(<Main SessionProvider={f.ui.SessionProvider} renderSlot={() => null} t={key => en.ui[key as keyof typeof en.ui]} />)
    const list = screen.getByRole('complementary', { name: en.ui.teamsList })
    fireEvent.click(within(list).getByRole('button', { name: en.ui.newTeam }))
    const input = await screen.findByPlaceholderText<HTMLInputElement>('/workspace/project')
    const browse = screen.getByRole('button', { name: en.ui.browse })
    const clickBrowse = () => act(async () => { fireEvent.click(browse) })

    const remote = { pick: vi.fn(async () => ({ ok: true, value: '/remote' })) }
    services.set('remote.directoryPicker', remote)
    const workspace = { pickDirectory: vi.fn().mockResolvedValueOnce('/native').mockResolvedValueOnce(null) }
    services.set('uiWorkspace', workspace)
    await clickBrowse()
    expect(input.value).toBe('/native')
    await clickBrowse()
    expect(input.value).toBe('/native')
    expect(workspace.pickDirectory).toHaveBeenCalledTimes(2)
    expect(remote.pick).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: en.ui.browseDirTitle })).toBeNull()

    services.delete('uiWorkspace')
    await clickBrowse()
    expect(input.value).toBe('/remote')
    remote.pick.mockRejectedValueOnce(new Error('System chooser unavailable'))
    await clickBrowse()
    expect(screen.getByText('System chooser unavailable').getAttribute('role')).toBe('alert')
    expect(input.value).toBe('/remote')
    vi.stubGlobal('__DSH_DIRECTORY_PICKER__', { pick: async () => '/desktop' })
    await clickBrowse()
    expect(input.value).toBe('/desktop')
    expect(remote.pick).toHaveBeenCalledTimes(2)
    expect(browseDirectories).not.toHaveBeenCalled()
  } finally {
    registration.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['absent', 'unavailable'])('selects a directory in the web dialog when the native picker is %s', async mode => {
  const f = fixture(), onChange = vi.fn()
  if (mode === 'unavailable') f.ui.pick = async () => undefined
  f.ui.call = vi.fn(async () => ({ current: '/project', parent: '/', workspaces: [], directories: [] })) as Ui['call']
  f.mount(<PathInput value="/project" onChange={onChange} />)
  expect(screen.queryByText(en.ui.dirHint)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.ui.browse }))
  const dialog = await screen.findByRole('dialog', { name: en.ui.browseDirTitle })
  fireEvent.click(await within(dialog).findByRole('button', { name: en.ui.browseDirSelectHere }))
  expect(onChange).toHaveBeenCalledWith('/project')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('carries the sidebar member session across the first asynchronous workbench mount', async () => {
  const f = fixture(), listTeams = vi.fn(async () => ({ ok: true, value: [f.team.run] }))
  let foreground = '', panel: string | null = 'another'
  const listeners = new Set<() => void>(), disposers: (() => void)[] = []
  const notify = () => { for (const fn of listeners) fn() }
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }
  const sessions = { list: { subscribe, getSnapshot: () => ({ byId: { [foreground]: { id: foreground, retainedBy: { mainView: 1 } } } }) } }
  const layout = { panelInfo: { subscribe, getSnapshot: () => ({ activePanelId: panel }) }, selectPanel: vi.fn((id: string) => { panel = id; notify() }) }
  const ctx = {
    remote: { $mount: vi.fn(), roleTeam: { listTeams, createFederatedTeam: vi.fn() } },
    locale: { bind: () => (key: keyof typeof en.ui) => en.ui[key] }, sessions,
    inject: (keys: string[], install: (ctx: Context) => void) => { if (keys.includes('remote.roleTeam')) install(ctx as unknown as Context) },
    slots: { inject: (key: string, install: () => () => void) => { if (key === 'main') disposers.push(install()) }, register: () => () => {} },
    get: (key: string) => key === 'layout' ? layout : key === 'sessions' ? sessions : undefined, effect: vi.fn(),
  }
  const { apply } = await import('../src/client/registration.js')
  try {
    await apply(ctx as unknown as Context)
    foreground = 'rt-root-Dev'; panel = null; notify()
    await waitFor(() => expect(layout.selectPanel).toHaveBeenCalledWith('role-team'))
    expect(listTeams).toHaveBeenCalledWith({ includeMemberCounts: true })
    rememberNavigation('layout', 'focus')
    f.mount(<Workbench roles={roles} />)
    expect(await screen.findByRole('article', { name: 'Dev' })).toBeTruthy()
    act(() => openWorkspaceTeam('org', 'rt-root-Manager'))
    expect(await screen.findByRole('article', { name: 'Manager' })).toBeTruthy()
  } finally { for (const dispose of disposers.reverse()) dispose() }
})

it.each(['Director', 'Manager', 'Dev'])('offers generation-bound reset and turn-bound interrupt for %s', async name => {
  const f = fixture()
  f.mount(<Workbench roles={roles} />)
  const tree = await openMemberTree()
  fireEvent.click(tree.getByText(name, { selector: '.rt-seat-name' }))
  const actions = await screen.findByRole('button', { name: en.ui.moreActions + ' · ' + name })
  fireEvent.click(actions)
  expect(within(screen.getByRole('menu')).getByText(en.ui.resetSession)).toBeTruthy()
  const stop = within(screen.getByRole('menu')).getByText(en.ui.interruptSeat) as HTMLButtonElement
  await waitFor(() => expect(stop.disabled).toBe(false))
  fireEvent.click(stop)
  await waitFor(() => expect(f.call).toHaveBeenCalledWith('interruptFederatedSeat', { runId: 'org', seatId: name, expectedGeneration: 2, expectedTurn: 9 }))
  fireEvent.click(actions)
  fireEvent.click(within(screen.getByRole('menu')).getByText(en.ui.resetSession))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.reset }))
  await waitFor(() => expect(f.call).toHaveBeenCalledWith('resetSeat', { seatId: name, generation: 2, handoff: '' }))
})

it.each([false, true])('creates a federated team through the organization editor (copy=%s)', async copy => {
  const f = fixture(), done = vi.fn()
  f.team.seats[0].roleId = null
  f.mount(<TeamSetup roles={roles} source={copy ? f.team : undefined} onDone={done} close={vi.fn()} />)
  const name = await screen.findByLabelText(en.ui.teamName)
  const cwd = screen.getByPlaceholderText('/workspace/project')
  if (copy) {
    expect((name as HTMLInputElement).value).toContain('Release')
    expect((cwd as HTMLInputElement).value).toBe('/work/release')
  } else {
    fireEvent.change(name, { target: { value: 'Fresh' } })
    fireEvent.change(cwd, { target: { value: '/work/fresh' } })
    fireEvent.click(screen.getByRole('button', { name: en.ui.addMember }))
    fireEvent.click(screen.getByRole('button', { name: '+ Operator' }))
  }
  fireEvent.click(screen.getByRole('button', { name: en.ui.create }))
  await waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ runId: 'org', rootSessionId: 'rt-root-Director' })))
  const payload = f.call.mock.calls.find(([method]) => method === 'createFederatedTeam')![1] as {
    seats: Pick<Seat, 'displayName' | 'parentSeatId' | 'roleId' | 'seatId'>[]; leaderSeatId: string
  }
  expect(payload).not.toHaveProperty('leaderPolicy')
  expect(payload.seats).toHaveLength(copy ? 3 : 1)
  if (copy) {
    const find = (name: string) => payload.seats.find(s => s.displayName === name)!
    expect(find('Manager').parentSeatId).toBe(payload.leaderSeatId)
    expect(find('Dev')).toMatchObject({ parentSeatId: find('Manager').seatId, roleId: null })
    expect(payload.seats.every(s => !f.team.seats.some(old => old.seatId === s.seatId))).toBe(true)
  }
})

it('selects a nested Root from the mobile seat sheet and exposes the organization editor', async () => {
  const f = fixture()
  openWorkspaceTeam('org', 'rt-root-Director')
  f.mount(<Workbench roles={roles} mobile />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.switchSeat + ' · Director' }))
  const sheet = screen.getByRole('dialog', { name: en.ui.members })
  fireEvent.click(await within(sheet).findByText('Dev', { selector: '.rt-seat-name' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('article', { name: 'Dev' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions }))
  fireEvent.click(within(screen.getByRole('menu')).getByText(en.ui.orgTreeEditButton))
  expect(await screen.findByRole('dialog', { name: en.ui.orgTreeTitle })).toBeTruthy()
})

it('opens the tagged manager brief from schedules and guards a draft when the charter tag is clicked', async () => {
  const f = fixture(undefined, 'en', true)
  f.mount(<Workbench roles={roles}/>)
  const tree = await openMemberTree()
  const charter = await tree.findByRole('button', { name: new RegExp(en.ui.charterTab) })
  fireEvent.click(charter)
  expect(await within(screen.getByRole('tabpanel')).findByText('Charter text')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(en.ui.schedulesTab) }))
  const group = await (await openMemberTree()).findByRole('button', { name: new RegExp(en.ui.groupBriefTab) })
  fireEvent.click(group)
  const panel = within(screen.getByRole('tabpanel'))
  await panel.findByText('Manager brief')
  expect(screen.getByRole('tab', { name: en.ui.groupBriefTab, selected: true })).toBeTruthy()
  const ownerTrigger = panel.getByRole('button', { name: /Manager/ })
  expect(ownerTrigger.getAttribute('title')).toBe(en.ui.briefSwitchTreeHint)
  expect(within(ownerTrigger).getByText('Manager', { selector: 'span:not(.rt-lead-badge)' })).toBeTruthy()
  expect(panel.queryByText(en.ui.briefSwitchTreeHint)).toBeNull()
  expect(panel.queryByText(en.ui.groupBriefVisibilityScope)).toBeNull()
  fireEvent.click(panel.getByRole('button', { name: en.ui.edit }))
  fireEvent.change(panel.getByRole('textbox', { name: en.ui.groupBriefTab }), { target: { value: 'Unsaved change' } })
  fireEvent.click(await (await openMemberTree()).findByRole('button', { name: new RegExp(en.ui.charterTab) }))
  fireEvent.click(within(screen.getByRole('dialog')).getByText(en.ui.keepEditing))
  expect(screen.getByRole('tab', { name: en.ui.groupBriefTab, selected: true })).toBeTruthy()
  expect(panel.getByRole<HTMLTextAreaElement>('textbox', { name: en.ui.groupBriefTab }).value).toBe('Unsaved change')
  fireEvent.click(await (await openMemberTree()).findByRole('button', { name: new RegExp(en.ui.charterTab) }))
  fireEvent.click(within(screen.getByRole('dialog')).getByText(en.ui.briefDiscard))
  expect(await panel.findByText('Charter text')).toBeTruthy()
  expect(screen.getByRole('tab', { name: en.ui.charterTab, selected: true })).toBeTruthy()
})

it('omits the schedule drag hint and move button while keeping the compact schedule card', async () => {
  const f = fixture()
  f.mount(<Workbench roles={roles} />)
  await screen.findByRole('navigation', { name: en.ui.members })
  fireEvent.click(screen.getByRole('button', { name: en.ui.teamPanel }))
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(en.ui.schedulesTab) }))
  await screen.findByText('Daily')
  expect(screen.queryByText(en.ui.scheduleDragTreeHint)).toBeNull()
  expect(screen.queryByRole('button', { name: en.ui.scheduleMoveInOrgTree })).toBeNull()
})

it('dims archived teams and supports batch deleting selected archived teams', async () => {
  const f = fixture()
  const archivedA = {
    ...f.team.run, runId: 'arch-a', title: 'Archived Alpha', status: 'archived' as const,
    rootSessionId: 'rt-root-arch-a', memberCount: 4, memberSessionIds: undefined,
  }
  const archivedB = {
    ...f.team.run, runId: 'arch-b', title: 'Archived Beta', status: 'archived' as const,
    rootSessionId: 'rt-root-arch-b', memberCount: 3, memberSessionIds: undefined,
  }
  let runs = [f.team.run, archivedA, archivedB]
  const deleted: string[] = []
  const origCall = f.ui.call
  f.ui.call = vi.fn(async (method: string, ...args: any[]) => {
    if (method === 'listTeams') return runs
    if (method === 'deleteTeam') {
      const runId = args[0].runId as string
      deleted.push(runId)
      runs = runs.filter(r => r.runId !== runId)
      return true
    }
    return (origCall as any)(method, ...args)
  }) as unknown as Ui['call']
  f.mount(<Workbench roles={roles} />)
  const archivedWrap = await waitFor(() => {
    const el = document.querySelector<HTMLDivElement>('.rt-archived-wrap')
    expect(el).toBeTruthy()
    return el!
  })
  const archivedSection = archivedWrap.querySelector<HTMLDetailsElement>('.rt-archived-section')!
  expect(archivedSection.querySelectorAll('.rt-archived-item')).toHaveLength(2)
  expect(archivedWrap.querySelector('.rt-archived-batch-actions')).toBeNull()
  const archivedMore = screen.getByRole('button', { name: en.ui.moreActions + ' · ' + en.ui.archive })
  fireEvent.click(archivedMore)
  fireEvent.click(await screen.findByRole('menuitem', { name: en.ui.batchDelete }))
  expect(archivedSection.open).toBe(true)
  // Inline header actions sit in .rt-archived-menu on the same row as summary (no separate bar inside details)
  expect(archivedSection.querySelector('.rt-archived-batch-actions')).toBeNull()
  const headerActions = archivedWrap.querySelector<HTMLElement>('.rt-archived-menu .rt-archived-batch-actions')!
  expect(headerActions).toBeTruthy()
  expect(within(headerActions).getByRole('button', { name: en.ui.delete }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(within(headerActions).getByRole('button', { name: en.ui.selectAll }))
  fireEvent.click(within(headerActions).getByRole('button', { name: en.ui.deleteSelected.replace('{n}', '2') }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText('Archived Alpha')).toBeTruthy()
  expect(within(dialog).getByText('Archived Beta')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: en.ui.deleteSelected.replace('{n}', '2') }))
  await waitFor(() => expect(deleted).toEqual(['arch-a', 'arch-b']))
  await waitFor(() => expect(document.querySelector('.rt-archived-section')).toBeNull())
})

it('preserves sibling and unreachable seat order and stops at cycles', () => {
  const seats = [
    { seatId: 'orphan', parentSeatId: 'missing' },
    { seatId: 'child-b', parentSeatId: 'leader' },
    { seatId: 'loop-b', parentSeatId: 'loop-a' },
    { seatId: 'leader', parentSeatId: null },
    { seatId: 'child-a', parentSeatId: 'leader' },
    { seatId: 'loop-a', parentSeatId: 'loop-b' },
  ]
  expect(orderSeatsInTree(seats, 'missing').map(seat => seat.seatId)).toEqual([
    'leader', 'child-b', 'child-a', 'orphan', 'loop-b', 'loop-a',
  ])
  expect(orderSeatsInTree(seats, 'loop-a').map(seat => seat.seatId)).toEqual([
    'loop-a', 'loop-b', 'orphan', 'child-b', 'leader', 'child-a',
  ])
})

it('orders the member strip, organization tree and chat columns by the same leader-first DFS', async () => {
  const f = fixture()
  const director = f.team.seats[1]
  const extraSeat = (seatId: string): Seat => ({
    ...director, seatId, parentSeatId: director.seatId, displayName: seatId, currentSessionId: 'rt-root-' + seatId,
  })
  f.team.seats.splice(1, 0, extraSeat('Zoe'))
  f.team.seats.push(extraSeat('Alice'))
  expect(f.team.seats.map(seat => seat.seatId)).toEqual(['Dev', 'Zoe', 'Director', 'Manager', 'Alice'])
  rememberNavigation('layout', 'columns')
  f.mount(<Workbench roles={roles} />)
  await screen.findByRole('article', { name: 'Director' })
  const ids = (nodes: Iterable<HTMLElement> | ArrayLike<HTMLElement>) => Array.from(nodes, node => node.dataset.seat)
  const expected = ['Director', 'Zoe', 'Manager', 'Dev', 'Alice']
  expect(ids(screen.getAllByRole('article'))).toEqual(expected)
  expect(ids(document.querySelectorAll<HTMLElement>('.rt-live-strip [data-seat]'))).toEqual(expected)
  const tree = await openMemberTree()
  expect(ids(within(tree.getByRole('list', { name: en.ui.members })).getAllByRole('listitem'))).toEqual(expected)

  fireEvent.click(screen.getByRole('button', { name: en.ui.focus }))
  expect(ids(screen.getAllByRole('article'))).toEqual(['Director'])
  const pills = Array.from(document.querySelectorAll<HTMLButtonElement>('.rt-live-strip [data-seat]'))
  expect(ids(pills)).toEqual(expected)
  fireEvent.click(pills[3])
  expect(ids(screen.getAllByRole('article'))).toEqual(['Dev'])
})

it('keeps only the five most recently viewed desktop chats mounted in single-column mode', async () => {
  const f = fixture()
  f.team.seats.push(...['Alice', 'Bob', 'Zoe', 'Alex'].map(id => f.seat(id, 'Director')))
  const { container } = f.mount(<Workbench roles={roles} />)
  const column = (id: string) => container.querySelector('#seat-' + id)
  const mounted = () => container.querySelectorAll('.rt-column, .rt-column-parked')
  const pick = (id: string) => {
    fireEvent.click(container.querySelector(`.rt-live-strip [data-seat="${id}"]`)!)
    expect(screen.getAllByRole('article')).toEqual([column(id)])
  }
  const firstDirector = await screen.findByRole('article', { name: 'Director' })
  expect(mounted()).toHaveLength(1)
  const nextFive = ['Manager', 'Dev', 'Alice', 'Bob', 'Zoe']
  const originals = new Map(nextFive.map((id, index) => {
    pick(id)
    expect(mounted()).toHaveLength(Math.min(index + 2, 5))
    return [id, column(id)]
  }))
  expect(firstDirector.isConnected).toBe(false)
  for (const id of [...nextFive].reverse()) {
    pick(id)
    expect(column(id)).toBe(originals.get(id))
  }
  pick('Director')
  expect(column('Director')).not.toBe(firstDirector)
  expect(column('Zoe')).toBeNull()
  expect(mounted()).toHaveLength(5)

  fireEvent.click(screen.getByRole('button', { name: en.ui.columns }))
  expect(screen.getAllByRole('article')).toHaveLength(7)
  const alex = column('Alex')
  fireEvent.click(container.querySelector('.rt-live-strip [data-seat="Alex"]')!)
  fireEvent.click(screen.getByRole('button', { name: en.ui.focus }))
  expect(screen.getAllByRole('article')).toEqual([alex])
  expect(mounted()).toHaveLength(5)
  expect(column('Zoe')).toBeNull()
  expect(column('Bob')).toBeNull()
  expect(column('Manager')).toBe(originals.get('Manager'))
})

it.each(['federated-roots-v1', 'native-tree-v1'] as const)('renders child permission controls for %s', async engine => {
  const f = fixture(undefined, 'en', false, engine)
  const federated = engine === 'federated-roots-v1'
  const SessionScope = createContext('')
  f.ui.SessionProvider = ({ session, children }) =>
    <SessionScope.Provider value={session?.sessionId ?? ''}>{children}</SessionScope.Provider>
  function Chat() {
    const sessionId = useContext(SessionScope)
    return <SessionChat {...({
      sessionId, useConversationViews: () => [], useProjection: () => undefined, useStore: () => 'chat',
      renderSlot: () => null,
      renderFactorySlot: () => <button data-slot="conversation.input.permission">Native permission</button>,
    } as unknown as ComponentProps<typeof SessionChat>)} />
  }
  f.ui.chat = () => <Chat />
  rememberNavigation('layout', 'columns')
  f.mount(<Workbench roles={roles} />)
  const staff = within(await screen.findByRole('article', { name: 'Manager' }))
  const leader = within(await screen.findByRole('article', { name: 'Director' }))
  const staffPermission = await staff.findByRole('button', { name: 'Native permission' })
  const leaderPermission = await leader.findByRole('button', { name: 'Native permission' })
  expect(staffPermission.closest('.rt-chat')?.getAttribute('data-child')).toBe(federated ? null : 'true')
  expect(leaderPermission.closest('.rt-chat')?.hasAttribute('data-child')).toBe(false)
})

it('fills unused single-column cache slots with mounted columns in display order', async () => {
  const f = fixture()
  f.team.seats.push(...['Alice', 'Bob', 'Zoe', 'Alex'].map(id => f.seat(id, 'Director')))
  rememberNavigation('layout', 'columns')
  const { container } = f.mount(<Workbench roles={roles} />)
  await screen.findByRole('article', { name: 'Director' })
  const columns = () => Array.from(container.querySelectorAll<HTMLElement>('.rt-column, .rt-column-parked'))
  const initial = columns()
  expect(initial).toHaveLength(7)
  for (const id of ['Zoe', 'Alex']) fireEvent.click(container.querySelector(`.rt-live-strip [data-seat="${id}"]`)!)
  fireEvent.click(screen.getByRole('button', { name: en.ui.focus }))
  const expected = initial.filter(col => col.dataset.seat !== 'Alice' && col.dataset.seat !== 'Bob')
  expect(columns().map(col => col.dataset.seat)).toEqual(expected.map(col => col.dataset.seat))
  columns().forEach((col, i) => expect(col).toBe(expected[i]))
  expect(screen.getAllByRole('article')).toEqual([initial.find(col => col.dataset.seat === 'Alex')])
})

it('labels every chat column with its seat, status and rank and follows the focused column', async () => {
  const f = fixture()
  rememberNavigation('layout', 'columns')
  f.mount(<Workbench roles={roles} />)
  const head = (name: string) => within(screen.getByRole('article', { name })).getByRole('button', { name: new RegExp(name), description: name + ' · ' + en.ui.seatIdle })
  await screen.findByRole('article', { name: 'Director' })
  const lead = head('Director'), manager = head('Manager'), dev = head('Dev')
  expect(within(lead).getByText(en.ui.orgTreeLeaderBadge)).toBeTruthy()
  expect(within(manager).getByText(en.ui.orgTreeManagerBadge, { selector: '.rt-lead-badge' })).toBeTruthy()
  expect(dev.querySelector('.rt-lead-badge')).toBeNull()
  for (const button of [lead, manager, dev]) expect(button.querySelector('.rt-seat-dot')?.getAttribute('data-status')).toBe('seatIdle')
  expect(lead.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(dev)
  expect(dev.getAttribute('aria-pressed')).toBe('true')
  expect(lead.getAttribute('aria-pressed')).toBe('false')
  const tree = await openMemberTree()
  const col = screen.getByRole('article', { name: 'Manager' })
  col.scrollIntoView = vi.fn()
  fireEvent.click(tree.getByText('Manager', { selector: '.rt-seat-name' }))
  expect(col.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth', inline: 'start' }))
  expect(manager.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: en.ui.focus }))
  expect(screen.getAllByRole('article')).toHaveLength(1)
  expect(screen.getByRole('article', { name: 'Manager' }).querySelector('.rt-column-head')).toBeNull()
})

it.each(['zh', 'en'] as const)('saves the unedited %s policy example shared by the team leader and supervisors', async locale => {
  const f = fixture({ mode: 'balanced' }, locale)
  const { ui } = locale === 'zh' ? zh : en
  f.ui.t = key => ui[key]
  f.mount(<Workbench roles={roles} />)
  fireEvent.click(await screen.findByRole('button', { name: ui.boardSettings }))
  const panel = within(screen.getByRole('region', { name: ui.policyTitle }))
  expect(panel.getByText(ui.policyFederatedScope)).toBeTruthy()
  expect(panel.getByRole('radio', { name: new RegExp(ui.policyBalanced), checked: true })).toBeTruthy()
  fireEvent.click(panel.getByRole('radio', { name: new RegExp(ui.policyCustom) }))
  fireEvent.click(panel.getByText(ui.policyFill))
  const input = panel.getByRole<HTMLTextAreaElement>('textbox', { name: ui.policyInstructions })
  const customText = policyEditorTemplates.federated[locale]
  expect(input.value).toBe(customText)
  expect(input.maxLength).toBe(1200)
  expect(customText.length).toBeLessThan(input.maxLength)
  expect(customText).toContain(locale === 'zh' ? '总队长' : 'team leader')
  expect(customText).toContain(locale === 'zh' ? '主管' : 'supervisor')
  expect(customText).not.toMatch(/update_team_brief|update_team_charter|update_scoped_brief|wait_agent/)
  expect(f.team.run.leaderPolicy).toEqual({ mode: 'balanced' })
  fireEvent.click(panel.getByRole('button', { name: ui.policySave }))
  await panel.findByText(ui.saved)
  expect(f.call).toHaveBeenCalledWith('updateLeaderPolicy', {
    runId: 'org', policy: { mode: 'custom', customText },
  })
})

it.each([
  { mode: 'delegate' },
  { mode: 'balanced' },
  { mode: 'custom', customText: 'Let the reviewer check the evidence.' },
] satisfies LeaderPolicy[])('copies the $mode policy through the creation form', async policy => {
  const f = fixture(policy), done = vi.fn()
  f.mount(<TeamSetup roles={roles} source={f.team} onDone={done} close={vi.fn()} />)
  const create = await screen.findByRole('button', { name: en.ui.create })
  const inherited = policy.mode !== 'delegate'
  const label = policy.mode === 'custom' ? en.ui.policyCustom : en.ui.policyBalanced
  const notice = screen.queryByText(en.ui.copyTeamPolicyCarry.replace('{policy}', label))
  if (inherited) expect(notice).toBeTruthy()
  else expect(notice).toBeNull()
  fireEvent.click(create)
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  const payload = f.call.mock.calls.find(([method]) => method === 'createFederatedTeam')![1]
  if (inherited) expect(payload).toHaveProperty('leaderPolicy', policy)
  else expect(payload).not.toHaveProperty('leaderPolicy')
})

it('shows Stop team in the team list overflow menu only for active running teams and confirms before interrupting', async () => {
  const f = fixture()
  const runningRun = {
    ...f.team.run,
    runId: 'org-running',
    title: 'Running Squad',
    status: 'active' as const,
    rootSessionId: 'rt-root-Director',
    memberSessionIds: ['rt-root-Director', 'rt-root-Dev'],
  }
  const idleRun = {
    ...f.team.run,
    runId: 'org-idle',
    title: 'Idle Squad',
    status: 'active' as const,
    rootSessionId: 'rt-idle-lead',
    memberSessionIds: ['rt-idle-lead'],
  }
  const archivedRun = {
    ...f.team.run,
    runId: 'org-archived',
    title: 'Archived Squad',
    status: 'archived' as const,
    rootSessionId: 'rt-arch-lead',
    memberSessionIds: ['rt-arch-lead'],
  }
  const runs = [runningRun, idleRun, archivedRun]
  const statusMap = new Map([
    ['rt-root-Dev', { running: true, completionUnread: false }],
    ['rt-idle-lead', { running: false, completionUnread: false }],
    ['rt-arch-lead', { running: true, completionUnread: false }],
  ])
  f.ui.sessionStatus = {
    subscribe: () => () => {},
    getSnapshot: () => statusMap,
  } as unknown as Ui['sessionStatus']
  const origCall = f.call.getMockImplementation()!
  f.call.mockImplementation((async (method: string, input: unknown) => {
    if (method === 'listTeams') return runs
    if (method === 'getTeam') return { ...f.team, run: runningRun }
    if (method === 'interruptTeam') return { interruptedSeatIds: ['Dev'], interruptedCount: 1 }
    return origCall(method, input)
  }) as typeof origCall)
  rememberNavigation('team', 'org-running')
  f.mount(<Workbench roles={roles} />)

  // Wait for teams list & folded top member bar to render.
  const moreRunning = await screen.findByRole('button', { name: `${en.ui.moreActions} · Running Squad` })
  const bar = document.querySelector<HTMLElement>('.rt-live-bar')!
  expect(within(bar).queryByRole('button', { name: en.ui.stopTeam })).toBeNull()

  // Idle team overflow menu must NOT contain Stop team.
  const moreIdle = screen.getByRole('button', { name: `${en.ui.moreActions} · Idle Squad` })
  fireEvent.click(moreIdle)
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: en.ui.stopTeam })).toBeNull()
  fireEvent.click(moreIdle)

  // Archived team overflow menu must NOT contain Stop team.
  const moreArchived = screen.getByRole('button', { name: `${en.ui.moreActions} · Archived Squad` })
  fireEvent.click(moreArchived)
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: en.ui.stopTeam })).toBeNull()
  fireEvent.click(moreArchived)

  // Running team overflow menu DOES show Stop team (danger style).
  fireEvent.click(moreRunning)
  const stopItem = within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.stopTeam })
  expect(stopItem.getAttribute('data-danger')).toBe('true')

  // Clicking Stop team opens confirmation modal; Cancel does NOT invoke interruptTeam.
  fireEvent.click(stopItem)
  const dialog = screen.getByRole('dialog', { name: en.ui.stopTeamConfirmTitle })
  expect(within(dialog).getByText(en.ui.stopTeamConfirmHint.replace('{name}', 'Running Squad'))).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: en.ui.cancel }))
  expect(screen.queryByRole('dialog', { name: en.ui.stopTeamConfirmTitle })).toBeNull()
  expect(f.call).not.toHaveBeenCalledWith('interruptTeam', expect.anything())

  // Re-open menu and confirm -> invokes interruptTeam({ runId: 'org-running' }) and closes dialog.
  fireEvent.click(moreRunning)
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.stopTeam }))
  const confirmDialog = screen.getByRole('dialog', { name: en.ui.stopTeamConfirmTitle })
  fireEvent.click(within(confirmDialog).getByRole('button', { name: en.ui.stopTeam }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: en.ui.stopTeamConfirmTitle })).toBeNull())
  expect(f.call).toHaveBeenCalledWith('interruptTeam', { runId: 'org-running' })
})

it('opens per-seat actions directly from an expanded member tree row and groups mobile overflow menu sections clearly', async () => {
  const f = fixture()
  f.mount(<Workbench roles={roles} onCoachSeat={vi.fn()} />)
  const tree = await openMemberTree()
  const devMore = tree.getByRole('button', { name: `${en.ui.moreActions} · Dev` })
  fireEvent.click(devMore)
  const desktopMenu = within(screen.getByRole('menu'))
  expect(desktopMenu.getByRole('menuitem', { name: en.ui.coachInLibrary })).toBeTruthy()
  expect(desktopMenu.getByRole('menuitem', { name: en.ui.interruptSeat })).toBeTruthy()
  expect(desktopMenu.getByRole('menuitem', { name: en.ui.resetSession })).toBeTruthy()

  cleanup()
  const m = fixture()
  m.mount(<Workbench roles={roles} mobile />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.moreActions }))
  const mobileMenu = screen.getByRole('menu')
  const labels = Array.from(mobileMenu.querySelectorAll('.rt-menu-group-label')).map(el => el.textContent)
  expect(labels).toEqual([
    `${en.ui.mobileMenuMemberGroup} · Director`,
    en.ui.mobileMenuTeamGroup,
    en.ui.mobileMenuViewGroup,
  ])
  expect(within(mobileMenu).getByRole('menuitem', { name: en.ui.boardSettings })).toBeTruthy()
  expect(within(mobileMenu).getByRole('menuitem', { name: en.ui.library })).toBeTruthy()
})

it('shows lightweight background delegation bar on idle leader, suppresses false completion unread dot, and supports one-click unarchive', async () => {
  const f = fixture()
  const activeRun = {
    ...f.team.run,
    runId: 'org-async',
    title: 'Async Team',
    status: 'active' as const,
    activeDelegationCount: 2,
    pendingApprovalCount: 0,
  }
  const archivedRun = {
    ...f.team.run,
    runId: 'org-arch',
    title: 'Old Team',
    status: 'archived' as const,
  }
  const activeDelegations = [
    {
      delegationId: 'd1',
      fromSeatId: 'Director',
      toSeatId: 'Manager',
      summary: 'Review backend API',
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      independent: false,
      scopes: [],
      settledBuffered: true,
      waitingUser: false,
    },
    {
      delegationId: 'd2',
      fromSeatId: 'Director',
      toSeatId: 'Dev',
      summary: 'Build UI bar',
      startedAt: new Date(Date.now() - 20_000).toISOString(),
      independent: false,
      scopes: [],
      settledBuffered: false,
      waitingUser: false,
    },
  ]
  // Leader finished its own turn (completionUnread: true) while delegations are still open in background!
  const statusMap = new Map([
    ['rt-root-Director', { running: false, completionUnread: true }],
    ['rt-root-Manager', { running: false, completionUnread: false }],
    ['rt-root-Dev', { running: false, completionUnread: false }],
  ])
  f.ui.sessionStatus = {
    subscribe: () => () => {},
    getSnapshot: () => statusMap,
  } as unknown as Ui['sessionStatus']
  const origCall = f.call.getMockImplementation()!
  f.call.mockImplementation((async (method: string, input: any) => {
    if (method === 'listTeams') return [activeRun, archivedRun]
    if (method === 'getTeam') return { ...f.team, run: input.runId === 'org-arch' ? archivedRun : activeRun }
    if (method === 'getFederatedTeam') {
      const base = await origCall(method, input)
      return { ...base, activeDelegations }
    }
    if (method === 'unarchiveTeam') return { runId: input.runId, status: 'active' }
    return origCall(method, input)
  }) as typeof origCall)
  rememberNavigation('team', 'org-async')
  f.mount(<Workbench roles={roles} />)

  // Team list row must suppress false completionUnread and show seatDelegated instead.
  await screen.findByText('Async Team')
  const asyncRowBtn = document.querySelector<HTMLButtonElement>('.rt-team-select[title="Async Team"]')!
  expect(asyncRowBtn.querySelector('.rt-activity-label')?.getAttribute('data-unread')).toBeNull()
  expect(asyncRowBtn.querySelector('.rt-seat-dot')?.getAttribute('data-status')).toBe('seatDelegated')

  // Top member strip reports active delegation count, and no redundant bottom async bar is rendered.
  const nav = await screen.findByRole('navigation', { name: en.ui.members })
  await waitFor(() => {
    expect(within(nav).getByText(en.ui.liveTreeDelegatedCount.replace('{n}', '2'))).toBeTruthy()
  })
  expect(document.querySelector('.rt-async-progress-bar')).toBeNull()

  // Archived team overflow menu exposes Unarchive team and invokes unarchiveTeam({ runId }).
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Old Team` }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.unarchiveTeam }))
  await waitFor(() => expect(f.call).toHaveBeenCalledWith('unarchiveTeam', { runId: 'org-arch' }))

  // Opening an archived team also shows the read-only banner with a one-click Unarchive button.
  f.call.mockClear()
  const oldRowBtn = document.querySelector<HTMLButtonElement>('.rt-team-select[title="Old Team"]')!
  expect(oldRowBtn).not.toBeNull()
  fireEvent.click(oldRowBtn)
  const banner = await screen.findByText(en.ui.archivedReadOnlyBanner)
  fireEvent.click(within(banner.closest('.rt-archived-banner')!).getByRole('button', { name: en.ui.unarchiveTeam }))
  await waitFor(() => expect(f.call).toHaveBeenCalledWith('unarchiveTeam', { runId: 'org-arch' }))
})

it('shows seatWorking spinner in top member bar, running badge, expanded tree row, and team row when a seat runs host-reported subwork while sessionStatus.running is false', async () => {
  const f = fixture()
  const busyRun = {
    ...f.team.run,
    runId: 'org-subwork',
    title: 'SEO Team',
    busySessionIds: ['rt-root-Dev'],
  }
  const statusMap = new Map([
    ['rt-root-Director', { running: false, completionUnread: true }],
    ['rt-root-Manager', { running: false, completionUnread: false }],
    ['rt-root-Dev', { running: false, completionUnread: false }],
  ])
  f.ui.sessionStatus = {
    subscribe: () => () => {},
    getSnapshot: () => statusMap,
  } as unknown as Ui['sessionStatus']
  const origCall = f.call.getMockImplementation()!
  f.call.mockImplementation((async (method: string, input: any) => {
    if (method === 'listTeams') return [busyRun]
    if (method === 'getTeam') return { ...f.team, run: busyRun }
    if (method === 'getFederatedTeam') {
      const base = (await origCall(method, input)) as Record<string, any>
      return { ...base, run: { ...base.run, runId: 'org-subwork' }, meta: busyRun, busySeatIds: ['Dev'] }
    }
    return origCall(method, input)
  }) as typeof origCall)
  rememberNavigation('team', 'org-subwork')
  f.mount(<Workbench roles={roles} />)

  // 1. Left team list row spins with seatWorking and suppresses false unread white dot.
  await screen.findByText('SEO Team')
  const teamRowBtn = document.querySelector<HTMLButtonElement>('.rt-team-select[title="SEO Team"]')!
  expect(teamRowBtn.querySelector('.rt-activity-label')?.getAttribute('data-unread')).toBeNull()
  expect(teamRowBtn.querySelector('.rt-seat-dot')?.getAttribute('data-status')).toBe('seatWorking')

  // 2. Top member strip pill for Dev spins (seatWorking) and running badge counts Dev (1 running).
  const nav = await screen.findByRole('navigation', { name: en.ui.members })
  await waitFor(() => {
    const devPillDot = nav.querySelector('.rt-live-pill[data-seat="Dev"] .rt-seat-dot')
    expect(devPillDot?.getAttribute('data-status')).toBe('seatWorking')
  })
  const managerPillDot = nav.querySelector('.rt-live-pill[data-seat="Manager"] .rt-seat-dot')
  expect(managerPillDot?.getAttribute('data-status')).toBe('seatIdle')
  const runningBadge = within(nav).getByText(en.ui.liveTreeRunningCount.replace('{n}', '1'))
  expect(runningBadge.querySelector('.rt-seat-dot')?.getAttribute('data-status')).toBe('seatWorking')

  // 3. Expanding the member tree shows Dev's row dot as seatWorking and row status as Working.
  const panel = await openMemberTree()
  const devRow = panel.getByRole('list', { name: en.ui.members }).querySelector('li[data-seat="Dev"]')!
  expect(devRow.querySelector('.rt-live-name .rt-seat-dot')?.getAttribute('data-status')).toBe('seatWorking')
  expect(within(devRow as HTMLElement).getByText(en.ui.liveTreeStatusWorking)).toBeTruthy()
})
