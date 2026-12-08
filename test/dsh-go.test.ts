import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { attachDshGo } from '../src/host/dsh-go/index.js'
import type { Action, Bridge, Caps, Data, Panel } from '../src/host/dsh-go/protocol.js'
import type { TeamRuntime } from '../src/host/team-runtime/index.js'

const en: Caps = { locale: 'en-US', components: ['accordion', 'tabs', 'badge', 'textField', 'form'] }
const scope = { sessionId: 'rt-root-a' }
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const checkout = process.env.DSH_GO_CHECKOUT ?? resolve('..', 'dsh-go')
const parser = resolve(checkout, 'runtime/bridge/dsh-go-bridge/lib/native/manifest.js')
const cleanups: Array<() => void> = []
afterEach(() => { for (const stop of cleanups.splice(0)) stop(); vi.useRealTimers() })

function fixture(activity: 'mixed' | 'busy' | 'idle' = 'mixed') {
  const root = { seatId: 's1', currentSessionId: scope.sessionId, parentSeatId: null, displayName: 'Lead', runId: 'a', status: 'active', currentGeneration: 1 }
  const child = { ...root, seatId: 's2', currentSessionId: 'rt-child-b', parentSeatId: 's1', displayName: 'Writer' }
  const run = { runId: 'a', title: 'Example', status: 'active', workspaceCwd: '/private/work/project', rootSessionId: root.currentSessionId }
  const runs = [run]
  const seats = [root, child]
  const panels = new Map<string, Panel>(), strips = new Map<string, Data>(), handlers = new Map<string, Action>()
  const register = <T>(map: Map<string, T>, key: string, value: T) => { map.set(key, value); return () => { map.delete(key) } }
  const bridge: Bridge = {
    panel: (id, p) => register(panels, id, p), strip: (id, fn) => register(strips, id, fn),
    on: (id, fn) => register(handlers, id, fn), refresh: vi.fn(),
  }
  const brief = { text: 'Initial brief', hash: 'a'.repeat(64) }
  const changes = new EventEmitter()
  const briefs = {
    read: vi.fn(async (_runId: string) => brief.text ? { ...brief } : null), changes,
    save: vi.fn(async (_runId: string, text: string, hash: string | null) => {
      if (hash !== (brief.text ? brief.hash : null)) return { ok: false, code: 'conflict' }
      brief.text = text; brief.hash = 'b'.repeat(64); changes.emit('changed', run.runId)
      return { ok: true }
    }),
  }
  const events = new EventEmitter(), signals: AbortSignal[] = []
  let cold = false, turn = 42
  const tasks = [{ id: 't', status: 'pending', subject: 'Plan', ownerName: 'lead' }]
  const releaseCut = vi.fn(), urgent = vi.fn(), reset = vi.fn()
  const ctx = {
    dshGo: bridge, inject: (_: string[], attach: (ctx: unknown) => void) => attach(ctx),
    effect: (attach: () => () => void) => cleanups.push(attach()),
    on: (name: string, fn: () => void) => { events.on(name, fn); cleanups.push(() => events.off(name, fn)) },
    get: (id: string) => id === 'agentTeams' ? { listTasks: () => tasks } : undefined,
    agents: { get: () => cold ? null : { session: {} }, turnBoundaryOf: () => ({ openTurnStartSeq: turn }) },
    subagents: { interruptByUser: urgent }, sessionController: {
      cancel: vi.fn(), resolveAgent: vi.fn(() => { throw new Error('Cold agent activation') }),
      async *observeState({ sessionId }: { sessionId: string }, signal: AbortSignal) {
        signals.push(signal)
        yield { running: activity !== 'idle' && sessionId === root.currentSessionId, pendingInput: activity === 'mixed' && sessionId === child.currentSessionId ? ['approval'] : [] }
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
      },
    },
    sessionQuery: {
      observeSession: async () => ({
        [Symbol.dispose]: releaseCut, inheritedEventCount: 1, events: [
          { type: 'team/task', data: { teamId: scope.sessionId, task: { id: 'inherited', status: 'pending', subject: 'private' } } },
          ...tasks.map(task => ({ type: 'team/task', data: { teamId: scope.sessionId, task } })),
          { type: 'team/task', data: { teamId: scope.sessionId, task: { id: 't', status: 'deleted' } } },
        ]
      })
    },
  }
  const team = {
    index: { runs: { list: () => runs, get: (id: string) => runs.find(r => r.runId === id) }, seats: { list: () => seats } },
    getTeam: (id: string) => ({ run: runs.find(r => r.runId === id)!, seats: seats.filter(s => s.runId === id) }), briefs, native: { ctx, isSeatRunning: () => true },
    resetSeat: reset, roles: { published: () => undefined, publishedSummaries: () => [{ name: 'QA', summary: 'Verify delivery', body: 'never disclose' }] },
  }
  attachDshGo(ctx as unknown as Context, team as unknown as TeamRuntime)
  return {
    team, runs, seats, ctx, bridge, panels, strips, handlers, events, signals, brief, briefs, tasks, root, child, run, reset, urgent, releaseCut,
    cold: () => { cold = true }, nextTurn: () => { turn++ }
  }
}

it('keeps native integration dormant on a plain Cordis host and registers on late bridge arrival', async () => {
  const host = new Context(), { team, bridge } = fixture()
  const panel = vi.spyOn(bridge, 'panel')
  try {
    await host.plugin(ctx => { attachDshGo(ctx, team as unknown as TeamRuntime) })
    expect(panel).not.toHaveBeenCalled()
    await host.plugin(ctx => { ctx.provide('dshGo', bridge) })
    await vi.waitFor(() => expect(panel.mock.calls.map(([id]) => id)).toEqual(['workbench', 'overview']))
  } finally { await host.fiber.dispose() }
})

it('declares a single composer action, strip and two panels without a bridge dependency', () => {
  const c = pkg.dshGo.contributes
  expect(pkg.dshGo).toMatchObject({ v: 1, icon: 'team', title: { zh: '角色团队', en: 'Role Team' } })
  expect(c['composer.strip'][0]).toMatchObject({ id: 'pulse', panel: 'workbench' })
  expect(c['composer.actions'].map((a: { effect: unknown }) => a.effect)).toEqual([{ type: 'open', page: 'panel:workbench' }])
  expect(c.panels.map((p: { id: string }) => p.id)).toEqual(['workbench', 'overview'])
  expect({ ...pkg.dependencies, ...pkg.peerDependencies }).not.toHaveProperty('dsh-go-bridge')
})

// Independent upstream implementation, when checked out alongside the plugin or supplied explicitly.
it.skipIf(!process.env.DSH_GO_CHECKOUT && !existsSync(parser))('passes the actual bridge manifest parser and SDK view checker', async () => {
  const { parseManifest } = await import(pathToFileURL(parser).href)
  const parsed = parseManifest(pkg, process.cwd())
  expect(parsed).toMatchObject({ valid: true, issues: [] })
  expect([...parsed.ids.keys()].sort()).toEqual(['open-workbench', 'overview', 'pulse', 'workbench'])
  const { checkView } = await import(pathToFileURL(resolve(checkout, 'sdk/plugin-kit/lib/view-check.js')).href)
  const { SchemaSet } = await import(pathToFileURL(resolve(checkout, 'sdk/plugin-kit/lib/json-schema.js')).href)
  const schemas = new SchemaSet()
  const { panels } = fixture()
  const { viewStats } = await import(pathToFileURL(resolve(checkout, 'runtime/bridge/dsh-go-bridge/lib/native/util.js')).href)
  for (const locale of ['zh-CN', 'en-US']) for (const caps of [{ ...en, locale }, { locale, components: [] }]) for (const [id, panel] of panels) {
    const emit = vi.fn(), stop = panel.data(scope, emit, caps)
    await vi.waitFor(() => expect(emit).toHaveBeenCalled())
    const view = await panel.view(scope, caps)
    expect(schemas.validate(view, 'view.schema.json')).toEqual([])
    const checked = checkView(view, { data: emit.mock.lastCall?.[0] })
    // The SDK reports native dark-mode contrast correction even for its own default accent.
    expect(checked.issues.filter((i: { kind: string; path: string }) => !(i.kind === 'note' && i.path === 'view.accent')), id).toEqual([])
    expect(checked).toMatchObject({ ok: true, placeholders: 0, truncated: 0 })
    const stats = viewStats(view)
    expect(stats.nodes).toBeLessThanOrEqual(120)
    expect(stats.depth).toBeLessThanOrEqual(8)
    expect(checked.bytes).toBeLessThanOrEqual(32768)
    if (process.env.DSH_GO_VIEW_STATS) console.info(id, locale, view.v, stats, checked.bytes)
    stop()
  }
})

it('streams passive seat states, confines member actions to the current team and cleans up on unload', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!, emit = vi.fn(), pulse = vi.fn()
  const stop = panel.data(scope, emit, en)
  f.strips.get('pulse')!(scope, pulse, en)
  await vi.waitFor(() => expect(pulse.mock.lastCall?.[0].text).toBe('2 seats · 1 approval'))
  expect(emit.mock.lastCall?.[0].rows.map((r: { trailing: string }) => r.trailing)).toEqual(['Busy', 'Approval'])
  expect(await panel.actions!.mention(scope, { value: { seatId: 's2', generation: 1 }, locale: 'en' })).toEqual({ insert: '@Writer ' })
  expect(await panel.actions!.mention({ sessionId: 'outside' }, { value: { seatId: 's2', generation: 1 }, locale: 'en' })).not.toHaveProperty('insert')
  expect(await panel.view({ sessionId: 'rt-training-private' }, en)).toMatchObject({ type: 'stack' })
  stop()
  expect(f.signals.filter(s => s.aborted)).toHaveLength(2)
  for (const close of cleanups.splice(0)) close()
  expect(f.signals.every(s => s.aborted)).toBe(true)
  expect(f.ctx.sessionController.resolveAgent).not.toHaveBeenCalled()
})

it('shows seat and live task counts in both locales and scopes ordinary conversations to the public overview', async () => {
  const f = fixture('idle'), subscribe = f.strips.get('pulse')!, zh = { locale: 'zh-CN' }
  const local = vi.fn(), other = vi.fn(), english = vi.fn()
  subscribe(scope, local, zh)
  subscribe(scope, english, en)
  subscribe({ sessionId: 'ordinary' }, other, zh)
  expect(other.mock.lastCall?.[0].text).toBe('角色团队 · 1 活跃团队')
  await vi.waitFor(() => expect(local.mock.lastCall?.[0].text).toBe('2 席位 · 空闲 · 1 任务'))
  expect(english.mock.lastCall?.[0].text).toBe('2 seats · idle · 1 task')
  f.tasks[0].status = 'completed'
  f.events.emit('session/event', { id: scope.sessionId }, { type: 'team/task' })
  await vi.waitFor(() => expect(local.mock.lastCall?.[0].text).toBe('2 席位 · 就绪'))
  const busy = fixture('busy'), busyPulse = vi.fn()
  busy.strips.get('pulse')!(scope, busyPulse, en)
  await vi.waitFor(() => expect(busyPulse.mock.lastCall?.[0].text).toBe('2 seats·1 busy·1 task'))
  for (const feed of [local, other, english, busyPulse]) {
    for (const [message] of feed.mock.calls) expect(Array.from(message.text).length).toBeLessThanOrEqual(24)
  }
  f.run.status = 'archived'
  const archived = vi.fn()
  subscribe(scope, archived, zh)
  await vi.waitFor(() => expect(archived.mock.lastCall?.[0].text).toBe('2 席位 · 已归档'))
})

it('renders four localized tabs with team header and one scoped snapshot, and a read-only v1 brief', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!, emit = vi.fn()
  panel.data(scope, emit, en)
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0]).toMatchObject({
    title: 'Example', status: 'Active', directory: 'project', text: 'Initial brief',
    pending: [{ title: 'Plan' }], roles: [{ title: 'QA' }], teams: [{ title: 'Example' }],
  }))
  for (const [locale, labels] of [['zh-CN', ['席位', '简报', '任务', '总览']], ['en-US', ['Seats', 'Brief', 'Tasks', 'Overview']]] as const) {
    const view = await panel.view(scope, { ...en, locale })
    expect(view).toMatchObject({ v: 2, type: 'tabs', items: labels.map(label => ({ label })) })
  }
  const fallback = await panel.view(scope, { locale: 'zh-CN', components: ['form', 'textField'] })
  expect(fallback).toMatchObject({ v: 1, type: 'stack' })
  const json = JSON.stringify(fallback)
  for (const key of ['data.rows', 'data.text', 'data.taskSummary']) expect(json).toContain(key)
  expect(json).not.toMatch(/textField|"type":"tabs"/)
  const ordinary = vi.fn()
  panel.data({ sessionId: 'other' }, ordinary, en)
  await vi.waitFor(() => expect(ordinary.mock.lastCall?.[0]).toHaveProperty('teams'))
  expect(ordinary.mock.lastCall?.[0]).not.toHaveProperty('form')
})

it('requires a device-local choice, current generation and explicit confirmation for stop/reset', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!, handle = f.handlers.get('workbench')!
  const controls = async () => {
    const view = await panel.view(scope, en) as { items: { children: { type: string; id: string }[] }[] }
    const controls = view.items[0].children
    const pick = controls.find(n => n.type === 'options')!.id, confirm = controls.at(-1)!.id
    return {
      pick: (op: string) => handle(scope, { action: pick, value: { value: op + ':1:s2' }, locale: 'en' }),
      confirm: (confirmed: boolean) => handle(scope, { action: confirm, value: { confirmed }, locale: 'en' }),
    }
  }
  const one = await controls(), two = await controls()
  await one.pick('interrupt'); await two.confirm(true); await one.confirm(false)
  expect(f.urgent).not.toHaveBeenCalled()
  await one.pick('interrupt'); f.nextTurn(); await one.confirm(true)
  expect(f.urgent).not.toHaveBeenCalled()
  await one.pick('interrupt'); await one.confirm(true); await one.confirm(true)
  expect(f.urgent.mock.calls).toEqual([[f.child.currentSessionId]])
  await two.pick('reset'); f.child.currentGeneration++; await two.confirm(true)
  expect(f.reset).not.toHaveBeenCalled()
  f.child.currentGeneration--
  await two.pick('reset')
  const deferred = await two.confirm(true) as { result: (signal: AbortSignal) => Promise<unknown> }
  await deferred.result(new AbortController().signal)
  expect(f.reset.mock.calls).toEqual([[{ seatId: 's2', generation: 1, handoff: '' }]])
  await two.pick('reset'); f.run.status = 'archived'; await two.confirm(true)
  expect(f.reset).toHaveBeenCalledTimes(1)
})

it('pins the editor hash and preserves a conflicting draft by failing the submit without replacing its data', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!, emit = vi.fn()
  const stop = panel.data(scope, emit, en)
  await vi.waitFor(() => expect(emit).toHaveBeenCalled())
  const form = (await panel.view(scope, en) as { items: { children: { type: string; submit: { args: { expectedHash: string } } }[] }[] }).items[1].children.find(n => n.type === 'form')!
  const save = (text: string, expectedHash: string) => panel.actions!.save(scope, { locale: 'en', value: { expectedHash, shownVersion: expectedHash, values: { 'data.form.text': text } } })
  expect(await save('Updated', form.submit.args.expectedHash)).toContainEqual({ refresh: 'workbench' })
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0].form.text).toBe('Updated'))
  await expect(save('My unsaved draft', form.submit.args.expectedHash)).rejects.toThrow(/draft/)
  expect(f.brief.text).toBe('Updated')
  const count = f.briefs.save.mock.calls.length
  await expect(panel.actions!.save(scope, {
    locale: 'en',
    value: {
      expectedHash: f.brief.hash, shownVersion: form.submit.args.expectedHash, values: { 'data.form.text': 'Stale stream' },
    },
  })).rejects.toThrow(/draft/)
  expect(f.briefs.save).toHaveBeenCalledTimes(count)
  await expect(save('汉'.repeat(1001), f.brief.hash)).rejects.toThrow(/limits/)
  await save('', f.brief.hash)
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0].text).toBe(''))
  expect(await panel.view(scope, { locale: 'en' })).toMatchObject({ v: 1 })
  f.brief.text = '😀'.repeat(2001)
  expect(JSON.stringify(await panel.view(scope, en))).not.toContain('textField')
  stop()
})

it('reads live and cold task boards, pushes task events, and exposes only team and role summaries', async () => {
  const f = fixture(), p = f.panels.get('workbench')!, emit = vi.fn()
  const stop = p.data(scope, emit, en)
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0].pending).toHaveLength(1))
  f.tasks[0].status = 'completed'; f.events.emit('session/event', { id: scope.sessionId }, { type: 'team/task' })
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0].completed).toHaveLength(1))
  stop()
  f.cold(); p.data(scope, emit, en)
  await vi.waitFor(() => expect(emit.mock.lastCall?.[0]).toMatchObject({ pending: [], completed: [] }))
  expect(f.releaseCut).toHaveBeenCalled()
  const summary = vi.fn()
  f.panels.get('overview')!.data({}, summary, en)
  await vi.waitFor(() => expect(summary).toHaveBeenCalled())
  expect(summary.mock.lastCall?.[0].roles).toEqual([{ title: 'QA', subtitle: 'Verify delivery' }])
  expect(summary.mock.lastCall?.[0].teams[0]).toMatchObject({ title: 'Example', subtitle: 'project' })
  expect(JSON.stringify(summary.mock.lastCall)).not.toContain('/private/')
})

it('shows a second roster page and keeps large views and feed snapshots inside the bridge budget', async () => {
  const f = fixture()
  const rows = f.team.index.seats.list()
  for (let i = 0; i < 90; i++) rows.push({
    ...f.child, seatId: crypto.randomUUID(), displayName: '成员' + i,
    currentSessionId: 'rt-child-' + crypto.randomUUID()
  })
  const panel = f.panels.get('workbench')!, emit = vi.fn()
  const view = await panel.view(scope, en)
  panel.data(scope, emit, en)
  await vi.waitFor(() => expect(emit).toHaveBeenCalled())
  const data = emit.mock.lastCall?.[0]
  expect(data.rows.length + data.rows1.length).toBe(rows.length)
  expect(JSON.stringify(view)).toContain('data.rows1')
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(32768)
  expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(32768)
})

it('retains the editor and rows from every group when their combined snapshot exceeds 32 KiB', async () => {
  const f = fixture(), panel = f.panels.get('workbench')!, emit = vi.fn()
  f.brief.text = '😀'.repeat(900)
  for (let i = 0; i < 100; i++) {
    f.team.index.seats.list().push({ ...f.child, seatId: crypto.randomUUID(), currentSessionId: crypto.randomUUID(), displayName: '专'.repeat(80) })
    f.tasks.push({ id: 't' + i, subject: '任'.repeat(60), ownerName: '员'.repeat(24), status: ['pending', 'in_progress', 'completed'][i % 3] })
  }
  panel.data(scope, emit, en)
  await vi.waitFor(() => expect(emit).toHaveBeenCalled())
  const model = emit.mock.lastCall?.[0]
  expect(model.form.text).toBe(f.brief.text)
  for (const key of ['rows', 'pending', 'in_progress', 'completed', 'teams', 'roles']) expect(model[key].length).toBeGreaterThan(0)
  expect(model.memberNote).toContain('web')
  expect(Buffer.byteLength(JSON.stringify(model))).toBeLessThanOrEqual(32768)
})

function directoryFixture(count: number, seatsPerTeam: number) {
  const f = fixture()
  f.runs.length = 0
  f.seats.length = 0
  for (let i = 0; i < count; i++) {
    const runId = crypto.randomUUID(), rootSessionId = 'rt-root-' + runId
    f.runs.push({ ...f.run, runId, rootSessionId, title: 'Team ' + i })
    for (let j = 0; j < seatsPerTeam; j++) {
      f.seats.push({ ...f.child, runId, currentSessionId: j ? 'rt-child-' + crypto.randomUUID() : rootSessionId,
        seatId: crypto.randomUUID(), parentSeatId: j ? f.seats[i * seatsPerTeam].seatId : null, displayName: '成员' + j })
    }
  }
  const revisions = new Map<string, typeof f.brief>()
  f.briefs.read.mockImplementation(async runId => ({ ...(revisions.get(runId) ?? f.brief) }))
  f.briefs.save.mockImplementation(async (runId, text, expectedHash) => {
    if (expectedHash !== (revisions.get(runId) ?? f.brief).hash) return { ok: false, code: 'conflict' }
    revisions.set(runId, { text, hash: 'b'.repeat(64) })
    f.briefs.changes.emit('changed', runId)
    return { ok: true }
  })
  return f
}

type Entry = { label: string; children: {
  type: string; id: string; items: { action: { id: string; args: Record<string, unknown> } }[];
  submit: { args: { runId: string; expectedHash: string } }; children: { bind: string }[];
}[] }
function entries(view: Record<string, unknown>) {
  return (view.children as { type: string; items: Entry[] }[]).find(c => c.type === 'accordion')!.items
}

it.each(['workbench', 'overview'])('targets a named team from %s and keeps picks and draft fields local to their view', async panelId => {
  const f = directoryFixture(2, 2), panel = f.panels.get(panelId)!, handler = f.handlers.get(panelId)!
  const origin = panelId === 'overview' ? {} : { sessionId: 'ordinary' }, model = vi.fn()
  panel.data(origin, model, en)
  await vi.waitFor(() => expect(model).toHaveBeenCalled())
  const deviceOne = entries(await panel.view(origin, en)), deviceTwo = entries(await panel.view(origin, en))
  const a = deviceOne[0], b = deviceOne[1]
  expect([a.label, b.label]).toEqual(['Team 0', 'Team 1'])
  const actions = b.children.find(c => c.type === 'list')!.items.map(i => i.action)
  const pick = actions.find(a => a.args.op === 'interrupt' && a.args.sessionId === f.seats[3].currentSessionId)!
  const reset = actions.find(a => a.args.op === 'reset')!
  const confirm = (entry: Entry) => handler(origin, { action: entry.children.find(c => c.type === 'confirm')!.id, value: { confirmed: true }, locale: 'en' })
  const choose = (action: typeof pick, args = action.args) => handler(origin, { action: action.id, value: args, locale: 'en' })
  await choose(pick, { ...pick.args, runId: f.runs[0].runId })
  await confirm(b)
  expect(f.urgent).not.toHaveBeenCalled()
  await choose(pick)
  await confirm(deviceTwo[1])
  await confirm(a)
  expect(f.urgent).not.toHaveBeenCalled()
  await confirm(b)
  expect(f.urgent.mock.calls).toEqual([[f.seats[3].currentSessionId]])
  await choose(reset)
  const deferred = await confirm(b) as { result: (signal: AbortSignal) => Promise<unknown> }
  await deferred.result(new AbortController().signal)
  expect(f.reset).toHaveBeenCalledWith({ seatId: f.seats[3].seatId, generation: 1, handoff: '' })

  const form = b.children.find(c => c.type === 'form')!, field = form.children[0].bind
  expect(field).not.toBe(a.children.find(c => c.type === 'form')!.children[0].bind)
  expect(model.mock.lastCall?.[0][field.split('.')[1]]).toMatchObject({ text: 'Initial brief', tasks: 'Active tasks: 1 · Plan' })
  const args = { ...form.submit.args, shownVersion: form.submit.args.expectedHash, values: { [field]: 'Changed in B' } }
  const submit = (value: unknown) => panel.actions!.save(origin, { value, locale: 'en' })
  await expect(submit({ ...args, runId: f.runs[0].runId })).rejects.toThrow(/field/)
  expect(await submit(args)).toContainEqual({ refresh: panelId })
  expect(f.briefs.save).toHaveBeenCalledWith(f.runs[1].runId, 'Changed in B', form.submit.args.expectedHash, 'user')
  await expect(submit(args)).rejects.toThrow(/draft/)
  await vi.waitFor(() => expect(model.mock.lastCall?.[0][field.split('.')[1]].text).toBe('Changed in B'))
  const otherField = a.children.find(c => c.type === 'form')!.children[0].bind
  expect(model.mock.lastCall?.[0][otherField.split('.')[1]].text).toBe('Initial brief')
  await choose(reset); f.runs[1].status = 'archived'; await confirm(b)
  expect(f.reset).toHaveBeenCalledTimes(1)
})

it('opens the built-in web workbench from every surface, including an empty directory and older clients', async () => {
  const f = fixture()
  for (const count of [1, 0]) {
    f.runs.length = count
    for (const [panelId, panel] of f.panels) for (const origin of [scope, {}]) for (const caps of [en, { locale: 'zh-CN' }]) {
      const view = await panel.view(origin, caps)
      expect(JSON.stringify(view)).toContain('open-web')
      expect(await panel.actions!['open-web'](origin, { locale: caps.locale })).toEqual({ type: 'open', page: 'web' })
      if (!count) expect(JSON.stringify(view)).toMatch(/创建团队|create one/)
      if (panelId === 'overview' && !('components' in caps)) expect(view).toMatchObject({ v: 1, type: 'stack' })
    }
  }
})

it.skipIf(!process.env.DSH_GO_CHECKOUT && !existsSync(parser))('validates both directory entry points with eight crowded groups, overflow teams and briefs', async () => {
  const f = directoryFixture(10, 18)
  f.team.roles.publishedSummaries = () => Array.from({ length: 40 }, () => ({ name: '角'.repeat(40), summary: '摘'.repeat(88), body: 'private' }))
  for (const run of f.runs) run.title = '项'.repeat(75)
  for (const seat of f.seats) seat.displayName = '员'.repeat(32)
  f.brief.text = '😀'.repeat(490)
  for (let i = 0; i < 90; i++) f.tasks.push({ id: 'task' + i, subject: '任'.repeat(65), ownerName: '负责人', status: 'in_progress' })
  const { checkView } = await import(pathToFileURL(resolve(checkout, 'sdk/plugin-kit/lib/view-check.js')).href)
  const { SchemaSet } = await import(pathToFileURL(resolve(checkout, 'sdk/plugin-kit/lib/json-schema.js')).href)
  const { viewStats } = await import(pathToFileURL(resolve(checkout, 'runtime/bridge/dsh-go-bridge/lib/native/util.js')).href)
  const { validate } = await import(pathToFileURL(resolve(checkout, 'runtime/bridge/dsh-go-bridge/lib/native/effects.js')).href)
  const schemas = new SchemaSet()
  for (const [id, panel] of f.panels) for (const locale of ['en-US', 'zh-CN']) {
    const origin = id === 'workbench' ? { sessionId: 'ordinary' } : {}
    const emit = vi.fn(), stop = panel.data(origin, emit, { locale })
    await vi.waitFor(() => expect(emit).toHaveBeenCalled())
    const model = emit.mock.lastCall?.[0], dataBytes = Buffer.byteLength(JSON.stringify(model))
    expect(model.remainingTeams).toHaveLength(2)
    expect(dataBytes).toBeLessThanOrEqual(32768)
    for (const caps of [{ ...en, locale }, { locale }]) {
      const view = await panel.view(origin, caps)
      const stats = viewStats(view), checked = checkView(view, { data: model })
      expect(schemas.validate(view, 'view.schema.json')).toEqual([])
      expect(checked.issues.filter((i: { path: string }) => i.path !== 'view.accent')).toEqual([])
      expect(checked).toMatchObject({ ok: true, truncated: 0, placeholders: 0 })
      expect(stats.nodes).toBeLessThanOrEqual(120)
      expect(stats.depth).toBeLessThanOrEqual(8)
      expect(checked.bytes).toBeLessThanOrEqual(32768)
      if ('components' in caps) expect(entries(view)).toHaveLength(8)
      else expect(view.v).toBe(1)
      const effect = await panel.actions!['open-web'](origin, { locale })
      expect(validate(effect, { panels: new Set(f.panels.keys()) })).toEqual({ effect })
      if (process.env.DSH_GO_VIEW_STATS) console.info(id, locale, view.v, stats, checked.bytes, dataBytes)
    }
    stop()
  }
})
