import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { z } from 'zod'
import { FederationError, type FederatedSeat } from '../../shared/federation.js'
import { normalizeScopeLabel } from '../../shared/federation-tasks.js'
import { isDirectNoticeSource } from '../../shared/message-taxonomy.js'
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

/** No splice has occurred. The sender must review its children's results first. */
export class ReportNotReady extends Error {}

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

export interface FederationMessage {
  /** Host-owned identity and last observed sender seq at dispatch, never taken from tool arguments. */
  from: RootBinding
  turn: number
  senderSeq: number
  toSeatId: string
  deliveryId: string
  text: string
  locale?: 'zh' | 'en'
  mode: DeliveryMode
  causality?: DeliveryCausality
  intent?: MessageIntent
  scopes?: string[]
  independent?: boolean
  urgent?: boolean
}
export interface SettlementMessage extends FederationMessage { parent: RootBinding }
const receipt = z.object({
  from: binding, to: binding, deliveryId: z.string(), turn: z.int(), senderSeq: z.int(),
  relation: z.enum(['parent', 'sibling', 'child']), kind: z.enum(['direct', 'settlement']),
  topologyRevision: z.int(), textHash: z.string(), requestedMode: z.enum(['steer', 'followup', 'inject', 'wake']),
  scopes: z.array(z.string()).optional(), intent: messageIntent.optional(), independent: z.boolean().optional(),
  urgent: z.boolean().optional(),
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
  const label = zh
    ? { parent: '下属来信', child: '上级来信', sibling: '同级来信' }
    : { parent: 'Direct report', child: 'Supervisor message', sibling: 'Peer message' }
  const hint = relation !== 'sibling' ? '' : zh
    ? ' 纯文字不会发回同级。仅需实质回复时用 send_message，无需礼貌回复收到。'
    : ' Plain text is not sent back. Use send_message only for substantive replies. Skip courtesy acknowledgments.'
  const name = sender.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim()
  const scopeLine = scopes?.length ? (zh
    ? '本次派单范围 ' + JSON.stringify(scopes) + '。未列出的共享或相邻项不自动归属任何人，先核实再动。'
    : 'Current assignment scope ' + JSON.stringify(scopes) + '. Confirm unlisted shared or adjacent items before acting. Omission does not determine ownership.') + '\n' : ''
  return '[' + label[relation] + ' · ' + name + ' · ' + intent + ']' + hint + '\n' + scopeLine + message.text
}

function legacyIntent(receipt: DeliveryReceipt): MessageIntent {
  if (receipt.relation === 'parent') return 'report'
  return receipt.relation === 'child' ? 'assign' : 'handoff'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-fan-in-ready': { kind: 'team-fan-in-ready'; form: 'notice'; reason?: 'reconcile' | 'straggler' | 'quiescence' }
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
  queuedDeliveryIds?(sessionId: string): ReadonlySet<string>
}

export function isBufferedReport({ source }: UserMessage) {
  return source.kind === 'agent-message' && 'deliveryKind' in source && (source.deliveryKind === 'settlement' ||
    (source.deliveryKind === 'direct' && 'intent' in source && source.intent === 'report' && 'relation' in source && source.relation === 'parent'))
}

export function nativeFederationHost(ctx: Context): FederationHost {
  return { hasUnreadReport(id) {
    const inbox = ctx.agents?.get(SessionId(id))?.inbox
    return !!inbox && [...inbox.nextStep, ...inbox.nextTurn].some(({ source }) =>
      source.kind === 'agent-message' && 'relation' in source && source.relation === 'parent' &&
      'intent' in source && (source.intent === 'report' || source.intent === 'question') && !('causality' in source && source.causality === 'notice'))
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
  private scopeCheck?: (receipt: DeliveryReceipt) => Promise<ScopeWarnings>
  setScopeCheck(check: (receipt: DeliveryReceipt) => Promise<ScopeWarnings>) { this.scopeCheck = check }
  private canReport?: (from: RootBinding) => Promise<boolean>
  private readonly confirmedListeners = new Set<(records: readonly DeliveryReceipt[], quiet: ReadonlySet<string>) => Promise<void> | void>()
  constructor(readonly store: Pick<FederationStore, 'read'>, readonly directory: string, private readonly host: FederationHost) {}

  private shouldBufferReport?: (from: RootBinding, parent: RootBinding) => Promise<boolean>
  setReportBuffer(check: (from: RootBinding, parent: RootBinding) => Promise<boolean>) {
    this.shouldBufferReport = check
  }

  private independentReportCheck?: (from: RootBinding, parent: RootBinding) => Promise<boolean>
  setIndependentReportCheck(check: (from: RootBinding, parent: RootBinding) => Promise<boolean>) {
    this.independentReportCheck = check
  }

  setReportGuard(guard: (from: RootBinding) => Promise<boolean>) { this.canReport = guard }

  hasPendingChildren(sessionId: string) {
    return this.assigning.has(sessionId) || !!this.host.hasUnreadReport?.(sessionId)
  }

  queuedDeliveryIds(sessionId: string): ReadonlySet<string> {
    return this.host.queuedDeliveryIds?.(sessionId) ?? new Set()
  }

  onConfirmed(listener: (records: readonly DeliveryReceipt[], quiet: ReadonlySet<string>) => Promise<void> | void) {
    this.confirmedListeners.add(listener)
    return () => { this.confirmedListeners.delete(listener) }
  }

  async waitForDeliveries(sessionId: string) {
    await this.targetQueues.get(sessionId)?.catch(() => {})
  }

  async wakeBufferedSettlements(
    target: RootBinding,
    isActive: () => Promise<boolean>,
    reason: 'reconcile' | 'straggler' = 'reconcile',
    locale?: 'zh' | 'en',
  ): Promise<boolean | 'running'> {
    if (!(await isActive())) return true
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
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
    if (!(await isStillQuiescent(false))) return false
    const recipient = await this.host.resolveAgent(target.sessionId)
    return queueByKey(this.targetQueues, target.sessionId, async () => {
      if (recipient.isRunning?.() || !(await isStillQuiescent(true))) return false
      const names = idleSeats.join(locale === 'en' ? ', ' : '、')
      const text = locale === 'en'
        ? `Open delegations remain, but all listed direct reports are idle with no in-flight activity: ${names}. Check for blockers, pending decisions, or unclosed work.`
        : `检测到仍有未结委派，但以下直属下属均已空闲且无进行中的活动：${names}。请核实是否存在阻塞、待确认事项或遗漏收尾。`
      recipient.enqueue('followup', createUserMessage({
        source: { kind: 'team-fan-in-ready', form: 'notice', reason: 'quiescence' },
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
    const key = (r: DeliveryReceipt) => deliveryKey(r.from.runId, r.kind, r.deliveryId)
    // Register before yielding: concurrent sends to a child and a parent use different queues.
    const sender = messages[0].from.sessionId
    const assigning = kind === 'direct' && initial[0].relation === 'child' && messages[0].intent !== 'notice'
    if (assigning) this.assigning.set(sender, (this.assigning.get(sender) ?? 0) + 1)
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
          const expected = receipt.parse({ ...route, from: m.from, turn: m.turn, senderSeq: m.senderSeq,
            requestedMode: m.mode, textHash: federationDigest(m.text), deliveryId: m.deliveryId, kind, status: 'unconfirmed',
            intent, ...(scopes && { scopes }), ...(independent && { independent }), urgent: m.urgent })
          const prior = rows.find(r => r.deliveryId === m.deliveryId && r.kind === kind)
          if (!prior) { rows.push(expected); return expected }
          const compatibleMode = prior.requestedMode === m.mode ||
            (kind === 'settlement' && prior.requestedMode === 'followup' && m.mode === 'wake') ||
            (kind === 'direct' && prior.relation === 'sibling' && prior.requestedMode === 'steer' &&
              (m.mode === 'followup' || m.mode === 'wake'))
          // A retry of a pre-intent operation keeps its recorded legacy semantics.
          const compatibleIntent = prior.intent === undefined
            ? m.intent === undefined || m.intent === legacyIntent(prior)
            : prior.intent === expected.intent
          const compatibleUrgency = prior.intent === undefined || (prior.urgent === true) === (m.urgent === true)
          const compatibleIndependent = (prior.independent === true) === (expected.independent === true)
          if (!sameRoot(expected.to, prior.to) || !sameRoot(expected.from, prior.from) || prior.turn !== m.turn ||
            JSON.stringify(prior.scopes) !== JSON.stringify(scopes) ||
            prior.textHash !== expected.textHash || !compatibleMode || !compatibleIntent || !compatibleUrgency ||
            !compatibleIndependent)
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
      // Check only fresh upward finals, outside the receipts lock, immediately before the splice.
      const report = fresh.find(r => r.kind === 'direct' && r.relation === 'parent' && r.intent === 'report')
      const buffered = report && await this.shouldBufferReport?.(report.from, report.to)
      const directIndependent = !buffered && report ? await this.independentReportCheck?.(report.from, report.to) : false
      // Reconcile accepted retries above. Never leave a reservation for a rejected fresh notice.
      const idle = fresh.find(r => r.kind === 'direct' && r.intent === 'notice' && !agent.isRunning?.())
      const rejected = idle ?? (report && this.canReport &&
        (!await this.canReport(report.from) || this.hasPendingChildren(sender)) ? report : undefined)
      if (rejected) {
        await this.journal(target.runId, async (rows, save) => {
          const i = rows.findIndex(r => key(r) === key(rejected) && r.status === 'unconfirmed')
          if (i >= 0) { rows.splice(i, 1); await save() }
        })
        if (idle) return []
        throw new ReportNotReady('Review outstanding child results before reporting.')
      }
      const waking = buffered ? undefined : fresh.findLast(r => r.requestedMode !== 'inject')
      const quiet = new Set(fresh.filter(r => r !== waking).map(r => r.deliveryId))
      // Re-read the topology after all asynchronous resolution and just before each synchronous splice.
      for (const r of [...fresh.filter(r => r !== waking), ...(waking ? [waking] : [])]) {
        const m = messages[records.indexOf(r)]
        const current = this.route(m, kind === 'settlement' ? (m as SettlementMessage).parent : undefined)
        signal?.throwIfAborted()
        if (!sameRoot(current.to, target) || current.relation !== r.relation) unavailable()
        const mode = r !== waking ? 'inject' : r.requestedMode === 'wake'
          ? (agent.isRunning?.() && r.relation !== 'sibling' ? 'steer' : 'followup') : r.requestedMode
        const urgent = r.intent === undefined ? m.urgent : r.urgent
        const independentSource = r.independent === true || (r === report && directIndependent === true)
        const source = { kind: 'agent-message', form: 'relay', senderSessionId: SessionId(r.from.sessionId),
          senderSeatId: r.from.seatId, senderName: current.senderName, senderGeneration: r.from.generation,
          deliveryId: r.deliveryId, topologyRevision: r.topologyRevision, turn: r.turn,
          deliveryKind: kind, federationKey: key(r), relation: r.relation, intent: r.intent ?? legacyIntent(r),
          deliveryMode: mode, ...(r.scopes?.length && { scopes: r.scopes }), ...(urgent ? { urgent: true } : {}),
          ...(independentSource ? { independent: true } : {}),
          causality: m.causality ?? (kind === 'settlement' || r.relation === 'parent' ? 'report' :
            r.relation === 'child' ? 'delegation' : 'peer') } as const
        const text = kind === 'direct' ? directMessageText(m, r.relation, current.senderName, source.intent, r.scopes) : m.text
        agent.enqueue(mode, createUserMessage({ source, content: [{ type: 'text', text }] }))
      }
      let durable = false
      try { durable = await agent.flush() } catch { /* Ambiguous acceptance. Reconcile against the target log on retry. */ }
      if (durable) {
        const ids = new Set(pending.map(key))
        for (const id of ids) known.add(id)
        this.knownAccepted.set(target.sessionId, known)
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
        for (const row of pending) {
          row.status = 'confirmed'
          row.confirmationOrder = orders.get(key(row))
        }
        await Promise.all([...this.confirmedListeners].map(listener => listener(pending, quiet)))
      }
      return records
    })
    if (!assigning) return delivery
    try { return await delivery } finally {
      const remaining = this.assigning.get(sender)! - 1
      if (remaining) this.assigning.set(sender, remaining)
      else this.assigning.delete(sender)
    }
  }
}
