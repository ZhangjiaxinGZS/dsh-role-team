import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ScheduleId, renderReminderFraming, renderRecurringReminderBatchFraming } from '@deepseek-ai/dsh-schedule'
import { SessionId, type Session, type SessionEvent, type SessionEventType } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import { isSilentTeamNotice, isTranscriptMessageSource, type ToolEffectClassifier } from '../src/shared/message-taxonomy.js'
import { FederationTransport, federationDigest, nativeFederationHost, rootBinding, type DeliveryMode, type FederationMessage } from '../src/host/federation/transport.js'
import { FederationSettlement } from '../src/host/federation/settlement.js'

function ev<T extends SessionEventType>(type: T, seq: number, data: unknown) {
  return { type, seq, data, time: seq } as SessionEvent<T>
}
const start = (n = 1, turn = 1) => ev('turn/start', n, { turn })
const end = (kind = 'completed', seq = 9, turn = 1) => ev('turn/end', seq, { turn, reason: { kind } })
const assistant = (seq: number, content: unknown[], turn = 1) =>
  ev('assistant/message', seq, { turn, step: 1, message: { content } })
const text = (value: string) => ({ type: 'text', text: value })
const human = (seq: number) => ev('user/message', seq, { source: { kind: 'user' }, content: [text('PRIVATE REQUEST')] })
const relay = (seq: number) => ev('user/message', seq, { source: { kind: 'agent-message' } })
const run: FederatedRun = { runId: 'org', leaderSeatId: 'root', engine: 'federated-roots-v1', maxDepth: 5, topologyRevision: 4, updatedAt: '' }

function seat(id: string, parent: string | null): FederatedSeat {
  return { seatId: id, runId: 'org', currentSessionId: 'session-' + id, currentGeneration: 1, parentSeatId: parent,
    displayName: id, roleId: null, status: 'active', tenure: 1, updatedAt: '' }
}
function log(id: string, inheritedEventCount = 0, privateChild = false) {
  return { id: SessionId(id), header: { id, ...(privateChild ? { origin: 'subagent' as const } : {}) },
    isOwnSeq: (seq: number) => seq >= inheritedEventCount }
}

let dir: string, team: FederatedSeat[], bus: FederationTransport, settlement: FederationSettlement
let calls: { id: string; mode: DeliveryMode; msg: UserMessage }[]
let events: Map<string, SessionEvent[]>, flush: ReturnType<typeof vi.fn<() => Promise<boolean>>>
let resolveHook: (() => void) | undefined
let running: Set<string>
const store = { read: () => ({ run, seats: structuredClone(team) }) }
function native(id: string) {
  const add = (mode: DeliveryMode, msg: UserMessage) => {
    calls.push({ id, mode, msg })
    const target = events.get(id) ?? []
    target.push(ev('agent/inbox/spliced', target.length, { inserted: [msg] }))
    events.set(id, target)
  }
  return { session: log(id), status: running.has(id) ? 'running' : 'idle', steer: (m: UserMessage) => add('steer', m), followup: (m: UserMessage) => add('followup', m),
    inject: (m: UserMessage) => add('inject', m) }
}
const ctx = {
  sessionController: { async resolveAgent(id: string) { resolveHook?.(); return { agent: native(id) } } },
  sessions: { flush: () => flush() },
  sessionQuery: { async observeSession(id: string) { return { events: events.get(id) ?? [], inheritedEventCount: 0, [Symbol.dispose]() {} } } },
} as unknown as Context
function restart(options?: ConstructorParameters<typeof FederationSettlement>[1]) {
  bus = new FederationTransport(store, dir, nativeFederationHost(ctx))
  settlement = new FederationSettlement(bus, options)
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'federation-mail-'))
  calls = []
  events = new Map()
  running = new Set()
  resolveHook = undefined
  flush = vi.fn(async () => true)
  team = [seat('root', null), seat('a', 'root'), seat('b', 'root'), seat('x', 'a'), seat('y', 'a'), seat('z', 'b')]
  restart()
})
afterEach(async () => {
  await settlement.flush()
  await rm(dir, { recursive: true, force: true })
})
const binding = (id: string) => rootBinding(team.find(s => s.seatId === id)!)
const message = (toSeatId: string, options: Partial<FederationMessage> = {}): FederationMessage =>
  ({ from: options.from ?? binding('x'), toSeatId, deliveryId: 'call-1', text: 'changes', turn: 1, senderSeq: 4, mode: 'steer', ...options })
function settle(id: string, history: SessionEvent[], close = end()) {
  const from = binding(id)
  return settlement.settle(from, log(from.sessionId), history, close)
}
const messages = () => calls.map(c => c.msg.content.flatMap(b => b.type === 'text' ? [b.text] : []).join(''))

it.each(['steer', 'followup', 'inject'] as const)('delivers %s with durable agent attribution and concurrent retry dedup', async mode => {
  const m = message('a', { mode })
  const rs = await Promise.all([bus.send(m), bus.send(m)])
  expect(rs.every(r => r.status === 'confirmed' && r.relation === 'parent')).toBe(true)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ mode, id: 'session-a', msg: { source: {
    kind: 'agent-message', senderSessionId: 'session-x', senderSeatId: 'x', senderName: 'x', senderGeneration: 1,
    deliveryId: 'call-1', topologyRevision: 4, turn: 1, deliveryMode: mode, intent: 'question',
  } } })
  restart()
  await expect(bus.send({ ...m, text: 'different' })).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' })
  await expect(bus.send({ ...m, intent: 'report' })).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' })
  expect(await bus.send({ ...m, intent: 'question' })).toMatchObject({ intent: 'question', status: 'confirmed' })
  expect(await bus.directReceipts(binding('x'), 2)).toEqual([])
})

it.each(['en', 'zh'] as const)('adds a %s peer reply hint without changing the original delivery hash', async locale => {
  const peer = message('y', { text: 'Original question', locale })
  expect(await bus.send(peer)).toMatchObject({ textHash: federationDigest(peer.text) })
  const [body] = messages()
  expect(body.startsWith(locale === 'zh' ? '[同级来信 · x · question]' : '[Peer message · x · question]')).toBe(true)
  expect(body).toContain(locale === 'zh' ? '纯文字不会发回同级' : 'Plain text is not sent back')
  expect(body).toContain('send_message')
  expect(body).not.toContain('intent: "notice"')
  expect(body).toContain(locale === 'zh' ? '无需礼貌回复收到' : 'Skip courtesy acknowledgments')
  expect(body).toMatch(/\nOriginal question$/)
})

it.each(['zh', 'en'] as const)('labels vertical direct mail in %s without changing hashes or auto-reports', async locale => {
  team.find(s => s.seatId === 'a')!.displayName = 'Group A'
  const up = message('a', { text: 'Which input?', locale })
  const down = message('x', { from: binding('a'), deliveryId: 'assign', text: 'Check input.', locale })
  for (const m of [down, up]) expect(await bus.send(m)).toMatchObject({ textHash: federationDigest(m.text) })
  expect(messages()).toEqual([
    '[' + (locale === 'zh' ? '上级来信' : 'Supervisor message') + ' · Group A · assign]\nCheck input.',
    '[' + (locale === 'zh' ? '下属来信' : 'Direct report') + ' · x · question]\nWhich input?',
  ])
  const report = await finish('x', 1, inbound('x'), 'Verified.')
  expect(messages().at(-1)).toBe(report?.text)
  expect(report?.text).toMatch(/^\[x \(gen 1\).*\nVerified\.$/)
})

it('parks direct notices idempotently and keeps them out of live and cold delegation accounting', async () => {
  const parent = binding('a')
  const open = () => settlement.activeDelegationsOf(run.runId, parent)
  const down = message('x', { from: parent, deliveryId: 'fyi-down', intent: 'notice' })
  running.add('session-x')
  flush.mockResolvedValueOnce(false)
  expect(await bus.send(down)).toMatchObject({ requestedMode: 'inject', status: 'unconfirmed' })
  running.clear()
  restart()
  expect(await bus.send({ ...down, mode: 'followup' })).toMatchObject({ requestedMode: 'inject', status: 'confirmed' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ mode: 'inject', msg: { source: { intent: 'notice', causality: 'notice' } } })
  await expect(bus.send({ ...down, intent: 'assign' })).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' })
  expect(await open()).toEqual([])
  await bus.send(message('x', { from: parent, deliveryId: 'task', intent: 'assign' }))
  await expect(bus.send(message('a', { intent: 'notice' }))).rejects.toThrow(/notice.*question.*end your turn/)
  expect(await open()).toMatchObject([{ id: 'task' }])
  expect(calls.map(c => c.mode)).toEqual(['inject', 'steer'])
  restart()
  expect(await open()).toMatchObject([{ id: 'task' }])
  expect((await bus.confirmedChildReceipts(run.runId)).map(r => r.deliveryId)).toEqual(['task'])
  expect(await settle('x', [start(), ev('user/message', 2, calls[1].msg), assistant(7, [text('Final answer.')])]))
    .toMatchObject({ action: 'wake', status: 'confirmed', closedDelegations: ['task'] })
  expect(messages().at(-1)).toContain('Final answer.')
  restart()
  expect(await open()).toEqual([])
})

it('does not turn a parked parent notice into a report or change a human-only turn into a mixed turn', async () => {
  running.add('session-x')
  await bus.send(message('x', { from: binding('a'), intent: 'notice' }))
  const notice = ev('user/message', 5, calls[0].msg)
  expect(isTranscriptMessageSource(calls[0].msg.source)).toBe(true)
  expect(await settle('x', [start(), notice, assistant(7, [text('Noted.')])])).toMatchObject({ action: 'silent' })
  expect(calls).toHaveLength(1)
  const next = await settle('x', [start(10, 2), human(11), assistant(12, [text('Answer.')], 2),
    ev('user/message', 13, calls[0].msg), assistant(14, [], 2)], end('completed', 15, 2))
  expect(next).toMatchObject({ action: 'silent', closedDelegations: [] })
  expect(calls).toHaveLength(1)
})

it.each(['native', 'ptc'])('keeps a confirmed report final across inbound and outbound %s notices', async mode => {
  await bus.send(message('a', { intent: 'report' }))
  running.add('session-x').add('session-y')
  await bus.send(message('x', { intent: 'notice', from: binding('a'), deliveryId: 'in' }))
  await bus.send(message('y', { intent: 'notice', deliveryId: 'out', senderSeq: 7 }))
  const history: SessionEvent[] = [start(), relay(2), ev('user/message', 5, calls[1].msg)]
  if (mode === 'native') history.push(ev('tool/call', 7, { name: 'send_message', callId: 'out' }))
  else history.push(ev('tool/call', 6, { name: 'run_code', callId: 'program' }),
    ev('tool/ptc-dispatch-start', 7, { rootCallId: 'program', subCallId: 'out', name: 'send_message' }))
  expect(await settle('x', history)).toMatchObject({ action: 'reference', reference: 'call-1' })
  expect(calls.map(c => c.mode)).toEqual(['steer', 'inject', 'inject'])
})

it('denies unknown, cross-level, cousin, self, stale sender and archived addresses identically before resolution', async () => {
  resolveHook = vi.fn()
  team.find(s => s.seatId === 'y')!.status = 'archived'
  for (const to of ['missing', 'root', 'z', 'x', 'y'])
    await expect(bus.send(message(to))).rejects.toThrow(/^ADDRESS_UNAVAILABLE$/)
  await expect(bus.send(message('a', { from: { ...binding('x'), generation: 9 } }))).rejects.toThrow(/^ADDRESS_UNAVAILABLE$/)
  expect(resolveHook).not.toHaveBeenCalled()
})
it('rechecks the recipient generation after cold resolve', async () => {
  resolveHook = () => { team[1].currentGeneration++ }
  await expect(bus.send(message('a'))).rejects.toThrow(/^ADDRESS_UNAVAILABLE$/)
  expect(calls).toHaveLength(0)
  expect(await bus.directReceipts(binding('x'), 1)).toEqual([])
})

it.each(['queued', 'claimed', 'lost'] as const)('recovers ambiguous acceptance after restart (%s)', async state => {
  flush.mockRejectedValueOnce(new Error('writer offline'))
  const m = message('y')
  expect(await bus.send(m)).toMatchObject({ status: 'unconfirmed' })
  expect(await bus.directReceipts(binding('x'), 1)).toEqual([])
  if (state === 'claimed') events.set('session-y', [ev('user/message', 1, calls[0].msg)])
  if (state === 'lost') events.clear()
  restart()
  expect(await bus.send(m)).toMatchObject({ relation: 'sibling', status: 'confirmed' })
  expect(calls).toHaveLength(state === 'lost' ? 2 : 1)
  expect(await bus.directReceipts(binding('x'), 1)).toHaveLength(1)
})
it('does not suppress a final delivery because a direct tool was tried or flush returned false', async () => {
  flush.mockResolvedValueOnce(false)
  await bus.send(message('a'))
  const report = await settle('x', [start(), ev('tool/call', 4, { name: 'send_message' })])
  expect(report).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(messages()[1]).toContain('本轮无文本终稿')
})
it('ignores private subagents, foreign roots, inherited starts/ends, fork repair and superseded seat bindings', async () => {
  const b = binding('x')
  for (const session of [log(b.sessionId, 0, true), log('other'), log(b.sessionId, 10), log(b.sessionId, 5)])
    expect(await settlement.settle(b, session, [start()], end())).toBeUndefined()
  expect(await settle('x', [start()], end('forked'))).toBeUndefined()
  team[3].currentGeneration++
  expect(await settlement.settle(b, log(b.sessionId), [start()], end())).toBeUndefined()
  expect(calls).toHaveLength(0)
})
it.each(['completed', 'error', 'blocked', 'max-tokens', 'interrupted', 'aborted'])('isolates the final seq range and classifies %s', async kind => {
  await dispatch('a', 'x', 'assigned work')
  const r = await settle('x', [start(0, 0), assistant(1, [text('STALE')], 0), end('completed', 2, 0), start(3), relay(4),
    assistant(5, [{ type: 'reasoning', text: 'SECRET' }, { type: 'tool-call' }, text('preamble')]),
    ev('tool/result', 6, { content: [text('TOOL RAW')] }), ev('assistant/attempt', 7, { stream: ['RAW'] })], end(kind))
  expect(r?.text).toContain('本轮无文本终稿')
  expect(r?.text).toContain('agent · ' + kind)
  expect(r?.text.includes('部分结果')).toBe(kind !== 'completed')
  expect(r?.text).not.toMatch(/STALE|SECRET|RAW|PRIVATE|preamble/)
})
it('surfaces structured model/system error and restart abort causes instead of blank fallback text', async () => {
  await dispatch('a', 'x', 'assigned work')
  const errEnd = ev('turn/end', 9, {
    turn: 1,
    reason: {
      kind: 'error',
      error: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'model does not support reasoning effort "high"' },
    },
  }) as SessionEvent<'turn/end'>
  const r1 = await settle('x', [start(1), relay(2)], errEnd)
  expect(r1?.text).toContain('UNSUPPORTED_REASONING_EFFORT')
  expect(r1?.text).toContain('model does not support reasoning effort "high"')
  expect(r1?.text).toContain('执行任何工具前即中止')
  expect(r1?.text).not.toContain('本轮无文本终稿')

  await dispatch('a', 'x', 'assigned work 2')
  const restartEnd = ev('turn/end', 19, {
    turn: 2,
    reason: { kind: 'aborted', reason: { kind: 'disposed' } },
  }) as SessionEvent<'turn/end'>
  const r2 = await settle('x', [start(10, 2), relay(11), ev('tool/call', 12, { name: 'read' }), ev('tool/call', 13, { name: 'bash' })], restartEnd)
  expect(r2?.text).toContain('服务重启或会话关闭中断')
  expect(r2?.text).toContain('已执行 2 次工具调用后')
})
it('includes only public final text and attachment handles, including mixed human intervention', async () => {
  const r = await settle('x', [start(), relay(2), human(3), assistant(8, [
    text('finished report.md'), { type: 'reasoning', text: 'PRIVATE' },
    { type: 'file', attachment: { name: 'report.md', attachmentId: 'sha256:abcd' } },
  ])])
  expect(r?.text).toContain('mixed')
  expect(r?.text).toContain('finished report.md\nreport.md sha256:abcd')
  expect(r?.text).not.toContain('PRIVATE')
})
it.each([['child settlement', [], { senderSeatId: 'child', relation: 'parent' }],
  ['sibling question', [{ type: 'reasoning', text: 'Private tail' }], { senderSeatId: 'y', relation: 'sibling' }],
] as const)('recovers the public result and image before an empty continuation after %s', async (_, tail, source) => {
  const report = await settle('x', [
    start(), human(2),
    assistant(4, [text('Published result'), { type: 'image', attachment: { name: 'result.png', attachmentId: 'image-1' } }]),
    ev('user/message', 5, { source: { kind: 'agent-message', ...source }, content: [text('Progress update')] }),
    assistant(7, [...tail]),
  ])
  expect(report).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(messages()[0]?.split('\n').slice(1)).toEqual(['Published result', 'result.png image-1'])
})

it.each([
  ['human steer', [human(5)]],
  ['parent seat', [ev('user/message', 5, { source: { kind: 'agent-message', senderSeatId: 'a' } })]],
  ['parent session', [ev('user/message', 5, { source: { kind: 'agent-message', senderSessionId: 'session-a' } })]],
  ['downward relation', [ev('user/message', 5, { source: { kind: 'agent-message', relation: 'child' } })]],
  ['tool call event', [ev('tool/call', 5, { name: 'read' })]],
  ['PTC dispatch event', [ev('tool/ptc-dispatch-start', 5, { name: 'read' })]],
  ['assistant preamble', [assistant(5, [text('Tool preamble'), { type: 'tool-call' }])]],
] as const)('does not recover old output across %s', async (_, boundary) => {
  const report = await settle('x', [
    start(), relay(2), assistant(4, [text('Previous public result')]), ...boundary,
    assistant(7, [{ type: 'reasoning', text: 'Private tail' }]),
  ])
  expect(report?.text.split('\n').slice(1)).toEqual(['本轮无文本终稿'])
  expect(messages()[0]?.split('\n').slice(1)).toEqual(['本轮无文本终稿'])
})

it('does not recover public output from the prior turn into an empty current turn', async () => {
  const report = await settle('x', [
    start(1, 1), assistant(3, [text('Prior result')]), end('completed', 4, 1), start(5, 2),
    relay(6), assistant(8, [], 2),
  ], end('completed', 9, 2))
  expect(report?.text.split('\n').slice(1)).toEqual(['本轮无文本终稿'])
})

it('uses a silent receipt for a successful peer handoff without new work', async () => {
  await bus.send(message('y', { intent: 'handoff' }))
  const r = await settle('x', [start(), relay(2)])
  expect(r).toMatchObject({ action: 'silent', reference: 'call-1' })
  expect(calls.map(c => [c.id, c.mode])).toEqual([['session-y', 'steer'], ['session-a', 'inject']])
})
it.each([3, 5])('uses the recovered output sequence (%s) to classify a peer handoff', async publishedSeq => {
  await bus.send(message('y', { intent: 'handoff' }))
  const result = await settle('x', [start(), relay(2),
    assistant(publishedSeq, [text('Published work separate from the handoff')]), assistant(7, [])])
  expect(result?.action).toBe(publishedSeq < 4 ? 'silent' : 'wake')
  if (publishedSeq > 4) expect(result?.text).toContain('Published work separate from the handoff')
})

it.each(['nothing', 'same', 'text', 'present', 'ptc-present', 'write', 'bash', 'ptc-write', 'human', 'failure'])(
  'compares direct delivery with subsequent %s', async change => {
  await bus.send(message('a', { intent: 'report' }))
  const history: SessionEvent[] = [start(), ev('user/message', 2, {
    source: { kind: 'agent-message', senderSeatId: 'a' },
  })]
  if (change === 'same' || change === 'text') history.push(assistant(6, [text(change === 'same' ? 'changes' : 'new delivery')]))
  if (change === 'present' || change === 'write' || change === 'bash') history.push(ev('tool/call', 6, { name: change }))
  if (change === 'ptc-present' || change === 'ptc-write') {
    history.push(ev('tool/call', 5, { name: 'run_code', callId: 'root-call' }))
    history.push(ev('tool/ptc-dispatch-start', 6, { name: 'present', rootCallId: 'root-call' }))
    if (change === 'ptc-write') history.push(ev('tool/ptc-dispatch-start', 7, { name: 'write', rootCallId: 'root-call' }))
  }
  if (change === 'human') history.push(human(6))
  const r = await settle('x', history, end(change === 'failure' ? 'error' : 'completed'))
  const reference = ['nothing', 'same', 'text', 'present', 'ptc-present'].includes(change)
  expect(r?.action).toBe(reference ? 'reference' : 'wake')
  expect(calls.length).toBe(reference ? 1 : 2)
})

it.each(['todo_write', 'todo_read'])('does not wake the parent again after %s updates the personal checklist', async name => {
  await bus.send(message('a', { intent: 'report' }))
  expect(await settle('x', [start(), relay(2), ev('tool/call', 6, { name })]))
    .toMatchObject({ action: 'reference', reference: 'call-1', status: 'confirmed' })
  expect(calls.map(c => c.mode)).toEqual(['steer'])
})

it.each([
  { kind: 'team-scoped-brief', action: 'reference' },
  { kind: 'team-charter', action: 'reference' },
  { kind: 'runtime-context', action: 'reference' },
  { kind: 'compact-checkpoint', action: 'reference' },
  { kind: 'user', action: 'wake' },
  { kind: 'retry', action: 'wake' },
  { kind: 'user-question-reply', action: 'wake' },
  { kind: 'agent-message', action: 'wake' },
  { kind: 'team-message', action: 'wake' },
  { kind: 'webhook', action: 'wake' },
  { kind: 'goal', action: 'wake' },
  { kind: 'schedule', action: 'wake' },
  { kind: 'subagent-settled', action: 'wake' },
])('settles as $action when a $kind input follows a confirmed report', async ({ kind, action }) => {
  await bus.send(message('a', { intent: 'report' }))
  const input = ev('user/message', 6, { source: { kind }, content: [text('post-report input')] })
  expect(await settle('x', [start(), relay(2), input])).toMatchObject({ action, status: 'confirmed' })
  expect(calls.map(c => c.mode)).toEqual(action === 'reference' ? ['steer'] : ['steer', 'followup'])
})

it.each(['spliced', 'inserted'])('treats a future source in an inbox %s event as real work', async kind => {
  await bus.send(message('a', { intent: 'report' }))
  const input = { id: 'm-future', source: { kind: 'future-slack-event' }, content: [text('external message')] }
  const inbox = kind === 'spliced' ? ev('agent/inbox/spliced', 5, { inserted: [input] }) : {
    type: 'agent/inbox/inserted', seq: 5, time: 5, data: { message: input },
  } as unknown as SessionEvent
  expect(await settle('x', [start(), relay(2), inbox, ev('user/message', 6, input)]))
    .toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(calls.map(c => c.mode)).toEqual(['steer', 'followup'])
})

it.each([
  { kind: 'third-party-plugin-ctx', form: 'notice', inInbox: false },
  { kind: 'future-plugin-snapshot', form: 'snapshot', inInbox: true },
  { kind: 'team-future-context', form: 'notice', inInbox: true },
  { kind: 'user', form: 'recall', inInbox: true },
])('keeps the confirmed report for ambient $kind with inbox membership $inInbox', async ({ kind, form, inInbox }) => {
  await bus.send(message('a', { intent: 'report' }))
  const input = { id: 'projection', source: { kind, form }, content: [text('context projection')] }
  const inbox = ev('agent/inbox/spliced', 5, { inserted: inInbox ? [input] : [{ id: 'other-message' }] })
  expect(await settle('x', [start(), relay(2), inbox, ev('user/message', 6, input)]))
    .toMatchObject({ action: 'reference', reference: 'call-1', status: 'confirmed' })
  expect(calls.map(c => c.mode)).toEqual(['steer'])
})

it('keeps an unknown notice quiet when the session cut has no inbox evidence', async () => {
  await bus.send(message('a', { intent: 'report' }))
  const input = ev('user/message', 6, { id: 'projection', source: { kind: 'plugin-ctx', form: 'notice' } })
  expect(await settle('x', [start(), relay(2), input])).toMatchObject({ action: 'reference', status: 'confirmed' })
  expect(calls.map(c => c.mode)).toEqual(['steer'])
})

it.each([
  { name: 'read', effect: 'non-work', action: 'reference' },
  { name: 'team_task_update', effect: 'non-work', action: 'reference' },
  { name: 'update_scoped_brief', effect: 'non-work', action: 'reference' },
  { name: 'write', effect: 'work', action: 'wake' },
  { name: 'unknown-tool', effect: 'work', action: 'wake' },
] as const)('uses the injected classifier for $name', async ({ name, effect, action }) => {
  const classifyTool = vi.fn<ToolEffectClassifier>(tool => tool === name ? effect : 'work')
  restart({ classifyTool })
  await bus.send(message('a', { intent: 'report' }))
  const args = { path: 'example.txt' }
  const call = ev('tool/call', 6, { name, arguments: JSON.stringify(args) })
  expect(await settle('x', [start(), relay(2), call])).toMatchObject({ action, status: 'confirmed' })
  expect(classifyTool).toHaveBeenCalledExactlyOnceWith(name, args, 'session-x')
  expect(calls.map(c => c.mode)).toEqual(action === 'reference' ? ['steer'] : ['steer', 'followup'])
})

it.each([false, true])('classifies a PTC program with work dispatch=%s by its nested effects', async writes => {
  const classifyTool = vi.fn<ToolEffectClassifier>(name => name === 'read' ? 'non-work' : 'work')
  restart({ classifyTool })
  await bus.send(message('a', { intent: 'report' }))
  const rootCallId = 'root-call'
  const history: SessionEvent[] = [start(), relay(2),
    ev('tool/call', 5, { name: 'run_code', callId: rootCallId }),
    ev('tool/ptc-dispatch-start', 6, { name: 'read', rootCallId }),
  ]
  const args = { file: 'example.txt' }
  if (writes) history.push(ev('tool/ptc-dispatch-start', 7, { name: 'write', rootCallId, arguments: args }))
  expect(await settle('x', history)).toMatchObject({ action: writes ? 'wake' : 'reference', status: 'confirmed' })
  expect(classifyTool).toHaveBeenCalledWith('read', undefined, 'session-x')
  if (writes) expect(classifyTool).toHaveBeenCalledWith('write', args, 'session-x')
})

it('classifies chat visibility separately from transcript inputs', () => {
  expect(isSilentTeamNotice({ kind: 'team-policy' })).toBe(true)
  expect(isSilentTeamNotice({ kind: 'team-fan-in-ready' })).toBe(true)
  expect(isSilentTeamNotice({ kind: 'team-retry-reminder' })).toBe(true)
  expect(isSilentTeamNotice({ kind: 'team-topology' })).toBe(false)
  expect(isSilentTeamNotice({ kind: 'toString' })).toBe(false)
  expect(isSilentTeamNotice(null)).toBe(false)
  expect(isTranscriptMessageSource({ kind: 'user-question-reply' })).toBe(true)
  expect(isTranscriptMessageSource({ kind: 'team-message' })).toBe(true)
  expect(isTranscriptMessageSource({ kind: 'schedule' })).toBe(true)
  expect(isTranscriptMessageSource({ kind: 'webhook' })).toBe(false)
  expect(isTranscriptMessageSource({ kind: 'team-policy' })).toBe(false)
})

const reminder = (id: string) => ({ id: ScheduleId(id), prompt: 'Scheduled work', scheduledAt: '2026-01-01T00:00:00Z' })
const scheduleInput = (seq: number, framed: string) => ev('user/message', seq, { source: { kind: 'schedule' }, content: [text(framed)] })

it.each([false, true])('uses a native reminder ID and its reportToParent=%s binding', async reportToParent => {
  const listSchedules = vi.fn(async () => [{ scheduleId: 'clock', ownerSeatId: 'x', reportToParent, status: 'ended' as const }])
  restart({ listSchedules })
  const history = [start(), scheduleInput(2, renderReminderFraming(reminder('clock'))), assistant(7, [text('Scheduled result')])]
  const result = await settle('x', history)
  expect(result).toMatchObject({ action: reportToParent ? 'wake' : 'silent', status: 'confirmed' })
  expect(listSchedules).toHaveBeenCalledExactlyOnceWith('org')
  expect(calls.map(c => [c.id, c.mode])).toEqual(reportToParent ? [['session-a', 'followup']] : [])
  restart({ listSchedules })
  expect(await settle('x', history)).toEqual(result)
  expect(listSchedules).toHaveBeenCalledTimes(1)
})

it.each([false, true])('never cascades a reminder or closes unrelated work (reportToParent=%s)', async reportToParent => {
  restart({ listSchedules: async () => [{ scheduleId: 'clock', ownerSeatId: 'x', reportToParent, status: 'active' as const }] })
  await dispatch('root', 'a', 'upstream')
  await dispatch('a', 'x', 'local')
  const history = [start(), scheduleInput(2, renderReminderFraming(reminder('clock'))), assistant(7, [text('Progress')])]
  expect(await settle('x', history, end('error'))).toMatchObject({ action: reportToParent ? 'wake' : 'silent' })
  expect(received('a')).toHaveLength(reportToParent ? 2 : 1)
  if (reportToParent) {
    expect(inbound('a').source).toMatchObject({ causality: 'notice' })
    expect(await finish('a', 2, inbound('a'), 'reviewed')).toMatchObject({ action: 'silent' })
  }
  expect(received('root')).toHaveLength(0)
  expect(await openDelegations()).toHaveLength(2)
})

it('reports a reminder batch if an owned occurrence opted in and no direct parent report exists', async () => {
  const listSchedules = vi.fn(async () => [
    { scheduleId: 'quiet', ownerSeatId: 'x', reportToParent: false, status: 'active' as const },
    { scheduleId: 'report', ownerSeatId: 'x', reportToParent: true, status: 'active' as const },
  ])
  restart({ listSchedules })
  const records = [reminder('quiet'), reminder('report')]
  const batch = renderRecurringReminderBatchFraming(records.map(record => ({ record, occurrenceAt: record.scheduledAt })))
  const history = [start(), scheduleInput(2, batch)]
  await bus.send(message('y'))
  expect(await settle('x', history)).toMatchObject({ action: 'wake', status: 'confirmed' })
  await bus.send(message('a', { turn: 2, senderSeq: 14, deliveryId: 'call-2', intent: 'report' }))
  expect(await settle('x', [start(11, 2), scheduleInput(12, batch)], end('completed', 19, 2)))
    .toMatchObject({ action: 'reference', reference: 'call-2', status: 'confirmed' })
  expect(calls.map(c => [c.id, c.mode])).toEqual([['session-y', 'steer'], ['session-a', 'followup'], ['session-a', 'steer']])
})

it.each([[human, 'silent'], [relay, 'wake']] as const)('classifies scheduled work with %s input when the binding is silent', async (input, expected) => {
  const listSchedules = vi.fn(async () => [{ scheduleId: 'clock', ownerSeatId: 'x', reportToParent: false, status: 'active' as const }])
  restart({ listSchedules })
  const result = await settle('x', [start(), scheduleInput(2, renderReminderFraming(reminder('clock'))), input(3)])
  expect(result).toMatchObject({ action: expected, status: 'confirmed' })
  expect(listSchedules).not.toHaveBeenCalled()
})
it('coalesces simultaneous child completions and duplicate end notifications into a single parent wake', async () => {
  const results = await Promise.all(['x', 'y', 'x'].map(id => settle(id, [start(), assistant(2, [text(id)])])))
  expect(calls.map(c => c.mode)).toEqual(['followup'])
  expect(messages()[0]).toContain('\nx')
  expect(messages()[0]).toContain('\ny')
  expect(new Set(results.map(r => r?.key)).size).toBe(2)
  expect(results.every(r => r?.status === 'confirmed')).toBe(true)
  restart()
  await settle('x', [start(), assistant(2, [text('rewritten source')])])
  expect(calls).toHaveLength(1)
})
it('reconciles a claimed settlement after failed flush and never reroutes a sealed report to a new parent', async () => {
  flush.mockResolvedValueOnce(false)
  expect((await settle('x', [start()]))?.status).toBe('pending')
  events.set('session-a', [ev('user/message', 1, calls[0].msg)])
  restart()
  expect((await settle('x', [start(), assistant(6, [text('different')])]))?.status).toBe('confirmed')
  expect(calls).toHaveLength(1)
  flush.mockResolvedValueOnce(false)
  await settle('y', [start()])
  team.find(s => s.seatId === 'y')!.parentSeatId = 'b'
  restart()
  await settle('y', [start()])
  expect(calls.map(c => c.id)).toEqual(['session-a', 'session-a'])
})
it('never escalates past an archived or absent parent, including replay after promotion', async () => {
  team[1].status = 'archived'
  expect((await settle('x', [start()]))?.action).toBe('no-parent')
  expect((await settle('root', [start()]))?.action).toBe('no-parent')
  team[1].status = 'active'
  restart()
  expect((await settle('x', [start()]))?.action).toBe('no-parent')
  expect(calls).toHaveLength(0)
})

it('observes a managed session through startup replay, concurrent publication, live turns and a second bind', async () => {
  const s = log(binding('x').sessionId, 3) as unknown as Session
  type Listener = (session: Session, event: SessionEvent) => void
  let notify: Listener
  const cut = [start(0, 0), assistant(1, [text('inherited')], 0), end('completed', 2, 0),
    start(3), relay(4), assistant(5, [text('first')]), end('completed', 6)]
  const scope = {
    on(_event: string, observer: Listener) { notify = observer; return vi.fn() },
    sessionQuery: { async observeSession() {
      notify(s, cut[6])
      notify(s, start(7, 2))
      notify(s, assistant(8, [text('second')], 2))
      notify(s, end('completed', 9, 2))
      return { events: cut, inheritedEventCount: 3, cursor: 6, [Symbol.dispose]() {} }
    } },
  } as unknown as Context
  const onError = vi.fn()
  await settlement.bind(scope, binding('x'), s, onError)
  expect(messages()).toHaveLength(1)
  expect(messages().join(' ')).toMatch(/first.*second/s)
  expect(messages().join(' ')).not.toContain('inherited')
  notify!(native('private').session as unknown as Session, start(10, 3))
  notify!(s, start(10, 3))
  notify!(s, assistant(11, [text('live')], 3))
  notify!(s, end('completed', 12, 3))
  await vi.waitFor(() => expect(messages()).toHaveLength(2))
  // The recipient observes the message before the sender finishes its journal write.
  await settlement.flush()
  restart()
  await settlement.bind(scope, binding('x'), s, onError)
  expect(calls).toHaveLength(2)
  expect(onError).not.toHaveBeenCalled()
})

it('honors cancellation during cold resolve before any new splice or success receipt', async () => {
  const abort = new AbortController()
  resolveHook = () => abort.abort()
  await expect(bus.send(message('a'), abort.signal)).rejects.toThrow()
  expect(calls).toHaveLength(0)
  expect(await bus.directReceipts(binding('x'), 1)).toEqual([])
})

function dispatch(from: string, to: string, body: string, turn = 1) {
  return bus.send(message(to, { from: binding(from), text: body, deliveryId: body, turn, senderSeq: turn * 10 + 4 }))
}
const inbound = (to: string) => calls.findLast(c => c.id === binding(to).sessionId)!.msg
const received = (to: string) => calls.filter(c => c.id === binding(to).sessionId)
function finish(id: string, turn: number, input: UserMessage | 'human', body: string, reason = 'completed') {
  const seq = turn * 10
  const userEvent = input === 'human' ? human(seq + 1) : ev('user/message', seq + 1, input)
  return settle(id, [start(seq, turn), userEvent, assistant(seq + 7, [text(body)], turn)], end(reason, seq + 9, turn))
}
async function openDelegations() {
  const data = await readFile(join(dir, 'delegations-' + federationDigest(run.runId) + '.json'), 'utf8')
  return JSON.parse(data).edges
}

it.each([{ children: ['x'] }, { children: ['x', 'y'] }])('waits for every delegated child $children before reporting to the chief', async ({ children }) => {
  await dispatch('root', 'a', 'task A')
  const assignment = inbound('a')
  for (const child of children) await dispatch('a', child, 'subtask for ' + child)
  expect(await finish('a', 1, assignment, 'waiting')).toMatchObject({ action: 'silent', status: 'confirmed' })
  expect(received('root')).toHaveLength(0)
  restart()
  for (const [i, child] of children.entries()) {
    expect(await finish(child, 1, inbound(child), 'child result ' + child)).toMatchObject({ action: 'wake', status: 'confirmed' })
    if (i < children.length - 1) {
      expect(await finish('a', i + 2, inbound('a'), 'partial integration')).toMatchObject({ action: 'silent', status: 'confirmed' })
      expect(received('root')).toHaveLength(0)
    }
  }
  expect(await finish('a', children.length + 1, inbound('a'), 'integrated result')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(received('root')).toHaveLength(1)
  expect(received('root')[0].msg.source).toMatchObject({ relation: 'parent', causality: 'report' })
  expect(messages().at(-1)).toContain('integrated result')
  expect(await openDelegations()).toEqual([])
})

it('replays a manager turn that ended before consuming its already committed child result', async () => {
  await dispatch('root', 'a', 'main assignment')
  const original = inbound('a')
  await dispatch('a', 'x', 'component')
  await finish('x', 1, inbound('x'), 'component done')
  const result = inbound('a')
  restart()
  expect(await finish('a', 1, original, 'premature')).toMatchObject({ action: 'silent' })
  expect(received('root')).toHaveLength(0)
  expect(await finish('a', 2, result, 'reviewed')).toMatchObject({ action: 'wake' })
  expect(received('root')).toHaveLength(1)
  expect(await openDelegations()).toEqual([])
})

it('delivers an explicit escalation and closes a child delegation on a partial error', async () => {
  await dispatch('root', 'a', 'task A')
  const assignment = inbound('a')
  await dispatch('a', 'x', 'task X')
  expect(await finish('a', 1, assignment, 'waiting')).toMatchObject({ action: 'silent' })
  await dispatch('a', 'root', '请示口径', 2)
  expect(received('root')).toHaveLength(1)
  expect(inbound('root').content).toContainEqual(text('[Direct report · a · question]\n请示口径'))
  expect(await openDelegations()).toMatchObject([{ id: 'task A' }, { id: 'task X' }])
  expect(await finish('x', 1, inbound('x'), 'partial X', 'error')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(inbound('a').source).toMatchObject({ causality: 'report', intent: 'report', urgent: true, deliveryMode: 'followup' })
  expect(messages().at(-1)).toContain('error · 部分结果')
  expect(await openDelegations()).toMatchObject([{ id: 'task A' }])
})

it.each(['error', 'interrupted'])('reports the supervisor’s %s while a child is still pending without closing the parent delegation', async reason => {
  await dispatch('root', 'a', 'task A')
  await dispatch('a', 'x', 'task X')
  expect(await finish('a', 1, inbound('a'), 'partial A', reason)).toMatchObject({ action: 'wake', status: 'confirmed', closedDelegations: [] })
  expect(received('root')).toHaveLength(1)
  expect(messages().at(-1)).toContain(reason + ' · 部分结果')
  expect(await openDelegations()).toMatchObject([{ id: 'task A' }, { id: 'task X' }])
})

it('keeps a private user conversation silent without waking the parent', async () => {
  expect(await finish('x', 1, 'human', 'private result')).toMatchObject({ action: 'silent', status: 'confirmed', closedDelegations: [] })
  expect(received('a')).toHaveLength(0)
  expect(received('root')).toHaveLength(0)
})

it('preserves the upstream assignment silently when a user chats with a busy supervisor on a side request', async () => {
  await dispatch('root', 'a', 'task A')
  await dispatch('a', 'x', 'task X')
  expect(await finish('a', 1, inbound('a'), 'waiting')).toMatchObject({ action: 'silent' })
  expect(await finish('a', 2, 'human', 'side task B')).toMatchObject({ action: 'silent', status: 'confirmed', closedDelegations: [] })
  expect(received('root')).toHaveLength(0)
  expect(await openDelegations()).toMatchObject([{ id: 'task A' }, { id: 'task X' }])
  await finish('x', 1, inbound('x'), 'child result')
  expect(await finish('a', 3, inbound('a'), 'finished task A')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(received('root')).toHaveLength(1)
  expect(inbound('root').source).toMatchObject({ causality: 'report' })
  expect(messages().at(-1)).toContain('finished task A')
  expect(await openDelegations()).toEqual([])
})

it.each(['moved', 'archived', 'reset'])('prunes a %s child’s obsolete delegation', async change => {
  await dispatch('root', 'a', 'task A')
  await dispatch('a', 'x', 'task X')
  expect(await finish('a', 1, inbound('a'), 'waiting')).toMatchObject({ action: 'silent' })
  const child = team.find(s => s.seatId === 'x')!
  if (change === 'moved') child.parentSeatId = 'b'
  if (change === 'archived') child.status = 'archived'
  if (change === 'reset') child.currentGeneration++
  await dispatch('root', 'a', 'check progress', 2)
  expect(await finish('a', 2, inbound('a'), 'done')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(received('root')).toHaveLength(1)
  expect(await openDelegations()).toEqual([])
})

it.each([true, false])('routes settlement wake based on parent running=%s', async isRunning => {
  await dispatch('a', 'x', 'work')
  if (isRunning) running.add(binding('a').sessionId)
  await finish('x', 1, inbound('x'), 'result')
  expect(received('a')).toMatchObject([{ mode: 'followup' }])
  if (isRunning) {
    await dispatch('a', 'x', 'urgent-work', 2)
    await finish('x', 2, inbound('x'), 'partial failure', 'error')
    expect(received('a').at(-1)).toMatchObject({ mode: 'steer' })
  }
})

it('serializes overlapping drains for one run and coalesces three child completions into one wake', async () => {
  team.push(seat('w', 'a'))
  await dispatch('root', 'b', 'other group task')
  for (const id of ['x', 'y', 'w']) await dispatch('a', id, 'task ' + id)
  const busy = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  flush.mockImplementationOnce(async () => {
    busy.resolve()
    await release.promise
    return true
  })
  const first = finish('b', 1, inbound('b'), 'other group')
  await busy.promise
  const plan = vi.spyOn(bus, 'directReceipts')
  const second = ['x', 'y', 'w'].map(id => finish(id, 1, inbound(id), 'result ' + id))
  const cleanup = settlement.flush()
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(plan).not.toHaveBeenCalled()
    expect(received('a')).toHaveLength(0)
  } finally {
    release.resolve()
    await cleanup
  }
  expect((await first)?.status).toBe('confirmed')
  expect((await Promise.all(second)).map(r => r?.status)).toEqual(['confirmed', 'confirmed', 'confirmed'])
  expect(received('a').map(c => c.mode)).toEqual(['followup'])
  const packed = received('a')[0].msg.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
  expect(packed).toContain('result x')
  expect(packed).toContain('result y')
  expect(packed).toContain('result w')
})

it('reconciles a child that finishes before the delegation receipt is confirmed', async () => {
  await dispatch('root', 'a', 'task A')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  flush.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return true
  })
  const sent = dispatch('a', 'x', 'task X')
  await entered.promise
  const quickChild = finish('x', 1, inbound('x'), 'fast result')
  const cleanup = settlement.flush()
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(received('a')).toHaveLength(1)
  } finally {
    release.resolve()
    await Promise.all([sent, cleanup])
  }
  expect(await quickChild).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(await openDelegations()).toMatchObject([{ id: 'task A' }])
  expect(await finish('a', 2, inbound('a'), 'finished task A')).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(await openDelegations()).toEqual([])
})


it('keeps a completed sibling’s acknowledgement local even with old relay metadata', async () => {
  const active = 'x', publish = 'y'
  await dispatch('a', active, 'Implement active feature')
  expect(await finish(active, 1, inbound(active), 'Implementation delivered.')).toMatchObject({ action: 'wake' })
  expect(await settlement.activeDelegationsOf(run.runId, binding('a'))).toEqual([])
  expect(received('a')).toHaveLength(1)

  await dispatch(publish, active, 'Published, please confirm')
  expect(inbound(active).source).toMatchObject({ relation: 'sibling', intent: 'question' })
  expect(await finish(active, 2, inbound(active), 'Confirmed, thanks.')).toMatchObject({
    action: 'silent', status: 'confirmed', text: '',
  })
  const previousSource = ev('user/message', 31, { source: {
    kind: 'agent-message', senderSessionId: binding(publish).sessionId,
  }, content: [text('Published an older package')] })
  expect(await settle(active, [start(30, 3), previousSource, assistant(37, [text('Acknowledged.')], 3)], end('completed', 39, 3)))
    .toMatchObject({ action: 'silent', status: 'confirmed', text: '' })
  expect(received('a')).toHaveLength(1)
})

it('uses the sender display name and generation, disambiguating only duplicate active siblings', async () => {
  const uid = 'bd9d4b77-783b-4e4c-8c65-59371be6c77a'
  const operator = seat(uid + '-seat-1', 'a')
  const peer = seat(uid + '-seat-2', 'a')
  operator.displayName = 'Operator'
  peer.displayName = 'Operator'
  peer.status = 'archived'
  team.push(operator, peer)

  await dispatch(operator.parentSeatId!, operator.seatId, 'first task')
  expect((await finish(operator.seatId, 1, inbound(operator.seatId), 'first result'))?.text).toBe(
    '[Operator (gen 1) · turn 1 · agent · completed]\nfirst result')
  expect(inbound('a').source).toMatchObject({ senderName: 'Operator', senderGeneration: 1 })
  operator.currentGeneration += 1
  operator.currentSessionId = 'operator-gen-2'
  await dispatch(operator.parentSeatId!, operator.seatId, 'second gen task')
  expect((await finish(operator.seatId, 1, inbound(operator.seatId), 'second result'))?.text).toBe(
    '[Operator (gen 2) · turn 1 · agent · completed]\nsecond result')
  expect(inbound('a').source).toMatchObject({ senderName: 'Operator', senderGeneration: 2 })
  peer.status = 'active'
  await dispatch(operator.parentSeatId!, operator.seatId, 'third task')
  expect((await finish(operator.seatId, 2, inbound(operator.seatId), 'partial result', 'error'))?.text).toBe(
    '[Operator#seat-1 (gen 2) · turn 2 · agent · error · 部分结果]\npartial result')
  expect(messages().join('')).not.toContain(uid)
})

it('keeps historical intentless report receipts idempotent and honors their reference behavior', async () => {
  const historical = message('a', { intent: 'report' })
  await bus.send(historical)
  const path = join(dir, 'deliveries-' + federationDigest(run.runId) + '.json')
  const rows = JSON.parse(await readFile(path, 'utf8'))
  delete rows[0].intent
  await writeFile(path, JSON.stringify(rows))
  restart()

  expect(await bus.send(message('a'))).not.toHaveProperty('intent')
  await expect(bus.send(message('a', { intent: 'question' }))).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' })
  expect(await settle('x', [start(), relay(2)])).toMatchObject({ action: 'reference', reference: 'call-1' })
  expect(calls).toHaveLength(1)
})


it('keeps delegation open after an upward question even with non-empty waiting text, and settles normally once subsequent work runs', async () => {
  await dispatch('a', 'x', 'verify prompt')
  await dispatch('a', 'y', 'verify replay')
  await bus.send(message('a', { text: 'Should we retain caller mutation?', intent: 'question' }))
  // Non-empty filler/waiting text with zero subsequent work tools and no supervisor reply MUST NOT prematurely close the delegation!
  const waitingHistory = [start(), ev('user/message', 2, inbound('x')), ev('tool/call', 4, { name: 'send_message' }),
    ev('tool/result', 5, {}), assistant(6, [text('已发送，等待答复。')])]
  const held = await settle('x', waitingHistory)
  expect(held).toMatchObject({ action: 'silent', reference: 'call-1', closedDelegations: [] })
  expect(await settlement.stagedReportsOfParent(run.runId, binding('a'))).toEqual([])
  expect(await settlement.activeDelegationsOf(run.runId, binding('a'))).toMatchObject([
    { id: 'verify prompt' },
    { id: 'verify replay' },
  ])
  // Once a subsequent work tool runs after the question (or supervisor replies), normal settlement closes & stages the report!
  await bus.send(message('a', { deliveryId: 'call-2', text: 'Confirmed?', intent: 'question', turn: 2, senderSeq: 14 }))
  const workHistory = [start(10, 2), ev('user/message', 11, inbound('x')), ev('tool/call', 14, { name: 'send_message' }),
    ev('tool/result', 15, {}), ev('tool/call', 16, { name: 'write' }), assistant(17, [text('Prompt checks passed. Evidence attached.')], 2)]
  const report = await settle('x', workHistory, end('completed', 19, 2))
  expect(report).toMatchObject({ action: 'wake', status: 'confirmed', closedDelegations: ['verify prompt'] })
  const staged = await settlement.stagedReportsOfParent(run.runId, binding('a'))
  expect(staged).toHaveLength(1)
  expect(staged[0].text).toContain('Prompt checks passed.')
  restart()
  await settle('x', workHistory, end('completed', 19, 2))
  expect(received('a').map(c => c.mode)).toEqual(['steer', 'steer'])
  expect(await settlement.activeDelegationsOf(run.runId, binding('a'))).toMatchObject([{ id: 'verify replay' }])
})

it('keeps a pre-question answer out of the report and preserves the original delegation', async () => {
  await dispatch('a', 'x', 'verify')
  await bus.send(message('a', { text: 'What should I verify?', intent: 'question' }))
  expect(await settle('x', [start(), ev('user/message', 2, inbound('x')),
    assistant(3, [text('Earlier draft')]), assistant(7, [])])).toMatchObject({
    action: 'silent', reference: 'call-1', closedDelegations: [],
  })
  expect(await openDelegations()).toMatchObject([{ id: 'verify' }])
  expect(received('a')).toHaveLength(1)
})

it('keeps empty errors quiet without a parent obligation but honors a direct supervisor request', async () => {
  expect(await settle('x', [start(), human(2)], end('aborted'))).toMatchObject({ action: 'silent' })
  expect(received('a')).toHaveLength(0)
  const request = ev('user/message', 12, { source: { kind: 'agent-message', senderSeatId: 'a' } })
  const report = await settle('x', [start(11, 2), request], end('error', 13, 2))
  expect(report).toMatchObject({ action: 'wake', closedDelegations: [] })
  expect(report).not.toHaveProperty('urgent')
  expect(received('a')).toHaveLength(1)
})

it('buffers empty failed attempts and stops a second upward wake once the manager no longer owes a report', async () => {
  await dispatch('root', 'a', 'group')
  await dispatch('a', 'x', 'first')
  await dispatch('a', 'y', 'second')
  const exhausted = (id: string, turn: number) => {
    const seq = turn * 10
    return settle(id, [start(seq, turn), ev('user/message', seq + 1, inbound(id)),
      ev('step/start', seq + 2, { turn, step: 1 }), ev('assistant/attempt', seq + 3, { turn, step: 1, stream: [] }),
      ev('step/end', seq + 4, { turn, step: 1 })], end('error', seq + 5, turn))
  }
  expect(await exhausted('x', 1)).toMatchObject({ status: 'confirmed', closedDelegations: ['first'] })
  expect(await settlement.stagedReportsOfParent(run.runId, binding('a'))).toHaveLength(1)
  expect(received('a')).toHaveLength(1) // only the original 'group' assignment from root; x's report is staged
  expect(await exhausted('y', 1)).toMatchObject({ status: 'confirmed', closedDelegations: ['second'] })
  expect(inbound('a').source).not.toHaveProperty('urgent')
  expect(await exhausted('a', 1)).toMatchObject({ action: 'wake', closedDelegations: ['group'] })
  expect(inbound('root').source).not.toHaveProperty('urgent')
  expect(await exhausted('a', 2)).toMatchObject({ action: 'silent' })
  expect(received('root')).toHaveLength(1)
  expect(await openDelegations()).toEqual([])
})

it('keeps an exception urgent if a tool already ran even without a final body', async () => {
  await dispatch('a', 'x', 'first')
  await dispatch('a', 'y', 'second')
  expect(await settle('x', [start(), ev('user/message', 2, inbound('x')), ev('tool/call', 4, { name: 'write' })],
    end('error'))).toMatchObject({ urgent: true, deliveryMode: 'wake', closedDelegations: ['first'] })
})

it('reports work done after an upward question and closes the assignment on settlement', async () => {
  await bus.send(message('x', { from: binding('a'), deliveryId: 'assignment' }))
  const assignment = inbound('x')
  await bus.send(message('a', { intent: 'question' }))
  expect(await settle('x', [
    start(), ev('user/message', 2, assignment), ev('tool/call', 5, { name: 'write' }), assistant(6, [text('Result')]),
  ])).toMatchObject({ action: 'wake', status: 'confirmed' })
  expect(received('a').map(delivery => delivery.mode)).toEqual(['steer', 'followup'])
  expect(await settlement.activeDelegationsOf(run.runId, binding('a'))).toEqual([])
})

it.each(['zh', 'en'] as const)('rejects idle notices at splice time with no durable reservation (%s)', async locale => {
  running.add('session-y')
  resolveHook = () => running.clear()
  const note = message('y', { intent: 'notice', locale })
  expect(await bus.send(note)).toMatchObject({ accepted: false, status: 'not_sent', reason: 'recipient_idle',
    recipientWoken: false, guidance: expect.stringMatching(locale === 'zh' ? /空闲.*question.*handoff.*assign.*跳过/ : /idle.*question.*handoff.*assign.*skip/) })
  expect(calls).toEqual([])
  expect(flush).not.toHaveBeenCalled()
  expect(JSON.parse(await readFile(join(dir, 'deliveries-' + federationDigest(run.runId) + '.json'), 'utf8'))).toEqual([])
  expect(await bus.send({ ...note, intent: 'question' })).toMatchObject({ status: 'confirmed' })
  expect(calls.map(call => call.mode)).toEqual(['steer'])
})

it('warns on visible and hidden scope collisions only across active branches, including cold replay', async () => {
  const assign = (from: string, to: string, deliveryId: string, ...scopes: string[]) =>
    bus.send(message(to, { from: binding(from), deliveryId, scopes }))
  await assign('root', 'a', 'parent', ' ./src/', 'src', ' ', 'article-17')
  expect((await settlement.activeDelegationsOf('org', binding('root')))[0].scopes).toEqual(['src', 'article-17'])
  expect(await assign('a', 'x', 'child', 'src\\lib/')).not.toHaveProperty('scopeConflicts')
  expect(await assign('a', 'x', 'same', 'src/lib')).not.toHaveProperty('scopeConflicts')
  expect(await assign('a', 'y', 'prefix', 'src/library')).not.toHaveProperty('scopeConflicts')
  restart()
  expect(await assign('a', 'y', 'overlap', 'src/lib/index.ts')).toMatchObject({ status: 'confirmed', scopeConflicts: ['x'] })
  const hidden = await assign('b', 'z', 'other', 'src/lib')
  expect(hidden).toMatchObject({ status: 'confirmed', scopeConflicts: ['a'], externalScopeConflict: true })
  expect(JSON.stringify(hidden)).not.toContain('session-x')
  await expect(assign('b', 'z', 'other', 'another')).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' })
  await bus.send(message('a', { intent: 'report', deliveryId: 'close-x' }))
  team.find(s => s.seatId === 'z')!.status = 'archived'
  const released = await assign('a', 'y', 'released', 'src/lib')
  expect(released).not.toHaveProperty('scopeConflicts')
  expect(released).not.toHaveProperty('externalScopeConflict')
  expect(await assign('root', 'a', 'ancestor', 'src/lib')).not.toHaveProperty('externalScopeConflict')
})

it('transfers scoped ownership with a peer handoff and frees it on settlement', async () => {
  await bus.send(message('x', { from: binding('a'), deliveryId: 'own', scopes: ['docs'] }))
  await bus.send(message('y', { intent: 'handoff', scopes: ['docs/guide'] }))
  expect(await settle('x', [start(), relay(2)])).toMatchObject({ transfer: { scopes: ['docs/guide'] } })
  restart()
  expect(await settlement.activeDelegationsOf('org', binding('a'))).toMatchObject([{ toSeatId: 'y', scopes: ['docs/guide'] }])
  await bus.send(message('a', { from: binding('y'), intent: 'report', deliveryId: 'done' }))
  expect(await settlement.activeDelegationsOf('org', binding('a'))).toEqual([])
})

const claimScope = (id: string, scopes?: string[], seq = 3, text = 'Plan') =>
  settlement.updateOwnScopes(binding(id), seq, { briefId: 'brief-' + id, bindingRevision: 1, text }, scopes)
const ownership = (id: string) => settlement.delegationStateOf(binding(id))
const scopedSend = (from: string, to: string, deliveryId: string, scopes?: string[]) =>
  bus.send(message(to, { deliveryId, from: binding(from), scopes, intent: 'assign' }))

it.each(['zh', 'en'] as const)('delivers the same normalized assign and handoff contract exactly once (%s)', async locale => {
  for (const intent of ['assign', 'handoff'] as const) {
    const m = message('y', { locale, intent, from: binding(intent === 'assign' ? 'a' : 'x'), deliveryId: intent,
      scopes: [' ./a\\b/ ', 'a/b', '', ' doc-1 '] })
    await bus.send(m)
    const retry = await bus.send({ ...m, scopes: ['a/b', 'doc-1'] })
    expect(retry).toMatchObject({ status: 'confirmed', scopes: ['a/b', 'doc-1'] })
    expect(retry).not.toHaveProperty('scopeConflicts')
    expect(calls.at(-1)?.msg.source).toMatchObject({ intent, scopes: ['a/b', 'doc-1'], topologyRevision: 4 })
    expect(messages().at(-1)).toContain('["a/b","doc-1"]')
    expect(messages().at(-1)).toMatch(locale === 'zh' ? /未列出.*先核实/ : /Confirm unlisted.*before acting/)
  }
  expect(calls).toHaveLength(2)
  await bus.send(message('y', { from: binding('a'), deliveryId: 'plain', locale }))
  expect(messages().at(-1)).toBe(locale === 'zh' ? '[上级来信 · a · assign]\nchanges' : '[Supervisor message · a · assign]\nchanges')
  expect(calls.at(-1)?.msg.source).not.toHaveProperty('scopes')
  await bus.send(message('y', { deliveryId: 'ask', intent: 'question', scopes: ['.'] }))
  expect(calls.at(-1)?.msg.source).not.toHaveProperty('scopes')
})

it('projects only one direct branch and caller labels in a four-level chain, including a root claim', async () => {
  team = [seat('root', null), seat('a', 'root'), seat('hidden-manager', 'a'), seat('hidden-worker', 'hidden-manager')]
  await scopedSend('root', 'a', 'one')
  await scopedSend('a', 'hidden-manager', 'two', ['other'])
  const send = await scopedSend('hidden-manager', 'hidden-worker', 'three', ['a/b/secret'])
  expect(send).not.toHaveProperty('scopeConflicts')
  expect(await claimScope('root', ['./a\\b/', 'a/b', '  '])).toEqual({
    ownershipTransferState: 'pending_release', ownScopes: ['a/b'], subtreeScopeConflicts: [{ childSeat: 'a', scopes: ['a/b'] }],
  })
  expect(await claimScope('root', ['.'])).toEqual({
    ownershipTransferState: 'pending_release', ownScopes: ['.'], subtreeScopeConflicts: [{ childSeat: 'a', scopes: ['.'] }],
  })
  restart()
  const reverse = await scopedSend('hidden-manager', 'hidden-worker', 'four', ['doc-23'])
  expect(reverse).toMatchObject({ status: 'confirmed', externalScopeConflict: true })
  expect(reverse).not.toHaveProperty('scopeConflicts')
  expect(await claimScope('root', [])).toEqual({ ownScopes: [] })
  const clean = await scopedSend('hidden-manager', 'hidden-worker', 'five', ['doc-23'])
  expect(clean).not.toHaveProperty('externalScopeConflict')
  expect(clean).not.toHaveProperty('ownershipTransferState')
})

it('serializes concurrent personal claims, masks hidden branches and disambiguates local names', async () => {
  const [first, second] = await Promise.all([claimScope('a', ['doc']), claimScope('b', ['doc/part'])])
  expect(first).toEqual({ ownScopes: ['doc'] })
  expect(second).toEqual({ ownershipTransferState: 'pending_release', ownScopes: ['doc/part'], scopeConflicts: ['a'] })
  team.push(seat('secret', 'x'))
  expect(await claimScope('x', ['doc/part'])).toEqual({
    ownershipTransferState: 'pending_release', ownScopes: ['doc/part'], scopeConflicts: ['a'], externalScopeConflict: true,
  })
  for (const row of team.filter(s => s.parentSeatId === 'root')) row.displayName = 'Team'
  expect(await claimScope('root', ['doc'])).toEqual({ ownershipTransferState: 'pending_release', ownScopes: ['doc'], subtreeScopeConflicts: [
    { childSeat: 'Team', childSeatId: 'a', scopes: ['doc'] },
    { childSeat: 'Team', childSeatId: 'b', scopes: ['doc'] },
  ] })
  await claimScope('root', [])
  expect(await scopedSend('root', 'b', 'overlap', ['doc'])).toMatchObject({ scopeConflicts: ['Team (a)'], externalScopeConflict: true })
})

it('keeps ownership across idle Fan-In and restart, releases on the final turn, and ignores stale end replay', async () => {
  team = [seat('root', null), seat('a', 'root')]
  await claimScope('root', ['doc'])
  await scopedSend('root', 'a', 'work', ['src'])
  await settle('root', [start(), human(2)])
  restart()
  expect(await ownership('root')).toMatchObject({ ownScopes: ['doc'], active: [{ scopes: ['src'] }] })
  await bus.send(message('root', { from: binding('a'), intent: 'report', deliveryId: 'return' }))
  await settle('root', [start(10, 2), human(11)], end('completed', 15, 2))
  restart()
  expect(await ownership('root')).toEqual({ ownScopes: [], active: [], buffered: false })
  await claimScope('root', ['new'], 20)
  await settle('root', [start(10, 2), human(11)], end('completed', 15, 2))
  expect((await ownership('root')).ownScopes).toEqual(['new'])
})

it('keeps the supervisor claim during an open inbound assignment and releases after actual completion', async () => {
  await scopedSend('root', 'a', 'work', ['docs'])
  expect(await claimScope('a', ['docs/page'])).toEqual({ ownScopes: ['docs/page'] })
  await bus.send(message('root', { from: binding('a'), deliveryId: 'blocker', intent: 'question' }))
  await settle('a', [start(), relay(2)])
  expect((await ownership('a')).ownScopes).toEqual(['docs/page'])
  await bus.send(message('root', { from: binding('a'), deliveryId: 'done', intent: 'report', turn: 2 }))
  await settle('a', [start(10, 2), relay(11)], end('completed', 15, 2))
  expect((await ownership('a')).ownScopes).toEqual([])
})

it.each(['reset', 'remove', 'shrink', 'archive', 'archive-run'])('prunes claims and edges on %s and never resurrects them', async action => {
  const original = structuredClone(team)
  await claimScope('a', ['doc'])
  await scopedSend('a', 'x', 'open', ['src'])
  expect(await claimScope('b', ['doc', 'src'])).toHaveProperty('ownershipTransferState', 'pending_release')
  if (action === 'reset') Object.assign(team[1], { currentGeneration: 2, currentSessionId: 'replacement' })
  if (action === 'remove') team[1].status = 'archived'
  if (action === 'shrink') team = team.slice(0, 1)
  if (action === 'archive') restart({ isArchived: id => id === 'session-a' })
  if (action === 'archive-run') restart({ isRunArchived: () => true })
  await settlement.reconcile('org')
  team = original
  restart()
  expect(await ownership('a')).toEqual({ ownScopes: [], active: [], buffered: false })
  expect(await claimScope('b', ['doc', 'src'])).toEqual({ ownScopes: ['doc', 'src'] })
})

it('keeps Commit0 C main.py pending across retries and a new narrower assignment until E1 settles', async () => {
  team = [seat('R', null), seat('I', 'R'), seat('T', 'R'), seat('E1', 'I'), seat('G', 'T')]
  // Commit0 C delivery records, with private text replaced. The unscoped T@94 cannot itself warn.
  await scopedSend('I', 'E1', 'I45', modules('cli', 'main'))
  const assign = (id: string) => scopedSend('T', 'G', id, modules('main'))
  const check = (receipt: unknown) => {
    expect(receipt).toMatchObject({ status: 'confirmed', ownershipTransferState: 'pending_release', externalScopeConflict: true })
    expect(JSON.stringify(receipt)).not.toContain('E1')
  }
  for (const receipt of await Promise.all([assign('T49'), assign('T49')])) check(receipt)
  restart()
  await scopedSend('I', 'E1', 'I96', modules('cli'))
  expect(await scopedSend('T', 'G', 'T94')).not.toHaveProperty('ownershipTransferState')
  check(await assign('T49'))
  for (const deliveryId of ['E1@89', 'E1@96']) {
    await bus.send(message('I', { from: binding('E1'), intent: 'question', deliveryId }))
    check(await assign('T49'))
  }
  expect(await settle('E1', [start(), ev('user/message', 2, inbound('E1')), ev('tool/call', 100, { name: 'write' }), assistant(164, [text('Done.')])],
    end('completed', 165))).toMatchObject({ closedDelegations: ['I45', 'I96'] })
  const released = await assign('T49')
  expect(calls.filter(c => c.id === binding('G').sessionId)).toHaveLength(2)
  expect(await assign('after')).not.toHaveProperty('ownershipTransferState')
  expect(released).not.toHaveProperty('ownershipTransferState')
  expect(released).not.toHaveProperty('externalScopeConflict')
})

// Replay the order and scope sets of Commit0 v6, with no model or private conversation content.
const modules = (...names: string[]) => names.map(name => 'cookiecutter/' + name + '.py')
it.each(['D', 'C'])('replays v6 %s ownership ordering and permits the settled ZIP takeover', async arm => {
  team = [seat('R', null), seat('I', 'R'), seat('T', 'R'), seat('E', 'I'), seat('F', 'I'),
    seat('A', 'T'), seat('G', 'T'), seat('G1', arm === 'C' ? 'T' : 'G'), seat('G2', arm === 'C' ? 'T' : 'G')]
  const i = modules('cli', 'main', 'prompt', 'exceptions', 'config')
  const t = modules('generate', 'repository', 'vcs', 'zipfile', 'hooks')
  const remaining = modules('utils', 'environment', 'extensions', 'find', 'replay', 'log')
  await scopedSend('R', 'I', 'R34', i)
  await scopedSend('R', 'T', 'R36', t)
  expect(calls.map(c => c.msg.source)).toMatchObject([{ scopes: i }, { scopes: t }])
  if (arm === 'D') {
    await scopedSend('I', 'E', 'I36', modules('main', 'cli', '__main__'))
    await scopedSend('I', 'F', 'I38', modules('prompt', 'replay'))
    await scopedSend('T', 'A', 'T36', modules('repository', 'vcs', 'zipfile', 'find'))
    await scopedSend('T', 'G', 'T38', modules('generate', 'environment', 'hooks', 'extensions'))
    expect(await claimScope('R', remaining, 48)).toEqual({ ownershipTransferState: 'pending_release', ownScopes: remaining, subtreeScopeConflicts: [
      { childSeat: 'I', scopes: modules('replay') },
      { childSeat: 'T', scopes: modules('environment', 'extensions', 'find') },
    ] })
    await bus.send(message('T', { from: binding('A'), deliveryId: 'A-done', intent: 'report' }))
  } else {
    expect(await claimScope('R', remaining, 43)).toEqual({ ownScopes: remaining })
    expect(await scopedSend('T', 'G', 'T41', modules('main'))).toMatchObject({ scopeConflicts: ['I'] })
    expect(await scopedSend('T', 'G1', 'T43', modules('find', 'generate'))).toMatchObject({ status: 'confirmed', scopeConflicts: ['R'] })
    expect(await scopedSend('T', 'G2', 'T45', modules('environment', 'extensions', 'hooks'))).toMatchObject({ scopeConflicts: ['R'] })
  }
  expect(await claimScope('R', modules('zipfile'))).toHaveProperty('subtreeScopeConflicts')
  for (const id of ['G', ...(arm === 'C' ? ['G1', 'G2'] : [])])
    await bus.send(message('T', { from: binding(id), deliveryId: id + '-done', intent: 'report' }))
  await bus.send(message('R', { from: binding('T'), deliveryId: 'T-done', intent: 'report' }))
  expect(await claimScope('R', modules('zipfile'), 289)).toEqual({ ownScopes: modules('zipfile') })
})

it('routes wake deliveries by causal authority: downward child steers, upward/sibling followup, idle followup, and idempotent retries', async () => {
  // Running targets: downward child assign -> steer; upward non-urgent & sibling -> followup; notice -> inject
  running.add('session-y').add('session-a').add('session-x')
  await bus.send(message('y', { deliveryId: 'sib-q-run', mode: 'wake', intent: 'question' }))
  await bus.send(message('y', { deliveryId: 'sib-h-run', mode: 'wake', intent: 'handoff' }))
  await bus.send(message('a', { deliveryId: 'up-q-run', mode: 'wake', intent: 'question' }))
  await bus.send(message('x', { from: binding('a'), deliveryId: 'down-a-run', mode: 'wake', intent: 'assign' }))
  await bus.send(message('y', { deliveryId: 'sib-notice-run', mode: 'wake', intent: 'notice' }))
  expect(calls.map(c => [c.msg.source.kind === 'agent-message' && 'deliveryId' in c.msg.source ? c.msg.source.deliveryId : '', c.mode])).toEqual([
    ['sib-q-run', 'followup'],
    ['sib-h-run', 'followup'],
    ['up-q-run', 'followup'],
    ['down-a-run', 'steer'],
    ['sib-notice-run', 'inject'],
  ])

  // Idle targets: wake -> followup for all relations; notice -> rejected (recipient_idle)
  running.clear()
  calls.length = 0
  await bus.send(message('y', { deliveryId: 'sib-q-idle', mode: 'wake', intent: 'question' }))
  await bus.send(message('a', { deliveryId: 'up-q-idle', mode: 'wake', intent: 'question' }))
  await bus.send(message('x', { from: binding('a'), deliveryId: 'down-a-idle', mode: 'wake', intent: 'assign' }))
  expect(calls.map(c => [c.msg.source.kind === 'agent-message' && 'deliveryId' in c.msg.source ? c.msg.source.deliveryId : '', c.mode])).toEqual([
    ['sib-q-idle', 'followup'],
    ['up-q-idle', 'followup'],
    ['down-a-idle', 'followup'],
  ])
  expect(await bus.send(message('y', { deliveryId: 'sib-notice-idle', mode: 'wake', intent: 'notice' }))).toMatchObject({
    accepted: false, status: 'not_sent', reason: 'recipient_idle', recipientWoken: false,
  })

  // Idempotent retry across followup queue (including legacy unconfirmed sibling steer -> followup upgrade)
  calls.length = 0
  running.add('session-y')
  flush.mockResolvedValueOnce(false)
  const retryHandoff = message('y', { deliveryId: 'retry-handoff', mode: 'followup', intent: 'handoff' })
  expect(await bus.send(retryHandoff)).toMatchObject({ status: 'unconfirmed', requestedMode: 'followup' })
  restart()
  expect(await bus.send(retryHandoff)).toMatchObject({ status: 'confirmed', requestedMode: 'followup' })
  expect(calls).toHaveLength(1)

  calls.length = 0
  flush.mockResolvedValueOnce(false)
  const legacySibling = message('y', { deliveryId: 'legacy-sib', mode: 'steer', intent: 'question' })
  expect(await bus.send(legacySibling)).toMatchObject({ status: 'unconfirmed', requestedMode: 'steer' })
  restart()
  expect(await bus.send({ ...legacySibling, mode: 'followup' })).toMatchObject({ status: 'confirmed', requestedMode: 'steer' })
  expect(calls).toHaveLength(1)
})

it('localizes settlement fallback strings and reconcile wakeups by run locale', async () => {
  restart({ localeOf: () => 'en' })
  await dispatch('a', 'x', 'assigned work')
  const partial = await settle('x', [start(1), relay(2)], end('error'))
  expect(partial?.text).toContain('error · partial result')
  expect(partial?.text).toContain('No final text in this turn')

  // Peer handoff fallback in English
  await dispatch('a', 'x', 'handoff task')
  await bus.send(message('y', { deliveryId: 'en-handoff', intent: 'handoff', turn: 2, senderSeq: 14 }))
  const handedOff = await settle('x', [start(11, 2), relay(12)], end('completed', 19, 2))
  expect(handedOff?.text).toContain('Handed off to peer.')

  // Reconcile wakeup localized for zh vs en via wakeBufferedSettlements & settlement.reconcile
  for (const [locale, expected] of [
    ['zh', '其余委派状态已变更，请查看已缓冲的汇报。'],
    ['en', 'The remaining delegation changed. Review the buffered reports.'],
  ] as const) {
    const enqueued: UserMessage[] = []
    const localBus = new FederationTransport(store, dir, {
      async resolveAgent() {
        return {
          accepted: async () => new Set(),
          isRunning: () => false,
          hasBufferedSettlements: () => true,
          enqueue: (_mode, msg) => { enqueued.push(msg) },
          flush: async () => true,
        }
      },
    })
    const localSettlement = new FederationSettlement(localBus, { localeOf: () => locale })
    await localBus.wakeBufferedSettlements(binding('a'), async () => true, 'reconcile', locale)
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0].source).toMatchObject({ kind: 'team-fan-in-ready', form: 'notice' })
    expect(enqueued[0].content).toEqual([{ type: 'text', text: expected }])
    await localSettlement.dispose()
  }
})
