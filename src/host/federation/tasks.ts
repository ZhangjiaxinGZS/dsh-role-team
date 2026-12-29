import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { lockFederationPath } from './lock.js'
import { z } from 'zod'
import { directory, missing, readFileText, stageText } from '../role-store/files.js'
import {
  allowedTaskActions, federationTask, federationTaskBoard, mayManageTask, normalizeWriteScope,
  projectTasksForSeat, taskDependencyOrder, taskVisibleToSeat, writeScopeWarnings,
  type FederationTask, type FederationTaskBoard, type TaskAuthority,
} from '../../shared/federation-tasks.js'

export { mayManageTask }

/** Each file has its own cross-process lock. A checkpoint is also usable before a native side effect. */
export async function withFederationFile<S, T>(root: string, name: string, empty: () => S,
  parse: (value: unknown) => S, work: (state: S, save: () => Promise<void>) => Promise<T>) {
  await directory(root, true)
  const path = join(root, name)
  const release = await lockFederationPath(path, false)
  try {
    const file = await readFileText(path)
    const state = file ? parse(JSON.parse(file.text)) : empty()
    return await work(state, async () => {
      const staged = await stageText(path, JSON.stringify(parse(state)))
      try { await staged.commit(false) } finally { await staged.discard() }
    })
  } finally { await release() }
}

function taskById(board: FederationTaskBoard, id: string) {
  const task = board.tasks.find(t => t.taskId === id)
  if (!task) throw new Error('Unknown task')
  return task
}
const handoffRequired = 'Task requires handoff before work or completion; release or have supervisor reassign'
const normalizeScopes = (values: readonly string[]) => [...new Set(values.map(normalizeWriteScope))]
const transitionAction = { pending: 'release', in_progress: 'claim', completed: 'complete' } as const

type TaskDraft = Pick<FederationTask, 'title' | 'description' | 'ownerSeatId' | 'assignedBySeatId'> & {
  blockedBy?: readonly string[]
  writeScopes?: readonly string[]
}

// Project the receipt from the same locked board revision as the mutation.
type ProjectMutation = (task: FederationTask, tasks: readonly FederationTask[]) => void

function insertTask(board: FederationTaskBoard, input: TaskDraft & { taskId: string }) {
  const task = federationTask.parse({ ...input, blockedBy: [...new Set(input.blockedBy)],
    writeScopes: normalizeScopes(input.writeScopes ?? []), status: 'pending', needsHandoff: false })
  board.tasks.push(task)
  taskDependencyOrder(board.tasks)
  return task
}

function boardName(runId: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw new Error('Invalid run ID')
  return 'tasks-' + runId + '.json'
}

/** Coordinator publication and ordinary mutations must serialize on the same per-run board. */
export function withTaskBoard<T>(root: string, runId: string,
  work: (board: FederationTaskBoard, save: () => Promise<void>) => Promise<T>) {
  return withFederationFile(root, boardName(runId), () => ({ revision: 0, tasks: [] }),
    value => federationTaskBoard.parse(value), work)
}

const journalProgress = z.object({ operations: z.array(z.object({
  kind: z.string(), operationId: z.string(), position: z.int().nonnegative(), steps: z.array(z.unknown()),
})) })

async function checkTaskAdmission(root: string, runId: string) {
  // The journal is atomically replaced. Never acquire its lock here: the coordinator
  // already owns that lock when it takes the board lock to publish a plan or replay it.
  const file = await readFileText(join(root, 'coordinator-' + runId + '.json'))
  if (!file) return
  const { operations } = journalProgress.parse(JSON.parse(file.text))
  const pending = operations.find(op => (op.kind === 'reorg' || op.kind === 'undo') && op.position < op.steps.length)
  if (pending) throw Object.assign(new Error(
    'TASK_RECOVERY_REQUIRED: resume ' + pending.operationId + ' for ' + runId + ' before retrying with a fresh task board.',
  ), { code: 'TASK_RECOVERY_REQUIRED' })
}

export class TeamTaskStore {
  private readonly snapshots = new Map<string, { stamp: string; board: FederationTaskBoard }>()
  constructor(private readonly root: string) {}

  private async access<T>(runId: string, work: (board: FederationTaskBoard, save: () => Promise<void>) => Promise<T>) {
    return withTaskBoard(this.root, runId, async (board, save) => {
      await checkTaskAdmission(this.root, runId)
      return work(board, async () => {
        await save()
        this.snapshots.delete(runId)
        await this.read(runId)
      })
    })
  }

  /** Management-only snapshot. Model callers receive the projection below. */
  async read(runId: string): Promise<FederationTaskBoard> {
    const path = join(this.root, boardName(runId))
    if (!await directory(this.root)) return { revision: 0, tasks: [] }
    const stamp = async () => {
      const stat = await lstat(path).catch(error => { if (missing(error)) return null; throw error })
      if (!stat) return null
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular, unshared file: ' + path)
      return [stat.mtimeMs, stat.size, stat.ctimeMs, stat.ino].join(':')
    }
    const before = await stamp()
    const cached = this.snapshots.get(runId)
    if (cached?.stamp === before) return structuredClone(cached.board)
    this.snapshots.delete(runId)
    if (before === null) return { revision: 0, tasks: [] }
    const file = await readFileText(path)
    if (!file) return { revision: 0, tasks: [] }
    const board = federationTaskBoard.parse(JSON.parse(file.text))
    if (await stamp() === before) this.snapshots.set(runId, { stamp: before, board })
    return structuredClone(board)
  }

  async managementView(runId: string) {
    const board = await this.read(runId)
    const completed = new Set(board.tasks.filter(t => t.status === 'completed').map(t => t.taskId))
    return { revision: board.revision, tasks: board.tasks.map(t => ({
      ...t,
      writeScopes: t.writeScopes ?? [],
      writeScopeWarnings: writeScopeWarnings(t, board.tasks),
      ready: t.status === 'pending' && !t.needsHandoff && t.blockedBy.every(id => completed.has(id)),
    })) }
  }

  async projectTasksForSeat(runId: string, viewerSeatId: string, visibleSeatIds: ReadonlySet<string>,
    viewerSubtreeSeatIds?: ReadonlySet<string>) {
    const board = await this.read(runId)
    return { revision: board.revision, tasks: projectTasksForSeat(board, viewerSeatId, visibleSeatIds, viewerSubtreeSeatIds) }
  }

  private edit(runId: string, expectedRevision: number | undefined, mutate: (board: FederationTaskBoard) => void) {
    return this.access(runId, async (board, save) => {
      if (expectedRevision !== undefined && board.revision !== expectedRevision) throw new Error('Task board revision conflict')
      mutate(board)
      board.revision++
      await save()
      return board.revision
    })
  }

  createTask(runId: string, input: TaskDraft & { taskId: string }, expectedRevision?: number) {
    return this.edit(runId, expectedRevision, board => insertTask(board, input))
  }

  async createAllocatedTask(runId: string, input: TaskDraft, expectedRevision?: number, project?: ProjectMutation) {
    let taskId!: string
    const revision = await this.edit(runId, expectedRevision, board => {
      let maximum = 0n
      for (const task of board.tasks) {
        const match = /^task-(\d+)$/.exec(task.taskId)
        if (!match) continue
        const sequence = BigInt(match[1])
        if (sequence > maximum) maximum = sequence
      }
      taskId = 'task-' + (maximum + 1n)
      const task = insertTask(board, { ...input, taskId })
      project?.(task, board.tasks)
    })
    return { taskId, revision }
  }

  setBlockers(runId: string, id: string, blockers: readonly string[], expectedRevision?: number,
    scope?: TaskAuthority & { visibleSeatIds: ReadonlySet<string> }) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      if (task.status !== 'pending') throw new Error('Only pending tasks can change dependencies')
      if (scope && !mayManageTask(task, scope)) throw new Error('Not the task owner or supervisor')
      if (task.needsHandoff) throw new Error(handoffRequired)
      const visible = scope && new Set(projectTasksForSeat(board, scope.callerSeatId, scope.visibleSeatIds).map(t => t.taskId))
      if (visible && blockers.some(id => !visible.has(id))) throw new Error('ADDRESS_UNAVAILABLE')
      // Replacing visible edges must not remove dependencies hidden by the caller's scope.
      const hidden = visible ? task.blockedBy.filter(id => !visible.has(id)) : []
      task.blockedBy = [...new Set([...hidden, ...blockers])]
      taskDependencyOrder(board.tasks)
    })
  }

  editTask(runId: string, id: string, callerSeatId: string, callerSubtreeSeatIds: ReadonlySet<string>,
    patch: { title?: string; description?: string; writeScopes?: readonly string[] }, expectedRevision?: number,
    project?: ProjectMutation) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      if (!mayManageTask(task, { callerSeatId, callerSubtreeSeatIds }, true)) throw new Error('Not the task owner or supervisor')
      if (task.status === 'completed') throw new Error('Task already completed')
      if (task.needsHandoff) throw new Error(handoffRequired)
      if (patch.title === undefined && patch.description === undefined && patch.writeScopes === undefined)
        throw new Error('Task edit requires a title or description or write scopes')
      if (patch.title !== undefined) task.title = patch.title.trim()
      if (patch.description !== undefined) task.description = patch.description.trim()
      if (patch.writeScopes !== undefined) task.writeScopes = normalizeScopes(patch.writeScopes)
      project?.(task, board.tasks)
    })
  }

  reopenTask(runId: string, id: string, callerSeatId: string, callerSubtreeSeatIds: ReadonlySet<string>, expectedRevision?: number) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      if (!mayManageTask(task, { callerSeatId, callerSubtreeSeatIds })) throw new Error('Not the task owner or supervisor')
      if (task.status !== 'completed') throw new Error('Only completed tasks can be reopened')
      task.status = 'pending'
    })
  }

  deleteTask(runId: string, id: string, callerSeatId: string, callerSubtreeSeatIds: ReadonlySet<string>, expectedRevision?: number) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      if (!mayManageTask(task, { callerSeatId, callerSubtreeSeatIds })) throw new Error('Not the task owner or supervisor')
      if (task.needsHandoff && task.status !== 'completed') throw new Error(handoffRequired)
      if (board.tasks.some(t => t.blockedBy.includes(id))) throw new Error('Task is blocking other tasks')
      board.tasks = board.tasks.filter(t => t !== task)
    })
  }

  transition(runId: string, id: string, callerSeatId: string, next: FederationTask['status'], expectedRevision?: number,
    visibleSeatIds?: ReadonlySet<string>, project?: ProjectMutation) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      const supervisorReleasing = task.needsHandoff && next === 'pending' && callerSeatId === task.assignedBySeatId
      if (callerSeatId !== task.ownerSeatId && !supervisorReleasing) throw new Error('Not the task owner')
      if (task.needsHandoff && task.status !== 'completed' && next !== 'pending') throw new Error(handoffRequired)
      const incomplete = task.blockedBy.map(id => taskById(board, id)).filter(blocker => blocker.status !== 'completed')
      const actions = allowedTaskActions(task, { callerSeatId, callerSubtreeSeatIds: new Set() },
        incomplete.length === 0, board.tasks.some(t => t.blockedBy.includes(id)))
      const action = transitionAction[next]
      if (!actions.includes(action)) {
        if (incomplete.length && (action === 'claim' && task.status === 'pending' ||
          action === 'complete' && task.status !== 'completed')) {
          const visible = incomplete.filter(blocker => taskVisibleToSeat(blocker, callerSeatId, visibleSeatIds))
          const labels = visible.map(blocker => blocker.taskId)
          if (visible.length !== incomplete.length) labels.push('outside your view (task is not ready)')
          throw new Error('Task is blocked by incomplete dependencies: ' + labels.join(', '))
        }
        throw new Error(`Invalid task transition from ${task.status} to ${next}. Allowed actions: ${actions.join(', ') || 'none'}`)
      }
      if (task.needsHandoff) task.ownerSeatId = task.assignedBySeatId
      task.status = next
      task.needsHandoff = false
      project?.(task, board.tasks)
    })
  }

  reassign(runId: string, id: string, toSeatId: string, authority: TaskAuthority, expectedRevision?: number,
    project?: ProjectMutation) {
    return this.edit(runId, expectedRevision, board => {
      const task = taskById(board, id)
      const { callerSeatId, callerSubtreeSeatIds: subtree } = authority
      const managed = (seatId: string) => seatId === callerSeatId || subtree.has(seatId)
      const reclaim = task.needsHandoff && task.assignedBySeatId === callerSeatId
      if (![...subtree].some(s => s !== callerSeatId) || (!managed(task.ownerSeatId) && !reclaim) || !managed(toSeatId))
        throw new Error('Assignment outside managed subtree')
      if (task.status === 'completed') throw new Error('Task already completed')
      if (task.needsHandoff && !reclaim) throw new Error(handoffRequired)
      if (task.ownerSeatId === toSeatId) throw new Error('Task already on target seat')
      task.ownerSeatId = toSeatId
      task.assignedBySeatId = callerSeatId
      task.status = 'pending'
      task.needsHandoff = false
      project?.(task, board.tasks)
    })
  }

  flagOrphanedInProgressTasks(runId: string, movedSeatId: string, newVisibleSet: ReadonlySet<string>) {
    return this.access(runId, async (board, save) => {
      const flagged = board.tasks.filter(t => t.ownerSeatId === movedSeatId && t.status !== 'completed' &&
        !t.needsHandoff && t.assignedBySeatId !== movedSeatId && !newVisibleSet.has(t.assignedBySeatId))
      if (flagged.length) {
        for (const task of flagged) task.needsHandoff = true
        board.revision++
        await save()
      }
      return flagged.map(t => t.taskId)
    })
  }

  async cloneRun(sourceRunId: string, targetRunId: string, seatIdMap: ReadonlyMap<string, string>) {
    const source = await this.read(sourceRunId)
    const kept = source.tasks.filter(t => seatIdMap.has(t.ownerSeatId))
    if (!kept.length) return
    const keptIds = new Set(kept.map(t => t.taskId))
    const cloned = kept.map(task => federationTask.parse({
      ...task,
      ownerSeatId: seatIdMap.get(task.ownerSeatId)!,
      assignedBySeatId: seatIdMap.get(task.assignedBySeatId) ?? seatIdMap.get(task.ownerSeatId)!,
      blockedBy: task.blockedBy.filter(id => keptIds.has(id)),
    }))
    taskDependencyOrder(cloned)
    await this.access(targetRunId, async (board, save) => {
      board.revision = Math.max(1, source.revision)
      board.tasks = cloned
      await save()
    })
  }
}
