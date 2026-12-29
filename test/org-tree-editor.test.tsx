// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LiveMemberTree, useTreeFlip, type LiveMemberTreeProps } from '../src/client/org-tree/LiveMemberTree.js'
import { OrgTreeEditor } from '../src/client/org-tree/OrgTreeEditor.js'
import {
  children,
  fromDetail,
  mime,
  parkedCount,
  projectBriefs,
  relocate,
  removeSeat,
  topology,
  validate,
} from '../src/client/org-tree/model.js'
import { Client, unwrap, type FederatedTeamDetail as Detail, type Ui, type Seat } from '../src/client/ui.js'
import type { OrgTreeEditorProps } from '../src/client/org-tree/types.js'
import en from '../locales/en-US.json' with { type: 'json' }

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Modal: ({ title, children }: { title: string; children: ReactNode }) => (
    <section role="dialog" aria-label={title}>
      {children}
    </section>
  ),
  IconEditOutlineRegular: () => null,
  IconCopyOutlineRegular: () => null,
  IconTrashOutlineRegular: () => null,
  IconArchiveOutlineRegular: () => null,
}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const l = en.ui
const at = '2026-05-02T00:00:00.000Z'
const seat = (seatId: string, parentSeatId: string | null) => ({
  seatId,
  parentSeatId,
  runId: 'run',
  displayName: seatId,
  roleId: null,
  currentSessionId: 'rt-root-' + seatId,
  currentGeneration: 1,
  status: 'active' as const,
  tenure: 1,
  updatedAt: at,
})
const brief = (owner: string, n: number) => ({
  runId: 'run',
  briefId: 'brief-' + owner,
  ownerSeatId: owner,
  bindingRevision: n,
  text: owner + ' notes',
  hash: 'hash-' + owner,
  updatedAt: at,
  updatedBy: 'user' as const,
  archived: false,
})
function team(): Detail {
  return {
    run: {
      runId: 'run',
      engine: 'federated-roots-v1',
      leaderSeatId: 'chief',
      topologyRevision: 3,
      maxDepth: 5,
      updatedAt: at,
    },
    meta: {
      runId: 'run',
      title: 'Project',
      status: 'active',
      workspaceCwd: '/project',
      locale: 'en',
      createdAt: at,
      updatedAt: at,
    },
    seats: [seat('chief', null), seat('manager', 'chief'), seat('worker', 'manager'), seat('peer', 'chief')],
    briefs: [brief('manager', 1), brief('chief', 2)],
    schedules: [
      {
        runId: 'run',
        scheduleId: 'daily',
        ownerSeatId: 'chief',
        targetSessionId: 'rt-root-chief',
        bindingRevision: 4,
        status: 'active',
        updatedAt: at,
        reportToParent: false,
      },
    ],
    tasks: { revision: 0, tasks: [] },
    generations: [],
    busySeatIds: [],
    pendingApprovalSeatIds: [],
    activeDelegations: [],
    undoableOperationIds: [],
    capabilities: { schedules: true },
  }
}
function setup(
  props: Partial<OrgTreeEditorProps> = {},
  d = team(),
  live?: Partial<LiveMemberTreeProps>,
  sessionStatus?: Ui['sessionStatus'],
) {
  const onCreated = vi.fn(),
    onChanged = vi.fn()
  const call = vi.fn(async (method: string, input: any): Promise<any> => {
    if (method === 'getFederatedTeam' || method === 'undoTeamReorg' || method === 'createFederatedTeam') return d
    if (method === 'previewTeamReorg')
      return {
        revision: d.run.topologyRevision,
        draft: input.draft,
        leaderChanged: input.draft.leaderSeatId !== d.run.leaderSeatId,
        moved: d.seats.flatMap((s) => {
          const next = input.draft.seats.find((n: Detail['seats'][number]) => n.seatId === s.seatId)
          return next && s.parentSeatId !== next.parentSeatId
            ? [{ seatId: s.seatId, from: s.parentSeatId, to: next.parentSeatId }]
            : []
        }),
        renamed: [],
        added: [],
        removed: [],
        removalResources: [],
        orphanedBriefs: [],
        busySeatIds: [],
        schedules: [],
      }
    if (method === 'moveTeamAttachment') {
      return {
        ...d,
        undoableOperationIds: [input.operationId],
        schedules: d.schedules.map((s) =>
          input.kind === 'schedule' ? { ...s, ownerSeatId: input.change.toSeatId, bindingRevision: 5 } : s,
        ),
      }
    }
    if (method === 'commitTeamReorg') {
      d = {
        ...d,
        run: { ...d.run, leaderSeatId: input.draft.leaderSeatId, topologyRevision: d.run.topologyRevision + 1 },
        seats: input.draft.seats.map((n: Detail['seats'][number]) => ({ ...seat(n.seatId, n.parentSeatId), ...n })),
        undoableOperationIds: [input.operationId],
      }
      return d
    }
    if (method === 'interruptTeam') {
      return { interruptedSeatIds: ['worker'], interruptedCount: 1 }
    }
    throw Error(method)
  })
  const ui = { language: 'en', t: (k: keyof typeof l) => l[k], call, sessionStatus } as unknown as Ui
  const p = {
    mode: 'edit',
    runId: 'run',
    onClose: vi.fn(),
    roles: [],
    onCreated,
    onChanged,
    ...props,
  } as OrgTreeEditorProps
  const select = vi.fn()
  const seats: Seat[] = d.seats.map(s => ({
    ...s, nativeAgentName: s.displayName, adoptedRoleRev: 0, adoptedMemoryRev: 0, pendingRoleRev: null, pendingMemoryRev: null,
    status: 'active',
  }))
  const view = render(
    <Client.Provider value={ui}>
      {live ? <LiveMemberTree runId={expect.getState().currentTestName!} seats={seats} active target="chief" selected={seats[0]}
        roles={p.roles} select={select} onChanged={onChanged} renderSeatLabel={s => s.displayName} {...live} /> : <OrgTreeEditor {...p} />}
    </Client.Provider>,
  )
  return { call, onCreated, onChanged, select, unmount:view.unmount }
}
const button = (name: string) => {
  const member = document.querySelector('.rt-live-panel .rt-live-list')
  return (member && within(member as HTMLElement).queryByRole('button', { name })) || screen.getByRole('button', { name })
}
const row = (id: string) => document.querySelector('[data-seat="' + id + '"]:not(.rt-live-pill)') as HTMLElement
function selectSeat(id: string) {
  fireEvent.click(within(row(id)).getByRole('button', { name: id }))
}
function sendMove(from: string, to: string) {
  selectSeat(from)
  fireEvent.change(within(row(from)).getByLabelText(l.orgTreeMoveTo), { target: { value: 'seat:' + to } })
}
function transfer() {
  const data = new Map<string, string>()
  return {
    get types() {
      return [...data.keys()]
    },
    effectAllowed: '',
    dropEffect: '',
    getData: (type: string) => data.get(type) ?? '',
    setData: (type: string, id: string) => data.set(type, id),
  }
}
function dragStart(el: Element) {
  const data = transfer()
  fireEvent.dragStart(el, { dataTransfer: data })
  return data
}
const dragSeat = (id: string) => dragStart(row(id).querySelector('[draggable="true"]')!)
const dragTag = (id: string, marker: string) =>
  dragStart(within(row(id)).getByText(marker, { exact: false, selector: '.rt-org-grip' }))

describe('org forest operations', () => {
  it('enforces subtree depth in both the tree and the staging tray, rejects cycles and preserves session identity', () => {
    const d = team()
    d.seats.push(seat('four', 'worker'), seat('five', 'four'))
    const tree = fromDetail(d)
    expect(() => relocate(tree, 'manager', { kind: 'parent', id: 'five' })).toThrow()
    expect(() => relocate(tree, 'peer', { kind: 'parent', id: 'five' })).toThrow('orgTreeDepthLimit')
    const tray = removeSeat(tree, 'manager')
    expect(parkedCount(tray)).toBe(3)
    expect(() => topology(tray, d)).toThrow()
    const restored = relocate(tray, 'worker', { kind: 'parent', id: 'chief' })
    const promoted = relocate(restored, 'worker', { kind: 'leader' })
    expect(children(promoted, 'worker').map((s) => s.seatId)).toContain('chief')
    expect(validate(promoted)).toBeUndefined()
    expect(topology(promoted, d).seats.find((s) => s.seatId === 'chief')?.currentSessionId).toBe('rt-root-chief')
  })
  it('projects merge order and advances both binding revisions', () => {
    const b = projectBriefs(team().briefs, [{ id: 'brief-manager', target: 'chief', mode: 'merge' }])
    expect(b).toMatchObject([
      { ownerSeatId: 'chief', text: 'chief notes\n\nmanager notes', bindingRevision: 3, archived: false },
      { archived: true, bindingRevision: 3 },
    ])
  })
})

it('creates a multilevel team with copied seat settings and policy, inline names and row additions', async () => {
  const d = team()
  const { call, onCreated } = setup({
    mode: 'create',
    initialTitle: 'Demo',
    initialWorkspaceCwd: '/project',
    initialLeaderSeatId: 'chief',
    initialLeaderPolicy: { mode: 'balanced' },
    initialSeats: fromDetail(d).seats.map((s) => (s.seatId === 'manager' ? { ...s, brief: 'guide' } : s)),
  })
  expect(screen.getByRole('dialog', { name: l.newTeam })).toBeTruthy()
  expect(screen.getByText(l.copyTeamPolicyCarry.replace('{policy}', l.policyBalanced))).toBeTruthy()
  fireEvent.click(button(l.orgTreeRename + ' · worker'))
  const inputName = within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(inputName, { target: { value: 'Engineer' } })
  fireEvent.keyDown(inputName, { key: 'Enter', isComposing: true })
  expect(document.activeElement).toBe(inputName)
  fireEvent.keyDown(inputName, { key: 'Enter' })
  fireEvent.click(button(l.orgTreeAddChild + ' · Engineer'))
  fireEvent.click(within(screen.getByRole('group', { name: l.orgTreeAddChild })).getByText('+ ' + l.temporarySeat))
  fireEvent.click(button(l.create))
  await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
  const input = call.mock.calls.find(([k]) => k === 'createFederatedTeam')![1]
  expect(input).toMatchObject({ title: 'Demo', workspaceCwd: '/project', leaderSeatId: 'chief', leaderPolicy: { mode: 'balanced' } })
  expect(input.seats).toHaveLength(5)
  expect(input.seats).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ seatId: 'manager', brief: 'guide' }),
      expect.objectContaining({ seatId: 'worker', displayName: 'Engineer' }),
      expect.objectContaining({ parentSeatId: 'worker' }),
    ]),
  )
})
it('isolates unrelated drags and marks a descendant drop invalid, then reparents a seat with the custom MIME', async () => {
  setup()
  await screen.findByRole('button', { name: 'chief' })
  for (const type of ['text/plain', 'Files', mime.seat]) {
    const foreign = transfer()
    foreign.setData(type, 'manager')
    expect(fireEvent.dragOver(row('worker'), { dataTransfer: foreign })).toBe(true)
    fireEvent.drop(row('worker'), { dataTransfer: foreign })
  }
  const data = dragSeat('manager')
  expect(data.types).toEqual([mime.seat])
  fireEvent.dragOver(row('worker'), { dataTransfer: data })
  expect(row('worker').getAttribute('data-drop')).toBe('invalid')
  fireEvent.drop(row('worker'), { dataTransfer: data })
  expect(screen.getByRole('alert').textContent).toContain(l.orgTreeCycleReject)
  const valid = dragSeat('peer')
  fireEvent.drop(row('manager'), { dataTransfer: valid })
  expect(within(row('manager').parentElement!).getByRole('button', { name: 'peer' })).toBeTruthy()
})
it('blocks dragging a brief to a leaf on hover and drop without making a request', async () => {
  const { call } = setup()
  await screen.findByRole('button', { name: 'chief' })
  const data = dragTag('manager', l.orgTreeBriefTag)
  fireEvent.dragOver(row('worker'), { dataTransfer: data })
  expect(row('worker').dataset.drop).toBe('invalid')
  fireEvent.drop(row('worker'), { dataTransfer: data })
  expect(screen.getByRole('alert').textContent).toContain(l.orgTreeLeafBriefReject)
  expect(call.mock.calls.map((c) => c[0])).toEqual(['getFederatedTeam'])
})
it.each(['replace', 'merge'] as const)(
  'requires explicit %s for occupied briefs and passes both CAS stamps',
  async (mode) => {
    const { call } = setup()
    await screen.findByRole('button', { name: 'chief' })
    fireEvent.drop(row('chief'), { dataTransfer: dragTag('manager', l.orgTreeBriefTag) })
    const dialog = await screen.findByRole('dialog', { name: l.orgTreeBriefConflictTitle })
    expect(call).toHaveBeenCalledTimes(1)
    fireEvent.click(within(dialog).getByText(mode === 'merge' ? l.orgTreeBriefMerge : l.orgTreeBriefReplace))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'moveTeamAttachment',
        expect.objectContaining({
          kind: 'brief',
          change: {
            briefId: 'brief-manager',
            expectedHash: 'hash-manager',
            expectedBindingRevision: 1,
            targetSeatId: 'chief',
            expectedTargetHash: 'hash-chief',
            expectedTargetBindingRevision: 2,
            conflictMode: mode,
          },
        }),
      ),
    )
  },
)
it('confirms a schedule move with one-hop reporting and undoes the operation', async () => {
  const { call, onChanged } = setup()
  await screen.findByRole('button', { name: 'chief' })
  const data = dragTag('chief', 'daily')
  expect(data.types).toEqual([mime.schedule])
  fireEvent.drop(row('worker'), { dataTransfer: data })
  const dialog = within(screen.getByRole('dialog', { name: l.orgTreeMoveSchedule }))
  expect(call.mock.calls.some(([method]) => method === 'moveTeamAttachment')).toBe(false)
  const report = dialog.getByRole('checkbox', { name: l.scheduleReportOnce }) as HTMLInputElement
  expect(report.checked).toBe(false)
  fireEvent.click(report)
  fireEvent.click(dialog.getByText(l.orgTreeConfirmCommit))
  await waitFor(() =>
    expect(within(row('worker')).getByText('daily', { exact: false, selector: '.rt-org-grip' })).toBeTruthy(),
  )
  const input = call.mock.calls.find((c) => c[0] === 'moveTeamAttachment')![1]
  expect(input.change).toEqual({
    scheduleId: 'daily',
    fromSeatId: 'chief',
    toSeatId: 'worker',
    reportToParent: true,
    expectedBindingRevision: 4,
  })
  fireEvent.click(button(l.orgTreeUndo))
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2))
  expect(call).toHaveBeenCalledWith('undoTeamReorg', { runId: 'run', operationId: input.operationId })
})
it('requires an explicit orphan disposition and previews the exact topology before submitting', async () => {
  const { call } = setup()
  await screen.findByRole('button', { name: 'chief' })
  sendMove('worker', 'chief')
  expect((button(l.orgTreePreviewButton) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button(l.orgTreeOrphanArchive))
  await waitFor(() => expect((button(l.orgTreePreviewButton) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(button(l.orgTreePreviewButton))
  const confirm = await screen.findByRole('dialog', { name: l.orgTreePreviewTitle })
  expect(
    within(confirm).getByText(l.orgTreeDiffMoved.replace('{name}', 'worker').replace('{to}', 'chief')),
  ).toBeTruthy()
  expect(call.mock.calls.some((c) => c[0] === 'commitTeamReorg')).toBe(false)
  fireEvent.click(within(confirm).getByText(l.orgTreeConfirmCommit))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'commitTeamReorg',
      expect.objectContaining({
        expectedTopologyRevision: 3,
        briefs: [
          {
            briefId: 'brief-manager',
            expectedHash: 'hash-manager',
            expectedBindingRevision: 1,
            targetSeatId: null,
          },
        ],
      }),
    ),
  )
})
it('promotes by touch, preserves the other edges and submits the schedule follow choice from the preview', async () => {
  const { call } = setup()
  await screen.findByRole('button', { name: 'chief' })
  selectSeat('peer')
  fireEvent.click(within(row('peer')).getByText(l.orgTreeSetLeader))
  fireEvent.click(button(l.orgTreePreviewButton))
  const confirm = await screen.findByRole('dialog', { name: l.orgTreePreviewTitle })
  expect(
    within(confirm).getByText(l.orgTreeDiffPromoted.replace('{name}', 'peer').replace('{from}', 'chief')),
  ).toBeTruthy()
  expect(
    within(confirm).getByText(l.orgTreeDiffDemoted.replace('{name}', 'chief').replace('{to}', 'peer')),
  ).toBeTruthy()
  fireEvent.click(within(confirm).getByLabelText(l.orgTreeTransferLeaderSchedules))
  fireEvent.click(within(confirm).getByText(l.orgTreeConfirmCommit))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'commitTeamReorg',
      expect.objectContaining({
        transferLeaderSchedules: false,
        draft: expect.objectContaining({
          leaderSeatId: 'peer',
          seats: expect.arrayContaining([expect.objectContaining({ seatId: 'chief', parentSeatId: 'peer' })]),
        }),
      }),
    ),
  )
})
it.each(['busySeatIds', 'pendingApprovalSeatIds'] as const)('blocks all writes for %s', async (key) => {
  const d = team()
  d[key] = ['worker']
  const { call } = setup({}, d)
  await screen.findByRole('button', { name: 'chief' })
  expect(screen.getByRole('alert').textContent).toContain('worker')
  expect(row('chief').querySelector('[draggable="true"]')).toBeNull()
  fireEvent.click(button(l.orgTreePreviewButton))
  expect(call).toHaveBeenCalledTimes(1)
})

it('stages resource migration together with removal and requires an explicit new owner before preview', async () => {
  const d = team()
  d.schedules[0].ownerSeatId = 'peer'
  const { call } = setup({}, d)
  await screen.findByRole('button', { name: 'chief' })
  selectSeat('peer')
  fireEvent.click(within(row('peer')).getByText(l.orgTreeRemove))
  expect((button(l.orgTreePreviewButton) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button(l.orgTreeMoveSchedule + ' · daily'))
  fireEvent.change(screen.getByRole('combobox', { name: l.orgTreeMoveSchedule + ' · daily' }), {
    target: { value: 'seat:worker' },
  })
  fireEvent.click(button(l.orgTreeConfirmCommit))
  fireEvent.click(button(l.orgTreePreviewButton))
  const confirm = await screen.findByRole('dialog', { name: l.orgTreePreviewTitle })
  expect(call.mock.calls.some(([name]) => name === 'moveTeamAttachment')).toBe(false)
  fireEvent.click(within(confirm).getByText(l.orgTreeConfirmCommit))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'commitTeamReorg',
      expect.objectContaining({
        schedules: [{ scheduleId: 'daily', fromSeatId: 'peer', toSeatId: 'worker', expectedBindingRevision: 4, reportToParent: false }],
      }),
    ),
  )
})
it('discards an obsolete preview revision and reloads the latest server topology', async () => {
  const { call } = setup()
  await screen.findByRole('button', { name: 'chief' })
  sendMove('peer', 'manager')
  const refresh = call.getMockImplementation()!
  call.mockImplementation(async (method, input) =>
    method === 'previewTeamReorg' ? { revision: 4, busySeatIds: [] } : refresh(method, input),
  )
  fireEvent.click(button(l.orgTreePreviewButton))
  await screen.findByText(l.orgTreeRevisionConflict)
  expect(screen.queryByRole('dialog', { name: l.orgTreePreviewTitle })).toBeNull()
  expect(button(l.orgTreePreviewButton)).toHaveProperty('disabled', true)
  expect(within(row('manager').parentElement!).queryByRole('button', { name: 'peer' })).toBeNull()
  expect(call.mock.calls.filter(([m]) => m === 'commitTeamReorg')).toHaveLength(0)
})
it('allows more than 5 levels by default when maxDepth is null and shows drag errors in a floating overlay', async () => {
  const d = team()
  d.run.maxDepth = null
  d.seats.push(seat('four', 'worker'), seat('five', 'four'), seat('six', 'five'))
  const first = await liveTree(d, false)
  liveDrop(within(row('peer')).getByRole('button', { name: 'peer' }), row('six'))
  expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('6')
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(button(l.liveTreeDraftCancel))
  first.unmount()
  // Explicit custom maxDepth renders rejection inside the centered floating overlay (.rt-live-overlay-notice)
  const limited = team()
  limited.run.maxDepth = 5
  limited.seats.push(seat('four', 'worker'), seat('five', 'four'))
  await liveTree(limited, false)
  liveDrop(within(row('peer')).getByRole('button', { name: 'peer' }), row('five'))
  const overlay = document.querySelector<HTMLElement>('.rt-live-overlay-notice')
  expect(overlay).toBeTruthy()
  expect(overlay!.textContent).toContain(l.orgTreeDepthLimit.replace('{max}', '5'))
})
it('accepts a seat dropped on the lead target and rejects adding a sixth level', async () => {
  const d = team()
  d.seats.push(seat('four', 'worker'), seat('five', 'four'))
  setup({}, d)
  await screen.findByRole('button', { name: 'chief' })
  const data = dragSeat('peer')
  fireEvent.dragOver(row('five'), { dataTransfer: data })
  expect(row('five').dataset.drop).toBe('invalid')
  expect(screen.getByRole('alert').textContent).toContain(l.orgTreeDepthLimit.replace('{max}', '5'))
  fireEvent.dragEnd(row('peer').querySelector('[draggable="true"]')!)
  expect(screen.getByRole('alert').textContent).toContain(l.orgTreeDepthLimit.replace('{max}', '5'))
  const promote = dragSeat('four')
  fireEvent.drop(screen.getByText(l.orgTreeDropLeader), { dataTransfer: promote })
  expect(within(row('four')).getByText(l.orgTreeLeaderBadge)).toBeTruthy()
})

it('selects published roles for the lead and new reports and preserves a custom seat name', async () => {
  const { call, onCreated } = setup({
    mode: 'create',
    initialTitle: 'Demo',
    initialWorkspaceCwd: '/project',
    roles: [
      { id: 'draft', name: 'Draft', revision: null },
      { id: 'build', name: 'Engineer', revision: 1 },
      { id: 'review', name: 'Reviewer', revision: 2 },
    ],
  })
  expect(screen.queryByLabelText(l.orgTreeSelectLeader)).toBeNull()
  expect(screen.queryByLabelText('Initial permission')).toBeNull()
  expect(screen.queryByText(l.orgTreeToggleTray)).toBeNull()
  expect(screen.queryByText('+ Draft')).toBeNull()
  expect(screen.getByLabelText(l.agentMode)).toBeTruthy()
  expect((button(l.create) as HTMLButtonElement).disabled).toBe(true)
  const fields = document.querySelector('.rt-org-fields')!
  expect(Array.from(fields.children, field => field.querySelector('input,select'))).toEqual([
    screen.getByLabelText(l.teamName), screen.getByPlaceholderText('/workspace/project'), screen.getByLabelText(l.agentMode),
  ])
  const css = readFileSync('src/client/org-tree/org-tree.css', 'utf8')
  expect(css).toMatch(/\.rt-org-fields\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/)
  expect(document.querySelector('.rt-org-palette,.rt-org-node,.rt-org-tray')).toBeNull()
  expect(screen.queryByRole('searchbox')).toBeNull()
  fireEvent.click(button(l.addMember))
  fireEvent.click(button('+ Reviewer'))
  fireEvent.click(button('+ Engineer'))
  fireEvent.click(button('+ ' + l.temporarySeat))
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  const card = button('Reviewer').closest<HTMLElement>('[data-seat]')!
  expect(within(card).getByText(l.orgTreeLeaderBadge)).toBeTruthy()
  fireEvent.click(button('Reviewer'))
  expect(within(card).queryByRole('textbox', { name: l.orgTreeRename })).toBeNull()
  fireEvent.doubleClick(button('Reviewer'))
  expect(within(card).getByRole('textbox', { name: l.orgTreeRename })).toBe(document.activeElement)
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(within(card).queryByRole('textbox', { name: l.orgTreeRename })).toBeNull()
  fireEvent.click(button(l.orgTreeRename + ' · Reviewer'))
  const rename = within(card).getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(rename, { target: { value: 'Release captain' } })
  fireEvent.blur(rename)
  fireEvent.click(button(l.create))
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())
  const input = call.mock.calls.find(([m]) => m === 'createFederatedTeam')![1]
  expect(input.seats).toMatchObject([
    { roleId: 'review', displayName: 'Release captain' },
    { roleId: 'build', displayName: 'Engineer', parentSeatId: input.leaderSeatId },
    { roleId: null, parentSeatId: input.leaderSeatId },
  ])
})

it('opens a single attachment destination picker on demand and closes it after transfer', async () => {
  const { onChanged } = setup()
  await screen.findByRole('button', { name: 'chief' })
  const scheduleLabel = l.orgTreeMoveSchedule + ' · daily'
  const briefLabel = l.orgTreeMoveBrief + ' · ' + l.orgTreeBriefTag + ' · manager'
  expect(within(row('chief')).queryByRole('combobox')).toBeNull()
  expect(within(row('manager')).queryByRole('combobox')).toBeNull()
  fireEvent.click(button(briefLabel))
  const picker = within(row('manager')).getByRole('combobox', { name: briefLabel })
  expect((within(picker).getByRole('option', { name: 'worker' }) as HTMLOptionElement).disabled).toBe(true)
  fireEvent.click(button(scheduleLabel))
  expect(screen.queryByRole('combobox', { name: briefLabel })).toBeNull()
  const move = screen.getByRole('combobox', { name: scheduleLabel })
  fireEvent.change(move, { target: { value: 'seat:worker' } })
  fireEvent.click(button(l.orgTreeConfirmCommit))
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
  expect(
    within(row('worker')).getByRole('button', { name: scheduleLabel }).getAttribute('aria-expanded'),
  ).toBe('false')
  expect(screen.queryByRole('combobox', { name: scheduleLabel })).toBeNull()
})

it('preserves the rejection on Chrome’s final dragleave without a drop, and clears it when the user leaves or edits', async () => {
  const { call } = setup()
  await screen.findByRole('button', { name: 'chief' })
  const grip = within(row('manager')).getByText(l.orgTreeBriefTag, { exact: false, selector: '.rt-org-grip' })
  const hit = vi.fn((): Element => row('worker'))
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { value: hit, configurable: true })
  try {
    const drag = dragStart(grip)
    fireEvent.dragOver(row('worker'), { dataTransfer: drag })
    expect(drag.dropEffect).toBe('none')
    fireEvent.dragLeave(row('worker'), { dataTransfer: drag })
    fireEvent.dragEnd(grip, { dataTransfer: drag })
    expect(screen.getByRole('alert').textContent).toBe(l.orgTreeLeafBriefReject)
    fireEvent.click(within(row('manager')).getByRole('button', { name: l.orgTreeMoreActions }))
    expect(screen.queryByRole('alert')).toBeNull()

    const second = dragStart(grip)
    fireEvent.dragOver(row('worker'), { dataTransfer: second })
    hit.mockReturnValue(document.body)
    fireEvent.dragLeave(row('worker'), { dataTransfer: second })
    fireEvent.dragEnd(grip, { dataTransfer: second })
    expect(screen.queryByRole('alert')).toBeNull()

    const third = dragStart(grip)
    fireEvent.dragOver(row('worker'), { dataTransfer: third })
    fireEvent.dragOver(row('chief'), { dataTransfer: third })
    fireEvent.dragEnd(grip, { dataTransfer: third })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(call).toHaveBeenCalledTimes(1)
  } finally {
    if (original) Object.defineProperty(document, 'elementFromPoint', original)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('shows only applicable drop zones and keeps the staging tray open while it contains a seat', async () => {
  setup()
  await screen.findByRole('button', { name: 'chief' })
  expect(screen.queryByText(l.orgTreeDropLeader)).toBeNull()
  const target = () => document.querySelector('.rt-org-tray .rt-org-target')
  expect(target()).toBeNull()
  fireEvent.click(button(l.orgTreeToggleTray))
  expect(target()).toBeTruthy()
  fireEvent.click(button(l.orgTreeToggleTray))
  const tag = dragTag('chief', 'daily')
  expect(target()).toBeNull()
  expect(screen.queryByText(l.orgTreeDropLeader)).toBeNull()
  fireEvent.dragEnd(row('chief').querySelector('.rt-org-grip')!, { dataTransfer: tag })
  dragSeat('chief')
  expect(screen.queryByText(l.orgTreeDropLeader)).toBeNull()
  expect(target()).toBeTruthy()
  fireEvent.dragEnd(row('chief').querySelector('.rt-org-handle')!)
  const data = dragSeat('peer')
  expect(screen.getByText(l.orgTreeDropLeader)).toBeTruthy()
  fireEvent.drop(target()!, { dataTransfer: data })
  expect(screen.queryByText(l.orgTreeDropLeader)).toBeNull()
  expect(target()).toBeTruthy()
  expect(screen.getByText(l.orgTreeStagingBlocked.replace('{n}', '1'))).toBeTruthy()
  sendMove('peer', 'chief')
  expect(target()).toBeNull()
})

async function liveTree(d = team(), mobile = true) {
  const f = setup({}, d, { mobile, roles: [{ id: 'engineer', name: 'Engineer', revision: 1 }] })
  if (!mobile) fireEvent.click(button(l.orgTreeExpandMemberTree))
  await screen.findAllByRole('button', { name: l.groupBriefTab })
  return f
}
const liveDrop = (source: HTMLElement, destination: HTMLElement) => {
  const dataTransfer = dragStart(source)
  fireEvent.dragOver(destination, { dataTransfer })
  fireEvent.drop(destination, { dataTransfer })
  fireEvent.dragEnd(source, { dataTransfer })
}

describe('live member tree', () => {
  it('uses host theme colors for the draft confirmation button and its hover state', () => {
    const css = readFileSync('src/client/org-tree/org-tree.css', 'utf8')
    expect(css).not.toMatch(/--dsw-alias-text-|--dsw-alias-state-error(?!-)/)
    const primary = css.match(/\.rt-live-draft > button\[data-primary=true\]\s*\{([^}]+)\}/)?.[1]
    expect(primary).toContain('background: var(--dsw-alias-button-primary-fill')
    expect(primary).toContain('color: var(--dsw-alias-label-primary-foreground')
    expect(css).toMatch(/\.rt-live-draft > button\[data-primary=true\]:hover:not\(:disabled\)\s*\{\s*background: var\(--dsw-alias-button-primary-hover/)
  })

  it('hides the member strip scrollbar while allowing scrolling and dims unfocused pills when the tree opens', () => {
    const css = readFileSync('src/client/org-tree/org-tree.css', 'utf8')
    expect(css).toMatch(/\.rt-live-strip\s*\{[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;/)
    expect(css).toMatch(/\.rt-live-strip::-webkit-scrollbar\s*\{\s*display:\s*none;/)
    expect(css).toMatch(/\.rt-live-bar\[data-open=true\] \.rt-live-pill\s*\{\s*opacity:\s*0\.34;/)
    expect(css).toMatch(/\.rt-live-bar\[data-open=true\] \.rt-live-strip:hover \.rt-live-pill\s*\{\s*opacity:\s*0\.85;/)
    expect(css).toMatch(/\.rt-live-pill\[data-linked-hover=true\]/)
    expect(css).toMatch(/\.rt-live-row\[data-linked-hover=true\]/)
    expect(css).toMatch(/\.rt-live-name\s*\{[^}]*flex:\s*0 0 auto;/)
    expect(css).toMatch(/\.rt-live-chip-wrap\s*\{[^}]*flex:\s*0 1 auto;/)
  })

  it('links hover and active selection bidirectionally between the top strip and the member tree', async () => {
    setup({}, team(), { target: 'chief' })
    const trigger = button(l.orgTreeExpandMemberTree)
    fireEvent.click(trigger)
    await screen.findByRole('list', { name: l.members })
    const strip = document.querySelector<HTMLElement>('.rt-live-strip')!
    const chiefPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="chief"]')!
    const peerPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="peer"]')!
    const workerPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="worker"]')!
    const chiefRow = row('chief').querySelector<HTMLElement>('.rt-live-row')!
    const peerRow = row('peer').querySelector<HTMLElement>('.rt-live-row')!
    const workerRow = row('worker').querySelector<HTMLElement>('.rt-live-row')!

    expect(chiefPill.getAttribute('aria-pressed')).toBe('true')
    expect(chiefRow.getAttribute('data-selected')).toBe('true')
    expect(chiefRow.querySelector('.rt-live-name')?.getAttribute('aria-pressed')).toBe('true')

    fireEvent.mouseEnter(peerPill)
    expect(peerRow.getAttribute('data-linked-hover')).toBe('true')
    expect(peerPill.hasAttribute('data-linked-hover')).toBe(false)
    expect(workerRow.hasAttribute('data-linked-hover')).toBe(false)

    fireEvent.mouseLeave(peerPill)
    expect(peerRow.hasAttribute('data-linked-hover')).toBe(false)

    fireEvent.mouseEnter(workerRow)
    expect(workerPill.getAttribute('data-linked-hover')).toBe('true')
    expect(workerRow.hasAttribute('data-linked-hover')).toBe(false)
    expect(peerPill.hasAttribute('data-linked-hover')).toBe(false)

    fireEvent.mouseLeave(workerRow)
    expect(workerPill.hasAttribute('data-linked-hover')).toBe(false)
  })

  it('recenters the active pill in the top strip after tree hover ends or the panel closes', async () => {
    setup({}, team(), { target: 'chief' })
    const trigger = button(l.orgTreeExpandMemberTree)
    const strip = document.querySelector<HTMLElement>('.rt-live-strip')!
    const chiefPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="chief"]')!
    const workerPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="worker"]')!

    const chiefScroll = vi.fn()
    const workerScroll = vi.fn()
    chiefPill.scrollIntoView = chiefScroll
    workerPill.scrollIntoView = workerScroll

    fireEvent.click(trigger)
    await screen.findByRole('list', { name: l.members })
    const workerRow = row('worker').querySelector<HTMLElement>('.rt-live-row')!
    chiefScroll.mockClear()

    // Hovering a distant tree row scrolls the strip toward that row's pill.
    fireEvent.mouseEnter(workerRow)
    expect(workerScroll).toHaveBeenCalledTimes(1)
    expect(chiefScroll).not.toHaveBeenCalled()

    // Leaving the tree row immediately brings the active pill back into view.
    fireEvent.mouseLeave(workerRow)
    expect(chiefScroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest', inline: 'nearest' }))

    // Hovering again and closing the panel with Escape also restores the active pill.
    chiefScroll.mockClear()
    fireEvent.mouseEnter(workerRow)
    fireEvent.keyDown(trigger.closest('.rt-live-tree')!, { key: 'Escape' })
    expect(chiefScroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest', inline: 'nearest' }))
  })

  it('recenters the active pill after manual strip scrolling on mouse leave or touch release without fighting active hover', async () => {
    vi.useFakeTimers()
    try {
      const resizeCallbacks: ResizeObserverCallback[] = []
      class FakeResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver)

      setup({}, team(), { target: 'chief' })
      const strip = document.querySelector<HTMLElement>('.rt-live-strip')!
      const chiefPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="chief"]')!
      const peerPill = strip.querySelector<HTMLButtonElement>('.rt-live-pill[data-seat="peer"]')!

      Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 220 })
      Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 })
      Object.defineProperty(chiefPill, 'offsetLeft', { configurable: true, value: 10 })
      Object.defineProperty(chiefPill, 'offsetWidth', { configurable: true, value: 90 })
      const scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
        if (typeof opts === 'object' && typeof opts?.left === 'number') strip.scrollLeft = opts.left
      })
      strip.scrollTo = scrollTo as typeof strip.scrollTo

      // While pointer is hovering inside the strip to browse/click another seat, do not steal scroll.
      fireEvent.mouseEnter(strip)
      strip.scrollLeft = 420
      fireEvent.scroll(strip)
      fireEvent.mouseEnter(peerPill)
      fireEvent.mouseLeave(peerPill, { relatedTarget: strip })
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      expect(scrollTo).not.toHaveBeenCalled()
      expect(strip.scrollLeft).toBe(420)

      // Leaving the strip immediately scrolls the active pill back into the visible range.
      fireEvent.mouseLeave(strip)
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 0 }))
      expect(strip.scrollLeft).toBe(0)

      // Touch swipe: do not recenter mid-swipe; smoothly recenter after touchend settles.
      scrollTo.mockClear()
      fireEvent.touchStart(strip)
      strip.scrollLeft = 460
      fireEvent.scroll(strip)
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      expect(scrollTo).not.toHaveBeenCalled()

      fireEvent.touchEnd(strip)
      await act(async () => {
        vi.advanceTimersByTime(349)
      })
      expect(scrollTo).not.toHaveBeenCalled()
      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 0 }))
      expect(strip.scrollLeft).toBe(0)

      // Resizing the strip while not browsing keeps the active pill visible.
      scrollTo.mockClear()
      strip.scrollLeft = 300
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver)
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 0 }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows Stop team only inside the expanded member panel header when active and running, never in the collapsed strip, and requires confirmation', async () => {
    const runningMap = new Map([['rt-root-worker', { running: true, completionUnread: false }]])
    const idleMap = new Map([['rt-root-worker', { running: false, completionUnread: false }]])
    const makeStatus = (map: Map<string, { running: boolean; completionUnread: boolean }>) => ({
      subscribe: () => () => {},
      getSnapshot: () => map,
    }) as unknown as Ui['sessionStatus']

    // 1. Active & running: collapsed top strip must NEVER show Stop team.
    const runningCtx = setup({}, team(), { target: 'chief', teamTitle: 'Alpha Squad' }, makeStatus(runningMap))
    const bar = document.querySelector<HTMLElement>('.rt-live-bar')!
    expect(within(bar).queryByRole('button', { name: l.stopTeam })).toBeNull()
    expect(screen.queryByRole('button', { name: l.stopTeam })).toBeNull()

    // Expand member tree -> Stop team appears in panel header.
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })
    expect(within(bar).queryByRole('button', { name: l.stopTeam })).toBeNull()
    const header = document.querySelector<HTMLElement>('.rt-live-panel header')!
    const stopBtn = within(header).getByRole('button', { name: l.stopTeam })
    expect(stopBtn).toBeTruthy()

    // Clicking Stop team opens confirmation dialog; Cancel does NOT call interruptTeam.
    fireEvent.click(stopBtn)
    const dialog = screen.getByRole('dialog', { name: l.stopTeamConfirmTitle })
    expect(within(dialog).getByText(l.stopTeamConfirmHint.replace('{name}', 'Alpha Squad'))).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: l.cancel }))
    expect(screen.queryByRole('dialog', { name: l.stopTeamConfirmTitle })).toBeNull()
    expect(runningCtx.call).not.toHaveBeenCalledWith('interruptTeam', expect.anything())

    // Re-open and confirm -> calls interruptTeam({ runId }) and closes dialog.
    fireEvent.click(stopBtn)
    const confirmDialog = screen.getByRole('dialog', { name: l.stopTeamConfirmTitle })
    fireEvent.click(within(confirmDialog).getByRole('button', { name: l.stopTeam }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: l.stopTeamConfirmTitle })).toBeNull())
    expect(runningCtx.call).toHaveBeenCalledWith('interruptTeam', {
      runId: expect.getState().currentTestName,
    })
    expect(runningCtx.onChanged).toHaveBeenCalled()
    runningCtx.unmount()

    // 2. Idle team: Stop team stays hidden even when expanded.
    const idleCtx = setup({}, team(), { target: 'chief', teamTitle: 'Idle Squad' }, makeStatus(idleMap))
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })
    expect(screen.queryByRole('button', { name: l.stopTeam })).toBeNull()
    idleCtx.unmount()

    // 3. Archived team: Stop team stays hidden even if status map reports running.
    const archivedDetail = team()
    archivedDetail.meta.status = 'archived'
    const archivedCtx = setup({}, archivedDetail, { active: false, target: 'chief' }, makeStatus(runningMap))
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })
    expect(screen.queryByRole('button', { name: l.stopTeam })).toBeNull()
    archivedCtx.unmount()

    // 4. Mobile member panel: Stop team also appears when active and running.
    const mobileCtx = setup({}, team(), { mobile: true, target: 'chief', teamTitle: 'Mobile Squad' }, makeStatus(runningMap))
    await screen.findByRole('list', { name: l.members })
    expect(within(document.querySelector<HTMLElement>('.rt-live-panel header')!).getByRole('button', { name: l.stopTeam })).toBeTruthy()
    mobileCtx.unmount()
  })

  it('exposes a unified seat actions menu button on each expanded tree row and keeps it clickable while busy', async () => {
    const busyDetail = team()
    busyDetail.busySeatIds = ['worker']
    const openContext = vi.fn()
    setup({}, busyDetail, { target: 'chief', openContext })
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })
    const workerRow = row('worker')
    const moreBtn = within(workerRow).getByRole('button', { name: `${l.moreActions} · worker` })
    fireEvent.click(moreBtn)
    expect(openContext).toHaveBeenCalledTimes(1)
    expect(openContext).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ seatId: 'worker' }))
    // Must not trigger busy reorg error notice when opening seat actions (e.g. to stop current turn).
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('opens on hover, selects a member and closes when the pointer leaves', async () => {
    const { select, call } = setup({}, team(), {})
    const trigger = button(l.orgTreeExpandMemberTree)
    const bar = trigger.closest('.rt-live-bar')!
    expect(bar.hasAttribute('data-open')).toBe(false)
    expect(trigger.firstElementChild?.matches('svg.rt-live-chevron')).toBe(true)
    expect(within(trigger).queryByText(l.liveTreeHoverHint)).toBeNull()
    expect(call).not.toHaveBeenCalled()
    fireEvent.mouseEnter(trigger)
    const list = await screen.findByRole('list', { name: l.members })
    expect(bar.getAttribute('data-open')).toBe('true')
    expect(screen.getByText(l.liveTreeDragHint).parentElement).toBe(list.closest('section')?.querySelector('header'))
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(within(list).getByRole('button', { name: 'worker' }))
    expect(select).toHaveBeenCalledWith('worker')
    fireEvent.mouseLeave(trigger.closest('.rt-live-tree')!)
    await waitFor(() => expect(screen.queryByRole('list', { name: l.members })).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(bar.hasAttribute('data-open')).toBe(false)
  })
  it('delays hover by region, suppresses reopening after selection and forwards the pill context menu', async () => {
    vi.useFakeTimers()
    try {
      const openContext = vi.fn()
      const { select } = setup({}, team(), { openContext })
      const trigger = button(l.orgTreeExpandMemberTree)
      const strip = document.querySelector<HTMLElement>('.rt-live-strip')!
      const pill = within(strip).getByRole('button', { name: 'peer' })
      const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms) }) }
      fireEvent.mouseEnter(strip)
      await advance(349)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      await advance(1)
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      fireEvent.click(pill)
      expect(select).toHaveBeenCalledWith('peer')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      fireEvent.mouseEnter(strip)
      await advance(350)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      fireEvent.contextMenu(pill)
      expect(openContext).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ seatId: 'peer' }))
      fireEvent.mouseEnter(trigger)
      await advance(139)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      await advance(1)
      fireEvent.click(within(row('worker')).getByRole('button', { name: 'worker' }))
      expect(select).toHaveBeenCalledWith('worker')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      fireEvent.mouseLeave(strip.closest('.rt-live-tree')!)
      fireEvent.mouseEnter(strip)
      await advance(350)
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
    } finally { vi.useRealTimers() }
  })
  it('omits the drag hint for an archived team', async () => {
    const detail = team()
    detail.meta.status = 'archived'
    setup({}, detail, { active: false })
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findAllByRole('button', { name: l.groupBriefTab })
    expect(screen.queryByText(l.liveTreeDragHint)).toBeNull()
  })
  it.each([
    { kind: 'charter', seatId: 'chief', dirty: false },
    { kind: 'group', seatId: 'manager', dirty: false },
    { kind: 'group', seatId: 'manager', dirty: true },
  ] as const)('opens the $kind brief from the desktop tree (draft: $dirty)', async ({ kind, seatId, dirty }) => {
    vi.stubGlobal('AnimationEvent', Event)
    const d = team()
    d.charter = { runId: 'run', text: 'Charter contents', hash: 'charter', revision: 1, updatedAt: at, updatedBy: 'user' }
    if (!dirty) d.busySeatIds = ['worker']
    const onOpenBrief = vi.fn()
    const { select } = setup({}, d, { mobile: false, onOpenBrief })
    const trigger = button(l.orgTreeExpandMemberTree)
    fireEvent.mouseEnter(trigger)
    await screen.findByRole('button', { name: l.charterTab })
    if (dirty) liveDrop(button('peer'), row('manager'))
    const chip = within(row(seatId)).getByRole('button', { name: kind === 'charter' ? l.charterTab : l.groupBriefTab })
    const panel = chip.closest('.rt-live-panel')!
    fireEvent.mouseEnter(chip)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    pointer(chip, 'pointerdown', 10)
    pointer(window, 'pointerup', 10)
    fireEvent.click(chip)
    expect(onOpenBrief.mock.calls).toEqual([[kind === 'charter' ? { kind } : { kind, seatId }]])
    expect(select).not.toHaveBeenCalled()
    expect(panel.querySelector('.rt-live-tooltip')).toBeNull()
    expect(panel.getAttribute('data-open')).toBe(String(dirty))
    expect(trigger.getAttribute('aria-expanded')).toBe(String(dirty))
    if (dirty) {
      expect(row('peer').dataset.parentSeat).toBe('manager')
      fireEvent.click(button(l.liveTreeDraftCancel))
    }
  })
  it('opens from keyboard focus and returns focus to the closed trigger on Escape', async () => {
    setup({}, team(), {})
    const trigger = button(l.orgTreeExpandMemberTree)
    act(() => trigger.focus())
    const worker = within(await screen.findByRole('list', { name: l.members })).getByRole('button', { name: 'worker' })
    act(() => worker.focus())
    fireEvent.keyDown(worker, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
  it('stages repeated moves and writes one atomic reorganization', async () => {
    const { call } = await liveTree()
    liveDrop(button('peer'), row('manager'))
    const footer = screen.getByRole('group', { name: l.liveTreeDraftPending })
    expect(footer).toBe(footer.closest('.rt-live-panel')?.lastElementChild)
    expect(footer.closest('.rt-live-scroll')).toBeNull()
    expect(Array.from(footer.children, el => el.textContent)).toEqual([
      l.liveTreeDraftConfirm, l.liveTreeDraftCancel, l.liveTreeDraftPending,
    ])
    liveDrop(within(row('chief')).getByRole('button', { name: 'daily' }), row('worker'))
    liveDrop(within(row('worker')).getByRole('button', { name: 'daily' }), row('peer'))
    expect(call.mock.calls.map(([m]) => m)).toEqual(['getFederatedTeam'])
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await screen.findByText(l.saved)
    const writes = call.mock.calls.filter(([m]) => m === 'commitTeamReorg')
    expect(writes).toHaveLength(1)
    expect(writes[0][1]).toMatchObject({
      draft: {
        seats: expect.arrayContaining([expect.objectContaining({ seatId: 'peer', parentSeatId: 'manager' })]),
      },
      schedules: [{ scheduleId: 'daily', fromSeatId: 'chief', toSeatId: 'peer', expectedBindingRevision: 4 }],
      briefs: [],
    })
    expect(call.mock.calls.filter(([m]) => m === 'previewTeamReorg')).toHaveLength(1)
    expect(call.mock.calls.some(([m]) => m === 'moveTeamAttachment')).toBe(false)
    expect(screen.queryByRole('button', { name: l.orgTreeUndo })).toBeNull()
  })
  it.each([false, true])('reminds on each outside press without consuming it (reduced motion: %s)', async reduced => {
    vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
    const view = await liveTree(team(), false)
    liveDrop(button('peer'), row('manager'))
    const confirm = button(l.liveTreeDraftConfirm)
    expect(confirm.dataset.primary).toBe('true')
    const footer = confirm.closest('footer')!
    const cancel = vi.fn()
    const animate = vi.fn(() => ({ cancel }))
    Object.defineProperty(footer, 'animate', { value: animate })
    const switchTeam = vi.fn()
    render(<button onClick={switchTeam}>Other team</button>)
    const outside = button('Other team')
    fireEvent.pointerDown(row('manager'))
    expect(animate).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++) {
      expect(fireEvent.pointerDown(outside)).toBe(true)
      fireEvent.click(outside)
    }
    expect(switchTeam).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(animate).toHaveBeenCalledTimes(2)
    const [frames, timing] = vi.mocked(footer.animate).mock.calls[1]
    expect(frames).toHaveProperty('backgroundColor')
    expect('transform' in frames!).toBe(!reduced)
    expect(timing).toMatchObject({ duration: 360 })
    view.unmount()
    fireEvent.pointerDown(outside)
    expect(animate).toHaveBeenCalledTimes(2)
  })
  it('keeps a dirty tree open on leave and restores it after switching teams', async () => {
    const first = await liveTree(team(), false)
    liveDrop(button('peer'), row('manager'))
    fireEvent.mouseLeave(row('chief').closest('.rt-live-tree')!)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260))
    })
    expect(button(l.liveTreeDraftConfirm)).toBeTruthy()
    first.unmount()
    const second = setup({}, team(), { runId: 'unrelated', mobile: false })
    expect(screen.queryByRole('list', { name: l.members })).toBeNull()
    second.unmount()
    setup({}, team(), { mobile: false })
    await screen.findAllByRole('button', { name: l.groupBriefTab })
    expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('2')
    fireEvent.click(button(l.liveTreeDraftCancel))
    expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('1')
  })
  it('keeps an orphan visible and confirms archiving in a single footer', async () => {
    const { call } = await liveTree()
    liveDrop(within(row('worker')).getByRole('button', { name: 'worker' }), row('chief'))
    const chip = within(row('manager')).getByRole('button', { name: l.groupBriefTab })
    expect(chip.dataset.orphanWarning).toBe('true')
    fireEvent.mouseEnter(chip)
    expect(screen.getByRole('tooltip').textContent).toContain(l.liveTreeOrphanBriefLoss.replace('{names}', 'manager'))
    expect(screen.queryByRole('group', { name: l.orgTreePreviewTitle })).toBeNull()
    liveDrop(button('worker'), row('manager'))
    expect(chip.hasAttribute('data-orphan-warning')).toBe(false)
    liveDrop(button('worker'), row('chief'))
    const footer = screen.getByRole('group', { name: l.liveTreeDraftPending })
    expect(within(footer).getByText(l.liveTreeOrphanBriefLoss.replace('{names}', 'manager'))).toBeTruthy()
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'commitTeamReorg',
        expect.objectContaining({
          briefs: [expect.objectContaining({ briefId: 'brief-manager', targetSeatId: null })],
        }),
      ),
    )
  })
  it('blocks structural edits on busy seats while allowing idle seat edits, chat selection and reading attachment previews', async () => {
    const d = team()
    d.busySeatIds = ['worker']
    Object.assign(d.schedules[0], {
      title: 'Morning review',
      prompt: 'Check yesterday’s deliveries',
      timingSummary: '09:00 UTC',
    })
    const { call, select } = await liveTree(d)
    expect(screen.queryByText(l.liveTreeBusyNotice)).toBeNull()
    const worker = button('worker')
    pointer(worker, 'pointerdown', 10)
    pointer(window, 'pointermove', 15)
    pointer(window, 'pointerup', 15)
    fireEvent.click(worker)
    expect(select).toHaveBeenCalledWith('worker')
    expect(screen.queryByText(l.liveTreeBusyNotice)).toBeNull()
    const brief = within(row('manager')).getByRole('button', { name: l.groupBriefTab })
    fireEvent.mouseEnter(brief)
    expect(screen.getByRole('tooltip').textContent).toContain('manager notes')
    fireEvent.mouseLeave(brief.parentElement!)
    fireEvent.focus(within(row('chief')).getByRole('button', { name: 'Morning review' }))
    for (const text of [
      'Morning review',
      '09:00 UTC',
      'Check yesterday’s deliveries',
      l.active,
      l.liveTreePreviewSchedule,
    ])
      expect(screen.getByRole('tooltip').textContent).toContain(text)
    expect(screen.queryByText(l.liveTreeBusyNotice)).toBeNull()
    // Removing a busy seat via mobile menu is still blocked with a targeted busy notice.
    fireEvent.click(button(l.orgTreeMoreActions + ' · worker'))
    fireEvent.click(within(screen.getByRole('group', { name: l.orgTreeMoreActions })).getByRole('button', { name: l.orgTreeRemove }))
    expect(screen.getByRole('alert').closest('.rt-live-overlay-notice')).toBeTruthy()
    expect(call).toHaveBeenCalledTimes(1)
  })
  it('shows a timed busy notice only for locally blocked busy seats while allowing idle seats to add and rename', async () => {
    const d = team()
    d.pendingApprovalSeatIds = ['chief']
    const { call, select } = await liveTree(d, false)
    const chief = button('chief'), schedule = button('daily')
    const notice = () => document.querySelector('.rt-live-overlay-notice')?.textContent
    vi.useFakeTimers()
    try {
      // Keep pointer inside the tree so closing the inline rename picker doesn't auto-collapse the panel.
      fireEvent.mouseEnter(chief.closest('.rt-live-tree')!)
      // Idle seat (worker) can still open add-child and inline rename even while chief is awaiting approval.
      fireEvent.click(button(l.orgTreeAddChild + ' · worker'))
      expect(notice()).toBeUndefined()
      fireEvent.click(button(l.orgTreeRename + ' · worker'))
      expect(within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })).toBeTruthy()
      fireEvent.keyDown(within(row('worker')).getByRole('textbox', { name: l.orgTreeRename }), { key: 'Escape' })

      // Moving a schedule owned by busy chief is locally blocked with timed notice.
      fireEvent.click(schedule)
      expect(notice()).toBe(l.orgTreeBusyBanner.replace('{names}', 'chief'))
      expect(screen.queryByRole('combobox')).toBeNull()
      act(() => vi.advanceTimersByTime(2599))
      expect(notice()).toBe(l.orgTreeBusyBanner.replace('{names}', 'chief'))
      act(() => vi.advanceTimersByTime(1))
      expect(notice()).toBeUndefined()

      // Dragging busy chief or chief's schedule is blocked with timed notice.
      for (const source of [chief, schedule]) {
        pointer(source, 'pointerdown', 10)
        pointer(window, 'pointermove', 15)
        expect(notice()).toBeUndefined()
        pointer(window, 'pointermove', 16)
        expect(notice()).toBe(l.orgTreeBusyBanner.replace('{names}', 'chief'))
        expect(document.querySelector('.rt-live-ghost')).toBeNull()
        pointer(window, 'pointerup', 16)
        fireEvent.click(source)
        expect(select).not.toHaveBeenCalled()
        expect(notice()).toBe(l.orgTreeBusyBanner.replace('{names}', 'chief'))
        act(() => vi.advanceTimersByTime(2600))
      }
      expect(fireEvent.dragStart(schedule)).toBe(false)
      expect(notice()).toBe(l.orgTreeBusyBanner.replace('{names}', 'chief'))
      expect(screen.queryByText(l.liveTreeDraftConfirm)).toBeNull()
      expect(call.mock.calls.every(([method]) => method === 'getFederatedTeam')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('jumps directly to the first pending-approval seat from the top badge and displays per-row live delegation status', async () => {
    const d = team()
    d.pendingApprovalSeatIds = ['worker']
    d.activeDelegations = [
      {
        delegationId: 'del-1',
        fromSeatId: 'manager',
        toSeatId: 'worker',
        summary: 'Patch auth handler',
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        independent: false,
        scopes: ['src/auth.ts'],
        settledBuffered: false,
        waitingUser: true,
      },
      {
        delegationId: 'del-2',
        fromSeatId: 'manager',
        toSeatId: 'peer',
        summary: 'Draft changelog',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        independent: false,
        scopes: [],
        settledBuffered: true,
        waitingUser: false,
      },
    ]
    const { select } = setup({}, d, {
      target: 'chief',
      activeDelegations: d.activeDelegations,
      pendingApprovalSeatIds: d.pendingApprovalSeatIds,
    })

    // Top bar approval jump button directly selects the seat awaiting approval.
    const jumpBtn = screen.getByRole('button', { name: new RegExp(l.liveTreeApprovalCount.replace('{n}', '1')) })
    fireEvent.click(jumpBtn)
    expect(select).toHaveBeenCalledWith('worker')

    // Expanded tree shows per-row live status badges (Needs you ->, Delivered · waiting, Waiting 1/2).
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })
    expect(within(row('manager')).getByText(l.liveTreeStatusWaitingReports.replace('{done}', '1').replace('{total}', '2'))).toBeTruthy()
    expect(within(row('peer')).getByText(l.liveTreeStatusBuffered)).toBeTruthy()
    const rowJump = within(row('worker')).getByRole('button', { name: l.liveTreeStatusApprovalJump })
    select.mockClear()
    fireEvent.click(rowJump)
    expect(select).toHaveBeenCalledWith('worker')
  })

  it('supports in-place role swap with preview notice and commits updated roleId while blocking busy seat role swap', async () => {
    const d = team()
    d.busySeatIds = ['peer']
    const roles = [
      { id: 'coder', name: 'Coder', revision: 1 },
      { id: 'reviewer', name: 'Reviewer', revision: 1 },
    ]
    const { call } = setup({ roles }, d, { target: 'chief', roles })
    fireEvent.click(button(l.orgTreeExpandMemberTree))
    await screen.findByRole('list', { name: l.members })

    // Busy seat cannot swap role.
    fireEvent.click(button(l.orgTreeChangeRole + ' · peer'))
    expect(screen.getByRole('alert').textContent).toContain('peer')

    // Idle seat can swap role in place even while peer is busy.
    fireEvent.click(button(l.orgTreeChangeRole + ' · worker'))
    const picker = within(screen.getByRole('group', { name: l.orgTreeChangeRole }))
    fireEvent.click(picker.getByRole('button', { name: /Reviewer/ }))
    expect(
      screen.getByText(
        l.liveTreeRoleChangedNotice
          .replace('{name}', 'worker')
          .replace('{from}', l.temporarySeat)
          .replace('{to}', 'Reviewer'),
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: l.liveTreeDraftConfirm }))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'commitTeamReorg',
        expect.objectContaining({
          draft: expect.objectContaining({
            seats: expect.arrayContaining([expect.objectContaining({ seatId: 'worker', roleId: 'reviewer' })]),
          }),
        }),
      ),
    )
  })

})

it.each([false, true])(
  'renders the roster in tree order before detail arrives, then animates only reparenting (reduced motion: %s)',
  async (reduced) => {
    const originals = {
      animate: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate'),
      match: Object.getOwnPropertyDescriptor(window, 'matchMedia'),
    }
    const animate = vi.fn(() => ({ cancel: vi.fn() }))
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true })
    Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: reduced }), configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // Even if the first detail response changes measured geometry, it is a baseline, not an edit.
      const top = this.dataset.seat && document.querySelector('[data-flip-id="schedule:daily"]') ? 4 : 0
      return { left: Number(this.style.getPropertyValue('--rt-depth')) * 16, top } as DOMRect
    })
    try {
      const detail = team()
      // The roster is not in DFS order: the grandchild appears after its parent's sibling.
      detail.seats = ['chief', 'manager', 'peer', 'worker'].map(id => detail.seats.find(s => s.seatId === id)!)
      const { call } = setup({}, detail, { mobile: false })
      const response = deferred<Detail>()
      call.mockImplementationOnce(() => response.promise)
      fireEvent.mouseEnter(button(l.orgTreeExpandMemberTree))
      const list = await screen.findByRole('list', { name: l.members })
      const layout = () => Array.from(list.children, element => {
        const seat = element as HTMLElement
        return [seat.dataset.seat, seat.style.getPropertyValue('--rt-depth')]
      })
      const expected = [['chief', '0'], ['manager', '1'], ['worker', '2'], ['peer', '1']]
      expect(layout()).toEqual(expected)
      expect(row('worker').dataset.parentSeat).toBe('manager')
      expect(screen.queryByRole('button', { name: 'daily' })).toBeNull()
      expect(animate).not.toHaveBeenCalled()
      await act(async () => response.resolve(detail))
      expect(button('daily')).toBeTruthy()
      expect(layout()).toEqual(expected)
      expect(animate).not.toHaveBeenCalled()
      expect(call.mock.calls.map(([method]) => method)).toEqual(['getFederatedTeam'])
      liveDrop(within(row('peer')).getByRole('button', { name: 'peer' }), row('manager'))
      await screen.findByText(l.liveTreeDraftPending)
      expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('2')
      if (reduced) expect(animate).not.toHaveBeenCalled()
      else
        expect(animate).toHaveBeenCalledWith(
          [{ transform: 'translate(-16px,0px)' }, { transform: 'translate(0,0)' }],
          { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
    } finally {
      cleanup()
      if (originals.animate) Object.defineProperty(HTMLElement.prototype, 'animate', originals.animate)
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
      if (originals.match) Object.defineProperty(window, 'matchMedia', originals.match)
      else Reflect.deleteProperty(window, 'matchMedia')
    }
  },
)

it('adds directly under a manager, renames a seat, and confirms removal before reassigning its reports', async () => {
  const { call } = await liveTree()
  fireEvent.click(button(l.orgTreeAddChild + ' · manager'))
  fireEvent.click(button('+ Engineer'))
  await screen.findByRole('button', { name: 'Engineer' })
  fireEvent.click(button(l.orgTreeMoreActions + ' · peer'))
  fireEvent.click(button(l.orgTreeRename))
  const renameInput = within(row('peer')).getByLabelText(l.orgTreeRename)
  fireEvent.change(renameInput, { target: { value: 'Reviewer' } })
  fireEvent.submit(renameInput.closest('form')!)
  await screen.findByRole('button', { name: 'Reviewer' })
  fireEvent.click(button(l.orgTreeMoreActions + ' · manager'))
  fireEvent.click(button(l.orgTreeRemove))
  expect(call.mock.calls.filter(([m]) => m === 'commitTeamReorg')).toHaveLength(0)
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await screen.findByText(l.saved)
  const last = call.mock.calls.filter(([m]) => m === 'commitTeamReorg').at(-1)![1]
  expect(last.draft.seats).toContainEqual(expect.objectContaining({ seatId: 'worker', parentSeatId: 'chief' }))
  expect(last.draft.seats.some((n: Seat) => n.seatId === 'manager')).toBe(false)
  expect(last.draft.seats).toContainEqual(
    expect.objectContaining({ displayName: 'Engineer', roleId: 'engineer', parentSeatId: 'chief' }),
  )
})

// jsdom does not perform spatial hit testing. Supply a real DOM target without relying on drag event bubbling.
function pointAt(target: () => Element | null) {
  const descriptor = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
  const hits = vi.fn(() => {
    const hit = target()
    return hit ? [hit] : []
  })
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hits })
  return () => {
    if (descriptor) Object.defineProperty(document, 'elementsFromPoint', descriptor)
    else Reflect.deleteProperty(document, 'elementsFromPoint')
  }
}
function pointer(target: EventTarget, type: string, x: number, pointerId = 1) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: 40 })
  Object.defineProperties(e, { pointerId: { value: pointerId }, isPrimary: { value: true } })
  fireEvent(target as HTMLElement, e)
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
describe('pointer-driven organization changes', () => {
  it('starts at six pixels, survives internal focus changes, suppresses the compatibility click and keeps the draft after a failed confirmation', async () => {
    const { call, select } = await liveTree()
    const response = deferred<Detail>()
    call.mockImplementationOnce(() => response.promise)
    const source = within(row('peer')).getByRole('button', { name: 'peer' })
    const restore = pointAt(() => row('manager'))
    try {
      button('chief').focus()
      pointer(source, 'pointerdown', 20)
      fireEvent.mouseDown(source)
      pointer(window, 'pointermove', 25)
      expect(document.querySelector('.rt-live-ghost')).toBeNull()
      pointer(window, 'pointermove', 26)
      expect(document.querySelector('.rt-live-ghost')?.textContent).toBe('peer')
      expect(row('peer').dataset.dragging).toBe('true')
      expect(row('manager').dataset.drop).toBe('valid')
      pointer(window, 'pointerup', 30)
      fireEvent.click(source)
      expect(select).not.toHaveBeenCalled()
      expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('2')
      expect(document.querySelector('.rt-live-ghost')).toBeNull()
      fireEvent.click(button(l.liveTreeDraftConfirm))
      await act(async () => response.reject(Error('revision changed')))
      expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('2')
      expect(screen.getByRole('alert').textContent).toContain('revision changed')
      fireEvent.click(button(l.liveTreeDraftCancel))
      expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('1')
    } finally {
      restore()
    }
  })
  it('keeps a short tap clickable, ignores other pointers and cancels a drag without writing', async () => {
    const { call, select } = await liveTree()
    const seat = button('peer')
    pointer(seat, 'pointerdown', 0)
    pointer(window, 'pointermove', 12, 2)
    pointer(window, 'pointermove', 5)
    pointer(window, 'pointerup', 5)
    fireEvent.click(seat)
    expect(select).toHaveBeenCalledExactlyOnceWith('peer')
    const restore = pointAt(() => row('manager'))
    try {
      pointer(seat, 'pointerdown', 0)
      pointer(window, 'pointermove', 8)
      pointer(window, 'pointercancel', 8)
      expect(document.querySelector('.rt-live-ghost')).toBeNull()
      expect(call).toHaveBeenCalledTimes(1)
    } finally {
      restore()
    }
  })
  it('renders the new leader immediately, then restores the hierarchy on discard', async () => {
    const { call } = await liveTree()
    const release = holdOver(button('peer'), 'chief', 0.1)
    release()
    expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('0')
    expect(call.mock.calls.map(([m]) => m)).toEqual(['getFederatedTeam'])
    fireEvent.click(button(l.liveTreeDraftCancel))
    expect(row('chief').style.getPropertyValue('--rt-depth')).toBe('0')
  })
  it('drags a create-canvas name to another member and supports a native drag containing auxiliary plain text', () => {
    setup({ mode: 'create', initialSeats: fromDetail(team()).seats })
    const restore = pointAt(() => row('manager'))
    try {
      pointer(button('peer'), 'pointerdown', 8)
      pointer(window, 'pointermove', 18)
      pointer(window, 'pointerup', 18)
      expect(row('peer').dataset.parentSeat).toBe('manager')
      const dt = dragSeat('peer')
      dt.setData('text/plain', 'peer')
      fireEvent.drop(row('chief'), { dataTransfer: dt })
      expect(row('peer').dataset.parentSeat).toBe('chief')
    } finally {
      restore()
    }
  })
})
it('promotes a branch from the leader insertion line and keeps its reports reachable after removal', () => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  setup({ mode: 'create', initialSeats: fromDetail(team()).seats })
  const promote = holdOver(row('manager'), 'chief', 0.1)
  expect(row('worker')).toBeNull()
  expect(row('chief').querySelector('.rt-tree-insertion[data-edge=above]')).toBeTruthy()
  promote()
  fireEvent.click(row('chief')) // Compatibility click delivered after pointerup.
  expect(row('manager').dataset.treeLeader).toBe('true')
  expect(row('worker').dataset.parentSeat).toBe('manager')
  expect(row('chief').dataset.parentSeat).toBe('manager')
  expect(screen.queryByRole('button', { name: l.orgTreeRemove + ' · manager' })).toBeNull()
  fireEvent.click(button(l.collapseBranch + ' · chief'))
  expect(row('peer')).toBeNull()
  fireEvent.click(button(l.expandBranch + ' · chief'))
  fireEvent.click(button(l.orgTreeRemove + ' · chief'))
  expect(row('peer').dataset.parentSeat).toBe('manager')
  fireEvent.click(button(l.orgTreeRename + ' · peer'))
  const input = screen.getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(input, { target: { value: 'cancel this edit' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(button('peer')).toBeTruthy()
  for (const id of ['peer', 'worker', 'manager']) fireEvent.click(button(l.orgTreeRemove + ' · ' + id))
  expect(within(screen.getByRole('list', { name: l.members })).getAllByRole('listitem')).toHaveLength(1)
  fireEvent.click(button(l.addMember))
  fireEvent.click(button('+ ' + l.temporarySeat))
  expect(document.querySelector('[data-tree-leader=true]')?.textContent).toContain(l.temporarySeat)
})

it('keeps a running FLIP when another item changes layout', () => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
  const cancel = vi.fn()
  const animate = vi.fn(() => ({ cancel }))
  Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { left: Number(this.dataset.x || 0), top: 0 } as DOMRect
  })
  function Layout({ x, y }: { x: number; y: number }) {
    const ref = useTreeFlip(JSON.stringify([x, y]))
    return (
      <div ref={ref}>
        <span data-flip-id="a" data-x={x} />
        <span data-flip-id="b" data-x={y} />
      </div>
    )
  }
  try {
    const mount = render(<Layout x={0} y={0} />)
    mount.rerender(<Layout x={16} y={0} />)
    mount.rerender(<Layout x={16} y={64} />)
    expect(animate).toHaveBeenCalledTimes(2)
    expect(cancel).not.toHaveBeenCalled()
  } finally {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'animate', descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  }
})

// The pointer helper releases at clientY=40. Position a 100px row around that point.
function holdOver(source: HTMLElement, targetId: string, fraction: number) {
  const zone = row(targetId)
  vi.spyOn(zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40 - 100 * fraction, 200, 100))
  const restore = pointAt(() => zone)
  pointer(source, 'pointerdown', 10)
  pointer(window, 'pointermove', 20)
  return () => {
    try {
      pointer(window, 'pointerup', 20)
    } finally {
      restore()
    }
  }
}

describe('subtree dragging and insertion guides', () => {
  it('carries every descendant together and restores the branch at its new depth', async () => {
    vi.stubGlobal('PointerEvent', MouseEvent)
    const d = team()
    d.seats.push(seat('intern', 'worker'))
    const { call, select } = await liveTree(d)
    expect(document.querySelector('[data-tree-drag-source][draggable=true]')).toBeNull()
    const source = button('manager')
    expect(fireEvent.mouseDown(source, { button: 0 })).toBe(false)
    const release = holdOver(source, 'peer', 0.7)
    expect(row('worker')).toBeNull()
    expect(row('intern')).toBeNull()
    expect(document.querySelector('.rt-live-ghost')?.textContent).toBe(
      l.liveTreeDragSubtree.replace('{name}', 'manager').replace('{n}', '2'),
    )
    expect(row('peer').querySelector('[data-edge=below]')).toBeTruthy()
    expect(document.querySelector('.rt-tree-leader-zone')).toBeNull()
    release()
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await waitFor(() => expect(call).toHaveBeenCalledWith('commitTeamReorg', expect.anything()))
    expect(row('worker').style.getPropertyValue('--rt-depth')).toBe('3')
    expect(row('intern').style.getPropertyValue('--rt-depth')).toBe('4')
    expect(select).not.toHaveBeenCalled()
  })
  it.each([
    ['chief', 0.5, 'chief', 'below'],
    ['peer', 0.2, 'chief', 'above'],
    ['peer', 0.5, 'peer', 'below'],
  ] as const)('interprets row %s at %s as parent %s', async (target, fraction, parent, edge) => {
    vi.stubGlobal('PointerEvent', MouseEvent)
    const d = team()
    d.seats.push(seat('other', 'manager'))
    const { call } = await liveTree(d)
    const release = holdOver(button('worker'), target, fraction)
    expect(row(target).querySelector('[data-edge=' + edge + ']')).toBeTruthy()
    expect(row(target).hasAttribute('data-drop')).toBe(false)
    release()
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'commitTeamReorg',
        expect.objectContaining({
          draft: expect.objectContaining({
            seats: expect.arrayContaining([
              expect.objectContaining({ seatId: 'worker', parentSeatId: parent }),
            ]),
          }),
        }),
      ),
    )
  })
})

it('pins the charter and team timers to the draft leader while group briefs and seat timers keep their owners', async () => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  const d = team()
  d.charter = {
    runId: 'run',
    text: 'Charter contents',
    hash: 'charter',
    revision: 1,
    updatedAt: at,
    updatedBy: 'user',
  }
  d.schedules.push({ ...d.schedules[0], scheduleId: 'weekly', scope: 'team', status: 'paused' })
  const onOpenBrief = vi.fn()
  const { call } = setup({}, d, { mobile: true, onOpenBrief })
  await screen.findByRole('button', { name: l.charterTab })
  const release = holdOver(button('peer'), 'chief', 0.1)
  release()
  const charter = within(row('peer')).getByRole('button', { name: l.charterTab })
  const group = within(row('chief')).getByRole('button', { name: l.groupBriefTab })
  const teamTimer = within(row('peer')).getByRole('button', { name: l.liveTreeTeamScheduleTag + ' · weekly' })
  expect(group.hasAttribute('data-tree-drag-source')).toBe(true)
  for (const source of [charter, teamTimer]) {
    expect(source.hasAttribute('data-tree-drag-source')).toBe(false)
    pointer(source, 'pointerdown', 0)
    pointer(window, 'pointermove', 10)
    pointer(window, 'pointerup', 10)
    expect(document.querySelector('.rt-live-ghost')).toBeNull()
  }
  fireEvent.click(charter)
  fireEvent.click(group)
  expect(onOpenBrief.mock.calls).toEqual([[{ kind: 'charter' }], [{ kind: 'group', seatId: 'chief' }]])
  fireEvent.mouseEnter(teamTimer)
  expect(screen.getByRole('tooltip').textContent).toContain(l.liveTreeTeamScheduleFixed)
  const job = within(row('chief')).getByRole('button', { name: 'daily' })
  const move = holdOver(job, 'worker', 0.5)
  move()
  expect(within(row('worker')).getByRole('button', { name: 'daily' })).toBeTruthy()
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'commitTeamReorg',
      expect.objectContaining({
        draft: expect.objectContaining({ leaderSeatId: 'peer' }),
        briefs: [],
        schedules: [expect.objectContaining({ scheduleId: 'daily', toSeatId: 'worker' })],
      }),
    ),
  )
})

it('restores a collapsed canvas branch after pointer cancellation and keeps HTML controls clickable', () => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  setup({ mode: 'create', initialSeats: fromDetail(team()).seats })
  expect(document.querySelector('[data-tree-drag-source][draggable=true]')).toBeNull()
  const zone = row('manager')
  const source = zone.querySelector<HTMLElement>('.rt-live-name')!
  const release = pointAt(() => row('peer'))
  try {
    expect(fireEvent.mouseDown(within(zone).getByRole('button', { name: l.orgTreeAddChild + ' · manager' }))).toBe(true)
    pointer(source, 'pointerdown', 5)
    pointer(window, 'pointermove', 20)
    expect(row('worker')).toBeNull()
    expect(document.querySelector('.rt-live-ghost')?.textContent).toBe(
      l.liveTreeDragSubtree.replace('{name}', 'manager').replace('{n}', '1'),
    )
    pointer(window, 'pointercancel', 20)
    expect(row('worker').dataset.parentSeat).toBe('manager')
  } finally {
    release()
  }
})

it('offers undo for the latest committed operation on desktop, never during an unsaved draft', async () => {
  const d = team()
  d.undoableOperationIds = ['older', 'latest']
  const { call } = await liveTree(d, false)
  const undo = button(l.orgTreeUndo) as HTMLButtonElement
  liveDrop(button('peer'), row('manager'))
  expect(undo.disabled).toBe(true)
  fireEvent.click(button(l.liveTreeDraftCancel))
  fireEvent.click(undo)
  await screen.findByText(l.orgTreeUndoDone)
  expect(call).toHaveBeenCalledWith('undoTeamReorg', { runId: expect.any(String), operationId: 'latest' })
})

it.each(['replace', 'merge'] as const)('guards desktop brief drops and commits %s only with both versions', async mode => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  const { call } = await liveTree(team(), false)
  const source = within(row('manager')).getByRole('button', { name: l.groupBriefTab })
  const release = holdOver(source, 'worker', .5)
  expect(row('worker').dataset.drop).toBe('invalid')
  release()
  expect(screen.getByRole('alert').textContent).toContain(l.orgTreeLeafBriefReject)
  holdOver(source, 'chief', .5)()
  const conflict = () => within(screen.getByRole('dialog', { name: l.orgTreeBriefConflictTitle }))
  expect(conflict().getByText(l.orgTreeMergedPreview).nextElementSibling?.textContent).toBe('chief notes\n\nmanager notes')
  fireEvent.click(conflict().getByText(l.cancel))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(l.liveTreeDraftConfirm)).toBeNull()
  holdOver(source, 'chief', .5)()
  fireEvent.click(conflict().getByText(mode === 'merge' ? l.orgTreeBriefMerge : l.orgTreeBriefReplace))
  expect(call.mock.calls.map(([method]) => method)).toEqual(['getFederatedTeam'])
  expect(within(row('manager')).queryByText(l.groupBriefTab)).toBeNull()
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await screen.findByText(l.saved)
  expect(call).toHaveBeenCalledWith('commitTeamReorg', expect.objectContaining({ briefs: [{
    briefId: 'brief-manager', expectedHash: 'hash-manager', expectedBindingRevision: 1,
    targetSeatId: 'chief', expectedTargetHash: 'hash-chief', expectedTargetBindingRevision: 2, conflictMode: mode,
  }] }))
})

it('rejects a reviewed desktop merge if a brief changed before the final submit', async () => {
  const d = team()
  const { call } = await liveTree(d, false)
  liveDrop(within(row('manager')).getByRole('button', { name: l.groupBriefTab }), row('chief'))
  fireEvent.click(button(l.orgTreeBriefMerge))
  call.mockResolvedValueOnce({ ...d, briefs: [d.briefs[0], { ...d.briefs[1], hash: 'new' }] })
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await screen.findAllByText(l.briefConflict)
  expect(call.mock.calls.some(([method]) => method === 'commitTeamReorg')).toBe(false)
  fireEvent.click(button(l.liveTreeDraftCancel))
})

it('keeps the reporting setting through repeated desktop drops and lets the user turn it off', async () => {
  const d = team()
  Object.assign(d.schedules[0], { ownerSeatId: 'peer', reportToParent: true })
  const { call } = await liveTree(d, false)
  liveDrop(button('daily'), row('manager'))
  const option = () => screen.getByRole('checkbox') as HTMLInputElement
  expect(option().checked).toBe(true)
  fireEvent.click(option())
  liveDrop(button('daily'), row('worker'))
  expect(option().checked).toBe(false)
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await screen.findByText(l.saved)
  expect(call).toHaveBeenCalledWith('commitTeamReorg', expect.objectContaining({
    schedules: [expect.objectContaining({ scheduleId: 'daily', toSeatId: 'worker', reportToParent: false })],
  }))
})

it('cancels a schedule transfer and never offers reporting for a leader', async () => {
  const d = team()
  Object.assign(d.schedules[0], { ownerSeatId: 'peer', reportToParent: true })
  const { call } = setup({}, d)
  await screen.findByRole('button', { name: 'chief' })
  fireEvent.drop(row('worker'), { dataTransfer: dragTag('peer', 'daily') })
  const dialog = () => within(screen.getByRole('dialog', { name: l.orgTreeMoveSchedule }))
  expect((dialog().getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
  fireEvent.click(dialog().getByText(l.cancel))
  expect(call.mock.calls.some(([method]) => method === 'moveTeamAttachment')).toBe(false)
  fireEvent.drop(row('chief'), { dataTransfer: dragTag('peer', 'daily') })
  expect(dialog().queryByRole('checkbox')).toBeNull()
  fireEvent.click(dialog().getByText(l.orgTreeConfirmCommit))
  await waitFor(() => expect(call).toHaveBeenCalledWith('moveTeamAttachment', expect.objectContaining({
    change: expect.objectContaining({ toSeatId: 'chief', reportToParent: false }),
  })))
})

describe('draft conflict and removal handling', () => {
  function rejectTopologyCommit() {
    return unwrap({
      ok: false, error: { code: 'TOPOLOGY_REVISION_CONFLICT', message: 'raw' },
    } as Parameters<typeof unwrap>[0], k => l[k])
  }

  it('evicts a stale desktop drag after remote CAS rejection, including across remounts', async () => {
    const d = team()
    const first = await liveTree(d, false)
    const read = first.call.getMockImplementation()!
    const winner = team()
    winner.run.topologyRevision++
    winner.seats.find(s => s.seatId === 'manager')!.parentSeatId = 'peer'
    let committed = false
    first.call.mockImplementation(async (method, input) => {
      if (method === 'commitTeamReorg') {
        committed = true
        return rejectTopologyCommit()
      }
      if (committed && method === 'getFederatedTeam') return winner
      return read(method, input)
    })
    liveDrop(button('peer'), row('manager'))
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await screen.findByText(l.orgTreeRevisionConflict)
    expect(row('manager').style.getPropertyValue('--rt-depth')).toBe('2')
    expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('1')
    expect(screen.queryByRole('button', { name: l.liveTreeDraftConfirm })).toBeNull()
    expect(first.call.mock.calls.filter(([m]) => m === 'commitTeamReorg')).toHaveLength(1)
    first.unmount()
    await liveTree(winner, false)
    expect(screen.queryByRole('button', { name: l.liveTreeDraftConfirm })).toBeNull()
  })

  it.each([false, true])('closes an expired editor confirmation and blocks stale retries (offline=%s)', async offline => {
    const { call } = setup()
    await screen.findByRole('button', { name: 'chief' })
    sendMove('peer', 'manager')
    fireEvent.click(button(l.orgTreePreviewButton))
    const confirm = await screen.findByRole('dialog', { name: l.orgTreePreviewTitle })
    const winner = team()
    winner.run.topologyRevision++
    winner.seats.find(s => s.seatId === 'manager')!.displayName = 'Updated'
    call.mockImplementationOnce(async () => rejectTopologyCommit())
      .mockImplementationOnce(async () => {
        if (offline) throw Error('offline')
        return winner
      })
    fireEvent.click(within(confirm).getByText(l.orgTreeConfirmCommit))
    await screen.findByText(l.orgTreeRevisionConflict)
    expect(screen.queryByRole('dialog', { name: l.orgTreePreviewTitle })).toBeNull()
    expect(button(l.orgTreePreviewButton)).toHaveProperty('disabled', true)
    if (offline) {
      call.mockResolvedValueOnce(winner)
      fireEvent.click(button(l.orgTreeDiscardStale))
    }
    await screen.findByRole('button', { name: 'Updated' })
    expect(button(l.orgTreePreviewButton)).toHaveProperty('disabled', true)
    expect(call.mock.calls.filter(([m]) => m === 'commitTeamReorg')).toHaveLength(1)
  })

  it('shows the full desktop removal impact before approval, even when transfers go to the lead', async () => {
    const d = team()
    d.seats.push(seat('analyst', 'manager'))
    d.schedules[0].ownerSeatId = 'manager'
    d.schedules.push({ ...d.schedules[0], scheduleId: 'ended', status: 'ended' },
      { ...d.schedules[0], scheduleId: 'shared', scope: 'team' })
    d.briefs.push({ ...brief('manager', 3), briefId: 'archived', archived: true })
    const { call } = await liveTree(d, false)
    fireEvent.click(button(l.orgTreeRemove + ' · manager'))
    const footer = screen.getByRole('group', { name: l.liveTreeDraftPending })
    expect(within(footer).getByText('Removing “manager” affects: Direct reports (2) will transfer to chief, Briefs to archive (1), Schedules (1) will transfer to chief')).toBeTruthy()
    expect(call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
    fireEvent.click(button(l.liveTreeDraftCancel))
    expect(row('manager')).toBeTruthy()
    expect(row('worker').style.getPropertyValue('--rt-depth')).toBe('2')
    expect(within(row('manager')).getByRole('button', { name: 'daily' })).toBeTruthy()
  })

  it('discards the live draft when the preflight detects a newer topology', async () => {
    const d = team(),
      { call } = await liveTree(d)
    liveDrop(button('peer'), row('manager'))
    d.run.topologyRevision++
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await screen.findByText(l.orgTreeRevisionConflict)
    expect(screen.queryByRole('button', { name: l.liveTreeDraftConfirm })).toBeNull()
    expect(call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
    expect(row('peer').style.getPropertyValue('--rt-depth')).toBe('1')
  })

  it('rejects a staged timer that has since become team-owned', async () => {
    const d = team(),
      { call } = await liveTree(d)
    liveDrop(button('daily'), row('peer'))
    d.schedules[0].scope = 'team'
    fireEvent.click(button(l.liveTreeDraftConfirm))
    await screen.findByText(l.conflict)
    expect(call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
    expect(
      within(row('chief')).getByRole('button', { name: l.liveTreeTeamScheduleTag + ' · daily' }),
    ).toBeTruthy()
  })

  it('restores the removal checklist after remount and archives the removed member’s brief only on approval', async () => {
    const d = team()
    const first = await liveTree(d)
    fireEvent.click(button(l.orgTreeMoreActions + ' · manager'))
    fireEvent.click(button(l.orgTreeRemove))
    expect(row('manager')).toBeNull()
    expect(screen.queryByRole('group', { name: l.orgTreePreviewTitle })).toBeNull()
    const checklist = 'Removing “manager” affects: Direct reports (1) will transfer to chief, Briefs to archive (1)'
    expect(screen.getByText(checklist)).toBeTruthy()
    expect(first.call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
    first.unmount()
    const { call } = setup({}, d, { mobile: false })
    const restored = await screen.findByRole('group', { name: l.liveTreeDraftPending })
    await within(restored).findByText(checklist)
    const apply = within(restored).getByRole('button', { name: l.liveTreeDraftConfirm })
    await waitFor(() => expect(apply).toHaveProperty('disabled', false))
    fireEvent.click(apply)
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'commitTeamReorg',
        expect.objectContaining({
          briefs: [
            expect.objectContaining({
              briefId: 'brief-manager',
              targetSeatId: null,
              expectedHash: 'hash-manager',
            }),
          ],
        }),
      ),
    )
  })

  it('previews affected tasks and schedule transfers before committing a removal', async () => {
    const d = team()
    d.schedules[0].ownerSeatId = 'peer'
    const { call } = await liveTree(d)
    const original = call.getMockImplementation()!
    call.mockImplementation(async (method, input) => {
      const value = await original(method, input)
      if (method === 'previewTeamReorg')
        value.removalResources = [
          {
            seatId: 'peer',
            children: [],
            briefs: [],
            schedules: d.schedules,
            tasks: [{ title: 'Unfinished work' }],
          },
        ]
      return value
    })
    fireEvent.click(button(l.orgTreeMoreActions + ' · peer'))
    fireEvent.click(button(l.orgTreeRemove))
    fireEvent.click(button(l.liveTreeDraftConfirm))
    const prompt = await screen.findByRole('group', { name: l.orgTreePreviewTitle })
    expect(within(prompt).getByText(l.liveTreeRemoveTasksNotice.replace('{tasks}', 'Unfinished work'))).toBeTruthy()
    expect(prompt.textContent).not.toContain('daily')
    expect(call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
    fireEvent.click(within(prompt).getByRole('button', { name: l.liveTreeConfirmApply }))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'commitTeamReorg',
        expect.objectContaining({
          schedules: [expect.objectContaining({ scheduleId: 'daily', fromSeatId: 'peer', toSeatId: 'chief' })],
        }),
      ),
    )
  })
})

it('offers a newly discovered timer on a removed seat for reassignment before writing', async () => {
  const d = team(),
    { call } = await liveTree(d)
  fireEvent.click(button(l.orgTreeMoreActions + ' · peer'))
  fireEvent.click(button(l.orgTreeRemove))
  const timer = { ...d.schedules[0], scheduleId: 'late', ownerSeatId: 'peer', title: 'Late job' }
  d.schedules.push(timer)
  const previous = call.getMockImplementation()!
  call.mockImplementation(async (method, input) => {
    const result = await previous(method, input)
    if (method === 'previewTeamReorg')
      result.removalResources = [{ seatId: 'peer', children: [], tasks: [], briefs: [], schedules: [timer] }]
    return result
  })
  fireEvent.click(button(l.liveTreeDraftConfirm))
  const group = await screen.findByRole('group', { name: l.orgTreePreviewTitle })
  expect(within(group).getByText(l.liveTreeRemoveSchedulesNotice.replace('{schedules}', 'Late job → chief'))).toBeTruthy()
  expect(call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
  fireEvent.click(within(group).getByRole('button', { name: l.liveTreeConfirmApply }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'commitTeamReorg',
      expect.objectContaining({
        schedules: [
          expect.objectContaining({
            scheduleId: 'late',
            fromSeatId: 'peer',
            toSeatId: 'chief',
            expectedBindingRevision: 4,
          }),
        ],
      }),
    ),
  )
})

describe('returning a seat to its current position', () => {
  it.each(['live', 'canvas'] as const)('quietly releases the seat over itself, its parent or its original leader position in %s', async (view) => {
    vi.stubGlobal('PointerEvent', MouseEvent)
    const { call } = view === 'live'
      ? await liveTree()
      : setup({ mode: 'create', initialSeats: fromDetail(team()).seats })
    for (const [source, target, fraction] of [
      ['worker', 'worker', 0.65],
      ['worker', 'worker', 0.1],
      ['worker', 'manager', 0.65],
      ['chief', 'chief', 0.1],
      ['chief', 'chief', 0.65],
    ] as const) {
      const release = holdOver(button(source), target, fraction)
      expect(document.querySelector('.rt-live-ghost')).toBeTruthy()
      expect(document.querySelector('.rt-tree-insertion, [data-drop]')).toBeNull()
      expect(screen.queryByText(l.orgTreeCycleReject)).toBeNull()
      release()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByText(l.liveTreeDraftPending)).toBeNull()
    }
    expect(call.mock.calls.filter(([m]) => m !== 'getFederatedTeam')).toHaveLength(0)
  })

  it('clears the persisted draft when a seat returns to its original parent', async () => {
    vi.stubGlobal('PointerEvent', MouseEvent)
    const first = await liveTree()
    holdOver(button('worker'), 'peer', 0.65)()
    expect(button(l.liveTreeDraftConfirm)).toBeTruthy()
    holdOver(button('worker'), 'manager', 0.65)()
    expect(row('worker').dataset.parentSeat).toBe('manager')
    expect(screen.queryByText(l.liveTreeDraftPending)).toBeNull()
    expect(first.call.mock.calls.map(([m]) => m)).toEqual(['getFederatedTeam'])
    first.unmount()
    setup({}, team(), { mobile: false })
    expect(button(l.orgTreeExpandMemberTree).getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps a timer transfer pending when the tree is restored and clears it when the timer also returns', async () => {
    const { call } = await liveTree()
    liveDrop(button('peer'), row('manager'))
    liveDrop(button('daily'), row('worker'))
    liveDrop(button('peer'), row('chief'))
    expect(button(l.liveTreeDraftConfirm)).toBeTruthy()
    expect(within(row('worker')).getByRole('button', { name: 'daily' })).toBeTruthy()
    liveDrop(button('daily'), row('chief'))
    expect(screen.queryByText(l.liveTreeDraftPending)).toBeNull()
    expect(call.mock.calls.map(([m]) => m)).toEqual(['getFederatedTeam'])
  })
})

it('lists all affected supervisors in one loss notice before a single confirmation', async () => {
  const d = team()
  d.seats.push(seat('analyst', 'peer'))
  d.briefs.push(brief('peer', 3))
  const { call } = await liveTree(d)
  liveDrop(button('worker'), row('chief'))
  liveDrop(button('analyst'), row('chief'))
  const expected = l.liveTreeOrphanBriefLoss.replace('{names}', ['manager', 'peer'].join(l.liveTreeNameSeparator))
  const footer = screen.getByRole('group', { name: l.liveTreeDraftPending })
  expect(within(footer).getByText(expected)).toBeTruthy()
  for (const owner of ['manager','peer'])
    expect(within(row(owner)).getByRole('button',{name:l.groupBriefTab}).dataset.orphanWarning).toBe('true')
  expect(call.mock.calls.some(([method]) => method === 'commitTeamReorg')).toBe(false)
  fireEvent.click(button(l.liveTreeDraftConfirm))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('commitTeamReorg',expect.objectContaining({
    briefs:['manager','peer'].map(owner=>expect.objectContaining({briefId:'brief-'+owner,targetSeatId:null}))
  })))
})

it.each(['placeholder', 'add'])('fills the empty leader row from its %s and keeps the picker open for reports', entry => {
  setup({ mode: 'create', roles: [{ id: 'dev', name: 'Engineer', revision: 1 }] })
  const list = screen.getByRole('list', { name: l.members })
  const empty = list.querySelector<HTMLElement>('.rt-live-row.rt-create-empty-row')!
  const placeholder = empty.querySelector<HTMLButtonElement>('.rt-create-placeholder')!
  const actions = within(empty.querySelector<HTMLElement>('[data-always-visible=true]')!)
  expect(empty.firstElementChild?.matches('.rt-tree-spacer')).toBe(true)
  expect(placeholder.getAttribute('aria-label')).toBe(l.addMember)
  expect(within(empty).getByText(l.orgTreeLeaderBadge).dataset.muted).toBe('true')
  expect(actions.getByRole('button', { name: l.orgTreeRename })).toHaveProperty('disabled', true)
  expect(actions.getByRole('button', { name: l.orgTreeRemove })).toHaveProperty('disabled', true)
  const plus = actions.getByRole('button', { name: l.addMember })
  expect(plus).toHaveProperty('disabled', false)
  fireEvent.click(entry === 'add' ? plus : placeholder)
  const search = screen.getByRole('searchbox', { name: l.rolePickerSearch })
  fireEvent.change(search, { target: { value: 'Eng' } })
  fireEvent.click(button('+ Engineer'))
  expect(screen.getByRole('list', { name: l.members })).toBe(list)
  expect(list.querySelector('.rt-create-empty-row')).toBeNull()
  const leader = within(list).getByRole('listitem')
  expect(leader.dataset.treeLeader).toBe('true')
  expect(within(leader).getByRole('button', { name: l.orgTreeRename + ' · Engineer' })).toHaveProperty('disabled', false)
  expect(within(leader).getByRole('button', { name: l.orgTreeRemove + ' · Engineer' })).toHaveProperty('disabled', false)
  expect(screen.getByRole('searchbox')).toBe(search)
  expect(search).toHaveProperty('value', 'Eng')
  fireEvent.click(button('+ ' + l.temporarySeat))
  expect(within(list).getAllByRole('listitem')[1].dataset.parentSeat).toBe(leader.dataset.seat)
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(document.activeElement).toBe(within(leader).getByRole('button', { name: l.orgTreeAddChild + ' · Engineer' }))
})

it('portals the entire role summary outside the create dialog and clears it on leave, scroll or dismissal', () => {
  const summary = 'Checks release criteria and reviews evidence. '.repeat(35).trim()
  const { unmount } = setup({ mode: 'create', roles: [{ id: 'qa', name: 'Reviewer', summary, revision: 1 }] })
  const dialog = screen.getByRole('dialog', { name: l.newTeam })
  const rect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.rt-role-duty-tip')) return new DOMRect(0, 0, 260, 320)
    if (this.matches('.rt-role-item')) return new DOMRect(100, window.innerHeight - 40, 200, 30)
    return rect.call(this)
  })
  fireEvent.click(button(l.addMember))
  const reviewer = within(dialog).getByRole('button', { name: '+ Reviewer' })
  fireEvent.mouseEnter(reviewer)
  const tip = screen.getByRole('tooltip')
  expect(tip.classList.contains('rt-role-duty-tip')).toBe(true)
  expect(tip.parentElement).toBe(document.body)
  expect(dialog.contains(tip)).toBe(false)
  expect(within(tip).getByText(summary)).toBeTruthy()
  expect(tip.style.top).toBe(window.innerHeight - 328 + 'px')
  fireEvent.mouseLeave(reviewer)
  expect(screen.queryByRole('tooltip')).toBeNull()

  fireEvent.mouseEnter(reviewer)
  fireEvent.scroll(reviewer.closest('.rt-role-list')!)
  expect(screen.queryByRole('tooltip')).toBeNull()

  fireEvent.mouseEnter(reviewer)
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()

  fireEvent.click(button(l.addMember))
  fireEvent.mouseEnter(button('+ Reviewer'))
  expect(screen.getByRole('tooltip')).toBeTruthy()
  unmount()
  expect(screen.queryByRole('tooltip')).toBeNull()
})

it('filters the create popover by name and duty, previews on hover or focus, and keeps temporary seats available', () => {
  const roles = [
    { id: 'qa', name: 'Reviewer', summary: '  Checks releases  ', revision: 1 },
    { id: 'dev', name: 'Engineer', summary: ' ', revision: 1 },
    { id: 'pending', name: 'Unpublished', summary: 'Checks releases', revision: null },
  ]
  setup({ mode: 'create', roles })
  fireEvent.click(button(l.addMember))
  const search = screen.getByRole('searchbox', { name: l.rolePickerSearch })
  expect(document.activeElement).toBe(search)
  expect(screen.queryByText(l.rolePickerDutyTitle)).toBeNull()
  fireEvent.change(search, { target: { value: 'RELEASE' } })
  expect(screen.queryByText('+ Unpublished')).toBeNull()
  expect(screen.queryByText('+ Engineer')).toBeNull()
  fireEvent.mouseEnter(button('+ Reviewer'))
  expect(screen.getByText('Checks releases')).toBeTruthy()
  expect(screen.getByText(l.rolePickerDutyTitle)).toBeTruthy()
  fireEvent.mouseLeave(button('+ Reviewer'))
  expect(screen.queryByText(l.rolePickerDutyTitle)).toBeNull()
  fireEvent.click(button('+ Reviewer'))
  fireEvent.change(search, { target: { value: 'ENGINE' } })
  fireEvent.focus(button('+ Engineer'))
  expect(screen.getByText(l.rolePickerNoSummary)).toBeTruthy()
  fireEvent.change(search, { target: { value: 'nothing matches' } })
  expect(screen.getByText(l.rolePickerEmpty)).toBeTruthy()
  fireEvent.click(button('+ ' + l.temporarySeat))
  const chief = button('Reviewer').closest<HTMLElement>('[data-seat]')!
  expect(button(l.temporarySeat).closest<HTMLElement>('[data-seat]')?.dataset.parentSeat).toBe(
    chief.dataset.seat,
  )
  fireEvent.click(within(chief).getByRole('button', { name: l.orgTreeAddChild + ' · Reviewer' }))
  const group = within(screen.getByRole('group', { name: l.orgTreeAddChild }))
  expect(document.activeElement).toBe(group.getByRole('searchbox'))
  const engineer = group.getByText('+ Engineer')
  fireEvent.click(engineer)
  fireEvent.click(engineer)
  expect(screen.getAllByRole('button', { name: 'Engineer' })).toHaveLength(2)
  fireEvent.click(screen.getByLabelText(l.teamName))
  expect(screen.queryByRole('group', { name: l.orgTreeAddChild })).toBeNull()
})

it('anchors live row actions after the chips, keeps the add picker for repeated picks, and dismisses on Escape or outside click', async () => {
  await liveTree(team(), false)
  const add = button(l.orgTreeAddChild + ' · manager')
  const actions = add.closest('.rt-live-actions')!
  expect(actions.previousElementSibling?.classList.contains('rt-live-chip-wrap')).toBe(true)
  fireEvent.click(add)
  const group = screen.getByRole('group', { name: l.orgTreeAddChild })
  expect(group.parentElement).toBe(row('manager').closest('.rt-live-panel'))
  expect(group.previousElementSibling?.classList.contains('rt-live-scroll')).toBe(true)
  expect(document.activeElement).toBe(within(group).getByRole('searchbox'))
  fireEvent.click(within(group).getByText('+ Engineer'))
  fireEvent.click(within(group).getByText('+ Engineer'))
  expect(
    screen
      .getAllByRole('button', { name: 'Engineer' })
      .map((b) => b.closest<HTMLElement>('[data-seat]')?.dataset.parentSeat),
  ).toEqual(['manager', 'manager'])
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(document.activeElement).toBe(add)
  expect(screen.queryByRole('group', { name: l.orgTreeAddChild })).toBeNull()
  fireEvent.click(add)
  fireEvent.click(add)
  expect(add.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(add)
  fireEvent.pointerDown(button('chief'))
  expect(add.getAttribute('aria-expanded')).toBe('false')
})

it('offers direct desktop actions with draft-only removal and keeps touch reorganization available', async () => {
  const desktop = await liveTree(team(), false)
  const menu = () => within(screen.getByRole('group', { name: l.orgTreeMoreActions }))
  const icons = (id: string) => within(row(id).querySelector<HTMLElement>('.rt-live-actions')!).getAllByRole('button')
  expect(icons('chief').map(b => b.title)).toEqual([l.orgTreeAddChild, l.orgTreeRename, l.orgTreeChangeRole])
  expect(icons('worker').map(b => b.title)).toEqual([l.orgTreeAddChild, l.orgTreeRename, l.orgTreeChangeRole, l.orgTreeRemove])
  expect(screen.queryByRole('button', { name: new RegExp(l.orgTreeMoreActions) })).toBeNull()
  for (const icon of icons('worker')) expect(icon.querySelector('svg[width="14"][height="14"]')).toBeTruthy()
  const rename = button(l.orgTreeRename + ' · worker')
  fireEvent.click(rename)
  expect(screen.queryByRole('group', { name: new RegExp(l.orgTreeRename) })).toBeNull()
  const input = within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })
  expect(document.activeElement).toBe(input)
  fireEvent.change(input, { target: { value: 'Reviewer' } })
  fireEvent.submit(input.closest('form')!)
  expect(input.isConnected).toBe(false)
  expect(button('Reviewer')).toBeTruthy()
  // Also test Escape cancels inline rename and blur saves inline rename
  fireEvent.click(button(l.orgTreeRename + ' · Reviewer'))
  const escInput = within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(escInput, { target: { value: 'Ignored' } })
  fireEvent.keyDown(escInput, { key: 'Escape' })
  expect(button('Reviewer')).toBeTruthy()
  fireEvent.click(button(l.orgTreeRename + ' · Reviewer'))
  const blurInput = within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(blurInput, { target: { value: 'Reviewer2' } })
  fireEvent.blur(blurInput)
  expect(button('Reviewer2')).toBeTruthy()
  fireEvent.click(button(l.orgTreeRename + ' · Reviewer2'))
  const restoreInput = within(row('worker')).getByRole('textbox', { name: l.orgTreeRename })
  fireEvent.change(restoreInput, { target: { value: 'Reviewer' } })
  fireEvent.submit(restoreInput.closest('form')!)
  expect(button('Reviewer')).toBeTruthy()
  const remove = button(l.orgTreeRemove + ' · Reviewer')
  expect(remove.dataset.danger).toBe('true')
  fireEvent.click(remove)
  expect(row('worker')).toBeNull()
  expect(desktop.call.mock.calls.some(([m]) => m === 'commitTeamReorg')).toBe(false)
  fireEvent.click(button(l.liveTreeDraftCancel))
  expect(button('worker')).toBeTruthy()
  desktop.unmount()
  await liveTree()
  fireEvent.click(button(l.orgTreeMoreActions + ' · worker'))
  expect(menu().getByText(l.orgTreeSetLeader)).toBeTruthy()
  expect(menu().getByText(l.orgTreeMoveTo)).toBeTruthy()
})

it('opens the role timer destination selector at its chip and stages the new owner', async () => {
  await liveTree(team(), false)
  fireEvent.click(within(row('chief')).getByRole('button', { name: 'daily' }))
  const select = screen.getByRole('combobox', { name: l.orgTreeMoveAction })
  expect(document.activeElement).toBe(select)
  expect(select.closest('.rt-row-popover')?.parentElement).toBe(row('chief').closest('.rt-live-panel'))
  fireEvent.change(select, { target: { value: 'peer' } })
  expect(within(row('peer')).getByRole('button', { name: 'daily' })).toBeTruthy()
  expect(select.isConnected).toBe(false)
  fireEvent.click(button(l.liveTreeDraftCancel))
})

it('defaults create mode agentMode to standard without blank dash and keeps hashed modal close buttons unstyled', async () => {
  const css = readFileSync('src/client/org-tree/org-tree.css', 'utf8')
  expect(css).toContain(':not([class*="_close"])')
  expect(css).not.toContain(':not([class^="_close"])')
  const uiCss = readFileSync('src/client/ui.css', 'utf8')
  expect(uiCss).toContain('[class*="_close"]')

  const onCreated = vi.fn()
  const call = vi.fn(async (method: string, _input?: any) => {
    if (method === 'createFederatedTeam') return team()
    throw Error(method)
  })
  const ui = {
    language: 'zh',
    t: (k: keyof typeof l) => l[k],
    call,
    presets: {
      list: vi.fn(async () => [
        { id: 'role-team', label: '角色团队', isDefault: true },
        { id: 'standard', label: '标准模式', isDefault: false },
        { id: 'minimal', label: '极简模式', isDefault: false },
      ]),
      select: vi.fn(),
    },
  } as unknown as Ui

  render(
    <Client.Provider value={ui}>
      <OrgTreeEditor
        mode="create"
        initialTitle="Demo"
        initialWorkspaceCwd="/project"
        initialSeats={[{ seatId: 'lead', parentSeatId: null, roleId: 'build', displayName: 'Lead' }]}
        initialLeaderSeatId="lead"
        roles={[{ id: 'build', name: 'Engineer', revision: 1 }]}
        onClose={vi.fn()}
        onCreated={onCreated}
      />
    </Client.Provider>,
  )

  const modeSelect = screen.getByLabelText(l.agentMode) as HTMLSelectElement
  await waitFor(() => expect(modeSelect.value).toBe('standard'))
  expect(Array.from(modeSelect.options, (o) => o.textContent)).toEqual(['角色团队', '标准模式', '极简模式'])

  fireEvent.click(button(l.create))
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())
  expect(call.mock.calls[0][1]).toMatchObject({ agentPreset: 'standard' })
})

it('shows a non-blocking duty hint for middle managers with empty duty and hides it once filled or for leader/leaf nodes', async () => {
  const rolesWithoutDuty = [
    { id: 'r-lead', name: 'Director', summary: '', revision: 1 },
    { id: 'r-mgr', name: 'Frontend Lead', summary: '', revision: 1 },
    { id: 'r-leaf', name: 'Developer', summary: '', revision: 1 },
  ]
  const rolesWithDuty = rolesWithoutDuty.map((r) =>
    r.id === 'r-mgr' ? { ...r, summary: 'Owns frontend architecture and UI delivery' } : r,
  )
  const threeLayer = [
    { seatId: 'chief', parentSeatId: null, roleId: 'r-lead', displayName: 'Director' },
    { seatId: 'mgr', parentSeatId: 'chief', roleId: 'r-mgr', displayName: 'Frontend Lead' },
    { seatId: 'dev', parentSeatId: 'mgr', roleId: 'r-leaf', displayName: 'Developer' },
  ]

  // 1. Create mode: middle manager with empty duty shows hint; leader & leaf do not; create remains enabled.
  const createView = setup({
    mode: 'create',
    initialTitle: 'Three Layer Team',
    initialWorkspaceCwd: '/project',
    initialLeaderSeatId: 'chief',
    initialSeats: threeLayer,
    roles: rolesWithoutDuty,
  })
  expect(within(row('mgr')).getByText(l.orgTreeManagerDutyHint)).toBeTruthy()
  expect(within(row('chief')).queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  expect(within(row('dev')).queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  expect((button(l.create) as HTMLButtonElement).disabled).toBe(false)
  createView.unmount()

  // 2. Once duty summary is filled on the middle manager's role, hint disappears.
  const filledView = setup({
    mode: 'create',
    initialTitle: 'Three Layer Team',
    initialWorkspaceCwd: '/project',
    initialLeaderSeatId: 'chief',
    initialSeats: threeLayer,
    roles: rolesWithDuty,
  })
  expect(screen.queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  filledView.unmount()

  // 3. Edit mode: same rule applies to 3-layer org tree.
  const d = team()
  d.seats = d.seats.map((s) => ({
    ...s,
    roleId: s.seatId === 'chief' ? 'r-lead' : s.seatId === 'manager' ? 'r-mgr' : 'r-leaf',
  }))
  const editEmpty = setup({ mode: 'edit', roles: rolesWithoutDuty }, d)
  await waitFor(() => expect(within(row('manager')).getByText(l.orgTreeManagerDutyHint)).toBeTruthy())
  expect(within(row('chief')).queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  expect(within(row('worker')).queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  expect(within(row('peer')).queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  editEmpty.unmount()

  const editFilled = setup({ mode: 'edit', roles: rolesWithDuty }, d)
  await waitFor(() => expect(row('manager')).toBeTruthy())
  expect(screen.queryByText(l.orgTreeManagerDutyHint)).toBeNull()
  editFilled.unmount()
})

it('selects a member when clicking blank area or status badge on the right side of a live tree row, without interfering with buttons or inline rename', async () => {
  const select = vi.fn()
  const onOpenBrief = vi.fn()
  const d = team()
  setup({}, d, {
    mobile: false,
    select,
    onOpenBrief,
    activeDelegations: [
      {
        delegationId: 'del-1',
        fromSeatId: 'manager',
        toSeatId: 'worker',
        summary: 'working',
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        independent: false,
        scopes: [],
        settledBuffered: false,
        waitingUser: false,
      },
    ],
  })
  fireEvent.click(button(l.orgTreeExpandMemberTree))
  await waitFor(() => expect(row('worker')).toBeTruthy())

  const workerRowDiv = row('worker').querySelector('.rt-live-row') as HTMLElement
  expect(workerRowDiv.dataset.selectable).toBe('true')

  // 1. Clicking blank right area on the row selects the member
  fireEvent.click(workerRowDiv)
  expect(select).toHaveBeenCalledTimes(1)
  expect(select).toHaveBeenLastCalledWith('worker')

  // Reopen panel (selectMember closes it)
  fireEvent.click(button(l.orgTreeExpandMemberTree))
  await waitFor(() => expect(row('worker')).toBeTruthy())

  // 2. Clicking the non-button status badge also selects the member
  const statusBadge = row('worker').querySelector('.rt-live-row-status') as HTMLElement
  expect(statusBadge).toBeTruthy()
  fireEvent.click(statusBadge)
  expect(select).toHaveBeenCalledTimes(2)
  expect(select).toHaveBeenLastCalledWith('worker')

  // Reopen panel and verify interactive controls on the row do NOT select the member
  fireEvent.click(button(l.orgTreeExpandMemberTree))
  await waitFor(() => expect(row('manager')).toBeTruthy())

  // 3. Clicking fold button does NOT select manager
  const foldBtn = row('manager').querySelector('.rt-tree-fold') as HTMLElement
  fireEvent.click(foldBtn)
  expect(select).toHaveBeenCalledTimes(2)

  // 4. Clicking brief chip opens brief (closing panel) and does NOT select manager
  const briefChip = within(row('manager')).getByRole('button', { name: new RegExp(l.groupBriefTab) })
  fireEvent.click(briefChip)
  expect(onOpenBrief).toHaveBeenCalledWith({ kind: 'group', seatId: 'manager' })
  expect(select).toHaveBeenCalledTimes(2)

  // Reopen panel and check action container gap & inline rename
  fireEvent.click(button(l.orgTreeExpandMemberTree))
  await waitFor(() => expect(row('manager')).toBeTruthy())

  // 5. Clicking action container gap does NOT select manager
  const actionsWrap = row('manager').querySelector('.rt-live-actions') as HTMLElement
  fireEvent.click(actionsWrap)
  expect(select).toHaveBeenCalledTimes(2)

  // 6. While inline-renaming, clicking blank row area does NOT select manager
  fireEvent.click(button(l.orgTreeRename + ' · manager'))
  const managerRowDiv = row('manager').querySelector('.rt-live-row') as HTMLElement
  expect(managerRowDiv.dataset.selectable).toBeUndefined()
  fireEvent.click(managerRowDiv)
  expect(select).toHaveBeenCalledTimes(2)
})
