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
      const useMinutes = seconds >= 60 && seconds % 60 === 0
      const duration = new Intl.NumberFormat(navigator.language, {
        style: 'unit',
        unit: useMinutes ? 'minute' : 'second',
        unitDisplay: 'long',
      })
      return t(rule.kind) + ' · ' + duration.format(useMinutes ? seconds / 60 : seconds)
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
const isAdvancedKind = (kind: Timing['kind']) => kind === 'cron' || kind === 'rrule'

function SimpleTimingFields({ rule, change }: { rule: Timing; change: (value: Timing) => void }) {
  const { t } = useUi()
  if (rule.kind === 'after' || rule.kind === 'every') {
    const seconds = rule.kind === 'after' ? rule.after_seconds : rule.every_seconds
    const useMinutes = seconds === 0 || (seconds >= 60 && seconds % 60 === 0)
    const minVal = rule.kind === 'after' ? 1 : useMinutes ? 1 : 60
    const displayValue = useMinutes ? (seconds ? seconds / 60 : '') : seconds || ''
    return (
      <label>
        {t(useMinutes ? 'timerMinutes' : 'seconds')}
        <input
          required
          type="number"
          min={minVal}
          value={displayValue}
          onChange={(e) => {
            const raw = Number(e.target.value)
            const nextSeconds = useMinutes ? raw * 60 : raw
            change(
              rule.kind === 'after'
                ? { kind: 'after', after_seconds: nextSeconds }
                : { kind: 'every', every_seconds: nextSeconds },
            )
          }}
        />
      </label>
    )
  }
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
  if (rule.kind !== 'daily' && rule.kind !== 'weekly') return null
  function updateTime(time: string) {
    if (rule.kind === 'daily') change({ kind: 'daily', daily: { ...rule.daily, time } })
    if (rule.kind === 'weekly') change({ kind: 'weekly', weekly: { ...rule.weekly, time } })
  }
  return (
    <>
      <label>
        {t('localTime')}
        <input
          type="time"
          step=".001"
          required
          value={rule.kind === 'daily' ? rule.daily.time : rule.weekly.time}
          onChange={(e) => updateTime(e.target.value)}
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

function AdvancedTimingSection({ rule, change, disabled }: {
  rule: Timing; change: (value: Timing) => void; disabled: boolean
}) {
  const { t } = useUi()
  const advanced = isAdvancedKind(rule.kind)
  const [open, setOpen] = useState(advanced)
  const timeZone = rule.kind === 'cron' ? rule.cron.time_zone
    : rule.kind === 'daily' ? rule.daily.time_zone
    : rule.kind === 'weekly' ? rule.weekly.time_zone
    : undefined
  function updateZone(time_zone: string) {
    if (rule.kind === 'cron') change({ kind: 'cron', cron: { ...rule.cron, time_zone } })
    if (rule.kind === 'daily') change({ kind: 'daily', daily: { ...rule.daily, time_zone } })
    if (rule.kind === 'weekly') change({ kind: 'weekly', weekly: { ...rule.weekly, time_zone } })
  }
  return (
    <details
      className="rt-timer-advanced"
      open={open || advanced}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <span>{t('timerAdvanced')}</span>
        <small>{t('timerAdvancedHint')}</small>
      </summary>
      <div className="rt-timer-advanced-body">
        <div className="rt-timer-advanced-modes" role="group" aria-label={t('timerAdvanced')}>
          {(['cron', 'rrule'] as const).map((k) => (
            <button
              key={k}
              type="button"
              disabled={disabled}
              aria-pressed={rule.kind === k}
              onClick={() => change(defaultRule(k))}
            >
              {t(k)}
            </button>
          ))}
          {advanced && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => change(defaultRule('daily'))}
            >
              {t('timerUseSimple')}
            </button>
          )}
        </div>
        {rule.kind === 'cron' && (
          <label>
            {t('cron')}
            <input
              required
              value={rule.cron.expression}
              onChange={(e) => change({ kind: 'cron', cron: { ...rule.cron, expression: e.target.value } })}
            />
          </label>
        )}
        {rule.kind === 'rrule' && (
          <label>
            {t('rrule')}
            <textarea
              required
              value={rule.rrule}
              onChange={(e) => change({ kind: 'rrule', rrule: e.target.value })}
            />
          </label>
        )}
        {timeZone !== undefined && (
          <label>
            {t('timeZone')}
            <input
              required
              value={timeZone}
              onChange={(e) => updateZone(e.target.value)}
            />
          </label>
        )}
      </div>
    </details>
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

function OwnerSummary({ binding, team }: {
  binding: FederatedTeamDetail['schedules'][number]; team: FederatedTeamDetail
}) {
  const { t } = useUi()
  const savedScope = binding.scope ?? 'seat'
  const name = team.seats.find(s => s.seatId === binding.ownerSeatId)?.displayName ?? binding.ownerSeatId
  const reporting = binding.reportToParent && canReport(team.seats, team.run.leaderSeatId, binding.ownerSeatId)
  return (
    <div className="rt-timer-owner-row">
      <span className="rt-timer-owner">
        {t(savedScope === 'team' ? 'scheduleScopeTeam' : 'scheduleScopeSeat')}
        {' · '}{savedScope === 'team' && t('orgTreeLeaderBadge') + ' · '}{name}
      </span>
      {reporting && <small className="rt-report-badge">{t('scheduleReporting')}</small>}
    </div>
  )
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
  const binding = task && team?.schedules.find(s => s.scheduleId === task.id)
  const savedScope: ScheduleScope | undefined = binding ? (binding.scope ?? 'seat') : undefined
  const [manualScope, setManualScope] = useState<ScheduleScope | undefined>(savedScope)
  const [owner, setOwner] = useState<string | undefined>(binding?.ownerSeatId)
  const scope = manualScope ?? (team ? inferScheduleScope({ title, prompt }) : 'team')
  const ownerSeatId = scope === 'seat' ? (owner ?? binding?.ownerSeatId ?? team?.run.leaderSeatId) : team?.run.leaderSeatId
  const [report, setReport] = useState(binding?.reportToParent ?? task?.reportToParent ?? false)
  const eligible = !!team && canReport(team.seats, team.run.leaderSeatId, ownerSeatId)
  const reportToParent = eligible && report
  const invalidOwner = team && !team.seats.some(s => s.seatId === ownerSeatId && s.status === 'active')
  const editableScope = !!team && (!task || (!!binding && task.status !== 'ended'))
  const simpleKinds: Timing['kind'][] = ['after', 'at', 'daily', 'weekly']
  if (rule.kind === 'every') simpleKinds.push('every')
  const advanced = isAdvancedKind(rule.kind)
  return (
    <form
      className="rt-timer-form"
      onSubmit={(e) => {
        e.preventDefault()
        void locked.run(async () => {
          if (task) {
            const scopeChanged = !!binding && task.status !== 'ended' && (
              scope !== (binding.scope ?? 'seat') || ownerSeatId !== binding.ownerSeatId
            )
            const contentChanged =
              title !== task.title ||
              prompt !== task.prompt ||
              JSON.stringify(rule) !== JSON.stringify(task.timing) ||
              (!scopeChanged && !!team && reportToParent !== (binding?.reportToParent ?? task.reportToParent ?? false))
            let expectedUpdatedAt = task.updatedAt
            if (scopeChanged && binding && ownerSeatId) {
              await call('updateTeamScheduleScope', {
                runId,
                scheduleId: binding.scheduleId,
                scope,
                ownerSeatId,
                reportToParent,
              })
              if (contentChanged) {
                const latest = (await call('teamSchedules', { runId })).find((row) => row.id === task.id)
                if (latest) expectedUpdatedAt = latest.updatedAt
              }
            }
            if (contentChanged) {
              await call('changeTeamSchedule', {
                runId,
                id: task.id,
                expectedUpdatedAt,
                action: 'update',
                ...(team && !scopeChanged && { reportToParent }),
                title,
                prompt,
                ...(JSON.stringify(rule) !== JSON.stringify(task.timing) && { timing: rule }),
              })
            }
          } else {
            await call('createTeamSchedule', { runId, title, prompt, timing: rule, ...(team && { scope, ownerSeatId, reportToParent }) })
          }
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
      {!advanced && (
        <label>
          {t('timerRule')}
          <select
            value={rule.kind}
            onChange={(e) => setRule(defaultRule(e.target.value as Timing['kind']))}
          >
            {simpleKinds.map((k) => (
              <option key={k} value={k}>
                {t(k)}
              </option>
            ))}
          </select>
        </label>
      )}
      <SimpleTimingFields rule={rule} change={setRule} />
      {editableScope && <>
        <ScopeFields scope={scope} ownerSeatId={ownerSeatId ?? ''} team={team} disabled={locked.busy}
          changeScope={setManualScope} changeOwner={id => { setOwner(id); setManualScope('seat') }}/>
        {!task && !manualScope && <small>{t('scheduleScopeAutoHint')}</small>}
      </>}
      {eligible && <ReportOption checked={report} change={setReport} disabled={locked.busy} />}
      <AdvancedTimingSection rule={rule} change={setRule} disabled={locked.busy} />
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
      const twoLines = 2 * parseFloat(getComputedStyle(element).lineHeight)
      const overflow = element.scrollHeight > Math.ceil(twoLines)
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

export function SchedulePanel({ runId, active, tasks, available = true, federated = false, federation }: {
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
            <div className="rt-timer-toolbar">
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
              {federated && (detail.data && binding
                ? <OwnerSummary team={detail.data} binding={binding} />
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
