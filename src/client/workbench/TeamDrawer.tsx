import { IconCloseOutlineRegular, useModalLayer } from '@deepseek-ai/dsh-client-ui-primitives'
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import { useUi, type Seat, type Team } from '../ui.js'
import { paneStyle } from '../PaneDivider.js'
import { BriefPanel, type BriefGuard, type BriefTarget } from './BriefPanel.js'
import { TaskBoard, type useTeamTasks } from './TaskBoard.js'
import { SchedulePanel, useTeamSchedules } from './SchedulePanel.js'

const nativeTabs = ['brief', 'tasks', 'schedules'] as const
const federatedAllTabs = ['charter', 'brief', 'tasks', 'schedules'] as const
const federatedFlatTabs = ['charter', 'tasks', 'schedules'] as const
type Tab = typeof federatedAllTabs[number]
const storageKey = 'dsh-role-team:drawer-tab'
function initialTab(tabs: readonly Tab[]): Tab {
  try {
    const saved = localStorage.getItem(storageKey)
    return tabs.find(tab => tab === saved) ?? tabs[0]
  }
  catch { return tabs[0] }
}

export interface DrawerHandle { requestClose(): void; requestLeave(action: () => void): void }
export const TeamDrawer = forwardRef<DrawerHandle, {
  focusOnOpen?: boolean; mobile?: boolean; team: Team; seats: Seat[]; tasks: ReturnType<typeof useTeamTasks>; width?: number; briefTarget?: BriefTarget; onOpenOrgTree?: () => void; close(): void; onOwner(id: string): void
}>(function TeamDrawer({ focusOnOpen = true, mobile, team, seats, tasks, width, close, onOwner, briefTarget, onOpenOrgTree }, ref) {
  const { t } = useUi()
  const id = useId()
  const engine = team.engine ?? team.run.engine
  const federated = engine === 'federated-roots-v1'
  const fedData = tasks.federation?.data
  const hasGroupBriefScope = (() => {
    if (!federated) return true
    if (!fedData) return true
    const activeSeats = fedData.seats.filter(s => s.status === 'active')
    const managerIds = new Set(activeSeats.map(s => s.parentSeatId).filter((p): p is string => p !== null))
    const hasMiddleManagers = activeSeats.some(s => s.seatId !== fedData.run.leaderSeatId && managerIds.has(s.seatId))
    const hasArchivedBriefs = fedData.briefs.some(b => b.archived && b.text.trim())
    return hasMiddleManagers || hasArchivedBriefs
  })()
  const tabs: readonly Tab[] = !federated ? nativeTabs : hasGroupBriefScope ? federatedAllTabs : federatedFlatTabs
  const [tab, setTab] = useState<Tab>(() => federated && briefTarget
    ? briefTarget.kind === 'charter' || !hasGroupBriefScope ? 'charter' : 'brief'
    : initialTab(tabs))
  const seen = useRef(briefTarget?.seq)
  const [target, setTarget] = useState(briefTarget)
  const guard = useRef<BriefGuard>(null)
  const panel = useRef<HTMLElement>(null)
  const tabList = useRef<HTMLDivElement>(null)
  const available = team.capabilities?.schedules !== false
  const loadSchedules = available && (!federated || tab === 'schedules')
  const schedules = useTeamSchedules(team.run.runId, loadSchedules)
  const scheduleRows = (loadSchedules ? schedules.data : undefined) ?? fedData?.schedules
  const counts = { charter: 0, brief: 0, tasks: tasks.activeCount,
    schedules: available ? scheduleRows?.filter(s => s.status === 'active').length ?? 0 : 0 }

  useEffect(() => {
    if (federated && !hasGroupBriefScope && tab === 'brief') setTab('charter')
  }, [federated, hasGroupBriefScope, tab])

  const leave = useCallback((action: () => void) => guard.current ? guard.current(action) : action(), [])
  const requestClose = useCallback(() => leave(close), [leave, close])
  useModalLayer(panel, !!mobile, requestClose)
  useImperativeHandle(ref, () => ({ requestClose, requestLeave: leave }), [requestClose, leave])
  useEffect(() => {
    if (focusOnOpen) tabList.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({ preventScroll: true })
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

  const select = useCallback((next: Tab, destination?: BriefTarget) => {
    if (next === tab) {
      if (destination) setTarget(destination)
      return
    }
    leave(() => {
      setTarget(destination)
      setTab(next)
      try { localStorage.setItem(storageKey, next) } catch { /* This window uses in-memory state. */ }
      tabList.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true })
    })
  }, [leave, tab])
  useEffect(() => {
    if (!federated || !briefTarget || seen.current === briefTarget.seq) return
    seen.current = briefTarget.seq
    select(briefTarget.kind === 'charter' || !hasGroupBriefScope ? 'charter' : 'brief', briefTarget)
  }, [briefTarget, federated, hasGroupBriefScope, select])

  return <><aside ref={panel} role={mobile ? 'dialog' : undefined} aria-modal={mobile || undefined} className="rt-team-drawer" style={paneStyle(width)} aria-label={t('teamPanel')}>
    <header><div className="rt-segment" role="tablist" data-federated={federated || undefined} aria-label={t('teamPanel')} ref={tabList}>
      {tabs.map((key, i) => <button key={key} role="tab" data-tab={key} id={id + key} aria-controls={id + '-page'} aria-selected={key === tab} tabIndex={key === tab ? 0 : -1}
        onClick={() => select(key)} onKeyDown={e => {
          const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length]
            : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : undefined
          if (next) { e.preventDefault(); select(next) }
        }}>{t(federated && key === 'brief' ? 'groupBriefTab' : `${key}Tab`)}{counts[key] > 0 && <span className="rt-badge">{counts[key]}</span>}</button>)}
    </div><button className="rt-icon" aria-label={t('close')} onClick={requestClose}><IconCloseOutlineRegular size={16}/></button></header>
    <div role="tabpanel" id={id + '-page'} aria-labelledby={id + tab} className="rt-drawer-page" data-page={tab}>
      {(tab === 'charter' || tab === 'brief') && <BriefPanel key={tab} section={tab === 'charter' ? 'charter' : 'group'} run={team.run} engine={engine} federation={tasks.federation} guard={guard} briefTarget={target}/>}
      {tab === 'tasks' && <TaskBoard embedded runId={team.run.runId} active={team.run.status === 'active'} state={tasks} seats={seats} allSeats={team.seats} onOwner={onOwner} close={close}/>}
      {tab === 'schedules' && <SchedulePanel runId={team.run.runId} active={team.run.status === 'active'} available={available} tasks={schedules} federation={tasks.federation} federated={engine === 'federated-roots-v1'} onOpenOrgTree={onOpenOrgTree}/>}
    </div>
  </aside>{mobile && <div aria-hidden="true" className="rt-mobile-mask" onClick={requestClose} />}</>
})
