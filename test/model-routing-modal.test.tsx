// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import zh from '../locales/zh-CN.json' with { type: 'json' }
import { serializeMarkdown } from '../src/shared/markdown.js'
import type { ModelPreset, RoleMeta } from '../src/shared/index.js'
import { Client, type FederatedTeamDetail, type Run, type Seat, type Team, type Ui } from '../src/client/ui.js'
import type { RoleChoice } from '../src/client/team-setup/copy-lineup.js'
import { rememberNavigation } from '../src/client/navigation.js'
import * as sessionPane from '../src/client/workbench/SessionPane.js'
import { Workbench } from '../src/client/workbench/Workbench.js'
import {
  ModelRoutingModal,
  buildOrgCanvasBlocks,
  computeModelRoutingPlan,
  type CatalogModelEntry,
  type RoleFollowerEntry,
} from '../src/client/workbench/ModelRoutingModal.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconEditOutlineRegular: () => null,
  IconCopyOutlineRegular: () => null,
  IconTrashOutlineRegular: () => null,
  IconArchiveOutlineRegular: () => null,
  useModalLayer: () => {},
  IconCloseOutlineRegular: () => null,
  IconChevronRightOutlineRegular: () => null,
  IconPanelLeftOutlineRegular: () => null,
  IconPlusOutlineRegular: () => null,
  IconFlatListOutlineRegular: () => null,
  IconSettingsOutlineRegular: () => null,
  IconEllipsisOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => null,
  IconUsersOutlineRegular: () => null,
  IconRefreshOutlineRegular: () => null,
  HoverCard: ({ anchor }: { anchor: ReactNode }) => anchor,
  Menu: ({
    anchor,
    open,
    items,
    children,
    onSelect,
  }: {
    anchor: ReactNode
    open?: boolean
    items?: { id: string; label?: ReactNode; disabled?: boolean; danger?: boolean }[]
    children?: ReactNode
    onSelect?: (id: string) => void
  }) => (
    <>
      {anchor}
      {open && (
        <div role="menu">
          {(items ?? []).map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              data-danger={item.danger || undefined}
              onClick={() => onSelect?.(item.id)}
            >
              {item.label}
            </button>
          ))}
          {children}
        </div>
      )}
    </>
  ),
  Tooltip: ({ label, children }: { label?: string; children: ReactNode }) => <span title={label}>{children}</span>,
  MenuItemButton: ({
    children,
    onSelect,
  }: {
    children: ReactNode
    onSelect?: () => void
  }) => (
    <button type="button" role="menuitem" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  Modal: ({
    title,
    children,
    closeLabel,
    onClose,
  }: {
    title?: string
    children: ReactNode
    closeLabel?: string
    onClose?: () => void
  }) => (
    <div role="dialog" aria-label={title}>
      {closeLabel && onClose && <button type="button" aria-label={closeLabel} onClick={onClose} />}
      {children}
    </div>
  ),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.localStorage?.clear()
})

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  // jsdom omits PointerEvent; alias MouseEvent so fireEvent.pointer* preserves button/clientX/clientY/shiftKey.
  ;(window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = window.MouseEvent
}

const t: Ui['t'] = (key) => zh.ui[key]

const catalog: CatalogModelEntry[] = [
  {
    provider: 'deepseek',
    model: 'deepseek-chat',
    name: 'DeepSeek Chat',
    defaultEffort: 'medium',
    efforts: [
      { id: 'low', name: '低' },
      { id: 'medium', name: '中' },
      { id: 'high', name: '高' },
    ],
    isDefault: true,
  },
  {
    provider: 'anthropic',
    model: 'claude-opus',
    name: 'Claude Opus',
    defaultEffort: 'high',
    efforts: [
      { id: 'medium', name: '中' },
      { id: 'high', name: '高' },
    ],
  },
  {
    provider: 'google',
    model: 'gemini-flash',
    name: 'Gemini Flash',
    efforts: [],
  },
]

const runA: Run = {
  runId: 'team-a',
  title: '核心开发组',
  status: 'active',
  engine: 'federated-roots-v1',
  rootSessionId: 'rt-root-lead-a',
  leaderSeatId: 'seat-lead',
  workspaceCwd: '/workspace/a',
  createdAt: '2026-01-01T00:00:00Z',
}

const runB: Run = {
  runId: 'team-b',
  title: '增长项目组',
  status: 'active',
  engine: 'federated-roots-v1',
  rootSessionId: 'rt-root-lead-b',
  leaderSeatId: 'seat-b-lead',
  workspaceCwd: '/workspace/b',
  createdAt: '2026-01-02T00:00:00Z',
}

function makeSeat(overrides: Partial<Seat> & Pick<Seat, 'seatId' | 'displayName'>): Seat {
  return {
    runId: runA.runId,
    parentSeatId: null,
    roleId: null,
    currentGeneration: 1,
    currentSessionId: `rt-root-${overrides.seatId}`,
    status: 'active',
    adoptedRoleRev: 1,
    adoptedMemoryRev: 1,
    pendingRoleRev: null,
    pendingMemoryRev: null,
    nativeAgentName: overrides.seatId,
    ...overrides,
  } as Seat
}

const roles: RoleChoice[] = [
  {
    id: 'architect',
    name: '架构师',
    revision: 2,
    defaultModel: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
  },
  {
    id: 'mgr',
    name: '技术主管',
    revision: 1,
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  },
  {
    id: 'dev',
    name: '前端开发',
    revision: 3,
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
  },
]

const teamA: Team = {
  engine: 'federated-roots-v1',
  run: runA,
  seats: [
    makeSeat({
      seatId: 'seat-lead',
      parentSeatId: null,
      roleId: 'architect',
      displayName: '总架构师',
      modelSource: 'override',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    }),
    makeSeat({
      seatId: 'seat-mgr',
      parentSeatId: 'seat-lead',
      roleId: 'mgr',
      displayName: '研发主管',
      modelSource: 'override',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    }),
    makeSeat({
      seatId: 'seat-dev',
      parentSeatId: 'seat-mgr',
      roleId: 'dev',
      displayName: '前端小王',
      modelSource: 'role-default',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    }),
  ],
}

const teamB: Team = {
  engine: 'federated-roots-v1',
  run: runB,
  seats: [
    makeSeat({
      runId: runB.runId,
      seatId: 'seat-b-lead',
      parentSeatId: null,
      roleId: 'architect',
      displayName: '增长架构师',
      modelSource: 'override',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    }),
    makeSeat({
      runId: runB.runId,
      seatId: 'seat-b-dev',
      parentSeatId: 'seat-b-lead',
      roleId: 'dev',
      displayName: '增长前端',
      modelSource: 'role-default',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    }),
  ],
}

function mountModal(
  call: ReturnType<typeof vi.fn>,
  opts?: {
    run?: Run
    roles?: readonly RoleChoice[]
    onApplied?: (updatedRoleDefaults: boolean) => void
    close?: () => void
  },
) {
  const ui = { call, t, language: 'zh' } as unknown as Ui
  const onApplied = opts?.onApplied ?? vi.fn<(updatedRoleDefaults: boolean) => void>()
  const close = opts?.close ?? vi.fn<() => void>()
  const activeRun = opts?.run ?? runA
  const view = render(
    <Client.Provider value={ui}>
      <ModelRoutingModal
        run={activeRun}
        activeRuns={[runA, runB]}
        roles={opts?.roles ?? roles}
        close={close}
        onApplied={onApplied}
      />
    </Client.Provider>,
  )
  return { onApplied, close, view, ui }
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  const full = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(full)
  return full
}

function getSeatNode(seatId: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.rt-role-node[data-seat-id="${seatId}"]`)
  if (!el) throw new Error(`Seat node not found: ${seatId}`)
  return el
}

function getRoleDefaultNode(roleId: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.rt-role-node[data-role-id="${roleId}"]`)
  if (!el) throw new Error(`Role default node not found: ${roleId}`)
  return el
}

function getModelNodes(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.rt-model-node'))
}

function getNewModelDropzone(): HTMLButtonElement {
  const el = document.querySelector<HTMLButtonElement>('.rt-new-model-dropzone')
  if (!el) throw new Error('New model dropzone not found')
  return el
}

function clickNode(node: HTMLElement, opts?: { shiftKey?: boolean }) {
  fireEvent.pointerDown(node, { button: 0, clientX: 10, clientY: 10, ...opts })
  fireEvent.pointerUp(window, { button: 0, clientX: 10, clientY: 10 })
}

function clickSeat(seatId: string, opts?: { shiftKey?: boolean }) {
  clickNode(getSeatNode(seatId), opts)
}

function clickRoleDefault(roleId: string) {
  clickNode(getRoleDefaultNode(roleId))
}

function clickModel(modelNode: HTMLElement) {
  fireEvent.pointerDown(modelNode, { button: 0, clientX: 10, clientY: 10 })
  fireEvent.pointerUp(window, { button: 0, clientX: 10, clientY: 10 })
}

function openPresetsPopover(): HTMLElement {
  const btn = document.querySelector<HTMLButtonElement>('.rt-canvas-preset-btn')!
  fireEvent.click(btn)
  return screen.getByRole('dialog', { name: zh.ui.modelRoutingPresets })
}

function openRoleDefaultPopover(seatId: string): HTMLElement {
  const node = getSeatNode(seatId)
  const trigger = node.querySelector<HTMLButtonElement>(
    '.rt-role-node-override-btn, .rt-role-node-default-action',
  )
  if (!trigger) throw new Error(`Role default trigger not found on seat: ${seatId}`)
  fireEvent.click(trigger)
  return screen.getByRole('dialog', { name: new RegExp(`^${zh.ui.modelRoutingRoleDefault}`) })
}

function addNewModelLaneViaDropzone(modelName: string, effortName?: string): HTMLElement {
  fireEvent.click(getNewModelDropzone())
  const picker = screen.getByRole('dialog', { name: zh.ui.modelRoutingNewModelDrop })
  fireEvent.click(within(picker).getByRole('option', { name: modelName }))
  if (screen.queryByRole('dialog', { name: zh.ui.modelRoutingNewModelDrop })) {
    if (effortName) {
      const effortGroup = within(picker).getByRole('group', { name: zh.ui.effort })
      fireEvent.click(within(effortGroup).getByRole('button', { name: effortName }))
    }
    const confirmBtn =
      within(picker).queryByRole('button', { name: zh.ui.modelRoutingNewModelConfirm }) ??
      within(picker).getByRole('button', { name: zh.ui.modelRoutingNewModelAdd })
    fireEvent.click(confirmBtn)
  }
  const nodes = getModelNodes()
  return nodes[nodes.length - 1]
}

describe('ModelRoutingModal pure helpers', () => {
  it('buildOrgCanvasBlocks wraps department managers with reports into group frames while keeping leader & direct leaves standalone', () => {
    const seats = [
      makeSeat({ seatId: 'lead', parentSeatId: null, displayName: '总队长' }),
      makeSeat({ seatId: 'eng-mgr', parentSeatId: 'lead', displayName: '研发主管' }),
      makeSeat({ seatId: 'eng-fe', parentSeatId: 'eng-mgr', displayName: '前端开发' }),
      makeSeat({ seatId: 'eng-sub', parentSeatId: 'eng-fe', displayName: '实习生' }),
      makeSeat({ seatId: 'qa-solo', parentSeatId: 'lead', displayName: '独立质检' }),
    ]

    const blocks = buildOrgCanvasBlocks(seats, 'lead')
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toEqual({ kind: 'seat', seat: seats[0] })
    expect(blocks[1]).toEqual({
      kind: 'group',
      manager: seats[1],
      seats: [seats[1], seats[2], seats[3]],
    })
    expect(blocks[2]).toEqual({ kind: 'seat', seat: seats[4] })
  })

  it('computeModelRoutingPlan skips ambiguous duplicate roles and filters archived/unbound/inactive/legacy-leader seats', () => {
    const dupTeam: Team = {
      engine: 'federated-roots-v1',
      run: runA,
      seats: [
        makeSeat({
          seatId: 'dev-1',
          parentSeatId: null,
          roleId: 'dev',
          displayName: '前端 1',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          seatId: 'dev-2',
          parentSeatId: 'dev-1',
          roleId: 'dev',
          displayName: '前端 2',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
      ],
    }

    const dupPlan = computeModelRoutingPlan({
      sourceTeam: dupTeam,
      sourceTeamTitle: runA.title,
      activeSeats: dupTeam.seats,
      draftBySeatId: {
        'dev-1': { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        'dev-2': { provider: 'google', model: 'gemini-flash' },
      },
      initialEffectiveBySeatId: {
        'dev-1': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        'dev-2': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
      },
      includeSourceTeam: true,
      extraTeams: [{ runId: runB.runId, title: runB.title, team: teamB }],
      rolesById: new Map(roles.map((r) => [r.id, r])),
      inlineRoleDefaults: {},
      syncAllRoleDefaults: true,
      catalog,
    })
    expect(dupPlan.seatUpdates.map((u) => u.seatId)).toEqual(['dev-1', 'dev-2'])
    expect(dupPlan.roleDefaultUpdates).toEqual([])
    expect(dupPlan.ambiguousCrossTeamRoles).toEqual(['前端开发'])
    expect(dupPlan.ambiguousDefaultRoles).toEqual(['前端开发'])

    const archivedRun: Run = { ...runB, runId: 'team-archived', title: '归档联邦组', status: 'archived' }
    const archivedTeam: Team = {
      engine: 'federated-roots-v1',
      run: archivedRun,
      seats: [
        makeSeat({
          runId: archivedRun.runId,
          seatId: 'arch-dev',
          parentSeatId: 'arch-lead',
          roleId: 'dev',
          displayName: '归档前端',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
      ],
    }
    const legacyRun: Run = {
      ...runB,
      runId: 'team-legacy',
      title: '旧版团队',
      status: 'active',
      engine: 'native-tree-v1',
      leaderSeatId: 'legacy-lead',
    }
    const legacyTeam: Team = {
      engine: 'native-tree-v1',
      run: legacyRun,
      seats: [
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'legacy-lead',
          parentSeatId: null,
          roleId: 'architect',
          displayName: '旧版队长',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'legacy-dev',
          parentSeatId: 'legacy-lead',
          roleId: 'dev',
          displayName: '旧版前端',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'legacy-temp',
          parentSeatId: 'legacy-lead',
          roleId: null,
          displayName: '临时席位',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'legacy-joining',
          parentSeatId: 'legacy-lead',
          roleId: 'dev',
          displayName: '入队中前端',
          joining: true,
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'legacy-removed',
          parentSeatId: 'legacy-lead',
          roleId: 'dev',
          displayName: '已移除前端',
          removedAt: '2026-01-03T00:00:00Z',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
      ],
    }

    const filteredPlan = computeModelRoutingPlan({
      sourceTeam: teamA,
      sourceTeamTitle: runA.title,
      activeSeats: teamA.seats,
      draftBySeatId: {
        'seat-lead': { provider: 'google', model: 'gemini-flash' },
        'seat-mgr': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        'seat-dev': { provider: 'google', model: 'gemini-flash' },
      },
      initialEffectiveBySeatId: {
        'seat-lead': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        'seat-mgr': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        'seat-dev': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
      },
      includeSourceTeam: false,
      extraTeams: [
        { runId: archivedRun.runId, title: archivedRun.title, team: archivedTeam },
        { runId: legacyRun.runId, title: legacyRun.title, team: legacyTeam },
      ],
      rolesById: new Map(roles.map((r) => [r.id, r])),
      inlineRoleDefaults: {},
      syncAllRoleDefaults: false,
      catalog,
    })
    expect(filteredPlan.seatUpdates.map((u) => u.seatId)).toEqual(['legacy-dev'])
  })
})

describe('ModelRoutingModal Tab 1: first-principles team canvas', () => {
  it('supports additive single-click multi-select without Shift, dragging onto the permanent new-model dropzone, and automatic source derivation', async () => {
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamA.seats[0], seatId: input.seatId }
      return []
    })
    const { onApplied, close } = mountModal(call)

    const roleCol = await screen.findByLabelText(zh.ui.modelRoutingMembers)
    // Each role appears strictly once in the canvas (Plan A: single-line cards never print inactive default model names).
    expect(screen.getAllByText('总架构师')).toHaveLength(1)
    expect(screen.getAllByText('研发主管')).toHaveLength(2) // group header title + member card
    expect(screen.getAllByText('前端小王')).toHaveLength(1)
    expect(within(roleCol).queryByText(/Claude Opus/)).toBeNull()
    expect(within(roleCol).queryByText(/DeepSeek Chat/)).toBeNull()
    expect(roleCol.querySelector('.rt-role-node-default-tag')).toBeNull()

    // Overridden 研发主管 shows "非默认" trigger (not raw default model text); opening its popover reveals original default + restore/write-back.
    const mgrNode = getSeatNode('seat-mgr')
    const mgrOverrideBtn = within(mgrNode).getByRole('button', { name: zh.ui.modelRoutingOverrideBadge })
    expect(mgrOverrideBtn.getAttribute('title')).toContain('DeepSeek Chat · 高')
    fireEvent.click(mgrOverrideBtn)
    const mgrDefaultDialog = screen.getByRole('dialog', { name: `${zh.ui.modelRoutingRoleDefault}技术主管` })
    expect(mgrDefaultDialog.textContent).toContain('原角色默认：DeepSeek Chat · 高')
    expect(within(mgrDefaultDialog).getByRole('button', { name: zh.ui.modelRoutingSetAsDefault })).toBeTruthy()
    expect(within(mgrDefaultDialog).getByRole('button', { name: zh.ui.modelRoutingRestoreDefault })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: `${zh.ui.modelRoutingRoleDefault}技术主管` })).toBeNull()

    // Single-click additive multi-select (no Shift needed!): click 总架构师, then click 研发主管.
    clickSeat('seat-lead')
    expect(getSeatNode('seat-lead').getAttribute('data-selected')).toBe('true')
    clickSeat('seat-mgr')
    expect(getSeatNode('seat-lead').getAttribute('data-selected')).toBe('true')
    expect(getSeatNode('seat-mgr').getAttribute('data-selected')).toBe('true')
    expect(screen.getByText(zh.ui.modelRoutingSelectedHint.replace('{n}', '2'))).toBeTruthy()

    // Clicking a selected seat again toggles ONLY that seat off, then re-select it.
    clickSeat('seat-mgr')
    expect(getSeatNode('seat-mgr').getAttribute('data-selected')).toBeNull()
    expect(getSeatNode('seat-lead').getAttribute('data-selected')).toBe('true')
    clickSeat('seat-mgr')
    expect(screen.getByText(zh.ui.modelRoutingSelectedHint.replace('{n}', '2'))).toBeTruthy()

    // Drag the 2 selected seats onto the permanent bottom "+ 拖到这里，换新模型" dropzone!
    const stage = document.querySelector<HTMLElement>('.rt-canvas-stage')!
    const existingModel = getModelNodes()[0]
    const dropzone = getNewModelDropzone()
    const leadNode = getSeatNode('seat-lead')
    mockRect(stage, { left: 0, top: 0, width: 800, height: 480 })
    mockRect(existingModel, { left: 20, top: 20, width: 220, height: 90 })
    mockRect(dropzone, { left: 20, top: 150, width: 220, height: 64 })
    mockRect(leadNode, { left: 520, top: 20, width: 220, height: 64 })

    fireEvent.pointerDown(leadNode, { button: 0, clientX: 600, clientY: 50 })
    fireEvent.pointerMove(window, { clientX: 120, clientY: 180 })
    expect(dropzone.getAttribute('data-magnetic')).toBe('true')
    expect(document.querySelector('.rt-drag-ghost')?.textContent).toContain('总架构师')
    expect(document.querySelector('.rt-drag-ghost')?.textContent).toContain('2')
    fireEvent.pointerUp(window, { button: 0, clientX: 120, clientY: 180 })

    // Floating NewModelPickerPopover opens with pendingCount = 2.
    const picker = screen.getByRole('dialog', { name: zh.ui.modelRoutingNewModelDrop })
    expect(picker.textContent).toContain('(2)')
    fireEvent.click(within(picker).getByRole('option', { name: 'Claude Opus' }))
    const effortGroup = within(picker).getByRole('group', { name: zh.ui.effort })
    expect(within(effortGroup).getByRole('button', { name: '高' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(within(picker).getByRole('button', { name: zh.ui.modelRoutingNewModelConfirm }))

    const modelNodes = getModelNodes()
    expect(modelNodes).toHaveLength(2)
    expect(modelNodes[1].querySelector('.rt-model-node-count')?.textContent).toBe('2')
    expect(modelNodes[0].querySelector('.rt-model-node-count')?.textContent).toBe('1')

    // seat-lead now matches architect's default (claude-opus/high) -> source becomes 'role-default'!
    // seat-mgr differs from mgr's default (deepseek-chat/high) -> source remains 'override'!
    expect(getSeatNode('seat-lead').getAttribute('data-source')).toBe('role-default')
    expect(getSeatNode('seat-mgr').getAttribute('data-source')).toBe('override')
    expect(screen.getByText(zh.ui.modelRoutingSummaryCurrent.replace('{n}', '2'))).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-lead',
        generation: 1,
        selection: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        source: 'role-default',
      },
      {
        seatId: 'seat-mgr',
        generation: 1,
        selection: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        source: 'override',
      },
    ])
    expect(call.mock.calls.some(([m]) => m === 'saveDocument')).toBe(false)
    expect(onApplied).toHaveBeenCalledWith(false)
  })

  it('supports department group frame click/drag batch wiring, blank-canvas marquee selection, and reverse wiring from model port', async () => {
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamA.seats[0], seatId: input.seatId }
      return []
    })
    const { close } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    // Real department group frame wraps 研发主管 + 前端小王.
    const groupFrame = document.querySelector<HTMLElement>('.rt-org-group-frame[data-group-manager="seat-mgr"]')!
    expect(groupFrame).toBeTruthy()
    const groupHead = groupFrame.querySelector<HTMLElement>('.rt-org-group-head')!
    expect(groupHead.textContent).toContain('研发主管')
    expect(groupHead.textContent).toContain(zh.ui.modelRoutingGroupCount.replace('{n}', '2'))

    // 1. Click group header to toggle-select whole department, then click again to deselect.
    clickNode(groupHead)
    expect(getSeatNode('seat-mgr').getAttribute('data-selected')).toBe('true')
    expect(getSeatNode('seat-dev').getAttribute('data-selected')).toBe('true')
    expect(getSeatNode('seat-lead').getAttribute('data-selected')).toBeNull()
    clickNode(groupHead)
    expect(getSeatNode('seat-mgr').getAttribute('data-selected')).toBeNull()
    expect(getSeatNode('seat-dev').getAttribute('data-selected')).toBeNull()

    // Add a Gemini Flash node via bottom dropzone (no efforts -> instant confirm, no effort dropdown!).
    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    const [defaultNode] = getModelNodes()
    expect(within(flashNode).queryByRole('group', { name: zh.ui.effort })).toBeNull()
    expect(within(flashNode).queryByRole('button', { name: zh.ui.effort })).toBeNull()

    const viewport = document.querySelector<HTMLElement>('.rt-canvas-viewport')!
    const stage = document.querySelector<HTMLElement>('.rt-canvas-stage')!
    const leadNode = getSeatNode('seat-lead')
    const mgrNode = getSeatNode('seat-mgr')
    const devNode = getSeatNode('seat-dev')

    mockRect(stage, { left: 0, top: 0, width: 800, height: 480 })
    mockRect(defaultNode, { left: 20, top: 20, width: 220, height: 90 })
    mockRect(flashNode, { left: 20, top: 150, width: 220, height: 90 })
    mockRect(leadNode, { left: 520, top: 20, width: 220, height: 60 })
    mockRect(mgrNode, { left: 520, top: 120, width: 220, height: 60 })
    mockRect(devNode, { left: 520, top: 190, width: 220, height: 60 })

    // 2. Drag group header onto flashNode -> wires entire 2-person department at once!
    fireEvent.pointerDown(groupHead, { button: 0, clientX: 600, clientY: 100 })
    fireEvent.pointerMove(window, { clientX: 120, clientY: 190 })
    expect(flashNode.getAttribute('data-magnetic')).toBe('true')
    expect(document.querySelector('.rt-drag-ghost')?.textContent).toBe('研发主管 · 2 人')
    fireEvent.pointerUp(window, { button: 0, clientX: 120, clientY: 190 })

    expect(flashNode.querySelector('.rt-model-node-count')?.textContent).toBe('2')
    expect(defaultNode.querySelector('.rt-model-node-count')?.textContent).toBe('1')

    // 3. Blank-canvas marquee box-select across 研发主管 + 前端小王, then wire them back to defaultNode, then back via reverse port wire!
    fireEvent.pointerDown(viewport, { button: 0, clientX: 500, clientY: 110 })
    fireEvent.pointerMove(window, { clientX: 760, clientY: 260 })
    expect(document.querySelector('.rt-canvas-marquee')).toBeTruthy()
    expect(mgrNode.getAttribute('data-selected')).toBe('true')
    expect(devNode.getAttribute('data-selected')).toBe('true')
    expect(leadNode.getAttribute('data-selected')).toBeNull()
    fireEvent.pointerUp(window, { button: 0, clientX: 760, clientY: 260 })
    expect(document.querySelector('.rt-canvas-marquee')).toBeNull()
    // Click blank area to clear selection.
    fireEvent.pointerDown(viewport, { button: 0, clientX: 400, clientY: 400 })
    fireEvent.pointerUp(window, { button: 0, clientX: 400, clientY: 400 })
    expect(mgrNode.getAttribute('data-selected')).toBeNull()

    // 4. Reverse wire from flashNode's right-edge output port (.rt-port-out) onto 总架构师!
    const outPort = flashNode.querySelector<HTMLButtonElement>('.rt-port-out')!
    fireEvent.pointerDown(outPort, { button: 0, clientX: 240, clientY: 195 })
    fireEvent.pointerMove(window, { clientX: 600, clientY: 50 })
    expect(leadNode.getAttribute('data-magnetic')).toBe('true')
    fireEvent.pointerUp(window, { button: 0, clientX: 600, clientY: 50 })

    expect(flashNode.querySelector('.rt-model-node-count')?.textContent).toBe('3')
    expect(defaultNode.querySelector('.rt-model-node-count')?.textContent).toBe('0')

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      { seatId: 'seat-lead', generation: 1, selection: { provider: 'google', model: 'gemini-flash' }, source: 'override' },
      { seatId: 'seat-mgr', generation: 1, selection: { provider: 'google', model: 'gemini-flash' }, source: 'override' },
      { seatId: 'seat-dev', generation: 1, selection: { provider: 'google', model: 'gemini-flash' }, source: 'override' },
    ])
  })

  it('shows override badge with one-click restore to role default and supports inline RoleDefaultPopover editing', async () => {
    const savedDocs: Array<{ roleId: string; text: string; expectedHash: string | null }> = []
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamA.seats[0], seatId: input.seatId }
      if (method === 'readDocument') {
        return {
          text: serializeMarkdown(
            {
              id: 'dev',
              name: '前端开发',
              defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
            } as RoleMeta,
            '前端角色正文。',
          ),
          hash: 'a'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        savedDocs.push(input as { roleId: string; text: string; expectedHash: string | null })
        return { ok: true, hash: 'b'.repeat(64), status: { roleId: input.roleId, publishedRevision: 4, error: null } }
      }
      return []
    })

    const { close, onApplied } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    // seat-lead starts as override (deepseek-chat/medium vs architect default claude-opus/high).
    // Plan A: card face shows "非默认" button (not the inactive default model name) + quick restore ↺.
    const leadNode = getSeatNode('seat-lead')
    expect(leadNode.getAttribute('data-source')).toBe('override')
    expect(within(leadNode).queryByText(/Claude Opus/)).toBeNull()
    const leadOverrideBtn = within(leadNode).getByRole('button', { name: zh.ui.modelRoutingOverrideBadge })
    expect(leadOverrideBtn.getAttribute('title')).toContain('Claude Opus · 高')

    // Clicking "非默认" opens RoleDefaultPopover showing "原角色默认：Claude Opus · 高" with write-back & restore buttons.
    fireEvent.click(leadOverrideBtn)
    const leadPopover = screen.getByRole('dialog', { name: `${zh.ui.modelRoutingRoleDefault}架构师` })
    expect(leadPopover.textContent).toContain('原角色默认：Claude Opus · 高')
    expect(within(leadPopover).getByRole('button', { name: zh.ui.modelRoutingSetAsDefault })).toBeTruthy()
    expect(within(leadPopover).getByRole('button', { name: zh.ui.modelRoutingRestoreDefault })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })

    // One-click "恢复跟随默认" button restores seat-lead directly to claude-opus/high with source='role-default'!
    const restoreBtn = within(leadNode).getByRole('button', {
      name: `总架构师 · ${zh.ui.modelRoutingRestoreDefault}`,
    })
    fireEvent.click(restoreBtn)
    expect(leadNode.getAttribute('data-source')).toBe('role-default')
    expect(within(leadNode).queryByRole('button', { name: zh.ui.modelRoutingOverrideBadge })).toBeNull()
    expect(within(leadNode).getByRole('button', { name: zh.ui.modelRoutingDefaultAction })).toBeTruthy()

    // Following-default seat 前端小王 opens RoleDefaultPopover via its hover "默认" micro-button.
    const devNode = getSeatNode('seat-dev')
    fireEvent.click(within(devNode).getByRole('button', { name: zh.ui.modelRoutingDefaultAction }))
    const devPopover = screen.getByRole('dialog', { name: `${zh.ui.modelRoutingRoleDefault}前端开发` })
    expect(devPopover.textContent).toContain('原角色默认：DeepSeek Chat · 中')
    fireEvent.change(within(devPopover).getByLabelText(zh.ui.modelRoutingDefaultModelSelect), {
      target: { value: 'anthropic\0claude-opus' },
    })
    const defaultEffortGroup = within(devPopover).getByRole('group', { name: zh.ui.modelRoutingDefaultEffort })
    fireEvent.click(within(defaultEffortGroup).getByRole('button', { name: '中' }))
    // Undo button appears; verify Escape closes popover while keeping the staged edit.
    expect(within(devPopover).getByRole('button', { name: zh.ui.modelRoutingCancelSetDefault })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: new RegExp(`^${zh.ui.modelRoutingRoleDefault}`) })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-lead',
        generation: 1,
        selection: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        source: 'role-default',
      },
    ])
    expect(savedDocs).toHaveLength(1)
    expect(savedDocs[0].roleId).toBe('dev')
    expect(savedDocs[0].expectedHash).toBe('a'.repeat(64))
    expect(savedDocs[0].text).toContain('provider: anthropic')
    expect(savedDocs[0].text).toContain('model: claude-opus')
    expect(savedDocs[0].text).toContain('reasoningEffort: medium')
    expect(onApplied).toHaveBeenCalledWith(true)
  })

  it('supports saving, applying (live preview), and deleting model presets via the top-bar presets popover', async () => {
    const initialPresets: ModelPreset[] = [
      {
        id: 'preset-sprint',
        name: '冲刺满血',
        roleModels: {
          architect: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
          dev: { provider: 'google', model: 'gemini-flash' },
        },
        updatedAt: '2026-01-05T00:00:00Z',
      },
    ]

    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return initialPresets
      if (method === 'saveModelPreset') {
        return {
          id: 'preset-saved',
          name: String(input.name),
          roleModels: input.roleModels as ModelPreset['roleModels'],
          updatedAt: '2026-01-06T00:00:00Z',
        } satisfies ModelPreset
      }
      if (method === 'deleteModelPreset') return { deleted: true }
      if (method === 'selectSeatModel') return { ...teamA.seats[0], seatId: input.seatId }
      return []
    })

    const { close } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    // 1. Open Presets popover and preview-apply "冲刺满血".
    const popover = openPresetsPopover()
    expect(within(popover).getByText('冲刺满血')).toBeTruthy()
    fireEvent.click(popover.querySelector<HTMLButtonElement>('.rt-canvas-preset-apply')!)

    // Status notice confirms preview applied (2 seats matched: architect -> opus/high, dev -> gemini-flash).
    expect(screen.getByRole('alert').textContent).toContain('冲刺满血')
    expect(getSeatNode('seat-lead').getAttribute('data-source')).toBe('role-default')
    expect(getSeatNode('seat-dev').getAttribute('data-source')).toBe('override')

    // 2. Save current lineup as a new preset.
    const popover2 = openPresetsPopover()
    const input = within(popover2).getByPlaceholderText(zh.ui.modelRoutingPresetNamePlaceholder)
    fireEvent.change(input, { target: { value: '日常省钱' } })
    fireEvent.click(within(popover2).getByRole('button', { name: zh.ui.modelRoutingPresetSave }))

    await within(popover2).findByText('日常省钱')
    expect(call).toHaveBeenCalledWith('saveModelPreset', {
      name: '日常省钱',
      defaultModel: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
      roleModels: {
        architect: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        mgr: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        dev: { provider: 'google', model: 'gemini-flash' },
      },
    })

    // 3. Delete the original preset.
    fireEvent.click(
      within(popover2).getByRole('button', { name: `${zh.ui.modelRoutingPresetDelete} · 冲刺满血` }),
    )
    await waitFor(() => expect(within(popover2).queryByText('冲刺满血')).toBeNull())
    expect(call).toHaveBeenCalledWith('deleteModelPreset', { id: 'preset-sprint' })

    // 4. Apply the preset previewed changes to seats.
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-lead',
        generation: 1,
        selection: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        source: 'role-default',
      },
      {
        seatId: 'seat-dev',
        generation: 1,
        selection: { provider: 'google', model: 'gemini-flash' },
        source: 'override',
      },
    ])
  })
})

describe('ModelRoutingModal Tab 2: all role defaults & transparent follower sync', () => {
  const rolesWithUnassigned: RoleChoice[] = [
    ...roles,
    {
      id: 'qa',
      name: '测试审查',
      revision: 1,
      defaultModel: undefined,
    },
  ]

  const sampleFollowers: RoleFollowerEntry[] = [
    {
      runId: 'team-a',
      teamTitle: '核心开发组',
      seatId: 'seat-dev',
      displayName: '前端小王',
      roleId: 'dev',
      generation: 1,
      modelSource: 'role-default',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
      editable: true,
    },
    {
      runId: 'team-b',
      teamTitle: '增长项目组',
      seatId: 'seat-b-dev',
      displayName: '增长前端',
      roleId: 'dev',
      generation: 2,
      modelSource: 'role-default',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
      editable: true,
    },
    {
      runId: 'team-c',
      teamTitle: '实验项目组',
      seatId: 'seat-c-dev-override',
      displayName: '实验前端',
      roleId: 'dev',
      generation: 1,
      modelSource: 'override',
      selection: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
      editable: true,
    },
    {
      runId: 'team-legacy',
      teamTitle: '旧版团队',
      seatId: 'seat-legacy-lead',
      displayName: '旧版队长',
      roleId: 'dev',
      generation: 1,
      modelSource: 'role-default',
      selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
      editable: false,
    },
  ]

  it('displays unassigned roles and follower/override stats, and syncs ONLY editable role-default followers when checked', async () => {
    const savedDocs: Array<{ roleId: string; text: string }> = []
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return sampleFollowers
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamA.seats[0], seatId: input.seatId }
      if (method === 'readDocument') {
        const roleId = String(input.roleId)
        return {
          text: serializeMarkdown(
            { id: roleId, name: roleId === 'qa' ? '测试审查' : '前端开发' } as RoleMeta,
            '角色正文。',
          ),
          hash: 'h'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        savedDocs.push(input as { roleId: string; text: string })
        return { ok: true, hash: 'n'.repeat(64), status: { roleId: input.roleId, publishedRevision: 5, error: null } }
      }
      return []
    })

    const { close, onApplied } = mountModal(call, { roles: rolesWithUnassigned })
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    // Switch to Tab 2 ("全部角色默认").
    fireEvent.click(screen.getByRole('tab', { name: zh.ui.modelRoutingTabDefaults }))

    // Unassigned role ("测试审查") sits inside .rt-unassigned-group.
    const unassignedGroup = document.querySelector<HTMLElement>('.rt-unassigned-group')!
    expect(unassignedGroup).toBeTruthy()
    expect(within(unassignedGroup).getByText('测试审查')).toBeTruthy()
    expect(within(unassignedGroup).getByText(zh.ui.modelRoutingFollowersNone)).toBeTruthy()

    // dev role card shows 2 editable role-default follower teams (skipping non-editable legacy leader) + 1 override, matching the sync bar.
    const devCard = getRoleDefaultNode('dev')
    expect(devCard.textContent).toContain(zh.ui.modelRoutingFollowersCount.replace('{n}', '2'))
    expect(devCard.textContent).toContain(zh.ui.modelRoutingFollowersOverridden.replace('{n}', '1'))

    // Add Gemini Flash lane and wire both 前端开发 (dev) and 测试审查 (qa) to it.
    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    clickRoleDefault('dev')
    clickRoleDefault('qa')
    clickModel(flashNode)

    // Transparent follower sync bar appears with exact counts & override-unaffected note.
    const syncBar = document.querySelector<HTMLElement>('.rt-defaults-sync-bar')!
    expect(syncBar).toBeTruthy()
    expect(syncBar.textContent).toContain(zh.ui.modelRoutingDefaultsUpdateCount.replace('{n}', '2'))
    expect(syncBar.textContent).toContain('核心开发组、增长项目组')
    expect(syncBar.textContent).toContain(zh.ui.modelRoutingOverriddenUnaffected.replace('{n}', '1'))
    const syncCheckbox = within(syncBar).getByRole<HTMLInputElement>('checkbox')
    expect(syncCheckbox.checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    // Both role docs saved.
    expect(savedDocs.map((d) => d.roleId).sort()).toEqual(['dev', 'qa'])
    // ONLY editable role-default followers (seat-dev, seat-b-dev) are updated; override & legacy non-editable are skipped!
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-dev',
        generation: 1,
        selection: { provider: 'google', model: 'gemini-flash' },
        source: 'role-default',
      },
      {
        seatId: 'seat-b-dev',
        generation: 2,
        selection: { provider: 'google', model: 'gemini-flash' },
        source: 'role-default',
      },
    ])
    expect(onApplied).toHaveBeenCalledWith(true)
  })

  it('saves only role documents with zero selectSeatModel calls when follower sync checkbox is unchecked', async () => {
    const savedDocs: Array<{ roleId: string; text: string }> = []
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return sampleFollowers
      if (method === 'listModelPresets') return []
      if (method === 'readDocument') {
        return {
          text: serializeMarkdown(
            {
              id: 'dev',
              name: '前端开发',
              defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
            } as RoleMeta,
            '正文',
          ),
          hash: 'f'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        savedDocs.push(input as { roleId: string; text: string })
        return { ok: true, hash: 'g'.repeat(64), status: { roleId: input.roleId, publishedRevision: 6, error: null } }
      }
      return []
    })

    const { close, onApplied } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)
    fireEvent.click(screen.getByRole('tab', { name: zh.ui.modelRoutingTabDefaults }))

    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    clickRoleDefault('dev')
    clickModel(flashNode)

    const syncBar = document.querySelector<HTMLElement>('.rt-defaults-sync-bar')!
    const syncCheckbox = within(syncBar).getByRole<HTMLInputElement>('checkbox')
    fireEvent.click(syncCheckbox)
    expect(syncCheckbox.checked).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(savedDocs.map((d) => d.roleId)).toEqual(['dev'])
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel')).toHaveLength(0)
    expect(onApplied).toHaveBeenCalledWith(true)
  })
})

describe('ModelRoutingModal boundaries, error recovery, and effort controls', () => {
  it('switches an entire model node via compact effort dropdown and highlights default when reasoningEffort is undefined', async () => {
    const teamWithUndefinedEffort: Team = {
      engine: 'federated-roots-v1',
      run: runA,
      seats: [
        makeSeat({
          seatId: 'seat-lead',
          parentSeatId: null,
          roleId: 'architect',
          displayName: '总架构师',
          modelSource: 'override',
          selection: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
        makeSeat({
          seatId: 'seat-mgr',
          parentSeatId: 'seat-lead',
          roleId: 'mgr',
          displayName: '研发主管',
          modelSource: 'override',
          selection: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
        makeSeat({
          seatId: 'seat-dev',
          parentSeatId: 'seat-mgr',
          roleId: 'dev',
          displayName: '前端小王',
          modelSource: 'override',
          selection: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
      ],
    }
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamWithUndefinedEffort
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamWithUndefinedEffort.seats[0], seatId: input.seatId }
      return []
    })

    const { close } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    const modelNodes = getModelNodes()
    expect(modelNodes).toHaveLength(1)
    const node = modelNodes[0]

    // Collapsed by default: compact single-value trigger only, no expanded listbox or spread segmented pills.
    expect(within(node).queryByRole('group', { name: zh.ui.effort })).toBeNull()
    expect(within(node).queryByRole('listbox', { name: zh.ui.effort })).toBeNull()
    const trigger = within(node).getByRole('button', { name: zh.ui.effort })
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.textContent).toContain(zh.ui.modelDefault)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.ui.modelRoutingApply }).disabled).toBe(true)

    // Open dropdown -> modelDefault option is selected; pick 高 -> menu closes and all 3 seats update.
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu1 = within(node).getByRole('listbox', { name: zh.ui.effort })
    expect(within(menu1).getByRole('option', { name: zh.ui.modelDefault }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(within(menu1).getByRole('option', { name: '高' }))
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(within(node).queryByRole('listbox', { name: zh.ui.effort })).toBeNull()
    expect(trigger.textContent).toContain('高')
    expect(screen.getByText(zh.ui.modelRoutingSummaryCurrent.replace('{n}', '3'))).toBeTruthy()

    // Re-open and pick 默认 -> returns to 0 changes.
    fireEvent.click(trigger)
    const menu2 = within(node).getByRole('listbox', { name: zh.ui.effort })
    expect(within(menu2).getByRole('option', { name: '高' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(within(menu2).getByRole('option', { name: zh.ui.modelDefault }))
    expect(screen.getByText(zh.ui.modelRoutingHint)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.ui.modelRoutingApply }).disabled).toBe(true)

    // Re-open, pick 低, and apply.
    fireEvent.click(trigger)
    fireEvent.click(within(within(node).getByRole('listbox', { name: zh.ui.effort })).getByRole('option', { name: '低' }))
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      { seatId: 'seat-lead', generation: 1, selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }, source: 'override' },
      { seatId: 'seat-mgr', generation: 1, selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }, source: 'override' },
      { seatId: 'seat-dev', generation: 1, selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }, source: 'override' },
    ])
  })

  it('keeps 7-effort long-name models collapsed on model cards and auto-switches popovers to dropdown', async () => {
    const sevenEffortModel: CatalogModelEntry = {
      provider: 'openai-codex',
      model: 'gpt-6.1-terra',
      name: 'GPT-6.1 Terra',
      defaultEffort: 'medium',
      efforts: [
        { id: 'minimal', name: 'Minimal' },
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra High' },
        { id: 'parallel', name: 'Parallel (xhigh)' },
        { id: 'ultra', name: 'Ultra (DSH parallel · xhigh)' },
      ],
    }
    const richCatalog: CatalogModelEntry[] = [...catalog, sevenEffortModel]
    const terraTeam: Team = {
      engine: 'federated-roots-v1',
      run: runA,
      seats: [
        makeSeat({
          seatId: 'seat-lead',
          parentSeatId: null,
          roleId: 'architect',
          displayName: '总架构师',
          modelSource: 'override',
          selection: { provider: 'openai-codex', model: 'gpt-6.1-terra', reasoningEffort: 'medium' },
        }),
        makeSeat({
          seatId: 'seat-dev',
          parentSeatId: 'seat-lead',
          roleId: 'dev',
          displayName: '前端小王',
          modelSource: 'role-default',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
      ],
    }

    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return terraTeam
      if (method === 'seatModels') return richCatalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...terraTeam.seats[0], seatId: input.seatId }
      return []
    })

    const { close } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    const [terraNode] = getModelNodes()
    // 1. Default collapsed state: does NOT spread all 7 efforts onto the model card.
    expect(within(terraNode).queryByRole('group', { name: zh.ui.effort })).toBeNull()
    expect(within(terraNode).queryByRole('listbox', { name: zh.ui.effort })).toBeNull()
    expect(within(terraNode).queryByText('Ultra (DSH parallel · xhigh)')).toBeNull()
    expect(within(terraNode).queryByText('Minimal')).toBeNull()
    const trigger = within(terraNode).getByRole('button', { name: zh.ui.effort })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.textContent).toContain('Medium')

    // 2. Click current effort trigger -> expands listbox with all 7 efforts + modelDefault, switch to Ultra (DSH parallel · xhigh).
    fireEvent.click(trigger)
    const menu = within(terraNode).getByRole('listbox', { name: zh.ui.effort })
    expect(within(menu).getAllByRole('option')).toHaveLength(8)
    expect(within(menu).getByRole('option', { name: 'Medium' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(within(menu).getByRole('option', { name: 'Ultra (DSH parallel · xhigh)' }))

    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(within(terraNode).queryByRole('listbox', { name: zh.ui.effort })).toBeNull()
    expect(trigger.textContent).toContain('Ultra (DSH parallel · xhigh)')

    // 3. Inside NewModelPickerPopover, picking the 7-effort long-name model auto-switches from segmented pills to dropdown!
    fireEvent.click(getNewModelDropzone())
    const picker = screen.getByRole('dialog', { name: zh.ui.modelRoutingNewModelDrop })
    fireEvent.click(within(picker).getByRole('option', { name: 'GPT-6.1 Terra' }))
    expect(within(picker).queryByRole('group', { name: zh.ui.effort })).toBeNull()
    const pickerEffortTrigger = within(picker).getByRole('button', { name: zh.ui.effort })
    expect(pickerEffortTrigger.getAttribute('aria-haspopup')).toBe('listbox')
    expect(pickerEffortTrigger.textContent).toContain('Medium')
    fireEvent.click(pickerEffortTrigger)
    fireEvent.click(
      within(within(picker).getByRole('listbox', { name: zh.ui.effort })).getByRole('option', {
        name: 'Parallel (xhigh)',
      }),
    )
    expect(pickerEffortTrigger.textContent).toContain('Parallel (xhigh)')
    fireEvent.click(within(picker).getByRole('button', { name: zh.ui.cancel }))

    // 4. Apply commits seat-lead with reasoningEffort: 'ultra'.
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-lead',
        generation: 1,
        selection: { provider: 'openai-codex', model: 'gpt-6.1-terra', reasoningEffort: 'ultra' },
        source: 'override',
      },
    ])
  })

  it('protects legacy leader seat as read-only against click, marquee, and reverse-wire while allowing member edits', async () => {
    const legacyRun: Run = {
      ...runA,
      runId: 'team-legacy-ui',
      title: '旧版直属队',
      engine: 'native-tree-v1',
      leaderSeatId: 'leg-lead',
    }
    const legacyTeam: Team = {
      engine: 'native-tree-v1',
      run: legacyRun,
      seats: [
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'leg-lead',
          parentSeatId: null,
          roleId: 'architect',
          displayName: '旧版总队',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
        makeSeat({
          runId: legacyRun.runId,
          seatId: 'leg-worker',
          parentSeatId: 'leg-lead',
          roleId: 'dev',
          displayName: '旧版执行者',
          selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        }),
      ],
    }
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return legacyTeam
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...legacyTeam.seats[1], seatId: input.seatId }
      return []
    })

    const { close } = mountModal(call, { run: legacyRun })
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    const leadNode = getSeatNode('leg-lead')
    const workerNode = getSeatNode('leg-worker')
    expect(leadNode.getAttribute('data-readonly')).toBe('true')
    expect(within(leadNode).getByLabelText(zh.ui.modelRoutingLegacyLeaderHint)).toBeTruthy()

    // Clicking legacy leader does NOT select it.
    clickSeat('leg-lead')
    expect(leadNode.getAttribute('data-selected')).toBeNull()

    // Add Gemini Flash node and try both reverse-wire onto leg-lead and marquee over both cards.
    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    const [defaultNode] = getModelNodes()
    const viewport = document.querySelector<HTMLElement>('.rt-canvas-viewport')!
    const stage = document.querySelector<HTMLElement>('.rt-canvas-stage')!
    mockRect(stage, { left: 0, top: 0, width: 800, height: 480 })
    mockRect(defaultNode, { left: 20, top: 20, width: 220, height: 90 })
    mockRect(flashNode, { left: 20, top: 150, width: 220, height: 90 })
    mockRect(leadNode, { left: 520, top: 20, width: 220, height: 60 })
    mockRect(workerNode, { left: 520, top: 100, width: 220, height: 60 })

    // Reverse wire directly onto leg-lead -> ignored.
    const outPort = flashNode.querySelector<HTMLButtonElement>('.rt-port-out')!
    fireEvent.pointerDown(outPort, { button: 0, clientX: 240, clientY: 195 })
    fireEvent.pointerMove(window, { clientX: 600, clientY: 50 })
    expect(leadNode.getAttribute('data-magnetic')).toBeNull()
    fireEvent.pointerUp(window, { button: 0, clientX: 600, clientY: 50 })
    expect(flashNode.querySelector('.rt-model-node-count')?.textContent).toBe('0')

    // Marquee covering both cards -> selects ONLY leg-worker.
    fireEvent.pointerDown(viewport, { button: 0, clientX: 500, clientY: 10 })
    fireEvent.pointerMove(window, { clientX: 760, clientY: 180 })
    fireEvent.pointerUp(window, { button: 0, clientX: 760, clientY: 180 })
    expect(leadNode.getAttribute('data-selected')).toBeNull()
    expect(workerNode.getAttribute('data-selected')).toBe('true')

    clickModel(flashNode)
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      { seatId: 'leg-worker', generation: 1, selection: { provider: 'google', model: 'gemini-flash' }, source: 'override' },
    ])
  })

  it('refreshes succeeded items on partial failure (seat generation error + document hash conflict) and avoids duplicate writes on retry', async () => {
    let mgrGen = 1
    let mgrDocHash = '1'.repeat(64)
    let mgrSaveAttempts = 0
    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') {
        return {
          ...teamA,
          seats: teamA.seats.map((s) => (s.seatId === 'seat-mgr' ? { ...s, currentGeneration: mgrGen } : s)),
        }
      }
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') {
        if (input.seatId === 'seat-mgr' && input.generation === 1) {
          mgrGen = 2
          throw new Error('Seat generation is unavailable')
        }
        return { ...teamA.seats[0], seatId: input.seatId }
      }
      if (method === 'readDocument') {
        const roleId = String(input.roleId)
        return {
          text: serializeMarkdown(
            {
              id: roleId,
              name: roleId === 'architect' ? '架构师' : '技术主管',
              defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
            } as RoleMeta,
            '正文',
          ),
          hash: roleId === 'mgr' ? mgrDocHash : '0'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        if (input.roleId === 'mgr' && mgrSaveAttempts === 0) {
          mgrSaveAttempts += 1
          mgrDocHash = '2'.repeat(64)
          return { ok: false, code: 'conflict', current: null, proposed: null }
        }
        return { ok: true, hash: '9'.repeat(64), status: { roleId: input.roleId, publishedRevision: 5, error: null } }
      }
      return []
    })

    const { close, onApplied } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    clickSeat('seat-lead')
    clickSeat('seat-mgr')
    clickModel(flashNode)

    const leadPop = openRoleDefaultPopover('seat-lead')
    fireEvent.click(within(leadPop).getByRole('button', { name: zh.ui.modelRoutingSetAsDefault }))
    const mgrPop = openRoleDefaultPopover('seat-mgr')
    fireEvent.click(within(mgrPop).getByRole('button', { name: zh.ui.modelRoutingSetAsDefault }))

    // Attempt 1: seat-lead & architect succeed; seat-mgr fails generation; mgr saveDocument conflicts.
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('研发主管')
    expect(alert.textContent).toContain(zh.ui.conflict)
    expect(close).not.toHaveBeenCalled()
    expect(onApplied).toHaveBeenCalledTimes(1)
    expect(onApplied).toHaveBeenCalledWith(true)

    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === 'getTeam').length).toBeGreaterThanOrEqual(2)
    })
    expect(
      screen.getByText(
        `${zh.ui.modelRoutingSummaryCurrent.replace('{n}', '1')} · ${zh.ui.modelRoutingSummaryDefaults.replace('{n}', '1')}`,
      ),
    ).toBeTruthy()

    call.mockClear()

    // Attempt 2 (retry): ONLY seat-mgr (refreshed generation: 2) and mgr (fresh hash '2'...) are submitted!
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-mgr',
        generation: 2,
        selection: { provider: 'google', model: 'gemini-flash' },
        source: 'role-default',
      },
    ])
    expect(call.mock.calls.filter(([m]) => m === 'saveDocument').map(([, p]) => p)).toEqual([
      expect.objectContaining({ roleId: 'mgr', expectedHash: '2'.repeat(64) }),
    ])
    expect(onApplied).toHaveBeenCalledTimes(2)
  })

  it('does not re-save an already-saved role document when retrying a failed Tab 2 follower sync', async () => {
    let followerGen = 1
    const followersState: RoleFollowerEntry[] = [
      {
        runId: 'team-b',
        teamTitle: '增长项目组',
        seatId: 'seat-b-dev',
        displayName: '增长前端',
        roleId: 'dev',
        generation: 1,
        modelSource: 'role-default',
        selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
        editable: true,
      },
    ]

    const call = vi.fn(async (method: string, input: Record<string, unknown>) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') {
        return followersState.map((f) => ({ ...f, generation: followerGen }))
      }
      if (method === 'listModelPresets') return []
      if (method === 'readDocument') {
        return {
          text: serializeMarkdown({ id: 'dev', name: '前端开发' } as RoleMeta, '正文'),
          hash: 'h'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        return { ok: true, hash: 'n'.repeat(64), status: { roleId: 'dev', publishedRevision: 6, error: null } }
      }
      if (method === 'selectSeatModel') {
        if (input.seatId === 'seat-b-dev' && input.generation === 1) {
          followerGen = 2
          throw new Error('Seat generation is unavailable')
        }
        return { ...teamB.seats[1], seatId: input.seatId }
      }
      return []
    })

    const { close, onApplied } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)
    fireEvent.click(screen.getByRole('tab', { name: zh.ui.modelRoutingTabDefaults }))

    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    clickRoleDefault('dev')
    clickModel(flashNode)

    // Attempt 1: saveDocument succeeds, follower seat-b-dev fails generation 1 -> refreshed to gen 2.
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('增长前端')
    expect(close).not.toHaveBeenCalled()
    expect(onApplied).toHaveBeenCalledWith(true)

    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === 'roleDefaultFollowers').length).toBeGreaterThanOrEqual(2)
    })

    call.mockClear()

    // Attempt 2: ONLY follower seat-b-dev (generation 2) is retried — saveDocument is NOT called again!
    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))

    expect(call.mock.calls.filter(([m]) => m === 'saveDocument')).toHaveLength(0)
    expect(call.mock.calls.filter(([m]) => m === 'selectSeatModel').map(([, p]) => p)).toEqual([
      {
        seatId: 'seat-b-dev',
        generation: 2,
        selection: { provider: 'google', model: 'gemini-flash' },
        source: 'role-default',
      },
    ])
  })

  it('does not invoke onApplied when all seat updates fail', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'getTeam') return teamA
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') throw new Error('Model or reasoning effort is unavailable')
      return []
    })

    const { close, onApplied } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)

    const flashNode = addNewModelLaneViaDropzone('Gemini Flash')
    clickSeat('seat-dev')
    clickModel(flashNode)

    fireEvent.click(screen.getByRole('button', { name: zh.ui.modelRoutingApply }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('前端小王')
    expect(close).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('freezes initialEffective across background roles catalog refreshes so inherited seats do not drift', async () => {
    const inheritedTeam: Team = {
      engine: 'federated-roots-v1',
      run: runA,
      seats: [
        makeSeat({
          seatId: 'seat-lead',
          parentSeatId: null,
          roleId: 'architect',
          displayName: '总架构师',
          selection: undefined,
        }),
      ],
    }
    const call = vi.fn(async (method: string) => {
      if (method === 'getTeam') return inheritedTeam
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      return []
    })

    const { view, ui } = mountModal(call)
    await screen.findByLabelText(zh.ui.modelRoutingMembers)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.ui.modelRoutingApply }).disabled).toBe(true)

    const updatedRoles: RoleChoice[] = roles.map((r) =>
      r.id === 'architect'
        ? { ...r, revision: 3, defaultModel: { provider: 'google', model: 'gemini-flash' } }
        : r,
    )
    view.rerender(
      <Client.Provider value={ui}>
        <ModelRoutingModal run={runA} activeRuns={[runA]} roles={updatedRoles} close={vi.fn()} onApplied={vi.fn()} />
      </Client.Provider>,
    )

    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.ui.modelRoutingApply }).disabled).toBe(true)
  })
})

describe('Workbench three-dot menu E2E integration', () => {
  it('opens ModelRoutingModal for an unselected active team without switching teams, hides it on archived teams, and refreshes on apply', async () => {
    vi.spyOn(sessionPane, 'SessionPane').mockImplementation(() => <div data-testid="mock-session-pane" />)
    rememberNavigation('team', runA.runId)

    const archivedRun: Run = {
      runId: 'team-archived',
      title: '历史归档组',
      status: 'archived',
      engine: 'federated-roots-v1',
      rootSessionId: 'rt-root-arch',
      leaderSeatId: 'arch-lead',
      workspaceCwd: '/workspace/arch',
      createdAt: '2025-12-01T00:00:00Z',
    }

    const federationFor = (team: Team): FederatedTeamDetail =>
      ({
        run: team.run,
        meta: { status: team.run.status },
        seats: team.seats,
        briefs: [],
        tasks: { revision: 1, tasks: [] },
        schedules: [],
        busySeatIds: [],
        pendingApprovalSeatIds: [],
      }) as unknown as FederatedTeamDetail

    const call = vi.fn(async (method: string, input?: Record<string, unknown>) => {
      if (method === 'listTeams') return [runA, runB, archivedRun]
      if (method === 'getTeam') return input?.runId === runB.runId ? teamB : teamA
      if (method === 'getFederatedTeam') return federationFor(input?.runId === runB.runId ? teamB : teamA)
      if (method === 'seatModels') return catalog
      if (method === 'roleDefaultFollowers') return []
      if (method === 'listModelPresets') return []
      if (method === 'selectSeatModel') return { ...teamB.seats[1], seatId: input?.seatId }
      if (method === 'readDocument') {
        return {
          text: serializeMarkdown(
            {
              id: 'dev',
              name: '前端开发',
              defaultModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
            } as RoleMeta,
            '正文',
          ),
          hash: 'c'.repeat(64),
        }
      }
      if (method === 'saveDocument') {
        return { ok: true, hash: 'd'.repeat(64), status: { roleId: input?.roleId, publishedRevision: 4, error: null } }
      }
      return []
    })

    const onRolesChanged = vi.fn()
    const ui = {
      call,
      t,
      language: 'zh',
      retain: vi.fn(),
    } as unknown as Ui

    render(
      <Client.Provider value={ui}>
        <Workbench roles={roles} onRolesChanged={onRolesChanged} />
      </Client.Provider>,
    )

    const teamABtn = await screen.findByRole('button', { name: '核心开发组' })
    expect(teamABtn.getAttribute('aria-current')).toBe('page')
    const teamBBtn = screen.getByRole('button', { name: '增长项目组' })
    expect(teamBBtn.getAttribute('aria-current')).toBeNull()

    // 1. Archived team three-dot menu MUST NOT show "模型分配".
    fireEvent.click(screen.getByText(zh.ui.archive))
    const archivedMoreBtn = screen.getByRole('button', { name: `${zh.ui.moreActions} · 历史归档组` })
    fireEvent.click(archivedMoreBtn)
    const archivedMenu = screen.getByRole('menu')
    expect(within(archivedMenu).queryByRole('menuitem', { name: zh.ui.assignModels })).toBeNull()
    fireEvent.click(archivedMoreBtn)

    // 2. Open three-dot menu on UNSELECTED active Team B ("增长项目组") and click "模型分配".
    const teamBMoreBtn = screen.getByRole('button', { name: `${zh.ui.moreActions} · 增长项目组` })
    fireEvent.click(teamBMoreBtn)
    const teamBMenu = screen.getByRole('menu')
    fireEvent.click(within(teamBMenu).getByRole('menuitem', { name: zh.ui.assignModels }))

    await screen.findByLabelText(zh.ui.modelRoutingMembers)
    const dialog = screen.getByRole('dialog', { name: `${zh.ui.modelRoutingTitle} · 增长项目组` })
    expect(teamABtn.getAttribute('aria-current')).toBe('page')
    expect(teamBBtn.getAttribute('aria-current')).toBeNull()

    // Edit Team B's "增长前端" via floating role-default popover, then apply.
    const devPopover = openRoleDefaultPopover('seat-b-dev')
    fireEvent.change(within(devPopover).getByLabelText(zh.ui.modelRoutingDefaultModelSelect), {
      target: { value: 'google\0gemini-flash' },
    })

    const listTeamsBefore = call.mock.calls.filter(([m]) => m === 'listTeams').length
    const teamAGetBefore = call.mock.calls.filter(
      ([m, p]) => m === 'getTeam' && (p as { runId?: string } | undefined)?.runId === runA.runId,
    ).length

    fireEvent.click(within(dialog).getByRole('button', { name: zh.ui.modelRoutingApply }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: `${zh.ui.modelRoutingTitle} · 增长项目组` })).toBeNull(),
    )

    expect(teamABtn.getAttribute('aria-current')).toBe('page')
    expect(onRolesChanged).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === 'listTeams').length).toBeGreaterThan(listTeamsBefore)
      expect(
        call.mock.calls.filter(
          ([m, p]) => m === 'getTeam' && (p as { runId?: string } | undefined)?.runId === runA.runId,
        ).length,
      ).toBeGreaterThan(teamAGetBefore)
    })
  })
})
