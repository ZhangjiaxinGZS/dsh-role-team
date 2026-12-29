// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { RoleLibrary } from '../src/client/roles/RoleLibrary.js'
import { createContext, useContext, useState, type ComponentType, type ComponentProps, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import en from '../locales/en-US.json' with { type: 'json' }
import zh from '../locales/zh-CN.json' with { type: 'json' }
import { Client, type Seat, type Ui } from '../src/client/ui.js'
import { SchedulePanel } from '../src/client/workbench/SchedulePanel.js'
import type { ScheduleRow } from '../src/shared/schedules.js'
import { taskOwner, TeamPreview } from '../src/client/workbench/TaskBoard.js'
import { Workbench } from '../src/client/workbench/Workbench.js'
import {
  type MemberPickerBinding,
  ChildControls,
  ChildPermission,
  SessionChat,
  SessionPreset,
  SessionPane,
  sessionTarget,
  targetId,
} from '../src/client/workbench/SessionPane.js'
import { SessionCache, WorkspaceSessions } from '../src/client/workbench/session-cache.js'
import { registerPreviewWorkspace } from '../src/client/preview.js'
import type { Context } from '@deepseek-ai/cordis'
import { createPluginUpdate } from '../src/client/plugin-update.js'
import { UpdateNotice } from '../src/client/UpdateNotice.js'
import { App, LibrarySettings, PreviewToggle } from '../src/client/App.js'
import { prefillReviewDraft, reviewTeamSource } from '../src/client/roles/ReviewMentions.js'
import { nextReviewMention, reviewMention } from '../src/shared/review-mention.js'
import type { ReferenceInsert, TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { buildCoachPrompt, buildPromoteDebriefPrompt } from '../src/client/coach-roundtrip.js'
import { openWorkspaceTeam, rememberNavigation, rememberRoleView } from '../src/client/navigation.js'
import { DocumentEditor, Documents, EditorBuffers } from '../src/client/roles/DocumentEditor.js'
import { TeamSetup } from '../src/client/team-setup/TeamSetup.js'
import { formatCopyTeamTitle } from '../src/client/team-setup/copy-lineup.js'
import * as briefLength from '../src/shared/brief-length.js'
import { roleMeta } from '../src/shared/index.js'
import { policyEditorTemplates } from '../src/shared/policy-editor-templates.js'
import { runtimeMethods } from '../src/shared/runtime.js'
import { parseMarkdown, serializeMarkdown } from '../src/shared/markdown.js'
import type { SessionListState, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
// The browser supplies the shared menu. Exercise the catalog and selection callbacks here.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => ({
  useModalLayer: (await vi.importActual<typeof import('@deepseek-ai/dsh-client-ui-primitives')>(
    '@deepseek-ai/dsh-client-ui-primitives/src/client/useModalLayer.ts',
  )).useModalLayer,
  HoverCard: ({ anchor }: { anchor: ReactNode }) => <span>{anchor}</span>,
  extractMarkdownPlainText: (markdown: string) => markdown.split('\n')[0].replaceAll('**', ''),
  MarkdownText: ({ text }: { text: string }) => <div data-testid="native-markdown">{text}</div>,
  IconUsersOutlineRegular: ({ size }: { size: number }) => <svg width={size} height={size} />,
  IconSettingsOutlineRegular: () => null,
  IconEllipsisOutlineRegular: () => null,
  Button: ({
    children,
    icon,
    variant,
    size,
    ...props
  }: import('react').ButtonHTMLAttributes<HTMLButtonElement> & {
    icon?: ReactNode
    variant?: string
    size?: string
  }) => (
    <button data-variant={variant} data-size={size} data-icon={!!icon} {...props}>
      {icon}
      {children}
    </button>
  ),
  IconEditOutlineRegular: () => null,
  IconCopyOutlineRegular: () => null,
  IconTrashOutlineRegular: () => null,
  IconArchiveOutlineRegular: () => null,
  IconPlusOutlineRegular: () => null,
  IconChevronRightOutlineRegular: () => null,
  IconChevronLeftOutlineRegular: () => null,
  IconPanelLeftOutlineRegular: () => null,
  IconClockOutlineRegular: () => null,
  IconCloseOutlineRegular: () => null,
  IconFullscreenOutlineRegular: () => null,
  IconRefreshOutlineRegular: () => null,
  IconCompareSplitOutlineRegular: () => null,
  Modal: ({
    title,
    children,
    closeLabel,
    onClose,
  }: {
    title: string
    children: ReactNode
    closeLabel: string
    onClose: () => void
  }) => (
    <div role="dialog" aria-label={title}>
      <button aria-label={closeLabel} onClick={onClose} />
      {children}
    </div>
  ),
  IconFlatListOutlineRegular: () => null,
  IconDataOutlineRegular: () => null,
  Tooltip: ({ label, children }: { label: string; children: ReactNode }) => (
    <span title={label}>{children}</span>
  ),
  IconChevronDownOutlineRegular: () => null,
  MenuItemButton: ({
    children,
    disabled,
    disabledReason,
    danger,
    separatorBefore,
    onSelect,
  }: {
    children: ReactNode
    disabled?: boolean
    disabledReason?: string
    danger?: boolean
    separatorBefore?: boolean
    onSelect: () => void
  }) => (
    <>
      {separatorBefore && <hr role="separator" />}
      <button
        role="menuitem"
        disabled={disabled}
        aria-description={disabled ? disabledReason : undefined}
        title={disabled ? disabledReason : undefined}
        data-danger={danger || undefined}
        onClick={() => { if (!disabled) onSelect() }}
      >
        {children}
      </button>
    </>
  ),
  Menu: ({
    anchor,
    open,
    items,
    children,
    onSelect,
  }: {
    anchor: ReactNode
    open: boolean
    items?: { id: string; type?: string; label?: ReactNode; disabled?: boolean; danger?: boolean; submenu?: { id: string; label?: ReactNode; disabled?: boolean; danger?: boolean }[] }[]
    children?: ReactNode
    onSelect?: (id: string) => void
  }) => (
    <>
      {anchor}
      {open && (
        <div role="menu">
          {(items ?? [])
            .filter((i) => i.type !== 'separator' && i.type !== 'label')
            .flatMap((i) => (i.submenu ? i.submenu : [i]))
            .map((i) => (
              <button key={i.id} role="menuitem" disabled={i.disabled} data-danger={i.danger || undefined} onClick={() => onSelect?.(i.id)}>
                {i.label}
              </button>
            ))}
          {children}
        </div>
      )}
    </>
  ),
}))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const Scope = createContext('')
const seat = (sid: string, parent: string | null): Seat & { roleId: string } => ({
  seatId: sid,
  runId: 'a',
  parentSeatId: parent,
  roleId: sid,
  displayName: sid,
  currentGeneration: 1,
  currentSessionId: sid + '-session',
  nativeAgentName: sid,
  adoptedRoleRev: 1,
  adoptedMemoryRev: 1,
  pendingRoleRev: null,
  pendingMemoryRev: null,
  status: 'active',
})
function harness(call: ReturnType<typeof vi.fn>) {
  const releases = new Map<string, ReturnType<typeof vi.fn>>(),
    stops = new Map<string, ReturnType<typeof vi.fn>>(),
    approvals = new Set<string>()
  const childCatalogs = new Map<string, object[]>()
  const openView = vi.fn()
  function NativePermission({ locked }: { locked: boolean }) {
    const id = useContext(Scope)
    return <button disabled={locked} aria-label={'Access: ' + id} />
  }
  const providers = ['ACP', 'Link'].map(id => ({ id, name: id, models: [{ id: 'neon', name: 'Gemini 4 Neon' }] }))
  const state = { current: null, groups: providers, status: 'ready', failures: [], pending: null, error: null }
  const modelFace = () => ({ directory: { subscribe: () => () => {}, getSnapshot: () => state } })
  const loadCatalog = vi.fn(async () => {})
  const Picker: MemberPickerBinding['Picker'] = ({ directory, select, load, useMobile, useDocumentPortal }) => {
    expect(useMobile()).toBe(false)
    expect(useDocumentPortal()).toBeInstanceOf(Function)
    const { current, groups } = directory.getSnapshot()
    return <div aria-label="native model picker"><button onClick={load}>Load models</button>
      {groups.map(group => <section aria-label={group.name} key={group.id}>{group.models.map(model =>
        <button key={model.id} onClick={() => select({provider:group.id, model:model.id})}>{model.name}</button>)}</section>)}
      {current && <button onClick={() => select({...current, reasoningEffort:'high'})}>{current.provider} effort</button>}
    </div>
  }
  function Chat() {
    const id = useContext(Scope)
    return (
      <SessionChat
        {...({
          sessionId: id,
          useSession: () => true,
          useProjection: (key: string) => key === 'subagentCatalog' ? childCatalogs.get(id) : key === 'agentPreset' ? 'ptc' : undefined,
          useSessionStatus: () => approvals.has(id),
          useConversationViews: () => [
            { id: 'chat', label: 'Chat' },
            { id: 'trajectory', label: 'Trajectory:' + id },
          ],
          useStore: () => 'chat',
          selectView: vi.fn(),
          actions: { openView },
          renderSlot: (name: string) => name === 'roleTeam.headerActions' && <>
            <SessionPreset {...({ sessionId: id, useSession: () => false, useProjection: () => 'ptc' } as unknown as ComponentProps<typeof SessionPreset>)}>
              <span>PTC Mode</span>
            </SessionPreset>
            <button>badge:{id}</button>
          </>,
          renderFactorySlot: () => (
            <div data-conversation-region="chat">
              stream:{id}
              <ChildPermission
                {...({
                  sessionId: id,
                  useProjection: () => ({ currentValue: 'read-only' }),
                  useSession: () => false,
                  SessionProvider: ui.SessionProvider,
                  renderSlot: (name: string, { locked }: { locked: boolean }) =>
                    name === 'roleTeam.leadPermission' && <NativePermission locked={locked} />,
                } as unknown as ComponentProps<typeof ChildPermission>)}
              />
              <ChildControls
                {...({ sessionId: id, useSession: () => false, useMobile: () => false, useDocumentPortal: () => () => null, Picker, modelFace, loadCatalog,
                  save: async (seat: Seat, selection: NonNullable<Seat['selection']>) => {
                    await (call as Ui['call'])('selectSeatModel', {seatId:seat.seatId, generation:seat.currentGeneration, selection})
                    return {ok:true, value:undefined}
                  } } as unknown as ComponentProps<
                  typeof ChildControls
                >)}
              />
              {approvals.has(id) && <button>approve:{id}</button>}
            </div>
          ),
        } as unknown as ComponentProps<typeof SessionChat>)}
      />
    )
  }
  const ui: Ui = {
    prefillTrainingDraft: vi.fn(),
    sendTrainingMessage: vi.fn(async () => {}),
    waitTrainingSession: vi.fn(() => new Promise<never>(() => {})),
    sessionList: sessionCatalog('ready'),
    t: (key) => en.ui[key],
    call: call as Ui['call'],
    SessionProvider: ({ session, children }) => (
      <Scope.Provider value={(session as SessionReference).sessionId}>{children}</Scope.Provider>
    ),
    chat: () => <Chat />,
    retain: (target) => {
      const id = targetId(target),
        release = vi.fn(),
        cancel = vi.fn(async () => ({ ok: true, value: undefined }))
      releases.set(id, release)
      stops.set(id, cancel)
      const window = {
        entries: [
          {
            event: {
              seq: 1,
              type: 'user/message',
              data: { content: [{ type: 'text', text: 'history:' + id }] },
            },
          },
          { event: { seq: 2, type: 'tool/call', data: { callId: id + '-outer', name: 'run_code' } } },
          { event: { seq: 3, type: 'tool/ptc-dispatch-start', data: { subCallId: id + '-nested' } } },
        ],
        hasMore: false,
      }
      return {
        sessionId: id,
        ready: Promise.resolve(),
        release,
        binding: {
          session: {
            cancel,
            projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
          },
          eventSource: { subscribe: () => () => {}, getSnapshot: () => window },
        },
      } as unknown as SessionReference
    },
  }
  return {
    ui,
    mount: (node: ReactNode) => render(<Client.Provider value={ui}>{node}</Client.Provider>),
    releases,
    stops,
    childCatalogs,
    approvals,
    loadCatalog,
    openView,
  }
}
function sessionCatalog(phase: SessionListState['phase']) {
  let snapshot: SessionListState = { phase, ids: [], byId: {}, projectionsBySession: {} }
  const listeners = new Set<() => void>()
  return {
    get listenerCount() { return listeners.size },
    getSnapshot: () => snapshot,
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
    hydrate(id?: SessionReference['sessionId']) {
      snapshot = { ...snapshot, phase: 'ready', ids: id ? [id] : [], byId: id ? {
        [id]: { id, displayTitle: id, blank: true, running: false, updatedAt: 0, retainedBy: {} },
      } : {} }
      for (const fn of listeners) fn()
    },
  }
}
it.each(['appears', 'late', 'missing', 'unmount'] as const)('restores a pane during catalog hydration: %s', async (outcome) => {
  const h = harness(vi.fn())
  const id = 'restored' as SessionReference['sessionId']
  const list = sessionCatalog('pending')
  h.ui.sessionList = list
  const retain = vi.spyOn(h.ui, 'retain').mockImplementationOnce(() => {
    throw new Error('sessions.retain: unknown session ' + id)
  })
  const pane = h.mount(<SessionPane target={id} />)
  expect(screen.getByText(en.ui.loading)).toBeTruthy()
  expect(screen.queryByText(en.ui.retry)).toBeNull()
  if (outcome === 'unmount') pane.unmount()
  act(() => list.hydrate(outcome === 'missing' || outcome === 'late' ? undefined : id))
  if (outcome === 'unmount') {
    expect(retain).toHaveBeenCalledTimes(1)
    expect(list.listenerCount).toBe(0)
    return
  }
  if (outcome === 'missing' || outcome === 'late') {
    expect(screen.getByText(/unknown session restored/)).toBeTruthy()
    expect(retain).toHaveBeenCalledTimes(1)
    if (outcome === 'missing') fireEvent.click(screen.getByRole('button', { name: en.ui.retry }))
    else act(() => list.hydrate(id))
  }
  expect(await screen.findByText('stream:' + id)).toBeTruthy()
  expect(retain).toHaveBeenCalledTimes(2)
  expect(list.listenerCount).toBe(0)
  pane.unmount()
  expect(h.releases.get(id)).toHaveBeenCalledOnce()
})

it('uses the native preset chip as the only label and preserves preset selection in a blank chat', async () => {
  const h = harness(vi.fn())
  const select = vi.fn(async () => 'standard')
  h.ui.presets = { list: async () => [
    { id: 'ptc', label: 'PTC Mode', isDefault: true },
    { id: 'standard', label: 'Standard', isDefault: false },
  ], select }
  const props = { sessionId: 'blank-test', useSession: () => true, useProjection: () => 'ptc' }
  h.mount(<SessionPreset {...props as unknown as ComponentProps<typeof SessionPreset>}>
    <span>PTC Mode</span>
  </SessionPreset>)
  const trigger = await screen.findByRole('button', { name: /Agent mode · PTC Mode/i })
  await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false))
  expect(screen.getAllByText('PTC Mode')).toHaveLength(1)
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Standard' }))
  expect(select).toHaveBeenCalledWith('blank-test', 'standard')
})

it('routes each column, limits reset to eligible members, and moves reset into the focused chat toolbar', async () => {
  const lead = seat('chief', null)
  let child = { ...seat('scout', 'chief'), pendingMemoryRev: 2 as number | null }
  const run = {
    runId: 'a',
    leaderSeatId: 'chief',
    status: 'active',
    rootSessionId: 'chief-session',
    title: 'Alpha',
  }
  const call = vi.fn(async (method: string, input: any) => {
    switch (method) {
      case 'listTeams':
        return [run]
      case 'getTeam':
        return { run, seats: [lead, child] }
      case 'selectSeatModel':
        child = { ...child, selection: input.selection }
        return child
      case 'versionDecision':
        child = { ...child, pendingMemoryRev: null }
        return child
      case 'promptSeat':
        return { accepted: true, sessionId: child.currentSessionId }
      case 'resetSeat':
        child = { ...child, currentGeneration: 2, currentSessionId: 'scout-new' }
        return child
      default:
        throw Error(method + JSON.stringify(input))
    }
  })
  const h = harness(call)
  h.approvals.add('chief-session')
  const view = h.mount(<Workbench roles={[]} />)
  await screen.findByText('stream:scout-session')
  const column = (name: string) => within(document.getElementById('seat-' + name)!)
  expect(column('chief').queryByRole('textbox')).toBeNull()
  expect(column('chief').getByText('approve:chief-session')).toBeTruthy()
  expect(column('chief').queryByLabelText(en.ui.reset)).toBeNull()
  expect(column('chief').queryByLabelText(en.ui.history)).toBeNull()
  expect(column('chief').getByText('badge:chief-session').closest('.rt-session-bar')).toBeTruthy()
  expect(column('chief').getAllByText(/^(ptc|PTC Mode)$/)).toHaveLength(1)
  const scout = column('scout')
  expect(scout.getAllByText(/^(ptc|PTC Mode)$/)).toHaveLength(1)
  expect(scout.getByText('badge:scout-session').closest('.rt-session-bar')).toBeTruthy()
  expect(scout.queryByRole('textbox')).toBeNull()
  expect(scout.queryByRole('combobox')).toBeNull()
  expect(scout.queryByText(en.ui.followLeader, { exact: false })).toBeNull()
  expect(await scout.findByRole('button', { name: 'Access: chief-session' })).toBeTruthy()
  expect(scout.getByTitle(en.ui.readOnlyMode + ' · ' + en.ui.followLeader)).toBeTruthy()
  expect(scout.queryByRole('button', { name: 'Access: scout-session' })).toBeNull()
  expect(column('chief').queryByLabelText('native model picker')).toBeNull()
  fireEvent.click(scout.getByText('Load models'))
  expect(h.loadCatalog).toHaveBeenCalledWith('chief-session')
  expect(scout.getAllByText('Gemini 4 Neon')).toHaveLength(2)
  fireEvent.click(within(scout.getByRole('region', { name:'Link' })).getByText('Gemini 4 Neon'))
  fireEvent.click(await scout.findByText('Link effort'))
  await waitFor(() => expect(call).toHaveBeenCalledWith('selectSeatModel', {
    seatId:'scout', generation:1, selection:{provider:'Link', model:'neon', reasoningEffort:'high'},
  }))
  expect(scout.queryByText(en.ui.next)).toBeNull()
  expect(document.querySelector('.rt-controls .rt-chip')).toBeNull()
  expect(document.querySelectorAll('.rt-member-bar .rt-chip')).toHaveLength(2)
  fireEvent.click(screen.getByLabelText(en.ui.collapseTeams))
  expect(screen.queryByLabelText(en.ui.teamsList)).toBeNull()
  fireEvent.click(screen.getByLabelText(en.ui.expandTeams))
  expect(screen.getByLabelText(en.ui.teamsList)).toBeTruthy()
  const openScoutReset = () => {
    fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · scout` }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.ui.resetSession }))
  }
  fireEvent.click(document.getElementById('seat-scout')!)
  openScoutReset()
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.queryByRole('textbox')).toBeNull()
  expect(dialog.getByText(en.ui.resetHint.replace('{name}', 'scout'))).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: en.ui.reset }))
  await screen.findByText('stream:scout-new')
  expect(h.releases.get('scout-session')).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('resetSeat', { seatId: 'scout', generation: 1, handoff: '' })
  expect(scout.queryByLabelText(en.ui.history)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.ui.focus }))
  expect(document.querySelectorAll('.rt-column')).toHaveLength(1)
  expect(document.querySelector('.rt-column > header')).toBeNull()
  const toolbar = within(document.querySelector<HTMLElement>('.rt-column .rt-session-bar')!)
  expect(toolbar.getByRole('tablist')).toBeTruthy()
  openScoutReset()
  expect(screen.getByRole('dialog')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.ui.cancel }))
  view.unmount()
  expect(h.releases.get('scout-new')).toHaveBeenCalledOnce()
})
it('opens an archived team only when selected, and uses the native transcript for history', async () => {
  const run = {
    runId: 'a',
    title: 'Past team',
    status: 'archived',
    leaderSeatId: 'chief',
    rootSessionId: 'chief-session',
  }
  let removed = false
  const call = vi.fn(async (method: string) => {
    if (method === 'listTeams') return removed ? [] : [run]
    if (method === 'deleteTeam') return removed = true
    if (method === 'getTeam') return { run, seats: [{ ...seat('chief', null), status: 'archived' }] }
    throw Error(method)
  })
  const h = harness(call), mounted = h.mount(<Workbench roles={[]} />)
  await screen.findByText(en.ui.emptyTeams)
  expect(call).not.toHaveBeenCalledWith('getTeam', { runId: 'a' })
  fireEvent.click(screen.getByText(en.ui.archive))
  fireEvent.click(screen.getByRole('button', { name: 'Past team' }))
  const pane = await screen.findByRole('region', { name: en.ui.readOnly })
  expect(await within(pane).findByText('stream:chief-session')).toBeTruthy()
  expect(pane.querySelector('[data-read-only]')).toBeTruthy()
  fireEvent.click(screen.getByText(en.ui.focus))
  expect(document.querySelector('.rt-column > header')).toBeNull()
  expect(screen.queryByRole('button', { name: en.ui.reset })).toBeNull()
  const openDelete = () => {
    fireEvent.click(screen.getByRole('button', { name: /More actions.*Past team/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: en.ui.deleteTeam }))
    return within(screen.getByRole('dialog'))
  }
  fireEvent.click(openDelete().getByRole('button', { name: en.ui.cancel }))
  expect(screen.getByText('stream:chief-session')).toBeTruthy()
  expect(removed).toBe(false)
  fireEvent.click(openDelete().getByRole('button', { name: en.ui.deleteTeam }))
  await screen.findByText(en.ui.emptyTeams)
  await waitFor(() => expect(screen.queryByText('Past team')).toBeNull())
  expect(call).toHaveBeenCalledWith('deleteTeam', { runId: 'a' })
  mounted.unmount()
  h.mount(<Workbench roles={[]} />)
  await screen.findByText(en.ui.emptyTeams)
  expect(screen.queryByText('Past team')).toBeNull()
})
it('keeps both versions on a conflict and requires an explicit second save against the disk hash', async () => {
  const initial = {
    text: serializeMarkdown({ id: 'editor', name: 'Editor' }, 'first'),
    hash: 'a'.repeat(64),
  }
  const current = {
      text: serializeMarkdown({ id: 'editor', name: 'Editor' }, 'updated elsewhere'),
      hash: 'b'.repeat(64),
    },
    changed = vi.fn()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, code: 'conflict', current, proposed: 'mine' })
    .mockResolvedValueOnce({ ok: true, hash: 'c'.repeat(64) })
  harness(call).mount(<DocumentEditor file={{ roleId: 'editor' }} initial={initial} changed={changed} />)
  fireEvent.change(screen.getByLabelText(en.ui.body), { target: { value: 'my body' } })
  fireEvent.click(screen.getByRole('button', { name: en.ui.save }))
  await screen.findByText(en.ui.conflict)
  expect(screen.getByText(/updated elsewhere/)).toBeTruthy()
  expect(call.mock.calls[0][1].expectedHash).toBe(initial.hash)
  fireEvent.click(screen.getByText(en.ui.merge))
  expect(call).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText(en.ui.body), { target: { value: 'updated elsewhere and mine' } })
  fireEvent.click(screen.getByText(en.ui.save))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(call.mock.calls[1][1]).toMatchObject({
    expectedHash: current.hash,
    text: current.text + ' and mine',
  })
})
it('reviews each proposal only in its training session', async () => {
  const proposals = [
    { id: 'one', status: 'pending', diff: '+new role' },
    { id: 'two', status: 'pending', diff: '+habit', memoryId: 'habit' },
  ]
  const call = vi.fn(async (method: string, input: { proposalId?: string }) => {
    if (method === 'openTraining')
      return { trainingId: 'train-id', sessionId: 'training', proposals: [...proposals] }
    if (method === 'listMemories') return []
    if (method === 'readDocument') return null
    proposals.find((p) => p.id === input.proposalId)!.status =
      method === 'confirmProposal' ? 'confirmed' : 'rejected'
    return { ok: true }
  })
  const changed = vi.fn()
  harness(call).mount(
    <RoleLibrary roles={[{ id: 'editor', name: 'Editor', revision: 1 }]} changed={changed} />,
  )
  const first = (await screen.findByText('+new role')).closest('article')!,
    second = screen.getByText('+habit').closest('article')!
  fireEvent.click(within(first).getByText(en.ui.approve))
  await waitFor(() => expect(screen.queryByText('+new role')).toBeNull())
  fireEvent.click(within(second).getByText(en.ui.reject))
  await waitFor(() => expect(screen.queryByText(en.ui.proposals)).toBeNull())
  expect(changed).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('confirmProposal', { trainingId: 'train-id', proposalId: 'one' })
  expect(call).toHaveBeenCalledWith('rejectProposal', { trainingId: 'train-id', proposalId: 'two' })
})
it('retries partial team setup without creating a second root and preserves nested parents', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ run: { runId: 'alpha', leaderSeatId: 'root' } })
    .mockResolvedValueOnce({ seatId: 'sub' })
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ seatId: 'leaf' })
  const done = vi.fn()
  harness(call).mount(
    <TeamSetup
      roles={['chief', 'deputy', 'staff'].map((id) => ({ id, name: id, revision: 1 }))}
      close={() => {}}
      onDone={done}
    />,
  )
  fireEvent.change(screen.getByLabelText(en.ui.name), { target: { value: 'Alpha' } })
  fireEvent.change(screen.getByPlaceholderText('/workspace/project'), { target: { value: '/project' } })
  fireEvent.change(screen.getByLabelText(en.ui.addMember), { target: { value: 'deputy' } })
  fireEvent.click(screen.getByRole('button', { name: en.ui.add }))
  fireEvent.change(screen.getByLabelText(en.ui.addMember), { target: { value: 'staff' } })
  fireEvent.click(screen.getByRole('button', { name: en.ui.add }))
  const staffParent = screen.getByLabelText('staff · ' + en.ui.parent) as HTMLSelectElement
  const deputyOption = Array.from(staffParent.options).find((o) => o.textContent?.includes('deputy'))!
  fireEvent.change(staffParent, { target: { value: deputyOption.value } })
  fireEvent.click(screen.getByText(en.ui.create))
  await screen.findByText('offline')
  fireEvent.click(screen.getByText(en.ui.retry))
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(call.mock.calls.map((c) => c[0])).toEqual(['createTeam', 'addMember', 'addMember', 'addMember'])
  expect(call.mock.calls[3][1]).toMatchObject({ roleId: 'staff', parentSeatId: 'sub' })
})

it('saves an experience with no status to choose', async () => {
  const file = { roleId: 'editor', memoryId: 'review' }
  const call = vi.fn().mockResolvedValue({ ok: true, hash: 'a'.repeat(64) })
  harness(call).mount(<DocumentEditor file={file} initial={null} changed={() => {}} />)
  expect(screen.queryByRole('combobox')).toBeNull()
  fireEvent.change(screen.getByLabelText(en.ui.memoryTitle), { target: { value: 'Review habit' } })
  expect((screen.getByText(en.ui.save) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByLabelText(en.ui.memoryWhen), { target: { value: 'At review time' } })
  fireEvent.click(screen.getByText(en.ui.save))
  await screen.findByText(en.ui.saved)
  expect(call.mock.calls[0][1]).toMatchObject({
    ...file,
    expectedHash: null,
    text: expect.stringContaining('Review habit'),
  })
  expect(call.mock.calls[0][1].text).not.toContain('status:')
  expect(call.mock.calls[0][1].text).toContain('load: on_demand')
})
it('keeps team seat sessions alive across workspace switches and releases them on exit', async () => {
  const runs = ['alpha', 'beta'].map((id) => ({
    runId: id,
    title: id,
    status: 'active',
    rootSessionId: id + '-session',
    leaderSeatId: id,
  }))
  const call = vi.fn(async (method: string, input: { runId: string; content: string }) => {
    switch (method) {
      case 'listTeams':
        return runs
      case 'getTeam':
        return { run: runs.find((r) => r.runId === input.runId), seats: [seat(input.runId, null)] }
      case 'listRoles':
      case 'listTrainings':
        return []
      default:
        throw new Error(method)
    }
  })
  const h = harness(call)
  const rendered = new Map<string, SessionReference>()
  const Provider = h.ui.SessionProvider
  h.ui.SessionProvider = props => {
    const ref = props.session as SessionReference
    rendered.set(ref.sessionId, ref)
    return <Provider {...props} />
  }
  const view = h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teams }))
  fireEvent.click(await screen.findByRole('button', { name: 'alpha' }))
  await screen.findByText('stream:alpha-session')
  fireEvent.click(within(screen.getByLabelText(en.ui.teamsList)).getByRole('button', { name: 'beta' }))
  await screen.findByText('stream:beta-session')
  const original = rendered.get('alpha-session')!
  expect(original.release).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByLabelText(en.ui.teamsList)).getByRole('button', { name: 'alpha' }))
  await screen.findByText('stream:alpha-session')
  expect(rendered.get('alpha-session')).toBe(original)
  view.unmount()
  expect(original.release).toHaveBeenCalledOnce()
  expect(rendered.get('beta-session')!.release).toHaveBeenCalledOnce()
})
it('shows the effective library and writes the next path against the native settings revision', async () => {
  let configured = '/roles'
  const h = harness(vi.fn(async () => ({ activePath: '/roles', configuredPath: configured })))
  const write = vi.fn(async (path) => {
    configured = path
  })
  h.ui.settings = { read: async () => ({ revision: 5, writable: true }), write }
  h.mount(<LibrarySettings />)
  await screen.findByDisplayValue('/roles')
  fireEvent.change(screen.getByLabelText(en.ui.configured), { target: { value: '/next' } })
  fireEvent.click(screen.getByText(en.ui.save))
  await waitFor(() => expect(write).toHaveBeenCalledWith('/next', 5))
  expect(screen.getByText('/roles')).toBeTruthy()
})

function profileView() {
  return document.querySelector('.rt-split')?.getAttribute('data-view')
}

it('creates and publishes the named role before opening its first independent conversation', async () => {
  const changed = vi.fn()
  const call = vi.fn(async (method: string) => {
    if (method === 'createRole') return { ok: true, status: { roleId: 'auto-id', publishedRevision: 1 } }
    if (method === 'openTraining') return { roleId: 'auto-id', trainingId: 't', sessionId: 's' }
    return method === 'readDocument' ? null : []
  })
  harness(call).mount(<RoleLibrary roles={[]} changed={changed} />)
  fireEvent.click(screen.getByRole('button', { name: /New role/ }))
  const form = within(screen.getByRole('dialog'))
  expect(form.getAllByRole('textbox')).toHaveLength(2)
  expect(form.getByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultPermission }).disabled).toBe(true)
  fireEvent.change(form.getByLabelText(en.ui.name), { target: { value: 'Author' } })
  fireEvent.change(form.getByLabelText(en.ui.duty), { target: { value: 'Write stories' } })
  fireEvent.click(form.getByText(en.ui.create))
  await screen.findByText('stream:s')
  expect(profileView()).toBe('splitView')
  expect(screen.queryByRole('heading', { name: 'Author' })).toBeNull()
  expect(call).toHaveBeenCalledWith('createRole', {
    name: 'Author',
    summary: 'Write stories',
  })
  const methods = call.mock.calls.map(([method]) => method)
  expect(methods.indexOf('createRole')).toBeLessThan(methods.indexOf('openTraining'))
  expect(changed).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('openTraining', { roleId: 'auto-id' })
})

it('blocks a duplicate display name when creating or renaming a role', async () => {
  const roles = ['Author', 'Editor'].map((name) => ({ id: name.toLowerCase(), name, revision: 1 }))
  const call = vi.fn(async (method: string, ref: { roleId: string }) => {
    if (method === 'readDocument')
      return { text: serializeMarkdown({ id: ref.roleId, name: 'Author' }, ''), hash: 'a'.repeat(64) }
    return []
  })
  harness(call).mount(<RoleLibrary roles={roles} changed={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: en.ui.newRole }))
  const form = within(screen.getByRole('dialog'))
  fireEvent.change(form.getByLabelText(en.ui.name), { target: { value: ' eDiToR ' } })
  expect(form.getByText(en.ui.duplicateRole)).toBeTruthy()
  expect((form.getByRole('button', { name: en.ui.create }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(form.getByRole('button', { name: en.ui.close }))
  await screen.findByRole('heading', { name: 'Author' })
  fireEvent.click(screen.getByRole('button', { name: en.ui.edit }))
  fireEvent.change(await screen.findByLabelText(en.ui.name), { target: { value: 'eDiToR ' } })
  expect(screen.getByText(en.ui.duplicateRole)).toBeTruthy()
  expect((screen.getByRole('button', { name: en.ui.save }) as HTMLButtonElement).disabled).toBe(true)
  expect(call.mock.calls.some(([m]) => m === 'saveDocument' || m === 'createRole')).toBe(false)
})

function trainingStatus(ui: Ui) {
  const snapshots = new Map()
  const listeners = new Set<() => void>()
  ui.sessionStatus = { getSnapshot: () => snapshots, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
  return (id: string, state: object) => act(() => {
    snapshots.set(id, state)
    for (const fn of [...listeners]) fn()
  })
}

it('shows native activity for library roles and clears unread across the open role trainings', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const rows = [
    { roleId: 'writer', sessionId: 'writing', trainingId: '1' },
    { roleId: 'legacy', sessionId: 'older', trainingId: '2' },
    { roleId: 'legacy', sessionId: 'latest', trainingId: '3' },
  ]
  const call = vi.fn(async (method: string, args: { roleId: string }) => {
    if (method === 'listRoles') return [{ roleId: 'writer', publishedRevision: null }]
    if (method === 'listTrainings') return rows
    if (method === 'openTraining') return rows.findLast(row => row.roleId === args.roleId)
    return method === 'readDocument' ? null : []
  })
  const h = harness(call)
  const update = trainingStatus(h.ui)
  h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.library }))
  await screen.findByText('stream:writing')
  const button = screen.getByTitle('legacy')
  const dot = within(button)
  expect(dot.queryByRole('img')).toBeNull()
  update('latest', { completionUnread: true })
  expect(dot.getByRole('img', { name: en.ui.seatUnread })).toBeTruthy()
  update('older', { running: true })
  expect(dot.getByRole('img', { name: en.ui.seatWorking })).toBeTruthy()
  update('latest', { running: true, pendingInteraction: { kind: 'approval' } })
  expect(dot.getByRole('img', { name: en.ui.seatApproval })).toBeTruthy()
  update('older', { completionUnread: true })
  update('latest', { completionUnread: true })
  fireEvent.click(button)
  await screen.findByText('stream:latest')
  await waitFor(() => expect(dot.queryByRole('img')).toBeNull())
  expect(call.mock.calls.filter(([method]) => method === 'listTrainings')).toHaveLength(1)
  focus.mockRestore()
})

it('preserves a pasted image on A → B → A and releases a deleted background role and the open role on exit', async () => {
  const reopen = Promise.withResolvers<void>()
  let delayOpen = false
  let ids = ['draft-a', 'draft-b']
  const row = (roleId: string) => ({ roleId, trainingId: 't-' + roleId, sessionId: 's-' + roleId })
  const call = vi.fn(async (method: string, args: { roleId: string }) => {
    if (method === 'listRoles') return ids.map(roleId => ({ roleId, publishedRevision: null }))
    if (method === 'listTrainings') return ids.map(row)
    if (method === 'openTraining') {
      if (delayOpen && args.roleId === 'draft-a') await reopen.promise
      return row(args.roleId)
    }
    if (method === 'deleteRole') { ids = ids.filter(id => id !== args.roleId); return { ok: true } }
    return method === 'readDocument' ? null : []
  })
  const h = harness(call)
  const shells = new Map<string, File[]>()
  const retain = h.ui.retain
  h.ui.retain = vi.fn(target => {
    const ref = retain(target)
    shells.set(ref.sessionId, [])
    const drop = ref.release
    ref.release = () => { shells.delete(ref.sessionId); drop() }
    return ref
  })
  function Composer() {
    const id = useContext(Scope)
    const files = shells.get(id)!
    const [, refresh] = useState(0)
    return <div aria-label={id} onPaste={e => {
      files.push(...Array.from(e.clipboardData.files))
      refresh(n => n + 1)
    }}>{files.map(f => f.name).join(', ')}</div>
  }
  h.ui.chat = () => <Composer />
  const view = h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.library }))
  const image = new File(['image'], 'pending.png', { type: 'image/png' })
  fireEvent.paste(await screen.findByLabelText('s-draft-a'), { clipboardData: { files: [image] } })
  fireEvent.click(screen.getByTitle('draft-b'))
  await screen.findByLabelText('s-draft-b')
  expect(h.releases.get('s-draft-a')).not.toHaveBeenCalled()
  delayOpen = true
  fireEvent.click(screen.getByTitle('draft-a'))
  expect(screen.getByLabelText('s-draft-a').textContent).toBe('pending.png')
  await act(async () => reopen.resolve())
  expect(shells.get('s-draft-a')?.[0]).toBe(image)
  expect(h.ui.retain).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByTitle('draft-b'))
  await screen.findByLabelText('s-draft-b')
  fireEvent.click(within(screen.getByTitle('draft-a').parentElement!).getByRole('button', { name: /More actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.deleteRole }))
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.deleteRole }) as HTMLButtonElement
  await waitFor(() => expect(confirm.disabled).toBe(false))
  fireEvent.click(confirm)
  await waitFor(() => expect(h.releases.get('s-draft-a')).toHaveBeenCalledOnce())
  expect(shells.size).toBe(1)
  view.unmount()
  expect(shells.size).toBe(0)
  expect(h.releases.get('s-draft-b')).toHaveBeenCalledOnce()
})

it.each([true, false])('evicts the least recently visited idle pane, protecting attachments when observable (%s)', (hasInput) => {
  const sessions = new WorkspaceSessions()
  const h = harness(vi.fn())
  for (let i = 0; i < 9; i++) {
    const id = 'session-' + i
    const lease = sessions.acquire('seat/' + i, sessionTarget(id), t => {
      const ref = h.ui.retain(t)
      if (hasInput) Object.assign(ref.binding, { ctx: { get: () => ({ input: { for: () => ({
        state: { getSnapshot: () => ({ attachmentIds: i === 0 ? ['image'] : [] }) },
      }) } }) } })
      return ref
    })
    lease.release()
  }
  expect(h.releases.get('session-' + (hasInput ? 1 : 0))).toHaveBeenCalledOnce()
  expect(h.releases.get('session-' + (hasInput ? 0 : 1))).not.toHaveBeenCalled()
  sessions.clear()
  for (const release of h.releases.values()) expect(release).toHaveBeenCalledOnce()
})

it('discards failed acquisitions and lets an active pane finish before releasing its replaced binding', async () => {
  const sessions = new WorkspaceSessions(), h = harness(vi.fn())
  const target = sessionTarget('first')
  const failure = Promise.withResolvers<SessionReference['binding']>()
  const lease = sessions.acquire('seat/a', target, t => Object.assign(h.ui.retain(t), { ready: failure.promise }))
  failure.reject(new Error('failed to open'))
  await expect(lease.reference.ready).rejects.toThrow('failed to open')
  lease.release()
  expect(lease.reference.release).toHaveBeenCalledOnce()
  const retry = sessions.acquire('seat/a', target, h.ui.retain)
  const replacement = sessions.acquire('seat/a', sessionTarget('second'), h.ui.retain)
  expect(retry.reference.release).not.toHaveBeenCalled()
  retry.release()
  expect(retry.reference.release).toHaveBeenCalledOnce()
  sessions.clear()
  replacement.release()
  expect(replacement.reference.release).toHaveBeenCalledOnce()
})

it('refreshes the role indicator after opening the first training and replacing it', async () => {
  let sessionId = ''
  const reopened = Promise.withResolvers<void>()
  const row = () => ({ roleId: 'designer', trainingId: 'training-' + sessionId, sessionId })
  const call = vi.fn(async (method: string) => {
    if (method === 'listRoles') return [{ roleId: 'designer', publishedRevision: null }]
    if (method === 'listTrainings') return sessionId ? [row()] : []
    if (method === 'openTraining') {
      sessionId ||= 'first'
      if (sessionId === 'replacement') await reopened.promise
      return row()
    }
    if (method === 'createTraining') { sessionId = 'replacement'; return row() }
    return method === 'readDocument' ? null : []
  })
  const h = harness(call)
  const update = trainingStatus(h.ui)
  update('first', { running: true })
  update('replacement', { pendingInteraction: { kind: 'approval' } })
  h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.library }))
  const dot = within(await within(screen.getByRole('complementary', { name: en.ui.rolesList })).findByTitle('designer'))
  expect(await dot.findByRole('img', { name: en.ui.seatWorking })).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: en.ui.newTraining }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.confirm }))
  expect(await dot.findByRole('img', { name: en.ui.seatApproval })).toBeTruthy()
  reopened.resolve()
  await screen.findByText('stream:replacement')
  expect(h.releases.get('first')).toHaveBeenCalledOnce()
  update('replacement', {})
  expect(dot.queryByRole('img')).toBeNull()
  expect(call.mock.calls.filter(([method]) => method === 'listTrainings')).toHaveLength(3)
})

it('starts coaching immediately without a team debrief entry', async () => {
  const row = { trainingId: 't', sessionId: 'coach-session', roleId: 'author', mode: 'coach' }
  const call = vi.fn(async (method: string) => {
    if (method === 'openTraining') return row
    return method === 'readDocument' ? null : []
  })
  harness(call).mount(
    <RoleLibrary roles={[{ id: 'author', name: 'Author', revision: 1 }]} changed={() => {}} />,
  )
  await screen.findByText('stream:coach-session')
  expect(screen.getByText('badge:coach-session').closest('.rt-session-bar')).toBeTruthy()
  const toolbar = screen
    .getAllByRole('tablist')
    .map((el) => el.closest<HTMLElement>('.rt-session-bar'))
    .find(Boolean)!
  expect(within(toolbar).getByRole('button', { name: en.ui.newTraining })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: en.ui.training })).toBeNull()
  expect(call).toHaveBeenCalledWith('openTraining', { roleId: 'author' })
  expect(call).not.toHaveBeenCalledWith('listTeams', {})
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: en.ui.debrief })).toBeNull()
})

it('requires a title and trigger for a plain-language experience, including for a legacy training-only role', async () => {
  const changed = vi.fn()
  const call = vi.fn(async (method: string) => (method === 'rememberExperience' ? 'note-id' : null))
  harness(call).mount(<Documents roleId="scout" revision={null} changed={changed} />)
  fireEvent.click(screen.getByRole('button', { name: en.ui.newMemory }))
  fireEvent.change(screen.getByLabelText(en.ui.experienceBody), {
    target: { value: '  Check the source.  ' },
  })
  expect((screen.getByRole('button', { name: en.ui.remember }) as HTMLButtonElement).disabled).toBe(true)
  expect(within(screen.getByRole('dialog')).queryByRole('combobox')).toBeNull()
  fireEvent.change(screen.getByLabelText(en.ui.memoryTitle), { target: { value: 'Source check' } })
  fireEvent.change(screen.getByLabelText(en.ui.memoryWhen), { target: { value: 'Review' } })
  fireEvent.click(screen.getByRole('button', { name: en.ui.remember }))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(call).toHaveBeenCalledWith('rememberExperience', { roleId: 'scout', title: 'Source check', when: 'Review', body: 'Check the source.' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(en.ui.savedDirty)).toBeNull()
  expect(screen.queryByLabelText(en.ui.memoryTitle)).toBeNull()
})

it('rebinds the only visible training chat and releases the previous session', async () => {
  let current = { roleId: 'scout', trainingId: 'old', sessionId: 'previous' }
  const call = vi.fn(async (method: string) => {
    if (method === 'openTraining') return current
    if (method === 'listMemories') return []
    if (method === 'readDocument') return null
    if (method === 'createTraining') current = { ...current, trainingId: 'new', sessionId: 'fresh' }
    return current
  })
  const h = harness(call)
  h.mount(<RoleLibrary roles={[{ id: 'scout', name: 'Scout', revision: 1 }]} changed={() => {}} />)
  await screen.findByText('stream:previous')
  const fresh = screen.getByRole('button', { name: en.ui.newTraining })
  const supplement = screen.getByRole('button', { name: en.ui.newMemory })
  for (const key of ['variant', 'size', 'icon']) expect(fresh.dataset[key]).toBe(supplement.dataset[key])
  fireEvent.click(fresh)
  const dialog = within(screen.getByRole('dialog', { name: en.ui.newTraining }))
  expect(dialog.getByText(en.ui.freshChatHint)).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: en.ui.cancel }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('stream:previous')).toBeTruthy()
  expect(call.mock.calls.some(([method]) => method === 'createTraining')).toBe(false)
  fireEvent.click(fresh)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.confirm }))
  await screen.findByText('stream:fresh')
  expect(screen.queryByText('stream:previous')).toBeNull()
  expect(h.releases.get('previous')).toHaveBeenCalledOnce()
})

it('reads with native Markdown, edits inline, and returns to reading after cancel, save, back and restore', async () => {
  const changed = vi.fn()
  const meta = { id: 'editor', name: 'Editor', summary: 'Duty' }
  const body = '## Current\n\n**Detail**'
  let file = { text: serializeMarkdown(meta, body), hash: 'f'.repeat(64) }
  const memory = { id: 'lesson', title: 'Lesson', scope: 'role_long_term', createdAt: new Date().toISOString() }
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'listMemories') return ['lesson']
    if (method === 'readDocument') return input.memoryId
      ? { text: serializeMarkdown(memory, '- Note'), hash: 'a'.repeat(64) } : file
    if (method === 'saveDocument') {
      file = { text: input.text, hash: 'b'.repeat(64) }
      return { ok: true, hash: file.hash }
    }
    if (method === 'roleHistory')
      return [2, 1].map((n) => ({
        publishedRevision: n, publishedAt: '2026-11-23T00:00:00Z',
        role: { meta, body: '# Version ' + n }, changeSummary: { en: 'Changes in ' + n, zh: '更新 ' + n },
      }))
    if (method === 'restoreRole') {
      file = { text: serializeMarkdown(meta, '# Version ' + input.revision), hash: 'c'.repeat(64) }
      return { ok: true, status: {} }
    }
    return []
  })
  harness(call).mount(<RoleLibrary roles={[{ ...meta, revision: 3 }]} changed={changed} />)
  const btn = (name: string) => screen.getByRole('button', { name })
  await screen.findByText('- Note')
  const fields = screen.getAllByRole('term')
  expect(fields.map(field => field.textContent)).toEqual([en.ui.name, en.ui.duty, en.ui.body])
  const values = screen.getAllByRole('definition')
  expect(values.map(value => value.textContent)).toEqual(['Editor', 'Duty', body])
  expect(within(values[2]).getByTestId('native-markdown')).toBeTruthy()
  expect(screen.getAllByTestId('native-markdown').map((el) => el.textContent)).toEqual([body, '- Note'])
  expect(screen.queryByRole('button', { name: 'Source' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: en.ui.body })).toBeNull()
  fireEvent.click(btn(en.ui.edit))
  fireEvent.change(screen.getByLabelText(en.ui.body), { target: { value: 'discard' } })
  fireEvent.click(btn(en.ui.cancel))
  fireEvent.doubleClick(screen.getByLabelText(en.ui.body))
  const editor = screen.getByLabelText<HTMLTextAreaElement>(en.ui.body)
  expect(editor.value).toBe(body)
  fireEvent.change(editor, { target: { value: '# New' } })
  fireEvent.click(btn(en.ui.expandProfile))
  expect(profileView()).toBe('settingsOnly')
  expect(screen.queryByRole('button', { name: en.ui.collapseProfile })).toBeNull()
  expect(editor.isConnected).toBe(true)
  fireEvent.click(btn(en.ui.save))
  await screen.findByText('# New')
  expect(screen.queryByRole('textbox', { name: en.ui.body })).toBeNull()
  fireEvent.click(btn(en.ui.restoreSplit))
  fireEvent.click(btn(en.ui.collapseProfile))
  for (const key of ['variant', 'size'])
    expect(btn(en.ui.card).dataset[key]).toBe(btn(en.ui.newTraining).dataset[key])
  fireEvent.click(btn(en.ui.card))
  expect(profileView()).toBe('splitView')
  fireEvent.click(btn(en.ui.roleHistory))
  await screen.findByText('+# Version 2')
  fireEvent.click(btn(en.ui.back))
  await screen.findByText('# New')
  fireEvent.click(btn(en.ui.roleHistory))
  const history = within(screen.getByRole('region', { name: en.ui.roleHistory }))
  fireEvent.click(await history.findByRole('button', { name: /^Revision 1 / }))
  expect(history.getByRole('button', { name: en.ui.diffCurrent }).getAttribute('aria-pressed')).toBe('true')
  expect(history.getByText('+# Version 1')).toBeTruthy()
  expect(history.getByText('-# New')).toBeTruthy()
  expect(history.getByText('Changes in 1')).toBeTruthy()
  expect(history.getByRole('button', { name: en.ui.restoreRole }).closest('header')).toBeTruthy()
  fireEvent.click(history.getByRole('button', { name: en.ui.fullVersion }))
  expect(history.getByTestId('native-markdown').textContent).toBe('# Version 1')
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(btn(en.ui.restoreRole))
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(2))
  await screen.findByText('# Version 1')
  expect(screen.queryByRole('region', { name: en.ui.roleHistory })).toBeNull()
  expect(call).toHaveBeenCalledWith('restoreRole', {
    roleId: 'editor', revision: 1, expectedHash: 'b'.repeat(64),
  })
})

it.each(['collapse', 'switch'] as const)('protects profile edits on %s and leaves only after a successful save', async kind => {
  const roles = ['alpha', 'beta'].map(id => ({ id, name: id.toUpperCase(), revision: 1 }))
  const file = { text: '---\n# Preserve this comment\nid: alpha\nname: ALPHA\n---\nOriginal', hash: 'a'.repeat(64) }
  let refuse = false
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'readDocument') return input.roleId === 'alpha' ? file : {
      text: serializeMarkdown({ id: 'beta', name: 'BETA' }, 'Second'), hash: 'b'.repeat(64),
    }
    if (method === 'saveDocument') {
      if (refuse) return { ok: false, code: 'conflict', current: { ...file }, proposed: input.text }
      Object.assign(file, { text: input.text, hash: 'c'.repeat(64) })
      return { ok: true, hash: file.hash }
    }
    return []
  })
  const buffers = new Map()
  harness(call).mount(<EditorBuffers.Provider value={buffers}><RoleLibrary roles={roles} changed={vi.fn()} /></EditorBuffers.Provider>)
  const button = (name: string) => screen.getByRole('button', { name })
  const click = (name: string) => fireEvent.click(button(name))
  const edit = async () => {
    await screen.findByRole('heading', { name: 'ALPHA' })
    click(en.ui.edit)
    return screen.getByRole<HTMLTextAreaElement>('textbox', { name: en.ui.body })
  }
  const leave = () => click(kind === 'collapse' ? en.ui.collapseProfile : 'BETA')
  const back = async () => {
    if (kind === 'collapse') {
      await waitFor(() => expect(profileView()).toBe('chatOnly'))
      click(en.ui.card)
    } else {
      await screen.findByRole('heading', { name: 'BETA' })
      click('ALPHA')
    }
    await screen.findByRole('heading', { name: 'ALPHA' })
    expect(screen.queryByRole('textbox', { name: en.ui.body })).toBeNull()
  }
  click('ALPHA')
  if (profileView() === 'chatOnly') click(en.ui.card)
  await edit()
  const summary = screen.getByRole('textbox', { name: en.ui.duty })
  fireEvent.change(summary, { target: { value: 'changed' } })
  fireEvent.change(summary, { target: { value: '' } })
  leave()
  expect(screen.queryByRole('dialog')).toBeNull()
  await back()

  const change = async () => fireEvent.change(await edit(), { target: { value: 'New draft' } })
  await change()
  leave()
  click(en.ui.keepEditing)
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: en.ui.body }).value).toBe('New draft')
  leave()
  click(kind === 'collapse' ? en.ui.discardCollapse : en.ui.discardSwitch)
  await back()
  expect(buffers.size).toBe(0)
  expect(file.text).toContain('Original')
  expect(call.mock.calls.some(([method]) => method === 'saveDocument')).toBe(false)

  await change()
  leave()
  refuse = true
  const save = kind === 'collapse' ? en.ui.saveCollapse : en.ui.saveSwitch
  click(save)
  await screen.findByText(en.ui.conflict, { exact: true })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: en.ui.body }).value).toBe('New draft')
  click(en.ui.merge)
  refuse = false
  leave()
  click(save)
  await back()
  expect(file.text).toContain('New draft')
  expect(buffers.size).toBe(0)
  expect(await screen.findByText('New draft')).toBeTruthy()
})

it.each(['rt-app', 'rt-settings', 'rt-modal-content'])('keeps the focused field border in %s', scope => {
  const style = document.createElement('style')
  // jsdom does not resolve custom properties in border shorthands.
  style.textContent = 'select:focus, input:focus, textarea:focus { border: 0; }\n' +
    readFileSync('src/client/ui.css', 'utf8')
      .replaceAll('var(--dsw-alias-border-l3)', '#777')
      .replaceAll('var(--dsw-alias-state-business-primary)', '#3366cc')
  document.head.append(style)
  try {
    const { container } = render(<div className={scope}>
      <div className="rt-defaults"><select><option>A</option><option>B</option></select></div>
      <input /><textarea />
      <div className="rt-transcript"><select><option>A</option></select></div>
    </div>)
    for (const field of Array.from(container.querySelectorAll<HTMLElement>('select, input, textarea'))) {
      if (field.closest('.rt-transcript')) {
        field.focus()
        expect(getComputedStyle(field).borderTopWidth).not.toBe('1px')
        continue
      }
      field.focus()
      if (field instanceof HTMLSelectElement) fireEvent.change(field, { target: { value: 'B' } })
      expect(document.activeElement).toBe(field)
      expect(getComputedStyle(field).borderTopWidth).toBe('1px')
      expect(getComputedStyle(field).borderTopColor).toBe('rgb(51, 102, 204)')
    }
  } finally { style.remove() }
})

it('chains split-view scrolling and gives the full profile a single scroll surface', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync('src/client/ui.css', 'utf8')
  document.head.append(style)
  try {
    const file = { text: serializeMarkdown({ id: 'layout', name: 'Layout' }, 'Paragraph\n\n'.repeat(80)), hash: 'a'.repeat(64) }
    const call = vi.fn(async (method: string) => method === 'readDocument' ? file : [])
    harness(call).mount(<RoleLibrary roles={[{ id: 'layout', name: 'Layout', revision: 1 }]} changed={vi.fn()} />)
    const box = await screen.findByRole('definition', { name: en.ui.body })
    expect(screen.getAllByRole('definition')[1].textContent).toBe('—')
    expect(getComputedStyle(box).overflow).toBe('auto')
    expect(getComputedStyle(box).overscrollBehavior).toBe('auto')
    expect(getComputedStyle(box).maxHeight).toBe('min(280px, 36vh)')
    fireEvent.click(screen.getByRole('button', { name: en.ui.expandProfile }))
    expect(getComputedStyle(box).maxHeight).toBe('none')
    expect(getComputedStyle(box).overflow).toBe('visible')
    expect(getComputedStyle(box.closest('.rt-docs')!).overflowX).toBe('hidden')
    expect(getComputedStyle(box.closest('.rt-docs')!).overflowY).toBe('auto')
    const lessons = screen.getByRole('heading', { name: en.ui.memories })
    expect(box.compareDocumentPosition(lessons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  } finally { style.remove() }
})

it('preserves active-phase sticky composer layout for main-variant single-column transcripts without overriding composer overlays', () => {
  const cssText = readFileSync('src/client/ui.css', 'utf8')
  const style = document.createElement('style')
  style.textContent = cssText
  document.head.append(style)
  try {
    const { container } = render(
      <div className="rt-chat">
        <div className="rt-transcript">
          <div data-conversation-content="" data-conversation-variant="main" data-content-phase="active">
            <div data-conversation-scroll="">
              <div data-slot="conversation.session">
                <div className="view-area-chat" />
              </div>
              <div data-composer-seat="" className="seat-chat" />
            </div>
          </div>
          <div data-conversation-content="" data-conversation-variant="main" data-content-phase="active">
            <div data-conversation-scroll="">
              <div data-slot="conversation.session">
                <div className="view-area-overlay">
                  <div data-conversation-composer-overlay="" />
                </div>
              </div>
              <div data-composer-seat="" className="seat-overlay" />
            </div>
          </div>
        </div>
      </div>,
    )
    const content = container.querySelector<HTMLElement>('[data-conversation-content]')!
    expect(getComputedStyle(content).overflow).toBe('hidden')
    const chatSeat = container.querySelector<HTMLElement>('.seat-chat')!
    const chatViewArea = container.querySelector<HTMLElement>('.view-area-chat')!
    const overlaySeat = container.querySelector<HTMLElement>('.seat-overlay')!
    const overlayViewArea = container.querySelector<HTMLElement>('.view-area-overlay')!
    expect(getComputedStyle(chatViewArea).flex).toBe('1 0 auto')
    expect(getComputedStyle(chatViewArea).minHeight).toBe('auto')
    expect(getComputedStyle(chatSeat).position).toBe('sticky')
    expect(getComputedStyle(chatSeat).bottom).toBe('0px')
    expect(getComputedStyle(chatSeat).marginTop).toBe('auto')
    expect(getComputedStyle(chatSeat).zIndex).toBe('9')
    expect(getComputedStyle(overlayViewArea).flex).not.toBe('1 0 auto')
    expect(getComputedStyle(overlaySeat).position).not.toBe('sticky')
    expect(getComputedStyle(overlaySeat).zIndex).toBe('9')
  } finally { style.remove() }
})

it('reports the file and line when a saved document has invalid frontmatter', async () => {
  const call = vi.fn(async (method: string) => method === 'readDocument'
    ? { text: '---\nid: [\n---\n', hash: 'a'.repeat(64) } : [])
  harness(call).mount(<Documents roleId="editor" revision={1} changed={() => {}} />)
  expect((await screen.findByRole('alert')).textContent).toMatch(/editor\/role.md · Line \d+/)
  expect(screen.queryByRole('button', { name: 'Source' })).toBeNull()
})
it('confirms the selected role by name and hash, supports cancel and clears the last role after deletion', async () => {
  const changed = vi.fn()
  const file = {
    text: serializeMarkdown({ id: 'writer', name: 'Writer' }, 'Write'),
    hash: 'a'.repeat(64),
  }
  const call = vi.fn(async (method: string) => {
    if (method === 'readDocument') return file
    if (method === 'deleteRole') return { ok: true }
    return []
  })
  harness(call).mount(
    <RoleLibrary roles={[{ id: 'writer', name: 'Writer', revision: 1 }]} changed={changed} />,
  )
  fireEvent.click(
    within(screen.getByRole('complementary', { name: en.ui.rolesList })).getByRole('button', {
      name: /More actions/,
    }),
  )
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.deleteRole }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Writer')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: en.ui.cancel }))
  expect(call.mock.calls.some(([method]) => method === 'deleteRole')).toBe(false)
  expect(document.querySelector('.rt-detail > header')).toBeNull()
  fireEvent.click(within(screen.getByRole('complementary', { name: en.ui.rolesList }))
    .getByRole('button', { name: /More actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.deleteRole }))
  const confirm = within(screen.getByRole('dialog')).getByRole('button', {
    name: en.ui.deleteRole,
  }) as HTMLButtonElement
  await waitFor(() => expect(confirm.disabled).toBe(false))
  fireEvent.click(confirm)
  await screen.findByText(en.ui.emptyRoles)
  expect(changed).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('deleteRole', { roleId: 'writer', expectedHash: file.hash })
})

it('reads fresh seat and task owner labels when returning from a role library rename', async () => {
  const lead = seat('reviewer', null)
  const run = { runId: 'rename', title: 'Editorial', status: 'active',
    leaderSeatId: lead.seatId, rootSessionId: lead.currentSessionId }
  let name = 'Reviewer', revision = 1
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'listRoles') return [{ roleId: lead.roleId, publishedRevision: revision }]
    if (method === 'readSnapshot') return { role: { meta: { name }, body: 'Check the draft' }, memories: [] }
    if (method === 'readDocument') return {
      text: serializeMarkdown({ id: lead.roleId, name }, 'Check the draft'), hash: 'f'.repeat(64),
    }
    if (method === 'saveDocument') {
      name = parseMarkdown(input.text, roleMeta, lead.roleId, 'role.md').meta.name
      revision++
      return { ok: true, hash: 'a'.repeat(64) }
    }
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats: [{ ...lead, displayName: name }] }
    return []
  })
  const h = harness(call)
  const retain = h.ui.retain
  const tasks = { tasks: [{ id: 'review', subject: 'Review draft', status: 'pending',
    ownerId: lead.currentSessionId, blockedBy: [] }] }
  h.ui.retain = target => {
    const ref = retain(target)
    ref.binding.session.projections.faceOf = () => ({ getSnapshot: () => tasks, subscribe: () => () => {} })
    return ref
  }
  h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teams }))
  const chip = () => document.querySelector('.rt-chip[data-seat="reviewer"] .rt-seat-name')
  await waitFor(() => expect(chip()?.textContent).toBe('Reviewer'))
  fireEvent.click(await screen.findByRole('button', { name: en.ui.library }))
  fireEvent.click(await screen.findByRole('button', { name: en.ui.edit }))
  fireEvent.change(screen.getByLabelText(en.ui.name), { target: { value: 'Copy editor' } })
  fireEvent.click(screen.getByRole('button', { name: en.ui.save }))
  await screen.findByRole('button', { name: 'Copy editor' })
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teams }))
  await waitFor(() => expect(chip()?.textContent).toBe('Copy editor'))
  expect(screen.getByRole('button', { name: run.title }).getAttribute('aria-current')).toBe('page')
  fireEvent.click(screen.getByRole('button', { name: en.ui.teamPanel }))
  fireEvent.click(screen.getByRole('tab', { name: /^Tasks/ }))
  const board = within(await screen.findByRole('region', { name: en.ui.taskBoard }))
  expect(board.getByRole('button', { name: 'Copy editor' })).toBeTruthy()
})

it('restores the last role, role view, page and team after leaving the panel', async () => {
  const runs = ['North', 'South'].map((id) => ({
    runId: id,
    title: id,
    status: 'active',
    leaderSeatId: id,
    rootSessionId: id + '-session',
  }))
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'listRoles')
      return ['Writer', 'Editor'].map((roleId) => ({ roleId, publishedRevision: 1 }))
    if (method === 'readSnapshot') return { role: { meta: { name: input }, body: 'role' }, memories: [] }
    if (method === 'listTeams') return runs
    if (method === 'getTeam')
      return { run: runs.find((r) => r.runId === input.runId), seats: [seat(input.runId, null)] }
    if (method === 'openTraining')
      return { trainingId: input.roleId, sessionId: input.roleId + '-session', roleId: input.roleId }
    if (method === 'readDocument') return null
    return []
  })
  const h = harness(call)
  let panel = h.mount(<App />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teams }))
  fireEvent.click(await screen.findByRole('button', { name: 'South' }))
  await screen.findByText('Trajectory:South-session')
  fireEvent.click(await screen.findByRole('button', { name: en.ui.library }))
  fireEvent.click(await screen.findByRole('button', { name: 'Editor' }))
  fireEvent.click(await screen.findByText('Trajectory:Editor-session'))
  expect(h.openView).toHaveBeenCalledWith('trajectory', { kind: 'tool-call', callId: 'Editor-session-nested' })
  fireEvent.click(screen.getByRole('button', { name: en.ui.expandProfile }))
  fireEvent.click(screen.getByRole('button', { name: 'Writer' }))
  expect(profileView()).toBe('splitView')
  fireEvent.click(screen.getByRole('button', { name: en.ui.collapseProfile }))
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }))
  expect(profileView()).toBe('settingsOnly')
  panel.unmount()
  panel = h.mount(<App />)
  await screen.findByRole('button', { name: en.ui.restoreSplit })
  expect(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-current')).toBe('page')
  expect(profileView()).toBe('settingsOnly')
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teams }))
  await screen.findByText('Trajectory:South-session')
  panel.unmount()
  h.mount(<App />)
  await screen.findByText('Trajectory:South-session')
})

it('routes preview gestures to the originating session before native actions run', async () => {
  const { ui } = harness(vi.fn())
  const activate = vi.fn()
  const openFile = vi.fn()
  const leave = vi.fn()
  const observed: string[] = []
  const child = sessionTarget('member-session', 'lead-session')
  ui.preview = { activate, openFile, leave, setDefault: () => () => {}, subscribe: () => () => {},
    state: () => 'closed', shortcut: () => undefined, toggle: vi.fn() }
  ui.chat = () => (
    <div data-chat-flow="">
      <button>Ordinary control</button>
      <a href="https://example.org" onContextMenu={() => observed.push(targetId(activate.mock.lastCall![0]))}>URL</a>
      <button tabIndex={0} onClick={() => observed.push(targetId(activate.mock.lastCall![0]))}>File</button>
      <button type="button" className="_xyz_fileMention _xyz_fileLink" title="docs/spec.md"
        onClick={() => observed.push('md:' + targetId(activate.mock.lastCall![0]))}>MarkdownFile</button>
      <a href="file:///Users/zjx/project/seo-digicam-spec.md#L12-L20">LocalFileUrl</a>
      <div data-changed-files="" data-single="true">
        <button type="button" aria-label="View diff for keyword-radar-editable.html"
          onClick={() => observed.push('changed:' + targetId(activate.mock.lastCall![0]))}>
          <span>已编辑 keyword-radar-editable.html</span>
        </button>
        <button type="button" aria-expanded={false}>Show all files</button>
      </div>
      <div data-presented-file="">
        <button type="button" aria-label="Preview html"
          onClick={() => observed.push('presented:' + targetId(activate.mock.lastCall![0]))}>PresentedPreview</button>
        <div><button type="button">RevealInFinder</button></div>
      </div>
      <button type="button" data-plan-card="call-1"
        onClick={() => observed.push('plan:' + targetId(activate.mock.lastCall![0]))}>PlanCard</button>
      <div data-plan-review-key="rev-1">
        <button type="button" className="_abc_reviewLink"
          onClick={() => observed.push('plan-review:' + targetId(activate.mock.lastCall![0]))}>FullPlan</button>
        <button type="button">ApprovePlan</button>
      </div>
      <button type="button" data-compaction-seq="42"
        onClick={() => observed.push('compaction:' + targetId(activate.mock.lastCall![0]))}>CompactionSummary</button>
      <button type="button" data-ref-chip="skill"
        onClick={() => observed.push('skill:' + targetId(activate.mock.lastCall![0]))}>SkillChip</button>
      <span data-ref-chip="folder">FolderChip</span>
    </div>
  )
  const view = render(<Client.Provider value={ui}><SessionPane target={child} /></Client.Provider>)
  fireEvent.click(await screen.findByText('Ordinary control'))
  fireEvent.click(screen.getByText('Show all files'))
  fireEvent.click(screen.getByText('RevealInFinder'))
  fireEvent.click(screen.getByText('ApprovePlan'))
  fireEvent.click(screen.getByText('FolderChip'))
  expect(activate).not.toHaveBeenCalled()
  fireEvent.contextMenu(screen.getByText('URL'))
  fireEvent.click(screen.getByText('File'))
  fireEvent.click(screen.getByText('MarkdownFile'))
  fireEvent.keyDown(screen.getByText('URL'), { key: 'F10', shiftKey: true })
  fireEvent.click(screen.getByText('已编辑 keyword-radar-editable.html'))
  fireEvent.click(screen.getByText('PresentedPreview'))
  fireEvent.click(screen.getByText('PlanCard'))
  fireEvent.click(screen.getByText('FullPlan'))
  fireEvent.click(screen.getByText('CompactionSummary'))
  fireEvent.click(screen.getByText('SkillChip'))
  expect(activate.mock.calls).toEqual(Array(10).fill([child]))
  expect(observed).toEqual([
    'member-session',
    'member-session',
    'md:member-session',
    'changed:member-session',
    'presented:member-session',
    'plan:member-session',
    'plan-review:member-session',
    'compaction:member-session',
    'skill:member-session',
  ])
  fireEvent.click(screen.getByText('LocalFileUrl'))
  expect(openFile).toHaveBeenCalledWith(child, '/Users/zjx/project/seo-digicam-spec.md', 12)
  view.unmount()
  expect(leave).toHaveBeenCalledWith('member-session')
})

it('preserves independent scroll offsets when React replaces the preview outlet', async () => {
  let Center!: ComponentType
  let Workspace!: ComponentType
  let select!: (outlet: string) => void
  let resetOffsets = () => {}
  const navigate = (outlet: string) => {
    // Host layout may already have hidden the old outlet before its ref detaches.
    resetOffsets()
    select(outlet)
  }
  const services = {
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'role-team' }), subscribe: () => () => {} },
      beginNavigation: () => new AbortController().signal, selectPanel: navigate },
    sidebarRight: {}, uiWorkspace: { openSession: () => navigate('conversation') },
  }
  const ctx = {
    get: (key: keyof typeof services) => services[key],
    slots: {
      inject: (_: string, install: () => void) => install(),
      register: ({ name }: { name: string }, component: ComponentType) => {
        if (name === 'main') Center = component
        else Workspace = component
        return () => {}
      },
    },
    effect: vi.fn(),
  }
  const preview = registerPreviewWorkspace(ctx as unknown as Context, () =>
    <><aside data-testid="teams" /><article><section data-testid="chat" /></article></>)
  function Shell() {
    const [outlet, setOutlet] = useState('role-team')
    select = setOutlet
    return <><main><Center key={outlet} /></main><Workspace /></>
  }
  render(<Shell />)
  const teams = await screen.findByTestId('teams')
  const chat = screen.getByTestId('chat')
  const host = teams.parentElement!
  expect(host.dataset.dshAdapt).toBe('off')
  expect(host.parentElement?.dataset.dshAdapt).toBe('off')
  const scrollers = [host, teams, chat]
  for (const el of scrollers) {
    // jsdom has no scrolling layout or Element.scrollTo implementation.
    Object.assign(el, {
      scrollTo({ top = 0, left = 0 }: ScrollToOptions) {
        el.scrollTop = top
        el.scrollLeft = left
      },
    })
  }
  resetOffsets = () => scrollers.forEach(el => { el.scrollTop = 0; el.scrollLeft = 0 })
  const outlet = screen.getByRole('main')
  const remove = outlet.removeChild.bind(outlet)
  vi.spyOn(outlet, 'removeChild').mockImplementation(node => { resetOffsets(); return remove(node) })

  const target = sessionTarget('root')
  const transitions = [() => preview.activate(target), () => preview.leave('root'), () => select('external')]
  for (const [index, transition] of transitions.entries()) {
    const oldCenter = host.parentElement
    const offsets = [[0, 14], [205 + index, 0], [780, 42 + index]]
    scrollers.forEach((el, i) => { [el.scrollTop, el.scrollLeft] = offsets[i] })
    await act(transition)
    expect(host.parentElement).not.toBe(oldCenter)
    expect(screen.getByTestId('chat')).toBe(chat)
    expect(scrollers.map(el => [el.scrollTop, el.scrollLeft])).toEqual(offsets)
  }
})

it('releases the conversation outlet on native navigation and never closes another pane’s preview', () => {
  let panel: string | null = 'role-team'
  let pending = new AbortController()
  const selectPanel = vi.fn((value: string | null) => { pending.abort(); panel = value })
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: panel }) },
    selectPanel,
    beginNavigation: () => { pending.abort(); pending = new AbortController(); return pending.signal },
  }
  const openSession = vi.fn(() => selectPanel(null))
  const remove = vi.fn()
  const register = vi.fn(() => remove)
  const services = { layout, uiWorkspace: { openSession }, sidebarRight: {} }
  const ctx = {
    get: (key: keyof typeof services) => services[key],
    slots: { inject: vi.fn(), register },
    effect: vi.fn(),
  }
  const preview = registerPreviewWorkspace(ctx as unknown as Context, () => null)
  const root = sessionTarget('root')
  const child = sessionTarget('child', 'root')
  preview.activate(root)
  preview.activate(child)
  preview.activate(child)
  expect(openSession.mock.calls).toHaveLength(2)
  expect(openSession).toHaveBeenLastCalledWith(child)
  expect(register).toHaveBeenCalledTimes(1)
  preview.leave('root')
  expect(panel).toBeNull()
  selectPanel('settings')
  expect(remove).toHaveBeenCalledTimes(1)
  preview.leave('child')
  preview.activate(root)
  expect(panel).toBe('settings')
  expect(register).toHaveBeenCalledTimes(1)
  selectPanel('role-team')
  preview.activate(child)
  preview.leave('child')
  expect(panel).toBe('role-team')
  expect(remove).toHaveBeenCalledTimes(2)
})

function panelHost(initialPanel: string | null = null, teamForRoot?: (id: string) => Promise<string | undefined>) {
  let panel = initialPanel
  let signal = new AbortController()
  const listeners = new Set<() => void>()
  const registered = new Set<string>()
  const disposers: (() => void)[] = []
  const selectPanel = vi.fn((next: string | null) => {
    if (next === 'role-team') expect(registered.has(next)).toBe(true)
    signal.abort()
    if (next === panel) return
    panel = next
    for (const listener of listeners) listener()
  })
  let foreground = ''
  const sessionListeners = new Set<() => void>()
  const services = {
    sessions: { list: {
      getSnapshot: () => ({ byId: foreground ? { [foreground]: { id: foreground, retainedBy: { mainView: 1 } } } : {} }),
      subscribe(fn: () => void) { sessionListeners.add(fn); return () => sessionListeners.delete(fn) },
    } },
    layout: {
      panelInfo: {
        getSnapshot: () => ({ activePanelId: panel }),
        subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener) },
      },
      selectPanel,
      beginNavigation() { signal.abort(); signal = new AbortController(); return signal.signal },
    },
    sidebarRight: {},
    uiWorkspace: { openSession(id: string) {
      foreground = id
      for (const listener of sessionListeners) listener()
      selectPanel(null)
    } },
  }
  const preview = registerPreviewWorkspace({
    get: (key: keyof typeof services) => services[key],
    slots: {
      inject: (_: string, install: () => () => void) => disposers.push(install()),
      register: ({ key }: { key: string }) => {
        registered.add(key)
        return () => registered.delete(key)
      },
    },
    effect: (install: () => () => void) => disposers.push(install()),
  } as unknown as Context, () => null, teamForRoot)
  return { preview, selectPanel, openSession: services.uiWorkspace.openSession, dispose() { disposers.reverse().forEach(dispose => dispose()) } }
}

it('decorates only leader rows with the localized team icon without retaining or querying sessions', async () => {
  const { apply } = await import('../src/client/registration.js')
  const slot = 'sidebar.session.row.trailing'
  const register = vi.fn()
  const ctx = {
    get: vi.fn(), effect: vi.fn(),
    inject: (deps: string[], mount: (ctx: Context) => void) => {
      if (deps.includes('remote.roleTeam')) mount(ctx as unknown as Context)
    },
    slots: { inject: (name: string, mount: () => void) => { if (name === slot) mount() }, register },
    sessions: { retain: vi.fn() }, remote: { $mount: vi.fn(), roleTeam: { listTeams: vi.fn() } },
    locale: { bind: () => (key: keyof typeof en.ui) => en.ui[key] },
  }
  await apply(ctx as unknown as Context)
  expect(register).toHaveBeenCalledOnce()
  const [options, Badge] = register.mock.calls[0]
  expect(options).toMatchObject({ name: slot, id: 'role-team-session-badge', order: 5, locale: 'roleTeam' })
  const t = (key: keyof typeof zh.ui) => zh.ui[key]
  const row = render(<Badge sessionId="rt-root-alpha" t={t} />)
  const icon = screen.getByRole('img', { name: '团队' }).querySelector('svg')
  expect(icon?.getAttribute('width')).toBe('14')
  expect(icon?.getAttribute('height')).toBe('14')
  for (const sessionId of ['ordinary', 'rt-child-alpha', 'rt-training-alpha']) {
    row.rerender(<Badge sessionId={sessionId} t={t} />)
    expect(row.container.childElementCount).toBe(0)
  }
  expect(ctx.sessions.retain).not.toHaveBeenCalled()
  expect(ctx.remote.roleTeam.listTeams).not.toHaveBeenCalled()
})

it('opens an active or archived workspace root in the workbench and leaves preview-owned navigation alone', async () => {
  installTestStorage()
  localStorage.setItem('dsh.roleTeam.navigation.workspace', 'false')
  rememberNavigation('page', 'library')
  const runs = ['active', 'archived'].map(status => ({
    status, title: 'Team ' + status, runId: status, rootSessionId: 'rt-root-' + status, leaderSeatId: 'lead',
  }))
  const host = panelHost(null, async id => runs.find(r => r.rootSessionId === id)?.runId)
  const h = harness(vi.fn(async (method: string, input: { runId: string }) => {
    if (method === 'listTeams') return runs
    if (method === 'getTeam') return { run: runs.find(r => r.runId === input.runId), seats: [seat('lead', null)] }
    return []
  }))
  h.mount(<App />)
  try {
    await act(async () => host.openSession('ordinary'))
    expect(host.selectPanel).not.toHaveBeenCalledWith('role-team')
    await act(async () => host.openSession(runs[0].rootSessionId))
    expect(host.selectPanel).toHaveBeenLastCalledWith('role-team')
    const row = (name: string) => screen.findByRole('button', { name })
    expect((await row(runs[0].title)).getAttribute('aria-current')).toBe('page')
    fireEvent.click(screen.getByLabelText(en.ui.collapseTeams))
    await act(async () => host.preview.activate(sessionTarget(runs[0].rootSessionId)))
    expect(host.selectPanel).toHaveBeenLastCalledWith(null)
    await act(async () => host.openSession(runs[1].rootSessionId))
    expect(host.selectPanel).toHaveBeenLastCalledWith('role-team')
    const archived = await row(runs[1].title)
    expect(archived.getAttribute('aria-current')).toBe('page')
    expect(archived.closest('details')?.open).toBe(true)
    await act(async () => host.openSession('ordinary'))
    expect(host.selectPanel).toHaveBeenLastCalledWith(null)
  } finally { host.dispose() }
})

it('restores the role workspace once, including a conversation outlet owned by its preview', () => {
  installTestStorage()
  const key = 'dsh.roleTeam.navigation.workspace'
  localStorage.setItem(key, 'false')
  const first = panelHost()
  expect(first.selectPanel).not.toHaveBeenCalled()
  first.selectPanel('role-team')
  expect(localStorage.getItem(key)).toBe('true')
  first.preview.activate(sessionTarget('lead'))
  expect(first.selectPanel).toHaveBeenLastCalledWith(null)
  expect(localStorage.getItem(key)).toBe('true')
  first.dispose()
  expect(localStorage.getItem(key)).toBe('true')

  const second = panelHost()
  expect(second.selectPanel.mock.calls).toEqual([['role-team']])
  second.preview.activate(sessionTarget('lead'))
  second.selectPanel(null) // Ordinary session, same null outlet; only the navigation signal changes.
  expect(localStorage.getItem(key)).toBe('false')
  second.dispose()
  const third = panelHost()
  expect(third.selectPanel).not.toHaveBeenCalled()
  third.selectPanel('role-team')
  third.selectPanel('settings')
  expect(localStorage.getItem(key)).toBe('false')
  third.dispose()
})

it.each([
  { panel: 'settings', interacted: false },
  { panel: null, interacted: true },
])('yields to navigation before the main slot registers ($panel, interacted=$interacted)', ({ panel, interacted }) => {
  installTestStorage()
  const key = 'dsh.roleTeam.navigation.workspace'
  localStorage.setItem(key, 'true')
  vi.stubGlobal('navigator', { userActivation: { hasBeenActive: interacted } })
  const host = panelHost(panel)
  expect(host.selectPanel).not.toHaveBeenCalled()
  expect(localStorage.getItem(key)).toBe('false')
  host.dispose()
})

it('opens the default session, follows native collapse, and reopens the last member preview', async () => {
  let expanded = false
  let signal = new AbortController()
  const listeners = new Set<() => void>()
  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId: 'role-team' }),
      subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener) },
    },
    beginNavigation() { signal.abort(); signal = new AbortController(); return signal.signal },
  }
  const sidebarRight = {
    isExpanded: () => expanded,
    toggleExpanded() { expanded = !expanded; for (const listener of listeners) listener() },
  }
  const openSession = vi.fn()
  const services = { layout, sidebarRight, uiWorkspace: { openSession } }
  const preview = registerPreviewWorkspace({
    get: (key: keyof typeof services) => services[key],
    slots: { inject: vi.fn(), register: () => () => {} },
    effect: vi.fn(),
  } as unknown as Context, () => null)
  const root = sessionTarget('lead')
  const member = sessionTarget('child', 'lead')
  preview.setDefault(root)
  const { mount } = harness(vi.fn())
  mount(<><PreviewToggle preview={preview} />
    <button onClick={sidebarRight.toggleExpanded}>Native collapse</button>
    <button onClick={() => preview.activate(member)}>Member preview</button></>)
  const reopen = () => screen.getByRole('button', { name: en.ui.openPreview })
  fireEvent.click(reopen())
  expect(openSession).toHaveBeenCalledWith(root)
  const collapse = () => screen.getByRole('button', { name: en.ui.closePreview })
  expect(collapse().getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(collapse())
  expect(reopen().getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(screen.getByText('Member preview'))
  fireEvent.click(reopen())
  fireEvent.click(screen.getByText('Native collapse'))
  fireEvent.click(reopen())
  expect(collapse().getAttribute('aria-expanded')).toBe('true')
  expect(openSession.mock.calls).toEqual([[root], [member]])
})

function installTestStorage() {
  const disk = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key),
  })
}

// jsdom has no pane geometry or pointer capture. Real layout and hit testing are checked in Chrome.
function dragDivider(handle: HTMLElement, delta: number, left: number, right: number, available = left + right + 1, afterMove?: () => void) {
  Object.defineProperty(handle.parentElement, 'clientWidth', { configurable: true, value: available })
  for (const [sibling, width] of [[handle.previousElementSibling!, left], [handle.nextElementSibling!, right]] as const) {
    vi.spyOn(sibling, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 600))
  }
  handle.setPointerCapture = vi.fn()
  for (const [type, clientX] of [['pointerdown', 100], ['pointermove', 100 + delta], ['pointerup', 100 + delta]] as const) {
    const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    fireEvent(handle, event)
    if (type === 'pointermove') afterMove?.()
  }
}
const widthPreference = (selector: string) =>
  document.querySelector<HTMLElement>(selector)!.style.getPropertyValue('--rt-pane-width')

it('resizes the role list and profile independently, clamps both and restores defaults after remount', async () => {
  installTestStorage()
  const h = harness(vi.fn(async (method: string) => method === 'readDocument' ? null : []))
  const library = () => h.mount(<RoleLibrary roles={[{ id: 'resize-role', name: 'Resize', revision: 1 }]} changed={vi.fn()} />)
  const separator = (name: string) => screen.getByRole('separator', { name: 'Resize · ' + name })
  let view = library()
  dragDivider(separator(en.ui.rolesList), 500, 190, 960)
  dragDivider(separator(en.ui.card), -800, 620, 340)
  expect(widthPreference('.rt-rolelist')).toBe('340px')
  expect(widthPreference('.rt-split')).toBe('640px')
  view.unmount()
  view = library()
  expect(widthPreference('.rt-rolelist')).toBe('340px')
  expect(widthPreference('.rt-split')).toBe('640px')
  dragDivider(separator(en.ui.rolesList), -999, 340, 800)
  dragDivider(separator(en.ui.card), 999, 320, 640)
  expect(widthPreference('.rt-rolelist')).toBe('140px')
  expect(widthPreference('.rt-split')).toBe('310px')
  fireEvent.doubleClick(separator(en.ui.rolesList))
  fireEvent.keyDown(separator(en.ui.card), { key: 'Home' })
  view.unmount()
  library()
  expect(widthPreference('.rt-rolelist')).toBe('')
  expect(widthPreference('.rt-split')).toBe('')
  await screen.findByRole('heading', { name: 'resize-role' })
})

it('stores team list and adjacent member widths, scoped to team and seats across remounts', async () => {
  installTestStorage()
  const runs = ['width-a', 'width-b'].map(runId => ({ runId, title: runId, rootSessionId: runId + '-root', leaderSeatId: 'lead', status: 'active' }))
  const h = harness(vi.fn(async (method: string, input: { runId: string }) => {
    if (method === 'listTeams') return runs
    if (method === 'getTeam') return { run: runs.find(r => r.runId === input.runId), seats: [seat('lead', null), seat('other', 'lead')] }
    return []
  }))
  const mount = () => h.mount(<Workbench roles={[]} />)
  const pair = () => screen.findByRole('separator', { name: 'Resize · lead / other' })
  const sizes = () => ['.rt-team-list', '#seat-lead', '#seat-other'].map(widthPreference)
  let view = mount()
  fireEvent.click(await screen.findByRole('button', { name: 'width-a' }))
  fireEvent.click(await screen.findByText(en.ui.columns))
  dragDivider(await pair(), 130, 400, 400)
  dragDivider(screen.getByRole('separator', { name: 'Resize · ' + en.ui.teamsList }), 75, 180, 900)
  expect(sizes()).toEqual(['255px', '530px', '300px'])
  view.unmount()
  view = mount()
  await pair()
  expect(sizes()).toEqual(['255px', '530px', '300px'])
  fireEvent.click(screen.getByRole('button', { name: 'width-b' }))
  await pair()
  expect(sizes()).toEqual(['255px', '', ''])
  fireEvent.click(screen.getByRole('button', { name: 'width-a' }))
  fireEvent.doubleClick(await pair())
  fireEvent.doubleClick(screen.getByRole('separator', { name: 'Resize · ' + en.ui.teamsList }))
  view.unmount()
  mount()
  await pair()
  expect(sizes()).toEqual(['', '', ''])
})

it.each(['focus', 'columns'] as const)('resizes and restores the team drawer in the %s layout', async layout => {
  installTestStorage()
  const run = { runId: 'drawer-width', title: 'Drawer width', status: 'active', rootSessionId: 'lead-session', leaderSeatId: 'lead' }
  const h = harness(vi.fn(async (method: string) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats: [seat('lead', null), seat('peer', 'lead')] }
    if (method === 'getTeamBrief') return null
    return []
  }))
  const mount = () => h.mount(<Workbench roles={[]} />)
  const toggle = () => screen.findByRole('button', { name: en.ui.teamPanel })
  const separator = () => screen.queryByRole('separator', { name: 'Resize · ' + en.ui.teamPanel })
  const width = () => widthPreference('.rt-team-drawer')
  const view = mount()
  fireEvent.click(await screen.findByRole('button', { name: en.ui[layout] }))
  expect(separator()).toBeNull()
  fireEvent.click(await toggle())
  const handle = separator()!
  expect(handle.previousElementSibling?.classList.contains('rt-single')).toBe(layout === 'focus')
  expect(handle.nextElementSibling?.classList.contains('rt-team-drawer')).toBe(true)
  expect(width()).toBe('')
  dragDivider(handle, -60, 620, 380, 1001, () => expect(width()).toBe('440px'))
  view.unmount()
  mount()
  const opener = await toggle()
  if (opener.getAttribute('aria-expanded') !== 'true') fireEvent.click(opener)
  expect(width()).toBe('440px')
  const restored = separator()!
  dragDivider(restored, -1000, 560, 440, 1001)
  expect(width()).toBe('680px')
  dragDivider(restored, 1000, 320, 680, 1001)
  expect(width()).toBe('280px')
  vi.spyOn(restored.nextElementSibling!, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(0, 0, parseFloat(width()) || 380, 600))
  fireEvent.keyDown(restored, { key: 'ArrowLeft' })
  expect(width()).toBe('296px')
  fireEvent.keyDown(restored, { key: 'ArrowRight' })
  expect(width()).toBe('280px')
  fireEvent.doubleClick(restored)
  expect(width()).toBe('')
  fireEvent.keyDown(restored, { key: 'ArrowLeft' })
  expect(width()).toBe('396px')
  fireEvent.keyDown(restored, { key: 'Home' })
  expect(width()).toBe('')
  expect(localStorage.getItem('dsh.roleTeam.widths.workbench')).toBeNull()
  fireEvent.click(opener)
  expect(separator()).toBeNull()
})

it('keeps the layout and column preference, locates members, and shows live session status', async () => {
  installTestStorage()
  const resize = new Map<Element, () => void>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(el: Element) { resize.set(el, this.callback) }
    disconnect() {}
  })
  const run = { runId: 'status-team', title: 'Status team', status: 'active', leaderSeatId: 'lead', rootSessionId: 'lead-session' }
  const seats = [seat('lead', null), seat('writer', 'lead')]
  const h = harness(vi.fn(async (method: string) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats }
    return []
  }))
  const id = 'writer-session' as SessionReference['sessionId']
  const status = { running: true, completionUnread: false, completionFailed: false, pendingInteraction: undefined }
  const states = new Map<typeof id, import('@deepseek-ai/dsh-client-ui-session-status/client').SessionStatus>([[id, status]])
  const listeners = new Set<() => void>()
  h.ui.sessionStatus = {
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
    getSnapshot: () => states,
  }
  const mount = () => h.mount(<Workbench roles={[]} />)
  let view = mount()
  fireEvent.click(await screen.findByText(en.ui.columns))
  expect(await screen.findAllByRole('img', { name: en.ui.seatWorking })).toHaveLength(1)
  expect(screen.getAllByRole('img', { name: en.ui.seatIdle })).toHaveLength(1)
  act(() => {
    states.set(id, { ...status, pendingInteraction: { sessionId: id, key: 'p1', kind: 'approval' } })
    listeners.forEach(fn => fn())
  })
  expect(screen.getAllByTitle(en.ui.seatApproval)).toHaveLength(1)
  expect(screen.queryByText(en.ui.seatApproval)).toBeNull()
  expect(document.querySelector('.rt-column > header')).toBeNull()
  fireEvent.click(screen.getByTitle(en.ui.boardSettings))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.click(dialog.getByText(en.ui.wideWidth))
  fireEvent.change(dialog.getByRole('slider'), { target: { value: '680' } })
  expect(dialog.getByText('680 px')).toBeTruthy()
  fireEvent.click(dialog.getByLabelText(en.ui.close))
  fireEvent.click(screen.getByText(en.ui.focus))
  const bar = screen.getByRole('navigation', { name: en.ui.members })
  const picker = () => within(bar).queryByRole('button', { name: 'All (2)' })
  expect(picker()).toBeNull()
  const content = bar.querySelector('.rt-chip-track')!
  Object.defineProperty(content, 'scrollWidth', { value: 420 })
  function sizeBar(width: number) {
    Object.defineProperty(bar, 'clientWidth', { configurable: true, value: width })
    act(() => resize.get(bar)!())
  }
  sizeBar(350)
  fireEvent.click(picker()!)
  const menu = within(screen.getByRole('menu'))
  expect(menu.getByTitle(en.ui.seatApproval)).toBeTruthy()
  expect(menu.getByText(en.ui.leader)).toBeTruthy()
  fireEvent.click(menu.getByRole('menuitem', { name: /writer/ }))
  expect(document.querySelector('.rt-column')?.id).toBe('seat-writer')
  expect(document.querySelector('.rt-chip .rt-lead-badge')?.textContent).toBe(en.ui.leader)
  sizeBar(420)
  expect(picker()).toBeNull()
  view.unmount()
  view = mount()
  expect((await screen.findByText(en.ui.focus)).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByTitle(en.ui.boardSettings))
  expect(screen.getByText('680 px')).toBeTruthy()
  fireEvent.click(screen.getByText(en.ui.restoreWidth))
  expect(screen.getByText('480 px')).toBeTruthy()
  view.unmount()
})

it('renders team turn triggers expanded with Markdown, sender and timestamp, and delegates other turns to the native card', async () => {
  const { registerTeamTrigger, teamMessage } = await import('../src/client/workbench/TeamTrigger.js')
  const source = { kind: 'agent-message', senderSessionId: 'rt-child-123' }
  const text = (text: string) => ({ type: 'text' as const, text })
  const content = [text('Agent role-abc sent a message: '), text('这条通知触发了本轮回复。\n**请审稿**\n第二行')]
  expect(teamMessage({ source, content })).toMatchObject({ senderId: 'rt-child-123', senderName: 'role-abc', parts: [{ text: '**请审稿**\n第二行' }] })
  expect(teamMessage({ source: { kind: 'team-message', senderId: 'old', senderName: 'alias' }, content: [text('转述：Agent lead sent a message: 原文')] })).toMatchObject({ senderId: 'old', senderName: 'alias', parts: [{text:'转述：Agent lead sent a message: 原文'}] })
  let Route!: React.ComponentType<{ sessionId: string; node: { data: Record<string, unknown> } }>
  const ctx = { slots: {
    inject: (_: string, cb: () => void) => cb(),
    register: (opts: {key: string}, component: typeof Route) => { if (opts.key === 'turn-trigger') Route = component },
    entries: () => [{ options: { key: 'turn-trigger' }, locale:'chat', component: () => <button aria-expanded="false">native trigger</button> }],
  } }
  const lookup = vi.fn().mockResolvedValue({ name: '程序员', fromParent: true })
  registerTeamTrigger(ctx as unknown as Context, lookup as Ui['call'], k => en.ui[k])
  const node = { data: { source, content, time: Date.UTC(2026,0,1) } }
  const view = render(<Route sessionId="rt-root-test" node={node} />)
  const header = await screen.findByRole('button', {name:/From 程序员/})
  expect(header.getAttribute('aria-expanded')).toBe('true')
  expect(header.querySelector('time')?.dateTime).toBe('2026-01-01T00:00:00.000Z')
  expect(screen.getByTestId('native-markdown').textContent).toBe('**请审稿**\n第二行')
  fireEvent.click(header)
  expect(screen.queryByTestId('native-markdown')).toBeNull()
  fireEvent.click(header)
  expect(screen.getByTestId('native-markdown')).toBeTruthy()
  view.rerender(<Route sessionId="ordinary" node={node} />)
  expect(screen.getByText('native trigger').getAttribute('aria-expanded')).toBe('false')
  for (const kind of ['schedule','goal','webhook']) {
    view.rerender(<Route sessionId="rt-root-test" node={{data:{...node.data,source:{kind}}}} />)
    expect(screen.getByText('native trigger')).toBeTruthy()
  }
  expect(lookup).toHaveBeenCalledTimes(1)
})

const processNotice = (seq: number, kind: string, body: string, senderSessionId: string | null = 'member', stopReason?: string) => ({
  seq, time: seq, source: { kind, senderSessionId, stopReason }, content: [{ type: 'text' as const, text: body }],
})
const completionPrefix = 'Background subagent editor finished and will do no further work unless you send it more.'
const omittedClosing = ' It sent you a message just before finishing, so its closing message is omitted.'

async function renderProcessReports(initialRows: ReturnType<typeof processNotice>[], initialTriggers: typeof initialRows = [],
  locale = en, memberName = 'Editor') {
  const { registerTeamTrigger } = await import('../src/client/workbench/TeamTrigger.js')
  let rows = initialRows
  const listeners = new Set<() => void>()
  let triggers = initialTriggers
  const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f) } }
  const contextSource = { getSnapshot: () => rows, subscribe }
  const triggerSource = { getSnapshot: () => triggers, subscribe }
  const snapshot = { nodes: { turnDataSource: (turn: number, kind: string) => {
    expect(turn).toBe(1)
    expect(['context', 'turn-trigger']).toContain(kind)
    return kind === 'context' ? contextSource : triggerSource
  } } }
  const turnProcess = { spec: { processStartSeq: 2, answerAnchorSeq: 80 }, open: false }
  const props = {
    sessionId: 'rt-child-reader', turnProcess,
    useChat: (select: (snap: typeof snapshot) => unknown) => select(snapshot),
  }
  const location = { kind: 'step', turn: { turn: 1, status: 'closed', end: {} } }
  type TestProps = typeof props & { node: { kind: string; location: typeof location; data: unknown } }
  const routes = new Map<string, React.ComponentType<TestProps>>()
  const native = ['turn-process', 'context', 'turn-trigger'].map(key => ({
    options: {key}, locale: 'chat', component: (p: TestProps) =>
      <span data-testid={'native-' + key}>{key === 'turn-process' ? String(p.turnProcess.open) : 'native'}</span>,
  }))
  const ctx = { slots: {
    inject: (_: string, cb: () => void) => cb(),
    register: (opts: { key: string }, component: React.ComponentType<TestProps>) => routes.set(opts.key, component),
    entries: () => native,
  } }
  const lookup = vi.fn(async (_method: string, {sessionId}: {sessionId: string}) => sessionId === 'rt-child-reader' ? {name:memberName} : null)
  registerTeamTrigger(ctx as unknown as Context, lookup as Ui['call'], k => locale.ui[k])
  const Process = routes.get('turn-process')!, ContextRow = routes.get('context')!
  const Wake = routes.get('turn-trigger')!
  function flow(sessionId: string, open: boolean, controller = true) {
    const common = { ...props, sessionId, turnProcess: {...turnProcess, open, foldable: controller} }
    return <>{triggers.map(data => <Wake key={data.seq} {...common} node={{kind:'turn-trigger', location, data}} />)}
      {controller && <Process {...common} node={{kind:'turn-process', location, data:{turn:1}}} />}
      {rows.map(data => <ContextRow key={data.seq} {...common} node={{kind:'context', location, data}} />)}</>
  }
  const view = render(flow(props.sessionId, false))
  return {
    update(next: typeof rows, nextTriggers = triggers) { act(() => { rows = next; triggers = nextTriggers; listeners.forEach(f => f()) }) },
    show(sessionId: string, open: boolean, controller = true) { view.rerender(flow(sessionId, open, controller)) },
  }
}

it('folds immutable source rows in sequence order and keeps independent senders and non-text notes', async () => {
  const { foldTurnReports } = await import('../src/client/workbench/team-report-folding.js')
  const first = processNotice(2, 'team-message', 'First')
  const latest = processNotice(4, 'agent-message', 'Second')
  const peer = processNotice(3, 'agent-message', 'Agent member sent a message: Peer', null)
  const finish = processNotice(7, 'subagent-settled', completionPrefix + omittedClosing)
  const attachment = { type: 'image', attachment: { attachmentId: 'image-1' as import('@deepseek-ai/dsh-attachment').AttachmentId,
    mediaType: 'image/png', bytes: 1024, width: 32, height: 32 } } as const
  const peerFinish = { ...processNotice(6, 'subagent-settled', '', null),
    source: { kind: 'subagent-settled', senderName: 'member' }, content: [attachment] }
  const wakes = Object.freeze([peerFinish, Object.freeze(first)])
  const history = Object.freeze([finish, latest, processNotice(5, 'team-brief', 'brief'), peer])
  const before = foldTurnReports(wakes, [])
  const result = foldTurnReports(wakes, history)
  expect([...result.keys()]).toEqual([2, 3, 4, 6, 7])
  expect(result.get(2)?.message.settled).toBe(false)
  expect(result.get(4)?.message).toMatchObject({ status: 'completed', parts: [{text:'Second'}] })
  expect(result.get(4)?.message.closingNote).toBeUndefined()
  expect(result.get(3)?.message.closingNote?.parts).toEqual([{block:attachment}])
  expect([6,7].map(seq => result.get(seq)?.consumed)).toEqual([true,true])
  expect(before.get(6)?.consumed).toBeUndefined()
  expect(before.get(2)?.message).not.toBe(result.get(2)?.message)
  expect(first.content[0].text).toBe('First')
})

it.each(['error', 'aborted', 'interrupted', 'failed', 'max-tokens', 'refusal'])(
  'keeps a cross-slot %s receipt visible and clears its sender’s pending report', async reason => {
    const { foldTurnReports } = await import('../src/client/workbench/team-report-folding.js')
    const wake = processNotice(1, 'agent-message', 'First report')
    const abnormal = processNotice(3, 'subagent-settled', 'Diagnostic', 'member', reason)
    const orphan = processNotice(4, 'subagent-settled', completionPrefix + ' Its closing message: Independent')
    const folded = foldTurnReports([wake], [abnormal, orphan])
    expect([...folded.values()].some(entry => entry.consumed)).toBe(false)
    await renderProcessReports([abnormal, orphan], [wake])
    await waitFor(() => expect(screen.getAllByRole('button', {name:/From Editor/})).toHaveLength(3))
    expect(screen.getByText('Diagnostic').closest('section')?.dataset.alert).toBe('true')
    expect(screen.getByText('First report').closest('section')?.dataset.status).toBeUndefined()
    expect(screen.getByText('Independent').closest('section')?.dataset.status).toBe('completed')
  },
)

it('completes the opening report in place when an omitted receipt arrives, with or without the process controller', async () => {
  const wake = processNotice(3, 'agent-message', '截图里的汇报\n\n完整正文')
  const receipt = processNotice(4, 'subagent-settled', completionPrefix + omittedClosing)
  const view = await renderProcessReports([], [wake], zh, '程序员1')
  const header = await screen.findByRole('button', {name:/来自 程序员1/})
  fireEvent.click(header)
  view.update([receipt])
  for (const [open, controller] of [[false,true], [true,true], [true,false]]) {
    view.show('rt-child-reader', open, controller)
    await waitFor(() => expect(screen.getAllByRole('button')).toEqual([header]))
    expect(header.textContent).toContain('来自 程序员1 · 本轮已结束')
    expect(screen.getByTestId('native-markdown').textContent).toBe(wake.content[0].text)
    expect(screen.queryByText(zh.ui.reportAlreadySent)).toBeNull()
    expect(screen.queryByTestId('native-context')).toBeNull()
  }
})

it('moves a visible orphan’s closing note to the opening report when earlier history loads', async () => {
  const wake = processNotice(1, 'team-message', 'Original report')
  const receipt = processNotice(90, 'subagent-settled', completionPrefix + ' Its closing message: Closing details')
  const view = await renderProcessReports([receipt])
  expect(await screen.findByText('Closing details')).toBeTruthy()
  view.update([receipt], [wake])
  view.show('rt-child-reader', true, false)
  const toggle = await screen.findByRole('button', {name:en.ui.reportShowClosingNote})
  expect(screen.getAllByRole('button', {name:/From Editor/})).toHaveLength(1)
  expect(screen.getByText('Original report').closest('section')?.dataset.status).toBe('completed')
  expect(screen.queryByText('Closing details')).toBeNull()
  fireEvent.click(toggle)
  expect(screen.getByText('Closing details')).toBeTruthy()
})

it('settles only the latest report for each interleaved member across both slots', async () => {
  const first = processNotice(1, 'agent-message', 'First')
  const peer = processNotice(2, 'agent-message', 'Peer', 'peer')
  const second = processNotice(3, 'agent-message', 'Second')
  const receipt = processNotice(4, 'subagent-settled', completionPrefix + omittedClosing)
  const peerReceipt = processNotice(5, 'subagent-settled', 'Peer follow-up', 'peer')
  await renderProcessReports([second, receipt, peerReceipt], [first, peer])
  await waitFor(() => expect(screen.getAllByRole('button', {name:/From Editor/})).toHaveLength(3))
  expect(screen.getByText('First').closest('section')?.dataset.status).toBeUndefined()
  expect(screen.getByText('Second').closest('section')?.dataset.status).toBe('completed')
  const peerCard = screen.getByText('Peer').closest('section')!
  expect(peerCard.dataset.status).toBe('completed')
  fireEvent.click(within(peerCard).getByRole('button', {name:en.ui.reportShowClosingNote}))
  expect(within(peerCard).getByText('Peer follow-up')).toBeTruthy()
})

it('shows mid-turn team reports beside the native disclosure and keeps ordinary process rows native', async () => {
  const sent = processNotice(3, 'agent-message', 'Agent editor sent a message: **Reviewed**')
  const receipt = processNotice(4, 'subagent-settled', completionPrefix + omittedClosing)
  const auto = processNotice(5, 'subagent-settled', completionPrefix + ' Its closing message: Automatic answer', 'other-member')
  const schedule = processNotice(6, 'schedule', 'Unrelated')
  const outside = processNotice(90, 'team-message', 'Outside the fold')
  const view = await renderProcessReports([sent, receipt, schedule, outside])
  expect(await screen.findByText('Reviewed')).toBeTruthy()
  await waitFor(() => expect(screen.getAllByTestId('native-context')).toHaveLength(1))
  expect(screen.getByText('Outside the fold')).toBeTruthy()
  expect(screen.getAllByRole('button', {name:/From Editor/})).toHaveLength(2)
  view.update([sent, receipt, auto, schedule, outside])
  expect(await screen.findByText('Automatic answer')).toBeTruthy()
  view.show('rt-child-reader', true)
  await waitFor(() => expect(screen.getAllByTestId('native-context')).toHaveLength(1))
  expect(screen.getAllByRole('button', {name:/From Editor/})).toHaveLength(3)
  expect(screen.getByTestId('native-turn-process').textContent).toBe('true')
  expect(screen.queryByText(en.ui.reportAlreadySent)).toBeNull()
  const earlier = processNotice(7, 'team-message', 'Agent reviewer sent a message: First update', null)
  const latest = processNotice(8, 'agent-message', 'Agent reviewer sent a message: Final update', null)
  const finish = processNotice(9, 'subagent-settled', completionPrefix.replace('editor', 'reviewer') + omittedClosing, null)
  const exceptions = ['error', 'aborted', 'refusal', 'max-tokens'].map((reason,i) =>
    processNotice(10+i, 'subagent-settled', 'Must retain '+reason, 'member', reason))
  const rows = [sent, receipt, auto, schedule, earlier, latest, finish, ...exceptions, outside]
  view.update(rows)
  const latestCard = (await screen.findByText('Final update')).closest('button')!
  expect(latestCard.textContent?.includes(en.ui.reportCompleted)).toBeTruthy()
  expect(screen.getByText('First update').closest('button')?.textContent).not.toContain(en.ui.reportCompleted)
  expect(screen.getByText('Reviewed').closest('button')?.textContent).toContain(en.ui.reportCompleted)
  for (const reason of ['error','aborted','refusal','max-tokens']) expect(await screen.findByText('Must retain '+reason)).toBeTruthy()
  for (const sessionId of ['ordinary', 'rt-root-unregistered']) {
    view.show(sessionId, false)
    await waitFor(() => expect(screen.getAllByTestId('native-context')).toHaveLength(rows.length))
    expect(screen.queryByRole('button', {name:/From Editor/})).toBeNull()
  }
})

it('shows one report with a completion badge when the host omits its closing message', async () => {
  await renderProcessReports([
    processNotice(3, 'agent-message', 'Agent editor sent a message: Review complete'),
    processNotice(4, 'subagent-settled', completionPrefix + omittedClosing),
  ])
  const report = await screen.findByRole('button', { name: /From Editor/ })
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(report.textContent).toContain('Review complete')
  expect(report.textContent).toContain(en.ui.reportCompleted)
})

it.each(['team-message', 'agent-message'])('folds the full closing answer into its preceding %s card', async kind => {
  const sent = processNotice(3, kind, 'Agent editor sent a message: Review underway')
  const view = await renderProcessReports([sent])
  const report = await screen.findByRole('button', { name: /From Editor/ })
  fireEvent.click(report)
  const closingText = '    keep indentation\n\n**Fix verified**\n\n' + 'Evidence line\n'.repeat(800) + 'Final line.'
  const finish = processNotice(5, 'subagent-settled', completionPrefix)
  finish.content.push({ type: 'text', text: 'Its closing message:' }, { type: 'text', text: closingText })
  view.update([sent, finish])
  const card = within(report.closest('section')!)
  expect(screen.getAllByRole('button', { name: /From Editor/ })).toHaveLength(1)
  expect(report.textContent).toContain(en.ui.reportCompleted)
  expect(report.getAttribute('aria-expanded')).toBe('true')
  expect(card.getByTestId('native-markdown').textContent).toBe('Review underway')
  const toggle = card.getByRole('button', { name: en.ui.reportShowClosingNote })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)?.textContent).toBe(closingText)
  fireEvent.click(card.getByRole('button', { name: en.ui.reportHideClosingNote }))
  expect(card.getAllByTestId('native-markdown')).toHaveLength(1)
})

it('marks an empty closing answer complete without adding a note control', async () => {
  await renderProcessReports([
    processNotice(3, 'team-message', 'Review complete'),
    processNotice(4, 'subagent-settled', completionPrefix + ' It left no closing message.'),
  ])
  const card = await screen.findByRole('button', { name: /From Editor/ })
  expect(card.textContent).toContain(en.ui.reportCompleted)
  expect(screen.getAllByRole('button')).toHaveLength(1)
})

it.each(['failed', 'aborted', 'interrupted'])('keeps a %s settlement independent and closes the pending match', async reason => {
  await renderProcessReports([
    processNotice(3, 'agent-message', 'Review underway'),
    processNotice(4, 'subagent-settled', 'Diagnostic details', 'member', reason),
    processNotice(5, 'subagent-settled', completionPrefix + ' Its closing message: Later turn'),
  ])
  const failed = (await screen.findByText('Diagnostic details')).closest('button')!
  expect(screen.getAllByRole('button', { name: /From Editor/ })).toHaveLength(3)
  expect(failed.closest('section')?.hasAttribute('data-alert')).toBe(true)
  expect(screen.getByText('Review underway').closest('button')?.textContent).not.toContain(en.ui.reportCompleted)
  fireEvent.click(failed)
  expect(screen.getByTestId('native-markdown').textContent).toBe('Diagnostic details')
  expect(screen.queryByRole('button', { name: en.ui.reportShowClosingNote })).toBeNull()
})

it('keeps orphaned settlements independent, including omitted receipts from a different session', async () => {
  await renderProcessReports([
    processNotice(3, 'agent-message', 'Agent editor sent a message: Review underway', 'other-member'),
    processNotice(4, 'subagent-settled', completionPrefix + omittedClosing),
    processNotice(5, 'subagent-settled', completionPrefix + ' Its closing message: Independent result'),
  ])
  const reports = await screen.findAllByRole('button', { name: /From Editor/ })
  expect(reports).toHaveLength(3)
  expect(reports[0].textContent).not.toContain(en.ui.reportCompleted)
  fireEvent.click(reports[1])
  expect(screen.getByText(en.ui.reportAlreadySent)).toBeTruthy()
  fireEvent.click(reports[2])
  expect(screen.getByTestId('native-markdown').textContent).toBe('Independent result')
})

it('offers team-only atomic mentions, disambiguates names and renders the serialized identity', async () => {
  const { memberSource, memberRule } = await import('../src/client/workbench/TeamMentions.js')
  const name = 'Dev [QA]'
  const members = ['lead', 'dev/qa'].map((address, i) => ({
    seatId: 'seat-' + i, address, name, leader: !i, duty: i ? 'Review builds and prepare weekly engineering reports。Release verification' : 'Plan。Coordinate',
  }))
  const call = vi.fn().mockResolvedValue({ runId: 'team-abc', members })
  const source = memberSource(call as Ui['call'], key => en.ui[key])
  const session = { sessionId: 'rt-child-xyz' as import('@deepseek-ai/dsh-session').SessionId }
  const req = { signal: new AbortController().signal, query: '', position: 'inline' as const, drilled: false }
  expect(await source.candidates({ sessionId: 'ordinary' as typeof session.sessionId }, req)).toEqual([])
  expect(await source.candidates(session, { ...req, quoted: true })).toEqual([])
  expect(call).not.toHaveBeenCalled()
  const rows = await source.candidates(session, req)
  expect(rows.map(row => row.section)).toEqual(Array(3).fill(en.ui.mentionGroup))
  expect(rows[0].description).toBe(en.ui.leader + ' · Plan')
  expect(rows[1].description).toBe('Review builds and prepa…')
  expect(await source.candidates(session, { ...req, query: 'verification' })).toEqual([rows[1]])
  expect(rows[2].name).toBe(en.ui.mentionEveryone)
  expect(await source.candidates(session, { ...req, query: 'build' })).toEqual([rows[1]])
  const pick = await source.onPick({ candidate: rows[1], session, position: 'inline', via: 'enter', action: 'pick', span: { start: 0, end: 1, draftRev: 1 } })
  expect(pick).toMatchObject({ insert: { label: '@Dev [QA] · dev/qa', ref: rows[1].value } })
  const encoded = await source.codec!.serialize(rows[1].value!, req.signal)
  expect(source.codec!.clipboardText(encoded)).toBe(encoded)
  expect(memberRule.match('go ' + encoded, 0, { read: () => undefined })).toMatchObject({ start: 3, end: 3 + encoded.length, data: { label: rows[1].name } })
  expect(memberRule.match('@readme.md', 0, { read: () => undefined })).toBeUndefined()
})

it('shows schedule status and cadence, expands only overflowing prompts and confirms deletion inline', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync('src/client/ui.css', 'utf8')
  document.head.append(style)
  const prompt = 'First instruction\nSecond instruction\nThird instruction\nComplete the final step.'
  // jsdom does not lay out text. Provide the intrinsic heights the drawer measures.
  const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.textContent === prompt ? 72 : 18
  })
  try {
    const rows: ScheduleRow[] = (['active', 'paused', 'ended'] as const).map(status => ({
      id: status, title: 'Task ' + status, status, prompt: status === 'active' ? prompt : 'Brief.',
      timing: { kind: 'daily', daily: { time: '09:00', time_zone: 'Asia/Shanghai' } },
      scheduledAt: '2026-08-07T01:00:00.000Z', updatedAt: null,
    }))
    const call = vi.fn(async () => ({}))
    harness(call).mount(<SchedulePanel runId="demo" active tasks={{ data: rows, refresh: vi.fn() }}/>)
    const cards = screen.getAllByRole('article')
    expect(cards.map(card => card.querySelector('header .rt-timer-status')?.textContent))
      .toEqual([en.ui.activeTimer, en.ui.pausedTimer, en.ui.endedTimer])
    const active = within(cards[0])
    expect(active.getByText(en.ui.timerRule).tagName).toBe('DT')
    expect(active.getByText(/09:00.*Asia\/Shanghai/)).toBeTruthy()
    expect(cards[0].querySelector('time')?.dateTime).toBe(rows[0].scheduledAt)
    expect(cards[1].querySelector('time')).toBeNull()
    const toggle = active.getByRole('button', { name: en.ui.timerExpandPrompt })
    const paragraph = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(getComputedStyle(paragraph).getPropertyValue('-webkit-line-clamp')).toBe('2')
    fireEvent.click(toggle)
    expect(active.getByRole('button', { name: en.ui.timerCollapsePrompt }).getAttribute('aria-expanded')).toBe('true')
    expect(paragraph.textContent).toBe(prompt)
    expect(getComputedStyle(paragraph).getPropertyValue('-webkit-line-clamp')).not.toBe('3')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(cards[1]).queryByRole('button', {name: en.ui.timerExpandPrompt})).toBeNull()
    const actions = cards[0].querySelector<HTMLElement>('.rt-timer-actions')!
    expect(within(actions).getAllByRole('button').map(b => b.textContent)).toEqual([
      en.ui.timerHistory, en.ui.edit, en.ui.pauseTimer, en.ui.runTimer, en.ui.deleteTimer,
    ])
    expect(within(cards[1]).getByRole('button', {name: en.ui.resumeTimer})).toBeTruthy()
    const remove = within(actions).getByRole('button', {name: en.ui.deleteTimer})
    expect(remove.classList.contains('rt-destructive')).toBe(true)
    fireEvent.click(remove)
    const confirm = within(active.getByRole('group', {name: en.ui.deleteTimer}))
    expect(confirm.getByText(en.ui.deleteTimerHint)).toBeTruthy()
    expect(call).not.toHaveBeenCalled()
    fireEvent.click(confirm.getByRole('button', {name: en.ui.deleteTimer}))
    await waitFor(() => expect(call).toHaveBeenCalledWith('changeTeamSchedule', {
      runId: 'demo', id: 'active', expectedUpdatedAt: null, action: 'delete',
    }))
  } finally { height.mockRestore(); style.remove() }
})

it('sizes the loading and empty preview text independently of the app shell', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync('src/client/ui.css', 'utf8')
  document.head.append(style)
  try {
    const run = { runId:'peek', title:'Preview', status:'active' as const, leaderSeatId:'lead',
      rootSessionId:'lead-session', workspaceCwd:'/tmp', createdAt:'', locale:'en' as const }
    harness(vi.fn(async () => ({ run, seats: [] }))).mount(<TeamPreview run={run}/>)
    const preview = screen.getByRole('region', {name: en.ui.taskBoard})
    expect(preview.closest('.rt-app')).toBeNull()
    expect(getComputedStyle(preview).fontSize).toBe('12.5px')
    expect(getComputedStyle(preview).lineHeight).toBe('1.45')
    const loading = within(preview).getByText(en.ui.loading)
    expect(loading.matches('p.rt-task-preview-empty')).toBe(true)
    const empty = await within(preview).findByText(en.ui.noTeamTasks)
    expect(empty.matches('p.rt-task-preview-empty')).toBe(true)
    expect(getComputedStyle(empty).fontSize).toBe('12px')
  } finally { style.remove() }
})

function renameWorkbench(status: 'active' | 'archived' = 'active') {
  installTestStorage()
  localStorage.setItem('dsh.roleTeam.navigation.team', 'a')
  const runs = ['a', 'b'].map(id => ({ runId: id, title: id.toUpperCase(), status,
    leaderSeatId: id, rootSessionId: id + '-session', workspaceCwd: '/project/' + id }))
  const rename = vi.fn(async ({ runId, title }: { runId: string; title: string }) => {
    const i = runs.findIndex(r => r.runId === runId)
    return runs[i] = { ...runs[i], title }
  })
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'listTeams') return [...runs]
    if (method === 'getTeam') return { run: runs.find(r => r.runId === input.runId), seats: [seat(input.runId, null)] }
    if (method === 'renameTeam') return rename(input)
    return []
  })
  harness(call).mount(<Workbench roles={[]} />)
  return { rename, call }
}

it.each(['active', 'archived'] as const)('explicitly saves the %s team name and keeps failed settings edits', async status => {
  const { rename } = renameWorkbench(status)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.boardSettings }))
  const dialog = within(screen.getByRole('dialog'))
  const input = dialog.getByRole<HTMLInputElement>('textbox', { name: en.ui.teamName })
  const save = dialog.getByRole<HTMLButtonElement>('button', { name: en.ui.save })
  expect(input.value).toBe('A')
  expect(input.maxLength).toBe(160)
  for (const value of [' A ', '   ', 'a'.repeat(161)]) {
    fireEvent.change(input, { target: { value } })
    expect(save.disabled).toBe(true)
    fireEvent.submit(input.form!)
  }
  fireEvent.change(input, { target: { value: '  Renamed  ' } })
  fireEvent.blur(input)
  expect(rename).not.toHaveBeenCalled()
  rename.mockRejectedValueOnce(Error('not writable'))
  fireEvent.click(save)
  expect((await dialog.findByRole('alert')).textContent).toBe('not writable')
  expect(input.value).toBe('  Renamed  ')
  const pending = Promise.withResolvers<void>()
  const original = rename.getMockImplementation()!
  rename.mockImplementationOnce(async req => { await pending.promise; return original(req) })
  fireEvent.submit(input.form!)
  fireEvent.submit(input.form!)
  expect(save.disabled).toBe(true)
  expect(rename).toHaveBeenCalledTimes(2)
  expect(rename).toHaveBeenLastCalledWith({ runId: 'a', title: 'Renamed' })
  await act(async () => pending.resolve())
  await waitFor(() => expect(input.value).toBe('Renamed'))
  expect(document.querySelector('.rt-team-navigation strong')?.textContent).toBe('Renamed')
  expect(document.querySelector('.rt-team-select[aria-current]')?.textContent).toBe('Renamed')
  expect(save.disabled).toBe(true)
})

it.each(['active', 'archived'] as const)('renames an unselected %s row from either menu without switching teams', async status => {
  const { rename, call } = renameWorkbench(status)
  await screen.findByRole('button', { name: en.ui.boardSettings })
  if (status === 'archived') fireEvent.click(screen.getByText(en.ui.archive, { selector: 'summary' }))
  for (const via of ['context', 'more']) {
    const name = via === 'context' ? 'B' : 'context'
    if (via === 'context') fireEvent.contextMenu(screen.getByRole('button', { name }), { clientX: 45, clientY: 80 })
    else fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · ' + name }))
    expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual(
      status === 'active'
        ? [en.ui.renameTeam, en.ui.assignModels, en.ui.copyTeamLineup, en.ui.archiveTeam]
        : [en.ui.renameTeam, en.ui.copyTeamLineup, en.ui.unarchiveTeam, en.ui.deleteTeam],
    )
    fireEvent.click(screen.getByRole('menuitem', { name: en.ui.renameTeam }))
    const dialog = within(screen.getByRole('dialog', { name: en.ui.renameTeam }))
    const input = dialog.getByRole<HTMLInputElement>('textbox', { name: en.ui.teamName })
    expect(input.value).toBe(name)
    expect(input.hasAttribute('data-modal-autofocus')).toBe(true)
    fireEvent.focus(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, name.length])
    fireEvent.change(input, { target: {value: via} })
    fireEvent.submit(input.form!)
    await screen.findByRole('button', { name: via })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rename).toHaveBeenLastCalledWith({runId: 'b', title: via})
    expect(document.querySelector('.rt-team-navigation strong')?.textContent).toBe('A')
    expect(screen.getByRole('button', { name: 'A' }).getAttribute('aria-current')).toBe('page')
    expect(call).not.toHaveBeenCalledWith('getTeam', {runId: 'b'})
  }
})

it('submits a weekly schedule to the selected team and shows the archive impact before confirmation', async () => {
  const run = {
    runId: 'a',
    title: 'Timer Team',
    status: 'active',
    leaderSeatId: 'chief',
    rootSessionId: 'chief-session',
  }
  const call = vi.fn(async (method: string) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats: [seat('chief', null)] }
    if (method === 'teamSchedules') return []
    if (method === 'teamArchiveImpact') return 2
    if (method === 'createTeamSchedule') return {}
    throw Error(method)
  })
  harness(call).mount(<Workbench roles={[]} />)
  fireEvent.click(await screen.findByRole('button', { name: en.ui.teamPanel }))
  fireEvent.click(screen.getByRole('tab', { name: en.ui.schedulesTab }))
  let panel = within(screen.getByRole('complementary', { name: en.ui.teamPanel }))
  fireEvent.click(panel.getByRole('button', { name: en.ui.newTimer }))
  fireEvent.change(panel.getByLabelText(en.ui.timerTitle), { target: { value: 'Weekly check' } })
  fireEvent.change(panel.getByLabelText(en.ui.timerPrompt), { target: { value: 'Collect status' } })
  fireEvent.change(panel.getByLabelText(en.ui.timerRule), { target: { value: 'weekly' } })
  fireEvent.click(panel.getByRole('button', { name: en.ui.create }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      'createTeamSchedule',
      expect.objectContaining({
        runId: 'a',
        title: 'Weekly check',
        timing: { kind: 'weekly', weekly: expect.objectContaining({ weekdays: [1] }) },
      }),
    ),
  )
  await panel.findByRole('button', { name: en.ui.newTimer })
  fireEvent.click(panel.getByRole('button', { name: en.ui.close }))
  fireEvent.click(screen.getByRole('button', { name: /More actions.*Timer Team/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.archiveTeam }))
  panel = within(screen.getByRole('dialog'))
  expect(await panel.findByText(en.ui.archiveTimers.replace('{n}', '2'))).toBeTruthy()
  fireEvent.click(panel.getByRole('button', { name: en.ui.cancel }))
  expect(call.mock.calls.some(([method]) => method === 'archiveTeam')).toBe(false)
})

it('follows horizontal visibility, preserves an explicit pick during motion and focuses the selected chat', async () => {
  installTestStorage()
  const seats = ['a','b','c','d'].map(id => seat(id, id === 'a' ? null : 'a'))
  const run = { runId: 'spy', title: 'Spy', leaderSeatId: 'a', rootSessionId: 'a-session', status: 'active' }
  const h = harness(vi.fn(async (method: string) =>
    method === 'listTeams' ? [run] : method === 'getTeam' ? { run, seats } : []))
  h.mount(<Workbench roles={[]} />)
  fireEvent.click(await screen.findByText(en.ui.columns))
  await screen.findByText('stream:d-session')
  const board = document.querySelector<HTMLElement>('.rt-columns')!
  const widths = [400, 500, 360, 300]
  Object.defineProperties(board, {clientWidth:{value:620}, scrollWidth:{value:1560}})
  let x = 0
  const columns = Array.from(board.querySelectorAll<HTMLElement>('.rt-column'))
  for (const [i, col] of columns.entries()) {
    const start = x
    x += widths[i]
    vi.spyOn(col, 'getBoundingClientRect').mockImplementation(() =>
      ({left:start-board.scrollLeft,right:start+widths[i]-board.scrollLeft}) as DOMRect)
  }
  const activeSeat = () => document.querySelector<HTMLElement>('.rt-chip[aria-pressed="true"]')?.dataset.seat
  function scroll(left: number) { board.scrollLeft=left; fireEvent.scroll(board) }
  // The host focuses each desktop composer when it mounts, even outside the viewport.
  const editor = document.createElement('textarea')
  editor.setAttribute('data-composer-input', '')
  columns[2].append(editor)
  fireEvent.focus(editor)
  expect(activeSeat()).toBe('a')
  fireEvent.keyDown(document.body, {key: 'Tab'})
  fireEvent.focus(editor)
  expect(activeSeat()).toBe('c')
  fireEvent.wheel(board, {deltaX: 350})
  scroll(350)
  expect(activeSeat()).toBe('b')
  scroll(940)
  expect(activeSeat()).toBe('d') // narrower than its fully visible neighbor
  fireEvent.click(document.querySelector('.rt-chip[data-seat="a"]')!)
  scroll(450)
  expect(activeSeat()).toBe('a')
  fireEvent.wheel(board, {deltaX:100})
  scroll(520)
  expect(activeSeat()).toBe('b')
  fireEvent.focus(columns[2])
  expect(activeSeat()).toBe('c')
  fireEvent.click(screen.getByRole('button',{name:en.ui.focus}))
  expect(document.querySelector('.rt-column')?.getAttribute('data-seat')).toBe('c')
  expect(document.querySelectorAll('.rt-column > header')).toHaveLength(0)
})

it.each([
  ['renameSeat', 'renameSeat', 'renameSeat', { runId: 'a', seatId: 'Beta', displayName: 'Beta' }],
  ['promoteSeat', 'promoteSeat', 'promoteSeat', { runId: 'a', seatId: 'Beta', name: 'Beta' }],
  ['resetSession', 'reset', 'resetSeat', { seatId: 'Beta', generation: 1, handoff: '' }],
  ['removeMember', 'removeMember', 'removeMember', { runId: 'a', seatId: 'Beta', generation: 1 }],
] as const)('keeps %s on Beta when a horizontal scroll selects Alpha', async (item, confirm, method, expected) => {
  installTestStorage()
  const run = { runId: 'a', title: 'Field', leaderSeatId: 'lead', rootSessionId: 'lead-session', status: 'active' }
  const seats = ['lead', 'one', 'two', 'Beta', 'Alpha'].map(id => ({
    ...seat(id, id === 'lead' ? null : 'lead'), roleId: id === 'lead' ? id : null,
  }))
  const call = vi.fn(async (op: string) =>
    op === 'listTeams' ? [run] : op === 'getTeam' ? { run, seats } : op === method ? seats[3] : [])
  harness(call).mount(<Workbench roles={[]} />)
  fireEvent.click(await screen.findByText(en.ui.columns))
  await screen.findByText('stream:Alpha-session')
  fireEvent.click(document.querySelector('.rt-chip[data-seat="Beta"]')!)
  const more = en.ui.moreActions + ' · Beta'
  fireEvent.click(screen.getByRole('button', { name: more }))
  const board = document.querySelector<HTMLElement>('.rt-columns')!
  Object.defineProperties(board, { clientWidth: { value: 400 }, scrollWidth: { value: 2000 } })
  fireEvent.wheel(board, { deltaX: 400 })
  board.scrollLeft = 1600
  fireEvent.scroll(board)
  expect(document.querySelector('.rt-chip[aria-pressed="true"]')?.getAttribute('data-seat')).toBe('Alpha')
  expect(screen.getByRole('button', { name: more }).getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui[item] }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui[confirm] }))
  expect(call.mock.calls.filter(([op]) => op === method)).toEqual([[method, expected]])
})

it('uses the refreshed seat name and generation in an open chip context menu', async () => {
  installTestStorage()
  vi.useFakeTimers()
  try {
    const run = { runId: 'a', title: 'Field', leaderSeatId: 'lead', rootSessionId: 'lead-session', status: 'active' }
    let member = seat('Beta', 'lead')
    const call = vi.fn(async (op: string) => op === 'listTeams' ? [run]
      : op === 'getTeam' ? { run, seats: [seat('lead', null), member] } : [])
    await act(async () => { harness(call).mount(<Workbench roles={[]} />) })
    fireEvent.contextMenu(document.querySelector('.rt-chip[data-seat="Beta"]')!)
    member = { ...member, displayName: 'Renamed', currentGeneration: 2, currentSessionId: 'new-session' }
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    fireEvent.click(screen.getByRole('menuitem', { name: en.ui.resetSession }))
    const modal = within(screen.getByRole('dialog'))
    expect(modal.getByText(en.ui.resetHint.replace('{name}', 'Renamed'))).toBeTruthy()
    await act(async () => { fireEvent.click(modal.getByRole('button', { name: en.ui.reset })) })
    expect(call).toHaveBeenCalledWith('resetSeat', { seatId: 'Beta', generation: 2, handoff: '' })
  } finally { vi.useRealTimers() }
})

it.each(['removed', 'no actions'])('dismisses an open member menu when polling reports %s', async change => {
  installTestStorage()
  vi.useFakeTimers()
  try {
    const run = { runId: 'a', title: 'Field', leaderSeatId: 'lead', rootSessionId: 'lead-session', status: 'active' }
    const lead = seat('lead', null), beta = { ...seat('Beta', 'lead'), roleId: null }
    let seats: Seat[] = [lead, beta]
    const call = vi.fn(async (op: string) => op === 'listTeams' ? [run] : op === 'getTeam' ? { run, seats } : [])
    await act(async () => { harness(call).mount(<Workbench roles={[]} />) })
    const chip = document.querySelector('.rt-chip[data-seat="Beta"]')!
    if (change === 'removed') fireEvent.contextMenu(chip)
    else {
      fireEvent.click(chip)
      fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Beta' }))
    }
    expect(screen.getByRole('menuitem', { name: en.ui.renameSeat })).toBeTruthy()
    seats = change === 'removed' ? [lead] : [lead, { ...beta, joining: true }]
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    expect(screen.queryByRole('menu')).toBeNull()
    seats = [lead, beta]
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    expect(screen.queryByRole('menu')).toBeNull()
  } finally { vi.useRealTimers() }
})

it('renders settlement outcomes, removes only the notice wrapper and toggles overflowing Markdown', async () => {
  const { teamMessage, TeamMessageCard } = await import('../src/client/workbench/TeamTrigger.js')
  const notice = (ending: string, stopReason?: string, body = '**结果**\n\n- 第一项') => teamMessage({
    source: { kind: 'subagent-settled', senderSessionId: 'rt-child-1', stopReason },
    content: [text('Background subagent seo ' + ending), text('Its closing message:'), text(body)],
  })!
  function text(text: string) { return { type: 'text' as const, text } }
  const t: Ui['t'] = k => en.ui[k]
  const message = notice('finished and will do no further work unless you send it more.', 'completed')
  expect(message).toMatchObject({ senderName: 'seo', senderId: 'rt-child-1', parts: [{text: '**结果**\n\n- 第一项'}] })
  expect(notice('finished. It cannot receive follow-up messages.', undefined, '    code()').parts).toEqual([{text: '    code()'}])
  const sized = vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue({ height: 370 } as DOMRect)
  const style = document.createElement('style')
  style.textContent = readFileSync('src/client/ui.css', 'utf8')
  document.head.append(style)
  try {
    const card = (m: typeof message) => <TeamMessageCard message={m} fromParent name="研究员" time={0} t={t} />
    const view = render(card(message))
    const preview = document.querySelector('.rt-report-window')!
    expect(getComputedStyle(preview).overflow).toBe('hidden')
    expect(getComputedStyle(preview).maxHeight).toBe('260px')
    expect(screen.getByRole('button', { name: /From 研究员 · Turn ended/ }).getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: en.ui.reportExpand }))
    expect(getComputedStyle(preview).maxHeight).toBe('none')
    fireEvent.click(screen.getByRole('button', { name: en.ui.reportCollapse }))
    expect(document.querySelector('.rt-report-window')?.hasAttribute('data-full')).toBe(false)
    sized.mockReturnValue({ height: 32 } as DOMRect)
    for (const [ending, reason, label] of [
      ['was stopped before it finished.', undefined, en.ui.reportAborted],
      ['ran out of room before it finished.', 'max-tokens', en.ui.reportLimit],
      ['declined the task.', 'refusal', en.ui.reportRefused], ['failed before it finished.', 'error', en.ui.reportError],
      ['ended abnormally (other) before it finished.', 'other', en.ui.reportEnded],
    ] as const) {
      view.rerender(card(notice(ending, reason)))
      expect(screen.getByRole('button', { name: new RegExp('From 研究员 · ' + label) })).toBeTruthy()
      expect(screen.queryByRole('button', { name: en.ui.reportExpand })).toBeNull()
    }
  } finally { sized.mockRestore(); style.remove() }
})

it('only counts real automatic settlement receipts for the addressed child', async () => {
  const { receivedReports } = await import('../src/client/workbench/TeamReportTail.js')
  const notice = (id: string, senderSessionId: string, marker: string, stopReason='completed') => ({
    id, source: {kind:'subagent-settled', senderSessionId, stopReason},
    content: [{ type:'text', text:'Background subagent seo finished and will do no further work unless you send it more.' },
      { type:'text', text:marker }],
  })
  const receipt = notice('one', 'child', 'Its closing message:报告')
  const entries = [
    {event:{type:'agent/inbox/spliced',time:3,data:{inserted:[receipt]}}},
    {event:{type:'user/message',time:6,data:receipt}},
    {event:{type:'user/message',time:7,data:notice('two','other','Its closing message:他人')}},
    {event:{type:'user/message',time:8,data:notice('three','child','It sent you a message just before finishing, so its closing message is omitted.')}},
    {event:{type:'user/message',time:9,data:notice('four','child','Its closing message:部分结果','error')}},
  ]
  expect(receivedReports({entries} as unknown as Parameters<typeof receivedReports>[0], 'child')).toEqual([{time:3,text:'报告'}])
})

it('prioritizes approvals across teams and acknowledges only the member being viewed', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const ids = ['alpha', 'beta']
  const teams = ids.map(id => {
    const [lead, worker] = [seat(id, null), seat(id+'-worker', id)]
    return { run: { runId: id, title: id+' crew', status: 'active', leaderSeatId: id,
      rootSessionId: lead.currentSessionId, memberSessionIds: [lead.currentSessionId, worker.currentSessionId] }, seats: [lead, worker] }
  })
  const h = harness(vi.fn(async (method: string, input: {runId: string}) =>
    method === 'getTeam' ? teams.find(team => team.run.runId === input.runId) : method === 'listTeams' ? teams.map(team => team.run) : []))
  const snapshots = new Map(), listeners = new Set<() => void>()
  const mark = vi.fn(async (sessionId: string, unread: boolean) => {
    const prev = snapshots.get(sessionId) ?? {}
    snapshots.set(sessionId, { ...prev, completionUnread: unread })
    listeners.forEach(f => f())
  })
  h.ui.sessionStatus = {
    getSnapshot: () => snapshots,
    subscribe: f => { listeners.add(f); return () => { listeners.delete(f) } },
    mark,
    readingReady: { getSnapshot: () => true, subscribe: () => () => {} },
  }
  const { observeCompletions } = await import('../src/client/workbench/activity.js')
  const stop = observeCompletions(h.ui.sessionStatus)
  const update = (id: string, state: object) => act(() => {
    snapshots.set(id+'-session', state); listeners.forEach(f => f())
  })
  h.mount(<Workbench roles={[]} />)
  await screen.findByRole('navigation', { name: en.ui.members })
  const row = () => within(screen.getByRole('complementary')).getByTitle('beta crew').closest('.rt-list-row')!
  const dot = () => row().querySelector('[data-status]')?.getAttribute('data-status')
  expect(row().querySelector('.rt-activity-slot')).toBeTruthy()
  update('beta-worker', { completionUnread: true })
  expect(dot()).toBeUndefined()
  update('beta', { completionUnread: true })
  expect(dot()).toBe('seatUnread')
  update('beta-worker', { running: true })
  expect(dot()).toBe('seatWorking')
  update('beta-worker', { running: true, pendingInteraction: {kind:'approval'} })
  expect(dot()).toBe('seatApproval')
  update('beta-worker', { completionUnread: true })
  fireEvent.click(screen.getByTitle('beta crew'))
  await waitFor(() => expect(dot()).toBeUndefined())
  expect(mark).toHaveBeenCalledWith('beta-session', false)
  const worker = document.querySelector<HTMLButtonElement>('.rt-chip[data-seat="beta-worker"]')!
  expect(worker.querySelector('.rt-seat-name[data-unread]')).toBeTruthy()
  fireEvent.click(worker)
  await waitFor(() => expect(worker.querySelector('[data-unread]')).toBeNull())
  expect(mark).toHaveBeenCalledWith('beta-worker-session', false)
  stop()
})

it('limits team previews to three active tasks or the two latest completions', async () => {
  const run = { runId:'peek',title:'Preview',status:'active' as const,leaderSeatId:'lead',rootSessionId:'lead-session',workspaceCwd:'/tmp',createdAt:'',locale:'en' as const }
  const h = harness(vi.fn(async () => ({run,seats:[]})))
  const retain = h.ui.retain
  const task = (subject: string, status: string) => ({id:subject, subject, status, blockedBy:[]})
  const done = [0,1,2,3].map(i => task('Done '+i, 'completed'))
  let projection = {tasks:[...done,task('Next','pending'), ...[0,1,2].map(i => task('Active '+i,'in_progress'))]}
  h.ui.retain = target => {
    const ref = retain(target)
    ref.binding.session.projections.faceOf = () => ({getSnapshot:()=>projection, subscribe:()=>()=>{}})
    return ref
  }
  const view = h.mount(<TeamPreview run={run}/>)
  const pane = within(screen.getByRole('region',{name:en.ui.taskBoard}))
  expect(await pane.findByText(en.ui.previewMoreActive.replace('{n}','1'))).toBeTruthy()
  expect(pane.getAllByRole('article').map(a=>a.querySelector('strong')?.textContent)).toEqual(['Active 0','Active 1','Active 2'])
  projection = {tasks:[...done,task('Next','pending')]}
  view.rerender(<Client.Provider value={h.ui}><TeamPreview run={run}/></Client.Provider>)
  expect(pane.getAllByRole('article')).toHaveLength(1)
  expect(pane.getByText('Next')).toBeTruthy()
  projection = {tasks:done}
  view.rerender(<Client.Provider value={h.ui}><TeamPreview run={run}/></Client.Provider>)
  expect(pane.getByText(en.ui.previewCompletedTotal.replace('{n}','4'))).toBeTruthy()
  expect(pane.getAllByRole('article').map(a=>a.querySelector('strong')?.textContent)).toEqual(['Done 3','Done 2'])
})

it('shows native projected tasks with blockers and opens their owner in single chat', async () => {
  const run = { runId: 'tasks', title: 'Project', status: 'active', leaderSeatId: 'lead', rootSessionId: 'lead-session' }
  const seats = [seat('lead', null), seat('worker', 'lead')]
  const h = harness(vi.fn(async (method: string) => method === 'getTeam' ? {run,seats} : method === 'listTeams' ? [run] : []))
  const retain = h.ui.retain
  const tasks = [
    { id:'first', status:'in_progress', ownerId:'worker-session', subject:'Collect evidence', description:'Look at logs', blockedBy:[] },
    { id:'next', status:'pending', ownerName:'lead', subject:'Review', description:'Verify the result', blockedBy:['first'] },
    ...Array.from({length:23}, (_, i) => ({ id: 'done' + i, status:'completed', subject:'Setup ' + i, blockedBy:[] })),
  ]
  const projection = { tasks }
  h.ui.retain = target => {
    const ref = retain(target)
    ref.binding.session.projections.faceOf = () => ({ getSnapshot: () => projection, subscribe: () => () => {} })
    return ref
  }
  h.mount(<Workbench roles={[]} />)
  const opener = await screen.findByRole('button', { name:en.ui.teamPanel })
  expect(opener.querySelector('.rt-drawer-label')?.textContent).toBe(en.ui.teamPanel)
  expect(opener.querySelector('.rt-badge')?.textContent).toBe('2')
  expect(screen.getByTitle(en.ui.teamPanelHint).contains(opener)).toBe(true)
  expect(opener.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelectorAll('.rt-team-navigation .rt-segment button')).toHaveLength(2)
  const chat = document.querySelector('.rt-column')
  fireEvent.click(opener)
  expect(opener.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('tab', { name: /^Tasks/ }))
  const board = within(await screen.findByRole('region', {name:en.ui.taskBoard}))
  const evidence = await board.findByTitle('Collect evidence')
  expect(document.querySelector('.rt-column')).toBe(chat)
  expect(board.queryByText('Look at logs')).toBeNull()
  fireEvent.click(evidence)
  expect(board.getByText('Look at logs')).toBeTruthy()
  fireEvent.click(evidence)
  fireEvent.click(board.getByTitle('Review'))
  expect(board.getByText(en.ui.taskDependencies+' · Collect evidence')).toBeTruthy()
  const completed = board.getByRole('button', {name: en.ui.completed + ' (23)'})
  expect(completed.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(completed)
  expect(board.getAllByTitle(/^Setup /)).toHaveLength(5)
  expect(board.getByTitle('Setup 22')).toBeTruthy()
  fireEvent.click(board.getByRole('button', {name:en.ui.moreTasks}))
  expect(board.getAllByTitle(/^Setup /)).toHaveLength(10)
  fireEvent.click(board.getByRole('button', {name:en.ui.pending}))
  expect(board.queryByTitle('Collect evidence')).toBeNull()
  fireEvent.click(board.getByRole('button', {name:en.ui.allTasks}))
  fireEvent.change(board.getByRole('searchbox'), {target:{value:'logs'}})
  expect(board.queryByTitle('Review')).toBeNull()
  fireEvent.click(board.getByRole('button',{name:seats[1].displayName}))
  expect(screen.queryByRole('region', {name:en.ui.taskBoard})).toBeNull()
  await waitFor(() => expect(document.querySelector('.rt-chip[aria-pressed=true]')?.getAttribute('data-seat')).toBe('worker'))
  expect(screen.getByRole('button',{name:en.ui.focus}).getAttribute('aria-pressed')).toBe('true')
})

it('lists only direct temporary children, opens an addressed one-shot transcript and releases it', async () => {
  const h = harness(vi.fn(async () => []))
  const formal = ['member','old-member']
  h.childCatalogs.set('parent', [
    { id:'member', mode:'continuable', label:'Formal member' },
    { id:'old-member', mode:'continuable', label:'Old generation' },
    { id:'tmp', mode:'one-shot', label:'Research' },
  ])
  const acquire = vi.spyOn(h.ui, 'retain')
  h.mount(<SessionPane target={sessionTarget('parent')} formalSessionIds={formal} />)
  const tab = await screen.findByRole('tab', { name: en.ui.subagents+' (1)' })
  fireEvent.click(tab)
  expect(await screen.findByText('stream:tmp')).toBeTruthy()
  expect(acquire).toHaveBeenCalledWith({parentSessionId:'parent',childSessionId:'tmp',mode:'one-shot'})
  expect(screen.queryByText('Old generation')).toBeNull()
  expect(screen.getAllByRole('tab', {name:/Subagents/})).toHaveLength(1)
  fireEvent.click(screen.getAllByRole('tab',{name:'Chat'})[0])
  expect(h.releases.get('tmp')).toHaveBeenCalledOnce()
  expect(screen.queryByText('stream:tmp')).toBeNull()
})

it('keeps reports from peers and descendants compact, expands them fully in one click, and flags abnormal endings', async () => {
  const { TeamMessageCard, teamMessage } = await import('../src/client/workbench/TeamTrigger.js')
  const message = teamMessage({ source: { kind:'subagent-settled', stopReason:'error' },
    content:[{ type:'text', text:'**Build failed**\n\n' + '- See [results](project.md)\n'.repeat(150) }] })!
  const view = render(<TeamMessageCard name="Dev" message={message} time={0} t={key => en.ui[key]}/>)
  const header = screen.getByRole('button', {name:/From Dev/})
  expect(header.getAttribute('aria-expanded')).toBe('false')
  expect(view.container.querySelector('[data-alert=true]')).toBeTruthy()
  expect(view.container.querySelector('.rt-report-summary')?.textContent).toBe('Build failed')
  expect(screen.queryByTestId('native-markdown')).toBeNull()
  fireEvent.click(header)
  expect(view.container.querySelector('.rt-report-window[data-full]')).toBeTruthy()
  expect(screen.getByTestId('native-markdown').textContent).toContain('**Build failed**')
  expect(screen.queryByRole('button', { name: en.ui.reportExpand })).toBeNull()
  fireEvent.click(header)
  expect(header.getAttribute('aria-expanded')).toBe('false')
})

it.each([
  { kind:'team-brief-reminder', source:{kind:'team-brief-reminder', form:'notice'}, text:'Shared brief check' },
  { kind:'team-brief', source:{kind:'team-brief', updatedBy:'leader'},
    text:'<team-brief-update updated_by="leader">\nNote: The user’s latest direct instruction always overrides this brief.\n**Pinned**\n</team-brief-update>' },
  { kind:'team-policy', source:{kind:'team-policy', mode:'custom'},
    text:'<team-leader-policy mode="custom">\n**Pinned**\n</team-leader-policy>' },
  { kind:'team-roster', source:{kind:'team-roster', removedSeatIds:['seat-1']},
    text:'<team-roster-update>\n- Scout (scout)\n</team-roster-update>' },
])('suppresses silent host $kind context notices in the chat view across wake, context and folded process nodes', async (fixture) => {
  const { registerTeamTrigger } = await import('../src/client/workbench/TeamTrigger.js')
  type Route = React.ComponentType<Record<string, unknown>>
  const routes = new Map<string, Route>()
  const native = ['turn-trigger','context','turn-process'].map(key => ({ options:{key}, locale:'chat', component:() => <span>native {key}</span> }))
  registerTeamTrigger({ slots:{ inject:(_:string, cb:()=>void)=>cb(), entries:()=>native,
    register:({ key }:{key:string}, c:Route)=>routes.set(key,c) } } as unknown as Context, vi.fn() as Ui['call'], k=>en.ui[k])
  const data = { source:fixture.source, seq:5, time:0, content:[{ type:'text', text:fixture.text }] }
  const Wake = routes.get('turn-trigger')!, Row = routes.get('context')!, Process = routes.get('turn-process')!
  const location = { kind:'turn',turn:{turn:1,start:1,end:9,status:'closed'} }
  const shared = { sessionId:'rt-child-test',turnProcess:{spec:{processStartSeq:2,answerAnchorSeq:8}} }
  const rows = [data], source = { subscribe:()=>()=>{},getSnapshot:()=>rows }

  const view = render(<Wake {...shared} node={{data}}/>)
  expect(view.container.textContent).toBe('')
  expect(view.container.querySelectorAll('[data-brief-notice], [data-policy-notice]')).toHaveLength(0)

  view.rerender(<Row {...shared} node={{kind:'context', location:{kind:'outside'},data}}/>)
  expect(view.container.textContent).toBe('')

  view.rerender(<><Process {...shared} useChat={()=>source} node={{kind:'turn-process',location,data:{turn:1}}}/>
    <Row {...shared} node={{kind:'context',location,data}}/></>)
  expect(view.container.textContent).toBe('native turn-process')
  expect(view.container.querySelectorAll('[data-brief-notice], [data-policy-notice]')).toHaveLength(0)

  // Non-team sessions remain untouched and fall through to native renderers.
  view.rerender(<Row sessionId="ordinary-session" node={{kind:'context', location:{kind:'outside'}, data}}/>)
  expect(view.container.textContent).toBe('native context')
})

it('guards drawer drafts and CAS conflicts, remembers tabs, restores focus and skips unavailable schedules', async () => {
  installTestStorage()
  localStorage.setItem('dsh-role-team:drawer-tab','obsolete')
  const run = { runId:'drawer',title:'Drawer',status:'active',rootSessionId:'chief-session',leaderSeatId:'chief',locale:'en' }
  const snapshot = (text:string, hash:string) => ({text,hash,updatedBy:'user',updatedAt:'2026-10-01T00:00:00Z'})
  let brief: ReturnType<typeof snapshot> | null = null
  const call = vi.fn(async (method:string, input:{text:string;expectedHash:string|null}) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return {run,seats:[seat('chief',null)],capabilities:{ schedules:false }}
    if (method === 'getTeamBrief') return brief
    if (method === 'saveTeamBrief') {
      if (input.expectedHash !== (brief?.hash ?? null)) return {ok:false,code:'conflict',current:brief}
      brief = snapshot(input.text, 'c'.repeat(64))
      return {ok:true,brief}
    }
    throw Error(method)
  })
  const h = harness(call)
  let view = h.mount(<Workbench roles={[]}/>)
  const opener = () => screen.findByRole('button',{name:en.ui.teamPanel})
  fireEvent.click(await opener())
  const controls = view.container.querySelector<HTMLElement>('.rt-controls')!
  expect(within(controls).getAllByRole('button').filter(b => !b.closest('.rt-team-navigation'))).toHaveLength(3)
  const tabs = () => within(screen.getByRole('tablist', {name:en.ui.teamPanel})).getAllByRole('tab')
  expect(tabs().map(t=>t.textContent)).toEqual(['Brief','Tasks','Schedules'])
  fireEvent.click(await screen.findByRole('button',{name:en.ui.createBrief}))
  const draft = screen.getByRole('textbox',{name:en.ui.teamBrief})
  expect((draft as HTMLTextAreaElement).value).toBe('')
  fireEvent.change(draft,{target:{value:'目标 [report](docs/a.md)'}})
  expect(screen.getByText('3 / 1000')).toBeTruthy()
  fireEvent.change(draft,{target:{value:'字'.repeat(1001)}})
  expect(screen.getByText(en.ui.briefLengthHint)).toBeTruthy()
  expect((screen.getByRole('button',{name:en.ui.save}) as HTMLButtonElement).disabled).toBe(true)
  using countUnits = vi.spyOn(briefLength, 'countBriefUnits')
  fireEvent.change(draft,{target:{value:'字'.repeat(12001)}})
  expect(countUnits).not.toHaveBeenCalled()
  expect(screen.getByText('12001 / 12000')).toBeTruthy()
  expect(screen.getByText(en.ui.briefRawLengthHint)).toBeTruthy()
  expect(screen.queryByText(en.ui.briefLengthHint)).toBeNull()
  expect((screen.getByRole('button',{name:en.ui.save}) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(draft,{target:{value:'deliverable '.repeat(1000)}})
  expect(countUnits).toHaveBeenCalledWith('deliverable '.repeat(1000))
  expect(screen.getByText('1000 / 1000')).toBeTruthy()
  expect((screen.getByRole('button',{name:en.ui.save}) as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(tabs()[1])
  fireEvent.click(screen.getByRole('button',{name:en.ui.keepEditing}))
  expect((draft as HTMLTextAreaElement).value.length).toBe(12000)
  brief = snapshot('edited elsewhere','a'.repeat(64))
  fireEvent.keyDown(draft,{key:'Escape'})
  fireEvent.click(screen.getByRole('button',{name:en.ui.briefSaveAndLeave}))
  expect(await screen.findByRole('button',{name:en.ui.briefUseLatest})).toBeTruthy()
  expect(tabs()[0].getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button',{name:en.ui.briefUseLatest}))
  expect((draft as HTMLTextAreaElement).value).toBe('edited elsewhere')
  fireEvent.change(draft,{target:{value:'revised'}})
  brief = snapshot('second competing edit','b'.repeat(64))
  fireEvent.click(screen.getByRole('button',{name:en.ui.save}))
  fireEvent.click(await screen.findByRole('button',{name:en.ui.briefOverwrite}))
  expect(await screen.findByText('revised')).toBeTruthy()
  expect(call).toHaveBeenCalledWith('saveTeamBrief',{ runId:run.runId, expectedHash:'b'.repeat(64),text:'revised' })
  fireEvent.click(screen.getByRole('button',{name:en.ui.edit}))
  fireEvent.change(screen.getByRole('textbox',{name:en.ui.teamBrief}),{target:{value:'discard me'}})
  fireEvent.click(await opener())
  fireEvent.click(screen.getByRole('button',{name:en.ui.briefDiscard}))
  expect(document.activeElement).toBe(await opener())
  fireEvent.click(await opener())
  fireEvent.click(tabs()[2])
  expect(screen.getByText(en.ui.schedulesUnavailable)).toBeTruthy()
  expect(localStorage.getItem('dsh-role-team:drawer-tab')).toBe('schedules')
  fireEvent.keyDown(document.activeElement!,{key:'Escape'})
  expect(screen.queryByRole('tablist', {name:en.ui.teamPanel})).toBeNull()
  view.unmount()
  view = h.mount(<Workbench roles={[]}/>)
  fireEvent.click(await opener())
  expect(tabs()[2].getAttribute('aria-selected')).toBe('true')
  fireEvent.click(tabs()[0])
  fireEvent.click(await screen.findByRole('button',{name:en.ui.edit}))
  fireEvent.change(screen.getByRole('textbox',{name:en.ui.teamBrief}),{target:{value:'saved before switching'}})
  fireEvent.click(tabs()[1])
  fireEvent.click(screen.getByRole('button',{name:en.ui.briefSaveAndLeave}))
  await waitFor(() => expect(tabs()[1].getAttribute('aria-selected')).toBe('true'))
  expect(brief?.text).toBe('saved before switching')
  expect(call.mock.calls.some(([m])=>m==='teamSchedules')).toBe(false)
})

it.each(['zh', 'en'] as const)('saves the unedited native %s policy example and restores it on reopen', async locale => {
  const { ui } = locale === 'zh' ? zh : en
  const run = { runId: 'policy', title: 'Policy', status:'active', leaderSeatId:'lead', rootSessionId:'lead-session', locale,
    leaderPolicy: undefined as import('../src/shared/index.js').LeaderPolicy | undefined }
  const call = vi.fn(async (method: string, input?: unknown) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats:[seat('lead', null)] }
    if (method === 'updateLeaderPolicy') {
      run.leaderPolicy = runtimeMethods.updateLeaderPolicy[0].parse(input).policy
      return { ...run }
    }
    return []
  })
  const h = harness(call)
  h.ui.t = key => ui[key]
  h.mount(<Workbench roles={[]}/>)
  fireEvent.click(await screen.findByTitle(ui.boardSettings))
  const group = screen.getByRole('radiogroup', { name:ui.policyTitle })
  expect(within(group).getAllByRole('radio')).toHaveLength(3)
  for (const hint of [ui.policyDelegateHint, ui.policyBalancedHint, ui.policyCustomHint]) expect(within(group).getByText(hint)).toBeTruthy()
  const save = () => screen.getByRole<HTMLButtonElement>('button', {name:ui.policySave})
  expect(save().disabled).toBe(true)
  fireEvent.click(within(group).getByRole('radio', {name:new RegExp(ui.policyCustom)}))
  expect(save().disabled).toBe(true)
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', {name:ui.policyInstructions})
  expect(input.maxLength).toBe(1200)
  fireEvent.click(screen.getByText(ui.policyFill))
  const customText = policyEditorTemplates.native[locale]
  expect(input.value).toBe(customText)
  expect(customText.length).toBeLessThan(input.maxLength)
  expect(run.leaderPolicy).toBeUndefined()
  expect(screen.getByText(input.value.length + ' / 1200')).toBeTruthy()
  fireEvent.click(save())
  await screen.findByText(ui.saved)
  expect(call).toHaveBeenCalledWith('updateLeaderPolicy', {runId:run.runId, policy:{ mode:'custom', customText }})
  expect(save().disabled).toBe(true)
  fireEvent.click(within(screen.getByRole('dialog')).getByLabelText(ui.close))
  run.status = 'archived'
  fireEvent.click(screen.getByTitle(ui.boardSettings))
  expect(screen.getByText(ui.policyArchived)).toBeTruthy()
  const reopened = screen.getByRole<HTMLTextAreaElement>('textbox', {name:ui.policyInstructions})
  expect(reopened.value).toBe(customText)
  expect(reopened.disabled).toBe(true)
  expect(save().disabled).toBe(true)
})

async function openWorkspaceSettings(writeText: () => Promise<void>) {
  const run = {
    runId: 'cwd-run',
    title: 'Workspace Team',
    status: 'active',
    leaderSeatId: 'lead',
    rootSessionId: 'lead-session',
    workspaceCwd: '/Users/demo/project-alpha',
    locale: 'en',
  }
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }))
  const call = vi.fn(async (method: string) => {
    if (method === 'listTeams') return [run]
    if (method === 'getTeam') return { run, seats: [seat('lead', null)] }
    return []
  })
  harness(call).mount(<Workbench roles={[]} />)
  fireEvent.click(await screen.findByTitle(en.ui.boardSettings))
  return within(screen.getByRole('dialog', { name: en.ui.boardSettings }))
}

it('shows and copies the team workspace directory in board settings', async () => {
  const writeText = vi.fn(async () => {})
  const dialog = await openWorkspaceSettings(writeText)
  expect(dialog.getByText('/Users/demo/project-alpha')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: en.ui.copyPath }))
  expect(await dialog.findByRole('button', { name: en.ui.copiedPath })).toBeTruthy()
  expect(writeText).toHaveBeenCalledWith('/Users/demo/project-alpha')
})

it('handles a denied copy and clears copy feedback when the settings close', async () => {
  const late = Promise.withResolvers<void>()
  const writeText = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Denied'))
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockReturnValueOnce(late.promise)
  const dialog = await openWorkspaceSettings(writeText)
  vi.useFakeTimers()
  try {
    const copy = dialog.getByRole('button', { name: en.ui.copyPath })
    await act(async () => fireEvent.click(copy))
    expect(copy.textContent).toBe(en.ui.copyPath)
    const baseline = vi.getTimerCount()
    await act(async () => fireEvent.click(copy))
    expect(copy.textContent).toBe(en.ui.copiedPath)
    await act(async () => fireEvent.click(copy))
    expect(vi.getTimerCount()).toBe(baseline + 1)
    fireEvent.click(copy)
    fireEvent.click(dialog.getByRole('button', { name: en.ui.close }))
    expect(vi.getTimerCount()).toBe(baseline)
    await act(async () => late.resolve())
    expect(vi.getTimerCount()).toBe(baseline)
  } finally {
    vi.useRealTimers()
  }
})

it('lets users configure default model and default permission when creating a role', async () => {
  const catalog = [
    {
      provider: 'openai',
      model: 'gpt-5',
      name: 'GPT-5',
      efforts: [],
    },
    {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      defaultEffort: 'high',
      isDefault: true,
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
      ],
    },
  ]
  const call = vi.fn(async (method: string) => {
    if (method === 'seatModels') return catalog
    if (method === 'createRole') return { ok: true, status: { roleId: 'role-new', publishedRevision: 1, error: null }, hash: 'a'.repeat(64) }
    if (method === 'openTraining') return { trainingId: 't1', sessionId: 's1', roleId: 'role-new', mode: 'coach' }
    if (method === 'readDocument') return null
    if (method === 'listMemories') return []
    return []
  })
  const h = harness(call)
  h.ui.permissions = {
    list: async () => ({ defaultPreset: 'danger-full-access', options: [
      { value: 'workspace-write', name: 'Workspace write' },
      { value: 'danger-full-access', name: 'Full access' },
    ] }),
  }
  h.mount(<RoleLibrary roles={[]} changed={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: en.ui.newRole }))
  const dialog = screen.getByRole('dialog', { name: en.ui.newRole })
  const modelSelect = await within(dialog).findByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultModel })
  const permSelect = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultPermission })
  await waitFor(() => expect(modelSelect.value).toBe('antigravity\0gemini-4-neon'))
  await waitFor(() => expect(permSelect.value).toBe('danger-full-access'))
  expect(within(modelSelect).getAllByRole('option').map((o) => o.textContent)).toEqual(['GPT-5', 'Gemini 4 Neon'])
  expect(within(permSelect).getAllByRole('option').map((o) => o.textContent)).toEqual([en.ui.workspaceWrite, en.ui.fullAccess])
  const effortSelect = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: en.ui.effort })
  expect(effortSelect.value).toBe('high')
  fireEvent.change(within(dialog).getByLabelText(en.ui.name), { target: { value: 'Director' } })
  fireEvent.change(within(dialog).getByLabelText(en.ui.duty), { target: { value: 'Leads visual QA' } })
  fireEvent.change(effortSelect, { target: { value: 'low' } })
  fireEvent.change(permSelect, { target: { value: 'workspace-write' } })
  fireEvent.click(within(dialog).getByRole('button', { name: en.ui.create }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith('createRole', {
      name: 'Director',
      summary: 'Leads visual QA',
      defaultModel: { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'low' },
      defaultPermission: 'workspace-write',
    }),
  )
})

it('preselects the host permission default when full access is also available', async () => {
  const h = harness(vi.fn(async () => []))
  h.ui.permissions = { list: async () => ({ defaultPreset: 'read-only', options: [
    { value: 'danger-full-access', name: 'Full access' }, { value: 'read-only', name: 'Read only' },
  ] }) }
  h.mount(<RoleLibrary roles={[]} changed={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: en.ui.newRole }))
  const permissions = screen.getByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultPermission })
  await waitFor(() => expect(permissions.value).toBe('read-only'))
})

it('edits role defaults in the Defaults tab, guards unsaved switches, and preserves unavailable values', async () => {
  let docText = serializeMarkdown(
    {
      id: 'director',
      name: 'Director',
      summary: 'Design lead',
      defaultModel: { provider: 'legacy', model: 'old-model', reasoningEffort: 'max' },
      defaultPermission: 'read-only',
    },
    'Keep it crisp.',
  )
  let docHash = '1'.repeat(64)
  const call = vi.fn(async (method: string, input?: { text?: string }) => {
    if (method === 'readDocument') return { text: docText, hash: docHash }
    if (method === 'listMemories') return []
    if (method === 'seatModels')
      return [
        {
          provider: 'antigravity',
          model: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          efforts: [{ id: 'high', name: 'High' }],
        },
      ]
    if (method === 'saveDocument') {
      docText = input!.text!
      docHash = '2'.repeat(64)
      return { ok: true, status: { roleId: 'director', publishedRevision: 2, error: null }, hash: docHash }
    }
    return []
  })
  const h = harness(call)
  h.ui.permissions = {
    list: async () => ({ defaultPreset: 'danger-full-access', options: [
      { value: 'workspace-write', name: 'Workspace write' },
      { value: 'danger-full-access', name: 'Full access' },
    ] }),
  }
  const changed = vi.fn()
  h.mount(<Documents roleId="director" revision={1} changed={changed} />)
  await screen.findByText('Design lead')
  const defaultsTab = screen.getByRole('tab', { name: en.ui.defaultsTab })
  const profileTab = screen.getByRole('tab', { name: en.ui.profileTab })
  fireEvent.click(defaultsTab)
  expect(defaultsTab.getAttribute('aria-selected')).toBe('true')
  const modelSelect = await screen.findByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultModel })
  const permSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultPermission })
  await waitFor(() => expect(within(modelSelect).getByText('Gemini 4 Neon')).toBeTruthy())
  expect(modelSelect.value).toBe('legacy\0old-model')
  expect(within(modelSelect).getByText(`legacy / old-model · ${en.ui.unavailableModel}`)).toBeTruthy()
  expect(permSelect.value).toBe('read-only')
  expect(within(permSelect).getByText(`${en.ui.readOnlyMode} · ${en.ui.unavailableModel}`)).toBeTruthy()
  fireEvent.change(modelSelect, { target: { value: 'antigravity\0gemini-4-neon' } })
  fireEvent.change(screen.getByRole('combobox', { name: en.ui.effort }), { target: { value: 'high' } })
  fireEvent.change(permSelect, { target: { value: 'workspace-write' } })
  fireEvent.click(profileTab)
  const confirmModal = screen.getByRole('dialog', { name: en.ui.savedDirty })
  fireEvent.click(within(confirmModal).getByRole('button', { name: en.ui.saveSwitch }))
  await waitFor(() => expect(profileTab.getAttribute('aria-selected')).toBe('true'))
  expect(docText).toContain('provider: antigravity')
  expect(docText).toContain('model: gemini-4-neon')
  expect(docText).toContain('reasoningEffort: high')
  expect(docText).toContain('defaultPermission: workspace-write')
  expect(docText).toContain('Keep it crisp.')
  expect(changed).toHaveBeenCalled()
})

it('retains an edited permission when the profile refreshes and reloads the conflicting revision on request', async () => {
  const roleId = 'director'
  let revision = 1
  const call = vi.fn(async (method: string) => {
    if (method === 'readDocument') return { hash: String(revision).repeat(64), text: serializeMarkdown(
      { id: roleId, name: 'Director', defaultPermission: revision === 1 ? 'read-only' : 'auto' }, 'Original profile') }
    return []
  })
  const h = harness(call)
  h.ui.permissions = { list: async () => ({ defaultPreset: 'read-only', options:
    ['read-only', 'workspace-write', 'auto'].map(value => ({ value, name: value })) }) }
  const page = () => <Documents roleId={roleId} revision={revision} changed={() => {}} />
  const app = h.mount(page())
  await screen.findByText('Director', { selector: 'h2' })
  fireEvent.click(screen.getByRole('tab', { name: en.ui.defaultsTab }))
  const field = await screen.findByRole<HTMLSelectElement>('combobox', { name: en.ui.defaultPermission })
  await within(field).findByRole('option', { name: en.ui.workspaceWrite })
  fireEvent.change(field, { target: { value: 'workspace-write' } })
  revision++
  app.rerender(<Client.Provider value={h.ui}>{page()}</Client.Provider>)
  expect((await screen.findByRole('alert')).textContent).toBe(en.ui.conflict)
  expect(field.value).toBe('workspace-write')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.ui.save }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en.ui.useDisk }))
  await waitFor(() => expect(field.value).toBe('auto'))
  expect(call.mock.calls.some(([method]) => method === 'saveDocument')).toBe(false)
})

function updateHost(channel?: 'git' | 'registry') {
  const openBundle = vi.fn(), selectPanel = vi.fn(), dispose = vi.fn()
  const listBundles = vi.fn().mockResolvedValue({ ok: true, value: [
    { name: 'other', update: 'registry' }, { name: 'dsh-role-team', update: channel, version: '0.3.3' },
  ] })
  const listVersions = vi.fn()
  const services = new Map<string, unknown>([
    ['remote.pluginManager', { listBundles, listVersions }], ['pluginNavigation', { openBundle }], ['layout', { selectPanel }],
  ])
  const $on = vi.fn((_event: string, _refresh: () => void) => dispose)
  const ctx = { get: (name: string) => services.get(name), remote: { $on } } as unknown as Context
  const call = vi.fn().mockResolvedValue({ enabled: true, currentVersion: '0.3.3', latestVersion: '0.4.0',
    hasUpdate: true, releaseUrl: 'https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.0' })
  const h = harness(call)
  h.ui.pluginUpdate = createPluginUpdate(ctx)
  return { mount: () => h.mount(<UpdateNotice />), services, call, listVersions, listBundles, selectPanel, openBundle, $on, dispose }
}

it('jumps to the native registry candidate and refreshes on plugin manager changes', async () => {
  const h = updateHost('registry')
  const candidate = { version: '0.3.4', bundle: true, prerelease: false }
  h.listVersions.mockResolvedValueOnce({ ok: true, value: { status: 'listed', versions: [
    { ...candidate, version: '0.4.0-rc.1', prerelease: true }, { ...candidate, version: '0.3.7', incompatible: {} },
    { ...candidate, version: '0.3.6', deprecated: '' }, { ...candidate, version: '0.3.5', bundle: false }, candidate,
  ] } }).mockResolvedValue({ ok: true, value: { status: 'listed', versions: [] } })
  const view = h.mount()
  const badge = await screen.findByRole('button', { name: 'Update available v0.3.4 · Open Plugins to update' })
  expect(badge.title).toBe(badge.getAttribute('aria-label'))
  fireEvent.click(badge)
  expect(h.openBundle).toHaveBeenCalledWith('dsh-role-team')
  expect(h.selectPanel).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(h.listVersions).toHaveBeenCalledWith('dsh-role-team', {})
  expect(h.$on).toHaveBeenCalledWith('plugin-manager/changed', expect.any(Function))
  act(() => h.$on.mock.calls[0][1]())
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull())
  expect(h.call).not.toHaveBeenCalledWith('checkUpdate', {})
  view.unmount()
  expect(h.dispose).toHaveBeenCalledOnce()
})

it('opens the plugins panel for a Git update when detail navigation is absent', async () => {
  const h = updateHost('git')
  h.services.delete('pluginNavigation')
  h.mount()
  fireEvent.click(await screen.findByRole('button', { name: /v0.4.0 · Open Plugins to update/ }))
  expect(h.selectPanel).toHaveBeenCalledWith('plugins')
  expect(h.listVersions).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each(['tarball', 'minimal host'])('keeps the manual release dialog for a %s', async installation => {
  const h = updateHost()
  if (installation === 'minimal host') h.services.clear()
  h.mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Update available v0.4.0' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByRole('link', { name: en.ui.updateRelease })).toBeTruthy()
  const jump = dialog.queryByRole('button', { name: en.ui.updatePluginPage })
  if (installation === 'tarball') {
    fireEvent.click(jump!)
    expect(h.openBundle).toHaveBeenCalledWith('dsh-role-team')
  } else {
    expect(jump).toBeNull()
    expect(h.$on).not.toHaveBeenCalled()
  }
  expect(h.listVersions).not.toHaveBeenCalled()
})

it('honors disabled checks before looking up registry versions or GitHub releases', async () => {
  const h = updateHost('registry')
  h.call.mockResolvedValue({ enabled: false })
  const view = h.mount()
  await act(async () => {})
  expect(h.call).toHaveBeenCalledExactlyOnceWith('checkUpdate', { statusOnly: true })
  expect(h.listBundles).not.toHaveBeenCalled()
  expect(view.container.childElementCount).toBe(0)
})

it('shows a newer release in the app header and remembers dismissal for that version only', async () => {
  installTestStorage()
  let latestVersion = '1.4.1'
  const response = () => ({ currentVersion: '1.4.0', latestVersion, enabled: true, hasUpdate: true,
    releaseUrl: 'https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v' + latestVersion })
  const call = vi.fn(async (method: string) => method === 'checkUpdate' ? response() : [])
  const { mount } = harness(call)
  const view = mount(<App />)
  await screen.findByRole('heading', { name: en.ui.title })
  const header = within(view.container.querySelector('.rt-top')!)
  fireEvent.click(await header.findByRole('button', { name: 'Update available v1.4.1' }))
  const dialog = within(screen.getByRole('dialog', { name: en.ui.updateTitle }))
  expect(dialog.getByText('v1.4.0')).toBeTruthy()
  expect(dialog.getByText('v1.4.1')).toBeTruthy()
  expect(dialog.getByRole('link').getAttribute('href')).toBe(response().releaseUrl)
  fireEvent.click(dialog.getByRole('button', { name: en.ui.updateIgnore }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(header.queryByRole('button', { name: /Update available/ })).toBeNull()
  view.unmount()
  const remount = mount(<UpdateNotice />)
  await act(async () => {})
  expect(remount.container.childElementCount).toBe(0)
  remount.unmount()
  latestVersion = '1.4.2'
  mount(<UpdateNotice />)
  expect(await screen.findByRole('button', { name: 'Update available v1.4.2' })).toBeTruthy()
})

it.each(['disabled', 'current', 'offline'])('keeps the update notice hidden when %s', async state => {
  const call = vi.fn(async () => {
    if (state === 'offline') throw new Error('Host disconnected')
    return { enabled: state !== 'disabled', currentVersion: '1.4.1', latestVersion: '1.4.1',
      hasUpdate: false, releaseUrl: 'https://github.com/ZhangjiaxinGZS/dsh-role-team/releases' }
  })
  const view = harness(call).mount(<UpdateNotice />)
  await act(async () => {})
  expect(call).toHaveBeenCalledWith('checkUpdate', {})
  expect(view.container.childElementCount).toBe(0)
})

it('copies the chosen profile upgrade command and clears its feedback when the modal closes', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('Denied')).mockResolvedValue(undefined)
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }))
  const call = vi.fn(async () => ({ enabled: true, hasUpdate: true, currentVersion: '0.3.0',
    latestVersion: '0.4.0', releaseUrl: 'https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.0' }))
  harness(call).mount(<UpdateNotice />)
  fireEvent.click(await screen.findByRole('button', { name: /Update available/ }))
  const dialog = within(screen.getByRole('dialog'))
  vi.useFakeTimers()
  try {
    const baseline = vi.getTimerCount()
    const web = dialog.getByRole('button', { name: 'Copy command · Web' })
    await act(async () => fireEvent.click(web))
    expect(web.textContent).toBe('Copy command · Web')
    expect(writeText.mock.calls[0][0]).toContain('dsh plugin --profile web add "$PWD/dsh-role-team-0.4.0.tgz"')
    const desktop = dialog.getByRole('button', { name: 'Copy command · Desktop (macOS)' })
    await act(async () => fireEvent.click(desktop))
    expect(writeText.mock.calls[1][0]).toContain('bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.0.tgz"')
    expect(desktop.textContent).toBe(en.ui.copiedCode)
    expect(vi.getTimerCount()).toBe(baseline + 1)
    fireEvent.click(dialog.getByRole('button', { name: en.ui.close }))
    expect(vi.getTimerCount()).toBe(baseline)
  } finally { vi.useRealTimers() }
})

it('offers team review chips in coaching and team workbench inputs while excluding ordinary sessions', async () => {
  const { reviewTeamSource, reviewRule, registerReviewMentions } = await import('../src/client/roles/ReviewMentions.js')
  const title = 'Ops [QA] \\ A dsh-session: migration'
  const call = vi.fn().mockResolvedValue([{ runId: 'run-1', title, status: 'archived', includesRole: true, memberCount: 2, memberNames: ['Writer', 'Ops'] }])
  const t: Ui['t'] = key => en.ui[key]
  const source = reviewTeamSource(call as Ui['call'], t)
  const session = { sessionId: 'rt-training-fixture' as SessionReference['sessionId'] }
  const req = { signal: new AbortController().signal, query: 'writer', position: 'inline' as const, drilled: false }
  expect(await source.candidates({ sessionId: 'ordinary' as typeof session.sessionId }, req)).toEqual([])
  expect(call).not.toHaveBeenCalled()
  for (const id of ['rt-root-x', 'rt-child-x', 'rt-training-fixture']) {
    const [candidate] = await source.candidates({ sessionId: id as typeof session.sessionId }, req)
    expect(candidate).toMatchObject({ section: 'Teams', name: title })
  }
  const [row] = await source.candidates(session, req)
  expect(row).toMatchObject({ section: 'Teams', description: '2 members · Includes this role · All seats read-only · Archived · Writer, Ops' })
  const picked = await source.onPick({ candidate: row, session, action: 'pick', via: 'menu', position: 'inline', span: { start: 0, end: 1, draftRev: 2 } })
  expect(picked).toMatchObject({ insert: { source: 'role-team-review', label: 'Team · ' + title, ref: row.value } })
  const pickedTeam = await source.onPick({
    candidate: row,
    session: { sessionId: 'rt-root-x' as SessionReference['sessionId'] },
    action: 'pick', via: 'menu', position: 'inline', span: { start: 0, end: 1, draftRev: 2 },
  })
  expect(pickedTeam).toMatchObject({ insert: { source: 'role-team-review', label: 'Team · ' + title, ref: row.value } })
  const raw = await source.codec!.serialize(row.value!, req.signal)
  for (const other of ['@[peer](role-team:run-1/seat)', '@[chat](dsh-session:ABC)', '@[file](file:path)'])
    expect(reviewRule.match(other, 0, { read: () => undefined })).toBeUndefined()
  const match = reviewRule.match(raw, 0, { read: () => undefined })!
  expect(match.data).toEqual({ label: title })
  expect(raw).not.toContain('dsh-session:')
  const register = vi.fn()
  registerReviewMentions({ effect: () => {}, uiConversation: { userText: { register: vi.fn() } },
    slots: { inject: (_: string, fn: () => void) => fn(), register } } as unknown as Context, call as Ui['call'], t)
  const Chip = register.mock.calls[0][1]
  const view = render(<Chip node={match} raw={raw} {...session} />)
  expect(view.container.querySelector('.rt-team-mention')?.textContent).toBe('Team · ' + title)
  view.rerender(<Chip node={match} raw={raw} sessionId="rt-root-x" />)
  expect(view.container.querySelector('.rt-team-mention')?.textContent).toBe('Team · ' + title)
  view.rerender(<Chip node={match} raw={raw} sessionId="ordinary" />)
  expect(view.container.textContent).toBe(raw)
})

it('edits legacy memory with just a title and a trigger, without a load selector', async () => {
  const meta = { id: 'lesson', title: 'Claim form', scope: 'role_long_term', createdAt: '2026-06-01T00:00:00Z' }
  let file = { text: serializeMarkdown(meta, 'Sign here'), hash: 'a'.repeat(64) }
  const call = vi.fn(async (method: string, input: { memoryId?: string; text?: string }) => {
    if (method === 'listMemories') return [meta.id]
    if (method === 'readDocument') return input.memoryId ? file : null
    if (method === 'saveDocument') {
      file = { text: input.text!, hash: 'b'.repeat(64) }
      return { ok: true, hash: file.hash }
    }
    return []
  })
  harness(call).mount(<Documents roleId="editor" revision={1} changed={() => {}} />)
  await screen.findByText('Sign here')
  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · ' + meta.title }))
  fireEvent.click(await screen.findByText(en.ui.deleteMemory, { selector: '[role="menuitem"]' }))
  const confirm = within(screen.getByRole('dialog', { name: en.ui.deleteMemory }))
  expect(confirm.getByText(meta.title)).toBeTruthy()
  fireEvent.click(confirm.getByRole('button', { name: en.ui.close }))
  expect(call.mock.calls.some(([method]) => method === 'deleteDocument')).toBe(false)
  const open = async () => {
    fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · ' + meta.title }))
    fireEvent.click(await screen.findByText(en.ui.edit, { selector: '[role="menuitem"]' }))
  }
  await open()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByText(en.ui.memoryWhenHint)).toBeTruthy()
  fireEvent.change(screen.getByLabelText(en.ui.memoryWhen), { target: { value: 'Filing a claim' } })
  expect(screen.queryByText(en.ui.memoryWhenHint)).toBeNull()
  fireEvent.click(screen.getByText(en.ui.save))
  await screen.findByText(en.ui.memoryWhen + ' · Filing a claim')
  expect(file.text).toContain('load: on_demand')
  expect(file.text).toContain('when: Filing a claim')
  await open()
  expect(screen.queryByRole('combobox')).toBeNull()
  fireEvent.change(screen.getByLabelText(en.ui.memoryWhen), { target: { value: '' } })
  fireEvent.click(screen.getByText(en.ui.save))
  expect((screen.getByText(en.ui.save) as HTMLButtonElement).disabled).toBe(true)
  expect(file.text).toContain('when: Filing a claim')
})

type FixtureCard = { id: string; title: string; when?: string; load?: 'always' | 'on_demand' }

function migrationLibrary(entries: Record<string, FixtureCard[]>) {
  const library = new Map(Object.entries(entries).map(([id, cards]) => [id, { revision: 1, cards }]))
  let beforeRead: ((id: string) => Promise<void>) | undefined
  const call = vi.fn(async (method: string, input: string | { roleId: string }) => {
    if (method === 'listRoles') return [...library].map(([roleId, r]) => ({ roleId, publishedRevision: r.revision }))
    if (method === 'readSnapshot') {
      const id = input as string
      await beforeRead?.(id)
      return { role: { meta: { name: id }, body: 'Role duties' },
        memories: library.get(id)!.cards.map(meta => ({ meta, body: 'Private memory body' })) }
    }
    if (method === 'openTraining') return { sessionId: (input as { roleId: string }).roleId + '-coach' }
    return []
  })
  function complete(id: string, cardId?: string) {
    const role = library.get(id)!
    role.revision++
    for (const meta of role.cards) if (!cardId || meta.id === cardId) {
      meta.when = 'Checking an invoice'
      meta.load = 'on_demand'
    }
  }
  return { call, library, complete, beforeRead(fn: (id: string) => Promise<void>) { beforeRead = fn } }
}

it('blocks the workspace, migrates two roles at once, and rechecks all roles before explicit entry', async () => {
  vi.useFakeTimers()
  const fixture = migrationLibrary({
    A: [{ id: 'one', title: 'Old' }, { id: 'two', title: 'A title @[Other](role-team-review:other)' }],
    B: [{ id: 'three', title: 'Missing trigger' }],
    C: [{ id: 'four', title: 'Always', load: 'always' }],
    D: [{ id: 'five', title: 'Complete', when: 'Filing' }],
  })
  const h = harness(fixture.call)
  const send = vi.mocked(h.ui.sendTrainingMessage)
  const view = h.mount(<App />)
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const progress = () => screen.getByRole('progressbar', { name: en.ui.memories }).getAttribute('aria-valuenow')
  try {
    await act(async () => {})
    const gate = screen.getByRole('dialog', { name: en.ui.migrationTitle })
    fireEvent.keyDown(gate, { key: 'Escape' })
    fireEvent.click(gate.parentElement!)
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getAllByRole('button').map(x => x.textContent)).toEqual([en.ui.migrationStart])
    expect(screen.queryByText('D')).toBeNull()
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText(en.ui.migrationStart))
    await act(async () => {})
    expect(send.mock.calls.map(([id]) => id)).toEqual(['A-coach', 'B-coach'])
    expect(send.mock.calls[0][1]).toContain('@\\u005bOther]')
    expect(send.mock.calls[0][1]).not.toContain('Private memory body')
    expect(gate.querySelectorAll('[data-state=running]')).toHaveLength(2)
    fixture.complete('A', 'one')
    await tick(1200)
    expect(progress()).toBe('1')
    fixture.complete('B')
    await tick(1200)
    expect(screen.getByText('B').closest('li')?.textContent).toContain('✓')
    expect(send.mock.calls[2][0]).toBe('C-coach')
    fixture.complete('C')
    fixture.complete('A')
    // D was clean at entry. Simulate an old-format edit while the coaches work.
    const d = fixture.library.get('D')!
    delete d.cards[0].when
    d.revision++
    const verify = Promise.withResolvers<void>()
    fixture.beforeRead(async id => { if (id === 'D') await verify.promise })
    await tick(1200)
    expect(screen.getByRole('heading', { name: en.ui.migrationVerifying })).toBeTruthy()
    expect(screen.queryByText(en.ui.migrationEnter)).toBeNull()
    await act(async () => { verify.resolve() })
    expect(screen.getByText(en.ui.migrationFoundMore)).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
    fireEvent.click(screen.getByText(en.ui.migrationRetry))
    await act(async () => {})
    expect(send.mock.calls.map(([id]) => id)).toEqual(['A-coach', 'B-coach', 'C-coach', 'D-coach'])
    fixture.complete('D')
    await tick(1200)
    expect(screen.getByRole('heading', { name: en.ui.migrationDone })).toBeTruthy()
    expect(progress()).toBe('5')
    expect(gate.querySelectorAll('[data-state=done]')).toHaveLength(4)
    expect(screen.queryByRole('navigation')).toBeNull()
    const calls = fixture.call.mock.calls.length
    fireEvent.click(screen.getByText(en.ui.migrationEnter))
    await act(async () => {})
    expect(fixture.call.mock.calls.slice(calls).filter(([name]) => name === 'readSnapshot')).toHaveLength(4)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('navigation')).toBeTruthy()
  } finally { view.unmount(); vi.useRealTimers() }
})

it('reminds once with only unresolved cards, reports a stalled role, and retries the remaining cards', async () => {
  vi.useFakeTimers()
  const fixture = migrationLibrary({ A: [{ id: 'one', title: 'First' }, { id: 'two', title: 'Second' }] })
  const h = harness(fixture.call)
  const first = Promise.withResolvers<'idle'>()
  const wait = vi.mocked(h.ui.waitTrainingSession)
  wait.mockImplementationOnce(() => first.promise).mockResolvedValueOnce('idle')
  const send = vi.mocked(h.ui.sendTrainingMessage)
  const view = h.mount(<App />)
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  try {
    await act(async () => {})
    fireEvent.click(screen.getByText(en.ui.migrationStart))
    await act(async () => {})
    fixture.complete('A', 'one')
    await act(async () => { first.resolve('idle') })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][1].split('\n').slice(1)).toEqual(['two · "Second"'])
    expect(screen.getByText(en.ui.migrationUnfinished)).toBeTruthy()
    expect(screen.getByText('A').closest('li')?.textContent).toContain(en.ui.migrationRemaining + ' 1')
    await tick(120_000)
    expect(send).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByText(en.ui.migrationRetry))
    await act(async () => {})
    expect(send.mock.calls[2][1]).toBe(send.mock.calls[1][1])
    fixture.complete('A')
    await tick(1200)
    expect(screen.getByText(en.ui.migrationEnter)).toBeTruthy()
  } finally { view.unmount(); vi.useRealTimers() }
})

it.each(['wait', 'send'])('releases a hung %s worker, keeps other roles moving, and cancels pending calls on exit', async operation => {
  vi.useFakeTimers()
  const fixture = migrationLibrary({
    A: [{ id: 'one', title: 'A' }], B: [{ id: 'two', title: 'B' }], C: [{ id: 'three', title: 'C' }],
  })
  const h = harness(fixture.call)
  const send = vi.mocked(h.ui.sendTrainingMessage)
  send.mockImplementation(async (id) => {
    if (operation === 'send' && id === 'A-coach') return new Promise<void>(() => {})
    if (id === 'B-coach') throw new Error('Provider unavailable')
    if (id === 'C-coach') fixture.complete('C')
  })
  const view = h.mount(<App />)
  try {
    await act(async () => {})
    fireEvent.click(screen.getByText(en.ui.migrationStart))
    await act(async () => {})
    expect(screen.getByText('Provider unavailable')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(screen.getByText(en.ui.migrationTimeout)).toBeTruthy()
    expect(screen.getByText('C').closest('li')?.dataset.state).toBe('done')
    expect(screen.queryByText(en.ui.migrationEnter)).toBeNull()
    fireEvent.click(screen.getByText(en.ui.migrationRetry))
    await act(async () => {})
    expect(send.mock.calls.map(([id]) => id)).toEqual(['A-coach', 'B-coach', 'C-coach', 'A-coach', 'B-coach'])
    const calls = fixture.call.mock.calls.length
    view.unmount()
    const signal = operation === 'wait' ? vi.mocked(h.ui.waitTrainingSession).mock.calls.at(-1)![1] : send.mock.calls[3][2]
    expect(signal?.aborted).toBe(true)
    await act(async () => {})
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(130_000) })
    expect(fixture.call.mock.calls.length).toBe(calls)
  } finally { view.unmount(); vi.useRealTimers() }
})

it('keeps badges in a separate row and shows a title already present in the body only once', async () => {
  const call = vi.fn(async (method: string, input: { memoryId?: string }) => {
    if (method === 'listMemories') return ['first', 'second']
    if (method !== 'readDocument' || !input.memoryId) return null
    const id = input.memoryId
    return { text: serializeMarkdown({ id, title: id, scope: 'role_long_term', createdAt: '2026-06-01T00:00:00Z',
      load: 'always', when: 'Filing' }, id === 'first' ? 'first\nMore detail' : 'Different body'), hash: 'a'.repeat(64) }
  })
  const view = harness(call).mount(<Documents roleId="editor" revision={1} changed={vi.fn()} />)
  await screen.findByText('Different body')
  const [first, second] = Array.from(view.container.querySelectorAll('.rt-experience-card'))
  expect(first.querySelector('strong')).toBeNull()
  expect(second.querySelector('strong')?.textContent).toBe('second')
  expect(second.querySelector('strong')?.nextElementSibling?.className).toBe('rt-memory-meta')
  expect(first.querySelector('.rt-memory-meta')?.textContent).toBe(en.ui.memoryWhen + ' · Filing')
})

it('keeps one request for twelve unchanged cards throughout three minutes of native running heartbeats', async () => {
  vi.useFakeTimers()
  const fixture = migrationLibrary({ A: Array.from({ length: 12 }, (_, n) => ({ id: 'card-' + n, title: 'Card ' + n })) })
  const h = harness(fixture.call)
  const wait = vi.mocked(h.ui.waitTrainingSession)
  let heartbeat = Promise.withResolvers<'running'>()
  wait.mockImplementation(() => heartbeat.promise)
  const view = h.mount(<App />)
  try {
    await act(async () => {})
    fireEvent.click(screen.getByText(en.ui.migrationStart))
    await act(async () => {})
    for (let n = 1; n <= 6; n++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
        heartbeat.resolve('running')
        heartbeat = Promise.withResolvers<'running'>()
      })
      expect(wait).toHaveBeenCalledTimes(n + 1)
      expect(h.ui.sendTrainingMessage).toHaveBeenCalledTimes(1)
      expect(screen.getByText('A').closest('li')?.dataset.state).toBe('running')
    }
    fixture.complete('A')
    await act(async () => { await vi.advanceTimersByTimeAsync(1200) })
    expect(screen.getByText(en.ui.migrationEnter)).toBeTruthy()
    expect(wait.mock.calls.at(-1)![1]?.aborted).toBe(true)
    expect(h.ui.sendTrainingMessage).toHaveBeenCalledOnce()
  } finally { view.unmount(); vi.useRealTimers() }
})

it('surfaces pending approval immediately and lets other roles finish while the operator resolves it', async () => {
  const fixture = migrationLibrary({ A: [{ id: 'a', title: 'A' }], B: [{ id: 'b', title: 'B' }] })
  const h = harness(fixture.call)
  const wait = vi.mocked(h.ui.waitTrainingSession)
  wait.mockImplementation(async id => {
    if (id === 'A-coach') return 'input-required'
    fixture.complete('B')
    return 'idle'
  })
  h.mount(<App />)
  fireEvent.click(await screen.findByText(en.ui.migrationStart))
  await screen.findByText(en.ui.migrationNeedsInput)
  expect(screen.getByText('A').closest('li')?.dataset.state).toBe('failed')
  expect(screen.getByText('B').closest('li')?.dataset.state).toBe('done')
  expect(h.ui.sendTrainingMessage).toHaveBeenCalledTimes(2)
  wait.mockImplementationOnce(async () => { fixture.complete('A'); return 'idle' })
  fireEvent.click(screen.getByText(en.ui.migrationRetry))
  await screen.findByText(en.ui.migrationEnter)
  expect(vi.mocked(h.ui.sendTrainingMessage).mock.calls.at(-1)![0]).toBe('A-coach')
})

it('retries an immediately idle coach just once, without advancing a clock', async () => {
  vi.useFakeTimers()
  const fixture = migrationLibrary({ A: [{ id: 'one', title: 'Pending' }] })
  const h = harness(fixture.call)
  vi.mocked(h.ui.waitTrainingSession).mockResolvedValue('idle')
  const view = h.mount(<App />)
  try {
    await act(async () => {})
    fireEvent.click(screen.getByText(en.ui.migrationStart))
    await act(async () => {})
    expect(h.ui.sendTrainingMessage).toHaveBeenCalledTimes(2)
    expect(screen.getByText(en.ui.migrationUnfinished)).toBeTruthy()
    expect(screen.getByText(en.ui.migrationRetry)).toBeTruthy()
  } finally { view.unmount(); vi.useRealTimers() }
})

it('removes a member from the seat menu and chip context menu without switching focus or hijacking historical tasks', async () => {
  const run = {
    runId: 'team-rm',
    title: 'Alpha',
    status: 'active',
    leaderSeatId: 'lead',
    rootSessionId: 'lead-session',
    workspaceCwd: '/workspace/alpha',
    createdAt: '2026-12-01T00:00:00Z',
  }
  const lead = {
    seatId: 'lead',
    runId: 'team-rm',
    parentSeatId: null,
    roleId: 'lead',
    displayName: 'Lead',
    currentGeneration: 1,
    currentSessionId: 'lead-session',
    nativeAgentName: 'lead',
    adoptedRoleRev: 1,
    adoptedMemoryRev: 1,
    pendingRoleRev: null,
    pendingMemoryRev: null,
    status: 'active',
  }
  const scout = {
    ...lead,
    seatId: 'scout',
    parentSeatId: 'lead',
    roleId: 'scout',
    displayName: 'Scout',
    currentSessionId: 'scout-session',
    nativeAgentName: 'scout',
  }
  const builder = {
    ...lead,
    seatId: 'builder',
    parentSeatId: 'lead',
    roleId: 'builder',
    displayName: 'Builder',
    currentSessionId: 'builder-session',
    nativeAgentName: 'builder',
  }
  let seats = [lead, scout, builder]
  let blockNext = true
  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === 'listTeams') return [{ ...run, memberCount: seats.filter(s => s.status !== 'archived').length }]
    if (method === 'getTeam') return { run, seats, formalSessionIds: seats.map(s => s.currentSessionId) }
    if (method === 'listRoles') return []
    if (method === 'teamSchedules') return []
    if (method === 'getTeamBrief') return null
    if (method === 'removeMember') {
      if (blockNext) {
        blockNext = false
        throw new Error(en.ui.removeRunningBlocked)
      }
      seats = seats.map(s => s.seatId === req?.seatId ? { ...s, status: 'archived', removedAt: '2026-12-03T00:00:00Z' } : s)
      return seats.find(s => s.seatId === req?.seatId)
    }
    return null
  })
  const sessions = new WorkspaceSessions()
  const h = harness(call)
  const view = h.mount(
    <SessionCache.Provider value={sessions}>
      <Workbench roles={[]} />
    </SessionCache.Provider>,
  )
  fireEvent.click(await screen.findByText(en.ui.columns))
  await screen.findByText('stream:builder-session')

  // Leader has no seat menu; chips never render a naked remove button.
  expect(screen.queryByRole('button', { name: `${en.ui.moreActions} · Lead` })).toBeNull()
  expect(document.querySelector('.rt-chip button')).toBeNull()

  // Focus Scout, then right-click Builder: focus must remain on Scout.
  const chips = document.querySelectorAll<HTMLButtonElement>('.rt-member-bar .rt-chip')
  expect(chips).toHaveLength(3)
  fireEvent.click(chips[1])
  expect(chips[1].getAttribute('aria-pressed')).toBe('true')
  fireEvent.contextMenu(chips[2], { clientX: 120, clientY: 40 })
  expect(chips[1].getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.removeMember }))

  // Confirmation dialog mentions Builder, focuses Cancel, and surfaces host block error without removing.
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(en.ui.removeMemberHint.replace('{name}', 'Builder'))).toBeTruthy()
  expect(dialog.getByRole('button', { name: en.ui.cancel }).hasAttribute('data-modal-autofocus')).toBe(true)
  fireEvent.click(dialog.getByRole('button', { name: en.ui.removeMember }))
  await dialog.findByText(en.ui.removeRunningBlocked)
  expect(call).toHaveBeenCalledWith('removeMember', { runId: 'team-rm', seatId: 'builder', generation: 1 })
  expect(document.querySelectorAll('.rt-member-bar .rt-chip')).toHaveLength(3)

  // Retry succeeds, forgets cached session, removes Builder chip while keeping Scout focused.
  fireEvent.click(dialog.getByRole('button', { name: en.ui.removeMember }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.querySelectorAll('.rt-member-bar .rt-chip')).toHaveLength(2))
  expect(h.releases.get('builder-session')).toHaveBeenCalledOnce()
  expect(document.querySelectorAll('.rt-member-bar .rt-chip')[1].getAttribute('aria-pressed')).toBe('true')

  // Remove focused Scout via the MemberBar ellipsis menu: focus falls back cleanly to Lead.
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Scout` }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.removeMember }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.removeMember }))
  await waitFor(() => expect(document.querySelectorAll('.rt-member-bar .rt-chip')).toHaveLength(1))
  expect(document.querySelectorAll('.rt-member-bar .rt-chip')[0].getAttribute('aria-pressed')).toBe('true')
  expect(h.releases.get('scout-session')).toHaveBeenCalledOnce()

  // Historical task owned by removed Builder does not match a newly added Builder seat by roleId.
  const replacement = { ...builder, seatId: 'builder-2', displayName: 'Builder 2', currentSessionId: 'builder-2-session', nativeAgentName: 'builder-2' }
  const historicalTask = { id: 't1', subject: 'Shipped task', status: 'completed', ownerId: 'builder-session', ownerName: 'builder', blockedBy: [] } as any
  expect(taskOwner(historicalTask, [lead as any, replacement as any], [lead as any, { ...builder, status: 'archived' } as any, replacement as any])?.displayName).toBe('Builder')
  view.unmount()
  sessions.clear()

  // Archived teams never expose seat menus or right-click removal entries for non-leader members.
  const archivedRun = { ...run, runId: 'team-rm-archived', title: 'Past Alpha', status: 'archived' }
  const archivedSeats = [
    { ...lead, runId: archivedRun.runId, status: 'archived' },
    { ...scout, runId: archivedRun.runId, status: 'archived' },
  ]
  const archivedCall = vi.fn(async (method: string) => {
    if (method === 'listTeams') return [{ ...archivedRun, memberCount: archivedSeats.length }]
    if (method === 'getTeam') return { run: archivedRun, seats: archivedSeats, formalSessionIds: archivedSeats.map(s => s.currentSessionId) }
    return []
  })
  const archivedView = harness(archivedCall).mount(<Workbench roles={[]} />)
  await screen.findByText(en.ui.emptyTeams)
  fireEvent.click(screen.getByText(en.ui.archive))
  fireEvent.click(screen.getByRole('button', { name: 'Past Alpha' }))
  await screen.findByText('stream:lead-session')
  const archivedChips = document.querySelectorAll<HTMLButtonElement>('.rt-member-bar .rt-chip')
  expect(archivedChips).toHaveLength(2)
  fireEvent.click(archivedChips[1])
  expect(screen.queryByRole('button', { name: `${en.ui.moreActions} · Scout` })).toBeNull()
  fireEvent.contextMenu(archivedChips[1], { clientX: 80, clientY: 40 })
  expect(screen.queryByRole('menuitem', { name: en.ui.removeMember })).toBeNull()
  archivedView.unmount()
})

it('exposes seat coaching across leader, archived, and deleted-role states and handles concurrent role deletion', async () => {
  installTestStorage()
  rememberNavigation('page', 'teams')
  rememberNavigation('layout', 'columns')
  const activeRun = {
    runId: 'team-coach-1',
    title: 'Alpha',
    status: 'active' as const,
    leaderSeatId: 'lead',
    rootSessionId: 'lead-session',
    workspaceCwd: '/workspace/alpha',
    createdAt: '2026-12-01T00:00:00Z',
  }
  const archivedRun = {
    ...activeRun,
    runId: 'team-coach-old',
    title: 'Past Alpha',
    status: 'archived' as const,
    rootSessionId: 'old-lead-session',
  }
  const lead = { ...seat('lead', null), runId: activeRun.runId, roleId: 'lead', displayName: 'Lead' }
  const scout = { ...seat('scout', 'lead'), runId: activeRun.runId, roleId: 'scout', displayName: 'Scout' }
  const retired = { ...seat('retired', 'lead'), runId: activeRun.runId, roleId: 'deleted-role', displayName: 'Retired' }
  const oldLead = { ...seat('lead', null), runId: archivedRun.runId, roleId: 'lead', displayName: 'Lead', currentSessionId: 'old-lead-session', status: 'archived' as const }
  const oldScout = { ...seat('scout', 'lead'), runId: archivedRun.runId, roleId: 'scout', displayName: 'Scout', currentSessionId: 'old-scout-session', status: 'archived' as const }

  let roleIds = ['lead', 'scout']
  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === 'listRoles') return roleIds.map((roleId) => ({ roleId, publishedRevision: 1, error: null }))
    if (method === 'readSnapshot') {
      const id = String(req)
      return { role: { meta: { id, name: id === 'lead' ? 'Lead' : 'Scout' }, body: 'Role body' }, memories: [] }
    }
    if (method === 'listTrainings') return []
    if (method === 'listTeams') return [
      { ...activeRun, memberCount: 3 },
      { ...archivedRun, memberCount: 2 },
    ]
    if (method === 'getTeam') {
      if (req?.runId === archivedRun.runId) return { run: archivedRun, seats: [oldLead, oldScout] }
      return { run: activeRun, seats: [lead, scout, retired] }
    }
    if (method === 'teamSchedules') return []
    if (method === 'getTeamBrief') return null
    return null
  })
  const h = harness(call)
  const view = h.mount(<App />)
  await screen.findByText('stream:scout-session')

  // 1. Leader in active team: ellipsis menu & chip context menu both show ONLY Coach in role library.
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Lead` }))
  expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([en.ui.coachInLibrary])
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Lead` }))
  const chips = document.querySelectorAll<HTMLButtonElement>('.rt-member-bar .rt-chip')
  fireEvent.contextMenu(chips[0], { clientX: 20, clientY: 20 })
  expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([en.ui.coachInLibrary])

  // 2. Normal member in active team: exact order Coach -> Reset -> separator -> Remove (danger).
  fireEvent.contextMenu(chips[1], { clientX: 40, clientY: 20 })
  const menu = screen.getByRole('menu')
  expect(within(menu).getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
    en.ui.coachInLibrary,
    en.ui.resetSession,
    en.ui.removeMember,
  ])
  expect(within(menu).getByRole('separator')).toBeTruthy()
  expect(within(menu).getByRole('menuitem', { name: en.ui.removeMember }).getAttribute('data-danger')).toBe('true')

  // 3. Retired/deleted role: Coach in role library is disabled with disabledReason.
  fireEvent.contextMenu(chips[2], { clientX: 60, clientY: 20 })
  const disabledCoach = screen.getByRole<HTMLButtonElement>('menuitem', { name: en.ui.coachInLibrary })
  expect(disabledCoach.disabled).toBe(true)
  expect(disabledCoach.getAttribute('aria-description')).toBe(en.ui.coachRoleDeleted)

  // 4. Concurrent deletion right before launching stays in original team with Notice and does not jump to library.
  fireEvent.contextMenu(chips[1], { clientX: 40, clientY: 20 })
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.coachInLibrary }))
  const modal = within(screen.getByRole('dialog', { name: en.ui.coachInLibrary }))
  roleIds = ['lead'] // Scout deleted concurrently on disk before submit.
  fireEvent.click(modal.getByRole('button', { name: en.ui.coachOpenLibraryOnly }))
  await screen.findByText(en.ui.coachRoleMissing)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: en.ui.teams }).getAttribute('aria-current')).toBe('page')
  expect(screen.queryByLabelText(en.ui.rolesList)).toBeNull()

  // 5. Archived team (leader & member) both keep ellipsis menu & chip context menu with ONLY Coach in role library.
  fireEvent.click(screen.getByText(en.ui.archive))
  fireEvent.click(screen.getByRole('button', { name: 'Past Alpha' }))
  await screen.findByText('stream:old-lead-session')
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Lead` }))
  expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([en.ui.coachInLibrary])
  const oldChips = document.querySelectorAll<HTMLButtonElement>('.rt-member-bar .rt-chip')
  fireEvent.contextMenu(oldChips[1], { clientX: 60, clientY: 20 })
  expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([en.ui.coachInLibrary])
  view.unmount()
})

it('runs full seat coaching roundtrip with modal prompts, guards, temporary splitView, revision hint, and return cleanup', async () => {
  installTestStorage()
  rememberNavigation('page', 'teams')
  rememberNavigation('layout', 'focus')
  rememberNavigation('role', 'lead')
  rememberRoleView('scout', 'settingsOnly')

  // Verify verbatim zh and en prompt templates across all 3 combinations.
  expect(buildCoachPrompt({
    language: 'zh', runId: 'r1', teamTitle: 'Alpha', seatId: 's1', seatName: '侦察', note: '先查配置', includeContext: false,
  })).toBe('先查配置')
  const zhTier1 = buildCoachPrompt({
    language: 'zh', runId: 'r1', teamTitle: 'Alpha', seatId: 's1', seatName: '侦察', note: '   ', includeContext: true,
  })
  expect(zhTier1).toContain('【团队现场复盘】来源：@[Alpha](role-team-review:r1) · 成员「侦察」（seatId: s1）')
  expect(zhTier1).toContain('使用 read_team_transcript（传 tail: true）读取该 seatId 末尾最近几轮对话')
  expect(zhTier1).toContain('先给我确认，不要直接修改档案。')
  const zhTier2 = buildCoachPrompt({
    language: 'zh', runId: 'r1', teamTitle: 'Alpha', seatId: 's1', seatName: '侦察', note: '改配置前先核对', includeContext: true,
  })
  expect(zhTier2).toContain('用户关注点：改配置前先核对')
  expect(zhTier2).toContain('同主题先修订已有经验，常驻约束写进角色正文 body')
  const enTier1 = buildCoachPrompt({
    language: 'en', runId: 'r1', teamTitle: 'Alpha', seatId: 's1', seatName: 'Scout', note: '', includeContext: true,
  })
  expect(enTier1).toContain('[Team debrief] Source: @[Alpha](role-team-review:r1) · Member “Scout” (seatId: s1)')
  expect(enTier1).toContain('Wait for my confirmation before saving.')
  const enTier2 = buildCoachPrompt({
    language: 'en', runId: 'r1', teamTitle: 'Alpha', seatId: 's1', seatName: 'Scout', note: 'Verify fields first', includeContext: true,
  })
  expect(enTier2).toContain('User note: Verify fields first')
  expect(enTier2).toContain('save it directly')
  for (const draft of [zhTier1, zhTier2, enTier1, enTier2]) {
    expect(draft).toContain('title')
    expect(draft).toContain('when')
    expect(draft).not.toMatch(/\b(load|always|on_demand)\b/)
  }

  const run = {
    runId: 'team-rt',
    title: 'Alpha',
    status: 'active' as const,
    leaderSeatId: 'lead',
    rootSessionId: 'lead-session',
    workspaceCwd: '/workspace/alpha',
    createdAt: '2026-12-01T00:00:00Z',
  }
  const lead = { ...seat('lead', null), runId: run.runId, roleId: 'lead', displayName: 'Lead' }
  const scout = { ...seat('scout', 'lead'), runId: run.runId, roleId: 'scout', displayName: 'Scout' }
  let scoutRevision = 1
  let scoutDocText = serializeMarkdown({ id: 'scout', name: 'Scout' }, 'Initial body')
  let scoutDocHash = 'a'.repeat(64)
  let teamDeleted = false
  let briefText = 'Initial brief'
  let briefHash: string | null = 'b'.repeat(64)
  let existingTrainings: { trainingId: string; roleId: string; sessionId: string; mode: string; status: string; createdAt: string; updatedAt: string }[] = []

  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === 'listRoles') return [
      { roleId: 'lead', publishedRevision: 1, error: null },
      { roleId: 'scout', publishedRevision: scoutRevision, error: null },
    ]
    if (method === 'readSnapshot') {
      const id = String(req)
      return { role: { meta: { id, name: id === 'lead' ? 'Lead' : 'Scout' }, body: 'Body' }, memories: [] }
    }
    if (method === 'listTrainings') {
      return req?.roleId ? existingTrainings.filter((t) => t.roleId === req.roleId) : existingTrainings
    }
    if (method === 'openTraining') {
      const row = existingTrainings.find((t) => t.roleId === req?.roleId) ?? {
        trainingId: 'tr-scout-1',
        roleId: String(req?.roleId),
        sessionId: 'rt-training-scout-1',
        mode: 'coach',
        status: 'active',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      }
      if (!existingTrainings.some((t) => t.trainingId === row.trainingId)) existingTrainings = [row]
      return row
    }
    if (method === 'createTraining') {
      const fresh = {
        trainingId: 'tr-scout-fresh',
        roleId: String(req?.roleId),
        sessionId: 'rt-training-scout-fresh',
        mode: String(req?.mode ?? 'debrief'),
        status: 'active',
        createdAt: '2026-12-03T00:00:00Z',
        updatedAt: '2026-12-03T00:00:00Z',
      }
      existingTrainings = [fresh]
      return fresh
    }
    if (method === 'listTeams') return teamDeleted ? [] : [{ ...run, memberCount: 2 }]
    if (method === 'getTeam') return { run, seats: [lead, scout] }
    if (method === 'teamSchedules') return []
    if (method === 'getTeamBrief') return { text: briefText, hash: briefHash, updatedAt: '2026-12-01T00:00:00Z', updatedBy: 'user' }
    if (method === 'saveTeamBrief') {
      briefText = String(req?.text ?? '')
      briefHash = 'c'.repeat(64)
      return { ok: true, brief: { text: briefText, hash: briefHash, updatedAt: '2026-12-03T00:00:00Z', updatedBy: 'user' } }
    }
    if (method === 'listMemories') return []
    if (method === 'readDocument') return { text: scoutDocText, hash: scoutDocHash }
    if (method === 'saveDocument') {
      scoutRevision = 2
      scoutDocText = String(req?.text ?? scoutDocText)
      scoutDocHash = 'd'.repeat(64)
      return { ok: true, status: { roleId: 'scout', publishedRevision: scoutRevision, error: null }, hash: scoutDocHash }
    }
    return null
  })

  const h = harness(call)
  const view = h.mount(<App />)
  await screen.findByText('stream:lead-session')

  // Focus Scout chip, open TeamDrawer and create an unsaved Brief edit.
  const chips = document.querySelectorAll<HTMLButtonElement>('.rt-member-bar .rt-chip')
  fireEvent.click(chips[1])
  await screen.findByText('stream:scout-session')
  fireEvent.click(screen.getByRole('button', { name: en.ui.teamPanel }))
  fireEvent.click(await screen.findByRole('button', { name: en.ui.edit }))
  fireEvent.change(screen.getByRole('textbox', { name: en.ui.teamBrief }), { target: { value: 'Updated brief draft' } })

  // Open CoachModal for Scout via ellipsis menu.
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Scout` }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.coachInLibrary }))
  const modal = within(screen.getByRole('dialog', { name: en.ui.coachInLibrary }))
  expect(modal.getByText(en.ui.coachFrom.replace('{team}', 'Alpha').replace('{seat}', 'Scout'))).toBeTruthy()
  // No prior trainings => freshChat checkbox is hidden.
  expect(modal.queryByLabelText(en.ui.coachFreshChat)).toBeNull()

  // Unchecking includeContext with blank note disables submit button.
  const includeBox = modal.getByLabelText<HTMLInputElement>(en.ui.coachIncludeContext)
  const submitBtn = modal.getByRole<HTMLButtonElement>('button', { name: en.ui.coachSubmit })
  expect(includeBox.checked).toBe(true)
  expect(submitBtn.disabled).toBe(false)
  fireEvent.click(includeBox)
  expect(submitBtn.disabled).toBe(true)

  // Re-check includeContext, fill note, submit => BriefGuard intercepts unsaved brief without stacking modals.
  fireEvent.click(includeBox)
  fireEvent.change(modal.getByLabelText(en.ui.coachPromptLabel), { target: { value: 'Check config schema first' } })
  fireEvent.click(submitBtn)
  const briefDialog = within(await screen.findByRole('dialog', { name: en.ui.briefUnsaved }))
  expect(screen.queryByRole('dialog', { name: en.ui.coachInLibrary })).toBeNull()
  fireEvent.click(briefDialog.getByRole('button', { name: en.ui.briefSaveAndLeave }))

  // Lands directly on Scout (never opened Lead's training), temporary splitView without overwriting settingsOnly preference.
  const backButton = await screen.findByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })
  expect(backButton).toBeTruthy()
  expect(call).toHaveBeenCalledWith('saveTeamBrief', expect.objectContaining({ text: 'Updated brief draft' }))
  expect(call).not.toHaveBeenCalledWith('openTraining', { roleId: 'lead' })
  expect(vi.mocked(h.ui.sendTrainingMessage)).toHaveBeenCalledWith(
    'rt-training-scout-1',
    expect.stringContaining('@[Alpha](role-team-review:team-rt)'),
  )
  expect(vi.mocked(h.ui.sendTrainingMessage).mock.calls[0][1]).toContain('User note: Check config schema first')
  expect(document.querySelector('.rt-split')?.getAttribute('data-view')).toBe('splitView')
  expect(localStorage.getItem('dsh.roleTeam.navigation.roleView.scout')).toBe('settingsOnly')
  expect(screen.queryByText(/Updated to v/)).toBeNull()

  // Edit Scout profile: test leaveProfile unsaved guard, save to publish v2, and see the v2 hint on return bar.
  await screen.findByText('Initial body')
  fireEvent.click(screen.getByRole('button', { name: en.ui.edit }))
  const bodyBox = screen.getByRole('textbox', { name: en.ui.body })
  fireEvent.change(bodyBox, { target: { value: 'Always verify config schema first.' } })
  fireEvent.click(backButton)
  // ProfileGuard intercepts departure!
  const unsavedProfile = within(await screen.findByRole('dialog'))
  fireEvent.click(unsavedProfile.getByRole('button', { name: en.ui.keepEditing }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.ui.save }))
  await screen.findByText(en.ui.coachUpdatedHint.replace('{n}', '2'))

  // Return to team: restores exact team, Scout focus, Focus layout, and open TeamDrawer!
  fireEvent.click(screen.getByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') }))
  await screen.findByText('stream:scout-session')
  expect(document.querySelectorAll('.rt-member-bar .rt-chip')[1].getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: en.ui.focus }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: en.ui.teamPanel }).getAttribute('aria-expanded')).toBe('true')

  // Second trip: existing training history now reveals freshChat checkbox; test freshChat + unchecking includeContext (no @team token).
  vi.mocked(h.ui.sendTrainingMessage).mockClear()
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Scout` }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.coachInLibrary }))
  const modal2 = within(screen.getByRole('dialog', { name: en.ui.coachInLibrary }))
  const freshBox = await modal2.findByLabelText<HTMLInputElement>(en.ui.coachFreshChat)
  expect(freshBox.checked).toBe(false)
  fireEvent.click(freshBox)
  fireEvent.click(modal2.getByLabelText(en.ui.coachIncludeContext))
  fireEvent.change(modal2.getByLabelText(en.ui.coachPromptLabel), { target: { value: 'Remember to run typecheck' } })
  fireEvent.click(modal2.getByRole('button', { name: en.ui.coachSubmit }))
  await screen.findByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })
  expect(call).toHaveBeenCalledWith('createTraining', { roleId: 'scout', mode: 'debrief', sourceRunId: 'team-rt' })
  expect(vi.mocked(h.ui.sendTrainingMessage)).toHaveBeenCalledWith('rt-training-scout-fresh', 'Remember to run typecheck')
  expect(vi.mocked(h.ui.sendTrainingMessage).mock.calls[0][1]).not.toContain('role-team-review:')

  // Switching to another role clears the return bar.
  fireEvent.click(within(screen.getByLabelText(en.ui.rolesList)).getByRole('button', { name: 'Lead' }))
  expect(screen.queryByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })).toBeNull()

  // Go back via top nav, test "Open role library only" (no sendTrainingMessage/createTraining), then return after team deletion.
  fireEvent.click(screen.getByRole('button', { name: en.ui.teams }))
  await screen.findByText('stream:lead-session')
  vi.mocked(h.ui.sendTrainingMessage).mockClear()
  const createCallsBefore = call.mock.calls.filter(([m]) => m === 'createTraining').length
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Lead` }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.coachInLibrary }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.coachOpenLibraryOnly }))
  const leadBack = await screen.findByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })
  expect(vi.mocked(h.ui.sendTrainingMessage)).not.toHaveBeenCalled()
  expect(call.mock.calls.filter(([m]) => m === 'createTraining')).toHaveLength(createCallsBefore)

  // Dismiss button clears return bar explicitly; switching back via top nav and launching again restores it.
  fireEvent.click(screen.getByRole('button', { name: en.ui.coachDismissReturn }))
  expect(screen.queryByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.ui.teams }))
  await screen.findByText('stream:lead-session')
  fireEvent.click(screen.getByRole('button', { name: `${en.ui.moreActions} · Lead` }))
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.coachInLibrary }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.ui.coachOpenLibraryOnly }))
  const leadBack2 = await screen.findByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Alpha') })

  // Return when team was deleted shows Notice fallback.
  teamDeleted = true
  fireEvent.click(leadBack2)
  await screen.findByText(en.ui.coachTeamDeleted.replace('{title}', 'Alpha'))
  view.unmount()
})

it.each([
  { status: 'active', draftAvailable: true },
  { status: 'archived', draftAvailable: true },
  { status: 'archived', draftAvailable: false },
] as const)('opens the promoted role and returns to its $status team seat (draft available: $draftAvailable)', async ({ status, draftAvailable }) => {
  installTestStorage()
  rememberNavigation('page', 'teams')
  rememberNavigation('team', 'temp-team')
  const lead = { ...seat('lead', null), runId: 'temp-team' }
  let temp: Seat = { ...seat('analyst', 'lead'), roleId: null, displayName: 'Analyst', runId: 'temp-team',
    status, adoptedRoleRev: 0, adoptedMemoryRev: 0 }
  const teamRun = { runId: 'temp-team', title: 'Field', leaderSeatId: lead.seatId, rootSessionId: lead.currentSessionId, status }
  let training: { sessionId: string; roleId: string; trainingId: string } | undefined
  let conflict = status === 'active'
  const call = vi.fn(async (method: string, req?: any) => {
    if (method === 'listTeams') return [teamRun]
    if (method === 'getTeam') return { run: teamRun, seats: [lead, temp] }
    if (method === 'listTrainings') return training ? [training] : []
    if (method === 'listRoles') return [lead.roleId, ...(temp.roleId ? [temp.roleId] : [])].map(roleId => ({ roleId, publishedRevision: 1 }))
    if (method === 'readSnapshot') return { role: { meta: { id: req, name: req === 'lead' ? 'Lead' : temp.displayName }, body: '' }, memories: [] }
    if (method === 'renameSeat') return temp = { ...temp, displayName: req.displayName }
    if (method === 'promoteSeat') {
      if (conflict) { conflict = false; throw Error('已存在同名角色，请重新输入') }
      return temp = { ...temp, roleId: 'saved', displayName: req.name ?? temp.displayName, adoptedRoleRev: 1, adoptedMemoryRev: 1 }
    }
    if (method === 'createTraining') return training = { sessionId: 'new-debrief', roleId: req.roleId, trainingId: 'training01' }
    if (method === 'openTraining') return training
    if (method === 'listMemories' || method === 'teamSchedules') return []
    return null
  })
  const h = harness(call)
  if (!draftAvailable) {
    h.ui.t = key => key === 'coachSubmit' ? zh.ui.coachSubmit : en.ui[key]
    vi.mocked(h.ui.prefillTrainingDraft).mockImplementation(() => { throw new Error('draftUnavailable') })
  }
  h.mount(<App />)
  await screen.findByText(en.ui.temporarySeat)
  const chip = () => document.querySelector<HTMLButtonElement>('.rt-chip[data-seat="analyst"]')!
  expect(document.querySelector('.rt-chip[data-seat="lead"]')?.textContent).not.toContain(en.ui.temporarySeat)
  fireEvent.contextMenu(chip())
  expect(screen.queryByRole('menuitem', { name: en.ui.coachInLibrary })).toBeNull()
  if (status === 'active') {
    fireEvent.click(screen.getByRole('menuitem', { name: en.ui.renameSeat }))
    const rename = within(screen.getByRole('dialog'))
    fireEvent.change(rename.getByRole('textbox'), { target: { value: 'Researcher' } })
    fireEvent.click(rename.getByRole('button', { name: en.ui.renameSeat }))
    await waitFor(() => expect(chip().textContent).toContain('Researcher'))
    fireEvent.click(chip())
    fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Researcher' }))
  } else expect(screen.queryByRole('menuitem', { name: en.ui.renameSeat })).toBeNull()
  fireEvent.click(screen.getByRole('menuitem', { name: en.ui.promoteSeat }))
  const modal = within(screen.getByRole('dialog'))
  expect(modal.queryByRole('textbox')).toBeNull()
  fireEvent.click(modal.getByRole('button', { name: en.ui.promoteSeat }))
  if (status === 'active') {
    expect(await modal.findByText(en.ui.seatNameConflict)).toBeTruthy()
    fireEvent.change(modal.getByRole('textbox'), { target: { value: 'Field researcher' } })
    fireEvent.click(modal.getByRole('button', { name: en.ui.promoteSeat }))
  }
  const back = await screen.findByRole('button', { name: en.ui.coachReturnTeam.replace('{title}', 'Field') })
  expect(call).toHaveBeenCalledWith('createTraining', { roleId: 'saved', mode: 'debrief', sourceRunId: teamRun.runId })
  expect(h.ui.prefillTrainingDraft).toHaveBeenCalledOnce()
  const draft = vi.mocked(h.ui.prefillTrainingDraft).mock.calls[0][1]
  expect(draft).toEqual(buildPromoteDebriefPrompt(draftAvailable ? 'en' : 'zh', 'Field', teamRun.runId, temp.seatId))
  if (draftAvailable) expect(screen.queryByText(en.ui.draftUnavailable)).toBeNull()
  else expect(screen.getByText(en.ui.draftUnavailable).getAttribute('role')).toBe('status')
  await screen.findByText('stream:new-debrief')
  expect(h.ui.sendTrainingMessage).not.toHaveBeenCalled()
  fireEvent.click(back)
  await waitFor(() => expect(chip().getAttribute('aria-pressed')).toBe('true'))
  expect(chip().textContent).not.toContain(en.ui.temporarySeat)
  expect(screen.queryByText(en.ui.draftUnavailable)).toBeNull()
})

it.each(['en', 'zh'] as const)('prefills a localized team chip and a complete role debrief in %s', async language => {
  const title = 'Ops [QA] 🧭', runId = 'team-001', seatId = 'seat-001'
  const draft = buildPromoteDebriefPrompt(language, title, runId, seatId)
  const t: Ui['t'] = key => (language === 'zh' ? zh : en).ui[key]
  const { ui } = harness(vi.fn())
  const binding = ui.retain(sessionTarget('rt-training-review')).binding
  const text = draft.prefix + draft.suffix
  const requestDraftInitialization = vi.fn(() => 'applied')
  const insertReference = vi.fn((_ref: ReferenceInsert, _span: TokenSpan) => true)
  const editor = { state: { getSnapshot: () => ({ draftRev: requestDraftInitialization.mock.calls.length }) }, insertReference }
  const input = { requestDraftInitialization, for: vi.fn(() => editor) }
  const ctx = { get: (name: string) => name === 'conversation' ? { input } : {} } as unknown as Context

  prefillReviewDraft(ctx, binding, draft, t)
  expect(requestDraftInitialization.mock.calls).toEqual([[binding, { prompt: text, whenDraftExists: 'replace' }]])
  expect(text).not.toContain('role-team-review:')
  expect(input.for).toHaveBeenCalledWith(binding.ctx)
  const ref = reviewMention(title, runId)
  const label = (language === 'zh' ? '团队' : 'Team') + ' · ' + title
  const span = { start: draft.prefix.length, end: draft.prefix.length, draftRev: 1 }
  expect(insertReference.mock.calls).toEqual([[{ source: 'role-team-review', label, ref, clipboardText: ref }, span]])
  // The native editor keeps one existing trailing space when placing a chip.
  expect(draft.suffix).toMatch(/^ [^ ]/)
  const codec = reviewTeamSource(ui.call, t).codec!
  const sentRef = await codec.serialize(insertReference.mock.calls[0][0].ref, new AbortController().signal)
  expect(nextReviewMention(draft.prefix + sentRef + draft.suffix, 0)).toMatchObject({ label: title, runId, start: span.start })
  expect(text.split('\n')).toEqual([expect.stringMatching(/\S/), '', expect.stringMatching(/\S/)])
  const requirements = language === 'zh'
    ? ['全队背景', '仅授权读取引用时该席位对应代次', '另行引用相应席位或整队', '只沉淀本角色', '不归入他人职责或经验', '具体案例、一次性项目名或临时路径',
      '一次 update_role', '判断标准与协作方式', '没有就跳过', '为何无需更新']
    : ['team context', 'only to its session at the referenced generation', 'reference those seats or the whole team', 'only this role’s', 'others’ duties and lessons',
      'specific cases, one-off project names and temporary paths', 'one update_role call', 'decision criteria',
      'Skip it if none', 'why none was needed']
  for (const term of [seatId, 'inspect_team_overview', 'read_team_transcript', 'generation', 'update_role', 'summary',
    'body', 'remember_experience', 'title', 'when', ...requirements]) expect(text).toContain(term)
  expect(text).not.toMatch(/\b(load|on_demand|always)\b|直接完成三项更新|complete all three updates|待我确认后再保存|wait for my confirmation/i)
})

it.each(['missing', 'rejected', 'throws', 'no codec'])('falls back to a sendable team mention when reference insertion is %s', why => {
  const draft = buildPromoteDebriefPrompt('zh', 'Ops [QA]', 'run-01', 'seat-02')
  const { ui } = harness(vi.fn())
  const binding = ui.retain(sessionTarget('rt-training-review')).binding
  const insertReference = why === 'missing' ? undefined : vi.fn(() => {
    if (why === 'throws') throw Error('composer unavailable')
    return false
  })
  const input = { requestDraftInitialization: vi.fn(() => 'applied'),
    for: () => ({ state: { getSnapshot: () => ({ draftRev: 1 }) }, insertReference }) }
  const ctx = { get: (name: string) => name === 'conversation' ? { input } : why === 'no codec' ? undefined : {} } as unknown as Context
  prefillReviewDraft(ctx, binding, draft, key => zh.ui[key])
  const prompt = draft.prefix + reviewMention('Ops [QA]', 'run-01') + draft.suffix
  expect(input.requestDraftInitialization).toHaveBeenLastCalledWith(binding, { prompt, whenDraftExists: 'replace' })
  expect(nextReviewMention(prompt, 0)).toMatchObject({ label: 'Ops [QA]', runId: 'run-01' })
  if (why === 'no codec') expect(insertReference).not.toHaveBeenCalled()
})

it('navigates phone lists, seat and task sheets, and role details without changing desktop layout preferences', async () => {
  let width = 390
  const changes = new EventTarget()
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 768px)' && width <= 768,
    addEventListener: changes.addEventListener.bind(changes),
    removeEventListener: changes.removeEventListener.bind(changes),
  }))
  rememberNavigation('page', 'teams')
  rememberNavigation('team', 'mobile')
  rememberNavigation('layout', 'columns')
  rememberNavigation('mobileScreen', 'list')
  const run = { runId: 'mobile', title: 'Orchard', status: 'active', workspaceCwd: '/projects/orchard',
    leaderSeatId: 'lead', rootSessionId: 'lead-session', memberCount: 2 }
  const call = vi.fn(async (method: string) => {
    switch (method) {
      case 'listTeams': return [run]
      case 'getTeam': return { run, seats: [seat('lead', null), seat('editor', 'lead')] }
      case 'listRoles': return [{ roleId: 'editor', publishedRevision: 1 }]
      case 'readSnapshot': return { role: { meta: { name: 'Editor' }, body: 'Reviews' }, memories: [] }
      case 'listMemories': case 'listTrainings': case 'teamSchedules': return []
      case 'openTraining': return { roleId: 'editor', trainingId: 'training', sessionId: 'mobile-role' }
      case 'checkUpdate': return { enabled: false }
      default: return null
    }
  })
  const h = harness(call)
  h.approvals.add('editor-session')
  h.mount(<App />)
  const card = await screen.findByRole('button', { name: /Orchard.*Members/ })
  expect(screen.getByRole('main').dataset.mobile).toBe('true')
  expect(screen.getByRole('main').dataset.dshAdapt).toBe('off')
  expect(call.mock.calls.some(([method]) => method === 'getTeam')).toBe(false)
  fireEvent.click(card)
  await screen.findByText('stream:lead-session')
  expect(screen.getByRole('button', { name: en.ui.teamsList }).textContent).toBe('←')
  expect(document.querySelector('.rt-header-actions')).toBeNull()
  expect(document.querySelector('.rt-top')).toBeNull()
  expect(document.querySelectorAll('.rt-column')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: /Switch seat/ }))
  fireEvent.click(within(screen.getByRole('dialog', { name: en.ui.members })).getByRole('button', { name: /editor/ }))
  await screen.findByText('approve:editor-session')
  fireEvent.click(screen.getByRole('button', { name: en.ui.teamPanel }))
  const panel = within(screen.getByRole('dialog', { name: en.ui.teamPanel }))
  fireEvent.click(panel.getByRole('tab', { name: en.ui.tasksTab }))
  fireEvent.click(panel.getByRole('tab', { name: en.ui.briefTab }))
  fireEvent.click(await panel.findByRole('button', { name: en.ui.createBrief }))
  fireEvent.change(panel.getByRole('textbox'), { target: { value: 'Keep this draft' } })
  fireEvent.click(panel.getByRole('button', { name: en.ui.close }))
  fireEvent.click(within(screen.getByRole('dialog', { name: en.ui.briefUnsaved })).getByRole('button', { name: en.ui.briefDiscard }))
  fireEvent.click(screen.getByRole('button', { name: en.ui.teamsList }))
  await screen.findByRole('button', { name: /Orchard.*Members/ })
  fireEvent.click(screen.getByRole('button', { name: en.ui.library }))
  expect(call.mock.calls.some(([method]) => method === 'openTraining')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }))
  await screen.findByText('stream:mobile-role')
  fireEvent.click(screen.getByRole('button', { name: en.ui.card }))
  expect(document.querySelector('.rt-split')?.getAttribute('data-view')).toBe('settingsOnly')
  fireEvent.click(screen.getByRole('button', { name: en.ui.rolesList }))
  await screen.findByRole('button', { name: 'Editor' })
  act(() => openWorkspaceTeam('mobile'))
  await screen.findByText('stream:lead-session')
  act(() => { width = 768; changes.dispatchEvent(new Event('change')) })
  expect(document.querySelectorAll('.rt-column')).toHaveLength(1)
  act(() => { width = 769; changes.dispatchEvent(new Event('change')) })
  await screen.findByText('stream:editor-session')
  expect(document.querySelectorAll('.rt-column')).toHaveLength(2)
  expect(document.querySelector('.rt-team-list')).toBeTruthy()
  expect(screen.getByRole('main').hasAttribute('data-mobile')).toBe(false)
  expect(document.querySelector('.rt-header-actions')).toBeTruthy()
})

it('coexists @file with @member on child seats, supports directory drill, and skips leader/training sessions', async () => {
  const { memberSource } = await import('../src/client/workbench/TeamMentions.js')
  const { teamFileMentionSource, teamFileRule, teamFileSource } = await import('../src/client/workbench/TeamFileMentions.js')
  const call = vi.fn(async (method: string) => {
    if (method === 'teamMentionRoster') {
      return { runId: 'team-1', members: [{ seatId: 'lead', address: 'lead', name: 'Lead', leader: true, duty: 'Plan' }] }
    }
    if (method === 'teamFileReferences') {
      return [
        { path: 'docs/my spec.md', kind: 'file' },
        { path: 'src/client', kind: 'directory' },
      ]
    }
    return []
  })
  const t = (key: keyof typeof en.ui) => en.ui[key]
  const members = memberSource(call as Ui['call'], t)
  const files = teamFileMentionSource(call as Ui['call'], t)
  expect(members.order).toBeLessThan(files.order ?? 0)

  const req = { signal: new AbortController().signal, query: '', position: 'inline' as const, drilled: false }
  const child = { sessionId: 'rt-child-1' as import('@deepseek-ai/dsh-session').SessionId }
  const leader = { sessionId: 'rt-root-1' as import('@deepseek-ai/dsh-session').SessionId }
  const training = { sessionId: 'rt-training-1' as import('@deepseek-ai/dsh-session').SessionId }

  // Leader, training, and ordinary sessions return empty without calling teamFileReferences.
  expect(await files.candidates(leader, req)).toEqual([])
  expect(await files.candidates(training, req)).toEqual([])
  expect(call).not.toHaveBeenCalledWith('teamFileReferences', expect.anything())

  // Child seat returns both @member and @file candidates.
  const memberRows = await members.candidates(child, req)
  const fileRows = await files.candidates(child, req)
  expect(memberRows).toHaveLength(2)
  expect(fileRows).toHaveLength(2)
  expect(fileRows[0]).toMatchObject({ label: 'my spec.md', description: 'docs', icon: 'file', drill: false, section: en.ui.fileMentionGroup })
  expect(fileRows[1]).toMatchObject({ label: 'client/', description: 'src', icon: 'folder', drill: true })

  // Picking a file with spaces formats a quoted @file mention chip; codec serializes cleanly.
  const pickFile = await files.onPick({
    candidate: fileRows[0], session: child, position: 'inline', via: 'enter', action: 'pick', span: { start: 0, end: 1, draftRev: 1 },
  })
  expect(pickFile).toEqual({
    insert: {
      source: teamFileSource,
      ref: '@"docs/my spec.md"',
      label: 'my spec.md',
      appearance: 'file',
      clipboardText: '@"docs/my spec.md"',
    },
  })
  const serialized = await files.codec!.serialize('@"docs/my spec.md"', req.signal)
  expect(serialized).toBe('@"docs/my spec.md"')

  // Drilling into a directory returns continue: true, renders breadcrumbs, and memberSource yields when drilled.
  const drill = await files.onPick({
    candidate: fileRows[1], session: child, position: 'inline', via: 'menu', action: 'drill', span: { start: 0, end: 1, draftRev: 1 },
  })
  expect(drill).toEqual({ text: '@src/client/', continue: true })
  expect(await members.candidates(child, { ...req, query: 'src/client/', drilled: true })).toEqual([])
  const crumbs = files.header?.(child, { query: 'src/client/', drilled: true })
  expect(crumbs?.map((c) => c.label)).toEqual([en.ui.fileMentionGroup, 'src', 'client'])
  expect(await files.onPick({
    candidate: { name: en.ui.fileMentionGroup, value: '' }, session: child, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 12, draftRev: 2 },
  })).toEqual({ text: '@', continue: true })

  // UserTextRule matches file & directory mentions without catching emails or team mentions.
  expect(teamFileRule.match('check @"docs/my spec.md" and @src/client/', 0, { read: () => undefined }))
    .toMatchObject({ data: { path: 'docs/my spec.md', label: 'my spec.md', kind: 'file' } })
  expect(teamFileRule.match('email test@example.com or @[Lead](role-team:a/b)', 0, { read: () => undefined })).toBeUndefined()
})

it('handles member pane file drops across pure images, Desktop workspace refs, and Web text/binary guards', async () => {
  const { CHILD_DROP_MAX_TEXT_BYTES } = await import('../src/client/workbench/child-file-drop.js')
  const h = harness(vi.fn())
  const innerDrops: DragEvent[] = []
  const insertReference = vi.fn((_ref: unknown, _span: unknown) => true)
  const requestDraftInitialization = vi.fn((_binding: unknown, _opts: { prompt: string; whenDraftExists: string }) => 'applied' as const)
  const notify = vi.fn((_level: string, _text: string) => {})
  const focus = vi.fn()
  let draftRev = 1
  const editor = {
    state: { getSnapshot: () => ({ draft: '', draftRev, phase: 'plain' as const, occurrences: [], attachmentIds: [], queue: [] }) },
    caretSpan: () => ({ start: 0, end: 0 }),
    insertReference: vi.fn((ref, span) => {
      insertReference(ref, span)
      draftRev++
      return true
    }),
    setDraft: vi.fn(),
    notify,
    focus,
  }
  const input = { for: () => editor, requestDraftInitialization }
  const origRetain = h.ui.retain
  h.ui.retain = (target) => {
    const ref = origRetain(target)
    ;(ref.binding as unknown as { ctx: unknown }).ctx = { get: (name: string) => (name === 'conversation' ? { input } : undefined) }
    return ref
  }
  h.ui.chat = () => (
    <div data-testid="inner-chat" onDrop={(e) => { innerDrops.push(e.nativeEvent) }}>
      inner-chat
    </div>
  )

  function dropEvent(files: File[], dirSet = new Set<File>()) {
    const items = files.map((file) => ({
      kind: 'file',
      type: file.type,
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isDirectory: dirSet.has(file) }),
    }))
    return { dataTransfer: { files, items, types: ['Files'] } }
  }

  // Mount active child member pane.
  const childView = h.mount(
    <SessionPane
      target={sessionTarget('rt-child-dev', 'rt-root-alpha')}
      workspaceCwd="/workspace/alpha"
      leaderSessionId="rt-root-alpha"
    />,
  )
  const inner = await screen.findByTestId('inner-chat')

  // 1. Pure image drop passes straight through to host InputBar untouched.
  const png = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
  fireEvent.drop(inner, dropEvent([png]))
  expect(innerDrops).toHaveLength(1)
  expect(insertReference).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()

  // 2. Desktop mode: in-workspace .md & directory insert @file chips; out-of-workspace file is blocked cleanly.
  const md = new File(['# Spec\n'], 'spec.md', { type: 'text/markdown' })
  const dir = new File([], 'src', { type: '' })
  const outside = new File(['secret'], 'secret.md', { type: 'text/markdown' })
  const pathMap = new Map<File, string>([
    [md, '/workspace/alpha/docs/spec.md'],
    [dir, '/workspace/alpha/src'],
    [outside, '/Users/other/secret.md'],
    [png, '/Users/other/shot.png'],
  ])
  vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor: (file: File) => pathMap.get(file) ?? '' })

  fireEvent.drop(inner, dropEvent([md, dir], new Set([dir])))
  await waitFor(() => expect(insertReference).toHaveBeenCalledTimes(2))
  expect(innerDrops).toHaveLength(1) // Intercepted before reaching host InputBar!
  expect(insertReference.mock.calls[0][0]).toMatchObject({ source: 'role-team-file', ref: '@docs/spec.md', appearance: 'file' })
  expect(insertReference.mock.calls[1][0]).toMatchObject({ source: 'role-team-file', ref: '@src/', appearance: 'folder' })
  expect(focus).toHaveBeenCalled()

  // Out-of-workspace file + mixed out-of-workspace image are safely skipped with clear notice.
  insertReference.mockClear()
  notify.mockClear()
  fireEvent.drop(inner, dropEvent([outside, png]))
  await waitFor(() => expect(notify).toHaveBeenCalledOnce())
  expect(insertReference).not.toHaveBeenCalled()
  expect(notify.mock.calls[0][1]).toContain('secret.md')
  expect(notify.mock.calls[0][1]).toContain('shot.png')

  // 3. Web mode (no __DSH_HOST_PATHS__): .md with nested backticks appends safely fenced block.
  vi.unstubAllGlobals()
  requestDraftInitialization.mockClear()
  notify.mockClear()
  const webMd = new File(['# Notes\n```ts\nconst x = 1\n```'], 'notes.md', { type: 'text/markdown' })
  fireEvent.drop(inner, dropEvent([webMd]))
  await waitFor(() => expect(requestDraftInitialization).toHaveBeenCalledOnce())
  const appended = (requestDraftInitialization.mock.calls[0] as unknown as [unknown, { prompt: string; whenDraftExists: string }])[1]
  expect(appended.whenDraftExists).toBe('append')
  expect(appended.prompt).toContain('[File: notes.md]\n````md\n# Notes')
  expect(notify).not.toHaveBeenCalled()

  // Web mode binary (NUL byte / pdf) and oversized (>64KB) files are rejected with helpful copy, not image-only error.
  requestDraftInitialization.mockClear()
  const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00])], 'report.pdf', { type: 'application/pdf' })
  const huge = new File(['a'.repeat(CHILD_DROP_MAX_TEXT_BYTES + 1)], 'huge.md', { type: 'text/markdown' })
  fireEvent.drop(inner, dropEvent([pdf, huge]))
  await waitFor(() => expect(notify).toHaveBeenCalledOnce())
  expect(requestDraftInitialization).not.toHaveBeenCalled()
  expect(notify.mock.calls[0][1]).toContain('report.pdf, huge.md')
  expect(notify.mock.calls[0][1]).toContain('64KB')
  childView.unmount()

  // 4. Leader (rt-root-*) pane never intercepts non-image drops.
  const leaderView = h.mount(
    <SessionPane target={sessionTarget('rt-root-alpha')} workspaceCwd="/workspace/alpha" />,
  )
  const leaderInner = await screen.findByTestId('inner-chat')
  fireEvent.drop(leaderInner, dropEvent([webMd]))
  expect(innerDrops).toHaveLength(2)
  leaderView.unmount()
})

it('shows copy lineup in active and archived team menus in order without switching the selected team', async () => {
  const runs = [
    { runId: 'active-a', title: 'Alpha', status: 'active', rootSessionId: 's-a', leaderSeatId: 'l-a', workspaceCwd: '/a', createdAt: '2026-01-01T00:00:00Z' },
    { runId: 'active-b', title: 'Beta', status: 'active', rootSessionId: 's-b', leaderSeatId: 'l-b', workspaceCwd: '/b', createdAt: '2026-01-02T00:00:00Z' },
    { runId: 'archived-c', title: 'Gamma', status: 'archived', rootSessionId: 's-c', leaderSeatId: 'l-c', workspaceCwd: '/c', createdAt: '2026-01-03T00:00:00Z' },
  ]
  const teams: Record<string, { run: (typeof runs)[number]; seats: Seat[] }> = {
    'active-a': { run: runs[0], seats: [{ ...seat('l-a', null), runId: 'active-a', roleId: 'chief', displayName: 'Chief', currentSessionId: 's-a' }] },
    'active-b': { run: runs[1], seats: [{ ...seat('l-b', null), runId: 'active-b', roleId: 'chief', displayName: 'Chief', currentSessionId: 's-b' }] },
    'archived-c': {
      run: runs[2],
      seats: [
        { ...seat('l-c', null), runId: 'archived-c', roleId: 'chief', displayName: 'Chief', currentSessionId: 's-c', status: 'archived' },
        { ...seat('m-c', 'l-c'), runId: 'archived-c', roleId: 'dev', displayName: 'Dev', currentSessionId: 's-mc', status: 'archived' },
        { ...seat('rem-c', 'l-c'), runId: 'archived-c', roleId: 'qa', displayName: 'Removed QA', currentSessionId: 's-rc', status: 'archived', removedAt: '2026-01-04T00:00:00Z' },
      ],
    },
  }
  const call = vi.fn(async (method: string, input: { runId?: string }) => {
    if (method === 'listTeams') return runs
    if (method === 'getTeam') return teams[input.runId!]
    if (method === 'getTeamBrief') return null
    if (method === 'teamSchedules') return []
    return []
  })
  const roles = [
    { id: 'chief', name: 'Chief', revision: 1 },
    { id: 'dev', name: 'Dev', revision: 1 },
    { id: 'qa', name: 'QA', revision: 1 },
  ]
  harness(call).mount(<Workbench roles={roles} />)
  await screen.findByText('stream:s-a')
  expect(screen.getByRole('button', { name: 'Alpha' }).getAttribute('aria-current')).toBe('page')

  // Active row menu order: Rename -> Assign models -> Copy lineup -> Archive team
  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Beta' }))
  const activeItems = within(screen.getByRole('menu')).getAllByRole('menuitem')
  expect(activeItems.map((el) => el.textContent)).toEqual([
    en.ui.renameTeam,
    en.ui.assignModels,
    en.ui.copyTeamLineup,
    en.ui.archiveTeam,
  ])
  fireEvent.click(activeItems[2])
  await waitFor(() =>
    expect((within(screen.getByRole('dialog', { name: en.ui.copyTeamTitle })).getByLabelText(en.ui.name) as HTMLInputElement).value).toBe('Beta copy'),
  )
  const betaDialog = screen.getByRole('dialog', { name: en.ui.copyTeamTitle })
  // Opening copy modal for unselected Beta must NOT switch away from Alpha.
  expect(screen.getByRole('button', { name: 'Alpha' }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByText('stream:s-a')).toBeTruthy()
  fireEvent.click(within(betaDialog).getByText(en.ui.close))
  expect(screen.queryByRole('dialog', { name: en.ui.copyTeamTitle })).toBeNull()
  expect(screen.getByRole('button', { name: 'Alpha' }).getAttribute('aria-current')).toBe('page')

  // Archived row right-click menu order: Rename -> Copy lineup -> Delete permanently (danger)
  const gammaBtn = screen.getByRole('button', { name: 'Gamma' })
  fireEvent.contextMenu(gammaBtn.closest('.rt-list-row')!)
  const archivedItems = within(screen.getByRole('menu')).getAllByRole('menuitem')
  expect(archivedItems.map((el) => el.textContent)).toEqual([
    en.ui.renameTeam,
    en.ui.copyTeamLineup,
    en.ui.unarchiveTeam,
    en.ui.deleteTeam,
  ])
  expect(archivedItems[1].getAttribute('data-danger')).toBeNull()
  expect(archivedItems[2].getAttribute('data-danger')).toBeNull()
  expect(archivedItems[3].getAttribute('data-danger')).toBe('true')
  fireEvent.click(archivedItems[1])
  // Archived team retains pre-archive formal member Dev while filtering out soft-removed Removed QA.
  await waitFor(() =>
    expect(within(screen.getByRole('dialog', { name: en.ui.copyTeamTitle })).getByLabelText('Dev · ' + en.ui.parent)).toBeTruthy(),
  )
  const gammaDialog = screen.getByRole('dialog', { name: en.ui.copyTeamTitle })
  expect(within(gammaDialog).queryByLabelText('QA · ' + en.ui.parent)).toBeNull()
  expect(screen.getByRole('button', { name: 'Alpha' }).getAttribute('aria-current')).toBe('page')
})

it('shows copy loading state, handles load failure with retry, and ignores stale responses after close', async () => {
  const runs = [
    { runId: 'r1', title: 'Primary', status: 'active', rootSessionId: 's1', leaderSeatId: 'l1', workspaceCwd: '/p', createdAt: '2026-01-01T00:00:00Z' },
    { runId: 'r2', title: 'Source', status: 'active', rootSessionId: 's2', leaderSeatId: 'l2', workspaceCwd: '/src', createdAt: '2026-01-02T00:00:00Z' },
  ]
  let copyCalls = 0
  let deferred1 = Promise.withResolvers<unknown>()
  let deferred2 = Promise.withResolvers<unknown>()
  let deferred3 = Promise.withResolvers<unknown>()
  const sourceTeam = {
    run: runs[1],
    seats: [{ ...seat('l2', null), runId: 'r2', roleId: 'chief', displayName: 'Chief', currentSessionId: 's2' }],
  }
  const call = vi.fn(async (method: string, input: { runId?: string }) => {
    if (method === 'listTeams') return runs
    if (method === 'getTeam' && input.runId === 'r1') {
      return { run: runs[0], seats: [{ ...seat('l1', null), runId: 'r1', roleId: 'chief', displayName: 'Chief', currentSessionId: 's1' }] }
    }
    if (method === 'getTeam' && input.runId === 'r2') {
      copyCalls += 1
      if (copyCalls === 1) return deferred1.promise
      if (copyCalls === 2) return deferred2.promise
      return deferred3.promise
    }
    if (method === 'getTeamBrief') return null
    if (method === 'teamSchedules') return []
    return []
  })
  harness(call).mount(<Workbench roles={[{ id: 'chief', name: 'Chief', revision: 1 }]} />)
  await screen.findByText('stream:s1')

  // 1) Open copy modal -> immediate loading state -> close before resolve -> late response ignored.
  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Source' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.copyTeamLineup }))
  const loadingDialog = screen.getByRole('dialog', { name: en.ui.copyTeamTitle })
  expect(within(loadingDialog).getByText(en.ui.loading)).toBeTruthy()
  fireEvent.click(within(loadingDialog).getByText(en.ui.close))
  expect(screen.queryByRole('dialog', { name: en.ui.copyTeamTitle })).toBeNull()
  await act(async () => {
    deferred1.resolve(sourceTeam)
    await Promise.resolve()
  })
  expect(screen.queryByRole('dialog', { name: en.ui.copyTeamTitle })).toBeNull()

  // 2) Reopen -> fail -> error notice + Retry -> succeed and open prefilled form.
  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Source' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.copyTeamLineup }))
  await act(async () => {
    deferred2.reject(new Error('boom'))
    await Promise.resolve()
  })
  const errDialog = await screen.findByRole('dialog', { name: en.ui.copyTeamTitle })
  expect(within(errDialog).getByRole('alert').textContent).toBe(en.ui.copyTeamLoadFailed)
  fireEvent.click(within(errDialog).getByRole('button', { name: en.ui.retry }))
  await act(async () => {
    deferred3.resolve(sourceTeam)
    await Promise.resolve()
  })
  await waitFor(() =>
    expect((within(screen.getByRole('dialog', { name: en.ui.copyTeamTitle })).getByLabelText(en.ui.name) as HTMLInputElement).value).toBe('Source copy'),
  )
})

it('prefills copy title with truncation and autofocus selection, filters invalid seats, and handles preset fallback', async () => {
  const longTitle = 'A'.repeat(170)
  expect(formatCopyTeamTitle(longTitle, en.ui.copyTeamDefaultName).length).toBeLessThanOrEqual(160)
  expect(formatCopyTeamTitle(longTitle, zh.ui.copyTeamDefaultName).length).toBeLessThanOrEqual(160)

  const source: { run: any; seats: Seat[] } = {
    run: {
      runId: 'src',
      title: 'Launch Squad',
      status: 'active',
      rootSessionId: 's-lead',
      leaderSeatId: 'lead',
      workspaceCwd: '/work/launch',
      agentPreset: 'broken-mode',
      createdAt: '2026-01-01T00:00:00Z',
    },
    seats: [
      { ...seat('lead', null), runId: 'src', roleId: 'pm', displayName: 'PM' },
      { ...seat('active-dev', 'lead'), runId: 'src', roleId: 'dev', displayName: 'Dev' },
      { ...seat('removed-seat', 'lead'), runId: 'src', roleId: 'qa', displayName: 'Removed', status: 'archived', removedAt: '2026-01-02T00:00:00Z' },
      { ...seat('removing-seat', 'lead'), runId: 'src', roleId: 'qa', displayName: 'Removing', removing: { startedAt: '2026-01-02T00:00:00Z' } },
      { ...seat('joining-seat', 'lead'), runId: 'src', roleId: 'qa', displayName: 'Joining', joining: true },
      { ...seat('archived-in-active', 'lead'), runId: 'src', roleId: 'qa', displayName: 'Stale', status: 'archived' },
    ],
  }
  const call = vi.fn().mockResolvedValue({ run: { runId: 'new-1', leaderSeatId: 'new-lead' }, seats: [] })
  const h = harness(call)
  h.ui.presets = {
    list: vi.fn().mockResolvedValue([
      { id: 'default-mode', label: 'Default Mode', isDefault: true },
      { id: 'broken-mode', label: 'Broken Mode', isDefault: false, broken: 'missing' },
    ]),
    select: vi.fn(),
  }
  h.mount(
    <TeamSetup
      roles={[
        { id: 'pm', name: 'PM', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
        { id: 'qa', name: 'QA', revision: 1 },
      ]}
      source={source}
      close={() => {}}
      onDone={() => {}}
    />,
  )
  const nameInput = screen.getByLabelText(en.ui.name) as HTMLInputElement
  expect(nameInput.value).toBe('Launch Squad copy')
  expect(document.activeElement).toBe(nameInput)
  expect(nameInput.selectionStart).toBe(0)
  expect(nameInput.selectionEnd).toBe('Launch Squad copy'.length)
  expect((screen.getByPlaceholderText('/workspace/project') as HTMLInputElement).value).toBe('/work/launch')

  // Only active-dev survives the 5-category filter; broken agentPreset silently falls back to default.
  expect(screen.getByLabelText('Dev · ' + en.ui.parent)).toBeTruthy()
  expect(screen.queryByLabelText('QA · ' + en.ui.parent)).toBeNull()
  await waitFor(() =>
    expect((screen.getByLabelText(en.ui.agentMode) as HTMLSelectElement).value).toBe('default-mode'),
  )
  fireEvent.click(screen.getByRole('button', { name: en.ui.create }))
  await waitFor(() => expect(call).toHaveBeenCalledWith('createTeam', expect.any(Object)))
  expect(call.mock.calls[0][1]).toEqual({
    title: 'Launch Squad copy',
    workspaceCwd: '/work/launch',
    roleId: 'pm',
  })
  expect(call.mock.calls[1]).toEqual(['addMember', { runId: 'new-1', roleId: 'dev', parentSeatId: 'new-lead' }])
})

it('supports duplicate roles, 3-level trees, row removal reparenting, and rowKey-based partial retry', async () => {
  const source: { run: any; seats: Seat[] } = {
    run: {
      runId: 'src',
      title: 'Tree Team',
      status: 'active',
      rootSessionId: 's-lead',
      leaderSeatId: 'lead',
      workspaceCwd: '/work/tree',
      createdAt: '2026-01-01T00:00:00Z',
    },
    seats: [
      { ...seat('lead', null), runId: 'src', roleId: 'lead-role', displayName: 'Lead' },
      { ...seat('dev-a', 'lead'), runId: 'src', roleId: 'dev', displayName: 'Dev A' },
      { ...seat('dev-b', 'dev-a'), runId: 'src', roleId: 'dev', displayName: 'Dev B' },
      { ...seat('qa-leaf', 'dev-b'), runId: 'src', roleId: 'qa', displayName: 'QA' },
      { ...seat('lead-clone', 'lead'), runId: 'src', roleId: 'lead-role', displayName: 'Lead Twin' },
    ],
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce({ run: { runId: 'new-tree', leaderSeatId: 'new-lead' }, seats: [] })
    .mockResolvedValueOnce({ seatId: 'new-dev-a' })
    .mockResolvedValueOnce({ seatId: 'new-dev-b' })
    .mockRejectedValueOnce(new Error('transient'))
    .mockResolvedValueOnce({ seatId: 'new-qa' })
    .mockResolvedValueOnce({ seatId: 'new-lead-clone' })
  const done = vi.fn()
  harness(call).mount(
    <TeamSetup
      roles={[
        { id: 'lead-role', name: 'Lead', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
        { id: 'qa', name: 'QA', revision: 1 },
      ]}
      source={source}
      close={() => {}}
      onDone={done}
    />,
  )
  // Duplicate role labels are disambiguated with #1 / #2.
  expect(screen.getByText('Dev #1', { selector: '.rt-member-name' })).toBeTruthy()
  expect(screen.getByText('Dev #2', { selector: '.rt-member-name' })).toBeTruthy()
  expect(screen.getByText('Lead', { selector: '.rt-member-name' })).toBeTruthy()

  // First attempt fails on qa-leaf (after dev-a and dev-b succeeded).
  fireEvent.click(screen.getByRole('button', { name: en.ui.create }))
  await screen.findByText('transient')
  expect(screen.getByText(en.ui.partial)).toBeTruthy()

  // Retry must NOT re-add Dev #1 or Dev #2, and must attach QA under Dev #2's new seatId!
  fireEvent.click(screen.getByRole('button', { name: en.ui.retry }))
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(call.mock.calls.map((c) => c[0])).toEqual([
    'createTeam',
    'addMember',
    'addMember',
    'addMember',
    'addMember',
    'addMember',
  ])
  expect(call.mock.calls[1][1]).toEqual({ runId: 'new-tree', roleId: 'dev', parentSeatId: 'new-lead' })
  expect(call.mock.calls[2][1]).toEqual({ runId: 'new-tree', roleId: 'dev', parentSeatId: 'new-dev-a' })
  expect(call.mock.calls[4][1]).toEqual({ runId: 'new-tree', roleId: 'qa', parentSeatId: 'new-dev-b' })
  expect(call.mock.calls[5][1]).toEqual({ runId: 'new-tree', roleId: 'lead-role', parentSeatId: 'new-lead' })

  // Removing an intermediate parent row automatically reattaches its child to the removed row's parent.
  cleanup()
  const call2 = vi.fn().mockResolvedValue({ run: { runId: 'r-rem', leaderSeatId: 'lead-2' }, seats: [] })
  harness(call2).mount(
    <TeamSetup
      roles={[
        { id: 'lead-role', name: 'Lead', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
        { id: 'qa', name: 'QA', revision: 1 },
      ]}
      source={source}
      close={() => {}}
      onDone={() => {}}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: en.ui.copyTeamRemoveRow + ' · Dev #2' }))
  const qaParent = screen.getByLabelText('QA · ' + en.ui.parent) as HTMLSelectElement
  expect(qaParent.value).toBe('copy-dev-a')
})

it('skips deleted, unpublished and temporary members in one notice and reattaches their reports', async () => {
  const source: { run: any; seats: Seat[] } = {
    run: {
      runId: 'src-skip',
      title: 'Skip Squad',
      status: 'active',
      rootSessionId: 's-lead',
      leaderSeatId: 'lead',
      workspaceCwd: '/work/skip',
      createdAt: '2026-01-01T00:00:00Z',
    },
    seats: [
      { ...seat('lead', null), runId: 'src-skip', roleId: 'pm', displayName: 'PM' },
      { ...seat('eng', 'lead'), runId: 'src-skip', roleId: 'dev', displayName: 'Dev' },
      { ...seat('deleted-mid', 'eng'), runId: 'src-skip', roleId: 'gone', displayName: 'Retired Mid' },
      { ...seat('qa-under-mid', 'deleted-mid'), runId: 'src-skip', roleId: 'qa', displayName: 'QA' },
      { ...seat('draft-seat', 'lead'), runId: 'src-skip', roleId: 'draft-role', displayName: 'Draft Role' },
      { ...seat('temp-seat', 'lead'), runId: 'src-skip', roleId: null, adoptedRoleRev: 0, adoptedMemoryRev: 0, displayName: 'Temp Helper' } as unknown as Seat,
    ],
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce({ run: { runId: 'new-skip', leaderSeatId: 'new-lead' }, seats: [] })
    .mockResolvedValueOnce({ seatId: 'new-eng' })
    .mockResolvedValueOnce({ seatId: 'new-qa' })
  harness(call).mount(
    <TeamSetup
      roles={[
        { id: 'pm', name: 'PM', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
        { id: 'qa', name: 'QA', revision: 1 },
        { id: 'draft-role', name: 'Draft Role', revision: null },
      ]}
      source={source}
      close={() => {}}
      onDone={() => {}}
    />,
  )
  const expectedNotice =
    en.ui.copyTeamSkippedMembers
      .replace('{n}', '3')
      .replace('{names}', 'Retired Mid, Draft Role, Temp Helper') +
    ' ' +
    en.ui.copyTeamReparented
  expect(screen.getByRole('status').textContent).toBe(expectedNotice)
  // QA under Retired Mid was reattached to Dev (nearest valid ancestor).
  expect((screen.getByLabelText('QA · ' + en.ui.parent) as HTMLSelectElement).value).toBe('copy-eng')
  fireEvent.click(screen.getByRole('button', { name: en.ui.create }))
  await waitFor(() => expect(call).toHaveBeenCalledTimes(3))
  expect(call.mock.calls[2][1]).toEqual({ runId: 'new-skip', roleId: 'qa', parentSeatId: 'new-eng' })
})

it('falls back to eligible lead when original lead is missing, and disables create when no roles exist', async () => {
  const source: { run: any; seats: Seat[] } = {
    run: {
      runId: 'src-lead',
      title: 'Lead Gone',
      status: 'active',
      rootSessionId: 's-lead',
      leaderSeatId: 'lead',
      workspaceCwd: '/work/lead-gone',
      createdAt: '2026-01-01T00:00:00Z',
    },
    seats: [
      { ...seat('lead', null), runId: 'src-lead', roleId: 'retired-lead', displayName: 'Old Chief' },
      { ...seat('m1', 'lead'), runId: 'src-lead', roleId: 'dev', displayName: 'Dev' },
    ],
  }
  const call = vi.fn()
  harness(call).mount(
    <TeamSetup
      roles={[
        { id: 'pm', name: 'PM', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
      ]}
      source={source}
      close={() => {}}
      onDone={() => {}}
    />,
  )
  expect(screen.getByRole('status').textContent).toBe(
    en.ui.copyTeamLeaderMissing.replace('{name}', 'Old Chief'),
  )
  expect((screen.getByLabelText(en.ui.leader) as HTMLSelectElement).value).toBe('pm')
  expect((screen.getByLabelText('Dev · ' + en.ui.parent) as HTMLSelectElement).value).toBe('')

  // Zero eligible roles -> libraryFirst notice and create button disabled.
  cleanup()
  harness(call).mount(
    <TeamSetup
      roles={[{ id: 'draft', name: 'Draft', revision: null }]}
      source={source}
      close={() => {}}
      onDone={() => {}}
    />,
  )
  expect(screen.getByText(en.ui.libraryFirst)).toBeTruthy()
  expect((screen.getByRole('button', { name: en.ui.create }) as HTMLButtonElement).disabled).toBe(true)
})

it('inherits leaderPolicy and available seat models, degrades unavailable models, and switches to the new team', async () => {
  const runs = [
    {
      runId: 'r-curr',
      title: 'Current',
      status: 'active',
      rootSessionId: 's-curr',
      leaderSeatId: 'l-curr',
      workspaceCwd: '/curr',
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      runId: 'r-src',
      title: 'Policy Team',
      status: 'active',
      rootSessionId: 's-src',
      leaderSeatId: 'l-src',
      workspaceCwd: '/src-policy',
      agentPreset: 'code-mode',
      leaderPolicy: { mode: 'custom' as const, customText: 'Always review PRs first.' },
      createdAt: '2026-01-02T00:00:00Z',
    },
  ]
  const srcTeam = {
    run: runs[1],
    seats: [
      { ...seat('l-src', null), runId: 'r-src', roleId: 'pm', displayName: 'PM', selection: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
      { ...seat('dev-ok', 'l-src'), runId: 'r-src', roleId: 'dev', displayName: 'Dev OK', selection: { provider: 'openai', model: 'gpt-5' } },
      { ...seat('qa-dead', 'l-src'), runId: 'r-src', roleId: 'qa', displayName: 'QA Retired Model', selection: { provider: 'retired', model: 'old-model' } },
    ],
  }
  const createdRun = {
    runId: 'r-new',
    title: 'Policy Team copy',
    status: 'active',
    rootSessionId: 's-new',
    leaderSeatId: 'l-new',
    workspaceCwd: '/src-policy',
    agentPreset: 'code-mode',
    leaderPolicy: { mode: 'custom' as const, customText: 'Always review PRs first.' },
    createdAt: '2026-01-03T00:00:00Z',
  }
  let created = false
  const call = vi.fn(async (method: string, input: any) => {
    if (method === 'listTeams') return created ? [...runs, createdRun] : runs
    if (method === 'getTeam') {
      if (input.runId === 'r-curr') return { run: runs[0], seats: [{ ...seat('l-curr', null), runId: 'r-curr', roleId: 'pm', currentSessionId: 's-curr' }] }
      if (input.runId === 'r-src') return srcTeam
      if (input.runId === 'r-new') return { run: createdRun, seats: [{ ...seat('l-new', null), runId: 'r-new', roleId: 'pm', currentSessionId: 's-new' }] }
    }
    if (method === 'seatModels') {
      return [{ provider: 'openai', model: 'gpt-5', name: 'GPT-5', efforts: [{ id: 'high', name: 'High' }] }]
    }
    if (method === 'createTeam') {
      created = true
      return { run: createdRun, seats: [{ ...seat('l-new', null), runId: 'r-new', roleId: 'pm', currentSessionId: 's-new' }] }
    }
    if (method === 'addMember') return { seatId: 'added-' + input.roleId }
    if (method === 'getTeamBrief') return null
    if (method === 'teamSchedules') return []
    return []
  })
  const h = harness(call)
  h.ui.presets = {
    list: vi.fn().mockResolvedValue([
      { id: 'default-mode', label: 'Default', isDefault: true },
      { id: 'code-mode', label: 'Code Mode', isDefault: false },
    ]),
    select: vi.fn(),
  }
  h.mount(
    <Workbench
      roles={[
        { id: 'pm', name: 'PM', revision: 1 },
        { id: 'dev', name: 'Dev', revision: 1 },
        { id: 'qa', name: 'QA', revision: 1 },
      ]}
    />,
  )
  await screen.findByText('stream:s-curr')

  fireEvent.click(screen.getByRole('button', { name: en.ui.moreActions + ' · Policy Team' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: en.ui.copyTeamLineup }))
  await waitFor(() =>
    expect((within(screen.getByRole('dialog', { name: en.ui.copyTeamTitle })).getByLabelText(en.ui.agentMode) as HTMLSelectElement).value).toBe('code-mode'),
  )
  const dialog = screen.getByRole('dialog', { name: en.ui.copyTeamTitle })
  expect(within(dialog).getByRole('status').textContent).toBe(
    en.ui.copyTeamPolicyCarry.replace('{policy}', en.ui.policyCustom),
  )

  fireEvent.click(within(dialog).getByRole('button', { name: en.ui.create }))
  await screen.findByText('stream:s-new')
  expect(screen.getByRole('button', { name: 'Policy Team copy' }).getAttribute('aria-current')).toBe('page')

  const createCall = call.mock.calls.find((c) => c[0] === 'createTeam')!
  expect(createCall[1]).toEqual({
    title: 'Policy Team copy',
    workspaceCwd: '/src-policy',
    roleId: 'pm',
    agentPreset: 'code-mode',
    leaderPolicy: { mode: 'custom', customText: 'Always review PRs first.' },
    model: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
  })
  const addCalls = call.mock.calls.filter((c) => c[0] === 'addMember')
  expect(addCalls).toEqual([
    ['addMember', { runId: 'r-new', roleId: 'dev', parentSeatId: 'l-new', model: { provider: 'openai', model: 'gpt-5' } }],
    ['addMember', { runId: 'r-new', roleId: 'qa', parentSeatId: 'l-new' }],
  ])
  // Must NOT copy briefs or schedules.
  expect(call.mock.calls.some((c) => c[0] === 'saveTeamBrief' || c[0] === 'createTeamSchedule')).toBe(false)
})
