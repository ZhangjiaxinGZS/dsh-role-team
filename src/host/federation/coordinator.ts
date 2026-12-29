import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lockFederationPath } from './lock.js'
import { z } from 'zod'
import { BRIEF_RAW_LIMIT, GROUP_BRIEF_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'
import { scopedBrief, type ScopedBrief } from '../../shared/federation-briefs.js'
import { federationTask, type FederationTask } from '../../shared/federation-tasks.js'
import {
  FederationError, topologyDraftSchema, topologyRequestSchema, type ReorgActivity,
  type TopologyDraft, type TopologyRequest,
} from '../../shared/federation.js'
import { directory, stageText } from '../role-store/files.js'
import { digest } from '../role-store/markdown.js'
import { ScopedBriefError, ScopedBriefStore, userEditedBrief } from './briefs.js'
import { ScheduleBindingStore, type ScheduleAdapter, type ScheduleBinding } from './schedules.js'
import { FederationStore } from './store.js'
import { TeamTaskStore, withFederationFile, withTaskBoard } from './tasks.js'
import { applyTopology, buildLeaderTransferDraft, buildUndoTopologyDraft, validateTopology } from './topology.js'

type Node = TopologyDraft['seats'][number]
/** Silent and idempotent by session ID, including retries after a lost acknowledgement. */
export interface FederationCoordinatorHost {
  createSession(seat: Node): Promise<void>
  attachWorkspace(runId: string, sessionId: string): Promise<void>
  detachWorkspace(runId: string, sessionId: string): Promise<void>
  syncTitle(runId: string, sessionId: string): Promise<void>
  archiveSession(sessionId: string, options: { stopActivity: false }): Promise<void>
  pauseSchedule?(runId: string, scheduleId: string): Promise<void>
  openDelegationsProvider?(runId: string): Promise<readonly { fromSeatId: string; toSeatId: string }[]>
  scheduleAdapter: ScheduleAdapter
  seatActivityProvider(runId: string): ReorgActivity
}

export type BriefChange = {
  briefId: string; expectedHash: string; expectedBindingRevision: number
  targetSeatId: string | null // null is explicit archive
  conflictMode?: 'replace' | 'merge'; expectedTargetHash?: string; expectedTargetBindingRevision?: number
}
export type ScheduleChange = { reportToParent?: boolean; scheduleId: string; fromSeatId: string; toSeatId: string; expectedBindingRevision: number }
type Draft = TopologyDraft | { leaderSeatId: string }
export type FederationReorg = {
  operationId: string; expectedTopologyRevision: number; draft: Draft
  briefs?: BriefChange[]; schedules?: ScheduleChange[]
  transferLeaderSchedules?: boolean
  removedSeatSchedulePolicy?: 'pause' | 'transfer_to_parent'
}
type Attachment = { operationId: string } & ({ kind: 'brief'; change: BriefChange } | { kind: 'schedule'; change: ScheduleChange })

const id = z.string().min(1)
const nodeSchema = topologyDraftSchema.shape.seats.element
const briefPatch = z.object({ before: scopedBrief, after: scopedBrief })
const taskPatch = z.object({ before: federationTask, after: federationTask })
const scheduleChange = z.object({ reportToParent: z.boolean().optional(), scheduleId: id, fromSeatId: id, toSeatId: id, expectedBindingRevision: z.int().positive() })
const stepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('topology'), request: topologyRequestSchema }),
  z.object({ kind: z.literal('create'), node: nodeSchema }),
  z.object({ kind: z.literal('briefs'), changes: z.array(briefPatch) }),
  z.object({ kind: z.literal('schedule'), change: scheduleChange, previousReportToParent: z.boolean().optional() }),
  z.object({ kind: z.literal('pauseSchedule'), scheduleId: id }),
  z.object({ kind: z.literal('tasks'), changes: z.array(taskPatch) }),
  z.object({ kind: z.literal('workspace'), from: id.nullable(), to: id }),
  z.object({ kind: z.literal('resetSchedules'), old: nodeSchema, next: nodeSchema }),
  z.object({ kind: z.literal('generation'), old: nodeSchema, next: nodeSchema }),
  z.object({ kind: z.literal('archive'), sessionId: id }),
])
type Step = z.infer<typeof stepSchema>
const operationSchema = z.object({
  operationId: id, signature: id, kind: z.enum(['create', 'reorg', 'attachment', 'reset', 'undo']),
  steps: z.array(stepSchema), position: z.int().nonnegative(),
  lockedSeatIds: z.union([z.literal('all'), z.array(id)]).optional(),
})
type Operation = z.infer<typeof operationSchema>
type Journal = { operations: Operation[] }
type BriefPatch = z.infer<typeof briefPatch>
type TaskPatch = z.infer<typeof taskPatch>
const journalSchema = z.object({ operations: z.array(operationSchema) })
const conflict = (): never => { throw new FederationError('UNDO_CONFLICT') }
const invalid = (msg: string): never => { throw new FederationError('INVALID_TOPOLOGY', msg) }
const childCount = (nodes: readonly Node[], seatId: string) => nodes.filter(n => n.parentSeatId === seatId).length
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b)
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
}
function opKey(runId: string, operationId: string, stage: number | string) {
  return digest(JSON.stringify([runId, operationId, stage]))
}
function briefSummary(b: ScopedBrief) {
  const { briefId, ownerSeatId, hash, bindingRevision } = b
  return { briefId, ownerSeatId, hash, bindingRevision, preview: Array.from(b.text).slice(0, 80).join('') }
}
function validateBriefOwners(rows: ScopedBrief[], nodes: Node[]) {
  const owners = new Set<string>()
  for (const b of rows.filter(row => !row.archived)) {
    if (!childCount(nodes, b.ownerSeatId)) throw new ScopedBriefError('BRIEF_TARGET_MUST_HAVE_REPORTS', briefSummary(b))
    if (owners.has(b.ownerSeatId)) throw new ScopedBriefError('BRIEF_TARGET_OCCUPIED', briefSummary(b))
    owners.add(b.ownerSeatId)
  }
}
function planBriefChanges(rows: ScopedBrief[], changes: BriefChange[], nodes: Node[], leaderSeatId?: string): BriefPatch[] {
  const projected = new Map(rows.map(b => [b.briefId, b]))
  let revision = rows.reduce((max, b) => Math.max(max, b.bindingRevision), 0)
  for (const change of changes) {
    const b = projected.get(change.briefId)
    if (!b || b.archived || b.hash !== change.expectedHash || b.bindingRevision !== change.expectedBindingRevision)
      throw new ScopedBriefError('BRIEF_CONFLICT', b ? briefSummary(b) : null)
    const target = change.targetSeatId
    if (target !== null && !childCount(nodes, target)) throw new ScopedBriefError('BRIEF_TARGET_MUST_HAVE_REPORTS')
    if (target === b.ownerSeatId) continue
    const occupied = [...projected.values()].find(row => !row.archived && row.ownerSeatId === target)
    const stamp = { updatedAt: new Date().toISOString(), bindingRevision: ++revision }
    let text = b.text
    if (occupied) {
      if (change.conflictMode !== 'merge' && change.conflictMode !== 'replace')
        throw new ScopedBriefError('BRIEF_TARGET_OCCUPIED', briefSummary(b), briefSummary(occupied))
      if (change.expectedTargetHash !== occupied.hash || change.expectedTargetBindingRevision !== occupied.bindingRevision)
        throw new ScopedBriefError('BRIEF_CONFLICT', briefSummary(b), briefSummary(occupied))
      if (change.conflictMode === 'merge') {
        text = [occupied.text, text].filter(Boolean).join('\n\n')
        if (text.length > BRIEF_RAW_LIMIT || countBriefUnits(text) > GROUP_BRIEF_UNIT_LIMIT) throw new Error('Merged brief exceeds limit')
      }
      projected.set(occupied.briefId, { ...userEditedBrief(occupied), ...stamp, archived: true })
    } else if (change.conflictMode || change.expectedTargetBindingRevision !== undefined || change.expectedTargetHash !== undefined) {
      throw new ScopedBriefError('BRIEF_CONFLICT', briefSummary(b))
    }
    projected.set(b.briefId, { ...userEditedBrief(b), ...stamp, text, hash: digest(text), archived: target === null, ownerSeatId: target ?? b.ownerSeatId })
  }
  // One-manager-one-board: when a middle manager is promoted to team lead, preserve
  // their previous group brief as archived rather than keeping two boards for L1+L2.
  if (leaderSeatId) {
    for (const b of projected.values()) {
      if (!b.archived && b.ownerSeatId === leaderSeatId) {
        projected.set(b.briefId, { ...b, archived: true, bindingRevision: ++revision, updatedAt: new Date().toISOString() })
      }
    }
  }
  validateBriefOwners([...projected.values()], nodes)
  return rows.flatMap(before => {
    const after = projected.get(before.briefId)!
    return before === after ? [] : [{ before, after }]
  })
}
function visible(nodes: Node[], seatId: string) {
  const seat = nodes.find(n => n.seatId === seatId)
  if (!seat) return new Set<string>()
  return new Set(nodes.filter(n => n.seatId === seat.parentSeatId || n.parentSeatId === seatId ||
    (seat.parentSeatId !== null && n.parentSeatId === seat.parentSeatId)).map(n => n.seatId))
}
function planTaskChanges(tasks: FederationTask[], before: Node[], draft: TopologyDraft): TaskPatch[] {
  const after = new Set(draft.seats.map(node => node.seatId))
  const prior = new Map(before.map(node => [node.seatId, node]))
  const successor = (seatId: string) => {
    let parent = prior.get(seatId)?.parentSeatId
    while (parent && !after.has(parent)) parent = prior.get(parent)?.parentSeatId
    return parent ?? draft.leaderSeatId
  }
  return tasks.flatMap<TaskPatch>(t => {
    if (t.status === 'completed') return []
    if (!after.has(t.ownerSeatId)) {
      const ownerSeatId = after.has(t.assignedBySeatId) ? t.assignedBySeatId : successor(t.ownerSeatId)
      return [{ before: t, after: { ...t, ownerSeatId, assignedBySeatId: ownerSeatId, status: 'pending', needsHandoff: false } }]
    }
    // A surviving owner can continue its work if the assigner is removed.
    if (prior.has(t.assignedBySeatId) && !after.has(t.assignedBySeatId))
      return [{ before: t, after: { ...t, assignedBySeatId: t.ownerSeatId, needsHandoff: false } }]
    if (t.ownerSeatId === t.assignedBySeatId || t.needsHandoff ||
        !visible(before, t.ownerSeatId).has(t.assignedBySeatId) || visible(draft.seats, t.ownerSeatId).has(t.assignedBySeatId)) return []
    return [{ before: t, after: { ...t, needsHandoff: true } }]
  })
}

export class FederationCoordinator {
  readonly briefs: ScopedBriefStore
  readonly tasks: TeamTaskStore
  readonly schedules: ScheduleBindingStore
  private readonly resets = new Map<string, string>()

  constructor(private readonly root: string, readonly topology: FederationStore, private readonly host: FederationCoordinatorHost) {
    this.briefs = new ScopedBriefStore(root)
    this.tasks = new TeamTaskStore(root)
    this.schedules = new ScheduleBindingStore(root, host.scheduleAdapter, (run, id) => {
      const seat = topology.read(run).seats.find(s => s.seatId === id)
      return seat && { ...seat, resetSessionId: this.resets.get(seat.currentSessionId) }
    })
  }

  private busy(runId: string) {
    const activity = this.host.seatActivityProvider(runId)
    return [...new Set([...activity.runningSeatIds, ...activity.pendingApprovalSeatIds])].sort()
  }
  private assertIdle(runId: string, scope: 'all' | ReadonlySet<string> = 'all') {
    const blocking = this.busy(runId)
    const matched = scope === 'all' ? blocking : blocking.filter(seatId => scope.has(seatId))
    if (matched.length) throw new FederationError('TEAM_BUSY_REORG_BLOCKED', 'Team is busy', matched)
  }
  private lockScopeOf(op: Operation): 'all' | ReadonlySet<string> {
    if (op.lockedSeatIds === undefined) return 'all'
    return op.lockedSeatIds === 'all' ? 'all' : new Set(op.lockedSeatIds)
  }
  private nodes(runId: string) {
    return this.topology.read(runId).seats.filter(s => s.status === 'active').map(s => nodeSchema.parse({
      seatId: s.seatId, parentSeatId: s.parentSeatId, displayName: s.displayName, roleId: s.roleId,
      runId, currentGeneration: s.currentGeneration, currentSessionId: s.currentSessionId,
    }))
  }
  private draft(runId: string, input: Draft) {
    const { run, seats } = this.topology.read(runId)
    const draft = 'seats' in input ? topologyDraftSchema.parse(input) : buildLeaderTransferDraft(seats, input.leaderSeatId)
    for (const node of draft.seats) {
      const old = seats.find(s => s.seatId === node.seatId)
      if (old && (old.status !== 'active' || old.currentSessionId !== node.currentSessionId ||
        old.currentGeneration !== node.currentGeneration)) invalid('Draft cannot replace a seat identity or generation')
    }
    validateTopology(runId, draft, run?.maxDepth)
    return draft
  }
  async previewReorg(runId: string, input: Draft, manualSchedules: readonly ScheduleChange[] = []) {
    const { run } = this.topology.read(runId)
    if (!run) return invalid('Unknown run')
    const draft = this.draft(runId, input), prior = this.nodes(runId)
    const [briefs, scheduleRows, board] = await Promise.all([this.briefs.list(runId), this.schedules.list(runId), this.tasks.read(runId)])
    const added = draft.seats.filter(n => !prior.some(p => p.seatId === n.seatId))
    const removed = prior.filter(p => !draft.seats.some(n => n.seatId === p.seatId))
    const moved = draft.seats.flatMap(n => {
      const old = prior.find(p => p.seatId === n.seatId)
      return old && old.parentSeatId !== n.parentSeatId ? [{ seatId: n.seatId, from: old.parentSeatId, to: n.parentSeatId }] : []
    })
    const renamed = draft.seats.flatMap(n => {
      const old = prior.find(p => p.seatId === n.seatId)
      return old && old.displayName !== n.displayName ? [{ seatId: n.seatId, from: old.displayName, to: n.displayName }] : []
    })
    const roleChanged = draft.seats.flatMap(n => {
      const old = prior.find(p => p.seatId === n.seatId)
      return old && old.roleId !== n.roleId ? [{ seatId: n.seatId, from: old.roleId, to: n.roleId }] : []
    })
    const leaderChanged = run.leaderSeatId !== draft.leaderSeatId
    return { revision: run.topologyRevision, busySeatIds: this.busy(runId), draft, leaderChanged, moved, renamed, roleChanged, added, removed,
      orphanedBriefs: briefs.filter(b => !b.archived && !childCount(draft.seats, b.ownerSeatId)),
      schedules: scheduleRows.filter(s => s.status !== 'ended' && (leaderChanged && s.ownerSeatId === run.leaderSeatId && s.scope !== 'seat' ||
        manualSchedules.some(move => move.scheduleId === s.scheduleId))),
      removalResources: removed.map(n => ({
        seatId: n.seatId, children: prior.filter(c => c.parentSeatId === n.seatId).map(c => c.seatId),
        briefs: briefs.filter(b => !b.archived && b.ownerSeatId === n.seatId),
        schedules: scheduleRows.filter(s => s.status !== 'ended' && s.ownerSeatId === n.seatId),
        tasks: board.tasks.filter(t => t.status !== 'completed' && t.ownerSeatId === n.seatId),
      })),
    }
  }

  private async journal<T>(runId: string, work: (j: Journal, save: () => Promise<void>, tx: FederationStore) => Promise<T>) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw new Error('Invalid run ID')
    return withFederationFile(this.root, 'coordinator-' + runId + '.json', () => ({ operations: [] }),
      value => journalSchema.parse(value), (journal, save) => this.topology.transact(async commit => {
        // M0 applyTopology and generation writes use the same commit callback. Reentering
        // the domain queue here would deadlock; tools acquire domain before brief locks too.
        const tx = Object.create(this.topology) as FederationStore
        tx.transact = async action => action(commit)
        // Fence regular scoped-brief writers from validation through topology publication.
        const briefs = join(this.root, 'briefs')
        await directory(briefs, true)
        const dir = join(briefs, runId)
        await directory(dir, true)
        const release = await lockFederationPath(dir)
        try { return await work(journal, save, tx) } finally { await release() }
      }))
  }

  private async applyBriefPatch(runId: string, changes: BriefPatch[]) {
    const rows = await this.briefs.list(runId)
    for (const { before, after } of changes) {
      const index = rows.findIndex(b => b.briefId === before.briefId)
      if (same(rows[index], after)) continue
      if (!same(rows[index], before)) return conflict()
      rows[index] = after
    }
    validateBriefOwners(rows, this.nodes(runId))
    const staged = await stageText(join(this.root, 'briefs', runId, 'index.json'), JSON.stringify(rows))
    try { await staged.commit(false) } finally { await staged.discard() }
  }

  private async taskChanges(runId: string, changes: TaskPatch[]) {
    await withTaskBoard(this.root, runId, async (board, save) => {
      let dirty = false
      for (const { before, after } of changes) {
        const index = board.tasks.findIndex(task => task.taskId === before.taskId)
        const t = board.tasks[index]
        if (same(t, after)) continue
        if (!t || !same(t, before)) return conflict()
        board.tasks[index] = after
        dirty = true
      }
      if (dirty) { board.revision++; await save() }
    })
  }

  private async generation(runId: string, old: Node, next: Node, key: string, tx: FederationStore) {
    await tx.transact(async commit => {
      if (this.topology.receipt(key)) return
      const { run, seats } = this.topology.read(runId)
      const seat = seats.find(s => s.seatId === old.seatId && s.status === 'active')
      if (!run || !seat || seat.currentSessionId !== old.currentSessionId || seat.currentGeneration !== old.currentGeneration) return conflict()
      const committedAt = new Date().toISOString()
      const after = { ...seat, currentSessionId: next.currentSessionId, currentGeneration: next.currentGeneration, updatedAt: committedAt }
      const revision = run.topologyRevision + 1
      await commit({ nextRun: { ...run, topologyRevision: revision, updatedAt: committedAt },
        receipt: { runId, operationId: key, requestHash: digest(canonical(next)), beforeRevision: run.topologyRevision,
          revision, previousLeaderSeatId: run.leaderSeatId, leaderSeatId: run.leaderSeatId, committedAt,
          diff: { changes: [{ seatId: seat.seatId, before: seat, after }], moved: [], promoted: null, demoted: null,
            becameLeaves: [], becameManagers: [] } } })
    })
  }

  private async perform(runId: string, step: Step, key: string, tx: FederationStore, lockScope: 'all' | ReadonlySet<string>) {
    switch (step.kind) {
      case 'topology':
        await applyTopology(tx, step.request, () => this.host.seatActivityProvider(runId), lockScope)
        break
      case 'create': await this.host.createSession(step.node); break
      case 'briefs': await this.applyBriefPatch(runId, step.changes); break
      case 'tasks': await this.taskChanges(runId, step.changes); break
      case 'schedule':
        await this.schedules.rebindSchedule({ runId, ...step.change, operationId: key, teamBusy: false })
        break
      case 'pauseSchedule':
        await this.host.pauseSchedule?.(runId, step.scheduleId)
        break
      case 'workspace':
        await this.host.attachWorkspace(runId, step.to)
        await this.host.syncTitle(runId, step.to)
        if (step.from && step.from !== step.to) await this.host.detachWorkspace(runId, step.from)
        break
      case 'resetSchedules':
        this.resets.set(step.old.currentSessionId, step.next.currentSessionId)
        try {
          await this.schedules.migrateSchedulesBeforeReset(runId, step.old.seatId, step.old.currentSessionId, step.next.currentSessionId)
        } finally { this.resets.delete(step.old.currentSessionId) }
        break
      case 'generation': await this.generation(runId, step.old, step.next, key, tx); break
      case 'archive': await this.host.archiveSession(step.sessionId, { stopActivity: false }); break
    }
  }

  private async finish(runId: string, op: Operation, save: () => Promise<void>, tx: FederationStore) {
    const lockScope = this.lockScopeOf(op)
    while (op.position < op.steps.length) {
      this.assertIdle(runId, lockScope)
      await this.perform(runId, op.steps[op.position], opKey(runId, op.operationId, op.position), tx, lockScope)
      op.position++
      await save()
    }
  }

  /** Resume in journal order before admitting another command after a host restart. */
  async recover(runId?: string): Promise<void> {
    if (runId === undefined) {
      if (!await directory(this.root)) return
      const files = await readdir(this.root, { withFileTypes: true })
      for (const file of files) {
        const match = /^coordinator-([a-zA-Z0-9_-]{1,128})\.json$/.exec(file.name)
        if (file.isFile() && match) await this.recover(match[1])
      }
      return
    }
    return this.journal(runId, async (j, save, tx) => {
      for (const op of j.operations) await this.finish(runId, op, save, tx)
    })
  }

  private execute(runId: string, operationId: string, kind: Operation['kind'], input: unknown,
    plan: (journal: Journal) => Promise<{
      steps: Step[] | ((tasks: FederationTask[]) => Step[])
      lockedSeatIds: 'all' | ReadonlySet<string>
    }>, resumePending = false) {
    if (!operationId) throw new Error('Missing operation ID')
    const signature = digest(canonical({ kind, input }))
    return this.journal(runId, async (j, save, tx) => {
      const prior = j.operations.find(op => op.operationId === operationId) ??
        (resumePending ? j.operations.find(op => op.position < op.steps.length && op.signature === signature) : undefined)
      if (prior && prior.signature !== signature) throw new FederationError('OPERATION_ID_CONFLICT')
      for (const op of j.operations) await this.finish(runId, op, save, tx)
      if (prior) return prior
      const { steps: planned, lockedSeatIds } = await plan(j)
      this.assertIdle(runId, lockedSeatIds)
      const persistedLock = lockedSeatIds === 'all' ? 'all' as const : [...lockedSeatIds].sort()
      const publish = async (steps: Step[]) => {
        const operation = operationSchema.parse({ kind, operationId, signature, steps, position: 0, lockedSeatIds: persistedLock })
        j.operations.push(operation)
        await save()
        return operation
      }
      // Use the locked board for both planning and publication. Release it before
      // finish() takes the same lock to apply the journal's idempotent task patches.
      const op = typeof planned === 'function'
        ? await withTaskBoard(this.root, runId, board => publish(planned(board.tasks)))
        : await publish(planned)
      try { await this.finish(runId, op, save, tx) } catch (error) {
        // Topology admission can reject stale input before any durable change.
        const first = op.steps[0]
        if (!op.position && first?.kind === 'topology' && error instanceof FederationError &&
            !this.topology.receipt(first.request.operationId)) {
          j.operations.pop()
          await save()
        }
        throw error
      }
      return op
    })
  }

  private async checkSchedules(runId: string, nodes: Node[], changes: ScheduleChange[], rows: ScheduleBinding[], pausedIds: ReadonlySet<string> = new Set()) {
    if (new Set(changes.map(s => s.scheduleId)).size !== changes.length) throw new Error('Duplicate schedule change')
    for (const m of changes) {
      const b = rows.find(s => s.scheduleId === m.scheduleId)
      if (!b || b.ownerSeatId !== m.fromSeatId || b.bindingRevision !== m.expectedBindingRevision ||
          m.toSeatId === m.fromSeatId || !nodes.some(n => n.seatId === m.toSeatId)) throw new Error('Schedule binding conflict')
      if (b.scope === 'team' && !nodes.some(n => n.seatId === m.toSeatId && n.parentSeatId === null))
        throw new Error('TEAM_SCHEDULE_LEADER_ONLY')
      if ((await this.host.scheduleAdapter.view(b.scheduleId)).targetSessionId !== b.targetSessionId)
        throw new Error('Native schedule target conflict in ' + runId)
    }
    if (rows.some(s => s.status !== 'ended' && !nodes.some(n => n.seatId === s.ownerSeatId) &&
        !changes.some(m => m.scheduleId === s.scheduleId) && !pausedIds.has(s.scheduleId)))
      throw new Error('Move schedules before removing their owner')
    return changes.map(change => ({ kind: 'schedule' as const, change,
      previousReportToParent: rows.find(row => row.scheduleId === change.scheduleId)!.reportToParent }))
  }

  createFederatedTeam(input: { runId: string; operationId: string; draft: TopologyDraft; maxDepth?: number | null }) {
    const { runId, operationId, maxDepth } = input
    return this.execute(runId, operationId, 'create', input, async () => {
      if (this.topology.read(runId).run) return invalid('Team already exists')
      const draft = topologyDraftSchema.parse(input.draft)
      validateTopology(runId, draft, maxDepth)
      const leader = draft.seats.find(n => n.seatId === draft.leaderSeatId)!
      return {
        lockedSeatIds: new Set<string>(),
        steps: [{ kind: 'topology', request: { runId, operationId: opKey(runId, operationId, 'topology'), expectedTopologyRevision: 0,
          change: { kind: 'draft', draft, maxDepth } } }, ...draft.seats.map(node => ({ kind: 'create' as const, node })),
          { kind: 'workspace', from: null, to: leader.currentSessionId }],
      }
    })
  }

  commitReorg(runId: string, request: FederationReorg) {
    return this.execute(runId, request.operationId, 'reorg', request, async () => {
      const p = await this.previewReorg(runId, request.draft, request.schedules)
      if (p.revision !== request.expectedTopologyRevision) throw new FederationError('TOPOLOGY_REVISION_CONFLICT')
      const { run } = this.topology.read(runId)
      const prior = this.nodes(runId)
      const priorById = new Map(prior.map(n => [n.seatId, n]))
      const survivingIds = new Set(p.draft.seats.map(n => n.seatId))
      const nearestSurvivor = (seatId: string) => {
        let cursor = priorById.get(seatId)?.parentSeatId ?? null
        while (cursor && !survivingIds.has(cursor)) cursor = priorById.get(cursor)?.parentSeatId ?? null
        return cursor ?? p.draft.leaderSeatId
      }
      const allSchedules = await this.schedules.list(runId)
      const moves = [...request.schedules ?? []]
      if (p.leaderChanged) {
        for (const b of p.schedules.filter(b => b.ownerSeatId === run!.leaderSeatId && (b.scope === 'team' || !b.scope && request.transferLeaderSchedules))) {
          if (!moves.some(m => m.scheduleId === b.scheduleId)) moves.push({ scheduleId: b.scheduleId,
            fromSeatId: b.ownerSeatId, toSeatId: p.draft.leaderSeatId, expectedBindingRevision: b.bindingRevision })
        }
      }
      const pauseSteps: Step[] = []
      const pausedIds = new Set<string>()
      for (const b of allSchedules) {
        if (b.status === 'ended' || survivingIds.has(b.ownerSeatId) || moves.some(m => m.scheduleId === b.scheduleId)) continue
        const policy = request.removedSeatSchedulePolicy ?? (this.host.pauseSchedule ? 'pause' : 'transfer_to_parent')
        if (policy === 'pause' && this.host.pauseSchedule) {
          pausedIds.add(b.scheduleId)
          if (b.status === 'active') pauseSteps.push({ kind: 'pauseSchedule', scheduleId: b.scheduleId })
        } else {
          moves.push({
            scheduleId: b.scheduleId,
            fromSeatId: b.ownerSeatId,
            toSeatId: nearestSurvivor(b.ownerSeatId),
            expectedBindingRevision: b.bindingRevision,
          })
        }
      }
      const changes = planBriefChanges(await this.briefs.list(runId), request.briefs ?? [], p.draft.seats, p.draft.leaderSeatId)
      const scheduleSteps = await this.checkSchedules(runId, p.draft.seats, moves, allSchedules, pausedIds)
      let lockedSeatIds: 'all' | Set<string>
      if (p.leaderChanged) {
        lockedSeatIds = 'all'
      } else {
        lockedSeatIds = new Set<string>()
        const touched = new Set<string>()
        for (const m of p.moved) {
          lockedSeatIds.add(m.seatId)
          touched.add(m.seatId)
          if (m.from) lockedSeatIds.add(m.from)
          if (m.to) lockedSeatIds.add(m.to)
        }
        for (const r of p.roleChanged) {
          lockedSeatIds.add(r.seatId)
          touched.add(r.seatId)
        }
        for (const rem of p.removed) {
          lockedSeatIds.add(rem.seatId)
          touched.add(rem.seatId)
          const children = prior.filter(c => c.parentSeatId === rem.seatId)
          if (children.length) {
            if (rem.parentSeatId) lockedSeatIds.add(rem.parentSeatId)
            for (const c of children) lockedSeatIds.add(c.seatId)
          }
        }
        for (const patch of changes) {
          lockedSeatIds.add(patch.before.ownerSeatId)
          lockedSeatIds.add(patch.after.ownerSeatId)
        }
        for (const s of moves) {
          lockedSeatIds.add(s.fromSeatId)
          lockedSeatIds.add(s.toSeatId)
        }
        if (touched.size && this.host.openDelegationsProvider) {
          for (const edge of await this.host.openDelegationsProvider(runId)) {
            if (touched.has(edge.fromSeatId) || touched.has(edge.toSeatId)) {
              lockedSeatIds.add(edge.fromSeatId)
              lockedSeatIds.add(edge.toSeatId)
            }
          }
        }
      }
      const steps: Step[] = [...pauseSteps, { kind: 'topology', request: { runId, operationId: opKey(runId, request.operationId, 'topology'),
        expectedTopologyRevision: p.revision, change: { kind: 'draft', draft: p.draft } } }]
      for (const node of p.added) steps.push({ kind: 'create', node })
      if (changes.length) steps.push({ kind: 'briefs', changes })
      steps.push(...scheduleSteps)
      return {
        lockedSeatIds,
        steps: rows => {
          const taskChanges = planTaskChanges(rows, prior, p.draft)
          if (taskChanges.length) steps.push({ kind: 'tasks', changes: taskChanges })
          if (p.leaderChanged) steps.push({ kind: 'workspace', from: prior.find(n => n.seatId === run!.leaderSeatId)!.currentSessionId,
            to: p.draft.seats.find(n => n.seatId === p.draft.leaderSeatId)!.currentSessionId })
          return steps
        },
      }
    })
  }

  moveAttachment(runId: string, request: Attachment) {
    return this.execute(runId, request.operationId, 'attachment', request, async () => {
      const nodes = this.nodes(runId)
      if (request.kind === 'brief') {
        const changes = planBriefChanges(await this.briefs.list(runId), [request.change], nodes)
        const locked = new Set<string>()
        for (const patch of changes) {
          locked.add(patch.before.ownerSeatId)
          locked.add(patch.after.ownerSeatId)
        }
        return { lockedSeatIds: locked, steps: changes.length ? [{ kind: 'briefs', changes }] : [] }
      }
      const locked = new Set<string>([request.change.fromSeatId, request.change.toSeatId])
      return { lockedSeatIds: locked, steps: await this.checkSchedules(runId, nodes, [request.change], await this.schedules.list(runId)) }
    })
  }

  resetFederatedSeat(runId: string, seatId: string, operationId?: string) {
    const generation = this.nodes(runId).find(n => n.seatId === seatId)?.currentGeneration
    const resetKey = operationId ?? opKey(runId, seatId, 'reset-generation-' + generation)
    return this.execute(runId, resetKey, 'reset', { seatId }, async () => {
      const old = this.nodes(runId).find(n => n.seatId === seatId) ?? invalid('Unknown active seat')
      const next = { ...old, currentGeneration: old.currentGeneration + 1, currentSessionId: 'rt-root-' + randomUUID() }
      const steps: Step[] = [{ kind: 'create', node: next }, { kind: 'resetSchedules', old, next }, { kind: 'generation', old, next }]
      if (!old.parentSeatId) steps.push({ kind: 'workspace', from: old.currentSessionId, to: next.currentSessionId })
      steps.push({ kind: 'archive', sessionId: old.currentSessionId })
      return { lockedSeatIds: new Set([seatId]), steps }
    }, operationId === undefined)
  }

  undoOperation(runId: string, operationId: string) {
    const undoId = 'undo:' + operationId
    return this.execute(runId, undoId, 'undo', { operationId }, async journal => {
      const original = journal.operations.find(o => o.operationId === operationId)
      if (!original || (original.kind !== 'attachment' && original.kind !== 'reorg')) return conflict()
      const { run, seats } = this.topology.read(runId)
      if (!run) return conflict()
      const oldTopology = original.steps.find(s => s.kind === 'topology')
      const steps: Step[] = []
      let nodes = this.nodes(runId)
      if (oldTopology) {
        const receipt = this.topology.receipt(oldTopology.request.operationId)
        if (!receipt) return conflict()
        nodes = buildUndoTopologyDraft(receipt, seats).seats
        validateTopology(runId, { seats: nodes, leaderSeatId: nodes.find(n => !n.parentSeatId)!.seatId }, run.maxDepth)
        steps.push({ kind: 'topology', request: { runId, expectedTopologyRevision: run.topologyRevision,
          operationId: opKey(runId, undoId, 'topology'), change: { kind: 'undo', operationId: oldTopology.request.operationId } } })
      }
      const briefs = await this.briefs.list(runId)
      let revision = briefs.reduce((max, b) => Math.max(max, b.bindingRevision), 0)
      const reverseBriefs: BriefPatch[] = []
      for (const step of original.steps) {
        if (step.kind !== 'briefs') continue
        for (const { before, after } of step.changes) {
          const index = briefs.findIndex(b => b.briefId === after.briefId)
          if (!same(briefs[index], after)) return conflict()
          const restored: ScopedBrief = { ...userEditedBrief(before), bindingRevision: ++revision, updatedAt: new Date().toISOString() }
          reverseBriefs.push({ before: after, after: restored })
          briefs[index] = restored
        }
      }
      try { validateBriefOwners(briefs, nodes) } catch { return conflict() }
      if (reverseBriefs.length) steps.push({ kind: 'briefs', changes: reverseBriefs })
      const schedules = await this.schedules.list(runId)
      const reverseMoves: ScheduleChange[] = original.steps.flatMap(step => step.kind === 'schedule' ? [{
        scheduleId: step.change.scheduleId, fromSeatId: step.change.toSeatId, toSeatId: step.change.fromSeatId,
        expectedBindingRevision: step.change.expectedBindingRevision + 1, reportToParent: step.previousReportToParent,
      }] : [])
      const restoredLeader = nodes.find(n => n.parentSeatId === null)!.seatId
      for (const b of schedules) {
        if (b.scope === 'team' && b.status !== 'ended' && b.ownerSeatId !== restoredLeader &&
            !reverseMoves.some(m => m.scheduleId === b.scheduleId))
          reverseMoves.push({ scheduleId: b.scheduleId, fromSeatId: b.ownerSeatId, toSeatId: restoredLeader,
            expectedBindingRevision: b.bindingRevision })
      }
      try { steps.push(...await this.checkSchedules(runId, nodes, reverseMoves, schedules)) } catch { return conflict() }
      return {
        lockedSeatIds: this.lockScopeOf(original),
        steps: rows => {
          const reversals = new Map<string, TaskPatch>()
          const restored = new Set(nodes.map(node => node.seatId))
          for (const step of original.steps) {
            if (step.kind !== 'tasks') continue
            for (const { before, after } of step.changes) {
              if (!same(rows.find(t => t.taskId === after.taskId), after)) return conflict()
              const changedOwnership = before.ownerSeatId !== after.ownerSeatId || before.assignedBySeatId !== after.assignedBySeatId
              if (changedOwnership ? restored.has(before.ownerSeatId) : visible(nodes, before.ownerSeatId).has(before.assignedBySeatId))
                reversals.set(before.taskId, { before: after, after: before })
            }
          }
          const tasks = planTaskChanges(rows.filter(task => !reversals.has(task.taskId)), this.nodes(runId),
            { seats: nodes, leaderSeatId: restoredLeader })
          const taskChanges = [...tasks, ...reversals.values()]
          if (taskChanges.length) steps.push({ kind: 'tasks', changes: taskChanges })
          const workspace = original.steps.find(s => s.kind === 'workspace')
          if (workspace?.from) steps.push({ kind: 'workspace', from: workspace.to, to: workspace.from })
          return steps
        },
      }
    })
  }
}
