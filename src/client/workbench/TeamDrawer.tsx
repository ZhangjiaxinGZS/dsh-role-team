import { IconCloseOutlineRegular, useModalLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { useUi, type Seat, type Team } from '../ui.js'
import { paneStyle } from '../PaneDivider.js'
import { BriefPanel, type BriefGuard } from './BriefPanel.js'
import { TaskBoard, type useTeamTasks } from './TaskBoard.js'
import { SchedulePanel, useTeamSchedules } from './SchedulePanel.js'

const tabs = ['brief', 'tasks', 'schedules'] as const
type Tab = typeof tabs[number]
const storageKey = 'dsh-role-team:drawer-tab'
function initialTab(): Tab {
  try {
    const saved = localStorage.getItem(storageKey)
    return tabs.find(tab => tab === saved) ?? 'brief'
  }
  catch { return 'brief' }
}

export interface DrawerHandle { requestClose(): void; requestLeave(action: () => void): void }
export const TeamDrawer = forwardRef<DrawerHandle, {
  mobile?: boolean; team: Team; seats: Seat[]; tasks: ReturnType<typeof useTeamTasks>; width?: number; close(): void; onOwner(id: string): void
}>(function TeamDrawer({ mobile, team, seats, tasks, width, close, onOwner }, ref) {
  const { t } = useUi()
  const id = useId()
  const [tab, setTab] = useState(initialTab)
  const guard = useRef<BriefGuard>(null)
  const panel = useRef<HTMLElement>(null)
  const tabList = useRef<HTMLDivElement>(null)
  const available = team.capabilities?.schedules !== false
  const schedules = useTeamSchedules(team.run.runId, available)
  const counts = { brief: 0, tasks: tasks.grouped[0].length + tasks.grouped[1].length,
    schedules: available ? schedules.data?.filter(s => s.status === 'active').length ?? 0 : 0 }

  const leave = useCallback((action: () => void) => guard.current ? guard.current(action) : action(), [])
  const requestClose = useCallback(() => leave(close), [leave, close])
  useModalLayer(panel, !!mobile, requestClose)
  useImperativeHandle(ref, () => ({ requestClose, requestLeave: leave }), [requestClose, leave])
  useEffect(() => {
    tabList.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus()
  }, [])
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role=dialog]')) {
        e.preventDefault()
        requestClose()
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [requestClose])

  function select(next: Tab) {
    if (next === tab) return
    leave(() => {
      setTab(next)
      try { localStorage.setItem(storageKey, next) } catch { /* This window uses in-memory state. */ }
      tabList.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
    })
  }
  return <><aside ref={panel} role={mobile ? 'dialog' : undefined} aria-modal={mobile || undefined} className="rt-team-drawer" style={paneStyle(width)} aria-label={t('teamPanel')}>
    <header><div className="rt-segment" role="tablist" aria-label={t('teamPanel')} ref={tabList}>
      {tabs.map((key, i) => <button key={key} role="tab" data-tab={key} id={id + key} aria-controls={id + '-page'} aria-selected={key === tab} tabIndex={key === tab ? 0 : -1}
        onClick={() => select(key)} onKeyDown={e => {
          const next = e.key === 'ArrowRight' ? tabs[(i + 1) % 3] : e.key === 'ArrowLeft' ? tabs[(i + 2) % 3]
            : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[2] : undefined
          if (next) { e.preventDefault(); select(next) }
        }}>{t(`${key}Tab`)}{counts[key] > 0 && <span className="rt-badge">{counts[key]}</span>}</button>)}
    </div><button className="rt-icon" aria-label={t('close')} onClick={requestClose}><IconCloseOutlineRegular size={16}/></button></header>
    <div role="tabpanel" id={id + '-page'} aria-labelledby={id + tab} className="rt-drawer-page" data-page={tab}>
      {tab === 'brief' && <BriefPanel run={team.run} guard={guard}/>}
      {tab === 'tasks' && <TaskBoard embedded state={tasks} seats={seats} allSeats={team.seats} onOwner={onOwner} close={close}/>}
      {tab === 'schedules' && <SchedulePanel runId={team.run.runId} active={team.run.status === 'active'} available={available} tasks={schedules}/>}
    </div>
  </aside>{mobile && <div aria-hidden="true" className="rt-mobile-mask" onClick={requestClose} />}</>
})
