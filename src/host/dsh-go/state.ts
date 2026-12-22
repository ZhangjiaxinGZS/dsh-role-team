import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { BRIEF_UNIT_LIMIT, CHARTER_UNIT_LIMIT } from '../../shared/brief-length.js'
import type { FederatedTeamSnapshot } from '../federation/types.js'
import type { TeamRuntime, Seat } from '../team-runtime/index.js'
import { bind, clip, words, type Scope, type Model } from './protocol.js'

type MobileSeat = Pick<Seat, 'seatId' | 'parentSeatId' | 'roleId' | 'displayName' | 'status' | 'currentGeneration' |
  'currentSessionId' | 'removedAt' | 'joining' | 'removing'> & { depth?: number; childCount?: number }
type NativeTeam = ReturnType<TeamRuntime['getTeam']>
type Run = Pick<NativeTeam['run'], 'runId' | 'title' | 'workspaceCwd' | 'leaderSeatId' | 'rootSessionId' | 'status'>
export type Team = { run: Run; seats: MobileSeat[] } & (
  { engine: 'native-tree-v1'; topologyRevision?: undefined } | { engine: 'federated-roots-v1'; topologyRevision: number }
)
export const available = (s: MobileSeat) => s.status === 'active' && !s.joining && !s.removing

export function nativeTeam(runtime: TeamRuntime, runId: string): Team {
  return { engine: 'native-tree-v1', ...runtime.getTeam(runId) }
}

export function federatedTeam({ run, meta, seats }: FederatedTeamSnapshot): Team {
  const children = new Map<string, MobileSeat[]>()
  for (const seat of seats) {
    if (!seat.parentSeatId || seat.status !== 'active') continue
    const siblings = children.get(seat.parentSeatId) ?? []
    siblings.push(seat)
    children.set(seat.parentSeatId, siblings)
  }
  const leader = seats.find(s => s.seatId === run.leaderSeatId)
  if (!leader) throw new Error('Federated team has no leader')
  const ordered: MobileSeat[] = []
  const pending: { seat: MobileSeat; depth: number }[] = [{ seat: leader, depth: 0 }]
  while (pending.length) {
    const { seat, depth } = pending.pop()!
    const reports = children.get(seat.seatId) ?? []
    ordered.push({ ...seat, depth, childCount: reports.length })
    for (let i = reports.length - 1; i >= 0; i--) pending.push({ seat: reports[i], depth: depth + 1 })
  }
  return { engine: run.engine, topologyRevision: run.topologyRevision,
    run: { ...meta, leaderSeatId: leader.seatId, rootSessionId: leader.currentSessionId }, seats: ordered }
}

export function activeRuns(runtime: TeamRuntime) {
  const native = runtime.index.runs.list().filter(r => r.status === 'active').map(run => ({ run, snapshot: undefined }))
  const federated = (runtime.federation?.listTeams() ?? []).filter(s => s.meta.status === 'active')
    .map(snapshot => ({ run: snapshot.meta, snapshot }))
  if (!federated.length) return native
  return [...native, ...federated].sort((a, b) =>
    (b.run.updatedAt ?? b.run.createdAt ?? '').localeCompare(a.run.updatedAt ?? a.run.createdAt ?? ''))
}

export function scopedTeam(runtime: TeamRuntime, scope: Scope): Team | undefined {
  if (!scope.sessionId) return
  const match = runtime.federation?.findTeamBySession(scope.sessionId)
  if (match) {
    if (match.seat.currentSessionId === scope.sessionId && available(match.seat))
      return federatedTeam(match.team)
    return
  }
  const seat = runtime.index.seats.list().find(s => s.currentSessionId === scope.sessionId)
  if (!seat) return
  const run = runtime.index.runs.get(seat.runId)
  if (!run || !(run.status === 'active' || run.status === 'archived')) return
  if (run.status === 'active' && !available(seat)) return
  return nativeTeam(runtime, run.runId)
}

export function isTwoLevelFederated(team: Team) {
  if (team.engine !== 'federated-roots-v1') return false
  const { leaderSeatId } = team.run
  let hasDirectReports = false
  for (const seat of team.seats) {
    if (!available(seat) || seat.seatId === leaderSeatId) continue
    if (seat.parentSeatId === leaderSeatId) hasDirectReports = true
    else return false
  }
  return hasDirectReports
}

export async function mobileBrief(runtime: TeamRuntime, team: Team) {
  const { runId, leaderSeatId } = team.run
  if (team.engine === 'native-tree-v1') {
    const brief = await runtime.briefs.read(runId)
    const expectedHash = brief?.hash ?? null
    return {
      kind: 'native' as const,
      text: brief?.text ?? '',
      args: { expectedHash },
      version: expectedHash ?? 'empty',
      webOnly: false,
      unitLimit: BRIEF_UNIT_LIMIT,
    }
  }
  const charter = await runtime.federation!.readCharter(runId)
  const hasDirectReports = team.seats.some(s => available(s) && s.seatId !== leaderSeatId && s.parentSeatId === leaderSeatId)
  if (hasDirectReports) {
    const args = {
      target: 'charter' as const,
      topologyRevision: team.topologyRevision,
      expectedHash: charter?.hash ?? null,
      expectedRevision: charter?.revision ?? null,
    }
    const version = createHash('sha256').update(JSON.stringify([runId, args])).digest('hex')
    return {
      kind: 'charter' as const,
      text: charter?.text ?? '',
      args,
      version,
      webOnly: false,
      unitLimit: CHARTER_UNIT_LIMIT,
    }
  }
  const briefs = (await runtime.federation!.listBriefs(runId)).filter(b => !b.archived)
  const leaderBrief = briefs.find(b => b.ownerSeatId === leaderSeatId)
  const args = {
    target: 'charter' as const,
    topologyRevision: team.topologyRevision,
    expectedHash: charter?.hash ?? null,
    expectedRevision: charter?.revision ?? null,
  }
  const version = createHash('sha256').update(JSON.stringify([runId, 'webOnly', args, leaderBrief?.hash ?? null])).digest('hex')
  return {
    kind: 'charter' as const,
    text: charter?.text || leaderBrief?.text || '',
    args,
    version,
    webOnly: true,
    unitLimit: CHARTER_UNIT_LIMIT,
  }
}
export const webBriefNote = (locale: string) => words(locale)(
  '请打开网页工作台管理主管简报与组织树。', 'Open the web workbench to manage supervisor briefs and the team tree.')

export function mentionableSeats(team: Team, sessionId?: string): MobileSeat[] {
  if (team.run.status !== 'active') return []
  const active = team.seats.filter(available)
  if (team.engine !== 'federated-roots-v1') return active
  const viewer = sessionId ? active.find(s => s.currentSessionId === sessionId) : undefined
  if (!viewer) return []
  return active.filter(s => s.seatId !== viewer.seatId && (
    s.seatId === viewer.parentSeatId ||
    s.parentSeatId === viewer.seatId ||
    (viewer.parentSeatId !== null && s.parentSeatId === viewer.parentSeatId)
  ))
}

function normalizeDisplayName(name: string) {
  return name.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim()
}

export function mentionInsert(team: Team, seat: MobileSeat, candidates: readonly MobileSeat[], sessionId?: string) {
  const name = normalizeDisplayName(seat.displayName)
  const active = team.seats.filter(available)
  const viewer = sessionId ? active.find(s => s.currentSessionId === sessionId) : undefined
  const visible = new Map<string, string>()
  if (viewer && team.engine === 'federated-roots-v1') visible.set(viewer.seatId, normalizeDisplayName(viewer.displayName))
  for (const candidate of candidates) visible.set(candidate.seatId, normalizeDisplayName(candidate.displayName))
  let matches = 0
  for (const label of visible.values()) if (label === name) matches++
  return matches > 1 ? `@${name} · ${seat.seatId} ` : `@${name} `
}

export type Activity = 'busy' | 'approval' | 'idle' | 'unknown'
export const empty = (locale: string) => words(locale)('请在团队会话中打开。', 'Open this in a team conversation.')
const more = (locale: string, n: number, shown: number) => n > shown
  ? words(locale)(`显示前 ${shown} 项，共 ${n} 项。请在网页版查看全部。`, `Showing ${shown} of ${n}. See all in the web workbench.`) : ''

export function members(runtime: TeamRuntime, team: Team, states: Map<string, Activity>, locale: string, viewerSessionId?: string) {
  const t = words(locale)
  const labels = { busy: t('忙碌', 'Busy'), approval: t('待批', 'Approval'), idle: t('空闲', 'Idle'), unknown: t('未知', 'Unknown') }
  const visible = team.seats.filter(s => !s.removedAt)
  const mentionable = new Set(mentionableSeats(team, viewerSessionId).map(s => s.seatId))
  const rows = visible.map(s => {
    const active = team.run.status === 'active' && available(s)
    const state = states.get(s.currentSessionId) ?? 'unknown'
    const archived = s.status === 'archived' || (team.engine === 'federated-roots-v1' && team.run.status === 'archived')
    const trailing = active ? labels[state] : archived ? t('已归档', 'Archived') : t('变更中', 'Updating')
    const role = s.roleId && runtime.roles.published(s.roleId)?.role.meta.name
    const badge = !s.parentSeatId ? t('队长', 'Leader') : s.childCount ? t('主管', 'Supervisor') : undefined
    const subtitle = [badge, role || (s.parentSeatId && !badge ? t('临时成员', 'Temporary member') : undefined)].filter(Boolean).join(' · ')
    // DSH Go trims leading whitespace from native list titles. Keep a visible tree rail.
    const indent = !s.depth ? '' : s.depth > 10 ? `↳[${s.depth}] ` : '│　'.repeat(s.depth - 1) + '↳ '
    return {
      title: clip(indent + s.displayName, 80), subtitle: clip(subtitle, 48),
      trailing, tone: active && state === 'approval' ? 'warn' : active && state === 'busy' ? 'info' : 'muted',
      ...(active && mentionable.has(s.seatId) && { action: { id: 'mention', args: { seatId: s.seatId, generation: s.currentGeneration } } })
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

async function nativeTasks(runtime: TeamRuntime, team: Team, signal: AbortSignal) {
  const ctx = runtime.native.ctx, id = team.run.rootSessionId as SessionId
  const root = ctx.agents.get(id), service = ctx.get('agentTeams')
  if (root && service) return service.listTasks(root)
  using cut = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal })
  type Task = { id: string; subject: string; status: string; ownerName?: string }
  const records = new Map<string, Task>()
  for (let i = cut.inheritedEventCount; i < cut.events.length; i++) {
    const event = cut.events[i]
    if (event.type !== 'team/task' || event.data.teamId !== team.run.rootSessionId) continue
    const task = event.data.task
    if (task.status === 'deleted') records.delete(task.id)
    else records.set(task.id, task)
  }
  return [...records.values()]
}

export async function board(runtime: TeamRuntime, team: Team, locale: string, signal: AbortSignal) {
  const owners = new Map(team.seats.map(s => [s.seatId, s.displayName]))
  const tasks = team.engine === 'native-tree-v1' ? await nativeTasks(runtime, team, signal)
    : (await runtime.federation!.readTasks(team.run.runId)).tasks.map(task =>
      ({ subject: task.title, status: task.status, ownerName: owners.get(task.ownerSeatId) }))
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
  const runs = activeRuns(runtime)
  const seats = runtime.index.seats.list().filter(available)
  const gateway = runtime.native.ctx.get('typertGateway')
  const pendingApprovalSessions = new Set(
    (gateway?.getPendingRemoteEvents() ?? [])
      .filter(e => e.event === 'approval/request')
      .map(e => String(e.agentId)),
  )
  const teams = runs.slice(0, 25).map(({ run, snapshot }) => {
    const roster = snapshot ? snapshot.seats.filter(available) : seats.filter(s => s.runId === run.runId)
    const approvalCount = roster.filter(s => pendingApprovalSessions.has(s.currentSessionId)).length
    const busyCount = roster.filter(s => runtime.native.isSeatRunning(s.currentSessionId)).length
    const statusLabel = approvalCount > 0 && busyCount > 0
      ? t(`${approvalCount} 待批 · ${busyCount} 运行中`, `${approvalCount} approval · ${busyCount} busy`)
      : approvalCount > 0
        ? t(`${approvalCount} 待批`, `${approvalCount} approval`)
        : busyCount > 0
          ? t('运行中', 'busy')
          : t('空闲', 'idle')
    return {
      title: clip(run.title, 60), subtitle: clip(basename(run.workspaceCwd), 32),
      trailing: t(`${roster.length} 席 · ${statusLabel}`, `${roster.length} seats · ${statusLabel}`),
      ...(approvalCount > 0 ? { tone: 'warn' } : busyCount > 0 ? { tone: 'info' } : {}),
    }
  })
  const published = runtime.roles.publishedSummaries()
  const roles = published.slice(0, 25).map(role => ({ title: clip(role.name, 40), subtitle: clip(role.summary ?? '', 88) }))
  return { teams, roles, overviewNote: [more(locale, runs.length, teams.length), more(locale, published.length, roles.length)].filter(Boolean).join('\n') }
}

export const list = (key: string) => ({ type: 'list', items: bind(key) })
