import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId, type SessionEvent, type SessionEventInput } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-team'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import type { IndexRecord, ModelChoice } from '../../shared/index.js'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Input } from '../../shared/runtime.js'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'

class InvalidTeamMembership extends Error {}

// The JSONL host still reports a few per-log header validation failures as plain Errors.
function isSessionRecoveryError(error: unknown): boolean {
  const seen = new Set<Error>()
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    seen.add(cause)
    if (cause instanceof InvalidTeamMembership ||
      ['SessionPersistenceNotFoundError', 'SessionPersistenceCorruptionError', 'SessionFormatUnsupportedError',
        'WorkspaceUnknownSessionError', 'SessionAlreadyOwnedError'].includes(cause.name)) return true
    if ('code' in cause && ['SESSION_QUERY_SESSION_NOT_FOUND', 'SESSION_QUERY_CORRUPT_SESSION',
      'session/not-found', 'session/writer-held', 'session/agent-busy'].includes(String(cause.code))) return true
    if (cause.message.startsWith('corrupt session log "') ||
      cause.message === 'session header uses retired policy baseline fields' ||
      /^session generation filename identifies v\d+, but its header identifies v\d+$/.test(cause.message)) return true
  }
  return false
}

export class NativeTeam {
  constructor(readonly ctx: Context) {}
  private readonly deferredPresets = new Set<string>()
  private readonly silentBoot = new Map<string, string>()
  private readonly syncingTitles = new Set<string>()
  isSyncingTitle(sessionId: string) {
    return this.syncingTitles.has(sessionId)
  }
  consumeSilentBoot(sessionId: string, messages: readonly UserMessage[]) {
    const token = this.silentBoot.get(sessionId)
    if (!token || messages.length !== 1) return false
    const [message] = messages
    if (
      (message.source.kind !== 'agent-message' && message.source.kind !== 'user') ||
      !message.content.some((block) => block.type === 'text' && block.text === token)
    )
      return false
    this.silentBoot.delete(sessionId)
    return true
  }
  // Skip damaged session artifacts at startup; domain and filesystem failures still abort activation.
  async recoverOnStartup(subject: string, work: () => Promise<unknown>) {
    try {
      await work()
    } catch (error) {
      if (!isSessionRecoveryError(error)) throw error
      this.ctx.logger.warn(`Skipping ${subject} during startup: ${String(error)}`)
    }
  }
  async prepareLegacySession(id: string) {
    try {
      await this.migrateLegacyPreset(id)
      this.deferredPresets.delete(id)
    } catch (error) {
      // A second Desktop/Web host may currently own this session's writer.
      if (!(error instanceof Error && error.name === 'SessionAlreadyOwnedError')) throw error
      this.deferredPresets.add(id)
    }
  }
  async retryLegacySessions(ids: string[]) {
    for (const id of ids) {
      if (this.deferredPresets.has(id)) await this.prepareLegacySession(id)
    }
  }
  async syncLeaderTitle(run: IndexRecord<'team_runs'>, backfill = false) {
    const id = run.rootSessionId as SessionId
    const titles = this.ctx.get('sessionTitle')
    if (!titles) return
    try {
      // Titles are log events, not header fields. Check cold logs without opening an Agent.
      const live = this.ctx.agents.get(id)
      const teamPrefix = /^(?:团队|Team) · /
      if (backfill && !live && teamPrefix.test((await this.ctx.sessionQuery.readTitle(id))?.title ?? '')) return
      const { session } = live ?? await this.root(id)
      if (!backfill || !teamPrefix.test(titles.get(session)?.title ?? '')) {
        this.syncingTitles.add(id)
        try {
          titles.rename(session, (run.locale === 'en' ? 'Team · ' : '团队 · ') + run.title)
        } finally {
          this.syncingTitles.delete(id)
        }
      }
    } catch (error) {
      this.ctx.logger.warn(`Could not sync the workspace title for ${id}: ${String(error)}`)
    }
  }
  async attachLeader(run: IndexRecord<'team_runs'>) {
    const registry = this.ctx.workspaceRegistry
    const id = run.rootSessionId as SessionId
    try {
      const workspace = await registry.resolveByPath(run.workspaceCwd) ?? await registry.create(run.workspaceCwd)
      if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id)
    } catch (error) {
      this.ctx.logger.warn(`Could not attach team ${run.runId} to ${run.workspaceCwd}: ${String(error)}`)
    }
  }
  async models() {
    const catalog = await this.ctx.modelController.catalog()
    const def = catalog.default
    return catalog.groups.flatMap((group) =>
      group.models.map((model) => {
        const isDefault = def?.provider === group.id && def?.model === model.id
        return {
          provider: group.id,
          model: model.id,
          name: model.name,
          defaultEffort: (isDefault && def?.reasoningEffort) || model.reasoning?.defaultEffort,
          efforts: (model.reasoning?.efforts ?? []).map(({ id, name }) => ({ id, name })),
          ...(isDefault ? { isDefault: true } : {}),
        }
      }),
    )
  }
  select(agent: Agent, choice: ModelChoice) {
    agent.model.select(choice as Parameters<Agent['model']['select']>[0])
  }
  followPermission(rootId: string, child: Agent, saved?: string) {
    const presets = this.ctx.get('permissionPresets')
    if (!presets) return
    const leader = this.ctx.agents.get(rootId as SessionId)
    let mode = saved
    try {
      if (leader) mode = presets.current(leader.session)
      if (!mode) throw new Error('Team leader permission is unavailable')
    } catch (error) {
      this.ctx.logger.warn(`Could not read permissions for team leader ${rootId}: ${String(error)}`)
      return
    }
    if (mode !== 'custom') {
      presets.set(child.session, mode)
      return
    }
    try {
      const sandbox = this.ctx.get('sandboxPolicy')
      const approval = this.ctx.get('approval')
      if (!leader || !sandbox?.resolve || !approval?.overrideOf || !child.session.append)
        throw new Error('Host permission controls or live leader unavailable')
      const sandboxMode = sandbox.resolve({ session: leader.session }).mode
      const policyOf = (agent: Agent) => approval.overrideOf(agent.session) ?? approval.config.policy ?? 'ask'
      const policy = policyOf(leader)
      const changes: SessionEventInput[] = []
      if (sandboxMode !== sandbox.resolve({ session: child.session }).mode)
        changes.push(['sandbox/mode', { mode: sandboxMode }])
      if (policy !== policyOf(child))
        changes.push(['approval/policy', { policy }])
      // These events are the native setters' durable state. Commit both changes together.
      if (changes.length) child.session.append(changes)
    } catch (error) {
      this.ctx.logger.warn(`Could not mirror custom permissions from ${rootId} to ${child.id}: ${String(error)}`)
    }
  }
  async exists(id: string) {
    try {
      using observation = await this.ctx.sessionQuery.observeSession(id as SessionId, { projectionMode: 'none' })
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND')
        return false
      throw error
    }
  }
  // The immutable header names the creation preset. Both root and child restore use
  // the latest selection event, so migration can preserve the entire conversation.
  private async migrateLegacyPreset(id: string) {
    const sid = id as SessionId
    const persistence = this.ctx.sessionPersistence
    const registry = this.ctx.get('agentPresets')
    if (!registry) return
    const stored = await persistence.stat(sid)
    if (!stored) {
      this.ctx.logger.warn(`Skipping preset migration for missing session ${id}`)
      return
    }
    if (stored.header.agentPreset !== 'role-team') return
    const selection = (events: readonly SessionEvent[]) =>
      events.findLast((event) => event.type === 'agent-preset/selected')?.data.agentPreset ?? 'role-team'
    const reader = await persistence.open(sid, 'read')
    try {
      if (selection((await reader.read()).events) !== 'role-team') return
    } finally {
      await reader.close()
    }
    const target = await registry.resolve(registry.defaultId === 'role-team' ? 'standard' : undefined)
    if (target.broken) throw new Error(target.broken)
    const writer = await persistence.open(sid, 'write')
    try {
      const { events } = await writer.read()
      if (selection(events) !== 'role-team') return
      await writer.append([
        {
          type: 'agent-preset/selected',
          seq: SessionSeq(events.length),
          time: Date.now(),
          data: { agentPreset: target.id },
        },
      ])
      await writer.flush()
    } finally {
      await writer.close()
    }
  }
  async create(id: string, cwd: string, preset?: string) {
    const result = await this.ctx.sessionController.create({
      sessionId: id as SessionId,
      cwd,
      agentPreset:
        preset ?? (this.ctx.get('agentPresets')?.defaultId === 'role-team' ? 'standard' : undefined),
    })
    if (result.sessionId !== id) throw new Error('Session identity changed during creation')
  }
  async root(id: string) {
    await this.retryLegacySessions([id])
    const result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result) throw result.error
    return result.agent
  }
  async enable(id: string) {
    await this.ctx.get('agentTeams')?.setEnabled(await this.root(id), true)
  }
  async prompt(id: string, child: boolean, input: Input<'promptSeat'>) {
    const requestId = input.requestId as SessionPromptRequest['requestId']
    const sessionId = id as SessionId
    const content = [{ type: 'text' as const, text: input.text }]
    const signal = new AbortController().signal
    if (child)
      await this.ctx.subagents.prompt(
        { requestId, childSessionId: sessionId, delivery: input.delivery, content },
        signal,
      )
    else
      await this.ctx.sessionController.prompt(
        { requestId, sessionId, mode: input.delivery, content },
        signal,
      )
    return { accepted: true as const, sessionId: id }
  }
  isArchived(id: string) {
    return this.ctx.workspaceRegistry.archivedSessionIds.includes(id as SessionId)
  }
  isSeatRunning(id: string) {
    return this.ctx.agents.get(id as SessionId)?.status === 'running'
  }
  async archive(id: string) {
    const live = this.ctx.agents.get(id as SessionId)
    await this.ctx.workspaceRegistry.archiveSession(id as SessionId, { stopActivity: true })
    await live?.whenIdle()
  }
  async archiveIfIdle(id: string) {
    if (this.isArchived(id)) return
    await this.ctx.workspaceRegistry.archiveSession(id as SessionId)
  }
  async purgeSessions(ids: Iterable<string>, workspaceCwd?: string) {
    const queue = [...new Set([...ids].filter((id) => typeof id === 'string' && id.length > 0))]
    const all = new Set<string>(queue)
    const subagents = this.ctx.get('subagents')
    if (subagents?.listDescendants) {
      for (const id of queue) {
        try {
          const descendants = await subagents.listDescendants(id as SessionId)
          for (const entry of descendants) {
            if (entry?.id) all.add(String(entry.id))
          }
        } catch {
          // Cold, missing, or non-root sessions have no resolvable subagent tree.
        }
      }
    }
    const resolveWorkspaceDir = (ws: { defaultEnvironmentId?: unknown; path?: string }) => {
      if (ws.defaultEnvironmentId !== undefined && this.ctx.workspaceRegistry.environments?.mainDirectory) {
        try {
          return this.ctx.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId as never)
        } catch {
          return undefined
        }
      }
      return ws.path
    }
    for (const id of all) {
      const sid = id as SessionId
      for (const workspace of this.ctx.workspaceRegistry.list()) {
        const wsDir = resolveWorkspaceDir(workspace as { defaultEnvironmentId?: unknown; path?: string })
        if ((workspaceCwd && wsDir === workspaceCwd) || workspace.sessionIds.includes(sid)) {
          try {
            await workspace.detachSession(sid)
          } catch (error) {
            this.ctx.logger.warn(`Could not detach session ${id} from workspace ${wsDir ?? workspace.id}: ${String(error)}`)
          }
        }
      }
      const liveAgent = this.ctx.agents.get(sid)
      const sessionStore = this.ctx.get('sessions') as
        | { get?(id: SessionId): unknown; flush?(session: unknown): Promise<boolean> }
        | undefined
      const liveSession = liveAgent?.session ?? sessionStore?.get?.(sid)
      if (liveAgent) {
        try {
          await this.archive(id)
        } catch (error) {
          this.ctx.logger.warn(`Could not archive live session ${id} during team deletion: ${String(error)}`)
        }
      } else if (!this.isArchived(id)) {
        try {
          await this.ctx.workspaceRegistry.archiveSession(sid)
        } catch {
          // Session may already be absent from persistence.
        }
      }
      if (liveSession && sessionStore?.flush) {
        try {
          await sessionStore.flush(liveSession)
        } catch (error) {
          this.ctx.logger.warn(`Could not flush session ${id} before deletion: ${String(error)}`)
        }
      }
      let removedFromDisk = false
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence?.stat) {
        try {
          const stored = await persistence.stat(sid)
          const loc = stored?.location as { kind?: string; path?: string } | undefined
          if (
            loc?.kind === 'jsonl' &&
            typeof loc.path === 'string' &&
            stored?.header?.id === sid &&
            /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(basename(loc.path))
          ) {
            const dir = dirname(loc.path)
            if (dir && dir !== dirname(dir) && basename(dir).length > 0) {
              await rm(dir, { recursive: true, force: true })
              removedFromDisk = true
            }
          }
        } catch (error) {
          this.ctx.logger.warn(`Could not delete persisted session directory for ${id}: ${String(error)}`)
        }
      }
      try {
        this.ctx.emit('api-session/removed', sid)
      } catch {
        // Ignore when no session-controller frontend listener is mounted.
      }
      if (removedFromDisk && !liveAgent && !liveSession && this.isArchived(id)) {
        try {
          await this.ctx.workspaceRegistry.unarchiveSession(sid)
        } catch {
          // Best-effort archive-list cleanup for permanently erased cold sessions.
        }
      }
    }
  }
  async unfinishedTasks(rootId: string, sessionId: string) {
    const teams = this.ctx.get('agentTeams')
    if (!teams) return 0
    const root = await this.root(rootId)
    return teams
      .listTasks(root)
      .filter((t) => t.ownerId === sessionId && (t.status === 'pending' || t.status === 'in_progress'))
      .length
  }
  async spawn(
    rootId: string,
    parentId: string,
    childId: string,
    name: string,
    label: string,
    locale: 'zh' | 'en' = 'zh',
  ) {
    const root = await this.root(rootId)
    const catalog = await this.ctx.subagents.listDescendants(root.id)
    const existing = catalog.find((entry) => entry.id === childId)
    if (existing) {
      if (existing.kind === 'child' && existing.parentId === parentId && existing.mode === 'continuable')
        return
      throw new InvalidTeamMembership('Reserved session has conflicting native membership')
    }
    if (parentId === rootId) return this.spawnChild(root, childId, name, label)

    // A continuable member can unload as soon as its reply settles. Wake it through
    // the native tree and hold normal settlement only until child admission completes.
    const admission = Promise.withResolvers<void>()
    const detach = this.ctx.on('agent/turn-stopping', ({ agent }) =>
      agent.id === parentId ? admission.promise : undefined,
    )
    try {
      await this.ctx.subagents.sendMessage(
        root, parentId as SessionId,
        [{ type: 'text', text: locale === 'zh' ? '即将有新成员加入，请待命。' : 'Stand by for a team membership change.' }],
        { signal: new AbortController().signal },
      )
      const parent = this.ctx.agents.get(parentId as SessionId)
      if (!parent || this.ctx.subagents.rootOf(parent) !== root) throw new InvalidTeamMembership('Team parent is unavailable')
      await this.spawnChild(parent, childId, name, label)
    } finally {
      admission.resolve()
      detach()
    }
  }

  private async spawnChild(parent: Agent, childId: string, name: string, label: string) {
    const provider = this.ctx.subagents.getProvider('spawn')
    if (!provider?.continuable || provider.inheritsParentContext !== false)
      throw new Error('Fresh continuable spawn provider required')
    const token = `role-team-admit:${randomUUID()}`
    this.silentBoot.set(childId, token)
    try {
      const activation = await this.ctx.subagents.startActivation({
        parent,
        childId: childId as SessionId,
        name,
        label,
        provider: 'spawn',
        delivery: 'caller',
        maxDepth: 8,
        signal: new AbortController().signal,
        prompt: [{ type: 'text', text: token }],
      })
      await activation.result
    } finally {
      this.silentBoot.delete(childId)
    }
  }
  async transfer(rootId: string, oldId: string, newId: string) {
    const teams = this.ctx.get('agentTeams')
    if (!teams) return
    const root = await this.root(rootId)
    for (let attempt = 0; attempt < 16; attempt++) {
      const tasks = teams
        .listTasks(root)
        .filter((t) => t.ownerId === oldId && (t.status === 'pending' || t.status === 'in_progress'))
      if (!tasks.length) return
      for (const task of tasks) {
        try {
          await teams.updateTask(root, {
            action: 'reassign',
            taskId: task.id,
            expectedRevision: task.revision,
            owner: newId as SessionId,
          })
        } catch (error) {
          const current = teams.listTasks(root).find((t) => t.id === task.id)
          if (current?.revision === task.revision) throw error
        }
      }
    }
    throw new Error('Task board is changing. Retry this generation to finish the transfer.')
  }
}
