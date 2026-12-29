import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FederationCoordinator, type FederationCoordinatorHost } from '../src/host/federation/coordinator.js'
import { FederationStore, federationDomain } from '../src/host/federation/store.js'
import type { ScheduleAdapter } from '../src/host/federation/schedules.js'
import type { TopologyDraft } from '../src/shared/federation.js'

const runId = 'team'
const ids = (id: string) => 'session-' + id
function seat(seatId: string, parentSeatId: string | null) {
  return { runId, seatId, parentSeatId, currentSessionId: ids(seatId), currentGeneration: 1, displayName: seatId, roleId: null }
}
const tree = (): TopologyDraft => ({ leaderSeatId: 'A', seats: [seat('A', null), seat('B', 'A'), seat('C', 'A'), seat('D', 'B'), seat('E', 'C')] })
type Live = Awaited<ReturnType<ScheduleAdapter['view']>>
let domain: Domains.Domain<typeof federationDomain>
let folder: string, ctx: Context, topology: FederationStore, coordinator: FederationCoordinator, host: FederationCoordinatorHost
let scheduled: Map<string, Live>, workspace: Set<string>, calls: string[], activity: { runningSeatIds: string[]; pendingApprovalSeatIds: string[] }
function reopen() { coordinator = new FederationCoordinator(folder, topology, host) }
async function restart() {
  await domain.close()
  domain = await ctx.storageDomain.open(federationDomain)
  topology = new FederationStore(domain)
  reopen()
}
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'federation-coordinator-'))
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: folder })
  await ctx.plugin(Domains, { backend: 'json' })
  domain = await ctx.storageDomain.open(federationDomain)
  topology = new FederationStore(domain)
  scheduled = new Map()
  workspace = new Set()
  calls = []
  activity = { runningSeatIds: [], pendingApprovalSeatIds: [] }
  host = {
    async createSession(n) { calls.push('create ' + n.currentSessionId) },
    async attachWorkspace(_, id) { calls.push('attach ' + id); workspace.add(id) },
    async detachWorkspace(_, id) { calls.push('detach ' + id); workspace.delete(id) },
    async syncTitle(_, id) { calls.push('title ' + id) },
    async archiveSession(id, options) { expect(options).toEqual({ stopActivity: false }); calls.push('archive ' + id) },
    seatActivityProvider: () => activity,
    scheduleAdapter: {
      async hasActiveTarget(id) { return [...scheduled.values()].some(s => s.status === 'active' && s.targetSessionId === id) },
      async view(id) { return { ...scheduled.get(id)! } },
      async editTarget(id, targetSessionId, token) {
        const live = scheduled.get(id)!
        expect(live.updatedAt).toBe(token)
        scheduled.set(id, { ...live, targetSessionId, updatedAt: String(Number(token) + 1) })
        calls.push('schedule ' + targetSessionId)
      },
    },
  }
  reopen()
})
afterEach(async () => { await ctx.fiber.dispose(); await rm(folder, { recursive: true, force: true }) })
const create = () => coordinator.createFederatedTeam({ runId, operationId: 'create', draft: tree() })
const transfer = () => ({ operationId: 'handoff', expectedTopologyRevision: 1, draft: { leaderSeatId: 'B' } })
function scheduleChange(fromSeatId: string, toSeatId: string, expectedBindingRevision = 1) {
  return { scheduleId: 'alarm', fromSeatId, toSeatId, expectedBindingRevision }
}
async function schedule(ownerSeatId: string, scheduleId = 'alarm', status: Live['status'] = 'active') {
  scheduled.set(scheduleId, { targetSessionId: ids(ownerSeatId), status, updatedAt: '1' })
  return coordinator.schedules.register({ runId, ownerSeatId, scheduleId })
}
async function brief(briefId: string, ownerSeatId: string) {
  const row = await coordinator.briefs.attachOrMoveBrief({ runId, briefId, targetSeatId: ownerSeatId, teamBusy: false,
    targetDirectChildCount: 1, expectedBindingRevision: null, expectedHash: null })
  const saved = await coordinator.briefs.saveScopedBrief({ runId, briefId, text: briefId, updatedBy: 'leader',
    expectedHash: row.hash, expectedBindingRevision: row.bindingRevision })
  return { briefId, expectedBindingRevision: saved.bindingRevision, expectedHash: saved.hash }
}

describe('FederationCoordinator', () => {
  it('creates a three-level tree once with one workspace entry and idempotent session creation', async () => {
    await create()
    expect(calls).toEqual([...tree().seats.map(n => 'create ' + n.currentSessionId), 'attach session-A', 'title session-A'])
    expect(workspace).toEqual(new Set([ids('A')]))
    const state = topology.read(runId)
    expect(state.run?.topologyRevision).toBe(1)
    expect(state.seats.find(s => s.seatId === 'D')?.parentSeatId).toBe('B')
    await create()
    expect(calls).toHaveLength(7)
  })

  it('transfers leadership, auto-archives promoted manager brief, hands off schedules, attaches before detaching, and undoes', async () => {
    await create()
    const source = await brief('guide', 'B')
    await schedule('A')
    const request = { ...transfer(), transferLeaderSchedules: true }
    const p = await coordinator.previewReorg(runId, request.draft)
    expect(p).toMatchObject({ leaderChanged: true, busySeatIds: [], schedules: [{ scheduleId: 'alarm' }] })
    expect(p.moved).toContainEqual({ seatId: 'A', from: null, to: 'B' })
    await coordinator.commitReorg(runId, request)
    expect(calls.slice(-4)).toEqual(['schedule session-B', 'attach session-B', 'title session-B', 'detach session-A'])
    // Promoted leader B's previous group brief is preserved as archived (not deleted).
    expect(await coordinator.briefs.readParentBrief(runId, 'B')).toBeNull()
    expect((await coordinator.briefs.list(runId)).find(b => b.briefId === source.briefId))
      .toMatchObject({ ownerSeatId: 'B', text: 'guide', archived: true })
    expect(topology.read(runId).run?.topologyRevision).toBe(2)
    await coordinator.undoOperation(runId, 'handoff')
    expect(calls.slice(-4)).toEqual(['schedule session-A', 'attach session-A', 'title session-A', 'detach session-B'])
    expect(await coordinator.briefs.readParentBrief(runId, 'B')).toMatchObject({ text: 'guide', archived: false })
    expect(topology.read(runId).run?.leaderSeatId).toBe('A')
  })

  it('rejects busy and pending approvals for both reorganization and direct attachment moves', async () => {
    await create()
    await schedule('A')
    activity = { runningSeatIds: ['D'], pendingApprovalSeatIds: ['B'] }
    expect((await coordinator.previewReorg(runId, transfer().draft)).busySeatIds).toEqual(['B', 'D'])
    await expect(coordinator.commitReorg(runId, transfer())).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
    await expect(coordinator.moveAttachment(runId, { operationId: 'drag', kind: 'schedule', change: scheduleChange('A', 'B') }))
      .rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
    expect(topology.read(runId).run?.topologyRevision).toBe(1)
  })

  it('previews removed resources and rejects orphaned, leaf and occupied briefs before topology publication', async () => {
    await create()
    const b = await brief('b', 'B')
    const c = await brief('c', 'C')
    await schedule('B', 'on')
    await schedule('B', 'off', 'paused')
    await coordinator.tasks.createTask(runId, { taskId: 'open', title: 'open', ownerSeatId: 'B', assignedBySeatId: 'A' }, 0)
    const draft = tree()
    draft.seats = draft.seats.filter(n => n.seatId !== 'B')
    draft.seats.find(n => n.seatId === 'D')!.parentSeatId = 'C'
    const p = await coordinator.previewReorg(runId, draft)
    expect(p.orphanedBriefs.map(b => b.briefId)).toEqual(['b'])
    expect(p.removalResources[0]).toMatchObject({ seatId: 'B', children: ['D'], tasks: [{ taskId: 'open' }],
      schedules: [{ status: 'active' }, { status: 'paused' }], briefs: [{ briefId: 'b' }] })
    const reorg = { ...transfer(), draft }
    await expect(coordinator.commitReorg(runId, reorg)).rejects.toMatchObject({ code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' })
    const drag = { operationId: 'drag', kind: 'brief' as const, change: { ...b, targetSeatId: 'D' } }
    await expect(coordinator.moveAttachment(runId, drag)).rejects.toMatchObject({ code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' })
    await expect(coordinator.moveAttachment(runId, { ...drag, change: { ...b, targetSeatId: 'C' } }))
      .rejects.toMatchObject({ code: 'BRIEF_TARGET_OCCUPIED' })
    await coordinator.moveAttachment(runId, { ...drag, change: { ...b, targetSeatId: 'C', conflictMode: 'merge',
      expectedTargetHash: c.expectedHash, expectedTargetBindingRevision: c.expectedBindingRevision } })
    expect((await coordinator.briefs.readParentBrief(runId, 'C'))?.text).toBe('c\n\nb')
    await coordinator.undoOperation(runId, 'drag')
    expect((await coordinator.briefs.readParentBrief(runId, 'B'))?.text).toBe('b')
    expect((await coordinator.briefs.readParentBrief(runId, 'C'))?.text).toBe('c')
    expect(topology.read(runId).run?.topologyRevision).toBe(1)
  })

  it('permits schedule moves A→B→A and prevents a stale undo even when the owner cycles back', async () => {
    await create()
    await schedule('A')
    const move = (operationId: string, from: string, to: string, rev: number) =>
      coordinator.moveAttachment(runId, { kind: 'schedule', operationId, change: scheduleChange(from, to, rev) })
    await move('forward', 'A', 'B', 1)
    await move('back', 'B', 'A', 2)
    await move('again', 'A', 'B', 3)
    await expect(coordinator.undoOperation(runId, 'forward')).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
    await coordinator.undoOperation(runId, 'again')
    expect(await coordinator.schedules.list(runId)).toMatchObject([{ ownerSeatId: 'A', bindingRevision: 5 }])
    expect(topology.read(runId).run?.topologyRevision).toBe(1)
  })

  it('undoes only the affected topology edge and preserves unrelated edits; later brief edits block undo', async () => {
    await create()
    const guide = await brief('guide', 'A')
    await coordinator.commitReorg(runId, { ...transfer(), briefs: [{ ...guide, targetSeatId: 'B' }] })
    const moved = (await coordinator.previewReorg(runId, { leaderSeatId: 'B' })).draft
    moved.seats.find(n => n.seatId === 'E')!.displayName = 'renamed'
    await coordinator.commitReorg(runId, { draft: moved, expectedTopologyRevision: 2, operationId: 'rename' })
    await coordinator.undoOperation(runId, 'handoff')
    expect(topology.read(runId).seats.find(n => n.seatId === 'E')?.displayName).toBe('renamed')
    const b = (await coordinator.briefs.readParentBrief(runId, 'A'))!
    await coordinator.moveAttachment(runId, { operationId: 'brief', kind: 'brief', change: { briefId: b.briefId,
      expectedBindingRevision: b.bindingRevision, expectedHash: b.hash, targetSeatId: 'B' } })
    const updated = (await coordinator.briefs.readParentBrief(runId, 'B'))!
    await coordinator.briefs.saveScopedBrief({ runId, briefId: b.briefId, updatedBy: 'user', text: 'new content',
      expectedHash: updated.hash, expectedBindingRevision: updated.bindingRevision })
    await expect(coordinator.undoOperation(runId, 'brief')).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
  })

  it('replays a lost workspace acknowledgement without publishing a second revision or losing the old entry', async () => {
    await create()
    vi.spyOn(host, 'syncTitle').mockRejectedValueOnce(new Error('offline'))
    await expect(coordinator.commitReorg(runId, transfer())).rejects.toThrow('offline')
    expect(workspace).toEqual(new Set([ids('A'), ids('B')]))
    expect(topology.read(runId).run?.topologyRevision).toBe(2)
    await restart()
    await coordinator.recover()
    expect(workspace).toEqual(new Set([ids('B')]))
    await coordinator.commitReorg(runId, transfer())
    expect(topology.read(runId).run?.topologyRevision).toBe(2)
  })

  it('flags pending and in-progress tasks that moved out of view and restores them on undo', async () => {
    await create()
    await coordinator.tasks.createTask(runId, { taskId: 't', title: 'task', ownerSeatId: 'D', assignedBySeatId: 'B' }, 0)
    await coordinator.tasks.transition(runId, 't', 'D', 'in_progress', 1)
    await coordinator.tasks.createTask(runId, { taskId: 'pending', title: 'pending task', ownerSeatId: 'D', assignedBySeatId: 'B' })
    const before = (await coordinator.tasks.read(runId)).tasks
    const draft = tree()
    draft.seats.find(n => n.seatId === 'D')!.parentSeatId = 'C'
    await coordinator.commitReorg(runId, { ...transfer(), draft })
    const projected = await coordinator.tasks.projectTasksForSeat(runId, 'B', new Set(['A', 'C']))
    expect(projected.tasks).toMatchObject([
      { taskId: 't', status: 'in_progress', needsHandoff: true, ready: false },
      { taskId: 'pending', status: 'pending', needsHandoff: true, ready: false },
    ])
    await coordinator.undoOperation(runId, 'handoff')
    expect((await coordinator.tasks.read(runId)).tasks).toEqual(before)
    await coordinator.commitReorg(runId, { draft, operationId: 'move-again', expectedTopologyRevision: 3 })
    await coordinator.tasks.transition(runId, 'pending', 'B', 'pending')
    expect((await coordinator.tasks.read(runId)).tasks[1]).toMatchObject({ ownerSeatId: 'B', status: 'pending', needsHandoff: false })
  })

  it('transfers unfinished work from removed seats, preserves dependencies and reverses ownership on undo', async () => {
    await create()
    const tasks = coordinator.tasks
    const add = (taskId: string, ownerSeatId: string, assignedBySeatId: string, blockedBy?: string[]) =>
      tasks.createTask(runId, { taskId, title: taskId, ownerSeatId, assignedBySeatId, blockedBy })
    await add('assigned', 'D', 'C')
    await tasks.transition(runId, 'assigned', 'D', 'in_progress')
    await add('ancestor', 'D', 'B')
    await add('nearest', 'E', 'E')
    await add('historical', 'B', 'A')
    await tasks.transition(runId, 'historical', 'B', 'in_progress')
    await tasks.transition(runId, 'historical', 'B', 'completed')
    await add('dependent', 'C', 'B', ['assigned', 'ancestor', 'nearest', 'historical'])
    const before = (await tasks.read(runId)).tasks
    const draft = tree()
    draft.seats = draft.seats.filter(node => !['B', 'D', 'E'].includes(node.seatId))
    await coordinator.commitReorg(runId, { draft, operationId: 'delete', expectedTopologyRevision: 1 })
    expect((await tasks.read(runId)).tasks).toMatchObject([
      { taskId: 'assigned', ownerSeatId: 'C', assignedBySeatId: 'C', status: 'pending', needsHandoff: false },
      { taskId: 'ancestor', ownerSeatId: 'A', assignedBySeatId: 'A', status: 'pending', needsHandoff: false },
      { taskId: 'nearest', ownerSeatId: 'C', assignedBySeatId: 'C', status: 'pending', needsHandoff: false },
      { taskId: 'historical', ownerSeatId: 'B', status: 'completed' },
      { taskId: 'dependent', ownerSeatId: 'C', assignedBySeatId: 'C', blockedBy: before[4].blockedBy },
    ])
    await expect(tasks.transition(runId, 'dependent', 'C', 'in_progress')).rejects.toThrow(/not ready/)
    await restart()
    await coordinator.undoOperation(runId, 'delete')
    expect((await coordinator.tasks.read(runId)).tasks).toEqual(before)
    await coordinator.commitReorg(runId, { draft, operationId: 'delete-again', expectedTopologyRevision: 3 })
    for (const [taskId, owner] of [['assigned', 'C'], ['ancestor', 'A'], ['nearest', 'C']]) {
      await coordinator.tasks.transition(runId, taskId, owner, 'in_progress')
      await coordinator.tasks.transition(runId, taskId, owner, 'completed')
    }
    await coordinator.tasks.transition(runId, 'dependent', 'C', 'in_progress')
  })

  it('hands work from a deleted leader with no surviving ancestor to the new leader', async () => {
    await create()
    await coordinator.tasks.createTask(runId, { taskId: 'lead-work', title: 'Lead work', ownerSeatId: 'A', assignedBySeatId: 'A' })
    const draft: TopologyDraft = { leaderSeatId: 'C', seats: [seat('C', null), seat('E', 'C')] }
    await coordinator.commitReorg(runId, { draft, operationId: 'delete-lead', expectedTopologyRevision: 1 })
    expect((await coordinator.tasks.read(runId)).tasks[0]).toMatchObject({ ownerSeatId: 'C', status: 'pending', needsHandoff: false })
  })

  it('retries a default reset after losing the archive acknowledgement without allocating another generation', async () => {
    await create()
    vi.spyOn(host, 'archiveSession').mockRejectedValueOnce(new Error('lost ack'))
    await expect(coordinator.resetFederatedSeat(runId, 'A')).rejects.toThrow('lost ack')
    await restart()
    await coordinator.resetFederatedSeat(runId, 'A')
    const leader = topology.read(runId).seats.find(s => s.seatId === 'A')!
    expect(leader.currentGeneration).toBe(2)
    expect(workspace).toEqual(new Set([leader.currentSessionId]))
    expect(calls.filter(s => s.startsWith('create rt-root-'))).toHaveLength(1)
  })

  it('serializes against a scoped brief edit admitted inside the topology transaction', async () => {
    await create()
    const b = await brief('b', 'A')
    let admitted!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { admitted = resolve })
    const proceed = new Promise<void>(resolve => { release = resolve })
    const writer = topology.transact(async () => {
      admitted()
      await proceed
      await coordinator.briefs.saveScopedBrief({ runId, ...b, text: 'changed', updatedBy: 'leader' })
    })
    await started
    const moving = coordinator.moveAttachment(runId, { kind: 'brief', operationId: 'concurrent', change: { ...b, targetSeatId: 'B' } })
    release()
    await writer
    await expect(moving).rejects.toMatchObject({ code: 'BRIEF_CONFLICT' })
    expect((await coordinator.briefs.readParentBrief(runId, 'A'))?.text).toBe('changed')
  })

  it('resumes a reset after native retargeting, verifies all schedules before publication and safely archives last', async () => {
    await create()
    await schedule('B')
    await schedule('B', 'paused', 'paused')
    const initial = await brief('guide', 'B')
    vi.spyOn(host.scheduleAdapter, 'hasActiveTarget').mockRejectedValueOnce(new Error('verify unavailable'))
    await expect(coordinator.resetFederatedSeat(runId, 'B', 'renew')).rejects.toThrow('verify unavailable')
    const id = scheduled.get('alarm')!.targetSessionId!
    expect(id).not.toBe(ids('B'))
    expect(topology.read(runId).seats.find(s => s.seatId === 'B')?.currentSessionId).toBe(ids('B'))
    expect(calls).not.toContain('archive session-B')
    await restart()
    await coordinator.recover(runId)
    expect(topology.read(runId).seats.find(s => s.seatId === 'B')).toMatchObject({ currentSessionId: id, currentGeneration: 2, parentSeatId: 'A' })
    expect(await coordinator.schedules.list(runId)).toMatchObject([{ targetSessionId: id }, { targetSessionId: id }])
    expect((await coordinator.briefs.readParentBrief(runId, 'B'))?.hash).toEqual(initial.expectedHash)
    expect(calls.at(-1)).toBe('archive session-B')
    expect(workspace).toEqual(new Set([ids('A')]))
    await coordinator.resetFederatedSeat(runId, 'B', 'renew')
    expect(calls.filter(x => x === 'archive session-B')).toHaveLength(1)
  })
})
