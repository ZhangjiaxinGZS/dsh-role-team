import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FederationStore, federationDomain } from '../src/host/federation/store.js'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { applyTopology } from '../src/host/federation/topology.js'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { isAmbientContextSource, isSilentTeamNotice, isTranscriptMessageSource } from '../src/shared/message-taxonomy.js'
import { buildStaticSeatPrefix, installFederatedPrompt, planTopologySuffix, SeatPromptJournal } from '../src/host/federation/prompt-sync.js'
import { installFederatedTools } from '../src/host/federation/tools.js'
import { delegationTemplate, federatedPolicyRules } from '../src/shared/policy.js'
import type { LeaderPolicy } from '../src/shared/index.js'
import type { FederatedSeat, TopologyRequest } from '../src/shared/federation.js'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'

const role = { role: { meta: { id: 'review', name: 'Reviewer', summary: 'Review results.' }, body: 'Frozen role body.' } }
const names = ['send_message', 'list_agents', 'interrupt_agent', 'wait_agent', 'team_task_create', 'team_task_list',
  'team_task_get', 'team_task_update', 'update_scoped_brief', 'update_team_charter',
  'team_schedule_list', 'team_schedule_create', 'team_schedule_change']
class LocalQuery extends Query {
  async searchSessions(): Promise<never> { throw new Error('unused') }
  async searchEvents(): Promise<never> { throw new Error('unused') }
}
class LocalModel extends LlmAdapter {
  requests: GenerateOptions[] = []
  hold?: (signal: AbortSignal | undefined) => Promise<void>
  async listModels(provider: string) { return [{ id: 'model', provider, name: 'Model' }] }
  async *stream(input: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(input)
    await this.hold?.(input.signal)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let ctx: Context, root: string, topology: FederationStore, briefs: ScopedBriefStore, tasks: TeamTaskStore
const runId = 'run'
const send = vi.fn(async (_input: unknown): Promise<{ status: 'confirmed' | 'unconfirmed' }> => ({ status: 'confirmed' }))
const globalCall = vi.fn(async () => ({}))
const model = new LocalModel()
const signal = () => new AbortController().signal
const snapshot = () => ({ run: topology.read(runId).run!, seats: topology.read(runId).seats })
const sid = (seat: string) => SessionId('session-' + seat)
async function change(change: TopologyRequest['change']) {
  await applyTopology(topology, { runId, operationId: crypto.randomUUID(),
    expectedTopologyRevision: topology.read(runId).run?.topologyRevision ?? 0, change }, { runningSeatIds: [], pendingApprovalSeatIds: [] })
}
function globalTool(name: string) {
  ctx.tools.register({ name, description: 'Native ' + name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: globalCall })
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'federation-prompt-'))
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root })
  await ctx.plugin(Domains, { backend: 'json' })
  topology = new FederationStore(await ctx.storageDomain.open(federationDomain))
  briefs = new ScopedBriefStore(root)
  tasks = new TeamTaskStore(root)
  send.mockClear(); globalCall.mockClear(); model.requests = []; model.hold = undefined
  await change({ kind: 'draft', draft: { leaderSeatId: 'A', seats: [['A', null], ['B', 'A'], ['D', 'B'], ['E', 'D']].map(
    ([seat, parentSeatId]) => ({ runId, seatId: seat!, displayName: 'Name-' + seat, parentSeatId, roleId: null,
      currentGeneration: 1, currentSessionId: sid(seat!) })) } })
})
afterEach(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })

async function host(mode: 'native' | 'ptc' = 'native') {
  await mountAgentLoopTestDependencies(ctx, { tools: { mode }, workingDirectory: true })
  if (mode === 'ptc') {
    await ctx.plugin(SubprocessLocal); await ctx.plugin(SandboxLocal)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.plugin(NodePtcRuntime, { executionMode: 'per-call' })
  }
  await ctx.plugin(LocalQuery)
  const harness = await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['local'], model)
  for (const name of [...names.toReversed(), 'schedule_list']) globalTool(name)
  return async (id: string) => harness.create(sid(id), { provider: 'local', model: 'model' }, { cwd: root })
}
function scheduleServices() {
  return {
    list: vi.fn(async () => []),
    create: vi.fn(async () => ({ id: 'schedule-1' })),
    change: vi.fn(async () => true),
  }
}
const install = (agent: Agent, seatId: string, schedules = scheduleServices()) =>
  installFederatedTools(agent, runId, seatId, { topology, briefs, tasks, send, schedules })
const admit = (agent: Agent) => ToolStep.capture(ctx.tools, agent)
async function call(agent: Agent, name: string, args: object = {}, toolStep = admit(agent)) {
  const batch = await ctx.tools.execute({ agent, signal: signal(), toolStep, calls: [{ type: 'tool-call',
    id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args) }] })
  return batch.results[0].result
}
async function attachBrief(ownerSeatId: string, text: string) {
  const brief = await briefs.attachOrMoveBrief({ runId, briefId: 'brief-' + ownerSeatId, targetSeatId: ownerSeatId,
    targetDirectChildCount: 1, teamBusy: false, expectedBindingRevision: null, expectedHash: null })
  return briefs.saveScopedBrief({ runId, briefId: brief.briefId, updatedBy: 'user',
    text, expectedHash: brief.hash, expectedBindingRevision: brief.bindingRevision })
}
async function human(a: Agent) {
  a.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
  await a.whenIdle()
}
function compactNotice(agent: Agent, ...seqs: SessionEvent['seq'][]) {
  agent.session.append('compaction/summary', { compactionId: crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId,
    summary: [{ type: 'text', text: 'Compressed' }], shadowedSeqs: seqs, shadowedRange: { start: seqs[0], end: seqs.at(-1)! },
    shadowedTokenCount: 10, provider: 'local', model: 'model' })
}
const textOf = (result: Awaited<ReturnType<typeof call>>) => JSON.stringify(result.content)
const noticesOf = (agent: Agent, kind: string) => agent.session.ownEvents().filter(event => event.type === 'user/message')
  .filter(event => event.data.source.kind === kind)

it.each([['A', 'zh'], ['B', 'en']] as const)('syncs panel edits and clears to their own supervisor %s', async (seatId, locale) => {
  const create = await host(), agent = await create(seatId)
  await installFederatedPrompt(agent, runId, seatId, role, locale, topology, briefs)
  await human(agent)
  const own = () => noticesOf(agent, 'team-own-scoped-brief')
  const edit = (brief: Awaited<ReturnType<typeof attachBrief>>, text: string) => briefs.saveScopedBrief({
    runId, briefId: brief.briefId, expectedHash: brief.hash, expectedBindingRevision: brief.bindingRevision, updatedBy: 'user', text,
  })
  const brief = await attachBrief(seatId, 'First panel text')
  await human(agent)
  expect(own()).toHaveLength(1)
  expect(JSON.stringify(own()[0].data.content)).toContain('First panel text')
  const saved = await edit(brief, 'Second panel text')
  await human(agent)
  expect(JSON.stringify(own()[1].data.content)).toContain('Second panel text')
  await edit(saved, '')
  await human(agent)
  expect(JSON.stringify(own()[2].data.content)).toContain(locale === 'zh' ? '你当前的小组简报已清空。' : 'Your current group brief has been cleared.')
  await human(agent)
  expect(own()).toHaveLength(3)
})

async function writeDocument(agent: Agent, mode: 'native' | 'ptc', tool: string, text: string) {
  const callId = crypto.randomUUID() as ToolCallId
  const name = mode === 'native' ? tool : 'run_code'
  const args = mode === 'native' ? { text } : {
    code: 'await tools.' + tool + '({ text: ' + JSON.stringify(text) + ' });', description: 'Write team document',
  }
  const turn = ctx.agents.turnBoundaryOf(agent.session).lastTurn
  const abortSignal = signal()
  const { results } = await ctx.tools.execute({ agent, signal: abortSignal, toolStep: admit(agent), log: { turn, step: 1 },
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }] })
  expect(results[0].result.isError, textOf(results[0].result)).toBeFalsy()

  const events = agent.session.ownEvents()
  return {
    call: events.find(event => event.type === 'tool/call' && event.data.callId === callId)?.seq,
    result: events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)?.seq,
    dispatch: events.find(event => event.type === 'tool/ptc-dispatch' && event.data.name === tool && event.data.rootCallId === callId)?.seq,
  }
}

it.each(['native', 'ptc'] as const)('deduplicates a successful %s brief write and restores it once when the writing event is evicted', async mode => {
  const create = await host(mode), agent = await create('B')
  install(agent, 'B')
  await installFederatedPrompt(agent, runId, 'B', role, 'en', topology, briefs)
  await human(agent)
  const text = 'Owned brief from the tool'
  const write = await writeDocument(agent, mode, 'update_scoped_brief', text)
  const seq = mode === 'native' ? write.result : write.dispatch
  expect(seq).toBeDefined()
  const own = () => noticesOf(agent, 'team-own-scoped-brief')
  await human(agent)
  expect(own()).toHaveLength(0)
  compactNotice(agent, seq!)
  await human(agent); await human(agent)
  expect(own()).toHaveLength(1)
  expect(JSON.stringify(own()[0].data.content)).toContain(text)
})

it.each([['native', 'call'], ['native', 'result'], ['ptc', 'call'], ['ptc', 'result'], ['ptc', 'dispatch']] as const)(
  'suppresses a %s charter echo, syncs a panel edit and restores the charter after eviction of the %s',
  async (mode, anchor) => {
    const create = await host(mode), lead = await create('A'), report = await create('B')
    install(lead, 'A')
    await installFederatedPrompt(lead, runId, 'A', role, 'en', topology, briefs, lead.ctx,
      { taskSummaryOf: async () => ({ open: 1, handoff: 0 }) })
    await installFederatedPrompt(report, runId, 'B', role, 'en', topology, briefs)
    await human(lead)
    const notices = () => noticesOf(lead, 'team-charter')
    const initial = await writeDocument(lead, mode, 'update_team_charter', 'Original tool charter')
    await human(lead)
    expect(notices()).toHaveLength(0)
    await human(report)
    expect(JSON.stringify(noticesOf(report, 'team-charter')[0]?.data.content)).toContain('Original tool charter')

    const current = (await briefs.readCharter(runId))!
    await briefs.saveCharter({ runId, text: 'User-edited charter', expectedHash: current.hash, updatedBy: 'user' })
    await human(lead)
    expect(notices()).toHaveLength(1)
    expect(JSON.stringify(notices()[0].data.content)).toContain('User-edited charter')
    expect(initial[anchor]).toBeDefined()
    compactNotice(lead, initial[anchor]!)
    await human(lead)
    expect(notices()).toHaveLength(1)

    const latest = await writeDocument(lead, mode, 'update_team_charter', 'Latest tool charter')
    await human(lead)
    expect(notices()).toHaveLength(1)
    expect(latest[anchor]).toBeDefined()
    compactNotice(lead, latest[anchor]!)
    await human(lead); await human(lead)
    expect(notices()).toHaveLength(2)
    expect(JSON.stringify(notices()[1].data.content)).toContain('Latest tool charter')
    for (const kind of ['team-topology', 'team-policy', 'team-task-reminder'])
      expect(noticesOf(lead, kind)).toHaveLength(1)
    for (const kind of ['team-own-scoped-brief', 'team-scoped-brief-reminder'])
      expect(noticesOf(lead, kind)).toHaveLength(0)
  },
)

it('treats a retry at the first step as human input', async () => {
  const create = await host(), agent = await create('B')
  await installFederatedPrompt(agent, runId, 'B', role, 'en', topology, briefs)
  agent.followup(createUserMessage({ source: { kind: 'retry', rpcId: 'retry-1' as SessionRequestId }, content: [] }))
  await agent.whenIdle()
  expect(noticesOf(agent, 'team-scoped-brief-reminder')).toHaveLength(1)
})

it('restores all six evicted projections in one step and leaves retained context alone', async () => {
  const create = await host(), agent = await create('B')
  await briefs.saveCharter({ runId, text: 'Charter rules', expectedHash: null, updatedBy: 'user' })
  await attachBrief('A', 'Parent brief')
  await attachBrief('B', 'My group brief')
  const taskSummaryOf = vi.fn(async () => ({ open: 3, handoff: 1 }))
  await installFederatedPrompt(agent, runId, 'B', role, 'en', topology, briefs, agent.ctx, { taskSummaryOf })
  const kinds = ['team-topology', 'team-policy', 'team-charter', 'team-scoped-brief', 'team-own-scoped-brief', 'team-task-reminder']
  await human(agent)
  const original = kinds.map(kind => {
    const entries = noticesOf(agent, kind)
    expect(entries).toHaveLength(1)
    return entries[0]
  })
  const unrelated = noticesOf(agent, 'user')[0]
  compactNotice(agent, unrelated.seq)
  await human(agent)
  for (const kind of kinds) expect(noticesOf(agent, kind)).toHaveLength(1)
  expect(taskSummaryOf).toHaveBeenCalledTimes(2)
  compactNotice(agent, ...original.map(event => event.seq).sort((a, b) => a - b))
  await human(agent)
  const restored = kinds.map(kind => noticesOf(agent, kind).at(-1)!)
  expect(restored.map(event => event.data.content)).toEqual(original.map(event => event.data.content))
  expect(JSON.stringify(restored.at(-1)?.data.content)).toContain('3 open tasks on the board (1 needing handoff)')
  await human(agent)
  expect(kinds.map(kind => noticesOf(agent, kind).length)).toEqual([2, 2, 2, 2, 2, 2])
  expect(taskSummaryOf.mock.calls).toEqual([['B'], ['B'], ['B']])
})

it('checks handoffs on topology change, clears a demoted supervisor, and takes no topology lock at steady state', async () => {
  const create = await host(), agent = await create('B')
  await attachBrief('B', 'Previous group scope')
  const taskSummaryOf = vi.fn(async (_seatId: string) => ({ open: 0, handoff: 0 }))
  await installFederatedPrompt(agent, runId, 'B', role, 'zh', topology, briefs, agent.ctx, { taskSummaryOf })
  await human(agent)
  expect(noticesOf(agent, 'team-task-reminder')).toHaveLength(0)
  const transact = vi.spyOn(topology, 'transact')
  await human(agent)
  expect(transact).not.toHaveBeenCalled()
  expect(taskSummaryOf).toHaveBeenCalledTimes(1)

  taskSummaryOf.mockResolvedValueOnce({ open: 2, handoff: 1 })
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  await human(agent)
  expect(JSON.stringify(noticesOf(agent, 'team-task-reminder')[0].data.content)).toContain('2 项未完成任务（含 1 项待交接）')
  const own = () => noticesOf(agent, 'team-own-scoped-brief')
  expect(JSON.stringify(own().at(-1)?.data.content)).toContain('你当前的小组简报已清空。')
  const later = await briefs.readParentBrief(runId, 'B')
  await briefs.saveScopedBrief({ runId, briefId: later!.briefId, expectedHash: later!.hash, expectedBindingRevision: later!.bindingRevision,
    updatedBy: 'user', text: 'No longer visible to this seat' })
  transact.mockClear()
  await human(agent)
  expect(transact).not.toHaveBeenCalled()
  expect(own()).toHaveLength(2)
  expect(taskSummaryOf).toHaveBeenCalledTimes(2)
})

it('rechecks the topology when a commit lands during a steady-state brief read', async () => {
  const create = await host(), agent = await create('B')
  await attachBrief('B', 'Previous group scope')
  await installFederatedPrompt(agent, runId, 'B', role, 'en', topology, briefs)
  await human(agent)
  const list = briefs.list.bind(briefs)
  const read = vi.spyOn(briefs, 'list').mockImplementationOnce(async id => {
    await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
    return list(id)
  })
  try {
    await human(agent)
    expect(read).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(noticesOf(agent, 'team-policy').at(-1)?.data.content)).toContain('<team-member-policy')
    expect(JSON.stringify(noticesOf(agent, 'team-own-scoped-brief').at(-1)?.data.content)).toContain('Your current group brief has been cleared.')
  } finally {
    read.mockRestore()
  }
})

it('keeps the static prefix and registered tool bytes across reorg while freshly admitted tools follow authority', async () => {
  const create = await host()
  const a = await create('A'), b = await create('B'), e = await create('E')
  for (const [id, agent] of [['A', a], ['B', b], ['E', e]] as const) install(agent, id)
  await installFederatedPrompt(a, runId, 'A', role, 'en', topology, briefs)
  const admittedNames = (agent: Agent) => admit(agent).declarations.map(t => t.name)
  const signatures = (agent: Agent) => admit(agent).declarations.map(({ name, description, parameters }) =>
    ({ name, description, parameters }))
  const initialCatalog = signatures(a)
  const bytes = async () => {
    const assembly = await ctx.systemPrompt.assemble(assembleContextFor(a))
    // Authority changes the visible subset, not the remaining declarations or static role prefix.
    for (const agent of [a, b, e]) {
      const visible = admittedNames(agent)
      expect(signatures(agent)).toEqual(initialCatalog.filter(t => visible.includes(t.name)))
    }
    return Buffer.from(JSON.stringify([assembly.sections, assembly.contexts]))
  }
  const leafNames = names.filter(name => !['interrupt_agent', 'wait_agent', 'update_scoped_brief', 'update_team_charter'].includes(name))
  expect(admittedNames(a)).toEqual(names)
  expect(admittedNames(b)).toEqual(names.filter(name => name !== 'update_team_charter'))
  expect(admittedNames(e)).toEqual(leafNames)
  const prefix = Buffer.from(buildStaticSeatPrefix(role, 'A', 'en')), initial = await bytes()
  expect(initial.toString()).toContain('Frozen role body.')
  expect(initial.toString()).not.toContain('Name-B')
  await attachBrief('A', 'old')
  expect((await call(a, 'update_scoped_brief', { text: 'new' })).isError).toBeFalsy()
  await tasks.createTask(runId, { taskId: 't', ownerSeatId: 'D', assignedBySeatId: 'A', title: 'Deliver' }, 0)
  expect((await call(a, 'team_task_update', { taskId: 't', action: 'reassign', owner: 'E', expectedRevision: 1 })).isError).toBeFalsy()
  expect((await call(b, 'update_team_charter', { text: 'Manager denied' })).isError).toBe(true)
  expect((await call(b, 'update_scoped_brief', { text: 'Manager instructions' })).isError).toBeFalsy()
  const old = planTopologySuffix(null, snapshot(), 'A', 'en')
  const admission = admit(a)
  await change({ kind: 'transfer', leaderSeatId: 'B' })
  expect(await bytes()).toEqual(initial)
  expect(admittedNames(a)).toEqual(leafNames)
  expect(admittedNames(b)).toEqual(names)
  const notice = planTopologySuffix(old.cursor, snapshot(), 'A', 'en').notice
  expect(JSON.stringify(notice?.content)).toContain('revoked')
  expect((await call(a, 'update_scoped_brief', { text: 'unauthorized' }, admission)).isError).toBe(true)
  expect((await call(a, 'team_task_update', { taskId: 't', action: 'reassign', owner: 'D', expectedRevision: 2 }, admission)).isError).toBe(true)
  await change({ kind: 'move', seatId: 'A', parentSeatId: 'D' })
  expect(await bytes()).toEqual(initial)
  expect(Buffer.from(buildStaticSeatPrefix(role, 'A', 'en'))).toEqual(prefix)
  expect((await briefs.readParentBrief(runId, 'A'))?.text).toBe('new')
  expect((await tasks.read(runId)).revision).toBe(2)
  expect(globalCall).not.toHaveBeenCalled()
})

it('projects addresses and task dependencies at execution, also denying previously admitted global tools and late schedules', async () => {
  const create = await host(), b = await create('B')
  const stale = admit(b)
  install(b, 'B')
  globalTool('schedule_create')
  for (const name of ['schedule_list', 'schedule_create']) expect(ctx.tools.get(name, b)).toBeUndefined()
  for (const name of ['schedule_list', 'list_agents']) expect((await call(b, name, {}, stale)).isError).toBe(true)
  const addresses = textOf(await call(b, 'list_agents'))
  expect(addresses).toContain('Name-A')
  expect(addresses).not.toContain('Name-E')
  for (const id of ['E', 'absent', 'B']) {
    const denied = await call(b, 'send_message', { agent: id, message: 'work' })
    expect(textOf(denied)).toContain('ADDRESS_UNAVAILABLE')
  }
  expect((await call(b, 'send_message', { agent: 'D', message: 'work' })).isError).toBeFalsy()
  send.mockResolvedValueOnce({ status: 'unconfirmed' })
  expect((await call(b, 'send_message', { agent: 'D', message: 'Follow up' })).value).toMatchObject({ status: 'unconfirmed', accepted: false })
  expect(send.mock.calls[0][0]).toMatchObject({ from: { seatId: 'B', generation: 1 }, toSeatId: 'D', text: 'work' })
  await tasks.createTask(runId, { taskId: 'hidden', title: 'Secret', ownerSeatId: 'E', assignedBySeatId: 'D' }, 0)
  await tasks.createTask(runId, { taskId: 'mine', title: 'Work', ownerSeatId: 'B', assignedBySeatId: 'A', blockedBy: ['hidden'] }, 1)
  const result = await call(b, 'team_task_get', { taskId: 'mine' })
  expect(result.value).toMatchObject({ task: { externalBlocked: true, ready: false, blockedBy: [] } })
  expect(textOf(await call(b, 'team_task_list'))).not.toContain('hidden')
  expect(textOf(await call(b, 'team_task_get', { taskId: 'hidden' }))).toContain('ADDRESS_UNAVAILABLE')
  expect((await call(b, 'team_task_create', { title: 'Next', owner: 'D', blockedBy: ['hidden'], expectedRevision: 2 })).isError).toBe(true)
  expect((await call(b, 'team_task_create', { title: 'Next', owner: 'D', blockedBy: ['mine'], expectedRevision: 2 })).isError).toBeFalsy()
  expect(globalCall).not.toHaveBeenCalled()
})

it('dispatches scheduling to each seat service without a topology transaction and validates the flat timing schema', async () => {
  const create = await host(), chief = await create('A'), member = await create('E')
  const leaderSchedules = scheduleServices(), memberSchedules = scheduleServices()
  install(chief, 'A', leaderSchedules)
  install(member, 'E', memberSchedules)
  const transact = vi.spyOn(topology, 'transact')
  const draft = { title: 'Team standup', prompt: 'Report', kind: 'weekly', time: '09:15', time_zone: 'UTC', weekdays: [1] }
  for (const scope of ['seat', 'team', undefined]) {
    expect((await call(chief, 'team_schedule_create', { ...draft, scope })).isError).toBeFalsy()
    expect(leaderSchedules.create).toHaveBeenLastCalledWith({
      title: draft.title, prompt: draft.prompt, scope: scope ?? 'team',
      timing: { kind: 'weekly', weekly: { time: '09:15', time_zone: 'UTC', weekdays: [1] } },
    })
  }
  expect((await call(member, 'team_schedule_create', draft)).isError).toBeFalsy()
  expect(memberSchedules.create).toHaveBeenCalledWith(expect.objectContaining({ scope: 'seat' }))
  expect(textOf(await call(member, 'team_schedule_create', { ...draft, scope: 'team' }))).toMatch(/only the team leader/i)
  expect((await call(member, 'team_schedule_create', { ...draft, weekdays: [0] })).isError).toBe(true)
  expect(memberSchedules.create).toHaveBeenCalledTimes(1)
  expect((await call(member, 'team_schedule_list', { ownerSeatId: 'A' })).isError).toBe(true)
  expect((await call(member, 'team_schedule_list')).isError).toBeFalsy()
  expect((await call(member, 'team_schedule_change', { id: 'my-id', action: 'update', kind: 'after', after_seconds: 120 })).isError).toBeFalsy()
  expect(memberSchedules.change).toHaveBeenCalledWith(expect.objectContaining({ id: 'my-id', timing: { kind: 'after', after_seconds: 120 } }))
  expect(memberSchedules.list).toHaveBeenCalledOnce()
  expect(leaderSchedules.list).not.toHaveBeenCalled()
  expect(leaderSchedules.change).not.toHaveBeenCalled()
  expect(transact).not.toHaveBeenCalled()
})

it('uses the same scoped implementations from the native Node PTC run_code SDK', async () => {
  const create = await host('ptc'), a = await create('A')
  const schedules = scheduleServices()
  install(a, 'A', schedules)
  const program = async (code: string) => call(a, 'run_code', { code, description: 'Check neighborhood' })
  const sdk = async (toolStep = admit(a)) => (await ctx.systemPrompt.assemble({ ...assembleContextFor(a), toolStep })).sections.find(s => s.name === 'tools:sdk')!.text
  const previous = admit(a)
  const before = await sdk(previous)
  expect(before).toContain('update_team_charter')
  expect(before).not.toContain('tools.schedule_list')
  globalTool('schedule_create')
  expect(await sdk()).not.toContain('tools.schedule_create')
  const result = await program('const n = await tools.list_agents({}); await tools.send_message({agent:n.children[0].seatId,message:"From PTC"})')
  expect(result.isError, textOf(result)).toBeFalsy()
  expect(send).toHaveBeenCalledOnce()
  const scheduled = await program('const task = await tools.team_schedule_create({title:"Standup",prompt:"Review",kind:"after",after_seconds:600}); await tools.team_schedule_list({}); await tools.team_schedule_change({id:task.id,action:"pause"})')
  expect(scheduled.isError, textOf(scheduled)).toBeFalsy()
  expect(schedules.change).toHaveBeenCalledWith(expect.objectContaining({ id: 'schedule-1', action: 'pause' }))
  expect((await program('await tools.update_team_charter({text:"Only direct supervisors receive this"})')).isError).toBeFalsy()
  expect((await briefs.readCharter(runId))?.text).toBe('Only direct supervisors receive this')
  await change({ kind: 'transfer', leaderSeatId: 'B' })
  expect(await sdk()).not.toContain('update_team_charter')
  expect((await call(a, 'run_code', { code: 'await tools.update_team_charter({text:"Stale"})', description: 'Old step' }, previous)).isError).toBe(true)
  expect((await briefs.readCharter(runId))?.text).toBe('Only direct supervisors receive this')
  expect((await program('await tools.update_team_charter({text:"Revoked"})')).isError).toBe(true)
  expect((await program('await tools.update_scoped_brief({text:"Denied"})')).isError).toBe(true)
  expect((await program('await tools.schedule_list({})')).isError).toBe(true)
  expect((await program('await tools.schedule_create({})')).isError).toBe(true)
  expect(globalCall).not.toHaveBeenCalled()
})

it('cancels only a direct report still on the observed turn and generation, preserving the inbox', async () => {
  const create = await host(), a = await create('A'), b = await create('B')
  install(a, 'A')
  let entered!: () => void, finish!: () => void
  const started = new Promise<void>(r => { entered = r })
  model.hold = async () => { entered(); await new Promise<void>(r => { finish = r }) }
  const running = human(b)
  await started
  try {
    const cancel = vi.spyOn(b, 'cancel')
    const stop = (agent: string, expectedTurn: number, expectedGeneration: number) =>
      call(a, 'interrupt_agent', { agent, expectedTurn, expectedGeneration })
    expect((await call(a, 'list_agents')).value).toMatchObject({ children: [{ seatId: 'B', generation: 1, turn: 1 }] })
    for (const result of [await stop('D', 1, 1), await stop('B', 2, 1), await stop('B', 1, 0)]) expect(result.isError).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    expect((await stop('B', 1, 1)).value).toEqual({ accepted: true })
    expect(cancel).toHaveBeenCalledWith({ kind: 'parent' }, { keepInbox: true })
  } finally { finish(); await running }
})

it('appends only local changes, withdraws before loading a new parent brief and restores only evicted notices once', async () => {
  const create = await host(), d = await create('D')
  await attachBrief('A', 'TOP SECRET')
  await attachBrief('B', 'Direct instructions')
  install(d, 'D')
  await installFederatedPrompt(d, runId, 'D', role, 'en', topology, briefs)
  const events = () => d.session.ownEvents().filter(e => e.type === 'user/message')
  const notices = () => events().filter(e => e.data.source.kind === 'team-scoped-brief')
  const org = () => events().filter(e => e.data.source.kind === 'team-topology')
  await human(d)
  expect(JSON.stringify(notices().at(-1)?.data.content)).toContain('Direct instructions')
  expect(JSON.stringify(events())).not.toContain('TOP SECRET')
  compactNotice(d, events()[0].seq)
  await human(d)
  expect([org().length, notices().length]).toEqual([1, 1])
  compactNotice(d, notices()[0].seq)
  await human(d); await human(d)
  expect([org().length, notices().length]).toEqual([1, 2])
  compactNotice(d, org()[0].seq)
  await human(d); await human(d)
  expect([org().length, notices().length]).toEqual([2, 2])
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  await human(d)
  const updated = JSON.stringify(notices().at(-1)?.data.content)
  expect(updated).toMatch(/Withdraw.*TOP SECRET/)
  expect(updated).not.toContain('Direct instructions')
  expect(org()).toHaveLength(3)
  compactNotice(d, notices().at(-1)!.seq)
  await human(d); await human(d)
  expect(notices()).toHaveLength(4)
  expect(JSON.stringify(notices().at(-1)?.data.content)).toContain('TOP SECRET')
  expect(JSON.stringify(notices().at(-1)?.data.content)).not.toContain('Direct instructions')
})

it('delivers the inherited charter and leader policy to a promoted leaf on its first turn after a stopped reorg', async () => {
  const create = await host(), previousLead = await create('A'), promotedLeaf = await create('E')
  const charterText = 'Team-wide approval remains mandatory.'
  await briefs.saveCharter({ runId, text: charterText, updatedBy: 'leader', updatedBySeatId: 'A', expectedHash: null })
  await attachBrief('A', 'Former lead’s local merge path')
  for (const [id, agent] of [['A', previousLead], ['E', promotedLeaf]] as const) {
    await installFederatedPrompt(agent, runId, id, role, 'en', topology, briefs)
    await human(agent)
  }
  const latest = (agent: Agent, kind: string) => JSON.stringify(noticesOf(agent, kind).at(-1)?.data.content)
  expect(noticesOf(promotedLeaf, 'team-charter')).toHaveLength(0)
  expect(latest(promotedLeaf, 'team-policy')).toContain('<team-member-policy')
  expect(latest(previousLead, 'team-policy')).toContain('<team-leader-policy')

  const parents = new Map([['E', null], ['B', 'E'], ['D', 'B'], ['A', 'D']])
  await change({ kind: 'draft', draft: { leaderSeatId: 'E', seats: snapshot().seats.map(
    ({ runId, seatId, displayName, roleId, currentSessionId, currentGeneration }) =>
      ({ runId, seatId, displayName, roleId, currentSessionId, currentGeneration, parentSeatId: parents.get(seatId)! }),
  ) } })
  await human(promotedLeaf)
  await human(previousLead)
  expect(latest(promotedLeaf, 'team-topology')).toContain('You are now the team lead.')
  expect(latest(promotedLeaf, 'team-policy')).toContain('<team-leader-policy')
  expect(latest(promotedLeaf, 'team-charter')).toContain(charterText)
  expect(noticesOf(promotedLeaf, 'team-own-scoped-brief')).toHaveLength(0)
  expect(latest(previousLead, 'team-topology')).toContain('Previous authority over the former scope is revoked.')
  expect(latest(previousLead, 'team-policy')).toContain('The previous team lead policy is revoked.')
  expect(latest(previousLead, 'team-policy')).toContain('<team-member-policy')
  expect(latest(previousLead, 'team-charter')).toContain('Withdraw the previous team charter.')
  expect(latest(previousLead, 'team-own-scoped-brief')).toContain('Your current group brief has been cleared.')
  await human(promotedLeaf); await human(previousLead)
  expect(noticesOf(promotedLeaf, 'team-charter')).toHaveLength(1)
  expect(noticesOf(previousLead, 'team-charter')).toHaveLength(2)
})

it('anchors Chinese load notices without pushing the charter below the first level', async () => {
  await briefs.saveCharter({ runId, text: '总纲旧口径', updatedBy: 'user', expectedHash: null })
  await attachBrief('A', '原派单')
  await attachBrief('D', '旧说明')
  const load = (id: string) => new SeatPromptJournal().plan(snapshot(), id, 'zh', briefs, 'user')
  const first = await load('B')
  const leaf = await load('E')
  for (const [rows, kind] of [[first, 'team-charter'], [first, 'team-scoped-brief'], [leaf, 'team-scoped-brief']] as const) {
    const msg = rows.find(m => m.source.kind === kind)
    expect(JSON.stringify(msg?.content)).toContain(kind === 'team-charter'
      ? '以本轮用户最新直接指令或直属上级最新派单为准' : '同一直属上级的较新指令或简报可明确解除其先前的暂停')
  }
  expect(leaf.some(m => m.source.kind === 'team-charter')).toBe(false)
})

it('delivers charter and parent brief independently, restores once, and withdraws lost charter access', async () => {
  const create = await host()
  const [a, b, d] = await Promise.all(['A', 'B', 'D'].map(async id => {
    const agent = await create(id)
    await installFederatedPrompt(agent, runId, id, role, 'en', topology, briefs)
    return agent
  }))
  const charter = await briefs.saveCharter({ runId, text: 'Top-level agreement', updatedBy: 'user', expectedHash: null })
  await attachBrief('A', 'Group instructions')
  const messages = (agent: Agent) => agent.session.ownEvents().filter(e => e.type === 'user/message')
  const notices = (agent: Agent) => messages(agent).filter(e => e.data.source.kind === 'team-charter')
  for (const agent of [a, b, d]) await human(agent)
  expect(notices(a)).toHaveLength(1)
  expect(notices(b)).toHaveLength(1)
  expect(JSON.stringify(messages(b))).toContain('Group instructions')
  for (const kind of ['team-scoped-brief', 'team-charter']) {
    const loaded = messages(b).find(e => e.data.source.kind === kind)!
    expect(JSON.stringify(loaded.data.content)).toContain(kind === 'team-charter'
      ? 'latest direct user instruction or assignment from your direct supervisor' : 'brief from the same direct supervisor can explicitly lift their earlier pause')
  }
  expect(JSON.stringify(planTopologySuffix(null, snapshot(), 'E', 'en').notice)).toContain('No team delegation, brief-writing or interrupt authority.')
  expect(JSON.stringify(planTopologySuffix(null, snapshot(), 'E', 'zh').notice)).toContain('无团队派单、写简报或打断团队成员的权限。')
  expect(notices(d)).toHaveLength(0)
  expect(JSON.stringify(messages(d))).not.toContain('Top-level agreement')
  compactNotice(b, notices(b)[0].seq)
  await human(b); await human(b)
  expect(notices(b)).toHaveLength(2)
  await change({ kind: 'transfer', leaderSeatId: 'D' })
  await human(b)
  expect(JSON.stringify(notices(b).at(-1)?.data.content)).toContain('Withdraw')
  await briefs.saveCharter({ runId, text: '', updatedBy: 'user', expectedHash: charter!.hash })
  await human(a); await human(a)
  expect(notices(a)).toHaveLength(2)
  expect(JSON.stringify(notices(a).at(-1)?.data.content)).toContain('Withdraw')
})

it('keeps the root and a seat without a parent brief clear of higher-level briefs on initial delivery', async () => {
  const create = await host(), a = await create('A'), d = await create('D')
  await attachBrief('A', 'Only for immediate reports')
  for (const [id, agent] of [['A', a], ['D', d]] as const) {
    await installFederatedPrompt(agent, runId, id, role, 'en', topology, briefs)
    await human(agent)
    expect(agent.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-scoped-brief')).toEqual([])
  }
  const original = planTopologySuffix(null, snapshot(), 'A', 'en')
  await change({ kind: 'move', seatId: 'E', parentSeatId: 'B' })
  expect(planTopologySuffix(original.cursor, snapshot(), 'A', 'en').notice).toBeNull()
})

it('resets the brief reminder at a new reporting tenure and counts nested sends only once', async () => {
  const create = await host(), d = await create('D')
  await attachBrief('D', 'Review milestone')
  await installFederatedPrompt(d, runId, 'D', role, 'en', topology, briefs)
  const reminders = () => d.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-scoped-brief-reminder')
  for (let i = 0; i < 5; i++) await human(d)
  expect(reminders()).toHaveLength(0)
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  await human(d)
  expect(reminders()).toHaveLength(0)
  const parent = 'program' as ToolCallId
  function nested(i: number) {
    const data = { name: 'send_message', arguments: {}, parentCallId: parent, rootCallId: parent, subCallId: ('dispatch-' + i) as ToolCallId }
    d.session.append('tool/ptc-dispatch-start', data)
    d.session.append('tool/ptc-dispatch', { ...data, content: [], isError: false })
  }
  for (let i = 0; i < 9; i++) nested(i)
  await human(d)
  expect(reminders()).toHaveLength(0)
  nested(9)
  await human(d)
  expect(reminders()).toHaveLength(1)
  expect(JSON.stringify(reminders()[0])).toContain('Review milestone')
  await human(d)
  expect(reminders()).toHaveLength(1)
})

it('includes the incoming human turn in the new tenure and reminds on its sixth turn', async () => {
  const create = await host(), d = await create('D')
  await attachBrief('D', 'Scope review')
  await installFederatedPrompt(d, runId, 'D', role, 'en', topology, briefs)
  const reminders = () => d.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-scoped-brief-reminder')
  for (let i = 0; i < 4; i++) await human(d)
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  for (let i = 0; i < 5; i++) await human(d)
  expect(reminders()).toHaveLength(0)
  await human(d)
  expect(reminders()).toHaveLength(1)
})

it('suggests an empty group brief once per tenure on agent messages and reviews an existing brief on dispatch threshold', async () => {
  const create = await host(), d = await create('D')
  const feed = async (sender: string) => {
    d.followup(createUserMessage({ source: { kind: 'agent-message', form: 'relay', senderSessionId: sid(sender) },
      content: [{ type: 'text', text: 'Coordinate the handoff.' }] }))
    await d.whenIdle()
  }
  const reminders = () => d.session.ownEvents().filter(e => e.type === 'user/message')
    .filter(e => e.data.source.kind === 'team-scoped-brief-reminder')
  await installFederatedPrompt(d, runId, 'D', role, 'en', topology, briefs, d.ctx)
  await feed('B')
  expect(reminders()).toHaveLength(1)
  expect(JSON.stringify(reminders()[0].data.content)).toContain('You can use update_scoped_brief')
  compactNotice(d, reminders()[0].seq)
  await feed('B')
  await human(d)
  expect(reminders()).toHaveLength(1)
  const replay = new SeatPromptJournal()
  for (const event of d.session.ownEvents()) replay.observe(event)
  const hasReminder = (notices: Awaited<ReturnType<SeatPromptJournal['plan']>>) =>
    notices.some(notice => notice.source.kind === 'team-scoped-brief-reminder')
  const current = snapshot()
  expect(hasReminder(await replay.plan(current, 'D', 'en', briefs, 'agent-message'))).toBe(false)
  const nextGeneration = { ...current, seats: current.seats.map(seat =>
    seat.seatId === 'D' ? { ...seat, currentGeneration: seat.currentGeneration + 1 } : seat) }
  expect(hasReminder(await replay.plan(nextGeneration, 'D', 'en', briefs, 'agent-message'))).toBe(true)
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  await feed('A')
  expect(reminders()).toHaveLength(2)

  const brief = await attachBrief('D', 'Review milestone')
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(brief.updatedAt)))
  const dispatch = (i: number) => d.session.append('tool/call', {
    name: 'send_message', arguments: '{}', callId: ('send-' + i) as ToolCallId, turn: 1, step: 1,
  })
  for (let i = 0; i < 9; i++) dispatch(i)
  await feed('A')
  expect(reminders()).toHaveLength(2)
  dispatch(9)
  await feed('A')
  expect(reminders()).toHaveLength(3)
  expect(JSON.stringify(reminders()[2].data.content)).toContain('Review milestone')
})

it.each(['zh', 'en'] as const)('preserves the %s dispatch and courtesy acknowledgment rules', locale => {
  const acknowledgment = locale === 'zh'
    ? '无需礼貌性回复“收到”。'
    : 'Skip courtesy replies.'
  const fallback = locale === 'zh' ? '严禁因此越界自行写代码、改文件或拼临时脚本' : 'never cross boundaries to write code, edit files, or run ad-hoc scripts'
  const deliveryRule = locale === 'zh'
    ? '若联系或派发工具报错、缺失或未确认送达，必须如实汇报失败，严禁宣称已通知或对方正在执行。'
    : 'If messaging or dispatch tools fail, are unavailable, or return unconfirmed, report the failure honestly and never claim the target was notified or is executing.'
  for (const seatId of ['A', 'B', 'E']) {
    expect(buildStaticSeatPrefix(role, seatId, locale)).toContain(deliveryRule)
  }
  const failureCases = locale === 'zh'
    ? ['派发或通信工具（如 send_message）本身缺失、不可用、报错、超时或返回 unconfirmed',
      '如实向用户/上级汇报阻塞', '未确认送达前，严禁向用户或上级宣称已通知对方或对方正在执行', '来绕过派发或通信故障']
    : ['a dispatch or messaging tool is missing or unavailable, errors, times out, or returns unconfirmed',
      'report the blocker honestly to the user or supervisor', 'Without confirmed delivery, never claim that the target was notified or is executing',
      'When delivery fails, never cross boundaries to write code, edit files, or run ad-hoc scripts to bypass the failure']
  expect(delegationTemplate[locale]).toContain('update_team_brief')
  for (const part of [fallback, ...failureCases]) expect(delegationTemplate[locale]).toContain(part)
  for (const policy of [{ mode: 'delegate' }, { mode: 'balanced' }, { mode: 'custom', customText: '  shared rule  ' }] as const) {
    const leader = federatedPolicyRules(policy, locale, 'leader')
    const supervisor = federatedPolicyRules(policy, locale, 'supervisor')
    expect(leader).toMatchObject({ tag: 'team-leader-policy', mode: policy.mode })
    expect(supervisor).toMatchObject({ tag: 'group-supervisor-policy', mode: policy.mode })
    for (const rules of [leader.text, supervisor.text]) {
      expect(rules).toContain(acknowledgment)
      expect(rules).not.toContain('update_team_brief')
      for (const part of [fallback, ...failureCases, 'update_scoped_brief', 'team-topology', 'list_agents', 'team_task_*', 'send_message'])
        expect(rules).toContain(part)
      if (policy.mode === 'balanced') expect(rules).toContain(locale === 'zh' ? '简单问题直接答复' : 'Answer simple questions directly')
      if (policy.mode === 'custom') expect(rules).toContain('\nshared rule\n')
    }
    expect(leader.text).toContain('update_team_charter')
    expect(supervisor.text).not.toMatch(/update_team_charter|队长|向用户澄清|the leader|wait for confirmation/)
    const groupBoundaries = locale === 'zh'
      ? ['向直属上级确认', '用户指令永远优先级最高', '空闲时用户直接私聊，职责内独立事项直接完成答复用户，不打扰上级']
      : ['Ask your direct supervisor', 'Direct user instructions always take highest priority', 'reply directly without disturbing your supervisor']
    for (const part of groupBoundaries) expect(supervisor.text).toContain(part)
    const fallbackForDelegatedWork = locale === 'zh'
      ? '仅在无匹配下属或下属无法完成时，才兜底接手该部分'
      : 'Take over their part only if none match or they cannot finish'
    expect(supervisor.text.includes(fallbackForDelegatedWork)).toBe(policy.mode === 'delegate')
    expect(supervisor.text.includes(locale === 'zh' ? '匹配专责' : 'matching specialty')).toBe(policy.mode === 'delegate')
  }
  const member = federatedPolicyRules(undefined, locale, 'member')
  expect(member.tag).toBe('team-member-policy')
  expect(member.text).toContain(acknowledgment)
  expect(member.text).toContain(deliveryRule)
  expect(member.text).toContain(locale === 'zh'
    ? '若用户明确要求停止或改向上级已派任务，立即照办并主动用 send_message 告知直属上级'
    : 'If the user explicitly asks to stop or redirect an assigned task, comply immediately and notify your direct supervisor via send_message')
  expect(member.text).toContain(locale === 'zh'
    ? '空闲时用户直接私聊，职责内独立事项直接完成答复用户，不打扰上级'
    : 'When idle and contacted directly by the user, handle standalone requests within your role and reply directly without disturbing your supervisor')
  expect(member.text).not.toMatch(/update_scoped_brief|update_team_charter/)
})

it.each(['zh', 'en'] as const)('keeps evidence, review authority and silent notices explicit in %s', locale => {
  const shared = locale === 'zh'
    ? ['承接工作并掌握依据的人决定结果并负责', '只凭新证据改判', '原始事实或来源、可引用的依据、正式更正或需求变更',
      '职位、分歧、他人改判或对齐压力都不算证据', '被质询时重查依据', '支持质询就修正', '支持原结论就引用依据说明为何维持',
      '不同负责人的结果在同一共享依赖上冲突时，由共同上级依据双方证据裁决', '不同事项的结论有别不算冲突',
      '同级直联限同一直属上级下的成员', '请对方验证用 question，移交任务才用 handoff',
      '跨分支的实际依赖、交接或提问，逐级上报请共同上级协调', '仅向同级或下属发送无需行动的知会、非阻塞进度', 'intent: "notice"，不会唤醒对方', '向直属上级交差直接结束本轮自动结算，禁止上行 notice']
    : ['assignee with the evidence decides and owns the result', 'Revise only with new evidence',
      'primary facts or sources, citations, formal corrections or changed requirements',
      'Rank, disagreement, others’ revisions and pressure to conform do not count', 'When challenged, recheck your sources',
      'Correct confirmed errors', 'cite the evidence to explain why your conclusion stands',
      'If owners’ results conflict on a shared dependency, their common supervisor decides based on evidence from both sides',
      'Different findings on separate items do not conflict',
      'Contact peers directly only if you share an immediate supervisor', 'Use question to request verification and handoff only to transfer work',
      'Route cross-branch dependencies, handoffs or questions up the chain to the common supervisor',
      'only for passive updates and non-blocking progress to peers or direct reports', 'Finish your turn to report completion to your parent automatically. Never send a notice to your parent.']
  shared.push(...(locale === 'zh'
    ? ['空闲拒发', '实质移交用 handoff 或请共同上级 assign', '严禁为凑验证证据临时修改生产代码、正式配置或交付物插入探针']
    : ['Only running recipients', 'handoff or ask the common supervisor to assign', 'Never temporarily modify production code, official configuration or deliverables to insert probes']))
  const management = locale === 'zh'
    ? ['交付完整性、格式和验收标准', '只裁决共享依赖冲突',
      '未要求复核时，不主动复核成员结论或要求对齐', '向负责人定向追问一次，由其决定', '严禁代改或用职位施压',
      '本条替代此前的管理席协作策略', '用户指令、本条自定义规则、角色职责和任务的明确要求',
      '按指定职责、顺序和次数复核', '未指定次数时，每项要求的复核默认一次，不逐层追加']
    : ['completeness, format and acceptance criteria',
      'Resolve only shared dependency conflicts', 'Without a review requirement, do not initiate reviews or force agreement',
      'Ask the owner once only about a falsifiable spec violation', 'They decide. Never overrule them or use rank to pressure them',
      'This policy replaces earlier management policies', 'the user, this policy’s custom rules, your role and the task',
      'Honor specified review duties, order and count', 'Unless specified, perform each required review once without repeating it at every level']
  for (const policy of [undefined, { mode: 'balanced' }, { mode: 'custom', customText: 'shared rule' }] as const) {
    for (const role of ['leader', 'supervisor', 'member'] as const) {
      const { text } = federatedPolicyRules(policy, locale, role)
      for (const clause of shared) expect(text).toContain(clause)
      const zh = locale === 'zh'
      for (const phrase of zh ? ['首次派单未列项属于未核实', '并行向相关直属核实承接', '下属明确受阻或显式交回']
        : ['unknown ownership', 'Check coverage in parallel', 'reports a blocker or explicitly hands the work back'])
        expect(text.includes(phrase)).toBe(role === 'leader' && !policy)
      expect(text.includes(zh ? '可承担跨组衔接' : 'Supervisors may handle integration glue')).toBe(role === 'supervisor')
      expect(text.includes('ownScopes')).toBe(role !== 'member')
      for (const clause of locale === 'zh'
        ? ['各级管理席（含 L0）', '权限内可修', 'question 或二次 assign', '环境、沙箱、权限或外部不可达', '必须结案并向用户如实披露',
          '明确承担复核职责的席位仍应完成所指派的复核', '用户可直接解除的外部阻塞', '勿盲目放弃', '声明唯一归属', '无人认领的公共模块']
        : ['At every level including L0', 'fixable within current permissions', 'question or a second assign', 'environment, sandbox, permission or external access',
          'disclose those limits to the user', 'seats explicitly assigned to review must still perform their assigned review',
          'external blocker is user-resolvable', 'instead of blindly giving up', 'declaring sole ownership', 'unclaimed shared modules'])
        expect(text.includes(clause)).toBe(role !== 'member')
      expect(text.includes(locale === 'zh' ? '不逐项复核' : 'without item-by-item review')).toBe(role === 'supervisor')
      for (const clause of management) expect(text.includes(clause)).toBe(role !== 'member')
      expect(text).not.toMatch(/协调跨直属复核|对齐不同负责人结论|有分歧报共同上级|关键结论存疑|Verify their work|doubtful conclusions|align owners’ conclusions|cross-branch review/i)
      if (role === 'leader') expect(text.includes(locale === 'zh'
        ? '仅对自己负责且能访问的交付物和原件' : 'deliverables and originals you own and can access')).toBe(!policy)
    }
  }
})

it.each(['zh', 'en'] as const)('injects scoped ownership, handoffs and review stop conditions in %s', async locale => {
  const zh = locale === 'zh'
  const management = zh
    ? ['派单时直接交给职责匹配的直属下属', '先确认新负责人已接手', '只暂停重叠部分',
      '已覆盖验收标准且无具体缺口就放行', '禁止预防性追问', '可证伪的规格违背、遗漏分支或反例',
      '无新跨组反证不逐层复核', '简单或独立协作', '多人共写代码库或文档树']
    : ['Assign work directly to matching direct reports', 'Confirm the new owner has accepted', 'Pause only the overlapping scope',
      'Accept verifiable passing evidence', 'Never ask just in case', 'falsifiable spec violation, missing branch or counterexample',
      'without new cross-group counterevidence', 'simple or independent work', 'shared repositories or document trees']
  for (const seat of ['A', 'B', 'E']) {
    const notices = await new SeatPromptJournal().plan(snapshot(), seat, locale, briefs, 'user')
    const policy = JSON.stringify(notices.find(m => m.source.kind === 'team-policy')?.content)
    expect(policy).toContain(zh ? '不得用同级 question 绕过主管' : 'Never use peer questions to bypass the supervisor')
    for (const phrase of [...management, 'team_task_*', 'writeScopes', 'writeScopeWarnings', 'externalWriteConflict'])
      expect(policy.includes(phrase)).toBe(seat !== 'E')
    if (seat === 'A') expect(policy).toContain(zh ? '默认不替代专责成员亲自下场执行'
      : 'By default, do not execute specialist work yourself in place of a matching member.')
    if (seat === 'B') {
      expect(policy).toContain(zh ? '仅限集成、契约和无人认领的事项' : 'limited to integration, contracts and unclaimed items')
      expect(policy).toContain(zh ? '未经交接确认不得改动' : 'without a confirmed handoff')
      expect(policy).not.toMatch(/缺口向负责人求证|Ask owners about gaps/)
    }
    if (seat !== 'A') expect(policy).toContain(zh ? '仅恢复明确放行的范围' : 'Resume only the scope they release')
    expect(buildStaticSeatPrefix(role, seat, locale)).toContain(zh ? '仅等待答复时以空正文结束' : 'end without a final text')
  }
})

function expectSupervisorWorkflow(text: string | undefined, locale: 'zh' | 'en') {
  const clauses = locale === 'zh'
    ? ['并行推进职责内不依赖待回结果的工作', '不重复下属工作，明确要求的独立复核除外',
      '仅在仍缺必要结果且无事可推进时结束本轮，等待宿主 Fan-In 唤醒', '此时仅暂停，不交终稿', '收到新输入就重新判断依赖',
      '收齐必要结果并完成本组验收（交付完整性、格式和验收标准）后，才向直属上级交付汇总终稿', '禁止把局部完成当作最终 report',
      '收到 delegations_pending 时按依赖继续工作或等待，勿当作通信故障重试或声称已送达']
    : ['In parallel, do your own work that does not depend on pending results',
      'Avoid duplicating delegated work except for required independent reviews',
      'End the turn to await host Fan-In only when required results are pending and nothing can progress',
      'Pause without a final report', 'Reassess dependencies on new input', 'Deliver the consolidated report to your supervisor only after all required results arrive',
      'and your group checks completeness, format and acceptance criteria', 'Never present partial progress as the final report',
      'On delegations_pending, continue independent work or wait',
      'Do not retry it as a delivery failure or claim delivery']
  for (const clause of clauses) expect(text).toContain(clause)
  expect(text).not.toMatch(/派发给直属下属后结束本轮|默认派发、等待、汇总|End the turn after dispatching|delegate, wait, consolidate/)
}

it.each(['zh', 'en'] as const)('limits dependency-based parallel work to federated supervisors in %s', locale => {
  const leadFlow = locale === 'zh' ? '默认派发、等待、汇总' : 'By default, delegate, wait, consolidate'
  const parallel = locale === 'zh' ? '并行推进职责内' : 'In parallel, do your own work'
  expect(delegationTemplate[locale]).toContain(leadFlow)
  expect(delegationTemplate[locale]).not.toContain(parallel)
  for (const policy of [undefined, { mode: 'balanced' }, { mode: 'custom', customText: 'shared rule' }] as const) {
    const supervisor = federatedPolicyRules(policy, locale, 'supervisor').text
    expectSupervisorWorkflow(supervisor, locale)
    expect(supervisor.includes(locale === 'zh' ? '无明确前置要求时，优先用 send_message'
      : 'Unless prerequisites are specified, use send_message')).toBe(!policy)
    const leader = federatedPolicyRules(policy, locale, 'leader').text
    expect(leader).not.toContain(leadFlow)
    expect(leader).not.toContain(parallel)
    expect(federatedPolicyRules(policy, locale, 'member').text).not.toContain(parallel)
  }
})

it.each(['zh', 'en'] as const)('puts direct work, final delivery and authorized fallback before brief upkeep in %s', locale => {
  const clauses = locale === 'zh'
    ? ['事实快问和单步确认', '没有匹配专责的简单单步任务自行完成', '无需为这些事项建立总纲或简报',
      '亲自核对并提交你负责的汇总终稿', '匹配的成员实际尝试后，若明确回报因权限或职责范围受限',
      '由你在自己的权限和职责范围内补齐']
    : ['quick facts and one-step confirmations', 'Handle simple one-step work with no matching specialist yourself',
      'These cases need no charter or brief', 'Verify and submit leader-owned final deliverables',
      'If a matched member tries the work and explicitly reports a permission or scope blocker',
      'finish the blocked step within your authority']
  const delegateFirst = locale === 'zh' ? '优先把专项工作交给匹配成员' : 'Delegate specialist work to matching members first'
  expect(delegationTemplate[locale]).toContain(delegateFirst)
  for (const clause of clauses) expect(delegationTemplate[locale].split('update_team_brief')[0]).toContain(clause)
  for (const policy of [{ mode: 'delegate' }, { mode: 'balanced' }, { mode: 'custom', customText: 'shared rule' }] as const) {
    const leader = federatedPolicyRules(policy, locale, 'leader').text
    const beforeCharter = leader.split('update_team_charter')[0]
    for (const clause of clauses.slice(3)) expect(beforeCharter).toContain(clause)
    for (const clause of clauses.slice(0, 3)) expect(beforeCharter.includes(clause)).toBe(policy.mode === 'delegate')
    if (policy.mode === 'delegate') expect(beforeCharter).toContain(delegateFirst)
    expect(federatedPolicyRules(policy, locale, 'supervisor').text).not.toContain(clauses[3])
  }
})

it.each(['zh', 'en'] as const)('limits %s wait_agent guidance to downward work, not replies', async locale => {
  const create = await host()
  const supervisor = await create('B')
  installFederatedTools(supervisor, runId, 'B', { topology, briefs, tasks, send, schedules: scheduleServices(), locale })
  const wait = ctx.tools.getAll(supervisor).find(tool => tool.name === 'wait_agent')
  expect(wait?.parameters).toMatchObject({ properties: {}, additionalProperties: false })
  expect(wait?.parameters).not.toHaveProperty('properties.timeout_ms')
  const description = wait?.description
  expect(description).not.toMatch(/timeout|超时/i)
  const clauses = locale === 'zh'
    ? ['仅等待直属下属和私有子代理', '不等待上级或同级的答复', '向上级或同级提问后，直接结束本轮等待来信，不要调用 wait_agent']
    : ['Wait only for direct reports and private subagents', 'does not wait for replies from your supervisor or peers',
      'After asking them a question, end the turn and await their reply without calling wait_agent']
  for (const clause of clauses) expect(description).toContain(clause)
})

it.each(['zh', 'en'] as const)('describes automatic final delivery and waiting in %s', async locale => {
  const create = await host(), a = await create('A')
  installFederatedTools(a, runId, 'A', { topology, briefs, tasks, send, schedules: scheduleServices(), locale })
  const description = ctx.tools.getAll(a).find(t => t.name === 'list_agents')?.description
  const expected = locale === 'zh' ? {
    final: '用完整终稿结束本轮，宿主会自动送达直属上级，无需重复发送。',
    action: '向上的消息默认是请示，不关闭委派。',
    wait: '总队长可用 wait_agent 在同一轮收齐结果，也可结束本轮并等待宿主异步汇合。',
    leader: ['并行派发短、中程任务后', '用 wait_agent 在同一轮收齐结果', '只向用户交付一次最终答复', '长程任务可直接结束本轮'],
    list: '直属下属的完成回报由宿主自动送达，无需轮询 list_agents 盯下属或同级。',
  } : {
    final: 'End the turn with your complete final report. The host delivers it to your direct supervisor automatically, so do not send it again.',
    action: 'Upward messages default to questions and leave the delegation open.',
    wait: 'The team lead may use wait_agent to gather results in the same turn or end the turn for asynchronous Fan-In.',
    leader: ['For short or medium tasks delegated in parallel', 'prefer wait_agent to collect results in the same turn',
      'Give the user one final answer', 'For long work, end the turn directly'],
    list: 'Completion reports from direct reports arrive automatically. Do not poll list_agents to monitor reports or peers.',
  }
  for (const seatId of ['A', 'B', 'E']) {
    const prefix = buildStaticSeatPrefix(role, seatId, locale)
    expect(prefix).toContain(locale === 'zh' ? '用户最新直接指令优先于旧简报和旧派单' : 'latest direct user instruction overrides older briefs and assignments')
    expect(prefix).toMatch(/update_scoped_brief.*send_message/)
    for (const part of [expected.final, expected.action, expected.wait, 'intent: "question"', 'intent: "handoff"'])
      expect(prefix).toContain(part)
  }
  for (const policy of [{ mode: 'delegate' }, { mode: 'balanced' }, { mode: 'custom', customText: 'shared rule' }] as const) {
    for (const level of ['member', 'supervisor'] as const) {
      const rule = federatedPolicyRules(policy, locale, level).text
      expect(rule).toContain(locale === 'zh' ? '用户最新直接指令优先于旧简报和旧派单' : 'latest direct user instruction overrides older briefs and assignments')
      if (level === 'supervisor') expect(rule).toMatch(/update_scoped_brief.*send_message/)
    }
    const leader = federatedPolicyRules(policy, locale, 'leader').text
    for (const clause of expected.leader) expect(leader).toContain(clause)
    expect(leader).not.toMatch(/On timeout with work pending|超时且仍有人执行/)
    expect(federatedPolicyRules(policy, locale, 'supervisor').text).not.toContain('wait_agent')
  }
  expect(delegationTemplate[locale]).not.toMatch(/wait_agent|Fan-In|intent:/)
  expect(description).toContain(expected.list)
  expect(description).toContain('wait_agent')
  const sendDescription = ctx.tools.getAll(a).find(t => t.name === 'send_message')?.description
  expect(sendDescription).toContain('Never send notice to your parent.')
  expect(sendDescription).toContain('Omit scopes for question, notice, report, or read-only work.')
})

it.each(['zh', 'en'] as const)('limits charter and group brief writes to substantive changes in %s', async locale => {
  const create = await host(), a = await create('A')
  installFederatedTools(a, runId, 'A', { topology, briefs, tasks, send, schedules: scheduleServices(), locale })
  const descriptions = new Map(ctx.tools.getAll(a).map(tool => [tool.name, tool.description]))
  const charter = locale === 'zh'
    ? ['整体目标、全队红线或验收口径、主要阶段或方向、跨组关键决定实际变化时', '常规检查点或无实质变化时不要重写', '每轮进度流水账']
    : ['only for material changes to user-facing goals, team-wide constraints or acceptance criteria, phase or direction, or key cross-group decisions',
      'Keep routine progress out']
  const group = locale === 'zh'
    ? ['任务分工、归属边界、交付形式、交接规则或执行要求实际变化时', '不要在每轮确认时重写简报']
    : ['group assignments, ownership, deliverable formats, handoffs, or requirements change', 'Skip routine confirmations']
  const translation = locale === 'zh'
    ? ['直属下属看不到全队总纲', '本组直接相关的红线、规格文件路径、验收口径与交接约定', '勿只写“见总纲”']
    : ['direct reports cannot see the charter', 'constraints, spec file paths, acceptance criteria and handoffs', 'Do not just write “see the charter”']
  const optional = locale === 'zh'
    ? ['严禁复写其中的全局阶段、参数或红线', '两层团队或简单任务', '只维护总纲，不要空壳双写', '多分支或确有直属交接细则时']
    : ['team-wide phases, parameters, and constraints without copying them', 'a two-level team or simple task', 'maintain only the charter', 'as needed for multiple branches or specific handoffs']
  const staleRefresh = locale === 'zh' ? '派发新一波并行任务前，若简报滞后先刷新' : 'Refresh a stale brief before the next parallel batch'
  expect(delegationTemplate[locale]).toContain(staleRefresh)
  for (const policy of [{ mode: 'delegate' }, { mode: 'balanced' }, { mode: 'custom', customText: 'shared rule' }] as const) {
    const leader = federatedPolicyRules(policy, locale, 'leader').text
    const supervisor = federatedPolicyRules(policy, locale, 'supervisor').text
    expect(leader).not.toContain(staleRefresh)
    for (const part of charter) expect(leader).toContain(part)
    for (const part of optional) {
      expect(leader).toContain(part)
      expect(supervisor).not.toContain(part)
    }
    for (const part of translation) {
      expect(supervisor).toContain(part)
      expect(leader).not.toContain(part)
      expect(descriptions.get('update_scoped_brief')).toContain(part)
    }
    for (const part of group) {
      expect(leader).toContain(part)
      expect(supervisor).toContain(part)
    }
  }
  for (const part of charter) expect(descriptions.get('update_team_charter')).toContain(part)
  for (const part of group) expect(descriptions.get('update_scoped_brief')).toContain(part)
  for (const part of optional) expect(descriptions.get('update_scoped_brief')).toContain(part)
})

it.each(['zh', 'en'] as const)('prioritizes SOP gates over routine progress and matches capacity to duties (%s)', locale => {
  const safety = locale === 'zh'
    ? ['角色 SOP 优先', '审批、首样确认、写前核验最新状态及独立合规复核', '真实跨支阻塞或范围冲突', '立即向直属上级发 question',
      '禁止用上行 question 报进度', '无新事实或待决项不重复转述', '仅可只读准备', '旧委派结单', '用户显式覆盖']
    : ['role SOPs take priority', 'approvals, first-sample sign-off, fresh pre-write checks and independent compliance reviews',
      'actual cross-branch blockers or scope conflicts', 'immediately send a question', 'Never use upward questions for progress',
      'without new facts or decisions needed', 'only prepare read-only', 'old delegation closes', 'user explicitly overrides']
  const scheduling = locale === 'zh'
    ? ['优先读取最近调度回执中的 directReportsLoad，首次正常派发无需专门调用 list_agents', '自领 ownScopes 或给忙席叠派前', '职责匹配', '勿为用空闲席而错派专岗', '待审批或待决', '次级阻塞记入 update_scoped_brief']
    : ['Prefer directReportsLoad from recent dispatch receipts; normal initial dispatch does not require calling list_agents', 'Before claiming ownScopes or stacking work', 'matching duties', 'Never misassign specialist work',
      'awaiting approval or a decision', 'verified deferred blockers as todos in update_scoped_brief']
  for (const policy of [{ mode: 'delegate' }, { mode: 'balanced' }, { mode: 'custom', customText: 'audit' }] as const) {
    for (const seat of ['leader', 'supervisor', 'member'] as const) {
      const { text } = federatedPolicyRules(policy, locale, seat)
      for (const phrase of [...safety, 'pending_release']) expect(text).toContain(phrase)
      if (seat === 'member') expect(text).not.toContain('directReportsLoad')
      else for (const phrase of [...scheduling, 'directReportsLoad', 'openDelegations>0', 'unreadBufferedReports'])
        expect(text).toContain(phrase)
    }
  }
  expect(buildStaticSeatPrefix(role, 'R', locale)).not.toMatch(/directReportsLoad|pending_release/)
})

function setReportingLines(lines: Record<string, string[]>) {
  const seat = (seatId: string, parentSeatId: string | null) => ({ runId, seatId, displayName: seatId, parentSeatId,
    roleId: null, currentGeneration: 1, currentSessionId: sid(seatId) })
  const seats = [seat('R', null), ...Object.entries(lines).flatMap(([parent, ids]) => ids.map(id => seat(id, parent)))]
  return change({ kind: 'draft', draft: { leaderSeatId: 'R', seats } })
}

const implementation = ['E', 'F', 'E1', 'F1', 'F2']
const testing = ['A', 'G', 'A1', 'G1', 'G2']
it.each<{ arm: string; lines: Record<string, string[]>; viewers: string[]; supervisors: string[] }>([
  { arm: 'B', lines: { R: ['I', 'T', ...implementation, ...testing] }, viewers: ['R'], supervisors: [] },
  { arm: 'C', lines: { R: ['I', 'T'], I: implementation, T: testing }, viewers: ['R', 'I', 'T'], supervisors: ['I', 'T'] },
  { arm: 'D', lines: { R: ['I', 'T'], I: ['E', 'F'], E: ['E1'], F: ['F1', 'F2'], T: ['A', 'G'], A: ['A1'], G: ['G1', 'G2'] },
    viewers: ['R', 'T', 'G'], supervisors: ['I', 'T', 'A', 'G'] },
])('exposes only direct child authority in both neighborhood views for $arm', async ({ lines, viewers, supervisors }) => {
  await setReportingLines(lines)
  const create = await host()
  for (const viewer of viewers) {
    const agent = await create(viewer)
    installFederatedTools(agent, runId, viewer, { topology, briefs, tasks, send, schedules: scheduleServices(),
      delegations: { activeOf: async () => [], onChanged: () => () => {} } })
    const block = planTopologySuffix(null, snapshot(), viewer, 'en').notice?.content[0]
    if (block?.type !== 'text') throw new Error('Missing topology')
    expect(block.text).toContain('assign work directly to independent workers')
    const children = lines[viewer].toSorted().map(name => ({
      name, duty: '', canDelegate: supervisors.includes(name),
    }))
    expect(JSON.parse(block.text.split('\n').at(-1)!).children).toEqual(children)
    const roster = (await call(agent, 'list_agents')).value as { children: { seatId: string }[] }
    expect(roster.children.toSorted((a, b) => a.seatId.localeCompare(b.seatId))).toEqual(children.map(({ name, ...fields }) => ({
      seatId: name, displayName: name, ...fields, status: 'inactive', generation: 1, turn: null,
      directReportsLoad: { seat: name, status: 'idle', openDelegations: 0, unreadBufferedReports: 0 },
    })))
  }
})

it('refreshes the parent at pre-step only when a direct child gains its first report or loses its last', async () => {
  await setReportingLines({ R: ['I'] })
  const create = await host(), lead = await create('R')
  let open = false
  installFederatedTools(lead, runId, 'R', { topology, briefs, tasks, send, schedules: scheduleServices(),
    delegations: { activeOf: async () => open ? [
      { id: 'edge', toSeatId: 'I', toDisplayName: 'I', toGeneration: 1, toSessionId: sid('I') },
    ] : [], onChanged: () => () => {} } })
  await installFederatedPrompt(lead, runId, 'R', role, 'zh', topology, briefs)
  const check = async (canDelegate: boolean, count: number) => {
    await human(lead)
    const notices = noticesOf(lead, 'team-topology')
    expect(notices).toHaveLength(count)
    const { source, content } = notices.at(-1)!.data
    if (source.kind !== 'team-topology' || content[0].type !== 'text') throw new Error('Missing topology')
    expect(content[0].text).toContain('无派单权，须直接派活')
    expect(content[0].text).not.toContain('Secret')
    expect(JSON.parse(content[0].text.split('\n').at(-1)!)).toEqual({
      children: [{ name: 'I', duty: '', canDelegate }], parent: null, siblings: [], self: { name: 'R', duty: '' },
    })
    expect((await call(lead, 'list_agents')).value).toEqual({ parent: null, siblings: [], children: [
      { seatId: 'I', displayName: 'I', duty: '', canDelegate, status: 'inactive', generation: 1, turn: null,
        directReportsLoad: { seat: 'I', status: 'idle', openDelegations: Number(open), unreadBufferedReports: 0 } },
    ] })
    return source.cursor.neighborhoodHash
  }
  const leaf = await check(false, 1)
  open = true
  expect(await check(false, 1)).toBe(leaf)
  open = false
  await setReportingLines({ R: ['I'], I: ['Secret1'] })
  const manager = await check(true, 2)
  expect(manager).not.toBe(leaf)
  await setReportingLines({ R: ['I'], I: ['Secret1', 'Secret2'] })
  expect(await check(true, 2)).toBe(manager)
  await setReportingLines({ R: ['I'] })
  expect(snapshot().seats.filter(s => s.parentSeatId === 'I').map(s => s.status)).toEqual(['archived', 'archived'])
  expect(await check(false, 3)).toBe(leaf)
  const view = snapshot()
  const foreign = { ...view.seats.find(s => s.seatId === 'Secret1')!, status: 'active' as const, runId: 'other' }
  expect(planTopologySuffix(null, { ...view, seats: [...view.seats, foreign] }, 'R', 'zh').cursor.neighborhoodHash).toBe(leaf)
})

it('omits the delegation hint and field entirely for solo teams and leaves', async () => {
  for (const locale of ['zh', 'en'] as const)
    expect(JSON.stringify(planTopologySuffix(null, snapshot(), 'E', locale).notice)).not.toContain('canDelegate')
  await setReportingLines({})
  for (const locale of ['zh', 'en'] as const)
    expect(JSON.stringify(planTopologySuffix(null, snapshot(), 'R', locale).notice)).not.toContain('canDelegate')
  const create = await host(), lead = await create('R')
  install(lead, 'R')
  expect((await call(lead, 'list_agents')).value).toEqual({ parent: null, siblings: [], children: [] })
})

it('resolves only local duties for both list_agents and the topology suffix; duty edits leave the assembled prefix untouched', async () => {
  const nodes = snapshot().seats.map(({ runId, seatId, displayName, parentSeatId, roleId, currentGeneration, currentSessionId }) =>
    ({ runId, seatId, displayName, parentSeatId, roleId, currentGeneration, currentSessionId }))
  await change({ kind: 'draft', draft: { leaderSeatId: 'A', seats: [...nodes,
    { ...nodes[0], seatId: 'C', displayName: 'Peer', parentSeatId: 'A', currentSessionId: sid('C') }] } })
  const create = await host(), b = await create('B')
  const duties = { A: 'Coordinate', B: 'Manage', C: 'Verify', D: 'Implement', E: 'Hidden specialty' }
  const dutyOf = vi.fn((s: FederatedSeat) => {
    if (s.seatId !== 'A' && s.seatId !== 'B' && s.seatId !== 'C' && s.seatId !== 'D')
      throw new Error('Non-local duty read: ' + s.seatId)
    return duties[s.seatId]
  })
  installFederatedTools(b, runId, 'B', { topology, briefs, tasks, send, dutyOf, schedules: scheduleServices() })
  await installFederatedPrompt(b, runId, 'B', role, 'en', topology, briefs, b.ctx, { dutyOf })
  const prefix = async () => Buffer.from(JSON.stringify(await ctx.systemPrompt.assemble(assembleContextFor(b))))
  const before = await prefix()
  const org = () => b.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-topology')
  const check = async () => {
    const expected = { parent: { seatId: 'A', duty: duties.A }, siblings: [{ seatId: 'C', duty: duties.C }],
      children: [{ seatId: 'D', duty: duties.D, canDelegate: true }] }
    const result = await call(b, 'list_agents')
    expect(result.value).toMatchObject(expected)
    const { parent, siblings } = result.value as { parent: object; siblings: object[] }
    expect(JSON.stringify([parent, siblings])).not.toContain('canDelegate')
    const notice = org().at(-1)!
    if (notice.type !== 'user/message' || notice.data.content[0].type !== 'text') throw new Error('Expected a text notice')
    const neighborhood = JSON.parse(notice.data.content[0].text.split('\n').at(-1)!)
    expect(Object.keys(neighborhood)).toEqual(['children', 'parent', 'siblings', 'self'])
    expect(neighborhood).toEqual({ parent: { name: 'Name-A', duty: duties.A }, siblings: [{ name: 'Peer', duty: duties.C }],
      children: [{ name: 'Name-D', duty: duties.D, canDelegate: true }], self: { name: 'Name-B', duty: duties.B } })
    expect(JSON.stringify([result.value, notice.data.content])).not.toMatch(/Name-E|Hidden specialty/)
    expect(await prefix()).toEqual(before)
  }
  await human(b)
  await check()
  duties.E = 'Invisible change'
  await human(b)
  expect(org()).toHaveLength(1)
  duties.C = 'Verify release artifacts'
  await human(b)
  await check()
  await human(b)
  expect(org()).toHaveLength(2)
  expect(new Set(dutyOf.mock.calls.map(([seat]) => seat.seatId))).toEqual(new Set(['A', 'B', 'C', 'D']))
})

it('projects names, duties and child authority with IDs only for shared names, retaining authoritative IDs for changes', () => {
  const [lead, producer, consumer, reviewer, replacement] = [1, 2, 3, 4, 5].map(
    i => `00000000-0000-4000-8000-00000000000${i}`,
  )
  const base = snapshot()
  const template = base.seats[0]
  const seat = (seatId: string, displayName: string, parentSeatId: string | null) =>
    ({ ...template, seatId, displayName, parentSeatId, currentSessionId: sid(seatId) })
  const view = { run: { ...base.run, leaderSeatId: lead }, seats: [
    seat(lead, 'Lead', null), seat(producer, 'Producer', lead),
    seat(consumer, 'Consumer', producer), seat(reviewer, 'Reviewer', lead),
  ] }
  const project = (planned: ReturnType<typeof planTopologySuffix>) => {
    const block = planned.notice?.content[0]
    if (block?.type !== 'text') throw new Error('Expected a topology text notice')
    return JSON.parse(block.text.split('\n').at(-1)!)
  }
  const duty = (s: FederatedSeat) => s.seatId === consumer || s.seatId === replacement ? 'Build' : 'Coordinate'
  const unique = planTopologySuffix(null, view, producer, 'en', false, duty)
  const expected = {
    children: [{ name: 'Consumer', duty: 'Build', canDelegate: false }], parent: { name: 'Lead', duty: 'Coordinate' },
    siblings: [{ name: 'Reviewer', duty: 'Coordinate' }], self: { name: 'Producer', duty: 'Coordinate' },
  }
  expect(project(unique)).toEqual(expected)
  expect(unique.cursor.childIds).toEqual([consumer])
  for (const locale of ['en', 'zh'] as const) {
    const prefix = buildStaticSeatPrefix(role, producer, locale)
    expect(prefix).toBe(buildStaticSeatPrefix(role, reviewer, locale))
    expect(prefix).not.toMatch(/seatId=|00000000-0000-4000-/)
  }
  expect(JSON.stringify(unique.notice?.content)).not.toMatch(/seatId|00000000-0000-4000-/)

  const duplicateView = { ...view, seats: view.seats.map(s =>
    s.seatId === consumer || s.seatId === reviewer ? { ...s, displayName: 'Developer' } : s) }
  const duplicate = planTopologySuffix(unique.cursor, duplicateView, producer, 'en', false, duty)
  expect(JSON.stringify(duplicate.notice?.content)).toContain('Use the listed seatId for shared names.')
  expect(project(duplicate)).toEqual({ ...expected,
    children: [{ name: 'Developer', duty: 'Build', seatId: consumer, canDelegate: false }],
    siblings: [{ name: 'Developer', duty: 'Coordinate', seatId: reviewer }],
  })
  const selfAndParent = { ...view, seats: view.seats.map(s =>
    s.seatId === lead || s.seatId === producer ? { ...s, displayName: 'Developer' } : s) }
  expect(project(planTopologySuffix(unique.cursor, selfAndParent, producer, 'en', false, duty))).toEqual({ ...expected,
    parent: { name: 'Developer', duty: 'Coordinate', seatId: lead },
    self: { name: 'Developer', duty: 'Coordinate', seatId: producer },
  })

  const replaced = { ...view, seats: view.seats.map(s => s.seatId === consumer ? seat(replacement, 'Consumer', producer) : s) }
  const current = planTopologySuffix(unique.cursor, replaced, producer, 'en', false, duty)
  expect(project(current)).toEqual(expected)
  expect(current.cursor.childIds).toEqual([replacement])
  expect(current.cursor.neighborhoodHash).not.toBe(unique.cursor.neighborhoodHash)
  expect(current.cursor.authorityHash).not.toBe(unique.cursor.authorityHash)
  expect(JSON.stringify(current.notice?.content)).toContain('Previous authority over the former scope is revoked.')
})

it.each(['zh', 'en'] as const)('switches %s role policies on promotion and demotion and restores only an evicted current policy', async locale => {
  const create = await host(), a = await create('A'), b = await create('B'), e = await create('E')
  const en = locale === 'en'
  let current: LeaderPolicy | undefined
  const neverRead = vi.fn(() => current)
  for (const [id, agent] of [['A', a], ['B', b], ['E', e]] as const) {
    await installFederatedPrompt(agent, runId, id, role, locale, topology, briefs, agent.ctx,
      { policyOf: id === 'E' ? neverRead : () => current })
  }
  const policies = (agent: Agent) => agent.session.ownEvents().filter(e => e.type === 'user/message')
    .flatMap(e => e.data.source.kind === 'team-policy' ? [{ seq: e.seq, source: e.data.source, content: e.data.content }] : [])
  const prefix = async () => Buffer.from(JSON.stringify(await ctx.systemPrompt.assemble(assembleContextFor(b))))
  const first = await prefix()
  for (const agent of [a, b, e]) await human(agent)
  for (const agent of [a, b]) {
    expect(policies(agent)).toMatchObject([{ source: { form: 'notice', mode: 'delegate' } }])
    expect(JSON.stringify(policies(agent)[0].content)).toContain(en ? 'never cross boundaries to write code' : '严禁因此越界自行写代码')
  }
  const policyText = (agent: Agent) => policies(agent).at(-1)?.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  const topologyText = (agent: Agent) => JSON.stringify(agent.session.ownEvents()
    .findLast(e => e.type === 'user/message' && e.data.source.kind === 'team-topology'))
  expect(policyText(a)).toContain('<team-leader-policy')
  expect(policyText(b)).toContain('<group-supervisor-policy')
  expectSupervisorWorkflow(policyText(b), locale)
  expect(policyText(e)).toContain('<team-member-policy')
  expect(e.session.ownEvents().filter(event => event.type === 'user/message'
    && event.data.source.kind === 'team-scoped-brief-reminder')).toHaveLength(0)
  expect(neverRead).not.toHaveBeenCalled()

  current = { mode: 'balanced' }
  await human(b)
  expect(policies(b).at(-1)?.source.mode).toBe('balanced')
  expectSupervisorWorkflow(policyText(b), locale)
  expect(JSON.stringify(policies(b).at(-1)?.content)).toContain('unconfirmed')
  current = { mode: 'custom', customText: '  审阅后交付  ' }
  await human(b)
  const custom = policies(b)[2]
  expect(policyText(b)).toContain('<group-supervisor-policy mode="custom"')
  expect(policyText(b)).toContain('审阅后交付')
  compactNotice(b, policies(b)[1].seq)
  await human(b)
  expect(policies(b)).toHaveLength(3)
  compactNotice(b, custom.seq)
  await human(b); await human(b)
  expect(policies(b)).toHaveLength(4)
  expect(policies(b)[3].source.policyHash).toBe(custom.source.policyHash)
  expect(policies(b)[3].content).toEqual(custom.content)
  expectSupervisorWorkflow(policyText(b), locale)
  expect(await prefix()).toEqual(first)

  await change({ kind: 'move', seatId: 'D', parentSeatId: 'A' })
  await human(b); await human(b)
  expect(policies(b)).toHaveLength(5)
  expect(policies(b)[4].source.policyHash).not.toBe(custom.source.policyHash)
  expect(policyText(b)).toContain(en ? 'The previous supervisor delegation policy is revoked.' : '先前的主管委派策略已撤销。')
  expect(policyText(b)).toContain('<team-member-policy')
  expect(policyText(b)).not.toContain(en ? 'Reassess dependencies' : '重新判断依赖')
  await change({ kind: 'move', seatId: 'D', parentSeatId: 'B' })
  await human(b)
  expect(policies(b)[5].content).toEqual(custom.content)
  expectSupervisorWorkflow(policyText(b), locale)
  expect(topologyText(b)).toContain(en ? 'You are now a group supervisor.' : '你已晋升为小组主管。')

  await change({ kind: 'move', seatId: 'E', parentSeatId: 'A' })
  await human(a)
  expect(topologyText(a)).toContain(en ? 'You have new direct reports.' : '你有新的直属下属。')
  const formerLead = policies(a).at(-1)?.source.policyHash
  await change({ kind: 'transfer', leaderSeatId: 'B' })
  await human(a); await human(b)
  expect(policies(a).at(-1)?.source.policyHash).not.toBe(formerLead)
  expect(policyText(a)).toContain(en ? 'The previous team lead policy is revoked.' : '先前的总队长策略已撤销。')
  expect(policyText(a)).toContain('<group-supervisor-policy')
  expectSupervisorWorkflow(policyText(a), locale)
  expect(policyText(b)).toContain('<team-leader-policy')
  expect(policyText(b)).not.toContain(en ? 'Reassess dependencies' : '重新判断依赖')
  expect(topologyText(a)).toContain(en ? 'Previous authority over the former scope is revoked.' : '先前管理范围的旧职权已撤销。')
  expect(topologyText(b)).toContain(en ? 'You are now the team lead.' : '你已晋升为总队长。')
  expect(await prefix()).toEqual(first)
})

it.each(['zh', 'en'] as const)('replays role experience eviction across turns, PTC, restores and budget limits (%s)', async locale => {
  const events: SessionEvent[] = []
  const append = (type: SessionEvent['type'], data: unknown) => {
    const seq = events.length
    events.push({ type, data, seq, time: seq } as SessionEvent)
    return seq
  }
  const plan = async () => {
    // Cold replay on each pre-step, including the committed recovery messages.
    const journal = new SeatPromptJournal()
    for (const event of events) journal.observe(event)
    const notices = await journal.plan(snapshot(), 'E', locale, briefs, undefined)
    return notices.find(m => m.source.kind === 'team-experience-recovery')
  }
  const read = (name: string, text: string, isError = false, ptc = false) => {
    const callId = 'c' + events.length
    append('tool/call', { name: ptc ? 'run_code' : 'skill', arguments: JSON.stringify({ name }), callId })
    const content = [{ type: 'text', text }]
    if (ptc) append('tool/ptc-dispatch', { name: 'skill', arguments: { name }, content, isError, rootCallId: callId })
    return append('tool/result', { message: { toolCallId: callId, content: ptc ? [] : content, isError } })
  }
  const compact = (...shadowedSeqs: number[]) => append('compaction/summary', { shadowedSeqs })
  append('turn/start', { turn: 1 })
  const old = read('role-exp-first', 'old SOP')
  const again = read('role-exp-first', 'old SOP')
  const failed = read('role-exp-error', 'error text', true)
  const foreign = read('another-provider', 'unrelated')
  append('turn/end', { turn: 1 })
  append('turn/start', { turn: 2 })
  compact(old, failed, foreign)
  expect(await plan()).toBeUndefined()
  const ptc = read('role-exp-ptc', '文'.repeat(1500), false, true)
  const large = read('role-exp-large', '大'.repeat(1501))
  const mid = read('role-exp-mid', 'm'.repeat(1500))
  const fits = read('role-exp-fits', 'f'.repeat(1000))
  const extra = read('role-exp-extra', 'exceeds budget')
  compact(again, ptc, large, mid, fits, extra)
  const recovery = (await plan())!
  expect(recovery.source).toMatchObject({
    names: ['role-exp-first', 'role-exp-ptc', 'role-exp-large', 'role-exp-mid', 'role-exp-fits', 'role-exp-extra'],
    restored: ['role-exp-ptc', 'role-exp-mid', 'role-exp-fits'],
  })
  const text = JSON.stringify(recovery.content)
  expect(text).toContain('文'.repeat(1500))
  expect(text).toContain(locale === 'zh' ? '先用 skill 重读' : 'reload via skill')
  expect(text).not.toMatch(/old SOP|大大|exceeds budget|error text|unrelated/)
  const injected = append('user/message', recovery)
  expect(await plan()).toBeUndefined()
  read('role-exp-first', 'read again')
  compact(injected)
  const twice = (await plan())!
  expect(JSON.stringify(twice.content)).toContain('文'.repeat(1500))
  expect(JSON.stringify(twice)).not.toContain('role-exp-first')
  const last = append('user/message', twice)
  append('turn/end', { turn: 2 })
  compact(last)
  expect((await plan())!.source).toMatchObject({ restored: [] })
})

it('uses the enclosing result seq for repeated role skill dispatches within a real PTC program', async () => {
  const create = await host('ptc'), agent = await create('B')
  agent.ctx.tools.register({
    name: 'skill', description: 'Load fixture card', parameters: { type: 'object', properties: { name: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'Old PTC instructions' }] },
    execute: async () => 'Old PTC instructions',
  })
  await installFederatedPrompt(agent, runId, 'B', role, 'en', topology, briefs)
  await human(agent)
  const id = crypto.randomUUID() as ToolCallId
  const code = 'await tools.skill({ name: "role-exp-ptc" });'.repeat(2)
  const { results } = await ctx.tools.execute({ agent, signal: signal(), toolStep: admit(agent), log: { turn: 1, step: 1 },
    calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify({ code, description: 'Read cards' }) }] })
  expect(results[0].result.isError, textOf(results[0].result)).toBeFalsy()
  const events = agent.session.ownEvents()
  expect(events.filter(e => e.type === 'tool/ptc-dispatch' && e.data.name === 'skill' && !e.data.isError)).toHaveLength(2)
  compactNotice(agent, events.find(e => e.type === 'tool/result' && e.data.message.toolCallId === id)!.seq)
  await human(agent)
  const notices = noticesOf(agent, 'team-experience-recovery')
  expect(notices).toHaveLength(1)
  expect(notices[0].data.source).toMatchObject({ names: ['role-exp-ptc'], restored: [] })
  expect(JSON.stringify(notices[0].data.content)).not.toContain('Old PTC instructions')
})

it.each(['en', 'zh'] as const)('injects delivery-boundary note once per undelivered draft on vertical steer and respects all boundaries (%s)', async locale => {
  expect(isSilentTeamNotice({ kind: 'team-delivery-boundary' })).toBe(true)
  expect(isAmbientContextSource({ kind: 'team-delivery-boundary', form: 'notice' })).toBe(true)
  expect(isTranscriptMessageSource({ kind: 'team-delivery-boundary', form: 'notice' })).toBe(false)

  const expectedText = locale === 'en'
    ? 'Delivery note: your earlier message in this turn was not sent to your supervisor because this turn is still active. Only your final closing message on turn end will be delivered—include all still-needed findings and omit any superseded draft.'
    : '交付提醒：本轮此前的正文因回合尚未结束并未送达上级。最终仅以本轮结束时的终稿作为对外交付——请保留仍需上报的完整结论，丢弃已作废草稿。'

  const parentSteer = (intent: 'question' | 'assign' | 'notice' = 'question') => createUserMessage({
    source: {
      kind: 'agent-message', form: 'relay', senderSessionId: sid('A'), senderSeatId: 'A', senderName: 'Name-A',
      senderGeneration: 1, deliveryId: 'd-' + intent, topologyRevision: 1, turn: 1, deliveryKind: 'direct',
      federationKey: 'k-' + intent, relation: 'child', intent, deliveryMode: intent === 'notice' ? 'inject' : 'steer',
      causality: intent === 'notice' ? 'notice' : 'delegation',
    } as never,
    content: [{ type: 'text', text: 'Vertical message' }],
  })
  const humanSteer = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Human steer' }] })
  const childUpward = createUserMessage({
    source: {
      kind: 'agent-message', form: 'relay', senderSessionId: sid('D'), senderSeatId: 'D', senderName: 'Name-D',
      senderGeneration: 1, deliveryId: 'd-child', topologyRevision: 1, turn: 1, deliveryKind: 'direct',
      federationKey: 'k-child', relation: 'parent', intent: 'question', deliveryMode: 'steer', causality: 'report',
    } as never,
    content: [{ type: 'text', text: 'Child question' }],
  })

  const makeJournal = () => {
    const events: SessionEvent[] = []
    const append = (type: SessionEvent['type'], data: unknown) => {
      const seq = events.length
      events.push({ type, data, seq, time: seq } as SessionEvent)
      return seq
    }
    const planStep = async (seatId: string, turn: number, step: number, messages: readonly ReturnType<typeof createUserMessage>[],
      options?: Parameters<SeatPromptJournal['plan']>[5]) => {
      const journal = new SeatPromptJournal()
      for (const e of events) journal.observe(e)
      const notices = await journal.plan(snapshot(), seatId, locale, briefs, step === 1 ? 'agent-message' : undefined, options,
        { turn, step, messages })
      return notices.find(m => m.source.kind === 'team-delivery-boundary')
    }
    return { append, planStep }
  }

  const siblingMsg = (intent: 'question' | 'notice' | 'handoff', id = 'sib-' + intent) => createUserMessage({
    source: {
      kind: 'agent-message', form: 'relay', senderSessionId: sid('C'), senderSeatId: 'C', senderName: 'Name-C',
      senderGeneration: 1, deliveryId: id, topologyRevision: 1, turn: 1, deliveryKind: 'direct',
      federationKey: 'k-' + id, relation: 'sibling', intent, deliveryMode: intent === 'notice' ? 'inject' : 'followup',
      causality: intent === 'notice' ? 'notice' : 'peer',
    } as never,
    content: [{ type: 'text', text: 'Sibling ' + intent }],
  })
  const childBufferedSettlement = createUserMessage({
    source: {
      kind: 'agent-message', form: 'relay', senderSessionId: sid('D'), senderSeatId: 'D', senderName: 'Name-D',
      senderGeneration: 1, deliveryId: 'settle-d', topologyRevision: 1, turn: 1, deliveryKind: 'settlement',
      federationKey: 'k-settle-d', relation: 'parent', intent: 'report', deliveryMode: 'inject', causality: 'report',
    } as never,
    content: [{ type: 'text', text: 'Child settlement' }],
  })
  const scheduleMsg = (schedId: string) => createUserMessage({
    source: { kind: 'schedule' } as never,
    content: [{ type: 'text', text: `[SCHEDULE REMINDER]\ntitle: Audit\nschedule_id_json: ${JSON.stringify(schedId)}` }],
  })
  const subagentWork = (form: 'relay' | 'notice') => createUserMessage({
    source: { kind: 'subagent-settled', form } as never,
    content: [{ type: 'text', text: 'Subagent settled' }],
  })

  // 1. Only tool-call / reasoning / empty text -> never triggers; tool-free text -> triggers once; multi-step loop -> no repeat;
  //    new tool-free text + second steer -> triggers once for new seq; compaction before steer -> does NOT miss; compaction after -> does NOT false-trigger.
  const j = makeJournal()
  j.append('turn/start', { turn: 1 })
  j.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Calling tool...' }, { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] } })
  expect(await j.planStep('B', 1, 2, [parentSteer('question')])).toBeUndefined()
  j.append('assistant/message', { turn: 1, step: 2, message: { content: [{ type: 'reasoning', text: 'Thinking only' }] } })
  expect(await j.planStep('B', 1, 3, [parentSteer('question')])).toBeUndefined()

  const draft1 = j.append('assistant/message', { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'Full 3000-char policy report.' }] } })
  // Pure parked notice with NO prior work input in turn settles silent -> 0 trigger
  expect(await j.planStep('B', 1, 4, [parentSteer('notice')])).toBeUndefined()
  // Upward child question with NO parent obligation (fromNonParentRelaysOnly && !owesParent) -> 0 trigger
  expect(await j.planStep('B', 1, 4, [childUpward])).toBeUndefined()
  // Compaction evicting draft1 BEFORE steer MUST still trigger (no missed reminder)
  j.append('compaction/summary', { shadowedSeqs: [draft1] })
  const note1 = await j.planStep('B', 1, 4, [parentSteer('question')])
  expect(note1?.source).toMatchObject({ kind: 'team-delivery-boundary', turn: 1, undeliveredSeq: draft1 })
  expect(note1?.content).toEqual([{ type: 'text', text: expectedText }])

  // Commit note1 -> subsequent tool loop and repeat steer for same (turn, draft1) do NOT re-trigger
  const note1Seq = j.append('user/message', note1!)
  expect(await j.planStep('B', 1, 5, [])).toBeUndefined()
  expect(await j.planStep('B', 1, 5, [parentSteer('assign')])).toBeUndefined()
  // Compaction evicting note1 AFTER it was already reminded does NOT falsely re-trigger
  j.append('compaction/summary', { shadowedSeqs: [note1Seq] })
  expect(await j.planStep('B', 1, 6, [])).toBeUndefined()
  expect(await j.planStep('B', 1, 6, [parentSteer('question')])).toBeUndefined()

  // New tool-free draft in same turn (after a parent relay in turnInputs) + human steer -> triggers once for the new draft seq
  j.append('user/message', parentSteer('question'))
  const draft2 = j.append('assistant/message', { turn: 1, step: 6, message: { content: [{ type: 'text', text: 'Updated synthesis.' }] } })
  const note2 = await j.planStep('B', 1, 7, [humanSteer])
  expect(note2?.source).toMatchObject({ kind: 'team-delivery-boundary', turn: 1, undeliveredSeq: draft2 })
  expect(note2?.content).toEqual([{ type: 'text', text: expectedText }])

  // Pure human direct chat (human && !relay) settles silent -> zero delivery-boundary reminder
  const directHumanTurn = makeJournal()
  directHumanTurn.append('turn/start', { turn: 1 })
  directHumanTurn.append('user/message', humanSteer)
  directHumanTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Private reply to user.' }] } })
  expect(await directHumanTurn.planStep('B', 1, 2, [humanSteer])).toBeUndefined()

  // Confirmed explicit direct report to parent after draft2 suppresses reminder
  expect(await j.planStep('B', 1, 7, [parentSteer('question')], {
    hasDirectParentReportAfter: async (turn, afterSeq) => turn === 1 && afterSeq === draft2,
  })).toBeUndefined()
  const reportCallSeq = j.append('tool/call', { name: 'send_message', callId: 'rep-1', arguments: JSON.stringify({ agent: 'Name-A', intent: 'report', message: 'Sent.' }) })
  expect(reportCallSeq).toBeGreaterThan(draft2)
  j.append('tool/result', { message: { toolCallId: 'rep-1', isError: false, content: [{ type: 'text', text: JSON.stringify({ accepted: true, status: 'confirmed' }) }] } })
  expect(await j.planStep('B', 1, 8, [parentSteer('question')])).toBeUndefined()

  // Tool-call assistant/message clears lastUndeliveredSeq so pre-tool draft never falsely triggers later
  const draft3 = j.append('assistant/message', { turn: 1, step: 8, message: { content: [{ type: 'text', text: 'Draft before tool call.' }] } })
  expect(draft3).toBeGreaterThan(reportCallSeq)
  j.append('assistant/message', { turn: 1, step: 9, message: { content: [{ type: 'text', text: 'Running verification.' }, { type: 'tool-call', id: 'tc2', name: 'read', arguments: '{}' }] } })
  expect(await j.planStep('B', 1, 10, [parentSteer('question')])).toBeUndefined()

  // After turn/end + compaction, Turn 2 Step 1 has zero carryover
  j.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  j.append('turn/start', { turn: 2 })
  expect(await j.planStep('B', 2, 1, [parentSteer('assign')])).toBeUndefined()

  // 1b. v7.3.1 Generalized Axiom ② dual gating across all 6 edge cases + historical paths:
  // (i) B K@347/E@581: parent-assigned turn + sibling notice tail-inject -> fires ONCE, consecutive notice does NOT repeat
  const noticeTurn = makeJournal()
  noticeTurn.append('turn/start', { turn: 1 })
  noticeTurn.append('user/message', parentSteer('assign'))
  const ntDraft = noticeTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '4203-char final report to R.' }] } })
  const ntNote = await noticeTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n1')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: true }),
  })
  expect(ntNote?.source).toMatchObject({ kind: 'team-delivery-boundary', turn: 1, undeliveredSeq: ntDraft })
  noticeTurn.append('user/message', ntNote!)
  expect(await noticeTurn.planStep('B', 1, 3, [siblingMsg('notice', 'n2')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: true }),
  })).toBeUndefined()

  // (ii) D P Turn 2: fromSiblingOnly turn + sibling notice tail-inject (even WITH open parent edge) -> 0 trigger
  const sibOnly = makeJournal()
  sibOnly.append('turn/start', { turn: 2 })
  sibOnly.append('user/message', siblingMsg('question', 'q1'))
  sibOnly.append('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Final report P.' }] } })
  expect(await sibOnly.planStep('B', 2, 2, [siblingMsg('notice', 'n3')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: true }),
  })).toBeUndefined()

  // (iii) C-clean Q@816: mixed {sibling question + child settlement} without owesParent -> 0 trigger
  const mixedTurn = makeJournal()
  mixedTurn.append('turn/start', { turn: 2 })
  mixedTurn.append('user/message', siblingMsg('question', 'q2'))
  mixedTurn.append('user/message', childBufferedSettlement)
  mixedTurn.append('assistant/message', { turn: 2, step: 2, message: { content: [{ type: 'text', text: 'Mixed synthesis.' }] } })
  expect(await mixedTurn.planStep('B', 2, 3, [siblingMsg('notice', 'n4')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: false }),
  })).toBeUndefined()

  // (iv) Buffered child settlement inject: suppressed when hasOpenChildren=true; fires when hasOpenChildren=false && hasOpenParentEdge=true
  const bufTurn = makeJournal()
  bufTurn.append('turn/start', { turn: 1 })
  bufTurn.append('user/message', parentSteer('assign'))
  bufTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Supervisor interim summary.' }] } })
  expect(await bufTurn.planStep('B', 1, 2, [childBufferedSettlement], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: true, hasOpenParentEdge: true }),
  })).toBeUndefined()
  expect(await bufTurn.planStep('B', 1, 2, [childBufferedSettlement], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: true }),
  })).toMatchObject({ source: { kind: 'team-delivery-boundary', turn: 1 } })

  // (v) Historical paths: inboundHandoff, scheduleIds (reportToParent true/false), human direct chat, subagent-settled (relay vs notice)
  await change({ kind: 'draft', draft: { leaderSeatId: 'A', seats: [['A', null], ['B', 'A'], ['C', 'A'], ['D', 'B'], ['E', 'D']].map(
    ([seat, parentSeatId]) => ({ runId, seatId: seat!, displayName: 'Name-' + seat, parentSeatId, roleId: null,
      currentGeneration: 1, currentSessionId: sid(seat!) })) } })
  const handoffTurn = makeJournal()
  handoffTurn.append('turn/start', { turn: 1 })
  handoffTurn.append('user/message', siblingMsg('handoff', 'h1'))
  handoffTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Handoff report.' }] } })
  expect(await handoffTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n5')], {
    deliveryBoundaryState: async () => ({
      hasOpenChildren: false, hasOpenParentEdge: false,
      parentToSiblingSessionIds: new Set(), openParentEdgeIds: new Set(),
    }),
  })).toBeUndefined()
  expect(await handoffTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n5')], {
    deliveryBoundaryState: async () => ({
      hasOpenChildren: false, hasOpenParentEdge: false,
      parentToSiblingSessionIds: new Set([sid('C')]), openParentEdgeIds: new Set(),
    }),
  })).toMatchObject({ source: { kind: 'team-delivery-boundary', turn: 1 } })

  const schedTurn = makeJournal()
  schedTurn.append('turn/start', { turn: 1 })
  schedTurn.append('user/message', scheduleMsg('sched-1'))
  schedTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Scheduled summary.' }] } })
  expect(await schedTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n6')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: false, isReportableSchedule: async () => false }),
  })).toBeUndefined()
  expect(await schedTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n6')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: false, isReportableSchedule: async () => true }),
  })).toMatchObject({ source: { kind: 'team-delivery-boundary', turn: 1 } })

  const subWorkTurn = makeJournal()
  subWorkTurn.append('turn/start', { turn: 1 })
  subWorkTurn.append('user/message', subagentWork('relay'))
  subWorkTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Subagent work report.' }] } })
  expect(await subWorkTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n7')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: false }),
  })).toMatchObject({ source: { kind: 'team-delivery-boundary', turn: 1 } })

  const subNoticeTurn = makeJournal()
  subNoticeTurn.append('turn/start', { turn: 1 })
  subNoticeTurn.append('user/message', subagentWork('notice'))
  subNoticeTurn.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Subagent notice text.' }] } })
  expect(await subNoticeTurn.planStep('B', 1, 2, [siblingMsg('notice', 'n8')], {
    deliveryBoundaryState: async () => ({ hasOpenChildren: false, hasOpenParentEdge: false }),
  })).toBeUndefined()

  // 2. Team lead L0 (seat A) and single-member team ALWAYS have zero injection even on human steer
  const leadJournal = makeJournal()
  leadJournal.append('turn/start', { turn: 1 })
  leadJournal.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Leader draft.' }] } })
  expect(await leadJournal.planStep('A', 1, 2, [humanSteer])).toBeUndefined()

  await change({ kind: 'draft', draft: { leaderSeatId: 'A', seats: [{
    runId, seatId: 'A', displayName: 'Solo', parentSeatId: null, roleId: null, currentGeneration: 1, currentSessionId: sid('A'),
  }] } })
  expect(await leadJournal.planStep('A', 1, 2, [humanSteer])).toBeUndefined()

  // 3. Static prefix and neighborhoodHash are completely unaffected
  expect(buildStaticSeatPrefix(role, 'B', locale)).not.toContain(expectedText)
})
