import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  BRIEF_RAW_LIMIT,
  BRIEF_UNIT_LIMIT,
  CHARTER_UNIT_LIMIT,
  GROUP_BRIEF_UNIT_LIMIT,
  STANDING_RULES_RAW_LIMIT,
  STANDING_RULES_UNIT_LIMIT,
  countBriefUnits,
} from '../../shared/brief-length.js'
import { hasBriefContent, resolveBriefAttribution, type BriefActorRole } from '../../shared/federation-briefs.js'
import type { TeamBrief } from '../../shared/index.js'
import { Modal, Notice, teamError, useAction, useLoad, useUi, type Run, type FederatedTeamDetail } from '../ui.js'

import { useFederatedPanelData, type FederatedPanelData } from './TaskBoard.js'

export type BriefGuard = (leave: () => void) => void

export type BriefDestination = { kind: 'charter' } | { kind: 'group'; seatId: string }
export type BriefTarget = BriefDestination & { seq: number }
type BriefKind = 'charter' | 'group'

type Props = { run: Run; guard: RefObject<BriefGuard> }
type Document = TeamBrief & { briefId?: string; bindingRevision?: number; updatedByRole?: BriefActorRole; standingRules?: string }
type Save = (
  text: string,
  base: Document | null,
  standingRules?: string,
) => Promise<{ ok: true } | { ok: false; current: Document | null }>
const attributionLabel = {
  user: 'briefUpdatedByUser', leader: 'briefUpdatedByLeader', supervisor: 'briefUpdatedByManager',
} as const

export function BriefPanel(props: Props & { engine?: Run['engine']; federation?: FederatedPanelData; section?: BriefKind; briefTarget?: BriefTarget }) {
  return (props.engine ?? props.run.engine) === 'federated-roots-v1'
    ? <ScopedBriefPanel key={props.run.runId} {...props} /> : <NativeBriefPanel {...props} />
}

function NativeBriefPanel({ run, guard }: Props) {
  const { call } = useUi()
  const loaded = useLoad('brief:' + run.runId, () => call('getTeamBrief', { runId: run.runId }), 2500)
  return <BriefEditor run={run} guard={guard} brief={loaded.data} error={loaded.error} refresh={loaded.refresh}
    write={(text, base) => call('saveTeamBrief', { runId: run.runId, text, expectedHash: base?.hash ?? null })} />
}

function ScopedBriefPanel({ run, guard, federation, section = 'charter', briefTarget }: Props & { federation?: FederatedPanelData; section?: BriefKind; briefTarget?: BriefTarget }) {
  const { call, t } = useUi()
  const read = () => call('getFederatedTeam', { runId: run.runId })
  const loaded = useFederatedPanelData(run.runId, true, federation)
  const [selected, setSelected] = useState(briefTarget?.kind === 'group' ? briefTarget.seatId : undefined)
  const seen = useRef(briefTarget?.seq)
  const selectOwner = useCallback((seatId: string) => {
    if (guard.current) guard.current(() => setSelected(seatId))
    else setSelected(seatId)
  }, [guard])
  const team = loaded.data
  const candidates = team?.seats.filter(s => s.status === 'active') ?? []
  const managers = new Set(candidates.map(s => s.parentSeatId))
  // One-manager-one-board: Team Lead owns Team Charter only; Group Briefs belong strictly to middle managers.
  const owners = candidates.filter(s => s.seatId !== team?.run.leaderSeatId && managers.has(s.seatId))
  const owner = owners.find(s => s.seatId === selected) ?? owners[0]
  const archivedBriefs = (team?.briefs ?? [])
    .filter(b => b.archived && hasBriefContent(b))
    .sort((a, b) => b.bindingRevision - a.bindingRevision)
  const seatNames = new Map((team?.seats ?? []).map(s => [s.seatId, s.displayName]))
  useEffect(() => {
    if (section !== 'group' || briefTarget?.kind !== 'group' || !team || seen.current === briefTarget.seq) return
    seen.current = briefTarget.seq
    if (owners.some(o => o.seatId === briefTarget.seatId) && owner?.seatId !== briefTarget.seatId) {
      selectOwner(briefTarget.seatId)
    }
  }, [team, briefTarget, section, owners, owner?.seatId, selectOwner])
  if (!team) return loaded.error ? <Notice>{loaded.error}</Notice> : <p>{t('loading')}</p>
  const current = (detail: FederatedTeamDetail) => detail.briefs.find(b => !b.archived && b.ownerSeatId === owner?.seatId) ?? null
  const write: Save = async (text, base, standingRules) => {
    const result = await call('saveScopedBrief', {
      runId: run.runId,
      ownerSeatId: owner!.seatId,
      text,
      ...(standingRules !== undefined && { standingRules }),
      briefId: base?.briefId ?? null,
      expectedHash: base?.hash ?? null,
      expectedBindingRevision: base?.bindingRevision ?? null,
    })
    if (result.ok) return { ok: true }
    if (result.error !== 'BRIEF_CONFLICT') throw new Error(teamError(t, result.error) ?? result.error)
    return { ok: false, current: current(await read()) }
  }
  const saveCharter: Save = async (text, base, standingRules) => {
    const result = await call('saveTeamCharter', {
      runId: run.runId,
      text,
      ...(standingRules !== undefined && { standingRules }),
      expectedHash: base?.hash ?? null,
    })
    if (result.ok) return { ok: true }
    if (result.error !== 'BRIEF_CONFLICT') throw new Error(teamError(t, result.error) ?? result.error)
    return { ok: false, current: (await read()).charter ?? null }
  }
  const editorRun = { ...run, status: team.meta.status }
  return <section className="rt-brief-panel" aria-label={t('scopedBriefsTitle')}>
    <Notice>{loaded.error}</Notice>
    {candidates.length <= 1 ? <p>{t('briefSoloTeamHint')}</p> : section === 'charter' ?
      <BriefEditor key="charter" kind="charter" run={editorRun} guard={guard} brief={team.charter ?? null}
        write={saveCharter} refresh={loaded.refresh} />
    : <>
      {owner ? <>
        <BriefOwnerPicker team={team} owners={owners} owner={owner} onPick={id => {
          if (owner.seatId !== id) selectOwner(id)
        }} />
        <BriefEditor key={'group:' + owner.seatId} kind="group" ownerIsRoot={false}
          run={editorRun} guard={guard} brief={current(team)}
          write={write} refresh={loaded.refresh} />
      </> : <p>{t('groupBriefNoMiddleManagers')}</p>}
      {archivedBriefs.length > 0 && (
        <details className="rt-brief-archived">
          <summary>{t('briefArchivedListTitle').replace('{count}', String(archivedBriefs.length))}</summary>
          <div className="rt-brief-archived-list">
            {archivedBriefs.map(item => (
              <article key={item.briefId} className="rt-brief-archived-item">
                <header>
                  <strong>{seatNames.get(item.ownerSeatId) ?? item.ownerSeatId}</strong>
                  <small><time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time></small>
                </header>
                <div className="rt-brief-body">
                  {item.standingRules?.trim() && (
                    <div className="rt-standing-rules-box">
                      <strong className="rt-standing-rules-title">{t('standingRulesLabel')}</strong>
                      <MarkdownText text={item.standingRules} omitHtml labels={{ code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes') }} />
                    </div>
                  )}
                  {item.text.trim() && (
                    <MarkdownText text={item.text} omitHtml labels={{ code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes') }} />
                  )}
                </div>
              </article>
            ))}
          </div>
        </details>
      )}
    </>}
  </section>
}

type BriefOwner = FederatedTeamDetail['seats'][number]

function BriefOwnerPicker({ team, owners, owner, onPick }: {
  team: FederatedTeamDetail; owners: BriefOwner[]; owner: BriefOwner; onPick(id: string): void
}) {
  const { t } = useUi()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const list = useRef<HTMLUListElement>(null)
  const hoverTimer = useRef<number>()
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  function changeOpen(next: boolean, delay = 0) {
    window.clearTimeout(hoverTimer.current)
    if (delay && next !== open) hoverTimer.current = window.setTimeout(() => setOpen(next), delay)
    else setOpen(next)
  }

  const badge = <span className="rt-lead-badge">{t('orgTreeManagerBadge')}</span>
  const ownerIds = new Set(owners.map(o => o.seatId))
  const children = new Map<string, BriefOwner[]>()
  const roots: BriefOwner[] = []
  for (const seat of owners) {
    if (seat.parentSeatId && ownerIds.has(seat.parentSeatId)) {
      const siblings = children.get(seat.parentSeatId)
      if (siblings) siblings.push(seat)
      else children.set(seat.parentSeatId, [seat])
    } else {
      roots.push(seat)
    }
  }
  const written = new Set(team.briefs.filter(b => !b.archived && hasBriefContent(b)).map(b => b.ownerSeatId))
  function branch(seat: BriefOwner): ReactNode {
    const reports = children.get(seat.seatId)
    return <li key={seat.seatId}>
      <button type="button" tabIndex={open ? 0 : -1} aria-pressed={seat.seatId === owner.seatId} onClick={() => {
        trigger.current?.focus()
        changeOpen(false)
        onPick(seat.seatId)
      }}>
        <span>{seat.displayName}</span>{badge}
        <small data-written={written.has(seat.seatId)}>{t(written.has(seat.seatId) ? 'briefHasContent' : 'briefIsEmpty')}</small>
      </button>
      {reports && <ul>{reports.map(branch)}</ul>}
    </li>
  }
  return <div className="rt-brief-owners" onMouseEnter={() => changeOpen(true, 110)}
    onMouseLeave={() => { if (!list.current?.contains(document.activeElement)) changeOpen(false, 180) }}
    onFocus={() => changeOpen(true)}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) changeOpen(false) }}
    onKeyDown={e => {
      if (e.key === 'Escape' && open) {
        e.stopPropagation()
        trigger.current?.focus()
        changeOpen(false)
      }
    }}>
    <button type="button" ref={trigger} aria-expanded={open} aria-controls={listId}
      title={t('briefSwitchTreeHint')}
      className="rt-brief-owner-trigger" onClick={() => changeOpen(true)}>
      <span>{owner.displayName}</span>{badge}
      <span className="rt-brief-owner-caret" aria-hidden="true">▾</span>
    </button>
    <ul ref={list} id={listId} className="rt-brief-tree-popover" aria-hidden={!open} aria-label={t('scopedBriefsTitle')}>
      {roots.map(branch)}
    </ul>
  </div>
}

function BriefEditor({ run, guard, brief, error, write, refresh, kind, ownerIsRoot = true }: Props & {
  kind?: BriefKind
  ownerIsRoot?: boolean
  brief?: Document | null; error?: string; write: Save; refresh(): void
}) {
  const { t } = useUi()
  const action = useAction()
  const [draft, setDraft] = useState<{ text: string; standingRules: string; base: Document | null }>()
  const [conflict, setConflict] = useState<Document | null>()
  const [departure, setDeparture] = useState<() => void>()
  const active = run.status === 'active'
  const charter = kind === 'charter'
  const supportsStandingRules = charter || kind === 'group'
  const label = t(charter ? 'charterTab' : kind === 'group' ? 'groupBriefTab' : 'teamBrief')
  const limit = charter ? CHARTER_UNIT_LIMIT : kind === 'group' ? GROUP_BRIEF_UNIT_LIMIT : BRIEF_UNIT_LIMIT
  const lengthHint = charter ? 'charterLengthHint' : kind === 'group' ? 'groupBriefLengthHint' : 'briefLengthHint'
  const rawTooLong = !!draft && draft.text.length > BRIEF_RAW_LIMIT
  const units = draft && !rawTooLong ? countBriefUnits(draft.text) : 0
  const rulesRawTooLong = !!draft && supportsStandingRules && draft.standingRules.length > STANDING_RULES_RAW_LIMIT
  const rulesUnits = draft && supportsStandingRules && !rulesRawTooLong ? countBriefUnits(draft.standingRules) : 0
  const rulesWarning = rulesRawTooLong
    ? 'standingRulesRawLengthHint'
    : rulesUnits > STANDING_RULES_UNIT_LIMIT
      ? 'standingRulesLengthHint'
      : undefined
  const warning = rawTooLong ? 'briefRawLengthHint' : units > limit ? lengthHint : rulesWarning
  const isDirty = !!draft && (
    draft.text !== (draft.base?.text ?? '') ||
    (supportsStandingRules && draft.standingRules !== (draft.base?.standingRules ?? ''))
  )

  useImperativeHandle(guard, () => leave => {
    if (action.busy) return
    if (isDirty) setDeparture(() => leave)
    else leave()
  })

  function edit(current: Document | null) {
    setDraft({ text: current?.text ?? '', standingRules: current?.standingRules ?? '', base: current })
    setConflict(undefined)
  }

  function save(base: Document | null, leave?: () => void) {
    if (!draft || !active || warning) return
    void action.run(async () => {
      setDeparture(undefined)
      const rulesChanged = supportsStandingRules && draft.standingRules !== (base?.standingRules ?? '')
      const result = await write(draft.text, base, rulesChanged ? draft.standingRules : undefined)
      if (!result.ok) {
        setConflict(result.current)
        return
      }
      setDraft(undefined)
      setConflict(undefined)
      refresh()
      leave?.()
    })
  }

  const hasContent = hasBriefContent(brief)
  return <section className="rt-brief-panel" aria-label={label}>
    <Notice>{error || action.error}</Notice>
    {draft && active ? <>
      {conflict !== undefined && <div className="rt-brief-conflict" role="alert">
        {t('briefConflict')}
        <button disabled={action.busy} onClick={() => edit(conflict)}>{t('briefUseLatest')}</button>
        <button disabled={action.busy || !!warning} onClick={() => save(conflict)}>{t('briefOverwrite')}</button>
      </div>}
      {supportsStandingRules && (
        <div className="rt-standing-rules-editor">
          <div className="rt-standing-rules-head">
            <label htmlFor={`rules-${kind}`}>{t('standingRulesLabel')}</label>
            <small data-warning={!!rulesWarning || undefined}>
              {rulesRawTooLong ? draft.standingRules.length : rulesUnits} / {rulesRawTooLong ? STANDING_RULES_RAW_LIMIT : STANDING_RULES_UNIT_LIMIT}
            </small>
          </div>
          <small>{t('standingRulesHint')}</small>
          <textarea
            id={`rules-${kind}`}
            className="rt-standing-rules-textarea"
            aria-label={t('standingRulesLabel')}
            placeholder={t('standingRulesPlaceholder')}
            value={draft.standingRules}
            disabled={action.busy}
            onChange={e => setDraft({ ...draft, standingRules: e.target.value })}
          />
        </div>
      )}
      {supportsStandingRules && (
        <div className="rt-standing-rules-head">
          <span>{t('currentFocusLabel')}</span>
        </div>
      )}
      <textarea
        autoFocus
        aria-label={label}
        placeholder={t(charter ? 'charterPlaceholder' : kind === 'group' ? 'groupBriefPlaceholder' : 'emptyBriefHint')}
        value={draft.text}
        disabled={action.busy}
        onChange={e => setDraft({ ...draft, text: e.target.value })}
      />
      {warning && <small className="rt-brief-warning">{t(warning)}</small>}
      <footer><small data-warning={!!warning || undefined}>{rawTooLong ? draft.text.length : units} / {rawTooLong ? BRIEF_RAW_LIMIT : limit}</small>
        <button disabled={action.busy} onClick={() => { setDraft(undefined); setConflict(undefined); action.clear() }}>{t('cancel')}</button>
        <button className="rt-primary" disabled={action.busy || !!warning || conflict !== undefined} onClick={() => save(draft.base)}>{t('save')}</button>
      </footer>
    </> : brief === undefined ? !error && t('loading') : hasContent && brief ? <>
      <header><small><time dateTime={brief.updatedAt}>{new Date(brief.updatedAt).toLocaleString()}</time> · {t(attributionLabel[resolveBriefAttribution(brief, ownerIsRoot)])}</small>
        {active && <button onClick={() => edit(brief)}>{t('edit')}</button>}</header>
      <div className="rt-brief-body">
        {supportsStandingRules && brief.standingRules?.trim() && (
          <section className="rt-standing-rules-box" aria-label={t('standingRulesLabel')}>
            <strong className="rt-standing-rules-title">{t('standingRulesLabel')}</strong>
            <MarkdownText text={brief.standingRules} omitHtml labels={{ code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes') }}/>
          </section>
        )}
        {brief.text.trim() && (
          <MarkdownText text={brief.text} omitHtml labels={{ code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes') }}/>
        )}
      </div>
    </> : <>
      <strong>{t(charter ? 'charterEmpty' : kind === 'group' ? 'briefIsEmpty' : 'emptyBrief')}</strong>
      <p>{t(charter ? 'charterEmptyHint' : kind === 'group' ? 'groupBriefEmptyHint' : 'emptyBriefHint')}</p>
      {active && <button className="rt-primary" onClick={() => edit(null)}>{t(charter ? 'charterCreate' : 'createBrief')}</button>}
    </>}
    {departure && draft && <Modal title={t('briefUnsaved')} close={() => setDeparture(undefined)}>
      <footer><button autoFocus onClick={() => setDeparture(undefined)}>{t('keepEditing')}</button>
        <button onClick={departure}>{t('briefDiscard')}</button>
        <button disabled={!active || !!warning} onClick={() => save(draft.base, departure)}>{t('briefSaveAndLeave')}</button>
      </footer>
    </Modal>}
  </section>
}
