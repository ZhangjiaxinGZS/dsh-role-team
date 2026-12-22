import { useMemo } from 'react'
import { useUi } from '../ui.js'
import { useActivity } from './activity.js'

export function ActivityLabel({
  title,
  ids,
  leader,
  activeDelegationCount,
  pendingApprovalCount,
  busySessionIds,
}: {
  title: string
  ids: readonly string[]
  leader?: string
  activeDelegationCount?: number
  pendingApprovalCount?: number
  busySessionIds?: readonly string[]
}) {
  const { t } = useUi()
  const extraWorkingIds = useMemo(
    () => (busySessionIds?.length ? new Set(busySessionIds) : undefined),
    [busySessionIds],
  )
  const status = useActivity(ids, leader ?? '', leader !== undefined, {
    hasActiveDelegations: (activeDelegationCount ?? 0) > 0,
    pendingApproval: (pendingApprovalCount ?? 0) > 0,
    extraWorkingIds,
  })
  return (
    <span className="rt-activity-label" data-unread={status === 'seatUnread' || undefined}>
      <span className="rt-activity-slot" aria-hidden={status === 'seatIdle' || undefined}>
        {status !== 'seatIdle' && (
          <span role="img" aria-label={t(status)} title={t(status)} className="rt-seat-dot" data-status={status} />
        )}
      </span>
      <span>{title}</span>
    </span>
  )
}
