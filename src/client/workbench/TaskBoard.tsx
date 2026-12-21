import { IconChevronRightOutlineRegular, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/client'
import { Notice, useLoad, useUi, type Run, type Seat, type FederatedTeamDetail } from '../ui.js'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const groups = ['in_progress', 'pending', 'completed'] as const
const nothing = () => undefined
const noopSubscribe = () => () => {}

type BoardTask = Pick<TeamTaskView, 'subject' | 'description' | 'status' | 'ownerName'> & {
  id: string; blockedBy: readonly string[]; ownerId?: string; ownerSeatId?: string; needsHandoff?: boolean
}

export function taskOwner(task: BoardTask, seats: Seat[], allSeats: Seat[] = seats) {
  if (task.ownerSeatId) return allSeats.find(s => s.seatId === task.ownerSeatId)
  if (task.ownerId) {
    const exact = allSeats.find(s => s.currentSessionId === task.ownerId || s.seatId === task.ownerId)
    if (exact) return exact
  }
  if (!task.ownerName) return
  if (task.ownerName === 'lead') return seats.find(s => !s.parentSeatId)
  const alias = task.ownerName.split('/').at(-1)
  const matches = seats.filter(s => s.nativeAgentName === alias || s.roleId === alias)
  if (matches.length === 1) return matches[0]
}

export type FederatedPanelData = { data?: FederatedTeamDetail | null; error?: string; refresh(): void }

/** The open board supplies its snapshot to both drawer tabs. Standalone panels own their poll. */
export function useFederatedPanelData(runId: string, enabled: boolean, shared?: FederatedPanelData) {
  const { call } = useUi()
  const poll = enabled && !shared
  const local = useLoad('federation:' + runId + '/' + poll,
    () => poll ? call('getFederatedTeam', { runId }) : Promise.resolve(null), poll ? 2500 : 0, undefined, poll ? 'federation:' + runId : undefined)
  return shared ?? local
}

export function useTeamTasks(run: Run) {
  const { retain, sessionList } = useUi()
  const federated = run.engine === 'federated-roots-v1'
  const detail = useFederatedPanelData(run.runId, federated)
  const id = federated ? undefined : run.rootSessionId as SessionId
  const [root, setRoot] = useState<{ id: SessionId; reference?: SessionReference; error?: string }>()
  useEffect(() => {
    if (!id) return
    let live = true
    let ref: SessionReference | undefined
    let stop: (() => void) | undefined
    const attach = () => {
      try {
        ref = retain(id)
        const acquired = ref
        void acquired.ready.then(() => { if (live) setRoot({ id, reference: acquired }) },
          e => { if (live) setRoot({ id, error: String(e) }) })
      } catch (e) {
        if (!stop && e instanceof Error && e.message === 'sessions.retain: unknown session ' + id && !sessionList.getSnapshot().byId[id]) {
          const changed = () => {
            const list = sessionList.getSnapshot()
            if (list.byId[id]) { stop?.(); stop = undefined; attach() }
            else if (list.phase === 'ready') setRoot({ id, error: String(e) })
          }
          stop = sessionList.subscribe(changed)
          changed()
        } else setRoot({ id, error: String(e) })
      }
    }
    setRoot(undefined)
    attach()
    return () => { live = false; stop?.(); ref?.release() }
  }, [id, retain, sessionList])
  const native = root?.id === id ? root : undefined
  const reference = native?.reference
  const face = reference?.binding.session.projections.faceOf('agentTeam')
  const projection = useSyncExternalStore(face?.subscribe ?? noopSubscribe, face?.getSnapshot ?? nothing) as TeamProjection | undefined
  const tasks: BoardTask[] = federated ? (detail.data?.tasks.tasks ?? []).map(t => ({
    id: t.taskId, subject: t.title, description: '', status: t.status, ownerSeatId: t.ownerSeatId,
    needsHandoff: t.needsHandoff, blockedBy: t.blockedBy,
  })) : projection?.tasks.filter(task => task.status !== 'deleted') ?? []
  const grouped = groups.map(status => tasks.filter(task => task.status === status))
  // The host emits full task snapshots. This orders recent completions by their
  // transition even if an older task finished after a newer one.
  if (!federated && grouped[2].length > 1) {
    const completed = new Map<string, number>()
    for (const { event } of reference?.binding.eventSource.getSnapshot().entries ?? [])
      if (event.type === 'team/task' && event.data.task.status === 'completed') completed.set(event.data.task.id, event.seq)
    grouped[2].reverse().sort((a,b) => (completed.get(b.id) ?? -1) - (completed.get(a.id) ?? -1))
  }
  return { tasks, grouped, ...(federated && { federation: detail }), error: federated ? detail.error : native?.error || projection?.failure, loading: federated ? !detail.data : !reference }
}

export function TeamPreview({ run }: { run: Run }) {
  const { call, t } = useUi()
  const team = useLoad(run.runId, () => call('getTeam', { runId: run.runId }))
  const { grouped, tasks, error, loading } = useTeamTasks(run)
  const active = [...grouped[0], ...grouped[1]]
  const visible = active.length ? active.slice(0, 3) : grouped[2].slice(0, 2)
  return <section className="rt-task-preview" aria-label={t('taskBoard')}>
    <strong>{run.title}</strong>
    <Notice>{error}</Notice>
    <small>{groups.map((status, i) => t(status) + ' ' + grouped[i].length).join(' · ')}</small>
    {loading || !tasks.length ? <p className="rt-task-preview-empty">{t(loading ? 'loading' : 'noTeamTasks')}</p> : visible.map(task =>
      <article key={task.id} data-status={task.status}><strong>{task.subject}</strong>
        <footer>{t(task.status)} · {taskOwner(task, team.data?.seats ?? [])?.displayName ?? task.ownerName ?? task.ownerSeatId ?? t('unassigned')}</footer>
      </article>)}
    {!loading && active.length > 3 && <small>{t('previewMoreActive').replace('{n}', String(active.length - 3))}</small>}
    {!loading && !active.length && grouped[2].length > 2 && <small>{t('previewCompletedTotal').replace('{n}', String(grouped[2].length))}</small>}
  </section>
}

type Filter = typeof groups[number] | 'allTasks'

function TaskRow({ task, tasks, seats, allSeats, onOwner }: {
  task: BoardTask; tasks: readonly BoardTask[]; seats: Seat[]; allSeats: Seat[]; onOwner: (id: string) => void
}) {
  const { t } = useUi()
  const [expanded, setExpanded] = useState(false)
  const owner = taskOwner(task, seats, allSeats)
  const activeOwner = owner && seats.some(s => s.seatId === owner.seatId) ? owner : undefined
  const dependencies = task.blockedBy.map(id => tasks.find(other => other.id === id))
  const blocked = dependencies.some(dep => dep?.status !== 'completed')
  return <article className="rt-task-row">
    <div className="rt-task-summary">
      <button className="rt-task-toggle" title={task.subject} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span className="rt-task-status" aria-label={t(task.status)}>{({in_progress: '◐', pending: '○', completed: '✓', deleted: ''})[task.status]}</span>
        <span className="rt-task-subject">{task.subject}</span>
      </button>
      {task.needsHandoff && <small className="rt-badge">{t('taskNeedsHandoff')}</small>}
      {blocked && <small title={t('blockedBy')}>{t('blocked')}</small>}
      {activeOwner ? <button className="rt-task-owner" title={activeOwner.displayName} onClick={() => onOwner(activeOwner.seatId)}>{activeOwner.displayName}</button>
        : <small className="rt-task-owner">{owner?.displayName ?? task.ownerName ?? task.ownerSeatId ?? t('unassigned')}</small>}
    </div>
    {expanded && <div className="rt-task-detail">
      <strong>{task.subject}</strong>
      {task.description && <p>{task.description}</p>}
      {!!dependencies.length && <small>{t('taskDependencies')} · {dependencies.map((dep, i) => dep?.subject ?? task.blockedBy[i]).join(' · ')}</small>}
    </div>}
  </article>
}

export function TaskBoard({ state, seats, allSeats = seats, onOwner, close, embedded }: {
  state: ReturnType<typeof useTeamTasks>; embedded?: boolean; seats: Seat[]; allSeats?: Seat[]; onOwner: (id: string) => void; close: () => void
}) {
  const { t } = useUi()
  const { grouped, tasks, error, loading } = state
  const [filter, setFilter] = useState<Filter>('allTasks')
  const [search, setSearch] = useState('')
  const [opened, setOpened] = useState({ in_progress: true, pending: true, completed: false })
  const [limit, setLimit] = useState(5)
  const query = search.trim().toLocaleLowerCase()
  const matching = grouped.map(list => list.filter(task =>
    !query || [task.subject, task.description, taskOwner(task, seats, allSeats)?.displayName ?? task.ownerName]
      .some(text => text?.toLocaleLowerCase().includes(query))))
  function selectFilter(next: Filter) {
    setFilter(next)
    setOpened({ in_progress: true, pending: true, completed: next === 'completed' || !!query })
    setLimit(5)
  }
  return <section className="rt-task-board" data-embedded={embedded || undefined} aria-label={t('taskBoard')} onKeyDown={e => {
    if (!embedded && e.key === 'Escape') { e.stopPropagation(); close() }
  }}>
    {!embedded && <header><h3>{t('taskBoard')}</h3><button className="rt-icon" aria-label={t('close')} title={t('close')} onClick={close}><IconCloseOutlineRegular size={16}/></button></header>}
    <input type="search" aria-label={t('searchTasks')} placeholder={t('searchTasks')} value={search} onChange={e => {
      setSearch(e.target.value); setLimit(5)
      setOpened({ in_progress: true, pending: true, completed: !!e.target.value.trim() || filter === 'completed' })
    }} />
    <div className="rt-task-filters">{(['allTasks', ...groups] as const).map(key =>
      <button key={key} aria-pressed={key === filter} onClick={() => selectFilter(key)}>{t(key)}</button>)}</div>
    <Notice>{error}</Notice>
    <div className="rt-task-results">
      {loading ? t('loading') : !tasks.length ? t('noTeamTasks') :
        !matching.some((list, i) => list.length && (filter === 'allTasks' || filter === groups[i])) ? t('noMatchingTasks') :
        groups.map((status, i) => {
          if (filter !== 'allTasks' && filter !== status || !matching[i].length) return null
          const list = matching[i]
          return <section key={status} className="rt-task-group">
            <button className="rt-task-heading" aria-expanded={opened[status]} onClick={() => {
              setOpened({ ...opened, [status]: !opened[status] })
              if (status === 'completed') setLimit(5)
            }}>
              <IconChevronRightOutlineRegular size={12}/>{t(status)} ({list.length})
            </button>
            {opened[status] && <>
              {(status === 'completed' ? list.slice(0, limit) : list).map(task =>
                <TaskRow key={task.id} task={task} tasks={tasks} seats={seats} allSeats={allSeats} onOwner={onOwner}/>)}
              {status === 'completed' && list.length > limit && <button className="rt-task-more" onClick={() => setLimit(limit + 5)}>{t('moreTasks')}</button>}
            </>}
          </section>
        })}
    </div>
  </section>
}
