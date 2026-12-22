import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
// Native-mode slice of federation-host-runtime.test.ts. That file registers its own
// tests and doesn't export boot(). Use the same DSH plugins and a local scripted stream.
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import Schedule from '@deepseek-ai/dsh-schedule'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SessionReferences from '@deepseek-ai/dsh-session-reference'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  createUserMessage,
  type StreamChunk,
  type GenerateOptions,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import Workspace from '@deepseek-ai/dsh-workspace'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Teams from '@deepseek-ai/dsh-agent-team'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { rootBinding } from '../src/host/federation/transport.js'
import type { FederationRuntime } from '../src/host/federation/runtime.js'
import type RoleTeam from '../src/host/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'

class Catalog extends Query {
  async searchSessions(): Promise<never> {
    throw new Error('Outside this fixture')
  }
  async searchEvents(): Promise<never> {
    throw new Error('Outside this fixture')
  }
}
// Text-only integration tests do not stage browser uploads.
class TextUploads extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fileUploads')
  }
  registerAgentResolver() {
    return () => {}
  }
  bindPrompt() {
    return { commit() {}, [Symbol.dispose]() {} }
  }
}

type ScriptedCall = { name: string; args?: Record<string, unknown> }
type Reply = { calls?: ScriptedCall[]; text?: string }
class Adapter extends LlmAdapter {
  async listModels(provider: string) { return [{ id: 'fixture', name: 'fixture', provider }] }
  async resolveModel(provider: string, id: string) { return { id, provider, name: id } }
  readonly pending = new Map<string, { request: GenerateOptions; reply: (response: Reply) => void }>()
  stopping = false

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.stopping) { yield { type: 'finish', reason: { kind: 'stop' } }; return }
    const id = request.sessionId!
    const response = await new Promise<Reply>(reply => this.pending.set(id, { request, reply }))
    this.pending.delete(id)
    const calls = response.calls ?? []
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

    const text = response.text ?? ''
    if (text) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let folder: string, cwd: string, ctx: Context, service: RoleTeam, model: Adapter
const roleId = 'reviewer'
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
    plugins: [
      { id: 'fs', name: '@deepseek-ai/dsh-tool-fs' },
      {
        id: 'collaborate',
        name: '@deepseek-ai/dsh-tool-subagent-control',
        config: { interrupt: false },
      },
    ],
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

  await ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(folder, 'roles') })
  service = ctx.roleTeam
}

beforeEach(async () => {
  folder = await mkdtemp(join(process.cwd(), 'node_modules', '.runtime-'))
  cwd = join(folder, 'project')
  await mkdir(cwd)
  await boot()

  await service.saveDocument({ roleId, text: serializeMarkdown({ id: roleId, name: 'Reviewer' }, 'RULE-47'), expectedHash: null })
})
afterEach(async () => {
  model.stopping = true
  for (const pending of model.pending.values()) pending.reply({ text: 'fixture cleanup' })
  await ctx.fiber.dispose()
  await rm(folder, { recursive: true, force: true })
})
const federationRuntime = () => (service as unknown as { federated: FederationRuntime }).federated
type HostAgent = NonNullable<ReturnType<Context['agents']['get']>>
const hostMessage = (agent: string, message: string, intent: 'assign' | 'question' | 'handoff' | 'notice' | 'report'): ScriptedCall =>
  ({ name: 'send_message', args: { agent, message, intent } })
const hostWait: ScriptedCall = { name: 'wait_agent' }

async function hostTool(agent: HostAgent, { name, args }: ScriptedCall, signal = new AbortController().signal) {
  const { results } = await ctx.tools.execute({ agent, signal, toolStep: ToolStep.capture(ctx.tools, agent),
    calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args ?? {}) }] })
  return results[0].result
}

function hostReports(agent: HostAgent) {
  return agent.session.ownEvents().filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).filter(({ source }) =>
      source.kind === 'agent-message' && 'deliveryKind' in source && source.deliveryKind === 'settlement')
}

const hostText = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')

const trace = (label: string, evidence: unknown) => console.log(label, JSON.stringify(evidence))
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const reports = (agent: HostAgent) => hostReports(agent).map(m => hostText(m.content))
async function pending(agent: HostAgent) {
  await vi.waitFor(() => expect(model.pending.has(agent.id), agent.id).toBe(true), { timeout: 3000, interval: 10 })
  return model.pending.get(agent.id)!
}

async function step(agent: HostAgent, reply: Reply, ...received: string[]) {
  const gate = await pending(agent)
  const messages = JSON.stringify(gate.request.messages)
  for (const text of received) expect(messages).toContain(text)
  gate.reply(reply)
  await vi.waitFor(() => expect(model.pending.get(agent.id) === gate).toBe(false), { interval: 5 })
  if (!reply.calls) {
    await agent.whenIdle()
    await federationRuntime().settlement.flush()
  }
}

// No model backend. Commit a fixed summary and a real replacement using the SDK
// transaction shape, so reboot must reconstruct the reduced surface from JSONL.
async function compact(session: Session) {
  const compactionId = crypto.randomUUID() as CompactionId
  const [system, ...shadowedSeqs] = session.surface.nodes
  const startSeq = shadowedSeqs[0], endSeq = shadowedSeqs.at(-1)!
  const summary = [{ type: 'text' as const, text: 'CHECKPOINT-47: order one closed.' }]
  session.append('compaction/start', { compactionId, turn: null })
  const meter = session.append('compaction/summary', {
    compactionId, summary, shadowedSeqs, shadowedRange: { start: startSeq, end: endSeq },
    shadowedTokenCount: 100, model: 'fixture', provider: 'fixture',
  })
  const checkpoint = session.append('user/message',
    createUserMessage({ source: compactCheckpointSource(compactionId), content: summary }),
    { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [...shadowedSeqs, meter.seq] })
  session.append('compaction/end', { compactionId, turn: null })
  expect(session.surface.nodes).toEqual([system, checkpoint.seq])
  expect('flush' in ctx.sessions && typeof ctx.sessions.flush === 'function' && await ctx.sessions.flush(session)).toBe(true)
  trace('checkpoint', { shadowedSeqs, checkpoint: checkpoint.seq })
  return checkpoint.seq
}

it('keeps a corrected order live through a peer handoff and late evidence, then rebinds on replay', async () => {
  const team = await service.createFederatedTeam({
    operationId: 'chain', workspaceCwd: cwd, title: 'Order 47', locale: 'en', leaderSeatId: 'chief',
    seats: [
      { seatId: 'chief', displayName: 'Chief', roleId, parentSeatId: null },
      { seatId: 'stock', displayName: 'Stock', roleId, parentSeatId: 'chief', brief: 'STOCK-OLD: reserve ten.' },
      { seatId: 'bill', displayName: 'Billing', roleId, parentSeatId: 'chief' },
      { seatId: 'source', displayName: 'Source', roleId, parentSeatId: 'stock' },
      { seatId: 'peer', displayName: 'Peer', roleId, parentSeatId: 'stock' },
      { seatId: 'slow', displayName: 'Slow', roleId, parentSeatId: 'stock' },
    ],
  })
  const { runId, topologyRevision } = team.run
  const seat = (id: string) => team.seats.find(s => s.seatId === id)!
  const agent = (id: string) => ctx.agents.get(seat(id).currentSessionId as SessionId)!
  const active = async (id: string) => (await federationRuntime().settlement.activeDelegationsOf(runId, rootBinding(seat(id))))
  const open = async (id: string) => (await active(id)).map(d => d.toSeatId).sort()
  const move = (operationId: string) => service.commitTeamReorg({
    runId, operationId, expectedTopologyRevision: topologyRevision,
    draft: { leaderSeatId: 'chief', seats: team.seats.map(({ status, tenure, updatedAt, ...s }) =>
      s.seatId === 'peer' ? { ...s, parentSeatId: 'bill' } : s) },
  })
  const root = agent('chief'), stock = agent('stock'), source = agent('source'), peer = agent('peer'), slow = agent('slow')
  const followUp = await hostTool(stock, { name: 'team_task_create', args: { title: 'Archive the evidence later', owner: 'Peer' } })
  expect(followUp.isError).toBeFalsy()
  const { taskId } = followUp.value as { taskId: string }
  const first = 'V1: book 110'
  const correction = 'V2: book 105'
  root.followup(input(first))
  await step(root, { calls: [hostMessage('Stock', first, 'assign')] }, first)
  await step(root, { text: 'Assigned to Stock.' })
  await step(stock, { calls: [hostMessage('Source', 'Check reserve', 'assign'), hostMessage('Slow', first, 'assign')] }, first)
  await step(stock, { text: 'Both checks pending.' })
  await pending(slow)
  const [original] = await active('chief')
  expect(original.toSeatId).toBe('stock')
  const assertOpen = async (label: string, targets: string[]) => {
    const children = await open('stock')
    expect(children).toEqual(targets)
    expect(await active('chief')).toContainEqual(original)
    expect(reports(root)).toEqual([])
    trace(label, { chief: await open('chief'), stock: children, chiefReports: reports(root) })
  }
  await step(source, { calls: [hostMessage('Stock', 'Who verifies reserve?', 'question')] }, 'Check reserve')
  await step(source, { text: 'Who verifies reserve?' })
  await assertOpen('question', ['slow', 'source'])
  await step(stock, { calls: [hostMessage('Source', 'Pass to Peer', 'question')] }, 'Who verifies reserve?')
  await step(stock, { text: 'Awaiting transfer.' })
  const transfer = 'Verify reserve for order 47'
  await step(source, { calls: [hostMessage('Peer', transfer, 'handoff')] }, 'Pass to Peer')
  await step(source, { text: transfer })
  const peerFirst = JSON.stringify((await pending(peer)).request.messages)
  expect(peerFirst).toContain('STOCK-OLD')
  expect(peerFirst).toContain(transfer)
  await assertOpen('handoff', ['peer', 'slow'])
  await expect(move('busy')).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
  expect((await service.getFederatedTeam({ runId })).run.topologyRevision).toBe(topologyRevision)
  trace('busy reorg rejected', { peer: peer.status, slow: slow.status, topologyRevision })
  root.followup(input(correction))
  await step(root, { calls: [hostMessage('Stock', correction, 'question')] }, correction)
  await step(root, { text: 'Recheck requested.' })
  await step(stock, { text: 'Holding for results.' }, correction)
  await assertOpen('correction', ['peer', 'slow'])
  const receipts = [
    ...(await federationRuntime().transport.directReceipts(rootBinding(seat('chief')), 1)),
    ...(await federationRuntime().transport.directReceipts(rootBinding(seat('chief')), 2)),
  ]
  expect(receipts.map(r => [r.to.seatId, r.intent])).toEqual([['stock', 'assign'], ['stock', 'question']])
  expect((await active('chief')).map(edge => edge.id).sort()).toEqual(receipts.map(r => r.deliveryId).sort())
  trace('distinct open receipts', receipts.map(r => ({ target: r.to.seatId, intent: r.intent, id: r.deliveryId })))
  await step(peer, { text: 'Reserve=10' }, transfer)
  await assertOpen('partial', ['slow'])
  expect(stock.status).toBe('idle')
  expect(stock.inbox.nextStep).toEqual([])
  expect(await federationRuntime().settlement.stagedReportsOfParent(runId, rootBinding(seat('stock'))))
    .toContainEqual(expect.objectContaining({
      from: expect.objectContaining({ seatId: 'peer' }),
      text: expect.stringContaining('Reserve=10'),
    }))
  expect(JSON.stringify((await pending(slow)).request.messages)).not.toContain(correction)
  await step(slow, { text: 'Late V1 available=100' }, first)
  await assertOpen('late V1 before recheck', [])
  await pending(stock)
  const received = stock.session.ownEvents().filter(e => e.type === 'user/message')
    .filter(e => e.data.source.kind === 'agent-message')
    .map(e => ({ seq: e.seq, text: hostText(e.data.content) }))
  expect(received.slice(-2).map(m => m.text)).toEqual([
    '[Supervisor message · Chief · question]\n' + correction,
    expect.stringContaining('Reserve=10'),
  ])
  expect(received.at(-1)!.text).toContain('Late V1 available=100')
  trace('actual Stock inputs before recheck', received)
  const redo = 'V2: book 105 minus reserve 10'
  await step(stock, { calls: [hostMessage('Slow', redo, 'assign')] }, correction, 'Reserve=10', 'Late V1 available=100')
  await step(stock, { text: 'Old result needs a fresh check.' })
  await assertOpen('late V1 and explicit recheck', ['slow'])
  await step(slow, { text: 'V2 available=95' }, redo)
  await step(stock, { text: 'Final stock V2=95' }, correction, 'Reserve=10', 'V2 available=95')
  await step(root, { text: 'Order one closed.' }, 'Final stock V2=95')
  expect(await open('chief')).toEqual([])
  expect(await open('stock')).toEqual([])
  expect(reports(root)).toEqual([expect.stringContaining('Final stock V2=95')])
  for (const text of ['Reserve=10', 'Late V1 available=100', 'V2 available=95'])
    expect(reports(stock).filter(r => r.includes(text))).toHaveLength(1)
  trace('first close', { stock: reports(stock), chief: reports(root), openChief: await open('chief'), openStock: await open('stock') })
  const originalStock = reports(stock), originalChief = reports(root)

  const moved = await move('quiet')
  expect(moved.seats.find(s => s.seatId === 'peer')).toMatchObject({
    parentSeatId: 'bill', currentSessionId: peer.id, currentGeneration: 1,
  })
  expect(await service.saveScopedBrief({
    runId, ownerSeatId: 'bill', expectedHash: null, text: 'BILL-NEW: check invoices.',
  })).toMatchObject({ ok: true })
  expect(moved.tasks.tasks.find(t => t.taskId === taskId)).toMatchObject({
    assignedBySeatId: 'stock', ownerSeatId: 'peer', status: 'pending', needsHandoff: true,
  })
  const previous = peer.session.ownEvents().filter(e => e.type === 'user/message').filter(e => peer.session.surface.nodes.includes(e.seq))
  const projections = ['team-topology', 'team-policy', 'team-scoped-brief', 'team-task-reminder']
  const covered = previous.filter(e => projections.includes(e.data.source.kind)).map(e => ({ seq: e.seq, kind: e.data.source.kind }))
  expect(covered.map(e => e.kind).sort()).toEqual([...projections].sort())
  trace('pre-compaction projections', covered)
  const checkpoint = await compact(peer.session)
  await ctx.fiber.dispose()
  await boot()
  const restored = await service.getFederatedTeam({ runId })
  for (const s of team.seats) {
    const result = await ctx.sessionController.resolveAgent(s.currentSessionId as SessionId)
    if ('error' in result) throw result.error
  }
  const next = agent('peer'), old = agent('stock'), billing = agent('bill'), chief = agent('chief')
  expect(restored.seats.find(s => s.seatId === 'peer')?.parentSeatId).toBe('bill')
  expect(next.session.surface.nodes.slice(1)).toEqual([checkpoint])
  expect(model.pending.size).toBe(0)
  expect(await open('chief')).toEqual([])
  expect(await open('stock')).toEqual([])
  expect(reports(chief)).toEqual(originalChief)
  for (const [actor, call] of [
    [old, hostMessage('Peer', 'Old assignment', 'assign')],
    [next, hostMessage('Stock', 'Old destination', 'question')],
    [old, { name: 'interrupt_agent', args: { agent: 'Peer', expectedTurn: 1, expectedGeneration: 1 } }],
  ] as const) {
    const denied = await hostTool(actor, call)
    expect(denied.isError).toBe(true)
    expect(hostText(denied.content)).toContain('ADDRESS_UNAVAILABLE')
    trace('denied', { tool: call.name, target: call.args?.agent, result: hostText(denied.content) })
  }
  expect(next.status).toBe('idle')
  const roster = (await hostTool(next, { name: 'list_agents' })).value
  expect(roster).toMatchObject({ parent: { seatId: 'bill' }, siblings: [], children: [] })
  const board = (await hostTool(next, { name: 'team_task_list' })).value
  expect(board).toMatchObject({ tasks: [expect.objectContaining({ taskId, needsHandoff: true, ready: false })] })
  trace('restored roster and board', { roster, board })
  chief.followup(input('Order two'))
  await step(chief, { calls: [hostMessage('Billing', 'Verify terms', 'assign')] }, 'Order two')
  await step(chief, { text: 'Awaiting terms.' })
  await step(billing, { calls: [hostMessage('Peer', 'Check P terms', 'assign')] }, 'Verify terms', 'BILL-NEW')
  await step(billing, { text: 'Checking.' })
  const visible = JSON.stringify((await pending(next)).request.messages)
  expect(visible).not.toContain('STOCK-OLD')
  expect(visible).not.toContain('Old assignment')
  const messages = next.session.ownEvents().filter(e => e.type === 'user/message').filter(e => e.seq > checkpoint)
  for (const [kind, marker] of [
    ['agent-message', 'Check P terms'], ['team-topology', '"parent":{"name":"Billing"'],
    ['team-policy', '<team-member-policy'], ['team-scoped-brief', 'BILL-NEW'],
    ['team-task-reminder', '1 needing handoff'],
  ]) {
    const entries = messages.filter(e => e.data.source.kind === kind)
    expect(entries).toHaveLength(1)
    const text = hostText(entries[0].data.content)
    expect(text).toContain(marker)
    if (kind === 'team-scoped-brief') {
      expect(text).toContain('Withdraw the previous supervisor')
      expect(entries[0].data.source).toMatchObject({ cursor: { parentSeatId: 'bill', seatGeneration: 1 } })
    }
    if (kind === 'agent-message') expect(entries[0].data.source).toMatchObject({ senderSeatId: 'bill', intent: 'assign' })
    expect(visible).toContain(JSON.stringify(text).slice(1, -1))
    trace('first request after restart', { seq: entries[0].seq, kind, text: kind === 'team-policy' ? text.split('\n')[0] : text })
  }
  expect(await open('bill')).toEqual(['peer'])
  await step(next, { text: 'P=10 days' }, 'CHECKPOINT-47', 'RULE-47', 'Check P terms')
  await step(billing, { text: 'Final billing P=10' }, 'P=10 days')
  await step(chief, { text: 'Order two closed.' }, 'Final billing P=10')
  expect(reports(old)).toEqual(originalStock)
  expect(reports(billing)).toEqual([expect.stringContaining('P=10 days')])
  expect(reports(chief)).toEqual([expect.stringContaining('Final stock V2=95'), expect.stringContaining('Final billing P=10')])
  expect(await open('chief')).toEqual([])
  expect(await open('bill')).toEqual([])
  expect(model.pending.size).toBe(0)
  for (const recipient of [old, chief, billing]) {
    const consumed = recipient.session.ownEvents().filter(e => e.type === 'user/message')
      .filter(e => e.data.source.kind === 'agent-message' && 'deliveryKind' in e.data.source && e.data.source.deliveryKind === 'settlement')
    expect(consumed.map(e => e.data.id)).toEqual(hostReports(recipient).map(m => m.id))
  }
  trace('second close', { billing: reports(billing), chief: reports(chief), extraAtOld: reports(old).length - originalStock.length })
}, 20_000)
