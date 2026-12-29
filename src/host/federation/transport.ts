import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { z } from 'zod'
import { FederationError, type FederatedSeat } from '../../shared/federation.js'
import { normalizeScopeLabel } from '../../shared/federation-tasks.js'
import { isDirectNoticeSource, isHumanInputSource } from '../../shared/message-taxonomy.js'
import type { FederationStore } from './store.js'
import { withFederationFile } from './tasks.js'
import { authorizeMessage } from './topology.js'

export const binding = z.object({ runId: z.string(), seatId: z.string(), sessionId: z.string(), generation: z.int().nonnegative() })
export type RootBinding = z.infer<typeof binding>
export function rootBinding(seat: FederatedSeat): RootBinding {
  return { runId: seat.runId, seatId: seat.seatId, sessionId: seat.currentSessionId, generation: seat.currentGeneration }
}
export function sameRoot(a: RootBinding, b: RootBinding) {
  return a.runId === b.runId && a.seatId === b.seatId && a.sessionId === b.sessionId && a.generation === b.generation
}
export function federationDigest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
function unavailable(): never { throw new FederationError('ADDRESS_UNAVAILABLE') }

export type DeliveryMode = 'steer' | 'followup' | 'inject' | 'wake'
export type DeliveryCausality = 'delegation' | 'report' | 'notice' | 'peer'
export const messageIntent = z.enum(['assign', 'question', 'handoff', 'report', 'notice'])
export type MessageIntent = z.infer<typeof messageIntent>

export type ReportNotReadyReason = 'delegations_pending' | 'native_subagents_running' | 'background_jobs_running'
export type ReportGuardResult = boolean | { ok: true } | { ok: false; reason: ReportNotReadyReason; details?: string[] }

/** No splice has occurred. The sender must resolve pending child work or background jobs first. */
export class ReportNotReady extends Error {
  readonly reason: ReportNotReadyReason
  readonly details?: readonly string[]
  constructor(message = 'Review outstanding child results before reporting.', reason: ReportNotReadyReason = 'delegations_pending', details?: readonly string[]) {
    super(message)
    this.reason = reason
    this.details = details
  }
}

export function rejectUpwardNotice(locale?: 'zh' | 'en'): never {
  throw new Error(locale === 'zh'
    ? '不能向直属上级发送 notice。需要答复请使用 question，汇报结果请结束本轮，由系统自动结算。'
    : 'Cannot send notice to your parent. Use question for a reply or end your turn for automatic settlement.')
}

export function queueByKey<T>(queues: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>) {
  const current = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
  queues.set(key, current)
  const release = () => { if (queues.get(key) === current) queues.delete(key) }
  void current.then(release, release)
  return current
}

export type ScopeWarnings = {
  scopeConflicts?: string[]
  externalScopeConflict?: true
  ownershipTransferState?: 'pending_release'
}

export type IdleNotice = {
  accepted: false; status: 'not_sent'; reason: 'recipient_idle'; recipientWoken: false; guidance: string
}

export function messageScopes(values?: string[]) {
  const scopes = new Set(values?.map(normalizeScopeLabel).filter(Boolean))
  return scopes.size ? [...scopes] : undefined
}

export function firstLineSummary(text: string, maxChars = 140): string {
  const line = text
    .split(/\r?\n/u)
    .map(s => s.trim())
    .find(Boolean) ?? ''
  const chars = Array.from(line)
  return chars.length <= maxChars ? line : chars.slice(0, maxChars - 1).join('') + '…'
}

export interface FederationMessage {
  /** Host-owned identity and last observed sender seq at dispatch, never taken from tool arguments. */
  from: RootBinding
  turn: number
  senderSeq: number
  toSeatId: string
  deliveryId: string
  text: string
  summary?: string
  taskId?: string
  final?: boolean
  locale?: 'zh' | 'en'
  mode: DeliveryMode
  causality?: DeliveryCausality
  intent?: MessageIntent
  scopes?: string[]
  independent?: boolean
  replace?: boolean
  urgent?: boolean
}
export interface SettlementMessage extends FederationMessage { parent: RootBinding }
const receipt = z.object({
  from: binding, to: binding, deliveryId: z.string(), turn: z.int(), senderSeq: z.int(),
  relation: z.enum(['parent', 'sibling', 'child']), kind: z.enum(['direct', 'settlement']),
  topologyRevision: z.int(), textHash: z.string(), requestedMode: z.enum(['steer', 'followup', 'inject', 'wake']),
  scopes: z.array(z.string()).optional(), intent: messageIntent.optional(), independent: z.boolean().optional(),
  replace: z.boolean().optional(),
  urgent: z.boolean().optional(),
  final: z.boolean().optional(),
  summary: z.string().optional(),
  taskId: z.string().optional(),
  status: z.enum(['unconfirmed', 'confirmed']),
  confirmationOrder: z.int().positive().optional(),
})
export type DeliveryReceipt = z.infer<typeof receipt>
const receipts = z.array(receipt)

function defaultIntent(relation: DeliveryReceipt['relation'], kind: DeliveryReceipt['kind']): MessageIntent {
  if (relation === 'child') return 'assign'
  return relation === 'parent' && kind === 'settlement' ? 'report' : 'question'
}

function directMessageText(message: FederationMessage, relation: DeliveryReceipt['relation'], sender: string, intent: MessageIntent, scopes?: string[]) {
  const zh = message.locale === 'zh'
  const milestone = relation === 'parent' && intent === 'report' && message.final === false
  const label = milestone
    ? (zh ? '阶段汇报' : 'Milestone update')
    : (zh
      ? { parent: '下属来信', child: '上级来信', sibling: '同级来信' }
      : { parent: 'Direct report', child: 'Supervisor message', sibling: 'Peer message' })[relation]
  const hint = relation !== 'sibling' ? '' : zh
    ? ' 纯文字不会发回同级。仅需实质回复时用 send_message，无需礼貌回复收到。'
    : ' Plain text is not sent back. Use send_message only for substantive replies. Skip courtesy acknowledgments.'
  const name = sender.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim()
  const scopeLine = scopes?.length ? (zh
    ? '本次派单范围 ' + JSON.stringify(scopes) + '。未列出的共享或相邻项不自动归属任何人，先核实再动。'
    : 'Current assignment scope ' + JSON.stringify(scopes) + '. Confirm unlisted shared or adjacent items before acting. Omission does not determine ownership.') + '\n' : ''
  return '[' + label + ' · ' + name + ' · ' + intent + ']' + hint + '\n' + scopeLine + message.text
}

function legacyIntent(receipt: DeliveryReceipt): MessageIntent {
  if (receipt.relation === 'parent') return 'report'
  return receipt.relation === 'child' ? 'assign' : 'handoff'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-fan-in-ready': { kind: 'team-fan-in-ready'; form: 'notice'; reason?: 'reconcile' | 'straggler' | 'quiescence' }
    'team-background-job-stagnant': { kind: 'team-background-job-stagnant'; form: 'notice'; jobIds: string[]; nudgeCount: number }
    'team-background-job-blocked': { kind: 'team-background-job-blocked'; form: 'notice'; seatId: string; jobIds: string[] }
  }
}

export const DEFAULT_QUESTION_COALESCE_MS = 1500

export type StagedFlushReason = 'wave' | 'reconcile' | 'straggler' | 'partial'
export type StagedReportInput = {
  id: string
  from: RootBinding
  parent: RootBinding
  turn: number
  text: string
  causality: 'report' | 'notice'
}
export type DirectStageResult =
  | { outcome: 'passthrough' }
  | { outcome: 'held' }
  | { outcome: 'flush'; flush: () => Promise<void> }

type CoalescedEntry = {
  runId: string
  target: RootBinding
  key: string
  deliveryId: string
  message: UserMessage
}
type CoalescedBatch = {
  runId: string
  target: RootBinding
  entries: CoalescedEntry[]
  deadlineAt: number
  timer: ReturnType<typeof setTimeout>
}

function packCoalescedQuestions(entries: readonly CoalescedEntry[]): UserMessage {
  if (entries.length === 1) return entries[0].message
  const last = entries[entries.length - 1]
  const text = entries.map(e =>
    e.message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
  ).join('\n\n')
  const src = last.message.source as Record<string, unknown>
  return createUserMessage({
    source: {
      ...src,
      deliveryMode: 'followup',
      coalescedIds: entries.map(e => e.deliveryId),
    } as unknown as UserMessage['source'],
    content: [{ type: 'text', text }],
  })
}

export class QuestionCoalescer {
  private readonly batches = new Map<string, CoalescedBatch>()
  coalesceMs: number
  constructor(
    private readonly onExpire: (sessionId: string) => void,
    options?: { coalesceMs?: number },
  ) {
    this.coalesceMs = Math.max(0, options?.coalesceMs ?? DEFAULT_QUESTION_COALESCE_MS)
  }

  hasPending(sessionId: string): boolean {
    const batch = this.batches.get(sessionId)
    return !!batch && batch.entries.length > 0
  }

  enqueue(entry: CoalescedEntry): void {
    const sessionId = entry.target.sessionId
    const existing = this.batches.get(sessionId)
    if (existing) {
      if (!existing.entries.some(e => e.key === entry.key)) existing.entries.push(entry)
      return
    }
    const deadlineAt = Date.now() + this.coalesceMs
    const timer = setTimeout(() => {
      if (this.batches.get(sessionId)?.timer !== timer) return
      this.onExpire(sessionId)
    }, this.coalesceMs)
    timer.unref?.()
    this.batches.set(sessionId, {
      runId: entry.runId,
      target: entry.target,
      entries: [entry],
      deadlineAt,
      timer,
    })
  }

  take(sessionId: string): CoalescedBatch | undefined {
    const batch = this.batches.get(sessionId)
    if (!batch) return undefined
    clearTimeout(batch.timer)
    this.batches.delete(sessionId)
    return batch
  }

  discardRun(runId: string): void {
    for (const [sessionId, batch] of [...this.batches]) {
      if (batch.runId !== runId) continue
      clearTimeout(batch.timer)
      this.batches.delete(sessionId)
    }
  }

  dispose(): void {
    for (const batch of this.batches.values()) clearTimeout(batch.timer)
    this.batches.clear()
  }
}

export interface Recipient {
  /** Only matches this recipient's own inserted or claimed federation messages. */
  accepted(): Promise<ReadonlySet<string>>
  isRunning?(): boolean
  hasBufferedSettlements?(): boolean
  enqueue(mode: Exclude<DeliveryMode, 'wake'>, message: UserMessage): void
  flush(): Promise<boolean>
}
export interface FederationHost {
  resolveAgent(sessionId: string): Promise<Recipient>
  hasUnreadReport?(sessionId: string): boolean
  hasPendingHumanInput?(sessionId: string): boolean
  queuedDeliveryIds?(sessionId: string): ReadonlySet<string>
}

export function isBufferedReport({ source }: UserMessage) {
  if ('causality' in source && source.causality === 'notice') return false
  return source.kind === 'agent-message' && 'deliveryKind' in source && (source.deliveryKind === 'settlement' ||
    (source.deliveryKind === 'direct' && 'intent' in source && source.intent === 'report' &&
      'relation' in source && source.relation === 'parent' && !('final' in source && source.final === false)))
}

export function nativeFederationHost(ctx: Context): FederationHost {
  return { hasUnreadReport(id) {
    const inbox = ctx.agents?.get(SessionId(id))?.inbox
    return !!inbox && [...inbox.nextStep, ...inbox.nextTurn].some(({ source }) =>
      source.kind === 'agent-message' && 'relation' in source && source.relation === 'parent' &&
      'intent' in source && (source.intent === 'report' || source.intent === 'question') && !('causality' in source && source.causality === 'notice'))
  }, hasPendingHumanInput(id) {
    const inbox = ctx.agents?.get(SessionId(id))?.inbox
    return !!inbox && [...inbox.nextStep, ...inbox.nextTurn].some(({ source }) => isHumanInputSource(source))
  }, queuedDeliveryIds(id) {
    const inbox = ctx.agents?.get(SessionId(id))?.inbox
    const ids = new Set<string>()
    if (!inbox) return ids
    for (const { source } of [...inbox.nextStep, ...inbox.nextTurn]) {
      if (source.kind === 'agent-message' && !isDirectNoticeSource(source) &&
        'deliveryKind' in source && source.deliveryKind === 'direct' &&
        'deliveryId' in source && typeof source.deliveryId === 'string')
        ids.add(source.deliveryId)
    }
    return ids
  }, async resolveAgent(id) {
    const result = await ctx.sessionController.resolveAgent(SessionId(id))
    if ('error' in result) throw result.error
    const { agent } = result
    if (agent.session.id !== id || agent.session.header.origin === 'subagent') unavailable()
    return {
      async accepted() {
        using cut = await ctx.sessionQuery.observeSession(agent.session.id, { projectionMode: 'none' })
        const ids = new Set<string>()
        for (let i = cut.inheritedEventCount as number; i < cut.events.length; i++) {
          const event = cut.events[i]
          const messages = event.type === 'user/message' ? [event.data] :
            event.type === 'agent/inbox/spliced' ? event.data.inserted : []
          for (const { source } of messages)
            if (source.kind === 'agent-message' && 'federationKey' in source && typeof source.federationKey === 'string')
              ids.add(source.federationKey)
        }
        return ids
      },
      isRunning: () => agent.status === 'running',
      hasBufferedSettlements: () => agent.inbox.nextStep.some(isBufferedReport),
      enqueue(mode, message) { agent[mode](message) },
      async flush() {
        // Host and browser Cordis services share the 'sessions' type slot in this package.
        const sessions = ctx.sessions
        return 'flush' in sessions && typeof sessions.flush === 'function' && await sessions.flush(agent.session) === true
      },
    }
  } }
}

export function deliveryKey(runId: string, kind: DeliveryReceipt['kind'], deliveryId: string) {
  return JSON.stringify([runId, kind, deliveryId])
}

export class FederationTransport {
  private readonly targetQueues = new Map<string, Promise<unknown>>()
  private readonly journalQueues = new Map<string, Promise<unknown>>()
  private readonly knownAccepted = new Map<string, Set<string>>()
  private readonly assigning = new Map<string, number>()
  private readonly interruptEpochs = new Map<string, number>()
  private readonly questionCoalescer: QuestionCoalescer
  private scopeCheck?: (receipt: DeliveryReceipt) => Promise<ScopeWarnings>
  setScopeCheck(check: (receipt: DeliveryReceipt) => Promise<ScopeWarnings>) { this.scopeCheck = check }
  private canReport?: (from: RootBinding) => Promise<ReportGuardResult>
  private readonly confirmedListeners = new Set<(
    records: readonly DeliveryReceipt[],
    quiet: ReadonlySet<string>,
    meta?: { abortedByInterrupt?: boolean },
  ) => Promise<void> | void>()
  constructor(
    readonly store: Pick<FederationStore, 'read'>,
    readonly directory: string,
    private readonly host: FederationHost,
    options?: { questionCoalesceMs?: number },
  ) {
    this.questionCoalescer = new QuestionCoalescer(
      sessionId => { void this.flushCoalescedQuestions(sessionId).catch(() => {}) },
      { coalesceMs: options?.questionCoalesceMs ?? 0 },
    )
  }

  setQuestionCoalesceMs(ms: number) {
    this.questionCoalescer.coalesceMs = Math.max(0, ms)
  }

  get questionCoalesceMs() {
    return this.questionCoalescer.coalesceMs
  }

  hasCoalescedQuestions(sessionId: string): boolean {
    return this.questionCoalescer.hasPending(sessionId)
  }

  discardCoalescedQuestions(runId: string): void {
    this.questionCoalescer.discardRun(runId)
  }

  dispose(): void {
    this.questionCoalescer.dispose()
  }

  /** Synchronously cancel timer and place coalesced questions behind an incoming human turn (0ms preemption). */
  preemptCoalescedForHuman(sessionId: string, enqueueNextTurn: (message: UserMessage) => void, onFlush?: () => void): boolean {
    const batch = this.questionCoalescer.take(sessionId)
    if (!batch?.entries.length) return false
    const known = this.knownAccepted.get(sessionId) ?? new Set<string>()
    const pending = batch.entries.filter(e => !known.has(e.key))
    if (!pending.length) return false
    const packed = packCoalescedQuestions(pending)
    enqueueNextTurn(packed)
    for (const entry of pending) known.add(entry.key)
    this.knownAccepted.set(sessionId, known)
    onFlush?.()
    return true
  }

  private flushCoalescedInsideQueue(
    sessionId: string,
    recipient: Recipient,
    known: Set<string>,
    asInjectIfIdle: boolean,
  ): boolean {
    const batch = this.questionCoalescer.take(sessionId)
    if (!batch?.entries.length) return false
    const pending = batch.entries.filter(e => !known.has(e.key))
    if (!pending.length) return false
    if (!recipient.isRunning?.()) {
      if (asInjectIfIdle) {
        for (const entry of pending) recipient.enqueue('inject', entry.message)
      } else {
        for (let i = 0; i < pending.length - 1; i++) recipient.enqueue('inject', pending[i].message)
        recipient.enqueue('followup', pending[pending.length - 1].message)
      }
    } else {
      recipient.enqueue('followup', packCoalescedQuestions(pending))
    }
    for (const entry of pending) known.add(entry.key)
    this.knownAccepted.set(sessionId, known)
    return true
  }

  async flushCoalescedQuestions(sessionId: string): Promise<boolean> {
    if (!this.questionCoalescer.hasPending(sessionId)) return false
    const recipient = await this.host.resolveAgent(sessionId)
    return queueByKey(this.targetQueues, sessionId, async () => {
      const known = this.knownAccepted.get(sessionId) ?? new Set<string>()
      if (!this.flushCoalescedInsideQueue(sessionId, recipient, known, false)) return false
      try { return await recipient.flush() } catch { return false }
    })
  }

  private stageDirectReport?: (
    receipt: DeliveryReceipt,
    formattedText: string,
    rawText: string,
  ) => Promise<DirectStageResult>
  setStageDirectReport(handler: (
    receipt: DeliveryReceipt,
    formattedText: string,
    rawText: string,
  ) => Promise<DirectStageResult>) {
    this.stageDirectReport = handler
  }

  private shouldBufferReport?: (from: RootBinding, parent: RootBinding) => Promise<boolean>
  setReportBuffer(check: (from: RootBinding, parent: RootBinding) => Promise<boolean>) {
    this.shouldBufferReport = check
  }

  private independentReportCheck?: (from: RootBinding, parent: RootBinding) => Promise<boolean>
  setIndependentReportCheck(check: (from: RootBinding, parent: RootBinding) => Promise<boolean>) {
    this.independentReportCheck = check
  }

  setReportGuard(guard: (from: RootBinding) => Promise<ReportGuardResult>) { this.canReport = guard }

  hasPendingChildren(sessionId: string) {
    return this.assigning.has(sessionId) || !!this.host.hasUnreadReport?.(sessionId) || this.hasCoalescedQuestions(sessionId)
  }

  queuedDeliveryIds(sessionId: string): ReadonlySet<string> {
    return this.host.queuedDeliveryIds?.(sessionId) ?? new Set()
  }

  interruptEpochOf(runId: string): number {
    return this.interruptEpochs.get(runId) ?? 0
  }

  bumpInterruptEpoch(runId: string): number {
    const next = (this.interruptEpochs.get(runId) ?? 0) + 1
    this.interruptEpochs.set(runId, next)
    return next
  }

  onConfirmed(listener: (
    records: readonly DeliveryReceipt[],
    quiet: ReadonlySet<string>,
    meta?: { abortedByInterrupt?: boolean },
  ) => Promise<void> | void) {
    this.confirmedListeners.add(listener)
    return () => { this.confirmedListeners.delete(listener) }
  }

  async waitForDeliveries(sessionId: string) {
    await this.targetQueues.get(sessionId)?.catch(() => {})
  }

  async waitForRunDeliveries(runId: string) {
    const seats = this.store.read(runId).seats
    await Promise.all(seats.map(seat => this.waitForDeliveries(seat.currentSessionId)))
  }

  async deliverStagedReports(
    target: RootBinding,
    reports: readonly StagedReportInput[],
    options: {
      reason: StagedFlushReason
      locale?: 'zh' | 'en'
      isReady: () => Promise<boolean>
    },
  ): Promise<{ delivered: boolean; running?: boolean; deliveryId?: string }> {
    const dispatchEpoch = this.interruptEpochOf(target.runId)
    if (!reports.length || !(await options.isReady())) return { delivered: false }
    if (dispatchEpoch < this.interruptEpochOf(target.runId)) return { delivered: false }
    const batchDeliveryId = reports.length === 1
      ? reports[0].id
      : 'wave:' + federationDigest(JSON.stringify(reports.map(r => r.id)))
    const federationKey = deliveryKey(target.runId, 'settlement', batchDeliveryId)
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
      if (dispatchEpoch < this.interruptEpochOf(target.runId)) return { delivered: false }
      if (!(await options.isReady())) return { delivered: false }
      if (options.reason === 'straggler' && recipient.isRunning?.()) return { delivered: false, running: true }
      const known = this.knownAccepted.get(target.sessionId) ?? new Set<string>()
      if (!known.has(federationKey)) {
        const accepted = await recipient.accepted()
        if (accepted.has(federationKey)) {
          known.add(federationKey)
          this.knownAccepted.set(target.sessionId, known)
          return { delivered: true, deliveryId: batchDeliveryId }
        }
      } else {
        return { delivered: true, deliveryId: batchDeliveryId }
      }
      const mode: Exclude<DeliveryMode, 'wake'> = options.reason === 'partial' ? 'inject' : 'followup'
      // 0ms immediate preemption of any coalesced questions when a wave/reconcile/straggler flushes.
      if (mode === 'followup') {
        this.flushCoalescedInsideQueue(target.sessionId, recipient, known, !recipient.isRunning?.())
      }
      const banner = options.reason === 'straggler'
        ? (options.locale === 'zh'
          ? '部分直属下属已完工并空闲，其余委派仍在运行。请先查看以下已汇集的汇报，按需验收或派发新任务，也可继续等待剩余结果。'
          : 'Some direct reports have finished and are idle while other delegations are still running. Review the collected reports below to verify or assign new work, or continue waiting.')
        : options.reason === 'reconcile'
          ? (options.locale === 'zh'
            ? '其余委派状态已变更，请查看以下已汇集的汇报。'
            : 'The remaining delegation changed. Review the collected reports below.')
          : undefined
      const body = reports.map(r => r.text).join('\n\n')
      const text = banner ? banner + '\n\n' + body : body
      const last = reports[reports.length - 1]
      const { run, seats } = this.store.read(target.runId)
      const senderSeat = seats.find(s => s.seatId === last.from.seatId)
      const senderName = senderSeat?.displayName ?? last.from.seatId
      const source = {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: SessionId(last.from.sessionId),
        senderSeatId: last.from.seatId,
        senderName,
        senderGeneration: last.from.generation,
        deliveryId: batchDeliveryId,
        topologyRevision: run?.topologyRevision ?? 0,
        turn: last.turn,
        deliveryKind: 'settlement',
        federationKey,
        relation: 'parent',
        intent: 'report',
        deliveryMode: mode,
        causality: last.causality,
        ...(options.reason === 'straggler' ? { straggler: true, reason: 'straggler' as const } : {}),
        ...(options.reason === 'reconcile' ? { reason: 'reconcile' as const } : {}),
        ...(reports.length > 1 ? { stagedIds: reports.map(r => r.id) } : {}),
      } as const
      recipient.enqueue(mode, createUserMessage({ source, content: [{ type: 'text', text }] }))
      let durable = false
      try { durable = await recipient.flush() } catch { /* Reconcile on retry via accepted(). */ }
      if (!durable) return { delivered: false }
      known.add(federationKey)
      this.knownAccepted.set(target.sessionId, known)
      return { delivered: true, deliveryId: batchDeliveryId }
    })
  }

  async wakeBufferedSettlements(
    target: RootBinding,
    isActive: () => Promise<boolean>,
    reason: 'reconcile' | 'straggler' = 'reconcile',
    locale?: 'zh' | 'en',
  ): Promise<boolean | 'running'> {
    const dispatchEpoch = this.interruptEpochOf(target.runId)
    if (!(await isActive())) return true
    if (dispatchEpoch < this.interruptEpochOf(target.runId)) return true
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
      if (dispatchEpoch < this.interruptEpochOf(target.runId)) return true
      if (!(await isActive()) || !recipient.hasBufferedSettlements?.()) return true
      if (recipient.isRunning?.()) return reason === 'straggler' ? 'running' : true
      const text = reason === 'straggler'
        ? (locale === 'zh'
          ? '部分直属下属已完工并空闲，其余委派仍在运行。请先查看已缓冲的汇报，按需验收或派发新任务，也可继续等待剩余结果。'
          : 'Some direct reports have finished and are idle while other delegations are still running. Review the buffered reports to verify or assign new work, or continue waiting.')
        : (locale === 'zh'
          ? '其余委派状态已变更，请查看已缓冲的汇报。'
          : 'The remaining delegation changed. Review the buffered reports.')
      recipient.enqueue('followup', createUserMessage({
        source: { kind: 'team-fan-in-ready', form: 'notice', ...(reason === 'straggler' ? { reason } : {}) },
        content: [{ type: 'text', text }],
      }))
      return recipient.flush()
    })
  }

  async wakeIdleQuiescence(
    target: RootBinding,
    isStillQuiescent: (inParentQueue: boolean) => Promise<boolean>,
    idleSeats: readonly string[],
    locale?: 'zh' | 'en',
  ): Promise<boolean> {
    const dispatchEpoch = this.interruptEpochOf(target.runId)
    if (!(await isStillQuiescent(false))) return false
    if (dispatchEpoch < this.interruptEpochOf(target.runId)) return false
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
      if (dispatchEpoch < this.interruptEpochOf(target.runId)) return false
      if (recipient.isRunning?.() || !(await isStillQuiescent(true))) return false
      const names = idleSeats.join(locale === 'en' ? ', ' : '、')
      const text = locale === 'en'
        ? `Open delegations remain, but all listed direct reports are idle with no in-flight activity: ${names}. Check for blockers, pending decisions, or unclosed work. If you verify the work is already done (e.g., completed during direct user chat) or cancelled, call close_delegation to reconcile without waking an idle report.`
        : `检测到仍有未结委派，但以下直属下属均已空闲且无进行中的活动：${names}。请核实是否存在阻塞、待确认事项或遗漏收尾；若核实工作已落地（例如已在与用户私聊中完成）或已作废，可直接调用 close_delegation 结单或取消，无需为消账再打扰空闲下属。`
      recipient.enqueue('followup', createUserMessage({
        source: { kind: 'team-fan-in-ready', form: 'notice', reason: 'quiescence' },
        content: [{ type: 'text', text }],
      }))
      return recipient.flush()
    })
  }

  async wakeStagnantBackgroundJob(
    target: RootBinding,
    input: {
      parentName: string
      jobIds: readonly string[]
      jobLines: readonly string[]
      nudgeCount: number
      stagnantMinutes: number
      locale?: 'zh' | 'en'
    },
  ): Promise<boolean> {
    const dispatchEpoch = this.interruptEpochOf(target.runId)
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
      if (dispatchEpoch < this.interruptEpochOf(target.runId)) return false
      if (recipient.isRunning?.()) return false
      const en = input.locale === 'en'
      const mins = Math.max(1, Math.round(input.stagnantMinutes))
      const text = en
        ? [
            `Your final report to ${input.parentName} is currently held because you still have background job(s) running with no new output for ${mins} minute(s):`,
            ...input.jobLines,
            'If these are leftover local test servers or hung commands, stop them with job_kill and conclude your report to your supervisor. If you are still intentionally waiting on a long-running job, check its progress with job_output.',
          ].join('\n')
        : [
            `你向「${input.parentName}」的汇报目前被你名下仍在运行的后台程序卡住了（已连续 ${mins} 分钟无新输出，上级尚未收到你的终稿）：`,
            ...input.jobLines,
            '如果这是测试完忘关的本地服务或已卡死的命令，请立即调用 job_kill 停止它并给出完整终稿向直属上级结单；如果你确实还在等待它执行完毕，请调用 job_output 核实当前进度。',
          ].join('\n')
      recipient.enqueue('followup', createUserMessage({
        source: {
          kind: 'team-background-job-stagnant',
          form: 'notice',
          jobIds: [...input.jobIds],
          nudgeCount: input.nudgeCount,
        },
        content: [{ type: 'text', text }],
      }))
      return recipient.flush()
    })
  }

  async escalateBlockedBackgroundJob(
    parent: RootBinding,
    input: {
      seatId: string
      seatName: string
      jobIds: readonly string[]
      jobLines: readonly string[]
      stagnantMinutes: number
      locale?: 'zh' | 'en'
    },
  ): Promise<boolean> {
    const dispatchEpoch = this.interruptEpochOf(parent.runId)
    const recipient = await this.host.resolveAgent(parent.sessionId)
    return queueByKey(this.targetQueues, parent.sessionId, async () => {
      if (dispatchEpoch < this.interruptEpochOf(parent.runId)) return false
      const en = input.locale === 'en'
      const mins = Math.max(1, Math.round(input.stagnantMinutes))
      const text = en
        ? [
            `${input.seatName} is idle, but its final report is still blocked by stagnant background job(s) (no output for ${mins}+ minutes) after automatic reminders:`,
            ...input.jobLines,
            'Follow up with this direct report or reassign/interrupt if needed.',
          ].join('\n')
        : [
            `下属「${input.seatName}」本人已空闲，但在多次自动提醒后，其汇报仍被长时间无输出的后台程序（已静滞 ${mins} 分钟以上）卡住：`,
            ...input.jobLines,
            '请跟进核实该下属状态，必要时提醒其清理或改派。',
          ].join('\n')
      recipient.enqueue('followup', createUserMessage({
        source: {
          kind: 'team-background-job-blocked',
          form: 'notice',
          seatId: input.seatId,
          jobIds: [...input.jobIds],
        },
        content: [{ type: 'text', text }],
      }))
      return recipient.flush()
    })
  }

  private journal<T>(runId: string, work: (rows: DeliveryReceipt[], save: () => Promise<void>) => Promise<T>) {
    return queueByKey(this.journalQueues, runId, () =>
      withFederationFile(this.directory, 'deliveries-' + federationDigest(runId) + '.json',
        (): DeliveryReceipt[] => [], value => receipts.parse(value), work))
  }

  directReceipts(from: RootBinding, turn: number) {
    return this.journal(from.runId, async rows => rows.filter(r =>
      r.kind === 'direct' && r.status === 'confirmed' && r.turn === turn && sameRoot(r.from, from)))
  }

  /** Downward assignments and upward acknowledgments in durable confirmation order. */
  confirmedDelegationReceipts(runId: string) {
    return this.journal(runId, async rows => rows.filter(r =>
      r.status === 'confirmed' && r.intent !== 'notice' && (r.kind === 'direct' || r.relation === 'parent'))
      .sort((a, b) => (a.confirmationOrder ?? 0) - (b.confirmationOrder ?? 0)))
  }

  async confirmedChildReceipts(runId: string) {
    return (await this.confirmedDelegationReceipts(runId)).filter(r => r.kind === 'direct' && r.relation === 'child')
  }

  private route(m: FederationMessage, parent?: RootBinding) {
    const { seats, run } = this.store.read(m.from.runId)
    authorizeMessage(seats, m.from.seatId, m.toSeatId)
    const sender = seats.find(s => s.seatId === m.from.seatId)!
    const receiver = seats.find(s => s.seatId === m.toSeatId)!
    const to = rootBinding(receiver)
    if (!run || !sameRoot(rootBinding(sender), m.from) || (parent &&
      (sender.parentSeatId !== receiver.seatId || !sameRoot(parent, to)))) unavailable()
    const relation = sender.parentSeatId === receiver.seatId ? 'parent' :
      receiver.parentSeatId === sender.seatId ? 'child' : 'sibling'
    if (!parent && relation === 'parent' && m.intent === 'notice') rejectUpwardNotice(m.locale)
    return { to, relation, topologyRevision: run.topologyRevision, senderName: sender.displayName } as const
  }

  async send(message: FederationMessage, signal?: AbortSignal): Promise<(DeliveryReceipt & ScopeWarnings) | IdleNotice> {
    // Enforce the same durable, non-waking next-step splice for every direct caller, including retries.
    const direct = message.intent === 'notice' ? { ...message, mode: 'inject', causality: 'notice' } as const : message
    const [result] = await this.deliver([direct], 'direct', signal)
    if (!result) return {
      accepted: false, status: 'not_sent', reason: 'recipient_idle', recipientWoken: false,
      guidance: message.locale === 'zh'
        ? '对方空闲，知会未发送。需对方行动请用 question、handoff 或 assign，否则跳过。'
        : 'Recipient idle. Notice not sent. Use question, handoff or assign if action is needed, otherwise skip.',
    }
    if (result.status === 'confirmed' && result.scopes && this.scopeCheck)
      return { ...result, ...await this.scopeCheck(result) }
    return result
  }

  /** One recipient and publication batch. Quiet inserts precede the single waking insert. */
  sendSettlements(messages: readonly SettlementMessage[]) { return this.deliver(messages, 'settlement') }

  private async deliver(messages: readonly FederationMessage[], kind: DeliveryReceipt['kind'], signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!messages.length) return []
    const routes = () => messages.map(m => this.route(m, kind === 'settlement' ? (m as SettlementMessage).parent : undefined))
    const initial = routes()
    const target = initial[0].to
    if (initial.some(r => !sameRoot(r.to, target))) unavailable()
    // Capture synchronously before yielding: any interruptTeam bumped after this point marks this delivery as pre-interrupt.
    const dispatchEpoch = this.interruptEpochOf(target.runId)
    const interruptedByRunStop = () => dispatchEpoch < this.interruptEpochOf(target.runId)
    const key = (r: DeliveryReceipt) => deliveryKey(r.from.runId, r.kind, r.deliveryId)
    // Register before yielding: concurrent sends to a child and a parent use different queues.
    const sender = messages[0].from.sessionId
    const assigning = kind === 'direct' && initial[0].relation === 'child' && messages[0].intent !== 'notice'
    if (assigning) this.assigning.set(sender, (this.assigning.get(sender) ?? 0) + 1)
    const afterQueueFlushes: Array<() => Promise<void>> = []
    const delivery = queueByKey(this.targetQueues, target.sessionId, async () => {
      signal?.throwIfAborted()
      const { records, retry } = await this.journal(target.runId, async (rows, save) => {
        const retry = new Set<string>()
        const count = rows.length
        const records = messages.map((m, i) => {
          const route = initial[i]
          const intent = m.intent ?? defaultIntent(route.relation, kind)
          const scopes = intent === 'assign' || intent === 'handoff' ? messageScopes(m.scopes) : undefined
          const independent = (kind === 'settlement' || intent === 'assign' || intent === 'handoff') && m.independent === true ? true : undefined
          const replace = kind === 'direct' && route.relation === 'child' && (intent === 'assign' || intent === 'handoff') && m.replace === true ? true : undefined
          const finalFlag = intent === 'report' && route.relation === 'parent' && m.final === false ? false : undefined
          const summary = kind === 'direct' && (intent === 'assign' || intent === 'handoff')
            ? (m.summary ?? firstLineSummary(m.text)) || undefined
            : undefined
          const taskId = kind === 'direct' && (intent === 'assign' || intent === 'handoff') && m.taskId ? m.taskId : undefined
          const expected = receipt.parse({ ...route, from: m.from, turn: m.turn, senderSeq: m.senderSeq,
            requestedMode: m.mode, textHash: federationDigest(m.text), deliveryId: m.deliveryId, kind, status: 'unconfirmed',
            intent, ...(scopes && { scopes }), ...(independent && { independent }), ...(replace && { replace }),
            ...(finalFlag === false && { final: false }), ...(summary && { summary }), ...(taskId && { taskId }),
            urgent: m.urgent })
          const prior = rows.find(r => r.deliveryId === m.deliveryId && r.kind === kind)
          if (!prior) { rows.push(expected); return expected }
          const compatibleMode = prior.requestedMode === m.mode ||
            (kind === 'settlement' && prior.requestedMode === 'followup' && m.mode === 'wake') ||
            (kind === 'direct' && (prior.relation === 'sibling' || prior.relation === 'parent') && prior.requestedMode === 'steer' &&
              (m.mode === 'followup' || m.mode === 'wake'))
          // A retry of a pre-intent operation keeps its recorded legacy semantics.
          const compatibleIntent = prior.intent === undefined
            ? m.intent === undefined || m.intent === legacyIntent(prior)
            : prior.intent === expected.intent
          const compatibleUrgency = prior.intent === undefined || (prior.urgent === true) === (m.urgent === true)
          const compatibleIndependent = (prior.independent === true) === (expected.independent === true)
          const compatibleReplace = (prior.replace === true) === (expected.replace === true)
          const compatibleFinal = (prior.final === false) === (expected.final === false)
          const compatibleTaskId = prior.taskId === expected.taskId
          if (!sameRoot(expected.to, prior.to) || !sameRoot(expected.from, prior.from) || prior.turn !== m.turn ||
            JSON.stringify(prior.scopes) !== JSON.stringify(scopes) ||
            prior.textHash !== expected.textHash || !compatibleMode || !compatibleIntent || !compatibleUrgency ||
            !compatibleIndependent || !compatibleReplace || !compatibleFinal || !compatibleTaskId)
            throw new FederationError('OPERATION_ID_CONFLICT')
          if (prior.status === 'unconfirmed') retry.add(key(prior))
          return prior
        })
        if (new Set(records).size !== records.length) throw new FederationError('OPERATION_ID_CONFLICT')
        if (count !== rows.length) await save()
        return { records, retry }
      })
      const pending = records.filter(r => r.status === 'unconfirmed')
      if (!pending.length) return records
      signal?.throwIfAborted()
      if (routes().some(route => !sameRoot(route.to, target))) unavailable()
      const agent = await this.host.resolveAgent(target.sessionId)
      const known = this.knownAccepted.get(target.sessionId) ?? new Set<string>()
      const accepted = [...retry].some(id => !known.has(id)) ? await agent.accepted() : undefined
      const fresh = pending.filter(r => !known.has(key(r)) && !accepted?.has(key(r)))
      // Replays of already accepted messages must finish confirmation even if new work has opened.
      // Check only fresh upward finals (final !== false), outside the receipts lock, immediately before the splice.
      const report = fresh.find(r => r.kind === 'direct' && r.relation === 'parent' && r.intent === 'report' && r.final !== false)
      // Reconcile accepted retries above. Never leave a reservation for a rejected fresh notice.
      const idle = fresh.find(r => r.kind === 'direct' && r.intent === 'notice' && !agent.isRunning?.())
      let guardBlock: { reason: ReportNotReadyReason; details?: string[] } | undefined
      if (report) {
        if (this.hasPendingChildren(sender)) {
          guardBlock = { reason: 'delegations_pending' }
        } else if (this.canReport) {
          const check = await this.canReport(report.from)
          if (check === false) guardBlock = { reason: 'delegations_pending' }
          else if (typeof check === 'object' && !check.ok) guardBlock = { reason: check.reason, details: check.details }
        }
      }
      const rejected = idle ?? (guardBlock ? report : undefined)
      if (rejected) {
        await this.journal(target.runId, async (rows, save) => {
          const i = rows.findIndex(r => key(r) === key(rejected) && r.status === 'unconfirmed')
          if (i >= 0) { rows.splice(i, 1); await save() }
        })
        if (idle) return []
        const reason = guardBlock?.reason ?? 'delegations_pending'
        const details = guardBlock?.details
        const msg = reason === 'background_jobs_running'
          ? 'Stop or finish active background jobs before sending your final report.'
          : reason === 'native_subagents_running'
            ? 'Wait for active private subagents to finish before sending your final report.'
            : 'Review outstanding child results before reporting.'
        throw new ReportNotReady(msg, reason, details)
      }

      const confirmPending = async (quiet: ReadonlySet<string>, markKnown: boolean, rowsToConfirm: readonly DeliveryReceipt[] = pending) => {
        const ids = new Set(rowsToConfirm.map(key))
        if (markKnown) {
          for (const id of ids) known.add(id)
          this.knownAccepted.set(target.sessionId, known)
        }
        const orders = await this.journal(target.runId, async (rows, save) => {
          let order = rows.reduce((last, row) => Math.max(last, row.confirmationOrder ?? 0), 0)
          const orders = new Map<string, number>()
          // Receipt reservations across recipients may complete in a different order.
          for (const row of rows) {
            const id = key(row)
            if (!ids.has(id)) continue
            row.status = 'confirmed'
            row.confirmationOrder = ++order
            orders.set(id, order)
          }
          await save()
          return orders
        })
        for (const row of rowsToConfirm) {
          row.status = 'confirmed'
          row.confirmationOrder = orders.get(key(row))
        }
        const meta = interruptedByRunStop() ? { abortedByInterrupt: true } : undefined
        await Promise.all([...this.confirmedListeners].map(listener => listener(rowsToConfirm, quiet, meta)))
      }

      // If interruptTeam bumped the run's epoch before we spliced into the target inbox,
      // discard unspliced reservations instead of waking a newly-stopped seat.
      const discardUnsplicedIfInterrupted = async () => {
        if (!interruptedByRunStop()) return false
        if (fresh.length) {
          const freshKeys = new Set(fresh.map(key))
          await this.journal(target.runId, async (rows, save) => {
            let removed = false
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i].status === 'unconfirmed' && freshKeys.has(key(rows[i]))) {
                rows.splice(i, 1)
                removed = true
              }
            }
            if (removed) await save()
          })
        }
        const alreadyAccepted = pending.filter(r => !fresh.includes(r))
        if (alreadyAccepted.length) await confirmPending(new Set(), true, alreadyAccepted)
        return true
      }
      if (await discardUnsplicedIfInterrupted()) return records

      // Host-owned wave staging box for direct final reports (when sibling barrier edges remain or prior staged reports exist).
      if (report && this.stageDirectReport && fresh.length === 1) {
        const m = messages[records.indexOf(report)]
        const current = this.route(m, undefined)
        signal?.throwIfAborted()
        if (!sameRoot(current.to, target) || current.relation !== report.relation) unavailable()
        const formattedText = directMessageText(m, report.relation, current.senderName, report.intent ?? 'report', report.scopes)
        const staged = await this.stageDirectReport(report, formattedText, m.text)
        if (staged.outcome === 'held' || staged.outcome === 'flush') {
          await confirmPending(new Set([report.deliveryId]), false)
          if (staged.outcome === 'flush' && !interruptedByRunStop()) afterQueueFlushes.push(staged.flush)
          return records
        }
      }

      // Idle-supervisor non-urgent upward question coalescing (fixed-deadline window, immediate receipt confirmation).
      if (kind === 'direct' && this.questionCoalescer.coalesceMs > 0 && fresh.length === 1 &&
        !agent.isRunning?.() && !this.host.hasPendingHumanInput?.(target.sessionId)) {
        const r = fresh[0]
        const m = messages[records.indexOf(r)]
        const intent = r.intent ?? legacyIntent(r)
        const urgent = r.intent === undefined ? m.urgent : r.urgent
        if (r.relation === 'parent' && intent === 'question' && urgent !== true) {
          const current = this.route(m, undefined)
          signal?.throwIfAborted()
          if (!sameRoot(current.to, target) || current.relation !== r.relation) unavailable()
          const source = { kind: 'agent-message', form: 'relay', senderSessionId: SessionId(r.from.sessionId),
            senderSeatId: r.from.seatId, senderName: current.senderName, senderGeneration: r.from.generation,
            deliveryId: r.deliveryId, topologyRevision: r.topologyRevision, turn: r.turn,
            deliveryKind: kind, federationKey: key(r), relation: r.relation, intent,
            deliveryMode: 'followup' as const, causality: m.causality ?? 'report' } as const
          const text = directMessageText(m, r.relation, current.senderName, intent, r.scopes)
          const userMessage = createUserMessage({ source, content: [{ type: 'text', text }] })
          await confirmPending(new Set(), false)
          if (!interruptedByRunStop()) {
            this.questionCoalescer.enqueue({
              runId: target.runId,
              target,
              key: key(r),
              deliveryId: r.deliveryId,
              message: userMessage,
            })
          }
          return records
        }
      }

      const buffered = !this.stageDirectReport && report && await this.shouldBufferReport?.(report.from, report.to)
      const directIndependent = !buffered && report ? await this.independentReportCheck?.(report.from, report.to) : false
      if (await discardUnsplicedIfInterrupted()) return records
      const waking = buffered ? undefined : fresh.findLast(r => r.requestedMode !== 'inject')
      const quiet = new Set(fresh.filter(r => r !== waking).map(r => r.deliveryId))
      // 0ms preemption of coalesced questions if an urgent or waking upward message is arriving right now.
      const hasUrgentOrWaking = fresh.some(r => {
        const m = messages[records.indexOf(r)]
        const urgent = r.intent === undefined ? m.urgent : r.urgent
        return urgent === true || (r === waking && r.relation === 'parent')
      })
      if (hasUrgentOrWaking && this.questionCoalescer.hasPending(target.sessionId)) {
        this.flushCoalescedInsideQueue(target.sessionId, agent, known, !agent.isRunning?.())
      }
      // Re-read the topology after all asynchronous resolution and just before each synchronous splice.
      for (const r of [...fresh.filter(r => r !== waking), ...(waking ? [waking] : [])]) {
        const m = messages[records.indexOf(r)]
        const current = this.route(m, kind === 'settlement' ? (m as SettlementMessage).parent : undefined)
        signal?.throwIfAborted()
        if (!sameRoot(current.to, target) || current.relation !== r.relation) unavailable()
        const urgent = r.intent === undefined ? m.urgent : r.urgent
        const shouldSteerRunning = r.relation === 'child' || urgent === true
        const mode = r !== waking ? 'inject'
          : r.requestedMode === 'wake'
            ? (agent.isRunning?.() && shouldSteerRunning ? 'steer' : 'followup')
            : r.requestedMode
        const independentSource = r.independent === true || (r === report && directIndependent === true)
        const source = { kind: 'agent-message', form: 'relay', senderSessionId: SessionId(r.from.sessionId),
          senderSeatId: r.from.seatId, senderName: current.senderName, senderGeneration: r.from.generation,
          deliveryId: r.deliveryId, topologyRevision: r.topologyRevision, turn: r.turn,
          deliveryKind: kind, federationKey: key(r), relation: r.relation, intent: r.intent ?? legacyIntent(r),
          deliveryMode: mode, ...(r.scopes?.length && { scopes: r.scopes }), ...(urgent ? { urgent: true } : {}),
          ...(independentSource ? { independent: true } : {}),
          ...(r.final === false ? { final: false as const } : {}),
          causality: m.causality ?? (kind === 'settlement' || r.relation === 'parent' ? 'report' :
            r.relation === 'child' ? 'delegation' : 'peer') } as const
        const text = kind === 'direct' ? directMessageText(m, r.relation, current.senderName, source.intent, r.scopes) : m.text
        agent.enqueue(mode, createUserMessage({ source, content: [{ type: 'text', text }] }))
      }
      let durable = false
      try { durable = await agent.flush() } catch { /* Ambiguous acceptance. Reconcile against the target log on retry. */ }
      if (durable) {
        await confirmPending(quiet, true)
      }
      return records
    })
    try {
      const result = await delivery
      for (const fn of afterQueueFlushes) await fn()
      return result
    } finally {
      if (assigning) {
        const remaining = this.assigning.get(sender)! - 1
        if (remaining) this.assigning.set(sender, remaining)
        else this.assigning.delete(sender)
      }
    }
  }
}
