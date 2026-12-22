import { createHash, randomUUID } from 'node:crypto'
import type { TeamRuntime } from '../team-runtime/index.js'
import { activeRuns, available, board, federatedTeam, list, mobileBrief, nativeTeam, overview, webBriefNote, type Team } from './state.js'
import { bind, clip, info, words, type Caps, type Model } from './protocol.js'
import { BRIEF_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'

// DSH Go's accordion component enforces an 8-item protocol cap; teams beyond 8 render in `remainingTeams` list.
export const directoryTeams = (runtime: TeamRuntime) => activeRuns(runtime).slice(0, 8)
  .map(({ run, snapshot }) => snapshot ? federatedTeam(snapshot) : nativeTeam(runtime, run.runId))

// Form paths have a restricted alphabet; they must stay attached to the same run after reordering.
export const directoryKey = (runId: string) => 'r' + createHash('sha256').update(runId).digest('hex').slice(0, 40)
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const fitsBrief = (text: string, count: number, limit = BRIEF_UNIT_LIMIT) => Array.from(text).length <= 2000 &&
  countBriefUnits(text) <= limit && bytes(text) <= Math.floor(16_384 / count)

export const webButton = (locale: string) => ({
  type: 'actions', items: [{ label: words(locale)('打开网页工作台', 'Open Web Workbench'), icon: 'web', action: 'open-web' }],
})

function seatActions(team: Team, count: number, locale: string): Model[] {
  const t = words(locale), token = randomUUID()
  const rows = []
  let size = 0, shown = 0
  const seats = team.seats.filter(available)
  for (const seat of seats) {
    const args = { runId: team.run.runId, sessionId: seat.currentSessionId, seatId: seat.seatId, generation: seat.currentGeneration,
      ...(team.engine === 'federated-roots-v1' && { topologyRevision: team.topologyRevision }) }
    const name = clip(seat.displayName, 32)
    const ops = (seat.parentSeatId || team.engine === 'federated-roots-v1' ? ['interrupt', 'reset'] : ['interrupt']).map(op => ({
      title: name, trailing: op === 'reset' ? t('重置', 'Reset') : t('打断', 'Stop'),
      action: { id: 'pick:' + token, args: { ...args, op } },
    }))
    size += bytes(ops)
    if (size > 18_000 / count || rows.length + ops.length > 50) break
    rows.push(...ops)
    shown++
  }
  const children: Model[] = [info(t('席位操作', 'Seat actions')), { type: 'list', items: rows }]
  if (rows.length) children.push({ type: 'confirm', id: 'confirm:' + token, confirmLabel: t('确认操作', 'Confirm'), cancelLabel: t('取消', 'Cancel') })
  if (shown < seats.length) children.push(info(t(`其余 ${seats.length - shown} 席请在网页工作台操作。`, `See the web workbench for the remaining ${seats.length - shown} seats.`)))
  return children
}

export async function directoryView(runtime: TeamRuntime, { locale, components }: Caps) {
  const t = words(locale), teams = directoryTeams(runtime)
  const roles = [info(t('角色库', 'Roles')), list('roles'), info(bind('overviewNote'))]
  const children: Model[] = [webButton(locale)]
  if (!teams.length) children.push(info(t('暂无活跃团队。打开网页工作台即可创建团队。', 'No active teams. Open the web workbench to create one.')))
  if (!teams.length || !components?.includes('accordion')) {
    if (teams.length) children.push(info(t('活跃团队', 'Active teams')), list('teams'))
    return { v: 1, type: 'stack', children: [...children, ...roles] }
  }
  const items = await Promise.all(teams.map(async team => {
    const { runId, title } = team.run, key = directoryKey(runId)
    const brief = await mobileBrief(runtime, team).catch(() => undefined)
    const text = brief?.text ?? ''
    const field = 'data.' + key + '.text'
    const args = { runId, ...brief?.args, shownVersion: bind(key + '.version') }
    const running = team.seats.some(s => available(s) && runtime.native.isSeatRunning(s.currentSessionId))
    const fields: Model[] = [
      ...(running ? [{ type: 'actions', items: [{ label: t('停止全队', 'Stop team'), icon: 'stop', action: { id: 'stop-team', args: { runId } } }] }] : []),
      ...seatActions(team, teams.length, locale),
    ]
    if (brief && !brief.webOnly && components.includes('form') && components.includes('textField') &&
      fitsBrief(text, teams.length, brief.unitLimit) && bytes({ ...args, shownVersion: brief.version, values: { [field]: text } }) <= 4096) {
      fields.push({ type: 'form', submit: { id: 'save', args }, submitLabel: t('保存简报', 'Save brief'),
        children: [{ type: 'textField', label: t('团队简报', 'Team brief'), bind: field, maxLength: 2000, multiline: true, maxLines: 6 }] })
    } else fields.push(info(t('团队简报', 'Team brief')), info(bind(key + '.text')))
    fields.push(info(bind(key + '.note')), info(bind(key + '.tasks')))
    return { label: clip(title, 80), children: fields }
  }))
  children.push({ type: 'accordion', items })
  if (activeRuns(runtime).length > teams.length) {
    children.push(info(t('更多团队请在网页工作台打开。', 'Open the web workbench for more teams.')), list('remainingTeams'))
  }
  return { v: 2, type: 'stack', children: [...children, ...roles] }
}

export function directoryFeed(runtime: TeamRuntime, locale: string, signal: AbortSignal) {
  const cache = new Map<string, { topologyRevision?: number; brief?: ReturnType<typeof mobileBrief>; tasks?: ReturnType<typeof board> }>()
  const t = words(locale)
  return {
    invalidate(kind: string, id: string) {
      if (kind === 'topology' || kind === 'schedules') { cache.delete(id); return }
      for (const team of directoryTeams(runtime)) {
        const entry = cache.get(team.run.runId)
        if (!entry) continue
        if (kind === 'brief' && team.run.runId === id) delete entry.brief
        if (kind === 'tasks' && (team.engine === 'federated-roots-v1' ? team.run.runId : team.run.rootSessionId) === id) delete entry.tasks
      }
    },
    async read() {
      const summary = overview(runtime, locale), teams = directoryTeams(runtime)
      const model: Model = { ...summary, remainingTeams: summary.teams.slice(teams.length) }
      for (const key of cache.keys()) if (!teams.some(team => team.run.runId === key)) cache.delete(key)
      await Promise.all(teams.map(async team => {
        const { runId } = team.run
        const cached = cache.get(runId)
        const entry = cached && cached.topologyRevision === team.topologyRevision ? cached : { topologyRevision: team.topologyRevision }
        cache.set(runId, entry)
        entry.brief ??= mobileBrief(runtime, team)
        entry.tasks ??= board(runtime, team, locale, signal)
        const [brief, tasks] = await Promise.all([entry.brief.catch(() => { delete entry.brief; return undefined }),
          entry.tasks.catch(() => { delete entry.tasks; return undefined })])
        const text = brief?.text ?? '', full = fitsBrief(text, teams.length, brief?.unitLimit)
        const rows = tasks ? [...tasks.rows.in_progress as { title: string }[], ...tasks.rows.pending as { title: string }[]] : []
        model[directoryKey(runId)] = {
          text: full ? text : clip(text, 240),
          version: brief === undefined || !full ? 'unavailable' : brief.version,
          note: brief === undefined ? t('简报暂时无法读取。', 'Brief temporarily unavailable.') :
            brief.webOnly ? webBriefNote(locale) : full ? '' : t('简报节选，全文请在网页工作台查看。', 'Brief excerpt. Open the web workbench for the full text.'),
          tasks: tasks ? [t(`活跃任务 ${tasks.activeCount}`, `Active tasks: ${tasks.activeCount}`), ...rows.slice(0, 2).map(r => clip(r.title, 40))].join(' · ')
            : t('任务暂时无法读取。', 'Tasks temporarily unavailable.'),
        }
      }))
      return model
    },
  }
}
