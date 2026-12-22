import { createHash } from 'node:crypto'
import {
  FederationError, federatedRunSchema, topologyRequestSchema,
  type FederatedSeat, type ReorgActivity, type TopologyDiff, type TopologyDraft,
  type TopologyReceipt, type TopologyRequest,
} from '../../shared/federation.js'
import type { FederationStore } from './store.js'

type Node = TopologyDraft['seats'][number]
const invalid = (message: string): never => { throw new FederationError('INVALID_TOPOLOGY', message) }
const undoConflict = (): never => { throw new FederationError('UNDO_CONFLICT') }
const active = (seats: readonly FederatedSeat[]) => seats.filter(s => s.status === 'active')
const bySeat = <T extends { seatId: string }>(seats: readonly T[]) => new Map(seats.map(s => [s.seatId, s]))
function node({ seatId, runId, parentSeatId, displayName, roleId, currentSessionId, currentGeneration }: FederatedSeat): Node {
  return { seatId, runId, parentSeatId, displayName, roleId, currentSessionId, currentGeneration }
}

export function validateTopology(runId: string, draft: TopologyDraft, maxDepth: number | null = null) {
  const seats = bySeat(draft.seats)
  if (seats.size !== draft.seats.length) invalid('Duplicate seat')
  if (new Set(draft.seats.map(s => s.currentSessionId)).size !== seats.size) invalid('Duplicate session')
  if (seats.get(draft.leaderSeatId)?.parentSeatId !== null) invalid('Leader must be the root')
  // Count the root as level one. Every node must reach that same root within the bound.
  for (const seat of seats.values()) {
    if (seat.runId !== runId) invalid('Foreign seat')
    let current = seat
    const visited = new Set<string>()
    while (true) {
      if (visited.has(current.seatId)) invalid('Parent cycle')
      visited.add(current.seatId)
      if (maxDepth != null && visited.size > maxDepth) invalid('Maximum depth exceeded')
      if (current.parentSeatId === null) {
        if (current.seatId !== draft.leaderSeatId) invalid('Multiple roots')
        break
      }
      current = seats.get(current.parentSeatId) ?? invalid('Missing parent')
    }
  }
}

export function isDescendantOf(seats: readonly FederatedSeat[], candidateSeatId: string, ancestorSeatId: string) {
  if (candidateSeatId === ancestorSeatId) return false
  const nodes = bySeat(active(seats))
  const ancestor = nodes.get(ancestorSeatId)
  let cursor = nodes.get(candidateSeatId)
  const visited = new Set<string>()
  while (ancestor && cursor && cursor.runId === ancestor.runId && !visited.has(cursor.seatId)) {
    if (cursor.parentSeatId === ancestor.seatId) return true
    visited.add(cursor.seatId)
    cursor = cursor.parentSeatId ? nodes.get(cursor.parentSeatId) : undefined
  }
  return false
}

const addressUnavailable = (): never => { throw new FederationError('ADDRESS_UNAVAILABLE') }
const address = ({ seatId, displayName }: FederatedSeat) => ({ seatId, displayName })
export function projectNeighborhood(seats: readonly FederatedSeat[], viewerSeatId: string) {
  const viewer = seats.find(s => s.seatId === viewerSeatId && s.status === 'active') ?? addressUnavailable()
  const others = seats.filter(s => s.runId === viewer.runId && s.status === 'active' && s.seatId !== viewerSeatId)
  const parent = others.find(s => s.seatId === viewer.parentSeatId)
  return {
    parent: parent ? address(parent) : null,
    siblings: parent ? others.filter(s => s.parentSeatId === parent.seatId).map(address) : [],
    children: others.filter(s => s.parentSeatId === viewerSeatId).map(address),
  }
}

export function authorizeMessage(seats: readonly FederatedSeat[], fromSeatId: string, toSeatId: string) {
  const { parent, siblings, children } = projectNeighborhood(seats, fromSeatId)
  if (![parent, ...siblings, ...children].some(s => s?.seatId === toSeatId)) addressUnavailable()
  return true
}
export function authorizeInterrupt(seats: readonly FederatedSeat[], fromSeatId: string, toSeatId: string) {
  if (!projectNeighborhood(seats, fromSeatId).children.some(s => s.seatId === toSeatId)) addressUnavailable()
  return true
}

export function buildLeaderTransferDraft(seats: readonly FederatedSeat[], newLeaderSeatId: string): TopologyDraft {
  const nodes = active(seats).map(node)
  if (!nodes.some(s => s.seatId === newLeaderSeatId)) invalid('New leader is unavailable')
  for (const seat of nodes) {
    if (seat.seatId === newLeaderSeatId) seat.parentSeatId = null
    else if (seat.parentSeatId === null) seat.parentSeatId = newLeaderSeatId
  }
  return { leaderSeatId: newLeaderSeatId, seats: nodes }
}

/** Compare stored snapshots, including tombstones for removed seats. */
export function diffTopology(before: readonly FederatedSeat[], after: readonly FederatedSeat[],
  previousLeaderSeatId: string | null, leaderSeatId: string): TopologyDiff {
  const prior = bySeat(before)
  const oldParents = new Set(active(before).map(s => s.parentSeatId))
  const newParents = new Set(active(after).map(s => s.parentSeatId))
  const changes: TopologyDiff['changes'] = []
  const moved: TopologyDiff['moved'] = []
  for (const seat of after) {
    const old = prior.get(seat.seatId)
    if (old && old.parentSeatId === seat.parentSeatId && old.displayName === seat.displayName &&
      old.status === seat.status && old.roleId === seat.roleId) continue
    changes.push({ seatId: seat.seatId, before: old ?? null, after: seat })
    if (old?.status === 'active' && seat.status === 'active' && old.parentSeatId !== seat.parentSeatId)
      moved.push({ seatId: seat.seatId, from: old.parentSeatId, to: seat.parentSeatId })
  }
  return {
    changes, moved, promoted: previousLeaderSeatId === leaderSeatId ? null : leaderSeatId,
    demoted: previousLeaderSeatId === leaderSeatId ? null : previousLeaderSeatId,
    becameManagers: active(after).filter(s => !oldParents.has(s.seatId) && newParents.has(s.seatId)).map(s => s.seatId),
    becameLeaves: active(after).filter(s => oldParents.has(s.seatId) && !newParents.has(s.seatId)).map(s => s.seatId),
  }
}

export function buildUndoTopologyDraft(receipt: TopologyReceipt, currentSeats: readonly FederatedSeat[]): TopologyDraft {
  const seats = bySeat(currentSeats.filter(s => s.runId === receipt.runId))
  const nodes = bySeat(active([...seats.values()]).map(node))
  for (const { seatId, before, after } of receipt.diff.changes) {
    const current = seats.get(seatId)
    if (!current || current.currentGeneration !== after.currentGeneration || current.currentSessionId !== after.currentSessionId ||
      current.status !== after.status || current.tenure !== after.tenure || current.parentSeatId !== after.parentSeatId ||
      current.roleId !== after.roleId) return undoConflict()
    if (!before || before.status !== after.status || before.displayName !== after.displayName) {
      if (current.displayName !== after.displayName) return undoConflict()
    }
    if (!before || before.status === 'archived') {
      nodes.delete(seatId)
    } else {
      const restored = node(current)
      if (before.parentSeatId !== after.parentSeatId) restored.parentSeatId = before.parentSeatId
      if (before.displayName !== after.displayName) restored.displayName = before.displayName
      if (before.roleId !== after.roleId) restored.roleId = before.roleId
      nodes.set(seatId, restored)
    }
  }
  const roots = [...nodes.values()].filter(s => s.parentSeatId === null)
  if (roots.length !== 1) return undoConflict()
  const draft = { leaderSeatId: roots[0].seatId, seats: [...nodes.values()] }
  // A subsequently added child can make removal of its parent impossible.
  try { validateTopology(receipt.runId, draft, Infinity) } catch { return undoConflict() }
  return draft
}

function materialize(runId: string, current: FederatedSeat[], draft: TopologyDraft, now: string, undo?: TopologyReceipt) {
  const rows = bySeat(current)
  const kept = new Set<string>()
  for (const next of draft.seats) {
    kept.add(next.seatId)
    const old = rows.get(next.seatId)
    if (!old) {
      rows.set(next.seatId, { ...next, runId, status: 'active', tenure: 1, updatedAt: now })
      continue
    }
    if (old.currentSessionId !== next.currentSessionId || old.currentGeneration !== next.currentGeneration)
      invalid('Topology edits cannot rebind a session or generation')
    if (old.status === 'archived' && !undo?.diff.changes.some(c => c.seatId === old.seatId && c.before?.status === 'active'))
      invalid('Archived seat identity cannot be reused')
    const edgeChanged = old.parentSeatId !== next.parentSeatId || old.status !== 'active'
    const roleChanged = old.roleId !== next.roleId
    if (edgeChanged || roleChanged || old.displayName !== next.displayName)
      rows.set(old.seatId, { ...old, ...next, status: 'active', tenure: old.tenure + Number(edgeChanged), updatedAt: now })
  }
  for (const old of current) {
    if (old.status === 'active' && !kept.has(old.seatId))
      rows.set(old.seatId, { ...old, status: 'archived', tenure: old.tenure + 1, updatedAt: now })
  }
  return [...rows.values()]
}

/** A first full draft at revision zero creates the run. Read live activity inside the serialized transaction. */
export function applyTopology(
  store: FederationStore,
  input: TopologyRequest,
  activity: ReorgActivity | (() => ReorgActivity),
  extraLockedSeatIds?: ReadonlySet<string> | 'all',
) {
  const request = topologyRequestSchema.parse(input)
  const { operationId, runId, change, expectedTopologyRevision } = request
  if (change.kind === 'draft') change.draft.seats.sort((a, b) => a.seatId < b.seatId ? -1 : a.seatId > b.seatId ? 1 : 0)
  const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  return store.transact(async commit => {
    const prior = store.receipt(operationId)
    if (prior) {
      if (prior.requestHash !== requestHash) throw new FederationError('OPERATION_ID_CONFLICT')
      return prior
    }
    const { run, seats } = store.read(runId)
    const revision = run?.topologyRevision ?? 0
    if (revision !== expectedTopologyRevision) throw new FederationError('TOPOLOGY_REVISION_CONFLICT')
    const now = new Date().toISOString()
    let draft: TopologyDraft
    let undo: TopologyReceipt | undefined
    switch (change.kind) {
      case 'draft': draft = change.draft; break
      case 'transfer': draft = buildLeaderTransferDraft(seats, change.leaderSeatId); break
      case 'undo':
        undo = store.receipt(change.operationId)
        if (!undo || undo.runId !== runId || !undo.previousLeaderSeatId) return undoConflict()
        draft = buildUndoTopologyDraft(undo, seats)
        break
      case 'move': {
        if (!run) return invalid('Unknown team')
        draft = { leaderSeatId: run.leaderSeatId, seats: active(seats).map(node) }
        const target = draft.seats.find(s => s.seatId === change.seatId) ?? invalid('Unknown seat')
        target.parentSeatId = change.parentSeatId
        break
      }
    }
    const requestedDepth = change.kind === 'draft' ? change.maxDepth : undefined
    if (run && requestedDepth !== undefined && requestedDepth !== run.maxDepth) invalid('Maximum depth is fixed at creation')
    const maxDepth = run ? run.maxDepth : (requestedDepth ?? null)
    try {
      validateTopology(runId, draft, maxDepth)
    } catch (error) {
      if (undo && error instanceof FederationError) return undoConflict()
      throw error
    }
    const nextSeats = materialize(runId, seats, draft, now, undo)
    const diff = diffTopology(seats, nextSeats, run?.leaderSeatId ?? null, draft.leaderSeatId)
    const { runningSeatIds, pendingApprovalSeatIds } = typeof activity === 'function' ? activity() : activity
    const blocking = [...new Set([...runningSeatIds, ...pendingApprovalSeatIds])].sort()
    let requiredIdle: 'all' | Set<string>
    if (extraLockedSeatIds === 'all' || (run && diff.promoted !== null)) {
      requiredIdle = 'all'
    } else {
      requiredIdle = new Set<string>(extraLockedSeatIds)
      for (const { seatId, before, after } of diff.changes) {
        if (!before) continue // Brand-new seat: zero lock
        const pureRename = before.status === 'active' && after.status === 'active' &&
          before.parentSeatId === after.parentSeatId && before.roleId === after.roleId
        if (pureRename) continue // Display-name rename: zero lock
        requiredIdle.add(seatId)
        if (before.parentSeatId !== after.parentSeatId) {
          if (before.parentSeatId) requiredIdle.add(before.parentSeatId)
          if (after.parentSeatId) requiredIdle.add(after.parentSeatId)
        }
        if (after.status === 'archived') {
          const children = seats.filter(s => s.status === 'active' && s.parentSeatId === seatId)
          if (children.length) {
            if (before.parentSeatId) requiredIdle.add(before.parentSeatId)
            for (const s of children) requiredIdle.add(s.seatId)
          }
        }
      }
    }
    const matchedBlocking = requiredIdle === 'all'
      ? blocking
      : blocking.filter(seatId => requiredIdle.has(seatId))
    if (matchedBlocking.length) throw new FederationError('TEAM_BUSY_REORG_BLOCKED', 'Team has active work or pending approval', matchedBlocking)
    const nextRun = federatedRunSchema.parse({ runId, maxDepth, engine: 'federated-roots-v1',
      leaderSeatId: draft.leaderSeatId, topologyRevision: revision + Number(diff.changes.length > 0), updatedAt: now })
    return commit({ nextRun, receipt: {
      operationId, requestHash, runId, revision: nextRun.topologyRevision, beforeRevision: revision,
      previousLeaderSeatId: run?.leaderSeatId ?? null, leaderSeatId: draft.leaderSeatId, diff, committedAt: now,
    } })
  })
}
