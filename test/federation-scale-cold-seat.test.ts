import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import Subagents from '@deepseek-ai/dsh-subagent'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Workspace from '@deepseek-ai/dsh-workspace'
import { expect, it, vi } from 'vitest'
import type { Input } from '../src/shared/runtime.js'

class LocalQuery extends Query {
  async searchSessions(): Promise<never> { throw new Error('Search not used by this test') }
  async searchEvents(): Promise<never> { throw new Error('Search not used by this test') }
}

class TextUploads extends Service {
  constructor(ctx: Context) { super(ctx, 'fileUploads') }
  registerAgentResolver() { return () => {} }
}

class OfflineModel extends LlmAdapter {
  calls = 0
  async listModels(provider: string) { return [{ id: 'offline', name: 'Offline', provider }] }
  async *stream(): AsyncIterable<StreamChunk> {
    this.calls++
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function startHost(ctx: Context, root: string, model: OfflineModel) {
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: join(root, 'tables') })
  await ctx.plugin(Domain, { backend: 'json' })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Persistence, { root: join(root, 'logs') })
  await ctx.plugin(LocalQuery)
  await ctx.plugin(Workspace)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(Subagents)
  ctx.baseUrl = new URL('../', import.meta.url).href
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresets, { default: 'ordinary' })
  await ctx.plugin(AgentPreset, { id: 'ordinary', plugins: [] })
  await ctx.plugin(DefaultModel, { provider: 'offline', model: 'offline' })
  ctx.llm.registerAdapter(['offline'], model)
  await ctx.plugin(Attachments, { dshHome: root })
  await ctx.plugin(TextUploads)
  await ctx.plugin(Registry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(Gateway)
  await ctx.plugin(SessionController)
  await ctx.plugin(ModelController)
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
  const created: string[] = []
  const turns: string[] = []
  ctx.on('agent/created', ({ agent }) => {
    created.push(agent.id)
    return undefined
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') turns.push(session.id)
  })
  const resolutions = vi.spyOn(ctx.sessionController, 'resolveAgent')
  await ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(root, 'roles'), checkUpdates: false })
  return { created, turns, resolutions }
}

function tenSeats(): Input<'createFederatedTeam'>['seats'] {
  const seat = (seatId: string, parentSeatId: string | null) => ({ seatId, displayName: seatId, parentSeatId, roleId: null })
  return [
    seat('chief', null),
    ...['design', 'delivery', 'review'].flatMap(manager => [
      seat(manager, 'chief'), seat(manager + '-a', manager), seat(manager + '-b', manager),
    ]),
  ]
}

it('keeps ten seats silent and unvisited seats cold through refresh, preview, transfer and undo', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'role-team-cold-'))
  let ctx = new Context()
  const model = new OfflineModel()
  const samples: {
    phase: string
    live: number
    activations: number
    resolutions: number
    calls: number
    rssDeltaMiB: number
    coldDeltaMiB?: number
  }[] = []
  try {
    const cwd = join(root, 'project')
    await mkdir(cwd)
    let activity = await startHost(ctx, root, model)
    const baseline = process.memoryUsage.rss()
    let coldBaseline: number | undefined
    function sample(phase: string) {
      const rss = process.memoryUsage.rss()
      const mib = (n: number) => Number((n / (1024 * 1024)).toFixed(2))
      samples.push({
        phase,
        live: ctx.agents.list().length,
        activations: activity.created.length,
        resolutions: activity.resolutions.mock.calls.length,
        calls: model.calls,
        rssDeltaMiB: mib(rss - baseline),
        ...(coldBaseline !== undefined && { coldDeltaMiB: mib(rss - coldBaseline) }),
      })
    }
    const seats = tenSeats()
    const team = await ctx.roleTeam.createFederatedTeam({
      operationId: 'scale-create', title: 'Scale', locale: 'en', workspaceCwd: cwd, leaderSeatId: 'chief', seats,
    })
    const topology = (rows: typeof team.seats) => rows.map(s => [s.seatId, s.parentSeatId, s.currentSessionId]).sort()
    expect(team.seats.map(s => [s.seatId, s.parentSeatId]).sort()).toEqual(seats.map(s => [s.seatId, s.parentSeatId]).sort())
    expect(new Set(team.seats.map(s => s.currentSessionId)).size).toBe(10)
    expect(team.generations).toHaveLength(10)
    const { runId, topologyRevision } = team.run
    const sessionOf = (seatId: string) => team.seats.find(s => s.seatId === seatId)!.currentSessionId
    const workspaceLeads = async () => (await ctx.workspaceRegistry.resolveByPath(cwd))?.sessionIds
    expect(await workspaceLeads()).toEqual([sessionOf('chief')])
    expect(activity.turns).toEqual([])
    expect(model.calls).toBe(0)
    sample('create')

    // sessionController.create opens native agents. Reopen the durable data in a fresh host for the cold-path test.
    await ctx.fiber.dispose()
    ctx = new Context()
    activity = await startHost(ctx, root, model)
    coldBaseline = process.memoryUsage.rss()
    const service = ctx.roleTeam
    const allowed = new Set<string>()
    let creationCursor = 0
    let resolutionCursor = 0
    async function observe(phase: string, leader = 'chief', expectedTarget?: string) {
      await setImmediate()
      sample(phase)
      const touched = [...activity.created.slice(creationCursor),
        ...activity.resolutions.mock.calls.slice(resolutionCursor).map(([id]) => id)]
      creationCursor = activity.created.length
      resolutionCursor = activity.resolutions.mock.calls.length
      expect([...new Set(touched.filter(id => id !== expectedTarget))], phase + ': unexpected seat access').toEqual([])
      expect(ctx.agents.list().filter(a => !allowed.has(a.id)).map(a => a.id), phase + ': unexpected live seats').toEqual([])
      expect(await workspaceLeads(), phase).toEqual([sessionOf(leader)])
      expect(activity.turns, phase).toEqual([])
      expect(model.calls, phase).toBe(0)
    }
    await observe('restart')
    const missing: string[] = []
    const readTitle = async (id: string) => (await ctx.sessionQuery.readTitle(SessionId(id)))?.title
    for (const s of team.seats) {
      if (!await ctx.sessionPersistence.stat(SessionId(s.currentSessionId))) missing.push(s.seatId)
      expect(await readTitle(s.currentSessionId)).toBe((s.parentSeatId === null ? 'Team' : s.displayName) + ' · Scale')
    }
    expect.soft(missing, 'persisted sessions after restart').toEqual([])
    expect(await service.listTeams({ includeMemberCounts: true })).toMatchObject([{ runId, memberCount: 10 }])
    await observe('list')
    const detail = await service.getFederatedTeam({ runId })
    expect(topology(detail.seats)).toEqual(topology(team.seats))
    await observe('detail')

    const move = {
      leaderSeatId: 'chief',
      seats: detail.seats.map(s => ({
        runId,
        seatId: s.seatId,
        displayName: s.seatId === 'review-b' ? 'Copy editor' : s.displayName,
        currentSessionId: s.currentSessionId,
        currentGeneration: s.currentGeneration,
        roleId: s.roleId,
        parentSeatId: s.seatId === 'review-b' ? 'design' : s.parentSeatId,
      })),
    }
    const preview = await service.previewTeamReorg({ runId, draft: move })
    expect(preview).toMatchObject({ leaderChanged: false, revision: topologyRevision, busySeatIds: [],
      moved: [{ seatId: 'review-b', from: 'review', to: 'design' }] })
    await observe('preview-move')
    const regrouped = await service.commitTeamReorg({ runId, draft: move, operationId: 'scale-move',
      expectedTopologyRevision: topologyRevision })
    expect(regrouped.seats.find(s => s.seatId === 'review-b')).toMatchObject({
      parentSeatId: 'design', displayName: 'Copy editor',
    })
    await observe('move')
    const draft = { leaderSeatId: 'design' }
    expect(await service.previewTeamReorg({ runId, draft })).toMatchObject({ leaderChanged: true })
    await observe('preview-transfer')
    allowed.add(sessionOf('design'))
    const operationId = 'scale-transfer'
    const moved = await service.commitTeamReorg({ runId, draft, operationId,
      expectedTopologyRevision: regrouped.run.topologyRevision })
    expect(moved.run.leaderSeatId).toBe('design')
    await observe('transfer', 'design', sessionOf('design'))
    expect(await service.listTeams({ includeMemberCounts: true })).toMatchObject([{ runId, memberCount: 10 }])
    expect((await service.getFederatedTeam({ runId })).run.leaderSeatId).toBe('design')
    await observe('refresh-after-transfer', 'design')
    await service.renameTeam({ runId, title: 'Scale II' })
    expect(await readTitle(sessionOf('design'))).toBe('Team · Scale II')
    expect(await readTitle(sessionOf('review-b'))).toBe('review-b · Scale')
    await observe('rename', 'design')
    allowed.add(sessionOf('chief'))
    const undone = await service.undoTeamReorg({ runId, operationId })
    expect(undone.run.leaderSeatId).toBe('chief')
    expect(topology(undone.seats)).toEqual(topology(regrouped.seats))
    await observe('undo-transfer', 'chief', sessionOf('chief'))
    expect(await readTitle(sessionOf('design'))).toBe('design · Scale II')
    expect(await readTitle(sessionOf('chief'))).toBe('Team · Scale II')

    // Opening this member is an explicit user action after the cold-seat checks.
    const opened = await ctx.sessionController.resolveAgent(SessionId(sessionOf('review-b')))
    if ('error' in opened) throw opened.error
    expect(await readTitle(opened.agent.id)).toBe('Copy editor · Scale II')
    expect(model.calls).toBe(0)
  } finally {
    console.info('Federation scale: process RSS deltas in MiB', JSON.stringify(samples))
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

it('ships the same nonempty translation keys in English and Chinese', async () => {
  async function flatten(locale: string) {
    const doc: unknown = JSON.parse(await readFile(new URL('../locales/' + locale + '.json', import.meta.url), 'utf8'))
    const keys: string[] = []
    function visit(path: string, value: unknown) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        expect(Object.keys(value).length, path).toBeGreaterThan(0)
        for (const [key, child] of Object.entries(value)) visit(path ? path + '.' + key : key, child)
      } else {
        expect(typeof value === 'string' && value.trim().length > 0, locale + ': ' + path).toBe(true)
        keys.push(path)
      }
    }
    visit('', doc)
    expect(keys.some(key => key.startsWith('ui.'))).toBe(true)
    return keys.sort()
  }
  expect(await flatten('zh-CN')).toEqual(await flatten('en-US'))
})
