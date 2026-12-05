import { useState } from 'react'
import { duplicateRoleName, roleNameKey } from '../../shared/index.js'
import type { RoleChoice } from '../team-setup/TeamSetup.js'
import { Modal, Notice, useAction, useUi, type Seat } from '../ui.js'

export function SeatNameModal({ seat, action, roles, close, done }: {
  seat: Seat; action: 'renameSeat' | 'promoteSeat'; roles: RoleChoice[]
  close: () => void; done: (updated: Seat) => Promise<void>
}) {
  const { t, call } = useUi()
  const a = useAction()
  const promoting = action === 'promoteSeat'
  const [name, setName] = useState(seat.displayName)
  const taken = (value: string) => roles.some(r => r.revision !== null && roleNameKey(r.name) === roleNameKey(value))
  const [collision, setCollision] = useState(promoting && taken(seat.displayName))
  const edit = !promoting || collision
  return <Modal title={t(action)} close={close} locked={a.busy}>
    <form onSubmit={e => {
      e.preventDefault()
      void a.run(async () => {
        const address = { runId: seat.runId, seatId: seat.seatId }
        let updated: Seat
        try {
          updated = promoting ? await call('promoteSeat', { ...address, name: name.trim() })
            : await call('renameSeat', { ...address, displayName: name.trim() })
        } catch (error) {
          if (promoting && String(error).includes(duplicateRoleName)) { setCollision(true); return }
          throw error
        }
        await done(updated)
      })
    }}>
      {promoting && <p>{t('promoteSeatHint').replace('{name}', () => name)}</p>}
      {collision && <Notice>{t('seatNameConflict')}</Notice>}
      {edit && <label>{t('name')}<input autoFocus required maxLength={80} value={name}
        onChange={e => setName(e.currentTarget.value)} /></label>}
      <Notice>{a.error}</Notice>
      <footer><button type="button" onClick={close} disabled={a.busy}>{t('cancel')}</button>
        <button className="rt-primary" disabled={a.busy || !name.trim() || (collision && taken(name))}>{t(action)}</button></footer>
    </form>
  </Modal>
}
