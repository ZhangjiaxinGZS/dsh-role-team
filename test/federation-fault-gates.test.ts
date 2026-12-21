import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  FederationCoordinator,
  type FederationCoordinatorHost,
} from '../src/host/federation/coordinator.js'
import { FederationStore, federationDomain } from '../src/host/federation/store.js'
import { projectNeighborhood, validateTopology } from '../src/host/federation/topology.js'
import { FederationSettlement } from '../src/host/federation/settlement.js'
import {
  FederationTransport,
  federationDigest,
  nativeFederationHost,
  rootBinding,
  type DeliveryMode,
} from '../src/host/federation/transport.js'
import type { TopologyDraft } from '../src/shared/federation.js'
import type { BriefCursor } from '../src/shared/federation-briefs.js'
import type { ScheduleAdapter } from '../src/host/federation/schedules.js'

const runId = 'release'
const sid = (seatId: string) => 'rt-root-' + seatId
const node = (seatId: string, parentSeatId: string | null) => ({
  runId,
  seatId,
  parentSeatId,
  currentSessionId: sid(seatId),
  currentGeneration: 1,
  displayName: seatId,
  roleId: null,
})
function tree(): TopologyDraft {
  return {
    leaderSeatId: 'root',
    seats: [
      node('root', null),
      node('X', 'root'),
      node('Y', 'root'),
      node('Z', 'root'),
      node('author', 'X'),
      node('peer', 'X'),
      node('private', 'Y'),
    ],
  }
}
type LiveSchedule = Awaited<ReturnType<ScheduleAdapter['view']>>
let dir: string,
  ctx: Context,
  domain: Domains.Domain<typeof federationDomain>,
  store: FederationStore,
  host: FederationCoordinatorHost
let coordinator: FederationCoordinator, transport: FederationTransport, settlement: FederationSettlement
let catalog: Map<string, LiveSchedule>,
  archive: ReturnType<typeof vi.fn<FederationCoordinatorHost['archiveSession']>>
let flushRecipient: ReturnType<typeof vi.fn<() => Promise<boolean>>>
let deliveries: { target: string; mode: DeliveryMode; msg: UserMessage }[]

function event<T extends SessionEvent['type']>(type: T, seq: number, data: unknown) {
  return { type, seq, time: seq, data } as SessionEvent<T>
}
const end = (turn: number, seq: number, kind = 'completed') =>
  event('turn/end', seq, { turn, reason: { kind } })
function turn(n = 1, text = 'final result') {
  const seq = n * 10
  return [
    event('turn/start', seq, { turn: n }),
    event('user/message', seq + 1, { source: { kind: 'agent-message' } }),
    event('assistant/message', seq + 7, {
      turn: n,
      step: 1,
      message: { content: [{ type: 'text', text }] },
    }),
    end(n, seq + 8),
  ]
}
function events(id: string): SessionEvent[] {
  const p = join(dir, id + '.jsonl')
  return existsSync(p)
    ? readFileSync(p, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}
function append(id: string, e: SessionEvent) {
  appendFileSync(join(dir, id + '.jsonl'), JSON.stringify(e) + '\n')
}
function log(id: string, inherited = 0, origin?: 'subagent') {
  return {
    id: SessionId(id),
    header: { origin },
    isOwnSeq: (seq: number) => seq >= inherited,
  } as unknown as Session
}
function cut(id: string, inherited = 0) {
  const own = events(id)
  return {
    header: {}, events: own, data: { readEvents: async (start: number, stop?: number) => own.slice(start, stop) },
    inheritedEventCount: inherited,
    cursor: own.at(-1)?.seq ?? -1,
    [Symbol.dispose]() {},
  }
}
function openMail(bindSettlement = true) {
  const gateway = {
    sessionController: {
      async resolveAgent(id: string) {
        const insert = (mode: DeliveryMode, msg: UserMessage) => {
          deliveries.push({ mode, target: id, msg })
          append(id, event('agent/inbox/spliced', events(id).length, { inserted: [msg] }))
        }
        return {
          agent: {
            session: log(id),
            followup: (msg: UserMessage) => insert('followup', msg),
            steer: (msg: UserMessage) => insert('steer', msg),
            inject: (msg: UserMessage) => insert('inject', msg),
          },
        }
      },
    },
    sessions: { flush: () => flushRecipient() },
    sessionQuery: { observeSession: async (id: string) => cut(id) },
  } as unknown as Context
  transport = new FederationTransport(store, dir, nativeFederationHost(gateway))
  if (bindSettlement) settlement = new FederationSettlement(transport)
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'federation-release-'))
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: dir })
  await ctx.plugin(Domains, { backend: 'json' })
  domain = await ctx.storageDomain.open(federationDomain)
  store = new FederationStore(domain)
  catalog = new Map()
  archive = vi.fn(async (id, options) => {
    expect(options).toEqual({ stopActivity: false })
    if ([...catalog.values()].some((t) => t.targetSessionId === id && t.status === 'active'))
      throw new Error('active native schedule')
  })
  host = {
    createSession: async () => {},
    attachWorkspace: async () => {},
    detachWorkspace: async () => {},
    syncTitle: async () => {},
    archiveSession: archive,
    seatActivityProvider: () => ({ runningSeatIds: [], pendingApprovalSeatIds: [] }),
    scheduleAdapter: {
      hasActiveTarget: async (id) =>
        [...catalog.values()].some((s) => s.targetSessionId === id && s.status === 'active'),
      view: async (id) => ({ ...catalog.get(id)! }),
      editTarget: async (id, targetSessionId, version) => {
        const row = catalog.get(id)!
        if (row.updatedAt !== version) throw new Error('schedule_conflict ' + id)
        catalog.set(id, { ...row, targetSessionId, updatedAt: String(Number(version) + 1) })
      },
    },
  }
  coordinator = new FederationCoordinator(dir, store, host)
  await coordinator.createFederatedTeam({ runId, operationId: 'create', draft: tree() })
  deliveries = []
  flushRecipient = vi.fn(async () => true)
  openMail()
})
afterEach(async () => {
  try {
    await settlement?.flush()
    await ctx.fiber.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
const binding = (id: string) => rootBinding(store.read(runId).seats.find((s) => s.seatId === id)!)
async function replay(id = 'author', inherited = 0, source = log(sid(id), inherited)) {
  const errors: unknown[] = []
  const scope = {
    on: () => () => {},
    sessionQuery: { observeSession: async () => cut(source.id, inherited) },
  } as unknown as Context
  await settlement.bind(scope, binding(id), source, (error) => errors.push(error))
  await settlement.flush()
  return errors
}
async function restartMail() {
  await settlement.flush()
  await domain.close()
  domain = await ctx.storageDomain.open(federationDomain)
  store = new FederationStore(domain)
  openMail()
}
async function schedule(id: string, owner = 'X') {
  catalog.set(id, { targetSessionId: sid(owner), status: 'active', updatedAt: '1' })
  return coordinator.schedules.register({ runId, scheduleId: id, ownerSeatId: owner })
}

it('G1: simultaneous reverse moves from two clients have one winner and one revision conflict', async () => {
  const attempt = (from: string, to: string) => {
    const draft = tree()
    draft.seats.find((s) => s.seatId === from)!.parentSeatId = to
    const client = new FederationCoordinator(dir, store, host)
    return client.commitReorg(runId, { operationId: 'move-' + from, expectedTopologyRevision: 1, draft })
  }
  const results = await Promise.allSettled([attempt('X', 'Y'), attempt('Y', 'X')])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({
    code: 'TOPOLOGY_REVISION_CONFLICT',
  })
  const { run, seats } = store.read(runId)
  expect(run?.topologyRevision).toBe(2)
  expect(seats.filter((s) => s.parentSeatId === null).map((s) => s.seatId)).toEqual(['root'])
  expect(() => validateTopology(runId, { leaderSeatId: 'root', seats })).not.toThrow()
  const x = seats.find((s) => s.seatId === 'X')!,
    y = seats.find((s) => s.seatId === 'Y')!
  expect(Number(x.parentSeatId === 'Y') + Number(y.parentSeatId === 'X')).toBe(1)
})

it.each(['end persisted', 'parent enqueued', 'parent claimed', 'sender accounted'] as const)(
  'G2: restart at %s, then replay twice; exactly one effective receipt and wake',
  async (point) => {
    const history = turn(),
      source = sid('author'),
      parent = sid('X')
    for (const e of history) append(source, e)
    if (point === 'sender accounted') {
      // Lose the acknowledgment between durable transport confirmation and settlement confirmation.
      const send = transport.sendSettlements.bind(transport)
      vi.spyOn(transport, 'sendSettlements').mockImplementationOnce(async (messages) => {
        const result = await send(messages)
        expect(result[0].status).toBe('confirmed')
        throw Error('interrupted after sender accounting')
      })
      await expect(replay()).rejects.toThrow('after sender accounting')
    } else if (point !== 'end persisted') {
      flushRecipient.mockImplementationOnce(async () => {
        if (point === 'parent claimed') {
          const msg = deliveries[0].msg
          // Model a recovered cut that retains only the claimed user/message.
          writeFileSync(
            join(dir, parent + '.jsonl'),
            JSON.stringify(event('user/message', 0, msg)) + '\n',
          )
        }
        return false
      })
      expect(await replay()).toHaveLength(1)
    }
    const ledger = (name: string) =>
      readFile(join(dir, name + '-' + federationDigest(runId) + '.json'), 'utf8').then(JSON.parse)
    if (point !== 'end persisted') {
      expect(await ledger('settlements')).toMatchObject([{ status: 'pending' }])
      expect(await ledger('deliveries')).toMatchObject([
        { status: point === 'sender accounted' ? 'confirmed' : 'unconfirmed' },
      ])
    }
    for (let i = 0; i < 2; i++) {
      await restartMail()
      if (point !== 'end persisted') {
        const observeSession = vi.fn(async (id: string) => cut(id))
        const scope = { sessionQuery: { observeSession } } as unknown as Context
        await settlement.recoverPending(scope, runId, binding('Y'))
        expect(observeSession).not.toHaveBeenCalled()
        await settlement.recoverPending(scope, runId, binding('X'))
        expect(observeSession).toHaveBeenCalledTimes(i === 0 ? 1 : 0)
        expect(await ledger('settlements')).toMatchObject([{ status: 'confirmed' }])
      }
      expect(await replay()).toEqual([])
    }
    const key = JSON.stringify([runId, 'author', 1, source, history.at(-1)!.seq])
    expect(deliveries).toMatchObject([
      { mode: 'followup', target: parent, msg: { source: { deliveryId: key } } },
    ])
    expect(events(parent)).toHaveLength(1)
    expect(await ledger('settlements')).toMatchObject([{ key, status: 'confirmed' }])
    expect(await ledger('deliveries')).toMatchObject([{ deliveryId: key, status: 'confirmed' }])
  },
)

async function unsealedAssignment() {
  const parent = binding('X')
  const child = binding('author')
  await transport.send({
    from: parent, toSeatId: child.seatId, turn: 1, senderSeq: 900,
    deliveryId: 'open-order', text: 'Deliver the result', mode: 'steer',
  })
  const history = turn(1, 'Cold result')
  history[1] = event('user/message', 11, deliveries[0].msg)
  const observeSession = vi.fn(async (id: string) => cut(id))
  const agents = { get: vi.fn(() => ({ status: 'idle' })) }
  const scope = { sessionQuery: { observeSession }, agents } as unknown as Context
  return { parent, child, history, observeSession, agents, scope }
}

it.each(['completed', 'error', 'interrupted'])('A− replays the claimed %s turn on parent load only once', async reason => {
  const { parent, child, history, observeSession, scope } = await unsealedAssignment()
  history[3] = end(1, 18, reason)
  for (const e of history) append(child.sessionId, e)
  await restartMail()
  await settlement.recoverPending(scope, runId, binding('Y'))
  expect(observeSession).not.toHaveBeenCalled()
  await Promise.all([settlement.recoverPending(scope, runId, parent), settlement.recoverPending(scope, runId)])
  expect(await settlement.activeDelegationsOf(runId, parent)).toEqual([])
  await restartMail()
  await settlement.recoverPending(scope, runId)
  expect(deliveries).toHaveLength(2)
  expect(deliveries[1]).toMatchObject({ target: parent.sessionId, mode: 'followup', msg: {
    source: { deliveryKind: 'settlement', senderSessionId: child.sessionId, ...(reason !== 'completed' && { urgent: true }) },
    content: [{ text: expect.stringContaining('Cold result') }],
  } })
})

it.each(['running', 'resumed', 'unfinished', 'synthetic interruption', 'unclaimed', 'forked', 'new order', 'order during read'])(
  'A− keeps an open assignment intact when the child is %s', async point => {
    const { parent, child, history, observeSession, agents, scope } = await unsealedAssignment()
    if (point === 'running') agents.get.mockReturnValue({ status: 'running' })
    if (point === 'resumed') observeSession.mockImplementationOnce(async id => {
      agents.get.mockReturnValue({ status: 'running' })
      return cut(id)
    })
    if (point === 'unfinished') history.pop()
    if (point === 'unclaimed') history[1] = turn()[1]
    if (point === 'forked') history[3] = end(1, 18, 'forked')
    if (point === 'synthetic interruption') {
      history[3] = end(1, 18, 'interrupted')
      observeSession.mockImplementationOnce(async id => ({ ...cut(id), persistedEventCount: events(id).length - 1 }))
    }
    for (const e of history) append(child.sessionId, e)
    const assignAgain = () => transport.send({
      from: parent, toSeatId: child.seatId, turn: 2, senderSeq: 901,
      deliveryId: 'queued-order', text: 'Continue', mode: 'steer',
    })
    if (point === 'new order') await assignAgain()
    if (point === 'order during read') observeSession.mockImplementationOnce(async id => {
      const snapshot = cut(id)
      await assignAgain()
      return snapshot
    })
    await restartMail()
    await settlement.recoverPending(scope, runId, parent)
    if (point === 'running') expect(observeSession).not.toHaveBeenCalled()
    expect(await settlement.activeDelegationsOf(runId, parent)).toHaveLength(point === 'new order' || point === 'order during read' ? 2 : 1)
    expect(deliveries.filter(d => d.target === parent.sessionId)).toEqual([])
    expect(existsSync(join(dir, 'settlements-' + federationDigest(runId) + '.json'))).toBe(false)
  })

it('A− never reads a reset generation or credits its last turn to the successor', async () => {
  const { parent, child, history, observeSession, scope } = await unsealedAssignment()
  for (const e of history) append(child.sessionId, e)
  await coordinator.resetFederatedSeat(runId, child.seatId, 'advance-generation')
  const current = binding(child.seatId)
  expect(current.generation).toBe(child.generation + 1)
  await transport.send({ from: parent, toSeatId: child.seatId, turn: 2, senderSeq: 901,
    deliveryId: 'new-generation', text: 'New work', mode: 'steer' })
  await restartMail()
  await settlement.recoverPending(scope, runId)
  expect(observeSession.mock.calls.map(([id]) => id)).toEqual([current.sessionId])
  expect(await settlement.activeDelegationsOf(runId, parent)).toMatchObject([
    { id: 'new-generation', toSessionId: current.sessionId, toGeneration: current.generation },
  ])
  expect(deliveries.filter(d => d.target === parent.sessionId)).toEqual([])
})

it('G2: recovers a confirmed delegation lost before ledger write and never reopens it after settlement', async () => {
  openMail(false)
  await transport.send({
    from: binding('root'), toSeatId: 'X', turn: 1, senderSeq: 4,
    deliveryId: 'root-assignment', text: 'task A', mode: 'steer',
  })
  transport.onConfirmed(() => { throw new Error('power lost after direct confirmation') })
  await expect(transport.send({
    from: binding('X'), toSeatId: 'author', turn: 1, senderSeq: 14,
    deliveryId: 'child-assignment', text: 'task A implementation', mode: 'steer',
  })).rejects.toThrow('power lost after direct confirmation')

  const ledgerPath = join(dir, 'delegations-' + federationDigest(runId) + '.json')
  const ledger = () => readFile(ledgerPath, 'utf8').then(JSON.parse)
  expect((await transport.confirmedChildReceipts(runId)).map(r => r.deliveryId)).toEqual(['root-assignment', 'child-assignment'])
  expect(existsSync(ledgerPath)).toBe(false)

  const inbound = (seatId: string) => deliveries.findLast(d => d.target === sid(seatId))!.msg
  const finish = (seatId: string, n: number, input: UserMessage, body: string) => {
    const history = turn(n, body)
    history[1] = event('user/message', n * 10 + 1, input)
    return settlement.settle(binding(seatId), log(sid(seatId)), history, end(n, n * 10 + 8))
  }
  const chiefDeliveries = () => deliveries.filter(d => d.target === sid('root'))
  await restartMail()
  expect(await finish('X', 1, inbound('X'), 'waiting')).toMatchObject({ action: 'silent', status: 'confirmed' })
  expect(chiefDeliveries()).toHaveLength(0)
  const recovered = await ledger()
  expect(recovered.edges).toHaveLength(2)
  expect(recovered).toMatchObject({
    edges: expect.arrayContaining([{ id: 'root-assignment' }, { id: 'child-assignment' }].map(edge => expect.objectContaining(edge))),
    closedIds: [],
  })

  expect(await finish('author', 1, inbound('author'), 'implemented')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(inbound('X').source).toMatchObject({ deliveryKind: 'settlement', senderSeatId: 'author' })
  expect(await ledger()).toMatchObject({ edges: [{ id: 'root-assignment' }], closedIds: ['child-assignment'] })
  const childReport = inbound('X')
  expect(await finish('X', 2, childReport, 'task A delivered')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(chiefDeliveries()).toHaveLength(1)

  const closed = { edges: [], closedIds: ['child-assignment', 'root-assignment'] }
  expect(await ledger()).toEqual(closed)
  await restartMail()
  expect(await finish('X', 2, childReport, 'task A delivered')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(chiefDeliveries()).toHaveLength(1)
  expect(await ledger()).toEqual(closed)
})

it('G2: preserves an open assignment when a confirmed escalation question is replayed', async () => {
  openMail(false)
  await transport.send({
    from: binding('X'), toSeatId: 'author', turn: 1, senderSeq: 4,
    deliveryId: 'assignment', text: 'Implement this', mode: 'steer',
  })
  transport.onConfirmed(() => { throw new Error('power lost after question confirmation') })
  await expect(transport.send({
    from: binding('author'), toSeatId: 'X', turn: 1, senderSeq: 14,
    deliveryId: 'question', text: 'Which variant?', mode: 'steer', intent: 'question', urgent: true,
  })).rejects.toThrow('power lost after question confirmation')
  const ledgerPath = join(dir, 'delegations-' + federationDigest(runId) + '.json')
  expect(existsSync(ledgerPath)).toBe(false)
  expect(deliveries.at(-1)?.msg.source).toMatchObject({ intent: 'question', urgent: true, deliveryMode: 'steer' })

  await restartMail()
  expect(await settlement.activeDelegationsOf(runId, binding('X')))
    .toMatchObject([{ id: 'assignment', toSeatId: 'author' }])
  expect(await readFile(ledgerPath, 'utf8').then(JSON.parse)).toMatchObject({ closedIds: [] })
  expect(await settlement.settle(binding('author'), log(sid('author')), turn(1, 'Which variant?'), end(1, 18)))
    .toMatchObject({ action: 'silent', status: 'confirmed' })
  expect(deliveries.filter(d => d.target === sid('X'))).toHaveLength(1)
  await restartMail()
  expect(await settlement.activeDelegationsOf(runId, binding('X'))).toMatchObject([{ id: 'assignment' }])
  expect(await settlement.settle(binding('author'), log(sid('author')), turn(2, 'Delivered'), end(2, 28)))
    .toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(await settlement.activeDelegationsOf(runId, binding('X'))).toEqual([])
  expect(deliveries.filter(d => d.target === sid('X'))).toHaveLength(2)
})

it.each(['direct report', 'legacy direct', 'legacy settlement'] as const)(
  'rebuilds only assignments confirmed after a previous %s from the child',
  async kind => {
    openMail(false)
    const move = (from: string, to: string, deliveryId: string, senderSeq: number) => transport.send({
      from: binding(from), toSeatId: to, deliveryId, senderSeq, turn: 1, text: deliveryId, mode: 'steer',
      intent: from === 'author' ? 'report' : 'assign',
    })
    await move('X', 'author', 'old-delegation', 900)
    if (kind !== 'legacy settlement') await move('author', 'X', 'completed-old-delegation', 9)
    else await transport.sendSettlements([{
      from: binding('author'), toSeatId: 'X', parent: binding('X'),
      deliveryId: 'completed-old-delegation', senderSeq: 9, turn: 1, text: 'completed', mode: 'followup',
    }])
    await move('X', 'author', 'new-delegation', 901)
    if (kind === 'legacy direct') {
      const deliveriesPath = join(dir, 'deliveries-' + federationDigest(runId) + '.json')
      const rows = JSON.parse(await readFile(deliveriesPath, 'utf8'))
      for (const row of rows) delete row.intent
      await writeFile(deliveriesPath, JSON.stringify(rows))
    }
    await restartMail()
    expect(await settlement.settle(binding('X'), log(sid('X')), turn(), end(1, 18)))
      .toMatchObject({ action: 'silent', status: 'confirmed' })
    const path = join(dir, 'delegations-' + federationDigest(runId) + '.json')
    expect(await readFile(path, 'utf8').then(JSON.parse)).toMatchObject({
      edges: [{ id: 'new-delegation' }], closedIds: ['old-delegation'],
    })
  },
)

it('uses durable confirmation order when opposite-direction receipts flush out of reservation order', async () => {
  openMail(false)
  const send = (from: string, to: string, deliveryId: string) => transport.send({
    from: binding(from), toSeatId: to, deliveryId, senderSeq: 4, turn: 1, text: deliveryId, mode: 'steer',
    intent: from === 'author' ? 'report' : 'assign',
  })
  await send('X', 'author', 'prior assignment')
  const reserved = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  flushRecipient.mockImplementationOnce(async () => {
    reserved.resolve()
    await release.promise
    return true
  })
  const pending = send('X', 'author', 'new assignment')
  try {
    await reserved.promise
    expect((await send('author', 'X', 'prior result')).status).toBe('confirmed')
  } finally {
    release.resolve()
    await pending
  }
  await restartMail()
  expect(await settlement.settle(binding('X'), log(sid('X')), turn(), end(1, 18)))
    .toMatchObject({ action: 'silent', status: 'confirmed' })
  const path = join(dir, 'delegations-' + federationDigest(runId) + '.json')
  expect(await readFile(path, 'utf8').then(JSON.parse)).toMatchObject({
    edges: [{ id: 'new assignment' }], closedIds: ['prior assignment'],
  })
})

it('G3: private native children, ordinary forks and inherited or repaired turns cannot settle to the parent', async () => {
  const child = 'private-oneshot',
    fork = 'ordinary-fork',
    root = sid('author')
  for (const id of [child, fork, root])
    for (const e of turn(1, 'private inherited answer')) append(id, e)
  expect(await replay('author', 0, log(child, 0, 'subagent'))).toEqual([])
  expect(await replay('author', 0, log(fork))).toEqual([])
  // A reserved-looking session with native-subagent provenance still grants no settlement authority.
  expect(await replay('author', 0, log(root, 0, 'subagent'))).toEqual([])
  const firstOwn = events(root).length
  const repaired = turn(2, 'fork repair')
  repaired[3] = end(2, 28, 'forked')
  for (const e of repaired) append(root, e)
  expect(await replay('author', firstOwn)).toEqual([])
  expect(deliveries).toHaveLength(0)
  for (const e of turn(3, 'real work')) append(root, e)
  expect(await replay('author', firstOwn)).toEqual([])
  expect(deliveries).toHaveLength(1)
  expect(JSON.stringify(deliveries[0].msg.content)).toContain('real work')
  expect(JSON.stringify(deliveries[0])).not.toMatch(/fork repair|private inherited/)
})

it('G4: a peer-only handoff is quiet; a separate final deliverable in the next turn wakes the supervisor', async () => {
  for (const n of [1, 2]) {
    const note = 'handoff ' + n,
      history = turn(n, n === 1 ? note : 'independent output')
    await transport.send({
      from: binding('author'),
      toSeatId: 'peer',
      senderSeq: n * 10 + 4,
      turn: n,
      deliveryId: 'peer-' + n,
      text: note,
      mode: 'steer',
      intent: 'handoff',
    })
    for (const e of history) append(sid('author'), e)
    expect(await replay()).toEqual([])
  }
  const parent = deliveries.filter((d) => d.target === sid('X'))
  expect(parent.map((d) => d.mode)).toEqual(['inject', 'followup'])
  expect(JSON.stringify(parent[1].msg.content)).toContain('independent output')
})

it('G5: moving between managers with identical guidance replaces ownership; an empty manager withdraws the old brief', async () => {
  const createBrief = (owner: string) =>
    coordinator.briefs.attachOrMoveBrief({
      runId,
      briefId: 'guide-' + owner,
      targetSeatId: owner,
      targetDirectChildCount: 1,
      teamBusy: false,
      expectedHash: null,
      expectedBindingRevision: null,
    })
  for (const owner of ['X', 'Y']) {
    const b = await createBrief(owner)
    await coordinator.briefs.saveScopedBrief({
      runId,
      briefId: b.briefId,
      expectedHash: b.hash,
      expectedBindingRevision: b.bindingRevision,
      text: 'identical policy',
      updatedBy: 'user',
    })
  }
  const plan = async (cursor: BriefCursor | null) => {
    const seat = store.read(runId).seats.find((s) => s.seatId === 'author')!
    return (
      await coordinator.briefs.planDeliveries(runId, [
        {
          seatId: seat.seatId,
          seatGeneration: seat.currentGeneration,
          parentSeatId: seat.parentSeatId,
          cursor,
        },
      ])
    )[0]
  }
  const move = async (target: string) => {
    const draft = tree()
    draft.seats.find((s) => s.seatId === 'author')!.parentSeatId = target
    await coordinator.commitReorg(runId, {
      draft,
      operationId: 'transfer-' + target,
      expectedTopologyRevision: store.read(runId).run!.topologyRevision,
    })
  }
  const first = await plan(null)
  expect(first.notices).toEqual([{ kind: 'load', briefId: 'guide-X', text: 'identical policy' }])
  await move('Y')
  const second = await plan(first.cursor)
  expect(second.notices).toEqual([
    { kind: 'withdraw', briefId: 'guide-X' },
    { kind: 'load', briefId: 'guide-Y', text: 'identical policy' },
  ])
  await move('Z')
  await createBrief('Z')
  const third = await plan(second.cursor)
  expect(third.notices).toEqual([{ kind: 'withdraw', briefId: 'guide-Y' }])
  expect((await plan(third.cursor)).notices).toEqual([])
})

it('G6: an active schedule crosses a seat reset once, even on restart after the final archive lost its acknowledgment', async () => {
  const original = await schedule('daily'),
    old = sid('X')
  const occurrence = {
    runId,
    scheduleId: 'daily',
    occurrenceId: 'before',
    bindingRevision: original.bindingRevision,
    targetSessionId: old,
  }
  const before = await coordinator.schedules.recordOccurrence(occurrence)
  const edit = vi.spyOn(host.scheduleAdapter, 'editTarget')
  archive.mockImplementationOnce(async (id) => {
    expect(catalog.get('daily')!.targetSessionId).not.toBe(id)
    throw new Error('archive acknowledgment lost')
  })
  await expect(coordinator.resetFederatedSeat(runId, 'X', 'renew')).rejects.toThrow(
    'archive acknowledgment lost',
  )
  await restartMail()
  coordinator = new FederationCoordinator(dir, store, host)
  await coordinator.recover(runId)
  await coordinator.resetFederatedSeat(runId, 'X', 'renew')
  const current = binding('X')
  expect(current.generation).toBe(2)
  expect(current.sessionId).not.toBe(old)
  expect(edit).toHaveBeenCalledTimes(1)
  expect([...catalog.values()]).toEqual([
    { status: 'active', targetSessionId: current.sessionId, updatedAt: '2' },
  ])
  expect(await coordinator.schedules.list(runId)).toMatchObject([
    { scheduleId: 'daily', targetSessionId: current.sessionId, bindingRevision: 2 },
  ])
  expect(await coordinator.schedules.recordOccurrence(occurrence)).toEqual(before)
  const after = {
    ...occurrence,
    occurrenceId: 'after',
    bindingRevision: 2,
    targetSessionId: current.sessionId,
  }
  const receipt = await coordinator.schedules.recordOccurrence(after)
  expect(await coordinator.schedules.recordOccurrence(after)).toEqual(receipt)
  await expect(
    coordinator.schedules.recordOccurrence({ ...occurrence, occurrenceId: 'after' }),
  ).rejects.toThrow(/identity conflict/)
})

it('G7: a two-schedule reorganization identifies the conflicted item and permits CAS compensation of the applied item', async () => {
  const moves = ['one', 'two'].map((scheduleId) => ({
    scheduleId,
    fromSeatId: 'X',
    toSeatId: 'Y',
    expectedBindingRevision: 1,
  }))
  for (const { scheduleId } of moves) await schedule(scheduleId)
  const rebind = vi.spyOn(coordinator.schedules, 'rebindSchedule')
  const edit = host.scheduleAdapter.editTarget
  vi.spyOn(host.scheduleAdapter, 'editTarget').mockImplementation(async (id, to, version) => {
    if (id === 'two') catalog.get(id)!.updatedAt = '9'
    return edit(id, to, version)
  })
  await expect(
    coordinator.commitReorg(runId, {
      operationId: 'batch',
      expectedTopologyRevision: 1,
      draft: tree(),
      schedules: moves,
    }),
  ).rejects.toThrow(/schedule_conflict two/)
  expect(await coordinator.schedules.list(runId)).toMatchObject([
    { scheduleId: 'one', ownerSeatId: 'Y', bindingRevision: 2 },
    { scheduleId: 'two', ownerSeatId: 'X', bindingRevision: 1 },
  ])
  const applied = rebind.mock.calls[0][0]
  await expect(
    coordinator.schedules.rebindSchedule({
      ...applied,
      operationId: 'stale',
      fromSeatId: 'Y',
      toSeatId: 'Z',
    }),
  ).rejects.toThrow(/revision/i)
  const undone = await coordinator.schedules.undoRebind(applied)
  expect(undone.binding).toMatchObject({ scheduleId: 'one', ownerSeatId: 'X', bindingRevision: 3 })
  expect(await coordinator.schedules.undoRebind(applied)).toEqual(undone)
  expect([...catalog.entries()]).toEqual([
    ['one', { status: 'active', targetSessionId: sid('X'), updatedAt: '3' }],
    ['two', { status: 'active', targetSessionId: sid('X'), updatedAt: '9' }],
  ])
})

it('G8: a hidden prerequisite blocks a visible chain without exposing its ID, title or owner on read or claim', async () => {
  const tasks = coordinator.tasks
  await tasks.createTask(
    runId,
    {
      taskId: 'secret-id',
      title: 'sealed title',
      ownerSeatId: 'private',
      assignedBySeatId: 'Y',
      blockedBy: [],
    },
    0,
  )
  await tasks.createTask(
    runId,
    {
      taskId: 'review',
      title: 'Review',
      ownerSeatId: 'peer',
      assignedBySeatId: 'X',
      blockedBy: ['secret-id'],
    },
    1,
  )
  await tasks.createTask(
    runId,
    {
      taskId: 'publish',
      title: 'Publish',
      ownerSeatId: 'author',
      assignedBySeatId: 'X',
      blockedBy: ['review'],
    },
    2,
  )
  const local = projectNeighborhood(store.read(runId).seats, 'author')
  const visible = new Set([...local.children, ...local.siblings, local.parent!].map((n) => n.seatId))
  const read = () => tasks.projectTasksForSeat(runId, 'author', visible)
  const initial = await read()
  expect(initial.tasks).toMatchObject([
    { taskId: 'review', externalBlocked: true, ready: false, blockedBy: [] },
    { taskId: 'publish', externalBlocked: true, ready: false, blockedBy: ['review'] },
  ])
  expect(JSON.stringify(initial)).not.toMatch(/secret-id|sealed title|private/)
  const claim = tasks.transition(runId, 'publish', 'author', 'in_progress', initial.revision)
  await expect(claim).rejects.toThrow(/not ready/i)
  await expect(claim).rejects.not.toThrow(/secret-id|sealed title|private/)
  expect(await read()).toEqual(initial)
  await tasks.transition(runId, 'secret-id', 'private', 'in_progress', 3)
  await tasks.transition(runId, 'secret-id', 'private', 'completed', 4)
  await tasks.transition(runId, 'review', 'peer', 'in_progress', 5)
  await tasks.transition(runId, 'review', 'peer', 'completed', 6)
  expect((await read()).tasks.at(-1)).toMatchObject({ ready: true, externalBlocked: false })
  await tasks.transition(runId, 'publish', 'author', 'in_progress', 7)
})

it('shutdown waits for a delayed observation, active disk flush and another turn admitted while draining', async () => {
  const cutReady = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  for (const e of turn()) append(sid('author'), e)
  const scope = {
    on: () => () => {},
    sessionQuery: {
      observeSession: async () => {
        await cutReady.promise
        return cut(sid('author'))
      },
    },
  } as unknown as Context
  flushRecipient.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return true
  })
  const observe = settlement.bind(scope, binding('author'), log(sid('author')), (e) => {
    throw e
  })
  let finished = false
  const cleanup = settlement.flush().then(() => {
    finished = true
  })
  try {
    cutReady.resolve()
    await entered.promise
    expect(finished).toBe(false)
    const late = settlement.settle(binding('author'), log(sid('author')), turn(2), end(2, 28))
    release.resolve()
    await cleanup
    expect(deliveries.map((d) => d.mode)).toEqual(['followup', 'followup'])
    const records = JSON.parse(
      await readFile(join(dir, 'settlements-' + federationDigest(runId) + '.json'), 'utf8'),
    )
    expect(records.map((r: { status: string }) => r.status)).toEqual(['confirmed', 'confirmed'])
    expect((await readdir(dir)).filter((p) => p.endsWith('.lock') || p.endsWith('.tmp'))).toEqual([])
    await Promise.all([observe, late])
  } finally {
    cutReady.resolve()
    release.resolve()
  }
})

it('keeps seven concurrent targets out of the eighth target’s slow flush', async () => {
  const slowEntered = Promise.withResolvers<void>()
  const fastFinished = Promise.withResolvers<void>()
  let slowFinished = false
  const accepted = vi.fn(async () => new Set<string>())
  const targets = Array.from({ length: 8 }, (_, i) => ({
    ...store.read(runId).seats.find(s => s.seatId === 'X')!, seatId: 'target-' + i, currentSessionId: 'target-' + i,
  }))
  const snapshot = store.read(runId)
  const bus = new FederationTransport({ read: () => ({ ...snapshot, seats: [...snapshot.seats, ...targets] }) }, dir, {
    async resolveAgent(id) {
      return {
        accepted, enqueue: vi.fn(),
        async flush() {
          if (id === 'target-0') {
            slowEntered.resolve()
            const minimumDelay = new Promise<void>(resolve => setTimeout(resolve, 200))
            await Promise.all([minimumDelay, fastFinished.promise])
          }
          return true
        },
      }
    },
  })
  const sends = targets.map((target, i) => bus.send({
    from: binding('root'), toSeatId: target.seatId, turn: 1, senderSeq: i, deliveryId: target.seatId,
    text: 'work for ' + target.seatId, mode: 'steer',
  }))
  void sends[0].then(() => { slowFinished = true }, () => {})
  const fast = Promise.all(sends.slice(1))
  const fastSettled = vi.fn()
  void fast.then(fastSettled, fastSettled)
  try {
    await slowEntered.promise
    await vi.waitFor(() => expect(fastSettled).toHaveBeenCalled())
    expect((await fast).every(r => r.status === 'confirmed')).toBe(true)
    expect(slowFinished).toBe(false)
    expect(accepted).not.toHaveBeenCalled()
  } finally {
    fastFinished.resolve()
    await Promise.allSettled(sends)
  }
  expect((await sends[0]).status).toBe('confirmed')
})

it('scans acceptance only to recover an ambiguous receipt, never for fresh deliveries', async () => {
  const ids = new Set<string>()
  const accepted = vi.fn(async () => ids)
  const enqueue = vi.fn((_mode, msg: UserMessage) => {
    if ('federationKey' in msg.source) ids.add(String(msg.source.federationKey))
  })
  const flush = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true)
  const bus = new FederationTransport(store, dir, { async resolveAgent() { return { accepted, enqueue, flush } } })
  const message = { from: binding('author'), toSeatId: 'X', turn: 1, senderSeq: 4, deliveryId: 'ambiguous',
    text: 'work', mode: 'steer' as const }
  expect((await bus.send(message)).status).toBe('unconfirmed')
  expect(accepted).not.toHaveBeenCalled()
  expect((await bus.send(message)).status).toBe('confirmed')
  expect(accepted).toHaveBeenCalledTimes(1)
  expect(enqueue).toHaveBeenCalledTimes(1)
  await bus.send({ ...message, deliveryId: 'fresh' })
  await bus.send(message)
  expect(accepted).toHaveBeenCalledTimes(1)
  expect(enqueue).toHaveBeenCalledTimes(2)
})

it('C/D recovers immediately after SIGKILL leaves coordinator, brief and schedule locks', async () => {
  const paths = [join(dir, 'coordinator-' + runId + '.json'), join(dir, 'briefs', runId), join(dir, 'schedule-bindings.json')]
  const writer = spawn(process.execPath, ['-e', `
    const lock = require('proper-lockfile')
    void (async () => {
      for (const path of process.argv.slice(1)) await lock.lock(path, { realpath: false })
      process.send('ready')
      setInterval(() => {}, 1000)
    })()
  `, ...paths], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exit = once(writer, 'exit')
  try {
    expect(await Promise.race([once(writer, 'message'), exit])).toEqual(['ready', undefined])
    expect(paths.every(path => existsSync(path + '.lock'))).toBe(true)
  } finally {
    writer.kill('SIGKILL')
    await exit
  }
  await Promise.all([coordinator.recover(runId), coordinator.schedules.list(runId)])
  expect(paths.filter(path => existsSync(path + '.lock'))).toEqual([])
}, 25_000)
