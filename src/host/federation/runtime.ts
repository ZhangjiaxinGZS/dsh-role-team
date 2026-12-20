import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction'
import type {
  ScheduleCatalogEntry,
  ScheduleId,
  ScheduleDeliveryHistoryRequest,
} from '@deepseek-ai/dsh-schedule/client'
import { federationMethods } from '../../shared/federation-rpc.js'
import type { Input } from '../../shared/runtime.js'
import type { IndexRecord, LeaderPolicy, ModelChoice, Snapshot } from '../../shared/index.js'
import { snapshotContentFingerprint } from '../../shared/role-delta.js'
import { isDirectNoticeSource } from '../../shared/message-taxonomy.js'
import { inferScheduleScope, type ScheduleRow, type Timing } from '../../shared/schedules.js'
import { FederationError, type FederatedSeat, type TopologyDraft } from '../../shared/federation.js'
import { isolate, readToolRegistry, workspacePath } from '../isolation/index.js'
import { digest } from '../role-store/markdown.js'
import type { TeamRuntime } from '../team-runtime/index.js'
import { installMemoryLayering } from '../team-runtime/memory-layering.js'
import { installSeatTeamReview } from '../training/team-review.js'
import { FederationCoordinator } from './coordinator.js'
import { FederationMetadataStore, type FederationMetadata } from './meta.js'
import { FederationStore } from './store.js'
import { FederationSettlement } from './settlement.js'
import { IdleQuiescenceWatchdog } from './quiescence.js'
import { FederationTransport, isBufferedReport, nativeFederationHost, deliveryKey, rootBinding, sameRoot, type RootBinding } from './transport.js'
import { federatedToolEffect, installFederatedTools } from './tools.js'
import { installFederatedPrompt } from './prompt-sync.js'
import { projectNeighborhood, validateTopology } from './topology.js'
import { nativeScheduleAdapter } from './schedules.js'
import { ScopedBriefError } from './briefs.js'
import type { FederatedRuntimeView, FederatedTeamSnapshot, FederationChangeKind } from './types.js'

type Node = TopologyDraft['seats'][number]
type PermissionState = Pick<FederationMetadata['meta'], 'permissionPreset' | 'customPermission'>
const DEFAULT_PERMISSION = 'danger-full-access'
const now = () => new Date().toISOString()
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
  private readonly readOnlyDispatches = new WeakSet<SessionEvent>()
  private readonly metadata: FederationMetadataStore
  private readonly root: string
  private readonly mounts = new Map<string, Fiber>()
  private readonly modelWrites = new Map<string, Promise<void>>()
  private readonly roleSyncWrites = new Map<string, Promise<void>>()
  private readonly permissionWrites = new Set<Promise<void>>()
  private readonly leaderArchives = new Map<string, Promise<void>>()
  private readonly initializingPermissions = new Set<string>()
  private readonly syncingPermissions = new WeakSet<Agent['session']>()
  private readonly permissionChanges = new WeakMap<Agent['session'], number>()
  private permissionChangeOrder = 0
  private disposed = false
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
    this.transport = new FederationTransport(store, this.root, nativeFederationHost(this.ctx))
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
      localeOf: id => this.metadata.get(id)?.meta.locale,
      listBriefs: id => this.coordinator.briefs.list(id),
      onReconcileError: error => this.ctx.logger.warn(String(error)),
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
        const agent = this.ctx.get('agents')?.get(SessionId(parentSessionId))
        if (!agent) return false
        return agent.inbox.nextStep.some(m => !isParked(m)) || agent.inbox.nextTurn.length > 0
      },
      localeOf: runId => this.metadata.get(runId)?.meta.locale,
      wakeParent: (parent, isStillQuiescent, idleSeats, locale) =>
        this.transport.wakeIdleQuiescence(parent, isStillQuiescent, idleSeats, locale),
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

  private activity(id: string) {
    const seats = this.store.read(id).seats.filter((s) => s.status === 'active')
    const pending = this.pendingApprovalSessions()
    return {
      runningSeatIds: seats.filter((s) => this.team.native.isSeatRunning(s.currentSessionId)).map((s) => s.seatId),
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
        if (event.type === 'turn/end' || event.type === 'compaction/end') listener(session.id, true)
        if (event.type === 'turn/start' || event.type === 'compaction/start') listener(session.id, false)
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
  async detail(id: string) {
    const team = this.getTeam(id) ?? unavailable()
    const catalog = await this.refreshScheduleBindings(id)
    const [charter, briefs, rawSchedules, tasks] = await Promise.all([
      this.readCharter(id),
      this.listBriefs(id),
      this.coordinator.schedules.list(id),
      this.coordinator.tasks.read(id),
    ])
    const schedules = rawSchedules.map((row) => {
      const entry = catalog?.get(row.scheduleId)
      return entry
        ? { ...row, title: entry.title, prompt: entry.prompt, timingSummary: timingSummary(entry, team.meta.locale) }
        : row
    })
    const a = this.activity(id)
    return {
      ...team,
      charter,
      briefs,
      schedules,
      tasks,
      busySeatIds: [...new Set([...a.runningSeatIds, ...a.pendingApprovalSeatIds])],
      pendingApprovalSeatIds: a.pendingApprovalSeatIds,
      undoableOperationIds: [...this.meta(id).undoable],
      capabilities: { schedules: !!this.ctx.get('schedule') },
    }
  }
  private seatTitle(runId: string, memberName?: string) {
    const { locale, title } = this.meta(runId).meta
    return (memberName ?? (locale === 'en' ? 'Team' : '团队')) + ' · ' + title
  }
  private writeLiveTitle(agent: Agent, title: string) {
    const titles = this.ctx.get('sessionTitle')
    if (titles && titles.get(agent.session)?.title !== title) titles.rename(agent.session, title)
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
      if (team.meta.status === 'archived') {
        await this.reconcile(team.run.runId)
        continue
      }
      const root = team.seats.find((s) => s.seatId === team.run.leaderSeatId)!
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
    }
    this.recovered = true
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
    const calls = new WeakMap<object, Map<string, string>>()
    this.ctx.on('session/event', (session, e) => {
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
          return {
            seatId: s.seatId,
            adoptedRoleRev: snap?.publishedRevision ?? 0,
            pendingRoleRev: null,
            model: s.model ?? snap?.role.meta.defaultModel,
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
    for (const b of pending) {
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
      if (!before.some((s) => s.seatId === n.seatId)) {
        if (this.team.index.seats.get(n.seatId)) throw new Error('Seat ID already in use')
        if (n.roleId) await this.team.latest(n.roleId)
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
    const active = new Set(seats.filter((s) => s.status === 'active').map((s) => s.currentSessionId))
    const outdated = (g: { sessionId: string; archivedAt: string | null }) =>
      active.has(g.sessionId) !== (g.archivedAt === null)
    if (this.meta(id).generations.some(outdated))
      await this.metadata.edit(id, (d) => {
        for (const g of d.generations) if (outdated(g)) g.archivedAt = active.has(g.sessionId) ? null : now()
      })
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
      this.idle(x.runId)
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
        if (!own) this.idle(x.runId)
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
          updatedBy: 'user',
          expectedHash: row.hash,
          expectedBindingRevision: row.bindingRevision,
        })
        if (!brief.text) await this.reconcile(x.runId)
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
      adoptedRoleRev: rev,
      adoptedMemoryRev: rev,
      nativeAgentName: s.seatId,
      pendingRoleRev: config?.pendingRoleRev ?? null,
      pendingMemoryRev: config?.pendingRoleRev ?? null,
    }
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
          scope.on('session/event', (source, event) => {
            if (source !== session) return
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
            delegationState: async () => ({
              ...await this.settlement.delegationStateOf(caller),
              buffered: agent.inbox.nextStep.some(isBufferedReport),
            }),
            taskSummaryOf: async seatId => {
              const { tasks } = await this.coordinator.tasks.read(runId)
              const open = tasks.filter(task => task.status !== 'completed' &&
                (task.ownerSeatId === seatId || (task.needsHandoff && task.assignedBySeatId === seatId)))
              return open.length ? { open: open.length, handoff: open.filter(task => task.needsHandoff).length } : null
            },
            hasDirectParentReportAfter: async (turn, afterSeq) => (await this.transport.directReceipts(caller, turn))
              .some(r => r.relation === 'parent' && r.intent === 'report' && r.senderSeq > afterSeq),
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
    } catch (e) {
      await fiber.dispose()
      this.mounts.delete(agent.id)
      throw e
    }
    return true
  }
  async reattachLive() {
    for (const a of this.ctx.agents.list()) if (!this.mounts.has(a.id)) await this.attach(a)
  }
  async dispose() {
    this.disposed = true
    await this.quiescenceWatchdog.dispose()
    await Promise.allSettled(this.leaderArchives.values())
    const mounts = await Promise.allSettled([...this.mounts.values()].map((f) => f.dispose()))
    this.mounts.clear()
    await this.settlement.dispose()
    await Promise.allSettled(this.modelWrites.values())
    await Promise.allSettled(this.roleSyncWrites.values())
    await Promise.allSettled(this.permissionWrites)
    this.changes.removeAllListeners()
    const failures = mounts.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Failed to release federation mounts')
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
  private rememberModel(seat: FederatedSeat, sessionId: string, choice: ModelChoice) {
    const { runId, seatId } = seat
    const active = () => this.store.read(runId).seats.some(s =>
      s.seatId === seatId && s.currentSessionId === sessionId && s.status === 'active')
    const write = (this.modelWrites.get(seatId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const doc = this.metadata.get(runId)
      const current = doc?.configs.find(c => c.seatId === seatId)?.model
      if (!doc || doc.deleted || doc.meta.status !== 'active' || !active()) return
      if (current?.provider === choice.provider && current.model === choice.model &&
        current.reasoningEffort === choice.reasoningEffort) return
      await this.metadata.edit(runId, draft => {
        const config = draft.configs.find(c => c.seatId === seatId)
        if (config && !draft.deleted && draft.meta.status === 'active' && active()) config.model = choice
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
      await this.rememberModel(s, agent.id, x.selection)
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
      this.idle(x.runId)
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
  async interruptTeam(runId: string): Promise<{ interruptedSeatIds: string[]; interruptedCount: number }> {
    this.active(runId)
    const { seats } = this.store.read(runId)
    this.settlement.cancelRunTimers(runId)
    this.quiescenceWatchdog.cancelRun(runId)
    const targets: { seatId: string; agent: Agent; turn: number }[] = []
    for (const seat of seats) {
      if (seat.status !== 'active') continue
      const agent = this.ctx.agents.get(SessionId(seat.currentSessionId))
      if (agent?.status !== 'running') continue
      const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
      targets.push({
        seatId: seat.seatId,
        agent,
        turn: boundary.openTurnStartSeq !== null ? boundary.lastTurn : boundary.lastTurn + 1,
      })
    }
    this.settlement.suppressAbortedTurns(targets.map(({ agent, turn }) => ({ sessionId: agent.id, turn })))
    for (const { agent } of targets) {
      agent.cancel({ kind: 'user' })
    }
    const interruptedSeatIds = targets.map(t => t.seatId)
    return { interruptedSeatIds, interruptedCount: interruptedSeatIds.length }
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
  async archiveImpact(id: string) {
    return this.ctx.get('schedule') ? (await this.schedules(id)).filter((s) => s.status === 'active').length : 0
  }
  private async markTeamArchived(id: string) {
    this.settlement.cancelRunTimers(id)
    this.quiescenceWatchdog.cancelRun(id)
    await this.metadata.edit(id, d => {
      d.meta.status = 'archived'
      d.meta.updatedAt = now()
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
      for (const seat of unarchived) {
        const agent = this.ctx.agents.get(SessionId(seat.currentSessionId))
        if (agent?.status === 'running') agent.cancel({ kind: 'user' })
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
      for (const seat of unarchived)
        await this.ctx.workspaceRegistry.archiveSession(SessionId(seat.currentSessionId), { stopActivity: true })
      await this.markTeamArchived(id)
    })
    this.leaderArchives.set(id, pending)
    const finished = () => { this.leaderArchives.delete(id) }
    void pending.then(finished, finished)
    return pending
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
    const result =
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
    if ('code' in result) throw new Error(result.code)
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
