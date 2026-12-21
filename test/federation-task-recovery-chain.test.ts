import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FederationCoordinator, type FederationCoordinatorHost } from '../src/host/federation/coordinator.js'
import { federationDomain, FederationStore } from '../src/host/federation/store.js'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { installFederatedTools } from '../src/host/federation/tools.js'
import * as files from '../src/host/role-store/files.js'
import type { TopologyDraft } from '../src/shared/federation.js'
import { federationTaskBoard, type TaskAction } from '../src/shared/federation-tasks.js'

const runId = 'chain'
const session = (id: string) => 'session-' + id
function seat(seatId: string, parentSeatId: string | null) {
  return { runId, seatId, parentSeatId, currentSessionId: session(seatId), currentGeneration: 1, roleId: null, displayName: seatId }
}
const draft: TopologyDraft = { leaderSeatId: 'R', seats: [
  seat('R', null), seat('M', 'R'), seat('N', 'R'), seat('D', 'M'), seat('X', 'M'), seat('Y', 'M'), seat('E', 'N'),
] }
const reorg = {
  operationId: 'remove-D-move-X', expectedTopologyRevision: 1,
  draft: { leaderSeatId: 'R', seats: draft.seats.filter(s => s.seatId !== 'D').map(s => s.seatId === 'X' ? seat('X', 'N') : s) },
}
const unused = async (): Promise<never> => { throw new Error('Unexpected non-task service') }
const host: FederationCoordinatorHost = {
  async createSession() {}, async attachWorkspace() {}, async detachWorkspace() {}, async syncTitle() {}, async archiveSession() {},
  scheduleAdapter: { hasActiveTarget: async () => false, view: unused, editTarget: unused },
  seatActivityProvider: () => ({ runningSeatIds: [], pendingApprovalSeatIds: [] }),
}
let root: string, ctx: Context, topology: FederationStore, coordinator: FederationCoordinator
const boardPath = () => join(root, 'tasks-chain.json')
const journalPath = () => join(root, 'coordinator-chain.json')
const disk = async () => federationTaskBoard.parse(JSON.parse(await readFile(boardPath(), 'utf8')))
async function checkpoint() {
  const { operations } = JSON.parse(await readFile(journalPath(), 'utf8'))
  const matching = operations.filter((op: { operationId: string }) => op.operationId === reorg.operationId)
  expect(matching).toHaveLength(1)
  const [{ position, steps }] = matching
  expect(steps.map((step: { kind: string }) => step.kind)).toEqual(['topology', 'tasks'])
  return position
}

async function open() {
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root })
  await ctx.plugin(Domains, { backend: 'json' })
  topology = new FederationStore(await ctx.storageDomain.open(federationDomain))
  coordinator = new FederationCoordinator(root, topology, host)
}
async function restart() {
  await ctx.fiber.dispose()
  await open()
  await topology.recover()
  expect(topology.read(runId).run?.topologyRevision).toBe(2)
}

// Capture production execute handlers. No model, transport or test-provided authorization decisions.
function tools(id: string) {
  const defs = new Map<string, ToolDefinition>()
  const scope = {
    on() {},
    tools: { include(registry: { getAll(): ToolDefinition[] }) {
      for (const def of registry.getAll()) defs.set(def.name, def)
    }, getAll: () => [], restrict() {}, guard() {} },
  } as unknown as Context
  const agent = { id: session(id), ctx: scope } as Agent
  installFederatedTools(agent, runId, id, {
    topology, tasks: coordinator.tasks, briefs: coordinator.briefs, send: unused,
    schedules: { create: unused, list: unused, change: unused },
  })
  const exec = { agent, signal: new AbortController().signal } as Parameters<ToolDefinition['execute']>[1]
  const call = async (name: string, args: object) => defs.get('team_task_' + name)!.execute(args, exec)
  return {
    create: (title: string, owner: string, blockedBy: string[] = []) => call('create', { title, owner, blockedBy }),
    update: (taskId: string, action: TaskAction, fields = {}) => call('update', { taskId, action, ...fields }),
    list: () => call('list', {}),
    get: (taskId: string) => call('get', { taskId }),
  }
}

const gate = 'task-1', delivery = 'task-2', review = 'task-3'
const noConflicts = { writeScopeWarnings: [], externalWriteConflict: false }
const denied = { code: 'ADDRESS_UNAVAILABLE' }
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-recovery-chain-'))
  await open()
  await coordinator.createFederatedTeam({ runId, operationId: 'create', draft })
  const m = tools('M')
  await expect(m.create('approval', 'M')).resolves.toEqual({ taskId: gate, revision: 1, ...noConflicts })
  await expect(m.create('publish', 'D', [gate])).resolves.toEqual({ taskId: delivery, revision: 2, ...noConflicts })
  await expect(m.create('review', 'X', [delivery])).resolves.toEqual({ taskId: review, revision: 3, ...noConflicts })
  await m.update(gate, 'complete')
  await tools('D').update(delivery, 'claim')
  await m.update(gate, 'reopen')
  await expect(tools('D').update(delivery, 'complete')).rejects.toThrow('incomplete dependencies: ' + gate)
  expect(await disk()).toMatchObject({ revision: 6, tasks: [
    { taskId: gate, status: 'pending' },
    { taskId: delivery, status: 'in_progress', ownerSeatId: 'D', blockedBy: [gate] },
    { taskId: review, status: 'pending', ownerSeatId: 'X', blockedBy: [delivery] },
  ] })
})
afterEach(async () => {
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

type Cut = 'before-board' | 'before-checkpoint'
async function interrupt(cut: Cut) {
  const oldD = tools('D')
  const original = files.stageText
  let hits = 0
  const spy = vi.spyOn(files, 'stageText').mockImplementation(async (path, text, readonly) => {
    const staged = await original(path, text, readonly)
    const match = cut === 'before-board' ? path === boardPath() :
      path === journalPath() && JSON.parse(text).operations.at(-1).position === 2
    if (!match) return staged
    return { ...staged, async commit() { hits++; throw new Error('fault ' + cut) } }
  })
  try {
    await expect(coordinator.commitReorg(runId, reorg)).rejects.toThrow('fault ' + cut)
  } finally {
    spy.mockRestore()
  }
  expect(hits).toBe(1)
  expect(await checkpoint()).toBe(1)
  expect(topology.read(runId).run?.topologyRevision).toBe(2)
  const interrupted = await disk()
  expect(interrupted.revision).toBe(cut === 'before-board' ? 6 : 7)
  await expect(oldD.update(delivery, 'release')).rejects.toMatchObject(denied)
  expect(await disk()).toEqual(interrupted)
  console.log(cut, 'interrupted', JSON.stringify({ position: 1, ...interrupted }))
}

it.each(['before-board', 'before-checkpoint'] as const)('recovers both ownership changes exactly once at %s, fences stale writes and protects new work on undo', async cut => {
  const before = await disk()
  await interrupt(cut)
  await restart()
  await coordinator.recover()
  expect(await checkpoint()).toBe(2)
  const recovered = { revision: 7, tasks: [
    before.tasks[0], { ...before.tasks[1], ownerSeatId: 'M', status: 'pending' }, { ...before.tasks[2], needsHandoff: true },
  ] }
  expect(await disk()).toEqual(recovered)
  await coordinator.recover(runId)
  await coordinator.commitReorg(runId, reorg)
  expect(await disk()).toEqual(recovered)
  expect(await checkpoint()).toBe(2)
  expect(topology.listReceipts(runId).map(r => r.revision)).toEqual([1, 2])
  const m = tools('M'), x = tools('X'), e = tools('E'), r = tools('R')
  await expect(tools('D').get(delivery)).rejects.toMatchObject(denied)
  await expect(tools('D').update(delivery, 'edit', { title: 'stale' })).rejects.toMatchObject(denied)
  await expect(x.get(review)).resolves.toMatchObject({ task: { needsHandoff: true, ready: false, allowedActions: ['release'] } })
  await expect(x.update(review, 'complete')).rejects.toThrow(/requires handoff/)
  await expect(m.update(review, 'reassign', { owner: 'Y', expectedRevision: 6 })).rejects.toThrow('revision conflict')
  expect(await disk()).toEqual(recovered)
  await m.update(review, 'reassign', { owner: 'Y', expectedRevision: 7 })
  await expect(x.update(review, 'edit', { title: 'stale' })).rejects.toMatchObject(denied)
  await r.update(delivery, 'reassign', { owner: 'E' })
  const reassigned = await disk()
  await expect(m.update(delivery, 'reassign', { owner: 'Y' })).rejects.toMatchObject(denied)
  await expect(m.update(delivery, 'edit', { title: 'stale' })).rejects.toMatchObject(denied)
  await expect(m.get(delivery)).rejects.toMatchObject(denied)
  await expect(e.get(gate)).rejects.toMatchObject(denied)
  expect(await disk()).toEqual(reassigned)
  await e.update(delivery, 'set_dependencies', { blockedBy: [] })
  expect((await disk()).tasks[1].blockedBy).toEqual([gate])
  const local = await e.list()
  expect(local).toMatchObject({ revision: 10, tasks: [
    { taskId: delivery, owner: 'E', externalBlocked: true, ready: false, blockedBy: [] },
  ] })
  expect(JSON.stringify(local)).not.toContain(gate)
  for (const action of ['claim', 'complete'] as const)
    await expect(e.update(delivery, action)).rejects.toThrow(/incomplete dependencies: outside your view/)
  expect(await coordinator.tasks.managementView(runId)).toMatchObject({ revision: 10, tasks: [
    { ready: true }, { ready: false, blockedBy: [gate] }, { ready: false, blockedBy: [delivery] },
  ] })
  await m.update(gate, 'complete')
  await expect(e.get(delivery)).resolves.toMatchObject({ task: { ready: true, externalBlocked: false } })
  await e.update(delivery, 'claim')
  await m.update(gate, 'reopen')
  await expect(e.get(delivery)).resolves.toMatchObject({ task: {
    status: 'in_progress', externalBlocked: true, ready: false, blockedBy: [], allowedActions: ['release', 'edit'],
  } })
  await expect(e.update(delivery, 'complete')).rejects.toThrow(/incomplete dependencies: outside your view/)
  const newer = await disk()
  expect(newer.revision).toBe(13)
  await expect(coordinator.undoOperation(runId, reorg.operationId)).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
  expect(await disk()).toEqual(newer)
  expect(topology.read(runId).run?.topologyRevision).toBe(2)
  await m.update(gate, 'complete')
  await e.update(delivery, 'complete')
  await tools('Y').update(review, 'complete')
  const final = await disk()
  expect(final).toEqual({ revision: 16, tasks: [
    { ...before.tasks[0], status: 'completed' },
    { ...before.tasks[1], ownerSeatId: 'E', assignedBySeatId: 'R', status: 'completed' },
    { ...before.tasks[2], ownerSeatId: 'Y', status: 'completed' },
  ] })
  await restart()
  await coordinator.recover()
  await coordinator.commitReorg(runId, reorg)
  expect(await disk()).toEqual(final)
  expect(await coordinator.tasks.read(runId)).toEqual(final)
  expect(await checkpoint()).toBe(2)
  console.log(cut, 'recovered + replayed', JSON.stringify({ recovered, local, newer, final }))
})

const fenced = { code: 'TASK_RECOVERY_REQUIRED' }

it.each(['before-board', 'before-checkpoint'] as const)('fences surviving tools and independent stores until recovery at %s', async cut => {
  const x = tools('X'), m = tools('M')
  const independent = new TeamTaskStore(root)
  await interrupt(cut)
  const owner = cut === 'before-board' ? x : m
  const id = cut === 'before-board' ? review : delivery
  const prior = await disk()
  const edit = { title: 'newer', expectedRevision: prior.revision }
  await expect(owner.update(id, 'edit', edit)).rejects.toMatchObject({
    ...fenced, message: expect.stringContaining(reorg.operationId),
  })
  await expect(m.create('extra', 'M')).rejects.toMatchObject(fenced)
  await expect(independent.flagOrphanedInProgressTasks(runId, 'D', new Set())).rejects.toMatchObject(fenced)
  await expect(independent.editTask(runId, gate, 'M', new Set(), { title: 'other row' })).rejects.toMatchObject(fenced)
  await expect(m.get(gate)).resolves.toMatchObject({ task: { taskId: gate } })
  expect(await disk()).toEqual(prior)
  expect(await checkpoint()).toBe(1)
  await expect(independent.createAllocatedTask('other', { ownerSeatId: 'M', assignedBySeatId: 'M', title: 'independent' }))
    .resolves.toEqual({ revision: 1, taskId: gate })
  await restart()
  await coordinator.recover()
  await coordinator.recover(runId)
  await coordinator.commitReorg(runId, reorg)
  expect(await checkpoint()).toBe(2)
  expect((await disk()).revision).toBe(7)
  // No deferred write under old authority: X must hand off, M can now edit the returned task.
  await expect(tools('X').update(review, 'edit', { title: 'newer' })).rejects.toThrow(/requires handoff/)
  await expect(tools('M').update(delivery, 'edit', { title: 'newer', expectedRevision: 7 })).resolves.toEqual({ revision: 8, ...noConflicts })
  const saved = await disk()
  await expect(coordinator.undoOperation(runId, reorg.operationId)).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
  expect(await disk()).toEqual(saved)
  expect(saved.tasks[1]).toMatchObject({ ownerSeatId: 'M', title: 'newer' })
  console.log(cut, 'fenced', JSON.stringify({ priorRevision: prior.revision, id, fenced, otherRunRevision: (await independent.read('other')).revision, saved }))
})

it('serializes plan publication with an independent writer and rechecks a queued former owner', async () => {
  const independent = new TeamTaskStore(root)
  const oldD = tools('D')
  const original = files.stageText
  const competing: Promise<unknown>[] = []
  const spy = vi.spyOn(files, 'stageText').mockImplementation(async (path, text, readonly) => {
    const staged = await original(path, text, readonly)
    if (path !== journalPath()) return staged
    const op = JSON.parse(text).operations.at(-1)
    if (op.operationId !== reorg.operationId || op.position !== 0) return staged
    return { ...staged, async commit(create) {
      expect((await lstat(boardPath() + '.lock')).isDirectory()).toBe(true)
      competing.push(
        expect(independent.editTask(runId, delivery, 'D', new Set(), { title: 'late' })).rejects.toMatchObject(fenced),
        expect(oldD.update(delivery, 'edit', { title: 'late' })).rejects.toMatchObject(fenced),
      )
      await staged.commit(create)
      throw new Error('cut after publishing intent')
    } }
  })
  try {
    await expect(coordinator.commitReorg(runId, reorg)).rejects.toThrow('cut after publishing intent')
    expect(competing).toHaveLength(2)
    await Promise.all(competing)
  } finally {
    spy.mockRestore()
  }
  expect(await checkpoint()).toBe(0)
  expect((await disk()).revision).toBe(6)
  await coordinator.recover(runId)
  expect(await checkpoint()).toBe(2)
  expect((await disk()).tasks[1]).toMatchObject({ ownerSeatId: 'M', title: 'publish' })
})

it('protects interrupted undo too and admits only the restored owner after recovery', async () => {
  const before = await disk()
  await coordinator.commitReorg(runId, reorg)
  const m = tools('M')
  const original = files.stageText
  const spy = vi.spyOn(files, 'stageText').mockImplementation(async (path, text, readonly) => {
    const staged = await original(path, text, readonly)
    return path === boardPath() ? { ...staged, async commit() { throw new Error('undo board cut') } } : staged
  })
  try {
    await expect(coordinator.undoOperation(runId, reorg.operationId)).rejects.toThrow('undo board cut')
  } finally {
    spy.mockRestore()
  }
  await expect(m.update(delivery, 'edit', { title: 'late' })).rejects.toMatchObject(fenced)
  await coordinator.recover(runId)
  await coordinator.undoOperation(runId, reorg.operationId)
  expect(await disk()).toEqual({ ...before, revision: 8 })
  await expect(m.update(delivery, 'release')).rejects.toMatchObject(denied)
  await expect(tools('D').update(delivery, 'release')).resolves.toEqual({ revision: 9 })
})

it.each(['affected', 'unrelated'] as const)('preserves an existing pre-fix %s edit without overwriting disk', async kind => {
  await interrupt('before-checkpoint')
  // Reproduce on-disk states from an older writer, bypassing the new admission check only for fixture setup.
  const legacy = await disk()
  legacy.tasks[kind === 'affected' ? 1 : 0].title = 'existing edit'
  legacy.revision++
  await writeFile(boardPath(), JSON.stringify(legacy))
  await restart()
  if (kind === 'affected') {
    await expect(coordinator.recover()).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
    await expect(coordinator.commitReorg(runId, reorg)).rejects.toMatchObject({ code: 'UNDO_CONFLICT' })
    await expect(tools('M').update(delivery, 'edit', { title: 'late' })).rejects.toMatchObject(fenced)
    expect(await checkpoint()).toBe(1)
  } else {
    await coordinator.recover()
    expect(await checkpoint()).toBe(2)
  }
  expect(await disk()).toEqual(legacy)
})
