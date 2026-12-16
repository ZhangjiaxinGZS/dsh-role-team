import { useUi } from '../ui.js'

export function canReport(seats: readonly { seatId: string; parentSeatId: string | null; status?: string }[], leader: string, owner?: string) {
  if (!owner || owner === leader) return false
  const seat = seats.find(s => s.seatId === owner && (!s.status || s.status === 'active'))
  return !!seat?.parentSeatId && seats.some(s => s.seatId === seat.parentSeatId && (!s.status || s.status === 'active'))
}

export function ReportOption({ checked, change, disabled, label }: {
  checked: boolean; change(value: boolean): void; disabled?: boolean; label?: string
}) {
  const { t } = useUi()
  return <label className="rt-report-option">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={e => change(e.currentTarget.checked)} />
    <span>{label && <strong>{label} · </strong>}{t('scheduleReportOnce')}</span>
  </label>
}
