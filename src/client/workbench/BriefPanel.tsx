import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useImperativeHandle, useState, type RefObject } from 'react'
import { BRIEF_RAW_LIMIT, BRIEF_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'
import type { TeamBrief } from '../../shared/index.js'
import { Modal, Notice, useAction, useLoad, useUi, type Run } from '../ui.js'

export type BriefGuard = (leave: () => void) => void

export function BriefPanel({ run, guard }: { run: Run; guard: RefObject<BriefGuard> }) {
  const { t, call } = useUi()
  const loaded = useLoad('brief:' + run.runId, () => call('getTeamBrief', { runId: run.runId }), 2500)
  const action = useAction()
  const [draft, setDraft] = useState<{ text: string; original: string; hash: string | null }>()
  const [conflict, setConflict] = useState<TeamBrief | null>()
  const [departure, setDeparture] = useState<() => void>()
  const active = run.status === 'active'
  const brief = loaded.data
  const rawTooLong = !!draft && draft.text.length > BRIEF_RAW_LIMIT
  const units = draft && !rawTooLong ? countBriefUnits(draft.text) : 0
  const warning = rawTooLong ? 'briefRawLengthHint' : units > BRIEF_UNIT_LIMIT ? 'briefLengthHint' : undefined

  useImperativeHandle(guard, () => leave => {
    if (action.busy) return
    if (draft && draft.text !== draft.original) setDeparture(() => leave)
    else leave()
  })

  function edit(current: TeamBrief | null) {
    const text = current?.text ?? ''
    setDraft({ text, original: text, hash: current?.hash ?? null })
    setConflict(undefined)
  }

  function save(expectedHash: string | null, leave?: () => void) {
    if (!draft || !active || warning) return
    void action.run(async () => {
      setDeparture(undefined)
      const result = await call('saveTeamBrief', { runId: run.runId, text: draft.text, expectedHash })
      if (!result.ok) {
        setConflict(result.current)
        return
      }
      setDraft(undefined)
      setConflict(undefined)
      loaded.refresh()
      leave?.()
    })
  }

  return <section className="rt-brief-panel" aria-label={t('teamBrief')}>
    <Notice>{loaded.error || action.error}</Notice>
    {draft && active ? <>
      {conflict !== undefined && <div className="rt-brief-conflict" role="alert">
        {t('briefConflict')}
        <button disabled={action.busy} onClick={() => edit(conflict)}>{t('briefUseLatest')}</button>
        <button disabled={action.busy || !!warning} onClick={() => save(conflict?.hash ?? null)}>{t('briefOverwrite')}</button>
      </div>}
      <textarea autoFocus aria-label={t('teamBrief')} value={draft.text} disabled={action.busy}
        onChange={e => setDraft({ ...draft, text: e.target.value })}/>
      {warning && <small className="rt-brief-warning">{t(warning)}</small>}
      <footer><small data-warning={!!warning || undefined}>{rawTooLong ? draft.text.length : units} / {rawTooLong ? BRIEF_RAW_LIMIT : BRIEF_UNIT_LIMIT}</small>
        <button disabled={action.busy} onClick={() => { setDraft(undefined); setConflict(undefined); action.clear() }}>{t('cancel')}</button>
        <button className="rt-primary" disabled={action.busy || !!warning || conflict !== undefined} onClick={() => save(draft.hash)}>{t('save')}</button>
      </footer>
    </> : brief === undefined ? !loaded.error && t('loading') : brief ? <>
      <header><small><time dateTime={brief.updatedAt}>{new Date(brief.updatedAt).toLocaleString()}</time> · {t(brief.updatedBy === 'leader' ? 'briefUpdatedByLeader' : 'briefUpdatedByUser')}</small>
        {active && <button onClick={() => edit(brief)}>{t('edit')}</button>}</header>
      <div className="rt-brief-body">
        <MarkdownText text={brief.text} omitHtml labels={{ code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes') }}/>
      </div>
    </> : <>
      <strong>{t('emptyBrief')}</strong><p>{t('emptyBriefHint')}</p>
      {active && <button className="rt-primary" onClick={() => edit(null)}>{t('createBrief')}</button>}
    </>}
    {departure && draft && <Modal title={t('briefUnsaved')} close={() => setDeparture(undefined)}>
      <footer><button autoFocus onClick={() => setDeparture(undefined)}>{t('keepEditing')}</button>
        <button onClick={departure}>{t('briefDiscard')}</button>
        <button disabled={!active || !!warning} onClick={() => save(draft.hash, departure)}>{t('briefSaveAndLeave')}</button>
      </footer>
    </Modal>}
  </section>
}
