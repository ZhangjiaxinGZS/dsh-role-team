import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Notice, useAction, useLoad, useUi, type FederatedTeamDetail } from '../ui.js'
import { useFederatedPanelData, type FederatedPanelData } from './TaskBoard.js'
import type { Input } from '../../shared/runtime.js'
import { canReport, ReportOption } from './ReportOption.js'
import { inferScheduleScope, type ScheduleScope, type ScheduleRow, type Timing } from '../../shared/schedules.js'

function defaultRule(kind: Timing['kind']): Timing {
  const time_zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const clock = { time: '09:00', time_zone }
  switch (kind) {
    case 'after':
      return { kind, after_seconds: 600 }
    case 'at':
      return { kind, at: new Date(Date.now() + 3600000).toISOString() }
    case 'daily':
      return { kind, daily: clock }
    case 'weekly':
      return { kind, weekly: { ...clock, weekdays: [1] } }
    case 'cron':
      return { kind, cron: { expression: '0 9 * * 1-5', time_zone } }
    case 'every':
      return { kind, every_seconds: 3600 }
    case 'rrule':
      return { kind, rrule: '' }
  }
}
const weekLabel = (n: number, locale: string) =>
  new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(
    Date.UTC(2024, 0, n),
  )
function cadence(rule: Timing, t: ReturnType<typeof useUi>['t']) {
  switch (rule.kind) {
    case 'after':
    case 'every': {
      const seconds = rule.kind === 'after' ? rule.after_seconds : rule.every_seconds
      const duration = new Intl.NumberFormat(navigator.language, {
        style: 'unit',
        unit: 'second',
        unitDisplay: 'long',
      })
      return t(rule.kind) + ' · ' + duration.format(seconds)
    }
    case 'at':
      return t('at') + ' · ' + new Date(rule.at).toLocaleString()
    case 'rrule':
      return rule.rrule
    case 'cron':
      return rule.cron.expression + ' · ' + rule.cron.time_zone
    case 'daily':
      return [t('daily'), rule.daily.time.replace(/^(\d{2}:\d{2}):00(?:\.0+)?$/, '$1'), rule.daily.time_zone].join(
        ' · ',
      )
    case 'weekly':
      return [
        rule.weekly.weekdays.map((n) => weekLabel(n, navigator.language)).join(', '),
        rule.weekly.time.replace(/^(\d{2}:\d{2}):00(?:\.0+)?$/, '$1'),
        rule.weekly.time_zone,
      ].join(' · ')
  }
}
function TimingFields({ rule, change }: { rule: Timing; change: (value: Timing) => void }) {
  const { t } = useUi()
  if (rule.kind === 'after' || rule.kind === 'every')
    return (
      <label>
        {t('seconds')}
        <input
          required
          type="number"
          min={rule.kind === 'after' ? 1 : 60}
          value={(rule.kind === 'after' ? rule.after_seconds : rule.every_seconds) || ''}
          onChange={(e) =>
            change(
              rule.kind === 'after'
                ? { kind: 'after', after_seconds: Number(e.target.value) }
                : { kind: 'every', every_seconds: Number(e.target.value) },
            )
          }
        />
      </label>
    )
  if (rule.kind === 'at') {
    const date = new Date(rule.at)
    const local = Number.isFinite(date.valueOf())
      ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
      : ''
    return (
      <label>
        {t('localTime')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}
        <input
          required
          type="datetime-local"
          step="1"
          value={local}
          onChange={(e) =>
            change({ kind: 'at', at: e.target.value ? new Date(e.target.value).toISOString() : '' })
          }
        />
      </label>
    )
  }
  if (rule.kind === 'rrule')
    return (
      <label>
        {t('rrule')}
        <textarea
          required
          value={rule.rrule}
          onChange={(e) => change({ kind: 'rrule', rrule: e.target.value })}
        />
      </label>
    )
  const fields = rule.kind === 'cron' ? rule.cron : rule.kind === 'daily' ? rule.daily : rule.weekly
  function update(patch: { time_zone?: string; time?: string; expression?: string }) {
    if (rule.kind === 'cron') change({ kind: 'cron', cron: { ...rule.cron, ...patch } })
    if (rule.kind === 'daily') change({ kind: 'daily', daily: { ...rule.daily, ...patch } })
    if (rule.kind === 'weekly') change({ kind: 'weekly', weekly: { ...rule.weekly, ...patch } })
  }
  return (
    <>
      {rule.kind === 'cron' ? (
        <label>
          {t('cron')}
          <input
            required
            value={rule.cron.expression}
            onChange={(e) => update({ expression: e.target.value })}
          />
        </label>
      ) : (
        <label>
          {t('localTime')}
          <input
            type="time"
            step=".001"
            required
            value={rule.kind === 'daily' ? rule.daily.time : rule.weekly.time}
            onChange={(e) => update({ time: e.target.value })}
          />
        </label>
      )}
      <label>
        {t('timeZone')}
        <input
          required
          value={fields.time_zone}
          onChange={(e) => update({ time_zone: e.target.value })}
        />
      </label>
      {rule.kind === 'weekly' && (
        <fieldset>
          <legend>{t('weekdays')}</legend>
          <div className="rt-timer-days">
            {[1, 2, 3, 4, 5, 6, 7].map((n) => (
              <label key={n}>
                <input
                  type="checkbox"
                  checked={rule.weekly.weekdays.includes(n)}
                  onChange={(e) =>
                    change({
                      kind: 'weekly',
                      weekly: {
                        ...rule.weekly,
                        weekdays: e.target.checked
                          ? [...rule.weekly.weekdays, n].sort()
                          : rule.weekly.weekdays.filter((day) => day !== n),
                      },
                    })
                  }
                />
                {weekLabel(n, navigator.language)}
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </>
  )
}

function ScopeFields({ scope, ownerSeatId, team, disabled, changeScope, changeOwner }: {
  scope: ScheduleScope; ownerSeatId: string; team: FederatedTeamDetail; disabled: boolean
  changeScope(value: ScheduleScope): void; changeOwner(id: string): void
}) {
  const { t } = useUi()
  return <fieldset className="rt-schedule-scope" disabled={disabled}>
    <legend>{t('scheduleScopeLabel')}</legend>
    <div className="rt-segment">
      {(['team', 'seat'] as const).map(value => <button type="button" key={value} aria-pressed={scope === value}
        onClick={() => changeScope(value)}>{t(value === 'team' ? 'scheduleScopeTeam' : 'scheduleScopeSeat')}</button>)}
    </div>
    {scope === 'seat' && <label>{t('scheduleOwnerLabel')}
      <select value={ownerSeatId} onChange={e => changeOwner(e.currentTarget.value)}>
        {team.seats.filter(s => s.status === 'active').map(s => <option key={s.seatId} value={s.seatId}>{s.displayName}</option>)}
      </select>
    </label>}
  </fieldset>
}

function ExistingScope({ binding, team, editable, locked, refresh }: {
  binding: FederatedTeamDetail['schedules'][number]; team: FederatedTeamDetail; editable: boolean
  locked: ReturnType<typeof useAction>; refresh(): void
}) {
  const { call, t } = useUi()
  const savedScope = binding.scope ?? 'seat'
  const [chosenScope, setScope] = useState<ScheduleScope>()
  const scope = chosenScope ?? savedScope
  const [owner, setOwner] = useState(binding.ownerSeatId)
  const target = scope === 'team' ? team.run.leaderSeatId : owner
  const [report, setReport] = useState(binding.reportToParent ?? false)
  const eligible = canReport(team.seats, team.run.leaderSeatId, target)
  const moving = (chosenScope !== undefined && chosenScope !== binding.scope) || target !== binding.ownerSeatId
  const name = team.seats.find(s => s.seatId === binding.ownerSeatId)?.displayName ?? binding.ownerSeatId
  return <>
    <p className="rt-timer-owner">{t(savedScope === 'team' ? 'scheduleScopeTeam' : 'scheduleScopeSeat')}
      {' · '}{savedScope === 'team' && t('orgTreeLeaderBadge') + ' · '}{name}</p>
    {binding.reportToParent && canReport(team.seats, team.run.leaderSeatId, binding.ownerSeatId) &&
      <small className="rt-report-badge">{t('scheduleReporting')}</small>}
    {editable && <>
      <ScopeFields scope={scope} ownerSeatId={owner} team={team} disabled={locked.busy} changeScope={setScope} changeOwner={setOwner}/>
      {moving && eligible && <ReportOption checked={report} change={setReport} disabled={locked.busy} />}
      {moving && <button type="button" disabled={locked.busy || !team.seats.some(s => s.seatId === target && s.status === 'active')}
        onClick={() => void locked.run(async () => {
          await call('updateTeamScheduleScope', { runId: team.run.runId, scheduleId: binding.scheduleId, scope, ownerSeatId: target, reportToParent: eligible && report })
          refresh()
        })}>{t('save')}</button>}
    </>}
  </>
}

function Editor({
  runId,
  task,
  done,
  locked,
  team,
}: {
  runId: string
  team?: FederatedTeamDetail
  task?: ScheduleRow
  done: () => void
  locked: ReturnType<typeof useAction>
}) {
  const { call, t } = useUi()
  const [title, setTitle] = useState(task?.title ?? ''),
    [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [rule, setRule] = useState(task?.timing ?? defaultRule('after'))
  const [manualScope, setManualScope] = useState<ScheduleScope>()
  const [owner, setOwner] = useState<string>()
  const scope = manualScope ?? (team ? inferScheduleScope({ title, prompt }) : 'team')
  const binding = task && team?.schedules.find(s => s.scheduleId === task.id)
  const ownerSeatId = task ? binding?.ownerSeatId : scope === 'seat' && owner ? owner : team?.run.leaderSeatId
  const [report, setReport] = useState(binding?.reportToParent ?? task?.reportToParent ?? false)
  const eligible = !!team && canReport(team.seats, team.run.leaderSeatId, ownerSeatId)
  const reportToParent = eligible && report
  const invalidOwner = team && !team.seats.some(s => s.seatId === ownerSeatId && s.status === 'active')
  const kinds: Timing['kind'][] = ['after', 'at', 'daily', 'weekly', 'cron']
  if (!kinds.includes(rule.kind)) kinds.push(rule.kind)
  return (
    <form
      className="rt-timer-form"
      onSubmit={(e) => {
        e.preventDefault()
        void locked.run(async () => {
          if (task)
            await call('changeTeamSchedule', {
              runId,
              id: task.id,
              expectedUpdatedAt: task.updatedAt,
              action: 'update',
              ...(team && { reportToParent }),
              title,
              prompt,
              ...(JSON.stringify(rule) !== JSON.stringify(task.timing) && { timing: rule }),
            })
          else await call('createTeamSchedule', { runId, title, prompt, timing: rule, ...(team && { scope, ownerSeatId, reportToParent }) })
          done()
        })
      }}
    >
      <label>
        {t('timerTitle')}
        <input
          autoFocus
          required
          maxLength={120}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label>
        {t('timerPrompt')}
        <textarea required rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <label>
        {t('timerRule')}
        <select
          value={rule.kind}
          onChange={(e) => setRule(defaultRule(e.target.value as Timing['kind']))}
        >
          {kinds.map((k) => (
            <option key={k} value={k}>
              {t(k)}
            </option>
          ))}
        </select>
      </label>
      {team && !task && <>
        <ScopeFields scope={scope} ownerSeatId={ownerSeatId ?? ''} team={team} disabled={locked.busy}
          changeScope={setManualScope} changeOwner={id => { setOwner(id); setManualScope('seat') }}/>
        {!manualScope && <small>{t('scheduleScopeAutoHint')}</small>}
      </>}
      {eligible && <ReportOption checked={report} change={setReport} disabled={locked.busy} />}
      <TimingFields rule={rule} change={setRule} />
      <footer>
        <button type="button" disabled={locked.busy} onClick={done}>
          {t('cancel')}
        </button>
        <button
          className="rt-primary"
          disabled={locked.busy || invalidOwner || (rule.kind === 'weekly' && !rule.weekly.weekdays.length)}
        >
          {t(task ? 'save' : 'create')}
        </button>
      </footer>
    </form>
  )
}

function SchedulePrompt({ text }: { text: string }) {
  const { t } = useUi()
  const id = useId()
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [long, setLong] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const element = paragraph.current!
    const measure = () => {
      const threeLines = 3 * parseFloat(getComputedStyle(element).lineHeight)
      const overflow = element.scrollHeight > Math.ceil(threeLines)
      setLong(overflow)
      if (!overflow) setExpanded(false)
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' && new ResizeObserver(measure)
    if (observer) observer.observe(element)
    return () => { if (observer) observer.disconnect() }
  }, [text])
  return <div className="rt-timer-prompt">
    <p id={id} ref={paragraph} data-expanded={expanded}>{text}</p>
    {long && <button type="button" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>{t(expanded ? 'timerCollapsePrompt' : 'timerExpandPrompt')}</button>}
  </div>
}

function History({ runId, task }: { runId: string; task: ScheduleRow }) {
  const { call, t } = useUi(),
    [before, setBefore] = useState<string>()
  const history = useLoad(
    JSON.stringify([runId, task.id, before]),
    () => call('teamScheduleHistory', { runId, id: task.id, before }),
    2500,
  )
  return (
    <section className="rt-timer-history">
      <h4>
        {task.title} · {t('timerHistory')}
      </h4>
      <Notice>{history.error}</Notice>
      {!history.data ? (
        <p>{t('loading')}</p>
      ) : history.data.records.length ? (
        history.data.records.map((r) => (
          <article key={r.messageId}>
            <time dateTime={r.deliveredAt}>{new Date(r.deliveredAt).toLocaleString()}</time>
            {r.prompt && <SchedulePrompt text={r.prompt} />}
          </article>
        ))
      ) : (
        <p>{t('emptyHistory')}</p>
      )}
      {before && <button onClick={() => setBefore(undefined)}>{t('latest')}</button>}
      {history.data?.nextBefore && (
        <button onClick={() => setBefore(history.data!.nextBefore!)}>{t('earlier')}</button>
      )}
    </section>
  )
}

export function useTeamSchedules(runId: string, available: boolean) {
  const { call } = useUi()
  return useLoad('schedules:' + runId + '/' + available,
    () => available ? call('teamSchedules', { runId }) : Promise.resolve([]), available ? 2500 : 0)
}

export function SchedulePanel({ runId, active, tasks, available = true, federated = false, federation, onOpenOrgTree }: {
  runId: string; active: boolean; tasks: ReturnType<typeof useTeamSchedules>; available?: boolean; federated?: boolean; federation?: FederatedPanelData; onOpenOrgTree?: () => void
}) {
  const { call, t } = useUi(), action = useAction()
  const detail = useFederatedPanelData(runId, federated && available, federation)
  const bindings = new Map(detail.data?.schedules.map(s => [s.scheduleId, s]))
  const [editor, setEditor] = useState<ScheduleRow | 'new'>(),
    [history, setHistory] = useState<ScheduleRow>(),
    [deleting, setDeleting] = useState<string>()
  function list() {
    setEditor(undefined)
    setHistory(undefined)
    action.clear()
    tasks.refresh()
    detail.refresh()
  }
  function apply(task: ScheduleRow, operation: Input<'changeTeamSchedule'>['action']) {
    void action.run(async () => {
      await call('changeTeamSchedule', {
        runId,
        id: task.id,
        expectedUpdatedAt: task.updatedAt,
        action: operation,
      })
      setDeleting(undefined)
      tasks.refresh()
      detail.refresh()
    })
  }
  if (!available) return <p>{t('schedulesUnavailable')}</p>
  return (
    <section className="rt-schedules">
      <Notice>{action.error || tasks.error || detail.error}</Notice>
      {editor ? (
        <Editor
          runId={runId}
          task={editor === 'new' ? undefined : editor}
          team={federated ? detail.data ?? undefined : undefined}
          done={list}
          locked={action}
        />
      ) : history ? (
        <>
          <History runId={runId} task={history} />
          <footer>
            <button onClick={list}>{t('back')}</button>
          </footer>
        </>
      ) : (
        <div className="rt-timer-list">
          {active && (
            <div>
              <button
                className="rt-primary"
                disabled={federated && !detail.data}
                onClick={() => {
                  action.clear()
                  setEditor('new')
                }}
              >
                {t('newTimer')}
              </button>
            </div>
          )}
          {federated && active && onOpenOrgTree && tasks.data?.some(task => task.status !== 'ended' && bindings.has(task.id) && bindings.get(task.id)?.scope !== 'team') && (
            <div className="rt-timer-tree-link">
              <small>{t('scheduleDragTreeHint')}</small>
              <button onClick={onOpenOrgTree}>{t('scheduleMoveInOrgTree')}</button>
            </div>
          )}
          {!tasks.data ? <p>{t('loading')}</p> : !tasks.data.length && <p>{t('emptyTimers')}</p>}
          {tasks.data?.map(task => {
            const binding = bindings.get(task.id)
            return (
            <article className="rt-timer-card" key={task.id}>
              <header>
                <h4>{task.title}</h4>
                <span className="rt-timer-status" data-status={task.status}>
                  {t(task.status === 'active' ? 'activeTimer' : task.status === 'paused' ? 'pausedTimer' : 'endedTimer')}
                </span>
              </header>
              <dl className="rt-timer-meta">
                <div><dt>{t('timerRule')}</dt><dd>{cadence(task.timing, t)}</dd></div>
                {task.status === 'active' && <div>
                  <dt>{t('scheduledFor')}</dt>
                  <dd><time dateTime={task.scheduledAt}>{new Date(task.scheduledAt).toLocaleString()}</time></dd>
                </div>}
              </dl>
              {federated && (detail.data && binding ? <ExistingScope
                key={JSON.stringify([binding.scope, binding.ownerSeatId, binding.bindingRevision])}
                team={detail.data} binding={binding} editable={active && task.status !== 'ended'} locked={action}
                refresh={() => { tasks.refresh(); detail.refresh() }}/>
                : <p className="rt-timer-owner">{t(detail.data ? 'unassigned' : 'loading')}</p>)}
              <SchedulePrompt text={task.prompt} />
              {deleting === task.id ? (
                <div className="rt-timer-confirm" role="group" aria-label={t('deleteTimer')}>
                  <p>{t('deleteTimerHint')}</p>
                  <button disabled={action.busy} onClick={() => setDeleting(undefined)}>
                    {t('cancel')}
                  </button>
                  <button className="rt-destructive" disabled={action.busy} onClick={() => apply(task, 'delete')}>
                    {t('deleteTimer')}
                  </button>
                </div>
              ) : (
                <div className="rt-timer-actions">
                  <button onClick={() => setHistory(task)}>{t('timerHistory')}</button>
                  {active && (
                    <>
                      <button
                        disabled={action.busy || (federated && !binding)}
                        onClick={() => {
                          action.clear()
                          setEditor(task)
                        }}
                      >
                        {t('edit')}
                      </button>
                      {task.status !== 'ended' && (
                        <button
                          disabled={action.busy}
                          onClick={() => apply(task, task.status === 'active' ? 'pause' : 'resume')}
                        >
                          {t(task.status === 'active' ? 'pauseTimer' : 'resumeTimer')}
                        </button>
                      )}
                      <button disabled={action.busy} onClick={() => apply(task, 'run')}>
                        {t('runTimer')}
                      </button>
                      <button className="rt-destructive" disabled={action.busy} onClick={() => setDeleting(task.id)}>
                        {t('deleteTimer')}
                      </button>
                    </>
                  )}
                </div>
              )}
            </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
