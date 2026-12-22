import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import { FederationSettlement } from '../src/host/federation/settlement.js'
import { FederationTransport, ReportNotReady, federationDigest, rootBinding, type DeliveryMode, type MessageIntent } from '../src/host/federation/transport.js'

const run: FederatedRun = { runId: 'fan-in', leaderSeatId: 'parent', engine: 'federated-roots-v1', maxDepth: null, topologyRevision: 1, updatedAt: '' }
const seat = (seatId: string, parentSeatId: string | null): FederatedSeat => ({
  runId: run.runId, seatId, parentSeatId, currentSessionId: seatId, currentGeneration: 1,
  displayName: seatId, roleId: null, status: 'active', tenure: 1, updatedAt: '',
})
let directory: string
let seats: FederatedSeat[]
let transport: FederationTransport
let settlement: FederationSettlement
let deliveries: { sessionId: string; mode: DeliveryMode; message: UserMessage }[]
let failedFlush: string | undefined
let buffered: Set<string>
let parentRunning = false
let beforeResolve: ((sessionId: string) => Promise<void>) | undefined

function restart() {
  transport = new FederationTransport({ read: () => ({ run, seats }) }, directory, {
    async resolveAgent(sessionId) {
      await beforeResolve?.(sessionId)
      return {
        accepted: async () => new Set(deliveries.filter(row => row.sessionId === sessionId)
          .flatMap(({ message: { source } }) => 'federationKey' in source ? [String(source.federationKey)] : [])),
        enqueue: (mode, message) => {
          deliveries.push({ sessionId, mode, message })
          if (mode === 'inject' && 'deliveryKind' in message.source && (message.source.deliveryKind === 'settlement' ||
            (message.source.deliveryKind === 'direct' && 'intent' in message.source && message.source.intent === 'report' &&
              'relation' in message.source && message.source.relation === 'parent')))
            buffered.add(sessionId)
          if (mode !== 'inject') buffered.delete(sessionId)
        },
        hasBufferedSettlements: () => buffered.has(sessionId),
        isRunning: () => sessionId === 'parent' && parentRunning,
        async flush() {
          if (failedFlush !== sessionId) return true
          failedFlush = undefined
          return false
        },
      }
    },
  })
  settlement = new FederationSettlement(transport)
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'federation-fan-in-'))
  seats = [seat('parent', null), ...['a', 'b', 'c', 'd', 'peer'].map(id => seat(id, 'parent'))]
  deliveries = []
  buffered = new Set()
  failedFlush = undefined
  beforeResolve = undefined
  parentRunning = false
  restart()
})
afterEach(async () => {
  await settlement.flush()
  await rm(directory, { recursive: true, force: true })
})

const binding = (id: string) => rootBinding(seats.find(seat => seat.seatId === id)!)
const send = (from: string, to: string, deliveryId: string, text = deliveryId, intent?: MessageIntent) => transport.send({
  from: binding(from), toSeatId: to, deliveryId, text, intent, mode: 'steer', senderSeq: 4, turn: 1,
})
function settle(id: string, kind = 'completed', body = 'final result', turn = 1, extra: SessionEvent[] = []) {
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
const parentModes = () => deliveries.filter(row => row.sessionId === 'parent').map(row => row.mode)
const ledger = (kind: string) => readFile(join(directory, kind + '-' + federationDigest(run.runId) + '.json'), 'utf8').then(JSON.parse)

it('buffers three reports durably and wakes the recipient once after all four children finish', async () => {
  const ids = ['a', 'b', 'c', 'd']
  for (const id of ids) await send('parent', id, 'assign-' + id)
  for (const id of ['a', 'b', 'c']) await settle(id, 'completed', 'done-' + id)
  expect(parentModes()).toEqual([])
  expect((await ledger('delegations')).stagedReports).toHaveLength(3)
  await settle('d', 'completed', 'done-d')
  expect(parentModes()).toEqual(['followup'])
  const packedText = JSON.stringify(deliveries.at(-1)!.message.content)
  for (const id of ids) expect(packedText).toContain('done-' + id)
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it('wakes immediately for an exception but buffers an explicit report while sibling work is open', async () => {
  for (const id of ['a', 'b', 'c']) await send('parent', id, 'assign-' + id)
  expect(await settle('a', 'error')).toMatchObject({ deliveryMode: 'wake', urgent: true })
  expect(parentModes()).toEqual(['followup'])
  await send('b', 'parent', 'direct report', 'delivered', 'report')
  expect(parentModes()).toEqual(['followup'])
  expect(await ledger('delegations')).toMatchObject({
    edges: [{ id: 'assign-c' }],
    stagedReports: [expect.objectContaining({ id: 'direct report', from: expect.objectContaining({ seatId: 'b' }) })],
  })
})

it('transfers a quiet handoff across siblings and survives restart before the new owner reports', async () => {
  await send('parent', 'a', 'assign-a')
  await send('a', 'peer', 'handoff', 'please take over', 'handoff')
  expect(await settle('a', 'completed', 'please take over')).toMatchObject({
    action: 'silent', status: 'confirmed', transfer: { id: 'handoff', to: { seatId: 'peer' } },
  })
  expect(parentModes()).toEqual([])
  expect((await ledger('delegations')).stagedReports).toHaveLength(1)
  restart()
  expect(await settle('peer', 'completed', 'peer finished')).toMatchObject({ status: 'confirmed' })
  expect(parentModes()).toEqual(['followup'])
  expect(JSON.stringify(deliveries.at(-1)!.message.content)).toContain('peer finished')
  expect(await ledger('delegations')).toMatchObject({ edges: [], closedIds: expect.arrayContaining(['assign-a', 'handoff']) })
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it('releases already buffered work when a peer finishes before the sender closes its handoff', async () => {
  await send('parent', 'a', 'assign-a')
  await send('a', 'peer', 'handoff', 'please take over', 'handoff')
  expect(await settle('peer', 'completed', 'peer early')).toMatchObject({ status: 'confirmed' })
  expect(parentModes()).toEqual([])
  expect(await settle('a', 'completed', 'please take over')).toMatchObject({ action: 'silent', status: 'confirmed' })
  await settlement.flush()
  expect(parentModes()).toEqual(['followup'])
  expect(JSON.stringify(deliveries.at(-1)!.message.content)).toContain('peer early')
  expect(await ledger('delegations')).toMatchObject({ edges: [] })
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it.each(['removed', 'reset'])('releases a buffered report once when the last child is %s', async change => {
  await send('parent', 'a', 'assign-a')
  await send('parent', 'b', 'assign-b')
  expect(await settle('a', 'completed', 'a finished')).toMatchObject({ status: 'confirmed' })
  expect(parentModes()).toEqual([])
  expect((await ledger('delegations')).stagedReports).toHaveLength(1)
  const child = seats.find(row => row.seatId === 'b')!
  if (change === 'removed') child.status = 'archived'
  else child.currentGeneration++
  await settlement.reconcile(run.runId)
  await settlement.reconcile(run.runId)
  expect(parentModes()).toEqual(['followup'])
  expect(JSON.stringify(deliveries.at(-1)!.message.content)).toContain('a finished')
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it('replays a failed wave flush from host stagedReports after restart without losing or duplicating reports', async () => {
  await send('parent', 'a', 'assign-a')
  await send('parent', 'b', 'assign-b')
  expect(await settle('a', 'completed', 'result-a')).toMatchObject({ status: 'confirmed' })
  expect((await ledger('delegations')).stagedReports).toHaveLength(1)
  failedFlush = 'parent'
  expect(await settle('b', 'completed', 'result-b')).toMatchObject({ status: 'pending' })
  // Simulate crash where the unflushed wave message never reached parent's session log on disk.
  deliveries.pop()
  // Both staged reports remain safely persisted in delegations ledger after failed wave flush.
  expect((await ledger('delegations')).stagedReports).toHaveLength(2)
  restart()
  await settlement.reconcile(run.runId)
  await settlement.reconcile(run.runId)
  expect(parentModes()).toEqual(['followup'])
  const packed = JSON.stringify(deliveries.at(-1)!.message.content)
  expect(packed).toContain('result-a')
  expect(packed).toContain('result-b')
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})


it('deduplicates an already-accepted wave flush when crashing before stagedReports cleanup', async () => {
  await send('parent', 'a', 'assign-a')
  await send('parent', 'b', 'assign-b')
  expect(await settle('a', 'completed', 'result-a')).toMatchObject({ status: 'confirmed' })
  failedFlush = 'parent'
  expect(await settle('b', 'completed', 'result-b')).toMatchObject({ status: 'pending' })
  // Simulate the message having reached the parent log durably before the crash while stagedReports still holds [a, b].
  restart()
  await settlement.reconcile(run.runId)
  expect(parentModes()).toEqual(['followup'])
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})


it('delivers an upward question immediately, then includes the later result in fan-in', async () => {
  await send('parent', 'a', 'assign-a')
  await send('parent', 'b', 'assign-b')
  await send('a', 'parent', 'needs-decision', 'Which format?', 'question')
  expect(parentModes()).toEqual(['steer'])
  expect(await settle('a', 'completed', '')).toMatchObject({
    action: 'silent', status: 'confirmed', reference: 'needs-decision', closedDelegations: [],
  })
  expect(parentModes()).toEqual(['steer'])
  expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).map(edge => edge.id))
    .toEqual(['assign-a', 'assign-b'])
  await send('parent', 'a', 'advice', 'Use JSON.', 'question')
  expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).map(edge => edge.id))
    .toEqual(['assign-a', 'assign-b', 'advice'])
  expect(await settle('a', 'completed', 'JSON delivered.', 2)).toMatchObject({
    status: 'confirmed', closedDelegations: ['assign-a', 'advice'],
  })
  expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).map(edge => edge.id)).toEqual(['assign-b'])
  expect(parentModes()).toEqual(['steer'])
  expect((await ledger('delegations')).stagedReports).toHaveLength(1)
  expect(await settle('b', 'completed', 'B delivered.')).toMatchObject({ status: 'confirmed' })
  expect(parentModes()).toEqual(['steer', 'followup'])
  const packed = JSON.stringify(deliveries.at(-1)!.message.content)
  expect(packed).toContain('JSON delivered.')
  expect(packed).toContain('B delivered.')
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toEqual([])
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it('keeps the new assignment open when a peer asks a question during an upward clarification (B02)', async () => {
  await send('parent', 'a', 'record-contract')
  await send('a', 'parent', 'blocked', 'Which fingerprint is valid?', 'question')
  expect(await settle('a', 'completed', 'Which fingerprint is valid?')).toMatchObject({ action: 'silent' })
  await send('parent', 'a', 'new-contract', 'Check the signature.', 'assign')
  await send('peer', 'a', 'peer-question', 'Does the fixture match?', 'question')
  expect(await settle('a', 'completed', 'Confirmed, signature still pending.', 2))
    .toMatchObject({ action: 'silent', status: 'confirmed', text: '' })
  expect(parentModes()).toEqual(['steer'])
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent')))
    .toMatchObject([{ id: 'record-contract' }, { id: 'new-contract' }])
  await send('parent', 'a', 'advice', 'Use the short fingerprint.', 'question')
  expect(await settle('a', 'completed', 'Contract signed.', 3))
    .toMatchObject({ action: 'wake', closedDelegations: ['record-contract', 'new-contract', 'advice'] })
  expect(parentModes()).toEqual(['steer', 'followup'])
})

it('opens downward questions and handoffs live and after replay, keeping the sender waiting for its child', async () => {
  seats.push(seat('lead', null))
  seats.find(row => row.seatId === 'parent')!.parentSeatId = 'lead'
  await send('lead', 'parent', 'supervisor-work')
  await send('parent', 'a', 'follow-up', 'Please check the format.', 'question')
  await send('parent', 'a', 'handoff', 'Take over this part.', 'handoff')
  await send('parent', 'a', 'historical')
  const activeIds = async () => (await settlement.activeDelegationsOf(run.runId, binding('parent')))
    .map(edge => edge.id).sort()
  const expected = ['follow-up', 'handoff', 'historical']
  expect(await activeIds()).toEqual(expected)

  // Force a cold reconstruction from delivery receipts, including one from before intent was stored.
  const receiptsFile = join(directory, 'deliveries-' + federationDigest(run.runId) + '.json')
  const receipts = await ledger('deliveries')
  delete receipts.find((row: { deliveryId: string }) => row.deliveryId === 'historical').intent
  await writeFile(receiptsFile, JSON.stringify(receipts))
  await rm(join(directory, 'delegations-' + federationDigest(run.runId) + '.json'))
  restart()
  expect(await activeIds()).toEqual(expected)
  expect(await settle('parent', 'completed', 'Waiting for the child.')).toMatchObject({ action: 'silent' })
  expect(deliveries.filter(row => row.sessionId === 'lead')).toEqual([])
  const report = await settle('a', 'completed', 'The child completed the revision.')
  expect(report?.closedDelegations?.toSorted()).toEqual(expected)
  expect(await activeIds()).toEqual([])
  expect(await settle('parent', 'completed', 'The revision is complete.', 2)).toMatchObject({ deliveryMode: 'wake' })
  expect(deliveries.filter(row => row.sessionId === 'lead').map(row => row.mode)).toEqual(['followup'])

  restart()
  expect(await activeIds()).toEqual([])
})

it('rejects a premature manager final across four levels and replays only the consolidated result', async () => {
  seats.push(seat('manager', 'a'), seat('leaf', 'manager'))
  await send('parent', 'a', 'project')
  await send('a', 'manager', 'work')
  await send('manager', 'leaf', 'detail')
  for (const [from, to] of [['manager', 'a'], ['a', 'parent']]) {
    await expect(send(from, to, 'partial-' + from, 'premature', 'report')).rejects.toBeInstanceOf(ReportNotReady)
    expect(await settle(from)).toMatchObject({ action: 'silent' })
  }
  expect(deliveries).toHaveLength(3)
  expect(await ledger('deliveries')).toHaveLength(3)
  await rm(join(directory, 'delegations-' + federationDigest(run.runId) + '.json'))
  restart()
  expect((await settlement.openSubtreeOf(binding('parent'))).edgeIds).toEqual(new Set(['project', 'work', 'detail']))
  await expect(send('manager', 'a', 'still-early', 'partial', 'report')).rejects.toBeInstanceOf(ReportNotReady)
  await settle('leaf')
  await settle('manager', 'completed', 'Verified detail', 2)
  expect(await settle('a', 'completed', 'Full delivery', 2)).toMatchObject({ deliveryMode: 'wake' })
  restart()
  await settle('a', 'completed', 'Full delivery', 2)
  expect(parentModes()).toEqual(['followup'])
  expect((await settlement.openSubtreeOf(binding('parent'))).edgeIds.size).toBe(0)
})

it('guards concurrent delegation and reporting even before the child receipt is confirmed', async () => {
  seats.push(seat('leaf', 'a'))
  await send('parent', 'a', 'project')
  const release = Promise.withResolvers<void>()
  beforeResolve = async id => { if (id === 'leaf') await release.promise }
  const early = send('a', 'parent', 'early', 'not ready', 'report')
  const work = send('a', 'leaf', 'detail')
  try {
    await expect(early).rejects.toBeInstanceOf(ReportNotReady)
    expect(parentModes()).toEqual([])
  } finally { release.resolve(); await work }
  const [manager] = await Promise.all([settle('a'), settle('leaf')])
  expect(manager?.action).toBe('silent')
  expect(parentModes()).toEqual([])
  await settle('a', 'completed', 'Reviewed', 2)
  expect(parentModes()).toEqual(['followup'])
})

it.each(['direct', 'automatic'])('restores the delivery barrier before the last child splice (%s first)', async first => {
  seats.push(seat('leaf', 'a'))
  await send('parent', 'a', 'project')
  await send('a', 'leaf', 'detail')
  beforeResolve = async id => { if (id === 'a') throw new Error('before splice') }
  await expect(settle('leaf')).rejects.toThrow('before splice')
  beforeResolve = undefined
  restart()
  if (first === 'direct')
    await expect(send('a', 'parent', 'early', 'incomplete', 'report')).rejects.toBeInstanceOf(ReportNotReady)
  // The first automatic settlement after restart did not itself dispatch the child.
  const turn = first === 'direct' ? 1 : 2
  expect(await settle('a', 'completed', 'partial', turn)).toMatchObject({ action: 'silent', status: 'confirmed' })
  expect(parentModes()).toEqual([])
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toMatchObject([{ id: 'project' }])
  await settle('leaf')
  const final = () => settle('a', 'completed', 'Consolidated after recovery', turn + 1)
  expect(await final()).toMatchObject({ action: 'wake', status: 'confirmed', closedDelegations: ['project'] })
  await final()
  expect(parentModes()).toEqual(['followup'])
  expect(deliveries.at(-1)?.message.content).toMatchObject([{ text: expect.stringContaining('Consolidated after recovery') }])
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toEqual([])
})

it('admits a reviewed direct final, preserving confirmed retries even during a later assignment', async () => {
  seats.push(seat('leaf', 'a'))
  await send('parent', 'a', 'project')
  await send('a', 'leaf', 'detail')
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  beforeResolve = async id => { if (id === 'a') { held.resolve(); await release.promise } }
  const child = settle('leaf')
  try {
    await held.promise
    await expect(send('a', 'parent', 'early', 'in flight', 'report')).rejects.toBeInstanceOf(ReportNotReady)
  } finally { release.resolve(); await child }
  const report = () => send('a', 'parent', 'final', 'integrated', 'report')
  const receipt = await report()
  expect(await settle('a')).toMatchObject({ action: 'reference' })
  await send('parent', 'a', 'project-2')
  await send('a', 'leaf', 'detail-2')
  restart()
  expect(await report()).toEqual(receipt)
  expect(parentModes()).toEqual(['steer'])
  expect((await settlement.openSubtreeOf(binding('parent'))).edgeIds).toEqual(new Set(['project-2', 'detail-2']))
})

it('closes a delivery by an explicit upward report with no second send', async () => {
  await send('parent', 'a', 'assign-a')
  const receipt = await send('a', 'parent', 'delivered-a', 'The result is ready.', 'report')
  expect(receipt).toMatchObject({ intent: 'report', status: 'confirmed' })
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent'))).toEqual([])
  expect(await settle('a', 'completed', 'The result is ready.')).toMatchObject({
    action: 'reference', reference: 'delivered-a', status: 'confirmed',
  })
  expect(parentModes()).toEqual(['steer'])
})

it('does not transfer an assignment when its owner sent a sibling a question', async () => {
  await send('parent', 'a', 'assign-a')
  await send('a', 'peer', 'peer-question', 'Which input is current?', 'question')
  const peerResult = await settle('peer', 'completed', 'Use the newer one.')
  expect(peerResult).toMatchObject({ action: 'silent', status: 'confirmed', text: '' })
  expect(parentModes()).toEqual([])
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent')))
    .toEqual([{ id: 'assign-a', toSeatId: 'a', toSessionId: 'a', toGeneration: 1, toDisplayName: 'a' }])
  const result = await settle('a', 'completed', 'Which input is current?')
  expect(result).not.toHaveProperty('transfer')
  expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).some(edge => edge.toSeatId === 'peer')).toBe(false)
})

it('publishes exact delegation counts after disk commit, including zero from a move', async () => {
  const events: Array<{ runId: string; parentSessionId: string; remaining: number }> = []
  const durable: Promise<unknown>[] = []
  const disposeBroken = settlement.onDelegationsChanged(() => { throw new Error('broken observer') })
  const dispose = settlement.onDelegationsChanged(event => {
    events.push(event)
    durable.push(ledger('delegations').then(data => expect(data.edges).toHaveLength(event.remaining)))
  })
  const expectCount = async (remaining: number) => {
    expect(events.at(-1)).toEqual({ runId: run.runId, parentSessionId: 'parent', remaining })
    await durable.at(-1)
  }

  await send('parent', 'a', 'assign-a')
  await expectCount(1)
  await send('parent', 'b', 'assign-b')
  await expectCount(2)
  await settle('a')
  await expectCount(1)
  seats.find(row => row.seatId === 'b')!.displayName = 'Renamed operator'
  expect(await settlement.activeDelegationsOf(run.runId, binding('parent')))
    .toEqual([{ id: 'assign-b', toSeatId: 'b', toSessionId: 'b', toGeneration: 1, toDisplayName: 'Renamed operator' }])
  expect(await settlement.activeDelegationsOf(run.runId, { ...binding('parent'), generation: 0 })).toEqual([])
  await settle('b')
  await expectCount(0)
  await send('parent', 'c', 'assign-c')
  await expectCount(1)
  seats.find(row => row.seatId === 'c')!.parentSeatId = 'peer'
  await settlement.reconcile(run.runId)
  await expectCount(0)
  await settlement.reconcile(run.runId)
  expect(events.map(event => event.remaining)).toEqual([1, 2, 1, 0, 1, 0])
  dispose()
  disposeBroken()
  await send('parent', 'd', 'assign-d')
  expect(events).toHaveLength(6)
})


it('notifies zero only after the last settlement has reached the parent inbox', async () => {
  await send('parent', 'a', 'assign-a')
  parentRunning = true
  const resolving = Promise.withResolvers<void>()
  const allowEnqueue = Promise.withResolvers<void>()
  beforeResolve = async sessionId => {
    if (sessionId !== 'parent') return
    resolving.resolve()
    await allowEnqueue.promise
  }
  const zeroNotifications: DeliveryMode[][] = []
  settlement.onDelegationsChanged(event => {
    if (event.remaining === 0) zeroNotifications.push(parentModes())
  })

  const last = settle('a')
  try {
    await resolving.promise
    expect(await ledger('delegations')).toMatchObject({ edges: [] })
    expect(parentModes()).toEqual([])
    expect(zeroNotifications).toEqual([])
  } finally {
    allowEnqueue.resolve()
    await last
  }
  expect(zeroNotifications).toEqual([['followup']])
  expect(deliveries.at(-1)?.message.source).toMatchObject({ deliveryKind: 'settlement', deliveryMode: 'followup' })
})

it('supersedes a delayed zero notification when a new delegation commits before delivery', async () => {
  await send('parent', 'a', 'assign-a')
  const resolving = Promise.withResolvers<void>()
  const allowEnqueue = Promise.withResolvers<void>()
  beforeResolve = async sessionId => {
    if (sessionId !== 'parent') return
    resolving.resolve()
    await allowEnqueue.promise
  }
  const counts: number[] = []
  settlement.onDelegationsChanged(event => counts.push(event.remaining))
  const last = settle('a')
  try {
    await resolving.promise
    await send('parent', 'b', 'assign-b')
    expect(counts).toEqual([1])
  } finally {
    allowEnqueue.resolve()
    await last
  }
  expect(counts).toEqual([1])
  expect((await settlement.activeDelegationsOf(run.runId, binding('parent'))).map(edge => edge.id))
    .toEqual(['assign-b'])
})


it('releases a deferred count notification on retry if the first settlement never reached the inbox', async () => {
  await send('parent', 'a', 'assign-a')
  const counts: number[] = []
  settlement.onDelegationsChanged(event => counts.push(event.remaining))
  beforeResolve = async sessionId => {
    if (sessionId === 'parent') throw new Error('recipient startup failed before enqueue')
  }
  await expect(settle('a')).rejects.toThrow('recipient startup failed before enqueue')
  expect(counts).toEqual([])
  expect(parentModes()).toEqual([])

  beforeResolve = undefined
  expect(await settle('a')).toMatchObject({ status: 'confirmed' })
  expect(parentModes()).toEqual(['followup'])
  expect(counts).toEqual([0])
})

it('settles normally after the parent answers a question in the same turn', async () => {
  await send('parent', 'a', 'assign')
  await send('a', 'parent', 'q', 'why', 'question')
  await send('parent', 'a', 'reply', 'continue', 'question')
  await settle('a', 'completed', 'finished', 1, [
    { type: 'user/message', seq: 6, data: { source: deliveries.at(-1)!.message.source } } as SessionEvent,
  ])
  expect(parentModes()).toEqual(['steer', 'followup'])
  expect((await ledger('delegations')).edges).toHaveLength(0)
})

it.each([
  ['complete', '检查完成，已核实全部三项库存及履约条件。', '检查完成，已核实全部三项库存及履约条件。', true],
  ['progress', '正在检查', '检查完成，新结果为库存不足。', false],
])('preserves the wake and closes the edge after a legacy %s notice', async (_, text, body, folded) => {
  await send('parent', 'a', 'assign')
  // An older host already delivered this upward notice. Replay its durable receipt only.
  const rows = await ledger('deliveries')
  rows.push({ ...rows[0], from: binding('a'), to: binding('parent'), relation: 'parent', intent: 'notice',
    deliveryId: 'notice', textHash: federationDigest(text), requestedMode: 'inject', confirmationOrder: 2 })
  await writeFile(join(directory, 'deliveries-' + federationDigest(run.runId) + '.json'), JSON.stringify(rows))
  restart()
  await settle('a', 'completed', body, 1, [
    { type: 'tool/call', seq: 4, data: { name: 'send_message', callId: 'notice', arguments: JSON.stringify({ intent: 'notice', message: text }) } } as SessionEvent,
  ])
  expect(parentModes()).toEqual(['followup'])
  expect(JSON.stringify(deliveries.at(-1)!.message)).toContain(folded ? '已完成，详见本轮上行同步。' : body)
  expect((await ledger('delegations')).edges).toHaveLength(0)
})

it('wakes the parent if the last sibling closes after a direct report is staged in the host box', async () => {
  await send('parent', 'a', 'assign-a')
  await send('parent', 'b', 'assign-b')
  await send('b', 'parent', 'q-b', 'Need guidance?', 'question')
  await send('a', 'parent', 'report-a', 'A finished', 'report')
  expect(parentModes()).toEqual(['steer'])
  expect((await ledger('delegations')).stagedReports).toHaveLength(1)
  expect(await settle('b', 'completed', '')).toMatchObject({ action: 'silent', closedDelegations: [] })
  // Only retiring the waiting sibling can now close its edge without a report.
  seats = seats.filter(s => s.seatId !== 'b')
  await settlement.reconcile(run.runId)
  await settlement.flush()
  expect(parentModes()).toEqual(['steer', 'followup'])
  expect(deliveries.at(-1)!.message.source).toMatchObject({ reason: 'reconcile' })
  expect(JSON.stringify(deliveries.at(-1)!.message.content)).toContain('A finished')
  expect((await ledger('delegations')).edges).toHaveLength(0)
  expect((await ledger('delegations')).stagedReports).toBeUndefined()
})

it('silences mixed sibling+child turns without parent obligation while preserving all historical wake paths (v7.3.1)', async () => {
  seats = [seat('parent', null), seat('a', 'parent'), seat('peer', 'parent'), seat('child', 'a')]
  let schedules: { scheduleId: string; ownerSeatId: string; reportToParent: boolean; status: 'active' }[] = [
    { scheduleId: 'sched-report', ownerSeatId: 'a', reportToParent: true, status: 'active' },
    { scheduleId: 'sched-local', ownerSeatId: 'a', reportToParent: false, status: 'active' },
  ]
  settlement = new FederationSettlement(transport, { listSchedules: async () => schedules })

  // 1. C-clean Q@816: mixed {sibling question + child settlement} with !owesParent && !hasInboundHandoff -> silent
  await send('peer', 'a', 'sib-q', 'Please verify.', 'question')
  const sibSource = deliveries.at(-1)!.message.source
  await send('a', 'child', 'sub-1', 'Check submodule.', 'assign')
  await settle('child', 'completed', 'Child result.')
  const childSettleSource = deliveries.findLast(row => row.sessionId === 'a')!.message.source
  const mixedSilent = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: sibSource } },
    { type: 'user/message', seq: 3, data: { source: childSettleSource } },
    { type: 'assistant/message', seq: 4, data: { turn: 1, message: { content: [{ type: 'text', text: 'Mixed non-parent synthesis.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(mixedSilent).toMatchObject({ action: 'silent' })
  expect(parentModes()).toEqual([])

  // 2. Historical guard: fromSiblingOnly WITH open parent edge MUST still settle silent and NOT close parent edge
  await send('parent', 'a', 'open-edge', 'Parent work.', 'assign')
  await send('peer', 'a', 'sib-q-2', 'Quick check.', 'question')
  const sibSource2 = deliveries.at(-1)!.message.source
  const sibWithOpenEdge = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 11, data: { turn: 2 } },
    { type: 'user/message', seq: 12, data: { source: sibSource2 } },
    { type: 'assistant/message', seq: 13, data: { turn: 2, message: { content: [{ type: 'text', text: 'Peer answer.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 14, data: { turn: 2, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(sibWithOpenEdge).toMatchObject({ action: 'silent' })
  expect((await ledger('delegations')).edges.map((e: { id: string }) => e.id)).toContain('open-edge')

  // 3. Mixed {sibling question + child settlement} WITH open parent edge (owesParent=true) -> wakes parent and closes edge
  await send('a', 'child', 'sub-2', 'Sub work.', 'assign')
  await settle('child', 'completed', 'Sub done.', 2)
  const childSettleSource2 = deliveries.findLast(row => row.sessionId === 'a')!.message.source
  const mixedOwesParent = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 21, data: { turn: 3 } },
    { type: 'user/message', seq: 22, data: { source: sibSource2 } },
    { type: 'user/message', seq: 23, data: { source: childSettleSource2 } },
    { type: 'assistant/message', seq: 24, data: { turn: 3, message: { content: [{ type: 'text', text: 'Consolidated parent report.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 25, data: { turn: 3, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(mixedOwesParent).toMatchObject({ action: 'wake', causality: 'report', closedDelegations: ['open-edge'] })

  // 4. Historical guard: mixed {sibling inboundHandoff + child settlement} without owesParent -> wakes parent
  await send('parent', 'peer', 'peer-edge', 'Original task.', 'assign')
  await send('peer', 'a', 'handoff-1', 'Take over.', 'handoff')
  const handoffSource = deliveries.findLast(row => row.sessionId === 'a')!.message.source
  await send('a', 'child', 'sub-3', 'Help handoff.', 'assign')
  await settle('child', 'completed', 'Sub handoff done.', 3)
  const childSettleSource3 = deliveries.findLast(row => row.sessionId === 'a')!.message.source
  const mixedHandoff = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 31, data: { turn: 4 } },
    { type: 'user/message', seq: 32, data: { source: handoffSource } },
    { type: 'user/message', seq: 33, data: { source: childSettleSource3 } },
    { type: 'assistant/message', seq: 34, data: { turn: 4, message: { content: [{ type: 'text', text: 'Handoff completed.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 35, data: { turn: 4, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(mixedHandoff).toMatchObject({ action: 'wake', causality: 'report' })

  // 5. Historical guard: scheduleIds (reportToParent true vs false), human && !relay, and non-notice subagent-settled (!relay)
  const schedMsg = (id: string) => ({
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: `[SCHEDULE REMINDER]\ntitle: Check\nschedule_id_json: ${JSON.stringify(id)}` }],
  })
  const schedWake = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 41, data: { turn: 5 } },
    { type: 'user/message', seq: 42, data: schedMsg('sched-report') },
    { type: 'assistant/message', seq: 43, data: { turn: 5, message: { content: [{ type: 'text', text: 'Scheduled report.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 44, data: { turn: 5, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(schedWake).toMatchObject({ action: 'wake', causality: 'notice', closedDelegations: [] })

  const schedSilent = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 51, data: { turn: 6 } },
    { type: 'user/message', seq: 52, data: schedMsg('sched-local') },
    { type: 'assistant/message', seq: 53, data: { turn: 6, message: { content: [{ type: 'text', text: 'Local only.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 54, data: { turn: 6, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(schedSilent).toMatchObject({ action: 'silent' })

  const humanSilent = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 61, data: { turn: 7 } },
    { type: 'user/message', seq: 62, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Direct user ask.' }] } },
    { type: 'assistant/message', seq: 63, data: { turn: 7, message: { content: [{ type: 'text', text: 'Handled user ask.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 64, data: { turn: 7, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(humanSilent).toMatchObject({ action: 'silent', closedDelegations: [] })

  const subagentWorkWake = await settlement.settle(binding('a'), { id: SessionId('a'), header: {} as never, isOwnSeq: () => true }, [
    { type: 'turn/start', seq: 71, data: { turn: 8 } },
    { type: 'user/message', seq: 72, data: { source: { kind: 'subagent-settled', form: 'relay' }, content: [{ type: 'text', text: 'Subagent finished.' }] } },
    { type: 'assistant/message', seq: 73, data: { turn: 8, message: { content: [{ type: 'text', text: 'Subagent synthesis.' }] } } },
  ] as SessionEvent[], { type: 'turn/end', seq: 74, data: { turn: 8, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>)
  expect(subagentWorkWake).toMatchObject({ action: 'wake', causality: 'report' })
})
