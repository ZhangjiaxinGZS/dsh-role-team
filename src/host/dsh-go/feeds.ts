import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { } from '@deepseek-ai/dsh-api-gateway'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { TeamRuntime } from '../team-runtime/index.js'
import { activeRuns, available, board, members, mobileBrief, overview, pulse, scopedTeam, webBriefNote, type Activity } from './state.js'
import { directoryFeed, directoryTeams } from './directory.js'
import { clip, words, type Data, type Model } from './protocol.js'

type Surface = 'pulse' | 'workbench' | 'overview'

// One snapshot backs every tab. On overflow keep the brief intact and share the
// remaining space among list groups, preserving their order and action arguments.
function fitWorkbench(model: Model, locale: string): Model {
  if (Buffer.byteLength(JSON.stringify(model)) <= 32768) return model
  const bounded = { ...model }
  const groups = Object.entries(model).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
  const note = words(locale)('部分条目请在网页版查看。', 'See remaining entries on the web.')
  for (const [key] of groups) bounded[key] = []
  for (const key of ['memberNote', 'taskNote', 'overviewNote']) bounded[key] = note
  let bytes = Buffer.byteLength(JSON.stringify(bounded))
  for (let row = 0; groups.some(([, rows]) => row < rows.length); row++) {
    for (const [key, rows] of groups) {
      if (row >= rows.length) continue
      bytes += Buffer.byteLength(JSON.stringify(rows[row])) + 1
      if (bytes > 32768) return bounded
      const target = bounded[key] as unknown[]
      target.push(rows[row])
    }
  }
  return bounded
}

export function feeds(ctx: Context, runtime: TeamRuntime) {
  const updates = new Set<(kind: string, id: string) => void>()
  const stops = new Set<() => void>()
  ctx.on('session/event', (session, e) => {
    if (e.type === 'team/task') for (const update of updates) update('tasks', session.id)
  }, { global: true })
  const changed = (runId: string) => { for (const update of updates) update('brief', runId) }
  const federatedChange = (kind: string, runId: string) => {
    for (const update of updates) update(kind, runId)
  }
  let federation = runtime.federation
  federation?.changes.on('changed', federatedChange)
  function observeFederation() {
    if (runtime.federation === federation) return
    federation?.changes.off('changed', federatedChange)
    federation = runtime.federation
    federation?.changes.on('changed', federatedChange)
  }
  runtime.briefs.changes.on('changed', changed)
  ctx.effect(() => () => {
    federation?.changes.off('changed', federatedChange)
    runtime.briefs.changes.off('changed', changed)
    for (const stop of stops) stop()
  })

  return (id: Surface): Data => (scope, emit, { locale }) => {
    const lifetime = new AbortController()
    const directory = directoryFeed(runtime, locale, lifetime.signal)
    const observations = new Map<string, AbortController>()
    const states = new Map<string, Activity>()
    let reading = false
    let dirty = false
    let shape: string | undefined
    let last: string | undefined
    const publish = (value: Model | null) => {
      const json = JSON.stringify(value)
      if (lifetime.signal.aborted || dirty || json === last) return
      last = json
      emit(Buffer.byteLength(json) <= 32768 ? value : { note: words(locale)('内容过长，请在网页版查看。', 'Open the web workbench for the full record.') })
    }
    function observe(ids: string[]) {
      const wanted = new Set(ids)
      for (const [id, controller] of observations) if (!wanted.has(id)) {
        controller.abort()
        observations.delete(id)
        states.delete(id)
      }
      for (const id of wanted) {
        if (observations.has(id)) continue
        const controller = new AbortController()
        observations.set(id, controller)
        void (async () => {
          try {
            for await (const state of ctx.sessionController.observeState({ sessionId: id as SessionId }, controller.signal)) {
              if (controller.signal.aborted) break
              states.set(id, state.pendingInput.includes('approval') ? 'approval' : state.running ? 'busy' : 'idle')
              void read()
            }
          } catch {
            if (!controller.signal.aborted) states.set(id, 'unknown')
          } finally {
            if (!controller.signal.aborted) observations.delete(id)
          }
        })()
      }
    }
    let taskRead: ReturnType<typeof board> | undefined
    let briefRead: ReturnType<typeof mobileBrief> | undefined
    const t = words(locale)
    const unavailable = t('暂时无法读取，请稍后再试。', 'Temporarily unavailable. Try again shortly.')
    async function read() {
      if (reading) { dirty = true; return }
      reading = true
      try {
        do {
          dirty = false
          if (lifetime.signal.aborted) break
          if (id === 'overview') { publish(fitWorkbench(await directory.read(), locale)); continue }
          const team = scopedTeam(runtime, scope)
          const ids = team?.run.status === 'active' ? team.seats.filter(available).map(s => s.currentSessionId) : []
          observe(ids)
          if (!team) {
            const count = activeRuns(runtime).length
            publish(id === 'pulse' ? { text: clip(t(`角色团队 · ${count} 活跃团队`, `${count} active team${count === 1 ? '' : 's'}`), 24), tone: 'muted' }
              : fitWorkbench(await directory.read(), locale))
            continue
          }
          taskRead ??= board(runtime, team, locale, lifetime.signal)
          const tasks = await taskRead.catch(() => { taskRead = undefined; return undefined })
          if (dirty || lifetime.signal.aborted) continue
          const activity = new Map(states)
          // Pending-input changes alone do not advance observeState's cursor in rc.5.
          const gateway = ctx.get('typertGateway')
          if (gateway) {
            const pending = new Set(gateway.getPendingRemoteEvents().filter(e => e.event === 'approval/request').map(e => String(e.agentId)))
            for (const sid of observations.keys()) {
              if (pending.has(sid)) activity.set(sid, 'approval')
              else if (activity.get(sid) === 'approval') activity.set(sid, runtime.native.isSeatRunning(sid) ? 'busy' : 'idle')
            }
          }
          if (id === 'pulse') { publish(pulse(team, activity, tasks?.activeCount, locale)); continue }
          briefRead ??= mobileBrief(runtime, team)
          const brief = await briefRead.catch(() => { briefRead = undefined; return undefined })
          const text = brief?.text ?? '', long = Array.from(text).length > 2000
          publish(fitWorkbench({
            title: clip(team.run.title, 80), directory: clip(basename(team.run.workspaceCwd), 60),
            status: team.run.status === 'active' ? t('活跃', 'Active') : t('已归档', 'Archived'),
            ...members(runtime, team, activity, locale, scope.sessionId), ...overview(runtime, locale),
            ...(tasks?.rows ?? { taskNote: unavailable, pending: [], in_progress: [], completed: [] }),
            taskSummary: tasks ? t(`${tasks.activeCount} 项活跃任务`, `${tasks.activeCount} active tasks`) : unavailable,
            text: clip(text, 2000), version: brief === undefined ? 'unavailable' : brief.version, form: { text: long ? '' : text },
            briefNote: brief === undefined ? unavailable : brief.webOnly ? webBriefNote(locale) : long ? t('长简报请在网页版查看。', 'Read the full brief on the web.') : '',
          }, locale))
        } while (dirty)
      } catch {
        publish(id === 'pulse' ? { text: clip(unavailable, 24) } : { note: unavailable })
      } finally { reading = false }
    }
    function tick() {
      observeFederation()
      const team = id === 'overview' ? undefined : scopedTeam(runtime, scope)
      const roster = id === 'workbench' ? team?.seats.map(s =>
        [s.currentSessionId, s.currentGeneration, s.parentSeatId, s.status, s.displayName, !!s.joining, !!s.removing]) : undefined
      const directoryShape = !team && id !== 'pulse' ? directoryTeams(runtime).map(({ run, seats, topologyRevision }) =>
        [run.runId, run.title, topologyRevision, seats.filter(available).map(s => [s.seatId, s.parentSeatId, s.displayName, s.currentSessionId, s.currentGeneration])]) : undefined
      const next = JSON.stringify([team?.run.runId, team?.topologyRevision, team?.run.status, roster, directoryShape])
      if (shape !== next) {
        taskRead = undefined
        briefRead = undefined
        if (shape !== undefined && id !== 'pulse') ctx.dshGo.refresh(id, scope)
        shape = next
      }
      void read()
    }
    const update = (kind: string, key: string) => {
      const team = id === 'overview' ? undefined : scopedTeam(runtime, scope)
      if (!team) {
        directory.invalidate(kind, key)
        if (kind === 'topology') { tick(); return }
        if ((kind === 'brief' || kind === 'schedules') && id !== 'pulse' && runtime.federation?.hasRun(key)) ctx.dshGo.refresh(id, scope)
        void read()
        return
      }
      const taskKey = team.engine === 'native-tree-v1' ? team.run.rootSessionId : team.run.runId
      if ((kind === 'tasks' ? taskKey : team.run.runId) !== key) return
      if (kind === 'topology' || kind === 'schedules') {
        taskRead = undefined
        briefRead = undefined
        if (kind === 'schedules' && id !== 'pulse') ctx.dshGo.refresh(id, scope)
        tick()
        return
      }
      if (kind === 'tasks') taskRead = undefined
      if (kind === 'brief') {
        if (id === 'pulse') return
        briefRead = undefined
        if (team.engine === 'federated-roots-v1') ctx.dshGo.refresh(id, scope)
      }
      void read()
    }
    const stop = () => {
      lifetime.abort()
      clearInterval(timer)
      for (const controller of observations.values()) controller.abort()
      updates.delete(update)
      stops.delete(stop)
    }
    const timer = setInterval(tick, 2000).unref()
    updates.add(update)
    stops.add(stop)
    tick()
    return stop
  }
}
