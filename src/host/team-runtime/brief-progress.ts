import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { IndexRecord, TeamBrief } from '../../shared/index.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-brief-reminder': { kind: 'team-brief-reminder'; form: 'notice'; summary: string }
  }
}

const userThreshold = 6, dispatchThreshold = 10
type Position = Pick<SessionEvent, 'seq' | 'time'>

// Keep only the events needed to decide either threshold. A save can occur between
// a PTC start and its result, so keep in-flight IDs independent of the reset cursor.
export async function trackBriefProgress(scope: Context, agent: Agent, query: Context['sessionQuery']) {
  const turns: Position[] = [], dispatches: Position[] = []
  const pendingDispatches = new Set<string>()
  let sawHuman = false, afterReminder = 0
  function observe(event: SessionEvent) {
    if (event.type === 'turn/start') sawHuman = false
    if (event.type === 'user/message') {
      if (event.data.source.kind === 'team-brief-reminder') afterReminder = event.seq + 1
      if (event.data.source.kind !== 'user' || sawHuman || event.sourceEventSeqs?.length) return
      sawHuman = true
      turns.push({ seq: event.seq, time: event.time })
      if (turns.length > userThreshold) turns.shift()
      return
    }
    if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') return
    if (event.data.name !== 'send_message') return
    if (event.type === 'tool/ptc-dispatch-start') pendingDispatches.add(event.data.subCallId)
    if (event.type === 'tool/ptc-dispatch' && pendingDispatches.delete(event.data.subCallId)) return
    dispatches.push({ seq: event.seq, time: event.time })
    if (dispatches.length > dispatchThreshold) dispatches.shift()
  }

  // Subscribe before taking the cut so live events during a rebind are neither
  // missed nor replayed twice. The seat fiber owns this subscription.
  let backlog: SessionEvent[] | undefined = []
  scope.on('session/event', (session, event) => {
    if (session !== agent.session || !session.isOwnSeq(event.seq)) return
    if (backlog) backlog.push(event)
    else observe(event)
  })
  const replay = (events: readonly SessionEvent[], start: number) => {
    for (let i = start; i < events.length; i++) observe(events[i])
    for (const event of backlog!) if (event.seq >= events.length) observe(event)
    backlog = undefined
  }
  if (query.observeSession) {
    using cut = await query.observeSession(agent.id, { projectionMode: 'none' })
    replay(cut.events, cut.inheritedEventCount)
  } else {
    const cut = await query.readSession(agent.id)
    replay(cut.events, cut.inheritedEventCount)
  }

  return (brief: TeamBrief | null, reset: IndexRecord<'seat_generations'>['briefProgressReset'], english: boolean) => {
    const updated = brief ? Date.parse(brief.updatedAt) : 0
    const resetTime = reset ? Date.parse(reset.at) : updated
    const sinceReset = ({ seq, time }: Position) =>
      seq >= afterReminder && (reset?.fromSeq === undefined ? time > resetTime : seq >= reset.fromSeq)
    // The current human message is admitted only AFTER pre-step.
    const byTurns = turns.filter(sinceReset).length + 1 >= userThreshold
    if (!byTurns && dispatches.filter(sinceReset).length < dispatchThreshold) return
    const title = Array.from(brief?.text.trimStart().split(/\r?\n/, 1)[0] ?? '')
    const heading = title.slice(0, 40).join('') + (title.length > 40 ? '…' : '')
    const minutes = Math.max(0, Math.floor((Date.now() - updated) / 60_000))
    const progress = english
      ? (byTurns ? `at least ${userThreshold} user turns` : `at least ${dispatchThreshold} dispatches`)
      : (byTurns ? `至少 ${userThreshold} 轮用户消息` : `至少 ${dispatchThreshold} 次派单`)
    const text = brief
      ? english
        ? `The shared brief “${heading}” was updated ${minutes} min ago. Recent activity includes ${progress}. If the main stage, team-wide limits or acceptance criteria changed, use update_team_brief to refresh the current stage and stale progress while keeping goals, rules and decisions that still apply. Otherwise ignore this reminder.`
        : `共享简报「${heading}」距上次更新已过 ${minutes} 分钟，本次已累计${progress}。若主线阶段、全队红线或验收口径已变，请用 update_team_brief 刷新当前阶段与过期进展，保留仍生效的全局目标、规矩与决定；无变化则忽略。`
      : english ? 'There is no shared brief yet. If the team needs shared constraints or acceptance criteria, create one with update_team_brief.'
        : '目前尚无共享简报。如需对齐全队红线或验收口径，可用 update_team_brief 建立简报。'
    return createUserMessage({
      source: { kind: 'team-brief-reminder', form: 'notice', summary: boundContextSummary(english ? 'Shared brief check' : '团队简报复核提醒') },
      content: [{ type: 'text', text }],
    })
  }
}
