import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { installFederatedTools, type FederatedToolServices } from '../src/host/federation/tools.js'

const runId = 'run'
const sid = (seatId: string) => SessionId('session-' + seatId)
const modelSelection = { provider: 'local', model: 'model' }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
type Ledger = NonNullable<FederatedToolServices['delegations']>
type LedgerEvent = Parameters<Parameters<Ledger['onChanged']>[0]>[0]
type Active = Awaited<ReturnType<Ledger['activeOf']>>
const delegation = (seatId: 'a' | 'b'): Active[number] => ({
  id: 'delegation-' + seatId, toSeatId: seatId, toDisplayName: seatId === 'a' ? 'WorkerA' : 'WorkerB',
  toSessionId: sid(seatId), toGeneration: 1,
})

function fixture() {
  const seats: FederatedSeat[] = ([
    ['lead', null, 'Lead'], ['manager', 'lead', 'Manager'],
    ['a', 'manager', 'WorkerA'], ['b', 'manager', 'WorkerB'],
  ] as const).map(([seatId, parentSeatId, displayName]) => ({
    runId, seatId, parentSeatId, displayName, roleId: null, status: 'active',
    currentSessionId: sid(seatId), currentGeneration: 1, tenure: 1, updatedAt: '',
  }))
  const run: FederatedRun = {
    runId, leaderSeatId: 'lead', engine: 'federated-roots-v1', maxDepth: null, topologyRevision: 1, updatedAt: '',
  }
  const seat = (id: string) => seats.find(s => s.seatId === id)!
  const ledgerListeners = new Set<(event: LedgerEvent) => void>()
  let active: Active = []
  const send = vi.fn<FederatedToolServices['send']>().mockResolvedValue({ status: 'confirmed' })
  const services: FederatedToolServices = {
    topology: { read: () => ({ run, seats }), transact: async work => work(async () => { throw new Error('Unexpected commit') }) },
    tasks: new TeamTaskStore('/unused'),
    briefs: new ScopedBriefStore('/unused'),
    schedules: { list: async () => [], create: async () => null, change: async () => false },
    send,
    delegations: {
      activeOf: vi.fn(async () => active),
      onChanged: listener => {
        ledgerListeners.add(listener)
        return () => ledgerListeners.delete(listener)
      },
    },
  }
  const setActive = (next: Active) => { active = next }
  const changed = (remaining: number, parentSessionId = sid('manager'), changedRun = runId) => {
    for (const listener of ledgerListeners) listener({ runId: changedRun, parentSessionId, remaining })
  }
  return { services, send, run, seat, setActive, changed, ledgerListeners }
}

type InboxEvent = { agent: Agent; message: UserMessage }
type ScopedEvent = InboxEvent | { agent: Agent } | { id: SessionId; local: boolean; runId: string }
type EventName = 'subagent/start' | 'subagent/end' | 'agent/inbox/inserted' | 'agent/disposed' | 'tools/change'

function testScope(services: FederatedToolServices, seatId = 'manager') {
  const nextStep: UserMessage[] = []
  const agent = { id: sid(seatId), session: { seq: 4 }, inbox: { nextStep } } as unknown as Agent
  const handlers = new Map<EventName, Set<(payload: ScopedEvent) => void>>()
  const definitions = new Map<string, ToolRegistry>()
  const descendants = vi.fn<() => Promise<unknown[]>>().mockResolvedValue([])
  const children = new Map<string, { status: string }>()
  const emit = (event: EventName, payload: ScopedEvent) => {
    for (const handler of handlers.get(event) ?? []) handler(payload)
  }
  const context = {
    tools: {
      include(registry: ToolRegistry) {
        for (const def of registry.getAll()) definitions.set(def.name, registry)
      },
      getAll: () => [], restrict() {}, guard() {},
    },
    agents: { list: () => [], turnBoundaryOf: () => ({ lastTurn: 1 }), get: (id: string) => children.get(id) },
    get: () => ({ listDescendants: descendants }),
    on(event: EventName, handler: (payload: ScopedEvent) => void) {
      const set = handlers.get(event) ?? new Set()
      set.add(handler)
      handlers.set(event, set)
      return () => set.delete(handler)
    },
  } as unknown as Context
  const ready = installFederatedTools(agent, runId, seatId, services, context)
  const call = (name: string, args: object, signal = new AbortController().signal, rootCallId = 'root-1') =>
    definitions.get(name)!.get(name)!.execute(args, { agent, signal, rootCallId, callId: crypto.randomUUID() } as
      Parameters<ToolDefinition['execute']>[1])
  const deliver = (message: UserMessage, queueForNextStep = true) => {
    if (queueForNextStep) nextStep.push(message)
    emit('agent/inbox/inserted', { agent, message })
  }
  const visible = (name: string) => !!definitions.get(name)?.get(name, agent)
  return { ready, call, emit, deliver, visible, agent, nextStep, handlers, descendants, children }
}

const inbox = (source: Record<string, unknown>) => createUserMessage({
  source: source as UserMessage['source'], content: [{ type: 'text', text: 'Input' }],
})
const report = (extra: Record<string, unknown> = {}) =>
  inbox({ kind: 'agent-message', form: 'relay', deliveryKind: 'settlement', deliveryMode: 'inject', ...extra })
const observe = (result: Promise<unknown>) => {
  let resolved = false
  void result.then(() => { resolved = true }, () => { resolved = true })
  return () => resolved
}

it('resolves the native visibility matrix after promotion, reparenting, demotion and retirement', async () => {
  const { services, run, seat } = fixture()
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' }, workingDirectory: true })
    const harness = await mountAgentLoopTestHarness(ctx)
    const nativeWait: ToolDefinition = {
      name: 'wait_agent', description: 'Native wait', parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
    }
    ctx.tools.register(nativeWait)
    const register = async (seatId: string) => {
      const agent = await harness.create(sid(seatId), modelSelection, { cwd: process.cwd() })
      installFederatedTools(agent, runId, seatId, services)
      return agent
    }
    const [lead, manager, leaf] = await Promise.all(['lead', 'manager', 'a'].map(register))
    const all = ['update_team_charter', 'update_scoped_brief', 'interrupt_agent', 'wait_agent']
    async function check(agent: Agent, expected: string[], active = true) {
      const offered = new Map(ToolStep.capture(ctx.tools, agent).declarations.map(t => [t.name, t]))
      expect(all.filter(name => offered.has(name))).toEqual(expected)
      for (const ordinary of ['send_message', 'list_agents', 'team_task_list', 'team_schedule_list'])
        expect(offered.has(ordinary)).toBe(active)
      if (offered.has('wait_agent')) expect(offered.get('wait_agent')).not.toBe(nativeWait)
    }
    await check(lead, all)
    await check(manager, all.slice(1))
    await check(leaf, [])
    const signal = new AbortController().signal
    const oldLeadStep = ToolStep.capture(ctx.tools, lead)

    run.leaderSeatId = 'a'
    seat('a').parentSeatId = null
    seat('manager').parentSeatId = 'a'
    seat('lead').parentSeatId = 'manager'
    run.topologyRevision++
    await check(leaf, all)
    await check(manager, all.slice(1))
    await check(lead, [])

    const stale = await ctx.tools.execute({ agent: lead, signal, toolStep: oldLeadStep, calls: [{
      type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name: 'update_team_charter',
      arguments: JSON.stringify({ text: 'Stale charter' }),
    }] })
    expect(stale.results[0].result.isError).toBe(true)
    expect(JSON.stringify(stale.results[0].result.content)).toContain('ADDRESS_UNAVAILABLE')

    seat('lead').status = 'archived'
    await check(lead, [], false)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('shows wait_agent for a leaf with a running private continuable subagent and wakes on its native report', async () => {
  const { services, ledgerListeners } = fixture()
  const { call, visible, deliver, descendants, children, emit } = testScope(services, 'a')
  const child = sid('private')
  emit('subagent/start', { local: true, id: child, runId: 'activation' })
  descendants.mockResolvedValue([{ kind: 'child', mode: 'continuable', activity: 'running', id: child }])
  children.set(child, { status: 'idle' })
  expect(await visible('wait_agent')).toBe(false)
  children.set(child, { status: 'running' })
  expect(await visible('wait_agent')).toBe(true)
  const result = call('wait_agent', { timeout_ms: 1000 })
  const finished = observe(result)
  await flush()
  expect(finished()).toBe(false)
  deliver(inbox({ kind: 'subagent-settled' }))
  await expect(result).resolves.toEqual({ timedOut: false, allSettled: true, activeDelegations: [], reason: 'input_arrived' })
  expect(ledgerListeners.size).toBe(0)
})

it('short-circuits immediately with no delegation, private work or unreported input', async () => {
  const { services } = fixture()
  services.hasActiveNativeSubagents = () => false
  const { call } = testScope(services)
  const start = performance.now()
  await expect(call('wait_agent', {})).resolves.toEqual({
    timedOut: false, allSettled: true, activeDelegations: [], reason: 'all_settled',
  })
  expect(performance.now() - start).toBeLessThan(50)
})

it('waits without a timer until the last delegation settles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { services, setActive, changed, ledgerListeners } = fixture()
    setActive([delegation('a')])
    const { call, handlers } = testScope(services)
    const result = call('wait_agent', {})
    const finished = observe(result)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(finished()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    setActive([])
    changed(0)
    await expect(result).resolves.toEqual({ timedOut: false, allSettled: true, activeDelegations: [], reason: 'all_settled' })
    expect(ledgerListeners.size).toBe(0)
    expect(handlers.get('agent/inbox/inserted')?.size).toBe(0)
    expect(handlers.get('agent/disposed')?.size).toBe(0)
  } finally { vi.useRealTimers() }
})

it('lists each active seat once in first-seen order and preserves names shared by distinct seats', async () => {
  const { services, setActive } = fixture()
  const a = delegation('a')
  const c = { ...a, id: 'delegation-c', toSeatId: 'c', toSessionId: sid('c') }
  setActive([a, delegation('b'), { ...a, id: 'follow-up-a', toDisplayName: 'Later label' }, c])
  const { call, deliver } = testScope(services)
  const result = call('wait_agent', {})
  const finished = observe(result)
  await flush()
  expect(finished()).toBe(false)
  deliver(inbox({ kind: 'user' }))
  await expect(result).resolves.toEqual({
    timedOut: false, allSettled: false, reason: 'input_arrived', activeDelegations: ['WorkerA', 'WorkerB', 'WorkerA'],
  })
})

it('returns all_settled when the final inbox report wakes the wait before the ledger event', async () => {
  const { services, setActive, ledgerListeners } = fixture()
  setActive([delegation('a')])
  const { call, deliver } = testScope(services)
  const result = call('wait_agent', {})
  await flush()
  setActive([])
  deliver(report({ deliveryMode: 'steer' }))
  await expect(result).resolves.toEqual({ timedOut: false, allSettled: true, activeDelegations: [], reason: 'all_settled' })
  expect(ledgerListeners.size).toBe(0)
})

it('keeps ordinary reports behind the Fan-In barrier until final delivery completes', async () => {
  const { services, setActive, changed, ledgerListeners } = fixture()
  const barrier = Promise.withResolvers<void>()
  services.waitForDeliveries = vi.fn(() => barrier.promise)
  setActive([delegation('a'), delegation('b')])
  const { call, deliver, handlers } = testScope(services)
  const result = call('wait_agent', { timeout_ms: 1000 })
  const finished = observe(result)
  await flush()
  setActive([delegation('b')])
  deliver(report())
  changed(1)
  changed(0, sid('lead'))
  changed(0, sid('manager'), 'other-run')
  await flush()
  expect(finished()).toBe(false)
  expect(services.waitForDeliveries).not.toHaveBeenCalled()

  setActive([])
  changed(0)
  deliver(report())
  await flush()
  expect(finished()).toBe(false)
  expect(services.waitForDeliveries).toHaveBeenCalledExactlyOnceWith(sid('manager'))
  barrier.resolve()
  await expect(result).resolves.toEqual({ timedOut: false, allSettled: true, activeDelegations: [], reason: 'all_settled' })
  expect(ledgerListeners.size).toBe(0)
  expect(handlers.get('agent/inbox/inserted')?.size).toBe(0)
})

it.each([
  ['human followup', () => inbox({ kind: 'user' })],
  ['retry', () => inbox({ kind: 'retry' })],
  ['parent steer', () => report({ deliveryKind: 'direct', relation: 'child', deliveryMode: 'steer' })],
  ['upward question', () => report({ deliveryKind: 'direct', relation: 'parent', deliveryMode: 'steer', intent: 'question' })],
  ['upward report', () => report({ deliveryKind: 'direct', relation: 'parent', deliveryMode: 'steer', intent: 'report' })],
  ['urgent settlement', () => report({ urgent: true })],
  ['abnormal settlement', () => report({ reason: 'failed' })],
  ['peer steer', () => report({ deliveryKind: 'direct', relation: 'sibling', deliveryMode: 'steer' })],
  ['native subagent message', () => inbox({ kind: 'subagent-settled' })],
] as const)('wakes immediately for %s during an open Fan-In', async (_, input) => {
  const { services, setActive, ledgerListeners } = fixture()
  setActive([delegation('a'), delegation('b')])
  const { call, deliver, handlers } = testScope(services)
  const result = call('wait_agent', {})
  deliver(input(), false)
  await expect(result).resolves.toEqual({
    timedOut: false, allSettled: false, activeDelegations: ['WorkerA', 'WorkerB'], reason: 'input_arrived',
  })
  expect(ledgerListeners.size).toBe(0)
  expect(handlers.get('agent/inbox/inserted')?.size).toBe(0)
  expect(handlers.get('agent/disposed')?.size).toBe(0)
})

it.each([
  ['human followup', () => inbox({ kind: 'user' }), false],
  ['child question', () => report({ deliveryKind: 'direct', relation: 'parent', deliveryMode: 'steer', intent: 'question' }), true],
] as const)('keeps a queued peer followup out of the wait result until %s arrives', async (_, interrupt, nextStep) => {
  const { services, setActive } = fixture()
  setActive([delegation('a')])
  const { call, deliver } = testScope(services)
  const result = call('wait_agent', {})
  const finished = observe(result)
  deliver(report({ deliveryKind: 'direct', relation: 'sibling', deliveryMode: 'followup', intent: 'question' }), false)
  await flush()
  expect(finished()).toBe(false)
  deliver(interrupt(), nextStep)
  await expect(result).resolves.toEqual({
    timedOut: false, allSettled: false, activeDelegations: ['WorkerA'], reason: 'input_arrived',
  })
})

it('reports pending input once per root call, including repeated PTC waits', async () => {
  const { services, setActive } = fixture()
  setActive([delegation('a')])
  const { call, deliver } = testScope(services)
  deliver(inbox({ kind: 'user' }))
  await expect(call('wait_agent', {})).resolves.toMatchObject({ reason: 'input_arrived' })
  const again = call('wait_agent', { timeout_ms: 1000 })
  const finished = observe(again)
  await flush()
  expect(finished()).toBe(false)
  deliver(inbox({ kind: 'user' }))
  await expect(again).resolves.toMatchObject({ reason: 'input_arrived' })
  await expect(call('wait_agent', {}, undefined, 'root-2')).resolves.toMatchObject({ reason: 'input_arrived' })
})

it('refreshes the delegation snapshot on timeout', async () => {
  vi.useFakeTimers()
  try {
    const { services, setActive, ledgerListeners } = fixture()
    setActive([delegation('a'), delegation('b')])
    const { call } = testScope(services)
    const result = call('wait_agent', { timeout_ms: 25 })
    await vi.advanceTimersByTimeAsync(10)
    setActive([delegation('a')])
    await vi.advanceTimersByTimeAsync(15)
    await expect(result).resolves.toEqual({
      timedOut: true, allSettled: false, activeDelegations: ['WorkerA'], reason: 'timeout',
    })
    expect(ledgerListeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it.each(['abort', 'dispose'] as const)('removes wait resources on %s', async stop => {
  const { services, setActive, ledgerListeners } = fixture()
  setActive([delegation('a')])
  const { call, handlers, emit, agent } = testScope(services)
  const controller = new AbortController()
  const result = call('wait_agent', {}, controller.signal)
  const rejected = expect(result).rejects.toThrow(stop === 'abort' ? 'interrupted' : 'disposed')
  expect(ledgerListeners.size).toBe(1)
  expect(handlers.get('agent/inbox/inserted')?.size).toBe(1)
  if (stop === 'abort') controller.abort(new Error('interrupted'))
  else emit('agent/disposed', { agent })
  await rejected
  expect(ledgerListeners.size).toBe(0)
  expect(handlers.get('agent/inbox/inserted')?.size).toBe(0)
  expect(handlers.get('agent/disposed')?.size).toBe(0)
})

it.each([0, -1, NaN, Infinity, 1.5, 2_147_483_648])('rejects an invalid timeout (%s)', async timeout_ms => {
  const { call } = testScope(fixture().services)
  await expect(call('wait_agent', { timeout_ms })).rejects.toThrow()
})

it.each(['update_team_charter', 'update_scoped_brief'] as const)('persists %s before a concurrent assignment', async tool => {
  const { services, send } = fixture()
  const started = Promise.withResolvers<void>()
  let saved = false
  const persist = async () => {
    started.resolve()
    await new Promise(resolve => setTimeout(resolve, 50))
    saved = true
  }
  vi.spyOn(services.briefs, 'saveCharter').mockImplementation(async () => {
    await persist()
    return { hash: 'charter', revision: 1 } as Awaited<ReturnType<ScopedBriefStore['saveCharter']>>
  })
  vi.spyOn(services.briefs, 'writeSupervisorBrief').mockImplementation(async () => {
    await persist()
    return { briefId: 'brief', hash: 'brief', bindingRevision: 1 } as Awaited<ReturnType<ScopedBriefStore['writeSupervisorBrief']>>
  })
  send.mockImplementation(async () => {
    expect(saved).toBe(true)
    return { status: 'confirmed' }
  })
  const { call } = testScope(services, 'lead')
  const writing = call(tool, tool === 'update_team_charter' ? { text: 'Brief', expectedHash: null } : { text: 'Brief' })
  const sending = call('send_message', { agent: 'Manager', message: 'Start', intent: 'assign' })
  await started.promise
  expect(send).not.toHaveBeenCalled()
  await Promise.all([writing, sending])
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([undefined, 'assign', 'question', 'handoff', 'report', 'notice'] as const)('forwards send_message intent %s', async intent => {
  const { services, send } = fixture()
  const { call } = testScope(services)
  await call('send_message', { agent: 'WorkerA', message: 'Input', ...intent && { intent } })
  const [input] = send.mock.calls[0]
  expect(input.toSeatId).toBe('a')
  expect(input.intent).toBe(intent)
  expect(Object.hasOwn(input, 'intent')).toBe(intent !== undefined)
})

it('parks notices in every direction and only acknowledges confirmed parking', async () => {
  const { services, send } = fixture()
  for (const [from, agent] of [['a', 'WorkerB'], ['a', 'Manager'], ['manager', 'WorkerA']]) {
    const { call } = testScope(services, from)
    await expect(call('send_message', { agent, message: 'FYI', intent: 'notice' }))
      .resolves.toMatchObject({ accepted: true, parked: true, recipientWoken: false })
  }
  expect(send.mock.calls.map(([input]) => input.mode)).toEqual(['inject', 'inject', 'inject'])
  send.mockResolvedValueOnce({ status: 'unconfirmed' })
  const result = await testScope(services).call('send_message', { agent: 'WorkerA', message: 'FYI', intent: 'notice' })
  expect(result).toMatchObject({ status: 'unconfirmed', accepted: false })
  expect(result).not.toHaveProperty('parked')
})

it('routes peers to the next turn and keeps parent and child messages on steer', async () => {
  const { services, send } = fixture()
  await testScope(services, 'a').call('send_message', { agent: 'WorkerB', message: 'Peer question' })
  await testScope(services, 'a').call('send_message', { agent: 'Manager', message: 'Upward report', intent: 'report' })
  await testScope(services).call('send_message', { agent: 'WorkerA', message: 'Assignment' })
  expect(send.mock.calls.map(([message]) => [message.toSeatId, message.mode])).toEqual([
    ['b', 'followup'], ['manager', 'steer'], ['a', 'steer'],
  ])
})

it('projects visible task owners by name, uses subtree authority and supports writeScopes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'federation-tool-scopes-'))
  try {
    const { services } = fixture()
    services.tasks = new TeamTaskStore(root)
    const { call } = testScope(services)
    const { taskId } = await call('team_task_create', { title: 'Work', owner: 'WorkerA', writeScopes: ['src/worker.ts'] }) as { taskId: string }
    await expect(call('team_task_list', {})).resolves.toMatchObject({
      tasks: [{ taskId, ownerName: 'WorkerA', owner: 'WorkerA', writeScopes: ['src/worker.ts'], allowedActions: expect.arrayContaining(['edit']) }],
    })
    await call('team_task_update', { taskId, action: 'edit', writeScopes: [] })
    await expect(call('team_task_get', { taskId })).resolves.toMatchObject({ task: { taskId, owner: 'WorkerA', writeScopes: [] } })
  } finally { await rm(root, { recursive: true, force: true }) }
})

type Quiescence = NonNullable<FederatedToolServices['quiescence']>
function idleSubtree(services: FederatedToolServices) {
  const listeners = new Set<Parameters<Quiescence['onActivity']>[0]>()
  const direct = [delegation('a'), { ...delegation('a'), id: 'second-edge' }]
  let edgeIds = new Set(direct.map(edge => edge.id).concat('private-grandchild-edge'))
  let versions = new Map<string, number | null>([[sid('manager'), 7], [sid('a'), 8], ['grandchild-session', null]])
  const snapshot = vi.fn<Quiescence['snapshot']>(async (_, __, watch) => {
    for (const id of versions.keys()) watch(id)
    return { direct, edgeIds, versions }
  })
  services.quiescence = { snapshot, onActivity: listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  } }
  return {
    snapshot, listeners, direct,
    invalidate: (recheck = false) => { for (const listener of listeners) listener('grandchild-session', recheck) },
    move: () => { edgeIds = new Set([...edgeIds].map(id => id === 'private-grandchild-edge' ? 'replacement' : id)) },
    advance: () => { versions = new Map(versions).set('grandchild-session', 9) },
  }
}

it('returns only deduplicated direct names after two stable idle snapshots', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cancellation = new AbortController()
  try {
    const { services, setActive } = fixture()
    const { snapshot, listeners, direct } = idleSubtree(services)
    setActive(direct)
    const { call } = testScope(services)
    const result = call('wait_agent', {}, cancellation.signal)
    const finished = observe(result)
    await flush()
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(finished()).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    await expect(result).resolves.toEqual({
      reason: 'delegations_idle', timedOut: false, allSettled: false, activeDelegations: ['WorkerA'], idleDelegations: ['WorkerA'],
    })
    expect(snapshot).toHaveBeenCalledTimes(2)
    expect(listeners.size).toBe(0)
  } finally { cancellation.abort(); vi.useRealTimers() }
})

it.each(['edge IDs', 'session seq', 'running event'] as const)('rejects a pending idle snapshot if %s change', async change => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cancellation = new AbortController()
  try {
    const { services, setActive } = fixture()
    const subtree = idleSubtree(services)
    setActive(subtree.direct)
    const { call } = testScope(services)
    const result = call('wait_agent', {}, cancellation.signal)
    const finished = observe(result)
    await flush()
    if (change === 'edge IDs') subtree.move()
    else if (change === 'session seq') subtree.advance()
    else subtree.invalidate()
    await vi.advanceTimersByTimeAsync(500)
    expect(finished()).toBe(false)
    const reads = change === 'running event' ? 1 : 2
    expect(subtree.snapshot).toHaveBeenCalledTimes(reads)
    await vi.advanceTimersByTimeAsync(1000)
    expect(subtree.snapshot).toHaveBeenCalledTimes(reads)
    subtree.invalidate(true)
    await flush()
    await vi.advanceTimersByTimeAsync(500)
    await expect(result).resolves.toMatchObject({ reason: 'delegations_idle' })
  } finally { cancellation.abort(); vi.useRealTimers() }
})

it('does not start idle detection when a caller asks for a timed progress check', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { services, setActive } = fixture()
    const { snapshot, direct } = idleSubtree(services)
    setActive(direct)
    const { call } = testScope(services)
    const result = call('wait_agent', { timeout_ms: 500 })
    await vi.advanceTimersByTimeAsync(500)
    await expect(result).resolves.toMatchObject({ reason: 'timeout' })
    expect(snapshot).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})


it('ignores one-shot occupancy, stale end events and out-of-order native probe results', async () => {
  const { services } = fixture()
  const cold = Promise.withResolvers<boolean>()
  services.hasActiveNativeSubagents = vi.fn(async () => false).mockReturnValueOnce(cold.promise)
  const { ready, emit, visible, children } = testScope(services, 'a')
  const id = sid('private')
  const activation = { id, local: true, runId: 'new' }
  children.set(id, { status: 'running' })
  emit('subagent/start', { ...activation, local: false })
  expect(visible('wait_agent')).toBe(false)
  emit('subagent/start', activation)
  emit('subagent/end', { ...activation, runId: 'old' })
  expect(visible('wait_agent')).toBe(true)
  emit('subagent/end', activation)
  cold.resolve(true)
  await ready
  expect(visible('wait_agent')).toBe(false)
})
