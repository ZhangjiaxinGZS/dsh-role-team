import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  resolveSeatModelSource,
  roleMeta,
  type ModelChoice,
  type ModelPreset,
  type ModelSource,
  type RoleMeta,
} from '../../shared/index.js'
import { parseMarkdown, serializeMarkdown } from '../../shared/markdown.js'
import { orderSeatsInTree } from '../org-tree/model.js'
import type { RoleChoice } from '../team-setup/copy-lineup.js'
import {
  Modal,
  Notice,
  friendlyError,
  useAction,
  useLoad,
  useUi,
  type Labels,
  type Run,
  type Seat,
  type Team,
} from '../ui.js'

export type CatalogModelEntry = {
  provider: string
  model: string
  name: string
  defaultEffort?: string
  efforts: { id: string; name: string }[]
  isDefault?: boolean
}

export type ModelLane = {
  id: string
  selection: ModelChoice
}

export type SeatModelUpdate = {
  runId: string
  teamTitle: string
  seatId: string
  displayName: string
  generation: number
  selection: ModelChoice
  source?: ModelSource
}

export type RoleDefaultUpdate = {
  roleId: string
  roleName: string
  selection: ModelChoice
}

export type RoleFollowerEntry = {
  runId: string
  teamTitle: string
  seatId: string
  displayName: string
  roleId: string
  generation: number
  modelSource: ModelSource
  selection?: ModelChoice
  editable: boolean
}

export type RoutingPlan = {
  seatUpdates: SeatModelUpdate[]
  roleDefaultUpdates: RoleDefaultUpdate[]
  ambiguousCrossTeamRoles: string[]
  ambiguousDefaultRoles: string[]
}

export type OrgCanvasBlock =
  | { kind: 'seat'; seat: Seat }
  | { kind: 'group'; manager: Seat; seats: Seat[] }

const ACCENT_COLORS = ['#2563eb', '#059669', '#7c3aed', '#d97706', '#0891b2'] as const
const NEW_MODEL_TARGET = '__new_model__'

type ActiveTab = 'team' | 'defaults'
type Point = { x: number; y: number }

type CanvasGeometry = {
  width: number
  height: number
  modelPorts: Record<string, Point>
  rolePorts: Record<string, Point>
}

type WireDragState =
  | {
      kind: 'items-to-model'
      itemIds: string[]
      ghostLabel: string
      cursorX: number
      cursorY: number
      snappedLaneId: string | null
    }
  | {
      kind: 'model-to-item'
      laneId: string
      cursorX: number
      cursorY: number
      snappedItemId: string | null
    }

type MarqueeRect = {
  x: number
  y: number
  width: number
  height: number
}

function accentColorFor(index: number): string {
  return ACCENT_COLORS[index % ACCENT_COLORS.length]
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.abs(x2 - x1)
  const offset = Math.max(44, Math.min(dx * 0.48, 150))
  return `M ${x1} ${y1} C ${x1 + offset} ${y1}, ${x2 - offset} ${y2}, ${x2} ${y2}`
}

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
}

function pointInRect(x: number, y: number, rect: DOMRect, pad = 6): boolean {
  return (
    x >= rect.left - pad &&
    x <= rect.right + pad &&
    y >= rect.top - pad &&
    y <= rect.bottom + pad
  )
}

export function modelPairKey(provider: string, model: string): string {
  return `${provider}\0${model}`
}

export function selectionKey(selection?: ModelChoice): string {
  if (!selection) return ''
  return `${selection.provider}\0${selection.model}\0${selection.reasoningEffort ?? ''}`
}

export function sameSelection(a?: ModelChoice, b?: ModelChoice): boolean {
  return (
    a?.provider === b?.provider &&
    a?.model === b?.model &&
    (a?.reasoningEffort ?? undefined) === (b?.reasoningEffort ?? undefined)
  )
}

export function normalizeSelection(
  selection: ModelChoice,
  catalog: readonly CatalogModelEntry[],
): ModelChoice {
  const entry = catalog.find((m) => m.provider === selection.provider && m.model === selection.model)
  const effort = selection.reasoningEffort?.trim() || undefined
  if (!entry) {
    return {
      provider: selection.provider,
      model: selection.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    }
  }
  const validEffort =
    effort && entry.efforts.some((e) => e.id === effort) ? effort : undefined
  return {
    provider: entry.provider,
    model: entry.model,
    ...(validEffort ? { reasoningEffort: validEffort } : {}),
  }
}

export function isSelectionAvailable(
  selection: ModelChoice | undefined,
  catalog: readonly CatalogModelEntry[],
): boolean {
  if (!selection) return false
  const entry = catalog.find((m) => m.provider === selection.provider && m.model === selection.model)
  if (!entry) return false
  if (selection.reasoningEffort && !entry.efforts.some((e) => e.id === selection.reasoningEffort)) {
    return false
  }
  return true
}

export function resolveHostDefaultModel(catalog: readonly CatalogModelEntry[]): ModelChoice | undefined {
  const entry = catalog.find((m) => m.isDefault) ?? catalog[0]
  if (!entry) return undefined
  const effort =
    entry.defaultEffort && entry.efforts.some((e) => e.id === entry.defaultEffort)
      ? entry.defaultEffort
      : undefined
  return {
    provider: entry.provider,
    model: entry.model,
    ...(effort ? { reasoningEffort: effort } : {}),
  }
}

export function formatModelChoice(
  selection: ModelChoice | undefined,
  catalog: readonly CatalogModelEntry[],
  t: (key: Labels) => string,
): string {
  if (!selection) return t('modelRoutingUnset')
  const entry = catalog.find((m) => m.provider === selection.provider && m.model === selection.model)
  const modelName = entry?.name ?? `${selection.provider} / ${selection.model}`
  if (!selection.reasoningEffort) return modelName
  const effortName =
    entry?.efforts.find((e) => e.id === selection.reasoningEffort)?.name ?? selection.reasoningEffort
  return `${modelName} · ${effortName}`
}

function isLiveActiveSeat(seat: Seat): boolean {
  return seat.status === 'active' && !seat.removedAt && !seat.removing && !seat.joining
}

function canEditSeatModel(team: Team, seat: Seat): boolean {
  if (team.run.status !== 'active') return false
  if (!isLiveActiveSeat(seat)) return false
  const federated = (team.engine ?? team.run.engine) === 'federated-roots-v1'
  if (!federated && !seat.parentSeatId) return false
  return true
}

export function computeModelRoutingPlan(params: {
  sourceTeam: Team
  sourceTeamTitle: string
  activeSeats: readonly Seat[]
  draftBySeatId: Readonly<Record<string, ModelChoice | undefined>>
  initialEffectiveBySeatId: Readonly<Record<string, ModelChoice | undefined>>
  includeSourceTeam: boolean
  extraTeams: readonly { runId: string; title: string; team: Team }[]
  rolesById: ReadonlyMap<string, RoleChoice>
  inlineRoleDefaults: Readonly<Record<string, ModelChoice | undefined>>
  syncAllRoleDefaults: boolean
  catalog: readonly CatalogModelEntry[]
}): RoutingPlan {
  const {
    sourceTeam,
    sourceTeamTitle,
    activeSeats,
    draftBySeatId,
    initialEffectiveBySeatId,
    includeSourceTeam,
    extraTeams,
    rolesById,
    inlineRoleDefaults,
    syncAllRoleDefaults,
    catalog,
  } = params

  const seatUpdates: SeatModelUpdate[] = []
  const changedSourceSeats: { seat: Seat; selection: ModelChoice }[] = []

  for (const seat of activeSeats) {
    if (!canEditSeatModel(sourceTeam, seat)) continue
    const draft = draftBySeatId[seat.seatId]
    const initial = initialEffectiveBySeatId[seat.seatId]
    if (!draft || sameSelection(draft, initial)) continue
    if (!isSelectionAvailable(draft, catalog)) continue
    changedSourceSeats.push({ seat, selection: draft })
    if (includeSourceTeam) {
      seatUpdates.push({
        runId: sourceTeam.run.runId,
        teamTitle: sourceTeamTitle,
        seatId: seat.seatId,
        displayName: seat.displayName,
        generation: seat.currentGeneration,
        selection: draft,
      })
    }
  }

  const changedRoleTargets = new Map<string, Set<string>>()
  const changedRoleSelection = new Map<string, ModelChoice>()
  for (const { seat, selection } of changedSourceSeats) {
    if (!seat.roleId) continue
    const key = selectionKey(selection)
    const set = changedRoleTargets.get(seat.roleId) ?? new Set<string>()
    set.add(key)
    changedRoleTargets.set(seat.roleId, set)
    if (!changedRoleSelection.has(seat.roleId)) changedRoleSelection.set(seat.roleId, selection)
  }

  const allDraftTargetsByRole = new Map<string, Set<string>>()
  for (const seat of activeSeats) {
    if (!seat.roleId) continue
    const draft = draftBySeatId[seat.seatId]
    if (!draft) continue
    const set = allDraftTargetsByRole.get(seat.roleId) ?? new Set<string>()
    set.add(selectionKey(draft))
    allDraftTargetsByRole.set(seat.roleId, set)
  }

  const unambiguousRoleTarget = new Map<string, ModelChoice>()
  const ambiguousRoleIds = new Set<string>()
  for (const [roleId, selections] of changedRoleTargets) {
    const allForRole = allDraftTargetsByRole.get(roleId)
    if (selections.size > 1 || (allForRole && allForRole.size > 1)) {
      ambiguousRoleIds.add(roleId)
    } else {
      const target = changedRoleSelection.get(roleId)
      if (target) unambiguousRoleTarget.set(roleId, target)
    }
  }

  const roleLabel = (roleId: string) => rolesById.get(roleId)?.name ?? roleId
  const ambiguousCrossTeamRoles: string[] = []
  if (extraTeams.length > 0) {
    const extraTeamRoleIds = new Set<string>()
    for (const extra of extraTeams) {
      for (const seat of extra.team.seats) {
        if (!canEditSeatModel(extra.team, seat) || !seat.roleId) continue
        extraTeamRoleIds.add(seat.roleId)
        const target = unambiguousRoleTarget.get(seat.roleId)
        if (!target) continue
        if (sameSelection(seat.selection, target)) continue
        seatUpdates.push({
          runId: extra.runId,
          teamTitle: extra.title,
          seatId: seat.seatId,
          displayName: seat.displayName,
          generation: seat.currentGeneration,
          selection: target,
        })
      }
    }
    for (const roleId of ambiguousRoleIds) {
      if (extraTeamRoleIds.has(roleId)) ambiguousCrossTeamRoles.push(roleLabel(roleId))
    }
  }

  const roleDefaultMap = new Map<string, ModelChoice>()
  const ambiguousDefaultRoles: string[] = []
  if (syncAllRoleDefaults) {
    for (const [roleId, target] of unambiguousRoleTarget) {
      const role = rolesById.get(roleId)
      if (!role || role.revision === null) continue
      if (!sameSelection(role.defaultModel, target)) {
        roleDefaultMap.set(roleId, target)
      }
    }
    for (const roleId of ambiguousRoleIds) {
      if (!inlineRoleDefaults[roleId]) {
        const role = rolesById.get(roleId)
        if (role && role.revision !== null) ambiguousDefaultRoles.push(roleLabel(roleId))
      }
    }
  }

  for (const [roleId, target] of Object.entries(inlineRoleDefaults)) {
    if (!target || !isSelectionAvailable(target, catalog)) continue
    const role = rolesById.get(roleId)
    if (!role || role.revision === null) continue
    if (sameSelection(role.defaultModel, target)) {
      roleDefaultMap.delete(roleId)
    } else {
      roleDefaultMap.set(roleId, target)
    }
  }

  const roleDefaultUpdates: RoleDefaultUpdate[] = Array.from(roleDefaultMap.entries()).map(
    ([roleId, selection]) => ({
      roleId,
      roleName: roleLabel(roleId),
      selection,
    }),
  )

  return {
    seatUpdates,
    roleDefaultUpdates,
    ambiguousCrossTeamRoles,
    ambiguousDefaultRoles,
  }
}

function buildSeatDepths(seats: readonly Seat[], leaderSeatId: string): Map<string, number> {
  const byId = new Map(seats.map((s) => [s.seatId, s]))
  const depths = new Map<string, number>()
  for (const seat of seats) {
    let depth = 0
    let cur: Seat | undefined = seat
    const seen = new Set<string>()
    while (cur && cur.seatId !== leaderSeatId && cur.parentSeatId && !seen.has(cur.seatId)) {
      seen.add(cur.seatId)
      cur = byId.get(cur.parentSeatId)
      depth += 1
    }
    depths.set(seat.seatId, depth)
  }
  return depths
}

export function buildOrgCanvasBlocks(seats: readonly Seat[], leaderSeatId: string): OrgCanvasBlock[] {
  const byId = new Map(seats.map((s) => [s.seatId, s]))
  const childrenByParent = new Map<string, Seat[]>()
  for (const seat of seats) {
    if (!seat.parentSeatId || !byId.has(seat.parentSeatId)) continue
    const list = childrenByParent.get(seat.parentSeatId) ?? []
    list.push(seat)
    childrenByParent.set(seat.parentSeatId, list)
  }

  const collectDfs = (root: Seat): Seat[] => {
    const out: Seat[] = []
    const visited = new Set<string>()
    const visit = (node: Seat) => {
      if (visited.has(node.seatId)) return
      visited.add(node.seatId)
      out.push(node)
      for (const child of childrenByParent.get(node.seatId) ?? []) visit(child)
    }
    visit(root)
    return out
  }

  const blocks: OrgCanvasBlock[] = []
  const placed = new Set<string>()
  const leader = byId.get(leaderSeatId)

  if (leader) {
    blocks.push({ kind: 'seat', seat: leader })
    placed.add(leader.seatId)
    for (const direct of childrenByParent.get(leader.seatId) ?? []) {
      const subtree = collectDfs(direct)
      if (subtree.length > 1) {
        blocks.push({ kind: 'group', manager: direct, seats: subtree })
      } else {
        blocks.push({ kind: 'seat', seat: direct })
      }
      for (const s of subtree) placed.add(s.seatId)
    }
  }

  for (const seat of seats) {
    if (placed.has(seat.seatId)) continue
    blocks.push({ kind: 'seat', seat })
    placed.add(seat.seatId)
  }

  return blocks
}

function geometryEqual(a: CanvasGeometry, b: CanvasGeometry): boolean {
  if (a.width !== b.width || a.height !== b.height) return false
  const aModelKeys = Object.keys(a.modelPorts)
  const bModelKeys = Object.keys(b.modelPorts)
  if (aModelKeys.length !== bModelKeys.length) return false
  for (const k of aModelKeys) {
    const p1 = a.modelPorts[k]
    const p2 = b.modelPorts[k]
    if (!p2 || p1.x !== p2.x || p1.y !== p2.y) return false
  }
  const aRoleKeys = Object.keys(a.rolePorts)
  const bRoleKeys = Object.keys(b.rolePorts)
  if (aRoleKeys.length !== bRoleKeys.length) return false
  for (const k of aRoleKeys) {
    const p1 = a.rolePorts[k]
    const p2 = b.rolePorts[k]
    if (!p2 || p1.x !== p2.x || p1.y !== p2.y) return false
  }
  return true
}

export interface ModelRoutingModalProps {
  run: Run
  activeRuns: readonly Run[]
  roles: readonly RoleChoice[]
  close: () => void
  onApplied: (updatedRoleDefaults: boolean) => void
}

export function ModelRoutingModal({
  run,
  activeRuns,
  roles,
  close,
  onApplied,
}: ModelRoutingModalProps) {
  const { call, t } = useUi()
  const saveAction = useAction()
  const load = useLoad(`model-routing:${run.runId}`, async () => {
    const [team, models, followers, presets] = await Promise.all([
      call('getTeam', { runId: run.runId }),
      call('seatModels', {}),
      Promise.resolve()
        .then(() => call('roleDefaultFollowers', {}))
        .then((res) => (Array.isArray(res) ? res : []))
        .catch(() => [] as RoleFollowerEntry[]),
      Promise.resolve()
        .then(() => call('listModelPresets', {}))
        .then((res) => (Array.isArray(res) ? res : []))
        .catch(() => [] as ModelPreset[]),
    ])
    return {
      team,
      models: models ?? [],
      followers: followers as RoleFollowerEntry[],
      presets: presets as ModelPreset[],
    }
  })

  if (!load.data) {
    return (
      <Modal title={`${t('modelRoutingTitle')} · ${run.title}`} close={close}>
        {load.error ? (
          <>
            <Notice>{load.error}</Notice>
            <footer>
              <button type="button" onClick={close}>{t('close')}</button>
              <button type="button" className="rt-primary" onClick={load.refresh}>{t('retry')}</button>
            </footer>
          </>
        ) : (
          <p>{t('loading')}</p>
        )}
      </Modal>
    )
  }

  return (
    <ModelRoutingWorkspace
      key={run.runId}
      run={run}
      team={load.data.team}
      catalog={load.data.models}
      initialFollowers={load.data.followers}
      initialPresets={load.data.presets}
      activeRuns={activeRuns}
      roles={roles}
      action={saveAction}
      refreshSource={load.refresh}
      close={close}
      onApplied={onApplied}
    />
  )
}

function ModelRoutingWorkspace({
  run,
  team,
  catalog,
  initialFollowers,
  initialPresets,
  roles,
  action,
  refreshSource,
  close,
  onApplied,
}: {
  run: Run
  team: Team
  catalog: CatalogModelEntry[]
  initialFollowers: RoleFollowerEntry[]
  initialPresets: ModelPreset[]
  activeRuns: readonly Run[]
  roles: readonly RoleChoice[]
  action: ReturnType<typeof useAction>
  refreshSource: () => void
  close: () => void
  onApplied: (updatedRoleDefaults: boolean) => void
}) {
  const { call, t } = useUi()
  const rolesById = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles])
  const publishedRoles = useMemo(() => roles.filter((r) => r.revision !== null), [roles])
  const hostDefault = useMemo(() => resolveHostDefaultModel(catalog), [catalog])

  const activeSeats = useMemo(
    () => orderSeatsInTree(team.seats.filter(isLiveActiveSeat), team.run.leaderSeatId),
    [team.seats, team.run.leaderSeatId],
  )
  const depths = useMemo(
    () => buildSeatDepths(activeSeats, team.run.leaderSeatId),
    [activeSeats, team.run.leaderSeatId],
  )
  const directReportCount = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of activeSeats) {
      if (s.parentSeatId) counts.set(s.parentSeatId, (counts.get(s.parentSeatId) ?? 0) + 1)
    }
    return counts
  }, [activeSeats])
  const orgBlocks = useMemo(
    () => buildOrgCanvasBlocks(activeSeats, team.run.leaderSeatId),
    [activeSeats, team.run.leaderSeatId],
  )

  const initialTeamState = useMemo(() => {
    const initialEffective: Record<string, ModelChoice | undefined> = {}
    const initialSources: Record<string, ModelSource> = {}
    const lanes: ModelLane[] = []
    const laneByKey = new Map<string, string>()
    const seatLane: Record<string, string> = {}
    let seq = 0

    for (const seat of activeSeats) {
      const roleDefault = seat.roleId ? rolesById.get(seat.roleId)?.defaultModel : undefined
      const effective = seat.selection ?? roleDefault ?? hostDefault
      const source = resolveSeatModelSource(seat.modelSource, seat.selection, seat.roleId, roleDefault)
      initialEffective[seat.seatId] = effective
      initialSources[seat.seatId] = source
      if (!effective) continue
      const key = selectionKey(effective)
      let laneId = laneByKey.get(key)
      if (!laneId) {
        laneId = `lane-${++seq}`
        laneByKey.set(key, laneId)
        lanes.push({ id: laneId, selection: effective })
      }
      seatLane[seat.seatId] = laneId
    }

    if (lanes.length === 0 && hostDefault) {
      lanes.push({ id: `lane-${++seq}`, selection: hostDefault })
    }

    return { initialEffective, initialSources, lanes, seatLane, nextSeq: seq }
  }, [activeSeats, rolesById, hostDefault])

  const initialDefaultsState = useMemo(() => {
    const lanes: ModelLane[] = []
    const laneByKey = new Map<string, string>()
    let seq = 0
    for (const role of publishedRoles) {
      const def = role.defaultModel
      if (!def) continue
      const key = selectionKey(def)
      if (!laneByKey.has(key)) {
        const laneId = `dlane-${++seq}`
        laneByKey.set(key, laneId)
        lanes.push({ id: laneId, selection: def })
      }
    }
    return { lanes, nextSeq: seq }
  }, [publishedRoles])

  const laneSeqRef = useRef(initialTeamState.nextSeq)
  const defaultLaneSeqRef = useRef(initialDefaultsState.nextSeq)
  const savedRoleSelectionsRef = useRef(new Map<string, string>())

  const [activeTab, setActiveTab] = useState<ActiveTab>('team')
  // Frozen team baselines so 6s background listRoles polling never drifts inherited seats.
  const [initialEffective, setInitialEffective] = useState<Record<string, ModelChoice | undefined>>(
    () => initialTeamState.initialEffective,
  )
  const [initialSources, setInitialSources] = useState<Record<string, ModelSource>>(
    () => initialTeamState.initialSources,
  )
  const [initialRoleDefaults, setInitialRoleDefaults] = useState<
    Record<string, ModelChoice | undefined>
  >(() => {
    const map: Record<string, ModelChoice | undefined> = {}
    for (const r of publishedRoles) map[r.id] = r.defaultModel
    return map
  })

  const [teamLanes, setTeamLanes] = useState<ModelLane[]>(() => initialTeamState.lanes)
  const [seatLane, setSeatLane] = useState<Record<string, string>>(() => initialTeamState.seatLane)
  const [seatSource, setSeatSource] = useState<Record<string, ModelSource>>(
    () => initialTeamState.initialSources,
  )

  const [defaultLanes, setDefaultLanes] = useState<ModelLane[]>(() => initialDefaultsState.lanes)
  // Shared role-default edits across both Tab 1 popover and Tab 2 canvas.
  const [inlineRoleDefaults, setInlineRoleDefaults] = useState<
    Record<string, ModelChoice | undefined>
  >({})

  const [syncFollowers, setSyncFollowers] = useState(true)
  const [followers, setFollowers] = useState<RoleFollowerEntry[]>(initialFollowers)
  useEffect(() => {
    setFollowers(initialFollowers)
  }, [initialFollowers])

  const [presets, setPresets] = useState<ModelPreset[]>(initialPresets)
  const [presetsOpen, setPresetsOpen] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [presetBusy, setPresetBusy] = useState(false)

  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [editingDefaultSeatId, setEditingDefaultSeatId] = useState<string | null>(null)
  const [defaultPopoverTop, setDefaultPopoverTop] = useState(16)
  const [newModelPicker, setNewModelPicker] = useState<{ pendingIds: string[] } | null>(null)
  const [openEffortLaneId, setOpenEffortLaneId] = useState<string | null>(null)

  const [hoveredLaneId, setHoveredLaneId] = useState<string | null>(null)
  const [hoveredItemId, setHoveredItemId] = useState<string | null>(null)
  const [wireDrag, setWireDrag] = useState<WireDragState | null>(null)
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null)
  const [statusMessage, setStatusMessage] = useState('')
  const [geometry, setGeometry] = useState<CanvasGeometry>({
    width: 0,
    height: 0,
    modelPorts: {},
    rolePorts: {},
  })

  // DOM refs
  const shellRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const presetWrapRef = useRef<HTMLDivElement | null>(null)
  const roleDefaultPopoverRef = useRef<HTMLDivElement | null>(null)
  const newModelPickerRef = useRef<HTMLDivElement | null>(null)
  const modelCardRefs = useRef(new Map<string, HTMLElement>())
  const itemCardRefs = useRef(new Map<string, HTMLElement>())
  const modelPortRefs = useRef(new Map<string, HTMLElement>())
  const itemPortRefs = useRef(new Map<string, HTMLElement>())

  const groupedCatalog = useMemo(() => {
    const map = new Map<string, CatalogModelEntry[]>()
    for (const entry of catalog) {
      const list = map.get(entry.provider) ?? []
      list.push(entry)
      map.set(entry.provider, list)
    }
    return [...map.entries()]
  }, [catalog])

  const teamLaneById = useMemo(() => new Map(teamLanes.map((l) => [l.id, l])), [teamLanes])
  const defaultLaneById = useMemo(() => new Map(defaultLanes.map((l) => [l.id, l])), [defaultLanes])

  const effectiveRoleDefaultById = useMemo(() => {
    const map: Record<string, ModelChoice | undefined> = {}
    for (const role of publishedRoles) {
      map[role.id] =
        role.id in inlineRoleDefaults
          ? inlineRoleDefaults[role.id]
          : (initialRoleDefaults[role.id] ?? role.defaultModel)
    }
    return map
  }, [publishedRoles, inlineRoleDefaults, initialRoleDefaults])

  // Ensure every role default currently staged has a lane on Tab 2.
  const roleLaneByRoleId = useMemo(() => {
    const keyToLaneId = new Map<string, string>()
    for (const lane of defaultLanes) {
      const k = selectionKey(lane.selection)
      if (!keyToLaneId.has(k)) keyToLaneId.set(k, lane.id)
    }
    const map: Record<string, string | undefined> = {}
    for (const role of publishedRoles) {
      const def = effectiveRoleDefaultById[role.id]
      if (!def) continue
      map[role.id] = keyToLaneId.get(selectionKey(def))
    }
    return map
  }, [defaultLanes, publishedRoles, effectiveRoleDefaultById])

  const draftBySeatId = useMemo(() => {
    const map: Record<string, ModelChoice | undefined> = {}
    for (const seat of activeSeats) {
      const laneId = seatLane[seat.seatId]
      map[seat.seatId] = laneId ? teamLaneById.get(laneId)?.selection : initialEffective[seat.seatId]
    }
    return map
  }, [activeSeats, seatLane, teamLaneById, initialEffective])

  const editableSeatIds = useMemo(
    () => activeSeats.filter((s) => canEditSeatModel(team, s)).map((s) => s.seatId),
    [activeSeats, team],
  )
  const editableSeatSet = useMemo(() => new Set(editableSeatIds), [editableSeatIds])
  const publishedRoleIdSet = useMemo(() => new Set(publishedRoles.map((r) => r.id)), [publishedRoles])
  const activeEditableSet = activeTab === 'team' ? editableSeatSet : publishedRoleIdSet
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const activeLanes = activeTab === 'team' ? teamLanes : defaultLanes
  const activeLaneIndexById = useMemo(
    () => new Map(activeLanes.map((l, idx) => [l.id, idx])),
    [activeLanes],
  )

  const itemCountByLane = useMemo(() => {
    const counts = new Map<string, number>()
    for (const lane of activeLanes) counts.set(lane.id, 0)
    if (activeTab === 'team') {
      for (const seat of activeSeats) {
        const laneId = seatLane[seat.seatId]
        if (laneId && counts.has(laneId)) counts.set(laneId, (counts.get(laneId) ?? 0) + 1)
      }
    } else {
      for (const role of publishedRoles) {
        const laneId = roleLaneByRoleId[role.id]
        if (laneId && counts.has(laneId)) counts.set(laneId, (counts.get(laneId) ?? 0) + 1)
      }
    }
    return counts
  }, [activeTab, activeLanes, activeSeats, seatLane, publishedRoles, roleLaneByRoleId])

  // Follower stats per roleId (from roleDefaultFollowers RPC; matches syncable editable followers)
  const followerStatsByRole = useMemo(() => {
    const map = new Map<string, { teamCount: number; followerSeats: number; overrideSeats: number }>()
    const teamsByRole = new Map<string, Set<string>>()
    for (const f of followers) {
      const entry = map.get(f.roleId) ?? { teamCount: 0, followerSeats: 0, overrideSeats: 0 }
      if (f.modelSource === 'role-default') {
        if (!f.editable) continue
        entry.followerSeats += 1
        const set = teamsByRole.get(f.roleId) ?? new Set<string>()
        set.add(f.runId)
        teamsByRole.set(f.roleId, set)
        entry.teamCount = set.size
      } else {
        entry.overrideSeats += 1
      }
      map.set(f.roleId, entry)
    }
    return map
  }, [followers])

  // Pending updates computation
  const teamSeatUpdates = useMemo<SeatModelUpdate[]>(() => {
    const updates: SeatModelUpdate[] = []
    for (const seat of activeSeats) {
      if (!canEditSeatModel(team, seat)) continue
      const draft = draftBySeatId[seat.seatId]
      const initial = initialEffective[seat.seatId]
      const nextSource = seatSource[seat.seatId] ?? 'override'
      const prevSource = initialSources[seat.seatId] ?? 'override'
      if (!draft || !isSelectionAvailable(draft, catalog)) continue
      if (sameSelection(draft, initial) && nextSource === prevSource) continue
      updates.push({
        runId: team.run.runId,
        teamTitle: run.title,
        seatId: seat.seatId,
        displayName: seat.displayName,
        generation: seat.currentGeneration,
        selection: draft,
        source: nextSource,
      })
    }
    return updates
  }, [activeSeats, team, run.title, draftBySeatId, initialEffective, seatSource, initialSources, catalog])

  const roleDefaultUpdates = useMemo<RoleDefaultUpdate[]>(() => {
    const updates: RoleDefaultUpdate[] = []
    for (const role of publishedRoles) {
      if (!(role.id in inlineRoleDefaults)) continue
      const next = inlineRoleDefaults[role.id]
      if (!next || !isSelectionAvailable(next, catalog)) continue
      const base = initialRoleDefaults[role.id] ?? role.defaultModel
      if (sameSelection(next, base)) continue
      updates.push({
        roleId: role.id,
        roleName: role.name,
        selection: next,
      })
    }
    return updates
  }, [publishedRoles, inlineRoleDefaults, initialRoleDefaults, catalog])

  const followerSyncPreview = useMemo(() => {
    const changedByRole = new Map(roleDefaultUpdates.map((u) => [u.roleId, u.selection]))
    const teamUpdatedSeatIds = new Set(teamSeatUpdates.map((u) => u.seatId))
    const updates: SeatModelUpdate[] = []
    const teamTitleSet = new Set<string>()
    let overriddenCount = 0

    for (const f of followers) {
      const target = changedByRole.get(f.roleId)
      if (!target) continue
      if (f.modelSource === 'override') {
        overriddenCount += 1
        continue
      }
      if (!f.editable) continue
      if (sameSelection(f.selection, target)) continue
      teamTitleSet.add(f.teamTitle)
      if (!teamUpdatedSeatIds.has(f.seatId)) {
        updates.push({
          runId: f.runId,
          teamTitle: f.teamTitle,
          seatId: f.seatId,
          displayName: f.displayName,
          generation: f.generation,
          selection: target,
          source: 'role-default',
        })
      }
    }

    return {
      updates,
      teamTitles: [...teamTitleSet],
      overriddenCount,
    }
  }, [followers, roleDefaultUpdates, teamSeatUpdates])

  const effectiveFollowerUpdates = syncFollowers ? followerSyncPreview.updates : []
  const currentTeamFollowerCount = effectiveFollowerUpdates.filter(
    (u) => u.runId === run.runId,
  ).length
  const otherTeamFollowerCount = effectiveFollowerUpdates.length - currentTeamFollowerCount
  const currentTeamSummaryCount = teamSeatUpdates.length + currentTeamFollowerCount
  const totalChanges =
    teamSeatUpdates.length + roleDefaultUpdates.length + effectiveFollowerUpdates.length

  // Geometry measurement for SVG Bezier wires
  const measureGeometry = useCallback(() => {
    const stageEl = stageRef.current
    if (!stageEl) return
    const stageRect = stageEl.getBoundingClientRect()
    const width = Math.round(stageRect.width)
    const height = Math.round(stageRect.height)
    const modelPorts: Record<string, Point> = {}
    const rolePorts: Record<string, Point> = {}

    for (const [laneId, el] of modelPortRefs.current) {
      const r = el.getBoundingClientRect()
      modelPorts[laneId] = {
        x: Math.round((r.left + r.width / 2 - stageRect.left) * 10) / 10,
        y: Math.round((r.top + r.height / 2 - stageRect.top) * 10) / 10,
      }
    }
    for (const [itemId, el] of itemPortRefs.current) {
      const r = el.getBoundingClientRect()
      rolePorts[itemId] = {
        x: Math.round((r.left + r.width / 2 - stageRect.left) * 10) / 10,
        y: Math.round((r.top + r.height / 2 - stageRect.top) * 10) / 10,
      }
    }

    const next: CanvasGeometry = { width, height, modelPorts, rolePorts }
    setGeometry((prev) => (geometryEqual(prev, next) ? prev : next))
  }, [])

  useLayoutEffect(() => {
    measureGeometry()
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measureGeometry) : 0
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [measureGeometry, activeTab, teamLanes, defaultLanes, activeSeats, seatLane, publishedRoles, roleLaneByRoleId])

  useEffect(() => {
    const stageEl = stageRef.current
    const viewportEl = viewportRef.current
    const onResize = () => measureGeometry()
    window.addEventListener('resize', onResize)
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver === 'function' && stageEl) {
      observer = new ResizeObserver(onResize)
      observer.observe(stageEl)
      if (viewportEl) observer.observe(viewportEl)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      observer?.disconnect()
    }
  }, [measureGeometry])

  // Close popovers on outside click or Escape.
  useEffect(() => {
    if (!presetsOpen && !editingDefaultSeatId && !newModelPicker && !openEffortLaneId) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (presetsOpen && presetWrapRef.current && target && !presetWrapRef.current.contains(target)) {
        setPresetsOpen(false)
      }
      if (
        editingDefaultSeatId &&
        roleDefaultPopoverRef.current &&
        target &&
        !roleDefaultPopoverRef.current.contains(target) &&
        !(
          target instanceof Element &&
          target.closest('.rt-role-node-default-action, .rt-role-node-override-btn')
        )
      ) {
        setEditingDefaultSeatId(null)
      }
      if (
        newModelPicker &&
        newModelPickerRef.current &&
        target &&
        !newModelPickerRef.current.contains(target) &&
        !(target instanceof Element && target.closest('.rt-new-model-dropzone'))
      ) {
        setNewModelPicker(null)
      }
      if (
        openEffortLaneId &&
        !(target instanceof Element && target.closest(`[data-effort-owner="${openEffortLaneId}"]`))
      ) {
        setOpenEffortLaneId(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (openEffortLaneId) {
        e.stopPropagation()
        setOpenEffortLaneId(null)
      } else if (newModelPicker) {
        e.stopPropagation()
        setNewModelPicker(null)
      } else if (editingDefaultSeatId) {
        e.stopPropagation()
        setEditingDefaultSeatId(null)
      } else if (presetsOpen) {
        e.stopPropagation()
        setPresetsOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [presetsOpen, editingDefaultSeatId, newModelPicker, openEffortLaneId])

  // Clear selection/popovers when switching tabs
  const switchTab = (next: ActiveTab) => {
    if (next === activeTab) return
    setActiveTab(next)
    setSelectedIds([])
    setEditingDefaultSeatId(null)
    setPresetsOpen(false)
    setNewModelPicker(null)
    setOpenEffortLaneId(null)
    setHoveredLaneId(null)
    setHoveredItemId(null)
    setWireDrag(null)
    setMarqueeRect(null)
  }

  // --- Wiring helpers for both tabs ---
  const ensureTeamLaneFor = useCallback(
    (choice: ModelChoice, currentLanes: ModelLane[]): { lanes: ModelLane[]; laneId: string } => {
      const normalized = normalizeSelection(choice, catalog)
      const key = selectionKey(normalized)
      const existing = currentLanes.find((l) => selectionKey(l.selection) === key)
      if (existing) return { lanes: currentLanes, laneId: existing.id }
      const laneId = `lane-${++laneSeqRef.current}`
      return { lanes: [...currentLanes, { id: laneId, selection: normalized }], laneId }
    },
    [catalog],
  )

  const ensureDefaultLaneFor = useCallback(
    (choice: ModelChoice, currentLanes: ModelLane[]): { lanes: ModelLane[]; laneId: string } => {
      const normalized = normalizeSelection(choice, catalog)
      const key = selectionKey(normalized)
      const existing = currentLanes.find((l) => selectionKey(l.selection) === key)
      if (existing) return { lanes: currentLanes, laneId: existing.id }
      const laneId = `dlane-${++defaultLaneSeqRef.current}`
      return { lanes: [...currentLanes, { id: laneId, selection: normalized }], laneId }
    },
    [catalog],
  )

  const wireTeamSeatsToLane = useCallback(
    (seatIds: readonly string[], laneId: string, forcedSource?: ModelSource) => {
      const valid = seatIds.filter((id) => editableSeatSet.has(id))
      const lane = teamLaneById.get(laneId)
      if (!valid.length || !lane) return
      const byId = new Map(activeSeats.map((s) => [s.seatId, s]))
      setSeatLane((prev) => {
        const next = { ...prev }
        for (const id of valid) next[id] = laneId
        return next
      })
      setSeatSource((prev) => {
        const next = { ...prev }
        for (const id of valid) {
          if (forcedSource) {
            next[id] = forcedSource
          } else {
            const seat = byId.get(id)
            const roleDefault = seat?.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
            next[id] =
              seat?.roleId && roleDefault && sameSelection(lane.selection, roleDefault)
                ? 'role-default'
                : 'override'
          }
        }
        return next
      })
      setStatusMessage('')
    },
    [editableSeatSet, teamLaneById, activeSeats, effectiveRoleDefaultById],
  )

  const setRoleDefaultChoice = useCallback(
    (roleId: string, target: ModelChoice | undefined) => {
      const original = initialRoleDefaults[roleId] ?? rolesById.get(roleId)?.defaultModel
      setInlineRoleDefaults((prev) => {
        if (!target || sameSelection(target, original)) {
          if (!(roleId in prev)) return prev
          const next = { ...prev }
          delete next[roleId]
          return next
        }
        return { ...prev, [roleId]: target }
      })
      if (target) {
        setDefaultLanes((prev) => ensureDefaultLaneFor(target, prev).lanes)
        // If any current-team seat with this role now matches the newly set default, mark it following default.
        setSeatSource((prev) => {
          let changed = false
          const next = { ...prev }
          for (const seat of activeSeats) {
            if (seat.roleId !== roleId) continue
            const lane = seatLane[seat.seatId] ? teamLaneById.get(seatLane[seat.seatId]) : undefined
            if (lane && sameSelection(lane.selection, target) && next[seat.seatId] !== 'role-default') {
              next[seat.seatId] = 'role-default'
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
      setStatusMessage('')
    },
    [initialRoleDefaults, rolesById, ensureDefaultLaneFor, activeSeats, seatLane, teamLaneById],
  )

  const wireItemsToLane = useCallback(
    (itemIds: readonly string[], laneId: string) => {
      if (activeTab === 'team') {
        wireTeamSeatsToLane(itemIds, laneId)
        return
      }
      const lane = defaultLaneById.get(laneId)
      if (!lane) return
      for (const roleId of itemIds) {
        if (publishedRoleIdSet.has(roleId)) {
          setRoleDefaultChoice(roleId, lane.selection)
        }
      }
    },
    [activeTab, wireTeamSeatsToLane, defaultLaneById, publishedRoleIdSet, setRoleDefaultChoice],
  )

  const wireItemsToChoice = useCallback(
    (itemIds: readonly string[], choice: ModelChoice, forcedSource?: ModelSource) => {
      const normalized = normalizeSelection(choice, catalog)
      if (activeTab === 'team') {
        const res = ensureTeamLaneFor(normalized, teamLanes)
        if (res.lanes !== teamLanes) setTeamLanes(res.lanes)
        const valid = itemIds.filter((id) => editableSeatSet.has(id))
        if (!valid.length) return
        const byId = new Map(activeSeats.map((s) => [s.seatId, s]))
        setSeatLane((prev) => {
          const next = { ...prev }
          for (const id of valid) next[id] = res.laneId
          return next
        })
        setSeatSource((prev) => {
          const next = { ...prev }
          for (const id of valid) {
            if (forcedSource) {
              next[id] = forcedSource
            } else {
              const seat = byId.get(id)
              const roleDefault = seat?.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
              next[id] =
                seat?.roleId && roleDefault && sameSelection(normalized, roleDefault)
                  ? 'role-default'
                  : 'override'
            }
          }
          return next
        })
        setStatusMessage('')
      } else {
        const res = ensureDefaultLaneFor(normalized, defaultLanes)
        if (res.lanes !== defaultLanes) setDefaultLanes(res.lanes)
        for (const roleId of itemIds) {
          if (publishedRoleIdSet.has(roleId)) {
            setRoleDefaultChoice(roleId, normalized)
          }
        }
      }
    },
    [
      catalog,
      activeTab,
      ensureTeamLaneFor,
      teamLanes,
      editableSeatSet,
      activeSeats,
      effectiveRoleDefaultById,
      ensureDefaultLaneFor,
      defaultLanes,
      publishedRoleIdSet,
      setRoleDefaultChoice,
    ],
  )

  const restoreSeatToDefault = useCallback(
    (seat: Seat) => {
      if (!seat.roleId || !editableSeatSet.has(seat.seatId)) return
      const roleDefault = effectiveRoleDefaultById[seat.roleId]
      if (!roleDefault || !isSelectionAvailable(roleDefault, catalog)) return
      const res = ensureTeamLaneFor(roleDefault, teamLanes)
      if (res.lanes !== teamLanes) setTeamLanes(res.lanes)
      setSeatLane((prev) => ({ ...prev, [seat.seatId]: res.laneId }))
      setSeatSource((prev) => ({ ...prev, [seat.seatId]: 'role-default' }))
      setStatusMessage('')
    },
    [editableSeatSet, effectiveRoleDefaultById, catalog, ensureTeamLaneFor, teamLanes],
  )

  // --- Model Node editing (Model select / effort pill / remove) ---
  const updateLaneModel = useCallback(
    (laneId: string, provider: string, model: string) => {
      const entry = catalog.find((m) => m.provider === provider && m.model === model)
      const computeNext = (lane: ModelLane): ModelChoice => {
        const prevEffort = lane.selection.reasoningEffort
        const keptEffort =
          prevEffort && entry?.efforts.some((e) => e.id === prevEffort)
            ? prevEffort
            : entry?.defaultEffort && entry.efforts.some((e) => e.id === entry.defaultEffort)
              ? entry.defaultEffort
              : undefined
        return {
          provider,
          model,
          ...(keptEffort ? { reasoningEffort: keptEffort } : {}),
        }
      }

      if (activeTab === 'team') {
        const prevLane = teamLaneById.get(laneId)
        if (!prevLane) return
        const nextChoice = computeNext(prevLane)
        setTeamLanes((prev) =>
          prev.map((lane) => (lane.id === laneId ? { ...lane, selection: nextChoice } : lane)),
        )
        // Update default/override flags for seats currently on this lane.
        setSeatSource((prev) => {
          const next = { ...prev }
          for (const seat of activeSeats) {
            if (seatLane[seat.seatId] !== laneId) continue
            const roleDefault = seat.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
            next[seat.seatId] =
              seat.roleId && roleDefault && sameSelection(nextChoice, roleDefault)
                ? 'role-default'
                : 'override'
          }
          return next
        })
      } else {
        const prevLane = defaultLaneById.get(laneId)
        if (!prevLane) return
        const nextChoice = computeNext(prevLane)
        const affectedRoles = publishedRoles.filter((r) => roleLaneByRoleId[r.id] === laneId)
        setDefaultLanes((prev) =>
          prev.map((lane) => (lane.id === laneId ? { ...lane, selection: nextChoice } : lane)),
        )
        for (const r of affectedRoles) setRoleDefaultChoice(r.id, nextChoice)
      }
      setStatusMessage('')
    },
    [
      catalog,
      activeTab,
      teamLaneById,
      activeSeats,
      seatLane,
      effectiveRoleDefaultById,
      defaultLaneById,
      publishedRoles,
      roleLaneByRoleId,
      setRoleDefaultChoice,
    ],
  )

  const updateLaneEffort = useCallback(
    (laneId: string, effort: string) => {
      const reasoningEffort = effort || undefined
      if (activeTab === 'team') {
        const prevLane = teamLaneById.get(laneId)
        if (!prevLane) return
        const nextChoice: ModelChoice = {
          provider: prevLane.selection.provider,
          model: prevLane.selection.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        }
        setTeamLanes((prev) =>
          prev.map((lane) => (lane.id === laneId ? { ...lane, selection: nextChoice } : lane)),
        )
        setSeatSource((prev) => {
          const next = { ...prev }
          for (const seat of activeSeats) {
            if (seatLane[seat.seatId] !== laneId) continue
            const roleDefault = seat.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
            next[seat.seatId] =
              seat.roleId && roleDefault && sameSelection(nextChoice, roleDefault)
                ? 'role-default'
                : 'override'
          }
          return next
        })
      } else {
        const prevLane = defaultLaneById.get(laneId)
        if (!prevLane) return
        const nextChoice: ModelChoice = {
          provider: prevLane.selection.provider,
          model: prevLane.selection.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        }
        const affectedRoles = publishedRoles.filter((r) => roleLaneByRoleId[r.id] === laneId)
        setDefaultLanes((prev) =>
          prev.map((lane) => (lane.id === laneId ? { ...lane, selection: nextChoice } : lane)),
        )
        for (const r of affectedRoles) setRoleDefaultChoice(r.id, nextChoice)
      }
      setStatusMessage('')
    },
    [
      activeTab,
      teamLaneById,
      activeSeats,
      seatLane,
      effectiveRoleDefaultById,
      defaultLaneById,
      publishedRoles,
      roleLaneByRoleId,
      setRoleDefaultChoice,
    ],
  )

  const removeLane = useCallback(
    (laneId: string) => {
      if (activeTab === 'team') {
        setTeamLanes((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.id !== laneId)))
      } else {
        setDefaultLanes((prev) => prev.filter((l) => l.id !== laneId))
      }
    },
    [activeTab],
  )

  // --- Preset actions ---
  const applyPresetPreview = (preset: ModelPreset) => {
    let nextLanes = [...teamLanes]
    const nextSeatLane = { ...seatLane }
    const nextSeatSource = { ...seatSource }
    let matched = 0

    for (const seat of activeSeats) {
      if (!editableSeatSet.has(seat.seatId)) continue
      const target = (seat.roleId ? preset.roleModels[seat.roleId] : undefined) ?? preset.defaultModel
      if (!target || !isSelectionAvailable(target, catalog)) continue
      const res = ensureTeamLaneFor(target, nextLanes)
      nextLanes = res.lanes
      nextSeatLane[seat.seatId] = res.laneId
      const roleDefault = seat.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
      nextSeatSource[seat.seatId] =
        seat.roleId && roleDefault && sameSelection(target, roleDefault)
          ? 'role-default'
          : 'override'
      matched += 1
    }

    if (matched > 0) {
      setTeamLanes(nextLanes)
      setSeatLane(nextSeatLane)
      setSeatSource(nextSeatSource)
    }
    setPresetsOpen(false)
    setStatusMessage(t('modelRoutingPresetApplied').replace('{name}', () => preset.name))
  }

  const saveCurrentAsPreset = async () => {
    const trimmed = presetName.trim()
    if (!trimmed || presetBusy) return
    const roleModels: Record<string, ModelChoice> = {}
    let defaultModel: ModelChoice | undefined
    for (const seat of activeSeats) {
      const draft = draftBySeatId[seat.seatId]
      if (!draft || !isSelectionAvailable(draft, catalog)) continue
      if (seat.seatId === team.run.leaderSeatId && !defaultModel) defaultModel = draft
      if (seat.roleId && !(seat.roleId in roleModels)) roleModels[seat.roleId] = draft
    }
    if (!defaultModel) defaultModel = teamLanes[0]?.selection
    setPresetBusy(true)
    try {
      const saved = await call('saveModelPreset', {
        name: trimmed,
        ...(defaultModel ? { defaultModel } : {}),
        roleModels,
      })
      if (saved && typeof saved === 'object' && 'id' in saved) {
        setPresets((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)])
      }
      setPresetName('')
      setStatusMessage('')
    } catch (error) {
      setStatusMessage(friendlyError(t, error))
    } finally {
      setPresetBusy(false)
    }
  }

  const deletePreset = async (id: string) => {
    if (presetBusy) return
    setPresetBusy(true)
    try {
      await call('deleteModelPreset', { id })
      setPresets((prev) => prev.filter((p) => p.id !== id))
    } catch (error) {
      setStatusMessage(friendlyError(t, error))
    } finally {
      setPresetBusy(false)
    }
  }

  // --- Role Default Popover positioning (Tab 1) ---
  const openRoleDefaultPopover = (seatId: string) => {
    if (editingDefaultSeatId === seatId) {
      setEditingDefaultSeatId(null)
      return
    }
    const cardEl = itemCardRefs.current.get(seatId)
    const shellEl = shellRef.current
    if (cardEl && shellEl) {
      const cardRect = cardEl.getBoundingClientRect()
      const shellRect = shellEl.getBoundingClientRect()
      const estHeight = 196
      const desiredTop = cardRect.top - shellRect.top - 12
      const maxTop = Math.max(12, shellRect.height - estHeight - 12)
      setDefaultPopoverTop(Math.max(12, Math.min(desiredTop, maxTop)))
    } else {
      setDefaultPopoverTop(16)
    }
    setPresetsOpen(false)
    setNewModelPicker(null)
    setEditingDefaultSeatId(seatId)
  }

  // --- PointerEvent Wiring, Ghost Card, Group Drag & Marquee Engine ---
  const hitTestModelTarget = useCallback((clientX: number, clientY: number): string | null => {
    for (const [laneId, el] of modelCardRefs.current) {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) continue
      if (pointInRect(clientX, clientY, rect, 8)) return laneId
    }
    return null
  }, [])

  const hitTestEditableItem = useCallback(
    (clientX: number, clientY: number): string | null => {
      for (const [itemId, el] of itemCardRefs.current) {
        if (!activeEditableSet.has(itemId)) continue
        const rect = el.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        if (pointInRect(clientX, clientY, rect, 6)) return itemId
      }
      return null
    },
    [activeEditableSet],
  )

  const toStagePoint = useCallback((clientX: number, clientY: number): Point => {
    const stageEl = stageRef.current
    if (!stageEl) return { x: clientX, y: clientY }
    const rect = stageEl.getBoundingClientRect()
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    }
  }, [])

  const formatGhostLabel = useCallback(
    (itemIds: readonly string[], groupTitle?: string): string => {
      if (groupTitle) {
        return t('modelRoutingDragGroup')
          .replace('{name}', () => groupTitle)
          .replace('{n}', String(itemIds.length))
      }
      const firstId = itemIds[0]
      const firstName =
        activeTab === 'team'
          ? (activeSeats.find((s) => s.seatId === firstId)?.displayName ?? firstId)
          : (rolesById.get(firstId)?.name ?? firstId)
      if (itemIds.length <= 1) return firstName
      return t('modelRoutingDragBatch')
        .replace('{name}', () => firstName)
        .replace('{n}', String(itemIds.length))
    },
    [activeTab, activeSeats, rolesById, t],
  )

  const beginItemBatchDrag = (
    e: ReactPointerEvent<HTMLElement>,
    batch: string[],
    opts: { clickAction: () => void; groupTitle?: string },
  ) => {
    const startX = e.clientX
    const startY = e.clientY
    const ghostLabel = formatGhostLabel(batch, opts.groupTitle)
    let dragging = false
    let latestSnapped: string | null = null

    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY)
      if (!dragging && dist <= 4) return
      if (!dragging) {
        dragging = true
        measureGeometry()
      }
      const pt = toStagePoint(ev.clientX, ev.clientY)
      latestSnapped = hitTestModelTarget(ev.clientX, ev.clientY)
      setWireDrag({
        kind: 'items-to-model',
        itemIds: batch,
        ghostLabel,
        cursorX: pt.x,
        cursorY: pt.y,
        snappedLaneId: latestSnapped,
      })
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }

    const onUp = () => {
      cleanup()
      if (dragging) {
        if (latestSnapped === NEW_MODEL_TARGET) {
          setNewModelPicker({ pendingIds: batch })
        } else if (latestSnapped) {
          wireItemsToLane(batch, latestSnapped)
          setSelectedIds([])
        }
        setWireDrag(null)
        return
      }
      opts.clickAction()
    }

    const onCancel = () => {
      cleanup()
      setWireDrag(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleItemPointerDown = (e: ReactPointerEvent<HTMLElement>, itemId: string) => {
    if (e.button !== 0 || action.busy) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, select, input, a')) return
    if (!activeEditableSet.has(itemId)) return

    e.stopPropagation()
    setPresetsOpen(false)
    setEditingDefaultSeatId(null)
    setNewModelPicker(null)
    setOpenEffortLaneId(null)

    const batch = selectedSet.has(itemId)
      ? selectedIds.filter((id) => activeEditableSet.has(id))
      : [itemId]

    beginItemBatchDrag(e, batch, {
      // Single click = additive toggle multi-select (zero Shift key required!)
      clickAction: () => {
        setSelectedIds((prev) =>
          prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId],
        )
      },
    })
  }

  const handleGroupHeaderPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    manager: Seat,
    groupSeats: readonly Seat[],
  ) => {
    if (e.button !== 0 || action.busy) return
    const editableGroup = groupSeats
      .filter((s) => editableSeatSet.has(s.seatId))
      .map((s) => s.seatId)
    if (!editableGroup.length) return

    e.stopPropagation()
    setPresetsOpen(false)
    setEditingDefaultSeatId(null)
    setNewModelPicker(null)
    setOpenEffortLaneId(null)

    beginItemBatchDrag(e, editableGroup, {
      groupTitle: manager.displayName,
      clickAction: () => {
        setSelectedIds((prev) => {
          const prevSet = new Set(prev)
          const allSelected = editableGroup.every((id) => prevSet.has(id))
          if (allSelected) return prev.filter((id) => !editableGroup.includes(id))
          const merged = new Set(prev)
          for (const id of editableGroup) merged.add(id)
          return [...merged]
        })
      },
    })
  }

  const handleModelPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    laneId: string,
    fromPort = false,
  ) => {
    if (e.button !== 0 || action.busy) return
    const target = e.target as HTMLElement | null
    if (!fromPort && target?.closest('select, button, input, a')) return

    e.stopPropagation()
    setPresetsOpen(false)
    setNewModelPicker(null)
    setOpenEffortLaneId(null)

    const startX = e.clientX
    const startY = e.clientY
    let dragging = false
    let latestSnapped: string | null = null

    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY)
      if (!dragging && dist <= 4) return
      if (!dragging) {
        dragging = true
        measureGeometry()
      }
      const pt = toStagePoint(ev.clientX, ev.clientY)
      latestSnapped = hitTestEditableItem(ev.clientX, ev.clientY)
      setWireDrag({
        kind: 'model-to-item',
        laneId,
        cursorX: pt.x,
        cursorY: pt.y,
        snappedItemId: latestSnapped,
      })
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }

    const onUp = () => {
      cleanup()
      if (dragging) {
        if (latestSnapped) {
          const targets =
            selectedSet.has(latestSnapped) && selectedIds.length > 1
              ? selectedIds
              : [latestSnapped]
          wireItemsToLane(targets, laneId)
          if (targets.length > 1) setSelectedIds([])
        }
        setWireDrag(null)
        return
      }
      if (selectedIds.length > 0) {
        wireItemsToLane(selectedIds, laneId)
        setSelectedIds([])
      }
    }

    const onCancel = () => {
      cleanup()
      setWireDrag(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const handleCanvasPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || action.busy) return
    const target = e.target as HTMLElement | null
    if (
      target?.closest(
        '.rt-model-node, .rt-new-model-dropzone, .rt-role-node, .rt-org-group-head, .rt-role-default-popover, .rt-new-model-picker, button, select, input',
      )
    ) {
      return
    }

    setPresetsOpen(false)
    setEditingDefaultSeatId(null)
    setNewModelPicker(null)
    setOpenEffortLaneId(null)

    const startClientX = e.clientX
    const startClientY = e.clientY
    const startStage = toStagePoint(e.clientX, e.clientY)
    const additive = e.shiftKey || e.metaKey || e.ctrlKey
    const baseSelection = additive ? selectedIds : []
    let boxActive = false

    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY)
      if (!boxActive && dist <= 4) return
      boxActive = true

      const curStage = toStagePoint(ev.clientX, ev.clientY)
      const x = Math.min(startStage.x, curStage.x)
      const y = Math.min(startStage.y, curStage.y)
      const width = Math.abs(curStage.x - startStage.x)
      const height = Math.abs(curStage.y - startStage.y)
      setMarqueeRect({ x, y, width, height })

      const clientBox = {
        left: Math.min(startClientX, ev.clientX),
        right: Math.max(startClientX, ev.clientX),
        top: Math.min(startClientY, ev.clientY),
        bottom: Math.max(startClientY, ev.clientY),
      }
      const nextSelected = new Set<string>(baseSelection)
      for (const [itemId, el] of itemCardRefs.current) {
        if (!activeEditableSet.has(itemId)) continue
        const r = el.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        if (rectsOverlap(clientBox, r)) nextSelected.add(itemId)
      }
      setSelectedIds([...nextSelected])
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }

    const onUp = () => {
      cleanup()
      setMarqueeRect(null)
      if (!boxActive && !additive) {
        setSelectedIds([])
      }
    }

    const onCancel = () => {
      cleanup()
      setMarqueeRect(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  // --- Apply all staged changes ---
  const applyChanges = () => {
    if (!totalChanges) return
    void action.run(async () => {
      const errors: string[] = []
      let appliedSeatsCount = 0
      let appliedRoles = false
      const succeededTeamSeats = new Map<string, { selection: ModelChoice; source: ModelSource }>()
      const succeededRoleIds = new Set<string>()
      const failedFollowerRoleIds = new Set<string>()

      for (const update of teamSeatUpdates) {
        try {
          await call('selectSeatModel', {
            seatId: update.seatId,
            generation: update.generation,
            selection: update.selection,
            ...(update.source ? { source: update.source } : {}),
          })
          appliedSeatsCount += 1
          succeededTeamSeats.set(update.seatId, {
            selection: update.selection,
            source: update.source ?? 'override',
          })
        } catch (error) {
          errors.push(`${update.teamTitle} / ${update.displayName}: ${friendlyError(t, error)}`)
        }
      }

      for (const roleUpdate of roleDefaultUpdates) {
        const key = selectionKey(roleUpdate.selection)
        if (savedRoleSelectionsRef.current.get(roleUpdate.roleId) === key) {
          succeededRoleIds.add(roleUpdate.roleId)
          continue
        }
        try {
          const doc = await call('readDocument', { roleId: roleUpdate.roleId })
          if (!doc) throw new Error(t('errorConnectionLost'))
          const parsed = parseMarkdown(doc.text, roleMeta, roleUpdate.roleId, `${roleUpdate.roleId}/role.md`)
          const { defaultModel: _old, ...rest } = parsed.meta
          const nextMeta: RoleMeta = {
            ...rest,
            defaultModel: roleUpdate.selection,
          }
          const result = await call('saveDocument', {
            roleId: roleUpdate.roleId,
            text: serializeMarkdown(nextMeta, parsed.body),
            expectedHash: doc.hash,
          })
          if (!result.ok) {
            throw new Error(result.code === 'conflict' ? t('conflict') : result.error.message)
          }
          if (result.status.error) throw new Error(result.status.error.message)
          appliedRoles = true
          succeededRoleIds.add(roleUpdate.roleId)
          savedRoleSelectionsRef.current.set(roleUpdate.roleId, key)
        } catch (error) {
          errors.push(`${t('defaultModel')} (${roleUpdate.roleName}): ${friendlyError(t, error)}`)
        }
      }

      for (const followerUpdate of effectiveFollowerUpdates) {
        const followerRoleId = followers.find((f) => f.seatId === followerUpdate.seatId)?.roleId
        try {
          await call('selectSeatModel', {
            seatId: followerUpdate.seatId,
            generation: followerUpdate.generation,
            selection: followerUpdate.selection,
            source: 'role-default',
          })
          appliedSeatsCount += 1
        } catch (error) {
          if (followerRoleId) failedFollowerRoleIds.add(followerRoleId)
          errors.push(
            `${followerUpdate.teamTitle} / ${followerUpdate.displayName}: ${friendlyError(t, error)}`,
          )
        }
      }

      if (errors.length) {
        if (succeededTeamSeats.size > 0) {
          setInitialEffective((prev) => {
            const next = { ...prev }
            for (const [seatId, val] of succeededTeamSeats) next[seatId] = val.selection
            return next
          })
          setInitialSources((prev) => {
            const next = { ...prev }
            for (const [seatId, val] of succeededTeamSeats) next[seatId] = val.source
            return next
          })
        }
        const clearableRoleIds = [...succeededRoleIds].filter((id) => !failedFollowerRoleIds.has(id))
        if (clearableRoleIds.length > 0) {
          setInitialRoleDefaults((prev) => {
            const next = { ...prev }
            for (const roleId of clearableRoleIds) {
              const savedChoice = inlineRoleDefaults[roleId]
              if (savedChoice) next[roleId] = savedChoice
            }
            return next
          })
          setInlineRoleDefaults((prev) => {
            const next = { ...prev }
            for (const roleId of clearableRoleIds) delete next[roleId]
            return next
          })
        }
        if (appliedSeatsCount > 0 || appliedRoles) {
          onApplied(appliedRoles)
        }
        refreshSource()
        throw new Error(errors.join('；'))
      }

      onApplied(appliedRoles)
      close()
    })
  }

  // --- Compute SVG Static & Live Bezier Wires ---
  const draggedItemSet = useMemo(
    () => (wireDrag?.kind === 'items-to-model' ? new Set(wireDrag.itemIds) : null),
    [wireDrag],
  )
  const hasFocus = !!hoveredLaneId || !!hoveredItemId || !!wireDrag || !!marqueeRect

  const staticWires = useMemo(() => {
    const list: {
      itemId: string
      laneId: string
      d: string
      color: string
      highlighted: boolean
      dimmed: boolean
      changed: boolean
      dashed: boolean
    }[] = []

    const entries: { itemId: string; laneId?: string; changed: boolean; dashed: boolean }[] =
      activeTab === 'team'
        ? activeSeats.map((seat) => {
            const laneId = seatLane[seat.seatId]
            const draft = draftBySeatId[seat.seatId]
            const src = seatSource[seat.seatId] ?? 'override'
            const changed =
              (!!draft && !sameSelection(draft, initialEffective[seat.seatId])) ||
              src !== (initialSources[seat.seatId] ?? 'override')
            return {
              itemId: seat.seatId,
              laneId,
              changed,
              dashed: src === 'role-default',
            }
          })
        : publishedRoles.map((role) => {
            const laneId = roleLaneByRoleId[role.id]
            const def = effectiveRoleDefaultById[role.id]
            const base = initialRoleDefaults[role.id] ?? role.defaultModel
            return {
              itemId: role.id,
              laneId,
              changed: !!def && !sameSelection(def, base),
              dashed: false,
            }
          })

    for (const item of entries) {
      if (!item.laneId) continue
      const fromPt = geometry.modelPorts[item.laneId]
      const toPt = geometry.rolePorts[item.itemId]
      if (!fromPt || !toPt) continue
      const idx = activeLaneIndexById.get(item.laneId) ?? 0
      const color = accentColorFor(idx)
      const isDragged = draggedItemSet?.has(item.itemId) ?? false

      let highlighted = false
      let dimmed = false
      if (wireDrag) {
        dimmed = true
      } else if (marqueeRect) {
        highlighted = selectedSet.has(item.itemId)
        dimmed = selectedSet.size > 0 && !highlighted
      } else if (hoveredLaneId) {
        highlighted = item.laneId === hoveredLaneId
        dimmed = !highlighted
      } else if (hoveredItemId) {
        highlighted = item.itemId === hoveredItemId
        dimmed = !highlighted
      } else if (selectedSet.has(item.itemId)) {
        highlighted = true
      }

      if (isDragged) dimmed = true

      list.push({
        itemId: item.itemId,
        laneId: item.laneId,
        d: bezierPath(fromPt.x, fromPt.y, toPt.x, toPt.y),
        color,
        highlighted,
        dimmed,
        changed: item.changed,
        dashed: item.dashed,
      })
    }

    list.sort((a, b) => Number(a.highlighted) - Number(b.highlighted))
    return list
  }, [
    activeTab,
    activeSeats,
    seatLane,
    draftBySeatId,
    seatSource,
    initialEffective,
    initialSources,
    publishedRoles,
    roleLaneByRoleId,
    effectiveRoleDefaultById,
    initialRoleDefaults,
    geometry.modelPorts,
    geometry.rolePorts,
    activeLaneIndexById,
    draggedItemSet,
    wireDrag,
    marqueeRect,
    hoveredLaneId,
    hoveredItemId,
    selectedSet,
  ])

  const liveDragWires = useMemo(() => {
    if (!wireDrag) return null
    if (wireDrag.kind === 'items-to-model') {
      const snappedPt = wireDrag.snappedLaneId
        ? geometry.modelPorts[wireDrag.snappedLaneId]
        : undefined
      const targetPt = snappedPt ?? { x: wireDrag.cursorX, y: wireDrag.cursorY }
      const color =
        wireDrag.snappedLaneId && wireDrag.snappedLaneId !== NEW_MODEL_TARGET
          ? accentColorFor(activeLaneIndexById.get(wireDrag.snappedLaneId) ?? 0)
          : '#2563eb'
      const paths = wireDrag.itemIds.flatMap((itemId) => {
        const rolePt = geometry.rolePorts[itemId]
        if (!rolePt) return []
        return [{ key: itemId, d: bezierPath(targetPt.x, targetPt.y, rolePt.x, rolePt.y) }]
      })
      return {
        paths,
        color,
        snapped: !!wireDrag.snappedLaneId,
        tip: snappedPt ? null : targetPt,
      }
    }
    const modelPt = geometry.modelPorts[wireDrag.laneId]
    if (!modelPt) return null
    const snappedPt = wireDrag.snappedItemId
      ? geometry.rolePorts[wireDrag.snappedItemId]
      : undefined
    const targetPt = snappedPt ?? { x: wireDrag.cursorX, y: wireDrag.cursorY }
    const color = accentColorFor(activeLaneIndexById.get(wireDrag.laneId) ?? 0)
    return {
      paths: [{ key: wireDrag.laneId, d: bezierPath(modelPt.x, modelPt.y, targetPt.x, targetPt.y) }],
      color,
      snapped: !!wireDrag.snappedItemId,
      tip: snappedPt ? null : targetPt,
    }
  }, [wireDrag, geometry.modelPorts, geometry.rolePorts, activeLaneIndexById])

  const editingSeat =
    activeTab === 'team' && editingDefaultSeatId
      ? activeSeats.find((s) => s.seatId === editingDefaultSeatId) ?? null
      : null
  const editingRole = editingSeat?.roleId ? rolesById.get(editingSeat.roleId) : undefined

  const assignedRoles = useMemo(
    () => publishedRoles.filter((r) => !!effectiveRoleDefaultById[r.id]),
    [publishedRoles, effectiveRoleDefaultById],
  )
  const unassignedRoles = useMemo(
    () => publishedRoles.filter((r) => !effectiveRoleDefaultById[r.id]),
    [publishedRoles, effectiveRoleDefaultById],
  )

  // Render a single Team Seat Role Node card
  const renderTeamSeatCard = (seat: Seat, insideGroup: boolean) => {
    const rawDepth = depths.get(seat.seatId) ?? 0
    const subIndent = insideGroup ? Math.max(0, Math.min(rawDepth - 1, 2)) * 10 : 0
    const editable = editableSeatSet.has(seat.seatId)
    const selected = selectedSet.has(seat.seatId)
    const isLeader = seat.seatId === team.run.leaderSeatId
    const reportCount = directReportCount.get(seat.seatId) ?? 0
    const role = seat.roleId ? rolesById.get(seat.roleId) : undefined
    const draft = draftBySeatId[seat.seatId]
    const initial = initialEffective[seat.seatId]
    const src = seatSource[seat.seatId] ?? 'override'
    const prevSrc = initialSources[seat.seatId] ?? 'override'
    const changed = (!!draft && !sameSelection(draft, initial)) || src !== prevSrc
    const currentLaneId = seatLane[seat.seatId]
    const accent = String((currentLaneId ? activeLaneIndexById.get(currentLaneId) ?? 0 : 0) % 5)
    const roleDefault = seat.roleId ? (initialRoleDefaults[seat.roleId] ?? role?.defaultModel) : undefined
    const stagedRoleDefault = seat.roleId ? effectiveRoleDefaultById[seat.roleId] : undefined
    const roleCanSaveDefault = !!role && role.revision !== null
    const hasStagedDefault =
      !!stagedRoleDefault && !sameSelection(stagedRoleDefault, roleDefault)
    const isEditingDefault = editingDefaultSeatId === seat.seatId
    const isDragged = draggedItemSet?.has(seat.seatId) ?? false
    const isMagneticTarget =
      wireDrag?.kind === 'model-to-item' && wireDrag.snappedItemId === seat.seatId
    const isLinkedHover =
      !wireDrag &&
      !marqueeRect &&
      ((hoveredLaneId !== null && currentLaneId === hoveredLaneId) ||
        hoveredItemId === seat.seatId)
    const isOverride = src === 'override' && !!seat.roleId
    const canQuickRestore =
      isOverride &&
      editable &&
      !!stagedRoleDefault &&
      isSelectionAvailable(stagedRoleDefault, catalog)

    return (
      <article
        key={seat.seatId}
        ref={(el) => {
          if (el) itemCardRefs.current.set(seat.seatId, el)
          else itemCardRefs.current.delete(seat.seatId)
        }}
        className="rt-role-node rt-role-node--team"
        data-seat-id={seat.seatId}
        data-accent={accent}
        data-source={src}
        data-selected={selected || undefined}
        data-changed={changed || undefined}
        data-dragging={isDragged || undefined}
        data-magnetic={isMagneticTarget || undefined}
        data-linked={isLinkedHover || undefined}
        data-readonly={!editable || undefined}
        style={subIndent ? { marginInlineStart: `${subIndent}px` } : undefined}
        onPointerEnter={() => setHoveredItemId(seat.seatId)}
        onPointerLeave={() =>
          setHoveredItemId((prev) => (prev === seat.seatId ? null : prev))
        }
        onPointerDown={(e) => handleItemPointerDown(e, seat.seatId)}
      >
        <span
          ref={(el) => {
            if (el) itemPortRefs.current.set(seat.seatId, el)
            else itemPortRefs.current.delete(seat.seatId)
          }}
          className="rt-port rt-port-in"
          data-active={isMagneticTarget || isLinkedHover || selected || undefined}
          aria-hidden="true"
        />

        <div className="rt-role-node-top">
          <span className="rt-role-node-name" title={seat.displayName}>
            {seat.displayName}
          </span>
          {isLeader && (
            <span className="rt-org-badge" data-role="leader">
              {t('orgTreeLeaderBadge')}
            </span>
          )}
          {!isLeader && reportCount > 0 && (
            <span className="rt-org-badge" data-role="manager">
              {t('orgTreeManagerBadge')}
            </span>
          )}
          {!seat.roleId && (
            <span className="rt-org-badge" data-role="temp" title={t('modelRoutingNoRole')}>
              {t('modelRoutingTempShort')}
            </span>
          )}
          {changed && (
            <span
              className="rt-role-node-changed-dot"
              title={t('modelRoutingChangedBadge')}
              aria-label={t('modelRoutingChangedBadge')}
            />
          )}
          {!editable && (
            <span
              className="rt-role-node-lock"
              title={t('modelRoutingLegacyLeaderHint')}
              aria-label={t('modelRoutingLegacyLeaderHint')}
            >
              🔒
            </span>
          )}

          {isOverride && editable ? (
            <span className="rt-role-node-override-wrap">
              {canQuickRestore && (
                <button
                  type="button"
                  className="rt-role-node-restore-btn"
                  title={t('modelRoutingRestoreDefault')}
                  aria-label={`${seat.displayName} · ${t('modelRoutingRestoreDefault')}`}
                  disabled={action.busy}
                  onClick={(e) => {
                    e.stopPropagation()
                    restoreSeatToDefault(seat)
                  }}
                >
                  ↺
                </button>
              )}
              {roleCanSaveDefault ? (
                <button
                  type="button"
                  className="rt-role-node-override-btn"
                  aria-expanded={isEditingDefault}
                  aria-haspopup="dialog"
                  data-staged={hasStagedDefault || undefined}
                  disabled={action.busy}
                  title={t('modelRoutingOverrideTooltip').replace('{model}', () =>
                    formatModelChoice(roleDefault, catalog, t),
                  )}
                  onClick={(e) => {
                    e.stopPropagation()
                    openRoleDefaultPopover(seat.seatId)
                  }}
                >
                  {t('modelRoutingOverrideBadge')}
                </button>
              ) : (
                <span
                  className="rt-role-node-override-badge"
                  title={t('modelRoutingRoleDefaultReadonly')}
                >
                  {t('modelRoutingOverrideBadge')}
                </span>
              )}
            </span>
          ) : (
            seat.roleId &&
            roleCanSaveDefault && (
              <button
                type="button"
                className="rt-role-node-default-action"
                aria-expanded={isEditingDefault}
                aria-haspopup="dialog"
                data-staged={hasStagedDefault || undefined}
                data-visible={isEditingDefault || hasStagedDefault || undefined}
                disabled={action.busy}
                title={t('modelRoutingEditRoleDefault')}
                onClick={(e) => {
                  e.stopPropagation()
                  openRoleDefaultPopover(seat.seatId)
                }}
              >
                {t('modelRoutingDefaultAction')}
              </button>
            )
          )}
        </div>
      </article>
    )
  }

  // Render a single Published Role Default Node card (Tab 2)
  const renderRoleDefaultCard = (role: RoleChoice) => {
    const selected = selectedSet.has(role.id)
    const def = effectiveRoleDefaultById[role.id]
    const base = initialRoleDefaults[role.id] ?? role.defaultModel
    const changed = !!def && !sameSelection(def, base)
    const laneId = roleLaneByRoleId[role.id]
    const accent = String((laneId ? activeLaneIndexById.get(laneId) ?? 0 : 0) % 5)
    const isDragged = draggedItemSet?.has(role.id) ?? false
    const isMagneticTarget =
      wireDrag?.kind === 'model-to-item' && wireDrag.snappedItemId === role.id
    const isLinkedHover =
      !wireDrag &&
      !marqueeRect &&
      ((hoveredLaneId !== null && laneId === hoveredLaneId) || hoveredItemId === role.id)
    const stats = followerStatsByRole.get(role.id)
    const followerText =
      stats && stats.teamCount > 0
        ? t('modelRoutingFollowersCount').replace('{n}', String(stats.teamCount))
        : t('modelRoutingFollowersNone')

    return (
      <article
        key={role.id}
        ref={(el) => {
          if (el) itemCardRefs.current.set(role.id, el)
          else itemCardRefs.current.delete(role.id)
        }}
        className="rt-role-node"
        data-role-id={role.id}
        data-accent={accent}
        data-selected={selected || undefined}
        data-changed={changed || undefined}
        data-dragging={isDragged || undefined}
        data-magnetic={isMagneticTarget || undefined}
        data-linked={isLinkedHover || undefined}
        onPointerEnter={() => setHoveredItemId(role.id)}
        onPointerLeave={() => setHoveredItemId((prev) => (prev === role.id ? null : prev))}
        onPointerDown={(e) => handleItemPointerDown(e, role.id)}
      >
        <span
          ref={(el) => {
            if (el) itemPortRefs.current.set(role.id, el)
            else itemPortRefs.current.delete(role.id)
          }}
          className="rt-port rt-port-in"
          data-unwired={!laneId || undefined}
          data-active={isMagneticTarget || isLinkedHover || selected || undefined}
          aria-hidden="true"
        />

        <div className="rt-role-node-top">
          <span className="rt-role-node-name" title={role.name}>
            {role.name}
          </span>
          {changed && (
            <span
              className="rt-role-node-changed-dot"
              title={t('modelRoutingChangedBadge')}
              aria-label={t('modelRoutingChangedBadge')}
            />
          )}
        </div>

        <div className="rt-role-node-sub">
          <small className="rt-role-node-default-muted">
            {followerText}
            {stats && stats.overrideSeats > 0
              ? ` · ${t('modelRoutingFollowersOverridden').replace('{n}', String(stats.overrideSeats))}`
              : ''}
          </small>
        </div>
      </article>
    )
  }

  return (
    <Modal title={`${t('modelRoutingTitle')} · ${run.title}`} close={close} locked={action.busy}>
      <div className="rt-model-routing">
        {/* Top Slim Bar: 2-Tab Switcher + Selection Pill + Presets */}
        <header className="rt-canvas-toolbar">
          <div className="rt-canvas-toolbar-left">
            <div className="rt-canvas-tabs" role="tablist" aria-label={t('modelRoutingTitle')}>
              <button
                type="button"
                role="tab"
                className="rt-canvas-tab"
                aria-selected={activeTab === 'team'}
                disabled={action.busy}
                onClick={() => switchTab('team')}
              >
                <span>{t('modelRoutingTabTeam')}</span>
                {teamSeatUpdates.length > 0 && <span className="rt-canvas-tab-dot" aria-hidden="true" />}
              </button>
              <button
                type="button"
                role="tab"
                className="rt-canvas-tab"
                aria-selected={activeTab === 'defaults'}
                disabled={action.busy}
                onClick={() => switchTab('defaults')}
              >
                <span>{t('modelRoutingTabDefaults')}</span>
                {roleDefaultUpdates.length > 0 && (
                  <span className="rt-canvas-tab-dot" aria-hidden="true" />
                )}
              </button>
            </div>

            {selectedIds.length > 0 && (
              <div className="rt-canvas-selection-pill">
                <span>
                  {t('modelRoutingSelectedHint').replace('{n}', String(selectedIds.length))}
                </span>
                <button
                  type="button"
                  className="rt-canvas-icon-btn"
                  aria-label={t('deselectAll')}
                  onClick={() => setSelectedIds([])}
                >
                  ×
                </button>
              </div>
            )}
          </div>

          {activeTab === 'team' && (
            <div className="rt-canvas-preset-wrap" ref={presetWrapRef}>
              <button
                type="button"
                className="rt-canvas-preset-btn"
                aria-expanded={presetsOpen}
                aria-haspopup="dialog"
                disabled={action.busy}
                onClick={() => {
                  setEditingDefaultSeatId(null)
                  setNewModelPicker(null)
                  setPresetsOpen((prev) => !prev)
                }}
              >
                <span>{t('modelRoutingPresets')}</span>
                <span className="rt-canvas-caret" aria-hidden="true">
                  {presetsOpen ? '▴' : '▾'}
                </span>
              </button>

              {presetsOpen && (
                <div
                  className="rt-canvas-preset-popover"
                  role="dialog"
                  aria-label={t('modelRoutingPresets')}
                >
                  <div className="rt-canvas-popover-head">
                    <strong>{t('modelRoutingPresets')}</strong>
                    <button
                      type="button"
                      className="rt-canvas-icon-btn"
                      aria-label={t('close')}
                      onClick={() => setPresetsOpen(false)}
                    >
                      ×
                    </button>
                  </div>

                  {presets.length > 0 ? (
                    <div className="rt-canvas-preset-list">
                      {presets.map((preset) => (
                        <div key={preset.id} className="rt-canvas-preset-row">
                          <button
                            type="button"
                            className="rt-canvas-preset-apply"
                            disabled={action.busy || presetBusy}
                            onClick={() => applyPresetPreview(preset)}
                          >
                            <span className="rt-canvas-preset-name">{preset.name}</span>
                            <span className="rt-canvas-preset-meta">
                              {t('modelRoutingPresetRoleCount').replace(
                                '{n}',
                                String(Object.keys(preset.roleModels).length || 1),
                              )}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="rt-canvas-icon-btn rt-canvas-preset-del"
                            aria-label={`${t('modelRoutingPresetDelete')} · ${preset.name}`}
                            disabled={action.busy || presetBusy}
                            onClick={() => void deletePreset(preset.id)}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="rt-canvas-preset-empty">{t('modelRoutingPresetsEmpty')}</p>
                  )}

                  <div className="rt-canvas-popover-divider" />

                  <div className="rt-canvas-preset-save-row">
                    <input
                      type="text"
                      value={presetName}
                      placeholder={t('modelRoutingPresetNamePlaceholder')}
                      disabled={action.busy || presetBusy}
                      onChange={(e) => setPresetName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void saveCurrentAsPreset()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="rt-model-routing-mini-btn"
                      disabled={action.busy || presetBusy || !presetName.trim()}
                      onClick={() => void saveCurrentAsPreset()}
                    >
                      {t('modelRoutingPresetSave')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </header>

        {!catalog.length && <Notice>{t('noModels')}</Notice>}

        {/* Main 85% Dot-Grid Node-Wiring Canvas */}
        <div className="rt-canvas-shell" ref={shellRef}>
          <div
            className="rt-canvas-viewport"
            ref={viewportRef}
            data-wiring={wireDrag ? 'true' : undefined}
            data-selecting={marqueeRect ? 'true' : undefined}
            onPointerDown={handleCanvasPointerDown}
          >
            <div className="rt-canvas-stage" ref={stageRef}>
              {/* Center SVG Bezier Wire Layer */}
              <svg
                className="rt-canvas-wires"
                width={geometry.width || undefined}
                height={geometry.height || undefined}
                aria-hidden="true"
              >
                {staticWires.map((wire) => (
                  <g key={`${wire.laneId}:${wire.itemId}`}>
                    {wire.highlighted && (
                      <path
                        d={wire.d}
                        fill="none"
                        stroke={wire.color}
                        strokeWidth={6}
                        strokeOpacity={0.14}
                        strokeLinecap="round"
                      />
                    )}
                    <path
                      d={wire.d}
                      fill="none"
                      stroke={wire.color}
                      strokeWidth={
                        wire.highlighted
                          ? 2.5
                          : wire.dashed
                            ? 1.55
                            : wire.changed
                              ? 2.2
                              : 1.9
                      }
                      strokeDasharray={wire.dashed ? '5 4' : undefined}
                      strokeOpacity={
                        wire.highlighted
                          ? 0.96
                          : wire.dimmed
                            ? 0.14
                            : wire.dashed
                              ? hasFocus
                                ? 0.14
                                : 0.42
                              : wire.changed
                                ? 0.86
                                : hasFocus
                                  ? 0.16
                                  : 0.62
                      }
                      strokeLinecap="round"
                    />
                  </g>
                ))}

                {liveDragWires && (
                  <g className="rt-canvas-live-wires">
                    {liveDragWires.paths.map((item) => (
                      <g key={item.key}>
                        <path
                          d={item.d}
                          fill="none"
                          stroke={liveDragWires.color}
                          strokeWidth={7}
                          strokeOpacity={liveDragWires.snapped ? 0.22 : 0.14}
                          strokeLinecap="round"
                        />
                        <path
                          d={item.d}
                          fill="none"
                          stroke={liveDragWires.color}
                          strokeWidth={2.75}
                          strokeOpacity={0.98}
                          strokeDasharray={liveDragWires.snapped ? undefined : '6 4'}
                          strokeLinecap="round"
                        />
                      </g>
                    ))}
                    {liveDragWires.tip && (
                      <circle
                        cx={liveDragWires.tip.x}
                        cy={liveDragWires.tip.y}
                        r={4.5}
                        fill={liveDragWires.color}
                      />
                    )}
                  </g>
                )}
              </svg>

              {/* Left Column: Model Nodes + Always-On "+ Drop here for a new model" */}
              <section className="rt-canvas-col-models" aria-label={t('modelRoutingLanes')}>
                {activeLanes.map((lane, laneIndex) => {
                  const count = itemCountByLane.get(lane.id) ?? 0
                  const entry = catalog.find(
                    (m) => m.provider === lane.selection.provider && m.model === lane.selection.model,
                  )
                  const efforts = entry?.efforts ?? []
                  const showEffort = efforts.length > 0 || !!lane.selection.reasoningEffort
                  const accent = String(laneIndex % 5)
                  const isMagneticTarget =
                    wireDrag?.kind === 'items-to-model' && wireDrag.snappedLaneId === lane.id
                  const isPotentialTarget =
                    (wireDrag?.kind === 'items-to-model' && wireDrag.snappedLaneId !== lane.id) ||
                    (selectedIds.length > 0 && !wireDrag)
                  const isLinkedHover =
                    !wireDrag &&
                    !marqueeRect &&
                    ((hoveredItemId !== null &&
                      (activeTab === 'team'
                        ? seatLane[hoveredItemId] === lane.id
                        : roleLaneByRoleId[hoveredItemId] === lane.id)) ||
                      hoveredLaneId === lane.id)
                  const canRemove =
                    count === 0 && (activeTab === 'defaults' || activeLanes.length > 1)

                  return (
                    <article
                      key={lane.id}
                      ref={(el) => {
                        if (el) modelCardRefs.current.set(lane.id, el)
                        else modelCardRefs.current.delete(lane.id)
                      }}
                      className="rt-model-node"
                      data-lane-id={lane.id}
                      data-accent={accent}
                      data-effort-open={openEffortLaneId === lane.id || undefined}
                      data-magnetic={isMagneticTarget || undefined}
                      data-potential={isPotentialTarget || undefined}
                      data-linked={isLinkedHover || undefined}
                      onPointerEnter={() => setHoveredLaneId(lane.id)}
                      onPointerLeave={() =>
                        setHoveredLaneId((prev) => (prev === lane.id ? null : prev))
                      }
                      onPointerDown={(e) => handleModelPointerDown(e, lane.id, false)}
                    >
                      <div className="rt-model-node-top">
                        <ModelSelect
                          ariaLabel={t('modelRoutingModelSelect')}
                          selection={lane.selection}
                          catalog={catalog}
                          groupedCatalog={groupedCatalog}
                          disabled={action.busy || !catalog.length}
                          t={t}
                          onChange={(provider, model) => updateLaneModel(lane.id, provider, model)}
                        />
                        <span className="rt-model-node-count" title={`${count}`}>
                          {count}
                        </span>
                        {canRemove && (
                          <button
                            type="button"
                            className="rt-canvas-icon-btn rt-model-node-remove"
                            aria-label={t('modelRoutingRemoveLane')}
                            disabled={action.busy}
                            onClick={() => removeLane(lane.id)}
                          >
                            ×
                          </button>
                        )}
                      </div>

                      {showEffort && (
                        <EffortDropdown
                          ownerId={lane.id}
                          label={t('effort')}
                          efforts={efforts}
                          value={lane.selection.reasoningEffort}
                          disabled={action.busy}
                          open={openEffortLaneId === lane.id}
                          viewportRef={viewportRef}
                          t={t}
                          onToggle={() => {
                            setPresetsOpen(false)
                            setEditingDefaultSeatId(null)
                            setNewModelPicker(null)
                            setOpenEffortLaneId((prev) => (prev === lane.id ? null : lane.id))
                          }}
                          onChange={(effort) => {
                            updateLaneEffort(lane.id, effort)
                            setOpenEffortLaneId(null)
                          }}
                        />
                      )}

                      {isMagneticTarget && wireDrag?.kind === 'items-to-model' && (
                        <div className="rt-model-node-snap-pill">
                          {t('modelRoutingDropHere').replace('{n}', String(wireDrag.itemIds.length))}
                        </div>
                      )}

                      <button
                        type="button"
                        ref={(el) => {
                          if (el) modelPortRefs.current.set(lane.id, el)
                          else modelPortRefs.current.delete(lane.id)
                        }}
                        className="rt-port rt-port-out"
                        data-active={isMagneticTarget || isLinkedHover || undefined}
                        aria-label={`${formatModelChoice(lane.selection, catalog, t)} · ${t('modelRoutingWireFromModel')}`}
                        title={t('modelRoutingWireFromModel')}
                        disabled={action.busy}
                        onPointerDown={(e) => handleModelPointerDown(e, lane.id, true)}
                      />
                    </article>
                  )
                })}

                {/* Always-On Bottom "+ Drop here for a new model" Dashed Zone */}
                {catalog.length > 0 && (
                  <button
                    type="button"
                    ref={(el) => {
                      if (el) modelCardRefs.current.set(NEW_MODEL_TARGET, el)
                      else modelCardRefs.current.delete(NEW_MODEL_TARGET)
                    }}
                    className="rt-new-model-dropzone"
                    aria-expanded={!!newModelPicker}
                    aria-haspopup="dialog"
                    data-magnetic={
                      (wireDrag?.kind === 'items-to-model' &&
                        wireDrag.snappedLaneId === NEW_MODEL_TARGET) ||
                      undefined
                    }
                    data-potential={
                      (wireDrag?.kind === 'items-to-model' &&
                        wireDrag.snappedLaneId !== NEW_MODEL_TARGET) ||
                      (selectedIds.length > 0 && !wireDrag) ||
                      undefined
                    }
                    disabled={action.busy}
                    onClick={() => {
                      setPresetsOpen(false)
                      setEditingDefaultSeatId(null)
                      setNewModelPicker((prev) =>
                        prev ? null : { pendingIds: [...selectedIds] },
                      )
                    }}
                  >
                    <span>
                      {wireDrag?.kind === 'items-to-model' &&
                      wireDrag.snappedLaneId === NEW_MODEL_TARGET
                        ? t('modelRoutingNewModelDropHint')
                        : `+ ${t('modelRoutingNewModelDrop')}`}
                    </span>
                    <span
                      ref={(el) => {
                        if (el) modelPortRefs.current.set(NEW_MODEL_TARGET, el)
                        else modelPortRefs.current.delete(NEW_MODEL_TARGET)
                      }}
                      className="rt-port rt-port-out rt-port-new"
                      aria-hidden="true"
                    />
                  </button>
                )}
              </section>

              {/* Right Column: Real Department Group Frames (Tab 1) or All Published Roles (Tab 2) */}
              <section className="rt-canvas-col-roles" aria-label={t('modelRoutingMembers')}>
                {activeTab === 'team' ? (
                  orgBlocks.map((block) => {
                    if (block.kind === 'seat') {
                      return renderTeamSeatCard(block.seat, false)
                    }
                    const groupSeatIds = block.seats
                      .filter((s) => editableSeatSet.has(s.seatId))
                      .map((s) => s.seatId)
                    const groupSelected =
                      groupSeatIds.length > 0 && groupSeatIds.every((id) => selectedSet.has(id))
                    const groupDragged =
                      groupSeatIds.length > 0 &&
                      !!draggedItemSet &&
                      groupSeatIds.every((id) => draggedItemSet.has(id))

                    return (
                      <div
                        key={`group:${block.manager.seatId}`}
                        className="rt-org-group-frame"
                        data-group-manager={block.manager.seatId}
                        data-group-active={groupSelected || groupDragged || undefined}
                      >
                        <div
                          className="rt-org-group-head"
                          title={t('modelRoutingSelectGroup')}
                          onPointerDown={(e) =>
                            handleGroupHeaderPointerDown(e, block.manager, block.seats)
                          }
                        >
                          <span className="rt-org-group-grip" aria-hidden="true">
                            ⋮⋮
                          </span>
                          <span className="rt-org-group-title">{block.manager.displayName}</span>
                          <span className="rt-org-group-count">
                            {t('modelRoutingGroupCount').replace('{n}', String(block.seats.length))}
                          </span>
                        </div>
                        <div className="rt-org-group-body">
                          {block.seats.map((seat) => renderTeamSeatCard(seat, true))}
                        </div>
                      </div>
                    )
                  })
                ) : (
                  <>
                    {assignedRoles.map(renderRoleDefaultCard)}
                    {unassignedRoles.length > 0 && (
                      <div className="rt-unassigned-group">
                        <div className="rt-unassigned-group-head">
                          {t('modelRoutingUnassignedDefaults')}
                        </div>
                        {unassignedRoles.map(renderRoleDefaultCard)}
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* Marquee Box-Select Rectangle */}
              {marqueeRect && (
                <div
                  className="rt-canvas-marquee"
                  style={{
                    left: `${marqueeRect.x}px`,
                    top: `${marqueeRect.y}px`,
                    width: `${marqueeRect.width}px`,
                    height: `${marqueeRect.height}px`,
                  }}
                />
              )}

              {/* Floating Drag Ghost Card following Cursor */}
              {wireDrag?.kind === 'items-to-model' && (
                <div
                  className="rt-drag-ghost"
                  style={{
                    left: `${wireDrag.cursorX + 12}px`,
                    top: `${Math.max(6, wireDrag.cursorY - 40)}px`,
                  }}
                >
                  <span className="rt-drag-ghost-dot" aria-hidden="true" />
                  <span>{wireDrag.ghostLabel}</span>
                </div>
              )}
            </div>
          </div>

          {/* Floating New Model + Effort Picker Popover */}
          {newModelPicker && catalog.length > 0 && (
            <NewModelPickerPopover
              popoverRef={newModelPickerRef}
              catalog={catalog}
              groupedCatalog={groupedCatalog}
              pendingCount={newModelPicker.pendingIds.length}
              t={t}
              onClose={() => setNewModelPicker(null)}
              onConfirm={(choice) => {
                if (newModelPicker.pendingIds.length > 0) {
                  wireItemsToChoice(newModelPicker.pendingIds, choice)
                  setSelectedIds([])
                } else if (activeTab === 'team') {
                  setTeamLanes((prev) => ensureTeamLaneFor(choice, prev).lanes)
                } else {
                  setDefaultLanes((prev) => ensureDefaultLaneFor(choice, prev).lanes)
                }
                setNewModelPicker(null)
              }}
            />
          )}

          {/* Floating Role Default Popover (Tab 1) */}
          {editingSeat && editingSeat.roleId && editingRole && editingRole.revision !== null && (
            <RoleDefaultPopover
              popoverRef={roleDefaultPopoverRef}
              top={defaultPopoverTop}
              seat={editingSeat}
              role={editingRole}
              savedDefault={initialRoleDefaults[editingSeat.roleId] ?? editingRole.defaultModel}
              draft={draftBySeatId[editingSeat.seatId]}
              seatSource={seatSource[editingSeat.seatId] ?? 'override'}
              editable={editableSeatSet.has(editingSeat.seatId)}
              inlineTarget={inlineRoleDefaults[editingSeat.roleId]}
              catalog={catalog}
              groupedCatalog={groupedCatalog}
              busy={action.busy}
              t={t}
              onClose={() => setEditingDefaultSeatId(null)}
              onChangeModel={(provider, model) => {
                const current =
                  inlineRoleDefaults[editingSeat.roleId!] ??
                  initialRoleDefaults[editingSeat.roleId!] ??
                  editingRole.defaultModel
                const entry = catalog.find((m) => m.provider === provider && m.model === model)
                const prevEffort = current?.reasoningEffort
                const keptEffort =
                  prevEffort && entry?.efforts.some((e) => e.id === prevEffort)
                    ? prevEffort
                    : entry?.defaultEffort && entry.efforts.some((e) => e.id === entry.defaultEffort)
                      ? entry.defaultEffort
                      : undefined
                setRoleDefaultChoice(editingSeat.roleId!, {
                  provider,
                  model,
                  ...(keptEffort ? { reasoningEffort: keptEffort } : {}),
                })
              }}
              onChangeEffort={(effort) => {
                const base =
                  inlineRoleDefaults[editingSeat.roleId!] ??
                  initialRoleDefaults[editingSeat.roleId!] ??
                  editingRole.defaultModel
                if (!base) return
                const reasoningEffort = effort || undefined
                setRoleDefaultChoice(editingSeat.roleId!, {
                  provider: base.provider,
                  model: base.model,
                  ...(reasoningEffort ? { reasoningEffort } : {}),
                })
              }}
              onSetCurrentAsDefault={() => {
                const draft = draftBySeatId[editingSeat.seatId]
                if (draft) setRoleDefaultChoice(editingSeat.roleId!, draft)
              }}
              onRestoreDefault={() => restoreSeatToDefault(editingSeat)}
              onCancelDefaultChange={() => setRoleDefaultChoice(editingSeat.roleId!, undefined)}
            />
          )}
        </div>

        {/* Transparent Follower Sync Bar on "All Role Defaults" Tab */}
        {activeTab === 'defaults' && roleDefaultUpdates.length > 0 && (
          <div className="rt-defaults-sync-bar" role="region" aria-label={t('modelRoutingTabDefaults')}>
            <strong>
              {t('modelRoutingDefaultsUpdateCount').replace(
                '{n}',
                String(roleDefaultUpdates.length),
              )}
            </strong>
            <label className="rt-defaults-sync-check">
              <input
                type="checkbox"
                disabled={action.busy || followerSyncPreview.updates.length === 0}
                checked={syncFollowers && followerSyncPreview.updates.length > 0}
                onChange={(e) => setSyncFollowers(e.target.checked)}
              />
              <span>
                {followerSyncPreview.updates.length > 0
                  ? t('modelRoutingSyncFollowers')
                      .replace('{n}', String(followerSyncPreview.updates.length))
                      .replace('{teams}', () => followerSyncPreview.teamTitles.join('、'))
                  : t('modelRoutingSyncFollowersZero')}
              </span>
            </label>
            {followerSyncPreview.overriddenCount > 0 && (
              <span className="rt-defaults-sync-note">
                {t('modelRoutingOverriddenUnaffected').replace(
                  '{n}',
                  String(followerSyncPreview.overriddenCount),
                )}
              </span>
            )}
          </div>
        )}

        {(action.error || statusMessage) && <Notice>{action.error || statusMessage}</Notice>}

        {/* Minimal Single-Row Footer */}
        <footer className="rt-model-routing-footer">
          <small className="rt-model-routing-summary">
            {totalChanges === 0
              ? t(activeTab === 'team' ? 'modelRoutingHint' : 'modelRoutingHintDefaults')
              : [
                  currentTeamSummaryCount > 0 &&
                    t('modelRoutingSummaryCurrent').replace('{n}', String(currentTeamSummaryCount)),
                  otherTeamFollowerCount > 0 &&
                    t('modelRoutingSummaryOther').replace('{n}', String(otherTeamFollowerCount)),
                  roleDefaultUpdates.length > 0 &&
                    t('modelRoutingSummaryDefaults').replace('{n}', String(roleDefaultUpdates.length)),
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </small>
          <div className="rt-model-routing-footer-actions">
            <button type="button" disabled={action.busy} onClick={close}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="rt-primary"
              disabled={action.busy || totalChanges === 0}
              onClick={applyChanges}
            >
              {t('modelRoutingApply')}
            </button>
          </div>
        </footer>
      </div>
    </Modal>
  )
}

function NewModelPickerPopover({
  popoverRef,
  catalog,
  groupedCatalog,
  pendingCount,
  t,
  onClose,
  onConfirm,
}: {
  popoverRef: React.MutableRefObject<HTMLDivElement | null>
  catalog: readonly CatalogModelEntry[]
  groupedCatalog: readonly (readonly [string, CatalogModelEntry[]])[]
  pendingCount: number
  t: (key: Labels) => string
  onClose: () => void
  onConfirm: (choice: ModelChoice) => void
}) {
  const [query, setQuery] = useState('')
  const initialEntry = catalog.find((m) => m.isDefault) ?? catalog[0]
  const [selectedPair, setSelectedPair] = useState(() =>
    initialEntry ? modelPairKey(initialEntry.provider, initialEntry.model) : '',
  )
  const [selectedEffort, setSelectedEffort] = useState<string | undefined>(() =>
    initialEntry?.defaultEffort &&
    initialEntry.efforts.some((e) => e.id === initialEntry.defaultEffort)
      ? initialEntry.defaultEffort
      : undefined,
  )

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return groupedCatalog
    return groupedCatalog
      .map(
        ([provider, list]) =>
          [
            provider,
            list.filter(
              (m) =>
                m.name.toLowerCase().includes(q) ||
                m.model.toLowerCase().includes(q) ||
                provider.toLowerCase().includes(q),
            ),
          ] as const,
      )
      .filter(([, list]) => list.length > 0)
  }, [groupedCatalog, query])

  const selectedEntry = useMemo(
    () => catalog.find((m) => modelPairKey(m.provider, m.model) === selectedPair) ?? catalog[0],
    [catalog, selectedPair],
  )

  const selectEntry = (entry: CatalogModelEntry) => {
    setSelectedPair(modelPairKey(entry.provider, entry.model))
    const nextEffort =
      entry.defaultEffort && entry.efforts.some((e) => e.id === entry.defaultEffort)
        ? entry.defaultEffort
        : undefined
    setSelectedEffort(nextEffort)
    // If model has no reasoning efforts, clicking directly confirms!
    if (entry.efforts.length === 0) {
      onConfirm({ provider: entry.provider, model: entry.model })
    }
  }

  const handleConfirm = () => {
    if (!selectedEntry) return
    onConfirm({
      provider: selectedEntry.provider,
      model: selectedEntry.model,
      ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
    })
  }

  return (
    <div
      ref={popoverRef}
      className="rt-new-model-picker"
      role="dialog"
      aria-label={t('modelRoutingNewModelDrop')}
    >
      <div className="rt-canvas-popover-head">
        <strong>
          {pendingCount > 0
            ? t('modelRoutingNewModelPickerTitle').replace('{n}', String(pendingCount))
            : t('modelRoutingNewModelAdd')}
        </strong>
        <button
          type="button"
          className="rt-canvas-icon-btn"
          aria-label={t('close')}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {catalog.length > 5 && (
        <input
          type="search"
          className="rt-new-model-search"
          value={query}
          placeholder={t('modelRoutingNewModelSearch')}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}

      <div className="rt-new-model-list" role="listbox" aria-label={t('modelRoutingModelSelect')}>
        {filteredGroups.length > 0 ? (
          filteredGroups.map(([provider, list]) => (
            <div key={provider}>
              {groupedCatalog.length > 1 && (
                <div className="rt-new-model-group-label">{provider}</div>
              )}
              <div className="rt-new-model-group-items">
                {list.map((entry) => {
                  const pair = modelPairKey(entry.provider, entry.model)
                  const active = selectedEntry && modelPairKey(selectedEntry.provider, selectedEntry.model) === pair
                  return (
                    <button
                      key={pair}
                      type="button"
                      role="option"
                      aria-selected={!!active}
                      className="rt-new-model-option"
                      onClick={() => selectEntry(entry)}
                    >
                      <span>{entry.name}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))
        ) : (
          <p className="rt-canvas-preset-empty">{t('modelRoutingNoMatchingModels')}</p>
        )}
      </div>

      {selectedEntry && selectedEntry.efforts.length > 0 && (
        <div className="rt-new-model-picker-efforts">
          <AdaptiveEffortControl
            label={t('effort')}
            efforts={selectedEntry.efforts}
            value={selectedEffort}
            compact
            t={t}
            onChange={(ef) => setSelectedEffort(ef || undefined)}
          />
        </div>
      )}

      <div className="rt-new-model-picker-footer">
        <button type="button" className="rt-model-routing-mini-btn" onClick={onClose}>
          {t('cancel')}
        </button>
        <button
          type="button"
          className="rt-primary"
          disabled={!selectedEntry}
          onClick={handleConfirm}
        >
          {pendingCount > 0 ? t('modelRoutingNewModelConfirm') : t('modelRoutingNewModelAdd')}
        </button>
      </div>
    </div>
  )
}

function RoleDefaultPopover({
  popoverRef,
  top,
  seat,
  role,
  savedDefault,
  draft,
  seatSource,
  editable,
  inlineTarget,
  catalog,
  groupedCatalog,
  busy,
  t,
  onClose,
  onChangeModel,
  onChangeEffort,
  onSetCurrentAsDefault,
  onRestoreDefault,
  onCancelDefaultChange,
}: {
  popoverRef: React.MutableRefObject<HTMLDivElement | null>
  top: number
  seat: Seat
  role: RoleChoice
  savedDefault?: ModelChoice
  draft?: ModelChoice
  seatSource: ModelSource
  editable: boolean
  inlineTarget?: ModelChoice
  catalog: readonly CatalogModelEntry[]
  groupedCatalog: readonly (readonly [string, CatalogModelEntry[]])[]
  busy: boolean
  t: (key: Labels) => string
  onClose: () => void
  onChangeModel: (provider: string, model: string) => void
  onChangeEffort: (effort: string) => void
  onSetCurrentAsDefault: () => void
  onRestoreDefault: () => void
  onCancelDefaultChange: () => void
}) {
  const activeDefaultChoice = inlineTarget ?? savedDefault
  const defaultEntry = activeDefaultChoice
    ? catalog.find(
        (m) =>
          m.provider === activeDefaultChoice.provider &&
          m.model === activeDefaultChoice.model,
      )
    : undefined
  const defaultEfforts = defaultEntry?.efforts ?? []
  const showDefaultEffort =
    !!activeDefaultChoice && (defaultEfforts.length > 0 || !!activeDefaultChoice.reasoningEffort)
  const canApplyDraftAsDefault =
    !!draft &&
    isSelectionAvailable(draft, catalog) &&
    !sameSelection(activeDefaultChoice, draft)
  const canRestore =
    editable &&
    !!activeDefaultChoice &&
    isSelectionAvailable(activeDefaultChoice, catalog) &&
    (seatSource === 'override' || !sameSelection(activeDefaultChoice, draft))
  const canUndo = !!inlineTarget && !sameSelection(inlineTarget, savedDefault)

  return (
    <div
      ref={popoverRef}
      className="rt-role-default-popover"
      role="dialog"
      aria-label={`${t('modelRoutingRoleDefault')}${role.name}`}
      style={{ top: `${top}px` }}
    >
      <div className="rt-canvas-popover-head">
        <span>
          {t('modelRoutingRoleDefault')}
          <strong>{role.name}</strong>
        </span>
        <button
          type="button"
          className="rt-canvas-icon-btn"
          aria-label={t('modelRoutingDone')}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <small className="rt-role-default-popover-origin">
        {t('modelRoutingOriginalDefault').replace('{model}', () =>
          formatModelChoice(savedDefault, catalog, t),
        )}
      </small>

      <ModelSelect
        ariaLabel={t('modelRoutingDefaultModelSelect')}
        selection={activeDefaultChoice}
        catalog={catalog}
        groupedCatalog={groupedCatalog}
        disabled={busy || !catalog.length}
        allowUnset={!activeDefaultChoice}
        t={t}
        onChange={onChangeModel}
      />

      {showDefaultEffort && activeDefaultChoice && (
        <AdaptiveEffortControl
          label={t('modelRoutingDefaultEffort')}
          efforts={defaultEfforts}
          value={activeDefaultChoice.reasoningEffort}
          disabled={busy}
          compact
          t={t}
          onChange={onChangeEffort}
        />
      )}

      <div className="rt-role-default-popover-actions">
        {canApplyDraftAsDefault && (
          <button
            type="button"
            className="rt-model-routing-mini-btn"
            disabled={busy}
            onClick={onSetCurrentAsDefault}
          >
            {t('modelRoutingSetAsDefault')}
          </button>
        )}
        {canRestore && (
          <button
            type="button"
            className="rt-model-routing-mini-btn"
            disabled={busy}
            onClick={onRestoreDefault}
          >
            {t('modelRoutingRestoreDefault')}
          </button>
        )}
        {canUndo && (
          <button
            type="button"
            className="rt-model-routing-mini-btn"
            disabled={busy}
            onClick={onCancelDefaultChange}
          >
            {t('modelRoutingCancelSetDefault')}
          </button>
        )}
      </div>

      {!editable && (
        <small className="rt-role-node-default-muted">
          {seat.displayName} · {t('modelRoutingLegacyLeaderHint')}
        </small>
      )}
    </div>
  )
}

function ModelSelect({
  ariaLabel,
  selection,
  catalog,
  groupedCatalog,
  disabled,
  allowUnset,
  t,
  onChange,
}: {
  ariaLabel: string
  selection?: ModelChoice
  catalog: readonly CatalogModelEntry[]
  groupedCatalog: readonly (readonly [string, CatalogModelEntry[]])[]
  disabled?: boolean
  allowUnset?: boolean
  t: (key: Labels) => string
  onChange: (provider: string, model: string) => void
}) {
  const pairValue = selection ? modelPairKey(selection.provider, selection.model) : ''
  const entry = selection
    ? catalog.find((m) => m.provider === selection.provider && m.model === selection.model)
    : undefined
  const missingModel = !!selection && !entry

  return (
    <select
      className="rt-model-routing-select"
      aria-label={ariaLabel}
      disabled={disabled}
      value={pairValue}
      onChange={(e) => {
        const raw = e.target.value
        const sep = raw.indexOf('\0')
        if (sep < 0) return
        onChange(raw.slice(0, sep), raw.slice(sep + 1))
      }}
    >
      {allowUnset && <option value="">{t('modelRoutingUnset')}</option>}
      {missingModel && selection && (
        <option value={pairValue}>
          {selection.provider} / {selection.model} · {t('unavailableModel')}
        </option>
      )}
      {groupedCatalog.length > 1
        ? groupedCatalog.map(([provider, list]) => (
            <optgroup key={provider} label={provider}>
              {list.map((item) => (
                <option
                  key={modelPairKey(item.provider, item.model)}
                  value={modelPairKey(item.provider, item.model)}
                >
                  {item.name}
                </option>
              ))}
            </optgroup>
          ))
        : catalog.map((item) => (
            <option
              key={modelPairKey(item.provider, item.model)}
              value={modelPairKey(item.provider, item.model)}
            >
              {item.name}
            </option>
          ))}
    </select>
  )
}

function shouldUseEffortDropdown(efforts: readonly { id: string; name: string }[]): boolean {
  return efforts.length > 4 || efforts.some((e) => e.name.length > 10)
}

function AdaptiveEffortControl({
  label,
  efforts,
  value,
  disabled,
  compact,
  t,
  onChange,
}: {
  label: string
  efforts: readonly { id: string; name: string }[]
  value: string | undefined
  disabled?: boolean
  compact?: boolean
  t: (key: Labels) => string
  onChange: (effort: string) => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (wrapRef.current && target && !wrapRef.current.contains(target)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  if (!efforts.length && !value) return null
  if (shouldUseEffortDropdown(efforts)) {
    return (
      <div ref={wrapRef} className="rt-effort-adaptive-wrap">
        <EffortDropdown
          ownerId="popover-effort"
          label={label}
          efforts={efforts}
          value={value}
          disabled={disabled}
          open={open}
          preferUp
          t={t}
          onToggle={() => setOpen((prev) => !prev)}
          onChange={(ef) => {
            onChange(ef)
            setOpen(false)
          }}
        />
      </div>
    )
  }

  return (
    <EffortSegmentedControl
      label={label}
      efforts={efforts}
      value={value}
      disabled={disabled}
      compact={compact}
      t={t}
      onChange={onChange}
    />
  )
}

function EffortDropdown({
  ownerId,
  label,
  efforts,
  value,
  disabled,
  open,
  viewportRef,
  preferUp,
  t,
  onToggle,
  onChange,
}: {
  ownerId: string
  label: string
  efforts: readonly { id: string; name: string }[]
  value: string | undefined
  disabled?: boolean
  open: boolean
  viewportRef?: React.MutableRefObject<HTMLDivElement | null>
  preferUp?: boolean
  t: (key: Labels) => string
  onToggle: () => void
  onChange: (effort: string) => void
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [placement, setPlacement] = useState<'bottom' | 'top'>(preferUp ? 'top' : 'bottom')

  useLayoutEffect(() => {
    if (!open) return
    if (preferUp) {
      setPlacement('top')
      return
    }
    const triggerEl = triggerRef.current
    const vpEl = viewportRef?.current
    if (!triggerEl || !vpEl) {
      setPlacement('bottom')
      return
    }
    const tr = triggerEl.getBoundingClientRect()
    const vr = vpEl.getBoundingClientRect()
    const spaceBelow = vr.bottom - tr.bottom
    const spaceAbove = tr.top - vr.top
    setPlacement(spaceBelow < 180 && spaceAbove > spaceBelow ? 'top' : 'bottom')
  }, [open, preferUp, viewportRef])

  if (!efforts.length && !value) return null
  const missingEffort = !!value && !efforts.some((e) => e.id === value)
  const matched = value ? efforts.find((e) => e.id === value) : undefined
  const currentLabel = !value
    ? t('modelDefault')
    : matched
      ? matched.name
      : `${value} · ${t('unavailableModel')}`

  return (
    <div
      className="rt-effort-dropdown"
      data-effort-owner={ownerId}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        className="rt-effort-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-open={open || undefined}
        data-invalid={missingEffort || undefined}
        disabled={disabled}
        title={currentLabel}
        onClick={onToggle}
      >
        <span className="rt-effort-trigger-dot" aria-hidden="true" />
        <span className="rt-effort-trigger-prefix">{t('modelRoutingEffortShort')}</span>
        <span className="rt-effort-trigger-sep" aria-hidden="true">·</span>
        <span className="rt-effort-trigger-value">{currentLabel}</span>
        <span className="rt-canvas-caret" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>

      {open && (
        <div
          className="rt-effort-menu"
          role="listbox"
          aria-label={label}
          data-placement={placement}
        >
          <button
            type="button"
            role="option"
            className="rt-effort-option"
            aria-selected={!value}
            disabled={disabled}
            onClick={() => onChange('')}
          >
            <span className="rt-effort-option-label">{t('modelDefault')}</span>
            {!value && (
              <span className="rt-effort-option-check" aria-hidden="true">
                ✓
              </span>
            )}
          </button>

          {missingEffort && value && (
            <button
              type="button"
              role="option"
              className="rt-effort-option"
              aria-selected={true}
              data-invalid="true"
              disabled
            >
              <span className="rt-effort-option-label">
                {value} · {t('unavailableModel')}
              </span>
              <span className="rt-effort-option-check" aria-hidden="true">
                ✓
              </span>
            </button>
          )}

          {efforts.map((ef) => {
            const active = value === ef.id
            return (
              <button
                key={ef.id}
                type="button"
                role="option"
                className="rt-effort-option"
                aria-selected={active}
                disabled={disabled}
                onClick={() => onChange(ef.id)}
              >
                <span className="rt-effort-option-label">{ef.name}</span>
                {active && (
                  <span className="rt-effort-option-check" aria-hidden="true">
                    ✓
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function EffortSegmentedControl({
  label,
  efforts,
  value,
  disabled,
  compact,
  t,
  onChange,
}: {
  label: string
  efforts: readonly { id: string; name: string }[]
  value: string | undefined
  disabled?: boolean
  compact?: boolean
  t: (key: Labels) => string
  onChange: (effort: string) => void
}) {
  if (!efforts.length && !value) return null
  const missingEffort = !!value && !efforts.some((e) => e.id === value)

  return (
    <div
      className="rt-effort-segmented"
      role="group"
      aria-label={label}
      data-compact={compact || undefined}
    >
      <button
        type="button"
        className="rt-effort-pill"
        disabled={disabled}
        aria-pressed={!value}
        onClick={() => onChange('')}
      >
        {t('modelDefault')}
      </button>
      {missingEffort && value && (
        <button
          type="button"
          className="rt-effort-pill"
          disabled
          aria-pressed={true}
          data-invalid="true"
        >
          {value} · {t('unavailableModel')}
        </button>
      )}
      {efforts.map((ef) => (
        <button
          key={ef.id}
          type="button"
          className="rt-effort-pill"
          disabled={disabled}
          aria-pressed={value === ef.id}
          onClick={() => onChange(ef.id)}
        >
          {ef.name}
        </button>
      ))}
    </div>
  )
}
