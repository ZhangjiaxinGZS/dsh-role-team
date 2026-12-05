import { useState } from 'react'
import type { CoachLaunch } from '../coach-roundtrip.js'
import { Modal, Notice, useAction, useLoad, useUi, type Run, type Seat } from '../ui.js'

export function SeatCoachModal({
  run,
  seat,
  layout,
  drawerOpen,
  close,
  launch,
}: {
  run: Run
  seat: Seat & { roleId: string }
  layout: 'columns' | 'focus'
  drawerOpen: boolean
  close: () => void
  launch: (payload: CoachLaunch) => Promise<void>
}) {
  const { t, call } = useUi()
  const a = useAction()
  const [note, setNote] = useState('')
  const [includeContext, setIncludeContext] = useState(true)
  const [freshChat, setFreshChat] = useState(false)
  const trainings = useLoad('coach-trainings:' + seat.roleId, () => call('listTrainings', { roleId: seat.roleId }))
  const hasHistory = (trainings.data?.length ?? 0) > 0
  const submitDisabled = a.busy || (!includeContext && !note.trim())

  function runLaunch(mode: CoachLaunch['mode']) {
    if (mode === 'withContext' && submitDisabled) return
    void a.run(() =>
      launch({
        runId: run.runId,
        runTitle: run.title,
        seatId: seat.seatId,
        seatName: seat.displayName,
        roleId: seat.roleId,
        layout,
        drawerOpen,
        mode,
        note,
        includeContext,
        freshChat: mode === 'withContext' && hasHistory && freshChat,
      }),
    )
  }

  return (
    <Modal title={t('coachInLibrary')} close={close} locked={a.busy}>
      <form
        className="rt-coach-modal"
        onSubmit={(e) => {
          e.preventDefault()
          runLaunch('withContext')
        }}
      >
        <p className="rt-coach-source">
          {t('coachFrom').replace('{team}', () => run.title).replace('{seat}', () => seat.displayName)}
        </p>
        <label>
          {t('coachPromptLabel')}
          <textarea
            data-modal-autofocus
            rows={3}
            value={note}
            disabled={a.busy}
            placeholder={t('coachPromptPlaceholder')}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !submitDisabled) {
                e.preventDefault()
                runLaunch('withContext')
              }
            }}
          />
        </label>
        <label className="rt-check">
          <input
            type="checkbox"
            checked={includeContext}
            disabled={a.busy}
            onChange={(e) => setIncludeContext(e.target.checked)}
          />
          <span>{t('coachIncludeContext')}</span>
        </label>
        {hasHistory && (
          <label className="rt-check">
            <input
              type="checkbox"
              checked={freshChat}
              disabled={a.busy}
              onChange={(e) => setFreshChat(e.target.checked)}
            />
            <span>{t('coachFreshChat')}</span>
          </label>
        )}
        <Notice>{a.error}</Notice>
        <footer>
          <button type="button" onClick={() => runLaunch('openOnly')} disabled={a.busy}>
            {t('coachOpenLibraryOnly')}
          </button>
          <button type="submit" className="rt-primary" disabled={submitDisabled}>
            {t(a.busy ? 'working' : 'coachSubmit')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
