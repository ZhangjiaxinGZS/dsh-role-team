import { IconChevronRightOutlineRegular, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/client'
import { Notice, friendlyError, useAction, useLoad, useUi, type Run, type Seat, type FederatedTeamDetail } from '../ui.js'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const groups = ['in_progress', 'pending', 'completed'] as const
const nothing = () => undefined
const noopSubscribe = () => () => {}
const EMPTY_DELEGATIONS: ActiveDelegation[] = []
const EMPTY_SEAT_IDS: string[] = []

export type ActiveDelegation = FederatedTeamDetail['activeDelegations'][number]

export function formatElapsed(startedAt: string | null | undefined, now = Date.now()): string {
  if (!startedAt) return ''
  const ms = now - Date.parse(startedAt)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${Math.max(1, sec)}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`
}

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
  const { retain, sessionList, t } = useUi()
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
          e => { if (live) setRoot({ id, error: friendlyError(t, e) }) })
      } catch (e) {
        if (!stop && e instanceof Error && e.message === 'sessions.retain: unknown session ' + id && !sessionList.getSnapshot().byId[id]) {
          const changed = () => {
            const list = sessionList.getSnapshot()
            if (list.byId[id]) { stop?.(); stop = undefined; attach() }
            else if (list.phase === 'ready') setRoot({ id, error: friendlyError(t, e) })
          }
          stop = sessionList.subscribe(changed)
          changed()
        } else setRoot({ id, error: friendlyError(t, e) })
      }
    }
    setRoot(undefined)
    attach()
    return () => { live = false; stop?.(); ref?.release() }
  }, [id, retain, sessionList, t])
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
  const activeDelegations: ActiveDelegation[] = federated ? (detail.data?.activeDelegations ?? EMPTY_DELEGATIONS) : EMPTY_DELEGATIONS
  const busySeatIds: string[] = federated ? (detail.data?.busySeatIds ?? EMPTY_SEAT_IDS) : EMPTY_SEAT_IDS
  const backgroundJobSeatIds: string[] = federated ? (detail.data?.backgroundJobSeatIds ?? EMPTY_SEAT_IDS) : EMPTY_SEAT_IDS
  const pendingApprovalSeatIds: string[] = federated ? (detail.data?.pendingApprovalSeatIds ?? EMPTY_SEAT_IDS) : EMPTY_SEAT_IDS
  const interruptedSnapshot = federated ? (detail.data?.interruptedSnapshot ?? null) : null
  const manualActiveIds = new Set([...grouped[0], ...grouped[1]].map(item => item.id))
  const unlinkedDelegations = activeDelegations.filter(d => !d.taskId || !manualActiveIds.has(d.taskId)).length
  const activeCount = grouped[0].length + grouped[1].length + unlinkedDelegations
  return {
    tasks,
    grouped,
    activeDelegations,
    busySeatIds,
    backgroundJobSeatIds,
    pendingApprovalSeatIds,
    interruptedSnapshot,
    activeCount,
    ...(federated && { federation: detail }),
    error: federated ? detail.error : native?.error || projection?.failure,
    loading: federated ? !detail.data : !reference,
  }
}

export function TeamPreview({ run }: { run: Run }) {
  const { call, t } = useUi()
  const team = useLoad(run.runId, () => call('getTeam', { runId: run.runId }))
  const { grouped, tasks, activeDelegations, pendingApprovalSeatIds, error, loading } = useTeamTasks(run)
  const seats = team.data?.seats ?? []
  const seatName = (seatId: string) => seats.find(s => s.seatId === seatId)?.displayName ?? seatId
  const approvalCount = pendingApprovalSeatIds.length || (run.pendingApprovalCount ?? 0)
  const delegationCount = activeDelegations.length || (run.activeDelegationCount ?? 0)
  const active = [...grouped[0], ...grouped[1]]
  const visibleTasks = active.length ? active.slice(0, 3) : grouped[2].slice(0, 2)
  const summaryParts = [
    ...(delegationCount > 0 ? [t('previewDelegations').replace('{n}', String(delegationCount))] : []),
    ...groups.map((status, i) => t(status) + ' ' + grouped[i].length),
  ]
  const approvalSet = new Set(pendingApprovalSeatIds)
  return <section className="rt-task-preview" aria-label={t('taskBoard')}>
    <strong>{run.title}</strong>
    <Notice>{error}</Notice>
    {approvalCount > 0 && (
      <small className="rt-preview-approval">{t('previewApprovals').replace('{n}', String(approvalCount))}</small>
    )}
    <small>{summaryParts.join(' · ')}</small>
    {loading ? (
      <p className="rt-task-preview-empty">{t('loading')}</p>
    ) : activeDelegations.length > 0 ? (
      <>
        {activeDelegations.slice(0, 3).map(d => {
          const awaiting = d.waitingUser || approvalSet.has(d.toSeatId)
          const statusLabel = awaiting
            ? t('liveTreeStatusApprovalJump')
            : d.settledBuffered
              ? t('liveTreeStatusBuffered')
              : t('liveTreeStatusWorking')
          const elapsed = formatElapsed(d.startedAt)
          return (
            <article key={d.delegationId} data-status={awaiting ? 'approval' : d.settledBuffered ? 'buffered' : 'in_progress'}>
              <strong>{d.summary || t('liveDelegationFallback')}</strong>
              <footer>
                {statusLabel}
                {elapsed ? ` · ${elapsed}` : ''}
                {' · '}
                {seatName(d.toSeatId)}
              </footer>
            </article>
          )
        })}
        {activeDelegations.length > 3 && (
          <small>{t('previewMoreActive').replace('{n}', String(activeDelegations.length - 3))}</small>
        )}
      </>
    ) : !tasks.length ? (
      <p className="rt-task-preview-empty">{t('noTeamTasks')}</p>
    ) : (
      <>
        {visibleTasks.map(task =>
          <article key={task.id} data-status={task.status}><strong>{task.subject}</strong>
            <footer>{t(task.status)} · {taskOwner(task, seats)?.displayName ?? task.ownerName ?? task.ownerSeatId ?? t('unassigned')}</footer>
          </article>)}
        {active.length > 3 && <small>{t('previewMoreActive').replace('{n}', String(active.length - 3))}</small>}
        {!active.length && grouped[2].length > 2 && <small>{t('previewCompletedTotal').replace('{n}', String(grouped[2].length))}</small>}
      </>
    )}
  </section>
}

type Filter = typeof groups[number] | 'allTasks'

function TaskRow({ task, tasks, seats, allSeats, onOwner, onDispatch, dispatching }: {
  task: BoardTask
  tasks: readonly BoardTask[]
  seats: Seat[]
  allSeats: Seat[]
  onOwner: (id: string) => void
  onDispatch?: (taskId: string) => void
  dispatching?: boolean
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
      {onDispatch && task.status === 'pending' && (
        <button
          type="button"
          className="rt-task-dispatch"
          disabled={dispatching}
          onClick={() => onDispatch(task.id)}
        >
          {t(dispatching ? 'dispatchingTask' : 'dispatchTask')}
        </button>
      )}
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

export function TaskBoard({ state, seats, allSeats = seats, onOwner, close, embedded, runId, active }: {
  state: ReturnType<typeof useTeamTasks>
  embedded?: boolean
  seats: Seat[]
  allSeats?: Seat[]
  onOwner: (id: string) => void
  close: () => void
  runId?: string
  active?: boolean
}) {
  const { call, t } = useUi()
  const { grouped, tasks, activeDelegations, pendingApprovalSeatIds, error, loading } = state
  const dispatchAction = useAction()
  const [dispatchingId, setDispatchingId] = useState<string>()
  const [closingDelegationId, setClosingDelegationId] = useState<string>()
  const [filter, setFilter] = useState<Filter>('allTasks')
  const [search, setSearch] = useState('')
  const [opened, setOpened] = useState({ in_progress: true, pending: true, completed: false })
  const [limit, setLimit] = useState(5)
  const query = search.trim().toLocaleLowerCase()
  const seatName = (seatId: string) =>
    allSeats.find(s => s.seatId === seatId)?.displayName ??
    state.federation?.data?.seats.find(s => s.seatId === seatId)?.displayName ??
    seatId
  const approvalSet = new Set(pendingApprovalSeatIds)
  const matchingDelegations = activeDelegations.filter(d =>
    !query || [d.summary, seatName(d.toSeatId), seatName(d.fromSeatId), ...d.scopes]
      .some(text => text?.toLocaleLowerCase().includes(query)))
  const matching = grouped.map(list => list.filter(task =>
    !query || [task.subject, task.description, taskOwner(task, seats, allSeats)?.displayName ?? task.ownerName]
      .some(text => text?.toLocaleLowerCase().includes(query))))
  const canDispatch = Boolean(runId && active && state.federation)
  const handleDispatch = (taskId: string) => {
    if (!runId) return
    setDispatchingId(taskId)
    void dispatchAction.run(async () => {
      try {
        await call('dispatchTask', { runId, taskId })
        state.federation?.refresh()
      } finally {
        setDispatchingId(undefined)
      }
    })
  }
  const handleCloseDelegation = (delegationId: string, reason: 'completed' | 'cancelled') => {
    if (!runId) return
    setClosingDelegationId(delegationId)
    void dispatchAction.run(async () => {
      try {
        await call('closeFederatedDelegation', { runId, delegationId, reason })
        state.federation?.refresh()
      } finally {
        setClosingDelegationId(undefined)
      }
    })
  }
  function selectFilter(next: Filter) {
    setFilter(next)
    setOpened({ in_progress: true, pending: true, completed: next === 'completed' || !!query })
    setLimit(5)
  }
  const showDelegations = (filter === 'allTasks' || filter === 'in_progress') && matchingDelegations.length > 0
  const hasAnyContent = tasks.length > 0 || activeDelegations.length > 0
  const hasAnyMatch = showDelegations || matching.some((list, i) => list.length && (filter === 'allTasks' || filter === groups[i]))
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
    <Notice>{error || dispatchAction.error}</Notice>
    <div className="rt-task-results">
      {loading ? t('loading') : !hasAnyContent ? t('noTeamTasks') :
        !hasAnyMatch ? t('noMatchingTasks') : <>
        {showDelegations && (
          <section className="rt-live-delegations" aria-label={t('liveDelegationsHeading')}>
            <h4 className="rt-live-delegations-title">
              {t('liveDelegationsHeading')} ({matchingDelegations.length})
            </h4>
            {matchingDelegations.map(d => {
              const awaiting = d.waitingUser || approvalSet.has(d.toSeatId)
              const statusKey = awaiting ? 'approval' : d.settledBuffered ? 'buffered' : 'working'
              const statusText = awaiting
                ? t('liveTreeStatusApprovalJump')
                : d.settledBuffered
                  ? t('liveTreeStatusBuffered')
                  : t('liveTreeStatusWorking')
              const elapsed = formatElapsed(d.startedAt)
              const linkedTask = d.taskId ? tasks.find(item => item.id === d.taskId) : undefined
              return (
                <div
                  key={d.delegationId}
                  className="rt-delegation-card"
                  data-status={statusKey}
                >
                  <button
                    type="button"
                    className="rt-delegation-card-body"
                    onClick={() => onOwner(d.toSeatId)}
                  >
                    <div className="rt-delegation-head">
                      <span className="rt-delegation-status" data-status={statusKey}>{statusText}</span>
                      {d.independent && <small className="rt-delegation-tag">{t('liveDelegationIndependent')}</small>}
                      {elapsed && <small className="rt-delegation-elapsed">{elapsed}</small>}
                    </div>
                    <strong className="rt-delegation-summary">
                      {d.summary || linkedTask?.subject || t('liveDelegationFallback')}
                    </strong>
                    <div className="rt-delegation-meta">
                      <span>{seatName(d.fromSeatId)} → {seatName(d.toSeatId)}</span>
                      {d.scopes.length > 0 && <small>{d.scopes.join(', ')}</small>}
                    </div>
                  </button>
                  {canDispatch && (
                    <div className="rt-delegation-actions">
                      <button
                        type="button"
                        className="rt-delegation-close"
                        disabled={closingDelegationId === d.delegationId}
                        onClick={() => handleCloseDelegation(d.delegationId, 'completed')}
                      >
                        {t('liveDelegationCloseDone')}
                      </button>
                      <button
                        type="button"
                        className="rt-delegation-close"
                        disabled={closingDelegationId === d.delegationId}
                        onClick={() => handleCloseDelegation(d.delegationId, 'cancelled')}
                      >
                        {t('liveDelegationCloseCancel')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        )}
        {groups.map((status, i) => {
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
                <TaskRow
                  key={task.id}
                  task={task}
                  tasks={tasks}
                  seats={seats}
                  allSeats={allSeats}
                  onOwner={onOwner}
                  onDispatch={canDispatch ? handleDispatch : undefined}
                  dispatching={dispatchAction.busy && dispatchingId === task.id}
                />)}
              {status === 'completed' && list.length > limit && <button className="rt-task-more" onClick={() => setLimit(limit + 5)}>{t('moreTasks')}</button>}
            </>}
          </section>
        })}
      </>}
    </div>
  </section>
}
