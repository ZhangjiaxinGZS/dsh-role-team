import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction'
import type {
  ScheduleCatalogEntry,
  ScheduleId,
  ScheduleDeliveryHistoryRequest,
} from '@deepseek-ai/dsh-schedule/client'
import { federationMethods, type ActiveDelegationItem } from '../../shared/federation-rpc.js'
import type { Input } from '../../shared/runtime.js'
import {
  resolveSeatModelSource,
  sameModelChoice,
  type IndexRecord,
  type LeaderPolicy,
  type ModelChoice,
  type ModelSource,
  type Snapshot,
} from '../../shared/index.js'
import { snapshotContentFingerprint } from '../../shared/role-delta.js'
import { isDirectNoticeSource, isHumanInputSource } from '../../shared/message-taxonomy.js'
import { inferScheduleScope, type ScheduleRow, type Timing } from '../../shared/schedules.js'
import { FederationError, type FederatedSeat, type TopologyDraft } from '../../shared/federation.js'
import { isolate, readToolRegistry, workspacePath } from '../isolation/index.js'
import { digest } from '../role-store/markdown.js'
import type { TeamRuntime } from '../team-runtime/index.js'
import { installMemoryLayering } from '../team-runtime/memory-layering.js'
import { installSeatTeamReview } from '../training/team-review.js'
import { FederationCoordinator } from './coordinator.js'
import { FederationMetadataStore, type FederationMetadata, type InterruptedSnapshot } from './meta.js'
import { FederationStore } from './store.js'
import { FederationSettlement, extractStagedSummary, scheduleReminderIds } from './settlement.js'
import { IdleQuiescenceWatchdog } from './quiescence.js'
import {
  BackgroundJobWatchdog,
  formatBackgroundJobLines,
  type ActiveBackgroundJobInfo,
} from './background-watchdog.js'
import { DEFAULT_QUESTION_COALESCE_MS, FederationTransport, firstLineSummary, isBufferedReport, nativeFederationHost, deliveryKey, rootBinding, sameRoot, type RootBinding } from './transport.js'
import { federatedToolEffect, installFederatedTools } from './tools.js'
import { installFederatedPrompt } from './prompt-sync.js'
import { projectNeighborhood, validateTopology } from './topology.js'
import { nativeScheduleAdapter } from './schedules.js'
import { ScopedBriefError } from './briefs.js'
import type { FederatedRuntimeView, FederatedTeamSnapshot, FederationChangeKind } from './types.js'

type Node = TopologyDraft['seats'][number]
type PermissionState = Pick<FederationMetadata['meta'], 'permissionPreset' | 'customPermission'>
type BackgroundJobView = {
  id: string
  kind?: string
  label?: string
  owner?: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  startedAt?: number
  progress?: string
  output?: { total?: number }
}
type BackgroundJobRegistry = {
  list(caller?: SessionId): readonly BackgroundJobView[]
  kill?(id: string, caller?: SessionId, reason?: string): unknown
  wait?(id: string, timeoutMs: number, caller?: SessionId, signal?: AbortSignal): Promise<BackgroundJobView> | BackgroundJobView
}
type WorkingDirectoryServiceLike = {
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}
type GoalRefLike = {
  readonly id: string
  readonly revision: number
}
type GoalViewLike = GoalRefLike & {
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
  readonly activation: 'armed' | 'disarmed'
  readonly roundsStarted: number
  readonly maxGoalRounds: number
}
type GoalServiceLike = {
  get(agent: Agent): GoalViewLike | undefined
  disarm(agent: Agent): GoalViewLike | undefined
  pause(agent: Agent, ref: GoalRefLike): GoalViewLike
  resume(agent: Agent, ref: GoalRefLike): GoalViewLike
}
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}
const DEFAULT_PERMISSION = 'danger-full-access'
const now = () => new Date().toISOString()
function stripTeamTitlePrefix(raw: string) {
  return raw.trim().replace(/^(?:团队|Team)\s*·\s*/u, '').trim()
}
const unavailable = (): never => {
  throw new FederationError('ADDRESS_UNAVAILABLE')
}
function isParked({ source }: UserMessage) {
  return isDirectNoticeSource(source) ||
    (source.kind === 'agent-message' && 'deliveryMode' in source && source.deliveryMode === 'inject')
}

// AgentLoop clears pending input on normal disposal. A claim is only complete once
// user/message is committed, and a hard crash may instead leave the original splice pending.
function unclaimed(runId: string, events: readonly SessionEvent[], live = Infinity) {
  const pending = new Map<UserMessage['id'], UserMessage>()
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced' && event.seq < live) {
      for (const message of event.data.inserted) {
        const { source } = message
        if (isDirectNoticeSource(source) || (isBufferedReport(message) && isParked(message) &&
          source.kind === 'agent-message' && 'deliveryKind' in source &&
          (source.deliveryKind === 'direct' || source.deliveryKind === 'settlement') &&
          'deliveryId' in source && typeof source.deliveryId === 'string' && 'federationKey' in source &&
          source.federationKey === deliveryKey(runId, source.deliveryKind, source.deliveryId)) ||
          (source.kind === 'agent-message' &&
          'deliveryKind' in source && source.deliveryKind === 'settlement' &&
          'deliveryId' in source && typeof source.deliveryId === 'string' &&
          'federationKey' in source && source.federationKey === deliveryKey(runId, 'settlement', source.deliveryId)))
          pending.set(message.id, message)
      }
    } else if (event.type === 'user/message') pending.delete(event.data.id)
  }
  return [...pending.values()]
}

function restoreInbox(agent: Agent, pending: UserMessage[], locale: 'zh' | 'en' = 'zh') {
  if (agent.status !== 'idle' || !pending.length) return
  const queued = new Set([...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(m => m.id))
  for (const message of pending) {
    if (!queued.has(message.id)) agent.send(message, isParked(message) ? 'next-step' : 'next-turn', false)
  }
  // RC.2 restores the queue but does not kick the driver. Steering a context
  // notice wakes it without adding a second turn or reinserting a live report.
  if (pending.some(m => !isParked(m))) agent.steer(createUserMessage({
    source: { kind: 'team-fan-in-ready', form: 'notice' },
    content: [{ type: 'text', text: locale === 'en' ? 'Resume the pending team report.' : '请继续处理待处理的团队汇报。' }],
  }))
}

function hasOpenCompaction(events: readonly SessionEvent[], session: Session): boolean {
  const closed = new Set<string>()
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.seq < session.firstLifecycleSeq || event.type === 'session/end-seed') break
    if (event.type === 'compaction/end') closed.add(event.data.compactionId)
    if (event.type === 'compaction/start' && !closed.has(event.data.compactionId)) return true
  }
  return false
}

function sessionFor(runId: string, seatId: string) {
  const h = digest(JSON.stringify([runId, seatId]))
  return (
    'rt-root-' +
    [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20, 32)].join('-')
  )
}
function scheduleRow(t: ScheduleCatalogEntry): ScheduleRow {
  let timing: Timing
  switch (t.kind) {
    case 'at':
      timing = { kind: t.kind, at: t.scheduledAt }
      break
    case 'after':
      timing = { kind: t.kind, after_seconds: t.afterSeconds }
      break
    case 'every':
      timing = { kind: t.kind, every_seconds: t.everySeconds }
      break
    case 'rrule':
      timing = { kind: t.kind, rrule: t.rrule }
      break
    case 'weekly':
      timing = { kind: t.kind, weekly: { time: t.time, time_zone: t.timeZone, weekdays: t.weekdays } }
      break
    case 'daily':
      timing = { kind: t.kind, daily: { time: t.time, time_zone: t.timeZone } }
      break
    case 'cron':
      timing = { kind: t.kind, cron: { expression: t.expression, time_zone: t.timeZone } }
      break
  }
  return {
    id: t.id,
    title: t.title,
    prompt: t.prompt,
    timing,
    status: t.status,
    scheduledAt: t.scheduledAt,
    updatedAt: t.updatedAt ?? null,
  }
}
function timingSummary(row: ScheduleCatalogEntry, locale: 'zh' | 'en') {
  const zh = locale === 'zh'
  const instant = () => new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC',
  }).format(new Date(row.scheduledAt))
  switch (row.kind) {
    case 'daily':
      return (zh ? '每天 ' : 'Daily at ') + row.time + ' (' + row.timeZone + ')'
    case 'weekly': {
      const weekdays = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
      const days = row.weekdays.map(day => weekdays.format(Date.UTC(2024, 0, day))).join(zh ? '、' : ', ')
      return (zh ? '每周 ' : 'Weekly on ') + days + ' ' + row.time + ' (' + row.timeZone + ')'
    }
    case 'every':
    case 'after': {
      const every = row.kind === 'every'
      const seconds = every ? row.everySeconds : row.afterSeconds
      const unit = seconds % 3600 === 0 ? 'hour' : seconds % 60 === 0 ? 'minute' : 'second'
      const value = seconds / (unit === 'hour' ? 3600 : unit === 'minute' ? 60 : 1)
      const duration = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(value)
      if (every) return (zh ? '每隔 ' : 'Every ') + duration
      return zh ? duration + '后' : 'After ' + duration
    }
    case 'at':
      return (zh ? '执行时间 ' : 'At ') + instant()
    case 'cron':
    case 'rrule': {
      const rule = row.kind === 'cron'
        ? (zh ? 'Cron 表达式 ' : 'Cron expression ') + row.expression + ' (' + row.timeZone + ')'
        : (zh ? '重复规则 ' : 'Recurrence rule ') + row.rrule
      return row.status === 'active' ? rule + (zh ? ' · 下次执行 ' : ' · Next run ') + instant() : rule
    }
  }
}
function nativeTiming(t: Timing) {
  const clock = (s: string) => (s.length === 5 ? s + ':00' : s)
  if (t.kind === 'daily') return { ...t, daily: { ...t.daily, time: clock(t.daily.time) } }
  if (t.kind === 'weekly') return { ...t, weekly: { ...t.weekly, time: clock(t.weekly.time) } }
  return t
}

export class FederationRuntime implements FederatedRuntimeView {
  readonly changes = new EventEmitter<{ changed: [FederationChangeKind, string] }>()
  readonly coordinator: FederationCoordinator
  readonly transport: FederationTransport
  readonly settlement: FederationSettlement
  readonly quiescenceWatchdog: IdleQuiescenceWatchdog
  readonly backgroundJobWatchdog: BackgroundJobWatchdog
  private readonly readOnlyDispatches = new WeakSet<SessionEvent>()
  private readonly metadata: FederationMetadataStore
  private readonly root: string
  private readonly mounts = new Map<string, Fiber>()
  private readonly modelWrites = new Map<string, Promise<void>>()
  private readonly roleSyncWrites = new Map<string, Promise<void>>()
  private readonly permissionWrites = new Set<Promise<void>>()
  private readonly leaderArchives = new Map<string, Promise<void>>()
  private readonly leaderUnarchives = new Map<string, Promise<unknown>>()
  private readonly unarchivingRuns = new Set<string>()
  private readonly syncingLeaderTitles = new Set<string>()
  private readonly initializingPermissions = new Set<string>()
  private readonly syncingPermissions = new WeakSet<Agent['session']>()
  private readonly permissionChanges = new WeakMap<Agent['session'], number>()
  private readonly activeSubagentsByRoot = new Map<SessionId, Set<SessionId>>()
  private readonly subagentRootByChild = new Map<SessionId, SessionId>()
  private readonly parkedGoals = new Map<SessionId, { runId: string; goalId: string; revision: number }>()
  private readonly goalResumeInFlight = new Map<SessionId, Promise<void>>()
  private readonly goalResumeQueued = new Set<SessionId>()
  private readonly manualScheduleRuns = new Set<string>()
  private readonly deferredSchedules = new Map<SessionId, { runId: string; messages: UserMessage[] }>()
  private permissionChangeOrder = 0
  private disposed = false
  private disposing?: Promise<void>
  private recovered = false
  private get ctx() {
    return this.team.native.ctx
  }
  constructor(
    private readonly team: TeamRuntime,
    readonly store: FederationStore,
  ) {
    this.root = join(dirname(team.roles.root), 'federation')
    this.metadata = new FederationMetadataStore(this.root)
    this.transport = new FederationTransport(store, this.root, nativeFederationHost(this.ctx), {
      questionCoalesceMs: DEFAULT_QUESTION_COALESCE_MS,
    })
    const schedule = nativeScheduleAdapter(this.ctx)
    this.coordinator = new FederationCoordinator(this.root, store, {
      createSession: (node) => this.createSession(node),
      attachWorkspace: async (runId, id) => {
        const run = this.meta(runId).meta
        if (run.status !== 'active') return
        const registry = this.ctx.workspaceRegistry
        const ws = (await registry.resolveByPath(run.workspaceCwd)) ?? (await registry.create(run.workspaceCwd))
        if (!ws.sessionIds.includes(SessionId(id))) await ws.attachSession(SessionId(id))
      },
      syncTitle: (runId, id) => this.syncLeaderTitle(runId, id),
      detachWorkspace: (_, id) => this.detach(id),
      archiveSession: async (id, options) => {
        if (!this.team.native.isArchived(id))
          await this.ctx.workspaceRegistry.archiveSession(SessionId(id), options)
        await this.mounts.get(id)?.dispose()
      },
      pauseSchedule: async (runId, scheduleId) => {
        if (!this.ctx.get('schedule')) return
        await this.editSchedule({ runId, id: scheduleId, action: 'pause' })
      },
      openDelegationsProvider: async (runId) =>
        (await this.settlement.openDelegationsOfRun(runId)).map(e => ({ fromSeatId: e.from.seatId, toSeatId: e.to.seatId })),
      scheduleAdapter: {
        ...schedule,
        hasActiveTarget: (id) =>
          this.ctx.get('schedule') ? schedule.hasActiveTarget(id) : Promise.resolve(false),
      },
      seatActivityProvider: (id) => this.activity(id),
    })
    const knownEffect = (name: string) => federatedToolEffect(name) ??
      (name === 'present' || name === 'todo_write' || name === 'todo_read' ? 'non-work' : undefined)
    this.settlement = new FederationSettlement(this.transport, {
      listSchedules: id => this.coordinator.schedules.list(id),
      isArchived: id => this.team.native.isArchived(id),
      isRunArchived: id => this.metadata.get(id)?.meta.status === 'archived',
      hasActiveNativeSubagents: id => this.hasActiveNativeSubagents(id),
      hasActiveBackgroundJobs: id => this.hasActiveBackgroundJobs(id),
      describeActiveBackgroundJobs: id => formatBackgroundJobLines(this.activeBackgroundJobViews(id), Date.now(), 'zh'),
      localeOf: id => this.metadata.get(id)?.meta.locale,
      listBriefs: id => this.coordinator.briefs.list(id),
      readCharter: id => this.coordinator.briefs.readCharter(id),
      onReconcileError: error => this.ctx.logger.warn(String(error)),
      onDelegationsClosed: async (runId, closed) => {
        const taskIds = [...new Set(closed.map(c => c.taskId).filter((id): id is string => !!id))]
        if (!taskIds.length) return
        const board = await this.coordinator.tasks.read(runId)
        let changed = false
        for (const taskId of taskIds) {
          const row = board.tasks.find(t => t.taskId === taskId)
          if (!row || row.status === 'completed') continue
          try {
            await this.coordinator.tasks.transition(runId, taskId, row.ownerSeatId, 'completed')
            changed = true
          } catch (error) {
            this.ctx.logger.warn(String(error))
          }
        }
        if (changed) this.emit('tasks', runId)
      },
      // PTC roots only expose run_code. Never substitute a same-named root tool.
      classifyDispatch: event => knownEffect(event.data.name) ?? (this.readOnlyDispatches.has(event) ? 'non-work' : 'work'),
      classifyTool: (name, args, sessionId) => {
        const effect = knownEffect(name)
        if (effect) return effect
        try {
          const agent = sessionId ? this.ctx.agents?.get(SessionId(sessionId)) : undefined
          const tools = this.ctx.tools
          const definition = readToolRegistry(() => tools.get(name, agent))
          if (definition?.isConcurrencySafe?.(args) === true) return 'non-work'
        } catch { /* Unknown or invalid tool effects count as work. */ }
        return 'work'
      },
    })
    this.quiescenceWatchdog = new IdleQuiescenceWatchdog({
      snapshot: (parent, signal, watch, options) => this.quiescenceSnapshot(parent, signal, watch, options),
      onActivity: listener => this.onQuiescenceActivity(listener),
      onDelegationsChanged: listener => this.settlement.onDelegationsChanged(listener),
      resolveParent: (runId, parentSessionId) => {
        const seat = this.store.read(runId).seats.find(s =>
          s.status === 'active' && s.currentSessionId === parentSessionId)
        return seat ? rootBinding(seat) : undefined
      },
      runIdOfSession: sessionId => this.findTeamBySession(sessionId)?.team.run.runId,
      isRunActive: runId => {
        const doc = this.metadata.get(runId)
        return !!doc && !doc.deleted && doc.meta.status === 'active'
      },
      isParentRunning: parentSessionId => this.ctx.get('agents')?.get(SessionId(parentSessionId))?.status === 'running',
      hasPendingParentInput: parentSessionId => {
        if (this.transport.hasCoalescedQuestions(parentSessionId)) return true
        const agent = this.ctx.get('agents')?.get(SessionId(parentSessionId))
        if (!agent) return false
        return agent.inbox.nextStep.some(m => !isParked(m)) || agent.inbox.nextTurn.length > 0
      },
      localeOf: runId => this.metadata.get(runId)?.meta.locale,
      wakeParent: (parent, isStillQuiescent, idleSeats, locale) =>
        this.transport.wakeIdleQuiescence(parent, isStillQuiescent, idleSeats, locale),
      onError: error => this.ctx.logger.warn(String(error)),
    })
    this.backgroundJobWatchdog = new BackgroundJobWatchdog({
      listWatchTargets: () => this.backgroundJobWatchTargets(),
      isRunActive: runId => {
        const doc = this.metadata.get(runId)
        return !!doc && !doc.deleted && doc.meta.status === 'active'
      },
      isSeatIdleWithoutChildren: async (runId, sessionId) => {
        const sid = SessionId(sessionId)
        const agent = this.ctx.get('agents')?.get(sid)
        if (!agent || agent.status !== 'idle') return false
        if (this.pendingApprovalSessions().has(sessionId)) return false
        if (this.transport.hasCoalescedQuestions(sessionId)) return false
        if (agent.inbox.nextStep.some(m => !isParked(m)) || agent.inbox.nextTurn.length > 0) return false
        if (this.hasLivePrivateSubagent(sessionId) || await this.hasActiveNativeSubagents(sessionId)) return false
        if (await this.settlement.hasOpenChildren(runId, sessionId)) return false
        return true
      },
      localeOf: runId => this.metadata.get(runId)?.meta.locale,
      wakeSeat: async ({ seat, parentName, jobs, nudgeCount, stagnantMs, locale }) =>
        this.transport.wakeStagnantBackgroundJob(seat, {
          parentName,
          jobIds: jobs.map(j => j.id),
          jobLines: formatBackgroundJobLines(jobs, Date.now(), locale),
          nudgeCount,
          stagnantMinutes: stagnantMs / 60_000,
          locale,
        }),
      escalateParent: async ({ seat, seatName, parent, jobs, stagnantMs, locale }) =>
        this.transport.escalateBlockedBackgroundJob(parent, {
          seatId: seat.seatId,
          seatName,
          jobIds: jobs.map(j => j.id),
          jobLines: formatBackgroundJobLines(jobs, Date.now(), locale),
          stagnantMinutes: stagnantMs / 60_000,
          locale,
        }),
      onError: error => this.ctx.logger.warn(String(error)),
    })
  }
  private meta(id: string) {
    const doc = this.metadata.get(id)
    if (!doc || doc.deleted) return unavailable()
    return doc
  }
  private active(id: string) {
    const doc = this.meta(id)
    if (doc.meta.status !== 'active') throw new Error('Team is archived')
    return doc
  }
  private ordered<T>(id: string, fn: () => Promise<T>) {
    return this.team.ordered('federation/' + id, fn)
  }
  private emit(kind: FederationChangeKind, id: string) {
    if (!this.disposed) this.changes.emit('changed', kind, id)
  }
  hasRun(id: string) {
    const doc = this.metadata.get(id)
    return !!doc && !doc.deleted && !!this.store.read(id).run
  }
  getTeam(id: string): FederatedTeamSnapshot | undefined {
    const { run, seats } = this.store.read(id),
      doc = this.metadata.get(id)
    if (!run || !doc || doc.deleted) return
    const { permissionPreset: _, permissionSyncRev: __, customPermission: ___, ...meta } = doc.meta
    return {
      run,
      seats,
      meta: structuredClone(meta),
      generations: doc.generations.map(({ baseRoleRev: ____, handoff: _, roleSnapshotHash: __, memoryIds: ___, ...g }) => ({ ...g })),
    }
  }
  listTeams() {
    return this.store.listRuns().flatMap((r) => this.getTeam(r.runId) ?? [])
  }
  findTeamBySession(id: string) {
    if (!id.startsWith('rt-root-')) return
    for (const team of this.listTeams()) {
      const g = team.generations.find((g) => g.sessionId === id)
      const seat = team.seats.find((s) => s.currentSessionId === id || s.seatId === g?.seatId)
      if (seat) return { team, seat }
    }
  }
  findSeat(id: string) {
    for (const team of this.listTeams()) {
      const seat = team.seats.find((s) => s.seatId === id)
      if (seat) return seat
    }
  }
  private pendingApprovalSessions() {
    return new Set(this.ctx.get('typertGateway')?.getPendingRemoteEvents()
      .filter(event => event.event === 'approval/request')
      .map(event => String(event.agentId)))
  }

  private backgroundJobsService(): BackgroundJobRegistry | undefined {
    try {
      const service = this.ctx.get('jobs' as never) as unknown
      if (service && typeof (service as BackgroundJobRegistry).list === 'function')
        return service as BackgroundJobRegistry
    } catch { /* Optional @deepseek-ai/dsh-jobs service not installed. */ }
    return undefined
  }

  private goalService(): GoalServiceLike | undefined {
    try {
      const service = this.ctx.get('goals' as never) as unknown
      if (
        service &&
        typeof (service as GoalServiceLike).get === 'function' &&
        typeof (service as GoalServiceLike).disarm === 'function' &&
        typeof (service as GoalServiceLike).resume === 'function'
      ) {
        return service as GoalServiceLike
      }
    } catch { /* Optional @deepseek-ai/dsh-goal service not installed. */ }
    return undefined
  }

  /**
   * Prevent DSH's same-session /goal driver from spinning empty continuation
   * rounds while a federated leader/supervisor is waiting for delegated peer
   * seats (which are independent root sessions invisible to subagents.waitForTreeWork).
   * Runs synchronously before goal-round-driver's agent/status listener via prepend.
   */
  private syncGoalOnSeatIdle(agent: Agent) {
    const goals = this.goalService()
    if (!goals) return
    const found = this.findTeamBySession(agent.id)
    if (!found || found.team.meta.status !== 'active' || found.seat.currentSessionId !== agent.id) {
      this.parkedGoals.delete(agent.id)
      return
    }
    let goal: GoalViewLike | undefined
    try {
      goal = goals.get(agent)
    } catch {
      this.parkedGoals.delete(agent.id)
      return
    }
    if (!goal || goal.phase !== 'active') {
      this.parkedGoals.delete(agent.id)
      return
    }
    const runId = found.team.run.runId
    const hasChildren = this.settlement.hasOpenChildrenSync(runId, agent.id) ||
      this.hasActiveBackgroundJobs(agent.id) ||
      this.hasLivePrivateSubagent(agent.id)
    if (hasChildren) {
      if (goal.activation === 'armed') {
        try {
          goals.disarm(agent)
          this.parkedGoals.set(agent.id, { runId, goalId: goal.id, revision: goal.revision })
        } catch (error) {
          this.ctx.logger.warn(String(error))
        }
      }
      return
    }
    if (this.parkedGoals.has(agent.id)) {
      this.scheduleParkedGoalResume(runId, agent.id)
    }
  }

  private scheduleParkedGoalResume(runId: string, sessionId: SessionId) {
    if (this.disposed || !this.parkedGoals.has(sessionId)) return
    if (this.goalResumeInFlight.has(sessionId)) {
      this.goalResumeQueued.add(sessionId)
      return
    }
    const task = this.maybeResumeParkedGoal(runId, sessionId)
      .catch(error => this.ctx.logger.warn(String(error)))
      .finally(() => {
        this.goalResumeInFlight.delete(sessionId)
        if (this.goalResumeQueued.delete(sessionId) && !this.disposed && this.parkedGoals.has(sessionId)) {
          this.scheduleParkedGoalResume(runId, sessionId)
        }
      })
    this.goalResumeInFlight.set(sessionId, task)
  }

  private async maybeResumeParkedGoal(runId: string, sessionId: SessionId) {
    await this.settlement.waitForRun(runId)
    await this.transport.waitForDeliveries(sessionId)
    if (this.disposed) return
    const parked = this.parkedGoals.get(sessionId)
    if (!parked || parked.runId !== runId) return
    const doc = this.metadata.get(runId)
    const activeSeat = this.store.read(runId).seats.find(
      s => s.status === 'active' && s.currentSessionId === sessionId,
    )
    if (!doc || doc.deleted || doc.meta.status !== 'active' || !activeSeat) {
      this.parkedGoals.delete(sessionId)
      return
    }
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (!agent || agent.status !== 'idle') return
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.some(m => !isParked(m))) return
    const stillHasChildren = await this.settlement.hasOpenChildren(runId, sessionId) ||
      this.hasActiveBackgroundJobs(sessionId) ||
      this.hasLivePrivateSubagent(sessionId) ||
      await this.hasActiveNativeSubagents(sessionId)
    if (stillHasChildren || this.disposed) return
    // Re-check live agent status & inbox after awaits so a newly arrived report runs first.
    if (this.ctx.get('agents')?.get(sessionId) !== agent || agent.status !== 'idle') return
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.some(m => !isParked(m))) return
    const latestParked = this.parkedGoals.get(sessionId)
    if (!latestParked || latestParked.goalId !== parked.goalId || latestParked.revision !== parked.revision) return
    const goals = this.goalService()
    if (!goals) return
    let current: GoalViewLike | undefined
    try {
      current = goals.get(agent)
    } catch {
      this.parkedGoals.delete(sessionId)
      return
    }
    if (
      !current ||
      current.id !== parked.goalId ||
      current.revision !== parked.revision ||
      current.phase !== 'active' ||
      current.activation !== 'disarmed'
    ) {
      this.parkedGoals.delete(sessionId)
      return
    }
    this.parkedGoals.delete(sessionId)
    if (current.roundsStarted >= current.maxGoalRounds) return
    try {
      goals.resume(agent, { id: current.id, revision: current.revision })
    } catch (error) {
      this.ctx.logger.warn(String(error))
    }
  }

  private clearParkedGoalsForRun(runId: string, action: 'disarm' | 'pause' | 'none' = 'none') {
    for (const [sid, parked] of this.parkedGoals) {
      if (parked.runId === runId) this.parkedGoals.delete(sid)
    }
    if (action === 'none') return
    const goals = this.goalService()
    const agents = this.ctx.get('agents')
    if (!goals || !agents) return
    for (const seat of this.store.read(runId).seats) {
      if (seat.status !== 'active') continue
      const agent = agents.get(SessionId(seat.currentSessionId))
      if (!agent) continue
      try {
        const goal = goals.get(agent)
        if (!goal || goal.phase !== 'active' || goal.activation !== 'armed') continue
        if (action === 'pause') goals.pause(agent, { id: goal.id, revision: goal.revision })
        else goals.disarm(agent)
      } catch (error) {
        this.ctx.logger.warn(String(error))
      }
    }
  }

  private activeBackgroundJobs(sessionId: string): BackgroundJobView[] {
    const jobs = this.backgroundJobsService()
    if (!jobs) return []
    try {
      const owner = SessionId(sessionId)
      return jobs.list(owner).filter(job =>
        job.owner === owner && (job.status === 'running' || job.status === 'stopping'))
    } catch {
      return []
    }
  }

  private activeBackgroundJobViews(sessionId: string): ActiveBackgroundJobInfo[] {
    return this.activeBackgroundJobs(sessionId).map(job => ({
      id: job.id,
      kind: job.kind ?? 'job',
      label: job.label ?? '',
      status: job.status === 'stopping' ? 'stopping' : 'running',
      startedAt: job.startedAt,
      progress: job.progress,
      outputTotal: job.output?.total ?? 0,
    }))
  }

  private hasActiveBackgroundJobs(sessionId: string): boolean {
    return this.activeBackgroundJobs(sessionId).length > 0
  }

  private async backgroundJobWatchTargets() {
    const targets: Array<{
      runId: string
      seat: RootBinding
      seatName: string
      parent: RootBinding
      parentName: string
      jobs: readonly ActiveBackgroundJobInfo[]
    }> = []
    for (const run of this.store.listRuns()) {
      const doc = this.metadata.get(run.runId)
      if (!doc || doc.deleted || doc.meta.status !== 'active') continue
      const seats = this.store.read(run.runId).seats.filter(s => s.status === 'active')
      const seatsWithJobs = seats
        .map(seat => ({ seat, jobs: this.activeBackgroundJobViews(seat.currentSessionId) }))
        .filter(item => item.jobs.length > 0 && item.seat.parentSeatId !== null)
      if (!seatsWithJobs.length) continue
      const open = await this.settlement.openDelegationsOfRun(run.runId)
      if (!open.length) continue
      const byId = new Map(seats.map(s => [s.seatId, s]))
      for (const { seat, jobs } of seatsWithJobs) {
        const parent = seat.parentSeatId ? byId.get(seat.parentSeatId) : undefined
        if (!parent) continue
        const childRoot = rootBinding(seat)
        const parentRoot = rootBinding(parent)
        const owesParent = open.some(edge => sameRoot(edge.from, parentRoot) && sameRoot(edge.to, childRoot))
        if (!owesParent) continue
        targets.push({
          runId: run.runId,
          seat: childRoot,
          seatName: seat.displayName,
          parent: parentRoot,
          parentName: parent.displayName,
          jobs,
        })
      }
    }
    return targets
  }

  private resolvePrivateSubagentRoot(childId: SessionId, parentSessionId?: SessionId): SessionId | undefined {
    const cached = this.subagentRootByChild.get(childId)
    if (cached) return cached
    try {
      const subagents = this.ctx.get('subagents')
      const child = this.ctx.get('agents')?.get(childId)
      if (subagents && child) {
        const root = subagents.rootOf(child)
        if (root) return root.id
      }
    } catch { /* Transient startup/teardown without a live root. */ }
    if (parentSessionId) return this.subagentRootByChild.get(parentSessionId) ?? parentSessionId
    return undefined
  }

  private setPrivateSubagentActive(childId: SessionId, active: boolean, parentSessionId?: SessionId) {
    const rootId = this.resolvePrivateSubagentRoot(childId, active ? parentSessionId : undefined)
    if (!rootId) return
    const wasActive = (this.activeSubagentsByRoot.get(rootId)?.size ?? 0) > 0
    if (active) {
      let set = this.activeSubagentsByRoot.get(rootId)
      if (!set) {
        set = new Set<SessionId>()
        this.activeSubagentsByRoot.set(rootId, set)
      }
      set.add(childId)
      this.subagentRootByChild.set(childId, rootId)
    } else {
      const set = this.activeSubagentsByRoot.get(rootId)
      if (set) {
        set.delete(childId)
        if (!set.size) this.activeSubagentsByRoot.delete(rootId)
      }
      this.subagentRootByChild.delete(childId)
    }
    const isNowActive = (this.activeSubagentsByRoot.get(rootId)?.size ?? 0) > 0
    if (wasActive !== isNowActive && !this.disposed) {
      const found = this.findTeamBySession(rootId)
      if (found?.team.meta.status === 'active' && found.seat.currentSessionId === rootId) {
        this.emit('tasks', found.team.run.runId)
        if (!isNowActive && this.parkedGoals.has(rootId)) {
          this.scheduleParkedGoalResume(found.team.run.runId, rootId)
        }
      }
    }
  }

  private hasLivePrivateSubagent(sessionId: string): boolean {
    const rootId = SessionId(sessionId)
    if ((this.activeSubagentsByRoot.get(rootId)?.size ?? 0) > 0) return true
    const agents = this.ctx.get('agents')
    const subagents = this.ctx.get('subagents')
    if (!agents || !subagents) return false
    try {
      for (const child of agents.list()) {
        if (child.session.header.origin !== 'subagent' || child.status !== 'running') continue
        try {
          if (subagents.rootOf(child)?.id === rootId) return true
        } catch { /* Transient startup/teardown without a live root. */ }
      }
    } catch { /* Optional subagents/agents service unavailable. */ }
    return false
  }

  private activity(id: string) {
    const seats = this.store.read(id).seats.filter((s) => s.status === 'active')
    const pending = this.pendingApprovalSessions()
    const runningSeatIds: string[] = []
    const backgroundJobSeatIds: string[] = []
    for (const s of seats) {
      const agentRunning = this.team.native.isSeatRunning(s.currentSessionId)
      const privateSubRunning = this.hasLivePrivateSubagent(s.currentSessionId)
      const hasBgJobs = this.hasActiveBackgroundJobs(s.currentSessionId)
      if (agentRunning || privateSubRunning || hasBgJobs) {
        runningSeatIds.push(s.seatId)
      }
      if (!agentRunning && !privateSubRunning && hasBgJobs) {
        backgroundJobSeatIds.push(s.seatId)
      }
    }
    return {
      runningSeatIds,
      backgroundJobSeatIds,
      pendingApprovalSeatIds: seats.filter((s) => pending.has(s.currentSessionId)).map((s) => s.seatId),
    }
  }

  private async hasActiveNativeSubagents(sessionId: string): Promise<boolean> {
    const subagents = this.ctx.get('subagents')
    if (!subagents) return false
    try {
      const descendants = await subagents.listDescendants(SessionId(sessionId))
      return descendants.some(child => child.kind !== 'child' || (child.mode !== 'external' &&
        ('status' in child ? child.status === 'running' : child.activity === 'running' &&
          this.ctx.get('agents')?.get(child.id)?.status !== 'idle')))
    } catch {
      return false
    }
  }

  private onQuiescenceActivity(listener: (sessionId: string, recheck: boolean) => void) {
    const stop = [
      this.ctx.on('agent/status', ({ agent, status }) => listener(agent.id, status === 'idle')),
      this.ctx.on('agent/disposed', ({ agent }) => listener(agent.id, true)),
      // A parked splice advances session.seq but may never be followed by an idle transition.
      this.ctx.on('agent/inbox/inserted', ({ agent, message }) => listener(agent.id, isParked(message))),
      this.ctx.on('session/event', (session, event) => {
        const type = String(event.type)
        if (event.type === 'turn/end' || event.type === 'compaction/end' || type === 'job/settled') listener(session.id, true)
        if (event.type === 'turn/start' || event.type === 'compaction/start' || type === 'job/registered') listener(session.id, false)
      }),
    ]
    return () => { for (const dispose of stop) dispose() }
  }

  private async quiescenceSnapshot(
    parent: RootBinding,
    signal: AbortSignal,
    watch: (sessionId: string) => void,
    options?: { skipParentDeliveryWait?: boolean },
  ) {
    const { runId } = parent
    await this.settlement.waitForRun(runId)
    const before = await this.settlement.openSubtreeOf(parent)
    if (!before.direct.length || signal.aborted) return
    for (const id of before.sessionIds) watch(id)
    const deliveryIds = options?.skipParentDeliveryWait
      ? [...before.sessionIds].filter(id => id !== parent.sessionId)
      : [...before.sessionIds]
    await Promise.all(deliveryIds.map(id => this.transport.waitForDeliveries(id)))
    await this.settlement.waitForRun(runId)

    const current = await this.settlement.openSubtreeOf(parent)
    if (signal.aborted || before.edgeIds.size !== current.edgeIds.size ||
      [...before.edgeIds].some(id => !current.edgeIds.has(id))) return

    const readSeats = () => {
      const pending = this.pendingApprovalSessions()
      const versions = new Map<string, number | null>()
      const idleSessions: Session[] = []
      for (const id of current.sessionIds) {
        const agent = this.ctx.get('agents')?.get(SessionId(id))
        if (id !== parent.sessionId) {
          if (pending.has(id) || agent?.status === 'running' ||
            this.hasActiveBackgroundJobs(id) ||
            this.transport.hasCoalescedQuestions(id) ||
            agent?.inbox.nextStep.some(message => !isParked(message)) || agent?.inbox.nextTurn.length) return
          if (agent) idleSessions.push(agent.session)
        }
        versions.set(id, agent?.session.seq ?? null)
      }
      return { versions, idleSessions }
    }
    const seats = readSeats()
    if (!seats) return
    const compacting = await Promise.all(seats.idleSessions.map(async session => {
      using cut = await this.ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none', signal })
      return cut.source === 'live' && hasOpenCompaction(cut.events, session)
    }))
    if (compacting.some(Boolean) || signal.aborted) return

    const subagents = this.ctx.get('subagents')
    if (subagents) {
      const lists = await Promise.all([...current.sessionIds].map(id => subagents.listDescendants(SessionId(id), signal)))
      const descendants = lists.flat()
      for (const child of descendants) watch(child.id)
      if (descendants.some(child => child.kind !== 'child' || (child.mode !== 'external' &&
        ('status' in child ? child.status === 'running' : child.activity === 'running' &&
          this.ctx.get('agents')?.get(child.id)?.status !== 'idle')))) return
    }
    const after = readSeats()
    if (after && !signal.aborted && [...seats.versions].every(([id, seq]) => after.versions.get(id) === seq))
      return { direct: current.direct, edgeIds: current.edgeIds, versions: after.versions }
  }

  private idle(id: string) {
    const a = this.activity(id),
      ids = [...new Set([...a.runningSeatIds, ...a.pendingApprovalSeatIds])]
    if (ids.length) throw new FederationError('TEAM_BUSY_REORG_BLOCKED', 'Team is busy', ids)
  }
  readTasks(id: string) {
    this.meta(id)
    return this.coordinator.tasks.managementView(id)
  }
  readCharter(id: string) {
    this.meta(id)
    return this.coordinator.briefs.readCharter(id)
  }
  listBriefs(id: string) {
    this.meta(id)
    return this.coordinator.briefs.list(id)
  }
  async projectActiveDelegations(id: string): Promise<ActiveDelegationItem[]> {
    const { seats } = this.store.read(id)
    const activeSeats = seats.filter(s => s.status === 'active')
    const activeBySession = new Map(activeSeats.map(s => [s.currentSessionId, s]))
    const pendingApprovals = this.pendingApprovalSessions()
    const [open, staged] = await Promise.all([
      this.settlement.openDelegationsOfRun(id),
      this.settlement.stagedReportsOfRun(id),
    ])
    const items: ActiveDelegationItem[] = []
    const seen = new Set<string>()
    // Fold raw delivery edges into logical active workstreams per (from, to, independent)
    // so follow-up answers/amendments on the same route never clutter the UI as duplicate cards.
    const groupedOpen = new Map<string, ActiveDelegationItem>()
    for (const edge of open) {
      const from = activeBySession.get(edge.from.sessionId)
      const to = activeBySession.get(edge.to.sessionId)
      if (!from || !to || from.seatId !== edge.from.seatId || to.seatId !== edge.to.seatId) continue
      seen.add(edge.id)
      const key = `${edge.from.seatId}:${edge.to.seatId}:${edge.independent ? 'ind' : 'bar'}`
      const startedAt = edge.dispatchedAt ? new Date(edge.dispatchedAt).toISOString() : null
      const existing = groupedOpen.get(key)
      if (!existing) {
        groupedOpen.set(key, {
          delegationId: edge.id,
          fromSeatId: edge.from.seatId,
          toSeatId: edge.to.seatId,
          summary: edge.summary ?? '',
          startedAt,
          independent: edge.independent === true,
          scopes: [...(edge.scopes ?? [])],
          settledBuffered: false,
          waitingUser: pendingApprovals.has(edge.to.sessionId),
          ...(edge.taskId ? { taskId: edge.taskId } : {}),
        })
      } else {
        existing.delegationId = edge.id
        if (edge.summary) existing.summary = edge.summary
        if (startedAt && (!existing.startedAt || startedAt < existing.startedAt)) existing.startedAt = startedAt
        if (edge.scopes?.length) existing.scopes = [...new Set([...existing.scopes, ...edge.scopes])]
        if (edge.taskId) existing.taskId = edge.taskId
        existing.waitingUser = existing.waitingUser || pendingApprovals.has(edge.to.sessionId)
      }
    }
    items.push(...groupedOpen.values())
    // Single source of truth: project buffered wave reports directly from the host ledger's stagedReports.
    for (const row of staged) {
      const parentSeat = activeBySession.get(row.parent.sessionId)
      if (!parentSeat || parentSeat.seatId !== row.parent.seatId) continue
      if (seen.has(row.id)) continue
      seen.add(row.id)
      items.push({
        delegationId: row.id,
        fromSeatId: row.parent.seatId,
        toSeatId: row.from.seatId,
        summary: row.summary ?? extractStagedSummary(row.text),
        startedAt: new Date(row.bufferedAt).toISOString(),
        independent: false,
        scopes: [],
        settledBuffered: true,
        waitingUser: false,
      })
    }
    return items
  }
  async listSummary(id: string) {
    const active = this.metadata.get(id)?.meta.status === 'active'
    const a = this.activity(id)
    const sessionBySeat = new Map(
      this.store.read(id).seats.filter(s => s.status === 'active').map(s => [s.seatId, s.currentSessionId]),
    )
    const busySessionIds = active
      ? a.runningSeatIds.map(seatId => sessionBySeat.get(seatId)).filter((sid): sid is string => !!sid)
      : []
    const activeDelegations = active
      ? await this.projectActiveDelegations(id)
      : []
    return {
      activeDelegationCount: activeDelegations.length,
      pendingApprovalCount: a.pendingApprovalSeatIds.length,
      pendingApprovalSeatIds: a.pendingApprovalSeatIds,
      busySessionIds,
    }
  }
  async detail(id: string) {
    const team = this.getTeam(id) ?? unavailable()
    const catalog = await this.refreshScheduleBindings(id)
    const [charter, briefs, rawSchedules, tasks, activeDelegations] = await Promise.all([
      this.readCharter(id),
      this.listBriefs(id),
      this.coordinator.schedules.list(id),
      this.coordinator.tasks.read(id),
      team.meta.status === 'active' ? this.projectActiveDelegations(id) : Promise.resolve([] as ActiveDelegationItem[]),
    ])
    const schedules = rawSchedules.map((row) => {
      const entry = catalog?.get(row.scheduleId)
      return entry
        ? { ...row, title: entry.title, prompt: entry.prompt, timingSummary: timingSummary(entry, team.meta.locale) }
        : row
    })
    const a = this.activity(id)
    const doc = this.meta(id)
    return {
      ...team,
      charter,
      briefs,
      schedules,
      tasks,
      activeDelegations,
      busySeatIds: [...new Set([...a.runningSeatIds, ...a.pendingApprovalSeatIds])],
      backgroundJobSeatIds: a.backgroundJobSeatIds,
      pendingApprovalSeatIds: a.pendingApprovalSeatIds,
      interruptedSnapshot: doc.interruptedSnapshot ?? null,
      undoableOperationIds: [...doc.undoable],
      capabilities: { schedules: !!this.ctx.get('schedule') },
    }
  }
  private seatTitle(runId: string, memberName?: string) {
    const { locale, title } = this.meta(runId).meta
    return (memberName ?? (locale === 'en' ? 'Team' : '团队')) + ' · ' + title
  }
  private writeLiveTitle(agent: Agent, title: string) {
    const titles = this.ctx.get('sessionTitle')
    if (!titles || titles.get(agent.session)?.title === title) return
    this.syncingLeaderTitles.add(agent.id)
    try {
      titles.rename(agent.session, title)
    } finally {
      this.syncingLeaderTitles.delete(agent.id)
    }
  }
  private syncLiveMemberTitles(runId: string) {
    for (const seat of this.store.read(runId).seats) {
      if (seat.status !== 'active' || seat.parentSeatId === null) continue
      const agent = this.ctx.agents.get(SessionId(seat.currentSessionId))
      if (agent) this.writeLiveTitle(agent, this.seatTitle(runId, seat.displayName))
    }
  }
  private async syncLeaderTitle(runId: string, id: string, backfill = false) {
    if (!this.ctx.get('sessionTitle')) return
    const title = this.seatTitle(runId)
    if (backfill && (await this.ctx.sessionQuery.readTitle(SessionId(id)))?.title === title) return
    const agent = this.ctx.agents.get(SessionId(id)) ?? await this.team.native.root(id)
    this.writeLiveTitle(agent, title)
  }
  private async detach(id: string) {
    for (const ws of this.ctx.workspaceRegistry.list())
      if (ws.sessionIds.includes(SessionId(id))) await ws.detachSession(SessionId(id))
  }
  private async createSession(node: Node) {
    const { runId, seatId, roleId, currentSessionId: id, currentGeneration: generation } = node
    const doc = this.active(runId)
    let config = doc.configs.find((c) => c.seatId === seatId)
    if (!config) {
      const snap = roleId ? await this.team.latest(roleId) : undefined
      config = {
        seatId,
        adoptedRoleRev: snap?.publishedRevision ?? 0,
        pendingRoleRev: null,
        model: snap?.role.meta.defaultModel,
        modelSource: 'role-default',
      }
    }
    const cfg = config
    const exists = await this.team.native.exists(id)
    const snapshot = !exists && roleId ? await this.team.snapshot(roleId, cfg.adoptedRoleRev) : undefined
    if (!doc.generations.some((g) => g.sessionId === id)) {
      if (exists) throw new Error('Session ID already in use')
      await this.metadata.edit(runId, (d) => {
        if (!d.configs.some((c) => c.seatId === seatId)) d.configs.push(cfg)
        if (!d.generations.some((g) => g.sessionId === id))
          d.generations.push({
            seatId,
            sessionId: id,
            generation,
            roleId,
            baseRoleRev: cfg.adoptedRoleRev,
            adoptedRoleRev: cfg.adoptedRoleRev,
            createdAt: now(),
            archivedAt: null,
            handoff: cfg.pendingHandoff?.generation === generation ? cfg.pendingHandoff.text : undefined,
            roleSnapshotHash: snapshot?.sourceHash ?? digest(''),
            memoryIds: snapshot?.memories.map((m) => m.meta.id) ?? [],
          })
      })
    }
    if (!exists) this.initializingPermissions.add(id)
    try {
      if (!exists) await this.team.native.create(id, doc.meta.workspaceCwd, doc.meta.agentPreset)
      const live = this.ctx.agents.get(SessionId(id))
      if (!live) return
      this.writeLiveTitle(live, this.seatTitle(runId, node.parentSeatId === null ? undefined : node.displayName))
      if (!exists && !live.session.firstLiveSeq && this.ctx.get('permissionPresets')) {
        await this.orderPermissions(runId, async () => {
          const { run, seats } = this.store.read(runId)
          const leader = seats.find(s => s.seatId === run?.leaderSeatId && s.status === 'active')
          const source = leader && leader.currentSessionId !== id
            ? this.ctx.agents.get(SessionId(leader.currentSessionId))
            : undefined
          const meta = this.active(runId).meta
          const permission = source ? this.readPermission(source) : meta
          this.applyPermission(live, permission, source?.id)
          await this.flushSeat(live)
          await this.markPermissionSynced(runId, [seatId], meta.permissionSyncRev ?? 0)
        })
      } else {
        // Persist the title or header before recording creation as complete.
        await this.flushSeat(live)
      }
    } finally {
      this.initializingPermissions.delete(id)
    }
  }
  private async hasUnclaimedReport(parent: RootBinding) {
    using cut = await this.ctx.sessionQuery.observeSession(SessionId(parent.sessionId), { projectionMode: 'none' })
    const events = await cut.data.readEvents(cut.inheritedEventCount, cut.persistedEventCount)
    return unclaimed(parent.runId, events).some(m => !isParked(m))
  }

  async startupRecover() {
    await this.metadata.load()
    await this.store.recover()
    for (const team of this.listTeams()) await this.refreshScheduleBindings(team.run.runId)
    await this.coordinator.recover()
    for (const team of this.listTeams()) {
      await this.reconcileGenerations(team.run.runId)
      const root = team.seats.find((s) => s.seatId === team.run.leaderSeatId)!
      if (team.meta.status === 'archived') {
        const leaderAttached = this.ctx.workspaceRegistry.list().some(ws =>
          ws.sessionIds.includes(SessionId(root.currentSessionId)))
        if (leaderAttached && !this.team.native.isArchived(root.currentSessionId)) {
          await this.syncUnarchivedLeader(team.run.runId)
          continue
        }
        await this.reconcile(team.run.runId)
        continue
      }
      if (this.team.native.isArchived(root.currentSessionId)) {
        await this.syncArchivedLeader(team.run.runId)
        continue
      }
      await this.initialBriefs(team.run.runId)
      await this.team.native.attachLeader(this.legacyRun(team))
      await this.syncLeaderTitle(team.run.runId, root.currentSessionId, true)
      const parents = await this.settlement.recoverPending(this.ctx, team.run.runId)
      for (const parent of parents.values()) {
        const id = SessionId(parent.sessionId)
        if (this.ctx.agents.get(id)) continue // live sessions restore during attach
        try {
          // Inspect without activating cold seats whose reports were already claimed.
          const unread = await this.hasUnclaimedReport(parent)
          if (unread) await this.team.native.root(id)
        } catch (error) { this.ctx.logger.warn(String(error)) }
      }
      await this.reconcile(team.run.runId)
      const openAfterRestart = await this.settlement.openDelegationsOfRun(team.run.runId)
      if (openAfterRestart.length && !this.metadata.get(team.run.runId)?.interruptedSnapshot) {
        const seatById = new Map(team.seats.filter(s => s.status === 'active').map(s => [s.seatId, s]))
        const entries = openAfterRestart.flatMap(edge => {
          const fromSeat = seatById.get(edge.from.seatId)
          const toSeat = seatById.get(edge.to.seatId)
          if (!fromSeat || !toSeat) return []
          if (this.team.native.isSeatRunning(toSeat.currentSessionId)) return []
          return [{
            fromSeatId: fromSeat.seatId,
            fromName: fromSeat.displayName,
            toSeatId: toSeat.seatId,
            toName: toSeat.displayName,
            summary: firstLineSummary(edge.summary ?? '', 120),
            wasRunning: false,
            ...(edge.taskId && { taskId: edge.taskId }),
          }]
        })
        if (entries.length) {
          await this.metadata.edit(team.run.runId, d => {
            if (!d.deleted && d.meta.status === 'active' && !d.interruptedSnapshot) {
              d.interruptedSnapshot = {
                id: randomUUID(),
                at: now(),
                reason: 'restart',
                entries,
              }
            }
          }).catch(error => this.ctx.logger.warn(String(error)))
        }
      }
    }
    this.recovered = true
    this.backgroundJobWatchdog.start()
    // Seed any already-running native private subagents on hot reload.
    try {
      const subagents = this.ctx.get('subagents')
      for (const child of this.ctx.get('agents')?.list() ?? []) {
        if (child.session.header.origin !== 'subagent' || child.status !== 'running') continue
        try {
          const rootId = subagents?.rootOf(child)?.id
          if (rootId) this.setPrivateSubagentActive(child.id, true, rootId)
        } catch { /* Transient startup/teardown without a live root. */ }
      }
    } catch { /* Optional services unavailable. */ }
    this.ctx.on('subagent/start', info => {
      if (this.disposed) return
      this.setPrivateSubagentActive(info.id, true, info.parentSessionId)
    })
    this.ctx.on('subagent/end', info => {
      if (this.disposed) return
      this.setPrivateSubagentActive(info.id, false, info.parentSessionId)
    })
    this.ctx.on('agent/status', ({ agent, status }) => {
      if (this.disposed) return
      if (agent.session.header.origin === 'subagent') {
        const parent = agent.session.header.parentSession ? SessionId(agent.session.header.parentSession) : undefined
        this.setPrivateSubagentActive(agent.id, status === 'running', parent)
        return
      }
      if (status === 'idle') {
        this.syncGoalOnSeatIdle(agent)
        this.flushDeferredSchedules(agent.id)
      } else {
        const runId = this.findTeamBySession(agent.id)?.team.run.runId
        this.backgroundJobWatchdog.noteActivity(agent.id, runId)
      }
    }, { prepend: true })
    this.ctx.on('agent/disposed', ({ agent }) => {
      if (this.disposed) return
      this.parkedGoals.delete(agent.id)
      this.deferredSchedules.delete(agent.id)
      if (agent.session.header.origin === 'subagent' || this.subagentRootByChild.has(agent.id)) {
        this.setPrivateSubagentActive(agent.id, false)
      }
    })
    this.settlement.onDelegationsChanged(({ runId, parentSessionId, remaining }) => {
      if (this.disposed || remaining > 0) return
      const sid = SessionId(parentSessionId)
      if (this.parkedGoals.has(sid)) this.scheduleParkedGoalResume(runId, sid)
      this.flushDeferredSchedules(sid)
    })
    this.ctx.on('goal/changed' as never, ({ agent }: { agent: Agent }) => {
      if (this.disposed || !agent) return
      const parked = this.parkedGoals.get(agent.id)
      if (!parked) return
      const goals = this.goalService()
      try {
        const current = goals?.get(agent)
        if (!current || current.id !== parked.goalId || current.revision !== parked.revision) {
          this.parkedGoals.delete(agent.id)
        }
      } catch {
        this.parkedGoals.delete(agent.id)
      }
    })
    this.ctx.on('workspace/session-archived', ({ sessionId }) => {
      const found = this.findTeamBySession(sessionId)
      if (this.disposed || found?.team.meta.status !== 'active' || found.seat.currentSessionId !== sessionId) return
      const { runId, leaderSeatId } = found.team.run
      // The workspace still owns its archive queue while emitting this event.
      if (found.seat.seatId === leaderSeatId)
        void this.syncArchivedLeader(runId).catch(error => this.ctx.logger.warn(String(error)))
      else
        void this.reconcile(runId)
    })
    this.ctx.on('workspace/session-unarchiving', ({ sessionId }) => {
      const found = this.findTeamBySession(sessionId)
      if (this.disposed || !found || found.seat.currentSessionId !== sessionId) return
      const { runId, leaderSeatId } = found.team.run
      if (found.seat.seatId !== leaderSeatId || this.unarchivingRuns.has(runId)) return
      if (found.team.meta.status !== 'archived' && !this.leaderArchives.has(runId)) return
      // Admit full-team restore outside the workspace write queue so sibling unarchives never deadlock.
      queueMicrotask(() => {
        void this.syncUnarchivedLeader(runId).catch(error => this.ctx.logger.warn(String(error)))
      })
    })
    const calls = new WeakMap<object, Map<string, string>>()
    this.ctx.on('session/event', (session, e) => {
      const eventType = String(e.type)
      if (
        e.type === 'session/title' &&
        e.data.source?.kind === 'user' &&
        !this.syncingLeaderTitles.has(session.id)
      ) {
        const found = this.findTeamBySession(session.id)
        if (
          found &&
          found.seat.seatId === found.team.run.leaderSeatId &&
          found.seat.currentSessionId === session.id
        ) {
          const nextTitle = stripTeamTitlePrefix(e.data.title)
          if (nextTitle && nextTitle.length <= 160 && nextTitle !== found.team.meta.title) {
            void this.renameTeam({ runId: found.team.run.runId, title: nextTitle })
              .catch(error => this.ctx.logger.warn(String(error)))
          }
        }
        return
      }
      if (eventType === 'job/registered' || eventType === 'job/settled') {
        this.backgroundJobWatchdog.noteActivity(session.id)
        const found = this.findTeamBySession(session.id)
        if (found?.team.meta.status === 'active' && found.seat.currentSessionId === session.id) {
          this.emit('tasks', found.team.run.runId)
          if (eventType === 'job/settled' && this.parkedGoals.has(session.id)) {
            this.scheduleParkedGoalResume(found.team.run.runId, session.id)
          }
        }
        return
      }
      if (
        e.type === 'tool/call' &&
        e.data.name === 'update_scoped_brief'
      ) {
        const pending = calls.get(session) ?? new Map<string, string>()
        pending.set(e.data.callId, e.data.name)
        calls.set(session, pending)
      }
      if (e.type !== 'tool/result') return
      const name = calls.get(session)?.get(e.data.message.toolCallId)
      if (!name) return
      calls.get(session)?.delete(e.data.message.toolCallId)
      if (e.data.message.isError) return
      const found = this.findTeamBySession(session.id)
      if (found?.seat.currentSessionId === session.id)
        this.emit('brief', found.team.run.runId)
    })
  }
  async create(input: Input<'createFederatedTeam'>) {
    const id = digest(JSON.stringify(['create', input.operationId]))
    return this.ordered(id, async () => {
      const cwd = await workspacePath(input.workspaceCwd, this.team.roles.root)
      const draft = {
        leaderSeatId: input.leaderSeatId,
        seats: input.seats.map((s) => ({
          seatId: s.seatId,
          parentSeatId: s.parentSeatId,
          roleId: s.roleId,
          displayName: s.displayName,
          currentGeneration: 1,
          currentSessionId: sessionFor(id, s.seatId),
          runId: id,
        })),
      }
      validateTopology(id, draft, input.maxDepth)
      const configs = await Promise.all(
        input.seats.map(async (s) => {
          if (this.team.index.seats.get(s.seatId)) throw new Error('Seat ID already in use')
          if (s.brief !== undefined && !input.seats.some((n) => n.parentSeatId === s.seatId))
            throw new ScopedBriefError('BRIEF_TARGET_MUST_HAVE_REPORTS')
          const snap = s.roleId ? await this.team.latest(s.roleId) : undefined
          if (s.model)
            await this.ctx.llm.resolveCallConfig(s.model as Parameters<typeof this.ctx.llm.resolveCallConfig>[0])
          const roleDefault = snap?.role.meta.defaultModel
          const source: ModelSource =
            !s.model || (roleDefault !== undefined && sameModelChoice(s.model, roleDefault))
              ? 'role-default'
              : 'override'
          return {
            seatId: s.seatId,
            adoptedRoleRev: snap?.publishedRevision ?? 0,
            pendingRoleRev: null,
            model: s.model ?? roleDefault,
            modelSource: source,
          }
        }),
      )
      const fingerprint = digest(JSON.stringify(input)),
        at = now()
      await this.metadata.edit(
        id,
        (d) => {
          if (d.fingerprint !== fingerprint || d.deleted) throw new FederationError('OPERATION_ID_CONFLICT')
        },
        {
          meta: {
            runId: id,
            title: input.title,
            workspaceCwd: cwd,
            locale: input.locale ?? 'zh',
            leaderPolicy: input.leaderPolicy,
            status: 'active',
            createdAt: at,
            updatedAt: at,
            agentPreset: input.agentPreset,
            permissionPreset: DEFAULT_PERMISSION,
            permissionSyncRev: 1,
          },
          configs,
          generations: [],
          undoable: [],
          deleted: false,
          fingerprint,
          initialBriefs: input.seats.flatMap((s) =>
            s.brief === undefined ? [] : [{ seatId: s.seatId, text: s.brief }],
          ),
        },
      )
      await this.coordinator.createFederatedTeam({
        runId: id,
        operationId: input.operationId,
        draft,
        maxDepth: input.maxDepth,
      })
      await this.initialBriefs(id)
      this.emit('topology', id)
      return this.detail(id)
    })
  }
  private async initialBriefs(id: string) {
    const pending = this.meta(id).initialBriefs
    const leaderSeatId = this.store.read(id).run?.leaderSeatId
    for (const b of pending) {
      if (b.seatId === leaderSeatId) {
        const existingCharter = await this.readCharter(id)
        if (!existingCharter?.text) {
          const result = await this.saveTeamCharter({
            runId: id,
            text: b.text,
            expectedHash: null,
          })
          if (!result.ok) throw new Error(result.error)
        }
        continue
      }
      const existing = (await this.listBriefs(id)).find((r) => !r.archived && r.ownerSeatId === b.seatId)
      if (existing && existing.text === b.text) continue
      const result = await this.saveScopedBrief({
        runId: id,
        ownerSeatId: b.seatId,
        text: b.text,
        expectedHash: existing?.hash ?? null,
        expectedBindingRevision: existing?.bindingRevision,
      })
      if ('error' in result) throw new Error(result.error)
    }
    if (pending.length)
      await this.metadata.edit(id, (d) => {
        d.initialBriefs = []
      })
  }
  private async draft(id: string, input: Input<'previewTeamReorg'>['draft']) {
    this.active(id)
    if (!('seats' in input)) return input
    const before = this.store.read(id).seats
    for (const n of input.seats) {
      if (n.runId !== id) throw new FederationError('INVALID_TOPOLOGY')
      const existing = before.find((s) => s.seatId === n.seatId)
      if (!existing) {
        if (this.team.index.seats.get(n.seatId)) throw new Error('Seat ID already in use')
        if (n.roleId) await this.team.latest(n.roleId)
      } else if (existing.roleId !== n.roleId && n.roleId) {
        await this.team.latest(n.roleId)
      }
    }
    return {
      ...input,
      seats: input.seats.map((n) =>
        before.some((s) => s.seatId === n.seatId)
          ? n
          : { ...n, currentSessionId: sessionFor(id, n.seatId), currentGeneration: 1 },
      ),
    }
  }
  async preview(x: Input<'previewTeamReorg'>) {
    await this.refreshScheduleBindings(x.runId)
    return this.coordinator.previewReorg(x.runId, await this.draft(x.runId, x.draft), x.schedules)
  }
  private async reconcileGenerations(id: string) {
    const seats = this.store.read(id).seats
    const activeSeats = seats.filter((s) => s.status === 'active')
    const active = new Set(activeSeats.map((s) => s.currentSessionId))
    const bySession = new Map(activeSeats.map((s) => [s.currentSessionId, s]))
    const doc = this.meta(id)
    const outdated = (g: { sessionId: string; archivedAt: string | null }) =>
      active.has(g.sessionId) !== (g.archivedAt === null)
    const reboundSessions: string[] = []
    const reboundSnapshots = new Map<string, Snapshot | undefined>()
    for (const g of doc.generations) {
      const seat = bySession.get(g.sessionId)
      if (seat && seat.roleId !== g.roleId) {
        reboundSessions.push(g.sessionId)
        reboundSnapshots.set(g.sessionId, seat.roleId ? await this.team.latest(seat.roleId) : undefined)
      }
    }
    if (doc.generations.some(outdated) || reboundSessions.length) {
      await this.metadata.edit(id, (d) => {
        for (const g of d.generations) {
          if (outdated(g)) g.archivedAt = active.has(g.sessionId) ? null : now()
          const seat = bySession.get(g.sessionId)
          if (seat && seat.roleId !== g.roleId) {
            const snap = reboundSnapshots.get(g.sessionId)
            g.roleId = seat.roleId
            g.baseRoleRev = snap?.publishedRevision ?? 0
            g.adoptedRoleRev = snap?.publishedRevision ?? 0
            g.roleSnapshotHash = snap?.sourceHash ?? digest('')
            g.memoryIds = snap?.memories.map((m) => m.meta.id) ?? []
            const cfg = d.configs.find((c) => c.seatId === seat.seatId)
            if (cfg) {
              cfg.adoptedRoleRev = snap?.publishedRevision ?? 0
              cfg.pendingRoleRev = null
            }
          }
        }
      })
      for (const sessionId of reboundSessions) {
        await this.mounts.get(sessionId)?.dispose()
      }
    }
  }
  private async reconcile(runId: string) {
    try { await this.settlement.reconcile(runId) }
    catch (error) { this.ctx.logger.warn(String(error)) }
  }
  private async changed(id: string, op: string, undo = false) {
    await this.metadata.edit(id, (d) => {
      if (undo) d.undoable = d.undoable.filter((v) => v !== op)
      else if (!d.undoable.includes(op)) d.undoable.push(op)
      d.meta.updatedAt = now()
    })
    await this.reconcileGenerations(id)
    this.syncLiveMemberTitles(id)
    await this.reattachLive()
    await this.reconcile(id)
    this.emit('topology', id)
    return this.detail(id)
  }
  commit(x: Input<'commitTeamReorg'>) {
    return this.ordered(x.runId, async () => {
      await this.refreshScheduleBindings(x.runId)
      await this.coordinator.commitReorg(x.runId, { ...x, draft: await this.draft(x.runId, x.draft) })
      return this.changed(x.runId, x.operationId)
    })
  }
  move(x: Input<'moveTeamAttachment'>) {
    return this.ordered(x.runId, async () => {
      this.active(x.runId)
      await this.refreshScheduleBindings(x.runId)
      await this.coordinator.moveAttachment(x.runId, x)
      this.emit(x.kind === 'brief' ? 'brief' : 'schedules', x.runId)
      return this.changed(x.runId, x.operationId)
    })
  }
  undo(x: Input<'undoTeamReorg'>) {
    return this.ordered(x.runId, async () => {
      this.active(x.runId)
      await this.refreshScheduleBindings(x.runId)
      await this.coordinator.undoOperation(x.runId, x.operationId)
      return this.changed(x.runId, x.operationId, true)
    })
  }
  async saveTeamCharter(x: Input<'saveTeamCharter'>) {
    return this.ordered(x.runId, async () => {
      this.active(x.runId)
      const { run, seats } = this.store.read(x.runId)
      if (!run || !projectNeighborhood(seats, run.leaderSeatId).children.length)
        return { ok: false, error: 'CHARTER_REQUIRES_MEMBERS' }
      try {
        const charter = await this.coordinator.briefs.saveCharter({ ...x, updatedBy: 'user' })
        this.emit('brief', x.runId)
        return { ok: true, charter }
      } catch (e) {
        if (e instanceof ScopedBriefError) return { ok: false, error: e.code }
        throw e
      }
    })
  }

  async updateTeamScheduleScope(x: Input<'updateTeamScheduleScope'>) {
    return this.ordered(x.runId, async () => {
      this.active(x.runId)
      await this.refreshScheduleBindings(x.runId)
      const row = (await this.coordinator.schedules.list(x.runId)).find(b => b.scheduleId === x.scheduleId)
      if (!row) throw new Error('Schedule not bound to this team')
      const leaderSeatId = this.store.read(x.runId).run!.leaderSeatId
      const targetSeatId = x.scope === 'team' ? leaderSeatId : x.ownerSeatId ?? row.ownerSeatId
      const operationId = digest(JSON.stringify([x.scheduleId, row.bindingRevision, x.scope, targetSeatId, ...(x.reportToParent === undefined ? [] : [x.reportToParent])]))
      await this.coordinator.schedules.setScope({ ...x, operationId, targetSeatId, teamBusy: false, expectedBindingRevision: row.bindingRevision })
      this.emit('schedules', x.runId)
      return this.detail(x.runId)
    })
  }

  async saveScopedBrief(x: Input<'saveScopedBrief'>, expectedTopologyRevision?: number) {
    this.active(x.runId)
    federationMethods.saveScopedBrief[0].parse(x)
    try {
      return await this.store.transact(async () => {
        const { run, seats } = this.store.read(x.runId)
        if (expectedTopologyRevision !== undefined && run?.topologyRevision !== expectedTopologyRevision)
          throw new ScopedBriefError('BRIEF_CONFLICT')
        if (run?.leaderSeatId === x.ownerSeatId)
          return { ok: false, error: 'LEADER_USES_CHARTER' }
        const n = projectNeighborhood(seats, x.ownerSeatId)
        if (!n.children.length) throw new ScopedBriefError('BRIEF_TARGET_MUST_HAVE_REPORTS')
        const store = this.coordinator.briefs
        const own = (await store.list(x.runId)).find((b) => !b.archived && b.ownerSeatId === x.ownerSeatId)
        if (
          (x.briefId && own?.briefId !== x.briefId) ||
          (own && (own.hash !== x.expectedHash || own.bindingRevision !== x.expectedBindingRevision)) ||
          (!own && (x.expectedHash !== null || x.expectedBindingRevision != null))
        )
          throw new ScopedBriefError('BRIEF_CONFLICT')
        const row =
          own ??
          (await store.attachOrMoveBrief({
            runId: x.runId,
            briefId: randomUUID(),
            targetSeatId: x.ownerSeatId,
            expectedHash: null,
            expectedBindingRevision: null,
            targetDirectChildCount: n.children.length,
            teamBusy: false,
          }))
        const brief = await store.saveScopedBrief({
          runId: x.runId,
          briefId: row.briefId,
          text: x.text,
          ...(x.standingRules !== undefined && { standingRules: x.standingRules }),
          updatedBy: 'user',
          expectedHash: row.hash,
          expectedBindingRevision: row.bindingRevision,
        })
        if (!brief.text && !brief.standingRules) await this.reconcile(x.runId)
        this.emit('brief', x.runId)
        return { ok: true, brief }
      })
    } catch (e) {
      if (e instanceof ScopedBriefError) return { ok: false, error: e.code }
      throw e
    }
  }
  legacyRun(t: FederatedTeamSnapshot): IndexRecord<'team_runs'> {
    return {
      ...t.meta,
      rootSessionId: t.seats.find((s) => s.seatId === t.run.leaderSeatId)!.currentSessionId,
      leaderSeatId: t.run.leaderSeatId,
    }
  }
  private effectiveModelSource(
    s: FederatedSeat,
    config?: FederationMetadata['configs'][number],
  ): ModelSource {
    const roleDefault = s.roleId ? this.team.roles.published(s.roleId)?.role.meta.defaultModel : undefined
    return resolveSeatModelSource(config?.modelSource, config?.model, s.roleId, roleDefault)
  }
  private legacySeat(s: FederatedSeat): IndexRecord<'team_seats'> {
    const doc = this.meta(s.runId),
      config = doc.configs.find((c) => c.seatId === s.seatId)
    const rev = config?.adoptedRoleRev ?? 0
    return {
      seatId: s.seatId,
      runId: s.runId,
      parentSeatId: s.parentSeatId,
      roleId: s.roleId,
      displayName: s.displayName,
      currentGeneration: s.currentGeneration,
      currentSessionId: s.currentSessionId,
      status: s.status,
      selection: config?.model,
      modelSource: this.effectiveModelSource(s, config),
      adoptedRoleRev: rev,
      adoptedMemoryRev: rev,
      nativeAgentName: s.seatId,
      pendingRoleRev: config?.pendingRoleRev ?? null,
      pendingMemoryRev: config?.pendingRoleRev ?? null,
    }
  }
  activeRoleFollowers() {
    const rows: {
      runId: string
      teamTitle: string
      seatId: string
      displayName: string
      roleId: string
      generation: number
      modelSource: ModelSource
      selection?: ModelChoice
      editable: boolean
    }[] = []
    for (const t of this.listTeams()) {
      if (t.meta.status !== 'active') continue
      const doc = this.metadata.get(t.run.runId)
      for (const s of t.seats) {
        if (s.status !== 'active' || !s.roleId) continue
        const config = doc?.configs.find((c) => c.seatId === s.seatId)
        rows.push({
          runId: t.run.runId,
          teamTitle: t.meta.title,
          seatId: s.seatId,
          displayName: s.displayName,
          roleId: s.roleId,
          generation: s.currentGeneration,
          modelSource: this.effectiveModelSource(s, config),
          ...(config?.model ? { selection: config.model } : {}),
          editable: true,
        })
      }
    }
    return rows
  }
  legacyTeam(id: string) {
    const t = this.getTeam(id) ?? unavailable()
    return {
      engine: 'federated-roots-v1' as const,
      run: this.legacyRun(t),
      seats: t.seats.map((s) => this.legacySeat(s)),
      formalSessionIds: t.generations.map((g) => g.sessionId),
      capabilities: { schedules: !!this.ctx.get('schedule') },
    }
  }
  private seatDuty(seat: FederatedSeat) {
    return seat.roleId ? this.team.roles.published(seat.roleId)?.role.meta.summary ?? '' : ''
  }
  mention(sessionId: string) {
    const f = this.findTeamBySession(sessionId)
    if (
      !f ||
      f.team.meta.status !== 'active' ||
      f.seat.currentSessionId !== sessionId ||
      f.seat.status !== 'active'
    )
      return null
    const n = projectNeighborhood(f.team.seats, f.seat.seatId)
    const parentSeat = f.seat.parentSeatId ? f.team.seats.find((s) => s.seatId === f.seat.parentSeatId) : undefined
    return {
      runId: f.team.run.runId,
      scope: 'neighborhood' as const,
      parentSessionId: parentSeat?.currentSessionId ?? null,
      members: [...(n.parent ? [n.parent] : []), ...n.siblings, ...n.children].map((a) => {
        const s = f.team.seats.find((s) => s.seatId === a.seatId)!
        return {
          seatId: s.seatId,
          address: s.seatId,
          name: s.displayName,
          duty: this.seatDuty(s),
          leader: s.parentSeatId === null,
        }
      }),
    }
  }
  sender(id: string, senderId?: string) {
    const f = this.findTeamBySession(id)
    if (!f || !senderId) return null
    const historicalSeatId = f.team.generations.find(g => g.sessionId === senderId)?.seatId
    const sender = f.team.seats.find(s => s.seatId === historicalSeatId || s.currentSessionId === senderId)
    return sender ? { name: sender.displayName, fromParent: sender.seatId === f.seat.parentSeatId } : null
  }
  listGenerations(seat: FederatedSeat) {
    return this.meta(seat.runId)
      .generations.filter((g) => g.seatId === seat.seatId)
      .map((g) => ({
        seatId: g.seatId,
        generation: g.generation,
        sessionId: g.sessionId,
        archivedAt: g.archivedAt,
        nativeAgentName: g.seatId,
        roleSnapshotHash: g.roleSnapshotHash,
        handoffNote: g.handoff ?? null,
        memoryIds: [...g.memoryIds],
      }))
  }
  private orderPermissions(runId: string, work: () => Promise<void>) {
    // Agent creation can await permission catch-up while holding the team's topology lock.
    const pending = this.team.ordered('federation-permission/' + runId, work)
    this.permissionWrites.add(pending)
    const done = () => { this.permissionWrites.delete(pending) }
    void pending.then(done, done)
    return pending
  }
  private async flushSeat(agent: Agent) {
    const sessions = this.ctx.sessions
    if ('flush' in sessions && typeof sessions.flush === 'function' && !(await sessions.flush(agent.session)))
      throw new Error('Failed to persist federated seat session ' + agent.id)
  }
  private readPermission(agent: Agent): PermissionState {
    const session = agent.session
    const permissionPreset = this.ctx.get('permissionPresets')?.current(session)
    if (permissionPreset !== 'custom') return { permissionPreset }
    const approval = this.ctx.get('approval')
    const sandbox = this.ctx.get('sandboxPolicy')?.resolve({ session }).mode ?? this.ctx.get('shell')?.sandboxMode
    if (!approval || !sandbox) throw new Error('Could not read custom permissions for ' + agent.id)
    return { permissionPreset, customPermission: { sandbox, approval: approval.overrideOf(session) ?? approval.config.policy ?? 'ask' } }
  }
  private applyPermission(agent: Agent, state: PermissionState, leaderId?: string) {
    const presets = this.ctx.get('permissionPresets')
    if (!presets) return
    const session = agent.session
    const preset = state.permissionPreset ?? DEFAULT_PERMISSION
    this.syncingPermissions.add(session)
    try {
      if (leaderId) this.team.native.followPermission(leaderId, agent, preset)
      if (preset !== 'custom') {
        if (presets.current(session) !== preset) presets.set(session, preset)
      } else {
        const custom = state.customPermission
        if (!custom) throw new Error('Missing custom permission settings')
        const current = this.readPermission(agent).customPermission
        if (current?.sandbox !== custom.sandbox || current.approval !== custom.approval)
          session.append([['sandbox/mode', { mode: custom.sandbox }], ['approval/policy', { policy: custom.approval }]])
      }
    } finally {
      this.syncingPermissions.delete(session)
    }
  }
  private async markPermissionSynced(runId: string, ids: readonly string[], revision: number) {
    const current = this.metadata.get(runId)
    if (!current || current.deleted || current.meta.status !== 'active' ||
      !current.configs.some(c => ids.includes(c.seatId) && (c.permissionSyncRev ?? 0) < revision)) return
    await this.metadata.edit(runId, doc => {
      if (doc.deleted || doc.meta.status !== 'active') return
      for (const config of doc.configs) {
        if (ids.includes(config.seatId) && (config.permissionSyncRev ?? 0) < revision)
          config.permissionSyncRev = revision
      }
    })
  }
  private async catchUpPermission(seat: FederatedSeat, agent: Agent) {
    const { runId, seatId } = seat
    const { run, seats } = this.store.read(runId)
    const current = seats.find(s => s.seatId === seatId)
    const doc = this.metadata.get(runId)
    if (!doc || doc.deleted || doc.meta.status !== 'active' || !run || seatId === run.leaderSeatId ||
      current?.status !== 'active' || current.currentSessionId !== agent.id) return
    const revision = doc.meta.permissionSyncRev ?? 0
    if ((doc.configs.find(c => c.seatId === seatId)?.permissionSyncRev ?? 0) >= revision) return
    this.applyPermission(agent, doc.meta)
    await this.flushSeat(agent)
    await this.markPermissionSynced(runId, [seatId], revision)
  }
  private async permissionChanged(seat: FederatedSeat, agent: Agent, wasLeader: boolean, order: number) {
    const { runId, seatId } = seat
    const { run, seats } = this.store.read(runId)
    const current = seats.find(s => s.seatId === seatId)
    const doc = this.metadata.get(runId)
    if (!doc || doc.deleted || doc.meta.status !== 'active' || !run ||
      current?.status !== 'active' || current.currentSessionId !== agent.id) return
    // A newer switch on the same session supersedes one still waiting in the queue.
    if (this.permissionChanges.get(agent.session) !== order) return
    const state = wasLeader ? this.readPermission(agent) : undefined
    await this.flushSeat(agent)
    if (!wasLeader || this.store.read(runId).run?.leaderSeatId !== seatId) {
      await this.markPermissionSynced(runId, [seatId], doc.meta.permissionSyncRev ?? 0)
      return
    }
    if (!state?.permissionPreset) return
    const revision = (doc.meta.permissionSyncRev ?? 0) + 1
    let recorded = false
    await this.metadata.edit(runId, draft => {
      const latest = this.store.read(runId)
      if (draft.deleted || draft.meta.status !== 'active' || latest.run?.leaderSeatId !== seatId ||
        !latest.seats.some(s => s.seatId === seatId && s.status === 'active' && s.currentSessionId === agent.id)) return
      Object.assign(draft.meta, state, { customPermission: state.customPermission, permissionSyncRev: revision })
      recorded = true
    })
    if (!recorded) return
    const synced = await Promise.all(this.store.read(runId).seats.map(async member => {
      if (member.status !== 'active' || member.seatId === seatId) return
      const live = this.ctx.agents.get(SessionId(member.currentSessionId))
      if (!live || this.initializingPermissions.has(live.id) || (this.permissionChanges.get(live.session) ?? 0) > order) return
      try {
        const leaderId = (this.permissionChanges.get(agent.session) ?? 0) === order ? agent.id : undefined
        this.applyPermission(live, state, leaderId)
        await this.flushSeat(live)
        return member.seatId
      } catch (error) {
        this.ctx.logger.warn(String(error))
      }
    }))
    await this.markPermissionSynced(runId, [seatId, ...synced.filter(id => id !== undefined)], revision)
  }
  async attach(agent: Agent): Promise<boolean> {
    const prior = this.mounts.get(agent.id)
    if (prior) {
      await prior
      return true
    }
    let id: string = agent.id
    let header = agent.session.header
    const seen = new Set<string>()
    while (header.origin === 'subagent' && header.parentSession) {
      if (seen.has(id)) throw new Error('Cyclic subagent lineage')
      seen.add(id)
      id = header.parentSession
      if (this.findTeamBySession(id)) break
      const live = this.ctx.agents.get(SessionId(id))
      if (live) header = live.session.header
      else {
        using cut = await this.ctx.sessionQuery.observeSession(SessionId(id), { projectionMode: 'none' })
        header = cut.header
      }
    }
    const f = this.findTeamBySession(id)
    if (!f || this.disposed) return false
    const { seat, team } = f,
      runId = team.run.runId,
      locale = team.meta.locale
    const active = () =>
      !this.disposed &&
      this.metadata.get(runId)?.meta.status === 'active' &&
      !this.metadata.get(runId)?.deleted &&
      this.store
        .read(runId)
        .seats.some((s) => s.seatId === seat.seatId && s.status === 'active' && s.currentSessionId === id)
    const existing = this.mounts.get(agent.id)
    if (existing) {
      await existing
      return true
    }
    const fiber = agent.ctx.plugin({
      inject: ['sessionQuery', 'agents', 'tools', 'systemPrompt'],
      apply: async (scope: Context) => {
        scope.effect(() => () => {
          if (this.mounts.get(agent.id) === fiber) this.mounts.delete(agent.id)
        })
        isolate(agent, this.team.roles.root, active, locale, seen.size ? 'member' : undefined, scope)
        if (seen.size) return
        await installSeatTeamReview(this.team, agent, {
          sessionId: id,
          runId,
          roleId: seat.roleId,
          locale,
          active,
        }, scope)
        // Catch up a cold member when the host opens its current session naturally.
        if (seat.parentSeatId !== null && seat.currentSessionId === id && active())
          this.writeLiveTitle(agent, this.seatTitle(runId, seat.displayName))
        const gen = this.meta(runId).generations.find((g) => g.sessionId === id)
        if (!gen) throw new Error('Missing federation generation')
        const config = this.meta(runId).configs.find((c) => c.seatId === seat.seatId)!
        const baseRoleRev = gen.baseRoleRev ?? gen.adoptedRoleRev
        const baseSnapshot = seat.roleId
          ? await this.team.snapshot(seat.roleId, baseRoleRev)
          : undefined
        const staticSnapshot = baseSnapshot ?? {
          role: { meta: { id: seat.seatId, name: seat.displayName }, body: '' },
          memories: [],
        }
        const baseMemoryHashes = baseSnapshot ? snapshotContentFingerprint(baseSnapshot).memoryHashes : undefined
        const latestPublished = (): Snapshot | undefined =>
          seat.roleId ? this.team.roles.published(seat.roleId) ?? baseSnapshot : undefined
        const latestSnapshot = () => latestPublished() ?? staticSnapshot
        if (active()) {
          const session = agent.session
          const presets = this.ctx.get('permissionPresets')
          if (presets && !this.initializingPermissions.has(id)) {
            await this.orderPermissions(runId, () => this.catchUpPermission(seat, agent))
          }
          let permissionQueued = false
          let selection: ModelChoice | undefined
          let hasModelHistory = false
          if (session.seq > 0) {
            using cut = await this.ctx.sessionQuery.observeSession(agent.id, { projectionMode: 'none' })
            selection = cut.events.findLast(event => event.type === 'model/selection')?.data
            hasModelHistory = !!selection || cut.events.some(event => event.type === 'request/header')
          }
          if (!session.firstLiveSeq && !hasModelHistory && config.model) this.team.native.select(agent, config.model)

          // RC appends the dispatch event before preparing the exact SDK binding.
          // Keep only the verdict, keyed by the event rather than a reusable tool name.
          const starting = new Map<string, SessionEvent<'tool/ptc-dispatch-start'>>()
          scope.on('tools/pre-execute', (exec, next) => {
            if (exec.agent === agent && exec.parent) {
              const event = starting.get(exec.callId)
              starting.delete(exec.callId)
              if (event?.data.name === exec.name) {
                try {
                  if (exec.definition?.isConcurrencySafe?.(exec.arguments) === true)
                    this.readOnlyDispatches.add(event)
                } catch { /* Unknown effects remain work. */ }
              }
            }
            return next()
          })
          scope.on('agent/inbox/inserted', ({ agent: target, message }) => {
            if (target !== agent) return
            if (String(message.source.kind) === 'schedule') {
              const ids = scheduleReminderIds(message)
              const isManual = ids.some(sid => this.manualScheduleRuns.delete(sid))
              if (!isManual && agent.status === 'idle' && this.settlement.hasOpenBarrierDelegationsSync(runId, agent.id)) {
                try {
                  agent.inbox.remove(message.id)
                  const bucket = this.deferredSchedules.get(agent.id) ?? { runId, messages: [] }
                  bucket.messages.push(message)
                  this.deferredSchedules.set(agent.id, bucket)
                } catch { /* Already claimed. */ }
                return
              }
            }
            if (!isHumanInputSource(message.source)) return
            this.transport.preemptCoalescedForHuman(
              agent.id,
              msg => {
                if (agent.status === 'idle') agent.send(msg, 'next-turn', false)
                else agent.followup(msg)
              },
              () => { void this.flushSeat(agent).catch(e => this.ctx.logger.warn(String(e))) },
            )
          })
          scope.on('session/event', (source, event) => {
            if (source !== session) return
            if (event.type === 'user/message' && isHumanInputSource(event.data.source)) {
              this.transport.preemptCoalescedForHuman(
                agent.id,
                msg => agent.followup(msg),
                () => { void this.flushSeat(agent).catch(e => this.ctx.logger.warn(String(e))) },
              )
            }
            if (event.type === 'tool/ptc-dispatch-start') starting.set(event.data.subCallId, event)
            if (event.type === 'tool/ptc-dispatch') starting.delete(event.data.subCallId)
            if (event.type === 'turn/end') starting.clear()
            if (event.type === 'model/selection')
              void this.rememberModel(seat, id, event.data).catch(e => this.ctx.logger.warn(String(e)))
            if (!presets || this.syncingPermissions.has(session) || this.initializingPermissions.has(id) ||
              !['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) return
            this.permissionChanges.set(session, ++this.permissionChangeOrder)
            if (permissionQueued) return
            permissionQueued = true
            const wasLeader = this.store.read(runId).run?.leaderSeatId === seat.seatId
            queueMicrotask(() => {
              permissionQueued = false
              if (this.disposed || !active()) return
              const order = this.permissionChanges.get(session)!
              void this.orderPermissions(runId, () => this.permissionChanged(seat, agent, wasLeader, order))
                .catch(e => this.ctx.logger.warn(String(e)))
            })
          })
          // Recover a selection that reached the session log before its metadata write.
          if (selection) await this.rememberModel(seat, id, selection)
        }
        const memory = installMemoryLayering(
          agent,
          latestSnapshot,
          locale,
          scope,
          baseSnapshot ? {
            baseSnapshot: () => staticSnapshot,
            baseMemoryHashes: () => baseMemoryHashes,
            revisionOf: () => latestPublished()?.publishedRevision,
          } : undefined,
        )
        scope.systemPrompt.context({
          name: 'role-team-memory',
          order: 0,
          required: true,
          interpolate: false,
          text: () =>
            [memory.context(), this.metadata.get(runId)?.generations.find((g) => g.sessionId === id)?.handoff]
              .filter(Boolean)
              .join('\n\n'),
        })
        const caller = { ...rootBinding(seat), sessionId: id, generation: gen.generation }
        await installFederatedTools(
          agent,
          runId,
          seat.seatId,
          {
            topology: this.store,
            tasks: this.coordinator.tasks,
            briefs: this.coordinator.briefs,
            schedules: {
              list: () => this.listSeatSchedules(caller),
              create: input => this.createSchedule({ ...input, runId, ownerSeatId: caller.seatId }, caller),
              change: input => this.ordered(runId, () => this.editSchedule({ ...input, runId }, caller)),
            },
            send: (m, signal) => this.transport.send(m, signal),
            delegations: {
              activeOf: parent => this.settlement.activeDelegationsOf(runId, parent),
              stagedOf: parent => this.settlement.stagedReportsOfParent(runId, parent),
              flushStaged: (parent, reason) => this.settlement.flushStagedForParent(runId, parent, reason),
              closeBySupervisor: (parent, targetSeatId, options) =>
                this.settlement.closeDelegationsBySupervisor(parent, targetSeatId, options),
              onChanged: listener => this.settlement.onDelegationsChanged(listener),
              onStragglerCheckpoint: listener => this.settlement.onStragglerCheckpoint(listener),
            },
            quiescence: {
              snapshot: (parent, signal, watch) => this.quiescenceSnapshot(parent, signal, watch),
              onActivity: listener => this.onQuiescenceActivity(listener),
            },
            waitForDeliveries: async sessionId => {
              await this.settlement.waitForRun(runId)
              await this.transport.waitForDeliveries(sessionId)
            },
            updateOwnScopes: this.settlement.updateOwnScopes.bind(this.settlement),
            locale, onBriefChanged: () => this.emit('brief', runId),
            onTasksChanged: () => this.emit('tasks', runId),
            dutyOf: s => this.seatDuty(s),
          },
          scope,
        )
        await installFederatedPrompt(
          agent,
          runId,
          seat.seatId,
          staticSnapshot,
          locale,
          this.store,
          this.coordinator.briefs,
          scope,
          {
            dutyOf: s => this.seatDuty(s),
            policyOf: () => this.metadata.get(runId)?.meta.leaderPolicy,
            delegationState: () => this.settlement.delegationStateOf(caller),
            taskSummaryOf: async seatId => {
              const { tasks } = await this.coordinator.tasks.read(runId)
              const open = tasks.filter(task => task.status !== 'completed' &&
                (task.ownerSeatId === seatId || (task.needsHandoff && task.assignedBySeatId === seatId)))
              return open.length ? { open: open.length, handoff: open.filter(task => task.needsHandoff).length } : null
            },
            hasDirectParentReportAfter: async (turn, afterSeq) => (await this.transport.directReceipts(caller, turn))
              .some(r => r.relation === 'parent' && r.intent === 'report' && r.final !== false && r.senderSeq > afterSeq),
            deliveryBoundaryState: async parentSeat => ({
              ...await this.settlement.deliveryBoundaryStateOf(caller, rootBinding(parentSeat)),
              isReportableSchedule: async scheduleIds => (await this.coordinator.schedules.list(runId)).some(row =>
                row.reportToParent && row.ownerSeatId === caller.seatId && scheduleIds.includes(row.scheduleId)),
            }),
            roleUpgradeState: baseSnapshot && seat.roleId ? async () => {
              const roleId = seat.roleId!
              let latest = this.team.roles.published(roleId)
              if (!latest) {
                try { latest = await this.team.latest(roleId) } catch { latest = baseSnapshot }
              }
              memory.refresh()
              return {
                base: baseSnapshot,
                latest,
                snapshotAt: async (rev: number) => {
                  if (rev === baseSnapshot.publishedRevision) return baseSnapshot
                  if (rev === latest.publishedRevision) return latest
                  try { return await this.team.snapshot(roleId, rev) } catch { return undefined }
                },
              }
            } : undefined,
            onRoleUpgradeCommitted: baseSnapshot && seat.roleId ? (revision: number) => {
              void this.syncAdoptedRole(seat, id, revision).catch(e => this.ctx.logger.warn(String(e)))
            } : undefined,
            onRoleUpgradeAligned: baseSnapshot && seat.roleId ? (revision: number) => {
              void this.syncAdoptedRole(seat, id, revision).catch(e => this.ctx.logger.warn(String(e)))
            } : undefined,
            activeBackgroundJobs: () => this.activeBackgroundJobViews(id),
            interruptedSnapshot: () => this.metadata.get(runId)?.interruptedSnapshot,
            onInterruptedSnapshotDelivered: (snapshotId: string) => {
              if (this.store.read(runId).run?.leaderSeatId === seat.seatId) {
                void this.clearInterruptedSnapshot(runId, snapshotId).catch(e => this.ctx.logger.warn(String(e)))
              }
            },
            forkSeatMaps: this.metadata.get(runId)?.forkSeatMaps,
          },
        )
        // Subscribe before returning the agent without blocking cold delivery on replay of this run.
        void this.settlement.bind(
          scope,
          caller,
          agent.session,
          (e) => this.ctx.logger.warn(String(e)),
        ).catch(e => this.ctx.logger.warn(String(e)))
        if (active()) {
          if (agent.session.firstLiveSeq && agent.status === 'idle') {
            const session = agent.session
            const history = await session.readEvents(session.inheritedEventCount)
            if (active()) restoreInbox(agent, unclaimed(runId, history, session.firstLiveSeq), locale)
          }
          // Never await a delivery resolving this very agent inside agent/created.
          if (this.recovered && agent.session.firstLiveSeq && team.seats.some(s => s.parentSeatId === seat.seatId))
            void this.settlement.recoverPending(this.ctx, runId, caller).catch(e => this.ctx.logger.warn(String(e)))
        }
      },
    })
    this.mounts.set(agent.id, fiber)
    try {
      await fiber
      if (this.disposed) {
        await fiber.dispose()
        if (this.mounts.get(agent.id) === fiber) this.mounts.delete(agent.id)
        return false
      }
    } catch (e) {
      await fiber.dispose()
      if (this.mounts.get(agent.id) === fiber) this.mounts.delete(agent.id)
      throw e
    }
    return true
  }
  async reattachLive() {
    for (const a of this.ctx.agents.list()) if (!this.mounts.has(a.id)) await this.attach(a)
  }
  dispose() {
    return (this.disposing ??= (async () => {
      this.disposed = true
      this.activeSubagentsByRoot.clear()
      this.subagentRootByChild.clear()
      this.parkedGoals.clear()
      this.goalResumeQueued.clear()
      this.deferredSchedules.clear()
      this.manualScheduleRuns.clear()
      this.transport.dispose()
      const detachAll = async () => {
        const fibers = [...this.mounts.values()]
        this.mounts.clear()
        return Promise.allSettled(fibers.map((f) => f.dispose()))
      }
      // Detach agent mounts before draining queues and before the storage domain closes.
      const firstMounts = await detachAll()
      await this.backgroundJobWatchdog.dispose()
      await this.quiescenceWatchdog.dispose()
      await Promise.allSettled(this.leaderArchives.values())
      await Promise.allSettled(this.leaderUnarchives.values())
      await this.settlement.dispose()
      await Promise.allSettled(this.modelWrites.values())
      await Promise.allSettled(this.roleSyncWrites.values())
      await Promise.allSettled(this.permissionWrites)
      const trailingMounts = await detachAll()
      this.changes.removeAllListeners()
      const failures = [...firstMounts, ...trailingMounts].filter(result => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Failed to release federation mounts')
    })())
  }
  private current(seatId: string, generation: number) {
    const s = this.findSeat(seatId) ?? unavailable()
    this.active(s.runId)
    if (s.status !== 'active' || s.currentGeneration !== generation)
      throw new Error('Seat generation is unavailable')
    return s
  }
  async prompt(x: Input<'promptSeat'>) {
    const s = this.current(x.seatId, x.generation)
    return this.ordered(s.runId, async () => {
      const current = this.current(x.seatId, x.generation)
      return this.team.native.prompt(current.currentSessionId, false, x)
    })
  }
  private rememberModel(seat: FederatedSeat, sessionId: string, choice: ModelChoice, source?: ModelSource) {
    const { runId, seatId } = seat
    const active = () => this.store.read(runId).seats.some(s =>
      s.seatId === seatId && s.currentSessionId === sessionId && s.status === 'active')
    const write = (this.modelWrites.get(seatId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const doc = this.metadata.get(runId)
      const cfg = doc?.configs.find(c => c.seatId === seatId)
      if (!doc || doc.deleted || doc.meta.status !== 'active' || !active()) return
      const current = cfg?.model
      const currentSource = cfg?.modelSource
      const roleDefault = seat.roleId ? this.team.roles.published(seat.roleId)?.role.meta.defaultModel : undefined
      const nextSource: ModelSource =
        source ??
        (seat.roleId && roleDefault && sameModelChoice(choice, roleDefault)
          ? (currentSource ?? 'role-default')
          : 'override')
      if (sameModelChoice(current, choice) && currentSource === nextSource) return
      await this.metadata.edit(runId, draft => {
        const config = draft.configs.find(c => c.seatId === seatId)
        if (config && !draft.deleted && draft.meta.status === 'active' && active()) {
          config.model = choice
          config.modelSource = nextSource
        }
      })
    })
    this.modelWrites.set(seatId, write)
    const forget = () => {
      if (this.modelWrites.get(seatId) === write) this.modelWrites.delete(seatId)
    }
    void write.then(forget, forget)
    return write
  }
  async select(x: Input<'selectSeatModel'>) {
    const s = this.current(x.seatId, x.generation)
    return this.ordered(s.runId, async () => {
      this.current(x.seatId, x.generation)
      await this.ctx.llm.resolveCallConfig(x.selection as Parameters<typeof this.ctx.llm.resolveCallConfig>[0])
      const agent = await this.team.native.root(s.currentSessionId)
      this.team.native.select(agent, x.selection)
      await this.rememberModel(s, agent.id, x.selection, x.source)
      return this.legacySeat(s)
    })
  }
  private syncAdoptedRole(seat: FederatedSeat, sessionId: string, revision: number) {
    const { runId, seatId, roleId } = seat
    if (!roleId) return Promise.resolve()
    const active = () => !this.disposed && this.store.read(runId).seats.some(s =>
      s.seatId === seatId && s.currentSessionId === sessionId && s.status === 'active')
    const write = (this.roleSyncWrites.get(seatId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const doc = this.metadata.get(runId)
      if (!doc || doc.deleted || doc.meta.status !== 'active' || !active()) return
      const cfg = doc.configs.find(c => c.seatId === seatId)
      const gen = doc.generations.find(g => g.sessionId === sessionId)
      if (!cfg || !gen) return
      const published = this.team.roles.published(roleId)
      const snap = published?.publishedRevision === revision
        ? published
        : await this.team.snapshot(roleId, revision)
      const memoryIds = snap.memories.map(m => m.meta.id)
      if (cfg.adoptedRoleRev === revision && cfg.pendingRoleRev === null &&
        gen.adoptedRoleRev === revision && gen.roleSnapshotHash === snap.sourceHash &&
        gen.memoryIds.length === memoryIds.length && gen.memoryIds.every((id, i) => id === memoryIds[i])) return
      let changed = false
      await this.metadata.edit(runId, draft => {
        if (draft.deleted || draft.meta.status !== 'active' || !active()) return
        const c = draft.configs.find(row => row.seatId === seatId)
        const g = draft.generations.find(row => row.sessionId === sessionId)
        if (!c || !g) return
        c.adoptedRoleRev = revision
        c.pendingRoleRev = null
        g.baseRoleRev ??= g.adoptedRoleRev
        g.adoptedRoleRev = revision
        g.roleSnapshotHash = snap.sourceHash
        g.memoryIds = memoryIds
        changed = true
      })
      if (changed) this.emit('topology', runId)
    })
    this.roleSyncWrites.set(seatId, write)
    const forget = () => {
      if (this.roleSyncWrites.get(seatId) === write) this.roleSyncWrites.delete(seatId)
    }
    void write.then(forget, forget)
    return write
  }
  async version(x: Input<'versionDecision'>) {
    const s = this.findSeat(x.seatId) ?? unavailable()
    return this.ordered(s.runId, async () => {
      this.active(s.runId)
      if (!s.roleId || this.team.roles.published(s.roleId)?.publishedRevision !== x.revision)
        throw new Error('Role revision changed')
      if (this.team.native.isSeatRunning(s.currentSessionId)) throw new Error('Seat is running')
      const snapshot = await this.team.snapshot(s.roleId, x.revision)
      await this.metadata.edit(s.runId, (d) => {
        const c = d.configs.find((c) => c.seatId === s.seatId)!
        if (x.decision === 'next-turn') {
          c.adoptedRoleRev = x.revision
          const g = d.generations.find((g) => g.sessionId === s.currentSessionId)
          if (g) {
            g.baseRoleRev ??= g.adoptedRoleRev
            g.adoptedRoleRev = x.revision
            g.roleSnapshotHash = snapshot.sourceHash
            g.memoryIds = snapshot.memories.map((m) => m.meta.id)
          }
        }
        c.pendingRoleRev = null
      })
      await this.mounts.get(s.currentSessionId)?.dispose()
      await this.reattachLive()
      return this.legacySeat(s)
    })
  }
  async resetFederatedSeat(x: Parameters<FederatedRuntimeView['resetFederatedSeat']>[0]) {
    return this.ordered(x.runId, async () => {
      const old = this.current(x.seatId, x.expectedGeneration)
      if (old.runId !== x.runId || this.store.read(x.runId).run?.topologyRevision !== x.expectedTopologyRevision)
        throw new FederationError('TOPOLOGY_REVISION_CONFLICT')
      const a = this.activity(x.runId)
      if (a.runningSeatIds.includes(x.seatId) || a.pendingApprovalSeatIds.includes(x.seatId))
        throw new FederationError('TEAM_BUSY_REORG_BLOCKED', 'Seat is busy', [x.seatId])
      await this.refreshScheduleBindings(x.runId)
      let latestPublished: Snapshot | undefined
      if (old.roleId) {
        try { latestPublished = await this.team.latest(old.roleId) } catch {
          latestPublished = this.team.roles.published(old.roleId)
        }
      }
      // Persist the note before the coordinator reserves a new session. Replay then restores the same note.
      await this.metadata.edit(x.runId, (d) => {
        const cfg = d.configs.find((c) => c.seatId === x.seatId)!
        if (latestPublished) {
          cfg.adoptedRoleRev = latestPublished.publishedRevision
          cfg.pendingRoleRev = null
        }
        cfg.pendingHandoff = {
          generation: x.expectedGeneration + 1,
          text: x.handoff,
        }
      })
      await this.coordinator.resetFederatedSeat(x.runId, x.seatId)
      const seat = this.findSeat(x.seatId)!
      await this.metadata.edit(x.runId, (d) => {
        const g = d.generations.find((g) => g.sessionId === old.currentSessionId)!
        g.archivedAt ??= now()
        delete d.configs.find((c) => c.seatId === x.seatId)!.pendingHandoff
      })
      await this.reconcile(x.runId)
      this.emit('topology', x.runId)
      return { generation: seat.currentGeneration, sessionId: seat.currentSessionId }
    })
  }
  async reset(x: Input<'resetSeat'>) {
    const s = this.current(x.seatId, x.generation)
    await this.resetFederatedSeat({
      runId: s.runId,
      seatId: s.seatId,
      expectedTopologyRevision: this.store.read(s.runId).run!.topologyRevision,
      expectedGeneration: x.generation,
      handoff: x.handoff,
    })
    return this.legacySeat(this.findSeat(s.seatId)!)
  }
  async interrupt(x: Input<'interruptFederatedSeat'>) {
    const s = this.current(x.seatId, x.expectedGeneration),
      agent = this.ctx.agents.get(SessionId(s.currentSessionId))
    if (s.runId !== x.runId || agent?.status !== 'running') throw new Error('TURN_OR_GENERATION_CHANGED')
    const turn = this.ctx.agents.turnBoundaryOf(agent.session)
    if (turn.openTurnStartSeq === null || turn.lastTurn !== x.expectedTurn)
      throw new Error('TURN_OR_GENERATION_CHANGED')
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    return { accepted: true as const }
  }
  private async collectLivePrivateSubagents(
    seats: readonly FederatedSeat[],
  ): Promise<Array<{ seatId: string; rootId: SessionId; childId: SessionId; depth: number; external: boolean }>> {
    const subagents = this.ctx.get('subagents')
    const agents = this.ctx.get('agents')
    const byChild = new Map<SessionId, { seatId: string; rootId: SessionId; childId: SessionId; depth: number; external: boolean }>()
    const record = (seatId: string, rootId: SessionId, childId: SessionId, depth: number, external: boolean) => {
      if (childId === rootId) return
      const prev = byChild.get(childId)
      if (!prev) {
        byChild.set(childId, { seatId, rootId, childId, depth, external })
      } else {
        if (depth > prev.depth) prev.depth = depth
        prev.external = prev.external && external
      }
    }
    const activeSeats = seats.filter(s => s.status === 'active')
    const seatByRoot = new Map<SessionId, FederatedSeat>(activeSeats.map(s => [SessionId(s.currentSessionId), s]))

    // 1. Tracked private subagents already observed via subagent/start (covers both local & external).
    for (const [rootId, seat] of seatByRoot) {
      for (const childId of this.activeSubagentsByRoot.get(rootId) ?? []) {
        const childAgent = agents?.get(childId)
        record(seat.seatId, rootId, childId, 1, !childAgent)
      }
    }

    // 2. Live in-process subagent instances under any team seat (including nested & queued-inbox children).
    if (agents && subagents) {
      try {
        for (const child of agents.list()) {
          if (child.session.header.origin !== 'subagent') continue
          const active = child.status === 'running'
            || child.inbox.nextStep.length > 0
            || child.inbox.nextTurn.length > 0
          if (!active) continue
          try {
            const rootId = subagents.rootOf(child)?.id
            const seat = rootId ? seatByRoot.get(rootId) : undefined
            if (seat && rootId) record(seat.seatId, rootId, child.id, 1, false)
          } catch { /* Transient startup/teardown without a live root. */ }
        }
      } catch { /* Optional agents/subagents service unavailable. */ }
    }

    // 3. Descendant catalogs for exact depth ordering (deepest-first) and external/non-local subagents.
    if (subagents) {
      await Promise.all(activeSeats.map(async seat => {
        const rootId = SessionId(seat.currentSessionId)
        try {
          const descendants = await subagents.listDescendants(rootId)
          for (const entry of descendants) {
            if (entry.kind !== 'child') continue
            const childAgent = agents?.get(entry.id)
            const entryRunning = 'status' in entry
              ? entry.status === 'running'
              : entry.activity === 'running' && (entry.mode === 'external' || childAgent?.status !== 'idle')
            const hasLiveWork = entryRunning
              || childAgent?.status === 'running'
              || (childAgent ? childAgent.inbox.nextStep.length > 0 || childAgent.inbox.nextTurn.length > 0 : false)
              || this.activeSubagentsByRoot.get(rootId)?.has(entry.id) === true
            if (!hasLiveWork) continue
            record(seat.seatId, rootId, entry.id, entry.depth, entry.mode === 'external' || !childAgent)
          }
        } catch { /* Optional catalog read unavailable for this root. */ }
      }))
    }

    return [...byChild.values()].sort((a, b) => b.depth - a.depth)
  }

  private clearDeferredSchedulesForRun(runId: string) {
    for (const [sid, entry] of [...this.deferredSchedules]) {
      if (entry.runId === runId) this.deferredSchedules.delete(sid)
    }
  }

  private flushDeferredSchedules(sessionId: SessionId) {
    if (this.disposed) return
    const entry = this.deferredSchedules.get(sessionId)
    if (!entry || !entry.messages.length) return
    const doc = this.metadata.get(entry.runId)
    if (!doc || doc.deleted || doc.meta.status !== 'active') {
      this.deferredSchedules.delete(sessionId)
      return
    }
    if (this.settlement.hasOpenBarrierDelegationsSync(entry.runId, sessionId)) return
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (!agent || agent.status !== 'idle') return
    this.deferredSchedules.delete(sessionId)
    for (const msg of entry.messages) {
      agent.followup(msg)
    }
  }

  private async clearInterruptedSnapshot(runId: string, expectedId?: string) {
    const doc = this.metadata.get(runId)
    if (!doc || doc.deleted || !doc.interruptedSnapshot) return
    if (expectedId && doc.interruptedSnapshot.id !== expectedId) return
    await this.metadata.edit(runId, d => {
      if (d.deleted || !d.interruptedSnapshot) return
      if (expectedId && d.interruptedSnapshot.id !== expectedId) return
      delete d.interruptedSnapshot
    })
    this.emit('tasks', runId)
  }

  async dismissInterruptedSnapshot(input: { runId: string }): Promise<{ ok: true }> {
    this.active(input.runId)
    await this.clearInterruptedSnapshot(input.runId)
    return { ok: true }
  }

  async resumeInterruptedTeam(input: { runId: string }): Promise<{ ok: true; resumed: boolean }> {
    const doc = this.active(input.runId)
    const snap = doc.interruptedSnapshot
    if (!snap || !snap.entries.length) return { ok: true, resumed: false }
    const { run, seats } = this.store.read(input.runId)
    const leader = run ? seats.find(s => s.seatId === run.leaderSeatId && s.status === 'active') : undefined
    if (!leader) return unavailable()
    this.quiescenceWatchdog.noteRunResumed(input.runId)
    this.backgroundJobWatchdog.noteRunResumed(input.runId)
    const en = doc.meta.locale === 'en'
    const text = en
      ? 'Resume the interrupted work from before the pause: review the interrupted items list, verify current status, and continue assigning/driving the remaining work.'
      : '请继续推进刚才暂停前中断的工作：结合暂停前在途清单核对各席现状，把未完成的部分继续安排下去。'
    await this.team.native.prompt(leader.currentSessionId, false, {
      seatId: leader.seatId,
      generation: leader.currentGeneration,
      requestId: 'resume-' + snap.id,
      delivery: 'queue',
      text,
    })
    return { ok: true, resumed: true }
  }

  async interruptTeam(runId: string): Promise<{ interruptedSeatIds: string[]; interruptedCount: number }> {
    this.active(runId)
    const { seats } = this.store.read(runId)
    const activeSeats = seats.filter(s => s.status === 'active')
    const seatById = new Map(activeSeats.map(s => [s.seatId, s]))
    const preOpenEdges = await this.settlement.openDelegationsOfRun(runId)
    this.transport.bumpInterruptEpoch(runId)
    this.transport.discardCoalescedQuestions(runId)
    this.clearDeferredSchedulesForRun(runId)
    this.settlement.cancelRunTimers(runId)
    this.quiescenceWatchdog.cancelRun(runId)
    this.backgroundJobWatchdog.cancelRun(runId)
    this.clearParkedGoalsForRun(runId, 'pause')
    const targets: { seatId: string; agent: Agent; turn: number }[] = []
    const killedJobSeatIds: string[] = []
    const interruptedSubagentSeatIds: string[] = []
    const jobsToKill: Array<{ seatId: string; owner: SessionId; job: BackgroundJobView }> = []
    const jobs = this.backgroundJobsService()
    const subagents = this.ctx.get('subagents')
    const seatAgents = new Map<SessionId, { seatId: string; agent: Agent }>()
    const activeSeatSessionIds = new Set<SessionId>()
    for (const seat of seats) {
      if (seat.status !== 'active') continue
      const rootId = SessionId(seat.currentSessionId)
      activeSeatSessionIds.add(rootId)
      const agent = this.ctx.agents.get(rootId)
      if (agent) seatAgents.set(rootId, { seatId: seat.seatId, agent })
      if (agent?.status === 'running') {
        const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
        targets.push({
          seatId: seat.seatId,
          agent,
          turn: boundary.openTurnStartSeq !== null ? boundary.lastTurn : boundary.lastTurn + 1,
        })
      }
      if (jobs?.kill) {
        for (const job of this.activeBackgroundJobs(seat.currentSessionId)) {
          jobsToKill.push({ seatId: seat.seatId, owner: rootId, job })
        }
      }
    }

    const liveSubagents = await this.collectLivePrivateSubagents(seats)
    if (jobs?.kill) {
      for (const sub of liveSubagents) {
        for (const job of this.activeBackgroundJobs(sub.childId)) {
          jobsToKill.push({ seatId: sub.seatId, owner: sub.childId, job })
        }
      }
    }

    const cancelledSubagentIds = new Set<SessionId>(liveSubagents.map(s => s.childId))
    const affectedSessionIds = new Set<SessionId>([...activeSeatSessionIds, ...cancelledSubagentIds])
    const seatsWithSubagents = new Set<SessionId>(liveSubagents.map(s => s.rootId))
    const trackedPendingEnd = new Set<SessionId>(
      liveSubagents
        .filter(s => s.external || this.subagentRootByChild.has(s.childId))
        .map(s => s.childId),
    )

    // Hold idle seats that own cancelled private subagents in non-turn maintenance
    // (without calling drainDescendants, which permanently closes subagent admission on the root),
    // and drop subagent-settled notices from those cancelled children so dsh-subagent's
    // notifySettlement cannot ghost-wake the paused seat into a new LLM turn.
    const releaseMaintenance = Promise.withResolvers<void>()
    let subagentCleanupDone = false
    const maintenanceHeld = new Set<SessionId>()
    const maintenancePromises: Promise<unknown>[] = []
    const holdSeatMaintenance = (agent: Agent) => {
      if (subagentCleanupDone || maintenanceHeld.has(agent.id) || agent.status !== 'idle') return
      const runMaintenance = (agent as unknown as {
        runMaintenance?: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
      }).runMaintenance
      if (typeof runMaintenance !== 'function') return
      try {
        maintenanceHeld.add(agent.id)
        const p = runMaintenance.call(agent, () => releaseMaintenance.promise)
        maintenancePromises.push(Promise.resolve(p).catch(() => undefined))
      } catch {
        maintenanceHeld.delete(agent.id)
      }
    }

    const removeSuppressedSettlement = (agent: Agent, message: { id: MessageId; source?: { kind?: string; senderSessionId?: SessionId } }) => {
      if (!affectedSessionIds.has(agent.id)) return
      const src = message.source
      const isCancelledSettlement = src?.kind === 'subagent-settled'
        && src.senderSessionId !== undefined
        && cancelledSubagentIds.has(src.senderSessionId)
      const isMessageToCancelledChild = cancelledSubagentIds.has(agent.id)
        && (src?.kind === 'subagent-settled' || src?.kind === 'agent-message')
      if (!isCancelledSettlement && !isMessageToCancelledChild) return
      try { agent.inbox.remove(message.id) } catch { /* Already claimed or discarded. */ }
    }

    const localChildIdleWaits: Promise<unknown>[] = []
    let onTrackedEndsEmpty: (() => void) | undefined
    const checkAllEnded = () => {
      if (trackedPendingEnd.size === 0) onTrackedEndsEmpty?.()
    }

    const disposers: Array<() => void> = []
    try {
      disposers.push(this.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        removeSuppressedSettlement(agent, message as { id: MessageId; source?: { kind?: string; senderSessionId?: SessionId } })
      }))
      disposers.push(this.ctx.on('subagent/end', info => {
        if (trackedPendingEnd.delete(info.id)) checkAllEnded()
      }))
      // Note: Do NOT resolve trackedPendingEnd on 'agent/disposed'! In @deepseek-ai/dsh-subagent,
      // handle.dispose() emits 'agent/disposed' BEFORE notifySettlement() delivers 'subagent-settled'
      // to the parent; only 'subagent/end' is guaranteed to fire AFTER notifySettlement() completes.
      disposers.push(this.ctx.on('subagent/start', info => {
        const rootId = this.resolvePrivateSubagentRoot(info.id, info.parentSessionId)
        if (!rootId || !activeSeatSessionIds.has(rootId)) return
        cancelledSubagentIds.add(info.id)
        affectedSessionIds.add(info.id)
        seatsWithSubagents.add(rootId)
        trackedPendingEnd.add(info.id)
        const seatInfo = seatAgents.get(rootId)
        if (seatInfo) {
          interruptedSubagentSeatIds.push(seatInfo.seatId)
          holdSeatMaintenance(seatInfo.agent)
        }
        const racedChild = this.ctx.agents.get(info.id)
        if (racedChild) {
          racedChild.cancel({ kind: 'user' })
          if (typeof racedChild.whenIdle === 'function') {
            localChildIdleWaits.push(Promise.resolve(racedChild.whenIdle()).catch(() => undefined))
          }
        } else {
          try { subagents?.interrupt(info.id, { kind: 'user' }) } catch { /* ignore */ }
        }
      }))
      disposers.push(this.ctx.on('agent/status', ({ agent, status }) => {
        if (status === 'idle' && seatsWithSubagents.has(agent.id)) {
          holdSeatMaintenance(agent)
        }
      }))

      for (const rootId of seatsWithSubagents) {
        const seatInfo = seatAgents.get(rootId)
        if (seatInfo && seatInfo.agent.status === 'idle') {
          holdSeatMaintenance(seatInfo.agent)
        }
      }

      this.settlement.suppressAbortedTurns(targets.map(({ agent, turn }) => ({ sessionId: agent.id, turn })))
      for (const { agent } of targets) {
        agent.cancel({ kind: 'user' })
      }

      // Cancel private descendant subagents deepest-first so children cannot wake intermediate parents.
      for (const sub of liveSubagents) {
        const childAgent = this.ctx.agents.get(sub.childId)
        if (childAgent) {
          childAgent.cancel({ kind: 'user' })
          if (typeof childAgent.whenIdle === 'function') {
            localChildIdleWaits.push(Promise.resolve(childAgent.whenIdle()).catch(() => undefined))
          }
          interruptedSubagentSeatIds.push(sub.seatId)
        } else if (subagents?.interrupt) {
          try {
            subagents.interrupt(sub.childId, { kind: 'user' })
            interruptedSubagentSeatIds.push(sub.seatId)
          } catch (error) {
            this.ctx.logger.warn(String(error))
          }
        }
      }

      if (jobs?.kill && jobsToKill.length) {
        const waitPromises: Promise<unknown>[] = []
        await Promise.allSettled(jobsToKill.map(async ({ seatId, owner, job }) => {
          let waitP: Promise<unknown> | undefined
          if (jobs.wait) {
            try {
              waitP = Promise.resolve(jobs.wait(job.id, 5_000, owner)).catch(() => undefined)
            } catch { /* ignore wait setup error; still proceed to kill */ }
          }
          try {
            await jobs.kill!(job.id, owner, 'team interrupted by user')
            killedJobSeatIds.push(seatId)
            if (waitP) waitPromises.push(waitP)
          } catch (error) {
            this.ctx.logger.warn(String(error))
          }
        }))
        if (waitPromises.length) await Promise.allSettled(waitPromises)
      }

      if (localChildIdleWaits.length || trackedPendingEnd.size > 0) {
        const waits: Promise<unknown>[] = [...localChildIdleWaits]
        if (trackedPendingEnd.size > 0) {
          waits.push(new Promise<void>(resolve => {
            onTrackedEndsEmpty = resolve
            checkAllEnded()
          }))
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const settledAll = Promise.allSettled(waits)
        const timeout = new Promise<void>(resolve => {
          timer = setTimeout(resolve, 5_000)
          timer.unref?.()
        })
        await Promise.race([settledAll, timeout])
        if (timer) clearTimeout(timer)
        onTrackedEndsEmpty = undefined
      }

      // Final belt-and-suspenders sweep for any subagent-settled notices queued on affected seats.
      for (const rootId of seatsWithSubagents) {
        const agent = seatAgents.get(rootId)?.agent
        if (!agent) continue
        for (const msg of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
          removeSuppressedSettlement(agent, msg as { id: MessageId; source?: { kind?: string; senderSessionId?: SessionId } })
        }
      }
      for (const childId of cancelledSubagentIds) {
        const childAgent = this.ctx.agents.get(childId)
        if (!childAgent || childAgent.status === 'idle') {
          this.setPrivateSubagentActive(childId, false)
        }
      }
    } finally {
      subagentCleanupDone = true
      releaseMaintenance.resolve()
      if (maintenancePromises.length) await Promise.allSettled(maintenancePromises)
      for (const dispose of disposers) dispose()
    }

    await this.transport.waitForRunDeliveries(runId)
    await this.settlement.closeAllOpenDelegations(runId)
    const interruptedSeatIds = [...new Set([
      ...targets.map(t => t.seatId),
      ...killedJobSeatIds,
      ...interruptedSubagentSeatIds,
    ])]
    const interruptedSet = new Set(interruptedSeatIds)
    const snapshotEntries: InterruptedSnapshot['entries'] = []
    const coveredTargets = new Set<string>()
    const seenRoutes = new Map<string, InterruptedSnapshot['entries'][number]>()
    const locale = this.metadata.get(runId)?.meta.locale ?? 'zh'
    for (const edge of preOpenEdges) {
      const fromSeat = seatById.get(edge.from.seatId)
      const toSeat = seatById.get(edge.to.seatId)
      if (!fromSeat || !toSeat) continue
      coveredTargets.add(toSeat.seatId)
      const routeKey = `${fromSeat.seatId}:${toSeat.seatId}:${edge.independent ? 'ind' : 'bar'}`
      const summary = firstLineSummary(edge.summary ?? '', 120)
      const existing = seenRoutes.get(routeKey)
      if (existing) {
        if (summary) existing.summary = summary
        if (edge.taskId) existing.taskId = edge.taskId
      } else {
        const entry: InterruptedSnapshot['entries'][number] = {
          fromSeatId: fromSeat.seatId,
          fromName: fromSeat.displayName,
          toSeatId: toSeat.seatId,
          toName: toSeat.displayName,
          summary,
          wasRunning: interruptedSet.has(toSeat.seatId),
          ...(edge.taskId && { taskId: edge.taskId }),
        }
        seenRoutes.set(routeKey, entry)
        snapshotEntries.push(entry)
      }
    }
    for (const seatId of interruptedSeatIds) {
      if (coveredTargets.has(seatId)) continue
      const seat = seatById.get(seatId)
      if (!seat) continue
      snapshotEntries.push({
        fromSeatId: seat.seatId,
        fromName: seat.displayName,
        toSeatId: seat.seatId,
        toName: seat.displayName,
        summary: locale === 'en' ? 'Active turn in progress' : '正在处理当前回合',
        wasRunning: true,
      })
    }
    if (snapshotEntries.length) {
      await this.metadata.edit(runId, d => {
        if (!d.deleted && d.meta.status === 'active') {
          d.interruptedSnapshot = {
            id: randomUUID(),
            at: now(),
            reason: 'user_pause',
            entries: snapshotEntries,
          }
        }
      }).catch(error => this.ctx.logger.warn(String(error)))
    }
    this.emit('tasks', runId)
    return { interruptedSeatIds, interruptedCount: interruptedSeatIds.length }
  }
  async closeFederatedDelegation(x: Input<'closeFederatedDelegation'>) {
    this.active(x.runId)
    const res = await this.settlement.closeDelegationById(x.runId, x.delegationId, x.reason)
    if (res.closed) this.emit('tasks', x.runId)
    return { ok: true as const, ...res }
  }
  async updateLeaderPolicy(runId: string, policy: LeaderPolicy) {
    return this.ordered(runId, async () => {
      this.active(runId)
      await this.metadata.edit(runId, (d) => {
        d.meta.leaderPolicy = policy
        d.meta.updatedAt = now()
      })
      this.emit('topology', runId)
      return this.legacyRun(this.getTeam(runId)!)
    })
  }
  async renameTeam({ runId, title }: Input<'renameTeam'>) {
    return this.ordered(runId, async () => {
      await this.metadata.edit(runId, (d) => {
        d.meta.title = title
        d.meta.updatedAt = now()
      })
      const run = this.legacyRun(this.getTeam(runId)!)
      await this.syncLeaderTitle(runId, run.rootSessionId)
      this.syncLiveMemberTitles(runId)
      this.emit('topology', runId)
      return run
    })
  }
  async forkTeam(input: Input<'forkTeam'>) {
    return this.ordered(input.runId, async () => {
      const sourceDoc = this.meta(input.runId)
      const { run: sourceRun, seats: sourceSeats } = this.store.read(input.runId)
      if (!sourceRun) return unavailable()
      if (sourceDoc.meta.status === 'active') this.idle(input.runId)
      const targetCwd = await workspacePath(input.workspaceCwd ?? sourceDoc.meta.workspaceCwd, this.team.roles.root)
      const suffix = sourceDoc.meta.locale === 'en' ? ' (Fork)' : '（分叉）'
      const defaultTitle = Array.from(sourceDoc.meta.title).slice(0, Math.max(1, 160 - Array.from(suffix).length)).join('') + suffix
      const nextTitle = input.title?.trim() || defaultTitle
      const activeSeats = sourceSeats.filter(s => s.status === 'active')
      const byParent = new Map<string | null, FederatedSeat[]>()
      for (const seat of activeSeats) {
        const list = byParent.get(seat.parentSeatId) ?? []
        list.push(seat)
        byParent.set(seat.parentSeatId, list)
      }
      const orderedSeats: FederatedSeat[] = []
      const visit = (parentId: string | null) => {
        for (const seat of byParent.get(parentId) ?? []) {
          orderedSeats.push(seat)
          visit(seat.seatId)
        }
      }
      visit(null)
      if (orderedSeats.length !== activeSeats.length || !orderedSeats.some(s => s.seatId === sourceRun.leaderSeatId))
        throw new FederationError('INVALID_TOPOLOGY', 'Source team topology is incomplete')

      const newRunId = digest(JSON.stringify(['fork', input.runId, randomUUID()]))
      const seatIdMap = new Map<string, string>()
      const sessionIdByNewSeat = new Map<string, string>()
      for (const seat of orderedSeats) {
        const nextSeatId = 'seat-' + randomUUID()
        seatIdMap.set(seat.seatId, nextSeatId)
        sessionIdByNewSeat.set(nextSeatId, sessionFor(newRunId, nextSeatId))
      }
      const directMap = Object.fromEntries(seatIdMap)
      const ancestorMaps: Record<string, string>[] = []
      for (const prevMap of sourceDoc.forkSeatMaps ?? []) {
        const composed: Record<string, string> = {}
        for (const [ancestorId, sourceSeatId] of Object.entries(prevMap)) {
          const mapped = seatIdMap.get(sourceSeatId)
          if (mapped) composed[ancestorId] = mapped
        }
        if (Object.keys(composed).length) ancestorMaps.push(composed)
      }
      const forkSeatMaps = [directMap, ...ancestorMaps]

      const createdSessionIds: string[] = []
      const needsCwdOverride: string[] = []
      const freshSeatsToCreate: Array<{ seatId: string; sessionId: string; displayName: string; isLeader: boolean }> = []
      const freshSessionIds = new Set<string>()
      let forkedSeatCount = 0
      let freshSeatCount = 0
      const at = now()
      let metadataCreated = false
      let forkCompleted = false
      let attachedLeaderSessionId: string | undefined

      try {
        for (const oldSeat of orderedSeats) {
          const newSeatId = seatIdMap.get(oldSeat.seatId)!
          const newSessionId = sessionIdByNewSeat.get(newSeatId)!
          let forked = false
          const liveSource = this.ctx.agents.get(SessionId(oldSeat.currentSessionId))
          if (liveSource) await this.flushSeat(liveSource)
          if (await this.team.native.exists(oldSeat.currentSessionId)) {
            using observed = await this.ctx.sessionQuery.observeSession(SessionId(oldSeat.currentSessionId), { projectionMode: 'none' })
            const boundary = latestCompletedPrefixBoundary(observed.events)
            if (boundary !== undefined && observed.events[boundary]?.seq === boundary) {
              const child = await observed.data.fork(SessionId(newSessionId), {
                at: boundary,
                meta: {
                  cwd: targetCwd,
                  ...(sourceDoc.meta.agentPreset !== undefined ? { agentPreset: sourceDoc.meta.agentPreset } : {}),
                },
              })
              createdSessionIds.push(newSessionId)
              try {
                await child.flush()
              } finally {
                await child.close()
              }
              forked = true
              forkedSeatCount++
              if (
                targetCwd !== sourceDoc.meta.workspaceCwd &&
                observed.events.slice(0, boundary + 1).some(e => e.type === 'workspace-root/change')
              ) {
                needsCwdOverride.push(newSessionId)
              }
            }
          }
          if (!forked) {
            freshSeatsToCreate.push({
              seatId: newSeatId,
              sessionId: newSessionId,
              displayName: oldSeat.displayName,
              isLeader: oldSeat.seatId === sourceRun.leaderSeatId,
            })
            freshSessionIds.add(newSessionId)
            freshSeatCount++
          }
        }

        const newConfigs: FederationMetadata['configs'] = orderedSeats.map(oldSeat => {
          const newSeatId = seatIdMap.get(oldSeat.seatId)!
          const newSessionId = sessionIdByNewSeat.get(newSeatId)!
          const oldCfg = sourceDoc.configs.find(c => c.seatId === oldSeat.seatId)
          return {
            seatId: newSeatId,
            adoptedRoleRev: oldCfg?.adoptedRoleRev ?? 0,
            pendingRoleRev: oldCfg?.pendingRoleRev ?? null,
            ...(oldCfg?.model ? { model: structuredClone(oldCfg.model) } : {}),
            ...(oldCfg?.modelSource ? { modelSource: oldCfg.modelSource } : {}),
            permissionSyncRev: freshSessionIds.has(newSessionId)
              ? 0
              : (oldCfg?.permissionSyncRev ?? sourceDoc.meta.permissionSyncRev ?? 0),
          }
        })
        const newGenerations: FederationMetadata['generations'] = orderedSeats.map(oldSeat => {
          const newSeatId = seatIdMap.get(oldSeat.seatId)!
          const newSessionId = sessionIdByNewSeat.get(newSeatId)!
          const oldCfg = sourceDoc.configs.find(c => c.seatId === oldSeat.seatId)
          const oldGen = sourceDoc.generations.find(g => g.sessionId === oldSeat.currentSessionId)
          return {
            seatId: newSeatId,
            sessionId: newSessionId,
            generation: oldSeat.currentGeneration,
            roleId: oldSeat.roleId,
            baseRoleRev: oldGen?.baseRoleRev ?? oldGen?.adoptedRoleRev ?? oldCfg?.adoptedRoleRev ?? 0,
            adoptedRoleRev: oldGen?.adoptedRoleRev ?? oldCfg?.adoptedRoleRev ?? 0,
            createdAt: at,
            archivedAt: null,
            ...(oldGen?.handoff !== undefined ? { handoff: oldGen.handoff } : {}),
            roleSnapshotHash: oldGen?.roleSnapshotHash ?? digest(''),
            memoryIds: [...(oldGen?.memoryIds ?? [])],
          }
        })
        const newLeaderSeatId = seatIdMap.get(sourceRun.leaderSeatId)!
        const nextRun = {
          runId: newRunId,
          engine: 'federated-roots-v1' as const,
          leaderSeatId: newLeaderSeatId,
          topologyRevision: sourceRun.topologyRevision,
          maxDepth: sourceRun.maxDepth,
          updatedAt: at,
        }
        const nextSeats: FederatedSeat[] = orderedSeats.map(oldSeat => {
          const newSeatId = seatIdMap.get(oldSeat.seatId)!
          return {
            seatId: newSeatId,
            runId: newRunId,
            parentSeatId: oldSeat.parentSeatId ? seatIdMap.get(oldSeat.parentSeatId)! : null,
            displayName: oldSeat.displayName,
            roleId: oldSeat.roleId,
            status: 'active' as const,
            currentSessionId: sessionIdByNewSeat.get(newSeatId)!,
            currentGeneration: oldSeat.currentGeneration,
            tenure: oldSeat.tenure,
            updatedAt: at,
          }
        })
        const operationId = 'fork-' + newRunId
        await this.metadata.edit(
          newRunId,
          () => {},
          {
            meta: {
              runId: newRunId,
              title: nextTitle,
              workspaceCwd: targetCwd,
              locale: sourceDoc.meta.locale,
              status: 'active',
              createdAt: at,
              updatedAt: at,
              ...(sourceDoc.meta.agentPreset !== undefined && { agentPreset: sourceDoc.meta.agentPreset }),
              ...(sourceDoc.meta.leaderPolicy !== undefined && { leaderPolicy: structuredClone(sourceDoc.meta.leaderPolicy) }),
              ...(sourceDoc.meta.permissionPreset !== undefined && { permissionPreset: sourceDoc.meta.permissionPreset }),
              ...(sourceDoc.meta.permissionSyncRev !== undefined && { permissionSyncRev: sourceDoc.meta.permissionSyncRev }),
              ...(sourceDoc.meta.customPermission !== undefined && { customPermission: structuredClone(sourceDoc.meta.customPermission) }),
            },
            fingerprint: digest(JSON.stringify(['fork', input.runId, newRunId])),
            deleted: false,
            configs: newConfigs,
            generations: newGenerations,
            undoable: [],
            initialBriefs: [],
            forkSeatMaps,
          },
        )
        metadataCreated = true
        await this.coordinator.briefs.cloneRun(input.runId, newRunId, seatIdMap)
        await this.coordinator.tasks.cloneRun(input.runId, newRunId, seatIdMap)
        await this.store.transact(commit =>
          commit({
            nextRun,
            receipt: {
              operationId,
              runId: newRunId,
              requestHash: digest(JSON.stringify(['fork', input.runId, newRunId])),
              beforeRevision: 0,
              revision: nextRun.topologyRevision,
              previousLeaderSeatId: null,
              leaderSeatId: newLeaderSeatId,
              committedAt: at,
              diff: {
                changes: nextSeats.map(after => ({ seatId: after.seatId, before: null, after })),
                moved: [],
                promoted: null,
                demoted: null,
                becameLeaves: [],
                becameManagers: [],
              },
            },
          }),
        )

        // Materialize 0-turn cold seats after topology publication so `agent/created`
        // immediately resolves their federated binding, role prompt, and permissions.
        for (const fresh of freshSeatsToCreate) {
          createdSessionIds.push(fresh.sessionId)
          this.initializingPermissions.add(fresh.sessionId)
          try {
            await this.team.native.create(fresh.sessionId, targetCwd, sourceDoc.meta.agentPreset)
            const live = this.ctx.agents.get(SessionId(fresh.sessionId))
            if (live) {
              this.writeLiveTitle(live, this.seatTitle(newRunId, fresh.isLeader ? undefined : fresh.displayName))
              if (this.ctx.get('permissionPresets')) {
                await this.orderPermissions(newRunId, async () => {
                  const meta = this.active(newRunId).meta
                  this.applyPermission(live, meta)
                  await this.flushSeat(live)
                  await this.markPermissionSynced(newRunId, [fresh.seatId], meta.permissionSyncRev ?? 0)
                })
              } else {
                await this.flushSeat(live)
              }
            }
          } finally {
            this.initializingPermissions.delete(fresh.sessionId)
          }
        }

        const createdTeam = this.getTeam(newRunId)!
        const createdLegacy = this.legacyRun(createdTeam)
        await this.team.native.attachLeader(createdLegacy)
        attachedLeaderSessionId = createdLegacy.rootSessionId
        await this.syncLeaderTitle(newRunId, createdLegacy.rootSessionId)

        if (needsCwdOverride.length) {
          const wd = this.ctx.get('workingDirectory' as never) as WorkingDirectoryServiceLike | undefined
          if (wd && typeof wd.set === 'function') {
            for (const sid of needsCwdOverride) {
              const live = await this.team.native.root(sid)
              await wd.set(live, targetCwd)
              await this.flushSeat(live)
            }
          }
        }
        await this.reattachLive()
        this.syncLiveMemberTitles(newRunId)
        forkCompleted = true
        this.emit('topology', newRunId)
        return {
          runId: newRunId,
          rootSessionId: createdLegacy.rootSessionId,
          title: nextTitle,
          workspaceCwd: targetCwd,
          forkedSeatCount,
          freshSeatCount,
        }
      } catch (error) {
        if (!forkCompleted) {
          if (attachedLeaderSessionId) {
            await this.detach(attachedLeaderSessionId).catch(() => {})
          }
          if (createdSessionIds.length) {
            await this.team.native.purgeSessions(createdSessionIds).catch(() => {})
          }
          if (metadataCreated) {
            await this.metadata.edit(newRunId, d => { d.deleted = true }).catch(() => {})
          }
        }
        throw error
      }
    })
  }
  async archiveImpact(id: string) {
    return this.ctx.get('schedule') ? (await this.schedules(id)).filter((s) => s.status === 'active').length : 0
  }
  private async markTeamArchived(id: string) {
    this.clearParkedGoalsForRun(id, 'disarm')
    this.transport.discardCoalescedQuestions(id)
    this.clearDeferredSchedulesForRun(id)
    this.settlement.cancelRunTimers(id)
    this.quiescenceWatchdog.cancelRun(id)
    this.backgroundJobWatchdog.cancelRun(id)
    await this.metadata.edit(id, d => {
      d.meta.status = 'archived'
      d.meta.updatedAt = now()
      delete d.interruptedSnapshot
    })
    await this.reconcile(id)
    this.emit('topology', id)
  }
  private syncArchivedLeader(id: string) {
    const prior = this.leaderArchives.get(id)
    if (prior) return prior
    const pending = this.ordered(id, async () => {
      const team = this.getTeam(id)
      if (team?.meta.status !== 'active') return
      const leader = team.seats.find(s => s.seatId === team.run.leaderSeatId)
      if (!leader || !this.team.native.isArchived(leader.currentSessionId)) return
      const unarchived = team.seats.filter(s => s.status === 'active')
      try {
        await this.interruptTeam(id)
      } catch (error) {
        this.ctx.logger.warn(String(error))
        for (const seat of unarchived) {
          const agent = this.ctx.agents.get(SessionId(seat.currentSessionId))
          if (agent?.status === 'running') agent.cancel({ kind: 'user' })
        }
      }
      const scheduler = this.ctx.get('schedule')
      if (scheduler) {
        for (const { row, binding } of await this.boundSchedules(id)) {
          if (row.status !== 'active') continue
          const scheduleId = row.id as ScheduleId
          let expectedUpdatedAt = row.updatedAt ?? null
          for (;;) {
            const result = await scheduler.edit({ id: scheduleId, action: 'update', patch: { active: false }, expectedUpdatedAt })
            if ('code' in result && result.code === 'schedule_conflict') {
              const current = await scheduler.view({ id: scheduleId })
              if ('code' in current || current.status !== 'active' ||
                current.target.kind !== 'session' || current.target.sessionId !== binding.targetSessionId) break
              expectedUpdatedAt = current.updatedAt ?? null
              continue
            }
            await this.coordinator.schedules.syncStatus(id, binding.scheduleId, 'code' in result ? 'ended' : 'paused')
            this.emit('schedules', id)
            break
          }
        }
        // The host may already have removed schedules on the force-archived leader.
        await this.refreshScheduleBindings(id)
      }
      // If the user clicked Undo Archive while interruptTeam / schedule pausing was in flight,
      // abort archiving so we never override their restore!
      if (!this.team.native.isArchived(leader.currentSessionId)) return
      const archivedMembers: string[] = []
      for (const seat of unarchived) {
        if (!this.team.native.isArchived(leader.currentSessionId)) {
          for (const sid of archivedMembers) {
            if (this.team.native.isArchived(sid))
              await this.ctx.workspaceRegistry.unarchiveSession(SessionId(sid)).catch(() => {})
          }
          return
        }
        if (!this.team.native.isArchived(seat.currentSessionId)) {
          await this.ctx.workspaceRegistry.archiveSession(SessionId(seat.currentSessionId), { stopActivity: true })
          archivedMembers.push(seat.currentSessionId)
        }
      }
      if (!this.team.native.isArchived(leader.currentSessionId)) {
        for (const sid of archivedMembers) {
          if (this.team.native.isArchived(sid))
            await this.ctx.workspaceRegistry.unarchiveSession(SessionId(sid)).catch(() => {})
        }
        return
      }
      await this.markTeamArchived(id)
    })
    this.leaderArchives.set(id, pending)
    const finished = () => { this.leaderArchives.delete(id) }
    void pending.then(finished, finished)
    return pending
  }
  async dispatchTask(x: Input<'dispatchTask'>) {
    return this.ordered(x.runId, async () => {
      const doc = this.active(x.runId)
      const board = await this.coordinator.tasks.read(x.runId)
      const task = board.tasks.find(t => t.taskId === x.taskId)
      if (!task) throw new Error('Task not found: ' + x.taskId)
      if (task.status !== 'pending') throw new Error('Only pending tasks can be dispatched')
      if (task.needsHandoff) throw new Error('Task requires handoff before dispatch')
      const { seats } = this.store.read(x.runId)
      const owner = seats.find(s => s.seatId === task.ownerSeatId && s.status === 'active') ?? unavailable()
      const text = x.message ?? [task.title, task.description].filter(Boolean).join('\n\n')
      if (owner.parentSeatId) {
        const parent = seats.find(s => s.seatId === owner.parentSeatId && s.status === 'active') ?? unavailable()
        const parentAgent = this.ctx.agents.get(SessionId(parent.currentSessionId))
        const boundary = parentAgent ? this.ctx.agents.turnBoundaryOf(parentAgent.session) : undefined
        const deliveryId = 'task-dispatch-' + randomUUID()
        await this.transport.send({
          from: rootBinding(parent),
          toSeatId: owner.seatId,
          text,
          summary: firstLineSummary(task.title, 140),
          taskId: task.taskId,
          mode: 'steer',
          intent: 'assign',
          locale: doc.meta.locale,
          turn: boundary?.lastTurn ?? 0,
          senderSeq: parentAgent ? Math.max(0, parentAgent.session.seq - 1) : 0,
          deliveryId,
          ...(task.writeScopes?.length && { scopes: task.writeScopes }),
          ...(x.independent && { independent: true }),
        }, new AbortController().signal)
        await this.coordinator.tasks.transition(x.runId, x.taskId, owner.seatId, 'in_progress')
        this.emit('tasks', x.runId)
        return { ok: true as const, taskId: task.taskId, delegationId: deliveryId, fromSeatId: parent.seatId, toSeatId: owner.seatId }
      }
      const leaderAgent = await this.team.native.root(owner.currentSessionId)
      const delegationId = 'task-dispatch-' + randomUUID()
      leaderAgent.followup(createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `[${doc.meta.locale === 'en' ? 'Task' : '任务'} · ${task.title}]\n${text}` }],
      }))
      await this.coordinator.tasks.transition(x.runId, x.taskId, owner.seatId, 'in_progress')
      this.emit('tasks', x.runId)
      return { ok: true as const, taskId: task.taskId, delegationId, fromSeatId: owner.seatId, toSeatId: owner.seatId }
    })
  }
  archiveTeam(id: string, expected?: number) {
    return this.ordered(id, async () => {
      const t = this.getTeam(id) ?? unavailable()
      if (t.meta.status === 'active') {
        this.idle(id)
        const impact = await this.archiveImpact(id)
        if (impact && expected !== impact) throw new Error('Confirm active schedule count before archiving')
        for (const s of this.ctx.get('schedule') ? await this.schedules(id) : []) {
          if (s.status === 'active')
            await this.editSchedule({ runId: id, id: s.id, action: 'pause', expectedUpdatedAt: s.updatedAt })
        }
      }
      for (const s of t.seats.filter((s) => s.status === 'active'))
        await this.team.native.archiveIfIdle(s.currentSessionId)
      await this.markTeamArchived(id)
      return this.legacyRun(this.getTeam(id)!)
    })
  }
  private syncUnarchivedLeader(id: string) {
    const prior = this.leaderUnarchives.get(id)
    if (prior) return prior
    const pending = this.unarchiveTeam(id)
    this.leaderUnarchives.set(id, pending)
    const finished = () => { this.leaderUnarchives.delete(id) }
    void pending.then(finished, finished)
    return pending
  }
  unarchiveTeam(id: string) {
    return this.ordered(id, async () => {
      const t = this.getTeam(id) ?? unavailable()
      if (t.meta.status === 'active') return { runId: id, status: 'active' as const }
      this.unarchivingRuns.add(id)
      try {
        for (const s of t.seats.filter((s) => s.status === 'active')) {
          if (this.team.native.isArchived(s.currentSessionId)) {
            await this.ctx.workspaceRegistry.unarchiveSession(SessionId(s.currentSessionId))
          }
        }
        await this.metadata.edit(id, (d) => {
          d.meta.status = 'active'
          d.meta.updatedAt = now()
        })
        const restored = this.getTeam(id)!
        await this.team.native.attachLeader(this.legacyRun(restored))
        await this.reattachLive()
        await this.reconcile(id)
        this.quiescenceWatchdog.noteRunResumed(id)
        this.backgroundJobWatchdog.noteRunResumed(id)
        this.emit('topology', id)
        return { runId: id, status: 'active' as const }
      } finally {
        this.unarchivingRuns.delete(id)
      }
    })
  }
  deleteTeam(id: string) {
    return this.ordered(id, async () => {
      const d = this.meta(id)
      if (d.meta.status !== 'archived') throw new Error('Only archived teams can be deleted')
      const ids = new Set<string>(d.generations.map((g) => g.sessionId))
      try {
        for (const s of this.store.read(id).seats) ids.add(s.currentSessionId)
      } catch {
        // Metadata generations still cover recorded sessions when topology is absent.
      }
      await this.team.native.purgeSessions(ids)
      await this.metadata.edit(id, (doc) => {
        doc.deleted = true
      })
      this.emit('topology', id)
      return true
    })
  }
  private scheduler() {
    const s = this.ctx.get('schedule')
    if (!s) throw new Error('Schedule service unavailable')
    return s
  }
  // A native one-shot can end or be deleted between plugin calls. Only reconcile schedules we own.
  private async refreshScheduleBindings(id: string) {
    const scheduler = this.ctx.get('schedule')
    if (!scheduler) return
    const rows = await this.coordinator.schedules.list(id)
    if (!rows.length) return
    const catalog = new Map((await scheduler.catalog()).map((s) => [String(s.id), s]))
    for (const row of rows) {
      const actual = catalog.get(row.scheduleId)
      const status = actual?.status ?? 'ended'
      if (status !== row.status) await this.coordinator.schedules.syncStatus(id, row.scheduleId, status)
    }
    return catalog
  }
  private scheduleContext(runId: string, caller?: RootBinding) {
    this.active(runId)
    const topology = this.store.read(runId)
    if (caller && !topology.seats.some(s => s.status === 'active' && sameRoot(rootBinding(s), caller)))
      return unavailable()
    return topology
  }
  private async boundSchedules(runId: string, ownerSeatId?: string) {
    const rows = await this.coordinator.schedules.list(runId)
    const bindings = new Map(rows.filter(b => ownerSeatId === undefined || b.ownerSeatId === ownerSeatId)
      .map(b => [b.scheduleId, b]))
    return (await this.scheduler().catalog()).flatMap(task => {
      const binding = bindings.get(task.id)
      return binding && task.target.kind === 'session' && task.target.sessionId === binding.targetSessionId
        ? [{ row: { ...scheduleRow(task), reportToParent: binding.reportToParent }, binding }] : []
    })
  }
  async schedules(id: string) {
    this.meta(id)
    return (await this.boundSchedules(id)).map(({ row }) => row)
  }
  private listSeatSchedules(caller: RootBinding) {
    return this.ordered(caller.runId, async () => {
      this.scheduleContext(caller.runId, caller)
      const owned = await this.boundSchedules(caller.runId, caller.seatId)
      return owned.map(({ row: { scheduledAt, ...row }, binding }) => ({
        ...row, nextRunAt: row.status === 'active' ? scheduledAt : null,
        scope: binding.scope ?? null, bindingRevision: binding.bindingRevision,
      }))
    })
  }
  async createSchedule(x: Input<'createTeamSchedule'>, caller?: RootBinding) {
    return this.ordered(x.runId, async () => {
      const { run, seats } = this.scheduleContext(x.runId, caller)
      const leaderSeatId = run!.leaderSeatId
      const scope = x.scope ?? inferScheduleScope({ ...x, leaderSeatId })
      if (scope === 'team' && caller && caller.seatId !== leaderSeatId)
        throw new Error('Only the team leader may create team-wide schedules')
      const ownerSeatId = scope === 'team' ? leaderSeatId : caller?.seatId ?? x.ownerSeatId ?? leaderSeatId
      const owner = seats.find(s => s.seatId === ownerSeatId && s.status === 'active') ?? unavailable()
      const sid = SessionId(owner.currentSessionId)
      const task = await this.scheduler().create(
        {
          title: x.title,
          prompt: x.prompt,
          timing: nativeTiming(x.timing),
          target: { kind: 'session', sessionId: sid },
        },
        sid,
      )
      try {
        await this.coordinator.schedules.register({
          runId: x.runId,
          ownerSeatId, scope, reportToParent: x.reportToParent,
          scheduleId: task.id,
        })
      } catch (error) {
        // A lost acknowledgment may follow a successful register. Roll back only an unchanged, unowned task.
        if (!(await this.coordinator.schedules.list(x.runId)).some((b) => b.scheduleId === task.id)) {
          const rollback = await this.scheduler().edit({
            id: task.id,
            action: 'delete',
            expectedUpdatedAt: task.updatedAt ?? null,
          })
          if ('code' in rollback)
            throw new AggregateError(
              [error, new Error(rollback.code)],
              'Schedule registration requires reconciliation: ' + task.id,
            )
          throw error
        }
      }
      this.emit('schedules', x.runId)
      return { ...scheduleRow(task), reportToParent: x.reportToParent ?? false }
    })
  }
  private async ownedSchedule(runId: string, id: string, ownerSeatId?: string) {
    const b = (await this.coordinator.schedules.list(runId)).find((b) => b.scheduleId === id) ?? unavailable()
    if (ownerSeatId !== undefined && b.ownerSeatId !== ownerSeatId) return unavailable()
    const s = await this.scheduler().view({ id: id as ScheduleId })
    if ('code' in s || s.target.kind !== 'session' || s.target.sessionId !== b.targetSessionId)
      return unavailable()
    return s
  }
  changeSchedule(x: Input<'changeTeamSchedule'>) {
    return this.ordered(x.runId, () => this.editSchedule(x))
  }
  private async editSchedule(
    x: Omit<Input<'changeTeamSchedule'>, 'expectedUpdatedAt'> & { expectedUpdatedAt?: string | null },
    caller?: RootBinding,
  ) {
    this.scheduleContext(x.runId, caller)
    const s = await this.ownedSchedule(x.runId, x.id, caller?.seatId)
    const updatedAt = s.updatedAt ?? null
    if (x.expectedUpdatedAt !== undefined && updatedAt !== x.expectedUpdatedAt) throw new Error('schedule_conflict')
    const key = { id: s.id, expectedUpdatedAt: updatedAt }
    const patch = {
      ...(x.title !== undefined && { title: x.title }),
      ...(x.prompt !== undefined && { prompt: x.prompt }),
      ...(x.timing && { timing: nativeTiming(x.timing) }),
    }
    // Even a reporting-only edit must pass the native revision check and advance updatedAt.
    if (x.reportToParent !== undefined && !Object.keys(patch).length) patch.title = s.title
    if ((x.action === 'update') !== !!Object.keys(patch).length) throw new Error('Invalid schedule edit')
    if (x.action === 'run') this.manualScheduleRuns.add(x.id)
    let result: Awaited<ReturnType<ReturnType<FederationRuntime['scheduler']>['run']>> | Awaited<ReturnType<ReturnType<FederationRuntime['scheduler']>['edit']>>
    try {
      result =
        x.action === 'run'
          ? await this.scheduler().run({ id: s.id }, new AbortController().signal)
          : await this.scheduler().edit(
              x.action === 'delete'
                ? { ...key, action: 'delete' }
                : {
                    ...key,
                    action: 'update',
                    patch: x.action === 'update' ? patch : { active: x.action === 'resume' },
                  },
            )
    } catch (error) {
      if (x.action === 'run') this.manualScheduleRuns.delete(x.id)
      throw error
    }
    if ('code' in result) {
      if (x.action === 'run') this.manualScheduleRuns.delete(x.id)
      throw new Error(result.code)
    }
    if (x.reportToParent !== undefined)
      await this.coordinator.schedules.setReporting({ runId: x.runId, scheduleId: x.id }, x.reportToParent)
    if (x.action === 'delete' || x.action === 'pause' || x.action === 'resume')
      await this.coordinator.schedules.syncStatus(
        x.runId,
        x.id,
        x.action === 'delete' ? 'ended' : x.action === 'pause' ? 'paused' : 'active',
      )
    this.emit('schedules', x.runId)
    return true
  }
  async history(x: Input<'teamScheduleHistory'>) {
    await this.ownedSchedule(x.runId, x.id)
    const ids = new Set(this.meta(x.runId).generations.map((g) => g.sessionId))
    const page = await this.scheduler().history({
      id: x.id as ScheduleId,
      limit: 30,
      before: x.before as ScheduleDeliveryHistoryRequest['before'],
    })
    if ('code' in page) throw new Error(page.code)
    return {
      records: page.records
        .filter((r) => ids.has(r.targetSessionId ?? ''))
        .map(({ messageId, deliveredAt, prompt }) => ({ messageId, deliveredAt, prompt })),
      nextBefore: page.nextBefore ?? null,
    }
  }
}
