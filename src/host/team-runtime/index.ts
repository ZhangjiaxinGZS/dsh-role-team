import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { installMemoryLayering } from './memory-layering.js'
import { installAddMember } from './add-member.js'
import { digest } from '../role-store/markdown.js'
import {
  permissionPresetId,
  resolveSeatModelSource,
  roleNameKey,
  sameModelChoice,
  type IndexRecord,
  type ModelChoice,
  type ModelSource,
  type Snapshot,
} from '../../shared/index.js'
import { runtimeMethods, type Input } from '../../shared/runtime.js'
import { RoleStore } from '../role-store/index.js'
import { generationKey, type Index } from '../storage/index.js'
import { isolate, workspacePath, installRolePrompt } from '../isolation/index.js'
import { TrainingRuntime } from '../training/index.js'
import { installSeatTeamReview } from '../training/team-review.js'
import { replaceSeat } from '../seat-reset/index.js'
import { NativeTeam } from './native.js'

import { trackBriefProgress } from './brief-progress.js'
import { policyNotice } from './policy.js'
import { installRetryReminder } from './retry.js'
import { TeamBriefs, briefContents, briefNotice } from './briefs.js'
import { dispatchDeliveryRule, specialistInitiative } from '../../shared/policy.js'
import { removedNotice, seatAddress } from './roster.js'
import { installInterrupt } from './interrupt.js'
import { TeamSchedules } from './schedules.js'
import type { FederatedRuntimeView } from '../federation/types.js'

export type Seat = IndexRecord<'team_seats'>

type SeatSnapshot = Pick<Snapshot, 'role' | 'memories' | 'publishedRevision' | 'sourceHash'> & { roleId: string | null }

function blankSnapshot(row: Pick<Seat, 'displayName' | 'seatId'>): SeatSnapshot {
  return { roleId: null, publishedRevision: 0, sourceHash: digest(''), memories: [],
    role: { meta: { id: row.seatId, name: row.displayName }, body: '' } }
}

function survivesCompaction(
  events: readonly SessionEvent[],
  newlyShadowed: ReadonlySet<number>,
  range: { start: number; end: number } | undefined,
  kind: 'team-brief' | 'team-policy',
  seenHash: string | null | undefined,
): boolean {
  if (seenHash == null || newlyShadowed.size === 0) return true
  const allShadowed = new Set<number>(newlyShadowed)
  for (const e of events) {
    if (e.type === 'compaction/summary') {
      for (const s of e.data.shadowedSeqs) allShadowed.add(s)
    }
  }
  const hasLiveNotice = events.some(
    (e) =>
      !allShadowed.has(e.seq) &&
      e.type === 'user/message' &&
      ((kind === 'team-brief' && e.data.source.kind === 'team-brief' && e.data.source.briefHash === seenHash) ||
        (kind === 'team-policy' && e.data.source.kind === 'team-policy' && e.data.source.policyHash === seenHash)),
  )
  if (hasLiveNotice) return true
  const lo = range ? Math.min(range.start, range.end) : Number.POSITIVE_INFINITY
  const hi = range ? Math.max(range.start, range.end) : Number.NEGATIVE_INFINITY
  const inCompactedSpan = (seq: number) => newlyShadowed.has(seq) || (seq >= lo && seq <= hi)
  const touchedRelevant = events.some((e) => {
    if (!inCompactedSpan(e.seq)) return false
    if (e.type === 'user/message' && e.data.source.kind === kind) return true
    if (kind === 'team-brief') {
      if (e.type === 'tool/call' && e.data.name === 'update_team_brief') return true
      if (
        e.type === 'tool/ptc-dispatch-start' &&
        typeof e.data === 'object' &&
        e.data !== null &&
        'name' in e.data &&
        e.data.name === 'update_team_brief'
      )
        return true
    }
    return false
  })
  return !touchedRelevant
}

export class TeamRuntime {
  readonly briefs = new TeamBriefs(this)
  readonly schedules = new TeamSchedules(this)
  readonly training: TrainingRuntime
  federation?: FederatedRuntimeView
  private readonly queue = new Map<string, Promise<unknown>>()
  private readonly restoringModel = new Set<string>()
  private readonly cache = new Map<string, Snapshot>()
  private readonly attachments = new Map<SessionId, Fiber>()
  private disposed = false
  private disposing?: Promise<void>
  constructor(
    readonly index: Index,
    readonly roles: RoleStore,
    readonly native: NativeTeam,
  ) {
    this.training = new TrainingRuntime(index, roles, native)
  }
  dispose() {
    return (this.disposing ??= (async () => {
      this.disposed = true
      const detachAll = async () => {
        const fibers = [...this.attachments.values()]
        this.attachments.clear()
        await Promise.all(fibers.map((fiber) => fiber.dispose()))
      }
      await detachAll()
      while (this.queue.size) {
        await Promise.allSettled([...this.queue.values()])
      }
      await detachAll()
    })())
  }
  private async mountScoped(agent: Agent, setup: (scope: Context) => void | Promise<void>) {
    if (this.disposed || this.attachments.has(agent.id)) return
    let settled = false
    const fiber = agent.ctx.plugin(async (scope) => {
      scope.effect(() => () => {
        if (this.attachments.get(agent.id) === fiber) this.attachments.delete(agent.id)
      })
      await setup(scope)
    })
    this.attachments.set(agent.id, fiber)
    try {
      await fiber
      if (this.disposed) return
      settled = true
    } finally {
      if (!settled) {
        if (this.attachments.get(agent.id) === fiber) this.attachments.delete(agent.id)
        await fiber.dispose()
      }
    }
  }
  async ordered<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queue.get(key)
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(work)
    this.queue.set(key, task)
    try {
      return await task
    } finally {
      if (this.queue.get(key) === task) this.queue.delete(key)
    }
  }
  async snapshot(id: string, rev: number) {
    const key = id + '/' + rev
    if (!this.cache.has(key)) this.cache.set(key, await this.roles.readSnapshot(id, rev))
    return this.cache.get(key)!
  }
  async resolveSeatSnapshot(row: Seat, revision = row.adoptedRoleRev): Promise<SeatSnapshot> {
    return row.roleId === null ? blankSnapshot(row) : this.snapshot(row.roleId, revision)
  }
  async latest(roleId: string) {
    const rev = (await this.roles.listRoles()).find((r) => r.roleId === roleId)?.publishedRevision
    if (!rev) throw new Error('Role has no published snapshot')
    return this.snapshot(roleId, rev)
  }
  seat(id: string) {
    const row = this.index.seats.get(id)
    if (!row) throw new Error('Seat not found')
    return row
  }
  getTeam(runId: string) {
    const run = this.index.runs.get(runId)
    if (!run) throw new Error('Team not found')
    // The stored displayName is the seat's historical fallback. Resolve labels on read
    // so a new publication is visible without rewriting seat or generation records.
    const seats = this.index.seats.list().filter(s => s.runId === runId).map(s => {
      const meta = s.roleId ? this.roles.published(s.roleId)?.role.meta : undefined
      return {
        ...s,
        displayName: meta?.name ?? s.displayName,
        modelSource: resolveSeatModelSource(s.modelSource, s.selection, s.roleId, meta?.defaultModel),
      }
    })
    const reserved = new Set(seats.map(s => roleNameKey(s.displayName)))
    const counts = new Map<string, number>()
    for (const seat of seats) {
      const base = seat.displayName
      const key = roleNameKey(base)
      let number = (counts.get(key) ?? 0) + 1
      if (number > 1) {
        // A separate role can already own a numbered name such as “Editor 2”.
        while (reserved.has(roleNameKey(base + ' ' + number))) number++
        seat.displayName = base + ' ' + number
      }
      counts.set(key, number)
    }
    return { run, seats }
  }
  active(runId: string) {
    const { run } = this.getTeam(runId)
    if (run.status !== 'active') throw new Error('Team is not active')
    return run
  }
  mentionRoster(runId: string, selfSeatId?: string) {
    const { seats } = this.getTeam(runId)
    const members = seats.filter(s => s.status === 'active' && !s.removing && (!s.joining || s.seatId === selfSeatId)).map(s => {
      const role = s.roleId ? this.roles.published(s.roleId) ?? this.cache.get(s.roleId + '/' + s.adoptedRoleRev) : undefined
      return { seatId: s.seatId, name: s.displayName, duty: role?.role.meta.summary ?? '',
        address: seatAddress(seats, s), leader: !s.parentSeatId }
    })
    return { runId, members }
  }
  nativeName(parentId: string, label: string, roleId: string | null) {
    const used = new Set(
      this.index.seats
        .list()
        .filter((s) => s.parentSeatId === parentId)
        .flatMap((s) =>
          this.index.generations
            .list()
            .filter((g) => g.seatId === s.seatId)
            .map((g) => g.nativeAgentName),
        ),
    )
    const slug = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
    let base = slug(label) || slug(roleId ?? 'member')
    if (/^role-[a-f0-9]{10}$/.test(base)) base = 'member'
    if (!/^[a-z]/.test(base) || base === 'lead') base = 'member-' + base
    base = base.slice(0, 26)
    let name = base
    for (let i = 2; used.has(name); i++) name = base + '-' + i
    return name
  }
  async selectSeatModel(input: Input<'selectSeatModel'>) {
    return this.ordered(this.seat(input.seatId).runId, async () => {
      const s = this.seat(input.seatId)
      this.active(s.runId)
      if (
        !s.parentSeatId ||
        s.status !== 'active' ||
        s.joining ||
        s.removing ||
        s.currentGeneration !== input.generation
      )
        throw new Error('Seat generation is unavailable')
      const choice = input.selection
      const entry = (await this.native.models()).find(
        (m) => m.provider === choice.provider && m.model === choice.model,
      )
      if (
        !entry ||
        (choice.reasoningEffort && !entry.efforts.some((e) => e.id === choice.reasoningEffort))
      )
        throw new Error('Model or reasoning effort is unavailable')
      await this.native.ctx.llm.resolveCallConfig(
        choice as Parameters<typeof this.native.ctx.llm.resolveCallConfig>[0],
      )
      const source: ModelSource = input.source ?? 'override'
      const updated = await this.index.seats.update(s.seatId, (row) => ({ ...row, selection: choice, modelSource: source }))
      const live = this.native.ctx.agents.get(s.currentSessionId as SessionId)
      if (live) this.native.select(live, choice)
      if (s.roleId) await this.remember(s.roleId, choice)
      return updated
    })
  }
  private async remember(roleId: string, selection: ModelChoice) {
    if (!this.roles.published(roleId)?.role.meta.defaultModel)
      return this.ordered('model/' + roleId, () => this.index.models.put({ roleId, selection }))
  }
  private async restoreModel(agent: Agent, roleId: string | null, defaultModel?: ModelChoice, selected?: ModelChoice) {
    if (roleId) await this.queue.get('model/' + roleId)
    const choice = selected ?? (!agent.session.firstLiveSeq ? defaultModel ?? (roleId ? this.index.models.get(roleId)?.selection : undefined) : undefined)
    if (!choice) return
    this.restoringModel.add(agent.id)
    try {
      this.native.select(agent, choice)
    } finally {
      this.restoringModel.delete(agent.id)
    }
  }
  private readonly syncingLeaderTitles = new Set<string>()
  private readonly archivingRuns = new Set<string>()
  private readonly unarchivingRuns = new Set<string>()
  observeSessions() {
    const { ctx } = this.native
    ctx.on('workspace/session-archived', ({ sessionId }) => {
      const run = this.index.runs.list().find(r => r.rootSessionId === sessionId && r.status === 'active')
      if (!run) return
      this.archivingRuns.add(run.runId)
      // The registry emits inside its own write queue. Admit follow-up work without waiting on it.
      void this.ordered(run.runId, async () => {
        if (this.index.runs.get(run.runId)?.status === 'active' && this.native.isArchived(sessionId))
          await this.finishArchive(run.runId)
      })
        .catch(error => ctx.logger.warn(`Could not sync archived team ${run.runId}: ${String(error)}`))
        .finally(() => { this.archivingRuns.delete(run.runId) })
    })
    ctx.on('workspace/session-unarchiving', ({ sessionId }) => {
      const run = this.index.runs.list().find(
        r => r.rootSessionId === sessionId && (r.status === 'archived' || this.archivingRuns.has(r.runId)),
      )
      if (!run || this.unarchivingRuns.has(run.runId)) return
      // Schedule outside the workspace write queue so unarchiving sibling seats never deadlocks.
      queueMicrotask(() => {
        void this.unarchiveTeam(run.runId).catch(error =>
          ctx.logger.warn(`Could not sync unarchived team ${run.runId}: ${String(error)}`),
        )
      })
    })
    ctx.on('session/event', (session, event) => {
      if (!session.id.startsWith('rt-')) return
      if (
        event.type === 'session/title' &&
        event.data.source?.kind === 'user' &&
        !this.native.isSyncingTitle(session.id) &&
        !this.syncingLeaderTitles.has(session.id)
      ) {
        const run = this.index.runs.list().find(r => r.rootSessionId === session.id)
        if (run) {
          const nextTitle = event.data.title.trim().replace(/^(?:团队|Team)\s*·\s*/u, '').trim()
          if (nextTitle && nextTitle.length <= 160 && nextTitle !== run.title) {
            this.syncingLeaderTitles.add(session.id)
            void this.renameTeam({ runId: run.runId, title: nextTitle })
              .catch(error => ctx.logger.warn(`Could not sync renamed team ${run.runId}: ${String(error)}`))
              .finally(() => { this.syncingLeaderTitles.delete(session.id) })
          }
        }
        return
      }
      const source = event.type === 'user/message' ? event.data.source : undefined
      if (source?.kind === 'team-roster') {
        const g = this.index.generations.list().find(g => g.sessionId === session.id)
        if (g) void this.ordered('seen/' + session.id, () => this.index.generations.update(
          generationKey(g.seatId, g.generation), row => ({
            ...row,
            seenRemovedIds: [...new Set([...(row.seenRemovedIds ?? []), ...source.removedSeatIds])],
          }),
        )).catch(e => ctx.logger.warn(String(e)))
        return
      }
      if (event.type === 'compaction/summary') {
        const g = this.index.generations.list().find(g => g.sessionId === session.id)
        if (g) {
          const events = session.ownEvents()
          const newlyShadowed = new Set<number>(event.data.shadowedSeqs)
          const range = event.data.shadowedRange
          void this.ordered('seen/' + session.id, () => this.index.generations.update(
            generationKey(g.seatId, g.generation), row => {
              const keepBrief = survivesCompaction(events, newlyShadowed, range, 'team-brief', row.seenBriefHash)
              const keepPolicy = survivesCompaction(events, newlyShadowed, range, 'team-policy', row.seenPolicyHash)
              if (keepBrief && keepPolicy) return row
              return {
                ...row,
                ...(keepBrief ? {} : { seenBriefHash: null }),
                ...(keepPolicy ? {} : { seenPolicyHash: null }),
              }
            },
          )).catch(e => ctx.logger.warn(String(e)))
        }
        return
      }
      if (source?.kind === 'team-brief' || source?.kind === 'team-policy') {
        const seen = source.kind === 'team-brief' ? { seenBriefHash: source.briefHash }
          : { seenPolicyHash: source.policyHash }
        const g = this.index.generations.list().find(g => g.sessionId === session.id)
        if (g) void this.ordered('seen/' + session.id, () => this.index.generations.update(
          generationKey(g.seatId, g.generation), row => ({ ...row, ...seen }),
        )).catch(e => ctx.logger.warn(String(e)))
        return
      }
      if (event.type === 'model/selection' || event.type === 'request/header') {
        if (this.restoringModel.has(session.id)) return
        const seat = this.index.seats.list().find(s => s.currentSessionId === session.id && s.status === 'active')
        const roleId = seat?.roleId ?? this.index.training.list().find(t => t.sessionId === session.id)?.roleId
        const config = event.type === 'model/selection' ? event.data : event.data.header.config
        const choice = {
          provider: config.provider,
          model: config.model,
          reasoningEffort:
            event.type === 'request/header' && event.data.header.adapterDefaults?.reasoningEffort
              ? undefined
              : config.reasoningEffort,
        }
        if (seat?.roleId === null) {
          const fromHeader = event.type === 'request/header'
          if (fromHeader && seat.selection) return
          void this.ordered(seat.runId, async () => {
            const current = this.index.seats.get(seat.seatId)
            if (current?.roleId !== null || current.currentSessionId !== session.id ||
                current.status !== 'active' || (fromHeader && current.selection)) return
            await this.index.seats.update(seat.seatId, row => ({ ...row, selection: choice }))
          }).catch(e => ctx.logger.warn(String(e)))
        } else if (roleId && !(event.type === 'request/header' && this.index.models.get(roleId))) {
          void this.remember(roleId, choice).catch(e => ctx.logger.warn(String(e)))
        }
      }
      if (!['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) return
      const seat = this.index.seats.list().find((s) => s.currentSessionId === session.id)
      if (!seat) return
      // Read after all knob events in the switch have committed, including direct custom changes.
      queueMicrotask(() => {
        if (this.disposed) return
        const { run, seats } = this.getTeam(seat.runId)
        if (!seat.parentSeatId) {
          void this.ordered('permission/' + run.runId, async () => {
            const effective = ctx.get('permissionPresets')?.current(session)
            if (effective && effective !== this.index.runs.get(run.runId)?.permissionPreset)
              await this.index.runs.update(run.runId, row => ({ ...row, permissionPreset: effective }))
          }).catch(e => ctx.logger.warn(String(e)))
        }
        for (const s of seats.filter((s) => s.parentSeatId && s.status === 'active')) {
          const live = ctx.agents.get(s.currentSessionId as SessionId)
          if (live) {
            try {
              this.native.followPermission(run.rootSessionId, live, run.permissionPreset)
            } catch (e) {
              ctx.logger.warn(String(e))
            }
          }
        }
      })
    })
  }
  private async reserve(
    runId: string,
    parentSeatId: string | null,
    snap: SeatSnapshot,
    { seatId, sessionId = 'rt-child-' + randomUUID(), displayName, selection, modelSource }:
      { seatId: string; sessionId?: string; displayName?: string; selection?: ModelChoice; modelSource?: ModelSource },
  ) {
    const seat: Seat = {
      seatId,
      runId,
      parentSeatId,
      roleId: snap.roleId,
      ...(selection && { selection }),
      ...(modelSource && { modelSource }),
      displayName: displayName ?? snap.role.meta.name,
      currentGeneration: 1,
      currentSessionId: sessionId,
      nativeAgentName: parentSeatId
        ? this.nativeName(parentSeatId, displayName ?? snap.role.meta.name, snap.roleId)
        : 'lead',
      adoptedRoleRev: snap.publishedRevision,
      adoptedMemoryRev: snap.publishedRevision,
      pendingRoleRev: null,
      pendingMemoryRev: null,
      status: 'active',
      ...(parentSeatId ? { joining: true as const } : {}),
    }
    await this.index.generations.put({
      seatId,
      generation: 1,
      sessionId,
      nativeAgentName: seat.nativeAgentName,
      roleSnapshotHash: snap.sourceHash,
      memoryIds: snap.memories.map((m) => m.meta.id),
      seenBriefHash: null,
      seenPolicyHash: null,
      handoffNote: null,
      archivedAt: null,
    })
    await this.index.seats.put(seat)
    return seat
  }
  async createTeam(input: Input<'createTeam'>) {
    const parsed = runtimeMethods.createTeam[0].parse(input)
    const cwd = await workspacePath(parsed.workspaceCwd, this.roles.root)
    const snap = await this.latest(parsed.roleId)
    if (parsed.model)
      await this.native.ctx.llm.resolveCallConfig(
        parsed.model as Parameters<typeof this.native.ctx.llm.resolveCallConfig>[0],
      )
    const runId = randomUUID(),
      seatId = randomUUID(),
      rootSessionId = 'rt-root-' + randomUUID()
    await this.index.runs.put({
      runId,
      title: parsed.title,
      locale: parsed.locale,
      agentPreset: parsed.agentPreset,
      ...(parsed.leaderPolicy && { leaderPolicy: parsed.leaderPolicy }),
      workspaceCwd: cwd,
      rootSessionId,
      leaderSeatId: seatId,
      status: 'creating',
      createdAt: new Date().toISOString(),
    })
    try {
      const roleDefault = snap.role.meta.defaultModel
      const modelSource: ModelSource =
        !parsed.model || (roleDefault !== undefined && sameModelChoice(parsed.model, roleDefault))
          ? 'role-default'
          : 'override'
      await this.reserve(runId, null, snap, {
        seatId,
        sessionId: rootSessionId,
        ...(parsed.model && { selection: parsed.model }),
        modelSource,
      })
      await this.native.create(rootSessionId, cwd, parsed.agentPreset)
      await this.native.enable(rootSessionId)
      const run = await this.index.runs.update(runId, (run) => ({ ...run, status: 'active' }))
      await this.native.syncLeaderTitle(run)
      await this.native.attachLeader(run)
      return this.getTeam(runId)
    } catch (error) {
      await this.index.runs.update(runId, (run) => ({ ...run, status: 'failed' }))
      throw error
    }
  }
  renameTeam({ runId, title }: Input<'renameTeam'>) {
    return this.ordered(runId, async () => {
      const run = await this.index.runs.update(runId, row => ({ ...row, title }))
      await this.native.syncLeaderTitle(run)
      return run
    })
  }
  private currentModel(seat: Seat) {
    const live = this.native.ctx.agents.get(seat.currentSessionId as SessionId)
    const config = live?.session.requestHeader()?.config ?? seat.selection ?? live?.model.current()
    if (config) return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
    return seat.roleId ? this.roles.published(seat.roleId)?.role.meta.defaultModel ?? this.index.models.get(seat.roleId)?.selection : undefined
  }
  renameSeat(input: Input<'renameSeat'>) {
    const { runId, seatId, displayName } = runtimeMethods.renameSeat[0].parse(input)
    return this.ordered(runId, async () => {
      this.active(runId)
      const s = this.seat(seatId)
      if (s.runId !== runId || s.roleId !== null || s.status !== 'active' || s.joining || s.removing)
        throw new Error('Only active temporary seats in this team can be renamed')
      return this.index.seats.update(seatId, row => ({ ...row, displayName }))
    })
  }
  promoteSeat(input: Input<'promoteSeat'>) {
    const { runId, seatId, name } = runtimeMethods.promoteSeat[0].parse(input)
    return this.ordered(runId, async () => {
      const { run } = this.getTeam(runId)
      const s = this.seat(seatId)
      if (s.runId !== runId || s.roleId !== null || (run.status !== 'archived' &&
          (run.status !== 'active' || s.joining || s.removing)))
        throw new Error('Temporary seat unavailable')
      const finalName = name || s.displayName
      const leader = this.seat(run.leaderSeatId)
      const liveLeader = this.native.ctx.agents.get(run.rootSessionId as SessionId)
      const permission = permissionPresetId.safeParse((liveLeader &&
        this.native.ctx.get('permissionPresets')?.current(liveLeader.session)) ?? run.permissionPreset)
      const result = await this.roles.createRole(finalName, undefined, {
        defaultModel: s.selection ?? this.currentModel(s) ?? this.currentModel(leader),
        defaultPermission: permission.data,
      })
      if (!result.ok) throw new Error(result.code === 'invalid' ? result.error.message : 'Role creation conflict')
      try {
        if (result.status.error || result.status.publishedRevision !== 1) throw new Error(result.status.error?.message ?? 'Role was not published')
        // A live seat must keep its adopted snapshot even if the user retires the role before its next turn.
        await this.snapshot(result.status.roleId, 1)
        return await this.index.seats.update(seatId, row => ({ ...row, roleId: result.status.roleId,
          displayName: finalName, ...(row.reset && { reset: { ...row.reset, revision: 1 } }),
          adoptedRoleRev: 1, adoptedMemoryRev: 1, pendingRoleRev: null, pendingMemoryRev: null }))
      } catch (error) {
        this.cache.delete(result.status.roleId + '/1')
        const rollback = await this.roles.retireRole({ roleId: result.status.roleId, expectedHash: result.hash })
        if (!rollback.ok) throw new Error('Promotion failed and the newly created role changed before rollback', { cause: error })
        throw error
      }
    })
  }
  addMember(input: Input<'addMember'>) {
    return this.joinMember(input)
  }
  addTemporaryMember(runId: string, displayName: string, model?: ModelChoice) {
    return this.joinMember({ runId, roleId: null, displayName, model })
  }
  private joinMember(input: Input<'addMember'> | { runId: string; roleId: null; displayName: string; parentSeatId?: undefined; model?: ModelChoice }) {
    return this.ordered(input.runId, async () => {
      const run = this.active(input.runId)
      const parent = this.seat(input.parentSeatId ?? run.leaderSeatId)
      if (parent.runId !== run.runId || parent.status !== 'active' || parent.removing)
        throw new Error('Select an active parent in this team')
      const seatId = randomUUID()
      const snap = input.roleId === null ? blankSnapshot({ seatId, displayName: input.displayName }) : await this.latest(input.roleId)
      if (input.model) await this.native.ctx.llm.resolveCallConfig(input.model as Parameters<typeof this.native.ctx.llm.resolveCallConfig>[0])
      const selection = input.model ?? (input.roleId === null ? this.currentModel(parent) : undefined)
      const roleDefault = snap.role.meta.defaultModel
      const modelSource: ModelSource =
        !input.model || (roleDefault !== undefined && sameModelChoice(input.model, roleDefault))
          ? 'role-default'
          : 'override'
      const seat = await this.reserve(run.runId, parent.seatId, snap, {
        seatId,
        displayName: input.displayName,
        selection,
        modelSource,
      })
      try {
        await this.native.spawn(
          run.rootSessionId,
          parent.currentSessionId,
          seat.currentSessionId,
          seat.nativeAgentName,
          seat.displayName,
          run.locale,
        )
      } catch (error) {
        await this.index.seats.update(seat.seatId, (s) => ({ ...s, status: 'archived' }))
        throw error
      }
      return this.finishJoin(seat)
    })
  }
  removeMember(input: Input<'removeMember'>) {
    return this.ordered(input.runId, async () => {
      const run = this.active(input.runId)
      const english = run.locale === 'en'
      const seat = this.seat(input.seatId)
      if (seat.runId !== run.runId) throw new Error('Seat does not belong to this team')
      if (seat.status === 'archived' && seat.removedAt && seat.currentGeneration === input.generation)
        return seat
      if (!seat.parentSeatId || seat.seatId === run.leaderSeatId)
        throw new Error(
          english
            ? 'The lead owns the team root and cannot be removed.'
            : '队长负责团队根会话，无法移出团队。',
        )
      if (seat.currentGeneration !== input.generation || seat.status !== 'active' || seat.joining)
        throw new Error('Seat generation is unavailable')
      if (this.index.seats.list().some((s) => s.parentSeatId === seat.seatId && s.status !== 'archived'))
        throw new Error(
          english
            ? 'This member still has active reports. Remove their reports first.'
            : '该成员名下仍有活跃下属，请先移出下属后再操作。',
        )
      const runningMessage = english
        ? 'This member is running or has active subagents. Wait until it stops before removing.'
        : '该成员正在运行或仍有活跃子智能体，请等待其停止后再移出。'
      const alreadyArchived = this.native.isArchived(seat.currentSessionId)
      if (!alreadyArchived && this.native.isSeatRunning(seat.currentSessionId))
        throw new Error(runningMessage)
      if (!alreadyArchived) {
        const unfinished = await this.native.unfinishedTasks(run.rootSessionId, seat.currentSessionId)
        if (unfinished > 0)
          throw new Error(
            english
              ? `This member still has ${unfinished} unfinished tasks. Complete or reassign them before removing.`
              : `该成员名下还有 ${unfinished} 项未完成任务，请先完成或改派后再移出。`,
          )
      }
      const startedAt = seat.removing?.startedAt ?? new Date().toISOString()
      const marked = seat.removing
        ? seat
        : await this.index.seats.update(seat.seatId, (row) => {
            if (row.status !== 'active' || row.joining || row.currentGeneration !== input.generation)
              throw new Error('Seat generation is unavailable')
            return { ...row, removing: { startedAt } }
          })
      try {
        await this.native.archiveIfIdle(marked.currentSessionId)
      } catch (error) {
        if (!this.native.isArchived(marked.currentSessionId)) {
          await this.index.seats.update(marked.seatId, ({ removing, ...row }) => row)
        }
        if (error instanceof Error && error.name === 'WorkspaceActiveSessionError')
          throw new Error(runningMessage)
        throw error
      }
      const resolved = this.getTeam(run.runId).seats.find((s) => s.seatId === marked.seatId) ?? marked
      return this.finishRemove(resolved, startedAt)
    })
  }
  private async finishRemove(seat: Seat, removedAt: string) {
    await this.index.generations.update(generationKey(seat.seatId, seat.currentGeneration), (g) => ({
      ...g,
      archivedAt: g.archivedAt ?? removedAt,
    }))
    const removed = await this.index.seats.update(seat.seatId, ({ removing, ...row }) => ({
      ...row,
      status: 'archived' as const,
      removedAt: row.removedAt ?? removedAt,
    }))
    this.notifyRunningRemoved(removed.runId)
    return removed
  }
  private removedMembers(runId: string) {
    const { seats } = this.getTeam(runId)
    return seats
      .filter((s) => s.status === 'archived' && s.removedAt)
      .map((s) => ({ seatId: s.seatId, displayName: s.displayName, address: seatAddress(seats, s) }))
  }
  private notifyRunningRemoved(runId: string) {
    const { ctx } = this.native
    const agents = ctx.get('agents')
    if (!agents) return
    const { run, seats } = this.getTeam(runId)
    if (run.status !== 'active') return
    const removed = this.removedMembers(runId)
    if (!removed.length) return
    for (const seat of seats) {
      if (seat.status !== 'active' || seat.joining || seat.removing) continue
      const agent = agents.get(seat.currentSessionId as SessionId)
      if (
        agent?.status !== 'running' ||
        !agent.session.requestHeader() ||
        agent.inbox.nextStep.some((message) => message.source.kind === 'team-roster')
      )
        continue
      const gen = this.index.generations.get(generationKey(seat.seatId, seat.currentGeneration))
      const seen = new Set(gen?.seenRemovedIds ?? [])
      const unseen = removed.filter((m) => !seen.has(m.seatId))
      if (!unseen.length) continue
      try {
        agent.inject(removedNotice(unseen, run.locale === 'en'))
      } catch (error) {
        ctx.logger.warn('Could not deliver roster update to ' + seat.currentSessionId + ': ' + String(error))
      }
    }
  }
  private finishJoin(seat: Seat) {
    return this.index.seats.update(seat.seatId, ({ joining, ...row }) => row)
  }
  /** Restore interrupted creation intents before the next UI operation addresses their seats. */
  async recover() {
    const trainings = this.index.training.list()
    await Promise.all(
      [...new Set(trainings.map((row) => row.roleId))].map((roleId) =>
        this.native.recoverOnStartup('training recovery for ' + roleId, () =>
          this.ordered('training/' + roleId, () => this.training.recover(roleId))),
      ),
    )
    for (const run of this.index.runs.list()) {
      if (run.status === 'deleting') {
        await this.deleteTeam(run.runId)
        continue
      }
      if (run.status === 'creating') {
        const leader = this.index.seats.get(run.leaderSeatId)
        if (!leader) {
          await this.index.runs.update(run.runId, (r) => ({ ...r, status: 'failed' }))
          continue
        }
        await this.native.recoverOnStartup('creating team ' + run.rootSessionId, async () => {
          if (!(await this.native.exists(run.rootSessionId)))
            await this.native.create(run.rootSessionId, run.workspaceCwd, run.agentPreset)
          await this.native.enable(run.rootSessionId)
          await this.index.runs.update(run.runId, (r) => ({ ...r, status: 'active' }))
        })
      }
      if (this.index.runs.get(run.runId)?.status !== 'active') continue
      if (
        this.native.ctx.workspaceRegistry.archivedSessionIds.includes(run.rootSessionId as SessionId)
      ) {
        await this.native.recoverOnStartup('archiving team ' + run.rootSessionId, () => this.archiveTeam(run.runId))
        continue
      }
      await this.native.attachLeader(run)
      await this.native.syncLeaderTitle(run, true)
      for (const pending of this.getTeam(run.runId).seats.filter(s => s.joining && s.status === 'active')) {
        await this.ordered(run.runId, async () => {
          const seat = this.index.seats.get(pending.seatId)
          if (!seat?.joining || seat.status !== 'active') return
          // spawn validates the native membership and reuses an already-admitted child.
          const parent = seat.parentSeatId && this.index.seats.get(seat.parentSeatId)
          if (!parent || parent.runId !== run.runId) {
            this.native.ctx.logger.warn('Skipping orphan joining seat ' + seat.seatId + ' in team ' + run.runId)
            return
          }
          await this.native.recoverOnStartup('joining seat ' + seat.currentSessionId, async () => {
            await this.native.spawn(
              run.rootSessionId,
              parent.currentSessionId,
              seat.currentSessionId,
              seat.nativeAgentName,
              seat.displayName,
              run.locale,
            )
            await this.finishJoin(seat)
          })
        })
      }
      for (const pending of this.getTeam(run.runId).seats.filter((s) => s.removing && s.status === 'active')) {
        await this.ordered(run.runId, async () => {
          const seat = this.index.seats.get(pending.seatId)
          if (!seat?.removing || seat.status !== 'active') return
          if (this.native.isArchived(seat.currentSessionId)) {
            const resolved = this.getTeam(run.runId).seats.find((s) => s.seatId === seat.seatId) ?? seat
            await this.finishRemove(resolved, seat.removing.startedAt)
          } else {
            await this.index.seats.update(seat.seatId, ({ removing, ...row }) => row)
          }
        })
      }
    }
  }
  deleteTeam(runId: string) {
    return this.ordered(runId, async () => {
      const run = this.index.runs.get(runId)
      if (!run) return false
      if (run.status !== 'archived' && run.status !== 'deleting')
        throw new Error('Only archived teams can be deleted')
      if (run.status === 'archived')
        await this.index.runs.update(runId, (r) => ({ ...r, status: 'deleting' }))
      // Registry membership survives archival. Use the stored identity even if the directory is gone.
      const seats = this.index.seats.list().filter((s) => s.runId === runId)
      const ids = new Set(seats.map((s) => s.seatId))
      const sessionIds = new Set<string>([run.rootSessionId])
      for (const seat of seats) sessionIds.add(seat.currentSessionId)
      for (const g of this.index.generations.list()) {
        if (ids.has(g.seatId)) sessionIds.add(g.sessionId)
      }
      await this.native.purgeSessions(sessionIds, run.workspaceCwd)
      // Keep seat ownership until every generation has been removed. Recovery
      // can repeat these deletes after a failure at any table boundary.
      for (const g of this.index.generations.list()) {
        if (ids.has(g.seatId)) await this.index.generations.delete(generationKey(g.seatId, g.generation))
      }
      for (const seat of seats) await this.index.seats.delete(seat.seatId)
      for (const link of this.index.schedules.list()) {
        if (link.runId === runId) await this.index.schedules.delete(link.scheduleId)
      }
      await this.briefs.remove(runId)
      return this.index.runs.delete(runId)
    })
  }
  async interruptTeam(runId: string): Promise<{ interruptedSeatIds: string[]; interruptedCount: number }> {
    const { run, seats } = this.getTeam(runId)
    if (run.status !== 'active') throw new Error('Team is not active')
    const interruptedSeatIds: string[] = []
    const activeSeats = seats.filter(s => s.status === 'active')
    const seatBySession = new Map<string, string>(activeSeats.map(s => [s.currentSessionId, s.seatId]))
    const subagents = this.native.ctx.get('subagents')
    // Also stop any running private descendant subagents spawned beneath team seats (deepest-first).
    if (subagents) {
      try {
        const descendants = await subagents.listDescendants(run.rootSessionId as SessionId)
        const nonSeatRunning = descendants
          .filter((d): d is Extract<typeof d, { kind: 'child' }> => d.kind === 'child' && !seatBySession.has(d.id))
          .sort((a, b) => b.depth - a.depth)
        for (const child of nonSeatRunning) {
          const childAgent = this.native.ctx.agents?.get(child.id)
          const active = childAgent?.status === 'running'
            || (child.mode === 'external' && child.activity === 'running')
            || ('status' in child && child.status === 'running')
          if (!active) continue
          if (childAgent) childAgent.cancel({ kind: 'user' })
          else subagents.interrupt(child.id, { kind: 'user' })
          const ownerSeatId = seatBySession.get(child.parentId) ?? activeSeats.find(s => s.currentSessionId === run.rootSessionId)?.seatId
          if (ownerSeatId) interruptedSeatIds.push(ownerSeatId)
        }
      } catch { /* Optional descendant catalog unavailable. */ }
    }
    for (const seat of activeSeats) {
      const id = seat.currentSessionId as SessionId
      const agent = this.native.ctx.agents?.get(id)
      if (agent?.status !== 'running') continue
      if (seat.parentSeatId && subagents) {
        subagents.interruptByUser(id)
      } else {
        agent.cancel({ kind: 'user' })
      }
      interruptedSeatIds.push(seat.seatId)
    }
    const uniqueSeatIds = [...new Set(interruptedSeatIds)]
    return { interruptedSeatIds: uniqueSeatIds, interruptedCount: uniqueSeatIds.length }
  }
  async archiveImpact(runId: string) {
    const { rootSessionId } = this.getTeam(runId).run
    const tasks = await this.native.ctx.get('schedule')?.catalog() ?? []
    return tasks.filter(task => task.status === 'active' && task.target.kind === 'session' && task.target.sessionId === rootSessionId).length
  }
  archiveTeam(runId: string, expectedActiveSchedules?: number) {
    return this.ordered(runId, async () => {
      const { run } = this.getTeam(runId)
      if (expectedActiveSchedules !== undefined && await this.archiveImpact(runId) !== expectedActiveSchedules)
        throw new Error(run.locale === 'en' ? 'Scheduled tasks changed. Review the count and confirm again.' : '定时任务数量已变更，请重新核对后归档。')
      if (run.status === 'deleting') throw new Error('Team deletion is in progress')
      if (
        run.status !== 'archived' &&
        (run.status === 'active' || (await this.native.exists(run.rootSessionId)))
      )
        await this.native.archive(run.rootSessionId)
      return this.finishArchive(runId)
    })
  }
  async unarchiveTeam(runId: string): Promise<{ runId: string; status: 'active' }> {
    return this.ordered(runId, async () => {
      const run = this.index.runs.get(runId)
      if (!run) throw new Error('Team not found')
      if (run.status === 'active') return { runId, status: 'active' as const }
      if (run.status !== 'archived') throw new Error('Only archived teams can be restored')
      this.unarchivingRuns.add(runId)
      try {
        if (this.native.isArchived(run.rootSessionId)) {
          await this.native.ctx.workspaceRegistry.unarchiveSession(run.rootSessionId as SessionId)
        }
        const seats = this.index.seats.list().filter(s => s.runId === runId && s.status === 'active')
        for (const seat of seats) {
          if (seat.currentSessionId !== run.rootSessionId && this.native.isArchived(seat.currentSessionId)) {
            await this.native.ctx.workspaceRegistry.unarchiveSession(seat.currentSessionId as SessionId)
          }
        }
        const restored = await this.index.runs.update(runId, r => ({
          ...r,
          status: 'active',
          updatedAt: new Date().toISOString(),
        }))
        await this.native.attachLeader(restored)
        await this.reattachLive()
        return { runId, status: 'active' as const }
      } finally {
        this.unarchivingRuns.delete(runId)
      }
    })
  }
  private async finishArchive(runId: string) {
    for (const s of this.getTeam(runId).seats)
      await this.index.seats.update(s.seatId, (value) => ({ ...value, status: 'archived' }))
    // Wait for an admitted brief save only after native activity has stopped.
    return this.ordered('brief/' + runId, () => this.index.runs.update(runId, (r) => ({ ...r, status: 'archived' })))
  }
  async versionDecision(input: Input<'versionDecision'>) {
    // Compatibility for older clients. Published changes apply automatically.
    return this.seat(input.seatId)
  }
  promptSeat(input: Input<'promptSeat'>) {
    const check = () => {
      const seat = this.seat(input.seatId)
      this.active(seat.runId)
      if (seat.status !== 'active' || seat.joining || seat.removing || seat.currentGeneration !== input.generation)
        throw new Error('Seat generation is unavailable')
      return seat
    }
    return this.ordered(check().runId, async () => {
      const seat = check()
      return this.native.prompt(seat.currentSessionId, seat.parentSeatId !== null, input)
    })
  }
  resetSeat(input: Input<'resetSeat'>) {
    return this.ordered(this.seat(input.seatId).runId, () => replaceSeat(this, input))
  }
  private async attachTemporaryChild(agent: Agent) {
    // Ordinary forks may also have a parent header. Only native subagent
    // ancestry can confer a seat's isolation policy, never its role tools.
    let header = agent.session.header
    const seen = new Set<SessionId>()
    while (header.origin === 'subagent' && header.parentSession) {
      const parent = header.parentSession
      if (seen.has(parent)) throw new Error('Invalid subagent ancestry')
      seen.add(parent)
      if (parent.startsWith('rt-')) {
        const owner = this.index.seats.list().find(s => s.currentSessionId === parent)
        if (!owner) throw new Error('Managed session has no current binding')
        const active = () => {
          const current = this.index.seats.get(owner.seatId)
          return current?.status === 'active' && !current.removing && current.currentSessionId === parent &&
            this.index.runs.get(owner.runId)?.status === 'active'
        }
        if (!active()) throw new Error('Member generation is unavailable')
        await this.mountScoped(agent, (scope) => {
          isolate(agent, this.roles.root, active, this.active(owner.runId).locale, 'member', scope)
        })
        return
      }
      if (header.delegationDepth === 1) return
      const live = this.native.ctx.agents.get(parent)
      if (live) header = live.session.header
      else {
        using cut = await this.native.ctx.sessionQuery.observeSession(parent, { projectionMode: 'none' })
        header = cut.header
      }
    }
    if (header.parentSession?.startsWith('rt-')) throw new Error('Managed session has no current binding')
  }
  attach(agent: Agent) {
    return this.ordered('attach/' + agent.id, () => this.attachOne(agent))
  }
  async reattachLive() {
    const { agents, subagents, logger } = this.native.ctx
    const runs = this.index.runs.list().filter(run => run.status === 'active')
    const activeRuns = new Set(runs.map(run => run.runId))
    const ids = new Set(this.training.current().map(row => row.sessionId))
    for (const seat of this.index.seats.list()) {
      if (!activeRuns.has(seat.runId) || seat.removing) continue
      if (seat.status === 'active') ids.add(seat.currentSessionId)
      if (seat.status === 'resetting' && seat.reset) ids.add(seat.reset.sessionId)
    }
    for (const id of ids) if (this.native.isArchived(id)) ids.delete(id)
    for (const run of runs) {
      const root = agents.get(run.rootSessionId as SessionId)
      if (!root || !ids.has(root.id)) continue
      try {
        for (const child of await subagents.listDescendants(root.id)) {
          // Managed seats are admitted from the index above, never from a historical catalog edge.
          if (child.kind === 'child' && !child.id.startsWith('rt-') && ids.has(child.parentId) && !this.native.isArchived(child.id))
            ids.add(child.id)
        }
      } catch (error) {
        logger.warn(`Could not discover live descendants of ${root.id}: ${String(error)}`)
      }
    }
    for (const id of ids) {
      try {
        const agent = agents.get(id as SessionId)
        if (!agent || this.attachments.has(agent.id) || this.native.isArchived(id)) continue
        // Before 0.4.5 each fully installed seat/coach owned this tool for the agent's lifetime.
        const tools = agent.ctx.tools
        const name = id.startsWith('rt-training-') ? 'update_role' : 'read_team_brief'
        const local = tools.get(name, agent)
        if (local && local !== tools.get(name, scopeParentOf(agent))) {
          logger.warn(`Skipping live role-team session ${id}: ${name} is already registered on the agent; reopen the session on a fresh agent to use the updated plugin.`)
          continue
        }
        await this.attach(agent)
      } catch (error) {
        logger.warn(`Could not reattach live role-team session ${id}: ${String(error)}`)
      }
    }
  }
  private async attachOne(agent: Agent) {
    if (this.attachments.has(agent.id)) return
    const { index } = this
    const training = index.training.list().find((t) => t.sessionId === agent.id)
    if (training) {
      await this.mountScoped(agent, async (scope) => {
        isolate(
          agent,
          this.roles.root,
          () => this.training.current(training.roleId).some((t) => t.trainingId === training.trainingId),
          training.locale,
          undefined,
          scope,
        )
        scope.systemPrompt.suppressRuntimeContext()
        await this.training.install(agent, training, this, scope)
        await this.restoreModel(agent, training.roleId, this.roles.published(training.roleId)?.role.meta.defaultModel)
      })
      return
    }
    const seat = index.seats
      .list()
      .find((s) => s.currentSessionId === agent.id || s.reset?.sessionId === agent.id)
    if (!seat) {
      if (agent.id.startsWith('rt-'))
        throw new Error('Managed session has no current binding')
      return this.attachTemporaryChild(agent)
    }
    const current = () => this.seat(seat.seatId)
    const active = () => {
      const row = current(),
        run = index.runs.get(row.runId)
      return (
        (run?.status === 'active' || run?.status === 'creating') &&
        (row.status === 'resetting'
          ? row.reset?.sessionId === agent.id
          : row.status === 'active' && !row.removing && row.currentSessionId === agent.id)
      )
    }
    const run = this.getTeam(seat.runId).run
    const role = await this.resolveSeatSnapshot(seat, seat.reset?.sessionId === agent.id ? seat.reset.revision : seat.adoptedRoleRev)
    if (!seat.parentSeatId) {
      const presets = this.native.ctx.get('permissionPresets')
      const configured = role.role.meta.defaultPermission
      if (!agent.session.firstLiveSeq && !run.permissionPreset && configured) presets?.set(agent.session, configured)
      const preset = presets?.current(agent.session)
      if (preset && preset !== run.permissionPreset)
        await index.runs.update(seat.runId, (r) => ({ ...r, permissionPreset: preset }))
    }
    await this.restoreModel(agent, seat.roleId, role.role.meta.defaultModel, seat.selection)
    if (seat.parentSeatId)
      this.native.followPermission(
        run.rootSessionId,
        agent,
        this.getTeam(seat.runId).run.permissionPreset,
      )
    const generation =
      seat.reset?.sessionId === agent.id ? seat.currentGeneration + 1 : seat.currentGeneration
    const history = index.generations.get(generationKey(seat.seatId, generation))
    if (!history) throw new Error('Missing generation')
    await this.resolveSeatSnapshot(seat, seat.adoptedRoleRev)
    await this.resolveSeatSnapshot(seat, seat.adoptedMemoryRev)
    if (seat.reset) await this.resolveSeatSnapshot(seat, seat.reset.revision)
    await this.mountScoped(agent, async (scope) => {
      const briefReminder = !seat.parentSeatId ? await trackBriefProgress(scope, agent, this.native.ctx.sessionQuery) : undefined
      scope.on(
        'agent/pre-step',
        async (payload, next) => {
          if (
            payload.agent === agent &&
            payload.turn === 1 &&
            payload.step === 1 &&
            this.native.consumeSilentBoot(agent.id, payload.messages)
          )
            return { kind: 'enter', messages: [] }
          return next()
        },
        { prepend: true },
      )
      isolate(agent, this.roles.root, active, run.locale, seat.parentSeatId ? 'member' : 'leader', scope)
      await installSeatTeamReview(this, agent, {
        sessionId: seat.currentSessionId,
        runId: seat.runId,
        roleId: seat.roleId,
        locale: run.locale ?? 'zh',
        active,
      }, scope)
      if (!seat.parentSeatId) {
        installAddMember(this, scope, agent, run)
        installRetryReminder(scope, agent, () => {
          if (!active()) return
          const team = this.getTeam(seat.runId)
          if (team.run.status === 'active' && team.seats.some(s => s.seatId !== seat.seatId &&
            s.status === 'active' && !s.joining && !s.removing)) return team.run
        })
      }
      installInterrupt(this, agent, seat, run.locale === 'en', scope)
      this.briefs.install(agent, seat.runId, !seat.parentSeatId, scope, run.locale ?? 'zh')
      if (!seat.parentSeatId) scope.inject(['schedule'], scheduleScope => this.schedules.install(agent, seat.runId, scheduleScope))
      scope.on('tools/pre-execute', async (exec, next) => {
        if (exec.agent !== agent) return next()
        if (seat.parentSeatId)
          this.native.followPermission(
            run.rootSessionId,
            agent,
            this.getTeam(seat.runId).run.permissionPreset,
          )
        const args = exec.arguments as { agent?: unknown; owner?: unknown }
        const target =
          exec.name === 'send_message'
            ? args.agent
            : exec.name === 'team_task_update'
              ? args.owner
              : undefined
        if (typeof target === 'string') {
          const id = await this.native.ctx.subagents.resolveName(agent, target, exec.signal)
          const recipient = index.seats
            .list()
            .find((s) => s.runId === seat.runId && s.currentSessionId === id)
          if (recipient?.status !== 'active' || recipient.removing)
            return {
              kind: 'deny',
              reason:
                run.locale === 'en'
                  ? 'Target is not an active seat in this team'
                  : '目标成员不在当前团队的活跃席位中。',
            }
        }
        return next()
      })
      scope.on('tools/post-execute', async (exec, result, next) => {
        if (exec.agent !== agent || exec.name !== 'list_agents' || result.isError) return next()
        const decision = await next()
        if (decision.kind !== 'accept' || decision.content !== undefined) return decision
        const value = decision.value ?? result.value
        const envelope = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
        const entries = envelope ? envelope.agents : value
        if (!Array.isArray(entries)) return decision
        const names = new Map(this.mentionRoster(seat.runId, seat.seatId).members.map(m => [m.address, m.name]))
        const seats = this.getTeam(seat.runId).seats
        const seatIds = new Set(seats.map((s) => s.seatId))
        const activeSessions = new Set(
          seats.filter((s) => s.status === 'active' && !s.removing).map((s) => s.currentSessionId),
        )
        const knownSeatSessions = new Set(
          index.generations.list().filter((g) => seatIds.has(g.seatId)).map((g) => g.sessionId),
        )
        const kept = []
        for (const item of entries) {
          if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.name !== 'string') {
            kept.push(item)
            continue
          }
          const name = item.name
          const displayName = names.get(name)
          if (displayName !== undefined) {
            const updateLabel = Object.hasOwn(item, 'label') && item.label !== displayName
            kept.push(item.description !== displayName || updateLabel
              ? { ...item, description: displayName, ...(updateLabel ? { label: displayName } : {}) }
              : item)
            continue
          }
          const resolved = await this.native.ctx.subagents
            .resolveName(agent, name, exec.signal)
            .catch(() => undefined)
          const id = resolved ?? name
          if (this.native.isArchived(id) || (knownSeatSessions.has(id) && !activeSessions.has(id))) continue
          kept.push(item)
        }
        if (kept.length === entries.length && kept.every((item, i) => item === entries[i])) return decision
        return {
          kind: 'accept',
          value: envelope ? { ...envelope, agents: kept } : kept,
          ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
        }
      })
      let frozen:
        | { turn: number | undefined; role: SeatSnapshot; memory: SeatSnapshot; adopting: boolean }
        | undefined
      const view = () => {
        const turn = scope.get('agents')?.turnBoundaryOf(agent.session).lastTurn
        if (frozen && (turn === undefined || frozen.turn === turn)) return frozen
        const row = current()
        const replacement = row.reset?.sessionId === agent.id ? row.reset.revision : undefined
        const published = replacement === undefined && row.roleId ? this.roles.published(row.roleId) : undefined
        if (published) this.cache.set(row.roleId + '/' + published.publishedRevision, published)
        const read = (revision: number) => {
          if (row.roleId === null) return blankSnapshot(row)
          const s = this.cache.get(row.roleId + '/' + revision)
          if (!s) throw new Error('Required role snapshot is unavailable')
          return s
        }
        const role = published ?? read(replacement ?? row.adoptedRoleRev),
          memory = published ?? read(replacement ?? row.adoptedMemoryRev)
        return (frozen = {
          turn,
          role,
          memory,
          adopting: replacement === undefined,
        })
      }
      const memories = installMemoryLayering(agent, () => view().memory, run.locale ?? 'zh', scope)
      scope.systemPrompt.suppressRuntimeContext()
      installRolePrompt(
        agent,
        () =>
          [
            run.locale === 'en' ? 'Work and reply in English.' : '请用中文协作、报到并回复用户。',
            view().role.role.meta.name,
            view().role.role.meta.summary,
            view().role.role.body,
            ...(seat.parentSeatId ? [specialistInitiative[run.locale ?? 'zh']] : []),
            run.locale === 'en'
              ? 'Match role-team:RUN/SEAT by stable seat ID. Clarify unclear, absent or foreign @names. /all or @Everyone means all active seats. Mentions and board entries alone send nothing. Team members share the same workspace and host-configured tools and MCP servers; leaders follow the active <team-leader-policy>. Do your part. When delivering your final result to your direct parent, put the complete report in your final reply and stop—the host delivers it to your direct parent automatically, so do not also send_message them. Use send_message only for immediate action: assignments, peer handoffs, blocker decisions, or agreed sample/milestone approvals (use exact addresses, lead for leader). Hand off only to the next actor without copying parent or lead, and keep your closing note brief after a peer handoff. Never wake a stopped seat just to acknowledge. Relay user changes immediately to all affected seats, even those needing to resume. Never interrupt normal progress. Use interrupt_agent on one affected descendant only when the user stops or redirects its current work, or it is clearly off track or stuck. Send revised instructions directly with send_message.'
              : 'role-team:团队ID/席位ID 按花名册稳定 ID 匹配。@名 重名、缺席或跨队先澄清。/all 或 @全体成员 指全体活跃席位。标签与板项不投递。团队成员共享同一工作目录及宿主已配置的工具与 MCP 服务；队长遵循当前 <team-leader-policy> 协作策略。承担本职；向直接上级交付最终结果时，直接把完整终稿作为本轮最终回复并停工，宿主会自动送达直接上级，勿再额外用 send_message 重复发送。仅需对方立即行动时才用 send_message 按准确 address 派单、同级交接、遇阻裁决或约定的校样/阶段审批（队长用 lead）。同级交接只发给接棒者、本轮不抄送上级或队长，交接后收尾回复保持简短。勿用“收到”“谢谢”唤醒已停工席位。用户改令立即通知每位受影响成员，包括需复工者。正常推进严禁打断；仅当用户叫停、改向使在途工作作废，或成员明显跑偏、卡死时，用 interrupt_agent 停止单个受影响下属，直接用 send_message 发送新指令。',
            dispatchDeliveryRule[run.locale ?? 'zh'],
            run.locale === 'en'
              ? 'Send scheduling requests to lead. Only the leader manages schedules. Before creating one, confirm time, zone, frequency and exact instructions explicitly with the user. On delivery execute the confirmed work and delegate as needed without rescheduling it.'
              : '定时或延时需求交队长。仅队长管理定时任务，创建前须就时间、时区、频率和具体指令获用户明确确认。定时投递后执行已确认的任务，按需委派，不得据此再次排程。',
            run.locale === 'en'
              ? 'Use the shared task board only when multi-stage or dependent work needs tracking (leaders and subteam leads create board tasks; others need authorization); direct single-step assignments do not need board tasks. Only when your assignment actually references or owns a board item, read its latest revision before stopping and use team_task_update complete when done or release when blocked so stopped work never stays in_progress; otherwise skip polling the board and report directly. Mark only existing matching todo_write entries completed or pending, keeping others. Give lead the artifact location or failure reference, evidence against acceptance criteria (data, result or exact error), open issues, risks and next step. Leaders check the latest member reports and completion notices before reconciling stale items or reassigning. Await running members’ final reports or settlement without nudging. Follow up only when all relevant seats are inactive and delivery is missing.'
              : '仅当多阶段、有依赖或长程协作需要跟踪进度时，由队长或子队负责人建任务板拆解（其他成员仅获授权才建单）；单轮直派可直接派工。仅当本次任务实际涉及或归属了任务板条目时，停工前再读取最新修订号，用 team_task_update 在完成时 complete、遇阻时 release，不能留在 in_progress；未建单时无需空查任务板，直接汇报。仅当 todo_write 已有对应项才标为 completed 或 pending，保留其余项。向队长汇报时附上产物位置或失败记录引用、对照验收项的依据（数据、核对结果或原样错误）、未决项、风险与下一步。队长先核对最新成员汇报与结束通知，再核实滞后板项或重新分派。成员仍在运行就等结束通知或终态汇报，不催促。仅相关成员均已停工且缺交付才追问。',
            run.locale === 'en'
              ? `All members can read_team_brief. Only the leader and user may update_team_brief. ${briefContents.en} Changes sync incrementally. The user’s latest direct instruction takes precedence.`
              : `团队简报：成员可用 read_team_brief 查看，仅队长和用户可用 update_team_brief 更新。${briefContents.zh} 变更增量同步，以用户最新直接指令为准。`,
            JSON.stringify({ ...this.mentionRoster(run.runId, seat.seatId), selfSeatId: seat.seatId }),
          ].join('\n'),
        scope,
      )
      scope.systemPrompt.context({
        name: 'role-team-memory',
        order: 0,
        required: true,
        interpolate: false,
        text: () => [memories.context(), history.handoffNote].filter(Boolean).join('\n\n'),
      })
      scope.on('agent/pre-step', async (payload, next) => {
        if (payload.agent !== agent) return next()
        memories.refresh()
        const decision = await next()
        const selected = view()
        const rev = selected.role.publishedRevision
        const row = current()
        const needsAdoption =
          row.adoptedRoleRev < rev ||
          row.adoptedMemoryRev < rev ||
          row.pendingRoleRev != null ||
          row.pendingMemoryRev != null ||
          row.approved != null
        if (decision.kind === 'enter' && selected.adopting && needsAdoption)
          await index.seats.update(seat.seatId, (s) =>
            s.status === 'active' && s.currentSessionId === agent.id && s.adoptedRoleRev <= rev
              ? {
                  ...s,
                  adoptedRoleRev: rev,
                  adoptedMemoryRev: rev,
                  approved: undefined,
                  pendingRoleRev: null,
                  pendingMemoryRev: null,
                }
              : s,
          )
        if (decision.kind === 'enter') {
          await this.queue.get('seen/' + agent.id)
          const brief = await this.briefs.read(seat.runId)
          const gen = index.generations.get(generationKey(seat.seatId, generation))
          const notices = []
          if (briefReminder && payload.step === 1 && decision.messages.some(m => m.source.kind === 'user')) {
            const reminder = briefReminder(brief, gen?.briefProgressReset, run.locale === 'en')
            if (reminder) notices.push(reminder)
          }
          if ((brief?.hash ?? null) !== (gen?.seenBriefHash ?? null))
            notices.push(briefNotice(brief, run.locale === 'en'))
          const team = this.getTeam(seat.runId)
          if (team.run.status === 'active' && team.seats.some(other => other.status === 'active' &&
            other.seatId !== seat.seatId && (!row.parentSeatId || other.parentSeatId === seat.seatId))) {
            const notice = policyNotice(team.run, gen?.seenPolicyHash)
            if (notice) notices.push(notice)
          }
          const removed = this.removedMembers(seat.runId)
          if (removed.length) {
            const seen = new Set(gen?.seenRemovedIds ?? [])
            const unseen = removed.filter((m) => !seen.has(m.seatId))
            if (unseen.length) {
              if (agent.session.requestHeader()) {
                notices.push(removedNotice(unseen, run.locale === 'en'))
              } else {
                const allIds = [...new Set([...seen, ...unseen.map((m) => m.seatId)])]
                await this.ordered('seen/' + agent.id, () =>
                  index.generations.update(generationKey(seat.seatId, generation), (g) => ({
                    ...g,
                    seenRemovedIds: allIds,
                  })),
                )
              }
            }
          }
          if (
            notices.length ||
            decision.messages.some(
              (m) =>
                m.source.kind === 'team-brief' ||
                m.source.kind === 'team-roster' ||
                m.source.kind === 'team-policy',
            )
          ) {
            const messages = decision.messages.filter(
              (m) =>
                m.source.kind !== 'team-brief' &&
                m.source.kind !== 'team-roster' &&
                m.source.kind !== 'team-policy',
            )
            return { ...decision, messages: [...messages, ...notices] }
          }
        }
        return decision
      })
    })
  }
}
