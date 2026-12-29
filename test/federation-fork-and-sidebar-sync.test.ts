import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import Teams from '@deepseek-ai/dsh-agent-team'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import Schedule from '@deepseek-ai/dsh-schedule'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import SessionReferences from '@deepseek-ai/dsh-session-reference'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Workspace from '@deepseek-ai/dsh-workspace'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type RoleTeam from '../src/host/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

class Catalog extends Query {
  async searchSessions(): Promise<never> { throw new Error('Outside this fixture') }
  async searchEvents(): Promise<never> { throw new Error('Outside this fixture') }
}

class TextUploads extends Service {
  constructor(ctx: Context) { super(ctx, 'fileUploads') }
  registerAgentResolver() { return () => {} }
  bindPrompt() { return { commit() {}, [Symbol.dispose]() {} } }
}

type ScriptedReply = {
  calls?: { name: string; args?: Record<string, unknown> }[]
  text?: string
  beforeFinish?: (signal: AbortSignal | undefined) => Promise<void>
}

class Adapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  script?: (request: GenerateOptions) => Promise<ScriptedReply>
  reply = 'ack'

  async listModels(provider: string) { return [{ id: 'fixture', name: 'fixture', provider }] }
  async resolveModel(provider: string, id: string) { return { id, provider, name: id } }

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const response = await this.script?.(request)
    if (request.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
      return
    }
    if (response?.beforeFinish) {
      await response.beforeFinish(request.signal)
      if (request.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
        return
      }
    }
    const calls = response?.calls ?? []
    if (calls.length) {
      for (const [index, call] of calls.entries()) {
        const id = crypto.randomUUID() as ToolCallId
        const args = JSON.stringify(call.args ?? {})
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = response?.text ?? this.reply
    if (text) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('Timed out waiting for condition')
}

describe('Sidebar archive/unarchive/rename sync & whole-team fork', () => {
  let folder: string
  let cwd: string
  let cwd2: string
  let ctx: Context
  let service: RoleTeam
  let model: Adapter

  const roleA = 'role-alpha'
  const roleB = 'role-beta'

  async function boot() {
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(Json, { root: join(folder, 'tables') })
    await ctx.plugin(Domain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'native' } })
    await ctx.plugin(Persistence, { root: join(folder, 'logs') })
    await ctx.plugin(Catalog)
    await ctx.plugin(Workspace)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(Teams)
    await ctx.plugin(BoardTools)
    ctx.baseUrl = new URL('../', import.meta.url).href
    await ctx.plugin(Loader)
    await ctx.plugin(AgentPresets, { default: 'ordinary' })
    await ctx.plugin(AgentPreset, {
      id: 'ordinary',
      plugins: [{ id: 'fs', name: '@deepseek-ai/dsh-tool-fs' }],
    })
    await ctx.plugin(DefaultModel, { provider: 'fixture', model: 'fixture' })
    await ctx.plugin(Attachments, { dshHome: folder })
    await ctx.plugin(TextUploads)
    await ctx.plugin(Registry)
    await ctx.plugin(RemoteAccess)
    await ctx.plugin(Gateway)
    await ctx.plugin(SessionController)
    await ctx.plugin(ModelController)
    await ctx.plugin(SessionReferences)
    model = new Adapter()
    ctx.llm.registerAdapter(['fixture'], model)
    await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
    await ctx.plugin(Schedule)
    const fiber = ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(folder, 'roles') })
    await fiber
    service = ctx.roleTeam
    await service.saveDocument({
      roleId: roleA,
      text: serializeMarkdown({ id: roleA, name: 'Alpha', summary: 'Alpha specialist' }, 'ALPHA-BODY'),
      expectedHash: null,
    })
    await service.saveDocument({
      roleId: roleB,
      text: serializeMarkdown({ id: roleB, name: 'Beta', summary: 'Beta specialist' }, 'BETA-BODY'),
      expectedHash: null,
    })
  }

  async function createThreeLayerTeam(title = 'Alpha Team', locale: 'zh' | 'en' = 'zh') {
    return service.createFederatedTeam({
      operationId: 'fork-sync-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title,
      locale,
      leaderSeatId: 'chief',
      seats: [
        { seatId: 'chief', parentSeatId: null, roleId: roleA, displayName: 'Chief' },
        { seatId: 'mgr-a', parentSeatId: 'chief', roleId: roleA, displayName: 'Manager A' },
        { seatId: 'mgr-b', parentSeatId: 'chief', roleId: roleB, displayName: 'Manager B' },
        { seatId: 'dev-1', parentSeatId: 'mgr-a', roleId: roleB, displayName: 'Dev 1' },
      ],
    })
  }

  async function resolveSeat(sessionId: string): Promise<Agent> {
    const res = await ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in res) throw res.error
    return res.agent
  }

  async function promptSeat(agent: Agent, text: string) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }

  async function callTool(agent: Agent, name: string, args: Record<string, unknown>) {
    const step = ToolStep.capture(ctx.tools, agent)
    const batch = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      toolStep: step,
      calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0].result
  }

  beforeEach(async () => {
    folder = await mkdtemp(join(process.cwd(), 'node_modules', '.fork-sync-'))
    cwd = join(folder, 'project-a')
    cwd2 = join(folder, 'project-b')
    await mkdir(cwd)
    await mkdir(cwd2)
    await boot()
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })

  it('syncs sidebar archive & unarchive across all seats, stops running seats and private subagents, and pauses schedules', async () => {
    const team = await createThreeLayerTeam('Archive Sync Team')
    const runId = team.run.runId
    const leaderSeat = team.seats.find(s => s.seatId === 'chief')!
    const devSeat = team.seats.find(s => s.seatId === 'dev-1')!
    const mgrASeat = team.seats.find(s => s.seatId === 'mgr-a')!
    const mgrBSeat = team.seats.find(s => s.seatId === 'mgr-b')!

    const memberSchedule = await service.createTeamSchedule({
      runId,
      ownerSeatId: mgrASeat.seatId,
      title: 'Member daily sync',
      prompt: 'Check group status',
      timing: { kind: 'every', every_seconds: 3600 },
    })
    expect(memberSchedule.status).toBe('active')

    // Start a real running turn + private subagent under dev-1
    const devAgent = await resolveSeat(devSeat.currentSessionId)
    let subStarted = false
    let subAborted = false
    model.script = async () => ({
      beforeFinish: async (signal) => {
        subStarted = true
        await new Promise<void>(resolve => {
          if (signal?.aborted) { subAborted = true; resolve(); return }
          signal?.addEventListener('abort', () => { subAborted = true; resolve() }, { once: true })
        })
      },
      text: 'done',
    })
    const act = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: devAgent,
      name: 'bg-research',
      label: 'bg-research',
      delivery: 'parent',
      prompt: [{ type: 'text', text: 'background research' }],
      maxDepth: 2,
      signal: new AbortController().signal,
    })
    const child = ctx.agents.get(act.childId)!
    await waitFor(() => subStarted && child.status === 'running')

    // Archive leader row from sidebar (native DSH workspace archive)
    await ctx.workspaceRegistry.archiveSession(leaderSeat.currentSessionId as SessionId, { stopActivity: true })

    await waitFor(async () => (await service.getFederatedTeam({ runId })).meta.status === 'archived')
    expect(subAborted).toBe(true)
    for (const s of [leaderSeat, mgrASeat, mgrBSeat, devSeat]) {
      expect(ctx.workspaceRegistry.archivedSessionIds).toContain(s.currentSessionId)
    }
    const schedulesAfterArchive = await service.teamSchedules({ runId })
    expect(schedulesAfterArchive.filter(s => s.status === 'active')).toEqual([])
    const memberScheduleAfter = schedulesAfterArchive.find(s => s.id === memberSchedule.id)
    if (memberScheduleAfter) expect(memberScheduleAfter.status).toBe('paused')
    // Archiving must NOT delete persisted session logs on disk.
    for (const s of [leaderSeat, devSeat]) {
      expect(await ctx.sessionPersistence.stat(s.currentSessionId as SessionId)).not.toBeNull()
    }

    // Unarchive leader row from sidebar -> full team automatically restores
    model.script = undefined
    await ctx.workspaceRegistry.unarchiveSession(leaderSeat.currentSessionId as SessionId)

    await waitFor(async () => (await service.getFederatedTeam({ runId })).meta.status === 'active')
    for (const s of [leaderSeat, mgrASeat, mgrBSeat, devSeat]) {
      expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(s.currentSessionId)
    }
    const ws = await ctx.workspaceRegistry.resolveByPath(cwd)
    expect(ws?.sessionIds).toContain(leaderSeat.currentSessionId)
  })

  it('syncs sidebar user rename bidirectionally for federated teams without self-reentry loops', async () => {
    const team = await createThreeLayerTeam('Original Name')
    const runId = team.run.runId
    const leaderSeat = team.seats.find(s => s.seatId === 'chief')!
    const devSeat = team.seats.find(s => s.seatId === 'dev-1')!
    const leaderAgent = await resolveSeat(leaderSeat.currentSessionId)
    const devAgent = await resolveSeat(devSeat.currentSessionId)

    // Case 1: user renames keeping the "团队 · " prefix
    ctx.sessionTitle.rename(leaderAgent.session, '团队 · 改名测试一')
    await waitFor(async () => (await service.getFederatedTeam({ runId })).meta.title === '改名测试一')
    expect(ctx.sessionTitle.get(leaderAgent.session)?.title).toBe('团队 · 改名测试一')
    expect(ctx.sessionTitle.get(devAgent.session)?.title).toBe('Dev 1 · 改名测试一')

    // Case 2: user types a plain name without prefix -> team renamed & leader canonicalized
    ctx.sessionTitle.rename(leaderAgent.session, '极简项目名')
    await waitFor(async () => (await service.getFederatedTeam({ runId })).meta.title === '极简项目名')
    expect(ctx.sessionTitle.get(leaderAgent.session)?.title).toBe('团队 · 极简项目名')
    expect(ctx.sessionTitle.get(devAgent.session)?.title).toBe('Dev 1 · 极简项目名')
  })

  it('forks an entire federated team with zero-copy history, mixed warm/cold seats, cloned charter/briefs/tasks, and zero spurious turn-1 notices (including chained forks)', async () => {
    const team = await createThreeLayerTeam('Mission Alpha')
    const sourceRunId = team.run.runId
    const chiefSeat = team.seats.find(s => s.seatId === 'chief')!
    const mgrASeat = team.seats.find(s => s.seatId === 'mgr-a')!
    const mgrBSeat = team.seats.find(s => s.seatId === 'mgr-b')!
    const dev1Seat = team.seats.find(s => s.seatId === 'dev-1')!

    // Populate Charter, Manager A Scoped Brief, and TaskBoard
    const charterRes = await service.saveTeamCharter({
      runId: sourceRunId,
      text: 'Global goal: ship v2 cleanly.',
      expectedHash: null,
    })
    expect(charterRes.ok).toBe(true)
    const briefRes = await service.saveScopedBrief({
      runId: sourceRunId,
      ownerSeatId: mgrASeat.seatId,
      text: 'Group A constraint: strict TypeScript only.',
      expectedHash: null,
    })
    expect(briefRes.ok).toBe(true)

    const chiefAgent = await resolveSeat(chiefSeat.currentSessionId)
    const mgrAAgent = await resolveSeat(mgrASeat.currentSessionId)
    const dev1Agent = await resolveSeat(dev1Seat.currentSessionId)
    // Leave Manager B completely cold (0 turns) to verify mixed warm + cold fork!

    // Create a task on the TaskBoard owned by Dev 1
    const taskCreateRes = await callTool(mgrAAgent, 'team_task_create', {
      title: 'Build parser',
      description: 'Implement AST parser',
      owner: 'Dev 1',
      writeScopes: ['src/parser'],
    })
    expect(taskCreateRes.isError).not.toBe(true)

    // Run completed turns on Chief, Manager A, and Dev 1 so notices (topology, charter, brief, policy) commit
    await promptSeat(chiefAgent, 'Chief turn 1: remember code-word ORION-7')
    await promptSeat(mgrAAgent, 'Manager A turn 1: remember code-word VEGA-9')
    await promptSeat(dev1Agent, 'Dev 1 turn 1: remember code-word SIRIUS-3')

    // Reject fork while a seat is running
    let releaseBusy!: () => void
    let busyStarted = false
    model.script = async () => ({
      beforeFinish: async (signal) => {
        busyStarted = true
        await new Promise<void>(resolve => {
          releaseBusy = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      text: 'busy done',
    })
    chiefAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'busy turn' }] }))
    await waitFor(() => busyStarted)
    await expect(service.forkTeam({ runId: sourceRunId })).rejects.toThrow(/TEAM_BUSY_REORG_BLOCKED|busy/i)
    model.script = undefined
    releaseBusy()
    await chiefAgent.whenIdle()

    // Now fork the idle team!
    const forked = await service.forkTeam({
      runId: sourceRunId,
      title: 'Mission Beta',
    })
    expect(forked.title).toBe('Mission Beta')
    expect(forked.workspaceCwd).toBe(cwd)
    expect(forked.forkedSeatCount).toBe(3)
    expect(forked.freshSeatCount).toBe(1)
    expect(forked.runId).not.toBe(sourceRunId)

    const detail = await service.getFederatedTeam({ runId: forked.runId })
    expect(detail.meta.title).toBe('Mission Beta')
    expect(detail.meta.status).toBe('active')
    expect(detail.seats).toHaveLength(4)

    // Verify all seatIds and sessionIds are distinct from source
    const sourceSeatIds = new Set(team.seats.map(s => s.seatId))
    const sourceSessionIds = new Set(team.seats.map(s => s.currentSessionId))
    for (const s of detail.seats) {
      expect(sourceSeatIds.has(s.seatId)).toBe(false)
      expect(sourceSessionIds.has(s.currentSessionId)).toBe(false)
    }

    // Verify org tree hierarchy & bindings
    const fChief = detail.seats.find(s => s.displayName === 'Chief')!
    const fMgrA = detail.seats.find(s => s.displayName === 'Manager A')!
    const fMgrB = detail.seats.find(s => s.displayName === 'Manager B')!
    const fDev1 = detail.seats.find(s => s.displayName === 'Dev 1')!
    expect(detail.run.leaderSeatId).toBe(fChief.seatId)
    expect(fChief.parentSeatId).toBeNull()
    expect(fMgrA.parentSeatId).toBe(fChief.seatId)
    expect(fMgrB.parentSeatId).toBe(fChief.seatId)
    expect(fDev1.parentSeatId).toBe(fMgrA.seatId)
    expect(fDev1.roleId).toBe(roleB)

    // Verify Charter, Scoped Brief, and TaskBoard cloned with remapped seatIds and exact hashes
    expect(detail.charter?.text).toBe('Global goal: ship v2 cleanly.')
    expect(detail.charter?.hash).toBe(charterRes.charter?.hash)
    expect(detail.briefs).toHaveLength(1)
    expect(detail.briefs[0].ownerSeatId).toBe(fMgrA.seatId)
    expect('brief' in briefRes && briefRes.brief).toBeTruthy()
    if ('brief' in briefRes && briefRes.brief) {
      expect(detail.briefs[0].briefId).toBe(briefRes.brief.briefId)
      expect(detail.briefs[0].hash).toBe(briefRes.brief.hash)
    }
    expect(detail.tasks.tasks).toHaveLength(1)
    expect(detail.tasks.tasks[0].title).toBe('Build parser')
    expect(detail.tasks.tasks[0].ownerSeatId).toBe(fDev1.seatId)
    expect(detail.tasks.tasks[0].assignedBySeatId).toBe(fMgrA.seatId)

    // Verify leader workspace attachment & canonical title
    const ws = await ctx.workspaceRegistry.resolveByPath(cwd)
    expect(ws?.sessionIds).toContain(fChief.currentSessionId)
    const leaderTitle = await ctx.sessionQuery.readTitle(fChief.currentSessionId as SessionId)
    expect(leaderTitle?.title).toBe('团队 · Mission Beta')

    // Verify KV-cache preservation: Turn 1 on forked Chief and forked Dev 1 must inherit
    // history AND emit ZERO spurious topology / charter / scoped-brief / policy notices!
    const forkedChiefAgent = await resolveSeat(fChief.currentSessionId)
    const forkedDev1Agent = await resolveSeat(fDev1.currentSessionId)
    expect(forkedChiefAgent.session.inheritedEventCount).toBeGreaterThan(0)
    expect(forkedDev1Agent.session.inheritedEventCount).toBeGreaterThan(0)

    const chiefSeqBefore = forkedChiefAgent.session.seq
    const devSeqBefore = forkedDev1Agent.session.seq
    await promptSeat(forkedChiefAgent, 'Forked chief next turn')
    await promptSeat(forkedDev1Agent, 'Forked dev1 next turn')

    const chiefNewEvents = await forkedChiefAgent.session.readEvents(chiefSeqBefore)
    const devNewEvents = await forkedDev1Agent.session.readEvents(devSeqBefore)
    const noticeKinds = (events: readonly { type: string; data?: unknown }[]) =>
      events
        .filter(e => e.type === 'user/message')
        .map(e => (e.data as { source?: { kind?: string } })?.source?.kind)
        .filter((k): k is string => !!k && k.startsWith('team-'))

    const forbiddenSpurious = new Set([
      'team-topology',
      'team-charter',
      'team-scoped-brief',
      'team-own-scoped-brief',
      'team-policy',
    ])
    expect(noticeKinds(chiefNewEvents).filter(k => forbiddenSpurious.has(k))).toEqual([])
    expect(noticeKinds(devNewEvents).filter(k => forbiddenSpurious.has(k))).toEqual([])

    // Verify cold seat Manager B opens cleanly as a fresh root
    const forkedMgrBAgent = await resolveSeat(fMgrB.currentSessionId)
    expect(forkedMgrBAgent.session.inheritedEventCount).toBe(0)
    await promptSeat(forkedMgrBAgent, 'Hello cold manager B')

    // Verify independence: editing charter in fork does NOT change source charter
    await service.saveTeamCharter({
      runId: forked.runId,
      text: 'Forked universe goal only.',
      expectedHash: detail.charter!.hash,
    })
    expect((await service.getFederatedTeam({ runId: sourceRunId })).charter?.text).toBe('Global goal: ship v2 cleanly.')
    expect((await service.getFederatedTeam({ runId: forked.runId })).charter?.text).toBe('Forked universe goal only.')

    // Verify recursive fork (A -> B -> C) ALSO preserves KV cache (zero spurious topology notices)!
    const forkedTwice = await service.forkTeam({
      runId: forked.runId,
      title: 'Mission Gamma',
    })
    const detailC = await service.getFederatedTeam({ runId: forkedTwice.runId })
    const cDev1 = detailC.seats.find(s => s.displayName === 'Dev 1')!
    const cDev1Agent = await resolveSeat(cDev1.currentSessionId)
    expect(cDev1Agent.session.inheritedEventCount).toBeGreaterThan(0)
    const cDevSeqBefore = cDev1Agent.session.seq
    await promptSeat(cDev1Agent, 'Recursive fork turn')
    const cDevNewEvents = await cDev1Agent.session.readEvents(cDevSeqBefore)
    expect(noticeKinds(cDevNewEvents).filter(k => forbiddenSpurious.has(k))).toEqual([])

    // Verify archived team can be forked into a brand-new working directory
    // (including overriding a historical workspace-root/change event)
    await ctx.workingDirectory.set(chiefAgent, cwd)
    await service.archiveTeam({ runId: sourceRunId })
    expect((await service.getFederatedTeam({ runId: sourceRunId })).meta.status).toBe('archived')
    const forkedFromArchive = await service.forkTeam({
      runId: sourceRunId,
      title: 'Mission From Archive',
      workspaceCwd: cwd2,
    })
    expect(forkedFromArchive.workspaceCwd).toBe(cwd2)
    const archiveForkDetail = await service.getFederatedTeam({ runId: forkedFromArchive.runId })
    expect(archiveForkDetail.meta.status).toBe('active')
    expect(archiveForkDetail.meta.workspaceCwd).toBe(cwd2)
    const ws2 = await ctx.workspaceRegistry.resolveByPath(cwd2)
    expect(ws2?.sessionIds).toContain(forkedFromArchive.rootSessionId)
    const archiveForkLeader = await resolveSeat(forkedFromArchive.rootSessionId)
    expect(ctx.workingDirectory.get(archiveForkLeader.session)).toBe(cwd2)
  })

  it('syncs sidebar rename & unarchive for legacy native-tree teams and rolls back cleanly on mid-fork error', async () => {
    // 1. Legacy native-tree team rename + archive/unarchive sync
    const legacy = await service.createTeam({
      title: 'Legacy Team',
      roleId: roleA,
      workspaceCwd: cwd,
      locale: 'zh',
    })
    const legacyRunId = legacy.run.runId
    const legacyLeader = await resolveSeat(legacy.run.rootSessionId)
    ctx.sessionTitle.rename(legacyLeader.session, '团队 · 旧版改名')
    await waitFor(async () => (await service.getTeam({ runId: legacyRunId })).run.title === '旧版改名')
    expect(ctx.sessionTitle.get(legacyLeader.session)?.title).toBe('团队 · 旧版改名')

    await service.archiveTeam({ runId: legacyRunId })
    expect((await service.getTeam({ runId: legacyRunId })).run.status).toBe('archived')
    await ctx.workspaceRegistry.unarchiveSession(legacy.run.rootSessionId as SessionId)
    await waitFor(async () => (await service.getTeam({ runId: legacyRunId })).run.status === 'active')

    // Reject forkTeam on legacy team
    await expect(service.forkTeam({ runId: legacyRunId })).rejects.toThrow(/federated/i)

    // 2. Atomic rollback if session fork fails mid-way on the 2nd seat
    const team = await createThreeLayerTeam('Rollback Team')
    const chiefAgent = await resolveSeat(team.seats.find(s => s.seatId === 'chief')!.currentSessionId)
    const mgrAAgent = await resolveSeat(team.seats.find(s => s.seatId === 'mgr-a')!.currentSessionId)
    await promptSeat(chiefAgent, 'Chief hello')
    await promptSeat(mgrAAgent, 'MgrA hello')

    const teamsBefore = (await service.listTeams({})).length
    const originalObserve = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    let forkCalls = 0
    ctx.sessionQuery.observeSession = (async (sessionId: SessionId, opts?: unknown) => {
      const obs = await originalObserve(sessionId, opts as never)
      const origFork = obs.data.fork.bind(obs.data)
      obs.data.fork = async (childId, forkOpts) => {
        forkCalls++
        if (forkCalls === 2) throw new Error('Simulated disk fork failure')
        return origFork(childId, forkOpts)
      }
      return obs
    }) as typeof ctx.sessionQuery.observeSession

    try {
      await expect(service.forkTeam({ runId: team.run.runId, title: 'Should Rollback' })).rejects.toThrow('Simulated disk fork failure')
    } finally {
      ctx.sessionQuery.observeSession = originalObserve
    }
    expect((await service.listTeams({})).length).toBe(teamsBefore)
  })

  it('re-emits team-topology on Turn 1 when sibling displayNames collide, and keeps post-fork delegations isolated from source', async () => {
    const team = await service.createFederatedTeam({
      operationId: 'dup-names-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title: 'Duplicate Names Team',
      locale: 'zh',
      leaderSeatId: 'lead',
      seats: [
        { seatId: 'lead', parentSeatId: null, roleId: roleA, displayName: 'Lead' },
        { seatId: 'eng-1', parentSeatId: 'lead', roleId: roleA, displayName: 'Engineer' },
        { seatId: 'eng-2', parentSeatId: 'lead', roleId: roleB, displayName: 'Engineer' },
      ],
    })
    const leadAgent = await resolveSeat(team.seats.find(s => s.seatId === 'lead')!.currentSessionId)
    await promptSeat(leadAgent, 'Initial turn with duplicate Engineer names')

    const forked = await service.forkTeam({ runId: team.run.runId, title: 'Dup Fork' })
    const detail = await service.getFederatedTeam({ runId: forked.runId })
    const forkedLeadSeat = detail.seats.find(s => s.displayName === 'Lead')!
    const forkedEngSeats = detail.seats.filter(s => s.displayName === 'Engineer')
    expect(forkedEngSeats).toHaveLength(2)

    const forkedLeadAgent = await resolveSeat(forkedLeadSeat.currentSessionId)
    const seqBeforeT1 = forkedLeadAgent.session.seq
    await promptSeat(forkedLeadAgent, 'Turn 1 after fork with duplicate names')
    const t1Events = await forkedLeadAgent.session.readEvents(seqBeforeT1)
    const t1Topo = t1Events.filter(
      e => e.type === 'user/message' && (e.data as { source?: { kind?: string } })?.source?.kind === 'team-topology',
    )
    // Because sibling names collide, Turn 1 MUST re-emit topology with the new seatIds
    expect(t1Topo).toHaveLength(1)
    const topoText = JSON.stringify(t1Topo[0].data)
    expect(topoText).toContain(forkedEngSeats[0].seatId)
    expect(topoText).toContain(forkedEngSeats[1].seatId)
    expect(topoText).not.toContain('"eng-1"')
    expect(topoText).not.toContain('"eng-2"')

    // Turn 2 must NOT re-emit topology
    const seqBeforeT2 = forkedLeadAgent.session.seq
    await promptSeat(forkedLeadAgent, 'Turn 2 after fork')
    const t2Events = await forkedLeadAgent.session.readEvents(seqBeforeT2)
    const t2Topo = t2Events.filter(
      e => e.type === 'user/message' && (e.data as { source?: { kind?: string } })?.source?.kind === 'team-topology',
    )
    expect(t2Topo).toHaveLength(0)

    // Real delegation in forked team routes strictly to forked child, never touching source team!
    const srcEng1Agent = await resolveSeat(team.seats.find(s => s.seatId === 'eng-1')!.currentSessionId)
    const srcEng1SeqBefore = srcEng1Agent.session.seq
    const sendRes = await callTool(forkedLeadAgent, 'send_message', {
      agent: forkedEngSeats[0].seatId,
      intent: 'assign',
      message: 'Handle forked task only',
    })
    expect(sendRes.isError).not.toBe(true)
    const forkedEng1Agent = await resolveSeat(forkedEngSeats[0].currentSessionId)
    await waitFor(() => forkedEng1Agent.session.seq > forkedEng1Agent.session.inheritedEventCount)
    await forkedEng1Agent.whenIdle()
    await forkedLeadAgent.whenIdle()
    expect(srcEng1Agent.session.seq).toBe(srcEng1SeqBefore)
  })

  it('survives permanent deletion of the source team AND full host reboot without losing history or KV-cache continuity', async () => {
    const team = await createThreeLayerTeam('Ephemeral Source')
    const sourceRunId = team.run.runId
    const chiefSeat = team.seats.find(s => s.seatId === 'chief')!
    const mgrASeat = team.seats.find(s => s.seatId === 'mgr-a')!
    const dev1Seat = team.seats.find(s => s.seatId === 'dev-1')!

    await service.saveTeamCharter({ runId: sourceRunId, text: 'Charter survives reboot', expectedHash: null })
    await service.saveScopedBrief({ runId: sourceRunId, ownerSeatId: mgrASeat.seatId, text: 'Brief survives reboot', expectedHash: null })
    const chiefAgent = await resolveSeat(chiefSeat.currentSessionId)
    const dev1Agent = await resolveSeat(dev1Seat.currentSessionId)
    await promptSeat(chiefAgent, 'Remember secret PHOENIX-42')
    await promptSeat(dev1Agent, 'Remember dev secret NOVA-88')

    const forked = await service.forkTeam({ runId: sourceRunId, title: 'Survivor Fork' })

    // Archive and PERMANENTLY DELETE the source team (physically purging source session logs!)
    await service.archiveTeam({ runId: sourceRunId })
    await service.deleteTeam({ runId: sourceRunId })
    expect(await ctx.sessionPersistence.stat(chiefSeat.currentSessionId as SessionId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(dev1Seat.currentSessionId as SessionId)).toBeUndefined()

    // Full host teardown + cold reboot from disk
    await ctx.fiber.dispose()
    await boot()

    const rebooted = await service.getFederatedTeam({ runId: forked.runId })
    expect(rebooted.meta.title).toBe('Survivor Fork')
    expect(rebooted.charter?.text).toBe('Charter survives reboot')
    expect(rebooted.briefs).toHaveLength(1)
    expect(rebooted.briefs[0].text).toBe('Brief survives reboot')

    const rebootedDev1 = rebooted.seats.find(s => s.displayName === 'Dev 1')!
    const rebootedDev1Agent = await resolveSeat(rebootedDev1.currentSessionId)
    expect(rebootedDev1Agent.session.inheritedEventCount).toBeGreaterThan(0)
    const inherited = await rebootedDev1Agent.session.readEvents(undefined, rebootedDev1Agent.session.inheritedEventCount)
    expect(JSON.stringify(inherited)).toContain('NOVA-88')

    // Even after source deletion + cold reboot, Turn 1 emits ZERO spurious notices!
    const seqBefore = rebootedDev1Agent.session.seq
    await promptSeat(rebootedDev1Agent, 'Post-reboot turn')
    const postRebootEvents = await rebootedDev1Agent.session.readEvents(seqBefore)
    const spurious = postRebootEvents
      .filter(e => e.type === 'user/message')
      .map(e => (e.data as { source?: { kind?: string } })?.source?.kind)
      .filter(k => k && ['team-topology', 'team-charter', 'team-scoped-brief', 'team-own-scoped-brief', 'team-policy'].includes(k))
    expect(spurious).toEqual([])
  })

  it('handles removed seats, dangling task blockers, reset gen-2 handoff, temp seats, role-upgrade deltas, and pre-fork compaction eviction', async () => {
    const team = await service.createFederatedTeam({
      operationId: 'complex-src-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title: 'Complex History Team',
      locale: 'zh',
      leaderSeatId: 'chief',
      seats: [
        { seatId: 'chief', parentSeatId: null, roleId: roleA, displayName: 'Chief' },
        { seatId: 'temp-seat', parentSeatId: 'chief', roleId: null, displayName: 'Temp Helper' },
        { seatId: 'dev-1', parentSeatId: 'chief', roleId: roleB, displayName: 'Dev 1' },
        { seatId: 'gone-seat', parentSeatId: 'chief', roleId: roleB, displayName: 'Removed Dev' },
      ],
    })
    const runId = team.run.runId
    const chiefAgent = await resolveSeat(team.seats.find(s => s.seatId === 'chief')!.currentSessionId)
    const dev1Seat = team.seats.find(s => s.seatId === 'dev-1')!

    // Completed task T0 stays on gone-seat after removal; pending task T1 gets handed off to chief on removal!
    const goneAgent = await resolveSeat(team.seats.find(s => s.seatId === 'gone-seat')!.currentSessionId)
    const r0 = await callTool(chiefAgent, 'team_task_create', { title: 'Completed historical task', owner: 'Removed Dev' })
    const t0Id = (JSON.parse((r0.content[0] as { text: string }).text) as { taskId: string }).taskId
    await callTool(goneAgent, 'team_task_update', { taskId: t0Id, action: 'claim' })
    await callTool(goneAgent, 'team_task_update', { taskId: t0Id, action: 'complete' })
    const r1 = await callTool(chiefAgent, 'team_task_create', { title: 'Pending task handed off', owner: 'Removed Dev' })
    const t1Id = (JSON.parse((r1.content[0] as { text: string }).text) as { taskId: string }).taskId
    const r2 = await callTool(chiefAgent, 'team_task_create', { title: 'Task for Dev 1', owner: 'Dev 1', blockedBy: [t0Id, t1Id] })
    expect(r2.isError).not.toBe(true)

    // Remove gone-seat via commitTeamReorg
    const latestDetail = await service.getFederatedTeam({ runId })
    await service.commitTeamReorg({
      runId,
      operationId: 'rm-gone-' + crypto.randomUUID(),
      expectedTopologyRevision: latestDetail.run.topologyRevision,
      draft: {
        leaderSeatId: 'chief',
        seats: latestDetail.seats
          .filter(s => s.status === 'active' && s.seatId !== 'gone-seat')
          .map(({ seatId, parentSeatId, displayName, roleId, currentSessionId, currentGeneration }) => ({
            seatId, runId, parentSeatId, displayName, roleId, currentSessionId, currentGeneration,
          })),
      },
    })

    // Reset dev-1 to generation 2 with a handoff note
    await service.resetSeat({ seatId: dev1Seat.seatId, generation: 1, handoff: 'Carry over parser invariants' })

    // Upgrade roleA to revision 2 and let chief adopt it via role-upgrade delta
    await promptSeat(chiefAgent, 'Chief turn 1 on r1')
    const currentRoleA = await service.readDocument({ roleId: roleA })
    expect(currentRoleA).not.toBeNull()
    await service.saveDocument({
      roleId: roleA,
      text: serializeMarkdown({ id: roleA, name: 'Alpha', summary: 'Alpha specialist v2' }, 'ALPHA-BODY-V2'),
      expectedHash: currentRoleA!.hash,
    })
    await promptSeat(chiefAgent, 'Chief turn 2 adopts r2 delta')

    // Simulate a pre-fork compaction/summary on temp-seat shadowing its topology notices right before fork!
    const tempAgent = await resolveSeat(team.seats.find(s => s.seatId === 'temp-seat')!.currentSessionId)
    await promptSeat(tempAgent, 'Temp seat turn 1')
    const tempEvents = await tempAgent.session.readEvents()
    const allTopoSeqs = tempEvents
      .filter(e => e.type === 'user/message' && (e.data as { source?: { kind?: string } })?.source?.kind === 'team-topology')
      .map(e => e.seq)
    expect(allTopoSeqs.length).toBeGreaterThan(0)
    const compactionId = crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId
    tempAgent.session.append('compaction/start', { compactionId, turn: null })
    tempAgent.session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: 'Compacted all topology notices right before fork' }],
      shadowedSeqs: allTopoSeqs,
      shadowedRange: { start: allTopoSeqs[0], end: allTopoSeqs.at(-1)! },
      shadowedTokenCount: 20,
      provider: 'fixture',
      model: 'fixture',
    })
    tempAgent.session.append('compaction/end', { compactionId, turn: null })

    // Fork the complex team!
    const forked = await service.forkTeam({ runId, title: 'Complex Fork' })
    const fDetail = await service.getFederatedTeam({ runId: forked.runId })

    // Only the 3 active seats exist; gone-seat is excluded
    expect(fDetail.seats).toHaveLength(3)
    expect(fDetail.seats.some(s => s.displayName === 'Removed Dev')).toBe(false)

    // Dev 1 preserves generation 2 and its handoff note
    const fDev1 = fDetail.seats.find(s => s.displayName === 'Dev 1')!
    expect(fDev1.currentGeneration).toBe(2)
    const fDev1Gens = await service.listGenerations({ seatId: fDev1.seatId })
    expect(fDev1Gens[0].handoffNote).toBe('Carry over parser invariants')

    // Temp seat (roleId: null) forked cleanly, and because its topology was evicted before fork,
    // Turn 1 in the fork MUST re-inject team-topology!
    const fTemp = fDetail.seats.find(s => s.displayName === 'Temp Helper')!
    expect(fTemp.roleId).toBeNull()
    const fTempAgent = await resolveSeat(fTemp.currentSessionId)
    const tempSeqBefore = fTempAgent.session.seq
    await promptSeat(fTempAgent, 'Temp turn after pre-fork compaction')
    const tempAfter = await fTempAgent.session.readEvents(tempSeqBefore)
    const tempKinds = tempAfter
      .filter(e => e.type === 'user/message')
      .map(e => (e.data as { source?: { kind?: string } })?.source?.kind)
    expect(tempKinds).toContain('team-topology')

    // Historical completed task T0 (still owned by archived gone-seat) is dropped & pruned from T2.blockedBy,
    // while handed-off pending task T1 (reassigned to chief) and T2 (owned by dev-1) are preserved and remapped!
    const fChief = fDetail.seats.find(s => s.displayName === 'Chief')!
    const clonedT0 = fDetail.tasks.tasks.find(t => t.taskId === t0Id)
    const clonedT1 = fDetail.tasks.tasks.find(t => t.taskId === t1Id)
    const clonedT2 = fDetail.tasks.tasks.find(t => t.title === 'Task for Dev 1')
    expect(clonedT0).toBeUndefined()
    expect(clonedT1?.ownerSeatId).toBe(fChief.seatId)
    expect(clonedT2?.ownerSeatId).toBe(fDev1.seatId)
    expect(clonedT2?.blockedBy).toEqual([t1Id])

    // Chief already adopted roleA r2 before fork -> Turn 1 in fork must NOT re-emit team-role-upgrade!
    const fChiefAgent = await resolveSeat(fChief.currentSessionId)
    const chiefSeqBefore = fChiefAgent.session.seq
    await promptSeat(fChiefAgent, 'Chief turn after fork with r2 already adopted')
    const chiefAfter = await fChiefAgent.session.readEvents(chiefSeqBefore)
    const chiefUpgradeNotices = chiefAfter.filter(
      e => e.type === 'user/message' && (e.data as { source?: { kind?: string } })?.source?.kind === 'team-role-upgrade',
    )
    expect(chiefUpgradeNotices).toHaveLength(0)
  })

  it('rejects hostile/invalid fork inputs, blocks fork while a private subagent is running, rolls back on Phase-3 creation failure, and ignores non-leader sidebar rename/unarchive', async () => {
    const longTitle = '超长团队名称测试'.repeat(20) // 160 chars exact
    const team = await createThreeLayerTeam(longTitle)
    const runId = team.run.runId
    const leaderSeat = team.seats.find(s => s.seatId === 'chief')!
    const devSeat = team.seats.find(s => s.seatId === 'dev-1')!

    // 1. Omitted title on a 160-char source team auto-truncates cleanly to <= 160 chars
    const autoTitleFork = await service.forkTeam({ runId })
    expect(Array.from(autoTitleFork.title).length).toBeLessThanOrEqual(160)
    expect(autoTitleFork.title.endsWith('（分叉）')).toBe(true)

    // 2. Hostile / invalid inputs rejected cleanly
    await expect(service.forkTeam({ runId: 'non-existent-run' })).rejects.toThrow()
    await expect(service.forkTeam({ runId, title: '   ' })).rejects.toThrow()
    await expect(service.forkTeam({ runId, title: 'x'.repeat(161) })).rejects.toThrow()
    await expect(service.forkTeam({ runId, workspaceCwd: join(folder, 'roles') })).rejects.toThrow()
    await expect(service.forkTeam({ runId, workspaceCwd: join(folder, 'does-not-exist-dir') })).rejects.toThrow()

    // 3. Busy ONLY because of a live private subagent (seat itself is idle) -> forkTeam MUST reject!
    const devAgent = await resolveSeat(devSeat.currentSessionId)
    let subStarted = false
    let releaseSub!: () => void
    model.script = async () => ({
      beforeFinish: async (signal) => {
        subStarted = true
        await new Promise<void>(resolve => {
          releaseSub = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      text: 'sub done',
    })
    const act = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: devAgent,
      name: 'blocking-sub',
      label: 'blocking-sub',
      delivery: 'parent',
      prompt: [{ type: 'text', text: 'hold busy' }],
      maxDepth: 2,
      signal: new AbortController().signal,
    })
    await waitFor(() => subStarted && ctx.agents.get(act.childId)?.status === 'running')
    expect(devAgent.status).toBe('idle')
    await expect(service.forkTeam({ runId })).rejects.toThrow(/TEAM_BUSY_REORG_BLOCKED|busy/i)
    model.script = undefined
    releaseSub()
    await waitFor(() => ctx.agents.get(act.childId)?.status !== 'running')
    await devAgent.whenIdle()

    // 4. Phase-3 rollback: warm chief succeeds in Phase 1, then cold seat creation fails in Phase 3
    const chiefAgent = await resolveSeat(leaderSeat.currentSessionId)
    await promptSeat(chiefAgent, 'Warm chief for Phase-3 rollback test')
    const teamsBeforePhase3 = (await service.listTeams({})).length
    const originalCreate = ctx.sessionController.create.bind(ctx.sessionController)
    ctx.sessionController.create = (async () => {
      throw new Error('Simulated Phase-3 create failure')
    }) as typeof ctx.sessionController.create
    try {
      await expect(service.forkTeam({ runId, title: 'Phase3 Rollback' })).rejects.toThrow('Simulated Phase-3 create failure')
    } finally {
      ctx.sessionController.create = originalCreate
    }
    // No ghost team left behind in listTeams!
    expect((await service.listTeams({})).length).toBe(teamsBeforePhase3)

    // 5. Sidebar rename edge cases: non-leader rename & blank/prefix-only rename MUST NOT mutate team title
    await service.renameTeam({ runId, title: 'Stable Name' })
    ctx.sessionTitle.rename(devAgent.session, 'Dev 1 Custom Name')
    await sleep(80)
    expect((await service.getFederatedTeam({ runId })).meta.title).toBe('Stable Name')

    ctx.sessionTitle.rename(chiefAgent.session, '团队 ·   ')
    await sleep(80)
    expect((await service.getFederatedTeam({ runId })).meta.title).toBe('Stable Name')

    // 6. Unarchiving a non-leader member session on an archived team MUST NOT unarchive the whole team
    await service.archiveTeam({ runId })
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('archived')
    await ctx.workspaceRegistry.unarchiveSession(devSeat.currentSessionId as SessionId)
    await sleep(100)
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('archived')

    // 7. Concurrent duplicate unarchive calls on leader are idempotent and restore cleanly
    await Promise.all([
      ctx.workspaceRegistry.unarchiveSession(leaderSeat.currentSessionId as SessionId),
      ctx.workspaceRegistry.unarchiveSession(leaderSeat.currentSessionId as SessionId),
    ])
    await waitFor(async () => (await service.getFederatedTeam({ runId })).meta.status === 'active')
    for (const s of team.seats) {
      expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(s.currentSessionId)
    }

    // 8. Crash-recovery: if leader was unarchived while plugin was offline, startupRecover() auto-heals team to active!
    await service.archiveTeam({ runId })
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('archived')
    // Dispose plugin first, then unarchive leader while plugin is offline, then reboot!
    await ctx.fiber.dispose()
    // Re-open workspace without roleTeam plugin mounted to unarchive leader offline
    const offlineCtx = new Context()
    await offlineCtx.plugin(Storage)
    await offlineCtx.plugin(Json, { root: join(folder, 'tables') })
    await offlineCtx.plugin(Domain, { backend: 'json' })
    await offlineCtx.plugin(Persistence, { root: join(folder, 'logs') })
    await offlineCtx.plugin(Catalog)
    await offlineCtx.plugin(Workspace)
    await offlineCtx.workspaceRegistry.unarchiveSession(leaderSeat.currentSessionId as SessionId)
    await offlineCtx.fiber.dispose()

    await boot()
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('active')
    for (const s of team.seats) {
      expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(s.currentSessionId)
    }
  })

  it('handles concurrent Team A & Team B execution + selective interruptTeam, concurrent double forkTeam, and Archive -> immediate Undo race', async () => {
    const teamA = await createThreeLayerTeam('Team A')
    const runA = teamA.run.runId
    const aChief = await resolveSeat(teamA.seats.find(s => s.seatId === 'chief')!.currentSessionId)
    const aMgrA = await resolveSeat(teamA.seats.find(s => s.seatId === 'mgr-a')!.currentSessionId)
    await promptSeat(aChief, 'Team A baseline')
    await promptSeat(aMgrA, 'Team A Mgr baseline')

    // 1. Concurrent double forkTeam on the same source team -> both succeed with disjoint IDs
    const [forkB, forkC] = await Promise.all([
      service.forkTeam({ runId: runA, title: 'Team B', workspaceCwd: cwd2 }),
      service.forkTeam({ runId: runA, title: 'Team C', workspaceCwd: cwd2 }),
    ])
    expect(forkB.runId).not.toBe(forkC.runId)
    expect(forkB.runId).not.toBe(runA)
    const detailB = await service.getFederatedTeam({ runId: forkB.runId })
    const detailC = await service.getFederatedTeam({ runId: forkC.runId })
    const allSeatIds = new Set([
      ...teamA.seats.map(s => s.seatId),
      ...detailB.seats.map(s => s.seatId),
      ...detailC.seats.map(s => s.seatId),
    ])
    expect(allSeatIds.size).toBe(12)

    // 2. Team A and Team B run concurrent delegations + private subagents simultaneously;
    //    interruptTeam(runA) MUST stop ONLY Team A while Team B finishes cleanly!
    const aDev1 = await resolveSeat(teamA.seats.find(s => s.seatId === 'dev-1')!.currentSessionId)
    const bMgrA = await resolveSeat(detailB.seats.find(s => s.displayName === 'Manager A')!.currentSessionId)
    const bDev1 = await resolveSeat(detailB.seats.find(s => s.displayName === 'Dev 1')!.currentSessionId)

    let aSubStarted = false
    let aSubAborted = false
    let bSubStarted = false
    let releaseBSub!: () => void
    let bSubAborted = false

    model.script = async (req) => {
      const promptText = JSON.stringify(req.messages)
      if (promptText.includes('TEAM-A-HOLD')) {
        return {
          beforeFinish: async (signal) => {
            aSubStarted = true
            await new Promise<void>(resolve => {
              if (signal?.aborted) { aSubAborted = true; resolve(); return }
              signal?.addEventListener('abort', () => { aSubAborted = true; resolve() }, { once: true })
            })
          },
          text: 'A sub done',
        }
      }
      if (promptText.includes('TEAM-B-HOLD')) {
        return {
          beforeFinish: async (signal) => {
            bSubStarted = true
            await new Promise<void>(resolve => {
              releaseBSub = resolve
              signal?.addEventListener('abort', () => { bSubAborted = true; resolve() }, { once: true })
            })
          },
          text: 'B sub done',
        }
      }
      return { text: 'concurrent ok' }
    }

    const [actA, actB] = await Promise.all([
      ctx.subagents.startActivation({
        provider: 'spawn',
        parent: aDev1,
        name: 'sub-a',
        label: 'sub-a',
        delivery: 'parent',
        prompt: [{ type: 'text', text: 'TEAM-A-HOLD' }],
        maxDepth: 2,
        signal: new AbortController().signal,
      }),
      ctx.subagents.startActivation({
        provider: 'spawn',
        parent: bDev1,
        name: 'sub-b',
        label: 'sub-b',
        delivery: 'parent',
        prompt: [{ type: 'text', text: 'TEAM-B-HOLD' }],
        maxDepth: 2,
        signal: new AbortController().signal,
      }),
    ])
    await waitFor(() => aSubStarted && bSubStarted)

    // Simultaneously mutate Team B's charter & assign a task while interrupting Team A!
    const [interruptRes, charterBRes, sendBRes] = await Promise.all([
      service.interruptTeam({ runId: runA }),
      service.saveTeamCharter({ runId: forkB.runId, text: 'Team B runs undisturbed', expectedHash: null }),
      callTool(bMgrA, 'send_message', { agent: 'Dev 1', intent: 'assign', message: 'Concurrent B work' }),
    ])
    expect(interruptRes.interruptedCount).toBeGreaterThanOrEqual(1)
    expect(aSubAborted).toBe(true)
    expect(bSubAborted).toBe(false)
    expect(ctx.agents.get(actB.childId)?.status).toBe('running')
    expect(charterBRes.ok).toBe(true)
    expect(sendBRes.isError).not.toBe(true)

    // Release Team B and verify Team B completes cleanly with zero interference from Team A
    model.script = undefined
    releaseBSub()
    await waitFor(() => ctx.agents.get(actB.childId)?.status !== 'running')
    await bDev1.whenIdle()
    await bMgrA.whenIdle()
    expect((await service.getFederatedTeam({ runId: runA })).charter).toBeNull()
    expect((await service.getFederatedTeam({ runId: forkB.runId })).charter?.text).toBe('Team B runs undisturbed')

    // 3. Archive -> immediate Undo-Archive race while a running subagent delays syncArchivedLeader!
    let slowSubStarted = false
    model.script = async () => ({
      beforeFinish: async (signal) => {
        slowSubStarted = true
        await new Promise<void>(resolve => {
          signal?.addEventListener('abort', () => {
            // Simulate a brief teardown delay before subagent exits
            setTimeout(resolve, 120)
          }, { once: true })
        })
      },
      text: 'slow sub',
    })
    await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: aDev1,
      name: 'slow-stop-sub',
      label: 'slow-stop-sub',
      delivery: 'parent',
      prompt: [{ type: 'text', text: 'slow teardown' }],
      maxDepth: 2,
      signal: new AbortController().signal,
    })
    await waitFor(() => slowSubStarted)

    const aLeaderSid = teamA.seats.find(s => s.seatId === 'chief')!.currentSessionId as SessionId
    // Archive leader -> immediately click Undo Archive before syncArchivedLeader finishes stopping subagent!
    await ctx.workspaceRegistry.archiveSession(aLeaderSid, { stopActivity: true })
    await sleep(20)
    await ctx.workspaceRegistry.unarchiveSession(aLeaderSid)

    // Wait for both in-flight syncArchivedLeader & queued syncUnarchivedLeader to settle
    await sleep(300)
    model.script = undefined
    const finalTeamA = await service.getFederatedTeam({ runId: runA })
    expect(finalTeamA.meta.status).toBe('active')
    for (const s of teamA.seats) {
      expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(s.currentSessionId)
    }
  })

  it('prevents DSH /goal round-driver from spinning while delegated team members are running, auto-resumes after settlement, respects manual pause, and pauses on interruptTeam', async () => {
    const GoalService = (await import('@deepseek-ai/dsh-goal')).default
    const GoalDriver = await import('@deepseek-ai/dsh-goal-round-driver')
    const GoalTools = await import('@deepseek-ai/dsh-tool-goal')
    await ctx.plugin(GoalService)
    await ctx.plugin(GoalDriver)
    await ctx.plugin(GoalTools)

    const team = await createThreeLayerTeam('Goal Team')
    const runId = team.run.runId
    const chiefAgent = await resolveSeat(team.seats.find(s => s.seatId === 'chief')!.currentSessionId)

    let releaseMgrA!: () => void
    let mgrAStarted = false
    let releaseMgrB!: () => void
    let mgrBStarted = false
    let chiefDispatchedWave1 = false
    let chiefDispatchedWave2 = false

    model.script = async (req) => {
      const text = JSON.stringify(req.messages)
      const isChief = text.includes('Complete r88 redesign')
      // Manager A & Manager B never see Chief's goal objective
      if (!isChief && text.includes('TASK-WAVE-1-MGR-A')) {
        return {
          beforeFinish: async (signal) => {
            mgrAStarted = true
            await new Promise<void>(resolve => {
              releaseMgrA = resolve
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          text: 'WAVE-1-DONE-REPORT',
        }
      }
      if (!isChief && text.includes('TASK-WAVE-2-MGR-B')) {
        return {
          beforeFinish: async (signal) => {
            mgrBStarted = true
            await new Promise<void>(resolve => {
              releaseMgrB = resolve
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          text: 'WAVE-2-DONE-REPORT',
        }
      }
      // Chief's turns
      if (isChief && text.includes('Round: 2/20') && text.includes('WAVE-2-DONE-REPORT')) {
        const g = ctx.goals.get(chiefAgent)!
        if (g.phase !== 'complete') {
          return {
            calls: [{ name: 'update_goal', args: { goal_id: g.id, revision: g.revision, action: 'complete' } }],
          }
        }
        return { text: 'Goal marked complete.' }
      }
      if (isChief && text.includes('WAVE-2-DONE-REPORT')) {
        return { text: 'Wave 2 received, ready to wrap up goal.' }
      }
      if (isChief && text.includes('WAVE-1-DONE-REPORT') && !chiefDispatchedWave2) {
        chiefDispatchedWave2 = true
        return {
          calls: [{ name: 'send_message', args: { agent: 'Manager B', intent: 'assign', message: 'TASK-WAVE-2-MGR-B' } }],
        }
      }
      if (isChief && !chiefDispatchedWave1) {
        chiefDispatchedWave1 = true
        return {
          calls: [{ name: 'send_message', args: { agent: 'Manager A', intent: 'assign', message: 'TASK-WAVE-1-MGR-A' } }],
        }
      }
      return { text: 'done' }
    }

    // 1. Start /goal on Chief -> Round 1 dispatches Wave 1 to Manager A and ends turn.
    ctx.goals.create(chiefAgent, { objective: 'Complete r88 redesign', maxGoalRounds: 20 })
    await waitFor(() => mgrAStarted, 2000)
    await chiefAgent.whenIdle()

    // Wait 250ms while Manager A is still working: /goal MUST be disarmed (ZERO spin rounds!)
    await sleep(250)
    const duringWave1 = ctx.goals.get(chiefAgent)!
    expect(duringWave1.phase).toBe('active')
    expect(duringWave1.activation).toBe('disarmed')
    expect(duringWave1.roundsStarted).toBe(1)

    // 2. Finish Wave 1 -> Chief wakes on settlement report and immediately dispatches Wave 2!
    releaseMgrA()
    await waitFor(() => mgrBStarted, 2000)
    await chiefAgent.whenIdle()
    await sleep(250)
    // STILL ZERO extra goal spin rounds during Wave 2!
    const duringWave2 = ctx.goals.get(chiefAgent)!
    expect(duringWave2.phase).toBe('active')
    expect(duringWave2.activation).toBe('disarmed')
    expect(duringWave2.roundsStarted).toBe(1)

    // 3. Finish Wave 2 -> Chief processes report with 0 open delegations -> /goal auto-resumes -> completes!
    releaseMgrB()
    await waitFor(() => ctx.goals.get(chiefAgent)?.phase === 'complete', 3000)
    expect(ctx.goals.get(chiefAgent)?.roundsStarted).toBe(2)

    // 4. Respect manual pause while children are running (never auto-resume a user-paused goal!)
    let releasePauseChild!: () => void
    let pauseChildStarted = false
    let pauseDispatched = false
    model.script = async (req) => {
      const text = JSON.stringify(req.messages)
      const isChief = text.includes('Pause test objective')
      if (!isChief && text.includes('TASK-PAUSE-CHECK')) {
        return {
          beforeFinish: async (signal) => {
            pauseChildStarted = true
            await new Promise<void>(resolve => {
              releasePauseChild = resolve
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          text: 'PAUSE-CHILD-DONE',
        }
      }
      if (isChief && !pauseDispatched) {
        pauseDispatched = true
        return {
          calls: [{ name: 'send_message', args: { agent: 'Manager A', intent: 'assign', message: 'TASK-PAUSE-CHECK' } }],
        }
      }
      return { text: 'noted' }
    }
    ctx.goals.create(chiefAgent, { objective: 'Pause test objective', maxGoalRounds: 10 })
    await waitFor(() => pauseChildStarted, 2000)
    await chiefAgent.whenIdle()
    const gPausedTarget = ctx.goals.get(chiefAgent)!
    expect(gPausedTarget.activation).toBe('disarmed')
    ctx.goals.pause(chiefAgent, { id: gPausedTarget.id, revision: gPausedTarget.revision })
    releasePauseChild()
    await sleep(250)
    await chiefAgent.whenIdle()
    expect(ctx.goals.get(chiefAgent)?.phase).toBe('paused')

    // 5. interruptTeam pauses active/parked /goal so closing delegations does NOT auto-restart!
    let interruptChildStarted = false
    let interruptDispatched = false
    model.script = async (req) => {
      const text = JSON.stringify(req.messages)
      const isChief = text.includes('Interrupt test objective')
      if (!isChief && text.includes('TASK-INTERRUPT-CHECK')) {
        return {
          beforeFinish: async (signal) => {
            interruptChildStarted = true
            await new Promise<void>(resolve => {
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          text: 'should be aborted',
        }
      }
      if (isChief && !interruptDispatched) {
        interruptDispatched = true
        return {
          calls: [{ name: 'send_message', args: { agent: 'Manager A', intent: 'assign', message: 'TASK-INTERRUPT-CHECK' } }],
        }
      }
      return { text: 'ok' }
    }
    const gClear = ctx.goals.get(chiefAgent)!
    ctx.goals.clear(chiefAgent, { id: gClear.id, revision: gClear.revision })
    ctx.goals.create(chiefAgent, { objective: 'Interrupt test objective', maxGoalRounds: 10 })
    await waitFor(() => interruptChildStarted, 2000)
    await chiefAgent.whenIdle()
    await service.interruptTeam({ runId })
    await sleep(250)
    const afterInterruptGoal = ctx.goals.get(chiefAgent)!
    expect(afterInterruptGoal.activation).toBe('disarmed')
    expect(afterInterruptGoal.roundsStarted).toBe(1)
  })
})
