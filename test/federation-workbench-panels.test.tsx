// @vitest-environment jsdom
import { createRef, type ComponentType, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import en from '../locales/en-US.json' with { type: 'json' }
import zh from '../locales/zh-CN.json' with { type: 'json' }
import { Client, friendlyError, unwrap, type FederatedTeamDetail, type Run, type Seat, type Ui } from '../src/client/ui.js'
import { BriefPanel, type BriefGuard } from '../src/client/workbench/BriefPanel.js'
import { Workbench } from '../src/client/workbench/Workbench.js'
import { PaneDivider } from '../src/client/PaneDivider.js'
import * as sessionPane from '../src/client/workbench/SessionPane.js'
import { TeamDrawer } from '../src/client/workbench/TeamDrawer.js'
import { rememberNavigation } from '../src/client/navigation.js'
import { memberSource } from '../src/client/workbench/TeamMentions.js'
import { registerTeamReportTail, receivedReports } from '../src/client/workbench/TeamReportTail.js'
import {
  parseFederationSettlementHeader,
  stripDirectMessageFraming,
  teamMessage,
  teamMessagePreviewMarkdown,
} from '../src/client/workbench/team-report-folding.js'
import { TeamMessageCard } from '../src/client/workbench/TeamTrigger.js'
import { TaskBoard, TeamPreview, useTeamTasks } from '../src/client/workbench/TaskBoard.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconEditOutlineRegular: () => null, IconCopyOutlineRegular: () => null, IconTrashOutlineRegular: () => null, IconArchiveOutlineRegular: () => null,
  useModalLayer: () => {}, IconCloseOutlineRegular: () => null, IconChevronRightOutlineRegular: () => null,
  IconPanelLeftOutlineRegular: () => null, IconPlusOutlineRegular: () => null, IconFlatListOutlineRegular: () => null,
  IconSettingsOutlineRegular: () => null, IconEllipsisOutlineRegular: () => null, IconChevronDownOutlineRegular: () => null,
  IconUsersOutlineRegular: () => null, IconRefreshOutlineRegular: () => null,
  HoverCard: ({ anchor }: { anchor: ReactNode }) => anchor, Menu: ({ anchor }: { anchor: ReactNode }) => anchor,
  Tooltip: ({ label, children }: { label?: string; children: ReactNode }) => <span title={label}>{children}</span>, MenuItemButton: 'button',
  extractMarkdownPlainText: (markdown: string) => markdown.split('\n')[0].replaceAll('**', ''),
  MarkdownText: ({ text }: { text: string }) => <div>{text}</div>,
  Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage?.removeItem('dsh-role-team:drawer-tab')
})

const t: Ui['t'] = key => zh.ui[key]
const run = { runId: 'demo', title: 'Demo', status: 'active', rootSessionId: 'rt-root-a', leaderSeatId: 'a',
  engine: 'federated-roots-v1' } as Run
const seats = [['a', null], ['b', 'a'], ['c', 'b']].map(([id, parent]) => ({
  runId: run.runId, seatId: id, currentGeneration: 1, currentSessionId: 'rt-root-' + id, parentSeatId: parent,
  roleId: null, displayName: 'Name ' + id, status: 'active', tenure: 1, updatedAt: new Date(0).toISOString(),
})) as FederatedTeamDetail['seats']
function brief(ownerSeatId: string, text: string, rev = 2) {
  return { briefId: 'brief-' + ownerSeatId, runId: run.runId, ownerSeatId, bindingRevision: rev,
    text, hash: 'hash-' + rev, updatedAt: new Date(0).toISOString(), updatedBy: 'user' as const, archived: false }
}
function detail() {
  return { run: { runId: run.runId, leaderSeatId: 'a' }, meta: { status: 'active' }, seats,
    briefs: [brief('a', 'Brief A'), brief('b', 'Brief B')],
    tasks: { revision: 2, tasks: [
      { taskId: 'one', title: 'Prerequisite', ownerSeatId: 'a', assignedBySeatId: 'a', blockedBy: [], status: 'in_progress', needsHandoff: false },
      { taskId: 'two', title: 'Ship report', ownerSeatId: 'c', assignedBySeatId: 'b', blockedBy: ['one'], status: 'pending', needsHandoff: true },
    ] }, schedules: [{ scheduleId: 'alarm', ownerSeatId: 'b' }],
  } as FederatedTeamDetail
}
const uiFor = (call: unknown) => ({ call, t, retain: vi.fn(() => { throw new Error('Unexpected native projection') }) }) as unknown as Ui

function BriefDrawer({ schedules = false }: { schedules?: boolean }) {
  const tasks = useTeamTasks(run)
  return <TeamDrawer team={{ run, seats: [], capabilities: { schedules } }} seats={[]} tasks={tasks} close={() => {}} onOwner={() => {}}/>
}

it.each([
  { language: 'zh', labels: zh.ui, leader: '队长更新', manager: '主管更新' },
  { language: 'en', labels: en.ui, leader: 'Updated by lead', manager: 'Updated by manager' },
])('distinguishes team lead and group manager brief updates in $language', async ({ labels, leader, manager }) => {
  const team = detail()
  team.briefs = team.briefs.map(b => ({ ...b, updatedBy: 'leader' }))
  team.charter = { runId: run.runId, text: 'Team charter', hash: 'charter', revision: 1,
    updatedAt: new Date(0).toISOString(), updatedBy: 'leader' }
  const ui = { ...uiFor(async () => team), t: (key: keyof typeof en.ui) => labels[key] }
  const guard = createRef<BriefGuard>()
  const panel = (section: 'charter' | 'group') =>
    <Client.Provider value={ui}><BriefPanel run={run} section={section} guard={guard}/></Client.Provider>

  const view = render(panel('charter'))
  await screen.findByText('Team charter')
  expect(screen.getByText('· ' + leader)).toBeTruthy()

  view.rerender(panel('group'))
  await screen.findByText('Brief B')
  expect(screen.getByText('· ' + manager)).toBeTruthy()
  expect(screen.queryByText('· ' + leader)).toBeNull()
})

it('excludes the team leader from group briefs and shows archived briefs after leader handover', () => {
  const team = detail()
  team.briefs = [
    { ...brief('b', 'Original supervisor brief'), updatedBy: 'leader', updatedBySeatId: 'b', updatedByRole: 'supervisor' },
  ]
  const ui = uiFor(vi.fn())
  const guard = createRef<BriefGuard>()
  const panel = (data: FederatedTeamDetail) => <Client.Provider value={ui}>
    <BriefPanel run={run} section="group" guard={guard} federation={{ data, refresh: () => {} }}/>
  </Client.Provider>
  const view = render(panel(team))
  expect(screen.getByText('Original supervisor brief')).toBeTruthy()
  expect(screen.getByText('· 主管更新')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Name a/ })).toBeNull()

  // After b is promoted to leader and a becomes middle manager under b, b's old brief is archived (preserved) and a is now the group brief owner.
  view.rerender(panel({
    ...team,
    run: { ...team.run, leaderSeatId: 'b' },
    seats: team.seats.map(seat => ({ ...seat, parentSeatId: seat.seatId === 'b' ? null : seat.seatId === 'a' ? 'b' : 'a' })),
    briefs: [
      { ...brief('b', 'Original supervisor brief', 3), archived: true, updatedBy: 'leader', updatedBySeatId: 'b', updatedByRole: 'supervisor' },
      { ...brief('a', 'Demoted lead group brief', 4), updatedBy: 'leader', updatedBySeatId: 'a', updatedByRole: 'supervisor' },
    ],
  }))
  expect(screen.getByText('Demoted lead group brief')).toBeTruthy()
  expect(screen.getByText('Original supervisor brief')).toBeTruthy()
})

it('switches managers behind the unsaved guard and resolves conflicts against the latest binding', async () => {
  const base = detail()
  const team: FederatedTeamDetail = {
    ...base,
    seats: [
      ...base.seats,
      { seatId: 'd', parentSeatId: 'a', displayName: 'Name d', roleId: 'role-d', runId: 'demo', currentGeneration: 1, currentSessionId: 'rt-root-d', status: 'active', tenure: 1, updatedAt: new Date(0).toISOString() },
      { seatId: 'e', parentSeatId: 'd', displayName: 'Name e', roleId: 'role-e', runId: 'demo', currentGeneration: 1, currentSessionId: 'rt-root-e', status: 'active', tenure: 1, updatedAt: new Date(0).toISOString() },
    ],
    briefs: [brief('b', 'Brief B', 1), brief('d', 'Brief D', 2)],
  }
  const call = vi.fn(async (name: string, args: { text: string }) => {
    if (name === 'getFederatedTeam') return team
    if (name !== 'saveScopedBrief') throw new Error(name)
    if (team.briefs[1].bindingRevision === 2) {
      team.briefs[1] = brief('d', 'Concurrent edit', 4)
      return { ok: false, error: 'BRIEF_CONFLICT' }
    }
    team.briefs[1] = brief('d', args.text, 5)
    return { ok: true, brief: team.briefs[1] }
  })
  render(<Client.Provider value={uiFor(call)}><BriefPanel run={run} section="group" guard={createRef<BriefGuard>()}/></Client.Provider>)
  await screen.findByText('Brief B')
  expect(screen.queryByText(t('groupBriefRoleHint'))).toBeNull()
  expect(screen.queryByText(t('groupBriefVisibilityScope'))).toBeNull()
  expect(screen.queryByText(t('briefSwitchTreeHint'))).toBeNull()
  const trigger = screen.getByRole('button', { name: /Name b/ })
  expect(within(trigger).getByText(t('orgTreeManagerBadge'))).toBeTruthy()
  const list = () => screen.getByRole('list', { name: t('scopedBriefsTitle') })
  fireEvent.click(trigger)
  const managerD = within(list()).getByRole('button', { name: /Name d/ })
  expect(within(managerD).getByText(t('orgTreeManagerBadge'))).toBeTruthy()
  expect(within(managerD).getByText(t('briefHasContent'))).toBeTruthy()
  expect(within(list()).queryByText('Name a')).toBeNull()
  expect(within(list()).queryByText('Name c')).toBeNull()
  fireEvent.keyDown(trigger, { key: 'Escape' })
  expect(screen.queryByRole('list')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('edit') }))
  fireEvent.change(screen.getByRole('textbox', { name: t('groupBriefTab') }), { target: { value: 'Pending B' } })
  function switchToD() {
    fireEvent.click(trigger)
    fireEvent.click(within(list()).getByRole('button', { name: /Name d/ }))
  }
  switchToD()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('keepEditing') }))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: t('groupBriefTab') }).value).toBe('Pending B')
  expect(trigger.textContent).toContain('Name b')
  switchToD()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('briefDiscard') }))
  expect(within(trigger).getByText(t('orgTreeManagerBadge'))).toBeTruthy()
  await screen.findByText('Brief D')
  fireEvent.click(screen.getByRole('button', { name: t('edit') }))
  const editor = screen.getByRole('textbox', { name: t('groupBriefTab') }), save = screen.getByRole('button', { name: t('save') }) as HTMLButtonElement
  fireEvent.change(editor, { target: { value: '字'.repeat(800) } })
  expect(save.disabled).toBe(false)
  expect(screen.getByText('800 / 800')).toBeTruthy()
  for (const input of ['字'.repeat(801), 'x'.repeat(12001)]) {
    fireEvent.change(editor, { target: { value: input } })
    expect(save.disabled).toBe(true)
  }
  fireEvent.change(editor, { target: { value: 'My D' } })
  fireEvent.click(save)
  await screen.findByText(t('briefConflict'))
  expect(call).toHaveBeenCalledWith('saveScopedBrief', { runId: 'demo', ownerSeatId: 'd', briefId: 'brief-d',
    text: 'My D', expectedHash: 'hash-2', expectedBindingRevision: 2 })
  fireEvent.click(screen.getByRole('button', { name: t('briefOverwrite') }))
  await screen.findByText('My D')
  expect(call).toHaveBeenCalledWith('saveScopedBrief', expect.objectContaining({ ownerSeatId: 'd',
    expectedHash: 'hash-4', expectedBindingRevision: 4 }))
})

it('protects charter drafts across tab changes and saves against the latest charter hash after a conflict', async () => {
  const team = detail()
  const call = vi.fn(async (name: string, input: { text: string; expectedHash: string | null }) => {
    if (name === 'getFederatedTeam') return team
    if (name !== 'saveTeamCharter') throw Error(name)
    if (!input.expectedHash) {
      team.charter = { runId: run.runId, text: 'Published elsewhere', hash: 'latest', revision: 1, updatedAt: new Date(0).toISOString(), updatedBy: 'leader' }
      return { ok: false, error: 'BRIEF_CONFLICT' }
    }
    team.charter = { ...team.charter!, hash: 'updated', revision: 2, text: input.text }
    return { ok: true, charter: team.charter }
  })
  render(<Client.Provider value={uiFor(call)}><BriefDrawer/></Client.Provider>)
  const create = await screen.findByRole('button', { name: t('charterCreate') })
  expect(screen.queryByText(t('charterRoleHint'))).toBeNull()
  expect(screen.queryByText(t('charterVisibilityScope'))).toBeNull()
  fireEvent.click(create)
  const editor = screen.getByRole('textbox', { name: t('charterTab') })
  fireEvent.change(editor, { target: { value: '字'.repeat(901) } })
  expect(screen.getByText(t('charterLengthHint'))).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: t('save') }).disabled).toBe(true)
  const valid = '字'.repeat(890)
  fireEvent.change(editor, { target: { value: valid } })
  fireEvent.click(screen.getByRole('tab', { name: t('groupBriefTab') }))
  fireEvent.click(within(screen.getByRole('dialog')).getByText(t('keepEditing')))
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await screen.findByText(t('briefConflict'))
  expect(call).toHaveBeenCalledWith('saveTeamCharter', { runId: 'demo', text: valid, expectedHash: null })
  fireEvent.click(screen.getByRole('button', { name: t('briefOverwrite') }))
  await screen.findByText(valid)
  expect(call).toHaveBeenCalledWith('saveTeamCharter', { runId: 'demo', text: valid, expectedHash: 'latest' })
})

it('debounces hover in both directions and removes keyboard access as soon as the tree starts fading out', async () => {
  vi.useFakeTimers()
  const view = render(<Client.Provider value={uiFor(async () => detail())}><BriefPanel run={run} section="group" guard={createRef<BriefGuard>()}/></Client.Provider>)
  await act(async () => {})
  const trigger = screen.getByRole('button', { name: /Name b/ })
  const picker = trigger.parentElement!
  const popover = document.getElementById(trigger.getAttribute('aria-controls')!)!
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  fireEvent.mouseEnter(picker)
  advance(109)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  fireEvent.mouseLeave(picker)
  advance(180)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')

  fireEvent.mouseEnter(picker)
  advance(110)
  expect(screen.getByRole('list', { name: t('scopedBriefsTitle') })).toBe(popover)
  fireEvent.mouseLeave(picker)
  advance(179)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.mouseEnter(picker)
  advance(180)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.mouseLeave(picker)
  advance(180)
  expect(screen.queryByRole('list')).toBeNull()
  expect(popover.isConnected).toBe(true)
  expect(Array.from(popover.querySelectorAll('button')).every(button => button.tabIndex === -1)).toBe(true)

  fireEvent.mouseEnter(picker)
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('opens the manager picker by keyboard and labels managers with an empty or archived brief', async () => {
  const base = detail()
  const team: FederatedTeamDetail = {
    ...base,
    seats: [
      ...base.seats,
      { seatId: 'd', parentSeatId: 'a', displayName: 'Name d', roleId: 'role-d', runId: 'demo', currentGeneration: 1, currentSessionId: 'rt-root-d', status: 'active', tenure: 1, updatedAt: new Date(0).toISOString() },
      { seatId: 'e', parentSeatId: 'd', displayName: 'Name e', roleId: 'role-e', runId: 'demo', currentGeneration: 1, currentSessionId: 'rt-root-e', status: 'active', tenure: 1, updatedAt: new Date(0).toISOString() },
    ],
    briefs: [brief('b', '   '), { ...brief('d', 'Old'), archived: true }],
  }
  render(<Client.Provider value={uiFor(async () => team)}><BriefPanel run={run} section="group" guard={createRef<BriefGuard>()}/></Client.Provider>)
  const trigger = await screen.findByRole('button', { name: /Name b/ })
  vi.useFakeTimers()
  fireEvent.focus(trigger)
  const list = screen.getByRole('list', { name: t('scopedBriefsTitle') })
  expect(within(list).getAllByText(t('briefIsEmpty'))).toHaveLength(2)
  fireEvent.mouseLeave(trigger.parentElement!)
  const manager = within(list).getByRole('button', { name: /Name d/ })
  act(() => manager.focus())
  act(() => { vi.advanceTimersByTime(180) })
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(manager, { key: 'Escape' })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger)
})

it('leaves a single leaf read-only without creating a native or scoped brief', async () => {
  const team = detail()
  const call = vi.fn(async () => ({ ...team, seats: seats.slice(0, 1), briefs: [] }))
  render(<Client.Provider value={uiFor(call)}><BriefDrawer/></Client.Provider>)
  await screen.findByText(t('briefSoloTeamHint'))
  expect(screen.queryByRole('tab', { name: t('groupBriefTab') })).toBeNull()
  expect(within(screen.getByRole('tabpanel')).queryByRole('button')).toBeNull()
  expect(call).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledWith('getFederatedTeam', { runId: 'demo' })
})

it('restores the old brief tab and cycles across all four header tabs with the keyboard', async () => {
  const key = 'dsh-role-team:drawer-tab'
  const storage = new Map([[key, 'brief']])
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) })
  try {
    render(<Client.Provider value={uiFor(async () => detail())}><BriefDrawer/></Client.Provider>)
    await screen.findByText('Brief B')
    const bar = within(screen.getByRole('tablist'))
    const tabs = bar.getAllByRole('tab')
    expect(tabs.map(tab => tab.dataset.tab)).toEqual(['charter', 'brief', 'tasks', 'schedules'])
    expect(bar.getByRole('tab', { name: t('groupBriefTab'), selected: true })).toBe(tabs[1])
    expect(within(screen.getByRole('tabpanel')).queryByRole('button', { name: t('charterTab') })).toBeNull()
    for (const [from, keyName, to] of [[1, 'Home', 0], [0, 'ArrowLeft', 3], [3, 'ArrowRight', 0], [0, 'End', 3], [3, 'ArrowLeft', 2]] as const) {
      fireEvent.keyDown(tabs[from], { key: keyName })
      expect(bar.getByRole('tab', { selected: true })).toBe(tabs[to])
      expect(document.activeElement).toBe(tabs[to])
      expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tabs[to].id)
    }
    expect(storage.get(key)).toBe('tasks')
  } finally { vi.unstubAllGlobals() }
})

it('counts active schedules from the shared charter snapshot and loads the schedule list only on its tab', async () => {
  const team = detail()
  team.schedules[0].status = 'active'
  team.schedules.push({ ...team.schedules[0], scheduleId: 'paused', status: 'paused' })
  const call = vi.fn(async (method: string, _input: unknown) => {
    if (method === 'getFederatedTeam') return team
    if (method === 'teamSchedules') return []
    throw Error(method)
  })
  render(<Client.Provider value={uiFor(call)}><BriefDrawer schedules/></Client.Provider>)
  expect(screen.getByRole('tab', { name: t('charterTab'), selected: true })).toBeTruthy()
  const schedules = screen.getByRole('tab', { name: new RegExp(t('schedulesTab')) })
  await within(schedules).findByText('1')
  expect(call.mock.calls.some(([method]) => method === 'teamSchedules')).toBe(false)
  fireEvent.click(schedules)
  await waitFor(() => expect(within(schedules).queryByText('1')).toBeNull())
  expect(call.mock.calls.filter(([method]) => method === 'teamSchedules')).toEqual([['teamSchedules', { runId: run.runId }]])
})

it('opens the drawer after the column divider and restores focus without rerendering chat panes', async () => {
  const team = { run, seats }
  const federation = { ...detail(), busySeatIds: [], pendingApprovalSeatIds: [] }
  const call = async (method: string) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return team
    if (method === 'getFederatedTeam') return federation
    throw Error(method)
  }
  const panes = vi.spyOn(sessionPane, 'SessionPane').mockImplementation(() => <div />)
  try {
    const { container } = render(<Client.Provider value={uiFor(call)}><Workbench roles={[]}/></Client.Provider>)
    const toggle = await screen.findByRole('button', { name: t('teamPanel') })
    const columns = container.querySelector('.rt-columns')!
    expect(columns.querySelectorAll('.rt-column')).toHaveLength(seats.length)
    expect(panes).toHaveBeenCalled()
    panes.mockClear()
    const previous = screen.getByRole('button', { name: t('boardSettings') })
    previous.focus()
    const focus = vi.spyOn(toggle, 'focus')
    fireEvent.click(toggle, { detail: 1 })
    expect(screen.getByRole('tab', { selected: true })).toBeTruthy()
    expect(document.activeElement).toBe(previous)
    fireEvent.click(toggle, { detail: 1 })
    expect(columns.nextElementSibling).toBeNull()
    expect(focus).not.toHaveBeenCalled()
    fireEvent.click(toggle, { detail: 0 })
    const divider = screen.getByRole('separator', { name: t('resizePane') + ' · ' + t('teamPanel') })
    const drawer = screen.getByRole('complementary', { name: t('teamPanel') })
    expect(columns.nextElementSibling).toBe(divider)
    expect(divider.nextElementSibling).toBe(drawer)
    expect(document.activeElement).toBe(within(drawer).getByRole('tab', { selected: true }))
    fireEvent.click(within(drawer).getByRole('button', { name: t('close') }))
    expect(columns.nextElementSibling).toBeNull()
    expect(document.activeElement).toBe(toggle)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(panes).not.toHaveBeenCalled()
    focus.mockClear()
    fireEvent.click(toggle, { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: t('charterCreate') }))
    fireEvent.change(screen.getByRole('textbox', { name: t('charterTab') }), { target: { value: 'draft' } })
    fireEvent.click(toggle, { detail: 1 })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('briefDiscard') }))
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement).toBe(toggle)
  } finally { panes.mockRestore() }
})

it('applies the page resize cursor during a drag and clears it on release or unmount', () => {
  const view = render(<Client.Provider value={uiFor(vi.fn())}><PaneDivider label="Panel" kind="drawer" pane="drawer" resize={vi.fn()}/></Client.Provider>)
  const divider = screen.getByRole('separator')
  divider.setPointerCapture = vi.fn()
  const pointer = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    fireEvent(divider, event)
  }
  expect(document.body.classList.contains('rt-resizing')).toBe(false)
  pointer('pointerdown')
  expect(divider.dataset.dragging).toBe('true')
  expect(document.body.classList.contains('rt-resizing')).toBe(true)
  pointer('pointerup')
  expect(document.body.classList.contains('rt-resizing')).toBe(false)
  pointer('pointerdown')
  expect(document.body.classList.contains('rt-resizing')).toBe(true)
  view.unmount()
  expect(document.body.classList.contains('rt-resizing')).toBe(false)
})

it('shows the full human task board and resolves timer ownership by stable schedule ID in the drawer', async () => {
  const team = detail()
  const call = vi.fn(async (name: string) => {
    if (name === 'getFederatedTeam') return team
    if (name === 'teamSchedules') return [{ id: 'alarm', title: 'Daily', status: 'paused', prompt: 'Check status',
      timing: { kind: 'every', every_seconds: 120 } }]
    throw new Error(name)
  })
  const client = uiFor(call), org = vi.fn(), owner = vi.fn()
  function Drawer() {
    const state = useTeamTasks(run)
    const roster: Seat[] = seats.map(s => ({ ...s, nativeAgentName: 'unrelated-alias', adoptedRoleRev: 0, adoptedMemoryRev: 0, pendingRoleRev: null, pendingMemoryRev: null }))
    return <TeamDrawer team={{ run, seats: roster, engine: run.engine }} seats={roster} tasks={state}
      onOwner={owner} onOpenOrgTree={org} close={() => {}}/>
  }
  render(<Client.Provider value={client}><Drawer/></Client.Provider>)
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(t('tasksTab')) }))
  await screen.findByText(t('taskNeedsHandoff'))
  fireEvent.click(screen.getByRole('button', { name: /Ship report/ }))
  expect(screen.getByText(t('taskDependencies') + ' · Prerequisite')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Name c' }))
  expect(owner).toHaveBeenCalledWith('c')
  expect(client.retain).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(t('schedulesTab')) }))
  await screen.findByText(t('scheduleScopeSeat') + ' · Name b')
  expect(screen.queryByText(t('scheduleDragTreeHint'))).toBeNull()
  expect(screen.queryByRole('button', { name: t('scheduleMoveInOrgTree') })).toBeNull()
  expect(call.mock.calls.filter(([name]) => name === 'getFederatedTeam')).toHaveLength(1)
})

it('infers the schedule scope until overridden, then saves scope and owner changes from the editor', async () => {
  const team = detail()
  team.schedules[0].scope = 'team'
  team.schedules[0].ownerSeatId = 'a'
  const call = vi.fn(async (method: string, input: { scope: 'team' | 'seat'; ownerSeatId: string; reportToParent: boolean }) => {
    if (method === 'getFederatedTeam') return team
    if (method === 'teamSchedules') return [{ id: 'alarm', title: 'Daily', status: 'paused', prompt: 'Check', timing: { kind: 'every', every_seconds: 120 } }]
    if (method === 'createTeamSchedule') return {}
    if (method === 'changeTeamSchedule') return true
    if (method === 'updateTeamScheduleScope') {
      Object.assign(team.schedules[0], input)
      return team
    }
    throw Error(method)
  })
  function Drawer() {
    const tasks = useTeamTasks(run)
    return <TeamDrawer team={{ run, seats: [] }} seats={[]} tasks={tasks} close={() => {}} onOwner={() => {}}/>
  }
  render(<Client.Provider value={uiFor(call)}><Drawer/></Client.Provider>)
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(t('schedulesTab')) }))
  const card = within(await screen.findByRole('article'))
  await card.findByText(t('scheduleScopeTeam') + ' · ' + t('orgTreeLeaderBadge') + ' · Name a')
  fireEvent.click(screen.getByRole('button', { name: t('newTimer') }))
  const title = screen.getByLabelText(t('timerTitle')), prompt = screen.getByLabelText(t('timerPrompt'))
  fireEvent.change(title, { target: { value: 'Test API' } })
  expect(screen.getByRole('button', { name: t('scheduleScopeSeat'), pressed: true })).toBeTruthy()
  fireEvent.change(prompt, { target: { value: 'Weekly summary' } })
  expect(screen.getByRole('button', { name: t('scheduleScopeTeam'), pressed: true })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('scheduleScopeSeat') }))
  expect(screen.queryByLabelText(t('scheduleReportOnce'))).toBeNull()
  fireEvent.change(screen.getByLabelText(t('scheduleOwnerLabel')), { target: { value: 'c' } })
  const report = () => screen.getByLabelText(t('scheduleReportOnce')) as HTMLInputElement
  expect(report().checked).toBe(false)
  fireEvent.click(report())
  fireEvent.change(title, { target: { value: 'Team report' } })
  fireEvent.click(screen.getByRole('button', { name: t('create') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('createTeamSchedule', expect.objectContaining({ runId: 'demo', scope: 'seat', ownerSeatId: 'c', reportToParent: true })))
  fireEvent.click(await screen.findByRole('button', { name: t('newTimer') }))
  fireEvent.change(screen.getByLabelText(t('timerTitle')), { target: { value: 'Weekly summary' } })
  fireEvent.change(screen.getByLabelText(t('timerPrompt')), { target: { value: 'Report milestones' } })
  expect(screen.getByRole('button', { name: t('scheduleScopeTeam'), pressed: true })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('create') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('createTeamSchedule', expect.objectContaining({ runId: 'demo', scope: 'team', ownerSeatId: 'a', reportToParent: false })))
  const existing = within(await screen.findByRole('article'))
  expect(existing.queryByLabelText(t('scheduleOwnerLabel'))).toBeNull()
  fireEvent.click(existing.getByRole('button', { name: t('edit') }))
  fireEvent.click(screen.getByRole('button', { name: t('scheduleScopeSeat') }))
  fireEvent.change(screen.getByLabelText(t('scheduleOwnerLabel')), { target: { value: 'b' } })
  fireEvent.click(report())
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await screen.findByText(t('scheduleScopeSeat') + ' · Name b')
  expect(call).toHaveBeenCalledWith('updateTeamScheduleScope', { runId: 'demo', scheduleId: 'alarm', scope: 'seat', ownerSeatId: 'b', reportToParent: true })
  await screen.findByText(t('scheduleReporting'))
  fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: t('edit') }))
  expect(report().checked).toBe(true)
  fireEvent.click(report())
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('changeTeamSchedule', expect.objectContaining({
    id: 'alarm', action: 'update', reportToParent: false,
  })))
  fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: t('edit') }))
  fireEvent.click(screen.getByRole('button', { name: t('scheduleScopeTeam') }))
  expect(screen.queryByLabelText(t('scheduleReportOnce'))).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await screen.findByText(t('scheduleScopeTeam') + ' · ' + t('orgTreeLeaderBadge') + ' · Name a')
  expect(call).toHaveBeenCalledWith('updateTeamScheduleScope', { runId: 'demo', scheduleId: 'alarm', scope: 'team', ownerSeatId: 'a', reportToParent: false })
})

it('labels a broadcast with the returned neighborhood size and keeps the same local address token', async () => {
  const members = seats.slice(1).map(s => ({ seatId: s.seatId, name: s.displayName, address: s.seatId, duty: '', leader: false }))
  const call = vi.fn().mockResolvedValue({ runId: 'demo', scope: 'neighborhood', members })
  const source = memberSource(call as Ui['call'], t)
  const request = { query: '', signal: new AbortController().signal, position: 'inline' as const, drilled: false }
  const target = { sessionId: 'rt-root-a' as SessionId }
  const result = await source.candidates(target, request)
  const label = t('mentionNeighborhood').replace('{n}', '2')
  expect(result.map(r => r.name)).toEqual(['Name b', 'Name c', label])
  expect(result[2].description).toBe('Name b、Name c')
  expect(result[2].value).toBe('@[' + label + '](role-team:demo/all)')
  call.mockResolvedValue({ runId: 'demo', scope: 'neighborhood', members: [] })
  expect(await source.candidates(target, request)).toEqual([])
  call.mockResolvedValue({ runId: 'demo', members })
  expect((await source.candidates(target, request)).at(-1)).toMatchObject({ name: t('mentionEveryone'), description: '' })
  const local = members.map(m => ({ ...m, name: 'Repeated full name beyond 24 characters', duty: 'private text' }))
  call.mockResolvedValue({ runId: 'demo', scope: 'neighborhood', members: local })
  const enSource = memberSource(call as Ui['call'], key => en.ui[key])
  const candidates = await enSource.candidates(target, request)
  expect(candidates.at(-1)?.description).toBe('Repeated full name beyond 24 characters · b, Repeated full name beyond 24 characters · c')
  expect((await enSource.candidates(target, { ...request, query: '· b' })).map(c => c.name)).toEqual([candidates[0].name])
})

function reportWindow(id: string, kind = 'settlement') {
  const notice = { id: 'm', source: { kind: 'agent-message', senderSessionId: id, turn: 1, deliveryKind: kind },
    content: [{ type: 'text', text: 'c · turn 1 · human · completed\nDone' }] }
  return { entries: [
    { event: { time: 20, type: 'agent/inbox/spliced', data: { inserted: [notice] } } },
    { event: { time: 22, type: 'user/message', data: notice } },
  ], change: { kind: 'reset' } } as unknown as Parameters<typeof receivedReports>[0]
}
it('counts only automatic settlements from the addressed child and deduplicates claimed inbox messages', () => {
  expect(receivedReports(reportWindow('rt-root-c'), 'rt-root-c')).toEqual([{ time: 20, text: 'Done', turn: 1 }])
  expect(receivedReports(reportWindow('rt-root-c', 'direct'), 'rt-root-c')).toEqual([])
  expect(receivedReports(reportWindow('rt-root-b'), 'rt-root-c')).toEqual([])
})

it('shares a parent feed across visible turns and releases the former parent on reparent and promotion to root', async () => {
  vi.useFakeTimers()
  let parent: string | null = 'rt-root-a'
  const references = new Map<string, { release: ReturnType<typeof vi.fn>; unsubscribe: ReturnType<typeof vi.fn> }>()
  const call = vi.fn(async (name, args) => name === 'teamMentionRoster' ? { scope: 'neighborhood', parentSessionId: parent }
    : { name: args.senderId.toUpperCase(), fromParent: true })
  const retain = vi.fn((id: string) => {
    const release = vi.fn(), unsubscribe = vi.fn()
    references.set(id, { release, unsubscribe })
    return { ready: Promise.resolve(), release, binding: { eventSource: {
      subscribe: () => unsubscribe, getSnapshot: () => reportWindow('rt-root-c'),
    } } }
  })
  let Tail!: ComponentType<any>
  const ctx = { slots: { inject: (_: unknown, fn: () => void) => fn(), register: (_: unknown, c: typeof Tail) => { Tail = c } } }
  registerTeamReportTail(ctx as unknown as Context, { ...uiFor(call), retain: retain as unknown as Ui['retain'] })
  const props = { sessionId: 'rt-root-c', turn: { turn: 1, end: { time: 10, data: { reason: { kind: 'completed' } } } },
    useSession: (select: Function) => select({}), useChat: (select: Function) => select({
      locations: { getTurn: () => ['tail'] }, timeline: { turns: new Map() },
      nodes: new Map([['tail', { kind: 'turn-tail', data: { closing: { blocks: [{ kind: 'text', text: 'Done' }] } } }]]),
    }) }
  render(<><Tail {...props}/><Tail {...props}/></>)
  await act(async () => {})
  expect(screen.getAllByText(t('reportDelivered').replace('{name}', 'RT-ROOT-A'))).toHaveLength(2)
  expect(retain).toHaveBeenCalledTimes(1)
  parent = 'rt-root-b'
  await act(() => vi.advanceTimersByTimeAsync(2500))
  expect(references.get('rt-root-a')?.unsubscribe).toHaveBeenCalledOnce()
  expect(references.get('rt-root-a')?.release).toHaveBeenCalledOnce()
  expect(screen.getAllByText(t('reportDelivered').replace('{name}', 'RT-ROOT-B'))).toHaveLength(2)
  parent = null
  await act(() => vi.advanceTimersByTimeAsync(2500))
  expect(references.get('rt-root-b')?.release).toHaveBeenCalledOnce()
  expect(screen.queryByText(/RT-ROOT/)).toBeNull()
  cleanup()
  expect(vi.getTimerCount()).toBe(0)
})

function parkingWorkbench(layout: 'columns' | 'focus', mobile = false) {
  const team = { run: { ...run, runId: 'parking' }, seats: [...seats] }
  rememberNavigation('team', team.run.runId)
  rememberNavigation('layout', layout)
  const released = new Map<string, ReturnType<typeof vi.fn>>()
  const retain = vi.fn((id: string) => {
    const release = vi.fn()
    released.set(id, release)
    return { sessionId: id, ready: Promise.resolve(), release }
  })
  const defaults = new Set<string>()
  const setDefault = vi.fn((target: string) => {
    defaults.add(target)
    return () => { defaults.delete(target) }
  })
  const ui = {
    ...uiFor(async (method: string) => {
      if (method === 'listTeams') return [team.run]
      if (method === 'getTeam') return { ...team }
      if (method === 'getFederatedTeam') return { ...detail(), busySeatIds: [], pendingApprovalSeatIds: [] }
      return []
    }),
    retain,
    SessionProvider: ({ session, children }: { session: { sessionId: string }; children: ReactNode }) =>
      <div data-chat-session={session.sessionId}>{children}</div>,
    chat: vi.fn(() => <textarea data-composer-input="" />),
    preview: { setDefault, leave: vi.fn(), state: () => 'unavailable', subscribe: () => () => {} },
  } as unknown as Ui
  const view = render(<Client.Provider value={ui}><Workbench roles={[]} mobile={mobile}/></Client.Provider>)
  const column = (id: string) => view.container.querySelector<HTMLElement>('#seat-' + id)
  const pick = (id: string) => fireEvent.click(view.container.querySelector('.rt-live-strip [data-seat=' + id + ']')!)
  const visible = () => Array.from(view.container.querySelectorAll<HTMLElement>('.rt-column'), col => col.dataset.seat)
  return { team, released, retain, defaults, column, pick, visible, chat: ui.chat }
}

it('parks desktop columns across layout changes without releasing chats or taking over the preview', async () => {
  const f = parkingWorkbench('columns')
  await waitFor(() => expect(screen.getAllByRole('textbox')).toHaveLength(3))
  const leader = f.column('a')!, member = f.column('b')!
  const chat = leader.querySelector('textarea')!
  const chatRenders = vi.mocked(f.chat).mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: t('focus') }))
  expect(f.visible()).toEqual(['a'])
  expect(f.column('b')).toBe(member)
  expect(member.hidden).toBe(true)
  expect(member.classList.contains('rt-column-parked')).toBe(true)
  expect(member.querySelector('.rt-column-head')).toBeNull()
  expect(screen.getAllByRole('article')).toEqual([leader])
  expect(f.chat).toHaveBeenCalledTimes(chatRenders)

  f.pick('b')
  expect(f.visible()).toEqual(['b'])
  expect(f.defaults).toEqual(new Set(['rt-root-b']))
  expect(leader.hidden).toBe(true)
  f.pick('a')
  expect(f.visible()).toEqual(['a'])
  expect(f.defaults).toEqual(new Set(['rt-root-a']))
  fireEvent.click(screen.getByRole('button', { name: t('columns') }))
  expect(f.visible()).toEqual(['a', 'b', 'c'])
  expect(f.column('a')?.querySelector('textarea')).toBe(chat)
  expect(f.column('b')).toBe(member)
  expect(f.retain).toHaveBeenCalledTimes(3)
  for (const release of f.released.values()) expect(release).not.toHaveBeenCalled()
})

it('cold-opens with one desktop chat, reuses visited seats and releases removed or archived parked seats', async () => {
  vi.useFakeTimers()
  const f = parkingWorkbench('focus')
  await act(async () => {})
  expect(f.visible()).toEqual(['a'])
  expect(f.retain).toHaveBeenCalledExactlyOnceWith('rt-root-a')
  expect(f.column('b')).toBeNull()
  const leader = f.column('a')
  f.pick('b')
  await act(async () => {})
  const member = f.column('b')
  f.pick('c')
  await act(async () => {})
  f.pick('a')
  expect(f.column('a')).toBe(leader)
  expect(f.column('b')).toBe(member)
  expect(f.visible()).toEqual(['a'])
  expect(f.retain).toHaveBeenCalledTimes(3)

  f.team.seats = [{ ...seats[0] }, { ...seats[1], status: 'archived' }]
  await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
  expect(f.column('b')).toBeNull()
  expect(f.column('c')).toBeNull()
  expect(f.released.get('rt-root-b')).toHaveBeenCalledOnce()
  expect(f.released.get('rt-root-c')).toHaveBeenCalledOnce()
  expect(f.released.get('rt-root-a')).not.toHaveBeenCalled()
})

it('keeps only the current chat mounted when switching seats on mobile', async () => {
  const f = parkingWorkbench('columns', true)
  fireEvent.click(await screen.findByRole('button', { name: /^Demo/ }))
  const switchSeat = await screen.findByRole('button', { name: t('switchSeat') + ' · Name a' })
  await screen.findByRole('textbox')
  fireEvent.click(switchSeat)
  const tree = within(screen.getByRole('dialog'))
  fireEvent.click(tree.getByText('Name b', { selector: '.rt-seat-name' }))
  await waitFor(() => expect(f.retain).toHaveBeenCalledWith('rt-root-b'))
  expect(f.visible()).toEqual(['b'])
  expect(f.column('a')).toBeNull()
  expect(f.released.get('rt-root-a')).toHaveBeenCalledOnce()
})


it.each([zh.ui, en.ui])('renders controlled RC.2 business failures in the active locale', labels => {
  const localize = (code: string, details: object = {}) => () => unwrap({
    ok: false, error: { code, details, message: 'raw-message' },
  } as Parameters<typeof unwrap>[0], k => labels[k])
  expect(localize('TEAM_BUSY_REORG_BLOCKED', { blockingSeatNames: ['A', 'B'] }))
    .toThrow(labels.orgTreeBusyBanner.replace('{names}', 'A' + labels.liveTreeNameSeparator + 'B'))
  expect(localize('TEAM_BUSY_REORG_BLOCKED')).toThrow(labels.liveTreeBusyNotice)
  expect(localize('TOPOLOGY_REVISION_CONFLICT')).toThrow(labels.orgTreeRevisionConflict)
  expect(localize('ADDRESS_UNAVAILABLE')).toThrow(labels.teamAddressUnavailable)
  expect(localize('BRIEF_TARGET_MUST_HAVE_REPORTS')).toThrow(labels.orgTreeLeafBriefReject)
  for (const code of ['BRIEF_TARGET_OCCUPIED', 'BRIEF_CONFLICT']) {
    const render = localize(code, { source: { preview: 'old', text: 'private' }, target: { preview: 'new' } })
    expect(render).toThrow([code === 'BRIEF_CONFLICT' ? labels.briefConflict : labels.briefTargetOccupied,
      labels.briefSourcePreview + ' · old', labels.briefTargetPreview + ' · new'].join(' — '))
    expect(render).not.toThrow(/private|raw-message/)
  }
  expect(localize('gateway/internal')).toThrow('raw-message')
})

it('parses both bracketed and legacy federated settlement headers and detects receipts in TeamReportTail', () => {
  expect(parseFederationSettlementHeader('[Coder (gen 1) · turn 3 · agent · completed]\nAll green')).toEqual({
    label: 'Coder',
    generation: 1,
    turn: 3,
    origin: 'agent',
    reason: 'completed',
    partial: false,
    bracketed: true,
    bodyOffset: '[Coder (gen 1) · turn 3 · agent · completed]\n'.length,
  })
  expect(parseFederationSettlementHeader('[Coder (gen 1) · turn 3 · mixed · failed · 部分结果]\nPartial')).toMatchObject({
    label: 'Coder',
    generation: 1,
    turn: 3,
    origin: 'mixed',
    reason: 'failed',
    partial: true,
    bracketed: true,
  })
  expect(parseFederationSettlementHeader('[Coder (gen 1) · turn 3 · agent · failed · partial result]\nPartial')).toMatchObject({
    label: 'Coder',
    generation: 1,
    turn: 3,
    origin: 'agent',
    reason: 'failed',
    partial: true,
    bracketed: true,
  })
  expect(parseFederationSettlementHeader('c · turn 1 · human · completed\nDone')).toMatchObject({
    label: 'c',
    turn: 1,
    origin: 'human',
    reason: 'completed',
    partial: false,
    bracketed: false,
  })

  const makeWindow = (text: string, turn = 3) => ({
    entries: [{
      event: {
        time: 50,
        type: 'agent/inbox/spliced',
        data: {
          inserted: [{
            id: 'm1',
            source: { kind: 'agent-message', senderSessionId: 'rt-root-c', turn, deliveryKind: 'settlement' },
            content: [{ type: 'text', text }],
          }],
        },
      },
    }],
    change: { kind: 'reset' },
  }) as unknown as Parameters<typeof receivedReports>[0]

  expect(receivedReports(makeWindow('[Name (gen 1) · turn 3 · agent · completed]\nShipped'), 'rt-root-c'))
    .toEqual([{ time: 50, turn: 3, text: 'Shipped' }])
  expect(receivedReports(makeWindow('[Name (gen 1) · turn 3 · mixed · failed · 部分结果]\nPartial'), 'rt-root-c'))
    .toEqual([])
  expect(receivedReports(makeWindow('[Name (gen 1) · turn 3 · agent · failed · partial result]\nPartial'), 'rt-root-c'))
    .toEqual([])
})

it('strips federated direct-message framing lines from collapsed card previews while keeping full body on expand', () => {
  const cases = [
    [
      '[上级来信 · 队长 · assign]\n本次派单范围 ["src/client/sidebar-folding.tsx"]。未列出的共享或相邻项不自动归属任何人，先核实再动。\n请修复侧边栏红点问题。',
      '请修复侧边栏红点问题。',
    ],
    [
      '[下属来信 · 工程师 · report]\n已完成修复并补充单测。',
      '已完成修复并补充单测。',
    ],
    [
      '[同级来信 · 测试 · handoff] 纯文字不会发回同级。仅需实质回复时用 send_message，无需礼貌回复收到。\n已复现边界用例。',
      '已复现边界用例。',
    ],
    [
      '[Supervisor message · Lead · assign]\nCurrent assignment scope ["src/a.ts"]. Confirm unlisted shared or adjacent items before acting.\nPlease inspect the schedule panel.',
      'Please inspect the schedule panel.',
    ],
    [
      '[Direct report message · Dev · report]\nDelegated scopes: ["src/a.ts"]\nAll client tests pass.',
      'All client tests pass.',
    ],
    [
      '[Peer message · QA · handoff]\nPlain text is not sent back. Use send_message only for substantive replies.\nRepro attached in log.txt.',
      'Repro attached in log.txt.',
    ],
  ] as const

  for (const [raw, expectedLine] of cases) {
    expect(stripDirectMessageFraming(raw)).toBe(expectedLine)
    const msg = teamMessage({
      source: { kind: 'agent-message', deliveryKind: 'direct', senderSessionId: 'rt-root-b' },
      content: [{ type: 'text', text: raw }],
    })!
    expect(teamMessagePreviewMarkdown(msg)).toBe(expectedLine)
    const view = render(<TeamMessageCard message={msg} name="成员" time={0} t={t} />)
    const trigger = screen.getByRole('button')
    expect(trigger.querySelector('.rt-report-summary')?.textContent).toBe(expectedLine)
    fireEvent.click(trigger)
    const bodyText = view.container.querySelector('.rt-team-trigger-body')?.textContent ?? ''
    expect(bodyText).toContain(expectedLine)
    expect(bodyText).not.toMatch(/\[上级来信|\[下属来信|\[同级来信|\[Supervisor message|\[Direct report|\[Peer message|纯文字不会发回同级|Plain text is not sent back|未列出的共享或相邻项|Confirm unlisted shared/)
    view.unmount()
  }
})

it('renders clean relation/scope micro-badges and attachment cards instead of raw JSON in TeamMessageCard', () => {
  const msg = teamMessage({
    source: { kind: 'agent-message', deliveryKind: 'direct', senderSessionId: 'rt-root-b' },
    content: [
      {
        type: 'text',
        text: '[上级来信 · 队长 · assign]\n本次派单范围 ["src/a.ts", "src/b.ts"]。未列出的共享或相邻项先核实再动。\n请核对截图和附件。',
      },
      { type: 'image', url: 'https://example.com/preview.png', name: 'shot.png', width: 640, height: 480 } as any,
      { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 2048, width: 120, height: 80 } } as any,
      { type: 'file', filename: 'spec.pdf', mimeType: 'application/pdf', size: 12288 } as any,
      { type: 'custom-widget', secretField: 'raw-json-should-not-leak' } as any,
    ],
  })!
  const view = render(<TeamMessageCard message={msg} name="队长" time={0} t={t} />)
  expect(view.container.querySelector('.rt-report-relation-tag')?.textContent).toBe(t('reportRelationParent'))
  fireEvent.click(screen.getByRole('button'))
  expect(view.container.querySelector('.rt-report-scope-value')?.textContent).toBe('src/a.ts, src/b.ts')
  expect(view.container.querySelector('img.rt-report-image')?.getAttribute('src')).toBe('https://example.com/preview.png')
  expect(view.container.textContent).toContain('PNG · 120×80 · 2.0 KB')
  expect(view.container.textContent).toContain('spec.pdf')
  expect(view.container.querySelector('pre')).toBeNull()
  expect(view.container.textContent).not.toContain('raw-json-should-not-leak')
  view.unmount()
})

it('translates raw host and network errors into human-friendly localized messages via friendlyError', () => {
  expect(friendlyError(t, new Error('sessions.retain: unknown session rt-root-abc'))).toBe(`${t('errorSessionNotFound')} (unknown session rt-root-abc)`)
  expect(friendlyError(t, new Error('Team is archived'))).toBe(t('errorTeamArchived'))
  expect(friendlyError(t, new Error('Failed to fetch\n    at fetch (internal:1:1)'))).toBe(`${t('errorConnectionLost')} (Failed to fetch)`)
  expect(friendlyError(t, new Error('TURN_OR_GENERATION_CHANGED'))).toBe(`${t('errorTurnChanged')} (TURN_OR_GENERATION_CHANGED)`)
  expect(friendlyError(t, new Error('TEAM_BUSY_REORG_BLOCKED'))).toBe(`${t('liveTreeBusyNotice')} (TEAM_BUSY_REORG_BLOCKED)`)
  expect(friendlyError(t, new Error('Error: Custom line\n    at stackFrame (a.ts:1:1)'))).toBe('Custom line')
})

it('keeps cron and rrule inside an expandable Advanced section in SchedulePanel and auto-expands when editing advanced schedules', async () => {
  const team = detail()
  const rows = [
    { id: 'alarm', title: 'Weekday Cron', status: 'active', prompt: 'Run audit', updatedAt: '2026-12-20T00:00:00Z',
      timing: { kind: 'cron', cron: { expression: '0 9 * * 1-5', time_zone: 'UTC' } } },
  ]
  const call = vi.fn(async (method: string) => {
    if (method === 'getFederatedTeam') return team
    if (method === 'teamSchedules') return rows
    if (method === 'createTeamSchedule') return {}
    if (method === 'changeTeamSchedule') return true
    throw Error(method)
  })
  function Drawer() {
    const tasks = useTeamTasks(run)
    return <TeamDrawer team={{ run, seats: [] }} seats={[]} tasks={tasks} close={() => {}} onOwner={() => {}}/>
  }
  render(<Client.Provider value={uiFor(call)}><Drawer/></Client.Provider>)
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(t('schedulesTab')) }))
  await screen.findByText('Weekday Cron')

  // New schedule: everyday options only in primary select; cron/rrule collapsed inside Advanced details.
  fireEvent.click(screen.getByRole('button', { name: t('newTimer') }))
  const select = screen.getByLabelText(t('timerRule')) as HTMLSelectElement
  const optionValues = Array.from(select.options).map(o => o.value)
  expect(optionValues).toEqual(['after', 'at', 'daily', 'weekly'])
  const advanced = document.querySelector<HTMLDetailsElement>('details.rt-timer-advanced')!
  expect(advanced.open).toBe(false)

  // Opening Advanced lets user switch to Cron and save cleanly.
  fireEvent.click(within(advanced).getByRole('button', { name: t('cron') }))
  expect(advanced.open).toBe(true)
  fireEvent.change(screen.getByLabelText(t('timerTitle')), { target: { value: 'Nightly Cron' } })
  fireEvent.change(screen.getByLabelText(t('timerPrompt')), { target: { value: 'Summarize logs' } })
  fireEvent.change(screen.getByLabelText(t('cron')), { target: { value: '0 22 * * *' } })
  fireEvent.click(screen.getByRole('button', { name: t('create') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('createTeamSchedule', expect.objectContaining({
    title: 'Nightly Cron',
    timing: { kind: 'cron', cron: expect.objectContaining({ expression: '0 22 * * *' }) },
  })))

  // Editing an existing cron schedule auto-expands the Advanced section.
  const editBtn = within(await screen.findByRole('article')).getByRole('button', { name: t('edit') }) as HTMLButtonElement
  await waitFor(() => expect(editBtn.disabled).toBe(false))
  fireEvent.click(editBtn)
  const editAdvanced = document.querySelector<HTMLDetailsElement>('details.rt-timer-advanced')!
  expect(editAdvanced.open).toBe(true)
  expect((screen.getByLabelText(t('cron')) as HTMLInputElement).value).toBe('0 9 * * 1-5')
})

it('shows live in-flight delegations in TaskBoard and TeamPreview, counts them in drawer badge, and dispatches pending tasks', async () => {
  const team = detail()
  team.pendingApprovalSeatIds = ['c']
  team.activeDelegations = [
    {
      delegationId: 'del-live-1',
      fromSeatId: 'a',
      toSeatId: 'b',
      summary: 'Implement async progress bar',
      startedAt: new Date(Date.now() - 90_000).toISOString(),
      independent: false,
      scopes: ['src/client/workbench/Workbench.tsx'],
      settledBuffered: false,
      waitingUser: false,
    },
    {
      delegationId: 'del-live-2',
      fromSeatId: 'b',
      toSeatId: 'c',
      summary: 'Wait for deploy approval',
      startedAt: new Date(Date.now() - 45_000).toISOString(),
      independent: true,
      scopes: [],
      settledBuffered: false,
      waitingUser: true,
    },
  ]
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'getFederatedTeam') return team
    if (method === 'getTeam') return { run, seats: team.seats }
    if (method === 'dispatchTask') return { ok: true, taskId: input.taskId, delegationId: 'del-new', fromSeatId: 'a', toSeatId: 'b' }
    if (method === 'teamSchedules') return []
    throw Error(method)
  })
  const onOwner = vi.fn()
  function Drawer() {
    const tasks = useTeamTasks(run)
    const boardSeats = team.seats as unknown as Seat[]
    return <TeamDrawer team={{ run, seats: boardSeats }} seats={boardSeats} tasks={tasks} close={() => {}} onOwner={onOwner} />
  }
  render(<Client.Provider value={uiFor(call)}><Drawer /></Client.Provider>)
  // Tasks tab badge counts both active delegations (2) + open manual tasks (2) = 4.
  const tasksTab = await screen.findByRole('tab', { name: new RegExp(t('tasksTab')) })
  await waitFor(() => expect(within(tasksTab).getByText('4')).toBeTruthy())
  fireEvent.click(tasksTab)

  // Live in-flight delegations appear at the top and clicking jumps to assignee.
  const liveSection = await screen.findByRole('region', { name: t('liveDelegationsHeading') })
  fireEvent.click(within(liveSection).getByRole('button', { name: /Implement async progress bar/ }))
  expect(onOwner).toHaveBeenCalledWith('b')

  // Pending manual task exposes one-click Dispatch calling dispatchTask({ runId, taskId }).
  const dispatchButtons = screen.getAllByRole('button', { name: t('dispatchTask') })
  fireEvent.click(dispatchButtons[0])
  await waitFor(() => expect(call).toHaveBeenCalledWith('dispatchTask', { runId: 'demo', taskId: 'two' }))

  cleanup()
  render(<Client.Provider value={uiFor(call)}><TeamPreview run={{ ...run, activeDelegationCount: 2, pendingApprovalCount: 1 }} /></Client.Provider>)
  await screen.findByText('Implement async progress bar')
  expect(screen.getByText(t('previewApprovals').replace('{n}', '1'))).toBeTruthy()
  expect(screen.getByText(new RegExp(t('previewDelegations').replace('{n}', '2')))).toBeTruthy()
})

it('runs updateTeamScheduleScope before changeTeamSchedule and avoids partial edits when scope update fails', async () => {
  const team = detail()
  team.schedules[0].scope = 'team'
  team.schedules[0].ownerSeatId = 'a'
  const order: string[] = []
  let failScope = true
  let updatedAt = '2026-12-20T00:00:00Z'
  const call = vi.fn(async (method: string, input: any) => {
    order.push(method)
    if (method === 'getFederatedTeam') return team
    if (method === 'teamSchedules') {
      return [{ id: 'alarm', title: 'Daily', status: 'paused', prompt: 'Check', updatedAt, timing: { kind: 'every', every_seconds: 120 } }]
    }
    if (method === 'updateTeamScheduleScope') {
      if (failScope) throw new Error('TEAM_BUSY_REORG_BLOCKED')
      Object.assign(team.schedules[0], input)
      updatedAt = '2026-12-20T00:01:00Z'
      return team
    }
    if (method === 'changeTeamSchedule') return true
    throw Error(method)
  })
  function Drawer() {
    const tasks = useTeamTasks(run)
    return <TeamDrawer team={{ run, seats: [] }} seats={[]} tasks={tasks} close={() => {}} onOwner={() => {}}/>
  }
  render(<Client.Provider value={uiFor(call)}><Drawer/></Client.Provider>)
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(t('schedulesTab')) }))
  fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: t('edit') }))
  fireEvent.change(screen.getByLabelText(t('timerTitle')), { target: { value: 'Daily v2' } })
  fireEvent.click(screen.getByRole('button', { name: t('scheduleScopeSeat') }))
  fireEvent.change(screen.getByLabelText(t('scheduleOwnerLabel')), { target: { value: 'b' } })

  // When scope update fails (e.g. busy), changeTeamSchedule must NOT have been called.
  order.length = 0
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await screen.findByText(/TEAM_BUSY_REORG_BLOCKED/)
  expect(order).toEqual(['updateTeamScheduleScope'])
  expect(call).not.toHaveBeenCalledWith('changeTeamSchedule', expect.anything())

  // When scope update succeeds, it runs first, refreshes expectedUpdatedAt, then commits content edit.
  failScope = false
  order.length = 0
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('changeTeamSchedule', expect.objectContaining({
    id: 'alarm',
    title: 'Daily v2',
    expectedUpdatedAt: '2026-12-20T00:01:00Z',
  })))
  expect(order.slice(0, 3)).toEqual(['updateTeamScheduleScope', 'teamSchedules', 'changeTeamSchedule'])
})

it('shows the follows-leader permission hint on non-leader federated seats without activating legacy child controls', async () => {
  const renderPane = (seatId: string, readOnly = false) => {
    const s = { ...seats.find(row => row.seatId === seatId)!, nativeAgentName: seatId, adoptedRoleRev: 0, adoptedMemoryRev: 0, pendingRoleRev: null, pendingMemoryRev: null } as Seat
    const ref = { sessionId: s.currentSessionId as SessionId, ready: Promise.resolve(), release: vi.fn(), binding: { eventSource: { subscribe: () => () => {}, getSnapshot: () => ({ entries: [] }) } } }
    const ui = {
      ...uiFor(vi.fn()),
      retain: vi.fn(() => ref),
      SessionProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
      chat: () => (
        <sessionPane.SessionChat
          {...({
            sessionId: ref.sessionId,
            useConversationViews: () => [{ id: 'chat', label: 'Chat' }],
            useProjection: () => [],
            useStore: () => 'chat',
            selectView: vi.fn(),
            actions: { openView: vi.fn() },
            renderSlot: () => null,
            renderFactorySlot: () => (
              <>
                <sessionPane.ChildPermission
                  {...({
                    sessionId: ref.sessionId,
                    useProjection: () => ({ currentValue: 'workspace-write' }),
                    useSession: () => false,
                    SessionProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
                    renderSlot: () => <button>legacy-lead-permission</button>,
                  } as any)}
                />
                <sessionPane.ChildControls
                  {...({
                    sessionId: ref.sessionId,
                    useSession: () => false,
                    useMobile: () => false,
                    useDocumentPortal: () => () => null,
                    Picker: () => <button>legacy-model-picker</button>,
                    modelFace: () => ({}),
                    loadCatalog: vi.fn(),
                    save: vi.fn(),
                    renderSlot: () => null,
                  } as any)}
                />
              </>
            ),
          } as any)}
        />
      ),
    } as unknown as Ui
    return render(
      <Client.Provider value={ui}>
        <sessionPane.SessionPane
          target={s.currentSessionId as SessionId}
          seat={s}
          leaderSessionId={undefined}
          followsLeaderPermission={seatId !== run.leaderSeatId}
          readOnly={readOnly}
        />
      </Client.Provider>,
    )
  }

  const memberView = renderPane('b')
  expect(await screen.findByText(t('followLeader'))).toBeTruthy()
  expect(screen.getByTitle(t('followLeaderHint'))).toBeTruthy()
  expect(screen.queryByText('legacy-lead-permission')).toBeNull()
  expect(screen.queryByText('legacy-model-picker')).toBeNull()
  expect(memberView.container.querySelector('.rt-chat')?.getAttribute('data-child')).toBeNull()
  memberView.unmount()

  renderPane('a')
  await waitFor(() => expect(document.querySelector('.rt-chat')).toBeTruthy())
  expect(screen.queryByText(t('followLeader'))).toBeNull()
  cleanup()

  renderPane('b', true)
  await waitFor(() => expect(document.querySelector('.rt-chat')).toBeTruthy())
  expect(screen.queryByText(t('followLeader'))).toBeNull()
})

it('edits and saves standing rules independently in BriefPanel and closes live delegations from TaskBoard', async () => {
  const team = detail()
  team.charter = {
    runId: run.runId,
    text: 'Current focus v9',
    standingRules: '- Always check contrast',
    hash: 'h1',
    revision: 1,
    updatedAt: new Date(0).toISOString(),
    updatedBy: 'leader',
  }
  team.activeDelegations = [
    {
      delegationId: 'del-live-1',
      fromSeatId: 'a',
      toSeatId: 'b',
      summary: 'Ship v22',
      scopes: ['site/v22'],
      independent: false,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      settledBuffered: false,
      waitingUser: false,
    },
  ]
  const call = vi.fn(async (name: string, input: any) => {
    if (name === 'getFederatedTeam') return team
    if (name === 'saveTeamCharter') {
      team.charter = {
        ...team.charter!,
        text: input.text,
        standingRules: input.standingRules ?? team.charter!.standingRules,
        hash: 'h2',
        revision: 2,
      }
      return { ok: true, charter: team.charter }
    }
    if (name === 'closeFederatedDelegation') {
      team.activeDelegations = team.activeDelegations.filter(d => d.delegationId !== input.delegationId)
      return { ok: true, closed: true, flushedStagedReports: false }
    }
    throw new Error(name)
  })
  render(<Client.Provider value={uiFor(call)}><BriefDrawer/></Client.Provider>)
  expect(await screen.findByText(/Always check contrast/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('edit') }))
  const rulesBox = screen.getByRole('textbox', { name: t('standingRulesLabel') })
  fireEvent.change(rulesBox, { target: { value: '- Always check contrast\n- Link new pages from home' } })
  fireEvent.click(screen.getByRole('button', { name: t('save') }))
  await screen.findByText(/Link new pages from home/)
  expect(call).toHaveBeenCalledWith('saveTeamCharter', {
    runId: 'demo',
    text: 'Current focus v9',
    standingRules: '- Always check contrast\n- Link new pages from home',
    expectedHash: 'h1',
  })
  cleanup()

  render(
    <Client.Provider value={uiFor(call)}>
      <TaskBoard
        state={{
          tasks: [],
          grouped: [[], [], []],
          activeDelegations: team.activeDelegations,
          busySeatIds: [],
          backgroundJobSeatIds: [],
          pendingApprovalSeatIds: [],
          interruptedSnapshot: null,
          activeCount: 1,
          federation: { data: team, refresh: vi.fn() },
          error: undefined,
          loading: false,
        }}
        seats={team.seats as unknown as Seat[]}
        onOwner={vi.fn()}
        close={vi.fn()}
        runId="demo"
        active
      />
    </Client.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: t('liveDelegationCloseDone') }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('closeFederatedDelegation', {
    runId: 'demo',
    delegationId: 'del-live-1',
    reason: 'completed',
  }))
})
