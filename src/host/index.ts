import { randomBytes } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { Service, type Context, type Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-file-reference'
import type RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import schema from '@deepseek-ai/schemastery'
import { ReleaseCheck } from './release-check.js'
import { attachDshGo } from './dsh-go/index.js'
import { FederationError } from '../shared/federation.js'
import { ScopedBriefError } from './federation/briefs.js'
import { FederationRuntime } from './federation/runtime.js'
import { FederationStore, federationDomain } from './federation/store.js'
import { withFederationFile } from './federation/tasks.js'
import { TeamRuntime } from './team-runtime/index.js'
import { NativeTeam } from './team-runtime/native.js'
import { reviewTeams } from './training/team-review.js'
import { runtimeMethods, type Input } from '../shared/runtime.js'
import { defaultRoleDir, RoleStore } from './role-store/index.js'
import { repository, teamDomain } from './storage/index.js'
import {
  modelPreset,
  type DeleteRequest,
  type EditRequest,
  type FileRef,
  type ModelPreset,
  type RoleTeamRpc,
} from '../shared/index.js'

const MAX_MODEL_PRESETS = 50
const modelPresetsFile = z.strictObject({
  version: z.literal(1),
  presets: z.array(modelPreset),
})

type FederationFailureDetails = {
  blockingSeatNames?: string[]
  source?: { preview: string }
  target?: { preview: string }
}
type FederationFailures = Record<FederationError['code'] | ScopedBriefError['code'], FederationFailureDetails>
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap extends FederationFailures {}
}

export interface Config {
  checkUpdates: Volatile<boolean>
  roleStoreDir: Volatile<string>
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    roleTeam: RoleTeamService
  }
}

export default class RoleTeamService extends TypertRemoteService implements RoleTeamRpc {
  static inject = ['storageDomain']
  static Config = schema.object({
    checkUpdates: schema.boolean().default(true).volatile(),
    roleStoreDir: schema
      .string()
      .pattern(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/)
      .default(defaultRoleDir())
      .volatile(),
  })
  private readonly updates: ReleaseCheck
  private readonly pathSetting: Volatile<string>
  private roles!: RoleStore
  private federated?: FederationRuntime
  private mounted?: TeamRuntime
  private disposed = false
  private ready = false
  private readyWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>()
  private get runtime() {
    if (!this.mounted) throw new Error('Role team runtime is not ready')
    return this.mounted
  }
  private markReady() {
    this.ready = true
    for (const waiter of this.readyWaiters) waiter.resolve()
    this.readyWaiters.clear()
  }
  private resetReady(rejectAll = false) {
    this.ready = false
    if (!rejectAll) return
    const err = new Error('Role team runtime is not ready')
    for (const waiter of this.readyWaiters) waiter.reject(err)
    this.readyWaiters.clear()
  }
  private async waitReady(timeoutMs = 15_000): Promise<void> {
    if (this.ready && this.mounted && this.federated) return
    if (this.disposed) throw new Error('Role team runtime is not ready')
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error: Error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        this.readyWaiters.delete(waiter)
        reject(new Error('Role team runtime is not ready'))
      }, timeoutMs)
      timer.unref?.()
      this.readyWaiters.add(waiter)
    })
  }
  private async readyRuntime(): Promise<TeamRuntime> {
    await this.waitReady()
    return this.runtime
  }
  private async readyFederation(): Promise<FederationRuntime> {
    await this.waitReady()
    if (!this.federated) throw new Error('Federation runtime unavailable')
    return this.federated
  }
  index!: ReturnType<typeof repository>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'roleTeam')
    this.pathSetting = config.roleStoreDir
    this.updates = new ReleaseCheck(() => config.checkUpdates.get())
    ctx.on('agent/created', async ({ agent }) => {
      const reserved = (id?: string) => id !== undefined && /^rt-(?:root|child|training)-/.test(id)
      const header = agent.session.header
      const nested = header.origin === 'subagent' && (header.delegationDepth ?? 2) > 1
      if (!reserved(agent.id) && !reserved(header.parentSession) && !nested) return
      if (!this.mounted) return
      if (!await this.federated?.attach(agent)) await this.mounted.attach(agent)
    })
  }

  protected async [Service.init]() {
    const domain = await this.ctx.storageDomain.open(teamDomain)
    const federation = await this.ctx.storageDomain.open(federationDomain).catch(async e => { await domain.close(); throw e })
    try {
      this.roles = await RoleStore.open(this.pathSetting.get(), {
        onError: (error) => this.ctx.logger.warn(String(error)),
      })
    } catch (error) {
      await federation.close()
      await domain.close()
      throw error
    }
    let lastRuntime: TeamRuntime | undefined
    let lastFederation: FederationRuntime | undefined
    this.ctx.effect(() => async () => {
      this.disposed = true
      this.resetReady(true)
      try {
        await lastFederation?.dispose()
        await lastRuntime?.dispose()
        await this.roles.close()
      } finally {
        await federation.close()
        await domain.close()
      }
    })
    this.index = repository(domain)
    await this.ctx.inject(
      [
        'llm',
        'agents',
        'sessionController',
        'modelController',
        'sessions',
        'sessionQuery',
        'sessionPersistence',
        'subagents',
        'workspaceRegistry',
        'tools',
        'systemPrompt',
      ],
      async (host) => {
        const native = new NativeTeam(host)
        const sessionIds = [
          ...new Set([
            ...this.index.training.list().map((training) => training.sessionId),
            ...this.index.generations.list().map((generation) => generation.sessionId),
            ...this.index.runs.list().map((run) => run.rootSessionId),
            ...this.index.seats
              .list()
              .flatMap((seat) => [seat.currentSessionId, ...(seat.reset ? [seat.reset.sessionId] : [])]),
          ]),
        ]
        for (let i = 0; i < sessionIds.length; i += 8) {
          await Promise.all(
            sessionIds.slice(i, i + 8).map((id) =>
              native.recoverOnStartup('preset migration for ' + id, () => native.prepareLegacySession(id)),
            ),
          )
        }
        const runtime = new TeamRuntime(this.index, this.roles, native)
        const fed = new FederationRuntime(runtime, new FederationStore(federation))
        this.federated = fed
        runtime.federation = fed
        runtime.training.federation = fed
        this.mounted = runtime
        lastRuntime = runtime
        lastFederation = fed
        host.effect(() => async () => {
          this.resetReady(false)
          if (this.mounted === runtime) this.mounted = undefined
          if (this.federated === fed) this.federated = undefined
          await fed.dispose()
          await runtime.dispose()
        })
        await fed.startupRecover()
        runtime.observeSessions()
        this.markReady()
        await runtime.recover()
        await this.roles.rescan()
        await runtime.reattachLive()
        await fed.reattachLive()
        attachDshGo(host, runtime)
      },
    )
  }

  @Remote async browseDirectories(request: Input<'browseDirectories'>) {
    const { path } = runtimeMethods.browseDirectories[0].parse(request)
    const roles = this.roles.root
    const privateRoots = [roles, join(dirname(roles), 'teams'), join(dirname(roles), 'federation')]
    const visible = (dir: string) => !privateRoots.some(root => dir === root || dir.startsWith(root + sep))
    const directory = async (path: string) => {
      if (!visible(path)) return
      try {
        const canonical = await realpath(path)
        if (visible(canonical) && (await stat(canonical)).isDirectory()) return canonical
      } catch { /* Missing, unreadable, or dangling entry. */ }
    }
    const registry = this.ctx.get('workspaceRegistry')
    const workspacePath = (ws: { defaultEnvironmentId?: unknown; path?: string }) => {
      if (ws.defaultEnvironmentId !== undefined && registry?.environments?.mainDirectory) {
        try {
          return registry.environments.mainDirectory(ws.defaultEnvironmentId as never)
        } catch {
          return undefined
        }
      }
      return ws.path
    }
    const paths = await Promise.all(
      (registry?.list() ?? []).map(ws => {
        const dir = workspacePath(ws as { defaultEnvironmentId?: unknown; path?: string })
        return dir ? directory(dir) : undefined
      }),
    )
    const workspaces = [...new Set(paths.filter((p): p is string => p !== undefined))]
    const requested = path?.trim() ? resolve(path.trim()) : workspaces[0] ?? homedir()
    let current = await directory(requested)
    let entries = current ? await readdir(current, { withFileTypes: true }).catch(() => undefined) : undefined
    if (!current || !entries) {
      current = await directory(homedir())
      if (!current) throw new Error('Home directory is unavailable')
      entries = await readdir(current, { withFileTypes: true })
    }
    const directories: { name: string; path: string }[] = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue
      const child = join(current, entry.name)
      if (!await directory(child)) continue
      directories.push({ name: entry.name, path: child })
      if (directories.length === 200) break
    }
    const parent = dirname(current)
    return { current, parent: parent === current ? null : parent, workspaces, directories }
  }

  // RC.2 only serializes domain codes for RemoteError. Never forward raw exception
  // messages, identifiers or full conflict records across the gateway.
  private async federationCall<T>(runId: string | undefined, action: (fed: FederationRuntime) => T) {
    const fed = await this.readyFederation()
    try {
      return await action(fed)
    } catch (error) {
      if (!this.ctx.invocation || !(error instanceof FederationError || error instanceof ScopedBriefError)) throw error
      const details: FederationFailureDetails = {}
      if (runId && this.ctx.invocation.peer.principal.kind === 'owner') {
        if (error instanceof FederationError && error.blockingSeatIds.length) {
          details.blockingSeatNames = (fed.getTeam(runId)?.seats ?? [])
            .filter(s => s.status === 'active' && error.blockingSeatIds.includes(s.seatId)).map(s => s.displayName)
        } else if (error instanceof ScopedBriefError) {
          if (error.source) details.source = { preview: error.source.preview }
          if (error.target) details.target = { preview: error.target.preview }
        }
      }
      throw new RemoteError(error.code, error.code, details, { cause: error })
    }
  }

  @Remote async createFederatedTeam(request: Input<'createFederatedTeam'>) {
    return this.federationCall(undefined, fed => fed.create(runtimeMethods.createFederatedTeam[0].parse(request)))
  }
  @Remote async getFederatedTeam(request: Input<'getFederatedTeam'>) {
    return this.federationCall(request.runId, fed => fed.detail(runtimeMethods.getFederatedTeam[0].parse(request).runId))
  }
  @Remote async previewTeamReorg(request: Input<'previewTeamReorg'>) {
    return this.federationCall(request.runId, fed => fed.preview(runtimeMethods.previewTeamReorg[0].parse(request)))
  }
  @Remote async commitTeamReorg(request: Input<'commitTeamReorg'>) {
    return this.federationCall(request.runId, fed => fed.commit(runtimeMethods.commitTeamReorg[0].parse(request)))
  }
  @Remote async moveTeamAttachment(request: Input<'moveTeamAttachment'>) {
    return this.federationCall(request.runId, fed => fed.move(runtimeMethods.moveTeamAttachment[0].parse(request)))
  }
  @Remote async undoTeamReorg(request: Input<'undoTeamReorg'>) {
    return this.federationCall(request.runId, fed => fed.undo(runtimeMethods.undoTeamReorg[0].parse(request)))
  }
  @Remote async saveTeamCharter(request: Input<'saveTeamCharter'>) {
    return this.federationCall(request.runId, fed => fed.saveTeamCharter(runtimeMethods.saveTeamCharter[0].parse(request)))
  }
  @Remote async updateTeamScheduleScope(request: Input<'updateTeamScheduleScope'>) {
    return this.federationCall(request.runId, fed => fed.updateTeamScheduleScope(runtimeMethods.updateTeamScheduleScope[0].parse(request)))
  }
  @Remote async saveScopedBrief(request: Input<'saveScopedBrief'>) {
    return this.federationCall(request.runId, fed => fed.saveScopedBrief(runtimeMethods.saveScopedBrief[0].parse(request)))
  }
  @Remote async interruptFederatedSeat(request: Input<'interruptFederatedSeat'>) {
    return this.federationCall(request.runId, fed => fed.interrupt(runtimeMethods.interruptFederatedSeat[0].parse(request)))
  }
  @Remote async closeFederatedDelegation(request: Input<'closeFederatedDelegation'>) {
    return this.federationCall(request.runId, fed => fed.closeFederatedDelegation(runtimeMethods.closeFederatedDelegation[0].parse(request)))
  }
  @Remote async dispatchTask(request: Input<'dispatchTask'>) {
    return this.federationCall(request.runId, fed => fed.dispatchTask(runtimeMethods.dispatchTask[0].parse(request)))
  }
  @Remote async resumeInterruptedTeam(request: Input<'resumeInterruptedTeam'>) {
    return this.federationCall(request.runId, fed => fed.resumeInterruptedTeam(runtimeMethods.resumeInterruptedTeam[0].parse(request)))
  }
  @Remote async dismissInterruptedSnapshot(request: Input<'dismissInterruptedSnapshot'>) {
    return this.federationCall(request.runId, fed => fed.dismissInterruptedSnapshot(runtimeMethods.dismissInterruptedSnapshot[0].parse(request)))
  }

  @Remote async createTeam(request: Input<'createTeam'>) {
    return (await this.readyRuntime()).createTeam(request)
  }

  @Remote async listTeams(request: Input<'listTeams'>) {
    const fed = await this.readyFederation()
    const gateway = this.ctx.get('typertGateway')
    const pendingApprovalSessions = new Set(
      (gateway?.getPendingRemoteEvents() ?? [])
        .filter((e) => e.event === 'approval/request')
        .map((e) => String(e.agentId)),
    )
    const extra = await Promise.all(fed.listTeams().map(async t => {
      const legacy = fed.legacyRun(t)
      const ids = t.seats.filter(s => s.status === 'active').map(s => s.currentSessionId)
      const hidden = request.includeMemberCounts
        ? [...new Set([
            ...t.seats.map(s => s.currentSessionId),
            ...t.generations.map(g => g.sessionId),
          ])].filter(sid => sid !== legacy.rootSessionId)
        : undefined
      const summary = await fed.listSummary(t.run.runId)
      return {
        ...legacy,
        engine: 'federated-roots-v1' as const,
        ...summary,
        ...(request.includeMemberCounts && {
          memberCount: ids.length,
          memberSessionIds: t.meta.status === 'active' ? ids : undefined,
          ...(hidden?.length ? { hiddenSessionIds: hidden } : {}),
        }),
      }
    }))
    const allNativeSeats = this.index.seats.list()
    const agents = this.ctx.get('agents')
    const pendingNativeByRun = new Map<string, string[]>()
    const busyNativeByRun = new Map<string, string[]>()
    for (const seat of allNativeSeats) {
      if (seat.status !== 'active') continue
      if (pendingApprovalSessions.has(seat.currentSessionId)) {
        const list = pendingNativeByRun.get(seat.runId) ?? []
        list.push(seat.seatId)
        pendingNativeByRun.set(seat.runId, list)
      }
      if (agents?.get(seat.currentSessionId as SessionId)?.status === 'running') {
        const busy = busyNativeByRun.get(seat.runId) ?? []
        busy.push(seat.currentSessionId)
        busyNativeByRun.set(seat.runId, busy)
      }
    }
    const runs = this.index.runs.list().map(run => {
      const pendingSeats = run.status === 'active' ? (pendingNativeByRun.get(run.runId) ?? []) : []
      const busySessions = run.status === 'active' ? (busyNativeByRun.get(run.runId) ?? []) : []
      return {
        ...run,
        engine: 'native-tree-v1' as const,
        activeDelegationCount: 0,
        pendingApprovalCount: pendingSeats.length,
        pendingApprovalSeatIds: pendingSeats,
        busySessionIds: busySessions,
      }
    })
    if (!request.includeMemberCounts) return [...runs, ...extra]
    const archived = new Set(runs.filter(run => run.status === 'archived').map(run => run.runId))
    const members = new Map<string, string[]>()
    const hiddenByRun = new Map<string, Set<string>>()
    const seatToRun = new Map<string, string>()
    for (const seat of allNativeSeats) {
      seatToRun.set(seat.seatId, seat.runId)
      const hidden = hiddenByRun.get(seat.runId) ?? new Set<string>()
      hidden.add(seat.currentSessionId)
      hiddenByRun.set(seat.runId, hidden)
      if (seat.status === 'archived' && !archived.has(seat.runId)) continue
      const ids = members.get(seat.runId) ?? []
      ids.push(seat.currentSessionId)
      members.set(seat.runId, ids)
    }
    for (const gen of this.index.generations.list()) {
      const runId = seatToRun.get(gen.seatId)
      if (!runId) continue
      const hidden = hiddenByRun.get(runId) ?? new Set<string>()
      hidden.add(gen.sessionId)
      hiddenByRun.set(runId, hidden)
    }
    return [...extra, ...runs.map(run => {
      const hidden = [...(hiddenByRun.get(run.runId) ?? [])].filter(sid => sid !== run.rootSessionId)
      return {
        ...run,
        memberCount: members.get(run.runId)?.length ?? 0,
        memberSessionIds: run.status === 'active' ? members.get(run.runId) : undefined,
        ...(hidden.length ? { hiddenSessionIds: hidden } : {}),
      }
    })]
  }

  @Remote async trainingReviewTeams({ sessionId }: Input<'trainingReviewTeams'>) {
    return reviewTeams(await this.readyRuntime(), sessionId, principalOf(this.ctx.invocation))
  }

  @Remote async teamMentionRoster({ sessionId }: Input<'teamMentionRoster'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.findTeamBySession(sessionId)) return this.federated.mention(sessionId)
    const seat = this.index.seats.list().find(s => s.currentSessionId === sessionId && s.status === 'active' && !s.removing)
    if (!seat || this.index.runs.get(seat.runId)?.status !== 'active') return null
    return runtime.mentionRoster(seat.runId)
  }

  @Remote async teamFileReferences({ sessionId, query }: Input<'teamFileReferences'>) {
    if (!sessionId.startsWith('rt-child-')) return []
    const seat = this.index.seats.list().find(
      (s) => s.currentSessionId === sessionId && s.parentSeatId !== null && s.status === 'active' && !s.removing,
    )
    if (!seat) return []
    const run = this.index.runs.get(seat.runId)
    if (!run || run.status !== 'active') return []
    const principal = principalOf(this.ctx.invocation)
    if (principal) {
      const access = this.ctx.get('remoteAccess') as unknown as RemoteAccess | undefined
      if (
        access?.decide({
          principal,
          action: 'session/page',
          resources: [
            { kind: 'session', id: seat.currentSessionId as SessionId },
            { kind: 'session', id: run.rootSessionId as SessionId },
          ],
        }).kind !== 'allow'
      )
        return []
    }
    const fileReferences = this.ctx.get('fileReferences')
    if (!fileReferences) return []
    const root = await (await this.readyRuntime()).native.root(run.rootSessionId)
    return fileReferences.list(root, query, new AbortController().signal)
  }

  @Remote async teamMessageSender({ sessionId, senderId, senderName }: Input<'teamMessageSender'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.findTeamBySession(sessionId)) return this.federated.sender(sessionId, senderId)
    const generations = this.index.generations.list()
    const receiver = generations.find(g => g.sessionId === sessionId)
    const seat = receiver && this.index.seats.get(receiver.seatId)
    if (!seat) return null

    const members = new Map(runtime.getTeam(seat.runId).seats.map(s => [s.seatId, s.displayName] as const))
    const candidates = generations.filter(g => members.has(g.seatId))
    const exact = candidates.find(g => g.sessionId === senderId)

    // Collaboration names are unique among siblings, but can repeat in different branches.
    const matches = new Set(candidates.filter(g => g.nativeAgentName === senderName).map(g => g.seatId))
    const [only] = matches
    const senderSeat = exact?.seatId ?? (matches.size === 1 ? only : undefined)
    const ancestors = new Set<string>()
    let parent = seat.parentSeatId
    while (parent && members.has(parent) && !ancestors.has(parent)) {
      ancestors.add(parent)
      parent = this.index.seats.get(parent)?.parentSeatId ?? null
    }
    return { name: senderSeat ? members.get(senderSeat)! : null, fromParent: !!senderSeat && ancestors.has(senderSeat) }
  }

  @Remote async getTeam(request: Input<'getTeam'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.legacyTeam(request.runId))
    const team = runtime.getTeam(request.runId)
    await runtime.native.retryLegacySessions(team.seats.map((seat) => seat.currentSessionId))
    const seats = new Set(team.seats.map(seat => seat.seatId))
    const formalSessionIds = this.index.generations.list().filter(g => seats.has(g.seatId)).map(g => g.sessionId)
    return { ...team, formalSessionIds, capabilities: { schedules: Boolean(runtime.native.ctx.get('schedule')) } }
  }

  @Remote async updateLeaderPolicy(request: Input<'updateLeaderPolicy'>) {
    const { runId, policy } = runtimeMethods.updateLeaderPolicy[0].parse(request)
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.updateLeaderPolicy(runId, policy))
    return runtime.ordered(runId, () => {
      runtime.active(runId)
      return this.index.runs.update(runId, row => ({ ...row, leaderPolicy: policy }))
    })
  }

  @Remote async getTeamBrief({ runId }: Input<'getTeamBrief'>) {
    const runtime = await this.readyRuntime()
    runtime.getTeam(runId)
    return runtime.briefs.read(runId)
  }
  @Remote async saveTeamBrief({ runId, text, expectedHash }: Input<'saveTeamBrief'>) {
    return (await this.readyRuntime()).briefs.save(runId, text, expectedHash, 'user')
  }

  @Remote async renameTeam(request: Input<'renameTeam'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.renameTeam(request))
    return runtime.renameTeam(request)
  }

  @Remote async forkTeam(request: Input<'forkTeam'>) {
    const parsed = runtimeMethods.forkTeam[0].parse(request)
    await this.readyRuntime()
    if (this.federated?.hasRun(parsed.runId)) return this.federationCall(parsed.runId, fed => fed.forkTeam(parsed))
    throw new Error('Only federated teams support whole-team fork')
  }

  @Remote async interruptTeam(request: Input<'interruptTeam'>) {
    const { runId } = runtimeMethods.interruptTeam[0].parse(request)
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.interruptTeam(runId))
    return runtime.interruptTeam(runId)
  }

  @Remote async teamSchedules({ runId }: Input<'teamSchedules'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.schedules(runId))
    return runtime.schedules.list(runId)
  }
  @Remote async createTeamSchedule(request: Input<'createTeamSchedule'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.createSchedule(request))
    return runtime.schedules.create(request)
  }
  @Remote async changeTeamSchedule(request: Input<'changeTeamSchedule'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.changeSchedule(request))
    return runtime.schedules.change(request)
  }
  @Remote async teamScheduleHistory(request: Input<'teamScheduleHistory'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.history(request))
    return runtime.schedules.history(request)
  }
  @Remote async teamArchiveImpact({ runId }: Input<'teamArchiveImpact'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.archiveImpact(runId))
    return runtime.archiveImpact(runId)
  }
  @Remote async archiveTeam(request: Input<'archiveTeam'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(request.runId)) return this.federationCall(request.runId, fed => fed.archiveTeam(request.runId, request.expectedActiveSchedules))
    return runtime.archiveTeam(request.runId, request.expectedActiveSchedules)
  }

  @Remote async unarchiveTeam(request: Input<'unarchiveTeam'>) {
    const { runId } = runtimeMethods.unarchiveTeam[0].parse(request)
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.unarchiveTeam(runId))
    return runtime.unarchiveTeam(runId)
  }

  @Remote async deleteTeam({ runId }: Input<'deleteTeam'>) {
    const runtime = await this.readyRuntime()
    if (this.federated?.hasRun(runId)) return this.federationCall(runId, fed => fed.deleteTeam(runId))
    return runtime.deleteTeam(runId)
  }

  @Remote async addMember(request: Input<'addMember'>) {
    return (await this.readyRuntime()).addMember(request)
  }

  @Remote async renameSeat(request: Input<'renameSeat'>) {
    return (await this.readyRuntime()).renameSeat(request)
  }
  @Remote async promoteSeat(request: Input<'promoteSeat'>) {
    return (await this.readyRuntime()).promoteSeat(request)
  }

  @Remote async removeMember(request: Input<'removeMember'>) {
    return (await this.readyRuntime()).removeMember(request)
  }

  @Remote async versionDecision(request: Input<'versionDecision'>) {
    const runtime = await this.readyRuntime()
    const seat = this.federated?.findSeat(request.seatId)
    if (seat) return this.federationCall(seat.runId, fed => fed.version(request))
    return runtime.versionDecision(request)
  }

  @Remote async promptSeat(request: Input<'promptSeat'>) {
    const runtime = await this.readyRuntime()
    const seat = this.federated?.findSeat(request.seatId)
    if (seat) return this.federationCall(seat.runId, fed => fed.prompt(request))
    return runtime.promptSeat(request)
  }

  @Remote async seatModels(_request: Input<'seatModels'>) {
    return (await this.readyRuntime()).native.models()
  }
  @Remote async selectSeatModel(request: Input<'selectSeatModel'>) {
    const parsed = runtimeMethods.selectSeatModel[0].parse(request)
    const runtime = await this.readyRuntime()
    const seat = this.federated?.findSeat(parsed.seatId)
    if (seat) return this.federationCall(seat.runId, fed => fed.select(parsed))
    return runtime.selectSeatModel(parsed)
  }

  @Remote async roleDefaultFollowers(request: Input<'roleDefaultFollowers'>) {
    runtimeMethods.roleDefaultFollowers[0].parse(request)
    const runtime = await this.readyRuntime()
    const fed = await this.readyFederation()
    const rows = [...fed.activeRoleFollowers()]
    for (const run of this.index.runs.list()) {
      if (run.status !== 'active') continue
      const { seats } = runtime.getTeam(run.runId)
      for (const s of seats) {
        if (s.status !== 'active' || s.removedAt || s.removing || s.joining || !s.roleId) continue
        rows.push({
          runId: run.runId,
          teamTitle: run.title,
          seatId: s.seatId,
          displayName: s.displayName,
          roleId: s.roleId,
          generation: s.currentGeneration,
          modelSource: s.modelSource ?? 'role-default',
          ...(s.selection ? { selection: s.selection } : {}),
          editable: s.parentSeatId !== null,
        })
      }
    }
    return rows
  }

  private presetsRoot() {
    if (!this.roles) throw new Error('Role store is not initialized')
    return dirname(this.roles.root)
  }

  @Remote async listModelPresets(request: Input<'listModelPresets'>) {
    runtimeMethods.listModelPresets[0].parse(request)
    return withFederationFile(
      this.presetsRoot(),
      'model-presets.json',
      () => ({ version: 1 as const, presets: [] as ModelPreset[] }),
      (raw) => modelPresetsFile.parse(raw),
      async (doc) => [...doc.presets].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    )
  }

  @Remote async saveModelPreset(request: Input<'saveModelPreset'>) {
    const parsed = runtimeMethods.saveModelPreset[0].parse(request)
    const name = parsed.name.trim()
    const nameKey = name.toLowerCase()
    return withFederationFile(
      this.presetsRoot(),
      'model-presets.json',
      () => ({ version: 1 as const, presets: [] as ModelPreset[] }),
      (raw) => modelPresetsFile.parse(raw),
      async (doc, save) => {
        const byId = parsed.id ? doc.presets.find((p) => p.id === parsed.id) : undefined
        const byName = doc.presets.find((p) => p.name.trim().toLowerCase() === nameKey)
        const id = byId?.id ?? parsed.id ?? byName?.id ?? randomBytes(16).toString('hex')
        const entry: ModelPreset = {
          id,
          name,
          ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
          roleModels: parsed.roleModels,
          updatedAt: new Date().toISOString(),
        }
        doc.presets = [
          entry,
          ...doc.presets.filter((p) => p.id !== id && p.name.trim().toLowerCase() !== nameKey),
        ]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, MAX_MODEL_PRESETS)
        await save()
        return entry
      },
    )
  }

  @Remote async deleteModelPreset(request: Input<'deleteModelPreset'>) {
    const { id } = runtimeMethods.deleteModelPreset[0].parse(request)
    return withFederationFile(
      this.presetsRoot(),
      'model-presets.json',
      () => ({ version: 1 as const, presets: [] as ModelPreset[] }),
      (raw) => modelPresetsFile.parse(raw),
      async (doc, save) => {
        const before = doc.presets.length
        doc.presets = doc.presets.filter((p) => p.id !== id)
        if (doc.presets.length === before) return false
        await save()
        return true
      },
    )
  }

  @Remote async resetSeat(request: Input<'resetSeat'>) {
    const runtime = await this.readyRuntime()
    const seat = this.federated?.findSeat(request.seatId)
    if (seat) return this.federationCall(seat.runId, fed => fed.reset(request))
    return runtime.resetSeat(request)
  }

  @Remote async listGenerations(request: Input<'listGenerations'>) {
    await this.waitReady()
    const seat = this.federated?.findSeat(request.seatId)
    if (seat && this.federated) return this.federated.listGenerations(seat)
    return this.index.generations
      .list()
      .filter((g) => g.seatId === request.seatId)
      .sort((a, b) => a.generation - b.generation)
  }

  @Remote async rememberExperience({ roleId, body, title, when }: Input<'rememberExperience'>) {
    return (await this.readyRuntime()).training.rememberExperience(roleId, body, title, when)
  }

  @Remote async openTraining(request: Input<'openTraining'>) {
    const runtime = await this.readyRuntime()
    return runtime.ordered('training/' + request.roleId, () =>
      runtime.training.openTraining(request),
    )
  }
  @Remote async createTraining(request: Input<'createTraining'>) {
    const runtime = await this.readyRuntime()
    return runtime.ordered('training/' + request.roleId, () =>
      runtime.training.createTraining(request),
    )
  }

  @Remote async getTraining(request: Input<'getTraining'>) {
    const runtime = await this.readyRuntime()
    const row = await runtime.training.getTraining(request.trainingId)
    await runtime.native.retryLegacySessions([row.sessionId])
    return row
  }

  @Remote async listTrainings(request: Input<'listTrainings'>) {
    return (await this.readyRuntime()).training.listTrainings(request.roleId)
  }

  @Remote async confirmProposal(request: Input<'confirmProposal'>) {
    const runtime = await this.readyRuntime()
    return runtime.ordered('review/' + request.trainingId, () =>
      runtime.training.confirmProposal(request),
    )
  }

  @Remote checkUpdate({ force, statusOnly }: Input<'checkUpdate'>) {
    return this.updates.check(force, statusOnly)
  }

  @Remote async libraryInfo(_request: Input<'libraryInfo'>) {
    return { activePath: this.roles.root, configuredPath: this.pathSetting.get() }
  }

  @Remote async rejectProposal({ trainingId, proposalId }: Input<'rejectProposal'>) {
    const runtime = await this.readyRuntime()
    return runtime.ordered('review/' + trainingId, () =>
      this.index.training.update(trainingId, (row) => {
        const proposal = row.proposals?.find((p) => p.id === proposalId)
        if (!proposal || proposal.status === 'confirmed')
          throw new Error('Proposal is unavailable for rejection')
        return {
          ...row,
          proposals: row.proposals?.map((p) => (p.id === proposalId ? { ...p, status: 'rejected' } : p)),
        }
      }),
    )
  }

  @Remote createRole({ name, summary, defaultModel, defaultPermission }: Input<'createRole'>) {
    return this.roles.createRole(name, summary, { defaultModel, defaultPermission })
  }
  @Remote async deleteRole(request: Input<'deleteRole'>) {
    const runtime = await this.readyRuntime()
    return runtime.ordered('training/' + request.roleId, () =>
      runtime.training.deleteRole(request),
    )
  }
  @Remote async roleHistory({ roleId }: Input<'roleHistory'>) {
    return this.roles.roleHistory(roleId)
  }
  @Remote async restoreRole({ roleId, revision, expectedHash }: Input<'restoreRole'>) {
    return this.roles.restoreRole(roleId, revision, expectedHash)
  }
  @Remote listRoles() {
    return this.roles.listRoles()
  }
  @Remote listMemories(roleId: string) {
    return this.roles.listMemories(roleId)
  }
  @Remote readDocument(ref: FileRef) {
    return this.roles.readDocument(ref)
  }
  @Remote async saveDocument(request: EditRequest) {
    if (request.memoryId !== undefined) return this.roles.saveDocument(request)
    const { roleId } = request
    const hadDefault = !!this.roles.published(roleId)?.role.meta.defaultModel
    const result = await this.roles.saveDocument(request)
    // Do not resurrect a choice remembered before the role acquired explicit defaults.
    if (result.ok && !result.status.error && this.index.models.get(roleId) &&
        (hadDefault || this.roles.published(roleId)?.role.meta.defaultModel))
      await this.index.models.delete(roleId)
    return result
  }
  @Remote deleteDocument(request: DeleteRequest) {
    return request.memoryId === undefined && this.mounted
      ? this.deleteRole(request)
      : this.roles.deleteDocument(request)
  }
  @Remote readSnapshot(roleId: string, publishedRevision: number) {
    return this.roles.readSnapshot(roleId, publishedRevision)
  }
  @Remote rescan() {
    return this.roles.rescan()
  }
}
