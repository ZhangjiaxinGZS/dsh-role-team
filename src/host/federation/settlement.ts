import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { ScopedBrief, TeamCharter } from '../../shared/federation-briefs.js'
import type { FederatedSeat } from '../../shared/federation.js'
import {
  collectInboxMessageIds, isDirectNoticeSource, isHumanInputSource, isInboundWorkMessage, isRelayInputSource,
  type ToolEffectClassifier, type ToolWorkEffect,
} from '../../shared/message-taxonomy.js'
import { writeScopesOverlap } from '../../shared/federation-tasks.js'
import { isDescendantOf, projectNeighborhood } from './topology.js'
import type { ScheduleBinding } from './schedules.js'
import { withFederationFile } from './tasks.js'
import {
  FederationTransport, binding, deliveryKey, federationDigest, firstLineSummary, isBufferedReport, queueByKey, rootBinding, sameRoot,
  messageScopes, type ScopeWarnings, type DeliveryReceipt, type RootBinding, type SettlementMessage, type StagedFlushReason,
} from './transport.js'

type ToolClassifiers = {
  classifyTool?: ToolEffectClassifier
  classifyDispatch?: (event: SessionEvent<'tool/ptc-dispatch-start'>) => ToolWorkEffect
}
type End = SessionEvent<'turn/end'>
type SettlementSchedule = Pick<ScheduleBinding, 'scheduleId' | 'ownerSeatId' | 'reportToParent' | 'status'>
type RootLog = Pick<Session, 'id' | 'isOwnSeq'> & { header: Pick<Session['header'], 'origin'> }
const delegation = z.strictObject({
  id: z.string(), from: binding, to: binding, createdAtSeq: z.int(),
  scopes: z.array(z.string()).optional(), independent: z.boolean().optional(),
  dispatchedAt: z.number().optional(),
  summary: z.string().optional(),
  taskId: z.string().optional(),
})
const claim = z.object({ owner: binding, seq: z.int(), briefId: z.string(), bindingRevision: z.int(), scopes: z.array(z.string()) })
type Claim = z.infer<typeof claim>
const pendingSchedule = z.strictObject({
  seat: binding,
  parent: binding,
  scheduleIds: z.array(z.string()),
  createdAt: z.number(),
})
type PendingSchedule = z.infer<typeof pendingSchedule>
const stagedReport = z.strictObject({
  id: z.string(),
  from: binding,
  parent: binding,
  turn: z.int(),
  text: z.string(),
  summary: z.string().optional(),
  causality: z.enum(['report', 'notice']),
  bufferedAt: z.number(),
})
export type StagedReport = z.infer<typeof stagedReport>
const delegationSchema = z.object({
  claims: z.array(claim).optional(),
  edges: z.array(delegation),
  closedIds: z.array(z.string()).default([]),
  pendingWakeups: z.array(binding).optional(),
  pendingSchedules: z.array(pendingSchedule).optional(),
  stagedReports: z.array(stagedReport).optional(),
})
type Delegation = z.infer<typeof delegationSchema>['edges'][number]
type Delegations = Map<string, Delegation>

export function extractStagedSummary(text: string): string {
  const lines = text.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
  const summaryLine = lines.length > 1 && lines[0].startsWith('[') ? lines[1] : (lines[0] ?? '')
  return firstLineSummary(summaryLine, 140)
}
export function isBarrierEdge(edge: { independent?: boolean }) {
  return !edge.independent
}
export type ActiveDelegation = {
  id: string; toSeatId: string; toDisplayName: string; toSessionId: string; toGeneration: number
  scopes?: string[]; independent?: boolean
}
export type DelegationsChanged = { runId: string; parentSessionId: string; remaining: number }
export type StragglerGuardConfig = {
  minWaitMs: number
  budgetMs: number
  coalesceMs: number
  scaleFactor?: number
  maxWakes?: number
}
export const DEFAULT_STRAGGLER_GUARD: StragglerGuardConfig = {
  minWaitMs: 30_000, budgetMs: 180_000, coalesceMs: 5_000, scaleFactor: 2, maxWakes: 3,
}
export function computeStragglerWindowMs(
  config: StragglerGuardConfig,
  count: number,
  firstDurationMs?: number,
): number {
  const { minWaitMs, budgetMs, scaleFactor = 2 } = config
  const fixedBudget = budgetMs / Math.max(1, count)
  const raw = firstDurationMs !== undefined
    ? Math.min(fixedBudget, scaleFactor * Math.max(0, firstDurationMs))
    : fixedBudget
  return Math.min(budgetMs, Math.max(minWaitMs, raw))
}
export function computeStragglerDelayMs(
  config: StragglerGuardConfig,
  count: number,
  elapsedMs: number,
  firstDurationMs?: number,
): number {
  const targetWindow = computeStragglerWindowMs(config, count, firstDurationMs)
  return Math.max(targetWindow - Math.max(0, elapsedMs), config.coalesceMs)
}
export type StragglerCheckpoint = { runId: string; parentSessionId: string; bufferedCount: number }
type BufferedWave = {
  runId: string; parent: RootBinding; firstBufferedAt: number; count: number; firstDurationMs?: number
  timer?: ReturnType<typeof setTimeout>
}
type PendingDelegationChange = { event?: DelegationsChanged; deliveryIds: Set<string>; unread: Set<string> }

type OwnershipWarnings = ScopeWarnings & {
  subtreeScopeConflicts?: { childSeat: string; childSeatId?: string; scopes: string[] }[]
}

// Match inside the ledger, then project only the caller's labels and local addresses.
function ownershipWarnings(seats: readonly FederatedSeat[], viewer: string, scopes: string[],
  open: readonly Delegation[], claims: Iterable<Claim>, send?: DeliveryReceipt): OwnershipWarnings {
  const { parent, children, siblings } = projectNeighborhood(seats, viewer)
  const visible = new Map([...children, ...siblings, ...(parent ? [parent] : [])].map(s => [s.seatId, s.displayName]))
  const self = seats.find(s => s.seatId === viewer)!
  visible.set(viewer, self.displayName)
  const ambiguous = (name: string) => [...visible.values()].filter(n => n === name).length > 1
  const conflicts = new Set<string>()
  const subtrees = new Map<string, Set<string>>()
  const warnings: OwnershipWarnings = {}
  function check(owner: string, occupied?: string[]) {
    if (!occupied?.length) return
    const overlap = scopes.filter(label => occupied.some(other => writeScopesOverlap(label, other)))
    if (!overlap.length) return
    if (!send) {
      const child = children.find(s => s.seatId === owner || isDescendantOf(seats, owner, s.seatId))
      if (child) {
        const labels = subtrees.get(child.seatId) ?? new Set<string>()
        for (const label of overlap) labels.add(label)
        subtrees.set(child.seatId, labels)
        return
      }
    }
    const name = visible.get(owner)
    if (name === undefined) warnings.externalScopeConflict = true
    else conflicts.add(ambiguous(name) ? name + ' (' + owner + ')' : name)
  }
  const target = send?.to.seatId ?? viewer
  for (const edge of open) {
    const owner = edge.to.seatId
    if (edge.id === send?.deliveryId || owner === target || (send?.intent === 'handoff' && owner === viewer)) continue
    // Subdivision of an incoming assignment is legitimate. A manager's personal claim is not a subdivision grant.
    if (isDescendantOf(seats, target, owner) || (send && isDescendantOf(seats, owner, target))) continue
    check(owner, edge.scopes)
  }
  for (const claim of claims) {
    if (claim.owner.seatId !== target) check(claim.owner.seatId, claim.scopes)
  }
  const subtreeScopeConflicts = children.flatMap(({ seatId, displayName }) => {
    const labels = subtrees.get(seatId)
    return labels ? [{ childSeat: displayName, ...(ambiguous(displayName) && { childSeatId: seatId }),
      scopes: scopes.filter(s => labels.has(s)) }] : []
  })
  if (conflicts.size) warnings.scopeConflicts = [...conflicts]
  if (subtreeScopeConflicts.length) warnings.subtreeScopeConflicts = subtreeScopeConflicts
  // A delivery acknowledgement does not release the prior owner. Never persist this observation.
  if (conflicts.size || subtreeScopeConflicts.length || warnings.externalScopeConflict)
    warnings.ownershipTransferState = 'pending_release'
  return warnings
}

function settlementKey(from: RootBinding, seq: number) {
  return JSON.stringify([from.runId, from.seatId, from.generation, from.sessionId, seq])
}

function countDelegations(edges: Iterable<Delegation>) {
  const counts = new Map<string, number>()
  for (const { from } of edges) counts.set(from.sessionId, (counts.get(from.sessionId) ?? 0) + 1)
  return counts
}

function hasUnseenReport(events: readonly SessionEvent[], ids?: Iterable<string>) {
  for (const id of ids ?? []) {
    if (!events.some(e => {
      if (e.type !== 'user/message') return false
      const { source } = e.data
      if ('deliveryId' in source && source.deliveryId === id) return true
      return 'stagedIds' in source && Array.isArray(source.stagedIds) && source.stagedIds.includes(id)
    }))
      return true
  }
  return false
}

function isDirectReport(r: DeliveryReceipt) {
  return r.kind === 'direct' && r.relation === 'parent' && (r.intent === 'report' || r.intent === undefined)
}

function isFinalDirectReport(r: DeliveryReceipt) {
  return isDirectReport(r) && r.final !== false
}

function isDownwardDelegation(r: DeliveryReceipt) {
  return r.kind === 'direct' && r.relation === 'child' && r.intent !== 'notice'
}

function delegationRoute(from: RootBinding, to: RootBinding) {
  return JSON.stringify([from.seatId, from.sessionId, from.generation, to.seatId, to.sessionId, to.generation])
}

function delegationRouteClass(from: RootBinding, to: RootBinding, independent?: boolean) {
  return delegationRoute(from, to) + (independent ? ':independent' : ':barrier')
}

// Sender seq belongs to a different session. Only an admitted message in
// this child's own log proves that the terminal turn can cover the assignment.
function unjournaledEnd(events: readonly SessionEvent[], edges: readonly Delegation[]) {
  const end = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
  if (end?.type !== 'turn/end' || end.data.reason.kind === 'forked') return
  // Normal settlement closes every open assignment on the route. Do not let
  // an old result close a newer order that is still queued or was never read.
  const missing = new Set(edges.map(edge => deliveryKey(edge.from.runId, 'direct', edge.id)))
  for (const event of events) {
    if (event.seq >= end.seq) break
    if (event.type !== 'user/message') continue
    const { source } = event.data
    if (source.kind === 'agent-message' && 'federationKey' in source && typeof source.federationKey === 'string')
      missing.delete(source.federationKey)
  }
  if (!missing.size) return end
}

function rememberDelegation(edges: Delegations, receipt: DeliveryReceipt, dispatchedAt?: number) {
  const { deliveryId: id, from, to, senderSeq: createdAtSeq } = receipt
  if (!edges.has(id)) edges.set(id, {
    id, from, to, createdAtSeq,
    ...(receipt.scopes && { scopes: receipt.scopes }),
    ...(receipt.independent && { independent: true }),
    ...(receipt.summary && { summary: receipt.summary }),
    ...(receipt.taskId && { taskId: receipt.taskId }),
    ...(dispatchedAt !== undefined && { dispatchedAt }),
  })
}

function closedEdgeDurationMs(closedEdges: readonly Delegation[], settledAt: number): number | undefined {
  let earliest: number | undefined
  for (const edge of closedEdges) {
    if (typeof edge.dispatchedAt === 'number') {
      earliest = earliest === undefined ? edge.dispatchedAt : Math.min(earliest, edge.dispatchedAt)
    }
  }
  return earliest === undefined ? undefined : Math.max(0, settledAt - earliest)
}
const reportSchema = z.object({
  key: z.string(), parent: binding.nullable(), text: z.string(),
  action: z.enum(['reference', 'silent', 'wake', 'no-parent']),
  status: z.enum(['pending', 'confirmed']), reference: z.string().optional(),
  causality: z.enum(['report', 'notice']).optional(),
  closedDelegations: z.array(z.string()).optional(),
  deferredDelegations: z.array(z.string()).optional(),
  deferScheduleIds: z.array(z.string()).optional(),
  dischargeScheduleReport: z.boolean().optional(),
  transfer: delegation.optional(),
  deliveryMode: z.enum(['inject', 'wake']).optional(),
  urgent: z.boolean().optional(),
})
export type SettlementReport = z.infer<typeof reportSchema>
interface FinishedTurn {
  key: string
  from: RootBinding
  parent: RootBinding | null
  end: End
  events: readonly SessionEvent[]
  pendingChildren: boolean
  unclaimedDeliveries?: ReadonlySet<string>
  recoveryGuard?: (edges: Delegations) => boolean
  interruptEpoch: number
}

function directDeliveryId(source: unknown): string | undefined {
  if (!source || typeof source !== 'object' || isDirectNoticeSource(source)) return
  const data = source as Record<string, unknown>
  if (data.kind === 'agent-message' && data.deliveryKind === 'direct' && typeof data.deliveryId === 'string')
    return data.deliveryId
}

function unclaimedDeliveriesAt(events: readonly SessionEvent[], endSeq: number): Set<string> {
  const admitted = new Set<string>()
  for (const event of events) {
    if (event.seq >= endSeq) break
    if (event.type !== 'user/message') continue
    const id = directDeliveryId(event.data.source)
    if (id) admitted.add(id)
  }
  const unclaimed = new Set<string>()
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) {
        const id = directDeliveryId(message.source)
        if (id && !admitted.has(id)) unclaimed.add(id)
      }
    } else if (event.type === 'user/message' && event.seq >= endSeq) {
      const id = directDeliveryId(event.data.source)
      if (id && !admitted.has(id)) unclaimed.add(id)
    }
  }
  return unclaimed
}
type Waiter = {
  turn: FinishedTurn
  resolve: (report: SettlementReport | undefined) => void
  reject: (error: unknown) => void
}

const READ_ONLY_TOOL_NAMES = new Set([
  'read', 'read_file', 'view_file', 'glob', 'grep', 'ls', 'find', 'search', 'list_files',
  'list_agents', 'wait_agent', 'present', 'todo_write', 'todo_read',
  'send_message', 'interrupt_agent', 'update_scoped_brief', 'update_team_charter',
  'team_task_list', 'team_task_get', 'team_task_create', 'team_task_update',
  'team_schedule_list', 'team_schedule_create', 'team_schedule_change',
])

function workspaceWriteTools(events: readonly SessionEvent[], classifiers: ToolClassifiers, sessionId: string): string[] {
  const { classifyTool = defaultToolEffect, classifyDispatch } = classifiers
  const tools = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/ptc-dispatch-start') {
      const { name, arguments: args } = event.data
      if (READ_ONLY_TOOL_NAMES.has(name)) continue
      const effect = classifyDispatch?.(event) ?? classifyTool(name, args, sessionId)
      if (effect === 'work') tools.add(name)
      continue
    }
    if (event.type === 'tool/call') {
      const { name, arguments: raw } = event.data
      if (READ_ONLY_TOOL_NAMES.has(name)) continue
      const effect = classifyTool(name, toolArguments(raw), sessionId)
      if (effect === 'work') tools.add(name)
    }
  }
  return [...tools]
}

const defaultToolEffect: ToolEffectClassifier = name =>
  name === 'present' || name === 'todo_write' || name === 'todo_read' ? 'non-work' : 'work'

function toolArguments(raw: string): unknown {
  try { return JSON.parse(raw) } catch { return raw }
}

function lastWorkSeq(events: readonly SessionEvent[], classifiers: ToolClassifiers, sessionId: string,
  notices: ReadonlySet<string>) {
  const { classifyTool = defaultToolEffect, classifyDispatch } = classifiers
  const inbox = collectInboxMessageIds(events)
  const dispatchEffects = new Map<SessionEvent, ToolWorkEffect>()
  const programEffects = new Map<string, ToolWorkEffect>()
  for (const event of events) if (event.type === 'tool/ptc-dispatch-start') {
    const { name, arguments: args, rootCallId, subCallId } = event.data
    const effect = notices.has(subCallId) ? 'non-work' : classifyDispatch?.(event) ?? classifyTool(name, args, sessionId)
    dispatchEffects.set(event, effect)
    if (programEffects.get(rootCallId) !== 'work') programEffects.set(rootCallId, effect)
  }
  return events.findLast(event => {
    if (event.type === 'user/message') return isInboundWorkMessage(event, inbox)
    if (event.type === 'tool/ptc-dispatch-start') return dispatchEffects.get(event) !== 'non-work'
    if (event.type !== 'tool/call') return false
    const { name, arguments: args, callId } = event.data
    if (notices.has(callId)) return false
    if (name === 'run_code') return programEffects.get(callId) !== 'non-work'
    return classifyTool(name, toolArguments(args), sessionId) !== 'non-work'
  })?.seq
}

export function scheduleReminderIds({ source, content }: Pick<SessionEvent<'user/message'>['data'], 'source' | 'content'>): string[] {
  if (String(source.kind) !== 'schedule') return []
  // Native delivery has only a source kind. The SDK puts IDs in fixed framing lines.
  const block = content.find(item => item.type === 'text')
  const [header, , line] = block?.text.split(/\r?\n/) ?? []
  const single = header === '[SCHEDULE REMINDER]' && line?.startsWith('schedule_id_json: ')
  const batch = header === '[SCHEDULE REMINDER BATCH]' && line?.startsWith('reminders_json: ')
  if (!line || (!single && !batch)) return []
  try {
    const data: unknown = JSON.parse(line.slice(line.indexOf(': ') + 2))
    if (single && typeof data === 'string') return [data]
    if (batch && Array.isArray(data)) return data.flatMap(row => typeof row?.schedule_id === 'string' ? [row.schedule_id] : [])
  } catch { /* Missing or malformed reminder framing. */ }
  return []
}

function matchesDelegation(edge: Delegation, from: RootBinding, to: RootBinding) {
  return sameRoot(edge.from, from) && sameRoot(edge.to, to)
}

function settlementLabel(sender: RootBinding, parent: RootBinding, seats: readonly FederatedSeat[]) {
  const labelOf = (seat: FederatedSeat) => seat.displayName.replace(/[\r\n]+/g, ' ').trim()
  const seat = seats.find(s => sameRoot(rootBinding(s), sender))
  const label = (seat && labelOf(seat)) || 'Member'
  const duplicates = seats.filter(s => s.status === 'active' && s.parentSeatId === parent.seatId && labelOf(s) === label)
  if (duplicates.length < 2) return label
  const short = (id: string) => id.match(/seat-[a-z0-9]+$/i)?.[0] ?? id.slice(0, 8)
  const suffix = short(sender.seatId)
  return label + '#' + (duplicates.filter(s => short(s.seatId) === suffix).length > 1
    ? federationDigest(sender.seatId).slice(0, 8) : suffix)
}

function selectSettlementOutput(events: readonly SessionEvent[], turn: End['data']['turn'], parent: RootBinding) {
  const lastIndex = events.findLastIndex(e => e.type === 'assistant/message' && e.data.turn === turn)
  // An empty tail can follow a collaborative steer. Never cross an intervention or a tool boundary.
  for (let i = lastIndex; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'turn/start' || event.type === 'turn/end' ||
      event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') break
    if (event.type === 'user/message') {
      const { source } = event.data
      if (isDirectNoticeSource(source)) continue
      if (isHumanInputSource(source) ||
        ('senderSeatId' in source && source.senderSeatId === parent.seatId) ||
        ('senderSessionId' in source && source.senderSessionId === parent.sessionId) ||
        ('relation' in source && source.relation === 'child')) break
    }
    if (event.type !== 'assistant/message') continue
    const blocks = event.data.message.content
    if (event.data.turn !== turn || blocks.some(b => b.type === 'tool-call')) break
    const body = blocks.map(b => {
      if (b.type === 'text') return b.text
      if (b.type === 'file' || b.type === 'image') return [b.attachment.name, b.attachment.attachmentId].filter(Boolean).join(' ')
      return ''
    }).filter(Boolean).join('\n').trim()
    if (body) return { body, selectedLast: event }
  }
  return { body: '', selectedLast: undefined }
}

function formatTurnFailureNote(
  endReason: End['data']['reason'],
  events: readonly SessionEvent[],
  en: boolean,
): string | undefined {
  if (endReason.kind === 'completed') return undefined
  const toolCalls = events.filter(e => e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start').length
  const progress = toolCalls > 0
    ? (en ? `after ${toolCalls} tool call(s)` : `已执行 ${toolCalls} 次工具调用后`)
    : (en ? 'before executing any tool (no workspace changes made)' : '执行任何工具前即中止（未产生新改动）')
  if (endReason.kind === 'error') {
    const err = 'error' in endReason && endReason.error && typeof endReason.error === 'object'
      ? endReason.error as { code?: unknown; message?: unknown }
      : undefined
    const code = typeof err?.code === 'string' && err.code && err.code !== 'UNKNOWN' ? `[${err.code}] ` : ''
    const rawMsg = typeof err?.message === 'string' ? err.message.replace(/\s+/gu, ' ').trim() : ''
    const msg = rawMsg.length > 240 ? rawMsg.slice(0, 239) + '…' : rawMsg
    if (!code && !msg) return undefined
    return en
      ? `Turn failed ${progress}: ${code}${msg}`
      : `本轮因系统或模型报错中断（${progress}）：${code}${msg}`
  }
  const cause = endReason.kind === 'aborted' ? endReason.reason?.kind : undefined
  if (cause === 'user') {
    return en
      ? `Interrupted manually by the user; do not automatically re-assign without confirmation. (${progress})`
      : `由用户手动中断，请勿未经确认自动重派。（${progress}）`
  }
  if (cause === 'parent') {
    return en ? `Interrupted by supervisor (${progress}).` : `由直属上级主动打断（${progress}）。`
  }
  if (cause === 'disposed') {
    return en
      ? `Interrupted by server restart or session shutdown (${progress}).`
      : `因服务重启或会话关闭中断（${progress}）。`
  }
  return undefined
}

async function plan(turn: FinishedTurn, receipts: DeliveryReceipt[], seats: readonly FederatedSeat[],
  edges: readonly Delegation[], classifiers: ToolClassifiers, listSchedules?: () => Promise<readonly SettlementSchedule[]>,
  locale?: 'zh' | 'en', suppressAborted = false, hasPendingScheduleReport = false): Promise<SettlementReport> {
  const { events, key, parent, end } = turn
  if (!parent) return { key, parent, action: 'no-parent', text: '', status: 'confirmed' }

  const en = locale === 'en'
  const inputs = events.filter(e => e.type === 'user/message')
  const human = inputs.some(e => isHumanInputSource(e.data.source))
  const allRelays = inputs.flatMap(({ data: { source } }) =>
    isRelayInputSource(source) && !isDirectNoticeSource(source) ? [source] : [])
  const relays = allRelays.filter(source => !('causality' in source && source.causality === 'notice'))
  const relay = relays.length > 0
  const scheduleIds = !human && !relay ? inputs.flatMap(e => scheduleReminderIds(e.data)) : []
  const origin = human ? (relay ? 'mixed' : 'human') : (relay ? 'agent' : 'system')
  const { body, selectedLast } = selectSettlementOutput(events, end.data.turn, parent)
  const reason = end.data.reason.kind
  const cancelCause = end.data.reason.kind === 'aborted' ? end.data.reason.reason?.kind : undefined
  const manualUserAbort = reason === 'aborted' && cancelCause === 'user'
  const header = '[' + [settlementLabel(turn.from, parent, seats) + ' (gen ' + turn.from.generation + ')',
    'turn ' + end.data.turn, origin, reason, ...(reason === 'completed' ? [] : [en ? 'partial result' : '部分结果'])].join(' · ') + ']'
  const failureNote = formatTurnFailureNote(end.data.reason, events, en)
  const deferred = turn.unclaimedDeliveries?.size ? [...turn.unclaimedDeliveries] : undefined
  const parentEdges = edges
    .filter(edge => matchesDelegation(edge, parent, turn.from) && !turn.unclaimedDeliveries?.has(edge.id))
    .map(edge => edge.id)
  const hasOpenChildren = turn.pendingChildren || edges.some(edge => sameRoot(edge.from, turn.from))
  const owesParent = parentEdges.length > 0 || relays.some(source =>
    (('senderSeatId' in source && source.senderSeatId === parent.seatId) ||
      ('senderSessionId' in source && source.senderSessionId === parent.sessionId)) &&
    !('causality' in source && source.causality === 'notice'))
  // Failed attempts can have both step/start and step/end without producing a model response.
  // A manual user stop of a single subordinate is intentional, not an unexpected crash, so keep normal Fan-In buffering.
  const hasAttemptedOutput = !!body || events.some(event => {
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') return true
    return event.type === 'assistant/message' && event.data.message.content.some(block =>
      block.type === 'tool-call' || (block.type === 'text' && block.text.trim().length > 0))
  })
  const urgent = reason !== 'completed' && !manualUserAbort && hasAttemptedOutput
  const wake = (causality: 'report' | 'notice', closesDelegation: boolean, output = body): SettlementReport => {
    const payload = failureNote
      ? (output ? `${failureNote}\n${output}` : failureNote)
      : (output || (en ? 'No final text in this turn' : '本轮无文本终稿'))
    return {
      key, parent, action: 'wake', status: 'pending', text: header + '\n' + payload,
      causality, closedDelegations: closesDelegation ? parentEdges : [],
      ...(deferred && { deferredDelegations: deferred }),
      ...(urgent && { urgent: true }),
    }
  }
  const silent: SettlementReport = { key, parent, action: 'silent', status: 'confirmed', text: '' }
  // A one-hop notification (including parked silent-sync memos) cannot discharge unrelated work or escalate upward.
  if (!human && !relay && !scheduleIds.length && allRelays.length > 0) {
    const inbox = collectInboxMessageIds(events)
    if (!inputs.some(e => !isRelayInputSource(e.data.source) && isInboundWorkMessage(e, inbox))) return silent
  }
  if (!human && !relay && !scheduleIds.length && !parentEdges.length && !hasPendingScheduleReport &&
      inputs.some(e => e.data.source.kind === 'subagent-settled' && e.data.source.form === 'notice')) {
    const inbox = collectInboxMessageIds(events)
    if (!inputs.some(e => e.data.source.kind !== 'subagent-settled' && isInboundWorkMessage(e, inbox))) return silent
  }
  // Apply the same reporting policy to failed reminders, without closing a live assignment.
  const hasReportableSchedule = scheduleIds.length > 0 && (!listSchedules || (await listSchedules()).some(row =>
    row.reportToParent && row.ownerSeatId === turn.from.seatId && scheduleIds.includes(row.scheduleId)))
  if (scheduleIds.length && !hasReportableSchedule) return silent
  if (reason !== 'completed') {
    if (reason === 'aborted' && suppressAborted) {
      return { key, parent, action: 'silent', status: 'confirmed', text: '', closedDelegations: parentEdges }
    }
    if (hasReportableSchedule || hasPendingScheduleReport) {
      return { ...wake('notice', false), ...(hasPendingScheduleReport && { dischargeScheduleReport: true }) }
    }
    return owesParent ? wake('report', !hasOpenChildren) : silent
  }

  // FYIs are non-work calls. They neither discharge nor defer the turn's settlement.
  const sent = receipts.filter(r => r.intent !== 'notice')
  const notices = new Set(receipts.filter(r => r.intent === 'notice').map(r => r.deliveryId))
  const lastWork = receipts.length ? lastWorkSeq(events, classifiers, turn.from.sessionId, notices) : undefined
  const candidates = sent.filter(r => r.senderSeq >= events[0].seq && r.senderSeq < end.seq &&
    (lastWork === undefined || lastWork <= r.senderSeq)).sort((a, b) => b.senderSeq - a.senderSeq)
  const direct = candidates.find(r => isFinalDirectReport(r) && sameRoot(r.to, parent))
  if (direct && !hasOpenChildren)
    return { key, parent, action: 'reference', reference: direct.deliveryId, status: 'confirmed', text: '',
      closedDelegations: parentEdges, ...(hasPendingScheduleReport && { dischargeScheduleReport: true }) }
  const question = candidates.find(r => r.relation === 'parent' && sameRoot(r.to, parent) && r.intent === 'question')
  if (question && !inputs.some(event => {
    const source = event.data.source
    return event.seq > question.senderSeq && (('senderSeatId' in source && source.senderSeatId === parent.seatId)
      || ('senderSessionId' in source && source.senderSessionId === parent.sessionId) || ('relation' in source && source.relation === 'child'))
  })) {
    // No subsequent work tool, no explicit final report, and no supervisor reply yet:
    // keep the delegation open regardless of closing filler text (e.g. "Waiting for reply").
    return {
      ...silent,
      reference: question.deliveryId,
      closedDelegations: [],
      ...(hasReportableSchedule && hasOpenChildren ? { deferScheduleIds: scheduleIds } : {}),
    }
  }

  if (hasReportableSchedule) {
    if (hasOpenChildren) return { ...silent, deferScheduleIds: scheduleIds }
    return { ...wake('notice', false), ...(hasPendingScheduleReport && { dischargeScheduleReport: true }) }
  }

  // Reading a parked FYI alone is not an assignment.
  if (!human && !relay && inputs.some(e => isDirectNoticeSource(e.data.source))) {
    const inbox = collectInboxMessageIds(events)
    if (!inputs.some(e => isInboundWorkMessage(e, inbox))) return silent
  }
  const relaySenders = relays.map(source => {
    const seatId = 'senderSeatId' in source ? source.senderSeatId : undefined
    const sessionId = 'senderSessionId' in source ? source.senderSessionId : undefined
    const sender = seats.find(seat => seat.seatId === seatId || seat.currentSessionId === sessionId)
    const sibling = 'relation' in source ? source.relation === 'sibling'
      : sender?.parentSeatId === parent.seatId && sender.seatId !== turn.from.seatId
    return {
      parent: seatId === parent.seatId || sessionId === parent.sessionId,
      child: 'relation' in source ? source.relation === 'parent' : sender?.parentSeatId === turn.from.seatId,
      sibling,
      // The edge belongs to the sender until transfer, then carries the handoff delivery ID.
      inboundHandoff: sibling && sender && sender.currentSessionId === sessionId &&
        'deliveryId' in source && (!('intent' in source) || source.intent === 'handoff') &&
        edges.some(edge => matchesDelegation(edge, parent, rootBinding(sender)) ||
          (edge.id === source.deliveryId && matchesDelegation(edge, parent, turn.from))),
    }
  })
  const fromChildOnly = !human && relay && relaySenders.every(sender => sender.child && !sender.parent)
  const fromSiblingOnly = !human && relay && relaySenders.every(sender => sender.sibling && !sender.parent && !sender.child)
  const fromNonParentRelaysOnly = !human && relay && relaySenders.every(sender => !sender.parent && (sender.child || sender.sibling))
  const hasInboundHandoff = relaySenders.some(sender => sender.inboundHandoff)
  if (human && !relay) {
    const writes = workspaceWriteTools(events, classifiers, turn.from.sessionId)
    if (!writes.length) return { ...silent, closedDelegations: [] }
    const label = settlementLabel(turn.from, parent, seats)
    const detailSummary = (body ? firstLineSummary(body, 120) : '') || writes.join(', ')
    const closeHint = parentEdges.length
      ? (en
        ? ' (If this completed your open delegation, call close_delegation to close it.)'
        : '（若本次操作已完成你此前的派单，可用 close_delegation 直接结单。）')
      : ''
    return {
      key,
      parent,
      action: 'wake',
      status: 'pending',
      deliveryMode: 'inject',
      causality: 'notice',
      closedDelegations: [],
      text: en
        ? `[Silent sync] ${label} performed write actions in direct user chat (${writes.join(', ')}): ${detailSummary}${closeHint}`
        : `[静默同步] ${label} 在与用户私聊中执行了写入操作（${writes.join('、')}）：${detailSummary}${closeHint}`,
    }
  }
  if (fromSiblingOnly && !hasInboundHandoff) return silent
  if (hasOpenChildren) return silent
  if ((fromChildOnly || (fromNonParentRelaysOnly && !hasInboundHandoff)) && !owesParent) {
    if (hasPendingScheduleReport) return { ...wake('notice', false), dischargeScheduleReport: true }
    return silent
  }

  if (!human && sent.length && sent.every(r => r.relation === 'sibling')) {
    const handoff = candidates.find(r => (r.intent === 'handoff' || r.intent === undefined) &&
      (!selectedLast || selectedLast.seq <= r.senderSeq || federationDigest(body) === r.textHash))
    if (handoff) {
      const ids = parentEdges
      const peer = seats.find(seat => seat.status === 'active' && seat.parentSeatId === parent.seatId &&
        sameRoot(rootBinding(seat), handoff.to))
      const closedEdges = edges.filter(edge => ids.includes(edge.id))
      const scopes = handoff.scopes ?? [...new Set(closedEdges.flatMap(edge => edge.scopes ?? []))]
      const independent = handoff.independent !== undefined
        ? handoff.independent
        : closedEdges.length > 0 && closedEdges.every(edge => edge.independent === true)
      const inheritedSummary = handoff.summary ?? closedEdges.find(edge => edge.summary)?.summary
      const inheritedTaskId = handoff.taskId ?? closedEdges.find(edge => edge.taskId)?.taskId
      if (!ids.length || peer) return {
        key, parent, action: 'silent', reference: handoff.deliveryId, status: 'pending', text: header + '\n' + (en ? 'Handed off to peer.' : '已向同级交接。'),
        ...(ids.length && {
          closedDelegations: ids,
          transfer: {
            id: handoff.deliveryId, from: parent, to: handoff.to, createdAtSeq: handoff.senderSeq,
            ...(scopes.length && { scopes }),
            ...(independent && { independent: true }),
            ...(inheritedSummary && { summary: inheritedSummary }),
            ...(inheritedTaskId && { taskId: inheritedTaskId }),
            dispatchedAt: Date.now(),
          },
        }),
      }
    }
  }
  const updates = receipts.filter(r => r.intent === 'notice' && sameRoot(r.to, parent)
    && r.senderSeq >= (lastWork ?? 0))
  if (updates.length) {
    const ids = new Set(updates.map(r => r.deliveryId))
    const messages = events.flatMap(event => {
      if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch-start') return []
      const call = event.data
      if (!ids.has('subCallId' in call ? call.subCallId : call.callId)) return []
      const args = typeof call.arguments === 'string' ? toolArguments(call.arguments) : call.arguments
      return args && typeof args === 'object' && 'message' in args && typeof args.message === 'string' ? [args.message] : []
    })
    const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim()
    if (!body.trim() || messages.some(text => normalize(text).includes(normalize(body)))) {
      return {
        ...wake('report', true, en ? 'Completed; see upward updates from this turn.' : '已完成，详见本轮上行同步。'),
        ...(hasPendingScheduleReport && { dischargeScheduleReport: true }),
      }
    }
  }
  if (!owesParent && hasPendingScheduleReport) {
    return { ...wake('notice', false), dischargeScheduleReport: true }
  }
  return { ...wake('report', true), ...(hasPendingScheduleReport && { dischargeScheduleReport: true }) }
}

function applyPlans(edges: Delegations, closed: Set<string>, reports: readonly SettlementReport[]) {
  for (const { transfer } of reports) if (transfer && !closed.has(transfer.id) && !edges.has(transfer.id))
    edges.set(transfer.id, transfer)
  for (const report of reports) for (const id of report.closedDelegations ?? []) {
    if (edges.delete(id)) closed.add(id)
  }
}

export class FederationSettlement {
  private queue: Waiter[] = []
  private scheduled?: NodeJS.Immediate
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly runQueues = new Map<string, Promise<unknown>>()
  private readonly delegationQueues = new Map<string, Promise<unknown>>()
  private readonly wakeupQueues = new Map<string, Promise<unknown>>()
  private readonly reconciledThrough = new Map<string, number>()
  private readonly delegationListeners = new Set<(event: DelegationsChanged) => void>()
  private readonly stragglerListeners = new Set<(event: StragglerCheckpoint) => void>()
  private readonly pendingDelegationChanges = new Map<string, Map<string, PendingDelegationChange>>()
  private readonly liveOpenByParent = new Map<string, Set<string>>()
  private readonly liveBarrierByParent = new Map<string, Set<string>>()
  private readonly bufferedWaves = new Map<string, BufferedWave>()
  private readonly stragglerWaveWakes = new Map<string, number>()
  private readonly suppressedAborts = new Set<string>()
  private readonly stragglerConfig: StragglerGuardConfig | null
  private disposed = false
  constructor(private readonly transport: FederationTransport,
    private readonly options: ToolClassifiers & {
      listSchedules?: (runId: string) => Promise<readonly SettlementSchedule[]>
      listBriefs?: (runId: string) => Promise<readonly ScopedBrief[]>
      readCharter?: (runId: string) => Promise<TeamCharter | null>
      isRunArchived?: (runId: string) => boolean
      isArchived?: (sessionId: string) => boolean
      hasActiveNativeSubagents?: (sessionId: string) => Promise<boolean>
      hasActiveBackgroundJobs?: (sessionId: string) => Promise<boolean> | boolean
      describeActiveBackgroundJobs?: (sessionId: string) => readonly string[]
      localeOf?: (runId: string) => 'zh' | 'en' | undefined
      stragglerGuard?: StragglerGuardConfig | false
      onReconcileError?: (error: unknown) => void
      onDelegationsClosed?: (runId: string, closed: readonly { id: string; taskId?: string }[]) => Promise<void> | void
    } = {}) {
    this.stragglerConfig = options.stragglerGuard === false ? null : (options.stragglerGuard ?? DEFAULT_STRAGGLER_GUARD)
    transport.setScopeCheck(receipt => this.scopeWarnings(receipt).catch(error => {
      // Diagnostics must never turn a confirmed delivery into a retry.
      this.options.onReconcileError?.(error)
      return {}
    }))
    transport.setReportGuard(async from => {
      const { open, staged } = await this.delegations(from.runId)
      if (open.some(edge => sameRoot(edge.from, from))) return { ok: false, reason: 'delegations_pending' }
      if (staged.some(row => sameRoot(row.parent, from))) return { ok: false, reason: 'delegations_pending' }
      if (this.pendingDelegationChanges.get(from.runId)?.get(from.sessionId)?.unread.size)
        return { ok: false, reason: 'delegations_pending' }
      if (await this.options.hasActiveNativeSubagents?.(from.sessionId))
        return { ok: false, reason: 'native_subagents_running' }
      if (await this.options.hasActiveBackgroundJobs?.(from.sessionId)) {
        const details = this.options.describeActiveBackgroundJobs?.(from.sessionId)
        return { ok: false, reason: 'background_jobs_running', ...(details?.length && { details: [...details] }) }
      }
      return { ok: true }
    })
    transport.setStageDirectReport(async (receipt, formattedText, rawText) => {
      const runId = receipt.from.runId
      const now = Date.now()
      const { result } = await this.delegations(runId, ({ edges, closed, staged, wakeups }) => {
        const own = [...edges.values()].filter(edge => matchesDelegation(edge, receipt.to, receipt.from))
        const ownIndependentOnly = !own.length || own.every(edge => edge.independent === true)
        const otherBarrier = [...edges.values()].some(edge =>
          sameRoot(edge.from, receipt.to) && !sameRoot(edge.to, receipt.from) && isBarrierEdge(edge))
        const hasExistingStaged = [...staged.values()].some(row => sameRoot(row.parent, receipt.to))
        if (ownIndependentOnly || (!otherBarrier && !hasExistingStaged)) {
          return { outcome: 'passthrough' as const, closedForTasks: [] as { id: string; taskId?: string }[], durationMs: undefined as number | undefined }
        }
        const closedForTasks: { id: string; taskId?: string }[] = []
        for (const edge of own) {
          closed.add(edge.id)
          edges.delete(edge.id)
          if (edge.taskId) closedForTasks.push({ id: edge.id, taskId: edge.taskId })
        }
        const durationMs = closedEdgeDurationMs(own, now)
        staged.set(receipt.deliveryId, {
          id: receipt.deliveryId,
          from: receipt.from,
          parent: receipt.to,
          turn: receipt.turn,
          text: formattedText,
          summary: firstLineSummary(rawText, 140),
          causality: 'report',
          bufferedAt: now,
        })
        if (otherBarrier) {
          return { outcome: 'held' as const, closedForTasks, durationMs }
        }
        wakeups.set(receipt.to.sessionId, receipt.to)
        return { outcome: 'flush' as const, closedForTasks, durationMs }
      })
      if (!result || result.outcome === 'passthrough') return { outcome: 'passthrough' }
      if (result.closedForTasks.length) {
        void Promise.resolve(this.options.onDelegationsClosed?.(runId, result.closedForTasks))
          .catch(error => this.options.onReconcileError?.(error))
      }
      if (result.outcome === 'held') {
        this.noteBufferedReport(runId, receipt.to, 1, result.durationMs)
        return { outcome: 'held' }
      }
      return {
        outcome: 'flush',
        flush: async () => { await this.flushStagedForParent(runId, receipt.to, 'wave') },
      }
    })
    transport.setReportBuffer(async (from, parent) => {
      const active = await this.activeDelegationsOf(from.runId, parent)
      const own = active.filter(edge => edge.toSeatId === from.seatId)
      if (!own.length || own.every(edge => edge.independent === true)) return false
      return active.some(edge => edge.toSeatId !== from.seatId && isBarrierEdge(edge))
    })
    transport.setIndependentReportCheck(async (from, parent) => {
      const active = await this.activeDelegationsOf(from.runId, parent)
      const own = active.filter(edge => edge.toSeatId === from.seatId)
      return !own.length || own.every(edge => edge.independent === true)
    })
    transport.onConfirmed(async (records, quiet, meta) => {
      if (meta?.abortedByInterrupt) {
        const abortedDownward = records.filter(r => r.status === 'confirmed' && isDownwardDelegation(r))
        if (abortedDownward.length) {
          await this.delegations(abortedDownward[0].from.runId, ({ edges, closed }) => {
            for (const r of abortedDownward) {
              closed.add(r.deliveryId)
              edges.delete(r.deliveryId)
            }
          })
        }
        return
      }
      for (const r of records) {
        if (r.status === 'confirmed' && !quiet.has(r.deliveryId) &&
          r.relation === 'parent' && r.intent === 'report' && r.final !== false)
          this.clearBufferedWave(r.to.sessionId)
      }
      const direct = records.filter(r => r.status === 'confirmed' && (isDownwardDelegation(r) || isFinalDirectReport(r)))
      if (!direct.length) return
      const runId = direct[0].from.runId
      let needsReconcile = false
      const closedForTasks: { id: string; taskId?: string }[] = []
      await this.delegations(runId, ({ edges, closed, replayedThrough, wakeups }) => {
        const quietParents = new Map<string, { parent: RootBinding; count: number; firstDurationMs?: number }>()
        const now = Date.now()
        for (const r of direct) {
          if (isDownwardDelegation(r) && !closed.has(r.deliveryId)) {
            let inheritedScopes: string[] | undefined
            if (r.replace && (r.confirmationOrder ?? 0) > replayedThrough) {
              const targetIndependent = r.independent === true
              const supersededScopes: string[] = []
              for (const edge of [...edges.values()]) {
                if (edge.id === r.deliveryId) continue
                if (!matchesDelegation(edge, r.from, r.to)) continue
                if ((edge.independent === true) !== targetIndependent) continue
                if (edge.scopes?.length) supersededScopes.push(...edge.scopes)
                closed.add(edge.id)
                edges.delete(edge.id)
              }
              if (!r.scopes?.length && supersededScopes.length) {
                inheritedScopes = [...new Set(supersededScopes)]
              }
            }
            const existing = edges.get(r.deliveryId)
            if (!existing && (r.confirmationOrder ?? 0) > replayedThrough) {
              rememberDelegation(edges, inheritedScopes ? { ...r, scopes: inheritedScopes } : r, now)
            } else if (existing && existing.dispatchedAt === undefined) {
              edges.set(r.deliveryId, {
                ...existing,
                dispatchedAt: now,
                ...(inheritedScopes && !existing.scopes?.length && { scopes: inheritedScopes }),
              })
            }
          }
          if ((r.confirmationOrder ?? 0) <= replayedThrough) continue
          if (isFinalDirectReport(r)) {
            const matched: Delegation[] = []
            for (const edge of edges.values()) if (matchesDelegation(edge, r.to, r.from)) {
              closed.add(edge.id)
              matched.push(edge)
              if (edge.taskId) closedForTasks.push({ id: edge.id, taskId: edge.taskId })
            }
            if (quiet.has(r.deliveryId) && matched.length > 0) {
              const durationMs = closedEdgeDurationMs(matched, now)
              const entry = quietParents.get(r.to.sessionId)
              if (entry) {
                entry.count++
                if (entry.firstDurationMs === undefined && durationMs !== undefined) entry.firstDurationMs = durationMs
              } else quietParents.set(r.to.sessionId, { parent: r.to, count: 1, firstDurationMs: durationMs })
            }
          }
        }
        if (quietParents.size) {
          const waitingBarrier = new Set([...edges.values()]
            .filter(edge => !closed.has(edge.id) && isBarrierEdge(edge))
            .map(edge => edge.from.sessionId))
          for (const { parent, count, firstDurationMs } of quietParents.values()) {
            if (!waitingBarrier.has(parent.sessionId)) {
              wakeups.set(parent.sessionId, parent)
              this.clearBufferedWave(parent.sessionId)
              needsReconcile = true
            } else {
              this.noteBufferedReport(runId, parent, count, firstDurationMs)
            }
          }
        }
      })
      if (closedForTasks.length) {
        void Promise.resolve(this.options.onDelegationsClosed?.(runId, closedForTasks))
          .catch(error => this.options.onReconcileError?.(error))
      }
      if (needsReconcile) void this.reconcile(runId).catch(error => this.options.onReconcileError?.(error))
    })
  }

  private async scopeWarnings(receipt: DeliveryReceipt) {
    const { from, scopes } = receipt
    const { open, claims } = await this.delegations(from.runId)
    return ownershipWarnings(this.transport.store.read(from.runId).seats, from.seatId, scopes ?? [], open, claims.values(), receipt)
  }

  async updateOwnScopes(owner: RootBinding, seq: number, brief: Pick<ScopedBrief, 'briefId' | 'bindingRevision' | 'text'>,
    values?: string[]) {
    const { runId, seatId, sessionId } = owner
    const { open, claims } = await this.delegations(runId, ({ claims: current }) => {
      if (!brief.text || values !== undefined) {
        const scopes = brief.text && messageScopes(values)
        if (scopes) current.set(sessionId, { owner, seq, scopes, briefId: brief.briefId, bindingRevision: brief.bindingRevision })
        else current.delete(sessionId)
      }
    })
    const ownScopes = claims.get(sessionId)?.scopes ?? []
    return { ownScopes, ...(ownScopes.length && ownershipWarnings(this.transport.store.read(runId).seats,
      seatId, ownScopes, open, claims.values())) }
  }

  async delegationStateOf(parent: RootBinding) {
    const { open, claims, staged } = await this.delegations(parent.runId)
    return {
      active: this.projectDirectDelegations(parent.runId, parent, open),
      ownScopes: claims.get(parent.sessionId)?.scopes ?? [],
      buffered: staged.some(row => sameRoot(row.parent, parent)),
    }
  }

  async deliveryBoundaryStateOf(seat: RootBinding, parent: RootBinding) {
    const { open, staged, pendingSchedules } = await this.delegations(seat.runId)
    const hasOpenChildren = this.transport.hasPendingChildren(seat.sessionId) ||
      open.some(edge => sameRoot(edge.from, seat)) ||
      staged.some(row => sameRoot(row.parent, seat)) ||
      Boolean(await this.options.hasActiveNativeSubagents?.(seat.sessionId)) ||
      Boolean(await this.options.hasActiveBackgroundJobs?.(seat.sessionId))
    const hasOpenParentEdge = open.some(edge => matchesDelegation(edge, parent, seat))
    const openParentEdgeIds = new Set(open
      .filter(edge => matchesDelegation(edge, parent, seat))
      .map(edge => edge.id))
    const parentToSiblingSessionIds = new Set(open
      .filter(edge => sameRoot(edge.from, parent) && !sameRoot(edge.to, seat))
      .map(edge => edge.to.sessionId))
    const pendingScheduleRow = pendingSchedules.get(seat.sessionId)
    const hasPendingScheduleReport = Boolean(pendingScheduleRow &&
      sameRoot(pendingScheduleRow.seat, seat) && sameRoot(pendingScheduleRow.parent, parent))
    return { hasOpenChildren, hasOpenParentEdge, openParentEdgeIds, parentToSiblingSessionIds, hasPendingScheduleReport }
  }

  async stagedReportsOfRun(runId: string): Promise<StagedReport[]> {
    const { staged } = await this.delegations(runId)
    return staged
  }

  async stagedReportsOfParent(runId: string, parent: RootBinding): Promise<StagedReport[]> {
    const { staged } = await this.delegations(runId)
    return staged.filter(row => sameRoot(row.parent, parent))
  }

  async activeDelegationsOf(runId: string, parent: RootBinding): Promise<ActiveDelegation[]> {
    const { open } = await this.delegations(runId)
    return this.projectDirectDelegations(runId, parent, open)
  }

  async openDelegationsOfRun(runId: string): Promise<Delegation[]> {
    const { open } = await this.delegations(runId)
    return open
  }

  /** Fast synchronous check used at agent/status('idle') before async drivers (e.g. /goal) fire. */
  hasOpenChildrenSync(runId: string, parentSessionId: string): boolean {
    return this.transport.hasPendingChildren(parentSessionId) ||
      Boolean(this.liveOpenByParent.get(runId)?.has(parentSessionId))
  }

  /** Fast synchronous check for open barrier (non-independent) delegations from this parent. */
  hasOpenBarrierDelegationsSync(runId: string, parentSessionId: string): boolean {
    return this.transport.hasPendingChildren(parentSessionId) ||
      Boolean(this.liveBarrierByParent.get(runId)?.has(parentSessionId))
  }

  /** Authoritative check against the durable delegation ledger for a parent seat. */
  async hasOpenChildren(runId: string, parentSessionId: string): Promise<boolean> {
    if (this.transport.hasPendingChildren(parentSessionId)) return true
    const { open, staged } = await this.delegations(runId)
    return open.some(edge => edge.from.sessionId === parentSessionId) ||
      staged.some(row => row.parent.sessionId === parentSessionId)
  }

  /** Host-only view of currently open paths from this parent. */
  async openSubtreeOf(parent: RootBinding) {
    const { open } = await this.delegations(parent.runId)
    const direct = this.projectDirectDelegations(parent.runId, parent, open)
    const byParent = Map.groupBy(open, edge => edge.from.sessionId)
    const edgeIds = new Set<string>()
    const sessionIds = new Set([parent.sessionId])
    if (direct.length) for (const id of sessionIds) {
      for (const edge of byParent.get(id) ?? []) {
        edgeIds.add(edge.id)
        sessionIds.add(edge.to.sessionId)
      }
    }
    return { direct, edgeIds, sessionIds }
  }

  private projectDirectDelegations(runId: string, parent: RootBinding, open: readonly Delegation[]): ActiveDelegation[] {
    const seats = new Map(this.transport.store.read(runId).seats.map(seat => [seat.seatId, seat]))
    const owner = seats.get(parent.seatId)
    if (owner?.status !== 'active' || !sameRoot(rootBinding(owner), parent)) return []
    return open.flatMap(({ id, from, to, scopes, independent }) => {
      if (!sameRoot(parent, from)) return []
      const target = seats.get(to.seatId)
      if (target?.status !== 'active' || target.parentSeatId !== parent.seatId || !sameRoot(rootBinding(target), to)) return []
      return [{ id, toSeatId: to.seatId, toDisplayName: target.displayName,
        toSessionId: to.sessionId, toGeneration: to.generation,
        ...(scopes && { scopes }), ...(independent && { independent: true }) }]
    })
  }

  onDelegationsChanged(listener: (event: DelegationsChanged) => void): () => void {
    this.delegationListeners.add(listener)
    return () => { this.delegationListeners.delete(listener) }
  }

  onStragglerCheckpoint(listener: (event: StragglerCheckpoint) => void): () => void {
    this.stragglerListeners.add(listener)
    return () => { this.stragglerListeners.delete(listener) }
  }

  private publishDelegationChange(event: DelegationsChanged) {
    for (const listener of [...this.delegationListeners]) {
      try { listener(event) } catch { /* Observers cannot undo a durable ledger write. */ }
    }
  }

  private publishStragglerCheckpoint(event: StragglerCheckpoint) {
    for (const listener of [...this.stragglerListeners]) {
      try { listener(event) } catch { /* Observers cannot undo a durable ledger write. */ }
    }
  }

  private clearBufferedWave(parentSessionId: string) {
    const wave = this.bufferedWaves.get(parentSessionId)
    if (!wave) return
    if (wave.timer) clearTimeout(wave.timer)
    this.bufferedWaves.delete(parentSessionId)
  }

  private clearAllBufferedWaves() {
    for (const wave of this.bufferedWaves.values()) {
      if (wave.timer) clearTimeout(wave.timer)
    }
    this.bufferedWaves.clear()
    this.stragglerWaveWakes.clear()
  }

  /** Cancel all pending straggler timers for a run (e.g. on interruptTeam or archiveTeam). */
  cancelRunTimers(runId: string) {
    for (const [parentSessionId, wave] of [...this.bufferedWaves]) {
      if (wave.runId !== runId) continue
      if (wave.timer) clearTimeout(wave.timer)
      this.bufferedWaves.delete(parentSessionId)
      this.stragglerWaveWakes.delete(parentSessionId)
    }
    for (const seat of this.transport.store.read(runId).seats) {
      this.stragglerWaveWakes.delete(seat.currentSessionId)
    }
  }

  /** Suppress upward aborted-turn wakeups for turns explicitly stopped by interruptTeam. */
  suppressAbortedTurns(entries: readonly { sessionId: string; turn: number }[]) {
    for (const { sessionId, turn } of entries) {
      this.suppressedAborts.add(`${sessionId}:${turn}`)
    }
  }

  /** Force-close all open delegations, staged reports, and pending schedule obligations for a run on interruptTeam. */
  async closeAllOpenDelegations(runId: string): Promise<string[]> {
    this.cancelRunTimers(runId)
    const { result } = await this.delegations(runId, ({ edges, closed, wakeups, staged, pendingSchedules }) => {
      const closedIds: string[] = []
      for (const id of edges.keys()) {
        closed.add(id)
        closedIds.push(id)
      }
      edges.clear()
      wakeups.clear()
      staged.clear()
      pendingSchedules.clear()
      return closedIds
    })
    this.cancelRunTimers(runId)
    return result ?? []
  }

  /**
   * Explicitly close or cancel open delegation(s) for a direct report from the supervisor's
   * ledger without waking an idle child. Persists a confirmed settlement record so cold replay
   * never resurrects manually closed delegations, and flushes any newly-unblocked staged reports.
   */
  async closeDelegationsBySupervisor(
    parent: RootBinding,
    targetSeatId: string,
    options: { reason: 'completed' | 'cancelled'; delegationId?: string; note?: string },
  ): Promise<{ closedIds: string[]; flushedStagedReports: boolean }> {
    const runId = parent.runId
    const { result } = await this.delegations(runId, async ({ edges, closed, wakeups, staged }) => {
      const matched = [...edges.values()].filter(edge => {
        if (!sameRoot(edge.from, parent) || edge.to.seatId !== targetSeatId) return false
        return options.delegationId ? edge.id === options.delegationId : true
      })
      if (!matched.length) {
        return {
          closedIds: [] as string[],
          closedForTasks: [] as { id: string; taskId?: string }[],
          needsReconcile: false,
        }
      }
      const closedIds: string[] = []
      const closedForTasks: { id: string; taskId?: string }[] = []
      for (const edge of matched) {
        closed.add(edge.id)
        edges.delete(edge.id)
        closedIds.push(edge.id)
        if (options.reason === 'completed' && edge.taskId) {
          closedForTasks.push({ id: edge.id, taskId: edge.taskId })
        }
      }
      await this.settlementJournal(runId, async (reports, save) => {
        reports.push({
          key: `supervisor-close:${randomUUID()}`,
          parent,
          action: 'silent',
          status: 'confirmed',
          text: options.note ?? '',
          closedDelegations: closedIds,
        })
        await save()
      })
      const remainingBarrier = [...edges.values()].some(edge =>
        sameRoot(edge.from, parent) && isBarrierEdge(edge))
      const hasStaged = [...staged.values()].some(row => sameRoot(row.parent, parent))
      let needsReconcile = false
      if (!remainingBarrier && hasStaged) {
        wakeups.set(parent.sessionId, parent)
        this.clearBufferedWave(parent.sessionId)
        needsReconcile = true
      }
      return { closedIds, closedForTasks, needsReconcile }
    })
    const closedIds = result?.closedIds ?? []
    if (result?.closedForTasks.length) {
      void Promise.resolve(this.options.onDelegationsClosed?.(runId, result.closedForTasks))
        .catch(error => this.options.onReconcileError?.(error))
    }
    let flushedStagedReports = false
    if (result?.needsReconcile) {
      const outcome = await this.flushStagedForParent(runId, parent, 'reconcile')
      flushedStagedReports = outcome === true
    }
    return { closedIds, flushedStagedReports }
  }

  /** Close a logical workstream (all open edges on the same from->to route & independent class) by representative ID (used by Task Board UI). */
  async closeDelegationById(
    runId: string,
    delegationId: string,
    reason: 'completed' | 'cancelled',
  ): Promise<{ closed: boolean; flushedStagedReports: boolean }> {
    const { open } = await this.delegations(runId)
    const target = open.find(item => item.id === delegationId)
    if (!target) return { closed: false, flushedStagedReports: false }
    const sameClass = open.filter(item =>
      sameRoot(item.from, target.from) &&
      sameRoot(item.to, target.to) &&
      Boolean(item.independent) === Boolean(target.independent))
    if (sameClass.length <= 1) {
      const res = await this.closeDelegationsBySupervisor(target.from, target.to.seatId, {
        reason,
        delegationId,
      })
      return { closed: res.closedIds.length > 0, flushedStagedReports: res.flushedStagedReports }
    }
    const ids = new Set(sameClass.map(item => item.id))
    let flushedStagedReports = false
    let closedAny = false
    for (const id of ids) {
      const res = await this.closeDelegationsBySupervisor(target.from, target.to.seatId, {
        reason,
        delegationId: id,
      })
      if (res.closedIds.length > 0) closedAny = true
      if (res.flushedStagedReports) flushedStagedReports = true
    }
    return { closed: closedAny, flushedStagedReports }
  }

  /** Deliver and drain host-staged reports for one parent seat via a single idempotent followup (or inject for wait_agent partial). */
  async flushStagedForParent(runId: string, parent: RootBinding, reason: StagedFlushReason): Promise<boolean | 'running'> {
    return this.track(queueByKey(this.wakeupQueues, runId + ':' + parent.sessionId, async () => {
      const readReady = async () => {
        if (this.disposed || !this.isActive(parent)) return null
        if (reason === 'straggler' && (this.runQueues.has(runId) ||
          this.queue.some(({ turn }) => turn.from.runId === runId && turn.parent && sameRoot(turn.parent, parent))))
          return null
        const { open, staged } = await this.delegations(runId)
        const items = staged.filter(row => sameRoot(row.parent, parent))
        if (!items.length) return null
        if (reason === 'straggler') {
          if (this.runQueues.has(runId) ||
            this.queue.some(({ turn }) => turn.from.runId === runId && turn.parent && sameRoot(turn.parent, parent)))
            return null
          if (!open.some(edge => sameRoot(edge.from, parent) && isBarrierEdge(edge))) return null
        } else if (reason === 'wave' || reason === 'reconcile') {
          if (open.some(edge => sameRoot(edge.from, parent) && isBarrierEdge(edge))) return null
        }
        return items
      }
      const snapshot = await readReady()
      if (!snapshot) {
        if (reason === 'wave' || reason === 'reconcile') {
          await this.delegations(runId, ({ wakeups }) => { wakeups.delete(parent.sessionId) })
        }
        return false
      }
      const res = await this.transport.deliverStagedReports(parent, snapshot, {
        reason,
        locale: this.options.localeOf?.(runId),
        isReady: async () => {
          const latest = await readReady()
          return !!latest && snapshot.every(item => latest.some(row => row.id === item.id))
        },
      })
      if (res.running) return 'running'
      if (!res.delivered) return false
      const deliveredIds = new Set(snapshot.map(row => row.id))
      await this.delegations(runId, ({ staged, wakeups }) => {
        for (const id of deliveredIds) staged.delete(id)
        if (reason === 'wave' || reason === 'reconcile') wakeups.delete(parent.sessionId)
      })
      if (res.deliveryId) this.releaseDelegationChanges(runId, [res.deliveryId, ...deliveredIds])
      if (reason !== 'partial') this.clearBufferedWave(parent.sessionId)
      return true
    }))
  }

  private noteBufferedReport(runId: string, parent: RootBinding, addedCount = 1, firstDurationMs?: number) {
    if (!this.stragglerConfig || this.disposed || addedCount <= 0) return
    const maxWakes = this.stragglerConfig.maxWakes ?? 3
    if ((this.stragglerWaveWakes.get(parent.sessionId) ?? 0) >= maxWakes) return
    const now = Date.now()
    let wave = this.bufferedWaves.get(parent.sessionId)
    if (wave) {
      if (wave.timer) clearTimeout(wave.timer)
      wave.runId = runId
      wave.parent = parent
      wave.count += addedCount
    } else {
      wave = { runId, parent, firstBufferedAt: now, count: addedCount, ...(firstDurationMs !== undefined && { firstDurationMs }) }
      this.bufferedWaves.set(parent.sessionId, wave)
    }
    const elapsed = Math.max(0, now - wave.firstBufferedAt)
    const delay = computeStragglerDelayMs(this.stragglerConfig, wave.count, elapsed, wave.firstDurationMs)
    const current = wave
    const timer = setTimeout(() => {
      if (this.bufferedWaves.get(parent.sessionId) !== current || current.timer !== timer) return
      // Clear before firing: never wake on an empty clock; re-arms only when a NEW child delivers (up to maxWakes).
      this.bufferedWaves.delete(parent.sessionId)
      current.timer = undefined
      void this.track(this.fireStragglerGuard(current)).catch(error => this.options.onReconcileError?.(error))
    }, Math.max(0, Math.ceil(delay)))
    timer.unref?.()
    current.timer = timer
  }

  private async fireStragglerGuard(wave: BufferedWave) {
    if (this.disposed) return
    await this.waitForRun(wave.runId)
    if (this.disposed) return
    const outcome = await this.flushStagedForParent(wave.runId, wave.parent, 'straggler')
    if (outcome === 'running' && !this.disposed) {
      const { open, staged } = await this.delegations(wave.runId)
      const count = staged.filter(row => sameRoot(row.parent, wave.parent)).length
      if (count > 0 && open.some(edge => sameRoot(edge.from, wave.parent) && isBarrierEdge(edge))) {
        this.stragglerWaveWakes.set(wave.parent.sessionId, (this.stragglerWaveWakes.get(wave.parent.sessionId) ?? 0) + 1)
        this.publishStragglerCheckpoint({
          runId: wave.runId,
          parentSessionId: wave.parent.sessionId,
          bufferedCount: count,
        })
      }
    } else if (outcome === true) {
      this.stragglerWaveWakes.set(wave.parent.sessionId, (this.stragglerWaveWakes.get(wave.parent.sessionId) ?? 0) + 1)
    }
  }

  private releaseDelegationChanges(runId: string, deliveryIds: Iterable<string>) {
    const pending = this.pendingDelegationChanges.get(runId)
    if (!pending) return
    const ids = new Set(deliveryIds)
    for (const [parentSessionId, change] of pending) {
      for (const id of ids) change.deliveryIds.delete(id)
      if (!change.deliveryIds.size) {
        pending.delete(parentSessionId)
        if (change.event) this.publishDelegationChange(change.event)
      }
    }
    if (!pending.size) this.pendingDelegationChanges.delete(runId)
  }

  private settlementJournal<T>(runId: string, work: (reports: SettlementReport[], save: () => Promise<void>) => Promise<T>) {
    return withFederationFile(this.transport.directory, 'settlements-' + federationDigest(runId) + '.json',
      (): SettlementReport[] => [], value => z.array(reportSchema).parse(value), work)
  }

  private async reconcileDelegations(runId: string, edges: Delegations, closed: Set<string>,
    outstanding: Map<string, Set<string>>) {
    const receipts = await this.transport.confirmedDelegationReceipts(runId)
    const delivered = new Set(receipts.filter(r => r.kind === 'settlement').map(r => r.deliveryId))
    const assignments = new Map(receipts.filter(isDownwardDelegation).map(r => [r.deliveryId, r.to]))
    const known = new Set(assignments.keys())
    const reports = await this.settlementJournal(runId, async rows => new Map(rows.map(r => [r.key, r])))
    const transfers = new Map([...reports.values()].flatMap(({ transfer }) => transfer ? [[transfer.id, transfer] as const] : []))
    for (const id of transfers.keys()) known.add(id)
    for (const id of closed) if (!known.has(id)) closed.delete(id)
    for (const report of reports.values()) {
      // A crash after sealing the close but before the splice must retain the same
      // delivery barrier until replay, even if the ledger already has zero edges.
      if (report.status === 'pending' && report.parent && report.causality === 'report' &&
        report.closedDelegations?.length && !delivered.has(report.key)) {
        const parent = report.parent
        const { seats } = this.transport.store.read(runId)
        if (report.closedDelegations.some(id => {
          const target = assignments.get(id) ?? transfers.get(id)?.to
          return target && seats.some(seat => seat.status === 'active' &&
            seat.parentSeatId === parent.seatId && sameRoot(rootBinding(seat), target))
        })) {
          const ids = outstanding.get(parent.sessionId) ?? new Set<string>()
          ids.add(report.key)
          outstanding.set(parent.sessionId, ids)
        }
      }
      if (report.status === 'confirmed' || report.deliveryMode || report.causality === 'report')
        for (const id of report.closedDelegations ?? []) if (known.has(id)) closed.add(id)
      if (report.transfer && !closed.has(report.transfer.id) && !edges.has(report.transfer.id))
        edges.set(report.transfer.id, report.transfer)
    }
    const resolvedRoutes = new Set<string>()
    const supersededRouteClasses = new Set<string>()
    const inheritedScopesByRouteClass = new Map<string, string[]>()
    // Walk newest first. Session-local seqs cannot order messages flowing in opposite directions.
    for (const r of receipts.toReversed()) {
      if (r.relation !== 'parent') {
        const edge = isDownwardDelegation(r) ? r : transfers.get(r.deliveryId)
        if (!edge) continue
        const routeClass = delegationRouteClass(edge.from, edge.to, edge.independent)
        if (resolvedRoutes.has(delegationRoute(edge.from, edge.to)) || supersededRouteClasses.has(routeClass)) {
          closed.add(r.deliveryId)
          if (supersededRouteClasses.has(routeClass) && edge.scopes?.length) {
            const existing = inheritedScopesByRouteClass.get(routeClass)
            if (existing) existing.push(...edge.scopes)
          }
        }
        if (!closed.has(r.deliveryId) && isDownwardDelegation(r)) rememberDelegation(edges, r)
        if (isDownwardDelegation(r) && r.replace) {
          supersededRouteClasses.add(routeClass)
          if (!r.scopes?.length && !inheritedScopesByRouteClass.has(routeClass)) {
            inheritedScopesByRouteClass.set(routeClass, [])
          }
        }
        continue
      }
      const report = reports.get(r.deliveryId)
      if (r.kind === 'direct') {
        if (isFinalDirectReport(r)) resolvedRoutes.add(delegationRoute(r.to, r.from))
      } else if (report?.closedDelegations !== undefined) {
        for (const id of report.closedDelegations) if (known.has(id)) closed.add(id)
      } else if (r.requestedMode !== 'inject' && report?.causality !== 'notice') {
        resolvedRoutes.add(delegationRoute(r.to, r.from))
      }
    }
    for (const edge of edges.values()) {
      if (edge.scopes?.length) continue
      const inherited = inheritedScopesByRouteClass.get(delegationRouteClass(edge.from, edge.to, edge.independent))
      if (inherited?.length) edge.scopes = [...new Set(inherited)]
    }
    return receipts.at(-1)?.confirmationOrder ?? 0
  }

  private isActive(root: RootBinding) {
    return !this.options.isArchived?.(root.sessionId) &&
      this.transport.store.read(root.runId).seats.some(seat => seat.status === 'active' && sameRoot(rootBinding(seat), root))
  }

  private delegations<T>(runId: string, update?: (state: {
    edges: Delegations; closed: Set<string>; replayedThrough: number; claims: Map<string, Claim>
    wakeups: Map<string, RootBinding>; recovered: ReadonlyMap<string, ReadonlySet<string>>
    staged: Map<string, StagedReport>; pendingSchedules: Map<string, PendingSchedule>
  }) => T | Promise<T>,
    waitForDelivery?: Map<string, Set<string>>) {
    return queueByKey(this.delegationQueues, runId, async () => {
      const changes: DelegationsChanged[] = []
      const recovered = new Map<string, Set<string>>()
      const value = await withFederationFile(this.transport.directory, 'delegations-' + federationDigest(runId) + '.json',
        (): z.infer<typeof delegationSchema> => ({ edges: [], closedIds: [] }),
        value => delegationSchema.parse(value), async (ledger, save) => {
          const edges = new Map(ledger.edges.map(edge => [edge.id, edge]))
          const closed = new Set(ledger.closedIds)
          const previousClaims = ledger.claims ?? []
          const claims = new Map(previousClaims.map(row => [row.owner.sessionId, row]))
          const previousWakeups = ledger.pendingWakeups ?? []
          const wakeups = new Map(previousWakeups.map(root => [root.sessionId, root]))
          const previousStaged = ledger.stagedReports ?? []
          const staged = new Map(previousStaged.map(row => [row.id, row]))
          const previousPendingSchedules = ledger.pendingSchedules ?? []
          const pendingSchedules = new Map(previousPendingSchedules.map(row => [row.seat.sessionId, row]))
          const replayedThrough = this.reconciledThrough.get(runId) ?? await this.reconcileDelegations(runId, edges, closed, recovered)
          const prune = () => {
            const seats = new Map(this.transport.store.read(runId).seats.map(seat => [seat.seatId, seat]))
            const detached: RootBinding[] = []
            const archived = this.options.isRunArchived?.(runId)
            const active = (root: RootBinding, seat?: FederatedSeat) => !archived && seat?.status === 'active' &&
              sameRoot(rootBinding(seat), root) && !this.options.isArchived?.(root.sessionId)
            for (const edge of edges.values()) {
              const from = seats.get(edge.from.seatId)
              const to = seats.get(edge.to.seatId)
              if (!closed.has(edge.id) && (!active(edge.from, from) || !active(edge.to, to) || to?.parentSeatId !== edge.from.seatId)) {
                closed.add(edge.id)
                if (active(edge.from, from)) detached.push(edge.from)
              }
              if (closed.has(edge.id)) edges.delete(edge.id)
            }
            if (claims.size) {
              const managers = new Set([...seats.values()].filter(s => s.status === 'active' &&
                !this.options.isArchived?.(s.currentSessionId)).map(s => s.parentSeatId))
              for (const [id, { owner }] of claims)
                if (!managers.has(owner.seatId) || !active(owner, seats.get(owner.seatId))) claims.delete(id)
            }
            for (const [id, row] of staged) {
              if (!active(row.parent, seats.get(row.parent.seatId))) staged.delete(id)
            }
            for (const [sessionId, row] of pendingSchedules) {
              const seat = seats.get(row.seat.seatId)
              const parent = seats.get(row.parent.seatId)
              if (!active(row.seat, seat) || !active(row.parent, parent) || seat?.parentSeatId !== row.parent.seatId)
                pendingSchedules.delete(sessionId)
            }
            const parentsWithBarrierChildren = new Set([...edges.values()].filter(isBarrierEdge).map(edge => edge.from.sessionId))
            for (const root of detached) if (!parentsWithBarrierChildren.has(root.sessionId)) wakeups.set(root.sessionId, root)
            for (const [sessionId, root] of wakeups)
              if (parentsWithBarrierChildren.has(sessionId) || !active(root, seats.get(root.seatId))) wakeups.delete(sessionId)
          }
          prune()
          const result = await update?.({ edges, closed, replayedThrough, wakeups, recovered, claims, staged, pendingSchedules })
          if (claims.size && (this.options.listBriefs || this.options.readCharter)) {
            // A cleared, moved or archived brief/charter cannot carry an old claim into its next binding.
            const briefs = this.options.listBriefs
              ? new Map((await this.options.listBriefs(runId)).map(b => [b.briefId, b]))
              : null
            let charterLoaded = false
            let charter: TeamCharter | null = null
            const leaderSeatId = this.transport.store.read(runId).run?.leaderSeatId
            for (const [id, row] of claims) {
              if (row.briefId === `charter:${runId}`) {
                if (!this.options.readCharter) continue
                if (!charterLoaded) {
                  charter = await this.options.readCharter(runId)
                  charterLoaded = true
                }
                if (!charter?.text || leaderSeatId !== row.owner.seatId)
                  claims.delete(id)
                continue
              }
              if (!briefs) continue
              const b = briefs.get(row.briefId)
              if (!b?.text || b.archived || b.bindingRevision !== row.bindingRevision ||
                b.ownerSeatId !== row.owner.seatId) claims.delete(id)
            }
          }
          prune()
          const open = [...edges.values()]
          const pending = [...wakeups.values()]
          const stagedList = [...staged.values()]
          const pendingScheduleList = [...pendingSchedules.values()]
          const activeParents = new Set<string>()
          const barrierParents = new Set<string>()
          for (const edge of open) {
            activeParents.add(edge.from.sessionId)
            if (isBarrierEdge(edge)) barrierParents.add(edge.from.sessionId)
          }
          for (const row of stagedList) activeParents.add(row.parent.sessionId)
          if (activeParents.size) this.liveOpenByParent.set(runId, activeParents)
          else this.liveOpenByParent.delete(runId)
          if (barrierParents.size) this.liveBarrierByParent.set(runId, barrierParents)
          else this.liveBarrierByParent.delete(runId)
          if (claims.size !== previousClaims.length || previousClaims.some(row => claims.get(row.owner.sessionId) !== row) ||
            open.length !== ledger.edges.length || open.some((edge, i) => edge !== ledger.edges[i]) ||
            closed.size !== ledger.closedIds.length || ledger.closedIds.some(id => !closed.has(id)) ||
            pending.length !== previousWakeups.length || pending.some((root, i) => root !== previousWakeups[i]) ||
            stagedList.length !== previousStaged.length || stagedList.some((row, i) => row !== previousStaged[i]) ||
            pendingScheduleList.length !== previousPendingSchedules.length ||
            pendingScheduleList.some((row, i) => row !== previousPendingSchedules[i])) {
            const before = countDelegations(ledger.edges)
            const after = countDelegations(open)
            const beforeBarrier = countDelegations(ledger.edges.filter(isBarrierEdge))
            const afterBarrier = countDelegations(open.filter(isBarrierEdge))
            const openIds = new Set(open.map(edge => edge.id))
            const closedCounts = new Map<string, number>()
            for (const edge of ledger.edges) {
              if (!openIds.has(edge.id))
                closedCounts.set(edge.from.sessionId, (closedCounts.get(edge.from.sessionId) ?? 0) + 1)
            }
            ledger.claims = claims.size ? [...claims.values()] : undefined
            ledger.edges = open
            ledger.closedIds = [...closed]
            ledger.pendingWakeups = pending.length ? pending : undefined
            ledger.stagedReports = stagedList.length ? stagedList : undefined
            ledger.pendingSchedules = pendingScheduleList.length ? pendingScheduleList : undefined
            await save()
            for (const parentSessionId of new Set([...before.keys(), ...after.keys()])) {
              const remaining = after.get(parentSessionId) ?? 0
              const barrierRemaining = afterBarrier.get(parentSessionId) ?? 0
              const closedCount = closedCounts.get(parentSessionId) ?? 0
              if (barrierRemaining === 0 && (beforeBarrier.get(parentSessionId) ?? 0) > 0) {
                this.clearBufferedWave(parentSessionId)
                this.stragglerWaveWakes.delete(parentSessionId)
              }
              if (remaining !== (before.get(parentSessionId) ?? 0) ||
                barrierRemaining !== (beforeBarrier.get(parentSessionId) ?? 0) || closedCount > 0)
                changes.push({ runId, parentSessionId, remaining })
            }
          }
          this.reconciledThrough.set(runId, replayedThrough)
          return { result, pending, open, claims, staged: stagedList, pendingSchedules }
        })
      const notifications = this.pendingDelegationChanges.get(runId) ?? new Map<string, PendingDelegationChange>()
      for (const [sessionId, deliveryIds] of recovered)
        notifications.set(sessionId, { deliveryIds, unread: new Set(deliveryIds) })
      for (const event of changes) {
        notifications.delete(event.parentSessionId)
        const deliveryIds = waitForDelivery?.get(event.parentSessionId) ?? recovered.get(event.parentSessionId)
        if (deliveryIds?.size) notifications.set(event.parentSessionId, { event, deliveryIds, unread: new Set(deliveryIds) })
        else this.publishDelegationChange(event)
      }
      if (notifications.size) this.pendingDelegationChanges.set(runId, notifications)
      else this.pendingDelegationChanges.delete(runId)
      return value
    })
  }

  reconcile(runId: string): Promise<void> {
    return this.track(queueByKey(this.wakeupQueues, runId, async () => {
      const { pending, open, staged } = await this.delegations(runId)
      const waitingBarrier = new Set(open.filter(isBarrierEdge).map(edge => edge.from.sessionId))
      const pendingBySession = new Map(pending.map(root => [root.sessionId, root]))
      const targets = new Map(pendingBySession)
      for (const row of staged) {
        if (!waitingBarrier.has(row.parent.sessionId) && this.isActive(row.parent)) {
          targets.set(row.parent.sessionId, row.parent)
        }
      }
      for (const root of targets.values()) {
        const hasStaged = staged.some(row => sameRoot(row.parent, root))
        if (hasStaged) {
          const reason: StagedFlushReason = pendingBySession.has(root.sessionId) ? 'reconcile' : 'wave'
          await this.flushStagedForParent(runId, root, reason)
        } else {
          const ready = async () => this.isActive(root) &&
            (await this.delegations(runId)).pending.some(target => sameRoot(target, root))
          if (await this.transport.wakeBufferedSettlements(root, ready, 'reconcile', this.options.localeOf?.(runId)))
            await this.delegations(runId, ({ wakeups }) => { wakeups.delete(root.sessionId) })
        }
      }
    }))
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work)
    const finished = () => { this.inFlight.delete(work) }
    void work.then(finished, finished)
    return work
  }

  /** After listeners are detached, drain queued turns, replay, and any work they admitted. */
  async flush(): Promise<void> {
    this.clearAllBufferedWaves()
    while (this.queue.length || this.inFlight.size) {
      if (this.queue.length) this.drain()
      await Promise.allSettled(this.inFlight)
    }
    this.clearAllBufferedWaves()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearAllBufferedWaves()
    await this.flush()
  }

  // Release ledger and journal locks before observing or delivering: resolving
  // the parent can itself bind a settlement observer.
  recoverPending(scope: Context, runId: string, parent?: RootBinding) {
    return this.track(this.replayPending(scope, runId, parent))
  }

  private async replayPending(scope: Context, runId: string, parent?: RootBinding) {
    // A crash can leave a durable turn/end before the first journal write.
    // Recover and prune the ledger first, including any confirmed direct receipts.
    const { open } = await this.delegations(runId)
    const routes = Map.groupBy(open.filter(edge => !parent || sameRoot(parent, edge.from)), edge => edge.to.sessionId)
    const rows = await this.settlementJournal(runId, async reports => reports)
    const recorded = new Set(rows.map(row => row.key))
    const seats = new Map(this.transport.store.read(runId).seats
      .filter(s => s.status === 'active' && !this.options.isArchived?.(s.currentSessionId))
      .map(s => [s.currentSessionId, s]))
    const parents = new Map<string, RootBinding>()
    const pending = new Map<string, Set<string>>()
    for (const row of rows) {
      if (parent && (!row.parent || !sameRoot(row.parent, parent))) continue
      if (row.status !== 'pending' && (parent || row.action !== 'wake')) continue
      const target = row.parent && seats.get(row.parent.sessionId)
      if (!target || !row.parent || !sameRoot(rootBinding(target), row.parent)) continue
      parents.set(row.parent.sessionId, row.parent)
      if (row.status !== 'pending') continue
      try {
        const [, , , id, seq] = JSON.parse(row.key)
        const child = seats.get(id)
        if (!child || child.parentSeatId !== target.seatId || row.key !== settlementKey(rootBinding(child), seq)) continue
        const keys = pending.get(id) ?? new Set<string>()
        keys.add(row.key)
        pending.set(id, keys)
      } catch (error) { this.options.onReconcileError?.(error) }
    }
    // Observe each candidate once without resolving a child agent. Release
    // all leases before submitting the batch to the normal settlement queue.
    for (const id of routes.keys()) if (!pending.has(id)) pending.set(id, new Set())
    const turns: Array<Parameters<FederationSettlement['settle']>> = []
    for (const [id, keys] of pending) {
      try {
        const child = seats.get(id)
        if (!child) continue
        const from = rootBinding(child)
        const sessionId = SessionId(id)
        const running = () => scope.agents?.get(sessionId)?.status === 'running'
        if (!keys.size && running()) continue
        using cut = await scope.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
        const { inheritedEventCount, header } = cut
        const session: RootLog = { id: sessionId, header, isOwnSeq: seq => seq >= inheritedEventCount }
        const events = await cut.data.readEvents(inheritedEventCount, cut.persistedEventCount)
        if (keys.size) {
          for (const event of events) {
            if (event.type === 'turn/end' && keys.delete(settlementKey(from, event.seq)))
              turns.push([from, session, events, event, undefined, unclaimedDeliveriesAt(events, event.seq)])
          }
          if (keys.size) throw new Error('Missing source turn for pending settlement: ' + id)
        }
        const route = routes.get(id)
        if (!route || running() || header.origin === 'subagent' || !sameRoot(route[0].to, from)) continue
        const end = unjournaledEnd(events, route)
        if (!end || recorded.has(settlementKey(from, end.seq))) continue
        // Recheck under the ledger lock: the worker may have resumed, moved,
        // or received new work while the observation was in flight.
        const ids = new Set(route.map(edge => edge.id))
        const guard = (edges: Delegations) => !running() &&
          route.every(edge => {
            const current = edges.get(edge.id)
            return current && matchesDelegation(current, edge.from, from)
          }) &&
          ![...edges.values()].some(edge => sameRoot(edge.to, from) && !ids.has(edge.id))
        turns.push([from, session, events, end, guard, unclaimedDeliveriesAt(events, end.seq)])
      } catch (error) { this.options.onReconcileError?.(error) }
    }
    await Promise.all(turns.map(async ([from, session, events, end, guard, unclaimed]) => {
      try {
        const result = await this.settle(from, session, events, end, guard, unclaimed)
        if (result?.status === 'pending' || (!result && !guard))
          throw new Error('Unconfirmed settlement for ' + from.sessionId)
      } catch (error) { this.options.onReconcileError?.(error) }
    }))
    const { open: currentOpen, staged: currentStaged } = await this.delegations(runId)
    const waitingBarrier = new Set(currentOpen.filter(isBarrierEdge).map(edge => edge.from.sessionId))
    const unblockedStagedParents = new Map<string, RootBinding>()
    for (const row of currentStaged) {
      if (parent && !sameRoot(parent, row.parent)) continue
      if (!waitingBarrier.has(row.parent.sessionId) && this.isActive(row.parent)) {
        unblockedStagedParents.set(row.parent.sessionId, row.parent)
      }
    }
    if (unblockedStagedParents.size) {
      for (const target of unblockedStagedParents.values()) {
        await this.flushStagedForParent(runId, target, 'wave')
      }
    }
    if (this.stragglerConfig && !this.disposed) {
      const { open: postOpen, staged: postStaged } = await this.delegations(runId)
      const barrierParents = new Map<string, RootBinding>()
      for (const edge of postOpen) {
        if (!isBarrierEdge(edge)) continue
        if (parent && !sameRoot(parent, edge.from)) continue
        const target = seats.get(edge.from.sessionId)
        if (!target || !sameRoot(rootBinding(target), edge.from)) continue
        barrierParents.set(edge.from.sessionId, edge.from)
      }
      for (const [parentId, parentBinding] of barrierParents) {
        if (this.bufferedWaves.has(parentId)) continue
        try {
          const live = scope.agents?.get(SessionId(parentId))
          if (live?.status === 'running') continue
          const bufferedCount = postStaged.filter(row => sameRoot(row.parent, parentBinding)).length
          if (bufferedCount > 0) this.noteBufferedReport(runId, parentBinding, bufferedCount)
        } catch (error) { this.options.onReconcileError?.(error) }
      }
    }
    return parents
  }

  /** Call with a seat-owned scope. Subscribe before observing the cut, including on hot reload. */
  bind(scope: Context, binding: RootBinding, session: Session, onError: (error: unknown) => void) {
    return this.track(this.observe(scope, binding, session, onError))
  }

  private async observe(scope: Context, binding: RootBinding, session: Session, onError: (error: unknown) => void) {
    if (session.id !== binding.sessionId || session.header.origin === 'subagent') return
    let buffer: SessionEvent[] | undefined = []
    let turnEvents: SessionEvent[] = []
    const pending: Promise<unknown>[] = []
    const observe = (event: SessionEvent, replay: boolean, replayEvents?: readonly SessionEvent[]) => {
      if (!session.isOwnSeq(event.seq)) return
      // A fast recipient can already be acting on the report while the sender is still flushing it.
      if (event.type === 'user/message') {
        const { source } = event.data
        if (source.kind === 'agent-message') {
          const unread = this.pendingDelegationChanges.get(binding.runId)?.get(binding.sessionId)?.unread
          if (unread) {
            if ('deliveryId' in source && typeof source.deliveryId === 'string') unread.delete(source.deliveryId)
            if ('stagedIds' in source && Array.isArray(source.stagedIds)) {
              for (const id of source.stagedIds) if (typeof id === 'string') unread.delete(id)
            }
          }
        }
        if (!replay && isBufferedReport(event.data))
          this.clearBufferedWave(binding.sessionId)
      }
      if (event.type === 'turn/start') turnEvents = [event]
      else if (turnEvents.length) turnEvents.push(event)
      if (event.type !== 'turn/end') return
      const unclaimed = replay && replayEvents ? unclaimedDeliveriesAt(replayEvents, event.seq) : undefined
      const done = (unclaimed
        ? this.settle(binding, session, turnEvents, event, undefined, unclaimed)
        : this.settle(binding, session, turnEvents, event)).then(report => {
        if (report?.status === 'pending') onError(new Error('Unconfirmed federation settlement ' + report.key))
      })
      if (replay) pending.push(done)
      else void done.catch(onError)
      turnEvents = []
    }
    const stop = scope.on('session/event', (source, event) => {
      if (source !== session) return
      if (buffer) buffer.push(event)
      else observe(event, false)
    })
    try {
      {
        using cut = await scope.sessionQuery.observeSession(session.id, { projectionMode: 'none' })
        const replayEvents = [
          ...cut.events.slice(Number(cut.inheritedEventCount)),
          ...buffer.filter(event => event.seq > cut.cursor),
        ]
        for (const event of replayEvents) observe(event, true, replayEvents)
        buffer = undefined
      }
      await Promise.all(pending)
    } catch (error) { stop(); throw error }
  }

  /** The seq range must begin with this turn's own start and end at the matching close. */
  async settle(from: RootBinding, session: RootLog, history: readonly SessionEvent[], end: End,
    recoveryGuard?: FinishedTurn['recoveryGuard'], unclaimedOverride?: ReadonlySet<string>) {
    if (session.id !== from.sessionId || session.header.origin === 'subagent' ||
      !session.isOwnSeq(end.seq) || end.data.reason.kind === 'forked') return
    const { seats } = this.transport.store.read(from.runId)
    const self = seats.find(s => s.seatId === from.seatId && s.status === 'active')
    if (!self || !sameRoot(rootBinding(self), from)) return
    const start = history.findLast(e => e.type === 'turn/start' && e.seq < end.seq && session.isOwnSeq(e.seq))
    if (start?.type !== 'turn/start' || start.data.turn !== end.data.turn) return
    const events = history.filter(e => e.seq >= start.seq && e.seq < end.seq && session.isOwnSeq(e.seq))
    if (events.some(e => e.type === 'turn/end')) return
    const key = settlementKey(from, end.seq)
    const parent = seats.find(s => s.status === 'active' && s.seatId === self.parentSeatId)
    // Freeze at turn/end, before another turn can claim an unread final or a prior batch can finish.
    const arriving = this.pendingDelegationChanges.get(from.runId)?.get(from.sessionId)?.unread
    const syncJobs = this.options.hasActiveBackgroundJobs?.(from.sessionId)
    const pendingChildren = this.transport.hasPendingChildren(from.sessionId) || hasUnseenReport(events, arriving) ||
      (typeof syncJobs === 'boolean' && syncJobs)
    const unclaimedDeliveries = unclaimedOverride ?? this.transport.queuedDeliveryIds(from.sessionId)
    const interruptEpoch = this.transport.interruptEpochOf(from.runId)
    const turn = { key, from, parent: parent ? rootBinding(parent) : null, end, events, pendingChildren, unclaimedDeliveries, recoveryGuard, interruptEpoch }
    return new Promise<SettlementReport | undefined>((resolve, reject) => {
      if (!this.scheduled) this.scheduled = setImmediate(() => this.drain())
      this.queue.push({ turn, resolve, reject })
    })
  }

  async waitForRun(runId: string): Promise<void> {
    // A turn can already be queued for the next immediate without a run promise.
    if (this.queue.some(({ turn }) => turn.from.runId === runId)) this.drain()
    await this.runQueues.get(runId)?.catch(() => {})
  }

  private drain() {
    clearImmediate(this.scheduled)
    this.scheduled = undefined
    const batch = this.queue
    this.queue = []
    for (const [runId, waiters] of Map.groupBy(batch, w => w.turn.from.runId))
      this.track(queueByKey(this.runQueues, runId, () => this.process(runId, waiters))
        .catch(error => { for (const w of waiters) w.reject(error) }))
  }

  private async process(runId: string, waiters: Waiter[]) {
    // A recipient can start from an inbox splice before its receipt and delegation are durable.
    await Promise.all(waiters.filter(({ turn }) => turn.events.some(e => e.type === 'user/message' &&
      e.data.source.kind === 'agent-message' && 'federationKey' in e.data.source))
      .map(({ turn }) => this.transport.waitForDeliveries(turn.from.sessionId)))
    // Publish each parent's committed count only once its corresponding reports have reached the inbox.
    const waitForDelivery = new Map<string, Set<string>>()
    const { result: processed, pending } = await this.delegations(runId, async ({ edges, closed, wakeups, recovered, claims, staged, pendingSchedules }) => {
      const batchEpoch = this.transport.interruptEpochOf(runId)
      const seats = this.transport.store.read(runId).seats
      const snapshot = [...edges.values()]
      return this.settlementJournal(runId, async (reports, save) => {
        const outbound = new Map<string, { message: SettlementMessage; report: SettlementReport; durationMs?: number }>()
        const stagedOnly = new Map<string, { report: SettlementReport; parent: RootBinding; durationMs?: number }>()
        const waveFlushParents = new Map<string, { parent: RootBinding; reportKeys: string[] }>()
        const byKey = new Map(reports.map(r => [r.key, r]))
        const { listSchedules } = this.options
        let schedules: Promise<readonly SettlementSchedule[]> | undefined
        const getSchedules = listSchedules && (() => schedules ??= listSchedules(runId))
        const plans = new Map<string, { turn: FinishedTurn; report: SettlementReport; fresh: boolean }>()
        for (const { turn } of waiters) {
          if (plans.has(turn.key)) continue
          let report = byKey.get(turn.key)
          const fresh = !report
          if (!report) {
            const abortedByRunInterrupt = turn.interruptEpoch < batchEpoch
            const abortKey = `${turn.from.sessionId}:${turn.end.data.turn}`
            const suppressAborted = this.suppressedAborts.delete(abortKey) && turn.end.data.reason.kind === 'aborted'
            if (abortedByRunInterrupt) {
              report = { key: turn.key, parent: turn.parent, action: 'silent', status: 'confirmed', text: '', closedDelegations: [] }
            } else {
              const receipts = await this.transport.directReceipts(turn.from, turn.end.data.turn)
              // A prior batch (or crash replay) may have closed this turn's last child
              // after turn/end. A durable close alone does not imply the model saw it.
              const assigned = new Set(receipts.filter(isDownwardDelegation).map(r => r.deliveryId))
              const last = assigned.size && reports.findLast(r => r.parent && sameRoot(r.parent, turn.from) &&
                r.causality === 'report' && r.closedDelegations?.some(id => assigned.has(id)))
              // The first settlement can itself restore a delivery from an earlier turn.
              // Recheck under the ledger lock, before recovered notifications are published.
              const arriving = recovered.get(turn.from.sessionId) ??
                this.pendingDelegationChanges.get(runId)?.get(turn.from.sessionId)?.unread
              const hasNativeChildren = Boolean(await this.options.hasActiveNativeSubagents?.(turn.from.sessionId))
              const hasBackgroundJobs = Boolean(await this.options.hasActiveBackgroundJobs?.(turn.from.sessionId))
              turn.pendingChildren ||= hasUnseenReport(turn.events, arriving) ||
                (!!last && hasUnseenReport(turn.events, [last.key])) ||
                hasNativeChildren ||
                hasBackgroundJobs
              const pendingSched = pendingSchedules.get(turn.from.sessionId)
              const hasPendingScheduleReport = Boolean(pendingSched && sameRoot(pendingSched.seat, turn.from) &&
                (!turn.parent || sameRoot(pendingSched.parent, turn.parent)))
              report = await plan(turn, receipts, seats, snapshot, this.options, getSchedules,
                this.options.localeOf?.(runId), suppressAborted, hasPendingScheduleReport)
            }
            if (turn.recoveryGuard && !turn.recoveryGuard(edges)) continue
            reports.push(report)
          }
          plans.set(turn.key, { turn, report, fresh })
        }

        const transfers = [...plans.values()].filter(({ fresh, report }) => fresh && report.transfer)
        if (transfers.length) {
          const receipts = await this.transport.confirmedDelegationReceipts(runId)
          const outcomes = new Map(reports.map(report => [report.key, report]))
          for (const { turn, report } of transfers) {
            const transfer = report.transfer!
            const handoff = (await this.transport.directReceipts(turn.from, turn.end.data.turn))
              .find(receipt => receipt.deliveryId === transfer.id)
            const alreadyReported = receipts.some(r => {
              if (r.relation !== 'parent' || !sameRoot(r.from, transfer.to) ||
                !sameRoot(r.to, transfer.from) || (r.confirmationOrder ?? 0) <= (handoff?.confirmationOrder ?? 0)) return false
              if (isFinalDirectReport(r)) return true
              const outcome = outcomes.get(r.deliveryId)
              return outcome?.causality === 'report' && !outcome.deferredDelegations?.includes(transfer.id)
            })
            const alreadyStaged = [...staged.values()].some(row => {
              if (!sameRoot(row.from, transfer.to) || !sameRoot(row.parent, transfer.from)) return false
              const outcome = outcomes.get(row.id)
              return !outcome?.deferredDelegations?.includes(transfer.id)
            })
            const sameBatch = [...plans.values()].find(({ turn, report }) => report.causality === 'report' &&
              report.parent && sameRoot(report.parent, transfer.from) && sameRoot(turn.from, transfer.to) &&
              turn.events.some(event => event.type === 'user/message' && 'deliveryId' in event.data.source &&
                event.data.source.deliveryId === transfer.id))
            if (alreadyReported || alreadyStaged || sameBatch) {
              const settled = sameBatch?.report ?? report
              settled.closedDelegations = [...settled.closedDelegations ?? [], transfer.id]
            }
          }
        }

        const batch = [...plans.values()]
        const edgeById = new Map<string, Delegation>(snapshot.map(edge => [edge.id, edge]))
        for (const { report } of batch) if (report.transfer && !edgeById.has(report.transfer.id))
          edgeById.set(report.transfer.id, report.transfer)
        const completedClosedForTasks: { id: string; taskId?: string }[] = []
        for (const { report } of batch) {
          if (report.action === 'silent' || report.transfer) continue
          for (const id of report.closedDelegations ?? []) {
            const edge = edgeById.get(id)
            if (edge?.taskId) completedClosedForTasks.push({ id: edge.id, taskId: edge.taskId })
          }
        }
        applyPlans(edges, closed, batch.map(({ report }) => report))
        for (const { turn, report } of batch) {
          if (report.deferScheduleIds?.length && report.parent) {
            const existing = pendingSchedules.get(turn.from.sessionId)
            const merged = [...new Set([
              ...(existing && sameRoot(existing.seat, turn.from) ? existing.scheduleIds : []),
              ...report.deferScheduleIds,
            ])]
            pendingSchedules.set(turn.from.sessionId, {
              seat: turn.from,
              parent: report.parent,
              scheduleIds: merged,
              createdAt: existing?.createdAt ?? Date.now(),
            })
          }
          if (report.dischargeScheduleReport) {
            pendingSchedules.delete(turn.from.sessionId)
          }
        }
        if (completedClosedForTasks.length) {
          void Promise.resolve(this.options.onDelegationsClosed?.(runId, completedClosedForTasks))
            .catch(error => this.options.onReconcileError?.(error))
        }
        // Replay can see earlier turns of this session. Only the registering turn or a later
        // close can release a claim, and only after both sides of the delegation have settled.
        for (const { turn } of batch) {
          const row = claims.get(turn.from.sessionId)
          if (row && sameRoot(row.owner, turn.from) && turn.end.seq >= row.seq &&
            ![...edges.values()].some(e => sameRoot(e.from, row.owner) || sameRoot(e.to, row.owner)))
            claims.delete(turn.from.sessionId)
        }
        const waitingBarrier = new Set([...edges.values()].filter(isBarrierEdge).map(edge => edge.from.sessionId))
        const settledAt = Date.now()
        // Count how many non-urgent barrier reports in this batch target each parent so simultaneous completions pack into one wave flush.
        const barrierCountInBatch = new Map<string, number>()
        for (const { report } of batch) {
          if (report.status !== 'pending' || !report.parent) continue
          const closedEdges = (report.closedDelegations ?? [])
            .map(id => edgeById.get(id))
            .filter((edge): edge is Delegation => edge !== undefined)
          const closedIndependentOnly = closedEdges.length > 0 && closedEdges.every(edge => edge.independent === true)
          if (report.action === 'wake' && !report.urgent && report.causality === 'report' && !closedIndependentOnly) {
            barrierCountInBatch.set(report.parent.sessionId, (barrierCountInBatch.get(report.parent.sessionId) ?? 0) + 1)
          }
        }
        for (const { turn, report } of batch) {
          if (report.status !== 'pending' || !report.parent) continue
          const closedEdges = (report.closedDelegations ?? [])
            .map(id => edgeById.get(id))
            .filter((edge): edge is Delegation => edge !== undefined)
          const closedIndependentOnly = closedEdges.length > 0 && closedEdges.every(edge => edge.independent === true)
          const durationMs = closedEdgeDurationMs(closedEdges, settledAt)
          const parentSessionId = report.parent.sessionId
          const parentHasBarrier = waitingBarrier.has(parentSessionId)
          const isHandoffNote = report.action === 'silent' && Boolean(report.transfer)
          const isBarrierReport = report.action === 'wake' && !report.urgent && report.causality === 'report' && !closedIndependentOnly
          const parentHasStaged = [...staged.values()].some(row => sameRoot(row.parent, report.parent!))
          const multiInBatch = (barrierCountInBatch.get(parentSessionId) ?? 0) > 1
          if (isHandoffNote || (isBarrierReport && parentHasBarrier)) {
            // Host-owned wave staging box: hold in delegations ledger without touching parent.inbox.nextStep.
            staged.set(report.key, {
              id: report.key,
              from: turn.from,
              parent: report.parent,
              turn: turn.end.data.turn,
              text: report.text,
              summary: extractStagedSummary(report.text),
              causality: 'report',
              bufferedAt: settledAt,
            })
            if (parentHasBarrier) {
              stagedOnly.set(report.key, { report, parent: report.parent, durationMs })
            } else {
              const entry = waveFlushParents.get(parentSessionId) ?? { parent: report.parent, reportKeys: [] }
              entry.reportKeys.push(report.key)
              waveFlushParents.set(parentSessionId, entry)
              wakeups.set(parentSessionId, report.parent)
            }
            continue
          }
          if (isBarrierReport && !parentHasBarrier && (parentHasStaged || multiInBatch)) {
            staged.set(report.key, {
              id: report.key,
              from: turn.from,
              parent: report.parent,
              turn: turn.end.data.turn,
              text: report.text,
              summary: extractStagedSummary(report.text),
              causality: 'report',
              bufferedAt: settledAt,
            })
            const entry = waveFlushParents.get(parentSessionId) ?? { parent: report.parent, reportKeys: [] }
            entry.reportKeys.push(report.key)
            waveFlushParents.set(parentSessionId, entry)
            wakeups.set(parentSessionId, report.parent)
            continue
          }
          report.deliveryMode ??= report.action !== 'wake' ? 'inject' : 'wake'
          const deliveryIds = waitForDelivery.get(parentSessionId) ?? new Set<string>()
          deliveryIds.add(turn.key)
          waitForDelivery.set(parentSessionId, deliveryIds)
          outbound.set(turn.key, {
            report,
            durationMs,
            message: {
              from: turn.from, toSeatId: report.parent.seatId, parent: report.parent,
              senderSeq: turn.end.seq, turn: turn.end.data.turn, text: report.text, deliveryId: report.key,
              mode: report.deliveryMode, causality: report.causality,
              ...(closedIndependentOnly ? { independent: true } : {}),
              ...(report.urgent ? { urgent: true } : {}),
            },
          })
          // If an urgent crash happened to be the last barrier child while siblings were staged, flush them too.
          if (!parentHasBarrier && parentHasStaged && report.urgent) {
            wakeups.set(parentSessionId, report.parent)
          }
        }
        // Hold delegationsChanged(remaining: 0) until waveFlushParents finishes splicing the packed followup.
        for (const [parentSessionId, { parent: target }] of waveFlushParents) {
          const items = [...staged.values()].filter(row => sameRoot(row.parent, target))
          if (!items.length) continue
          const batchId = items.length === 1
            ? items[0].id
            : 'wave:' + federationDigest(JSON.stringify(items.map(r => r.id)))
          const ids = waitForDelivery.get(parentSessionId) ?? new Set<string>()
          ids.add(batchId)
          waitForDelivery.set(parentSessionId, ids)
        }
        if (batch.some(({ fresh }) => fresh) || outbound.size || stagedOnly.size || waveFlushParents.size) await save()
        for (const { report } of transfers) {
          const { from, id } = report.transfer!
          if (!waitingBarrier.has(from.sessionId) && closed.has(id)) wakeups.set(from.sessionId, from)
        }
        return { batchEpoch, outbound, stagedOnly, waveFlushParents }
      })
    }, waitForDelivery)
    if (!processed) return
    const { batchEpoch, outbound, stagedOnly, waveFlushParents } = processed
    if (this.transport.interruptEpochOf(runId) !== batchEpoch) {
      for (const ids of waitForDelivery.values()) this.releaseDelegationChanges(runId, ids)
      const byKey = await this.settlementJournal(runId, async reports => new Map(reports.map(r => [r.key, r])))
      for (const w of waiters) w.resolve(byKey.get(w.turn.key))
      return
    }
    const confirmed = new Set<string>()
    const errors = new Map<string, unknown>()
    // Reports staged durably into delegations-<hash>.json are confirmed; arm straggler guard per parent.
    if (stagedOnly.size) {
      const byParent = new Map<string, { parent: RootBinding; count: number; firstDurationMs?: number }>()
      for (const [key, { parent, report, durationMs }] of stagedOnly) {
        confirmed.add(key)
        if (report.action === 'wake') {
          const entry = byParent.get(parent.sessionId)
          if (entry) {
            entry.count++
            if (entry.firstDurationMs === undefined && durationMs !== undefined) entry.firstDurationMs = durationMs
          } else byParent.set(parent.sessionId, { parent, count: 1, firstDurationMs: durationMs })
        }
      }
      for (const { parent, count, firstDurationMs } of byParent.values()) {
        this.noteBufferedReport(runId, parent, count, firstDurationMs)
      }
    }
    for (const group of Map.groupBy(outbound.values(), row => row.message.parent.sessionId).values()) {
      const current = this.transport.store.read(runId).seats
      const legal = group.filter(({ message: m }) => {
        const self = current.find(s => s.status === 'active' && s.seatId === m.from.seatId)
        const parent = current.find(s => s.status === 'active' && s.seatId === self?.parentSeatId)
        return self && parent && sameRoot(rootBinding(self), m.from) && sameRoot(rootBinding(parent), m.parent)
      })
      const discarded = group.filter(row => !legal.includes(row)).map(row => row.report.key)
      try {
        const results = await this.transport.sendSettlements(legal.map(r => r.message))
        for (const r of results) if (r.status === 'confirmed') confirmed.add(r.deliveryId)
        this.releaseDelegationChanges(runId, [...discarded, ...results.map(r => r.deliveryId)])
      } catch (error) {
        this.releaseDelegationChanges(runId, discarded)
        for (const r of legal) errors.set(r.report.key, error)
      }
    }
    for (const { parent, reportKeys } of waveFlushParents.values()) {
      try {
        const flushed = await this.flushStagedForParent(runId, parent, 'wave')
        if (flushed === true) {
          for (const key of reportKeys) confirmed.add(key)
        } else {
          // Parent became inactive or flush failed; release any held delegation change notifications.
          const pendingIds = waitForDelivery.get(parent.sessionId)
          if (pendingIds) this.releaseDelegationChanges(runId, pendingIds)
        }
      } catch (error) {
        const pendingIds = waitForDelivery.get(parent.sessionId)
        if (pendingIds) this.releaseDelegationChanges(runId, pendingIds)
        for (const key of reportKeys) errors.set(key, error)
      }
    }
    const delivered = [...confirmed].map(id => outbound.get(id)).filter((row): row is NonNullable<typeof row> => row !== undefined)
    const waking = new Set(delivered.filter(({ message }) => message.mode === 'wake').map(({ message }) => message.parent.sessionId))
    for (const parentSessionId of waking) this.clearBufferedWave(parentSessionId)

    const byKey = await this.settlementJournal(runId, async (reports, save) => {
      const byKey = new Map(reports.map(r => [r.key, r]))
      for (const key of confirmed) byKey.get(key)!.status = 'confirmed'
      if (confirmed.size) await save()
      return byKey
    })
    const remainingPending = pending.filter(root => !waveFlushParents.has(root.sessionId))
    if (remainingPending.length) void this.reconcile(runId).catch(error => this.options.onReconcileError?.(error))
    for (const w of waiters) {
      if (errors.has(w.turn.key)) w.reject(errors.get(w.turn.key))
      else w.resolve(byKey.get(w.turn.key))
    }
  }
}
