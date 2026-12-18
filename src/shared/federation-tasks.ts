import { z } from 'zod'

const id = z.string().trim().min(1)
export const federationTask = z.strictObject({
  taskId: id,
  title: z.string().trim().min(1),
  description: z.string().trim().min(1).optional(),
  ownerSeatId: id,
  assignedBySeatId: id,
  blockedBy: z.array(id),
  // Legacy callers may still construct snapshots without scopes; parsing fills the default.
  writeScopes: z.array(z.string().trim().min(1)).default([]).optional(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  needsHandoff: z.boolean(),
})
export const federationTaskBoard = z.strictObject({
  revision: z.int().nonnegative(),
  tasks: z.array(federationTask),
})
export type FederationTask = z.infer<typeof federationTask>
export type FederationTaskBoard = z.infer<typeof federationTaskBoard>

/** Host-derived seat IDs. A leaf has no strict descendants. */
export interface TaskAuthority {
  callerSeatId: string
  callerSubtreeSeatIds: ReadonlySet<string>
}

export type TaskAction = 'claim' | 'complete' | 'release' | 'reassign' | 'edit' | 'set_dependencies' | 'reopen' | 'delete'

// Delegations also accept logical resource IDs. Only task-board paths require validation.
export function normalizeScopeLabel(value: string): string {
  const label = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  return label.replace(/^(?:\.\/)+/u, '')
}

export function normalizeWriteScope(value: string): string {
  const path = normalizeScopeLabel(value)
  if (path.startsWith('/') || /^[a-z]:/iu.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid workspace-relative write scope ' + JSON.stringify(value))
  return path
}

/** Compare normalized workspace-relative paths on component boundaries. */
export function writeScopesOverlap(a: string, b: string): boolean {
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

export function projectWriteConflicts(task: FederationTask, candidates: readonly FederationTask[],
  visible: (other: FederationTask) => boolean) {
  const writeScopeWarnings: string[] = []
  let externalWriteConflict = false
  if (task.status !== 'completed' && task.writeScopes?.length) {
    for (const other of candidates) {
      if (other.taskId === task.taskId || other.status === 'completed' ||
          !task.writeScopes.some(a => other.writeScopes?.some(b => writeScopesOverlap(a, b)))) continue
      if (visible(other)) writeScopeWarnings.push('write scopes overlap with ' + other.taskId)
      else externalWriteConflict = true
    }
  }
  return { writeScopeWarnings, externalWriteConflict }
}

export function writeScopeWarnings(task: FederationTask, candidates: readonly FederationTask[]): string[] {
  return projectWriteConflicts(task, candidates, () => true).writeScopeWarnings
}

export function mayManageTask(task: FederationTask, authority: TaskAuthority, handoff = false) {
  return task.ownerSeatId === authority.callerSeatId || authority.callerSubtreeSeatIds.has(task.ownerSeatId) ||
    handoff && task.needsHandoff && task.assignedBySeatId === authority.callerSeatId
}

export function taskVisibleToSeat(task: FederationTask, seatId: string, visibleSeatIds?: ReadonlySet<string>) {
  return task.ownerSeatId === seatId || visibleSeatIds?.has(task.ownerSeatId) === true ||
    task.needsHandoff && task.assignedBySeatId === seatId
}

/** Ready means all dependencies are completed, including for an in-progress task. */
export function allowedTaskActions(task: FederationTask, authority: TaskAuthority, ready: boolean, hasDependents: boolean): TaskAction[] {
  const { callerSeatId, callerSubtreeSeatIds: subtree } = authority
  const owner = task.ownerSeatId === callerSeatId
  const managed = mayManageTask(task, authority)
  const hasReports = [...subtree].some(id => id !== callerSeatId)
  const actions: TaskAction[] = []
  if (task.needsHandoff && task.status !== 'completed') {
    const assigner = task.assignedBySeatId === callerSeatId
    if (owner || assigner) actions.push('release')
    if (assigner && hasReports) actions.push('reassign')
    return actions
  }
  if (!managed) return actions
  if (task.status === 'completed') actions.push('reopen')
  else {
    if (owner && ready) {
      if (task.status === 'pending') actions.push('claim')
      actions.push('complete')
    }
    if (owner && task.status === 'in_progress') actions.push('release')
    if (hasReports) actions.push('reassign')
    actions.push('edit')
    if (task.status === 'pending') actions.push('set_dependencies')
  }
  if (!hasDependents) actions.push('delete')
  return actions
}

export function taskDependencyOrder(tasks: readonly FederationTask[]) {
  const dependents = new Map(tasks.map(t => [t.taskId, [] as string[]]))
  if (dependents.size !== tasks.length) throw new Error('Duplicate task')
  const counts = new Map<string, number>()
  const pending = tasks.filter(t => !t.blockedBy.length).map(t => t.taskId)
  for (const task of tasks) {
    counts.set(task.taskId, task.blockedBy.length)
    for (const id of task.blockedBy) {
      const list = dependents.get(id)
      if (!list) throw new Error('Unknown task dependency')
      list.push(task.taskId)
    }
  }
  for (const id of pending) {
    for (const next of dependents.get(id)!) {
      const remaining = counts.get(next)! - 1
      counts.set(next, remaining)
      if (!remaining) pending.push(next)
    }
  }
  if (pending.length !== tasks.length) throw new Error('Cyclic task dependency')
  return pending
}

export function projectTasksForSeat(board: FederationTaskBoard, viewerSeatId: string, visibleSeatIds: ReadonlySet<string>,
  viewerSubtreeSeatIds: ReadonlySet<string> = new Set<string>()) {
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]))
  const taskVisible = (task: FederationTask) => taskVisibleToSeat(task, viewerSeatId, visibleSeatIds)
  const visibleTasks = board.tasks.filter(taskVisible)
  const hasDependents = new Set(board.tasks.flatMap(task => task.blockedBy))
  const authority = { callerSeatId: viewerSeatId, callerSubtreeSeatIds: viewerSubtreeSeatIds }
  const external = new Set<string>()
  for (const taskId of taskDependencyOrder(board.tasks)) {
    const task = tasks.get(taskId)!
    if (task.blockedBy.some(id => {
      const blocker = tasks.get(id)!
      return blocker.status !== 'completed' && (!taskVisible(blocker) || external.has(id))
    })) external.add(taskId)
  }
  return visibleTasks.map(task => {
    const blockers = task.blockedBy.map(id => tasks.get(id)!)
    const ready = blockers.every(b => b.status === 'completed')
    return {
      taskId: task.taskId, title: task.title, status: task.status,
      ...(task.description !== undefined && { description: task.description }),
      ownerSeatId: task.ownerSeatId,
      needsHandoff: task.needsHandoff,
      ready: task.status === 'pending' && !task.needsHandoff && ready,
      externalBlocked: external.has(task.taskId),
      blockedBy: blockers.filter(taskVisible).map(b => b.taskId),
      writeScopes: [...(task.writeScopes ?? [])],
      ...projectWriteConflicts(task, board.tasks, taskVisible),
      allowedActions: allowedTaskActions(task, authority, ready, hasDependents.has(task.taskId)),
    }
  })
}
