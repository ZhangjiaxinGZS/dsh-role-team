import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import type { Input } from '../../shared/runtime.js'
import type { RoleTeamRpc } from '../../shared/index.js'
import {
  isTopologyConflict,
  topologyConflictCode,
  Modal,
  Notice,
  PathInput,
  useAction,
  useLoad,
  useUi,
  type FederatedTeamDetail as Detail,
  type Labels,
} from '../ui.js'
import {
  ActionIcon,
  InsertionLine,
  dropKey,
  subtreeDragLabel,
  unchangedSeatDrop,
  usePointerTreeDrag,
  useTreeFlip,
  useTreePresence,
  type Insertion,
} from './LiveMemberTree.js'
import { canReport, ReportOption } from '../workbench/ReportOption.js'
import { BriefConflictDialog } from './BriefConflictDialog.js'
import { RolePicker, RowPopover } from './RolePicker.js'
import type { InitialOrgSeat, OrgTreeEditorProps } from './types.js'
import {
  briefChanges,
  children,
  fromDetail,
  middleManagerMissingDuty,
  mime,
  parkedCount,
  projectBriefs,
  relocate,
  removeSeat,
  topology,
  uniqueId,
  validate,
  type Attachment,
  type Brief,
  type BriefMove,
  type Destination,
  type Item,
  type Tree,
  type ScheduleChange,
} from './model.js'

type Preview = Awaited<ReturnType<RoleTeamRpc['previewTeamReorg']>>
type EditorProps = OrgTreeEditorProps & { initial?: Detail }
function signature(d: Detail) {
  return JSON.stringify([
    d.run.topologyRevision,
    d.meta.status,
    d.seats.map((s) => s.currentSessionId),
    d.briefs.map((b) => [b.briefId, b.hash, b.bindingRevision, b.archived]),
    d.schedules.map((s) => [s.scheduleId, s.bindingRevision, s.status]),
  ])
}
function seed(p: EditorProps): Tree {
  if (p.initial) return fromDetail(p.initial)
  const seats = (p.mode === 'create' && p.initialSeats) || []
  const leader =
    (p.mode === 'create' && p.initialLeaderSeatId) ||
    seats.find((s) => s.parentSeatId === null)?.seatId ||
    seats[0]?.seatId || ''
  return { leader, seats: seats.map((s) => ({ ...s })), maxDepth: null }
}

export function OrgTreeEditor(props: OrgTreeEditorProps) {
  if (props.mode === 'edit') return <LoadEditor key={props.runId} {...props} />
  return <Editor {...props} />
}
export default OrgTreeEditor
function LoadEditor(props: Extract<OrgTreeEditorProps, { mode: 'edit' }>) {
  const { call, t } = useUi()
  const load = useLoad(props.runId, () => call('getFederatedTeam', { runId: props.runId }))
  if (load.data) return <Editor {...props} initial={load.data} />
  return (
    <Modal title={t('orgTreeTitle')} close={props.onClose}>
      {load.error ? (
        <>
          <Notice>{load.error}</Notice>
          <button onClick={load.refresh}>{t('retry')}</button>
        </>
      ) : (
        t('loading')
      )}
    </Modal>
  )
}

function Editor(props: EditorProps) {
  const { t, call, presets, language } = useUi()
  const action = useAction()
  const create = props.mode === 'create'
  const [base, setBase] = useState(props.initial)
  const [tree, setTree] = useState(() => seed(props))
  const [title, setTitle] = useState(create ? (props.initialTitle ?? '') : '')
  const [cwd, setCwd] = useState(create ? (props.initialWorkspaceCwd ?? '') : '')
  const [preset, setPreset] = useState(create ? (props.initialPreset ?? '') : '')
  const [presetTouched, setPresetTouched] = useState(false)
  const catalog = useLoad('presets', async () => (create && presets ? presets.list() : []))
  const defaultPreset =
    catalog.data?.find((p) => p.id === 'standard' && !p.broken)?.id ??
    catalog.data?.find((p) => p.isDefault && !p.broken)?.id ??
    catalog.data?.find((p) => !p.broken)?.id ??
    ''
  const resolvedPreset = presetTouched ? preset : preset || defaultPreset
  const scheduleTitle = (id: string) => base?.schedules.find((row) => row.scheduleId === id)?.title || id
  const [live, setLive] = useState(base)
  const [expired, setExpired] = useState(false)
  const [briefMoves, setBriefMoves] = useState<BriefMove[]>([])
  const [schedules, setSchedules] = useState<ScheduleChange[]>([])
  const published = props.roles.filter((r) => r.revision != null)
  const [addAt, setAddAt] = useState<{ seatId: string; anchor: HTMLButtonElement }>()
  const placeholderId = useId()
  const leaderAdd = useRef<HTMLButtonElement>(null)
  // Keep the open picker and its search when the empty row becomes the leader.
  useLayoutEffect(() => {
    if (addAt?.seatId === '' && leaderAdd.current && !addAt.anchor.isConnected)
      setAddAt({ seatId: '', anchor: leaderAdd.current })
  }, [addAt, tree.leader])
  const [folded, setFolded] = useState(new Set<string>())
  const [memberRole, setMemberRole] = useState<string>()
  const role =
    memberRole === '' || published.some((r) => r.id === memberRole) ? memberRole : (published[0]?.id ?? '')
  const [preview, setPreview] = useState<Preview>()
  const [follow, setFollow] = useState(true)
  const [transfer, setTransfer] = useState<ScheduleChange>()
  const [conflict, setConflict] = useState<BriefMove>()
  const [discard, setDiscard] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string>()
  const [drop, setDrop] = useState<{ key: string; reason?: string; line?: Insertion }>()
  const [drag, setDrag] = useState<Item>()
  const [dragError, setDragError] = useState('')
  const rejected = useRef<{ key: string; reason: string }>()
  const [trayExpanded, setTrayExpanded] = useState(false)
  const [moving, setMoving] = useState<Item>()
  const epoch = useRef(0)
  const operation = useRef({ key: '', id: '' })
  const op = (payload: unknown) => {
    const key = JSON.stringify(payload)
    if (key !== operation.current.key) operation.current = { key, id: uniqueId() }
    return operation.current.id
  }
  const reset = (d: Detail) => {
    epoch.current++
    setExpired(false)
    setSelected(undefined)
    setAddAt(undefined)
    setBase(d)
    setLive(d)
    setTree(fromDetail(d))
    setBriefMoves([])
    setSchedules([])
    setTransfer(undefined)
    setPreview(undefined)
    setConflict(undefined)
    setDiscard(false)
    setError('')
    setDrop(undefined)
    setDrag(undefined)
    setDragError('')
    rejected.current = undefined
    setMoving(undefined)
    operation.current = { key: '', id: '' }
  }
  const accept = (d: Detail) => {
    reset(d)
    if (props.mode === 'edit') props.onChanged(d)
  }
  useEffect(() => {
    if (!base) return
    let alive = true,
      pending = false
    const check = async () => {
      if (pending || document.hidden) return
      pending = true
      const before = epoch.current
      try {
        const d = await call('getFederatedTeam', { runId: base.run.runId })
        if (alive && epoch.current === before) setLive(d)
      } catch (e) {
        if (alive && epoch.current === before) setError(String(e))
      } finally {
        pending = false
      }
    }
    const timer = window.setInterval(check, 4000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [base, call])
  const busyIds = [...new Set([...(live?.busySeatIds ?? []), ...(live?.pendingApprovalSeatIds ?? [])])]
  const topologyChanged = expired || base?.run.topologyRevision !== live?.run.topologyRevision
  const stale = topologyChanged || !!(base && live && signature(base) !== signature(live))
  const staleNotice = topologyChanged ? t('orgTreeRevisionConflict') : t('conflict')
  const blocked = action.busy || !!busyIds.length || stale || live?.meta.status === 'archived'
  const name = (id: string | null) =>
    tree.seats.find((s) => s.seatId === id)?.displayName ??
    base?.seats.find((s) => s.seatId === id)?.displayName ??
    id ??
    '—'
  const localBriefs: Brief[] = create
    ? (props.initialSeats ?? []).flatMap((s) =>
        s.brief === undefined
          ? []
          : [
              {
                briefId: s.seatId,
                ownerSeatId: s.seatId,
                hash: '',
                bindingRevision: 0,
                text: s.brief,
                archived: false,
              },
            ],
      )
    : []
  const initialBriefs = base?.briefs ?? localBriefs
  const briefs = projectBriefs(initialBriefs, briefMoves).filter((b) => !b.archived)
  const timers = (base?.schedules ?? [])
    .filter((s) => s.status !== 'ended' && s.scope !== 'team')
    .map((s) => ({
      ...s,
      ownerSeatId: schedules.find((m) => s.scheduleId === m.scheduleId)?.toSeatId ?? s.ownerSeatId,
    }))
  const canvas = useTreeFlip(
    JSON.stringify([
      drag?.kind === 'seat' ? drag.id : null,
      [...folded],
      tree.seats.map((s) => [s.seatId, s.parentSeatId]),
      briefs.map((b) => [b.briefId, b.ownerSeatId]),
      timers.map((s) => [s.scheduleId, s.ownerSeatId]),
    ]),
    drag?.kind === 'seat',
  )
  const leaderDrop = drag?.kind === 'seat' && drag.id !== tree.leader
  const showLeaderDrop = useTreePresence(leaderDrop, 160)
  const orphans = briefs.filter((b) => !children(tree, b.ownerSeatId).length)
  const orphanTimers = timers.filter((s) => !tree.seats.some((n) => n.seatId === s.ownerSeatId))
  const parked = parkedCount(tree)
  const invalid = validate(tree)
  const dirty =
    !!base &&
    (JSON.stringify(tree) !== JSON.stringify(fromDetail(base)) || briefMoves.length > 0 || schedules.length > 0)
  const incomplete =
    !!invalid ||
    !!parked ||
    !!orphans.length ||
    !!orphanTimers.length ||
    tree.seats.some((s) => !s.displayName.trim())
  const issue = (key: string) =>
    key === 'orgTreeDepthLimit'
      ? t(key).replace('{max}', String(tree.maxDepth))
      : ['orgTreeCycleReject', 'orgTreeLeafBriefReject', 'removeLeadBlocked'].includes(key)
        ? t(key as Labels)
        : key
  function guard(item: Item, dest: Destination) {
    if (item.kind === 'seat') {
      try {
        relocate(tree, item.id, dest)
      } catch (e) {
        return issue((e as Error).message)
      }
    } else if (dest.kind !== 'parent') return t('orgTreeMoveTo')
    else if (item.kind === 'brief' && !children(tree, dest.id).length) return t('orgTreeLeafBriefReject')
  }
  async function moveBrief(m: BriefMove) {
    if (blocked) return
    if (m.target !== null && !children(tree, m.target).length) {
      setError(t('orgTreeLeafBriefReject'))
      return
    }
    if (briefs.find((b) => b.briefId === m.id)?.ownerSeatId === m.target) return
    const occupied = briefs.find((b) => b.ownerSeatId === m.target)
    if (occupied && !m.mode) {
      setConflict(m)
      return
    }
    setConflict(undefined)
    if (create || dirty) {
      setBriefMoves([...briefMoves, m])
      return
    }
    if (!base) return
    const [change] = await briefChanges(initialBriefs, [m])
    await single({ kind: 'brief', runId: base.run.runId, operationId: op(['brief', change]), change })
  }
  async function single(request: Attachment) {
    accept(await call('moveTeamAttachment', request))
  }
  function apply(item: Item, dest: Destination, reject = setError) {
    if (blocked || unchangedSeatDrop(tree, item, dest)) return
    const reason = guard(item, dest)
    if (reason) {
      reject(reason)
      return
    }
    setError('')
    if (item.kind === 'seat') {
      setTree(relocate(tree, item.id, dest))
      return
    }
    if (dest.kind !== 'parent') return
    if (item.kind === 'brief') {
      void action.run(() => moveBrief({ id: item.id, target: dest.id }))
      return
    }
    const old = base?.schedules.find((b) => b.scheduleId === item.id)
    if (!base || !old || timers.find((b) => b.scheduleId === item.id)?.ownerSeatId === dest.id) return
    if (old.scope === 'team') return
    setTransfer({
      reportToParent: schedules.find(m => m.scheduleId === item.id)?.reportToParent ?? old.reportToParent,
      scheduleId: item.id,
      fromSeatId: old.ownerSeatId,
      toSeatId: dest.id,
      expectedBindingRevision: old.bindingRevision,
    })
  }
  function confirmTransfer() {
    if (!transfer || blocked || !base) return
    const change = { ...transfer, reportToParent: canReport(tree.seats, tree.leader, transfer.toSeatId) && !!transfer.reportToParent }
    setTransfer(undefined)
    if (dirty) {
      const rest = schedules.filter((m) => m.scheduleId !== change.scheduleId)
      setSchedules(change.fromSeatId === change.toSeatId ? rest : [...rest, change])
    } else
      void action.run(() =>
        single({ kind: 'schedule', runId: base.run.runId, operationId: op(['schedule', change]), change }),
      )
  }
  function feedback(item: Item, dest?: Destination, line?: Insertion) {
    if (!dest || unchangedSeatDrop(tree, item, dest)) return
    return { key: dropKey(dest), reason: guard(item, dest), line }
  }
  const pointer = usePointerTreeDrag({
    blocked: blocked || !!conflict || !!transfer || !!preview,
    start(item) {
      rejected.current = undefined
      setDragError('')
      setDrop(undefined)
      setDrag(item)
    },
    hover(item, dest, line) {
      setDrop(feedback(item, dest, line))
    },
    finish(item, dest) {
      setDrag(undefined)
      setDrop(undefined)
      if (!dest || blocked || conflict || transfer || preview) return
      apply(item, dest, setDragError)
    },
  })
  function dragging(item: Item, label = name(item.id)) {
    return {
      ...pointer.bind(item, () => subtreeDragLabel(tree, item, label, t)),
      'data-dragging': (drag?.kind === item.kind && drag.id === item.id) || undefined,
      onDragStart: (e: DragEvent) => {
        if (blocked || pointer.pointerOnly || pointer.ownsPointer()) {
          e.preventDefault()
          return
        }
        e.stopPropagation()
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(mime[item.kind], item.id)
        rejected.current = undefined
        setDragError('')
        setDrop(undefined)
        setDrag(item)
      },
      onDragEnd: () => {
        if (rejected.current) setDragError(rejected.current.reason)
        rejected.current = undefined
        setDrag(undefined)
        setDrop(undefined)
      },
    }
  }
  function landing(dest: Destination) {
    const key = dropKey(dest)
    const local = (e: DragEvent) => {
      const item = drag,
        types = Array.from(e.dataTransfer.types)
      return item && types.includes(mime[item.kind]) && !types.includes('Files')
        ? item
        : undefined
    }
    return {
      'data-drop-dest': key,
      'data-drop': !drop?.line && drop?.key === key ? (drop.reason ? 'invalid' : 'valid') : undefined,
      onDragOver: (e: DragEvent) => {
        const item = local(e)
        if (!item || blocked) return
        e.stopPropagation()
        e.preventDefault()
        const next = feedback(item, dest)
        e.dataTransfer.dropEffect = next?.reason ? 'none' : 'move'
        rejected.current = next?.reason ? { key, reason: next.reason } : undefined
        setDrop(next)
      },
      onDragLeave: (e: DragEvent) => {
        // Chrome emits dragleave before dragend on a rejected release, still over the same target.
        const next = e.relatedTarget ?? document.elementFromPoint?.(e.clientX, e.clientY)
        if (next instanceof Node && e.currentTarget.contains(next)) return
        if (rejected.current?.key === key) rejected.current = undefined
        setDrop((last) => (last?.key === key ? undefined : last))
      },
      onDrop: (e: DragEvent) => {
        const item = local(e)
        if (!item || blocked) return
        e.stopPropagation()
        e.preventDefault()
        rejected.current = undefined
        setDrag(undefined)
        setDrop(undefined)
        if (e.dataTransfer.getData(mime[item.kind]) !== item.id) return
        apply(item, dest, setDragError)
      },
    }
  }
  function add(parent: string, roleId = role) {
    const r = published.find((r) => r.id === roleId)
    const s = {
      seatId: uniqueId(),
      parentSeatId: tree.seats.length ? parent : null,
      roleId: r?.id ?? null,
      displayName: r?.name ?? t(create ? 'temporarySeat' : 'orgTreeLeafBadge'),
    }
    const next = { ...tree, leader: tree.seats.length ? tree.leader : s.seatId, seats: [...tree.seats, s] },
      reason = validate(next)
    if (reason) {
      setError(issue(reason))
      return
    }
    setTree(next)
    if (folded.has(parent)) setFolded(prev => new Set([...prev].filter(id => id !== parent)))
    setSelected(create ? undefined : s.seatId)
    setError('')
  }
  function pickRole(s: InitialOrgSeat, roleId: string) {
    const newRole = published.find((r) => r.id === roleId)
    const badge = t(s.seatId === tree.leader ? 'orgTreeLeaderBadge' : 'orgTreeLeafBadge')
    const followsRoleName = s.roleId
      ? s.displayName === props.roles.find((r) => r.id === s.roleId)?.name
      : [t('leader'), t('orgTreeLeaderBadge'), t('orgTreeLeafBadge')].includes(s.displayName)
    const displayName = !s.displayName.trim() || followsRoleName ? (newRole?.name ?? badge) : s.displayName
    setTree({
      ...tree,
      seats: tree.seats.map((n) =>
        n.seatId === s.seatId ? { ...n, roleId: newRole?.id ?? null, model: undefined, displayName } : n,
      ),
    })
  }
  const roleOptions = (
    <>
      <option value="">{t('temporarySeat')}</option>
      {published.map((r) => (
        <option key={r.id} value={r.id}>
          {r.name}
        </option>
      ))}
    </>
  )
  function choose(item: Item, label: string) {
    return (
      <select
        aria-label={label}
        value=""
        onChange={(e) => {
          const value = e.target.value
          if (item.kind !== 'seat') setMoving(undefined)
          if (value === 'tray') apply(item, { kind: 'tray' })
          else if (value.startsWith('seat:')) apply(item, { kind: 'parent', id: value.slice(5) })
        }}
      >
        <option value="">{label}</option>
        {tree.seats.map((s) => (
          <option
            key={s.seatId}
            value={'seat:' + s.seatId}
            disabled={!!guard(item, { kind: 'parent', id: s.seatId })}
          >
            {s.displayName}
          </option>
        ))}
        {item.kind === 'seat' && <option value="tray">{t('orgTreeStagingTitle')}</option>}
      </select>
    )
  }
  function tag(item: Item, label: string, orphan = false) {
    const move = t(item.kind === 'brief' ? 'orgTreeMoveBrief' : 'orgTreeMoveSchedule')
    const expanded = moving?.kind === item.kind && moving.id === item.id
    const description = move + ' · ' + label
    return (
      <span className="rt-org-attachment" data-flip-id={item.kind + ':' + item.id} key={item.kind + ':' + item.id}>
        <span {...dragging(item,label)} className="rt-org-grip" title={move}>
          <span aria-hidden="true">{item.kind === 'brief' ? '📄' : '⏰'}</span> {label}
        </span>
        <button
          type="button"
          className="rt-org-move"
          aria-label={description}
          aria-expanded={expanded}
          onClick={() => setMoving(expanded ? undefined : item)}
        >
          {t('orgTreeMoveAction')}
        </button>
        {expanded && choose(item, description)}
        {orphan && item.kind === 'brief' && (
          <button onClick={() => action.run(() => moveBrief({ id: item.id, target: null }))}>
            {t('orgTreeOrphanArchive')}
          </button>
        )}
      </span>
    )
  }
  function node(s: InitialOrgSeat): ReactNode {
    const reports = children(tree, s.seatId),
      lead = s.seatId === tree.leader,
      opened = selected === s.seatId
    const carrying = drag?.kind === 'seat' && drag.id === s.seatId
    const missingDuty = middleManagerMissingDuty(tree, s, props.roles)
    return (
      <li key={s.seatId}>
        <div
          className="rt-org-node"
          {...dragging({ kind: 'seat', id: s.seatId })}
          data-flip-id={s.seatId}
          {...landing({ kind: 'parent', id: s.seatId })}
          data-seat={s.seatId}
          data-tree-leader={lead}
          data-parent-seat={s.parentSeatId ?? undefined}
        >
          {drop?.line?.row === s.seatId && (
            <InsertionLine line={drop.line} invalid={!!drop.reason} label={t('orgTreeSetLeader')} />
          )}
          <div className="rt-org-row">
            <span
              {...dragging({ kind: 'seat', id: s.seatId })}
              aria-hidden="true"
              title={t('orgTreeMoveTo')}
              className="rt-org-handle"
            >
              ⠿
            </span>
            <button
              {...dragging({kind:'seat',id:s.seatId})}
              className="rt-org-name"
              aria-expanded={opened}
              onClick={() => setSelected(opened ? undefined : s.seatId)}
            >
              {s.displayName || t('name')}
            </button>
            <span className="rt-org-badge" data-role={lead ? 'leader' : reports.length ? 'manager' : 'leaf'}>
              {t(lead ? 'orgTreeLeaderBadge' : reports.length ? 'orgTreeManagerBadge' : 'orgTreeLeafBadge')}
            </span>
            <small>{t('orgTreeReportsCount').replace('{n}', String(reports.length))}</small>
            <span className="rt-org-row-buttons">
              <button
                type="button"
                aria-expanded={addAt?.seatId === s.seatId}
                onClick={(e) =>
                  setAddAt(
                    addAt?.seatId === s.seatId ? undefined : { seatId: s.seatId, anchor: e.currentTarget },
                  )
                }
              >
                <span aria-hidden="true">+</span> {t('orgTreeAddChild')}
              </button>
              <button
                type="button"
                aria-expanded={opened}
                onClick={() => setSelected(opened ? undefined : s.seatId)}
              >
                {t('orgTreeMoreActions')}
              </button>
            </span>
          </div>
          {missingDuty && <small className="rt-org-duty-hint">{t('orgTreeManagerDutyHint')}</small>}
          {briefs
            .filter((b) => b.ownerSeatId === s.seatId && reports.length > 0)
            .map((b) => tag({ kind: 'brief', id: b.briefId }, t('orgTreeBriefTag') + ' · ' + s.displayName))}
          {s.seatId === tree.leader && base?.schedules.filter(t => t.status !== 'ended' && t.scope === 'team').map(timer =>
            <span key={timer.scheduleId} title={t('liveTreeTeamScheduleFixed')}>⏰ {t('liveTreeTeamScheduleTag')} · {scheduleTitle(timer.scheduleId)}</span>)}
          {timers
            .filter((b) => b.ownerSeatId === s.seatId)
            .map((b) => tag({ kind: 'schedule', id: b.scheduleId }, scheduleTitle(b.scheduleId)))}
          {opened && (
            <div className="rt-org-actions">
              <label>
                {t('orgTreeRename')}
                <input
                  value={s.displayName}
                  maxLength={160}
                  onChange={(e) =>
                    setTree({
                      ...tree,
                      seats: tree.seats.map((n) =>
                        n.seatId === s.seatId ? { ...n, displayName: e.target.value } : n,
                      ),
                    })
                  }
                />
              </label>
              {!base?.seats.some((old) => old.seatId === s.seatId) && (
                <label>
                  {t('role')}
                  <select value={s.roleId ?? ''} onChange={(e) => pickRole(s, e.target.value)}>
                    {roleOptions}
                  </select>
                </label>
              )}
              {!lead && choose({ kind: 'seat', id: s.seatId }, t('orgTreeMoveTo'))}
              {!lead && (
                <button onClick={() => apply({ kind: 'seat', id: s.seatId }, { kind: 'leader' })}>
                  {t('orgTreeSetLeader')}
                </button>
              )}
              {!lead && (
                <button
                  onClick={() => {
                    setTree(removeSeat(tree, s.seatId))
                    setSelected(undefined)
                  }}
                >
                  {t('orgTreeRemove')}
                </button>
              )}
            </div>
          )}
        </div>
        {reports.length > 0 && !(carrying && (pointer.pointerOnly || pointer.ownsPointer())) &&
          <ul hidden={carrying}>{reports.map(node)}</ul>}
      </li>
    )
  }
  function openLeaderPicker(e: React.MouseEvent<HTMLButtonElement>) {
    setAddAt(addAt?.seatId === '' ? undefined : { seatId: '', anchor: e.currentTarget })
  }
  function createRows(): ReactNode[] {
    const rows: ReactNode[] = []
    function visit(seat: InitialOrgSeat, depth: number) {
      const { seatId: id, displayName } = seat
      const reports = children(tree, id)
      const leader = id === tree.leader
      const closed = folded.has(id) || (drag?.kind === 'seat' && drag.id === id)
      const missingDuty = middleManagerMissingDuty(tree, seat, props.roles)
      const item = { kind: 'seat', id } as const
      function rename(value: string) {
        const name = value.trim()
        if (name && name !== displayName) setTree(prev => ({
          ...prev, seats: prev.seats.map(s => s.seatId === id ? { ...s, displayName: name } : s),
        }))
        setSelected(undefined)
      }
      rows.push(
        <li key={id} data-seat={id} data-flip-id={id} data-tree-leader={leader}
          data-parent-seat={seat.parentSeatId ?? undefined} style={{ '--rt-depth': depth } as CSSProperties}
          {...landing({ kind: 'parent', id })} {...dragging(item)}>
          {drop?.line?.row === id && <InsertionLine line={drop.line} invalid={!!drop.reason} label={t('orgTreeSetLeader')} />}
          <div className="rt-live-row" data-actions-open={addAt?.seatId === id || selected === id || undefined}>
            {reports.length ? (
              <button type="button" className="rt-tree-fold" aria-expanded={!closed}
                aria-label={t(closed ? 'expandBranch' : 'collapseBranch') + ' · ' + displayName}
                onClick={() => setFolded(prev => {
                  const next = new Set(prev)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}>{closed ? '▸' : '▾'}</button>
            ) : <span className="rt-tree-spacer" />}
            {selected === id ? (
              <span className="rt-live-rename"><input autoFocus maxLength={160} aria-label={t('orgTreeRename')}
                defaultValue={displayName} onFocus={e => e.currentTarget.select()}
                onBlur={e => rename(e.currentTarget.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                  if (e.key !== 'Enter' && e.key !== 'Escape') return
                  e.preventDefault()
                  e.stopPropagation()
                  if (e.key === 'Escape') e.currentTarget.value = displayName
                  e.currentTarget.blur()
                }} /></span>
            ) : (
              <button type="button" className="rt-chip rt-live-name" {...dragging(item)} onDoubleClick={() => setSelected(id)}>
                <span className="rt-seat-name">{displayName}</span>
              </button>
            )}
            {(leader || reports.length > 0) && <small className="rt-lead-badge">{t(leader ? 'orgTreeLeaderBadge' : 'orgTreeManagerBadge')}</small>}
            {reports.length > 0 && briefs.filter(b => b.ownerSeatId === id).map(b =>
              tag({ kind: 'brief', id: b.briefId }, t('orgTreeBriefTag') + ' · ' + displayName))}
            <span className="rt-live-actions">
              <button type="button" ref={leader ? leaderAdd : undefined} title={t('orgTreeAddChild')} aria-label={t('orgTreeAddChild') + ' · ' + displayName}
                aria-expanded={addAt?.seatId === id} onClick={e => setAddAt(addAt?.seatId === id ? undefined : { seatId: id, anchor: e.currentTarget })}>
                <ActionIcon kind="add" />
              </button>
              <button type="button" title={t('orgTreeRename')} aria-label={t('orgTreeRename') + ' · ' + displayName}
                onClick={() => setSelected(id)}><ActionIcon kind="rename" /></button>
              {(!leader || tree.seats.length === 1) && (
                <button type="button" data-danger="true" title={t('orgTreeRemove')} aria-label={t('orgTreeRemove') + ' · ' + displayName}
                  onClick={() => setTree(prev => ({
                    ...prev, leader: leader ? '' : prev.leader,
                    seats: prev.seats.filter(s => s.seatId !== id).map(s =>
                      s.parentSeatId === id ? { ...s, parentSeatId: seat.parentSeatId } : s),
                  }))}><ActionIcon kind="remove" /></button>
              )}
            </span>
          </div>
          {missingDuty && <small className="rt-org-duty-hint rt-live-duty-hint">{t('orgTreeManagerDutyHint')}</small>}
        </li>,
      )
      if (!closed) for (const child of reports) visit(child, depth + 1)
    }
    if (lead) visit(lead, 0)
    return rows
  }
  function runReorg(work: () => Promise<void>) {
    return action.run(async () => {
      try {
        await work()
      } catch (e) {
        if (!base || !isTopologyConflict(e)) throw e
        // Close the stale confirmation first. A failed refresh must leave editing locked.
        setPreview(undefined)
        setExpired(true)
        reset(await call('getFederatedTeam', { runId: base.run.runId }))
        throw new Error(t('orgTreeRevisionConflict'))
      }
    })
  }
  async function submit() {
    if (blocked || incomplete) return
    if (props.mode === 'create') {
      const seats = tree.seats.map(({ brief: _, ...s }) => {
        const brief = briefs.find((b) => b.ownerSeatId === s.seatId)
        return { ...s, displayName: s.displayName.trim(), ...(brief && { brief: brief.text }) }
      })
      const payload = {
        title: title.trim(),
        workspaceCwd: cwd.trim(),
        locale: language,
        agentPreset: resolvedPreset || undefined,
        ...(props.initialLeaderPolicy && { leaderPolicy: props.initialLeaderPolicy }),
        leaderSeatId: tree.leader,
        seats,
      }
      props.onCreated(await call('createFederatedTeam', { ...payload, operationId: op(payload) }))
    } else if (base) {
      const p = await call('previewTeamReorg', { runId: props.runId, draft: topology(tree, base), schedules })
      if (p.revision !== base.run.topologyRevision) throw new Error(topologyConflictCode)
      if (p.busySeatIds.length) {
        setLive({ ...base, busySeatIds: p.busySeatIds })
        return
      }
      setPreview(p)
      setFollow(true)
    }
  }
  async function confirm() {
    if (!preview || !base || blocked || incomplete) return
    const payload: Omit<Input<'commitTeamReorg'>, 'operationId'> = {
      runId: base.run.runId,
      draft: preview.draft,
      expectedTopologyRevision: preview.revision,
      schedules: schedules.map(m => ({ ...m, reportToParent: canReport(tree.seats, tree.leader, m.toSeatId) && !!m.reportToParent })),
      briefs: await briefChanges(initialBriefs, briefMoves),
      transferLeaderSchedules: preview.leaderChanged && follow,
    }
    accept(await call('commitTeamReorg', { ...payload, operationId: op(payload) }))
  }
  const lead = tree.seats.find((s) => s.seatId === tree.leader)
  const busyWarning = busyIds.length
    ? t('orgTreeBusyBanner').replace('{names}', () => busyIds.map(name).join(t('liveTreeNameSeparator'))) : undefined
  const dialogWarning = busyWarning ?? (stale ? staleNotice : undefined)
  const undo = base?.undoableOperationIds.at(-1)
  const showTray = !!parked || drag?.kind === 'seat' || trayExpanded
  const leaderZone = showLeaderDrop && !pointer.pointerOnly && (
    <div className="rt-tree-leader-zone" data-open={leaderDrop} aria-hidden={!leaderDrop}>
      <div>
        <div
          className="rt-org-target rt-org-leader-target"
          {...(leaderDrop && landing({ kind: 'leader' }))}
        >
          {t('orgTreeDropLeader')}
        </div>
      </div>
    </div>
  )
  const reload = () =>
    base && action.run(async () => reset(await call('getFederatedTeam', { runId: base.run.runId })))
  return (
    <Modal title={t(create ? 'newTeam' : 'orgTreeTitle')} close={props.onClose} locked={action.busy}>
      <div
        ref={canvas}
        data-tree-drag-root=""
        data-pointer-drag={pointer.pointerOnly || undefined}
        className="rt-org-editor"
        onClickCapture={() => setDragError('')}
        onChangeCapture={() => setDragError('')}
      >
        {create && props.initialLeaderPolicy && props.initialLeaderPolicy.mode !== 'delegate' && (
          <p className="rt-copy-notice">
            {t('copyTeamPolicyCarry').replace(
              '{policy}',
              t(props.initialLeaderPolicy.mode === 'custom' ? 'policyCustom' : 'policyBalanced'),
            )}
          </p>
        )}
        <Notice>{busyWarning}</Notice>
        {live?.meta.status === 'archived' && <p>{t('policyArchived')}</p>}
        {(stale || action.error) && base && (
          <div>
            {stale && staleNotice}{' '}
            <button disabled={action.busy} onClick={() => (dirty && !topologyChanged ? setDiscard(true) : reload())}>
              {t(topologyChanged && dirty ? 'orgTreeDiscardStale' : 'refresh')}
            </button>
          </div>
        )}
        {(drop?.reason || dragError || error || action.error) && (
          <div className="rt-org-hover-notice">
            <Notice>{drop?.reason || dragError || error || action.error}</Notice>
          </div>
        )}
        <fieldset disabled={blocked || !!preview || !!conflict || !!transfer} className="rt-org-body">
          {create && (
            <div className="rt-org-fields">
              <label>
                {t('teamName')}
                <input value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <div className="rt-org-path-field">
                <PathInput value={cwd} onChange={setCwd} />
              </div>

              <label>
                {t('agentMode')}
                <select
                  value={resolvedPreset}
                  onChange={(e) => {
                    setPreset(e.target.value)
                    setPresetTouched(true)
                  }}
                >
                  {!catalog.data?.length && !resolvedPreset && <option value="">—</option>}
                  {resolvedPreset && !catalog.data?.some((p) => p.id === resolvedPreset) && (
                    <option value={resolvedPreset}>{resolvedPreset}</option>
                  )}
                  {catalog.data?.map((p) => (
                    <option key={p.id} value={p.id} disabled={!!p.broken}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {create ? (
            <section className="rt-create-tree">
              <header><strong>{t('members')}</strong><small className="rt-live-drag-hint">{t('liveTreeDragHint')}</small></header>
              {leaderZone}
              {invalid && tree.seats.length > 0 ? <Notice>{issue(invalid)}</Notice> : (
                <ul className="rt-live-list" aria-label={t('members')}>
                  {tree.seats.length ? createRows() : (
                    <li style={{ '--rt-depth': 0 } as CSSProperties}>
                      <div className="rt-live-row rt-create-empty-row">
                        <span className="rt-tree-spacer" />
                        <button type="button" id={placeholderId} className="rt-create-placeholder"
                          aria-label={t('addMember')} aria-labelledby={placeholderId + ' ' + placeholderId + '-badge'}
                          aria-expanded={addAt?.seatId === ''} onClick={openLeaderPicker} />
                        <span className="rt-lead-badge" id={placeholderId + '-badge'} data-muted="true">
                          {t('orgTreeLeaderBadge')}
                        </span>
                        <span className="rt-live-actions" data-always-visible="true">
                          <button type="button" aria-label={t('addMember')} aria-expanded={addAt?.seatId === ''} onClick={openLeaderPicker}>
                            <ActionIcon kind="add" />
                          </button>
                          <button type="button" disabled aria-label={t('orgTreeRename')}><ActionIcon kind="rename" /></button>
                          <button type="button" disabled aria-label={t('orgTreeRemove')}><ActionIcon kind="remove" /></button>
                        </span>
                      </div>
                    </li>
                  )}
                </ul>
              )}
            </section>
          ) : (
            <>
              <div className="rt-org-toolbar">
                <label>
                  {t('role')}
                  <select value={role} onChange={(e) => setMemberRole(e.target.value)}>
                    {roleOptions}
                  </select>
                </label>
                <button onClick={() => add(tree.leader)}>{t('addMember')}</button>
              </div>
              <small className="rt-org-tip">{t('orgTreeDragTip')}</small>
              {leaderZone}
            </>
          )}
          {!create && (invalid && tree.seats.length > 0 ? (
            <Notice>{issue(invalid)}</Notice>
          ) : (
            <>
              <ul className="rt-org-tree">{lead && node(lead)}</ul>
              <section className="rt-org-tray">
                {!parked && drag?.kind !== 'seat' && (
                  <button
                    className="rt-org-tray-toggle"
                    type="button"
                    aria-expanded={trayExpanded}
                    onClick={() => setTrayExpanded(!trayExpanded)}
                  >
                    <span aria-hidden="true">{trayExpanded ? '▾' : '▸'}</span> {t('orgTreeToggleTray')}
                  </button>
                )}
                {showTray && (
                  <>
                    <div className="rt-org-target" {...landing({ kind: 'tray' })}>
                      {t('orgTreeStagingTitle')}
                    </div>
                    {parked ? (
                      <>
                        <p role="status">{t('orgTreeStagingBlocked').replace('{n}', String(parked))}</p>
                        <ul className="rt-org-tree">
                          {tree.seats
                            .filter((s) => s.parentSeatId === null && s.seatId !== tree.leader)
                            .map(node)}
                        </ul>
                      </>
                    ) : (
                      <small>{t('orgTreeStagingHint')}</small>
                    )}
                  </>
                )}
              </section>
            </>
          ))}
          {addAt && (
            <RowPopover key={create ? addAt.seatId : undefined} anchor={addAt.anchor} label={t(addAt.seatId ? 'orgTreeAddChild' : 'addMember')} close={() => setAddAt(undefined)}>
              <RolePicker mode="popover" roles={published} onPick={(role) => add(addAt.seatId || tree.leader, role?.id ?? '')} />
            </RowPopover>
          )}
          {orphans.length > 0 && (
            <section>
              <h3>{t('orgTreeOrphanBriefTitle')}</h3>
              {orphans.map((b) => tag({ kind: 'brief', id: b.briefId }, name(b.ownerSeatId), true))}
            </section>
          )}
          {orphanTimers.length > 0 && (
            <section>
              <h3>{t('orgTreeMoveSchedule')}</h3>
              {orphanTimers.map((s) =>
                tag({ kind: 'schedule', id: s.scheduleId }, scheduleTitle(s.scheduleId), true),
              )}
            </section>
          )}
        </fieldset>
        <footer>
          {undo && base && (
            <button
              disabled={blocked || dirty || !!conflict || !!transfer || !!preview}
              onClick={() =>
                action.run(async () =>
                  accept(await call('undoTeamReorg', { runId: base.run.runId, operationId: undo })),
                )
              }
            >
              {t('orgTreeUndo')}
            </button>
          )}
          <button disabled={action.busy} onClick={props.onClose}>
            {t('close')}
          </button>
          <button
            className="rt-primary"
            disabled={
              blocked ||
              incomplete ||
              !!transfer ||
              !!conflict ||
              !!preview ||
              (create ? !(title.trim() && cwd.trim()) : !dirty)
            }
            onClick={() => runReorg(submit)}
          >
            {t(create ? 'create' : 'orgTreePreviewButton')}
          </button>
        </footer>
      </div>
      {discard && (
        <Modal title={t('confirmDiscard')} close={() => setDiscard(false)} locked={action.busy}>
          <footer>
            <button disabled={action.busy} onClick={() => setDiscard(false)}>
              {t('cancel')}
            </button>
            <button
              disabled={action.busy}
              onClick={() => {
                setDiscard(false)
                void reload()
              }}
            >
              {t('refresh')}
            </button>
          </footer>
        </Modal>
      )}
      {conflict && <BriefConflictDialog move={conflict} briefs={briefs} name={name(conflict.target)}
        blocked={blocked} warning={dialogWarning} cancel={() => setConflict(undefined)}
        choose={mode => void action.run(() => moveBrief({ ...conflict, mode }))} />}
      {transfer && <Modal title={t('orgTreeMoveSchedule')} close={() => setTransfer(undefined)}>
        <p>{scheduleTitle(transfer.scheduleId)} · {name(transfer.fromSeatId)} → {name(transfer.toSeatId)}</p>
        {canReport(tree.seats, tree.leader, transfer.toSeatId) && <ReportOption checked={!!transfer.reportToParent}
          disabled={blocked} change={reportToParent => setTransfer({ ...transfer, reportToParent })} />}
        <Notice>{dialogWarning}</Notice>
        <footer>
          <button type="button" onClick={() => setTransfer(undefined)}>{t('cancel')}</button>
          <button type="button" disabled={blocked} onClick={confirmTransfer}>{t('orgTreeConfirmCommit')}</button>
        </footer>
      </Modal>}
      {preview && (
        <Modal title={t('orgTreePreviewTitle')} close={() => setPreview(undefined)} locked={action.busy}>
          {preview.leaderChanged && <p>{t('orgTreeLeaderChanged').replace('{name}', name(tree.leader))}</p>}
          <ul className="rt-org-diff">
            {preview.added.map((s) => (
              <li key={'a' + s.seatId}>
                {t('add')} · {s.displayName}
              </li>
            ))}
            {preview.removed.map((s) => (
              <li key={'d' + s.seatId}>
                {t('orgTreeRemove')} · {s.displayName}
              </li>
            ))}
            {preview.moved.map((s) => (
              <li key={'m' + s.seatId}>
                {t(
                  s.to === null
                    ? 'orgTreeDiffPromoted'
                    : s.from === null
                      ? 'orgTreeDiffDemoted'
                      : 'orgTreeDiffMoved',
                ).replace(/\{(name|from|to)\}/g, (_, field) =>
                  name(field === 'name' ? s.seatId : field === 'from' ? s.from : s.to),
                )}
              </li>
            ))}
            {preview.renamed.map((s) => (
              <li key={'n' + s.seatId}>
                {t('orgTreeRename')} · {s.from} → {s.to}
              </li>
            ))}
            {preview.removalResources.map((r) => (
              <li key={'r' + r.seatId}>
                {t('orgTreeRemovedImpact')
                  .replace('{name}', name(r.seatId))
                  .replace(
                    '{summary}',
                    [
                      [t('members'), r.children.length],
                      [t('tasksTab'), r.tasks.length],
                      [t('briefTab'), r.briefs.length],
                      [t('schedulesTab'), r.schedules.length],
                    ]
                      .map((a) => a.join(' '))
                      .join(', '),
                  )}
              </li>
            ))}
            {schedules.map((m) => (
              <li key={m.scheduleId}>
                ⏰ {scheduleTitle(m.scheduleId)} · {name(m.fromSeatId)} → {name(m.toSeatId)}
                {m.reportToParent && canReport(tree.seats, tree.leader, m.toSeatId) && ' · ' + t('scheduleReporting')}
              </li>
            ))}
            {briefMoves.map((m, i) => (
              <li key={i}>
                📄 {name(initialBriefs.find((b) => b.briefId === m.id)?.ownerSeatId ?? null)} →{' '}
                {m.target ? name(m.target) : t('orgTreeOrphanArchive')}
                {m.mode && ' · ' + t(m.mode === 'merge' ? 'orgTreeBriefMerge' : 'orgTreeBriefReplace')}
              </li>
            ))}
          </ul>
          {preview.leaderChanged && (
            <label className="rt-org-checkbox">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
              <span>{t('orgTreeTransferLeaderSchedules')}</span>
            </label>
          )}
          <Notice>{action.error || dialogWarning}</Notice>
          <footer>
            <button disabled={action.busy} onClick={() => setPreview(undefined)}>
              {t('cancel')}
            </button>
            <button className="rt-primary" disabled={blocked} onClick={() => runReorg(confirm)}>
              {t('orgTreeConfirmCommit')}
            </button>
          </footer>
        </Modal>
      )}
    </Modal>
  )
}
