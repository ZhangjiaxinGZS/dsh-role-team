import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FederatedSeat, TopologyDraft, TopologyRequest } from '../src/shared/federation.js'
import { federationDomain, FederationStore } from '../src/host/federation/store.js'
import {
  applyTopology, authorizeInterrupt, authorizeMessage, buildLeaderTransferDraft, buildUndoTopologyDraft,
  isDescendantOf, projectNeighborhood, validateTopology,
} from '../src/host/federation/topology.js'

function node(seatId: string, parentSeatId: string | null, runId = 'team'): TopologyDraft['seats'][number] {
  return { seatId, parentSeatId, runId, currentGeneration: 1, currentSessionId: 'session-' + seatId, displayName: seatId, roleId: null }
}
const tree = (): TopologyDraft => ({
  leaderSeatId: 'A', seats: [node('A', null), node('B', 'A'), node('C', 'A'), node('D', 'B'), node('E', 'B'), node('F', 'C')],
})
const idle = () => ({ runningSeatIds: [], pendingApprovalSeatIds: [] })
const request = (operationId: string, expectedTopologyRevision: number, change: TopologyRequest['change']): TopologyRequest =>
  ({ operationId, expectedTopologyRevision, runId: 'team', change })
const move = (seatId: string, parentSeatId: string) => ({ kind: 'move' as const, seatId, parentSeatId })
const create = () => request('create', 0, { kind: 'draft', draft: tree() })
const failed = (code: string) => ({ code })

describe('neighborhood and draft validation', () => {
  const seats: FederatedSeat[] = tree().seats.map(s => ({ ...s, status: 'active', tenure: 1, updatedAt: new Date(0).toISOString() }))
  it('returns only addresses of active direct neighbors within the run, including no siblings for the root', () => {
    const mixed = [...seats, { ...seats[1], seatId: 'X', runId: 'other' }, { ...seats[2], seatId: 'Y', status: 'archived' as const }]
    const address = (s: string) => ({ seatId: s, displayName: s })
    expect(projectNeighborhood(mixed, 'B')).toEqual({ parent: address('A'), siblings: [address('C')], children: [address('D'), address('E')] })
    expect(projectNeighborhood(mixed, 'A').siblings).toEqual([])
    expect(projectNeighborhood(mixed, 'D').siblings).toEqual([address('E')])
    expect(() => projectNeighborhood(mixed, 'Y')).toThrow(expect.objectContaining(failed('ADDRESS_UNAVAILABLE')))
  })
  it('gives an identical denial for self, unknown, cousin, foreign, inactive and former addresses', () => {
    for (const id of ['B', 'E']) expect(authorizeMessage(seats, 'D', id)).toBe(true)
    const rearranged = seats.map(s => s.seatId === 'E' ? { ...s, parentSeatId: 'C' } : s)
    const mixed = [...rearranged, { ...seats[3], seatId: 'foreign', runId: 'other' }, { ...seats[3], seatId: 'archived', status: 'archived' as const }]
    for (const id of ['missing', 'D', 'A', 'F', 'foreign', 'archived', 'E']) {
      expect(() => authorizeMessage(mixed, 'D', id)).toThrow(/^ADDRESS_UNAVAILABLE$/)
    }
  })
  it('interrupts direct children only and distinguishes ancestry from permission', () => {
    expect(authorizeInterrupt(seats, 'B', 'D')).toBe(true)
    for (const id of ['D', 'F']) expect(() => authorizeInterrupt(seats, 'A', id)).toThrow(/^ADDRESS_UNAVAILABLE$/)
    for (const id of ['E', 'B', 'D']) expect(() => authorizeInterrupt(seats, 'D', id)).toThrow(/^ADDRESS_UNAVAILABLE$/)
    expect(isDescendantOf(seats, 'D', 'A')).toBe(true)
    expect(isDescendantOf(seats, 'D', 'D')).toBe(false)
    expect(isDescendantOf(seats, 'D', 'C')).toBe(false)
    expect(isDescendantOf(seats.map(s => s.seatId === 'B' ? { ...s, parentSeatId: 'D' } : s), 'D', 'A')).toBe(false)
  })
  it.each<[string, (draft: TopologyDraft) => void]>([
    ['multiple roots', d => { d.seats[1].parentSeatId = null }],
    ['wrong leader', d => { d.leaderSeatId = 'B' }],
    ['missing leader', d => { d.leaderSeatId = 'Z' }],
    ['duplicate seat', d => { d.seats.push(d.seats[0]) }],
    ['duplicate session', d => { d.seats[1].currentSessionId = d.seats[0].currentSessionId }],
    ['orphan', d => { d.seats[1].parentSeatId = 'Z' }],
    ['disconnected cycle', d => { d.seats[1].parentSeatId = 'D' }],
    ['self loop', d => { d.seats[1].parentSeatId = 'B' }],
    ['foreign run', d => { d.seats[1].runId = 'other' }],
  ])('rejects %s', (_, edit) => {
    const draft = tree()
    edit(draft)
    expect(() => validateTopology('team', draft)).toThrow(expect.objectContaining(failed('INVALID_TOPOLOGY')))
  })
  it('counts the root as level one and checks the deepest descendant', () => {
    expect(() => validateTopology('team', tree(), 3)).not.toThrow()
    expect(() => validateTopology('team', tree(), 2)).toThrow(/depth/)
  })
})

describe('durable topology transactions', () => {
  let root: string, ctx: Context, domain: Domains.Domain<typeof federationDomain>, store: FederationStore
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'federation-topology-'))
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(Json, { root })
    await ctx.plugin(Domains, { backend: 'json' })
    domain = await ctx.storageDomain.open(federationDomain)
    store = new FederationStore(domain)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  async function reopen() {
    await domain.close()
    domain = await ctx.storageDomain.open(federationDomain)
    store = new FederationStore(domain)
  }
  const apply = (r: TopologyRequest) => applyTopology(store, r, idle)
  const seats = () => store.read('team').seats
  const seat = (id: string) => seats().find(s => s.seatId === id)!
  const undo = (op: string, revision: number, id: string) => apply(request(id, revision, { kind: 'undo', operationId: op }))
  it('creates in the independent domain, publishes a subtree move, and keeps receiver generations', async () => {
    await apply(create())
    expect(store.read('team').run).toMatchObject({ maxDepth: null, topologyRevision: 1, engine: 'federated-roots-v1' })
    await apply(request('move', 1, move('B', 'C')))
    expect(seat('D')).toMatchObject({ parentSeatId: 'B', currentGeneration: 1, tenure: 1 })
    expect(seat('B')).toMatchObject({ parentSeatId: 'C', tenure: 2 })
    expect(isDescendantOf(seats(), 'D', 'C')).toBe(true)
  })
  it('allows arbitrarily deep trees by default when no maxDepth is specified', async () => {
    const deep = [
      node('L1', null), node('L2', 'L1'), node('L3', 'L2'), node('L4', 'L3'),
      node('L5', 'L4'), node('L6', 'L5'), node('L7', 'L6'), node('L8', 'L7'),
    ]
    await apply(request('create-deep', 0, { kind: 'draft', draft: { leaderSeatId: 'L1', seats: deep } }))
    expect(store.read('team').run).toMatchObject({ maxDepth: null, topologyRevision: 1 })
    expect(isDescendantOf(seats(), 'L8', 'L1')).toBe(true)
  })
  it('uses the configured depth when checking a move with descendants', async () => {
    await apply(request('create', 0, { kind: 'draft', draft: tree(), maxDepth: 3 }))
    await expect(apply(request('too-deep', 1, move('B', 'C')))).rejects.toMatchObject(failed('INVALID_TOPOLOGY'))
    expect(seat('B').parentSeatId).toBe('A')
  })
  it('promotes a deep leader and makes the old leader its direct child without reversing other edges', async () => {
    await apply(create())
    const draft = buildLeaderTransferDraft(seats(), 'D')
    expect(draft.seats.find(s => s.seatId === 'B')?.parentSeatId).toBe('A')
    const r = await apply(request('transfer', 1, { kind: 'transfer', leaderSeatId: 'D' }))
    expect(r.diff).toMatchObject({ promoted: 'D', demoted: 'A' })
    expect(r.diff.moved).toEqual(expect.arrayContaining([{ seatId: 'A', from: null, to: 'D' }, { seatId: 'D', from: 'B', to: null }]))
    expect(seat('A').parentSeatId).toBe('D')
    expect(seat('D').parentSeatId).toBeNull()
    await undo('transfer', 2, 'undo-transfer')
    expect(store.read('team').run?.leaderSeatId).toBe('A')
  })
  it('applies promotion, addition, removal and renaming together, reports lost managers, and can compensate', async () => {
    await apply(create())
    const draft = buildLeaderTransferDraft(seats(), 'B')
    draft.seats = draft.seats.filter(s => s.seatId !== 'F')
    draft.seats.push(node('G', 'B'))
    draft.seats.find(s => s.seatId === 'A')!.displayName = 'Former lead'
    const r = await apply(request('batch', 1, { kind: 'draft', draft }))
    expect(r.diff.becameLeaves).toContain('C')
    expect(seat('F').status).toBe('archived')
    expect(seat('G').status).toBe('active')
    await undo('batch', 2, 'undo-batch')
    expect(seat('A')).toMatchObject({ displayName: 'A', parentSeatId: null })
    expect(seat('F').status).toBe('active')
    expect(seat('G').status).toBe('archived')
  })
  it('checks running and pending approval inside the write queue and reports their union', async () => {
    await apply(create())
    const pendingApprovalSeatIds = new Set(['C'])
    const attempt = applyTopology(store, request('move', 1, move('D', 'C')), () => ({ runningSeatIds: ['B'], pendingApprovalSeatIds }))
    pendingApprovalSeatIds.add('B')
    await expect(attempt).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED', blockingSeatIds: ['B', 'C'] })
    expect(store.receipt('move')).toBeUndefined()
    expect(seat('D').parentSeatId).toBe('B')
    await expect(applyTopology(store, request('approval', 1, move('D', 'C')), () => ({ runningSeatIds: [], pendingApprovalSeatIds: ['C'] })))
      .rejects.toMatchObject(failed('TEAM_BUSY_REORG_BLOCKED'))
  })
  it('persists a no-op receipt without changing the revision, timestamps or tenure', async () => {
    await apply(create())
    const initial = store.read('team')
    const r = await apply(request('noop', 1, move('D', 'B')))
    expect(r.diff.changes).toEqual([])
    expect(r.revision).toBe(1)
    expect(store.read('team')).toEqual(initial)
    await reopen()
    expect(store.receipt('noop')).toEqual(r)
  })
  it('returns the committed receipt on replay even after another edit, while rejecting ID reuse', async () => {
    const first = await apply(create())
    await apply(request('next', 1, move('D', 'C')))
    const reversed = tree()
    reversed.seats.reverse()
    expect(await apply(request('create', 0, { kind: 'draft', draft: reversed }))).toEqual(first)
    await expect(apply(request('next', 1, move('E', 'C')))).rejects.toMatchObject(failed('OPERATION_ID_CONFLICT'))
  })
  it('admits only one concurrent edit at the expected revision across wrappers', async () => {
    await apply(create())
    const other = new FederationStore(domain)
    const a = apply(request('first', 1, move('D', 'C')))
    const b = applyTopology(other, request('second', 1, move('E', 'C')), idle)
    await expect(a).resolves.toMatchObject({ revision: 2 })
    await expect(b).rejects.toMatchObject(failed('TOPOLOGY_REVISION_CONFLICT'))
    expect(seat('E').parentSeatId).toBe('B')
  })
  it('compensates only the affected edge and preserves later names and unrelated branch edits', async () => {
    await apply(create())
    await apply(request('move', 1, move('D', 'C')))
    const draft = buildLeaderTransferDraft(seats(), 'A')
    draft.seats.find(s => s.seatId === 'D')!.displayName = 'Renamed'
    draft.seats.find(s => s.seatId === 'F')!.parentSeatId = 'B'
    await apply(request('later', 2, { kind: 'draft', draft }))
    await undo('move', 3, 'undo')
    expect(seat('D')).toMatchObject({ displayName: 'Renamed', parentSeatId: 'B' })
    expect(seat('F').parentSeatId).toBe('B')
  })
  it('refuses compensation after an edge changed away and back', async () => {
    await apply(create())
    await apply(request('move', 1, move('D', 'C')))
    await apply(request('again', 2, move('D', 'A')))
    await apply(request('back', 3, move('D', 'C')))
    await expect(undo('move', 4, 'undo')).rejects.toMatchObject(failed('UNDO_CONFLICT'))
  })
  it('refuses compensation after archival or when removing a later child would be required', async () => {
    await apply(create())
    const r = await apply(request('move', 1, move('D', 'C')))
    const draft = buildLeaderTransferDraft(seats(), 'A')
    draft.seats = draft.seats.filter(s => s.seatId !== 'D')
    draft.seats.push(node('New', 'B'))
    await apply(request('replace', 2, { kind: 'draft', draft }))
    expect(() => buildUndoTopologyDraft(r, seats())).toThrow(/^UNDO_CONFLICT$/)
    await apply(request('attach', 3, move('F', 'New')))
    await expect(undo('replace', 4, 'undo')).rejects.toMatchObject(failed('UNDO_CONFLICT'))
  })
  it('rejects foreign seat/session collisions and immutable binding edits before writing intent', async () => {
    await apply(create())
    for (const foreign of [node('A', null, 'other'), { ...node('Z', null, 'other'), currentSessionId: 'session-A' }]) {
      const r = { ...request('other', 0, { kind: 'draft', draft: { leaderSeatId: foreign.seatId, seats: [foreign] } }), runId: 'other' }
      await expect(apply(r)).rejects.toMatchObject(failed('INVALID_TOPOLOGY'))
    }
    const draft = tree()
    draft.seats[1].currentSessionId = 'replacement'
    await expect(apply(request('change-session', 1, { kind: 'draft', draft }))).rejects.toMatchObject(failed('INVALID_TOPOLOGY'))
    expect(domain.table('reorg_intents').size).toBe(0)
  })
  it('leaves the previous tree and receipt set intact when the intent cannot be written', async () => {
    await apply(create())
    const before = store.read('team')
    vi.spyOn(domain.table('reorg_intents'), 'put').mockRejectedValueOnce(new Error('disk full'))
    const op = request('move', 1, move('D', 'C'))
    await expect(apply(op)).rejects.toThrow('disk full')
    expect(store.read('team')).toEqual(before)
    expect(store.receipt('move')).toBeUndefined()
    expect((await apply(op)).revision).toBe(2)
  })
  it('handles simultaneous duplicate operations as a single change', async () => {
    await apply(create())
    const op = request('promote', 1, { kind: 'transfer', leaderSeatId: 'D' })
    const [first, second] = await Promise.all([apply(op), apply(op)])
    expect(second).toEqual(first)
    expect(first.diff.becameManagers).toContain('D')
    expect(store.read('team').run?.topologyRevision).toBe(2)
  })
  it('rejects an undo that would exceed depth after its moved seat gained a child', async () => {
    await apply(request('create', 0, { kind: 'draft', draft: tree(), maxDepth: 3 }))
    await apply(request('up', 1, move('D', 'A')))
    await apply(request('attach', 2, move('F', 'D')))
    await expect(undo('up', 3, 'undo')).rejects.toMatchObject(failed('UNDO_CONFLICT'))
    expect(seat('D').parentSeatId).toBe('A')
  })
  it.each(['seat', 'run', 'receipt', 'cleanup'] as const)('recovers a failed %s write and replays just one committed revision', async stage => {
    await apply(create())
    const op = request('transfer', 1, { kind: 'transfer', leaderSeatId: 'B' })
    if (stage === 'seat') {
      const table = domain.table('federated_seats')
      const put = table.put.bind(table)
      vi.spyOn(table, 'put').mockImplementationOnce(put).mockRejectedValueOnce(new Error('power loss'))
    } else if (stage === 'run') vi.spyOn(domain.table('federated_runs'), 'put').mockRejectedValueOnce(new Error('power loss'))
    else if (stage === 'receipt') vi.spyOn(domain.table('operation_receipts'), 'put').mockRejectedValueOnce(new Error('power loss'))
    else vi.spyOn(domain.table('reorg_intents'), 'delete').mockRejectedValueOnce(new Error('power loss'))
    await expect(apply(op)).rejects.toThrow('power loss')
    const partial = store.read('team')
    const roots = partial.seats.filter(s => s.parentSeatId === null)
    expect(roots.map(s => s.seatId)).toEqual([partial.run?.leaderSeatId])
    const published = stage === 'receipt' || stage === 'cleanup'
    expect(partial.run?.leaderSeatId).toBe(published ? 'B' : 'A')
    expect(Boolean(store.receipt('transfer'))).toBe(published)
    await reopen()
    await store.recover()
    expect(await apply(op)).toEqual(store.receipt('transfer'))
    expect(store.read('team').run?.topologyRevision).toBe(2)
    expect(seat('A')).toMatchObject({ parentSeatId: 'B', tenure: 2 })
    expect(domain.table('reorg_intents').size).toBe(0)
  })
})
