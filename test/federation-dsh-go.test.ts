import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { attachDshGo } from '../src/host/dsh-go/index.js'
import { directoryKey } from '../src/host/dsh-go/directory.js'
import type { Action, Bridge, Data, Panel, Scope } from '../src/host/dsh-go/protocol.js'
import type { TeamRuntime } from '../src/host/team-runtime/index.js'
import type { FederatedRuntimeView, FederatedTeamSnapshot } from '../src/host/federation/types.js'
import type { ScopedBrief, TeamCharter } from '../src/shared/federation-briefs.js'
import type { FederationTaskBoard } from '../src/shared/federation-tasks.js'

const caps = { locale: 'en', components: ['tabs', 'badge', 'accordion', 'form', 'textField'] }
const scope = { sessionId: 'session-dev' }
const cleanup: (() => void)[] = []
afterEach(() => { for (const stop of cleanup.splice(0)) stop() })

function fixture(options?: { twoLevel?: boolean; charter?: TeamCharter | null }) {
  const date = '2026-01-01T00:00:00.000Z'
  function seat(seatId: string, parentSeatId: string | null, displayName: string) {
    return { seatId, runId: 'fed', parentSeatId, displayName, status: 'active' as const, roleId: null,
      currentSessionId: 'session-' + seatId, currentGeneration: 1, updatedAt: date, tenure: 1 }
  }
  const lead = seat('lead', null, 'Jules')
  const seats = options?.twoLevel
    ? [lead, seat('dev', 'lead', 'Lee')]
    : [seat('dev', 'mgr', 'Lee'), lead, seat('mgr', 'lead', 'Sam')]
  const team: FederatedTeamSnapshot = {
    meta: { runId: 'fed', title: 'Federation', locale: 'en', status: 'active', workspaceCwd: '/projects/example',
      createdAt: date, updatedAt: date },
    run: { runId: 'fed', engine: 'federated-roots-v1', leaderSeatId: 'lead', topologyRevision: 3, maxDepth: 5, updatedAt: date },
    seats, generations: [],
  }
  let charter: TeamCharter | null = options?.charter !== undefined ? options.charter : {
    runId: 'fed', text: 'Team charter plan', hash: 'c'.repeat(64), revision: 2, updatedAt: date, updatedBy: 'user',
  }
  const briefs: ScopedBrief[] = [{ runId: 'fed', ownerSeatId: 'lead', briefId: 'b1', bindingRevision: 2,
    hash: 'a'.repeat(64), text: 'Shared plan', archived: false, updatedAt: date, updatedBy: 'user' }]
  const tasks: FederationTaskBoard = { revision: 1, tasks: [{ taskId: 't', ownerSeatId: 'dev', assignedBySeatId: options?.twoLevel ? 'lead' : 'mgr',
    blockedBy: [], needsHandoff: false, title: 'Verify interfaces', status: 'pending' }] }
  const fed = {
    changes: new EventEmitter(), hasRun: (id: string) => id === 'fed', listTeams: () => [team],
    getTeam: (id: string) => id === 'fed' ? team : undefined,
    findTeamBySession: (id: string) => {
      const seat = team.seats.find(s => s.currentSessionId === id)
      return seat && { team, seat }
    },
    readCharter: vi.fn(async () => charter ? { ...charter } : null),
    saveTeamCharter: vi.fn(async (input: Parameters<FederatedRuntimeView['saveTeamCharter']>[0]) => {
      if ((charter?.hash ?? null) !== input.expectedHash) return { ok: false, error: 'BRIEF_CONFLICT' }
      const nextRev = (charter?.revision ?? 0) + 1
      charter = input.text ? { runId: input.runId, text: input.text, hash: 'd'.repeat(64), revision: nextRev, updatedAt: date, updatedBy: 'user' } : null
      return { ok: true, charter }
    }),
    readTasks: vi.fn(async () => tasks), listBriefs: vi.fn(async () => briefs),
    saveScopedBrief: vi.fn(async (_: Parameters<FederatedRuntimeView['saveScopedBrief']>[0]) => ({ ok: true })),
    resetFederatedSeat: vi.fn(async () => ({ generation: 2, sessionId: 'new-root' })),
  } satisfies FederatedRuntimeView
  const panels = new Map<string, Panel>(), handlers = new Map<string, Action>(), strips = new Map<string, Data>()
  const bridge: Bridge = {
    panel: (id, panel) => { panels.set(id, panel); return () => panels.delete(id) },
    on: (id, handler) => { handlers.set(id, handler); return () => handlers.delete(id) },
    strip: (id, data) => { strips.set(id, data); return () => strips.delete(id) },
    refresh: vi.fn(),
  }
  let turn = 10
  const ctx = {
    inject: (_: unknown, cb: (ctx: unknown) => void) => cb(ctx), on: vi.fn(), get: (id: string) =>
      id === 'agentTeams' ? { listTasks: () => [] } : undefined,
    effect: (cb: () => () => void) => cleanup.push(cb()), dshGo: bridge,
    agents: { get: () => ({ session: {} }), turnBoundaryOf: () => ({ openTurnStartSeq: turn }) },
    sessionController: {
      cancel: vi.fn(), async *observeState(_: unknown, signal: AbortSignal) {
        yield { running: false, pendingInput: [] }
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
      },
    },
    subagents: { interruptByUser: vi.fn() },
  }
  const run = { runId: 'old', leaderSeatId: 'oldLead', title: 'Legacy', rootSessionId: 'old-session',
    workspaceCwd: '/projects/legacy', status: 'active', createdAt: date }
  const runtime = {
    federation: fed, briefs: { read: vi.fn(async () => null), changes: new EventEmitter(), save: vi.fn() },
    index: { runs: { list: () => [run], get: () => run }, seats: { list: () => [] } },
    getTeam: () => ({ run, seats: [] }), native: { ctx, isSeatRunning: () => false },
    roles: { published: () => undefined, publishedSummaries: () => [] }, resetSeat: vi.fn(),
  }
  attachDshGo(ctx as unknown as Context, runtime as unknown as TeamRuntime)

  async function select(op: string, name: string, panelId = 'workbench') {
    const panelScope = panelId === 'workbench' ? scope : {}
    const view = await panels.get(panelId)!.view(panelScope, caps)
    const handle = (action: string, value: unknown) => handlers.get(panelId)!(panelScope, { locale: 'en', action, value })
    let pickId: string, args: unknown
    if (panelId === 'workbench') {
      const options = nodes(view).find(n => n.type === 'options' && n.options?.some(o => o.label === op + ' · ' + name))!
      pickId = options.id!
      args = { value: options.options!.find(o => o.label === op + ' · ' + name)!.value }
    } else {
      const row = nodes(view).find(n => n.title === name && n.trailing === op)!
      pickId = row.action!.id
      args = row.action!.args
    }
    const pick = () => handle(pickId, args)
    const confirm = () => handle(pickId.replace('pick:', 'confirm:'), { confirmed: true })
    await pick()
    return { pick, confirm }
  }
  return {
    panels, strips, bridge, ctx, runtime, team, fed, briefs, tasks, select,
    nextTurn: () => turn++,
    getCharter: () => charter,
    setCharter: (next: TeamCharter | null) => { charter = next },
  }
}

// Traverse the declarative bridge view just as the phone resolves nested tabs and accordions.
interface ViewNode {
  type?: string; id?: string; title?: string; trailing?: string
  action?: { id: string; args: unknown }; options?: { label: string; value: string }[]
  submit?: { args: Record<string, unknown> }
}
function nodes(value: unknown): ViewNode[] {
  if (!value || typeof value !== 'object') return []
  return [value as ViewNode, ...Object.values(value).flatMap(nodes)]
}

function subscribe(data: Data, target: Scope) {
  const emit = vi.fn()
  cleanup.push(data(target, emit, caps))
  return () => emit.mock.lastCall?.[0]
}

it('renders a DFS roster, both engines in the directory, scoped tasks and a pulse from any federated Root', async () => {
  const f = fixture({ charter: null }), panel = f.panels.get('workbench')!, directory = f.panels.get('overview')!
  const model = subscribe(panel.data, scope), overview = subscribe(directory.data, {}), pulse = subscribe(f.strips.get('pulse')!, scope)
  await vi.waitFor(() => {
    expect(model()).toMatchObject({ title: 'Federation', text: '', rows: [
      { title: 'Jules', subtitle: 'Leader' }, { title: '↳ Sam', subtitle: 'Supervisor' }, { title: '│　↳ Lee' },
    ], pending: [{ title: 'Verify interfaces', subtitle: 'Lee' }] })
    expect(overview().teams.map((r: { title: string }) => r.title)).toEqual(['Legacy', 'Federation'])
    expect(overview()[directoryKey('fed')]).toMatchObject({ text: '', tasks: 'Active tasks: 1 · Verify interfaces' })
    expect(pulse().text).toContain('1 task')
  })
  // 3-level federated team can now edit Team Charter directly on mobile!
  expect(nodes(await panel.view(scope, caps)).some(n => n.type === 'form')).toBe(true)
  expect(model().briefNote).toBe('')
  expect(overview()[directoryKey('fed')].note).toBe('')
  expect(f.runtime.briefs.read.mock.calls).not.toContainEqual(['fed'])
  expect(await directory.actions!['open-web']({}, { locale: 'en' })).toEqual({ type: 'open', page: 'web' })
  f.tasks.tasks[0].status = 'completed'
  f.fed.changes.emit('changed', 'tasks', 'fed')
  await vi.waitFor(() => {
    expect(model().completed[0].subtitle).toBe('Lee')
    expect(overview()[directoryKey('fed')].tasks).toBe('Active tasks: 0')
    expect(pulse().text).toContain('ready')
  })
  f.team.run.topologyRevision++
  f.fed.changes.emit('changed', 'topology', 'fed')
  expect(f.bridge.refresh).toHaveBeenCalledWith('workbench', scope)
  expect(f.bridge.refresh).toHaveBeenCalledWith('overview', {})
})

it.each(['workbench', 'overview'])('reads and writes Team Charter for 2-level federated teams on %s with CAS conflict detection', async surface => {
  const f = fixture({ twoLevel: true }), panel = f.panels.get(surface)!, target = surface === 'workbench' ? scope : {}
  const model = subscribe(panel.data, target), key = directoryKey('fed')
  const view = await panel.view(target, caps)
  const args = nodes(view).find(n => n.submit?.args.target === 'charter')!.submit!.args
  expect(args).toMatchObject({ target: 'charter', expectedHash: 'c'.repeat(64), expectedRevision: 2, topologyRevision: 3 })
  await vi.waitFor(() => expect(model()).toBeDefined())
  expect((surface === 'workbench' ? model() : model()[key]).text).toBe('Team charter plan')
  const version = () => (surface === 'workbench' ? model() : model()[key]).version
  const original = version()
  const submit = (shownVersion: string, text = 'Updated charter') => panel.actions!.save(target, { locale: 'en', value: { ...args, shownVersion,
    values: { [surface === 'workbench' ? 'data.form.text' : 'data.' + key + '.text']: text } } })

  // Exceeding 500-unit charter limit is rejected before calling saveTeamCharter
  await expect(submit(original, '汉'.repeat(501))).resolves.toEqual({ toast: 'Exceeds 500-unit charter limit.' })
  expect(f.fed.saveTeamCharter).not.toHaveBeenCalled()

  // Valid save writes to Team Charter, NOT Leader Group Brief
  await submit(original)
  expect(f.fed.saveTeamCharter).toHaveBeenCalledWith({ runId: 'fed', expectedHash: 'c'.repeat(64), text: 'Updated charter' })
  expect(f.fed.saveScopedBrief).not.toHaveBeenCalled()

  // Concurrent charter update advances revision & hash -> stale submissions return conflict
  f.fed.changes.emit('changed', 'brief', 'fed')
  await vi.waitFor(() => expect(version()).not.toBe(original))
  await expect(submit(original)).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  await expect(submit(version())).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })

  // Restore charter and bump topologyRevision -> conflict
  f.setCharter({ runId: 'fed', text: 'Team charter plan', hash: 'c'.repeat(64), revision: 2, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'user' })
  f.team.run.topologyRevision++
  await expect(submit(original)).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  expect(f.fed.saveTeamCharter).toHaveBeenCalledTimes(1)
})

it('allows Team Charter editing after adding a middle manager, while still routing a leaf leader to web', async () => {
  const f = fixture({ twoLevel: true }), panel = f.panels.get('workbench')!, model = subscribe(panel.data, scope)
  const args = nodes(await panel.view(scope, caps)).find(n => n.type === 'form')!.submit!.args
  await vi.waitFor(() => expect(model()).toBeDefined())
  const shownVersion = model().version

  // Adding a 3rd layer keeps mobile Team Charter editable
  f.team.seats.push({
    seatId: 'sub', runId: 'fed', parentSeatId: 'dev', displayName: 'Sub', status: 'active', roleId: null,
    currentSessionId: 'session-sub', currentGeneration: 1, updatedAt: '2026-01-01T00:00:00.000Z', tenure: 1,
  })
  f.team.run.topologyRevision++
  f.fed.changes.emit('changed', 'topology', 'fed')
  const threeLevelView = await panel.view(scope, caps)
  expect(nodes(threeLevelView).some(n => n.type === 'form')).toBe(true)

  // Shrinking to a solo leaf leader still routes brief editing to web (including stale open forms)
  f.team.seats = f.team.seats.filter(s => !s.parentSeatId)
  f.team.run.topologyRevision++
  const target = { sessionId: 'session-lead' }
  f.fed.changes.emit('changed', 'topology', 'fed')
  const view = await panel.view(target, caps)
  expect(nodes(view).some(n => n.type === 'form')).toBe(false)
  expect(JSON.stringify(view)).toContain('open-web')
  const current = subscribe(panel.data, target)
  await vi.waitFor(() => expect(current().briefNote).toContain('web workbench'))
  await expect(panel.actions!.save(target, { locale: 'en', value: { ...args, shownVersion, values: { 'data.form.text': 'stale' } } }))
    .resolves.toEqual({ toast: expect.stringContaining('web workbench') })
  expect(f.fed.saveTeamCharter).not.toHaveBeenCalled()
  expect(f.fed.saveScopedBrief).not.toHaveBeenCalled()
})

it('creates a missing Team Charter for a 2-level team with null preconditions and rejects competing creation', async () => {
  const f = fixture({ twoLevel: true, charter: null }), panel = f.panels.get('workbench')!
  const model = subscribe(panel.data, scope)
  await vi.waitFor(() => expect(model()).toBeDefined())
  expect(model().text).toBe('')
  const args = nodes(await panel.view(scope, caps)).find(n => n.type === 'form')!.submit!.args
  expect(args).toMatchObject({ target: 'charter', expectedHash: null, expectedRevision: null, topologyRevision: 3 })
  const value = { ...args, shownVersion: model().version, values: { 'data.form.text': 'First charter' } }
  await panel.actions!.save(scope, { locale: 'en', value })
  expect(f.fed.saveTeamCharter).toHaveBeenCalledWith({ runId: 'fed', text: 'First charter', expectedHash: null })
  expect(f.fed.saveScopedBrief).not.toHaveBeenCalled()
  // Competing stale submission now sees non-null charter hash -> conflict
  await expect(panel.actions!.save(scope, { locale: 'en', value })).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  expect(f.fed.saveTeamCharter).toHaveBeenCalledTimes(1)
})

it('aligns federated @mention with neighborhood visibility and disambiguates duplicate display names', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!
  // Add two duplicate-named siblings under mgr (peer1, peer2 both named "Alex")
  const date = '2026-01-01T00:00:00.000Z'
  f.team.seats.push(
    { seatId: 'peer1', runId: 'fed', parentSeatId: 'mgr', displayName: 'Alex', status: 'active', roleId: null,
      currentSessionId: 'session-peer1', currentGeneration: 1, updatedAt: date, tenure: 1 },
    { seatId: 'peer2', runId: 'fed', parentSeatId: 'mgr', displayName: 'Alex', status: 'active', roleId: null,
      currentSessionId: 'session-peer2', currentGeneration: 1, updatedAt: date, tenure: 1 },
  )

  // From dev (under mgr): neighborhood is parent (mgr/Sam) + siblings (peer1/Alex, peer2/Alex).
  // Grandparent (lead/Jules) and self (dev/Lee) are NOT mentionable!
  const model = subscribe(panel.data, scope)
  await vi.waitFor(() => expect(model()?.rows).toHaveLength(5))
  const byTitle = new Map<string, { action?: { id: string; args: { seatId: string } } }>(
    model().rows.map((r: { title: string; action?: { id: string; args: { seatId: string } } }) => [r.title, r]),
  )
  expect(byTitle.get('Jules')?.action).toBeUndefined()
  expect(byTitle.get('↳ Sam')?.action).toMatchObject({ id: 'mention', args: { seatId: 'mgr' } })
  expect(byTitle.get('│　↳ Lee')?.action).toBeUndefined()

  // Unique neighbor inserts plain @Name
  expect(panel.actions!.mention(scope, { value: { seatId: 'mgr', generation: 1 }, locale: 'en' }))
    .toEqual({ insert: '@Sam ' })
  // Duplicate-named neighbors disambiguate cleanly with seatId (never silent first-match)
  expect(panel.actions!.mention(scope, { value: { seatId: 'peer1', generation: 1 }, locale: 'en' }))
    .toEqual({ insert: '@Alex · peer1 ' })
  expect(panel.actions!.mention(scope, { value: { seatId: 'peer2', generation: 1 }, locale: 'en' }))
    .toEqual({ insert: '@Alex · peer2 ' })
  // Out-of-neighborhood (grandparent lead) and self (dev) are rejected with localized toast
  expect(panel.actions!.mention(scope, { value: { seatId: 'lead', generation: 1 }, locale: 'en' }))
    .toEqual({ toast: 'Outside this seat’s neighborhood.' })
  expect(panel.actions!.mention(scope, { value: { seatId: 'dev', generation: 1 }, locale: 'zh-CN' }))
    .toEqual({ toast: '仅可提及直属上级、同级或直属下属。' })

  // From lead: only direct child mgr is mentionable; grandchildren (dev, peer1, peer2) are not
  const leadScope = { sessionId: 'session-lead' }
  expect(panel.actions!.mention(leadScope, { value: { seatId: 'mgr', generation: 1 }, locale: 'en' }))
    .toEqual({ insert: '@Sam ' })
  expect(panel.actions!.mention(leadScope, { value: { seatId: 'dev', generation: 1 }, locale: 'en' }))
    .toEqual({ toast: 'Outside this seat’s neighborhood.' })
})

it('cancels a member Root and resets the leader Root through the federation', async () => {
  const f = fixture()
  await (await f.select('Stop', 'Lee')).confirm()
  expect(f.ctx.sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'session-dev' })
  expect(f.ctx.subagents.interruptByUser).not.toHaveBeenCalled()
  const reset = await (await f.select('Reset', 'Jules', 'overview')).confirm() as { result(signal: AbortSignal): Promise<unknown> }
  await reset.result(new AbortController().signal)
  expect(f.fed.resetFederatedSeat).toHaveBeenCalledWith({ runId: 'fed', seatId: 'lead', expectedTopologyRevision: 3, expectedGeneration: 1, handoff: '' })
  expect(f.runtime.resetSeat).not.toHaveBeenCalled()
})

it.each(['topology', 'generation', 'session', 'turn'])('rejects %s drift during confirmation and deferred reset', async drift => {
  const f = fixture(), pick = await f.select('Stop', 'Sam', 'overview'), reset = await f.select('Reset', 'Sam')
  const deferred = await reset.confirm() as { result(signal: AbortSignal): Promise<unknown> }
  const seat = f.team.seats.find(s => s.seatId === 'mgr')!
  if (drift === 'topology') f.team.run.topologyRevision++
  if (drift === 'generation') seat.currentGeneration++
  if (drift === 'session') seat.currentSessionId = 'replacement'
  if (drift === 'turn') f.nextTurn()
  expect(await pick.confirm()).toMatchObject({ toast: expect.stringMatching(/again/) })
  expect(await deferred.result(new AbortController().signal)).toMatchObject({ toast: expect.stringMatching(/again/) })
  if (drift === 'topology') expect(await pick.pick()).toMatchObject({ toast: expect.stringMatching(/again/) })
  expect(f.ctx.sessionController.cancel).not.toHaveBeenCalled()
  expect(f.fed.resetFederatedSeat).not.toHaveBeenCalled()
})

const kit = resolve(process.env.DSH_GO_CHECKOUT ?? '../dsh-go', 'sdk/plugin-kit/lib')
it.skipIf(!existsSync(kit))('resolves federated forms and actions with the DSH Go SDK', async () => {
  const { checkView } = await import(pathToFileURL(resolve(kit, 'view-check.js')).href)
  const { SchemaSet } = await import(pathToFileURL(resolve(kit, 'json-schema.js')).href)
  for (const twoLevel of [false, true]) {
    const f = fixture({ twoLevel }), schemas = new SchemaSet()
    for (const id of ['workbench', 'overview']) {
      const panel = f.panels.get(id)!, target = id === 'workbench' ? scope : {}
      const model = subscribe(panel.data, target)
      await vi.waitFor(() => expect(model()).toBeDefined())
      const view = await panel.view(target, caps)
      expect(schemas.validate(view, 'view.schema.json')).toEqual([])
      const result = checkView(view, { data: model() })
      expect(result).toMatchObject({ ok: true, placeholders: 0, truncated: 0 })
      expect(result.issues.filter((i: { path: string }) => i.path !== 'view.accent')).toEqual([])
    }
  }
})
