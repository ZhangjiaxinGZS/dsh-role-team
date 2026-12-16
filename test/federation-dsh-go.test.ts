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
import type { ScopedBrief } from '../src/shared/federation-briefs.js'
import type { FederationTaskBoard } from '../src/shared/federation-tasks.js'

const caps = { locale: 'en', components: ['tabs', 'badge', 'accordion', 'form', 'textField'] }
const scope = { sessionId: 'session-dev' }
const cleanup: (() => void)[] = []
afterEach(() => { for (const stop of cleanup.splice(0)) stop() })

function fixture() {
  const date = '2026-01-01T00:00:00.000Z'
  function seat(seatId: string, parentSeatId: string | null, displayName: string) {
    return { seatId, runId: 'fed', parentSeatId, displayName, status: 'active' as const, roleId: null,
      currentSessionId: 'session-' + seatId, currentGeneration: 1, updatedAt: date, tenure: 1 }
  }
  const lead = seat('lead', null, 'Jules'), manager = seat('mgr', 'lead', 'Sam'), dev = seat('dev', 'mgr', 'Lee')
  const team: FederatedTeamSnapshot = {
    meta: { runId: 'fed', title: 'Federation', locale: 'en', status: 'active', workspaceCwd: '/projects/example',
      createdAt: date, updatedAt: date },
    run: { runId: 'fed', engine: 'federated-roots-v1', leaderSeatId: 'lead', topologyRevision: 3, maxDepth: 5, updatedAt: date },
    seats: [dev, lead, manager], generations: [],
  }
  const briefs: ScopedBrief[] = [{ runId: 'fed', ownerSeatId: 'lead', briefId: 'b1', bindingRevision: 2,
    hash: 'a'.repeat(64), text: 'Shared plan', archived: false, updatedAt: date, updatedBy: 'user' }]
  const tasks: FederationTaskBoard = { revision: 1, tasks: [{ taskId: 't', ownerSeatId: 'dev', assignedBySeatId: 'mgr',
    blockedBy: [], needsHandoff: false, title: 'Verify interfaces', status: 'pending' }] }
  const fed = {
    changes: new EventEmitter(), hasRun: (id: string) => id === 'fed', listTeams: () => [team],
    getTeam: (id: string) => id === 'fed' ? team : undefined,
    findTeamBySession: (id: string) => {
      const seat = team.seats.find(s => s.currentSessionId === id)
      return seat && { team, seat }
    },
    readCharter: async () => null, readTasks: vi.fn(async () => tasks), listBriefs: vi.fn(async () => briefs),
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
  return { panels, strips, bridge, ctx, runtime, team, fed, briefs, tasks, select, nextTurn: () => turn++ }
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
  const f = fixture(), panel = f.panels.get('workbench')!, directory = f.panels.get('overview')!
  const model = subscribe(panel.data, scope), overview = subscribe(directory.data, {}), pulse = subscribe(f.strips.get('pulse')!, scope)
  await vi.waitFor(() => {
    expect(model()).toMatchObject({ title: 'Federation', text: 'Shared plan', rows: [
      { title: 'Jules', subtitle: 'Leader' }, { title: '↳ Sam', subtitle: 'Supervisor' }, { title: '│　↳ Lee' },
    ], pending: [{ title: 'Verify interfaces', subtitle: 'Lee' }] })
    expect(overview().teams.map((r: { title: string }) => r.title)).toEqual(['Legacy', 'Federation'])
    expect(overview()[directoryKey('fed')]).toMatchObject({ text: 'Shared plan', tasks: 'Active tasks: 1 · Verify interfaces' })
    expect(pulse().text).toContain('1 task')
  })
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

it.each(['workbench', 'overview'])('pins leader, brief ID, content and binding revision for %s saves', async surface => {
  const f = fixture(), panel = f.panels.get(surface)!, target = surface === 'workbench' ? scope : {}
  const model = subscribe(panel.data, target), key = directoryKey('fed')
  const view = await panel.view(target, caps)
  const args = nodes(view).find(n => n.submit?.args.ownerSeatId === 'lead')!.submit!.args
  expect(args).toMatchObject({ briefId: 'b1', expectedBindingRevision: 2, topologyRevision: 3 })
  await vi.waitFor(() => expect(model()).toBeDefined())
  const version = () => (surface === 'workbench' ? model() : model()[key]).version
  const original = version()
  const submit = (shownVersion: string) => panel.actions!.save(target, { locale: 'en', value: { ...args, shownVersion,
    values: { [surface === 'workbench' ? 'data.form.text' : 'data.' + key + '.text']: 'Revision' } } })
  await submit(original)
  expect(f.fed.saveScopedBrief).toHaveBeenCalledWith({ runId: 'fed', ownerSeatId: 'lead', briefId: 'b1', expectedHash: 'a'.repeat(64),
    expectedBindingRevision: 2, text: 'Revision' }, 3)
  f.briefs[0].bindingRevision++
  f.fed.changes.emit('changed', 'brief', 'fed')
  await vi.waitFor(() => expect(version()).not.toBe(original))
  await expect(submit(original)).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  await expect(submit(version())).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  f.briefs[0].bindingRevision--
  f.team.run.topologyRevision++
  await expect(submit(original)).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  f.team.run.topologyRevision--
  f.briefs[0].briefId = 'b2'
  await expect(submit(original)).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  expect(f.fed.saveScopedBrief).toHaveBeenCalledTimes(1)
})

it.each(['another supervisor', 'a leaf leader'])('routes brief editing to the web for %s, including already-open forms', async why => {
  const f = fixture(), panel = f.panels.get('workbench')!, model = subscribe(panel.data, scope)
  const args = nodes(await panel.view(scope, caps)).find(n => n.type === 'form')!.submit!.args
  await vi.waitFor(() => expect(model()).toBeDefined())
  const shownVersion = model().version
  if (why === 'another supervisor') f.briefs.push({ ...f.briefs[0], ownerSeatId: 'mgr', briefId: 'b3', text: 'Private supervisor brief' })
  else { f.team.seats = f.team.seats.filter(s => !s.parentSeatId); f.team.run.topologyRevision++ }
  const target = why === 'another supervisor' ? scope : { sessionId: 'session-lead' }
  f.fed.changes.emit('changed', why === 'another supervisor' ? 'brief' : 'topology', 'fed')
  const view = await panel.view(target, caps)
  expect(nodes(view).some(n => n.type === 'form')).toBe(false)
  expect(JSON.stringify(view)).toContain('open-web')
  const current = subscribe(panel.data, target)
  await vi.waitFor(() => expect(current().briefNote).toContain('web workbench'))
  expect(JSON.stringify(current())).not.toContain('Private supervisor brief')
  await expect(panel.actions!.save(target, { locale: 'en', value: { ...args, shownVersion, values: { 'data.form.text': 'stale' } } }))
    .resolves.toEqual({ toast: expect.stringContaining('web workbench') })
  expect(f.fed.saveScopedBrief).not.toHaveBeenCalled()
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
  const f = fixture(), schemas = new SchemaSet()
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
})

it('creates a missing leader brief with empty binding preconditions and rejects competing creation', async () => {
  const f = fixture(), oldBrief = f.briefs.pop()!, panel = f.panels.get('workbench')!
  const model = subscribe(panel.data, scope)
  await vi.waitFor(() => expect(model()).toBeDefined())
  const args = nodes(await panel.view(scope, caps)).find(n => n.type === 'form')!.submit!.args
  const value = { ...args, shownVersion: model().version, values: { 'data.form.text': 'First plan' } }
  await panel.actions!.save(scope, { locale: 'en', value })
  expect(f.fed.saveScopedBrief).toHaveBeenCalledWith({ runId: 'fed', ownerSeatId: 'lead', text: 'First plan',
    briefId: null, expectedHash: null, expectedBindingRevision: null }, 3)
  f.briefs.push(oldBrief)
  await expect(panel.actions!.save(scope, { locale: 'en', value })).resolves.toEqual({ toast: 'Conflict. Copy draft and reopen brief.' })
  expect(f.fed.saveScopedBrief).toHaveBeenCalledTimes(1)
})
