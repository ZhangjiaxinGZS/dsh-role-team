import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FederationError, type FederatedRun, type FederatedSeat } from '../src/shared/federation.js'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import {
  DEFAULT_STRAGGLER_GUARD,
  FederationSettlement,
  computeStragglerDelayMs,
  computeStragglerWindowMs,
  type StragglerGuardConfig,
} from '../src/host/federation/settlement.js'
import { buildStaticSeatPrefix, planTopologySuffix } from '../src/host/federation/prompt-sync.js'
import { FederationStore, federationDomain } from '../src/host/federation/store.js'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { installFederatedTools } from '../src/host/federation/tools.js'
import { applyTopology } from '../src/host/federation/topology.js'
import {
  FederationTransport, ReportNotReady, federationDigest, isBufferedReport, rootBinding,
  type DeliveryMode, type MessageIntent,
} from '../src/host/federation/transport.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('Decoupled Fan-In & Adaptive Straggler Guard (settlement + transport)', () => {
  const run: FederatedRun = {
    runId: 'decoupled-fan-in', leaderSeatId: 'parent', engine: 'federated-roots-v1',
    maxDepth: null, topologyRevision: 1, updatedAt: '',
  }
  const makeSeat = (seatId: string, parentSeatId: string | null): FederatedSeat => ({
    runId: run.runId, seatId, parentSeatId, currentSessionId: seatId, currentGeneration: 1,
    displayName: seatId, roleId: null, status: 'active', tenure: 1, updatedAt: '',
  })

  let directory: string
  let seats: FederatedSeat[]
  let transport: FederationTransport
  let settlement: FederationSettlement
  let deliveries: { sessionId: string; mode: DeliveryMode; message: UserMessage }[]
  let buffered: Set<string>
  let runningSessions: Set<string>
  let beforeResolve: ((sessionId: string) => Promise<void>) | undefined
  let locale: 'zh' | 'en'

  function setup(stragglerGuard: StragglerGuardConfig | false = false) {
    transport = new FederationTransport({ read: () => ({ run, seats }) }, directory, {
      async resolveAgent(sessionId) {
        await beforeResolve?.(sessionId)
        return {
          accepted: async () => new Set(deliveries.filter(row => row.sessionId === sessionId)
            .flatMap(({ message: { source } }) => 'federationKey' in source ? [String(source.federationKey)] : [])),
          enqueue: (mode, message) => {
            deliveries.push({ sessionId, mode, message })
            if (mode === 'inject' && isBufferedReport(message)) buffered.add(sessionId)
            if (mode !== 'inject') buffered.delete(sessionId)
          },
          hasBufferedSettlements: () => buffered.has(sessionId),
          isRunning: () => runningSessions.has(sessionId),
          async flush() { return true },
        }
      },
    })
    settlement = new FederationSettlement(transport, {
      stragglerGuard,
      localeOf: () => locale,
    })
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'federation-decoupled-'))
    seats = [
      makeSeat('parent', null),
      ...['a', 'b', 'c', 'd', 'peer'].map(id => makeSeat(id, 'parent')),
    ]
    deliveries = []
    buffered = new Set()
    runningSessions = new Set()
    beforeResolve = undefined
    locale = 'en'
    setup(false)
  })

  afterEach(async () => {
    await settlement.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  const binding = (id: string) => rootBinding(seats.find(seat => seat.seatId === id)!)
  const send = (
    from: string, to: string, deliveryId: string, text = deliveryId,
    intent?: MessageIntent, independent?: boolean,
  ) => transport.send({
    from: binding(from), toSeatId: to, deliveryId, text, intent,
    ...(independent !== undefined && { independent }),
    mode: 'steer', senderSeq: 4, turn: 1, locale,
  })
  const settle = (id: string, kind = 'completed', body = 'final result', turn = 1, extra: SessionEvent[] = []) => {
    const from = binding(id)
    const source = deliveries.findLast(row => row.sessionId === from.sessionId)?.message.source ?? { kind: 'agent-message' }
    const base = (turn - 1) * 10
    const events = [
      { type: 'turn/start', seq: base + 1, data: { turn } },
      { type: 'user/message', seq: base + 2, data: { source } },
      ...extra,
      { type: 'assistant/message', seq: base + 8, data: { turn, message: { content: [{ type: 'text', text: body }] } } },
    ] as SessionEvent[]
    return settlement.settle(from, { id: SessionId(from.sessionId), header: {} as never, isOwnSeq: () => true },
      events, { type: 'turn/end', seq: base + 9, data: { turn, reason: { kind } } } as SessionEvent<'turn/end'>)
  }
  const parentDeliveries = () => deliveries.filter(row => row.sessionId === 'parent')
  const isStragglerMsg = (message: UserMessage) => 'straggler' in message.source && message.source.straggler === true
  const ledger = (kind: string) => readFile(join(directory, kind + '-' + federationDigest(run.runId) + '.json'), 'utf8').then(JSON.parse)

  it('buffers A, wakes immediately on B without blocking on independent C, and wakes independently when C later finishes', async () => {
    await send('parent', 'a', 'assign-a', 'fast-a', 'assign')
    await send('parent', 'b', 'assign-b', 'fast-b', 'assign')
    await send('parent', 'c', 'assign-c', 'slow-c', 'assign', true)

    // Verify independent is omitted on falsy/barrier edges and persisted on true
    const deliveryRows = await ledger('deliveries')
    expect(deliveryRows.find((r: { deliveryId: string }) => r.deliveryId === 'assign-a')).not.toHaveProperty('independent')
    expect(deliveryRows.find((r: { deliveryId: string }) => r.deliveryId === 'assign-c')).toMatchObject({ independent: true })

    expect(await settle('a', 'completed', 'A done')).toMatchObject({ status: 'confirmed' })
    expect(parentDeliveries().map(d => d.mode)).toEqual([])
    expect((await ledger('delegations')).stagedReports).toHaveLength(1)

    // B closes the last barrier edge -> immediate packed wave wake even though independent C is still open!
    expect(await settle('b', 'completed', 'B done')).toMatchObject({ status: 'confirmed' })
    expect(parentDeliveries().map(d => d.mode)).toEqual(['followup'])
    const waveText = JSON.stringify(parentDeliveries()[0].message.content)
    expect(waveText).toContain('A done')
    expect(waveText).toContain('B done')
    expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toMatchObject([
      { id: 'assign-c', toSeatId: 'c', independent: true },
    ])

    // Even if parent now opens a brand new barrier edge D, independent C still wakes immediately when done!
    await send('parent', 'd', 'assign-d', 'new-barrier', 'assign')
    expect(await settle('c', 'completed', 'C done')).toMatchObject({ deliveryMode: 'wake' })
    expect(parentDeliveries().map(d => d.mode)).toEqual(['followup', 'followup'])
  })

  it('enforces transport idempotency on independent flag and preserves barrier math for direct reports', async () => {
    await send('parent', 'a', 'assign-a', 'task-a', 'assign', false)
    await send('parent', 'b', 'assign-b', 'task-b', 'assign')
    await send('parent', 'c', 'assign-c', 'task-c', 'assign', true)

    // Falsy independent is not persisted; retrying with independent: true conflicts
    await expect(send('parent', 'a', 'assign-a', 'task-a', 'assign', true)).rejects.toThrow(FederationError)
    // Retrying with matching independent: true is idempotent
    await expect(send('parent', 'c', 'assign-c', 'task-c', 'assign', true)).resolves.toMatchObject({ status: 'confirmed', independent: true })
    // Non-assign/handoff ignores independent
    await send('parent', 'a', 'q-1', 'quick question', 'question', true)
    const rows = await ledger('deliveries')
    expect(rows.find((r: { deliveryId: string }) => r.deliveryId === 'q-1')).not.toHaveProperty('independent')

    // Direct report from barrier A stages in host box while barrier B is open (no inbox inject!)
    await send('a', 'parent', 'rep-a', 'A direct', 'report')
    expect(parentDeliveries().map(d => d.mode)).toEqual([])
    expect((await ledger('delegations')).stagedReports).toHaveLength(1)

    // Direct report from independent C wakes immediately even while barrier B is still open!
    await send('c', 'parent', 'rep-c', 'C direct', 'report')
    expect(parentDeliveries().map(d => d.mode)).toEqual(['steer'])

    // Direct report from barrier B flushes staged [A, B] together as one followup when B is the last barrier edge
    await send('b', 'parent', 'rep-b', 'B direct', 'report')
    expect(parentDeliveries().map(d => d.mode)).toEqual(['steer', 'followup'])
    const flushedText = JSON.stringify(parentDeliveries().at(-1)!.message.content)
    expect(flushedText).toContain('A direct')
    expect(flushedText).toContain('B direct')
    expect((await ledger('delegations')).stagedReports).toBeUndefined()
  })

  it('streams concurrent deliveries when all delegations are independent', async () => {
    await send('parent', 'a', 'ind-a', 'task-a', 'assign', true)
    await send('parent', 'b', 'ind-b', 'task-b', 'assign', true)
    await send('parent', 'c', 'ind-c', 'task-c', 'assign', true)

    expect(await settle('a', 'completed', 'A')).toMatchObject({ deliveryMode: 'wake' })
    expect(await settle('b', 'completed', 'B')).toMatchObject({ deliveryMode: 'wake' })
    expect(await settle('c', 'completed', 'C')).toMatchObject({ deliveryMode: 'wake' })
    expect(parentDeliveries().map(d => d.mode)).toEqual(['followup', 'followup', 'followup'])
  })

  it('wakes an idle parent via straggler bubble guard with localized notice and enforces single-shot backoff', async () => {
    locale = 'zh'
    setup({ minWaitMs: 30, budgetMs: 60, coalesceMs: 10 })
    await send('parent', 'a', 'assign-a', 'fast', 'assign')
    await send('parent', 'b', 'assign-b', 'slow', 'assign')
    await send('parent', 'c', 'assign-c', 'later', 'assign')

    expect(await settle('a', 'completed', 'A done')).toMatchObject({ status: 'confirmed' })
    expect(parentDeliveries()).toHaveLength(0)

    await vi.waitFor(() => expect(parentDeliveries()).toHaveLength(1), { timeout: 500 })
    const wake = parentDeliveries()[0]
    expect(wake.mode).toBe('followup')
    expect(wake.message.source).toMatchObject({ straggler: true, reason: 'straggler' })
    expect(wake.message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('部分直属下属已完工并空闲') })
    expect(wake.message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('A done') })

    // Single-shot backoff: waiting well beyond budget does NOT re-harass parent until a NEW child finishes
    await sleep(120)
    expect(parentDeliveries()).toHaveLength(1)

    // When a NEW child (c) finishes while b is still open, straggler guard arms again once
    expect(await settle('c', 'completed', 'C done')).toMatchObject({ status: 'confirmed' })
    await vi.waitFor(() => expect(parentDeliveries()).toHaveLength(2), { timeout: 500 })
    expect(parentDeliveries()[1].message.source).toMatchObject({ straggler: true, reason: 'straggler' })
    expect(parentDeliveries()[1].message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('C done') })
  })

  it('coalesces nearby completions into one straggler wake and prevents double-wake when last barrier races the timer', async () => {
    setup({ minWaitMs: 30, budgetMs: 80, coalesceMs: 20 })
    await send('parent', 'a', 'assign-a', 'fast-a', 'assign')
    await send('parent', 'b', 'assign-b', 'fast-b', 'assign')
    await send('parent', 'c', 'assign-c', 'slow-c', 'assign')

    // A finishes at t=0, B finishes 10ms later -> coalesced into a SINGLE straggler wake!
    await settle('a', 'completed', 'A done')
    await sleep(10)
    await settle('b', 'completed', 'B done')

    await vi.waitFor(() => expect(parentDeliveries().filter(d => isStragglerMsg(d.message))).toHaveLength(1), { timeout: 500 })
    const combined = JSON.stringify(parentDeliveries().find(d => isStragglerMsg(d.message))!.message.content)
    expect(combined).toContain('A done')
    expect(combined).toContain('B done')
    await sleep(100)
    expect(parentDeliveries().filter(d => isStragglerMsg(d.message))).toHaveLength(1)

    // Now test same-millisecond race: last barrier edge C finishes while straggler timer is firing!
    // Re-arm with a fresh pair (a, b) where b settles right inside the timer window via beforeResolve
    await settle('c', 'completed', 'C done')
    deliveries = []
    buffered.clear()
    await send('parent', 'a', 'race-a', 'fast', 'assign')
    await send('parent', 'b', 'race-b', 'last', 'assign')

    let releaseStragglerResolve: (() => void) | undefined
    let stragglerEnteredResolve: (() => void) | undefined
    const entered = new Promise<void>(resolve => { stragglerEnteredResolve = resolve })
    await settle('a', 'completed', 'race A', 2)

    // Pause the straggler's resolveAgent call right as the timer fires, settle B, then release!
    let pausedOnce = false
    beforeResolve = async sessionId => {
      if (sessionId === 'parent' && !pausedOnce) {
        pausedOnce = true
        stragglerEnteredResolve?.()
        await new Promise<void>(resolve => { releaseStragglerResolve = resolve })
      }
    }
    await entered
    // B settles and closes the last barrier edge while straggler is mid-flight!
    const bDone = settle('b', 'completed', 'race B', 2)
    releaseStragglerResolve?.()
    await bDone
    await sleep(80)

    const stragglerWakes = parentDeliveries().filter(d => isStragglerMsg(d.message))
    expect(stragglerWakes).toHaveLength(0)
    expect(parentDeliveries().map(d => d.mode)).toEqual(['followup'])
    const raceWave = JSON.stringify(parentDeliveries()[0].message.content)
    expect(raceWave).toContain('race A')
    expect(raceWave).toContain('race B')
  })

  it('cancels pending straggler timers cleanly on flush/dispose without firing', async () => {
    setup({ minWaitMs: 40, budgetMs: 60, coalesceMs: 10 })
    await send('parent', 'a', 'assign-a', 'fast', 'assign')
    await send('parent', 'b', 'assign-b', 'slow', 'assign')
    await settle('a', 'completed', 'A done')
    await settlement.flush()
    await sleep(120)
    expect(parentDeliveries().filter(d => isStragglerMsg(d.message))).toHaveLength(0)
  })

  it('preserves independent across restart/recoverPending, sibling handoff inheritance, and abnormal child failures', async () => {
    // 1. Restart preserves independent flag
    await send('parent', 'a', 'assign-a', 'barrier-a', 'assign')
    await send('parent', 'c', 'assign-c', 'ind-c', 'assign', true)
    setup(false) // simulate restart
    expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toMatchObject([
      { id: 'assign-a', toSeatId: 'a' },
      { id: 'assign-c', toSeatId: 'c', independent: true },
    ])
    expect((await settlement.activeDelegationsOf(run.runId, binding('parent')))[0]).not.toHaveProperty('independent')

    // Barrier A finishes after restart -> immediately wakes parent without being blocked by independent C
    expect(await settle('a', 'completed', 'A done')).toMatchObject({ deliveryMode: 'wake' })

    // 2. Sibling handoff inherits independent: true when all closed parent edges are independent
    await send('c', 'peer', 'handoff-c', 'please finish long job', 'handoff')
    expect(await settle('c', 'completed', 'please finish long job')).toMatchObject({
      action: 'silent',
      transfer: { id: 'handoff-c', to: { seatId: 'peer' }, independent: true },
    })
    // Open a new barrier edge B; peer (inherited independent) still wakes immediately on completion!
    await send('parent', 'b', 'assign-b', 'barrier-b', 'assign')
    expect(await settle('peer', 'completed', 'peer finished long job')).toMatchObject({ deliveryMode: 'wake' })

    // 3. Independent child abnormal failure/cancel releases edge immediately and wakes urgently even with barrier B open
    await send('parent', 'd', 'ind-d', 'ind-fail', 'assign', true)
    expect(await settle('d', 'cancelled', 'interrupted')).toMatchObject({
      deliveryMode: 'wake', urgent: true, closedDelegations: ['ind-d'],
    })
    expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).map(e => e.id)).toEqual(['assign-b'])
  })

  it('keeps middle-manager safety invariant intact while independent or straggler children remain open', async () => {
    // 3-layer tree: parent (L0) -> a (L1 manager) -> {child-fast, child-ind}
    seats = [
      makeSeat('parent', null),
      makeSeat('a', 'parent'),
      makeSeat('child-fast', 'a'),
      makeSeat('child-ind', 'a'),
    ]
    setup({ minWaitMs: 20, budgetMs: 40, coalesceMs: 10 })

    // L0 assigns manager 'a'
    await send('parent', 'a', 'top-edge', 'build module', 'assign')
    // Manager 'a' assigns barrier child-fast and independent child-ind
    await send('a', 'child-fast', 'sub-fast', 'fast part', 'assign')
    await send('a', 'child-ind', 'sub-ind', 'long part', 'assign', true)

    // child-fast finishes -> barrier for 'a' drops to 0, waking 'a' while child-ind is STILL open!
    expect(await settle('child-fast', 'completed', 'fast done')).toMatchObject({ deliveryMode: 'wake' })

    // Manager 'a' still has open child-ind -> MUST NOT report completion to L0!
    // (a) Automatic turn/end settles silent
    expect(await settle('a', 'completed', 'early summary while child-ind still running')).toMatchObject({ action: 'silent' })
    expect(parentDeliveries()).toHaveLength(0)

    // (b) Explicit direct report to L0 is rejected by ReportGuard
    await expect(send('a', 'parent', 'premature-rep', 'all done!', 'report')).rejects.toThrow(ReportNotReady)

    // (c) deliveryBoundaryStateOf reports hasOpenChildren = true
    expect((await settlement.deliveryBoundaryStateOf(binding('a'), binding('parent'))).hasOpenChildren).toBe(true)

    // Once child-ind finishes, manager 'a' can finally settle upward to L0!
    expect(await settle('child-ind', 'completed', 'long done')).toMatchObject({ deliveryMode: 'wake' })
    expect((await settlement.deliveryBoundaryStateOf(binding('a'), binding('parent'))).hasOpenChildren).toBe(false)
    expect(await settle('a', 'completed', 'verified full completion', 2)).toMatchObject({
      action: 'wake', deliveryMode: 'wake', closedDelegations: ['top-edge'],
    })

    // Same safety invariant holds after a straggler early wake while a slow barrier child is still open
    await send('parent', 'a', 'top-edge-2', 'wave 2', 'assign')
    await send('a', 'child-fast', 'w2-fast', 'fast', 'assign')
    await send('a', 'child-ind', 'w2-slow', 'slow barrier', 'assign')
    expect(await settle('child-fast', 'completed', 'w2 fast done', 2)).toMatchObject({ status: 'confirmed' })
    await vi.waitFor(() => expect(deliveries.some(d => d.sessionId === 'a' && isStragglerMsg(d.message))).toBe(true), { timeout: 500 })
    expect((await settlement.deliveryBoundaryStateOf(binding('a'), binding('parent'))).hasOpenChildren).toBe(true)
    expect(await settle('a', 'completed', 'reviewed fast part while slow barrier still runs', 3)).toMatchObject({ action: 'silent' })
    await expect(send('a', 'parent', 'premature-w2', 'done!', 'report')).rejects.toThrow(ReportNotReady)
  })
})

describe('wait_agent modes (barrier / any / all), directReportsLoad & straggler_checkpoint', () => {
  class LocalQuery extends Query {
    async searchSessions(): Promise<never> { throw new Error('unused') }
    async searchEvents(): Promise<never> { throw new Error('unused') }
  }
  class LocalModel extends LlmAdapter {
    hold?: (input: GenerateOptions) => Promise<void>
    async listModels(provider: string) { return [{ id: 'model', provider, name: 'Model' }] }
    async *stream(input: GenerateOptions): AsyncIterable<StreamChunk> {
      await this.hold?.(input)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  let root: string
  let ctx: Context
  let topology: FederationStore
  let briefs: ScopedBriefStore
  let tasks: TeamTaskStore
  let transport: FederationTransport
  let settlement: FederationSettlement
  const runId = 'wait-modes'
  const sid = (seat: string) => SessionId('session-' + seat)

  async function buildEnv(stragglerGuard: StragglerGuardConfig | false = false) {
    root = await mkdtemp(join(tmpdir(), 'federation-wait-modes-'))
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(Json, { root })
    await ctx.plugin(Domains, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' }, workingDirectory: true })
    await ctx.plugin(LocalQuery)
    const harness = await mountAgentLoopTestHarness(ctx)
    const model = new LocalModel()
    ctx.llm.registerAdapter(['local'], model)
    // Mount a lightweight native subagents service + subagent tool so wait_agent stays exposed in this wait_agent-modes suite
    class MockSubagents extends Service {
      constructor(c: Context) { super(c, 'subagents') }
      async listDescendants() { return [] }
      rootOf() { return undefined }
    }
    await ctx.plugin(MockSubagents)
    ctx.tools.register({
      name: 'subagent', description: 'Native private subagent',
      parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    })

    topology = new FederationStore(await ctx.storageDomain.open(federationDomain))
    briefs = new ScopedBriefStore(root)
    tasks = new TeamTaskStore(root)
    await applyTopology(topology, {
      runId,
      operationId: crypto.randomUUID(),
      expectedTopologyRevision: 0,
      change: {
        kind: 'draft',
        draft: {
          leaderSeatId: 'L',
          seats: [['L', null], ['A', 'L'], ['B', 'L'], ['C', 'L']].map(([seatId, parentSeatId]) => ({
            runId, seatId: seatId!, displayName: seatId!, parentSeatId, roleId: null,
            currentGeneration: 1, currentSessionId: sid(seatId!),
          })),
        },
      },
    }, { runningSeatIds: [], pendingApprovalSeatIds: [] })

    const agents = new Map<string, Awaited<ReturnType<typeof harness.create>>>()
    for (const id of ['L', 'A', 'B', 'C']) {
      agents.set(sid(id), await harness.create(sid(id), { provider: 'local', model: 'model' }, { cwd: root }))
    }
    const running = new Set<string>([sid('L')])

    transport = new FederationTransport(topology, root, {
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId)!
        return {
          accepted: async () => new Set(),
          isRunning: () => running.has(sessionId),
          hasBufferedSettlements: () => agent.inbox.nextStep.some(isBufferedReport),
          enqueue: (mode, message) => { agent[mode](message) },
          flush: async () => true,
        }
      },
    })
    settlement = new FederationSettlement(transport, { stragglerGuard, localeOf: () => 'en' })

    const leader = agents.get(sid('L'))!
    await installFederatedTools(leader, runId, 'L', {
      topology, briefs, tasks,
      schedules: { list: async () => [], create: async () => ({}), change: async () => true },
      send: (m, signal) => transport.send(m, signal),
      delegations: {
        activeOf: parent => settlement.activeDelegationsOf(runId, parent),
        stagedOf: parent => settlement.stagedReportsOfParent(runId, parent),
        flushStaged: (parent, reason) => settlement.flushStagedForParent(runId, parent, reason),
        onChanged: listener => settlement.onDelegationsChanged(listener),
        onStragglerCheckpoint: listener => settlement.onStragglerCheckpoint(listener),
      },
      waitForDeliveries: async sessionId => {
        await settlement.waitForRun(runId)
        await transport.waitForDeliveries(sessionId)
      },
      locale: 'en',
    })

    const seatBinding = (id: string) => rootBinding(topology.read(runId).seats.find(s => s.seatId === id)!)
    const callTool = async (name: string, args: Record<string, unknown>, callId = crypto.randomUUID()) => {
      const def = ctx.tools.get(name, leader)!
      return def.execute(args, {
        agent: leader,
        callId: callId as ToolCallId,
        rootCallId: 'root-call' as ToolCallId,
        signal: new AbortController().signal,
      } as Parameters<typeof def.execute>[1]) as Promise<Record<string, unknown>>
    }
    const settleChild = (id: string, body: string, turn = 1) => {
      const from = seatBinding(id)
      const base = (turn - 1) * 10
      const events = [
        { type: 'turn/start', seq: base + 1, data: { turn } },
        { type: 'user/message', seq: base + 2, data: { source: { kind: 'agent-message', senderSeatId: 'L', senderSessionId: sid('L') } } },
        { type: 'assistant/message', seq: base + 8, data: { turn, message: { content: [{ type: 'text', text: body }] } } },
      ] as SessionEvent[]
      return settlement.settle(from, { id: SessionId(from.sessionId), header: {} as never, isOwnSeq: () => true },
        events, { type: 'turn/end', seq: base + 9, data: { turn, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
    }
    return { leader, callTool, settleChild, agents, model }
  }

  afterEach(async () => {
    await settlement?.dispose()
    await ctx?.fiber.dispose()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('supports barrier, remaining-independent-only, any, and all modes plus independentDelegations load reporting', async () => {
    const { callTool, settleChild } = await buildEnv(false)

    // Assign A (barrier) and C (independent: true)
    const sendA = await callTool('send_message', { agent: 'A', message: 'fast barrier' })
    const sendC = await callTool('send_message', { agent: 'C', message: 'long independent', independent: true })
    expect(sendA.directReportsLoad).toEqual(expect.arrayContaining([
      expect.objectContaining({ seat: 'A', openDelegations: 1 }),
    ]))
    expect((sendA.directReportsLoad as Record<string, unknown>[]).find(r => r.seat === 'A')).not.toHaveProperty('independentDelegations')
    expect((sendC.directReportsLoad as Record<string, unknown>[]).find(r => r.seat === 'C')).toMatchObject({
      seat: 'C', openDelegations: 1, independentDelegations: 1,
    })

    // 1. Default wait_agent({}) == mode: 'barrier': returns barrier_settled as soon as A finishes while C runs
    const waitBarrier = callTool('wait_agent', {})
    await sleep(15)
    await settleChild('A', 'A barrier finished')
    const rBarrier = await waitBarrier
    expect(rBarrier).toMatchObject({
      timedOut: false,
      allSettled: false,
      reason: 'barrier_settled',
      activeDelegations: ['C'],
    })
    expect((rBarrier.directReportsLoad as Record<string, unknown>[]).find(r => r.seat === 'C')).toMatchObject({
      openDelegations: 1, independentDelegations: 1,
    })

    // 2. Now ONLY independent C remains (0 barrier edges): default wait_agent({}) MUST wait for C, never return empty!
    let resolvedEarly = false
    const waitRemainingInd = callTool('wait_agent', {}).then(res => { resolvedEarly = true; return res })
    await sleep(40)
    expect(resolvedEarly).toBe(false)
    await settleChild('C', 'C independent finished')
    expect(await waitRemainingInd).toMatchObject({
      timedOut: false,
      allSettled: true,
      reason: 'all_settled',
      activeDelegations: [],
    })

    // 3. mode: 'any': with A + B both barrier, returns partial_settled as soon as A buffers
    await callTool('send_message', { agent: 'A', message: 'batch-a' })
    await callTool('send_message', { agent: 'B', message: 'batch-b' })
    const waitAny = callTool('wait_agent', { mode: 'any' })
    await sleep(15)
    await settleChild('A', 'A partial done', 2)
    expect(await waitAny).toMatchObject({
      timedOut: false,
      allSettled: false,
      reason: 'partial_settled',
      activeDelegations: ['B'],
    })
    await settleChild('B', 'B done', 2)

    // 4. mode: 'all': with A (barrier) + C (independent), waits for BOTH A and C
    await callTool('send_message', { agent: 'A', message: 'all-a' })
    await callTool('send_message', { agent: 'C', message: 'all-c', independent: true })
    let allResolved = false
    const waitAll = callTool('wait_agent', { mode: 'all' }).then(res => { allResolved = true; return res })
    await sleep(15)
    await settleChild('A', 'A done in all mode', 3)
    await sleep(40)
    expect(allResolved).toBe(false)
    await settleChild('C', 'C done in all mode', 3)
    expect(await waitAll).toMatchObject({
      timedOut: false,
      allSettled: true,
      reason: 'all_settled',
      activeDelegations: [],
    })
  })

  it('triggers straggler_checkpoint for wait_agent(barrier) while wait_agent(all) ignores it', async () => {
    const { callTool, settleChild, leader } = await buildEnv({ minWaitMs: 30, budgetMs: 60, coalesceMs: 10 })

    await callTool('send_message', { agent: 'A', message: 'fast' })
    await callTool('send_message', { agent: 'B', message: 'slow straggler' })

    const waitBarrier = callTool('wait_agent', { mode: 'barrier' })
    await sleep(10)
    await settleChild('A', 'A fast result')
    const checkpoint = await waitBarrier
    expect(checkpoint).toMatchObject({
      timedOut: false,
      allSettled: false,
      reason: 'straggler_checkpoint',
      activeDelegations: ['B'],
    })
    expect((checkpoint.directReportsLoad as Record<string, unknown>[]).find(r => r.seat === 'A')).toMatchObject({
      unreadBufferedReports: 1,
    })
    // No stray followup notice was queued while leader was running
    expect(leader.inbox.nextTurn).toHaveLength(0)

    // Now test mode: 'all' ignores straggler checkpoint
    await callTool('send_message', { agent: 'C', message: 'another fast' })
    let allDone = false
    const waitAll = callTool('wait_agent', { mode: 'all' }).then(res => { allDone = true; return res })
    await sleep(10)
    await settleChild('C', 'C fast result')
    await sleep(120) // well beyond straggler budget
    expect(allDone).toBe(false)
    await settleChild('B', 'B slow finally done')
    expect(await waitAll).toMatchObject({
      timedOut: false,
      allSettled: true,
      reason: 'all_settled',
      activeDelegations: [],
    })
  })

  it('preserves independent across recoverPending replay and cancels straggler timer on user/message consumption', async () => {
    const { callTool, settleChild, agents, leader, model } = await buildEnv({ minWaitMs: 60, budgetMs: 80, coalesceMs: 15 })
    const seatBinding = (id: string) => rootBinding(topology.read(runId).seats.find(s => s.seatId === id)!)

    // 1. Bind observer on leader; assign A (barrier) + B (barrier); settle A so stagedReports holds A and straggler timer arms
    await settlement.bind(ctx, seatBinding('L'), leader.session, () => {})
    await callTool('send_message', { agent: 'A', message: 'fast-a' })
    await callTool('send_message', { agent: 'B', message: 'slow-b' })
    await settleChild('A', 'A buffered')
    expect(leader.inbox.nextStep.some(isBufferedReport)).toBe(false)
    expect(await settlement.stagedReportsOfParent(runId, seatBinding('L'))).toHaveLength(1)
    // Explicitly flush partial (e.g. wait_agent(any)) BEFORE straggler timer fires, then simulate user/message consumption
    await settlement.flushStagedForParent(runId, seatBinding('L'), 'partial')
    const bufferedMsg = leader.inbox.nextStep.find(isBufferedReport)
    expect(bufferedMsg).toBeDefined()
    leader.session.append('user/message', bufferedMsg!, { surfaceOp: 'append' })
    await sleep(120)
    expect(leader.inbox.nextTurn.some(m => 'straggler' in m.source && m.source.straggler === true)).toBe(false)
    await settleChild('B', 'B done')

    // 2. Restart settlement and verify recoverPending preserves independent: true on still-running C while replaying unjournaled A turn/end
    let releaseC: (() => void) | undefined
    model.hold = async input => {
      if (JSON.stringify(input.messages).includes('independent-after-restart')) {
        await new Promise<void>(resolve => { releaseC = resolve })
      }
    }
    await callTool('send_message', { agent: 'A', message: 'barrier-after-restart' })
    await callTool('send_message', { agent: 'C', message: 'independent-after-restart', independent: true })
    const agentA = agents.get(sid('A'))!
    const agentC = agents.get(sid('C'))!
    await vi.waitFor(() => expect(agentA.status).toBe('idle'), { timeout: 1000 })
    await vi.waitFor(() => expect(agentC.status).toBe('running'), { timeout: 1000 })

    const restarted = new FederationSettlement(transport, { stragglerGuard: false })
    try {
      await restarted.recoverPending(ctx, runId)
      const remaining = await restarted.activeDelegationsOf(runId, seatBinding('L'))
      expect(remaining).toMatchObject([{ toSeatId: 'C', independent: true }])
      expect(remaining).toHaveLength(1)
    } finally {
      releaseC?.()
      await vi.waitFor(() => expect(agentC.status).toBe('idle'), { timeout: 1000 })
      await restarted.dispose()
    }
  })
})

describe('Scale-Aware Straggler Guard & Supervisor Independent Hint', () => {
  it('computes scale-aware straggler window across short, medium, long tasks and legacy missing dispatchedAt', () => {
    // Production defaults: minWaitMs=30s, budgetMs=180s, coalesceMs=5s, scaleFactor=2, maxWakes=3
    expect(DEFAULT_STRAGGLER_GUARD).toEqual({
      minWaitMs: 30_000,
      budgetMs: 180_000,
      coalesceMs: 5_000,
      scaleFactor: 2,
      maxWakes: 3,
    })
    // d1 = 15s, k = 1 -> scaleLimit = 30s -> hits 30s minWaitMs floor
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 1, 15_000)).toBe(30_000)
    expect(computeStragglerDelayMs(DEFAULT_STRAGGLER_GUARD, 1, 0, 15_000)).toBe(30_000)
    // d1 = 5s, k = 1 -> scaleLimit = 10s -> clamped up to 30s floor
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 1, 5_000)).toBe(30_000)
    // d1 = 20s, k = 1 -> scaleLimit = 40s < 180s -> triggers at 40s
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 1, 20_000)).toBe(40_000)
    expect(computeStragglerDelayMs(DEFAULT_STRAGGLER_GUARD, 1, 0, 20_000)).toBe(40_000)
    // d1 = 150s, k = 1 -> scaleLimit = 300s > 180s -> stays at 180s (no premature wake)
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 1, 150_000)).toBe(180_000)
    expect(computeStragglerDelayMs(DEFAULT_STRAGGLER_GUARD, 1, 0, 150_000)).toBe(180_000)
    // d1 = 150s, k = 3 -> fixedBudget = 60s < 300s -> speeds up to 60s as more siblings finish
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 3, 150_000)).toBe(60_000)
    // Legacy edge (dispatchedAt absent -> firstDurationMs undefined) -> falls back to budgetMs / count
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 1, undefined)).toBe(180_000)
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 2, undefined)).toBe(90_000)
    expect(computeStragglerWindowMs(DEFAULT_STRAGGLER_GUARD, 10, undefined)).toBe(30_000)
    // Micro-batch coalesceMs debounce preserved when elapsed approaches targetWindow
    expect(computeStragglerDelayMs(DEFAULT_STRAGGLER_GUARD, 1, 38_000, 20_000)).toBe(5_000)
  })

  it('stamps dispatchedAt on live edges, uses firstDurationMs for early wake vs long-task patience, and falls back on legacy edges without dispatchedAt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'federation-scale-straggler-'))
    const run: FederatedRun = {
      runId: 'scale-straggler', leaderSeatId: 'parent', engine: 'federated-roots-v1',
      maxDepth: null, topologyRevision: 1, updatedAt: '',
    }
    const seats: FederatedSeat[] = [
      { runId: run.runId, seatId: 'parent', parentSeatId: null, currentSessionId: 'parent', currentGeneration: 1, displayName: 'parent', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
      { runId: run.runId, seatId: 'a', parentSeatId: 'parent', currentSessionId: 'a', currentGeneration: 1, displayName: 'a', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
      { runId: run.runId, seatId: 'b', parentSeatId: 'parent', currentSessionId: 'b', currentGeneration: 1, displayName: 'b', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
    ]
    const deliveries: { sessionId: string; mode: DeliveryMode; message: UserMessage }[] = []
    const buffered = new Set<string>()
    const transport = new FederationTransport({ read: () => ({ run, seats }) }, dir, {
      async resolveAgent(sessionId) {
        return {
          accepted: async () => new Set(deliveries.filter(r => r.sessionId === sessionId)
            .flatMap(({ message: { source } }) => 'federationKey' in source ? [String(source.federationKey)] : [])),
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
    // minWaitMs=30, budgetMs=400, coalesceMs=10, scaleFactor=2
    const settlement = new FederationSettlement(transport, {
      stragglerGuard: { minWaitMs: 30, budgetMs: 650, coalesceMs: 10, scaleFactor: 2 },
      localeOf: () => 'en',
    })
    const ledgerPath = join(dir, 'delegations-' + federationDigest(run.runId) + '.json')
    const binding = (id: string) => rootBinding(seats.find(s => s.seatId === id)!)
    const settleTurn = (id: string, turn: number) => {
      const from = binding(id)
      const source = deliveries.findLast(r => r.sessionId === from.sessionId)?.message.source ?? { kind: 'agent-message' }
      const base = (turn - 1) * 10
      const events = [
        { type: 'turn/start', seq: base + 1, data: { turn } },
        { type: 'user/message', seq: base + 2, data: { source } },
        { type: 'assistant/message', seq: base + 8, data: { turn, message: { content: [{ type: 'text', text: 'done' }] } } },
      ] as SessionEvent[]
      return settlement.settle(from, { id: SessionId(from.sessionId), header: {} as never, isOwnSeq: () => true },
        events, { type: 'turn/end', seq: base + 9, data: { turn, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
    }

    const isStraggler = (m: UserMessage) => 'straggler' in m.source && m.source.straggler === true
    try {
      // Case 1: Fast task A finishes quickly -> dispatchedAt stamped, scaleLimit << budgetMs=650ms (wakes well before budget)
      await transport.send({ from: binding('parent'), toSeatId: 'a', deliveryId: 'a1', text: 'fast', intent: 'assign', mode: 'steer', senderSeq: 1, turn: 1, locale: 'en' })
      await transport.send({ from: binding('parent'), toSeatId: 'b', deliveryId: 'b1', text: 'slow', intent: 'assign', mode: 'steer', senderSeq: 2, turn: 1, locale: 'en' })
      const ledgerAfterDispatch = JSON.parse(await readFile(ledgerPath, 'utf8'))
      expect(typeof ledgerAfterDispatch.edges[0].dispatchedAt).toBe('number')
      await settleTurn('a', 1)
      await vi.waitFor(() => {
        expect(deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message))).toHaveLength(1)
      }, { timeout: 450, interval: 15 })
      await settleTurn('b', 1)

      // Case 2: Long task (dispatchedAt backdated by 400ms -> scaleLimit = 800ms > budgetMs = 650ms) MUST NOT wake early at 220ms
      const beforeCase2 = deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message)).length
      await transport.send({ from: binding('parent'), toSeatId: 'a', deliveryId: 'a2', text: 'long-a', intent: 'assign', mode: 'steer', senderSeq: 11, turn: 2, locale: 'en' })
      await transport.send({ from: binding('parent'), toSeatId: 'b', deliveryId: 'b2', text: 'long-b', intent: 'assign', mode: 'steer', senderSeq: 12, turn: 2, locale: 'en' })
      const ledgerLong = JSON.parse(await readFile(ledgerPath, 'utf8'))
      for (const edge of ledgerLong.edges) edge.dispatchedAt = Date.now() - 400
      await writeFile(ledgerPath, JSON.stringify(ledgerLong))
      await settleTurn('a', 2)
      await sleep(220)
      expect(deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message))).toHaveLength(beforeCase2)
      await vi.waitFor(() => {
        expect(deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message))).toHaveLength(beforeCase2 + 1)
      }, { timeout: 700, interval: 20 })
      await settleTurn('b', 2)

      // Case 3: Legacy edge without dispatchedAt -> falls back to budgetMs=650ms (no premature wake at 220ms, wakes after 650ms)
      const beforeCase3 = deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message)).length
      await transport.send({ from: binding('parent'), toSeatId: 'a', deliveryId: 'a3', text: 'legacy-a', intent: 'assign', mode: 'steer', senderSeq: 21, turn: 3, locale: 'en' })
      await transport.send({ from: binding('parent'), toSeatId: 'b', deliveryId: 'b3', text: 'legacy-b', intent: 'assign', mode: 'steer', senderSeq: 22, turn: 3, locale: 'en' })
      const ledgerLegacy = JSON.parse(await readFile(ledgerPath, 'utf8'))
      for (const edge of ledgerLegacy.edges) delete edge.dispatchedAt
      await writeFile(ledgerPath, JSON.stringify(ledgerLegacy))
      await settleTurn('a', 3)
      await sleep(220)
      expect(deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message))).toHaveLength(beforeCase3)
      await vi.waitFor(() => {
        expect(deliveries.filter(d => d.sessionId === 'parent' && isStraggler(d.message))).toHaveLength(beforeCase3 + 1)
      }, { timeout: 700, interval: 20 })
      await settleTurn('b', 3)
    } finally {
      await settlement.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('adds independent: true guidance ONLY to supervisor topology suffix and never to leaves or static prefix', () => {
    const run: FederatedRun = {
      runId: 'hint-run', leaderSeatId: 'lead', engine: 'federated-roots-v1',
      maxDepth: null, topologyRevision: 1, updatedAt: '',
    }
    const seats: FederatedSeat[] = [
      { runId: run.runId, seatId: 'lead', parentSeatId: null, currentSessionId: 's-lead', currentGeneration: 1, displayName: 'Lead', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
      { runId: run.runId, seatId: 'leaf', parentSeatId: 'lead', currentSessionId: 's-leaf', currentGeneration: 1, displayName: 'Leaf', roleId: null, status: 'active', tenure: 1, updatedAt: '' },
    ]
    const role = { role: { meta: { id: 'r', name: 'Lead', summary: 'Lead' }, body: 'Body' } }
    expect(buildStaticSeatPrefix(role, 'lead', 'zh')).not.toContain('independent: true')
    expect(buildStaticSeatPrefix(role, 'lead', 'en')).not.toContain('independent: true')

    const supZh = planTopologySuffix(null, { run, seats }, 'lead', 'zh').notice!
    const supEn = planTopologySuffix(null, { run, seats }, 'lead', 'en').notice!
    const leafZh = planTopologySuffix(null, { run, seats }, 'leaf', 'zh').notice!
    const leafEn = planTopologySuffix(null, { run, seats }, 'leaf', 'en').notice!

    const text = (m: UserMessage) => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
    expect(text(supZh)).toContain('若某项任务独立且耗时较长、无需阻塞本批汇总，派单可设 independent: true。')
    expect(text(supEn)).toContain('Set independent: true on assign when a standalone long task should not block the current batch barrier.')
    expect(text(leafZh)).not.toContain('independent: true')
    expect(text(leafEn)).not.toContain('independent: true')
  })
})
