import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domains from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { FederationStore, federationDomain } from '../src/host/federation/store.js'
import { TeamTaskStore } from '../src/host/federation/tasks.js'
import { applyTopology } from '../src/host/federation/topology.js'
import type { FederatedSeatGeneration, FederatedTeamSnapshot } from '../src/host/federation/types.js'
import { installSeatTeamReview, installTeamReview, reviewTeams } from '../src/host/training/team-review.js'
import type { TeamRuntime } from '../src/host/team-runtime/index.js'
import { TrainingRuntime } from '../src/host/training/index.js'
import { repository, teamDomain } from '../src/host/storage/index.js'
import { RoleStore } from '../src/host/role-store/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import type { NativeTeam } from '../src/host/team-runtime/native.js'
import { reviewMention } from '../src/shared/review-mention.js'

const runId = 'federated', coach = 'rt-training-review', mine = 'reviewer'
const row = { sessionId: coach, trainingId: 'training', roleId: mine, mode: 'coach' as const, locale: 'en' as const }
const idle = { runningSeatIds: [], pendingApprovalSeatIds: [] }
let root: string, ctx: Context, store: FederationStore, briefs: ScopedBriefStore, tasks: TeamTaskStore
const timestamp = '2026-01-01T00:00:00.000Z'
const session = (id: string, generation: number) => 'session-' + id + '-' + generation
function generation(seatId: string, n: number, roleId: string | null): FederatedSeatGeneration {
  return { seatId, generation: n, sessionId: session(seatId, n), roleId, adoptedRoleRev: roleId ? 1 : 0,
    createdAt: timestamp, archivedAt: n === 1 && seatId === 'A' ? timestamp : null }
}
function transcriptMessage(text: string, kind = 'user') {
  return { type: 'user/message', surfaceOp: 'append', data: { source: { kind }, content: [{ type: 'text', text }] } }
}
function turn(text: string, kind = 'user') {
  return [{ type: 'turn/start' }, transcriptMessage(text, kind), { type: 'turn/end' }]
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fed-review-'))
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root })
  await ctx.plugin(Domains, { backend: 'json' })
  store = new FederationStore(await ctx.storageDomain.open(federationDomain))
  tasks = new TeamTaskStore(root)
  briefs = new ScopedBriefStore(root)
  const seats = [
    { seatId: 'A', parentSeatId: null, roleId: 'second-role', currentGeneration: 2 },
    { seatId: 'B', parentSeatId: 'A', roleId: 'lead-role', currentGeneration: 1 },
    { seatId: 'C', parentSeatId: 'B', roleId: null, currentGeneration: 1 },
  ].map(s => ({ ...s, runId, currentSessionId: session(s.seatId, s.currentGeneration), displayName: 'Name-' + s.seatId }))
  await applyTopology(store, { runId, operationId: 'create', expectedTopologyRevision: 0,
    change: { kind: 'draft', draft: { seats, leaderSeatId: 'A' } } }, idle)
})
afterEach(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })

function fixture() {
  const history = [generation('A', 2, 'second-role'), generation('A', 1, mine), generation('B', 1, 'lead-role'), generation('C', 1, null)]
  const snapshot = (): FederatedTeamSnapshot => ({
    run: store.read(runId).run!, seats: store.read(runId).seats, generations: history,
    meta: { runId, title: 'Federated example', locale: 'en', workspaceCwd: '/work', status: 'archived', createdAt: timestamp, updatedAt: timestamp },
  })
  const native = { runId: 'native', title: 'Legacy', status: 'active', createdAt: timestamp, rootSessionId: 'legacy-root', leaderSeatId: 'L', workspaceCwd: '/legacy' }
  const legacySeat = { seatId: 'L', displayName: 'Legacy lead', roleId: mine, status: 'active', currentSessionId: 'legacy-root', currentGeneration: 1 }
  const blocked = new Set<string>()
  const activity = new Map<string, number>()
  const logs = new Map<string, ReturnType<typeof turn>>([
    [session('A', 1), [...turn('Before reset'), ...turn('Historical handoff')]], [session('A', 2), turn('After reset')],
    [session('B', 1), turn('New lead')], ['legacy-root', turn('Legacy notes')],
  ])
  const observeSession = vi.fn(async (id: string) => {
    const events = logs.get(id)
    if (!events) throw Object.assign(new Error('Missing archive'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    const inherited = turn('Inherited private text')
    return { events: [...inherited, ...events], inheritedEventCount: inherited.length, [Symbol.dispose]() {} }
  })
  const view = { listTeams: () => [snapshot()], getTeam: (id: string) => id === runId ? snapshot() : undefined,
    readCharter: (id: string) => briefs.readCharter(id), listBriefs: (id: string) => briefs.list(id), readTasks: (id: string) => tasks.read(id) }
  const team = { federation: view, training: { current: () => [row] }, briefs: { read: () => ({ text: 'Legacy brief' }) },
    index: { runs: { list: () => [native], get: (id: string) => id === 'native' ? native : undefined },
      generations: { list: () => [{ seatId: 'L', generation: 1, sessionId: 'legacy-root', archivedAt: null }] } },
    getTeam: () => ({ run: native, seats: [legacySeat] }),
    native: { ctx: { sessionQuery: { observeSession },
      sessionController: { list: async () => ({ items: Array.from(activity, ([sessionId, updatedAt]) => ({ sessionId, updatedAt })) }) },
      get: () => ({ decide: ({ resources }: {resources: {id: string}[]}) =>
        ({ kind: resources.some(r => blocked.has(r.id)) ? 'deny' : 'allow' }) }) } },
  } as unknown as TeamRuntime
  return { team, history, logs, observeSession, blocked, activity }
}

async function training(team: TeamRuntime, roleId = mine) {
  const handlers = new Map<string, ToolDefinition>()
  const agent = { session: { firstLiveSeq: 0, inheritedEventCount: 0, isOwnSeq: () => true } } as unknown as Agent
  let onEvent!: (s: Agent['session'], event: SessionEvent) => void
  const scope = { tools: { register: (t: ToolDefinition) => handlers.set(t.name, t) },
    on: (_name: string, callback: typeof onEvent) => { onEvent = callback } } as unknown as Context
  const context = await installTeamReview(team, agent, { ...row, roleId }, scope)
  const mention = (id = runId, admitted = true, suffix = '', time = Date.now()) => {
    onEvent(agent.session, { type: 'user/message', seq: 1, time, surfaceOp: 'append', data: {
      source: { kind: 'user', principal: { kind: 'owner' }, ...(admitted && { rpcId: 'rpc' }) },
      content: [{ type: 'text', text: reviewMention(id, id) + suffix }] } } as unknown as SessionEvent)
  }
  const call = (name: string, args: object) => handlers.get(name)!.execute(args, {
    agent, signal: new AbortController().signal,
  } as Parameters<ToolDefinition['execute']>[1])
  return { context, mention, overview: (id = runId, target = {}) => call('inspect_team_overview', { runId: id, ...target }),
    transcript: (args = {}) => call('read_team_transcript', { runId, ...args }) }
}

it('combines both pickers, sorts historical participation by activity, and requires access to every generation', async () => {
  const { team, activity, blocked, observeSession } = fixture()
  const pick = () => reviewTeams(team, coach, { kind: 'owner' })
  const later = Date.now() + 60_000
  activity.set('legacy-root', later)
  expect((await pick()).map(t => t.runId)).toEqual(['native', runId])
  activity.set(session('A', 1), later + 1)
  expect((await pick())[0]).toMatchObject({ runId, includesRole: true, memberCount: 3, status: 'archived' })
  expect(observeSession).not.toHaveBeenCalled()
  for (const id of [session('A', 1), session('C', 1)]) {
    blocked.add(id)
    expect((await pick()).map(t => t.runId)).toEqual(['native'])
    blocked.clear()
  }
  blocked.add(coach)
  expect(await pick()).toEqual([])
  expect(await reviewTeams(team, 'ordinary')).toEqual([])
})

it('requires an admitted mention and rechecks historical access after granting', async () => {
  const { team, blocked, observeSession } = fixture()
  const review = await training(team)
  for (const action of [review.overview, review.transcript]) await expect(action()).rejects.toThrow('access denied')
  review.mention(runId, false)
  await expect(review.overview()).rejects.toThrow('access denied')
  review.mention()
  expect(review.context()).toContain('Federated example')
  blocked.add(session('A', 1))
  await expect(review.transcript({ seatId: 'B' })).rejects.toThrow('access denied')
  expect(review.context()).toBe('')
  expect(observeSession).not.toHaveBeenCalled()
  blocked.clear()
  expect(await review.transcript({ seatId: 'A', generation: 1, fromTurn: 2 })).toMatchObject({
    turns: [{ text: 'user: Historical handoff' }], totalTurns: 2 })
})

it('includes retry, question replies and schedules in transcripts while omitting team context', async () => {
  const { team, logs } = fixture()
  const events = [...turn('Try the request again', 'retry'), ...turn('The user answered', 'user-question-reply'),
    ...turn('Run the scheduled review', 'schedule')]
  events.splice(1, 0, ...['team-topology', 'team-policy', 'team-charter', 'team-own-scoped-brief', 'team-task-reminder']
    .map(kind => transcriptMessage('Ambient ' + kind, kind)))
  logs.set(session('A', 1), events)
  const review = await training(team)
  review.mention()
  expect(await review.transcript({ seatId: 'A', generation: 1 })).toMatchObject({
    totalTurns: 3,
    turns: [{ turn: 1, text: 'user: Try the request again' }, { turn: 2, text: 'user: The user answered' },
      { turn: 3, text: 'schedule: Run the scheduled review' }],
  })
})

async function addBrief(owner: string, text: string) {
  const b = await briefs.attachOrMoveBrief({ runId, briefId: 'brief-' + owner, targetSeatId: owner, targetDirectChildCount: 1,
    expectedHash: null, expectedBindingRevision: null, teamBusy: false })
  return briefs.saveScopedBrief({ runId, briefId: b.briefId, text, updatedBy: 'user', expectedHash: b.hash,
    expectedBindingRevision: b.bindingRevision })
}

it('attributes every generation independently after transfer and reads all scoped briefs and tasks', async () => {
  const { team } = fixture()
  const review = await training(team)
  review.mention()
  const charterText = 'Team mission ' + 'x'.repeat(3998 - 'Team mission '.length) + '🙂finish'
  const charter = await briefs.saveCharter({ runId, text: charterText, updatedBy: 'user', expectedHash: null })
  await addBrief('A', 'Scope alpha ' + '🙂'.repeat(2000))
  const old = await addBrief('B', 'Retired instructions')
  const replacement = await addBrief('C', 'Scope bravo ' + 'b'.repeat(3900))
  await briefs.attachOrMoveBrief({ runId, briefId: replacement.briefId, targetSeatId: 'B', targetDirectChildCount: 1,
    expectedHash: replacement.hash, expectedBindingRevision: replacement.bindingRevision, teamBusy: false, conflictMode: 'replace',
    expectedTargetHash: old.hash, expectedTargetBindingRevision: old.bindingRevision })
  for (let i = 0; i < 22; i++) await tasks.createTask(runId, { taskId: 't' + i, title: 'Work ' + i, assignedBySeatId: 'A',
    ownerSeatId: 'C', blockedBy: i ? ['t0'] : [] }, i)
  await applyTopology(store, { runId, operationId: 'transfer', expectedTopologyRevision: 1,
    change: { kind: 'transfer', leaderSeatId: 'B' } }, idle)
  const result = await review.overview()
  expect(result).toMatchObject({ status: 'archived', taskBoard: { total: 22, revision: 22, tasks: expect.arrayContaining([
    expect.objectContaining({ taskId: 't21', subject: 'Work 21', ownerSeatId: 'C', blockedBy: ['t0'] })]) },
  seats: expect.arrayContaining([
    expect.objectContaining({ seatId: 'A', isLeader: false, isSelf: false, generations: [
      { generation: 1, sessionId: session('A', 1), roleId: mine, isSelf: true, totalTurns: 2 },
      { generation: 2, sessionId: session('A', 2), roleId: 'second-role', isSelf: false, totalTurns: 1 }] }),
    expect.objectContaining({ seatId: 'B', isLeader: true, isSelf: false }),
    expect.objectContaining({ seatId: 'C', generations: [expect.objectContaining({ totalTurns: null, isSelf: false, roleId: null })] }),
  ]) })
  const { brief, charter: charterPreview, scopedBriefs } = result as {
    brief: string; charter: string; scopedBriefs: { ownerSeatId: string; ownerDisplayName: string; text: string }[]
  }
  expect(charterPreview).toBe(charterText.slice(0, 3998) + '…')
  expect(scopedBriefs).toEqual([
    { ownerSeatId: 'A', ownerDisplayName: 'Name-A', text: expect.stringMatching(/^Scope alpha .*…$/u) },
    { ownerSeatId: 'B', ownerDisplayName: 'Name-B', text: expect.stringMatching(/^Scope bravo .*…$/u) },
  ])
  expect(scopedBriefs.reduce((n, b) => n + b.text.length, 0)).toBeLessThanOrEqual(4000)
  for (const text of [brief, charterPreview, ...scopedBriefs.map(b => b.text)]) expect(text.isWellFormed()).toBe(true)
  expect(brief).toContain('[Team Charter]\nTeam mission ')
  expect(JSON.stringify(scopedBriefs)).not.toContain('Retired instructions')
  expect(brief).toContain('[A · Name-A]\nScope alpha')
  expect(brief).toContain('[B · Name-B]\nScope bravo')
  expect(brief).not.toContain('Retired instructions')
  expect(brief.length).toBeLessThanOrEqual(4000)
  await briefs.saveCharter({ runId, text: '', updatedBy: 'user', expectedHash: charter!.hash })
  const cleared = await review.overview() as { brief: string }
  expect(cleared).toMatchObject({ charter: '', scopedBriefs, brief: expect.stringMatching(/^\[A · Name-A\]/) })
  expect(cleared.brief).not.toContain('[Team Charter]')
  expect(await review.transcript()).toMatchObject({ seatId: 'B', generation: 1, turns: [{ text: 'user: New lead' }] })
  expect(await review.transcript({ seatId: 'A' })).toMatchObject({ generation: 2, turns: [{ text: 'user: After reset' }] })
  for (const args of [{ seatId: 'A', generation: 3 }, { seatId: 'L' }]) await expect(review.transcript(args)).rejects.toThrow()
})

it('pages large UTF-8 turns within the wire budget and preserves native review with or without federation', async () => {
  const { team, logs } = fixture()
  const review = await training(team)
  review.mention()
  logs.set(session('A', 2), [...turn('审🙂'.repeat(9000)), ...turn('Done')])
  const first = await review.transcript({ seatId: 'A' })
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(16000)
  expect(first).toMatchObject({ hasMore: true, nextTurn: 2, turns: [{ truncated: true }] })
  expect(await review.transcript({ seatId: 'A', tail: true, limit: 1 })).toMatchObject({ turns: [{ text: 'user: Done' }] })
  review.mention('native')
  const legacy = await review.overview('native')
  expect(legacy).toEqual({ runId: 'native', title: 'Legacy', status: 'active', workspaceCwd: '/legacy', brief: 'Legacy brief',
    seats: [{ seatId: 'L', displayName: 'Legacy lead', roleId: mine, status: 'active', isLeader: true, isSelf: true,
      currentSessionId: 'legacy-root', currentGeneration: 1, generations: [{ generation: 1, sessionId: 'legacy-root', totalTurns: 1 }] }] })
  team.federation = undefined
  expect(await review.overview('native')).toEqual(legacy)
  expect(await review.transcript({ runId: 'native' })).toMatchObject({ turns: [{ text: 'user: Legacy notes' }] })
})

it('reads the federated board and a historical transcript via the host Node PTC executor', async () => {
  const { team } = fixture()
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' }, workingDirectory: true })
  await ctx.plugin(SubprocessLocal)
  await ctx.plugin(SandboxLocal)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(NodePtcRuntime, { executionMode: 'per-call' })
  const host = await mountAgentLoopTestHarness(ctx)
  const agent = await host.create(SessionId(coach), {}, { cwd: root })
  await installTeamReview(team, agent, row)
  agent.session.append('user/message', createUserMessage({
    source: { kind: 'user', rpcId: 'rpc' as SessionRequestId },
    content: [{ type: 'text', text: reviewMention(runId, runId) }],
  }), { surfaceOp: 'append' })
  await briefs.saveCharter({ runId, text: 'Global release criteria', expectedHash: null, updatedBy: 'user' })
  await addBrief('B', 'Review the build report')
  const code = `
    const o = await tools.inspect_team_overview({ runId: 'federated' })
    const p = await tools.read_team_transcript({ runId: 'federated', seatId: 'A', generation: 1 })
    if (o.charter !== 'Global release criteria' || o.scopedBriefs.length !== 1 ||
        o.scopedBriefs[0].ownerSeatId !== 'B' || o.scopedBriefs[0].text !== 'Review the build report') throw Error('Wrong brief data')
    if (o.taskBoard.total !== 0 || p.turns[1].text !== 'user: Historical handoff') throw Error('Wrong review data')
  `
  const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [{
    type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name: 'run_code',
    arguments: JSON.stringify({ code, description: 'Verify historical review' }),
  }] })
  expect(batch.results[0].result.isError, JSON.stringify(batch.results[0].result.content)).toBeFalsy()
})

it('creates a debrief from an archived federation through the normal training entry point', async () => {
  const index = repository(await ctx.storageDomain.open(teamDomain))
  const roles = await RoleStore.open(join(root, 'roles'))
  try {
    const create = vi.fn()
    const runtime = new TrainingRuntime(index, roles, { create } as unknown as NativeTeam)
    runtime.federation = fixture().team.federation
    expect(await roles.saveDocument({ roleId: mine, text: serializeMarkdown({ id: mine, name: 'Reviewer' }, 'Review changes.'),
      expectedHash: null })).toMatchObject({ ok: true })
    const workspaceCwd = await mkdtemp(join(root, 'project-'))
    const request = { roleId: mine, sourceRunId: runId, workspaceCwd }
    await expect(runtime.createTraining({ ...request, mode: 'coach' })).rejects.toThrow('Unknown active team')
    await expect(runtime.createTraining({ ...request, mode: 'debrief', sourceRunId: 'missing' })).rejects.toThrow('Unknown active team')
    const debrief = await runtime.createTraining({ ...request, mode: 'debrief' })
    expect(runtime.current(mine)).toEqual([debrief])
    expect(debrief).toMatchObject({ mode: 'debrief', sourceRunId: runId, roleId: mine })
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toBe(debrief.sessionId)
  } finally { await roles.close() }
})

it('marks only the identified federated seat when multiple generations share the coaching role', async () => {
  const { team, history } = fixture()
  history.find(g => g.seatId === 'B')!.roleId = mine
  const review = await training(team)
  const a = { seatId: 'A', isSelf: false, generations: [
    expect.objectContaining({ generation: 1, isSelf: true }), expect.objectContaining({ generation: 2, isSelf: false }),
  ] }
  const b = (isSelf: boolean) => ({ seatId: 'B', isSelf, generations: [expect.objectContaining({ isSelf })] })
  review.mention()
  expect(await review.overview()).toMatchObject({ seats: [
    { seatId: 'A', generations: [expect.objectContaining({ isSelf: false }), expect.objectContaining({ isSelf: false })] },
    b(false), { seatId: 'C' },
  ] })
  expect(await review.overview(runId, { sessionId: session('A', 1) })).toMatchObject({ seats: [a, b(false), { seatId: 'C' }] })
  review.mention(runId, true, ' · Member “Name-A” (seatId: A)')
  expect(await review.overview()).toMatchObject({ seats: [a, b(false), { seatId: 'C' }] })
  expect(await review.overview(runId, { seatId: 'B' })).toMatchObject({ seats: [
    { seatId: 'A', generations: [expect.objectContaining({ isSelf: false }), expect.objectContaining({ isSelf: false })] },
    b(true), { seatId: 'C' },
  ] })
})

it('pins a single seat to its mentioned generation and unions only explicit seat grants', async () => {
  const { team, history, observeSession } = fixture()
  history.find(g => g.sessionId === session('A', 2))!.roleId = mine
  const review = await training(team)
  review.mention(runId, true, ' · Member “Name-A” (seatId: A)')
  await expect(review.transcript({ seatId: 'B' })).rejects.toThrow('access denied')
  await expect(review.transcript({ seatId: 'A', generation: 1 })).rejects.toThrow('access denied')
  await expect(review.overview(runId, { sessionId: session('A', 1) })).rejects.toThrow('access denied')
  expect(observeSession).not.toHaveBeenCalled()
  expect(await review.overview()).toMatchObject({ seats: expect.arrayContaining([
    expect.objectContaining({ seatId: 'A', isSelf: true, generations: [
      expect.objectContaining({ generation: 1, isSelf: false }), expect.objectContaining({ generation: 2, isSelf: true }),
    ] }),
  ]) })
  expect(await review.overview(runId, { sessionId: session('A', 2) })).toMatchObject({ seats: [
    { seatId: 'A', generations: [expect.objectContaining({ isSelf: false }), expect.objectContaining({ isSelf: true })] },
    { seatId: 'B', isSelf: false }, { seatId: 'C', isSelf: false },
  ] })
  expect(await review.transcript()).toMatchObject({ seatId: 'A', generation: 2 })
  review.mention(runId, true, '（seatId: B）')
  expect(await review.transcript()).toMatchObject({ seatId: 'B', generation: 1 })
  expect(await review.transcript({ seatId: 'A' })).toMatchObject({ generation: 2 })
  await expect(review.transcript({ seatId: 'C' })).rejects.toThrow('access denied')
  review.mention()
  expect(await review.transcript({ seatId: 'A', generation: 1 })).toMatchObject({ generation: 1 })
})

it('replays a pre-reset mention against its original generation without granting the successor', async () => {
  const { team, history } = fixture()
  history.find(g => g.sessionId === session('A', 1))!.createdAt = '2025-01-01T00:00:00.000Z'
  const review = await training(team)
  review.mention(runId, true, ' (seatId: missing)')
  await expect(review.transcript()).rejects.toThrow('access denied')
  review.mention(runId, true, ' (seatId: A)', Date.parse(timestamp) - 1)
  expect(await review.transcript()).toMatchObject({ seatId: 'A', generation: 1 })
  await expect(review.transcript({ generation: 2 })).rejects.toThrow('access denied')
})

it('allows team workbench seats to @mention and read other teams only after explicit human mention', async () => {
  const { team } = fixture()
  const seatSessionId = 'rt-root-' + session('A', 2)
  // Bind seat A generation 2 to a real rt-root-* session id for reviewTeams resolution.
  const snap = team.federation!.getTeam(runId)!
  snap.seats.find(s => s.seatId === 'A')!.currentSessionId = seatSessionId
  snap.generations.find(g => g.seatId === 'A' && g.generation === 2)!.sessionId = seatSessionId

  // Team seat picker lists other teams (legacy 'native') and excludes self ('federated').
  const candidates = await reviewTeams(team, seatSessionId)
  expect(candidates.map(c => c.runId)).toEqual(['native'])

  // Mount conditional seat review tools on a real agent scope.
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const host = await mountAgentLoopTestHarness(ctx)
  const agent = await host.create(SessionId(seatSessionId), {}, { cwd: root })
  await installSeatTeamReview(team, agent, {
    sessionId: seatSessionId,
    runId,
    roleId: mine,
    locale: 'zh',
    active: () => true,
  }, agent.ctx)

  // Before human mention: zero review tools exposed to the seat.
  expect(agent.ctx.tools.get('inspect_team_overview', agent)).toBeUndefined()
  expect(agent.ctx.tools.get('read_team_transcript', agent)).toBeUndefined()

  // Synthetic non-human mention (no rpcId) must NOT grant access.
  agent.session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: reviewMention('Legacy', 'native') }],
  }), { surfaceOp: 'append' })
  expect(agent.ctx.tools.get('inspect_team_overview', agent)).toBeUndefined()

  // Explicit human-admitted mention unlocks read-only tools for the referenced team only.
  agent.session.append('user/message', createUserMessage({
    source: { kind: 'user', rpcId: 'rpc-team-transfer' as SessionRequestId },
    content: [{ type: 'text', text: '把 ' + reviewMention('Legacy', 'native') + ' 的进度转过来' }],
  }), { surfaceOp: 'append' })
  const overviewTool = agent.ctx.tools.get('inspect_team_overview', agent)
  const transcriptTool = agent.ctx.tools.get('read_team_transcript', agent)
  expect(overviewTool).toBeTruthy()
  expect(transcriptTool).toBeTruthy()

  const exec = { agent, signal: new AbortController().signal } as any
  expect(await overviewTool!.execute({ runId: 'native' }, exec)).toMatchObject({
    runId: 'native',
    title: 'Legacy',
    brief: 'Legacy brief',
  })
  expect(await transcriptTool!.execute({ runId: 'native', tail: true, limit: 2 }, exec)).toMatchObject({
    turns: [{ text: 'user: Legacy notes' }],
  })
  // Self or unmentioned teams remain denied.
  await expect(overviewTool!.execute({ runId }, exec)).rejects.toThrow('无权读取该团队')
})
