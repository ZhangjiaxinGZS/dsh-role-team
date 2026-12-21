import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { ScheduleBindingStore, type ScheduleAdapter } from '../src/host/federation/schedules.js'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { installFederatedTools, type FederatedToolServices } from '../src/host/federation/tools.js'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import {
  allowedTaskActions, federationTask, federationTaskBoard, normalizeWriteScope, writeScopesOverlap,
  type FederationTask, type TaskAction,
} from '../src/shared/federation-tasks.js'

let root: string
let board: TeamTaskStore
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'role-team-federation-'))
  board = new TeamTaskStore(root)
})
afterEach(() => rm(root, { recursive: true, force: true }))

const run = 'run-1'
const scope = (callerSeatId: string, ...subtree: string[]) => ({ callerSeatId, callerSubtreeSeatIds: new Set(subtree) })
const task = (taskId: string, ownerSeatId: string, assignedBySeatId = 'lead', blockedBy: string[] = []) =>
  ({ taskId, title: taskId + ' title', ownerSeatId, assignedBySeatId, blockedBy })

describe('federated task board', () => {
  it('reuses an unchanged file snapshot, isolates callers, and reparses external writes', async () => {
    await board.createTask(run, task('a', 'middle'))
    const parse = vi.spyOn(federationTaskBoard, 'parse')
    try {
      const first = await board.read(run)
      first.tasks[0].title = 'Local mutation'
      expect((await board.read(run)).tasks[0].title).toBe('a title')
      expect(parse).not.toHaveBeenCalled()
      const path = join(root, 'tasks-' + run + '.json')
      const external = JSON.parse(await readFile(path, 'utf8'))
      external.tasks[0].description = 'An external write'
      external.revision++
      await writeFile(path, JSON.stringify(external))
      expect((await board.read(run)).tasks[0].description).toBe('An external write')
      expect(parse).toHaveBeenCalledOnce()
      await expect(board.editTask(run, 'a', 'middle', new Set(), { title: 'Stale' }, 1)).rejects.toThrow(/revision conflict/)
    } finally {
      parse.mockRestore()
    }
  })

  it('persists isolated runs, rejects stale concurrent CAS, and preserves successful state on rejected edits', async () => {
    const second = new TeamTaskStore(root)
    const competing = await Promise.allSettled([
      board.createTask(run, task('a', 'middle'), 0), second.createTask(run, task('b', 'leaf'), 0),
    ])
    expect(competing.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(competing.find(r => r.status === 'rejected')?.reason.message).toMatch(/revision conflict/)
    await second.createTask('other', task('other', 'leaf'), 0)
    expect((await second.read(run)).tasks).toHaveLength(1)
    expect((await board.read('other')).tasks[0].taskId).toBe('other')
    await expect(board.read('../outside')).rejects.toThrow()
  })

  it('serializes concurrent creates and transitions without an expected revision', async () => {
    const second = new TeamTaskStore(root)
    const created = await Promise.all([board.createTask(run, task('a', 'middle')), second.createTask(run, task('b', 'leaf'))])
    expect(created.sort()).toEqual([1, 2])
    const claimed = await Promise.all([board.transition(run, 'a', 'middle', 'in_progress'), second.transition(run, 'b', 'leaf', 'in_progress')])
    expect(claimed.sort()).toEqual([3, 4])
    await expect(board.transition(run, 'a', 'middle', 'completed', 3)).rejects.toThrow(/revision conflict/)
    expect((await board.read(run)).tasks.every(t => t.status === 'in_progress')).toBe(true)
  })

  it('allocates sequential short IDs and preserves dependencies with legacy UUID tasks', async () => {
    const legacy = '2d35f50e-b9a3-4e1a-bce2-c431af934af6'
    await expect(board.createTask(run, task(legacy, 'leaf'), 0)).resolves.toBe(1)
    const first = await board.createAllocatedTask(run, { title: 'First', ownerSeatId: 'leaf', assignedBySeatId: 'lead' }, 1)
    expect(first).toEqual({ taskId: 'task-1', revision: 2 })
    const reopened = new TeamTaskStore(root)
    await reopened.setBlockers(run, legacy, [first.taskId], 2)
    const second = await reopened.createAllocatedTask(run, {
      title: 'Second', ownerSeatId: 'leaf', assignedBySeatId: 'lead', blockedBy: [legacy],
    }, 3)
    expect(second).toEqual({ taskId: 'task-2', revision: 4 })
    expect((await board.managementView(run)).tasks.map(({ taskId, blockedBy, ready }) => ({ taskId, blockedBy, ready })))
      .toEqual([
        { taskId: legacy, blockedBy: ['task-1'], ready: false },
        { taskId: 'task-1', blockedBy: [], ready: true },
        { taskId: 'task-2', blockedBy: [legacy], ready: false },
      ])
    await board.transition(run, first.taskId, 'leaf', 'completed')
    await board.transition(run, legacy, 'leaf', 'completed')
    await expect(board.transition(run, second.taskId, 'leaf', 'completed')).resolves.toBe(7)
  })

  it('allocates distinct short IDs when two stores concurrently create tasks', async () => {
    const second = new TeamTaskStore(root)
    const draft = { title: 'Work', ownerSeatId: 'leaf', assignedBySeatId: 'lead' }
    const allocated = await Promise.all([board.createAllocatedTask(run, draft), second.createAllocatedTask(run, draft)])
    expect(allocated.sort((a, b) => a.revision - b.revision)).toEqual([
      { taskId: 'task-1', revision: 1 },
      { taskId: 'task-2', revision: 2 },
    ])
  })

  it('lets only the owner complete ready work directly and still supports claim then complete', async () => {
    await expect(board.createTask(run, task('direct', 'a'), 0)).resolves.toBe(1)
    for (const caller of ['peer', 'lead'])
      await expect(board.transition(run, 'direct', caller, 'completed', 1)).rejects.toThrow('Not the task owner')
    await expect(board.transition(run, 'direct', 'a', 'pending', 1)).rejects.toThrow(
      'Invalid task transition from pending to pending. Allowed actions: claim, complete, edit, set_dependencies, delete')
    await expect(board.transition(run, 'direct', 'a', 'completed', 1)).resolves.toBe(2)
    await expect(board.createTask(run, task('long', 'a'), 2)).resolves.toBe(3)
    await expect(board.transition(run, 'long', 'a', 'in_progress', 3)).resolves.toBe(4)
    await expect(board.transition(run, 'long', 'a', 'completed', 4)).resolves.toBe(5)
    expect((await board.read(run)).tasks.map(t => t.status)).toEqual(['completed', 'completed'])
  })

  it('unlocks dependent work as prerequisites complete and rechecks blockers if a prerequisite reopens', async () => {
    await board.createTask(run, task('T0', 'b'), 0)
    await board.createTask(run, task('T1', 'a', 'lead', ['T0']), 1)
    const visible = new Set(['b'])
    const projected = async () => (await board.projectTasksForSeat(run, 'a', visible)).tasks.find(t => t.taskId === 'T1')!
    await expect(projected()).resolves.toMatchObject({ ready: false, allowedActions: ['edit', 'set_dependencies', 'delete'] })
    for (const next of ['in_progress', 'completed'] as const)
      await expect(board.transition(run, 'T1', 'a', next, 2, visible)).rejects.toThrow('Task is blocked by incomplete dependencies: T0')
    await expect(board.transition(run, 'T0', 'b', 'completed', 2)).resolves.toBe(3)
    await expect(projected()).resolves.toMatchObject({ ready: true, allowedActions: ['claim', 'complete', 'edit', 'set_dependencies', 'delete'] })
    await expect(board.transition(run, 'T1', 'a', 'completed', 3, visible)).resolves.toBe(4)

    await board.reopenTask(run, 'T1', 'a', new Set(), 4)
    await board.transition(run, 'T1', 'a', 'in_progress', 5, visible)
    await board.reopenTask(run, 'T0', 'b', new Set(), 6)
    await expect(projected()).resolves.toMatchObject({ ready: false, allowedActions: ['release', 'edit', 'delete'] })
    await expect(board.transition(run, 'T1', 'a', 'completed', 7, visible)).rejects.toThrow('Task is blocked by incomplete dependencies: T0')
    await board.transition(run, 'T0', 'b', 'completed', 7)
    await expect(board.transition(run, 'T1', 'a', 'completed', 8, visible)).resolves.toBe(9)
  })

  it('projects only actions that match status, readiness, handoff and authority', () => {
    const roles = [scope('a'), scope('middle', 'a', 'b'), scope('b'), scope('lead', 'middle', 'a', 'b')]
    const cases: Array<{
      status: FederationTask['status']; ready: boolean; handoff?: boolean; dependent?: boolean; actions: TaskAction[][]
    }> = [
      { status: 'pending', ready: false, actions: [
        ['edit', 'set_dependencies', 'delete'], ['reassign', 'edit', 'set_dependencies', 'delete'], [],
        ['reassign', 'edit', 'set_dependencies', 'delete'],
      ] },
      { status: 'pending', ready: true, dependent: true, actions: [
        ['claim', 'complete', 'edit', 'set_dependencies'], ['reassign', 'edit', 'set_dependencies'], [],
        ['reassign', 'edit', 'set_dependencies'],
      ] },
      { status: 'in_progress', ready: true, actions: [
        ['complete', 'release', 'edit', 'delete'], ['reassign', 'edit', 'delete'], [], ['reassign', 'edit', 'delete'],
      ] },
      { status: 'completed', ready: true, actions: [['reopen', 'delete'], ['reopen', 'delete'], [], ['reopen', 'delete']] },
      { status: 'pending', ready: false, handoff: true, actions: [['release'], ['release', 'reassign'], [], []] },
      { status: 'in_progress', ready: false, handoff: true, actions: [['release'], ['release', 'reassign'], [], []] },
    ]
    for (const { status, ready, handoff, dependent, actions } of cases) {
      const row = federationTask.parse({ ...task('work', 'a', 'middle'), status, needsHandoff: handoff ?? false })
      expect(roles.map(auth => allowedTaskActions(row, auth, ready, dependent ?? false)), JSON.stringify({ status, ready, handoff }))
        .toEqual(actions)
    }
  })

  it('normalizes persisted scopes and warns only for incomplete, visible overlapping work', async () => {
    expect(normalizeWriteScope(' ./src\\api/// ')).toBe('src/api')
    expect(writeScopesOverlap('src/api', 'src/api/auth.ts')).toBe(true)
    expect(writeScopesOverlap('src/api', 'src/apis')).toBe(false)
    const scopes = (taskId: string, owner: string, ...writeScopes: string[]) => ({ ...task(taskId, owner), writeScopes })
    for (const invalid of ['', './', '../x', 'src/../x', '/etc/passwd', 'C:relative', './C:\\windows', '\\\\server\\share'])
      await expect(board.createTask(run, scopes('invalid', 'a', invalid), 0)).rejects.toThrow(/Invalid workspace-relative write scope/)
    await board.createTask(run, scopes('api', 'a', './src\\api/', 'src/api'), 0)
    await board.createTask(run, scopes('auth', 'b', 'src/api/auth.ts'), 1)
    await board.createTask(run, scopes('disjoint', 'b', 'src/apis'), 2)
    await board.createTask(run, scopes('hidden', 'remote', 'src/api/remote.ts'), 3)
    const projected = () => board.projectTasksForSeat(run, 'a', new Set(['b']))
    expect((await projected()).tasks.map(t => [t.writeScopes, t.writeScopeWarnings])).toEqual([
      [['src/api'], ['write scopes overlap with auth']],
      [['src/api/auth.ts'], ['write scopes overlap with api']],
      [['src/apis'], []],
    ])
    expect((await projected()).tasks.map(t => t.externalWriteConflict)).toEqual([true, false, false])
    expect((await board.managementView(run)).tasks[0]).toMatchObject({
      writeScopes: ['src/api'], writeScopeWarnings: ['write scopes overlap with auth', 'write scopes overlap with hidden'],
    })
    await expect(board.editTask(run, 'api', 'a', new Set(), { writeScopes: ['../x'] }, 4)).rejects.toThrow(/Invalid workspace-relative write scope/)
    await board.editTask(run, 'auth', 'b', new Set(), { writeScopes: ['./src/api/auth.ts', 'src/api/auth.ts/'] }, 4)
    expect((await new TeamTaskStore(root).read(run)).tasks[1].writeScopes).toEqual(['src/api/auth.ts'])
    await board.transition(run, 'auth', 'b', 'completed', 5)
    expect((await projected()).tasks.every(t => t.writeScopeWarnings.length === 0)).toBe(true)
    expect((await projected()).tasks[0]).toHaveProperty('externalWriteConflict', true)
    await board.transition(run, 'hidden', 'remote', 'completed', 6)
    expect((await projected()).tasks[0]).toHaveProperty('externalWriteConflict', false)
    await board.editTask(run, 'api', 'a', new Set(), { writeScopes: [] }, 7)
    expect((await board.managementView(run)).tasks[0]).toMatchObject({ writeScopes: [], writeScopeWarnings: [] })

    await writeFile(join(root, 'tasks-legacy.json'), JSON.stringify({
      revision: 8, tasks: [{ ...task('old', 'a'), status: 'pending', needsHandoff: false }],
    }))
    expect((await board.read('legacy')).tasks[0].writeScopes).toEqual([])
    expect((await board.projectTasksForSeat('legacy', 'a', new Set())).tasks[0].writeScopes).toEqual([])
  })

  it('rejects unknown edges, self-loops and a cycle that crosses the viewer’s visibility boundary', async () => {
    await board.createTask(run, task('a', 'leaf'), 0)
    await board.createTask(run, task('b', 'other', 'manager', ['a']), 1)
    await board.createTask(run, task('c', 'middle', 'manager', ['b']), 2)
    await expect(board.setBlockers(run, 'a', ['c'], 3)).rejects.toThrow(/Cyclic/)
    await expect(board.setBlockers(run, 'a', ['a'], 3)).rejects.toThrow(/Cyclic/)
    await expect(board.setBlockers(run, 'a', ['missing'], 3)).rejects.toThrow(/Unknown/)
    expect((await board.read(run)).revision).toBe(3)
  })

  it('computes readiness before redaction without revealing hidden IDs, counts, titles or owners', async () => {
    await board.createTask(run, task('secret1', 'secretSeat'), 0)
    await board.createTask(run, task('secret2', 'secretSeat'), 1)
    await board.createTask(run, task('mine', 'leaf', 'manager', ['secret1', 'secret2']), 2)
    const projection = () => board.projectTasksForSeat(run, 'leaf', new Set(['manager']))
    const initial = await projection()
    expect(initial.tasks).toEqual([{ taskId: 'mine', title: 'mine title', ownerSeatId: 'leaf', status: 'pending',
      needsHandoff: false, ready: false, externalBlocked: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [], externalWriteConflict: false,
      allowedActions: ['edit', 'set_dependencies', 'delete'] }])
    expect((await board.read(run)).tasks[2].blockedBy).toHaveLength(2)
    await expect(board.transition(run, 'mine', 'leaf', 'in_progress', 3)).rejects.toThrow(
      /^Task is blocked by incomplete dependencies: outside your view \(task is not ready\)$/)
    await board.transition(run, 'secret1', 'secretSeat', 'in_progress', 3)
    await board.transition(run, 'secret1', 'secretSeat', 'completed', 4)
    expect((await projection()).tasks[0].externalBlocked).toBe(true)
    await board.transition(run, 'secret2', 'secretSeat', 'in_progress', 5)
    await board.transition(run, 'secret2', 'secretSeat', 'completed', 6)
    expect((await projection()).tasks[0]).toMatchObject({ externalBlocked: false, ready: true, blockedBy: [] })
    expect((await board.projectTasksForSeat(run, 'leaf', new Set(['secretSeat']))).tasks[2].blockedBy).toEqual(['secret1', 'secret2'])
    await board.transition(run, 'mine', 'leaf', 'in_progress', 7)
  })

  it('propagates a hidden unresolved dependency through a visible intermediate task', async () => {
    await board.createTask(run, task('upstream', 'remote'), 0)
    await board.createTask(run, task('handoff', 'middle', 'lead', ['upstream']), 1)
    await board.createTask(run, task('work', 'leaf', 'middle', ['handoff']), 2)
    const local = await board.projectTasksForSeat(run, 'leaf', new Set(['middle']))
    expect(local.tasks[1]).toMatchObject({ externalBlocked: true, ready: false, blockedBy: ['handoff'] })
    expect(JSON.stringify(local)).not.toMatch(/remote|upstream/)
  })

  it('allows only managers to reassign within their subtree, in both directions', async () => {
    await board.createTask(run, task('work', 'a', 'middle'), 0)
    await expect(board.reassign(run, 'work', 'a', scope('a', 'a'), 1)).rejects.toThrow(/subtree/)
    await expect(board.reassign(run, 'work', 'stranger', scope('middle', 'a', 'b'), 1)).rejects.toThrow(/subtree/)
    await expect(board.reassign(run, 'work', 'stranger', scope('outside', 'stranger'), 1)).rejects.toThrow(/subtree/)
    await board.reassign(run, 'work', 'b', scope('middle', 'a', 'b'), 1)
    await board.reassign(run, 'work', 'stranger', scope('lead', 'middle', 'a', 'b', 'stranger'), 2)
    expect((await board.read(run)).tasks[0]).toMatchObject({ ownerSeatId: 'stranger', assignedBySeatId: 'lead' })
  })

  it.each(['pending', 'in_progress'] as const)('flags orphaned %s work and lets its former supervisor see and reclaim it', async status => {
    await board.createTask(run, task('work', 'a', 'middle'), 0)
    if (status === 'in_progress') await board.transition(run, 'work', 'a', 'in_progress', 1)
    expect(await board.flagOrphanedInProgressTasks(run, 'a', new Set(['middle']))).toEqual([])
    expect(await board.flagOrphanedInProgressTasks(run, 'a', new Set(['new-parent']))).toEqual(['work'])
    expect(await board.flagOrphanedInProgressTasks(run, 'a', new Set())).toEqual([])
    const oldManager = await board.projectTasksForSeat(run, 'middle', new Set(), new Set(['b']))
    expect(oldManager.tasks).toMatchObject([{ taskId: 'work', ownerSeatId: 'a', status, needsHandoff: true, ready: false,
      allowedActions: ['release', 'reassign'] }])
    expect((await board.projectTasksForSeat(run, 'a', new Set(), new Set(['child']))).tasks[0].allowedActions).toEqual(['release'])
    expect((await board.projectTasksForSeat(run, 'middle', new Set())).tasks[0].allowedActions).toEqual(['release'])
    expect((await board.projectTasksForSeat(run, 'outside', new Set())).tasks).toEqual([])
    expect((await board.managementView(run)).tasks[0]).toMatchObject({ needsHandoff: true, assignedBySeatId: 'middle' })
    for (const next of ['in_progress', 'completed'] as const)
      await expect(board.transition(run, 'work', 'a', next)).rejects.toThrow(
        'Task requires handoff before work or completion; release or have supervisor reassign')
    await expect(board.transition(run, 'work', 'outside', 'pending')).rejects.toThrow('Not the task owner')
    await expect(board.editTask(run, 'work', 'middle', new Set(), { description: 'Handoff instructions' })).rejects.toThrow(/handoff/)
    await expect(board.deleteTask(run, 'work', 'a', new Set())).rejects.toThrow(/handoff/)
    await expect(board.reassign(run, 'work', 'child', scope('a', 'child'))).rejects.toThrow(/handoff/)
    if (status === 'in_progress') {
      await board.transition(run, 'work', 'middle', 'pending')
      expect((await board.read(run)).tasks[0]).toMatchObject({ ownerSeatId: 'middle', status: 'pending', needsHandoff: false })
    }
    await board.reassign(run, 'work', 'b', scope('middle', 'b'))
    expect((await board.read(run)).tasks[0]).toMatchObject({ ownerSeatId: 'b', status: 'pending', needsHandoff: false })
    await board.transition(run, 'work', 'b', 'completed')
    expect((await board.read(run)).tasks[0].status).toBe('completed')
  })
})

it('resolves visible tool addresses by name and keeps CAS optional but strict when supplied', async () => {
  const seats: FederatedSeat[] = [
    ['lead', null, 'Leader'], ['middle', 'lead', 'Manager'], ['leaf', 'middle', 'Worker'],
    ['sibling', 'middle', 'Other'], ['remote', 'lead', 'Other manager'], ['hidden', 'remote', 'Worker'],
  ].map(([seatId, parentSeatId, displayName]) => ({ runId: run, seatId: seatId!, parentSeatId, displayName: displayName!,
    currentSessionId: 'sid-' + seatId, roleId: null, currentGeneration: 1, status: 'active', tenure: 1, updatedAt: '' }))
  const send = vi.fn<FederatedToolServices['send']>().mockResolvedValue({ status: 'confirmed' })
  const onTasksChanged = vi.fn()
  const cancel = vi.fn()
  const running = new Set(['sid-lead', 'sid-leaf'])
  const topologyRun: FederatedRun = { runId: run, engine: 'federated-roots-v1', leaderSeatId: 'lead',
    topologyRevision: 1, maxDepth: 5, updatedAt: '' }
  const services: FederatedToolServices = {
    topology: { read: () => ({ run: topologyRun, seats }), transact: async work => work(async () => { throw new Error('Unexpected topology commit') }) },
    tasks: board, briefs: new ScopedBriefStore(root), send, onTasksChanged,
    schedules: { list: async () => [], create: async () => null, change: async () => false },
  }
  const install = (seatId: string) => {
    const agent = { id: 'sid-' + seatId, session: { seq: 4 } } as unknown as Agent
    const tools = new Map<string, ToolDefinition>()
    const context = { tools: { include(registry: { getAll(): ToolDefinition[] }) {
      for (const def of registry.getAll()) tools.set(def.name, def)
    }, getAll: () => [], restrict() {}, guard() {} }, on() {},
      agents: { turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: 1 }),
        get: (id: string) => running.has(id) ? { status: 'running', session: {}, cancel } : undefined },
    } as unknown as Context
    installFederatedTools(agent, run, seatId, services, context)
    return async (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args,
      { agent, signal: new AbortController().signal, callId: 'call-1' } as Parameters<ToolDefinition['execute']>[1])
  }
  const manager = install('middle')
  expect(await manager('list_agents', {})).toMatchObject({
    parent: { seatId: 'lead', status: 'running' },
    siblings: [{ seatId: 'remote', status: 'inactive' }],
    children: [
      { seatId: 'leaf', status: 'running', generation: 1, turn: 1 },
      { seatId: 'sibling', status: 'inactive', generation: 1, turn: null },
    ],
  })
  running.delete('sid-lead')
  running.add('sid-remote')
  expect(await manager('list_agents', {})).toMatchObject({
    parent: { seatId: 'lead', status: 'inactive' },
    siblings: [{ seatId: 'remote', status: 'running' }],
  })
  await manager('send_message', { agent: 'Worker', message: 'work' })
  expect(send.mock.calls[0][0]).toMatchObject({ toSeatId: 'leaf', mode: 'steer' })
  const interrupt = (agent: string) => ({ agent, expectedTurn: 1, expectedGeneration: 1 })
  await manager('interrupt_agent', interrupt('Worker'))
  expect(cancel).toHaveBeenCalledWith({ kind: 'parent' }, { keepInbox: true })

  const { taskId } = await manager('team_task_create', { title: 'Task', owner: 'Worker', description: '  First step  ' }) as { taskId: string }
  const detail = { taskId, owner: 'Worker', ownerName: 'Worker', description: 'First step', status: 'pending', ready: true }
  expect((await board.read(run)).tasks[0]).toMatchObject({ ownerSeatId: 'leaf', description: 'First step' })
  const firstDetail = await manager('team_task_get', { taskId }) as { task: unknown }
  expect(firstDetail.task).toMatchObject(detail)
  expect(firstDetail.task).not.toHaveProperty('ownerSeatId')
  for (const owner of ['leaf', 'Worker']) {
    const listed = await manager('team_task_list', { owner, status: 'pending', ready: true }) as { tasks: unknown[] }
    expect(listed.tasks).toMatchObject([detail])
    expect(listed.tasks[0]).not.toHaveProperty('ownerSeatId')
  }
  expect(await manager('team_task_list', { status: 'completed' })).toMatchObject({ tasks: [] })
  expect(await manager('team_task_list', { ready: false })).toMatchObject({ tasks: [] })
  await expect(manager('team_task_create', { title: 'stale', expectedRevision: 0 })).rejects.toThrow(/revision conflict/)
  await expect(manager('team_task_update', { taskId, action: 'reassign', owner: 'Other', expectedRevision: 0 })).rejects.toThrow(/revision conflict/)
  await manager('team_task_update', { taskId, action: 'reassign', owner: 'Other' })
  expect((await board.read(run)).tasks[0]).toMatchObject({ ownerSeatId: 'sibling' })
  expect(onTasksChanged).toHaveBeenCalledTimes(2)

  const update = (id: string, action: string, fields: object = {}) => manager('team_task_update', { taskId: id, action, ...fields })
  await update(taskId, 'edit', { title: 'Updated', description: 'New detail' })
  expect(await manager('team_task_get', { taskId })).toMatchObject({ task: { title: 'Updated', description: 'New detail', ownerName: 'Other' } })
  const leaf = install('leaf'), sibling = install('sibling')
  await expect(leaf('team_task_update', { taskId, action: 'edit', title: 'Unauthorized' })).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE' })
  await expect(update(taskId, 'edit')).rejects.toThrow(/requires a title or description/)
  await expect(leaf('team_task_update', { taskId, action: 'complete' })).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE' })
  await expect(sibling('team_task_get', { taskId })).resolves.toMatchObject({
    task: { allowedActions: ['claim', 'complete', 'edit', 'set_dependencies', 'delete'] },
  })
  await expect(sibling('team_task_update', { taskId, action: 'complete', expectedRevision: 3 })).resolves.toEqual({ revision: 4 })
  await expect(update(taskId, 'edit', { title: 'Finished' })).rejects.toThrow(/completed/)
  await update(taskId, 'reopen')
  expect(await manager('team_task_get', { taskId })).toMatchObject({ task: { status: 'pending' } })

  await board.createTask(run, task('hidden-task', 'hidden'))
  await board.createTask(run, task('dependent', 'leaf', 'middle', ['hidden-task']))
  await expect(update('dependent', 'set_dependencies', { blockedBy: ['hidden-task'] })).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE' })
  await update('dependent', 'set_dependencies', { blockedBy: [taskId] })
  expect(await manager('team_task_list', { owner: 'Worker', ready: false })).toMatchObject({ tasks: [
    { taskId: 'dependent', blockedBy: [taskId], externalBlocked: true },
  ] })
  expect((await board.read(run)).tasks.find(t => t.taskId === 'dependent')?.blockedBy).toEqual(['hidden-task', taskId])
  await expect(update(taskId, 'set_dependencies', { blockedBy: ['dependent'] })).rejects.toThrow(/Cyclic/)
  await expect(update(taskId, 'delete')).rejects.toThrow('Task is blocking other tasks')
  await update('dependent', 'delete')
  await update(taskId, 'delete')
  expect(await manager('team_task_list', {})).toMatchObject({ tasks: [] })
  expect(onTasksChanged).toHaveBeenCalledTimes(8)

  await board.createTask(run, task('local', 'leaf', 'middle'))
  await board.createTask(run, task('handoff', 'hidden', 'middle'))
  await board.flagOrphanedInProgressTasks(run, 'hidden', new Set())
  const duplicate = { taskId: 'local', owner: 'Worker', ownerSeatId: 'leaf' }
  await expect(manager('team_task_get', { taskId: 'local' })).resolves.toMatchObject({ task: duplicate })
  await expect(manager('team_task_list', {})).resolves.toMatchObject({ tasks: expect.arrayContaining([
    expect.objectContaining(duplicate), expect.objectContaining({ taskId: 'handoff', owner: 'Worker', ownerSeatId: 'hidden' }),
  ]) })
  await expect(manager('team_task_list', { owner: 'leaf' })).resolves.toMatchObject({ tasks: [duplicate] })
  await expect(manager('team_task_list', { owner: 'Worker' })).rejects.toThrow(/hidden, leaf$/)

  seats.splice(seats.findIndex(seat => seat.seatId === 'hidden'), 1)
  await expect(manager('team_task_get', { taskId: 'handoff' })).resolves.toMatchObject({
    task: { ownerSeatId: 'hidden' },
  })
  seats.find(seat => seat.seatId === 'sibling')!.displayName = 'Worker'
  await expect(manager('team_task_get', { taskId: 'local' })).resolves.toMatchObject({ task: duplicate })
  for (const [name, args] of [
    ['send_message', { agent: 'Worker', message: 'work' }], ['interrupt_agent', interrupt('Worker')],
    ['team_task_create', { title: 'Task', owner: 'Worker' }], ['team_task_update', { taskId, action: 'reassign', owner: 'Worker' }],
  ] as const) {
    await expect(manager(name, args)).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE', message: expect.stringMatching(/leaf, sibling$/) })
  }
  await manager('send_message', { agent: 'leaf', message: 'ID is explicit' })
  expect(send).toHaveBeenCalledTimes(2)
  await expect(leaf('interrupt_agent', interrupt('Manager'))).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE', message: expect.stringContaining('direct report') })
  await expect(leaf('update_scoped_brief', { text: 'brief' })).rejects.toThrow(/BRIEF_TARGET_MUST_HAVE_REPORTS.*direct report/)
  await expect(leaf('team_task_update', { taskId, action: 'reassign', owner: 'Worker' })).rejects.toMatchObject({ code: 'ADDRESS_UNAVAILABLE', message: expect.stringContaining('managed subtree') })
})

it('notifies the task subscriber after nested PTC writes but not reads or failed writes', async () => {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' }, workingDirectory: true })
    await ctx.plugin(SubprocessLocal)
    await ctx.plugin(SandboxLocal)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.plugin(NodePtcRuntime, { executionMode: 'per-call' })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('session-lead'), {}, { cwd: root })
    const runRow: FederatedRun = { runId: run, engine: 'federated-roots-v1', leaderSeatId: 'lead',
      topologyRevision: 1, maxDepth: null, updatedAt: '' }
    const lead: FederatedSeat = { runId: run, seatId: 'lead', roleId: null, displayName: 'Lead', parentSeatId: null,
      currentSessionId: agent.id, currentGeneration: 1, status: 'active', tenure: 1, updatedAt: '' }
    const changed = vi.fn()
    installFederatedTools(agent, run, 'lead', {
      topology: { read: () => ({ run: runRow, seats: [lead] }), transact: async work => work(async () => { throw new Error('Unexpected topology commit') }) },
      tasks: board, briefs: new ScopedBriefStore(root), onTasksChanged: changed,
      schedules: { list: async () => [], create: async () => null, change: async () => false },
      send: async () => ({ status: 'confirmed' }),
    })
    const code = 'const task = await tools.team_task_create({ title: "PTC task" }); ' +
      'await tools.team_task_list({}); ' +
      'try { await tools.team_task_update({ taskId: task.taskId, action: "reopen" }); } catch {} ' +
      'await tools.team_task_update({ taskId: task.taskId, action: "edit", description: "Ready for review" });'
    const signal = new AbortController().signal
    const result = await ctx.tools.execute({
      agent, signal, toolStep: ToolStep.capture(ctx.tools, agent),
      calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name: 'run_code',
        arguments: JSON.stringify({ code, description: 'Exercise task board notifications' }) }],
    })
    expect(result.results[0].result.isError, JSON.stringify(result.results[0].result.content)).toBeFalsy()

    expect(changed).toHaveBeenCalledTimes(2)
    expect((await board.read(run)).tasks).toMatchObject([{ title: 'PTC task', description: 'Ready for review' }])
  } finally {
    await ctx.fiber.dispose()
  }
})

type NativeRow = Awaited<ReturnType<ScheduleAdapter['view']>>
function schedules() {
  const rows = new Map<string, NativeRow>()
  const seats = new Map<string, { currentSessionId: string; resetSessionId?: string; status: 'active' | 'archived' }>(
    ['a', 'b', 'c'].map(id => [id, { currentSessionId: 'sid-' + id, status: 'active' }]))
  const view = vi.fn(async (id: string) => {
    const row = rows.get(id)
    if (!row) throw new Error('schedule_not_found')
    return { ...row }
  })
  let n = 0
  const editTarget = vi.fn(async (id: string, targetSessionId: string, expectedUpdatedAt: string | null) => {
    const row = rows.get(id)!
    if (row.updatedAt !== expectedUpdatedAt) throw new Error('schedule_conflict')
    rows.set(id, { ...row, targetSessionId, updatedAt: String(++n) })
  })
  const hasActiveTarget = async (sessionId: string) =>
    [...rows.values()].some(r => r.targetSessionId === sessionId && r.status === 'active')
  const open = () => new ScheduleBindingStore(root, { view, editTarget, hasActiveTarget }, (r, id) => r === run ? seats.get(id) : undefined)
  const store = open()
  const register = async (id: string, ownerSeatId = 'a', reportToParent = false) => {
    rows.set(id, { targetSessionId: 'sid-' + ownerSeatId, status: 'active', updatedAt: null })
    return store.register({ runId: run, scheduleId: id, ownerSeatId, reportToParent })
  }
  return { store, open, rows, seats, view, editTarget, register }
}
const move = { runId: run, scheduleId: 'clock', fromSeatId: 'a', toSeatId: 'b', expectedBindingRevision: 1,
  operationId: 'move-1', teamBusy: false }
const receipt = (occurrenceId: string, bindingRevision: number, seat: string) =>
  ({ runId: run, scheduleId: 'clock', occurrenceId, bindingRevision, targetSessionId: 'sid-' + seat })

describe('stable schedule bindings', () => {
  it('keeps A→B→A owned after reopening and never adopts a private task that shares its target', async () => {
    const f = schedules()
    const original = await f.register('clock')
    f.rows.set('private', { targetSessionId: 'sid-a', updatedAt: null, status: 'active' })
    expect(original.reportToParent).toBe(false)
    await f.store.rebindSchedule(move)
    await f.open().rebindSchedule({ ...move, operationId: 'return', fromSeatId: 'b', toSeatId: 'a', expectedBindingRevision: 2 })
    expect(await f.open().list(run)).toMatchObject([{ scheduleId: 'clock', ownerSeatId: 'a', bindingRevision: 3 }])
    await expect(f.store.rebindSchedule({ ...move, scheduleId: 'private' })).rejects.toThrow(/not bound/)
    await expect(f.store.rebindSchedule({ ...move, runId: 'other' })).rejects.toThrow(/not bound/)
    await expect(f.store.undoRebind(move)).rejects.toThrow(/Undo revision/)
    expect(f.editTarget).toHaveBeenCalledTimes(2)
  })

  it('rejects busy teams, archived destinations, stale bindings and mismatched native targets without editing', async () => {
    const f = schedules()
    await f.register('clock')
    await expect(f.store.rebindSchedule({ ...move, teamBusy: true })).rejects.toThrow(/BUSY/)
    f.seats.get('b')!.status = 'archived'
    await expect(f.store.rebindSchedule(move)).rejects.toThrow(/archived/)
    f.seats.get('b')!.status = 'active'
    await expect(f.store.rebindSchedule({ ...move, expectedBindingRevision: 0 })).rejects.toThrow(/revision/)
    f.rows.get('clock')!.targetSessionId = 'other'
    await expect(f.store.rebindSchedule(move)).rejects.toThrow(/Native target/)
    expect(f.editTarget).not.toHaveBeenCalled()
  })

  it('serializes concurrent duplicates, rejects operation ID reuse and stale concurrent writers', async () => {
    const f = schedules()
    await f.register('clock')
    const [first, duplicate] = await Promise.all([f.store.rebindSchedule(move), f.open().rebindSchedule(move)])
    expect(duplicate).toEqual(first)
    await expect(f.store.rebindSchedule({ ...move, toSeatId: 'c' })).rejects.toThrow(/Operation ID/)
    await expect(f.store.rebindSchedule({ ...move, operationId: 'other' })).rejects.toThrow(/revision/)
    expect(f.editTarget).toHaveBeenCalledTimes(1)
  })

  it('keeps immutable receipts across undo, delayed delivery and duplicate dispatch', async () => {
    const f = schedules()
    await f.register('clock', 'a', true)
    await f.store.rebindSchedule(move)
    const beforeUndo = await f.store.recordOccurrence(receipt('o2', 2, 'b'))
    expect(beforeUndo).toMatchObject({ ownerSeatId: 'b', reportToParent: true })
    const undo = await f.store.undoRebind(move)
    expect(undo.message).toBe('已恢复挂载，此前已触发的 occurrence 保留原回执')
    expect(undo.binding).toMatchObject({ bindingRevision: 3, ownerSeatId: 'a' })
    expect(await f.open().undoRebind(move)).toEqual(undo)
    expect(await f.open().recordOccurrence(receipt('o2', 2, 'b'))).toEqual(beforeUndo)
    expect(await f.store.recordOccurrence(receipt('o1-late', 1, 'a'))).toMatchObject({ bindingRevision: 1 })
    await expect(f.store.recordOccurrence(receipt('o2', 3, 'a'))).rejects.toThrow(/identity conflict/)
    await expect(f.store.recordOccurrence(receipt('unknown-version', 99, 'a'))).rejects.toThrow(/Unknown occurrence/)
    expect(f.editTarget).toHaveBeenCalledTimes(2)
  })

  it('recovers a lost native acknowledgement from disk without performing the native edit twice', async () => {
    const f = schedules()
    await f.register('clock')
    const edit = f.editTarget.getMockImplementation()!
    f.editTarget.mockImplementationOnce(async (...args) => { await edit(...args); throw new Error('lost acknowledgement') })
    await expect(f.store.rebindSchedule(move)).rejects.toThrow(/acknowledgement/)
    expect((await f.store.list(run))[0].ownerSeatId).toBe('a')
    const duringRecovery = { runId: run, scheduleId: 'clock', occurrenceId: 'native-delivery', targetSessionId: 'sid-b' }
    const receipt = await f.open().recordOccurrence(duringRecovery)
    expect(receipt).toMatchObject({ ownerSeatId: 'b', bindingRevision: 2 })
    const recovered = await f.open().rebindSchedule(move)
    expect(await f.open().recordOccurrence(duringRecovery)).toEqual(receipt)
    expect(recovered.ownerSeatId).toBe('b')
    expect(f.editTarget).toHaveBeenCalledTimes(1)
  })

  it('refuses an unpersisted native edit and never auto-retries native conflicts', async () => {
    const f = schedules()
    await f.register('clock')
    f.editTarget.mockRejectedValueOnce(new Error('schedule_conflict'))
    await expect(f.store.rebindSchedule(move)).rejects.toThrow(/schedule_conflict/)
    f.editTarget.mockResolvedValueOnce(undefined)
    await expect(f.store.rebindSchedule(move)).rejects.toThrow(/not persisted/)
    expect((await f.open().list(run))[0].bindingRevision).toBe(1)
    expect(f.editTarget).toHaveBeenCalledTimes(2)
  })

  it('holds the reset fence on partial failure, then verifies all targets before releasing the old generation', async () => {
    const f = schedules()
    await f.register('one')
    await f.register('two')
    await f.register('unaffected', 'c')
    f.seats.get('a')!.resetSessionId = 'sid-a2'
    const reset = () => f.open().migrateSchedulesBeforeReset(run, 'a', 'sid-a', 'sid-a2')
    const archive = vi.fn(() => {
      for (const [id, row] of f.rows) if (row.status === 'active' && row.targetSessionId === 'sid-a') f.rows.delete(id)
    })
    const edit = f.editTarget.getMockImplementation()!
    f.editTarget.mockImplementationOnce(edit).mockRejectedValueOnce(new Error('busy storage'))
    await expect(reset().then(archive)).rejects.toThrow('busy storage')
    expect(archive).not.toHaveBeenCalled()
    expect(f.rows.get('one')?.targetSessionId).toBe('sid-a2')
    expect(f.rows.get('two')?.targetSessionId).toBe('sid-a')
    expect((await f.open().list(run)).map(r => r.bindingRevision)).toEqual([1, 1, 1])
    await expect(f.store.rebindSchedule({ ...move, scheduleId: 'one' })).rejects.toThrow(/pending/)
    await expect(f.store.rebindSchedule({ ...move, scheduleId: 'unaffected', fromSeatId: 'c', toSeatId: 'a' })).rejects.toThrow(/retiring/)
    f.rows.get('two')!.updatedAt = 'delivery-during-reset'
    await expect(reset().then(archive)).rejects.toThrow(/revision conflict/)
    expect(archive).not.toHaveBeenCalled()
    await reset().then(archive)
    expect([...f.rows.keys()]).toEqual(['one', 'two', 'unaffected'])
    expect((await reset()).map(b => b.targetSessionId)).toEqual(['sid-a2', 'sid-a2'])
    expect(f.editTarget.mock.calls.map(args => args[0])).toEqual(['one', 'two', 'two'])
    await expect(f.register('late')).rejects.toThrow(/retiring/)
    await expect(f.store.undoRebind({ ...move, scheduleId: 'one' })).rejects.toThrow(/Unknown rebind/)
  })

  it('fences a reset with no schedules and leaves same-target private schedules out of its migration', async () => {
    const f = schedules()
    f.rows.set('private', { status: 'active', targetSessionId: 'sid-a', updatedAt: null })
    f.seats.get('a')!.resetSessionId = 'sid-a2'
    const reset = () => f.store.migrateSchedulesBeforeReset(run, 'a', 'sid-a', 'sid-a2')
    await expect(reset()).rejects.toThrow(/retiring/)
    expect(f.rows.get('private')?.targetSessionId).toBe('sid-a')
    f.rows.get('private')!.status = 'paused'
    expect(await reset()).toEqual([])
    expect(f.editTarget).not.toHaveBeenCalled()
    await expect(f.register('late')).rejects.toThrow(/retiring/)
    expect(await f.store.list(run)).toEqual([])
  })

  it('rejects unrelated reset generations and protects the archive decision if a native target drifts back', async () => {
    const f = schedules()
    await f.register('clock')
    await expect(f.store.migrateSchedulesBeforeReset(run, 'a', 'sid-a', 'sid-b')).rejects.toThrow(/generation/)
    f.seats.get('a')!.resetSessionId = 'sid-a2'
    const reset = () => f.store.migrateSchedulesBeforeReset(run, 'a', 'sid-a', 'sid-a2')
    expect((await reset())[0].bindingRevision).toBe(2)
    f.rows.get('clock')!.targetSessionId = 'sid-a'
    await expect(reset()).rejects.toThrow(/retiring/)
    expect(f.editTarget).toHaveBeenCalledTimes(1)
  })
})
