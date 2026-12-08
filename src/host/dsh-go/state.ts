import { basename } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { TeamRuntime, Seat } from '../team-runtime/index.js'
import { bind, clip, words, type Scope, type Model } from './protocol.js'

export function scopedTeam(team: TeamRuntime, scope: Scope) {
  if (!scope.sessionId) return
  const seat = team.index.seats.list().find(s => s.currentSessionId === scope.sessionId)
  if (!seat) return
  const run = team.index.runs.get(seat.runId)
  if (!run || !(run.status === 'active' || run.status === 'archived')) return
  if (run.status === 'active' && !available(seat)) return
  return team.getTeam(run.runId)
}
export const available = (s: Seat) => s.status === 'active' && !s.joining && !s.removing
export type Team = NonNullable<ReturnType<typeof scopedTeam>>
export type Activity = 'busy' | 'approval' | 'idle' | 'unknown'
export const empty = (locale: string) => words(locale)('请在团队会话中打开。', 'Open this in a team conversation.')
const more = (locale: string, n: number, shown: number) => n > shown
  ? words(locale)(`显示前 ${shown} 项，共 ${n} 项。请在网页版查看全部。`, `Showing ${shown} of ${n}. See all in the web workbench.`) : ''

export function members(runtime: TeamRuntime, team: Team, states: Map<string, Activity>, locale: string) {
  const t = words(locale)
  const labels = { busy: t('忙碌', 'Busy'), approval: t('待批', 'Approval'), idle: t('空闲', 'Idle'), unknown: t('未知', 'Unknown') }
  const visible = team.seats.filter(s => !s.removedAt)
  const rows = visible.map(s => {
    const active = team.run.status === 'active' && available(s)
    const state = states.get(s.currentSessionId) ?? 'unknown'
    const trailing = active ? labels[state] : s.status === 'archived' ? t('已归档', 'Archived') : t('变更中', 'Updating')
    const role = s.roleId && runtime.roles.published(s.roleId)?.role.meta.name
    const subtitle = s.parentSeatId ? role || t('临时成员', 'Temporary member') : [t('队长', 'Leader'), role].filter(Boolean).join(' · ')
    return {
      title: clip(s.displayName, 80), subtitle: clip(subtitle, 48),
      trailing, tone: active && state === 'approval' ? 'warn' : active && state === 'busy' ? 'info' : 'muted',
      ...(active && { action: { id: 'mention', args: { seatId: s.seatId, generation: s.currentGeneration } } })
    }
  })
  const pages: Model = { rows: [] }
  let shown = 0, bytes = 0
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > 31 * 1024) break
    const page = memberPage(Math.floor(shown / 50))
    const items = (pages[page] ??= []) as typeof rows
    items.push(row)
    shown++
  }
  return { ...pages, memberNote: more(locale, visible.length, shown) }
}

export const memberPage = (page: number) => page === 0 ? 'rows' : 'rows' + page

export function pulse(team: Team, states: Map<string, Activity>, activeTasks: number | undefined, locale: string) {
  const t = words(locale)
  const visible = team.seats.filter(s => !s.removedAt)
  const n = visible.length
  const values = visible.filter(available).map(s => states.get(s.currentSessionId) ?? 'unknown')
  const busy = values.filter(s => s === 'busy').length, approvals = values.filter(s => s === 'approval').length
  const parts = [t(`${n} 席位`, `${n} ${n === 1 ? 'seat' : 'seats'}`)]
  const archived = team.run.status === 'archived'
  if (archived) parts.push(t('已归档', 'archived'))
  else {
    if (approvals) parts.push(t(`${approvals} 待批`, `${approvals} approval${approvals === 1 ? '' : 's'}`))
    if (busy) parts.push(t(`${busy} 忙`, `${busy} busy`))
    if (!approvals && !busy) parts.push(values.includes('unknown') ? t('读取中', 'checking')
      : activeTasks === 0 ? t('就绪', 'ready') : t('空闲', 'idle'))
    if (activeTasks) parts.push(t(`${activeTasks} 任务`, `${activeTasks} task${activeTasks === 1 ? '' : 's'}`))
  }
  // Drop lower-priority fields as whole phrases when the strip is narrow.
  let text = parts.join(' · ')
  while (Array.from(text).length > 24 && parts.length > 1) {
    text = parts.join('·')
    if (Array.from(text).length <= 24) break
    parts.pop()
    text = parts.join(' · ')
  }
  return { text, tone: !archived && approvals ? 'warn' : !archived && busy ? 'info' : 'muted' }
}

export async function board(runtime: TeamRuntime, team: Team, locale: string, signal: AbortSignal) {
  const ctx = runtime.native.ctx, id = team.run.rootSessionId as SessionId
  const root = ctx.agents.get(id), service = ctx.get('agentTeams')
  type Task = { id: string; subject: string; status: string; ownerName?: string }
  let tasks: readonly Task[]
  if (root && service) tasks = service.listTasks(root)
  else {
    using cut = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal })
    const records = new Map<string, Task>()
    for (let i = cut.inheritedEventCount; i < cut.events.length; i++) {
      const event = cut.events[i]
      if (event.type !== 'team/task' || event.data.teamId !== team.run.rootSessionId) continue
      const task = event.data.task
      if (task.status === 'deleted') records.delete(task.id)
      else records.set(task.id, task)
    }
    tasks = [...records.values()]
  }
  const result: Model = {}
  let shown = 0
  for (const status of ['in_progress', 'pending', 'completed']) {
    const rows = tasks.filter(task => task.status === status).slice(0, 25).map(task =>
      ({ title: clip(task.subject, 60), ...(task.ownerName && { subtitle: clip(task.ownerName, 24) }) }))
    result[status] = rows
    shown += rows.length
  }
  result.taskNote = tasks.length ? more(locale, tasks.length, shown) : words(locale)('暂无任务。', 'No tasks yet.')
  return { rows: result, activeCount: tasks.filter(t => t.status === 'pending' || t.status === 'in_progress').length }
}

export function overview(runtime: TeamRuntime, locale: string) {
  const t = words(locale)
  const runs = runtime.index.runs.list().filter(r => r.status === 'active')
  const seats = runtime.index.seats.list().filter(available)
  const teams = runs.slice(0, 25).map(run => {
    const roster = seats.filter(s => s.runId === run.runId)
    const busy = roster.some(s => runtime.native.isSeatRunning(s.currentSessionId))
    return {
      title: clip(run.title, 60), subtitle: clip(basename(run.workspaceCwd), 32),
      trailing: t(`${roster.length} 席 · ${busy ? '忙碌' : '空闲'}`, `${roster.length} seats · ${busy ? 'busy' : 'idle'}`)
    }
  })
  const published = runtime.roles.publishedSummaries()
  const roles = published.slice(0, 25).map(role => ({ title: clip(role.name, 40), subtitle: clip(role.summary ?? '', 88) }))
  return { teams, roles, overviewNote: [more(locale, runs.length, teams.length), more(locale, published.length, roles.length)].filter(Boolean).join('\n') }
}

export const list = (key: string) => ({ type: 'list', items: bind(key) })
