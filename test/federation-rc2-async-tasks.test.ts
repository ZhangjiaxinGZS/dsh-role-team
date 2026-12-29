import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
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
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import Schedule from '@deepseek-ai/dsh-schedule'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type RoleTeam from '../src/host/index.js'
import type { FederationRuntime } from '../src/host/federation/runtime.js'
import {
  FederationSettlement,
  DEFAULT_STRAGGLER_GUARD,
} from '../src/host/federation/settlement.js'
import {
  FederationTransport,
  isBufferedReport,
  rootBinding,
  type DeliveryMode,
} from '../src/host/federation/transport.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import { installMemoryLayering } from '../src/host/team-runtime/memory-layering.js'
import { attachDshGo } from '../src/host/dsh-go/index.js'
import type { Action, Bridge, Data, Panel } from '../src/host/dsh-go/protocol.js'
import type { TeamRuntime } from '../src/host/team-runtime/index.js'
import type { FederatedRuntimeView, FederatedTeamSnapshot } from '../src/host/federation/types.js'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import { federatedPolicyRules } from '../src/shared/policy.js'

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

type ScriptedCall = { name: string; args?: Record<string, unknown> }
type ScriptedReply = {
  calls?: ScriptedCall[]
  text?: string
  beforeFinish?: (signal: AbortSignal | undefined) => Promise<void>
}

class Adapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  script?: (request: GenerateOptions) => Promise<ScriptedReply>
  reply = 'ok'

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

describe('v0.7.0-rc.2: Pure Async, Unified Task Projection, Anti-Split-Brain, Scoped Locks & DSH Go', () => {
  let folder: string
  let cwd: string
  let ctx: Context
  let service: RoleTeam
  let model: Adapter

  const roleA = 'role-alpha'
  const roleB = 'role-beta'
  const fedRuntime = () => (service as unknown as { federated: FederationRuntime }).federated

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

  async function createFourLayerTeam(locale: 'zh' | 'en' = 'zh') {
    return service.createFederatedTeam({
      operationId: 'rc2-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title: 'RC2 Team',
      locale,
      leaderSeatId: 'chief',
      seats: [
        { seatId: 'chief', parentSeatId: null, roleId: roleA, displayName: 'Chief' },
        { seatId: 'mgr-a', parentSeatId: 'chief', roleId: roleA, displayName: 'Manager A' },
        { seatId: 'mgr-b', parentSeatId: 'chief', roleId: roleB, displayName: 'Manager B' },
        { seatId: 'dev-1', parentSeatId: 'mgr-a', roleId: roleA, displayName: 'Dev 1' },
        { seatId: 'dev-2', parentSeatId: 'mgr-a', roleId: roleB, displayName: 'Dev 2' },
        { seatId: 'sub-1', parentSeatId: 'dev-1', roleId: roleA, displayName: 'Sub 1' },
      ],
    })
  }

  async function seatAgent(team: Awaited<ReturnType<typeof createFourLayerTeam>>, seatId: string): Promise<Agent> {
    const seat = team.seats.find(s => s.seatId === seatId)!
    const res = await ctx.sessionController.resolveAgent(seat.currentSessionId as SessionId)
    if ('error' in res) throw res.error
    return res.agent
  }

  async function callTool(agent: Agent, name: string, args: Record<string, unknown>, signal = new AbortController().signal) {
    const step = ToolStep.capture(ctx.tools, agent)
    const batch = await ctx.tools.execute({
      agent,
      signal,
      toolStep: step,
      calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0].result
  }

  async function promptSeat(agent: Agent, text: string) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }

  const textOf = (content: readonly { type: string; text?: string }[]) =>
    content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')

  beforeEach(async () => {
    folder = await mkdtemp(join(process.cwd(), 'node_modules', '.rc2-async-'))
    cwd = join(folder, 'project')
    await mkdir(cwd)
    await boot()
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })

  // =========================================================================
  // Block 1: Unified Real-Time Task Projection & dispatchTask
  // =========================================================================

  it('Block 1: projects activeDelegations (open, buffered, waitingUser), listTeams approval/delegation counts, and dispatchTask auto-completion', async () => {
    const team = await createFourLayerTeam('en')
    const { runId } = team.run
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const { settlement } = fedRuntime()

    const holdDev1 = Promise.withResolvers<void>()
    const holdDev2 = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === dev1.id) return { text: 'Dev 1 finished API.', beforeFinish: async () => { await holdDev1.promise } }
      if (req.sessionId === dev2.id) return { text: 'Dev 2 finished DB.', beforeFinish: async () => { await holdDev2.promise } }
      return { text: 'Manager consolidated.' }
    }

    // 1. Create a manual pending task on the board, then dispatchTask() -> creates real linked delegation + transitions to in_progress
    const created = await callTool(mgrA, 'team_task_create', { title: 'Ship REST API', owner: 'Dev 1' })
    expect(created.isError).toBeFalsy()
    const { taskId } = created.value as { taskId: string }

    const dispatched = await service.dispatchTask({ runId, taskId, message: 'Build /v2/orders endpoint\nWith tests' })
    expect(dispatched).toMatchObject({ ok: true, taskId, fromSeatId: 'mgr-a', toSeatId: 'dev-1' })

    // Also assign Dev 2 as a second barrier edge with scopes
    const assign2 = await callTool(mgrA, 'send_message', {
      agent: 'Dev 2', message: 'Migrate orders table\nAdd indexes', intent: 'assign', scopes: ['db/schema.sql'],
    })
    expect(assign2.isError).toBeFalsy()

    // Mock pending approval on dev-2 so waitingUser & pendingApprovalCount are reflected
    const approvalSpy = vi.spyOn(ctx.typertGateway, 'getPendingRemoteEvents').mockReturnValue([
      { event: 'approval/request', agentId: dev2.id } as never,
    ])

    try {
      const detail1 = await service.getFederatedTeam({ runId })
      expect(detail1.tasks.tasks.find(t => t.taskId === taskId)?.status).toBe('in_progress')
      expect(detail1.activeDelegations).toHaveLength(2)
      expect(detail1.activeDelegations).toEqual(expect.arrayContaining([
        expect.objectContaining({
          fromSeatId: 'mgr-a', toSeatId: 'dev-1', taskId,
          summary: 'Ship REST API', settledBuffered: false, waitingUser: false, independent: false,
        }),
        expect.objectContaining({
          fromSeatId: 'mgr-a', toSeatId: 'dev-2',
          summary: 'Migrate orders table', scopes: ['db/schema.sql'], settledBuffered: false, waitingUser: true,
        }),
      ]))

      const runs1 = await service.listTeams({})
      const summary1 = runs1.find(r => r.runId === runId)!
      expect(summary1).toMatchObject({
        activeDelegationCount: 2,
        pendingApprovalCount: 1,
        pendingApprovalSeatIds: ['dev-2'],
      })

      // Finish Dev 1 while Dev 2 is still running -> Dev 1 settles as buffered (settledBuffered: true) AND linked task auto-completes!
      holdDev1.resolve()
      await dev1.whenIdle()
      await settlement.flush()

      await vi.waitFor(async () => {
        await settlement.flush()
        const detail2 = await service.getFederatedTeam({ runId })
        expect(detail2.tasks.tasks.find(t => t.taskId === taskId)?.status).toBe('completed')
        expect(detail2.activeDelegations).toEqual(expect.arrayContaining([
          expect.objectContaining({ fromSeatId: 'mgr-a', toSeatId: 'dev-1', settledBuffered: true }),
          expect.objectContaining({ fromSeatId: 'mgr-a', toSeatId: 'dev-2', settledBuffered: false, waitingUser: true }),
        ]))
      }, { timeout: 3000 })

      // Clear approval & finish Dev 2 -> both delegations close, manager wakes & finishes, activeDelegations becomes empty!
      approvalSpy.mockReturnValue([])
      holdDev2.resolve()
      await dev2.whenIdle()
      await settlement.flush()
      await mgrA.whenIdle()
      await settlement.flush()

      await vi.waitFor(async () => {
        await settlement.flush()
        const detail3 = await service.getFederatedTeam({ runId })
        expect(detail3.activeDelegations).toEqual([])
        const summary3 = (await service.listTeams({})).find(r => r.runId === runId)!
        expect(summary3).toMatchObject({ activeDelegationCount: 0, pendingApprovalCount: 0, pendingApprovalSeatIds: [] })
      }, { timeout: 3000 })
    } finally {
      approvalSpy.mockRestore()
      holdDev1.resolve()
      holdDev2.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle(), mgrA.whenIdle()])
      await settlement.flush()
    }
  }, 15_000)

  // =========================================================================
  // Block 2: Pure Async Federation + Finite New-Delivery Straggler Guard + Followup Routing
  // =========================================================================

  it('Block 2.1: hides wait_agent on federated seats without native subagent, exposes it when native subagent exists, and routes running upward settlements/questions to followup while keeping downward/urgent on steer', async () => {
    const team = await createFourLayerTeam('en')
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const { settlement } = fedRuntime()

    // 1. No wait_agent on federated seats without native subagent
    expect(ToolStep.capture(ctx.tools, chief).declarations.some(t => t.name === 'wait_agent')).toBe(false)
    expect(ToolStep.capture(ctx.tools, mgrA).declarations.some(t => t.name === 'wait_agent')).toBe(false)

    // Registering native subagent on chief exposes wait_agent ONLY on chief
    const disposeSubagent = chief.ctx.tools.register({
      name: 'subagent', description: 'Native private subagent',
      parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    })
    try {
      expect(ToolStep.capture(ctx.tools, chief).declarations.some(t => t.name === 'wait_agent')).toBe(true)
      expect(ToolStep.capture(ctx.tools, mgrA).declarations.some(t => t.name === 'wait_agent')).toBe(false)
    } finally {
      disposeSubagent()
    }
    expect(ToolStep.capture(ctx.tools, chief).declarations.some(t => t.name === 'wait_agent')).toBe(false)

    // 2. While mgrA is actively running a turn, fast normal settlement from dev1 goes to followup (next-turn), NOT steer (next-step)
    const mgrRunning = Promise.withResolvers<void>()
    const releaseMgr = Promise.withResolvers<void>()
    let mgrTurns = 0
    model.script = async req => {
      if (req.sessionId === dev1.id) return { text: 'Fast child completed.' }
      if (req.sessionId === mgrA.id) {
        if (++mgrTurns === 1) {
          return {
            text: 'Manager finishing current thought cleanly.',
            beforeFinish: async () => {
              mgrRunning.resolve()
              await releaseMgr.promise
            },
          }
        }
        return { text: 'Manager processed child result in Turn 2.' }
      }
      return { text: 'Chief ok' }
    }

    const mgrRun = promptSeat(mgrA, 'Keep running while child settles')
    await mgrRunning.promise
    try {
      const sendRes = await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: 'Quick task', intent: 'assign' })
      expect(sendRes.isError).toBeFalsy()
      await dev1.whenIdle()
      await settlement.flush()
      // Child settlement landed in nextTurn (followup), NOT hijacking nextStep!
      expect(mgrA.inbox.nextStep.some(m => textOf(m.content).includes('Fast child completed.'))).toBe(false)
      expect(mgrA.inbox.nextTurn.some(m => textOf(m.content).includes('Fast child completed.'))).toBe(true)
    } finally {
      releaseMgr.resolve()
      await mgrRun
      await mgrA.whenIdle()
      await settlement.flush()
    }
    expect(mgrTurns).toBe(2)
  })

  it('Block 2.2: finite new-delivery straggler guard caps wakes at maxWakes=3 per wave, never wakes on an empty clock, and resets on next wave', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rc2-straggler-cap-'))
    const run: FederatedRun = {
      runId: 'straggler-cap', leaderSeatId: 'p', engine: 'federated-roots-v1',
      maxDepth: null, topologyRevision: 1, updatedAt: '',
    }
    const seats: FederatedSeat[] = [
      { runId: run.runId, seatId: 'p', parentSeatId: null, currentSessionId: 'p', currentGeneration: 1, displayName: 'P', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
      ...['c1', 'c2', 'c3', 'c4', 'slow'].map(id => ({
        runId: run.runId, seatId: id, parentSeatId: 'p', currentSessionId: id, currentGeneration: 1,
        displayName: id, roleId: null, status: 'active' as const, tenure: 1, updatedAt: '',
      })),
    ]
    const deliveries: { sessionId: string; mode: DeliveryMode; message: UserMessage }[] = []
    const buffered = new Set<string>()
    const transport = new FederationTransport({ read: () => ({ run, seats }) }, dir, {
      async resolveAgent(sessionId) {
        return {
          accepted: async () => new Set(),
          enqueue: (mode, message) => {
            deliveries.push({ sessionId, mode, message })
            if (mode === 'inject' && isBufferedReport(message)) buffered.add(sessionId)
            if (mode !== 'inject') buffered.delete(sessionId)
          },
          hasBufferedSettlements: () => buffered.has(sessionId),
          isRunning: () => false,
          async flush() { return true },
        }
      },
    })
    expect(DEFAULT_STRAGGLER_GUARD.maxWakes).toBe(3)
    const settlement = new FederationSettlement(transport, {
      stragglerGuard: { minWaitMs: 25, budgetMs: 40, coalesceMs: 10, scaleFactor: 2, maxWakes: 3 },
      localeOf: () => 'en',
    })
    const binding = (id: string) => rootBinding(seats.find(s => s.seatId === id)!)
    const assign = (id: string, wave: number) => transport.send({
      from: binding('p'), toSeatId: id, deliveryId: `${id}-w${wave}`, text: 'work', intent: 'assign',
      mode: 'steer', senderSeq: wave * 10, turn: wave, locale: 'en',
    })
    const finishChild = (id: string, turn: number) => {
      const from = binding(id)
      const source = deliveries.findLast(r => r.sessionId === id)?.message.source ?? { kind: 'agent-message' }
      const base = (turn - 1) * 10
      return settlement.settle(
        from,
        { id: from.sessionId as SessionId, header: {} as never, isOwnSeq: () => true },
        [
          { type: 'turn/start', seq: base + 1, data: { turn } },
          { type: 'user/message', seq: base + 2, data: { source } },
          { type: 'assistant/message', seq: base + 8, data: { turn, message: { content: [{ type: 'text', text: `${id} done` }] } } },
        ] as SessionEvent[],
        { type: 'turn/end', seq: base + 9, data: { turn, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>,
      )
    }
    const stragglerWakes = () => deliveries.filter(d => d.sessionId === 'p' && 'straggler' in d.message.source && d.message.source.straggler === true)

    try {
      for (const id of ['c1', 'c2', 'c3', 'c4', 'slow']) await assign(id, 1)

      // 1st, 2nd, 3rd new deliveries each trigger 1 straggler wake (3 total)
      for (const [idx, id] of (['c1', 'c2', 'c3'] as const).entries()) {
        await finishChild(id, 1)
        await vi.waitFor(() => expect(stragglerWakes()).toHaveLength(idx + 1), { timeout: 2500 })
      }
      // Empty clock with NO new child finishing must NOT wake again
      await sleep(100)
      expect(stragglerWakes()).toHaveLength(3)

      // 4th new delivery in the SAME wave hits maxWakes=3 cap -> buffered only, NO 4th straggler wake!
      await finishChild('c4', 1)
      await sleep(100)
      expect(stragglerWakes()).toHaveLength(3)

      // Clearing the wave (slow finishes) resets wave counter -> next wave can straggler-wake again!
      await finishChild('slow', 1)
      await assign('c1', 2)
      await assign('slow', 2)
      await finishChild('c1', 2)
      await vi.waitFor(() => expect(stragglerWakes()).toHaveLength(4), { timeout: 2500 })
      await finishChild('slow', 2)
    } finally {
      await settlement.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // =========================================================================
  // Block 3: Anti-Split-Brain Comms (Milestone final:false + Private-Chat Write Silent Sync + 1-Hop Charter Visibility)
  // =========================================================================

  it('Block 3: supports middle-manager milestone report (final: false), 1-hop silent write sync on direct user chat, and strict L1+L2 1-hop charter visibility', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const sub1 = await seatAgent(team, 'sub-1')
    const { settlement } = fedRuntime()
    const chiefBinding = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
    const mgrABinding = rootBinding(team.seats.find(s => s.seatId === 'mgr-a')!)

    // --- 3A. Strict 1-hop charter visibility: L1 (chief) and L2 (mgr-a) see Team Charter; L3 (dev-1) and L4 (sub-1) do NOT! ---
    const charterText = '全队统一口径：所有接口输出 ISO-8601 UTC 时间戳。'
    expect(await service.saveTeamCharter({ runId, expectedHash: null, text: charterText })).toMatchObject({ ok: true })
    await promptSeat(chief, '查看总纲')
    await promptSeat(mgrA, '查看总纲')
    await promptSeat(dev1, '查看当前目标')
    await promptSeat(sub1, '查看当前目标')
    const charterMsgsOf = (agent: Agent) => agent.session.ownEvents().filter((e): e is SessionEvent<'user/message'> =>
      e.type === 'user/message' && e.data.source.kind === 'team-charter')
    expect(charterMsgsOf(chief)).toHaveLength(1)
    expect(textOf(charterMsgsOf(chief)[0].data.content)).toContain(charterText)
    expect(charterMsgsOf(mgrA)).toHaveLength(1)
    expect(textOf(charterMsgsOf(mgrA)[0].data.content)).toContain(charterText)
    expect(charterMsgsOf(dev1)).toHaveLength(0)
    expect(charterMsgsOf(sub1)).toHaveLength(0)
    // 1-hop encapsulation remains intact: L4 sub-1 only sees parent dev-1, NOT chief or mgr-a
    const subRoster = (await callTool(sub1, 'list_agents', {})).value as { parent: { seatId: string }; siblings: unknown[]; children: unknown[] }
    expect(subRoster.parent.seatId).toBe('dev-1')
    expect(JSON.stringify(subRoster)).not.toContain('chief')
    expect(JSON.stringify(subRoster)).not.toContain('mgr-a')

    // --- 3B. Middle-manager milestone report (final: false) bypasses ReportNotReady while keeping parentEdges open ---
    const holdDev1 = Promise.withResolvers<void>()
    let mgrAStep = 0
    model.script = async req => {
      if (req.sessionId === dev1.id) return { text: 'Dev 1 done.', beforeFinish: async () => { await holdDev1.promise } }
      if (req.sessionId === mgrA.id && ++mgrAStep === 1) {
        return { calls: [{ name: 'send_message', args: { agent: 'Dev 1', message: 'Slow subtask', intent: 'assign' } }] }
      }
      return { text: 'Waiting on Dev 1.' }
    }
    try {
      expect((await callTool(chief, 'send_message', { agent: 'Manager A', message: 'Deliver Milestone + Final', intent: 'assign' })).isError).toBeFalsy()
      await mgrA.whenIdle()
      await vi.waitFor(() => expect(dev1.status).toBe('running'))
      expect((await settlement.activeDelegationsOf(runId, chiefBinding)).map(e => e.toSeatId)).toEqual(['mgr-a'])

      // final: true (default) while Dev 1 is open MUST still be blocked with delegations_pending!
      const blockedFinal = await callTool(mgrA, 'send_message', { agent: 'Chief', message: 'Premature final', intent: 'report' })
      expect(blockedFinal.value).toMatchObject({ accepted: false, status: 'not_sent', reason: 'delegations_pending' })

      // final: false succeeds even with hasOpenChildren === true, delivers to Chief, and keeps Chief -> Manager A edge OPEN!
      const milestone = await callTool(mgrA, 'send_message', {
        agent: 'Chief', message: '阶段进展：方案已定稿，Dev 1 正在实现。', intent: 'report', final: false,
      })
      expect(milestone.isError).toBeFalsy()
      expect(milestone.value).toMatchObject({ status: 'confirmed', accepted: true })
      await chief.whenIdle()
      await settlement.flush()
      const chiefMsgs = chief.session.ownEvents().filter((e): e is SessionEvent<'user/message'> =>
        e.type === 'user/message' && e.data.source.kind === 'agent-message')
      expect(chiefMsgs.some(m => textOf(m.data.content).includes('阶段汇报') && textOf(m.data.content).includes('方案已定稿'))).toBe(true)
      expect((await settlement.activeDelegationsOf(runId, chiefBinding)).map(e => e.toSeatId)).toEqual(['mgr-a'])
    } finally {
      holdDev1.resolve()
      await dev1.whenIdle()
      await settlement.flush()
      await mgrA.whenIdle()
      await settlement.flush()
      await chief.whenIdle()
    }

    // --- 3C. Private user chat (human && !relay): read-only stays 100% silent; real write sends 1-hop passive inject to direct parent ONLY ---
    dev1.ctx.tools.register({
      name: 'custom_readonly_probe', description: 'Read-only check', isConcurrencySafe: () => true,
      parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: async () => 'ok',
    })
    dev1.ctx.tools.register({
      name: 'custom_write_probe', description: 'Write mutation',
      parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'written' }] },
      execute: async () => 'written',
    })

    const mgrTurnsBefore = mgrA.session.ownEvents().filter(e => e.type === 'turn/start').length
    const chiefTurnsBefore = chief.session.ownEvents().filter(e => e.type === 'turn/start').length
    const chiefNextStepBefore = chief.inbox.nextStep.length

    // Read-only private chat -> 0 inject, 0 wake
    let roStep = 0
    model.script = async req => {
      if (req.sessionId === dev1.id && ++roStep === 1) return { calls: [{ name: 'custom_readonly_probe', args: {} }] }
      return { text: '只读查询完毕。' }
    }
    await promptSeat(dev1, '帮我看一下文件状态')
    await settlement.flush()
    expect(mgrA.inbox.nextStep.some(m => textOf(m.content).includes('静默同步'))).toBe(false)
    expect(mgrA.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(mgrTurnsBefore)

    // Write-mutating private chat -> 1-hop passive inject to mgrA (direct parent ONLY), NEVER wakes idle mgrA, NEVER skips to chief!
    let wrStep = 0
    model.script = async req => {
      if (req.sessionId === dev1.id && ++wrStep === 1) return { calls: [{ name: 'custom_write_probe', args: {} }] }
      return { text: '已按你的要求直接修改了配置。' }
    }
    await promptSeat(dev1, '顺手把超时参数改成 30 秒')
    await settlement.flush()
    expect(mgrA.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(mgrTurnsBefore) // idle parent NOT woken!
    expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(chiefTurnsBefore) // chief NOT woken!
    expect(chief.inbox.nextStep).toHaveLength(chiefNextStepBefore) // chief did NOT receive 2-hop leak!
    const silentNote = mgrA.inbox.nextStep.find(m => textOf(m.content).includes('[静默同步]'))
    expect(silentNote).toBeDefined()
    expect(silentNote!.source).toMatchObject({ deliveryMode: 'inject', causality: 'notice', senderSeatId: 'dev-1' })
    expect(textOf(silentNote!.content)).toContain('custom_write_probe')
    expect(await settlement.activeDelegationsOf(runId, mgrABinding)).toEqual([])
  })

  // =========================================================================
  // Block 4: Scoped Locks + unarchiveTeam + In-Place Role Rebind + Smooth Schedule Removal
  // =========================================================================

  it('Block 4: supports zero/single/neighborhood scoped locks while a sibling runs, in-place role rebind + undo, smooth schedule removal, and unarchiveTeam', async () => {
    const team = await createFourLayerTeam('en')
    const { runId } = team.run
    const dev2 = await seatAgent(team, 'dev-2')
    const holdDev2 = Promise.withResolvers<void>()
    const dev2Running = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === dev2.id) {
        return {
          text: 'Dev 2 finished.',
          beforeFinish: async () => {
            dev2Running.resolve()
            await holdDev2.promise
          },
        }
      }
      return { text: 'ok' }
    }

    const dev2Run = promptSeat(dev2, 'Long background run on Dev 2')
    await dev2Running.promise
    expect(dev2.status).toBe('running')

    try {
      // --- 4A. While dev-2 is actively running, unrelated operations SUCCEED! ---
      // 1) 0-lock: pure rename of idle seat mgr-b
      let cur = await service.getFederatedTeam({ runId })
      cur = await service.commitTeamReorg({
        runId, operationId: 'rename-while-busy', expectedTopologyRevision: cur.run.topologyRevision,
        draft: {
          leaderSeatId: cur.run.leaderSeatId,
          seats: cur.seats.map(({ status: _, tenure: __, updatedAt: ___, ...s }) =>
            s.seatId === 'mgr-b' ? { ...s, displayName: 'Manager B Renamed' } : s),
        },
      })
      expect(cur.seats.find(s => s.seatId === 'mgr-b')?.displayName).toBe('Manager B Renamed')

      // 2) 0-lock: add brand-new seat dev-3 under mgr-b
      cur = await service.commitTeamReorg({
        runId, operationId: 'add-seat-while-busy', expectedTopologyRevision: cur.run.topologyRevision,
        draft: {
          leaderSeatId: cur.run.leaderSeatId,
          seats: [
            ...cur.seats.map(({ status: _, tenure: __, updatedAt: ___, ...s }) => s),
            { runId, seatId: 'dev-3', displayName: 'Dev 3', parentSeatId: 'mgr-b', roleId: roleA, currentGeneration: 1, currentSessionId: 'pending-dev-3' },
          ],
        },
      })
      expect(cur.seats.some(s => s.seatId === 'dev-3')).toBe(true)

      // 3) 0-lock: create first-time scoped brief for mgr-b while dev-2 is running
      expect(await service.saveScopedBrief({
        runId, ownerSeatId: 'mgr-b', expectedHash: null, text: 'Manager B group rules',
      })).toMatchObject({ ok: true })

      // 4) Single-seat lock: reset idle seat dev-3 while dev-2 is running
      const resetRes = await service.resetSeat({ seatId: 'dev-3', generation: 1, handoff: 'Fresh start' })
      expect(resetRes.currentGeneration).toBe(2)

      // 5) Single-seat lock: in-place roleId rebind of idle seat dev-3 (roleA -> roleB), and undo restores roleA!
      cur = await service.getFederatedTeam({ runId })
      const prevSession = cur.seats.find(s => s.seatId === 'dev-3')!.currentSessionId
      const rebindOp = 'rebind-dev-3'
      const preview = await service.previewTeamReorg({
        runId,
        draft: {
          leaderSeatId: cur.run.leaderSeatId,
          seats: cur.seats.map(({ status: _, tenure: __, updatedAt: ___, ...s }) =>
            s.seatId === 'dev-3' ? { ...s, roleId: roleB } : s),
        },
      })
      expect(preview.roleChanged).toEqual([{ seatId: 'dev-3', from: roleA, to: roleB }])
      cur = await service.commitTeamReorg({
        runId, operationId: rebindOp, expectedTopologyRevision: cur.run.topologyRevision,
        draft: {
          leaderSeatId: cur.run.leaderSeatId,
          seats: cur.seats.map(({ status: _, tenure: __, updatedAt: ___, ...s }) =>
            s.seatId === 'dev-3' ? { ...s, roleId: roleB } : s),
        },
      })
      expect(cur.seats.find(s => s.seatId === 'dev-3')).toMatchObject({ roleId: roleB, currentSessionId: prevSession })
      cur = await service.undoTeamReorg({ runId, operationId: rebindOp })
      expect(cur.seats.find(s => s.seatId === 'dev-3')?.roleId).toBe(roleA)

      // 6) Smooth schedule handling when removing idle leaf dev-3 with an active schedule (policy: 'pause')
      const sched = await service.createTeamSchedule({
        runId, ownerSeatId: 'dev-3', scope: 'seat', title: 'Dev 3 cron', prompt: 'Ping',
        timing: { kind: 'after', after_seconds: 86400 },
      })
      cur = await service.getFederatedTeam({ runId })
      const mgrBBrief = cur.briefs.find(b => b.ownerSeatId === 'mgr-b' && !b.archived)!
      cur = await service.commitTeamReorg({
        runId, operationId: 'remove-dev3-pause-sched', expectedTopologyRevision: cur.run.topologyRevision,
        removedSeatSchedulePolicy: 'pause',
        briefs: [{ briefId: mgrBBrief.briefId, targetSeatId: null, expectedHash: mgrBBrief.hash, expectedBindingRevision: mgrBBrief.bindingRevision }],
        draft: {
          leaderSeatId: cur.run.leaderSeatId,
          seats: cur.seats.filter(s => s.seatId !== 'dev-3').map(({ status: _, tenure: __, updatedAt: ___, ...s }) => s),
        },
      })
      expect(cur.seats.find(s => s.seatId === 'dev-3')?.status).toBe('archived')
      expect((await service.teamSchedules({ runId })).find(s => s.id === sched.id)?.status).toBe('paused')

      // 7) Running seat dev-2 itself CANNOT be reset or moved, and leader transfer STILL requires full-team idle!
      await expect(service.resetSeat({ seatId: 'dev-2', generation: 1, handoff: 'blocked' }))
        .rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
      await expect(service.commitTeamReorg({
        runId, operationId: 'leader-swap-blocked', expectedTopologyRevision: cur.run.topologyRevision,
        draft: {
          leaderSeatId: 'mgr-b',
          seats: cur.seats.filter(s => s.status === 'active').map(({ status: _, tenure: __, updatedAt: ___, ...s }) => {
            if (s.seatId === 'mgr-b') return { ...s, parentSeatId: null }
            if (s.seatId === 'chief') return { ...s, parentSeatId: 'mgr-b' }
            return s
          }),
        },
      })).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
    } finally {
      holdDev2.resolve()
      await dev2Run
      await dev2.whenIdle()
      await fedRuntime().settlement.flush()
    }

    // --- 4B. Smooth schedule transfer_to_parent when removing a seat ---
    const sched2 = await service.createTeamSchedule({
      runId, ownerSeatId: 'sub-1', scope: 'seat', title: 'Sub 1 cron', prompt: 'Check',
      timing: { kind: 'after', after_seconds: 86400 },
    })
    let cur = await service.getFederatedTeam({ runId })
    cur = await service.commitTeamReorg({
      runId, operationId: 'remove-sub1-transfer-sched', expectedTopologyRevision: cur.run.topologyRevision,
      removedSeatSchedulePolicy: 'transfer_to_parent',
      draft: {
        leaderSeatId: cur.run.leaderSeatId,
        seats: cur.seats.filter(s => s.status === 'active' && s.seatId !== 'sub-1').map(({ status: _, tenure: __, updatedAt: ___, ...s }) => s),
      },
    })
    expect(cur.schedules.find(s => s.scheduleId === sched2.id)?.ownerSeatId).toBe('dev-1')

    // --- 4C. archiveTeam + unarchiveTeam restores active status & unarchives native sessions ---
    await service.archiveTeam({ runId, expectedActiveSchedules: 1 })
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('archived')
    expect((await service.listTeams({})).find(r => r.runId === runId)?.status).toBe('archived')

    const restored = await service.unarchiveTeam({ runId })
    expect(restored).toEqual({ runId, status: 'active' })
    expect((await service.getFederatedTeam({ runId })).meta.status).toBe('active')
    expect((await service.listTeams({})).find(r => r.runId === runId)?.status).toBe('active')
    const activeSessions = (await service.getFederatedTeam({ runId })).seats.map(s => s.currentSessionId)
    for (const sid of activeSessions) {
      expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(sid)
    }
  }, 20_000)

  // =========================================================================
  // Block 5: Policy Slimming & No-skill Memory Layering Latch Dedup
  // =========================================================================

  it('Block 5: keeps federated policies slimmed and latches no-skill memory-layering baseSnapshot across hot upgrades', async () => {
    for (const locale of ['zh', 'en'] as const) {
      for (const role of ['leader', 'supervisor', 'member'] as const) {
        const { text } = federatedPolicyRules(undefined, locale, role)
        expect(text).not.toContain('wait_agent')
        expect(text).not.toContain('ownScopes')
        expect(text).not.toContain('pending_release')
        expect(text).not.toContain('final: false')
        expect(text).toContain(locale === 'zh' ? '常规过程进展不逐条向上汇报' : 'do not send routine mid-task progress updates')
      }
    }

    // No-skill seat: baseSnapshot latches static context byte-for-byte even when latestSnapshot updates!
    const fakeScope = {
      get: () => undefined,
      inject: () => {},
      tools: { getAll: () => [], get: () => undefined },
      on: () => () => {},
      effect: () => {},
    } as unknown as Context
    const fakeAgent = { id: 'seat-no-skill' as SessionId, ctx: fakeScope } as unknown as Agent

    const baseSnap = {
      role: { meta: { id: 'r', name: 'R', summary: 'S' }, body: 'B' },
      memories: [{ meta: { id: 'm1', title: 'Rule V1', scope: 'role_long_term' as const, createdAt: '2026-01-01T00:00:00Z', when: 'always' }, body: 'V1-BODY' }],
    }
    let latestSnap = baseSnap
    const layering = installMemoryLayering(fakeAgent, () => latestSnap, 'en', fakeScope, {
      baseSnapshot: () => baseSnap,
    })
    const firstRender = layering.context()
    expect(firstRender).toContain('V1-BODY')

    // Hot-upgrade latestSnapshot to v2 -> static context MUST stay byte-identical (latched to baseSnap)!
    latestSnap = {
      role: { meta: { id: 'r', name: 'R', summary: 'S' }, body: 'B2' },
      memories: [
        { meta: { id: 'm1', title: 'Rule V2', scope: 'role_long_term' as const, createdAt: '2026-01-01T00:00:00Z', when: 'always' }, body: 'V2-BODY' },
        { meta: { id: 'm2', title: 'Rule New', scope: 'role_long_term' as const, createdAt: '2026-01-01T00:00:00Z', when: 'always' }, body: 'NEW-BODY' },
      ],
    }
    layering.refresh()
    const secondRender = layering.context()
    expect(secondRender).toBe(firstRender)
    expect(secondRender).not.toContain('V2-BODY')
    expect(secondRender).not.toContain('NEW-BODY')
  })

  // =========================================================================
  // Block 6: DSH Go Mobile Upgrades (3-4 layer charter, stop-team, approval status, >4 seat compact list)
  // =========================================================================

  it('Block 6: DSH Go unlocks 3-4 layer Team Charter, exposes stop-team, distinguishes approval vs busy vs idle, and renders >4 seats as compact list', async () => {
    const date = '2026-01-01T00:00:00.000Z'
    const mkSeat = (seatId: string, parentSeatId: string | null, displayName: string): FederatedSeat => ({
      seatId, runId: 'fed4', parentSeatId, displayName, status: 'active', roleId: null,
      currentSessionId: 'session-' + seatId, currentGeneration: 1, updatedAt: date, tenure: 1,
    })
    const team: FederatedTeamSnapshot = {
      meta: { runId: 'fed4', title: 'Four Layer Org', locale: 'zh', status: 'active', workspaceCwd: '/proj', createdAt: date, updatedAt: date },
      run: { runId: 'fed4', engine: 'federated-roots-v1', leaderSeatId: 'l1', topologyRevision: 2, maxDepth: 5, updatedAt: date },
      seats: [
        mkSeat('l1', null, 'Lead'),
        mkSeat('l2', 'l1', 'Director'),
        mkSeat('l3a', 'l2', 'Manager A'),
        mkSeat('l3b', 'l2', 'Manager B'),
        mkSeat('l4a', 'l3a', 'Worker A'),
        mkSeat('l4b', 'l3b', 'Worker B'),
      ],
      generations: [],
    }
    const interruptTeam = vi.fn(async (_runId: string) => ({ interruptedCount: 2, interruptedSeatIds: ['l4a', 'l4b'] }))
    const fed: FederatedRuntimeView = {
      changes: new EventEmitter(),
      hasRun: id => id === 'fed4',
      listTeams: () => [team],
      getTeam: id => (id === 'fed4' ? team : undefined),
      findTeamBySession: id => {
        const s = team.seats.find(r => r.currentSessionId === id)
        return s && { team, seat: s }
      },
      readCharter: vi.fn(async () => ({ runId: 'fed4', text: '四层总纲', hash: 'h'.repeat(64), revision: 1, updatedAt: date, updatedBy: 'user' as const })),
      saveTeamCharter: vi.fn(async () => ({ ok: true, charter: { runId: 'fed4', text: '更新总纲', hash: 'n'.repeat(64), revision: 2, updatedAt: date, updatedBy: 'user' as const } })),
      readTasks: vi.fn(async () => ({ revision: 1, tasks: [] })),
      listBriefs: vi.fn(async () => []),
      saveScopedBrief: vi.fn(async () => ({ ok: true })),
      resetFederatedSeat: vi.fn(async () => ({ generation: 2, sessionId: 'new' })),
      interruptTeam,
    }
    const panels = new Map<string, Panel>(), handlers = new Map<string, Action>()
    const bridge: Bridge = {
      panel: (id, p) => { panels.set(id, p); return () => panels.delete(id) },
      on: (id, h) => { handlers.set(id, h); return () => handlers.delete(id) },
      strip: () => () => {},
      refresh: vi.fn(),
    }
    const cleanups: (() => void)[] = []
    let pendingApprovals: Array<{ event: string; agentId: string }> = [{ event: 'approval/request', agentId: 'session-l4a' }]
    let runningSeat = true
    const mockCtx = {
      inject: (_: unknown, cb: (c: unknown) => void) => cb(mockCtx),
      on: vi.fn(),
      get: (id: string) => (id === 'typertGateway' ? { getPendingRemoteEvents: () => pendingApprovals } : undefined),
      effect: (cb: () => () => void) => cleanups.push(cb()),
      dshGo: bridge,
      agents: { get: () => ({ session: {} }), turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) },
      sessionController: {
        cancel: vi.fn(),
        async *observeState(_: unknown, sig: AbortSignal) {
          yield { running: runningSeat, pendingInput: [] }
          if (!sig.aborted) await new Promise<void>(r => sig.addEventListener('abort', () => r(), { once: true }))
        },
      },
      subagents: { interruptByUser: vi.fn() },
    }
    const mockRuntime = {
      federation: fed,
      briefs: { read: vi.fn(async () => null), changes: new EventEmitter(), save: vi.fn() },
      index: { runs: { list: () => [], get: () => undefined }, seats: { list: () => [] } },
      getTeam: () => undefined,
      native: { ctx: mockCtx, isSeatRunning: (sid: string) => runningSeat && sid === 'session-l4b' },
      roles: { published: () => undefined, publishedSummaries: () => [] },
      resetSeat: vi.fn(),
    }
    attachDshGo(mockCtx as unknown as Context, mockRuntime as unknown as TeamRuntime)
    try {
      const caps = { locale: 'zh-CN', components: ['tabs', 'badge', 'accordion', 'form', 'textField'] }
      const wb = panels.get('workbench')!
      const ov = panels.get('overview')!

      // 1. 4-layer federated team renders editable Team Charter form (webOnly: false) + stop-team button + compact list for 6 seats (not >8 options blocks!)
      const wbView = await wb.view({ sessionId: 'session-l1' }, caps)
      const viewJson = JSON.stringify(wbView)
      expect(viewJson).toContain('"type":"form"')
      expect(viewJson).toContain('"stop-team"')
      expect(viewJson).toContain('停止全队')
      // 6 seats = 12 ops -> rendered as compact list, zero options blocks!
      expect(viewJson).not.toContain('"type":"options"')

      // 2. stop-team action triggers interruptTeam and returns localized toast (both workbench & overview)
      const stopRes = await wb.actions!['stop-team']({ sessionId: 'session-l1' }, { locale: 'zh-CN' })
      expect(interruptTeam).toHaveBeenCalledWith('fed4')
      expect(stopRes).toEqual(expect.arrayContaining([
        expect.objectContaining({ toast: expect.stringContaining('已停止 2 个运行中席位') }),
      ]))
      const ovStopRes = await ov.actions!['stop-team']({}, { locale: 'en', value: { runId: 'fed4' } })
      expect(ovStopRes).toEqual(expect.arrayContaining([
        expect.objectContaining({ toast: expect.stringContaining('Stopped 2 running seat(s)') }),
      ]))

      // 2b. Compact list seat control in workbench can pick & confirm Stop on a seat without runId mismatch
      const listMatch = /"id":"(pick:[a-f0-9-]{36})","args":\{"value":"(f:2:interrupt:1:l4b)"\}/.exec(viewJson)
      expect(listMatch).toBeTruthy()
      const [, pickId, pickVal] = listMatch!
      const wbHandler = handlers.get('workbench')!
      expect(await wbHandler({ sessionId: 'session-l1' }, { locale: 'zh-CN', action: pickId, value: { value: pickVal } }))
        .toMatchObject({ toast: expect.stringContaining('确认打断') })
      expect(await wbHandler({ sessionId: 'session-l1' }, { locale: 'zh-CN', action: pickId.replace('pick:', 'confirm:'), value: { confirmed: true } }))
        .toMatchObject({ toast: '已请求打断。' })
      expect(mockCtx.sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'session-l4b' })

      // 3. overview() distinguishes approval -> busy -> idle
      const emit = vi.fn()
      const stopSub = ov.data({}, emit, caps)
      await vi.waitFor(() => expect(emit).toHaveBeenCalled())
      expect(emit.mock.lastCall?.[0].teams[0].trailing).toContain('待批')
      stopSub()

      pendingApprovals = []
      const emit2 = vi.fn()
      const stopSub2 = ov.data({}, emit2, caps)
      await vi.waitFor(() => expect(emit2).toHaveBeenCalled())
      expect(emit2.mock.lastCall?.[0].teams[0].trailing).toContain('运行中')
      stopSub2()

      runningSeat = false
      const emit3 = vi.fn()
      const stopSub3 = ov.data({}, emit3, caps)
      await vi.waitFor(() => expect(emit3).toHaveBeenCalled())
      expect(emit3.mock.lastCall?.[0].teams[0].trailing).toContain('空闲')
      stopSub3()
    } finally {
      for (const stop of cleanups) stop()
    }
  })

  // =========================================================================
  // Block 7: C2.2 Regression — Parked Silent-Sync Memo & isBufferedReport Cascade Fix
  // =========================================================================

  it('Block 7 (C2.2): parked [静默同步] memo is excluded from activeDelegations/isBufferedReport, never wakes Leader on DevLead human chat, cascades writes passively, preserves own schedule reporting, and keeps pure child notice silent', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const { settlement } = fedRuntime()

    const registerWriteProbe = (agent: Agent) => {
      agent.ctx.tools.register({
        name: 'custom_write_probe',
        description: 'Mutates workspace file',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'written' }] },
        execute: async () => 'written',
      })
    }
    registerWriteProbe(dev1)
    registerWriteProbe(mgrA)

    const parkDev1SilentSync = async (promptText: string) => {
      let devStep = 0
      model.script = async req => {
        if (req.sessionId === dev1.id && ++devStep === 1) {
          return { calls: [{ name: 'custom_write_probe', args: {} }] }
        }
        return { text: 'Dev1 已完成私聊写入。' }
      }
      await promptSeat(dev1, promptText)
      await settlement.flush()
    }

    // --- Case 1: C2.2 exact reproduction ---
    // Dev1 writes in private user chat -> MgrA receives parked [静默同步]
    await parkDev1SilentSync('Dev1 私聊改一下配置 A')
    const parkedMemo = mgrA.inbox.nextStep.find(m => textOf(m.content).includes('[静默同步]'))
    expect(parkedMemo).toBeDefined()
    expect(parkedMemo!.source).toMatchObject({ deliveryKind: 'settlement', deliveryMode: 'inject', causality: 'notice' })
    expect(isBufferedReport(parkedMemo!)).toBe(false)

    // Immediately verify detail().activeDelegations and listTeams() have ZERO phantom settledBuffered entries!
    const detailAfterPark = await service.getFederatedTeam({ runId })
    expect(detailAfterPark.activeDelegations).toEqual([])
    const summaryAfterPark = (await service.listTeams({})).find(r => r.runId === runId)!
    expect(summaryAfterPark.activeDelegationCount).toBe(0)

    // Now user sends a read-only private chat to DevLead (mgrA), with a mid-turn human steer to exercise turnWillSettleUpward!
    const chiefSeqBefore = chief.session.seq
    const chiefTurnsBefore = chief.session.ownEvents().filter(e => e.type === 'turn/start').length
    const mgrStep1Drafted = Promise.withResolvers<void>()
    const releaseMgrStep1 = Promise.withResolvers<void>()
    let mgrReadSteps = 0
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        if (++mgrReadSteps === 1) {
          return {
            text: 'DevLead 只读答复初稿。',
            beforeFinish: async () => {
              mgrStep1Drafted.resolve()
              await releaseMgrStep1.promise
            },
          }
        }
        return { text: 'DevLead 结合用户补充后的只读终稿。' }
      }
      return { text: 'Unexpected wake!' }
    }
    const mgrReadRun = promptSeat(mgrA, '顺手问下 DevLead 当前进展')
    try {
      await mgrStep1Drafted.promise
      mgrA.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再补充一句背景' }] }))
      releaseMgrStep1.resolve()
      await mgrReadRun
      await settlement.flush()
      await chief.whenIdle()
    } finally {
      releaseMgrStep1.resolve()
      await Promise.allSettled([mgrReadRun, mgrA.whenIdle()])
    }
    // Leader MUST have deltaSeq === 0 (never woken, nothing injected!) and MgrA MUST have 0 team-delivery-boundary notices!
    expect(chief.session.seq - chiefSeqBefore).toBe(0)
    expect(chief.inbox.nextStep).toHaveLength(0)
    expect(chief.inbox.nextTurn).toHaveLength(0)
    expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(chiefTurnsBefore)
    expect(mgrA.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')).toHaveLength(0)

    // --- Case 2: Write cascade does NOT wake idle Leader ---
    // Park another [静默同步] on MgrA, then user asks MgrA to execute a write in private chat
    await parkDev1SilentSync('Dev1 私聊改一下配置 B')
    expect(mgrA.inbox.nextStep.some(m => textOf(m.content).includes('[静默同步]'))).toBe(true)

    let mgrWriteStep = 0
    model.script = async req => {
      if (req.sessionId === mgrA.id && ++mgrWriteStep === 1) {
        return { calls: [{ name: 'custom_write_probe', args: {} }] }
      }
      return { text: 'DevLead 私聊中直接执行了写入。' }
    }
    await promptSeat(mgrA, '帮我在私聊里直接改下这个文件')
    await settlement.flush()
    // Leader stays IDLE (0 new turns, 0 followup reports) and receives ONLY a passive inject+notice [静默同步]!
    expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(chiefTurnsBefore)
    expect(chief.inbox.nextTurn).toHaveLength(0)
    const chiefSilentMemo = chief.inbox.nextStep.find(m => textOf(m.content).includes('[静默同步]'))
    expect(chiefSilentMemo).toBeDefined()
    expect(chiefSilentMemo!.source).toMatchObject({ deliveryKind: 'settlement', deliveryMode: 'inject', causality: 'notice', senderSeatId: 'mgr-a' })
    expect(isBufferedReport(chiefSilentMemo!)).toBe(false)
    expect((await service.getFederatedTeam({ runId })).activeDelegations).toEqual([])

    // Clear Chief's parked memo cleanly by letting Chief handle a neutral user turn? Better: leave or track delta!
    const chiefTurnsAfterCase2 = chief.session.ownEvents().filter(e => e.type === 'turn/start').length

    // --- Case 3: Parked [静默同步] + DevLead's own reportToParent: true schedule STILL reports upward ---
    await parkDev1SilentSync('Dev1 私聊改一下配置 C')
    expect(mgrA.inbox.nextStep.some(m => textOf(m.content).includes('[静默同步]'))).toBe(true)

    const mgrSched = await service.createTeamSchedule({
      runId, ownerSeatId: 'mgr-a', scope: 'seat', title: 'MgrA 巡检', prompt: '执行每日巡检并汇报',
      timing: { kind: 'after', after_seconds: 86400 }, reportToParent: true,
    })
    model.script = async req => ({
      text: req.sessionId === mgrA.id ? 'MgrA 定时巡检全部通过。' : 'Leader 收到巡检汇报。',
    })
    expect(await service.changeTeamSchedule({
      runId, id: mgrSched.id, action: 'run', expectedUpdatedAt: mgrSched.updatedAt,
    })).toBe(true)
    await mgrA.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(chiefTurnsAfterCase2 + 1)
    const chiefAgentMsgs = chief.session.ownEvents().filter((e): e is SessionEvent<'user/message'> =>
      e.type === 'user/message' && e.data.source.kind === 'agent-message')
    expect(chiefAgentMsgs.some(m => textOf(m.data.content).includes('MgrA 定时巡检全部通过。'))).toBe(true)

    // --- Case 4: Pure child causality: 'notice' wakeup without human input stays silent (no 2-hop cascade) ---
    const chiefTurnsBeforeCase4 = chief.session.ownEvents().filter(e => e.type === 'turn/start').length
    const chiefSeqBeforeCase4 = chief.session.seq
    const dev1Sched = await service.createTeamSchedule({
      runId, ownerSeatId: 'dev-1', scope: 'seat', title: 'Dev1 巡检', prompt: '执行 Dev1 定时检查',
      timing: { kind: 'after', after_seconds: 86400 }, reportToParent: true,
    })
    model.script = async req => ({
      text: req.sessionId === dev1.id ? 'Dev1 定时检查完成。' : 'MgrA 已阅 Dev1 定时汇报。',
    })
    expect(await service.changeTeamSchedule({
      runId, id: dev1Sched.id, action: 'run', expectedUpdatedAt: dev1Sched.updatedAt,
    })).toBe(true)
    await dev1.whenIdle()
    await settlement.flush()
    await mgrA.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    // MgrA consumed Dev1's notice settlement, settled silent -> Chief received ZERO wakeups and ZERO new events!
    expect(mgrA.session.ownEvents().some(e => e.type === 'user/message' && textOf(e.data.content).includes('Dev1 定时检查完成。'))).toBe(true)
    expect(chief.session.seq - chiefSeqBeforeCase4).toBe(0)
    expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(chiefTurnsBeforeCase4)
  })

  // =========================================================================
  // Block 8: Standard DSH ctx.jobs Background Job Integration (Option A)
  // =========================================================================

  it('Block 8: integrates DSH ctx.jobs as first-class activity/settlement/quiescence/interrupt state with strict owner isolation', async () => {
    type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
    type FakeJob = { id: string; owner?: string; status: JobStatus }
    const jobEntries: FakeJob[] = []
    const killedCalls: Array<{ id: string; caller?: string; reason?: string }> = []
    class MockJobsService extends Service {
      constructor(c: Context) { super(c, 'jobs') }
      list() { return jobEntries }
      kill(id: string, caller?: SessionId, reason?: string) {
        killedCalls.push({ id, caller: caller ? String(caller) : undefined, reason })
        const job = jobEntries.find(j => j.id === id)
        if (job) job.status = 'killed'
        return true
      }
    }
    await ctx.plugin(MockJobsService)

    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement } = runtime
    const mgrABinding = rootBinding(team.seats.find(s => s.seatId === 'mgr-a')!)
    const dev1Binding = rootBinding(team.seats.find(s => s.seatId === 'dev-1')!)
    runtime.quiescenceWatchdog.setWindowMs(40)

    // --- Invariant 1: Subordinate holds running background job -> turn ends silent (no false "本轮无文本终稿"),
    //     parent delegation stays open, ReportGuard blocks premature final report, busySeatIds includes seat,
    //     and quiescence watchdog does NOT falsely wake supervisor! ---
    const bgJob: FakeJob = { id: 'job-test-suite', owner: dev1.id, status: 'running' }
    model.script = async req => {
      if (req.sessionId === dev1.id) {
        if (!jobEntries.includes(bgJob)) jobEntries.push(bgJob)
        return { text: '' } // Empty turn end while background job is still running
      }
      return { text: 'Manager ok.' }
    }

    const sendRes = await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: '运行完整回归测试并汇报', intent: 'assign' })
    expect(sendRes.isError).toBeFalsy()
    expect(sendRes.value).toMatchObject({ status: 'confirmed', accepted: true })
    await dev1.whenIdle()
    await settlement.flush()
    await mgrA.whenIdle()

    // Parent delegation stays open; zero messages sent to mgrA (NO "本轮无文本终稿"!)
    expect((await settlement.activeDelegationsOf(runId, mgrABinding)).map(e => e.toSeatId)).toEqual(['dev-1'])
    const mgrAgentMsgs = () => mgrA.session.ownEvents().filter((e): e is SessionEvent<'user/message'> =>
      e.type === 'user/message' && e.data.source.kind === 'agent-message')
    expect(mgrAgentMsgs()).toHaveLength(0)

    // ReportGuard blocks premature final report while background job is running with honest reason; deliveryBoundaryStateOf sees hasOpenChildren=true
    const prematureReport = await callTool(dev1, 'send_message', { agent: 'Manager A', message: '提前交卷', intent: 'report' })
    expect(prematureReport.value).toMatchObject({ accepted: false, status: 'not_sent', reason: 'background_jobs_running' })
    expect((await settlement.deliveryBoundaryStateOf(dev1Binding, mgrABinding)).hasOpenChildren).toBe(true)

    // detail().busySeatIds & backgroundJobSeatIds include dev-1 even though dev1 agent is idle
    expect(dev1.status).toBe('idle')
    const detail = await service.getFederatedTeam({ runId })
    expect(detail.busySeatIds).toContain('dev-1')
    expect(detail.backgroundJobSeatIds).toContain('dev-1')

    // Quiescence watchdog waits well beyond 40ms window and MUST NOT falsely wake mgrA!
    await sleep(160)
    const quiescenceWakes = () => mgrA.session.ownEvents().filter(e =>
      e.type === 'user/message' && e.data.source.kind === 'team-fan-in-ready' && e.data.source.reason === 'quiescence')
    expect(quiescenceWakes()).toHaveLength(0)

    // --- Invariant 2: Background job completes -> busySeatIds clears, consolidation turn settles once cleanly ---
    bgJob.status = 'completed'
    expect((await service.getFederatedTeam({ runId })).busySeatIds).not.toContain('dev-1')
    expect((await settlement.deliveryBoundaryStateOf(dev1Binding, mgrABinding)).hasOpenChildren).toBe(false)

    // Verify onQuiescenceActivity reacts to real session-appended job/registered (false) and job/settled (true) events
    const activityEvents: Array<{ id: string; recheck: boolean }> = []
    const offActivity = (runtime as unknown as {
      onQuiescenceActivity(cb: (sessionId: string, recheck: boolean) => void): () => void
    }).onQuiescenceActivity((id, recheck) => activityEvents.push({ id, recheck }))
    const taskChangeEvents: string[] = []
    const onChanged = (kind: string, id: string) => { if (kind === 'tasks') taskChangeEvents.push(id) }
    runtime.changes.on('changed', onChanged)
    try {
      const appendAny = dev1.session.append.bind(dev1.session) as (type: string, data: unknown) => unknown
      appendAny('job/registered', { jobId: bgJob.id })
      appendAny('job/settled', { jobId: bgJob.id, status: 'completed' })
      expect(activityEvents).toEqual([
        { id: dev1.id, recheck: false },
        { id: dev1.id, recheck: true },
      ])
      expect(taskChangeEvents).toEqual([runId, runId])
    } finally {
      offActivity()
      runtime.changes.off('changed', onChanged)
    }

    model.script = async req => ({
      text: req.sessionId === dev1.id ? '回归测试 367/367 全部通过。' : 'Manager 已收到完整结果。',
    })
    // Simulate host delivering job completion notification to resume Dev 1's consolidation turn
    dev1.followup(createUserMessage({
      source: { kind: 'agent-message', form: 'relay', senderSeatId: 'mgr-a', senderSessionId: mgrA.id } as never,
      content: [{ type: 'text', text: '[Job completed] exit=0' }],
    }))
    await dev1.whenIdle()
    await settlement.flush()
    await mgrA.whenIdle()
    expect(await settlement.activeDelegationsOf(runId, mgrABinding)).toEqual([])
    expect(mgrAgentMsgs()).toHaveLength(1)
    expect(textOf(mgrAgentMsgs()[0].data.content)).toContain('回归测试 367/367 全部通过。')

    // --- Invariant 3 (Counter-proof): With NO active background jobs, empty turn end still reports immediately ---
    model.script = async req => ({ text: req.sessionId === dev1.id ? '' : 'Manager saw empty turn.' })
    expect((await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: '快速核查一项空转异常', intent: 'assign' })).isError).toBeFalsy()
    await dev1.whenIdle()
    await settlement.flush()
    await mgrA.whenIdle()
    expect(await settlement.activeDelegationsOf(runId, mgrABinding)).toEqual([])
    expect(mgrAgentMsgs()).toHaveLength(2)
    expect(textOf(mgrAgentMsgs()[1].data.content)).toContain('本轮无文本终稿')

    // --- Invariant 4 (Owner isolation): unowned job + another seat's running job NEVER affect dev-1 ---
    jobEntries.push(
      { id: 'job-unowned', owner: undefined, status: 'running' },
      { id: 'job-other-seat', owner: dev2.id, status: 'running' },
    )
    const detailIsolated = await service.getFederatedTeam({ runId })
    expect(detailIsolated.busySeatIds).not.toContain('dev-1')
    expect(detailIsolated.busySeatIds).toContain('dev-2')
    model.script = async req => ({ text: req.sessionId === dev1.id ? 'Dev 1 不受他人后台任务影响。' : 'Manager ok.' })
    expect((await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: '验证归属隔离', intent: 'assign' })).isError).toBeFalsy()
    await dev1.whenIdle()
    await settlement.flush()
    await mgrA.whenIdle()
    expect(await settlement.activeDelegationsOf(runId, mgrABinding)).toEqual([])
    expect(mgrAgentMsgs()).toHaveLength(3)
    expect(textOf(mgrAgentMsgs()[2].data.content)).toContain('Dev 1 不受他人后台任务影响。')

    // --- Invariant 5: interruptTeam kills running background jobs on idle seats & cancels running agents, deduplicated ---
    jobEntries.push({ id: 'job-dev1-kill', owner: dev1.id, status: 'running' })
    const dev2Started = Promise.withResolvers<void>()
    const dev2Hold = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === dev2.id) {
        return {
          text: 'Dev 2 done',
          beforeFinish: async signal => {
            dev2Started.resolve()
            await new Promise<void>(resolve => {
              signal?.addEventListener('abort', () => resolve(), { once: true })
              void dev2Hold.promise.then(resolve)
            })
          },
        }
      }
      return { text: 'ok' }
    }
    const dev2Run = promptSeat(dev2, '跑一个可被中断的回合')
    try {
      await dev2Started.promise
      expect(dev1.status).toBe('idle')
      expect(dev2.status).toBe('running')
      const stopped = await service.interruptTeam({ runId })
      // Both dev-1 (killed background job) and dev-2 (cancelled agent + killed background job) counted once each!
      expect(stopped.interruptedSeatIds.sort()).toEqual(['dev-1', 'dev-2'])
      expect(stopped.interruptedCount).toBe(2)
      expect(killedCalls).toEqual(expect.arrayContaining([
        { id: 'job-dev1-kill', caller: dev1.id, reason: 'team interrupted by user' },
        { id: 'job-other-seat', caller: dev2.id, reason: 'team interrupted by user' },
      ]))
      // Unowned job MUST NOT be killed by seat-scoped interruptTeam!
      expect(killedCalls.some(c => c.id === 'job-unowned')).toBe(false)
      expect(jobEntries.find(j => j.id === 'job-dev1-kill')?.status).toBe('killed')
      expect(jobEntries.find(j => j.id === 'job-unowned')?.status).toBe('running')
    } finally {
      dev2Hold.resolve()
      await Promise.allSettled([dev2Run, dev2.whenIdle()])
      await settlement.flush()
    }
  })

  // =========================================================================
  // Block 9: C4.4 Regression — interruptTeam Clears Multi-Layer Zombie Edges & Buffered Projections
  // =========================================================================

  it('Block 9 (C4.4): interruptTeam awaits ctx.jobs before kill (awaited=true), clears all multi-layer zombie delegations & stale buffered projections, and never falsely completes manual TaskBoard tasks', async () => {
    type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
    type FakeJob = { id: string; owner?: string; status: JobStatus }
    const jobEntries: FakeJob[] = []
    const waitCalls: Array<{ id: string; timeoutMs: number; caller?: string }> = []
    const killedCalls: Array<{ id: string; caller?: string; reason?: string }> = []
    const callOrder: string[] = []
    const waiters = new Map<string, Array<(job: FakeJob) => void>>()
    const settledEvents: Array<{ id: string; awaited: boolean }> = []
    let waitSettledBeforeReturn = false
    class MockJobsService extends Service {
      constructor(c: Context) { super(c, 'jobs') }
      list() { return jobEntries }
      wait(id: string, timeoutMs: number, caller?: SessionId) {
        callOrder.push(`wait:${id}`)
        waitCalls.push({ id, timeoutMs, caller: caller ? String(caller) : undefined })
        return new Promise<FakeJob>(resolve => {
          const list = waiters.get(id) ?? []
          list.push(job => {
            waitSettledBeforeReturn = true
            resolve(job)
          })
          waiters.set(id, list)
        })
      }
      kill(id: string, caller?: SessionId, reason?: string) {
        callOrder.push(`kill:${id}`)
        killedCalls.push({ id, caller: caller ? String(caller) : undefined, reason })
        const job = jobEntries.find(j => j.id === id)
        if (job) {
          job.status = 'stopping'
          setTimeout(() => {
            job.status = 'killed'
            const liveWaiters = waiters.get(id) ?? []
            waiters.delete(id)
            settledEvents.push({ id, awaited: liveWaiters.length > 0 })
            for (const resolveWait of liveWaiters) resolveWait({ ...job })
          }, 25)
        }
        return 'requested'
      }
    }
    await ctx.plugin(MockJobsService)

    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement } = runtime

    // Create a manual TaskBoard task for dev-1 and dispatch it later via dispatchTask so we verify
    // interruptTeam does NOT falsely mark it completed!
    const createdTask = await callTool(mgrA, 'team_task_create', { title: 'Long background build', owner: 'Dev 1' })
    expect(createdTask.isError).toBeFalsy()
    const { taskId } = createdTask.value as { taskId: string }

    // Layer 1 (Chief) delegates to Layer 2 (MgrA); MgrA delegates to fast Dev 2 AND ends turn (goes idle).
    // Dev 1 receives the manual TaskBoard task and registers a running ctx.jobs background job then ends turn (goes idle).
    // Dev 2 completes quickly -> lands as a buffered report in MgrA.inbox.nextStep while Dev 1's bg-job stays open!
    const bgJob: FakeJob = { id: 'job-c44-build', owner: dev1.id, status: 'running' }
    let mgrAStep = 0
    model.script = async req => {
      if (req.sessionId === mgrA.id && ++mgrAStep === 1) {
        return { calls: [{ name: 'send_message', args: { agent: 'Dev 2', message: 'Quick sibling check', intent: 'assign' } }] }
      }
      if (req.sessionId === dev1.id) {
        if (!jobEntries.includes(bgJob)) jobEntries.push(bgJob)
        return { text: '' } // Dev 1 goes idle while background job keeps running
      }
      if (req.sessionId === dev2.id) {
        return { text: 'Dev 2 fast result buffered in MgrA nextStep.' }
      }
      return { text: 'Waiting asynchronously.' }
    }

    // 1. Dispatch manual task to Dev 1 first so MgrA -> Dev 1 edge is open & linked to taskId
    const dispatched = await service.dispatchTask({ runId, taskId, message: 'Run long background build' })
    expect(dispatched).toMatchObject({ ok: true, taskId, fromSeatId: 'mgr-a', toSeatId: 'dev-1' })
    await dev1.whenIdle()
    await settlement.flush()

    // 2. Chief delegates to MgrA -> MgrA delegates to Dev 2 and goes idle -> Dev 2 settles as buffered inject in MgrA.inbox.nextStep
    expect((await callTool(chief, 'send_message', { agent: 'Manager A', message: 'Coordinate build & check', intent: 'assign' })).isError).toBeFalsy()
    await mgrA.whenIdle()
    await dev2.whenIdle()
    await settlement.flush()
    await chief.whenIdle()

    // Verify exact C4.4 pre-interrupt state:
    // - ALL agents (Chief, MgrA, Dev 1, Dev 2) are agent.status === 'idle', ONLY Dev 1 has a running ctx.jobs entry!
    // - Open edges exist at BOTH layers (Chief -> MgrA, MgrA -> Dev 1), AND host stagedReports (NOT MgrA.inbox.nextStep!) holds Dev 2's buffered report!
    expect(chief.status).toBe('idle')
    expect(mgrA.status).toBe('idle')
    expect(dev1.status).toBe('idle')
    expect(dev2.status).toBe('idle')
    expect(mgrA.inbox.nextStep.some(isBufferedReport)).toBe(false)
    expect(await settlement.stagedReportsOfParent(runId, rootBinding(team.seats.find(s => s.seatId === 'mgr-a')!))).toHaveLength(1)
    expect((await settlement.openDelegationsOfRun(runId)).map(e => `${e.from.seatId}->${e.to.seatId}`).sort())
      .toEqual(['chief->mgr-a', 'mgr-a->dev-1'])
    const detailBefore = await service.getFederatedTeam({ runId })
    expect(detailBefore.activeDelegations.some(d => d.settledBuffered === true && d.toSeatId === 'dev-2')).toBe(true)
    expect(detailBefore.activeDelegations).toHaveLength(3) // 2 open + 1 buffered
    expect(detailBefore.tasks.tasks.find(t => t.taskId === taskId)?.status).toBe('in_progress')

    // Track delegation-changed notifications and UI task refresh emission
    const zeroEvents: Array<{ runId: string; parentSessionId: string; remaining: number }> = []
    const offChanged = settlement.onDelegationsChanged(ev => {
      if (ev.remaining === 0) zeroEvents.push(ev)
    })
    const emittedTaskRuns: string[] = []
    const onUiChange = (kind: string, id: string) => { if (kind === 'tasks') emittedTaskRuns.push(id) }
    runtime.changes.on('changed', onUiChange)

    try {
      // 3. Call interruptTeam({ runId })!
      const res = await service.interruptTeam({ runId })

      // Assertion 1: interruptedSeatIds includes dev-1, wait() precedes kill() so settlement is awaited=true,
      // and interruptTeam waits for wait() completion before returning
      expect(res.interruptedSeatIds).toEqual(['dev-1'])
      expect(res.interruptedCount).toBe(1)
      expect(callOrder).toEqual(['wait:job-c44-build', 'kill:job-c44-build'])
      expect(waitCalls).toEqual([{ id: 'job-c44-build', timeoutMs: 5_000, caller: dev1.id }])
      expect(killedCalls).toEqual([{ id: 'job-c44-build', caller: dev1.id, reason: 'team interrupted by user' }])
      expect(settledEvents).toEqual([{ id: 'job-c44-build', awaited: true }])
      expect(waitSettledBeforeReturn).toBe(true)
      expect(bgJob.status).toBe('killed')

      // Assertion 2: openDelegationsOfRun & stagedReportsOfRun are immediately [] (ZERO zombie edges or staged reports!)
      expect(await settlement.openDelegationsOfRun(runId)).toEqual([])
      expect(await settlement.stagedReportsOfRun(runId)).toEqual([])
      expect(zeroEvents.map(e => e.parentSessionId).sort()).toEqual([chief.id, mgrA.id].sort())
      expect(emittedTaskRuns).toContain(runId)

      // Assertion 3: detail().activeDelegations is [] & listTeams activeDelegationCount === 0
      const detailAfter = await service.getFederatedTeam({ runId })
      expect(detailAfter.activeDelegations).toEqual([])
      expect(detailAfter.busySeatIds).toEqual([])
      const listRow = (await service.listTeams({})).find(r => r.runId === runId)!
      expect(listRow.activeDelegationCount).toBe(0)

      // Assertion 4: manual TaskBoard task linked via taskId is NOT falsely marked completed!
      expect(detailAfter.tasks.tasks.find(t => t.taskId === taskId)?.status).toBe('in_progress')
    } finally {
      offChanged()
      runtime.changes.off('changed', onUiChange)
    }
  })

  // =========================================================================
  // Block 10: Host Kernel Unification — pendingSchedules, stagedReports Box & QuestionCoalescer
  // =========================================================================

  const turnStarts = (agent: Agent) => agent.session.ownEvents().filter(e => e.type === 'turn/start')

  it('Block 10.1: defers middle-manager reportable schedule across Turn 1 delegation, discharges real daily report on Turn 2, and clears on interruptTeam', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement } = runtime
    const chiefBinding = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
    const mgrABinding = rootBinding(team.seats.find(s => s.seatId === 'mgr-a')!)

    // Register a reportToParent: true schedule owned by MgrA through real schedule service
    const createdSched = await service.createTeamSchedule({
      runId,
      ownerSeatId: 'mgr-a',
      scope: 'seat',
      title: 'Daily Report',
      prompt: '生成今日研发日报并汇报总队长',
      timing: { kind: 'after', after_seconds: 3600 },
      reportToParent: true,
    })
    const scheduleId = createdSched.id

    const chiefRelays = () => chief.session.ownEvents().filter(
      (e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'agent-message',
    )
    const scheduleReminderMsg = (scheduleId: string, promptText: string) => createUserMessage({
      source: { kind: 'schedule' } as never,
      content: [{
        type: 'text',
        text: `[SCHEDULE REMINDER]\ntitle: Daily Report\nschedule_id_json: ${JSON.stringify(scheduleId)}\n\n${promptText}`,
      }],
    })

    const dev2Hold = Promise.withResolvers<void>()
    let delegated = false
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        const transcript = JSON.stringify(req.messages)
        if (transcript.includes('指标 A=100') && transcript.includes('指标 B=200')) {
          return { text: '【正式日报】Dev 1 指标 A=100，Dev 2 指标 B=200，全部达标。' }
        }
        if (!delegated) {
          delegated = true
          return {
            calls: [
              { name: 'send_message', args: { agent: 'Dev 1', message: '收集指标 A', intent: 'assign' } },
              { name: 'send_message', args: { agent: 'Dev 2', message: '收集指标 B', intent: 'assign' } },
            ],
          }
        }
        return { text: '已派发给 Dev 1 和 Dev 2 收集数据。' }
      }
      if (req.sessionId === dev1.id) return { text: '指标 A=100' }
      if (req.sessionId === dev2.id) {
        await dev2Hold.promise
        return { text: '指标 B=200' }
      }
      return { text: 'Chief received.' }
    }

    try {
      // Turn 1: schedule fires -> MgrA delegates to Dev 1 & Dev 2 and ends turn with "已派发..."
      mgrA.followup(scheduleReminderMsg(scheduleId, '生成今日研发日报并汇报总队长'))
      await mgrA.whenIdle()
      await dev1.whenIdle()
      await settlement.flush()

      // Must NOT prematurely send "已派发..." to Chief! Obligation is deferred in pendingSchedules!
      expect(chiefRelays()).toHaveLength(0)
      const boundaryTurn1 = await settlement.deliveryBoundaryStateOf(mgrABinding, chiefBinding)
      expect(boundaryTurn1.hasOpenChildren).toBe(true)
      expect(boundaryTurn1.hasPendingScheduleReport).toBe(true)

      // Turn 2: Dev 2 finishes -> wave flush wakes MgrA -> MgrA writes real daily report -> discharged to Chief!
      dev2Hold.resolve()
      await dev2.whenIdle()
      await settlement.flush()
      await mgrA.whenIdle()
      await settlement.flush()
      await chief.whenIdle()

      expect(chiefRelays()).toHaveLength(1)
      expect(textOf(chiefRelays()[0].data.content)).toContain('【正式日报】Dev 1 指标 A=100，Dev 2 指标 B=200')
      expect(textOf(chiefRelays()[0].data.content)).not.toContain('已派发')
      expect(chiefRelays()[0].data.source).toMatchObject({ causality: 'notice', deliveryKind: 'settlement' })

      // Obligation is now discharged!
      const boundaryAfterDischarge = await settlement.deliveryBoundaryStateOf(mgrABinding, chiefBinding)
      expect(boundaryAfterDischarge.hasPendingScheduleReport).toBe(false)

      // Subsequent pure fromChildOnly wave on MgrA (no schedule, no parent edge) stays silent (zero false report to Chief)
      model.script = async req => {
        if (req.sessionId === dev1.id) return { text: '内部核对完成' }
        return { text: '组内消化完毕' }
      }
      await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: '内部自查', intent: 'assign' })
      await dev1.whenIdle()
      await settlement.flush()
      await mgrA.whenIdle()
      await settlement.flush()
      expect(chiefRelays()).toHaveLength(1)

      // Interrupt cleanup: trigger schedule again -> MgrA delegates to Dev 1 (held) -> interruptTeam clears pendingSchedules
      const holdInterrupt = Promise.withResolvers<void>()
      let mgrStep2 = 0
      model.script = async req => {
        if (req.sessionId === mgrA.id) {
          if (++mgrStep2 === 1) {
            return { calls: [{ name: 'send_message', args: { agent: 'Dev 1', message: '长任务收集', intent: 'assign' } }] }
          }
          return { text: '已派发第二轮收集。' }
        }
        if (req.sessionId === dev1.id) {
          return {
            text: 'never reached',
            beforeFinish: async signal => {
              await new Promise<void>(resolve => {
                signal?.addEventListener('abort', () => resolve(), { once: true })
                void holdInterrupt.promise.then(resolve)
              })
            },
          }
        }
        return { text: 'ok' }
      }
      mgrA.followup(scheduleReminderMsg(scheduleId, '第二轮定时日报'))
      await mgrA.whenIdle()
      await vi.waitFor(() => expect(dev1.status).toBe('running'))
      await settlement.flush()
      expect((await settlement.deliveryBoundaryStateOf(mgrABinding, chiefBinding)).hasPendingScheduleReport).toBe(true)

      await service.interruptTeam({ runId })
      holdInterrupt.resolve()
      await Promise.allSettled([dev1.whenIdle(), mgrA.whenIdle(), chief.whenIdle()])
      await settlement.flush()

      expect((await settlement.deliveryBoundaryStateOf(mgrABinding, chiefBinding)).hasPendingScheduleReport).toBe(false)
      expect(chiefRelays()).toHaveLength(1) // ZERO fake daily report sent after interruptTeam!
    } finally {
      dev2Hold.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle(), mgrA.whenIdle(), chief.whenIdle()])
      await settlement.flush()
    }
  })

  it('Block 10.2: isolates stagedReports from inbox.nextStep across mid-wave question & human chat, then flushes on wave completion, straggler, removeSeat, and interruptTeam', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement, transport } = runtime
    const mgrABinding = rootBinding(team.seats.find(s => s.seatId === 'mgr-a')!)

    // --- Part A: Isolation against mid-wave subordinate question & direct human private chat, then packed wave flush ---
    const dev1Hold = Promise.withResolvers<void>()
    const dev2Hold = Promise.withResolvers<void>()
    const dev2QuestionSent = Promise.withResolvers<void>()
    const mgrTurnInputs: string[] = []
    let dev2Step = 0
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        mgrTurnInputs.push(JSON.stringify(req.messages))
        return { text: 'MgrA ack.' }
      }
      if (req.sessionId === dev1.id) {
        await dev1Hold.promise
        return { text: 'DEV1_STAGED_PAYLOAD' }
      }
      if (req.sessionId === dev2.id) {
        dev2Step++
        if (dev2Step === 1) {
          return {
            calls: [{ name: 'send_message', args: { agent: 'Manager A', message: 'MID_WAVE_QUESTION', intent: 'question' } }],
          }
        }
        if (dev2Step === 2) {
          dev2QuestionSent.resolve()
          return { text: '等待主管答复，暂不结单。' }
        }
        await dev2Hold.promise
        return { text: 'DEV2_FINAL_PAYLOAD' }
      }
      return { text: 'ok' }
    }

    try {
      await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: 'Fast barrier task', intent: 'assign' })
      await callTool(mgrA, 'send_message', { agent: 'Dev 2', message: 'Slow barrier task', intent: 'assign' })
      dev1Hold.resolve()
      await dev1.whenIdle()
      await dev2QuestionSent.promise
      await settlement.flush()

      // Dev 1 finished while Dev 2 is still running -> Dev 1 is in host stagedReports, NOT in mgrA.inbox.nextStep!
      expect(mgrA.inbox.nextStep).toEqual([])
      const stagedBefore = await settlement.stagedReportsOfParent(runId, mgrABinding)
      expect(stagedBefore).toHaveLength(1)
      expect(stagedBefore[0].text).toContain('DEV1_STAGED_PAYLOAD')

      // detail().activeDelegations accurately projects Dev 1 as settledBuffered: true and Dev 2 as settledBuffered: false
      const detailMid = await service.getFederatedTeam({ runId })
      expect(detailMid.activeDelegations).toEqual(expect.arrayContaining([
        expect.objectContaining({ toSeatId: 'dev-1', settledBuffered: true }),
        expect.objectContaining({ toSeatId: 'dev-2', settledBuffered: false }),
      ]))

      // 1) Mid-wave subordinate question wakes MgrA -> MUST NOT drain Dev 1's staged report!
      await transport.flushCoalescedQuestions(mgrA.id)
      await mgrA.whenIdle()
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toHaveLength(1)
      expect(mgrTurnInputs.at(-1)).toContain('MID_WAVE_QUESTION')
      expect(mgrTurnInputs.at(-1)).not.toContain('DEV1_STAGED_PAYLOAD')

      // 2) Mid-wave direct human private chat wakes MgrA -> MUST NOT drain Dev 1's staged report!
      await promptSeat(mgrA, '顺便问一下整体进展')
      await mgrA.whenIdle()
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toHaveLength(1)
      expect(mgrTurnInputs.at(-1)).toContain('顺便问一下整体进展')
      expect(mgrTurnInputs.at(-1)).not.toContain('DEV1_STAGED_PAYLOAD')

      // 3) MgrA replies to Dev 2 -> Dev 2 finishes -> wave flush packs BOTH Dev 1 and Dev 2 into ONE followup turn & empties stagedReports!
      const turnsBeforeWave = turnStarts(mgrA).length
      dev2Hold.resolve()
      expect((await callTool(mgrA, 'send_message', { agent: 'Dev 2', message: '可以继续并收尾', intent: 'question' })).isError).toBeFalsy()
      await dev2.whenIdle()
      await settlement.flush()
      await mgrA.whenIdle()
      await settlement.flush()

      expect(turnStarts(mgrA)).toHaveLength(turnsBeforeWave + 1)
      expect(mgrTurnInputs.at(-1)).toContain('DEV1_STAGED_PAYLOAD')
      expect(mgrTurnInputs.at(-1)).toContain('DEV2_FINAL_PAYLOAD')
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toEqual([])

      // --- Part B: stragglerGuard flush + interruptTeam discard + removeSeat flush ---
      const dev2StragglerHold = Promise.withResolvers<void>()
      model.script = async req => {
        if (req.sessionId === dev1.id) return { text: 'DEV1_FOR_STRAGGLER' }
        if (req.sessionId === dev2.id) {
          return {
            text: 'DEV2_SLOW_DONE',
            beforeFinish: async signal => {
              await new Promise<void>(resolve => {
                signal?.addEventListener('abort', () => resolve(), { once: true })
                void dev2StragglerHold.promise.then(resolve)
              })
            },
          }
        }
        return { text: 'MgrA saw straggler.' }
      }
      await callTool(mgrA, 'send_message', { agent: 'Dev 2', message: 'Straggler wave slow', intent: 'assign' })
      await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: 'Straggler wave fast', intent: 'assign' })
      await dev1.whenIdle()
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toHaveLength(1)

      // Mount a short-window settlement instance to verify straggler flush drains stagedReports while keeping Dev 2 open
      const { FederationSettlement } = await import('../src/host/federation/settlement.js')
      const fastStraggler = new FederationSettlement(transport, {
        localeOf: () => 'zh',
        stragglerGuard: { minWaitMs: 30, budgetMs: 60, coalesceMs: 10, scaleFactor: 2 },
      })
      try {
        await fastStraggler.recoverPending(ctx, runId, mgrABinding)
        await vi.waitFor(() => expect(mgrA.session.ownEvents().some(e =>
          e.type === 'user/message' && 'straggler' in e.data.source && e.data.source.straggler === true)).toBe(true), { timeout: 2_000 })
        await mgrA.whenIdle()
        expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toEqual([])
        expect((await settlement.activeDelegationsOf(runId, mgrABinding)).map(e => e.toSeatId)).toEqual(['dev-2'])
      } finally {
        await fastStraggler.dispose()
      }

      // Now stage Dev 1 again while Dev 2 is still running -> interruptTeam clears stagedReports!
      await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: 'Stage before interrupt', intent: 'assign' })
      await dev1.whenIdle()
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toHaveLength(1)

      await service.interruptTeam({ runId })
      dev2StragglerHold.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle(), mgrA.whenIdle()])
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toEqual([])
      expect((await service.getFederatedTeam({ runId })).activeDelegations).toEqual([])

      // Finally: removeSeat on idle remaining sibling flushes staged report via reconcile!
      model.script = async req => {
        if (req.sessionId === dev1.id) return { text: 'DEV1_FOR_REMOVE_FLUSH' }
        if (req.sessionId === mgrA.id) {
          mgrTurnInputs.push(JSON.stringify(req.messages))
          return { text: 'MgrA got reconcile flush.' }
        }
        return { text: 'ok' }
      }
      // Assign Dev 1 (runs & completes -> staged) and Dev 2 via inject (remains idle with open edge so removeSeat is allowed)
      await transport.send({
        from: mgrABinding, toSeatId: 'dev-2', mode: 'inject', turn: 10, senderSeq: 10,
        deliveryId: 'assign-dev2-for-remove', text: 'Idle open edge', intent: 'assign',
      })
      await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: 'Finish before remove', intent: 'assign' })
      await dev1.whenIdle()
      await settlement.flush()
      expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toHaveLength(1)

      const latest = await service.getFederatedTeam({ runId })
      await service.commitTeamReorg({
        runId,
        expectedTopologyRevision: latest.run.topologyRevision,
        operationId: 'remove-dev2-flush-staged',
        draft: {
          leaderSeatId: latest.run.leaderSeatId,
          seats: latest.seats.filter(s => s.seatId !== 'dev-2')
            .map(({ status: _, tenure: __, updatedAt: ___, ...rest }) => rest),
        },
      })
      await vi.waitFor(async () => expect(await settlement.stagedReportsOfParent(runId, mgrABinding)).toEqual([]), { timeout: 2_000 })
      await mgrA.whenIdle()
      expect(mgrTurnInputs.at(-1)).toContain('DEV1_FOR_REMOVE_FLUSH')
    } finally {
      dev1Hold.resolve()
      dev2Hold.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle(), mgrA.whenIdle()])
      await settlement.flush()
    }
  }, 15_000)

  it('Block 10.3: coalesces idle-supervisor non-urgent upward questions within fixed deadline, preempts at 0ms on human/urgent, and discards on interruptTeam', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement, transport } = runtime

    // Verify production default is 1500ms!
    expect(transport.questionCoalesceMs).toBe(1500)

    const mgrTurnsSeen: string[] = []
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        mgrTurnsSeen.push(JSON.stringify(req.messages))
        return { text: 'MgrA handled turn.' }
      }
      return { text: 'ok' }
    }

    // --- Case 1: Two non-urgent questions 100ms apart coalesce into ONE single wakeup after 1500ms fixed deadline ---
    const turnsBefore = turnStarts(mgrA).length
    const t0 = Date.now()
    const r1 = await callTool(dev1, 'send_message', { agent: 'Manager A', message: 'Q1_SNAKE_CASE', intent: 'question' })
    const t1Elapsed = Date.now() - t0
    expect(r1.isError).toBeFalsy()
    expect(r1.value).toMatchObject({ accepted: true, status: 'confirmed' })
    expect(t1Elapsed).toBeLessThan(500) // send_message returns immediately, NOT blocked for 1500ms!
    expect(mgrA.status).toBe('idle')
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(true)

    await sleep(100)
    const r2 = await callTool(dev2, 'send_message', { agent: 'Manager A', message: 'Q2_HTTP_422', intent: 'question' })
    expect(r2.isError).toBeFalsy()
    expect(r2.value).toMatchObject({ accepted: true, status: 'confirmed' })
    expect(turnStarts(mgrA)).toHaveLength(turnsBefore) // Still coalescing, not woken yet!

    await vi.waitFor(() => expect(turnStarts(mgrA)).toHaveLength(turnsBefore + 1), { timeout: 2_600 })
    await mgrA.whenIdle()
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(false)
    expect(turnStarts(mgrA)).toHaveLength(turnsBefore + 1) // Exactly ONE wakeup for both questions!
    expect(mgrTurnsSeen.at(-1)).toContain('Q1_SNAKE_CASE')
    expect(mgrTurnsSeen.at(-1)).toContain('Q2_HTTP_422')

    // --- Case 2: 0ms Human Preemption at 200ms (does NOT wait for 1500ms timer, and never leaks origin='mixed' to Chief!) ---
    const chiefTurnsBefore = turnStarts(chief).length
    const turnsBeforePreempt = turnStarts(mgrA).length
    const mgrInputsPerTurn: string[] = []
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        mgrInputsPerTurn.push(JSON.stringify(req.messages.at(-1)))
        return { text: 'MgrA reply.' }
      }
      return { text: 'ok' }
    }
    await callTool(dev1, 'send_message', { agent: 'Manager A', message: 'Q_PREEMPT_HUMAN', intent: 'question' })
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(true)

    await sleep(200)
    const humanSentAt = Date.now()
    await promptSeat(mgrA, 'HUMAN_IMMEDIATE_PREEMPT')
    await mgrA.whenIdle()
    await settlement.flush()
    const preemptElapsed = Date.now() - humanSentAt

    expect(preemptElapsed).toBeLessThan(800) // Preempted immediately at 0ms, well below the remaining 1300ms!
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(false)
    // Turn 1 handled pure human message; Turn 2 immediately handled coalesced question; Chief was NEVER woken!
    expect(turnStarts(mgrA)).toHaveLength(turnsBeforePreempt + 2)
    expect(mgrInputsPerTurn[0]).toContain('HUMAN_IMMEDIATE_PREEMPT')
    expect(mgrInputsPerTurn[0]).not.toContain('Q_PREEMPT_HUMAN')
    expect(mgrInputsPerTurn[1]).toContain('Q_PREEMPT_HUMAN')
    expect(turnStarts(chief)).toHaveLength(chiefTurnsBefore)

    // --- Case 3: Urgent arrival preempts coalesced question immediately (0ms) ---
    const turnsBeforeUrgent = turnStarts(mgrA).length
    const urgentCapture: string[] = []
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        urgentCapture.push(JSON.stringify(req.messages))
        return { text: 'MgrA handled urgent.' }
      }
      return { text: 'ok' }
    }
    await callTool(dev1, 'send_message', { agent: 'Manager A', message: 'Q_PREEMPT_URGENT', intent: 'question' })
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(true)

    const urgentStart = Date.now()
    await transport.send({
      from: rootBinding(team.seats.find(s => s.seatId === 'dev-2')!),
      toSeatId: 'mgr-a',
      deliveryId: 'urgent-preempt-1',
      text: 'URGENT_FAILURE_ALERT',
      intent: 'question',
      urgent: true,
      mode: 'wake',
      senderSeq: 1,
      turn: 1,
      locale: 'zh',
    })
    await vi.waitFor(() => expect(turnStarts(mgrA)).toHaveLength(turnsBeforeUrgent + 1), { timeout: 600 })
    await mgrA.whenIdle()
    expect(Date.now() - urgentStart).toBeLessThan(800)
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(false)
    expect(urgentCapture.at(-1)).toContain('Q_PREEMPT_URGENT')
    expect(urgentCapture.at(-1)).toContain('URGENT_FAILURE_ALERT')

    // --- Case 4: interruptTeam discards pending coalesced timer cleanly (0 ghost wakeups) ---
    transport.setQuestionCoalesceMs(200)
    const turnsBeforeInterrupt = turnStarts(mgrA).length
    await callTool(dev1, 'send_message', { agent: 'Manager A', message: 'Q_DISCARD_ON_STOP', intent: 'question' })
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(true)

    await service.interruptTeam({ runId })
    expect(transport.hasCoalescedQuestions(mgrA.id)).toBe(false)
    await sleep(320)
    expect(turnStarts(mgrA)).toHaveLength(turnsBeforeInterrupt) // ZERO ghost wakeups!
  })

  it('Block 10.4 (C1.3): keeps delegation open when member emits waiting text after upward question and lets IdleQuiescenceWatchdog fire cleanly', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const chief = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const runtime = fedRuntime()
    const { settlement, transport, quiescenceWatchdog } = runtime
    const chiefBinding = rootBinding(team.seats.find(s => s.seatId === 'chief')!)

    quiescenceWatchdog.setWindowMs(60)
    let mgrStep = 0
    model.script = async req => {
      if (req.sessionId === mgrA.id) {
        if (++mgrStep === 1) {
          return { calls: [{ name: 'send_message', args: { agent: 'Chief', message: '请确认发布版本号口径？', intent: 'question' } }] }
        }
        return { text: '（等待 Leader 回复，本轮暂停）' }
      }
      return { text: 'Chief noted without replying yet.' }
    }

    try {
      expect((await callTool(chief, 'send_message', { agent: 'Manager A', message: '推进发版准备', intent: 'assign' })).isError).toBeFalsy()
      await mgrA.whenIdle()
      await settlement.flush()
      await transport.flushCoalescedQuestions(chief.id)
      await chief.whenIdle()

      // 1. Delegation chief -> mgr-a MUST remain open (no premature closure from waiting text!)
      const open = await settlement.activeDelegationsOf(runId, chiefBinding)
      expect(open).toHaveLength(1)
      expect(open[0].toSeatId).toBe('mgr-a')

      // 2. Chief received ONLY the question — ZERO fake settlement containing "本轮暂停"!
      const chiefAgentMsgs = chief.session.ownEvents().filter(
        (e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'agent-message',
      )
      expect(chiefAgentMsgs).toHaveLength(1)
      expect(chiefAgentMsgs[0].data.source).toMatchObject({ deliveryKind: 'direct', intent: 'question' })
      expect(chiefAgentMsgs.some(e => textOf(e.data.content).includes('本轮暂停'))).toBe(false)

      // 3. Because the delegation stayed open & MgrA is idle waiting for Chief's answer, real host IdleQuiescenceWatchdog fires normally!
      await vi.waitFor(() => {
        const wakes = chief.session.ownEvents().filter(
          (e): e is SessionEvent<'user/message'> =>
            e.type === 'user/message' && e.data.source.kind === 'team-fan-in-ready' && e.data.source.reason === 'quiescence',
        )
        expect(wakes).toHaveLength(1)
      }, { timeout: 2_000 })
      await chief.whenIdle()
    } finally {
      quiescenceWatchdog.setWindowMs(2500)
      await Promise.allSettled([mgrA.whenIdle(), chief.whenIdle()])
      await settlement.flush()
    }
  })

  it('Block 10.5: reflects running native private subagents in busySeatIds & listTeams.busySessionIds, emits tasks refresh on 0<->1 transitions, and classifies repeat-tool-reminder as ambient', async () => {
    const { isAmbientContextSource } = await import('../src/shared/message-taxonomy.js')
    expect(isAmbientContextSource({ kind: 'repeat-tool-reminder' })).toBe(true)

    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const dev1 = await seatAgent(team, 'dev-1')
    const runtime = fedRuntime()

    expect(dev1.status).toBe('idle')
    expect((await service.getFederatedTeam({ runId })).busySeatIds).not.toContain('dev-1')
    expect((await service.listTeams({})).find(r => r.runId === runId)?.busySessionIds).not.toContain(dev1.id)

    const emittedTaskRuns: string[] = []
    const onChanged = (kind: string, id: string) => { if (kind === 'tasks') emittedTaskRuns.push(id) }
    runtime.changes.on('changed', onChanged)
    try {
      const sub1 = 'subagent-private-1' as SessionId
      const sub2 = 'subagent-private-2' as SessionId

      // 0 -> 1 transition: sub1 starts under idle dev1 -> busySeatIds, listTeams.busySessionIds & tasks refresh fire!
      ctx.emit('subagent/start', {
        runId: 'run-sub-1' as never,
        provider: 'local',
        parentSessionId: dev1.id,
        id: sub1,
        local: true,
      })
      expect(dev1.status).toBe('idle')
      expect(emittedTaskRuns).toEqual([runId])
      expect((await service.getFederatedTeam({ runId })).busySeatIds).toContain('dev-1')
      expect((await service.listTeams({})).find(r => r.runId === runId)?.busySessionIds).toContain(dev1.id)

      // 1 -> 2 transition (still active): does not spam duplicate tasks events, stays busy when only sub1 ends
      ctx.emit('subagent/start', {
        runId: 'run-sub-2' as never,
        provider: 'local',
        parentSessionId: dev1.id,
        id: sub2,
        local: true,
      })
      expect(emittedTaskRuns).toEqual([runId])

      ctx.emit('subagent/end', {
        runId: 'run-sub-1' as never,
        provider: 'local',
        parentSessionId: dev1.id,
        id: sub1,
        local: true,
        stopReason: 'completed',
      })
      expect(emittedTaskRuns).toEqual([runId])
      expect((await service.getFederatedTeam({ runId })).busySeatIds).toContain('dev-1')
      expect((await service.listTeams({})).find(r => r.runId === runId)?.busySessionIds).toContain(dev1.id)

      // 1 -> 0 transition: last private subagent ends -> immediately clears busySeatIds/busySessionIds & emits tasks refresh!
      ctx.emit('subagent/end', {
        runId: 'run-sub-2' as never,
        provider: 'local',
        parentSessionId: dev1.id,
        id: sub2,
        local: true,
        stopReason: 'completed',
      })
      expect(emittedTaskRuns).toEqual([runId, runId])
      expect((await service.getFederatedTeam({ runId })).busySeatIds).not.toContain('dev-1')
      expect((await service.listTeams({})).find(r => r.runId === runId)?.busySessionIds).not.toContain(dev1.id)
    } finally {
      runtime.changes.off('changed', onChanged)
    }
  })

  it('Block 10.6: interruptTeam + interruptEpoch prevents late onConfirmed after closeAllOpenDelegations from resurrecting zombie edges, falsely completing tasks, or waking parents', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')
    const runtime = fedRuntime()
    const { settlement, transport } = runtime
    const mgrASeat = team.seats.find(s => s.seatId === 'mgr-a')!
    const mgrARoot = rootBinding(mgrASeat)

    // Create a manual task for dev-2 so we can verify interruptTeam never falsely marks it completed,
    // and that a fresh post-interrupt dispatchTask (with same turn number) succeeds cleanly.
    const created = await runtime.coordinator.tasks.createAllocatedTask(runId, {
      title: 'Manual API task',
      ownerSeatId: 'dev-2',
      assignedBySeatId: 'mgr-a',
    })
    const { taskId } = created

    const holdDev1 = Promise.withResolvers<void>()
    const holdDev2 = Promise.withResolvers<void>()
    const dev2FlushEntered = Promise.withResolvers<void>()
    const releaseDev2Flush = Promise.withResolvers<void>()
    let holdDev2FlushOnce = true
    let phase: 'parallel' | 'resumed' = 'parallel'
    let mgrDispatched = false

    const sessions = ctx.sessions as unknown as { flush: (session: { id: string }) => Promise<boolean> }
    const origFlush = sessions.flush.bind(sessions)
    const flushSpy = vi.spyOn(sessions, 'flush').mockImplementation(async (session: { id: string }) => {
      if (holdDev2FlushOnce && session.id === dev2.id) {
        holdDev2FlushOnce = false
        dev2FlushEntered.resolve()
        await releaseDev2Flush.promise
      }
      return origFlush(session)
    })

    model.script = async req => {
      if (phase === 'parallel') {
        if (req.sessionId === mgrA.id && !mgrDispatched) {
          mgrDispatched = true
          return {
            calls: [
              { name: 'send_message', args: { agent: 'Dev 1', intent: 'assign', message: 'Work A' } },
              { name: 'send_message', args: { agent: 'Dev 2', intent: 'assign', message: 'Work B' } },
            ],
          }
        }
        if (req.sessionId === dev1.id) {
          return {
            text: 'Dev 1 done',
            beforeFinish: signal => new Promise<void>(resolve => {
              if (signal?.aborted) { resolve(); return }
              const done = () => resolve()
              holdDev1.promise.then(done)
              signal?.addEventListener('abort', done, { once: true })
            }),
          }
        }
        if (req.sessionId === dev2.id) {
          return {
            text: 'Dev 2 done',
            beforeFinish: signal => new Promise<void>(resolve => {
              if (signal?.aborted) { resolve(); return }
              const done = () => resolve()
              holdDev2.promise.then(done)
              signal?.addEventListener('abort', done, { once: true })
            }),
          }
        }
      }
      if (req.sessionId === dev2.id) return { text: 'Resumed task completed cleanly.' }
      return { text: 'ok' }
    }

    try {
      const mgrRun = promptSeat(mgrA, '并行分派给 Dev 1 和 Dev 2')

      // Wait until Dev 1 is running AND Dev 2's delivery has spliced (Dev 2 running) while paused in sessions.flush()
      // right before confirmPending -> onConfirmed!
      await vi.waitFor(() => {
        expect(dev1.status).toBe('running')
        expect(dev2.status).toBe('running')
      }, { timeout: 3_000 })
      await dev2FlushEntered.promise

      // Start interruptTeam while Dev 2's confirmPending has NOT fired yet!
      const stopPromise = service.interruptTeam({ runId })

      // Simulate the worst-case interleaving: force closeAllOpenDelegations to finish BEFORE Dev 2's confirmPending runs!
      await settlement.closeAllOpenDelegations(runId)

      // Now release Dev 2's flush so Dev 2's confirmPending -> onConfirmed fires AFTER bumpInterruptEpoch & closeAllOpenDelegations!
      releaseDev2Flush.resolve()

      const stopped = await stopPromise
      expect(stopped.interruptedSeatIds).toEqual(expect.arrayContaining(['dev-1', 'dev-2']))

      await Promise.all([mgrRun, mgrA.whenIdle(), dev1.whenIdle(), dev2.whenIdle()])
      await settlement.flush()
      await transport.waitForRunDeliveries(runId)

      const mgrTurnsAfterStop = mgrA.session.ownEvents().filter(e => e.type === 'turn/start').length
      await sleep(120)
      await settlement.flush()

      // 1. ZERO zombie delegation edges remain for mgrA or the whole run!
      expect(await settlement.activeDelegationsOf(runId, mgrARoot)).toEqual([])
      expect(await settlement.openDelegationsOfRun(runId)).toEqual([])
      expect((await service.getFederatedTeam({ runId })).activeDelegations).toEqual([])

      // 2. ZERO ghost wakeups on mgrA!
      expect(mgrA.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(mgrTurnsAfterStop)
      expect(mgrA.status).toBe('idle')

      // 3. Manual TaskBoard task was NOT falsely marked completed!
      const boardAfterStop = await runtime.coordinator.tasks.read(runId)
      expect(boardAfterStop.tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      // 4. Post-interrupt dispatchTask (even at the same turn number!) works normally and completes the task!
      phase = 'resumed'
      holdDev1.resolve()
      holdDev2.resolve()
      const dispatched = await service.dispatchTask({ runId, taskId, message: 'Resume manual API task' })
      expect(dispatched.ok).toBe(true)
      expect(dispatched.taskId).toBe(taskId)
      await vi.waitFor(async () => {
        const board = await runtime.coordinator.tasks.read(runId)
        expect(board.tasks.find(t => t.taskId === taskId)?.status).toBe('completed')
      }, { timeout: 3_000 })
      await Promise.all([mgrA.whenIdle(), dev2.whenIdle()])
      await settlement.flush()
      expect(await settlement.openDelegationsOfRun(runId)).toEqual([])
    } finally {
      flushSpy.mockRestore()
      releaseDev2Flush.resolve()
      holdDev1.resolve()
      holdDev2.resolve()
      await Promise.allSettled([mgrA.whenIdle(), dev1.whenIdle(), dev2.whenIdle()])
      await settlement.flush()
    }
  })

  it('Block 10.7: memoryWriteFields emits RE2-compatible JSON Schema patterns without \\u escapes while still rejecting \\r, \\n, U+2028, and U+2029', async () => {
    const { z } = await import('zod')
    const { memoryWriteFields } = await import('../src/shared/index.js')
    const schema = z.toJSONSchema(memoryWriteFields) as {
      properties?: Record<string, { pattern?: string }>
    }
    expect(JSON.stringify(schema)).not.toContain('\\u')
    expect(schema.properties?.when?.pattern).toBe('^[^\\r\\n]+$')
    expect(schema.properties?.title?.pattern).toBe('^[^\\r\\n]+$')

    expect(memoryWriteFields.safeParse({ when: 'Reviewing PRs', title: 'Keep diffs small' }).success).toBe(true)
    for (const bad of ['line1\rline2', 'line1\nline2', 'line1\u2028line2', 'line1\u2029line2']) {
      expect(memoryWriteFields.safeParse({ when: bad, title: 'Valid title' }).success).toBe(false)
      expect(memoryWriteFields.safeParse({ when: 'Valid trigger', title: bad }).success).toBe(false)
    }
  })

  it('Block 10.8: interruptTeam stops real dsh-subagent spawned & nested private subagents, suppresses real notifySettlement ghost wakeups, clears busySeatIds, and keeps roots able to spawn again', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')

    const holdChild = Promise.withResolvers<void>()
    const holdGrandchild = Promise.withResolvers<void>()
    const holdDev2 = Promise.withResolvers<void>()
    let dev1ModelCalls = 0
    let dev2ModelCalls = 0
    let child1Id: SessionId | undefined
    let grandchildId: SessionId | undefined
    let child2Id: SessionId | undefined

    model.script = async req => {
      if (req.sessionId === dev1.id) {
        dev1ModelCalls++
        return { text: 'dev1 response' }
      }
      if (req.sessionId === dev2.id) {
        dev2ModelCalls++
        return {
          text: 'dev2 done',
          beforeFinish: signal => new Promise<void>(resolve => {
            if (signal?.aborted) { resolve(); return }
            const done = () => resolve()
            holdDev2.promise.then(done)
            signal?.addEventListener('abort', done, { once: true })
          }),
        }
      }
      if (req.sessionId === child1Id) {
        return {
          text: 'child1 done',
          beforeFinish: signal => new Promise<void>(resolve => {
            if (signal?.aborted) { resolve(); return }
            const done = () => resolve()
            holdChild.promise.then(done)
            signal?.addEventListener('abort', done, { once: true })
          }),
        }
      }
      if (req.sessionId === grandchildId) {
        return {
          text: 'grandchild done',
          beforeFinish: signal => new Promise<void>(resolve => {
            if (signal?.aborted) { resolve(); return }
            const done = () => resolve()
            holdGrandchild.promise.then(done)
            signal?.addEventListener('abort', done, { once: true })
          }),
        }
      }
      if (req.sessionId === child2Id) {
        return { text: 'post-pause child succeeded' }
      }
      return { text: 'ok' }
    }

    try {
      // 1. Spawn a REAL private subagent under idle dev1, and a REAL nested grandchild under child1!
      const act1 = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: dev1,
        name: 'worker-sub',
        label: 'worker-sub',
        delivery: 'parent',
        prompt: [{ type: 'text', text: 'Run long background research' }],
        maxDepth: 2,
        signal: new AbortController().signal,
      })
      child1Id = act1.childId
      const child1Agent = ctx.agents.get(child1Id)!
      expect(child1Agent).toBeDefined()
      await vi.waitFor(() => { expect(child1Agent.status).toBe('running') }, { timeout: 3_000 })

      const actGrand = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: child1Agent,
        name: 'leaf-sub',
        label: 'leaf-sub',
        delivery: 'parent',
        prompt: [{ type: 'text', text: 'Run nested leaf subtask' }],
        maxDepth: 2,
        signal: new AbortController().signal,
      })
      grandchildId = actGrand.childId
      const grandAgent = ctx.agents.get(grandchildId)!
      expect(grandAgent).toBeDefined()
      await vi.waitFor(() => { expect(grandAgent.status).toBe('running') }, { timeout: 3_000 })

      // Also start dev2 running a normal turn in parallel
      dev2.followup(createUserMessage({ content: [{ type: 'text', text: 'normal dev2 work' }], source: { kind: 'user' } }))
      await vi.waitFor(() => { expect(dev2.status).toBe('running') }, { timeout: 3_000 })

      // Verify dev1 itself is IDLE while its private subagents are running, yet UI reports dev-1 busy!
      expect(dev1.status).toBe('idle')
      const detailBefore = await service.getFederatedTeam({ runId })
      expect(detailBefore.busySeatIds).toEqual(expect.arrayContaining(['dev-1', 'dev-2']))

      const dev1TurnsBefore = dev1.session.ownEvents().filter(e => e.type === 'turn/start').length

      // 2. Call whole-team pause!
      const stopped = await service.interruptTeam({ runId })
      expect(stopped.interruptedSeatIds).toEqual(expect.arrayContaining(['dev-1', 'dev-2']))

      // Both real subagent activations MUST settle as aborted (not still running)!
      const [res1, resGrand] = await Promise.all([act1.result, actGrand.result])
      expect(res1.stopReason).toBe('aborted')
      expect(resGrand.stopReason).toBe('aborted')

      await Promise.all([dev1.whenIdle(), dev2.whenIdle()])
      await sleep(120)

      // 3. ZERO ghost wakeups on dev1 from real dsh-subagent notifySettlement!
      expect(dev1.status).toBe('idle')
      expect(dev1ModelCalls).toBe(0)
      expect(dev1.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(dev1TurnsBefore)

      // 4. Busy state cleared cleanly!
      const detailAfter = await service.getFederatedTeam({ runId })
      expect(detailAfter.busySeatIds).toEqual([])

      // 5. CRITICAL: dev1 root is NOT bricked by closingRoots — it can spawn a new real subagent after pause!
      const act2 = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: dev1,
        name: 'resumed-sub',
        label: 'resumed-sub',
        delivery: 'parent',
        prompt: [{ type: 'text', text: 'Quick check after resume' }],
        maxDepth: 2,
        signal: new AbortController().signal,
      })
      child2Id = act2.childId
      const res2 = await act2.result
      expect(res2.stopReason).toBe('completed')
      await dev1.whenIdle()
      expect(dev1ModelCalls).toBeGreaterThanOrEqual(1)
    } finally {
      holdChild.resolve()
      holdGrandchild.resolve()
      holdDev2.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle()])
    }
  })

  it('Block 10.9: interruptTeam stops external private subagents and awaits/kills ctx.jobs owned by private subagents without waking idle parents', async () => {
    const team = await createFourLayerTeam('zh')
    const { runId } = team.run
    const dev1 = await seatAgent(team, 'dev-1')
    const dev2 = await seatAgent(team, 'dev-2')

    const extChildId = 'sub-external-1' as SessionId
    const holdChild1 = Promise.withResolvers<void>()
    let child1Id: SessionId | undefined
    let dev1ModelCalls = 0
    let dev2ModelCalls = 0

    model.script = async req => {
      if (req.sessionId === dev1.id) { dev1ModelCalls++; return { text: 'dev1' } }
      if (req.sessionId === dev2.id) { dev2ModelCalls++; return { text: 'dev2' } }
      if (req.sessionId === child1Id) {
        return {
          text: 'child1 done',
          beforeFinish: signal => new Promise<void>(resolve => {
            if (signal?.aborted) { resolve(); return }
            const done = () => resolve()
            holdChild1.promise.then(done)
            signal?.addEventListener('abort', done, { once: true })
          }),
        }
      }
      return { text: 'ok' }
    }

    const act1 = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent: dev1,
      name: 'job-owner-sub',
      label: 'job-owner-sub',
      delivery: 'parent',
      prompt: [{ type: 'text', text: 'Spawn bg job' }],
      maxDepth: 2,
      signal: new AbortController().signal,
    })
    child1Id = act1.childId
    const child1Agent = ctx.agents.get(child1Id)!
    await vi.waitFor(() => { expect(child1Agent.status).toBe('running') }, { timeout: 3_000 })

    // Mock ctx.jobs with a live job owned by child1Id (subagent session!)
    let jobStatus: 'running' | 'killed' = 'running'
    const jobWaitResolvers: Array<() => void> = []
    let jobWaitedBeforeKill = false
    const jobsMock = {
      list(caller?: SessionId) {
        if (caller === child1Id && jobStatus === 'running') {
          return [{ id: 'job-sub-1', owner: child1Id, status: 'running' as const }]
        }
        return []
      },
      wait(id: string) {
        if (id === 'job-sub-1' && jobStatus === 'running') {
          jobWaitedBeforeKill = true
          return new Promise<void>(resolve => { jobWaitResolvers.push(resolve) })
        }
        return Promise.resolve()
      },
      async kill(id: string) {
        if (id === 'job-sub-1') {
          jobStatus = 'killed'
          for (const r of jobWaitResolvers.splice(0)) r()
        }
      },
    }

    let externalInterrupted = false
    let externalActive = true
    const realSubagents = ctx.subagents
    const origListDescendants = realSubagents.listDescendants.bind(realSubagents)
    const origInterrupt = realSubagents.interrupt.bind(realSubagents)
    const listSpy = vi.spyOn(realSubagents, 'listDescendants').mockImplementation(async (rootId, signal) => {
      if (rootId === dev2.id && externalActive) {
        return [{ kind: 'child', id: extChildId, parentId: dev2.id, depth: 1, mode: 'external', activity: 'running' } as never]
      }
      return origListDescendants(rootId, signal)
    })
    const intSpy = vi.spyOn(realSubagents, 'interrupt').mockImplementation((targetId, auth) => {
      if (targetId === extChildId) {
        externalInterrupted = true
        externalActive = false
        queueMicrotask(() => {
          dev2.followup(createUserMessage({
            content: [{ type: 'text', text: 'External subagent stopped.' }],
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              summary: 'External subagent stopped.',
              stopReason: 'aborted',
              senderSessionId: extChildId,
            } as never,
          }))
          ctx.emit('subagent/end', { id: extChildId, parentSessionId: dev2.id, stopReason: 'aborted' } as never)
        })
        return
      }
      return origInterrupt(targetId, auth)
    })
    const origGet = ctx.get.bind(ctx)
    const getSpy = vi.spyOn(ctx, 'get').mockImplementation(((name: string) => {
      if (name === 'jobs') return jobsMock
      return origGet(name as never)
    }) as never)

    try {
      ctx.emit('subagent/start', { id: extChildId, parentSessionId: dev2.id } as never)
      const stopped = await service.interruptTeam({ runId })
      expect(stopped.interruptedSeatIds).toEqual(expect.arrayContaining(['dev-1', 'dev-2']))
      expect(jobWaitedBeforeKill).toBe(true)
      expect(jobStatus).toBe('killed')
      expect(externalInterrupted).toBe(true)

      const res1 = await act1.result
      expect(res1.stopReason).toBe('aborted')
      await Promise.all([dev1.whenIdle(), dev2.whenIdle()])
      await sleep(100)
      expect(dev1ModelCalls).toBe(0)
      expect(dev2ModelCalls).toBe(0)
      expect((await service.getFederatedTeam({ runId })).busySeatIds).toEqual([])
    } finally {
      listSpy.mockRestore()
      intSpy.mockRestore()
      getSpy.mockRestore()
      holdChild1.resolve()
      await Promise.allSettled([dev1.whenIdle(), dev2.whenIdle()])
    }
  })

  it('Block 11: captures interruptedSnapshot on interruptTeam & resumes cleanly, detects private subagent misrouting, defers busy schedules, and nudges stale group briefs', async () => {
    const team = await createFourLayerTeam()
    const runId = team.run.runId
    const lead = await seatAgent(team, 'chief')
    const mgrA = await seatAgent(team, 'mgr-a')
    const dev1 = await seatAgent(team, 'dev-1')
    const { settlement } = fedRuntime()

    // 1. Stale group brief tip: mgrA writes group brief first, then lead updates charter -> mgrA delegating gets gentle stale tip once
    await callTool(mgrA, 'update_scoped_brief', { text: '旧小组规矩 r1' })
    await sleep(15)
    await callTool(lead, 'update_team_charter', { text: '新版团队总纲 v2：聚焦新目标与新红线' })

    const holdDev1 = Promise.withResolvers<void>()
    let dev1Step = 0
    let leadResumeSawSnapshot = false
    model.script = async req => {
      if (req.sessionId === dev1.id) {
        dev1Step++
        if (dev1Step === 1) {
          return { text: 'Dev 1 done', beforeFinish: async () => { await holdDev1.promise } }
        }
        return { text: 'Dev 1 round 2 done' }
      }
      if (req.sessionId === lead.id) {
        const snapshotEvent = lead.session.ownEvents().find(
          e => e.type === 'user/message' && e.data.source.kind === 'team-interrupted-snapshot',
        )
        if (snapshotEvent) leadResumeSawSnapshot = true
        return { text: 'Leader received' }
      }
      return { text: 'ok' }
    }

    const assignRes = await callTool(mgrA, 'send_message', {
      agent: 'Dev 1',
      message: '执行全站核查',
      intent: 'assign',
    })
    expect((assignRes.value as { groupBriefTip?: string }).groupBriefTip).toContain('团队总纲已更新')
    await vi.waitFor(() => expect(dev1.status).toBe('running'), { timeout: 3000 })

    // 2. Private subagent misrouting detection on send_message
    const listSpy = vi.spyOn(ctx.subagents, 'listDescendants').mockResolvedValue([
      { kind: 'child', id: 'sub-gsc-1' as SessionId, mode: 'persistent', name: 'gsc-diag', activity: 'running', depth: 1, hasChildren: false } as never,
    ])
    try {
      const misroute = await callTool(mgrA, 'send_message', {
        agent: 'gsc-diag',
        message: '查一下 GSC',
        intent: 'assign',
      })
      expect(misroute.isError).toBe(true)
      const errText = misroute.content.map(b => ('text' in b ? b.text : '')).join('\n')
      expect(errText).toContain('ADDRESS_UNAVAILABLE')
      expect(errText).toContain('私有子智能体')
      expect(errText).toContain('gsc-diag')
    } finally {
      listSpy.mockRestore()
    }

    // 3. Routine schedule arriving while mgrA is idle with open barrier delegation is deferred until barrier settles!
    await settlement.waitForRun(runId)
    expect(mgrA.status).toBe('idle')
    const mgrScheduleCountBefore = mgrA.session.ownEvents().filter(
      e => e.type === 'user/message' && String(e.data.source.kind) === 'schedule',
    ).length
    mgrA.followup(createUserMessage({
      source: { kind: 'schedule' } as never,
      content: [{ type: 'text', text: '[SCHEDULE REMINDER]\ntitle: Patrol\nschedule_id_json: "sched-patrol"' }],
    }))
    await sleep(80)
    // Must NOT have committed the schedule reminder while Dev 1's barrier delegation is still open!
    expect(mgrA.session.ownEvents().filter(
      e => e.type === 'user/message' && String(e.data.source.kind) === 'schedule',
    ).length).toBe(mgrScheduleCountBefore)

    // 4. interruptTeam captures interruptedSnapshot (mgr-a -> dev-1) and clears deferred schedules
    const stopped = await service.interruptTeam({ runId })
    expect(stopped.interruptedSeatIds).toContain('dev-1')
    holdDev1.resolve()
    await Promise.all([dev1.whenIdle(), mgrA.whenIdle()])

    const detailAfterPause = await service.getFederatedTeam({ runId })
    expect(detailAfterPause.interruptedSnapshot?.reason).toBe('user_pause')
    expect(detailAfterPause.interruptedSnapshot?.entries.some(
      e => e.fromSeatId === 'mgr-a' && e.toSeatId === 'dev-1' && e.summary.includes('执行全站核查'),
    )).toBe(true)

    // 5. resumeInterruptedTeam wakes leader, delivers team-interrupted-snapshot once, and clears snapshot on commit
    const resumed = await service.resumeInterruptedTeam({ runId })
    expect(resumed).toEqual({ ok: true, resumed: true })
    await lead.whenIdle()
    await settlement.flush()
    expect(leadResumeSawSnapshot).toBe(true)
    await vi.waitFor(async () => {
      const afterResume = await service.getFederatedTeam({ runId })
      expect(afterResume.interruptedSnapshot).toBeNull()
    }, { timeout: 3000 })

    // 6. Verify deferred schedule flushes automatically when barrier delegation completes normally (without interrupt)
    const holdDev1Round2 = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === dev1.id) {
        return { text: 'Round 2 completed', beforeFinish: async () => { await holdDev1Round2.promise } }
      }
      return { text: 'Handled' }
    }
    await callTool(mgrA, 'send_message', { agent: 'Dev 1', message: '第二轮任务', intent: 'assign' })
    await vi.waitFor(() => expect(dev1.status).toBe('running'), { timeout: 3000 })
    await settlement.waitForRun(runId)
    mgrA.followup(createUserMessage({
      source: { kind: 'schedule' } as never,
      content: [{ type: 'text', text: '[SCHEDULE REMINDER]\ntitle: Patrol2\nschedule_id_json: "sched-patrol-2"' }],
    }))
    await sleep(80)
    expect(mgrA.session.ownEvents().filter(
      e => e.type === 'user/message' && String(e.data.source.kind) === 'schedule',
    ).length).toBe(mgrScheduleCountBefore)

    // Now finish Dev 1 -> barrier closes -> mgrA receives report AND deferred schedule executes cleanly!
    holdDev1Round2.resolve()
    await dev1.whenIdle()
    await settlement.flush()
    await vi.waitFor(() => {
      const schedEvents = mgrA.session.ownEvents().filter(
        e => e.type === 'user/message' && String(e.data.source.kind) === 'schedule',
      )
      expect(schedEvents.length).toBe(mgrScheduleCountBefore + 1)
    }, { timeout: 4000 })
    await mgrA.whenIdle()
  })
})
