import type { SessionEvent } from '@deepseek-ai/dsh-session'

export const TEAM_CONTEXT_NOTICES = {
  'team-brief': { visibleInChat: false },
  'team-brief-reminder': { visibleInChat: false },
  'team-policy': { visibleInChat: false },
  'team-roster': { visibleInChat: false },
  'team-topology': { visibleInChat: true },
  'team-charter': { visibleInChat: true },
  'team-scoped-brief': { visibleInChat: true },
  'team-own-scoped-brief': { visibleInChat: true },
  'team-experience-recovery': { visibleInChat: false },
  'team-role-upgrade': { visibleInChat: false },
  'team-delegation-state': { visibleInChat: false },
  'team-delivery-boundary': { visibleInChat: false },
  'team-fan-in-ready': { visibleInChat: false },
  'team-retry-reminder': { visibleInChat: false },
  'team-task-reminder': { visibleInChat: true },
  'team-scoped-brief-reminder': { visibleInChat: true },
  'team-background-jobs': { visibleInChat: false },
  'team-background-job-stagnant': { visibleInChat: true },
  'team-background-job-blocked': { visibleInChat: true },
  'team-interrupted-snapshot': { visibleInChat: true },
} as const

const ambientKinds = new Set([
  'compact-checkpoint', 'runtime-context', 'time-context', 'skill-catalog', 'model-selection',
  'tool-registry', 'action-cards', 'working-directory', 'user-approval', 'plan-mode', 'ptc-mode',
  'cordis-host-runner', 'system-prompt', 'model', 'tool', 'repeat-tool-reminder',
])
const ambientForms = new Set(['snapshot', 'catalog', 'instructions', 'recall'])

function record(value: unknown) {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function sourceKind(source: unknown) {
  const kind = record(source)?.kind
  return typeof kind === 'string' ? kind : undefined
}

function isTeamNoticeKind(kind: string): kind is keyof typeof TEAM_CONTEXT_NOTICES {
  return Object.hasOwn(TEAM_CONTEXT_NOTICES, kind)
}

export function isSilentTeamNotice(source: unknown): boolean {
  const kind = sourceKind(source)
  return kind !== undefined && isTeamNoticeKind(kind) && !TEAM_CONTEXT_NOTICES[kind].visibleInChat
}

export function isHumanInputSource(source: unknown): boolean {
  const kind = sourceKind(source)
  return kind === 'user' || kind === 'retry' || kind === 'user-question-reply'
}

export function isRelayInputSource(source: unknown): boolean {
  const kind = sourceKind(source)
  return kind === 'agent-message' || kind === 'team-message'
}

/** A direct FYI is still transcript content. Scheduled settlements with causality=notice are actionable. */
export function isDirectNoticeSource(source: unknown): boolean {
  const data = record(source)
  return data?.kind === 'agent-message' && data.intent === 'notice' && data.deliveryKind === 'direct'
}

export function isKnownExternalTriggerSource(source: unknown): boolean {
  if (isDirectNoticeSource(source)) return false
  const kind = sourceKind(source)
  return isHumanInputSource(source) || isRelayInputSource(source) ||
    kind === 'schedule' || kind === 'subagent-settled' || kind === 'webhook' || kind === 'goal'
}

export function isAmbientContextSource(source: unknown): boolean {
  const kind = sourceKind(source)
  if (kind === undefined) return false
  const form = record(source)?.form
  return isTeamNoticeKind(kind) || ambientKinds.has(kind) ||
    (kind.startsWith('team-') && kind !== 'team-message') ||
    (typeof form === 'string' && ambientForms.has(form))
}

export function isTranscriptMessageSource(source: unknown): boolean {
  const kind = sourceKind(source)
  return isHumanInputSource(source) || isRelayInputSource(source) || kind === 'subagent-settled' || kind === 'schedule'
}

export function collectInboxMessageIds(events: readonly SessionEvent[]): { hasInboxEvents: boolean; ids: Set<string> } {
  const ids = new Set<string>()
  let hasInboxEvents = false
  const remember = (message: unknown) => {
    const id = record(message)?.id
    if (typeof id === 'string') ids.add(id)
  }
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced') {
      hasInboxEvents = true
      for (const message of event.data.inserted) remember(message)
    } else if (String(event.type) === 'agent/inbox/inserted') {
      hasInboxEvents = true
      remember(record(event.data)?.message)
    }
  }
  return { hasInboxEvents, ids }
}

export function isInboundWorkMessage(event: SessionEvent<'user/message'>,
  inbox?: { hasInboxEvents: boolean; ids: ReadonlySet<string> }): boolean {
  const { source, id } = event.data
  if (isAmbientContextSource(source) || isDirectNoticeSource(source)) return false
  if (isKnownExternalTriggerSource(source)) return true
  return inbox?.hasInboxEvents === true && inbox.ids.has(id)
}

export type ToolWorkEffect = 'work' | 'non-work'
export type ToolEffectClassifier = (name: string, args: unknown, sessionId?: string) => ToolWorkEffect
