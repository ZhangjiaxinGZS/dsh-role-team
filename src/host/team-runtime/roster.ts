import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { IndexRecord } from '../../shared/index.js'

type Seat = IndexRecord<'team_seats'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-roster': {
      kind: 'team-roster'
      form: 'notice'
      summary: string
      removedSeatIds: string[]
    }
  }
}

export interface RemovedMember {
  seatId: string
  displayName: string
  address: string
}

export function seatAddress(seats: readonly Seat[], seat: Seat): string {
  if (!seat.parentSeatId) return 'lead'
  const byId = new Map(seats.map((s) => [s.seatId, s]))
  const path = [seat.nativeAgentName]
  let parent = byId.get(seat.parentSeatId)
  while (parent?.parentSeatId) {
    path.unshift(parent.nativeAgentName)
    parent = byId.get(parent.parentSeatId)
  }
  return path.join('/')
}

export function removedNotice(removed: readonly RemovedMember[], english: boolean) {
  const header = english
    ? 'The following members have been removed from the team and are no longer available. Do not assign tasks or send messages to them:'
    : '以下成员已被移出团队，不再参与后续协作，请勿再向其派发任务或发送消息：'
  const lines = removed.map((m) =>
    english ? `- ${m.displayName} (${m.address})` : `- ${m.displayName}（地址：${m.address}）`,
  )
  return createUserMessage({
    source: {
      kind: 'team-roster',
      form: 'notice',
      summary: boundContextSummary(english ? 'Team roster updated' : '团队成员已更新'),
      removedSeatIds: removed.map((m) => m.seatId),
    },
    content: [
      {
        type: 'text',
        text: ['<team-roster-update>', header, ...lines, '</team-roster-update>'].join('\n'),
      },
    ],
  })
}
