import type { Input } from '../../shared/runtime.js'
import type { TopologyDraft } from '../../shared/federation.js'
import type { FederatedTeamDetail } from '../ui.js'
import type { InitialOrgSeat } from './types.js'

export interface Tree {
  leader: string
  seats: InitialOrgSeat[]
  maxDepth?: number | null
}
export type Item = { kind: 'seat' | 'brief' | 'schedule'; id: string }
export const mime = {
  seat: 'application/x-dsh-role-team-seat',
  brief: 'application/x-dsh-role-team-brief',
  schedule: 'application/x-dsh-role-team-schedule',
} as const
export type Destination = { kind: 'parent'; id: string } | { kind: 'tray' | 'leader' }
export const children = (tree: Tree, id: string) => tree.seats.filter((s) => s.parentSeatId === id)
export function middleManagerMissingDuty(
  tree: Tree,
  seat: Pick<InitialOrgSeat, 'seatId' | 'parentSeatId' | 'roleId'>,
  roles: readonly { id: string; summary?: string }[],
): boolean {
  if (seat.seatId === tree.leader || seat.parentSeatId === null) return false
  if (!children(tree, seat.seatId).length) return false
  if (!seat.roleId) return true
  const role = roles.find((r) => r.id === seat.roleId)
  return !role?.summary?.trim()
}
export function orderSeatsInTree<T extends { seatId: string; parentSeatId: string | null }>(
  seats: readonly T[],
  leaderSeatId?: string | null,
): T[] {
  const byParent = new Map<string | null, T[]>()
  for (const seat of seats) {
    const siblings = byParent.get(seat.parentSeatId)
    if (siblings) siblings.push(seat)
    else byParent.set(seat.parentSeatId, [seat])
  }

  const ordered: T[] = []
  const visited = new Set<string>()
  function visit(seat: T) {
    if (visited.has(seat.seatId)) return
    visited.add(seat.seatId)
    ordered.push(seat)
    for (const child of byParent.get(seat.seatId) ?? []) visit(child)
  }
  const leader = seats.find(seat => seat.seatId === leaderSeatId) ?? byParent.get(null)?.[0]
  if (leader) visit(leader)
  return ordered.concat(seats.filter(seat => !visited.has(seat.seatId)))
}

export function fromDetail(detail: FederatedTeamDetail): Tree {
  return {
    leader: detail.run.leaderSeatId,
    maxDepth: detail.run.maxDepth ?? null,
    seats: detail.seats
      .filter((s) => s.status === 'active')
      .map(({ seatId, parentSeatId, roleId, displayName }) => ({ seatId, parentSeatId, roleId, displayName })),
  }
}
export function validate(tree: Tree) {
  const byId = new Map(tree.seats.map((s) => [s.seatId, s]))
  if (byId.size !== tree.seats.length || byId.get(tree.leader)?.parentSeatId !== null) return 'INVALID_TOPOLOGY'
  for (const seat of tree.seats) {
    let current: InitialOrgSeat | undefined = seat
    const seen = new Set<string>()
    while (current) {
      if (seen.has(current.seatId)) return 'orgTreeCycleReject'
      seen.add(current.seatId)
      if (tree.maxDepth != null && seen.size > tree.maxDepth) return 'orgTreeDepthLimit'
      if (current.parentSeatId === null) break
      current = byId.get(current.parentSeatId)
      if (!current) return 'INVALID_TOPOLOGY'
    }
  }
}
export function relocate(tree: Tree, id: string, dest: Destination): Tree {
  if (!tree.seats.some((s) => s.seatId === id)) throw new Error('INVALID_TOPOLOGY')
  if (dest.kind !== 'leader' && tree.leader === id) throw new Error('removeLeadBlocked')
  const leader = dest.kind === 'leader' ? id : tree.leader
  const seats = tree.seats.map((s) => {
    if (s.seatId === id) return { ...s, parentSeatId: dest.kind === 'parent' ? dest.id : null }
    if (dest.kind === 'leader' && s.seatId === tree.leader) return { ...s, parentSeatId: id }
    return s
  })
  const next = { ...tree, seats, leader }
  const error = validate(next)
  if (error) throw new Error(error)
  return next
}
export function removeSeat(tree: Tree, id: string): Tree {
  if (id === tree.leader) throw new Error('removeLeadBlocked')
  return {
    ...tree,
    seats: tree.seats
      .filter((s) => s.seatId !== id)
      .map((s) => (s.parentSeatId === id ? { ...s, parentSeatId: null } : s)),
  }
}
export function parkedCount(tree: Tree) {
  if (!tree.seats.length || !tree.seats.some((s) => s.seatId === tree.leader)) return 0
  const placed = new Set([tree.leader])
  const queue = [tree.leader]
  while (queue.length)
    for (const child of children(tree, queue.pop()!)) {
      if (!placed.has(child.seatId)) {
        placed.add(child.seatId)
        queue.push(child.seatId)
      }
    }
  return tree.seats.length - placed.size
}
export function topology(tree: Tree, detail: FederatedTeamDetail): TopologyDraft {
  if (validate(tree) || parkedCount(tree)) throw new Error('INVALID_TOPOLOGY')
  return {
    leaderSeatId: tree.leader,
    seats: tree.seats.map((s) => {
      const old = detail.seats.find((o) => s.seatId === o.seatId)
      // The host replaces new-seat placeholders with its own session IDs.
      return {
        seatId: s.seatId,
        roleId: s.roleId,
        displayName: s.displayName.trim(),
        parentSeatId: s.parentSeatId,
        runId: detail.run.runId,
        currentSessionId: old?.currentSessionId ?? 'draft-' + s.seatId,
        currentGeneration: old?.currentGeneration ?? 1,
      }
    }),
  }
}
export type Attachment = Input<'moveTeamAttachment'>
export type BriefChange = Extract<Attachment, { kind: 'brief' }>['change']
export type ScheduleChange = Extract<Attachment, { kind: 'schedule' }>['change']
export type Brief = Pick<
  FederatedTeamDetail['briefs'][number],
  'briefId' | 'ownerSeatId' | 'bindingRevision' | 'text' | 'archived'
> & { hash: string | null }
export interface BriefMove {
  id: string
  target: string | null
  mode?: 'merge' | 'replace'
}
export function projectBriefs(initial: readonly Brief[], moves: readonly BriefMove[]) {
  const rows = initial.map((b) => ({ ...b }))
  let revision = Math.max(0, ...rows.map((b) => b.bindingRevision))
  for (const m of moves) {
    const source = rows.find((b) => !b.archived && b.briefId === m.id)
    if (!source) throw new Error('BRIEF_CONFLICT')
    if (source.ownerSeatId === m.target) continue
    const other = rows.find((b) => !b.archived && b.ownerSeatId === m.target)
    if (!!other !== !!m.mode) throw new Error('BRIEF_CONFLICT')
    revision++
    if (other) {
      other.archived = true
      other.bindingRevision = revision
      if (m.mode === 'merge') {
        source.text = [other.text, source.text].filter(Boolean).join('\n\n')
        source.hash = null
      }
    }
    source.bindingRevision = revision
    source.archived = m.target === null
    source.ownerSeatId = m.target ?? source.ownerSeatId
  }
  return rows
}
async function hash(b: Brief) {
  if (b.hash !== null) return b.hash
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(b.text))
  return Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('')
}
export async function briefChanges(initial: readonly Brief[], moves: readonly BriefMove[]) {
  const changes: BriefChange[] = []
  for (const [index, m] of moves.entries()) {
    const rows = projectBriefs(initial, moves.slice(0, index))
    const b = rows.find((b) => b.briefId === m.id && !b.archived)
    if (!b) throw new Error('BRIEF_CONFLICT')
    const target = rows.find((b) => !b.archived && b.ownerSeatId === m.target)
    changes.push({
      briefId: m.id,
      targetSeatId: m.target,
      expectedHash: await hash(b),
      expectedBindingRevision: b.bindingRevision,
      ...(target && {
        conflictMode: m.mode,
        expectedTargetHash: await hash(target),
        expectedTargetBindingRevision: target.bindingRevision,
      }),
    })
  }
  return changes
}
export function uniqueId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) => v.toString(16).padStart(2, '0')).join('')
}
