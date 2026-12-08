import { useMobileStack } from '../mobile.js'
import { delegationTemplate } from '../../shared/policy.js'
import type { LeaderPolicy } from '../../shared/index.js'
import { useTeamTasks, TeamPreview } from './TaskBoard.js'
import { TeamDrawer, type DrawerHandle } from './TeamDrawer.js'
import { PaneDivider, paneStyle, usePaneWidths } from '../PaneDivider.js'
import { onWorkspaceTeamOpen, useNavigation } from '../navigation.js'
import {
  IconChevronRightOutlineRegular,
  IconEditOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPlusOutlineRegular,
  Modal as NativeModal,
  Tooltip,
  HoverCard,
  Menu,
  MenuItemButton,
  IconChevronDownOutlineRegular,
  IconEllipsisOutlineRegular,
  IconSettingsOutlineRegular,
  IconFlatListOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useActivity, useReadReceipt } from './activity.js'
import { ActivityLabel } from './ActivityLabel.js'
import { Fragment, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { SessionCache } from './session-cache.js'
import { MissingRoleError, type TeamLaunch, type TeamRestore } from '../coach-roundtrip.js'
import { SeatNameModal } from './SeatNameModal.js'
import { SeatCoachModal } from './SeatCoachModal.js'
import {
  MoreMenu,
  Modal,
  Notice,
  useAction,
  useLoad,
  CopyButton,
  useUi,
  type Team,
  type Seat,
  type Run,
} from '../ui.js'
import { TeamSetup, type RoleChoice } from '../team-setup/TeamSetup.js'
import { SessionPane, sessionTarget } from './SessionPane.js'

export function Workbench({
  roles, mobile = false, onLibrary,
  onCoachSeat,
  restore,
  onRestoreHandled,
}: {
  roles: RoleChoice[]
  mobile?: boolean
  onLibrary?: () => void
  onCoachSeat?: (launch: TeamLaunch) => Promise<void>
  restore?: TeamRestore
  onRestoreHandled?: (token: number) => void
}) {
  const { call, t } = useUi(),
    runs = useLoad('runs', () => call('listTeams', { includeMemberCounts: true }), 5000)
  const [selected, setSelected] = useNavigation('team'),
    [setup, setSetup] = useState(false)
  const [collapsed, setCollapsed] = useState(false),
    [confirm, setConfirm] = useState<{ run: Run; method: 'archiveTeam' | 'deleteTeam' }>(),
    [renaming, setRenaming] = useState<Run>(),
    [copying, setCopying] = useState<{ run: Run; team?: Team; loading: boolean; error: string }>(),
    [restoreNotice, setRestoreNotice] = useState('')
  const copySeq = useRef(0)
  useEffect(() => () => { copySeq.current += 1 }, [])
  const startCopy = (run: Run) => {
    const seq = ++copySeq.current
    setCopying({ run, loading: true, error: '' })
    void call('getTeam', { runId: run.runId }).then(
      (team) => {
        if (copySeq.current !== seq) return
        setCopying({ run, team, loading: false, error: '' })
      },
      () => {
        if (copySeq.current !== seq) return
        setCopying({ run, loading: false, error: t('copyTeamLoadFailed') })
      },
    )
  }
  const closeCopy = () => {
    copySeq.current += 1
    setCopying(undefined)
  }
  const archiveId = confirm?.method === 'archiveTeam' ? confirm.run.runId : ''
  const impact = useLoad(archiveId, () => archiveId ? call('teamArchiveImpact', { runId: archiveId }) : Promise.resolve(0), archiveId ? 2500 : 0)
  const action = useAction()
  const list = runs.data ?? [],
    active = list.filter((r) => r.status === 'active')
  const archive = useRef<HTMLDetailsElement>(null)
  useEffect(() => onWorkspaceTeamOpen(runId => {
    setCollapsed(false)
    if (archive.current && runs.data?.some(r => r.runId === runId && r.status === 'archived'))
      archive.current.open = true
  }), [runs.data])
  const id = selected === '' ? undefined : list.find((r) => r.runId === selected)?.runId ?? active[0]?.runId
  const { listScreen, setScreen } = useMobileStack(mobile, 'team', !!id)
  const selectedRow = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView?.({ block: 'nearest' })
  }, [id, collapsed])
  useEffect(() => {
    if (!restore || !runs.data) return
    if (!runs.data.some((r) => r.runId === restore.runId)) {
      setRestoreNotice(t('coachTeamDeleted').replace('{title}', () => restore.runTitle))
      onRestoreHandled?.(restore.token)
    }
  }, [restore, runs.data, onRestoreHandled, t])
  const toggle = (
    <button
      className="rt-icon"
      title={t(collapsed ? 'expandTeams' : 'collapseTeams')}
      aria-label={t(collapsed ? 'expandTeams' : 'collapseTeams')}
      aria-expanded={!collapsed}
      onClick={() => setCollapsed(!collapsed)}
    >
      <IconPanelLeftOutlineRegular size={16} />
    </button>
  )
  const listSize = usePaneWidths('teams.list')
  const teamRow = (r: (typeof list)[number]) => {
    const method = r.status === 'active' ? 'archiveTeam' : 'deleteTeam'
    const select = () => {
      setRestoreNotice('')
      setSelected(r.runId)
      if (mobile) setScreen('team')
    }
    const label = <ActivityLabel title={r.title} ids={r.memberSessionIds ?? []} leader={r.rootSessionId} />
    return (
      <MoreMenu key={r.runId} name={r.title} actions={{
        renameTeam: () => setRenaming(r),
        copyTeamLineup: () => startCopy(r),
        [method]: () => { action.clear(); setConfirm({ run: r, method }) },
      }}>
        {mobile ? <button className="rt-mobile-team-card" onClick={select}>
          {label}
          <small>{[t(r.status === 'active' ? 'active' : 'archive'), t('members') + ' · ' + (r.memberCount ?? r.memberSessionIds?.length ?? '—'),
            r.workspaceCwd?.split(/[\\/]/).filter(Boolean).at(-1)].filter(Boolean).join(' · ')}</small>
          <IconChevronRightOutlineRegular size={16} />
        </button> : <HoverCard openDelayMs={350} anchor={<button ref={id === r.runId ? selectedRow : undefined} className="rt-team-select" title={r.title}
          aria-current={id === r.runId ? 'page' : undefined} onClick={select}>
          {label}
        </button>} content={<TeamPreview run={r} />} />}
        {!mobile && r.memberCount !== undefined && <small title={t('members')} className="rt-member-count">{r.memberCount}</small>}
      </MoreMenu>
    )
  }
  return (
    <section className="rt-work">
      {(mobile ? listScreen : !collapsed) && (
        <aside style={paneStyle(listSize.widths.list)} className="rt-team-list rt-list" aria-label={t('teamsList')}>
          <header>
            <h3>{t('teamsList')}</h3>
            <button
              className="rt-icon"
              title={t('newTeam')}
              aria-label={t('newTeam')}
              onClick={() => setSetup(true)}
            >
              <IconPlusOutlineRegular size={16} />{mobile && t('newTeam')}
            </button>
          </header>
          {mobile && <Notice>{runs.error || restoreNotice}</Notice>}
          {mobile && !active.length && <p>{t(runs.data ? 'emptyTeams' : 'loading')}</p>}
          {active.map(teamRow)}
          {list.some((r) => r.status === 'archived') && (
            <details ref={archive} open={list.some(r => r.runId === selected && r.status === 'archived') || undefined}>
              <summary>
                <IconChevronRightOutlineRegular size={14} />
                {t('archive')}
              </summary>
              {list.filter((r) => r.status === 'archived').map(teamRow)}
            </details>
          )}
        </aside>
      )}
      {!mobile && !collapsed && <PaneDivider label={t('teamsList')} kind="list" pane="list" resize={listSize.resize} />}
      {!listScreen && <div className="rt-board">
        <Notice>{runs.error || restoreNotice}</Notice>
        {id ? (
          <TeamBoard
            key={id}
            run={list.find(r => r.runId === id)!}
            roles={roles}
            mobile={mobile} onBack={() => setScreen('list')} onLibrary={onLibrary}
            toggle={toggle}
            onMembersChanged={runs.refresh}
            onCoachSeat={onCoachSeat}
            restore={restore?.runId === id ? restore : undefined}
            onRestoreHandled={onRestoreHandled}
          />
        ) : (
          <>
            <div className="rt-controls">{mobile ? <button onClick={() => setScreen('list')}>{t('back')}</button> : toggle}</div>
            <div className="rt-empty">
              <h2>{t(!runs.data ? 'loading' : active.length ? 'selectTeam' : 'emptyTeams')}</h2>
              <button className="rt-primary" onClick={() => setSetup(true)}>
                {t('newTeam')}
              </button>
            </div>
          </>
        )}
      </div>}
      {renaming && <TeamNameForm run={renaming} refresh={runs.refresh} close={() => setRenaming(undefined)} />}
      {confirm && (
        <Modal title={t(confirm.method)} close={() => setConfirm(undefined)} locked={action.busy}>
          <p>{confirm.run.title} · {t(confirm.method === 'deleteTeam' ? 'deleteTeamHint' : 'archiveTeamHint')}</p>
          {archiveId && <p>{impact.data === undefined ? t('loading') : t('archiveTimers').replace('{n}', String(impact.data))}</p>}
          <Notice>{action.error || impact.error}</Notice>
          <footer>
            <button data-modal-autofocus disabled={action.busy} onClick={() => setConfirm(undefined)}>
              {t('cancel')}
            </button>
            <button
              disabled={action.busy || (!!archiveId && (impact.data === undefined || !!impact.error))}
              onClick={() =>
                action.run(async () => {
                  if (confirm.method === 'archiveTeam') await call('archiveTeam', { runId: confirm.run.runId, expectedActiveSchedules: impact.data })
                  else await call('deleteTeam', { runId: confirm.run.runId })
                  if (id === confirm.run.runId) {
                    const next = confirm.method === 'archiveTeam' && active.find((r) => r.runId !== id)
                    setSelected(next ? next.runId : '')
                  }
                  setConfirm(undefined)
                  runs.refresh()
                })
              }
            >
              {t(confirm.method)}
            </button>
          </footer>
        </Modal>
      )}
      {setup && (
        <TeamSetup
          roles={roles}
          close={() => setSetup(false)}
          onDone={(r) => {
            setSelected(r.runId)
            if (mobile) setScreen('team')
            runs.refresh()
            setSetup(false)
          }}
        />
      )}
      {copying && (
        copying.team ? (
          <TeamSetup
            key={copying.team.run.runId}
            roles={roles}
            source={copying.team}
            close={closeCopy}
            onDone={(r) => {
              setSelected(r.runId)
              runs.refresh()
              closeCopy()
            }}
          />
        ) : (
          <Modal title={t('copyTeamTitle')} close={closeCopy}>
            {copying.loading ? <p>{t('loading')}</p> : <Notice>{copying.error}</Notice>}
            <footer>
              <button type="button" onClick={closeCopy}>
                {t('close')}
              </button>
              {!copying.loading && (
                <button type="button" className="rt-primary" onClick={() => startCopy(copying.run)}>
                  {t('retry')}
                </button>
              )}
            </footer>
          </Modal>
        )
      )}
    </section>
  )
}
// Every column spans the board height, so visible width also ranks visible area.
function dominantSeat(board: HTMLElement) {
  const columns = board.querySelectorAll<HTMLElement>(':scope > [data-seat]')
  if (!columns.length || board.scrollWidth <= board.clientWidth) return
  if (board.scrollLeft >= board.scrollWidth - board.clientWidth - 1) return columns[columns.length - 1].dataset.seat
  if (board.scrollLeft <= 1) return columns[0].dataset.seat
  const left = board.getBoundingClientRect().left + board.clientLeft
  const right = left + board.clientWidth
  let winner: string | undefined, bestWidth = 0, bestDistance = Infinity
  for (const col of Array.from(columns)) {
    const rect = col.getBoundingClientRect()
    const width = Math.min(right, rect.right) - Math.max(left, rect.left)
    const distance = Math.abs(rect.left + rect.right - left - right)
    if (width > 0 && (width > bestWidth || (width === bestWidth && distance < bestDistance))) {
      winner = col.dataset.seat
      bestWidth = width
      bestDistance = distance
    }
  }
  return winner
}

function TeamBoard({ run, roles, toggle, mobile, onBack, onLibrary, onMembersChanged, onCoachSeat, restore, onRestoreHandled }: {
  run: Run
  roles: RoleChoice[]
  mobile: boolean
  onBack(): void
  onLibrary?: () => void
  toggle: React.ReactNode
  onMembersChanged: () => void
  onCoachSeat?: (launch: TeamLaunch) => Promise<void>
  restore?: TeamRestore
  onRestoreHandled?: (token: number) => void
}) {
  const id = run.runId
  const tasks = useTeamTasks(run)
  const activeTaskCount = tasks.grouped[0].length + tasks.grouped[1].length
  const { call, t } = useUi(),
    team = useLoad(id, () => call('getTeam', { runId: id }), 2500)
  const [layout, setLayout] = useNavigation('layout'),
    [focus, setFocus] = useState(() => restore?.seatId ?? ''),
    [add, setAdd] = useState(false)
  const single = mobile || layout === 'focus'
  const [drawerOpen, showDrawer] = useState(() => restore?.drawerOpen ?? false)
  const taskButton = useRef<HTMLButtonElement>(null)
  const drawer = useRef<DrawerHandle>(null)
  const [settings, showSettings] = useState(false)
  const board = useRef<HTMLDivElement>(null)
  const [reset, setReset] = useState<Seat>()
  const [remove, setRemove] = useState<Seat>()
  const [editing, setEditing] = useState<{ seat: Seat; action: 'renameSeat' | 'promoteSeat' }>()
  const [coach, setCoach] = useState<Seat>()
  const [coachError, setCoachError] = useState('')
  const sessions = useContext(SessionCache)
  const focusGesture = useRef(false)
  useLayoutEffect(() => {
    let timer: number
    const markGesture = (event: KeyboardEvent | PointerEvent) => {
      if (event instanceof KeyboardEvent ? event.key !== 'Tab' : !board.current?.contains(event.target as Node)) return
      focusGesture.current = true
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { focusGesture.current = false }, 0)
    }
    window.addEventListener('keydown', markGesture, true)
    window.addEventListener('pointerdown', markGesture, true)
    return () => {
      window.removeEventListener('keydown', markGesture, true)
      window.removeEventListener('pointerdown', markGesture, true)
      window.clearTimeout(timer)
    }
  }, [])
  const scrollLock = useRef<number>()
  function releaseLock() {
    window.clearTimeout(scrollLock.current)
    scrollLock.current = undefined
  }
  function keepSelection() {
    releaseLock()
    scrollLock.current = window.setTimeout(releaseLock, 180)
  }
  useLayoutEffect(() => releaseLock, [])
  // Returning from a single chat should show the same seat in the wider layout.
  useLayoutEffect(() => {
    const col = Array.from(board.current?.children ?? []).find(el => el.getAttribute('data-seat') === focus)
    if (!single && col) {
      keepSelection()
      col.scrollIntoView?.({ block: 'nearest', inline: 'start', behavior: 'instant' })
    }
  }, [single])
  const defaults = usePaneWidths('workbench')
  const width = Math.min(960, Math.max(320, defaults.widths.column ?? 480))
  const columns = usePaneWidths('team.' + id + '.members')
  const loaded = team.data
  const visibleSeats = loaded
    ? loaded.seats.filter((s) => s.status !== 'archived' || loaded.run.status !== 'active')
    : []
  const viewedId = visibleSeats.some(s => s.seatId === focus) ? focus : loaded?.run.leaderSeatId
  const viewed = visibleSeats.find(s => s.seatId === viewedId)
  useReadReceipt(loaded?.run.status === 'active' ? viewed?.currentSessionId : undefined)
  useLayoutEffect(() => {
    if (!restore || !loaded) return
    const nextSeat = visibleSeats.some((s) => s.seatId === restore.seatId) ? restore.seatId : loaded.run.leaderSeatId
    setFocus(nextSeat)
    showDrawer(restore.drawerOpen)
    if (restore.layout !== layout) setLayout(restore.layout)
    if (restore.layout !== 'focus') {
      const col = Array.from(board.current?.children ?? []).find((el) => el.getAttribute('data-seat') === nextSeat)
      if (col) {
        keepSelection()
        col.scrollIntoView?.({ block: 'nearest', inline: 'start', behavior: 'instant' })
      }
    }
    onRestoreHandled?.(restore.token)
  }, [restore, loaded])
  if (!team.data)
    return (
      <div className="rt-pane-status">
        {mobile && <button onClick={onBack}>{t('teamsList')}</button>}
        {team.error ? (
          <>
            <Notice>{team.error}</Notice>
            <button onClick={team.refresh}>{t('retry')}</button>
          </>
        ) : (
          t('loading')
        )}
      </div>
    )
  const data = team.data,
    active = data.run.status === 'active',
    seats = data.seats.filter((s) => s.status !== 'archived' || !active),
    target = seats.some(s => s.seatId === focus) ? focus : data.run.leaderSeatId
  const selected = seats.find(s => s.seatId === target)
  const canCoachSeat = (_seat: Seat) => Boolean(onCoachSeat)
  const hasRoleInLibrary = (seat: Seat) => roles.some((r) => r.id === seat.roleId)
  const canResetSeat = (seat: Seat) => active && seat.status === 'active' && !seat.joining &&
    seats.some(s => s.seatId === seat.parentSeatId) && !seats.some(s => s.parentSeatId === seat.seatId && s.status !== 'archived')
  const canRemoveSeat = (seat: Seat) => active && seat.status === 'active' && !seat.joining && seat.parentSeatId !== null
  async function performCoachLaunch(payload: TeamLaunch) {
    if (!onCoachSeat) return
    setCoachError('')
    try {
      await onCoachSeat(payload)
      setCoach(undefined)
    } catch (error) {
      if (error instanceof MissingRoleError) {
        setCoach(undefined)
        setCoachError(error.message)
        return
      }
      throw error
    }
  }
  async function handleCoachLaunch(payload: TeamLaunch) {
    if (!drawer.current) return performCoachLaunch(payload)
    let inSyncCall = true
    let syncPromise: Promise<void> | undefined
    drawer.current.requestLeave(() => {
      if (inSyncCall) {
        syncPromise = performCoachLaunch(payload)
      } else {
        void performCoachLaunch(payload).catch((error) => {
          setCoachError(error instanceof Error ? error.message : String(error))
        })
      }
    })
    inSyncCall = false
    if (syncPromise) return syncPromise
    setCoach(undefined)
  }
  function pickSeat(seatId: string) {
    setFocus(seatId)
    if (single) return
    keepSelection()
    const container = board.current
    const item = Array.from(container?.children ?? []).find(el => el.getAttribute('data-seat') === seatId)
    item?.scrollIntoView?.({
      block: 'nearest', inline: 'start',
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    })
  }
  function modelTrigger() {
    const column = board.current?.querySelector<HTMLElement>('.rt-column')
    if (column?.dataset.seat !== target) return
    return column.querySelector<HTMLButtonElement>(
      '[data-member-model] button[aria-haspopup="menu"]:not(:disabled), [data-slot="conversation.input.model"] button[aria-haspopup="menu"]:not(:disabled)',
    )
  }
  function changeWidth(value: number | null) {
    defaults.resize({ column: value }, true)
    const overrides = Object.keys(columns.widths)
    if (overrides.length) columns.resize(Object.fromEntries(overrides.map(key => [key, null])), true)
  }
  return (
    <>
      <Notice>{team.error || coachError}</Notice>
      {!mobile && <header className="rt-controls">
        <div className="rt-team-navigation">
          {toggle}
          <strong title={run.title}>{run.title}</strong>
          <div className="rt-segment">
            {(['columns', 'focus'] as const).map(k => (
              <button aria-pressed={layout === k} key={k} onClick={() => setLayout(k)}>
                {t(k)}
              </button>
            ))}
          </div>
        </div>
        <button aria-label={t('addMember')} title={t('addMember')} className="rt-add-member" disabled={!active} onClick={() => setAdd(true)}>
          <IconPlusOutlineRegular size={14} /><span>{t('addMember')}</span>
        </button>
        <Tooltip label={t('teamPanelHint')} side="bottom" portal>
          <button ref={taskButton} className="rt-drawer-toggle" aria-label={t('teamPanel')}
            aria-expanded={drawerOpen} onClick={() => drawerOpen ? drawer.current?.requestClose() : showDrawer(true)}>
            <IconFlatListOutlineRegular size={16} />
            <span className="rt-drawer-label">{t('teamPanel')}</span>
            {activeTaskCount > 0 && <span className="rt-badge">{activeTaskCount}</span>}
          </button>
        </Tooltip>
        <button className="rt-icon" title={t('boardSettings')} aria-label={t('boardSettings')} onClick={() => showSettings(true)}>
          <IconSettingsOutlineRegular size={16} />
        </button>
      </header>}
      <MemberBar mobile={mobile ? { onBack, onLibrary, modelTrigger, onPanel: () => showDrawer(true),
        onSettings: () => showSettings(true), onAdd: () => setAdd(true), taskButton, activeTaskCount } : undefined} seats={seats} active={active} target={target} selected={selected} pickSeat={pickSeat}
        canCoach={canCoachSeat} hasRole={hasRoleInLibrary} canReset={canResetSeat} canRemove={canRemoveSeat}
        onCoach={(seat) => {
          setCoachError('')
          if (!hasRoleInLibrary(seat)) {
            setCoachError(t('coachRoleMissing'))
            return
          }
          setCoach(seat)
        }}
        onRename={seat => setEditing({ seat, action: 'renameSeat' })}
        onPromote={seat => {
          const show = () => setEditing({ seat, action: 'promoteSeat' })
          if (drawer.current) drawer.current.requestLeave(show)
          else show()
        }}
        onReset={setReset} onRemove={setRemove} />
      {editing && <SeatNameModal {...editing} roles={roles} close={() => setEditing(undefined)} done={async updated => {
        setEditing(undefined)
        team.refresh()
        if (!updated.roleId) return
        await performCoachLaunch({ mode: 'promotion', runTitle: run.title, runId: run.runId, seatId: updated.seatId,
          seatName: updated.displayName, roleId: updated.roleId, layout, drawerOpen }).catch(e => setCoachError(String(e)))
      }} />}
      {coach?.roleId && <SeatCoachModal run={data.run} seat={{ ...coach, roleId: coach.roleId }} layout={layout} drawerOpen={drawerOpen}
        close={() => setCoach(undefined)} launch={handleCoachLaunch} />}
      {reset && <SeatResetModal seat={reset} close={() => setReset(undefined)} done={() => {
        setReset(undefined)
        team.refresh()
      }} />}
      {remove && <SeatRemoveModal runId={data.run.runId} seat={remove} close={() => setRemove(undefined)} done={() => {
        const removed = remove
        setRemove(undefined)
        sessions?.forget('seat/' + removed.seatId, removed.currentSessionId)
        if (target === removed.seatId) {
          const idx = seats.findIndex(s => s.seatId === removed.seatId)
          const remaining = seats.filter(s => s.seatId !== removed.seatId)
          const next = remaining[idx] ?? remaining[idx - 1] ?? remaining.find(s => s.seatId === data.run.leaderSeatId)
          setFocus(next?.seatId ?? data.run.leaderSeatId)
        }
        team.refresh()
        onMembersChanged()
      }} />}
      {settings && <Modal title={t('boardSettings')} close={() => showSettings(false)}>
        <div className="rt-team-identity">
          <TeamNameForm run={run} refresh={onMembersChanged} />
          <WorkspacePathField path={data.run.workspaceCwd} />
        </div>
        {!mobile && <div className="rt-width-settings">
          <label htmlFor="rt-column-width">{t('columnWidth')} <output htmlFor="rt-column-width">{width} px</output></label>
          <input id="rt-column-width" type="range" min={320} max={960} step={10} value={width}
            onChange={e => changeWidth(e.currentTarget.valueAsNumber)} />
          <div className="rt-row">
            {([[360, 'compactWidth'], [480, 'comfortableWidth'], [640, 'wideWidth']] as const).map(([px, key]) =>
              <button key={key} aria-pressed={width === px} onClick={() => changeWidth(px)}>{t(key)}</button>)}
            <button onClick={() => changeWidth(null)}>{t('restoreWidth')}</button>
          </div>
        </div>}
        <LeaderPolicySettings key={data.run.runId} run={data.run} refresh={team.refresh} />
      </Modal>}
      <div className="rt-floor">
        <div ref={board} className={'rt-columns' + (single ? ' rt-single' : '')}
          onPointerDownCapture={releaseLock} onWheelCapture={releaseLock} onTouchMoveCapture={releaseLock} onKeyDownCapture={releaseLock}
          onScroll={e => {
            if (single) return
            if (scrollLock.current !== undefined) return keepSelection()
            const id = dominantSeat(e.currentTarget)
            if (id) setFocus(id)
          }}
          style={{
            '--rt-column-width': defaults.widths.column ? width + 'px' : undefined,
            '--rt-count': Math.max(1, seats.length),
          } as React.CSSProperties}>
          {seats
            .filter((s) => !single || s.seatId === target)
            .map((s, index) => (
              <Fragment key={s.seatId}>
                {!single && index > 0 && (
                  <PaneDivider kind="members" label={seats[index - 1].displayName + ' / ' + s.displayName}
                    pane={seats[index - 1].seatId} neighbor={s.seatId} resize={columns.resize} />
                )}
                <MemberColumn
                  width={columns.widths[s.seatId]}
                  seat={s}
                  team={data}
                  refresh={team.refresh}
                  single={single}
                  onReset={() => setReset(s)}
                  onActivate={event => {
                    if (single || !event.currentTarget.contains(event.target as Node)) return
                    const editor = event.target as HTMLElement
                    // Native composers take focus on mount and unlock, even offscreen.
                    // Keep those calls from switching the active chat or its typing destination.
                    if (event.type === 'focus' && editor.matches('[data-composer-input]') && !focusGesture.current) {
                      if (s.seatId === target) return
                      const prior = (event as React.FocusEvent).relatedTarget
                      const priorSeat = prior instanceof Element && prior.closest<HTMLElement>('.rt-column')?.dataset.seat
                      if (prior instanceof HTMLElement && prior.isConnected && (!priorSeat || priorSeat === target))
                        prior.focus({ preventScroll: true })
                      else editor.blur()
                      return
                    }
                    board.current?.scrollTo?.({ left: board.current.scrollLeft, behavior: 'instant' })
                    keepSelection()
                    setFocus(s.seatId)
                  }}
                />
              </Fragment>
            ))}
        </div>
        {drawerOpen && <>
          {!mobile && <PaneDivider kind="drawer" label={t('teamPanel')} pane="drawer" resize={defaults.resize} />}
          <TeamDrawer mobile={mobile} ref={drawer} team={data} seats={seats} tasks={tasks} width={defaults.widths.drawer}
            close={() => { showDrawer(false); taskButton.current?.focus() }}
            onOwner={id => { setFocus(id); if (!mobile) setLayout('focus'); showDrawer(false); taskButton.current?.focus() }} />
        </>}
      </div>
      {add && (
        <TeamSetup
          team={data}
          roles={roles}
          close={() => setAdd(false)}
          onDone={() => {
            setAdd(false)
            team.refresh()
            onMembersChanged()
          }}
        />
      )}
    </>
  )
}
function MemberBar({ mobile, seats, active, target, selected, pickSeat, canCoach, hasRole, canReset, canRemove, onCoach, onRename, onPromote, onReset, onRemove }: {
  mobile?: {
    onBack(): void; onLibrary?: () => void; onPanel(): void; onSettings(): void; onAdd(): void
    modelTrigger(): HTMLButtonElement | undefined | null
    taskButton: React.RefObject<HTMLButtonElement>; activeTaskCount: number
  }
  selected?: Seat
  canCoach: (seat: Seat) => boolean
  hasRole: (seat: Seat) => boolean
  canReset: (seat: Seat) => boolean
  canRemove: (seat: Seat) => boolean
  onRename: (seat: Seat) => void
  onPromote: (seat: Seat) => void
  onCoach: (seat: Seat) => void
  onReset: (seat: Seat) => void
  onRemove: (seat: Seat) => void
  seats: Seat[]; active: boolean; target: string; pickSeat: (id: string) => void
}) {
  const { t, preview } = useUi()
  const chips = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const row = useRef<HTMLElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [picker, showPicker] = useState(false)
  const [seatMenuSeatId, setSeatMenuSeatId] = useState<string>()
  const [contextMenu, setContextMenu] = useState<{ seatId: string; point: { x: number; y: number }; trigger: HTMLElement }>()
  const canEditTemporary = (seat: Seat) => seat.roleId === null &&
    (!active || (seat.status === 'active' && !seat.joining && !seat.removing))
  const hasSeatActions = (seat: Seat) => canEditTemporary(seat) || (seat.roleId !== null && canCoach(seat) && hasRole(seat)) ||
    canReset(seat) || canRemove(seat)
  const openSeatId = seatMenuSeatId ?? contextMenu?.seatId
  const menuSeat = seats.find(s => s.seatId === openSeatId && hasSeatActions(s))
  useEffect(() => {
    if (openSeatId && !menuSeat && !(mobile && seats.some(s => s.seatId === openSeatId))) {
      setSeatMenuSeatId(undefined)
      setContextMenu(undefined)
    }
  }, [openSeatId, menuSeat, mobile, seats])
  function renderSeatMenuItems(seat: Seat, close: () => void) {
    const temporary = seat.roleId === null
    const editable = canEditTemporary(seat)
    const showCoach = !temporary && canCoach(seat)
    const roleMissing = showCoach && !hasRole(seat)
    const showReset = canReset(seat)
    const showRemove = canRemove(seat)
    return <>
      {editable && active && <MenuItemButton onSelect={() => { close(); onRename(seat) }}>{t('renameSeat')}</MenuItemButton>}
      {editable && <MenuItemButton onSelect={() => { close(); onPromote(seat) }}>{t('promoteSeat')}</MenuItemButton>}
      {showCoach && (
        <MenuItemButton
          icon={<IconEditOutlineRegular size={16} />}
          disabled={roleMissing}
          disabledReason={roleMissing ? t('coachRoleDeleted') : undefined}
          onSelect={() => { close(); onCoach(seat) }}
        >
          {t('coachInLibrary')}
        </MenuItemButton>
      )}
      {showReset && (
        <MenuItemButton
          icon={<IconRefreshOutlineRegular size={16} />}
          onSelect={() => { close(); onReset(seat) }}
        >
          {t('resetSession')}
        </MenuItemButton>
      )}
      {showRemove && (
        <MenuItemButton
          icon={<IconTrashOutlineRegular size={16} />}
          danger
          separatorBefore={showCoach || showReset}
          onSelect={() => { close(); onRemove(seat) }}
        >
          {t('removeMember')}
        </MenuItemButton>
      )}
    </>
  }
  const ellipsisSeat = seatMenuSeatId ? menuSeat : undefined
  const buttonSeat = ellipsisSeat ?? selected
  const hasMenu = !!buttonSeat && hasSeatActions(buttonSeat)
  useLayoutEffect(() => {
    if (mobile) return
    const strip = chips.current!, content = track.current!, bar = row.current!
    const edges = () => {
      strip.toggleAttribute('data-before', strip.scrollLeft > 1)
      strip.toggleAttribute('data-after', strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1)
    }
    const measure = () => {
      // Compare against the whole row so the menu cannot cause its own overflow.
      const exceeds = content.scrollWidth > bar.clientWidth - (menuButton.current?.offsetWidth ?? 0)
      setOverflow(exceeds)
      if (!exceeds) showPicker(false)
      edges()
    }
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1
      const before = strip.scrollLeft
      strip.scrollLeft += event.deltaY * unit
      if (strip.scrollLeft !== before) event.preventDefault()
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    for (const element of [bar, strip, content]) observer?.observe(element)
    strip.addEventListener('scroll', edges)
    strip.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer?.disconnect()
      strip.removeEventListener('scroll', edges)
      strip.removeEventListener('wheel', wheel)
    }
  }, [hasMenu, !!mobile])
  useLayoutEffect(() => {
    track.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [target, overflow, hasMenu])
  function select(id: string) {
    showPicker(false)
    setSeatMenuSeatId(undefined)
    pickSeat(id)
  }
  const menuLabel = buttonSeat ? t('moreActions') + ' · ' + buttonSeat.displayName : ''
  if (mobile) return <header className="rt-mobile-nav">
    <button className="rt-icon" aria-label={t('teamsList')} onClick={mobile.onBack}>←</button>
    <button className="rt-seat-switch" aria-label={t('switchSeat') + (selected ? ' · ' + selected.displayName : '')} aria-haspopup="dialog" aria-expanded={picker}
      onClick={() => showPicker(true)}>
      {selected && <SeatLabel seat={selected} active={active} />}<IconChevronDownOutlineRegular size={14} />
    </button>
    <button className="rt-icon rt-mobile-tasks" ref={mobile.taskButton} title={t('teamPanel')} aria-label={t('teamPanel')}
      aria-haspopup="dialog" onClick={mobile.onPanel}>
      <IconFlatListOutlineRegular size={18} />{mobile.activeTaskCount > 0 && <small>{mobile.activeTaskCount}</small>}
    </button>
    <Menu open={!!seatMenuSeatId} portal autoFocus align="end" onClose={() => setSeatMenuSeatId(undefined)}
      anchor={<button className="rt-icon" aria-label={t('moreActions')} aria-haspopup="menu" aria-expanded={!!seatMenuSeatId}
        onClick={() => setSeatMenuSeatId(seatMenuSeatId ? undefined : target)}><IconEllipsisOutlineRegular size={18} /></button>}>
      {active && seatMenuSeatId && <MenuItemButton disabled={seatMenuSeatId !== target || !mobile.modelTrigger()}
        onSelect={() => { const trigger = mobile.modelTrigger(); setSeatMenuSeatId(undefined); trigger?.click() }}>
        {t('chooseModel')}</MenuItemButton>}
      {menuSeat && renderSeatMenuItems(menuSeat, () => setSeatMenuSeatId(undefined))}
      <MenuItemButton onSelect={() => { setSeatMenuSeatId(undefined); mobile.onSettings() }}>{t('boardSettings')}</MenuItemButton>
      {preview && <MenuItemButton disabled={preview.state() === 'unavailable'} onSelect={() => { setSeatMenuSeatId(undefined); preview.toggle() }}>
        {t(preview.state() === 'open' ? 'closePreview' : 'openPreview')}</MenuItemButton>}
      <MenuItemButton onSelect={() => { setSeatMenuSeatId(undefined); mobile.onLibrary?.() }}>{t('library')}</MenuItemButton>
    </Menu>
    {picker && <NativeModal open title={t('members')} closeLabel={t('close')} onClose={() => showPicker(false)}
      className="rt-modal rt-mobile-sheet" contentClassName="rt-modal-content">
      <div className="rt-mobile-seats">{seats.map(s => <button key={s.seatId} aria-pressed={s.seatId === target}
        onClick={() => select(s.seatId)}><SeatLabel seat={s} active={active} showUnread /></button>)}</div>
      {active && <button className="rt-primary" onClick={() => { showPicker(false); mobile.onAdd() }}>{t('addMember')}</button>}
    </NativeModal>}
  </header>
  return (
    <nav ref={row} className="rt-member-bar" aria-label={t('members')}>
      <div className="rt-chips" ref={chips}>
        <div className="rt-chip-track" ref={track}>
          {seats.map(s => (
            <button key={s.seatId} className="rt-chip" data-seat={s.seatId} title={s.displayName}
              aria-pressed={target === s.seatId} onClick={() => select(s.seatId)}
              onContextMenu={e => {
                if (!hasSeatActions(s)) return
                e.preventDefault()
                setSeatMenuSeatId(undefined)
                setContextMenu({ seatId: s.seatId, point: { x: e.clientX, y: e.clientY }, trigger: e.currentTarget })
              }}>
              <SeatLabel seat={s} active={active} />
            </button>
          ))}
        </div>
      </div>
      {overflow && <Menu open={picker} align="end" portal autoFocus selectedId={target}
        anchor={<button className="rt-picker" aria-haspopup="menu" aria-expanded={picker} onClick={() => showPicker(!picker)}>
          {t('allMembers')} ({seats.length}) <IconChevronDownOutlineRegular size={12} />
        </button>}
        items={picker ? seats.map(s => ({
          id: s.seatId,
          label: <span className="rt-menu-member"><SeatLabel seat={s} active={active} /></span>,
        })) : []}
        onClose={() => showPicker(false)} onSelect={select} />}
      {hasMenu && buttonSeat && <Menu open={!!ellipsisSeat} align="end" portal autoFocus
        anchor={<button ref={menuButton} type="button" className="rt-icon rt-seat-menu" aria-label={menuLabel} title={menuLabel}
          aria-haspopup="menu" aria-expanded={!!ellipsisSeat} onClick={() => { setContextMenu(undefined); setSeatMenuSeatId(ellipsisSeat ? undefined : buttonSeat.seatId) }}>
          <IconEllipsisOutlineRegular size={16} />
        </button>}
        onClose={() => setSeatMenuSeatId(undefined)}>
        {ellipsisSeat ? renderSeatMenuItems(ellipsisSeat, () => setSeatMenuSeatId(undefined)) : null}
      </Menu>}
      <Menu open={!!contextMenu && !!menuSeat} contextual portal autoFocus
        anchor={<span aria-hidden />}
        anchorPoint={contextMenu?.point}
        returnFocus={() => contextMenu?.trigger ?? null}
        onClose={() => setContextMenu(undefined)}>
        {contextMenu && menuSeat ? renderSeatMenuItems(menuSeat, () => setContextMenu(undefined)) : null}
      </Menu>
    </nav>
  )
}
function SeatLabel({ seat, active, showUnread }: { seat: Seat; active: boolean; showUnread?: boolean }) {
  const { t } = useUi()
  const status = useActivity(active ? [seat.currentSessionId] : [], '', false)
  const leader = seat.parentSeatId === null
  return <>
    <span className="rt-seat-dot" data-status={active ? status === 'seatUnread' ? 'seatIdle' : status : 'archived'} role="img" aria-label={t(status)} title={t(status)} />
    <span className="rt-seat-name" data-unread={status === 'seatUnread' || undefined} title={seat.displayName}>{seat.displayName}</span>
    {seat.roleId === null && <small className="rt-temp-badge">{t('temporarySeat')}</small>}
    {leader && <span className="rt-lead-badge">{t('leader')}</span>}
    {(leader || showUnread) && status === 'seatUnread' && <span className="rt-seat-dot" data-status="seatUnread" aria-hidden />}
  </>
}
function MemberColumn({
  seat: s,
  width,
  team,
  refresh,
  single,
  onActivate, onReset,
}: {
  seat: Seat
  width?: number
  team: Team
  refresh: () => void
  single: boolean
  onActivate: (event: React.MouseEvent<HTMLElement> | React.FocusEvent<HTMLElement>) => void
  onReset: () => void
}) {
  const { t } = useUi()
  const parent = team.seats.find((row) => row.seatId === s.parentSeatId)
  const readOnly = s.status === 'archived' || team.run.status !== 'active'
  return (
    <article style={paneStyle(width)} className="rt-column" data-seat={s.seatId} id={'seat-' + s.seatId}
      aria-label={s.displayName} onClickCapture={onActivate} onFocusCapture={onActivate}>
      {s.status === 'resetting' && !readOnly ? (
        <div className="rt-pane-status">
          {t('resetting')} <button onClick={onReset}>{t('retryReset')}</button>
        </div>
      ) : (
        <SessionPane
          draftOwner={'seat/' + s.seatId}
          target={sessionTarget(s.currentSessionId, parent?.currentSessionId)}
          defaultPreview={single || s.seatId === team.run.leaderSeatId}
          leaderSessionId={team.run.rootSessionId}
          workspaceCwd={team.run.workspaceCwd}
          onSelection={refresh}
          readOnly={readOnly}
          seat={s}
          formalSessionIds={team.formalSessionIds ?? team.seats.map(seat => seat.currentSessionId)}
        />
      )}
    </article>
  )
}
export function SeatResetModal({
  seat,
  close,
  done,
}: {
  seat: Seat
  close: () => void
  done: () => void
}) {
  const { t, call } = useUi(),
    a = useAction()
  return (
    <Modal title={t('reset')} close={close} locked={a.busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void a.run(async () => {
            await call('resetSeat', {
              seatId: seat.seatId,
              generation: seat.currentGeneration,
              handoff: seat.reset?.handoff ?? '',
            })
            done()
          })
        }}
      >
        <p>{t('resetHint').replace('{name}', () => seat.displayName)}</p>
        <Notice>{a.error}</Notice>
        <footer>
          <button type="button" onClick={close} disabled={a.busy}>
            {t('cancel')}
          </button>
          <button className="rt-primary" disabled={a.busy}>
            {t(a.busy ? 'working' : 'reset')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

export function SeatRemoveModal({
  runId,
  seat,
  close,
  done,
}: {
  runId: string
  seat: Seat
  close: () => void
  done: () => void
}) {
  const { t, call } = useUi(),
    a = useAction()
  return (
    <Modal title={t('removeMember')} close={close} locked={a.busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void a.run(async () => {
            await call('removeMember', {
              runId,
              seatId: seat.seatId,
              generation: seat.currentGeneration,
            })
            done()
          })
        }}
      >
        <p>{t('removeMemberHint').replace('{name}', () => seat.displayName)}</p>
        <Notice>{a.error}</Notice>
        <footer>
          <button type="button" data-modal-autofocus onClick={close} disabled={a.busy}>
            {t('cancel')}
          </button>
          <button className="rt-destructive" disabled={a.busy}>
            {t(a.busy ? 'working' : 'removeMember')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function TeamNameForm({ run, refresh, close }: { run: Run; refresh(): void; close?: () => void }) {
  const { call, t } = useUi()
  const inputId = useId()
  const [draft, setDraft] = useState<string>()
  const action = useAction()
  const value = draft ?? run.title, title = value.trim()
  const canSave = !!title && title.length <= 160 && title !== run.title && !action.busy
  const input = <input id={inputId} value={value} required maxLength={160} disabled={action.busy}
    data-modal-autofocus={close ? true : undefined} onFocus={close ? e => e.currentTarget.select() : undefined}
    onChange={e => { setDraft(e.target.value); action.clear() }} />
  const save = <button className="rt-primary" disabled={!canSave}>{t('save')}</button>
  const form = <form onSubmit={e => {
    e.preventDefault()
    if (canSave) void action.run(async () => {
      await call('renameTeam', { runId: run.runId, title })
      setDraft(undefined)
      refresh()
      close?.()
    })
  }}>
    <div className="rt-team-field">
      <label htmlFor={inputId}>{t('teamName')}</label>
      {close ? input : <div className="rt-inline">{input}{save}</div>}
    </div>
    <Notice>{action.error}</Notice>
    {close && <footer><button type="button" disabled={action.busy} onClick={close}>{t('cancel')}</button>{save}</footer>}
  </form>
  return close ? <Modal title={t('renameTeam')} locked={action.busy} close={close}>{form}</Modal> : form
}

function WorkspacePathField({ path }: { path?: string }) {
  const { t } = useUi()
  if (!path) return null
  return (
    <div className="rt-team-field">
      <span className="rt-workspace-dir-label">{t('directory')}</span>
      <div className="rt-inline">
        <code className="rt-workspace-path" title={path}>{path}</code>
        <CopyButton text={path} label={t('copyPath')} />
      </div>
    </div>
  )
}

function LeaderPolicySettings({ run, refresh }: { run: Run; refresh(): void }) {
  const { call, t } = useUi()
  const [baseline, setBaseline] = useState<LeaderPolicy>(run.leaderPolicy ?? { mode: 'delegate' })
  const [mode, setMode] = useState(baseline.mode)
  const [customText, setCustomText] = useState(baseline.customText ?? '')
  const [saved, setSaved] = useState(false)
  const action = useAction()
  const archived = run.status !== 'active'
  const dirty = mode !== baseline.mode || (mode === 'custom' && customText.trim() !== baseline.customText?.trim())
  const submit = () => action.run(async () => {
    const policy: LeaderPolicy = mode === 'custom' ? { mode, customText: customText.trim() } : { mode }
    const updated = await call('updateLeaderPolicy', { runId: run.runId, policy })
    setBaseline(updated.leaderPolicy ?? { mode: 'delegate' })
    setSaved(true)
    refresh()
  })
  return <section className="rt-policy-settings" aria-labelledby="rt-policy-title">
    <h3 id="rt-policy-title">{t('policyTitle')}</h3>
    {archived && <small>{t('policyArchived')}</small>}
    <fieldset role="radiogroup" aria-labelledby="rt-policy-title" disabled={archived || action.busy}>
      {([['delegate', 'policyDelegate', 'policyDelegateHint'], ['balanced', 'policyBalanced', 'policyBalancedHint'],
        ['custom', 'policyCustom', 'policyCustomHint']] as const).map(([value, label, hint]) =>
        <label key={value} className="rt-policy-option">
          <input type="radio" name="leader-policy" value={value} checked={mode === value}
            onChange={() => { setMode(value); setSaved(false) }} />
          <span><strong>{t(label)}</strong>{value === 'delegate' && <small className="rt-policy-recommended">{t('policyRecommended')}</small>}
            <small className="rt-policy-hint">{t(hint)}</small></span>
        </label>)}
    </fieldset>
    {mode === 'custom' && <div className="rt-policy-custom">
      <label>{t('policyInstructions')}<textarea value={customText} maxLength={1200} rows={4}
        disabled={archived || action.busy} onChange={e => { setCustomText(e.target.value); setSaved(false) }} /></label>
      <div><button disabled={archived || action.busy} onClick={() => {
        setCustomText(delegationTemplate[run.locale ?? 'zh']); setSaved(false)
      }}>{t('policyFill')}</button><small>{customText.length} / 1200</small></div>
    </div>}
    <Notice>{action.error}</Notice>
    <footer>{saved && <small role="status">{t('saved')}</small>}
      <button className="rt-primary" disabled={archived || action.busy || !dirty || (mode === 'custom' && !customText.trim())}
        onClick={submit}>{t('policySave')}</button></footer>
  </section>
}
