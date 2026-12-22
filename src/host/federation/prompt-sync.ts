import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE, boundContextSummary, createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '../team-runtime/policy.js'
import { dispatchDeliveryRule, federatedPolicyRules, supervisorPriority } from '../../shared/policy.js'
import {
  isAmbientContextSource, isDirectNoticeSource, isHumanInputSource, isKnownExternalTriggerSource,
  isRelayInputSource, isTranscriptMessageSource,
} from '../../shared/message-taxonomy.js'
import type { LeaderPolicy, Snapshot } from '../../shared/index.js'
import { FederationError, type FederatedRun, type FederatedSeat } from '../../shared/federation.js'
import { BriefReminderTracker, planBriefDelivery, planCharterDelivery, type CharterCursor, type BriefCursor } from '../../shared/federation-briefs.js'
import {
  computeRoleDelta, sameContentFingerprint, snapshotContentFingerprint,
  type RoleContentFingerprint, type RoleDeltaSnapshot,
} from '../../shared/role-delta.js'
import { ExperienceJournal } from '../team-runtime/memory-layering.js'
import { scheduleReminderIds, type ActiveDelegation } from './settlement.js'
import { installRolePrompt } from '../isolation/index.js'
import type { ScopedBriefStore } from './briefs.js'
import type { FederationStore } from './store.js'
import { neighborhoodWithDuties } from './tools.js'

type Locale = 'zh' | 'en'
type SnapshotView = { run: FederatedRun; seats: readonly FederatedSeat[] }
type BriefReminderScope = Pick<TopologyCursor, 'generation' | 'tenure'>
export interface DeliveryBoundaryState {
  hasOpenChildren: boolean
  hasOpenParentEdge: boolean
  openParentEdgeIds?: ReadonlySet<string>
  parentToSiblingSessionIds?: ReadonlySet<string>
  hasPendingScheduleReport?: boolean
  isReportableSchedule?: (scheduleIds: readonly string[]) => Promise<boolean>
}
export interface RoleUpgradeState {
  base: RoleDeltaSnapshot
  latest: RoleDeltaSnapshot
  snapshotAt?: (revision: number) => Promise<RoleDeltaSnapshot | undefined>
}
export interface FederatedPromptOptions {
  dutyOf?: (seat: FederatedSeat) => string
  policyOf?: () => LeaderPolicy | undefined
  delegationState?: () => Promise<{ active: ActiveDelegation[]; ownScopes?: string[]; buffered: boolean }>
  taskSummaryOf?: (seatId: string) => Promise<{ open: number; handoff: number } | null>
  hasDirectParentReportAfter?: (turn: number, afterSeq: number) => Promise<boolean>
  deliveryBoundaryState?: (parent: FederatedSeat) => Promise<DeliveryBoundaryState>
  roleUpgradeState?: () => Promise<RoleUpgradeState | undefined>
  onRoleUpgradeCommitted?: (revision: number) => void
  onRoleUpgradeAligned?: (revision: number) => void
}
export interface StepDeliveryContext {
  turn: number
  step: number
  messages: readonly UserMessage[]
}
export interface TopologyCursor {
  topologyRevision: number
  neighborhoodHash: string
  authorityHash: string
  leader: boolean
  childIds: string[]
  generation: number
  tenure: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-topology': { kind: 'team-topology'; form: 'notice'; summary: string; cursor: TopologyCursor }
    'team-charter': { kind: 'team-charter'; form: 'notice'; summary: string; cursor: CharterCursor }
    'team-scoped-brief': { kind: 'team-scoped-brief'; form: 'notice'; summary: string; cursor: BriefCursor }
    'team-own-scoped-brief': { kind: 'team-own-scoped-brief'; form: 'notice'; summary: string; cursor: BriefCursor }
    'team-experience-recovery': { kind: 'team-experience-recovery'; form: 'notice'; summary: string; names: string[]; restored: string[] }
    'team-role-upgrade': {
      kind: 'team-role-upgrade'; form: 'notice'; summary: string; revision: number
      roleHash: string; memoryHashes: Record<string, string>; inlined: string[]; invalidated: string[]; fromBase?: boolean
    }
    'team-delegation-state': { kind: 'team-delegation-state'; form: 'notice'; summary: string; compactionSeq: number }
    'team-delivery-boundary': { kind: 'team-delivery-boundary'; form: 'notice'; summary: string; turn: number; undeliveredSeq: number }
    'team-task-reminder': { kind: 'team-task-reminder'; form: 'notice'; summary: string; key: string }
    'team-scoped-brief-reminder': { kind: 'team-scoped-brief-reminder'; form: 'notice'; summary: string; emptyScope?: BriefReminderScope }
  }
}

export function buildStaticSeatPrefix(roleSnapshot: Pick<Snapshot, 'role'>, _seatId: string, locale: Locale) {
  const { meta, body } = roleSnapshot.role
  return [locale === 'en' ? 'Work and reply in English.' : '请用中文协作与回复。', meta.name, meta.summary, body,
    locale === 'en'
      ? 'Later host <role-upgrade-delta> notices supersede any conflicting rules in this initial role prompt.'
      : '后续宿主下发的 <role-upgrade-delta> 增量通知可覆盖本初始角色设定中的冲突条款。',
    locale === 'en'
      ? 'Use the latest team-topology notice for local addresses and authority. The latest direct user instruction overrides older briefs and assignments. When redirecting work or changing hard constraints, supervisors must correct any conflicting group brief with update_scoped_brief before assigning via send_message. End the turn with your complete final report. The host delivers it to your direct supervisor automatically, so do not send it again. Use send_message for assignments, substantive peer handoffs (intent: "handoff"), or interim blockers and questions (intent: "question"). Upward messages default to questions and leave the delegation open until your supervisor replies. After delegating, end your turn and let the host wake you automatically when results arrive. Interrupt only on a stop, redirection or confirmed stall.'
      : '按最新组织通知的地址和职权协作。用户最新直接指令优先于旧简报和旧派单。主管改向或变更硬约束时，若小组简报有冲突，先用 update_scoped_brief 更正，再用 send_message 派单。用完整终稿结束本轮，宿主会自动送达直属上级，无需重复发送。用 send_message 派单、同级实质交接（intent: "handoff"）或中途上报阻塞和请示（intent: "question"）。向上的消息默认是请示，在直属上级答复前保持委派挂起不结单。派单后直接结束本轮，等待宿主在结果到达时自动唤醒。仅在叫停、改向或确认卡死时打断。',
    dispatchDeliveryRule[locale],
  ].filter(Boolean).join('\n')
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function planTopologySuffix(previous: TopologyCursor | null, snapshot: SnapshotView,
  seatId: string, locale: Locale, compactionEvicted = false, dutyOf?: FederatedPromptOptions['dutyOf']) {
  const self = snapshot.seats.find(s => s.runId === snapshot.run.runId && s.seatId === seatId && s.status === 'active')
  if (!self) throw new FederationError('ADDRESS_UNAVAILABLE')
  const n = neighborhoodWithDuties(snapshot.seats, self, dutyOf)
  const order = (a: { seatId: string }, b: { seatId: string }) => a.seatId < b.seatId ? -1 : Number(a.seatId > b.seatId)
  n.children.sort(order)
  n.siblings.sort(order)
  const leader = snapshot.run.leaderSeatId === seatId
  const childIds = n.children.map(s => s.seatId)
  const ownAddress = { seatId, displayName: self.displayName, duty: dutyOf?.(self) ?? '' }
  const neighborhood = { children: n.children, parent: n.parent, siblings: n.siblings, self: ownAddress }
  const cursor: TopologyCursor = { topologyRevision: snapshot.run.topologyRevision, childIds, leader,
    generation: self.currentGeneration, tenure: self.tenure,
    neighborhoodHash: digest(neighborhood), authorityHash: digest([leader, childIds, self.currentGeneration, self.tenure]) }
  if (!compactionEvicted && previous?.neighborhoodHash === cursor.neighborhoodHash && previous.authorityHash === cursor.authorityHash)
    return { cursor, notice: null }
  const revoke = previous && (previous.leader && !leader || previous.childIds.some(id => !childIds.includes(id)))
  const en = locale === 'en'
  const addedReports = previous && childIds.some(id => !previous.childIds.includes(id))
  const promotion = !previous ? null
    : leader && !previous.leader ? (en ? 'You are now the team lead.' : '你已晋升为总队长。')
    : !leader && addedReports && !previous.childIds.length ? (en ? 'You are now a group supervisor.' : '你已晋升为小组主管。')
    : addedReports ? (en ? 'You have new direct reports.' : '你有新的直属下属。') : null
  const authority = leader ? (en ? 'Team lead.' : '当前为总队长。') : (en ? 'Report to the listed parent.' : '向列出的直属上级汇报。')
  const rights = childIds.length ? (en ? 'Reassign within your subtree, maintain your own brief, interrupt direct reports only.'
    : '可在本子树改派任务、维护自己的简报、打断直属下属。') : (en ? 'No team delegation, brief-writing or interrupt authority.' : '无团队派单、写简报或打断团队成员的权限。')
  const delegation = childIds.length ? (en
    ? 'In children, assign work directly to independent workers (canDelegate: false, no delegation rights), while supervisors (canDelegate: true) lead a subtree.'
    : 'children 中，独立执行席（canDelegate: false）无派单权，须直接派活，主管（canDelegate: true）带领子树。') : null
  const independentHint = childIds.length ? (en
    ? 'Set independent: true on assign when a standalone long task should not block the current batch barrier.'
    : '若某项任务独立且耗时较长、无需阻塞本批汇总，派单可设 independent: true。') : null
  const names = new Map<string, number>()
  for (const { displayName } of [ownAddress, ...n.children, ...n.siblings, ...(n.parent ? [n.parent] : [])])
    names.set(displayName, (names.get(displayName) ?? 0) + 1)
  const project = ({ seatId, displayName: name, duty }: typeof ownAddress) =>
    (names.get(name) ?? 0) > 1 ? { name, duty, seatId } : { name, duty }
  const addresses = {
    children: n.children.map(child => ({ ...project(child), canDelegate: child.canDelegate })),
    parent: n.parent && project(n.parent), siblings: n.siblings.map(project), self: project(ownAddress),
  }
  const sharedNames = [...names.values()].some(count => count > 1)
    ? (en ? 'Use the listed seatId for shared names.' : '同名时用所列 seatId 寻址。') : null
  const text = [revoke && (en ? 'Previous authority over the former scope is revoked.' : '先前管理范围的旧职权已撤销。'),
    promotion, authority, rights, delegation, independentHint, sharedNames, JSON.stringify(addresses)].filter(Boolean).join('\n')
  return { cursor, notice: createUserMessage({ source: { kind: 'team-topology', form: 'notice',
    summary: boundContextSummary(en ? 'Current team neighborhood' : '当前团队邻域'), cursor }, content: [{ type: 'text', text }] }) }
}

function toolReceipt(content: readonly ContentBlock[]) {
  if (content[0]?.type !== 'text') return
  try {
    const value: unknown = JSON.parse(content[0].text)
    if (value && typeof value === 'object') return value as Record<string, unknown>
  } catch { /* Older tool results may not carry a structured receipt. */ }
}

function directReportTarget(raw: unknown): string | undefined {
  let args = raw
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return }
  }
  if (!args || typeof args !== 'object') return
  const record = args as Record<string, unknown>
  if (record.intent === 'report' && typeof record.agent === 'string') return record.agent
}

const DELIVERY_BOUNDARY_NOTE = {
  en: 'Delivery note: your earlier message in this turn was not sent to your supervisor because this turn is still active. Only your final closing message on turn end will be delivered—include all still-needed findings and omit any superseded draft.',
  zh: '交付提醒：本轮此前的正文因回合尚未结束并未送达上级。最终仅以本轮结束时的终稿作为对外交付——请保留仍需上报的完整结论，丢弃已作废草稿。',
} as const

class DocumentSubscription<Cursor, Receipt> {
  private notice: Cursor | null = null
  private readonly noticeSeqs = new Set<number>()
  private ownWrite?: { receipt: Receipt; seqs: Set<number>; evicted: boolean; rootCallId?: string }

  constructor(private readonly parse: (value: Record<string, unknown>) => Receipt | undefined) {}

  observeNotice(cursor: Cursor, seq: number) {
    if (this.ownWrite || JSON.stringify(this.notice) !== JSON.stringify(cursor)) this.noticeSeqs.clear()
    this.notice = cursor
    this.noticeSeqs.add(seq)
    this.ownWrite = undefined
  }

  observeWrite(content: readonly ContentBlock[], seqs: readonly number[], rootCallId?: string) {
    const value = toolReceipt(content)
    const receipt = value && this.parse(value)
    if (!receipt) return
    this.ownWrite = { receipt, seqs: new Set(seqs), evicted: false, rootCallId }
    this.noticeSeqs.clear()
  }

  observeProgramResult(callId: string, seq: number) {
    if (this.ownWrite?.rootCallId === callId) this.ownWrite.seqs.add(seq)
  }

  evict(seq: number) {
    if (this.ownWrite && !this.ownWrite.evicted && this.ownWrite.seqs.has(seq)) {
      this.ownWrite.evicted = true
    }
    this.noticeSeqs.delete(seq)
  }

  previous(asCursor: (receipt: Receipt) => Cursor) {
    const write = this.ownWrite
    return write ? { cursor: asCursor(write.receipt), evicted: write.evicted }
      : { cursor: this.notice, evicted: this.notice !== null && !this.noticeSeqs.size }
  }
}

type ScopedBriefReceipt = { briefId: string; contentHash: string; bindingRevision: number }

/** Track only committed notices for this generation. A failed pre-step never acknowledges delivery. */
export class SeatPromptJournal {
  private topology: TopologyCursor | null = null
  private readonly charter = new DocumentSubscription<CharterCursor, CharterCursor>(({ hash, revision }) => {
    if (typeof hash === 'string' && typeof revision === 'number' && Number.isInteger(revision)) return { hash, revision }
  })
  private brief: BriefCursor | null = null
  private policy?: { policyHash: string; mode: LeaderPolicy['mode'] }
  private policySeqs = new Set<number>()
  private topologySeqs = new Set<number>()
  private briefSeqs = new Set<number>()
  private readonly ownBrief = new DocumentSubscription<BriefCursor, ScopedBriefReceipt>(({ briefId, hash, bindingRevision }) => {
    if (typeof briefId === 'string' && typeof hash === 'string' && typeof bindingRevision === 'number' && Number.isInteger(bindingRevision))
      return { briefId, contentHash: hash, bindingRevision }
  })
  private readonly documentCalls = new Map<string, { name: string; seq: number }>()
  private taskReminder?: { key: string; seq: number }
  private readonly experiences = new ExperienceJournal()
  private roleUpgrade?: {
    revision: number
    fingerprint: RoleContentFingerprint
    seqs: Set<number>
    evicted: boolean
  }
  private delegationCheck?: number
  private compactedSeq = 0
  private checkedCompactionSeq = 0
  private emptyBriefReminder?: BriefReminderScope
  private progress: { seq: number; time: number; kind: 'human' | 'dispatch' }[] = []
  private readonly pendingPtc = new Set<string>()
  private humanSeq: number | undefined
  private activeTurn: number | undefined
  private lastUndeliveredSeq: number | undefined
  private remindedDeliveryKey: string | undefined
  private turnInputs: UserMessage[] = []
  private hasInboxEvents = false
  private readonly inboxIds = new Set<string>()
  private readonly directReportCalls = new Map<string, { seq: number; agent: string }>()
  private confirmedDirectReports: { seq: number; agent: string }[] = []

  observe(e: SessionEvent) {
    this.experiences.observe(e)
    if (e.type === 'agent/inbox/spliced') {
      this.hasInboxEvents = true
      for (const message of e.data.inserted) this.inboxIds.add(message.id)
      return
    }
    if (e.type === 'compaction/summary') {
      this.delegationCheck = e.seq
      for (const seq of e.data.shadowedSeqs) {
        for (const positions of [this.topologySeqs, this.briefSeqs, this.policySeqs]) positions.delete(seq)
        if (this.taskReminder?.seq === seq) this.taskReminder = undefined
        if (this.roleUpgrade?.seqs.delete(seq)) this.roleUpgrade.evicted = true
        this.charter.evict(seq)
        this.ownBrief.evict(seq)
      }
      if (e.data.shadowedSeqs.length) this.compactedSeq = e.seq
      return
    }
    if (e.type === 'turn/start') {
      this.humanSeq = undefined
      this.documentCalls.clear()
      this.activeTurn = e.data.turn
      this.lastUndeliveredSeq = undefined
      this.remindedDeliveryKey = undefined
      this.turnInputs = []
      this.directReportCalls.clear()
      this.confirmedDirectReports = []
    }
    if (e.type === 'turn/end') {
      if (this.activeTurn === e.data.turn) {
        this.activeTurn = undefined
        this.lastUndeliveredSeq = undefined
        this.remindedDeliveryKey = undefined
        this.turnInputs = []
        this.directReportCalls.clear()
        this.confirmedDirectReports = []
      }
      return
    }
    if (e.type === 'assistant/message') {
      if (e.data.turn === this.activeTurn) {
        const blocks = e.data.message.content
        if (blocks.some(b => b.type === 'tool-call')) {
          this.lastUndeliveredSeq = undefined
        } else {
          const hasPublicBody = blocks.some(b =>
            (b.type === 'text' && b.text.trim().length > 0) ||
            ((b.type === 'file' || b.type === 'image') && !!(b.attachment.name || b.attachment.attachmentId)))
          if (hasPublicBody) this.lastUndeliveredSeq = e.seq
        }
      }
      return
    }
    if (e.type === 'user/message') {
      if (e.sourceEventSeqs?.length) return
      const src = e.data.source
      if (this.activeTurn !== undefined && !isAmbientContextSource(src)) this.turnInputs.push(e.data)
      if (src.kind === 'team-delegation-state' && src.compactionSeq === this.delegationCheck) this.delegationCheck = undefined
      if (src.kind === 'team-delivery-boundary') {
        if (src.turn === this.activeTurn) this.remindedDeliveryKey = `${src.turn}:${src.undeliveredSeq}`
        return
      }
      if (src.kind === 'team-role-upgrade') {
        const seqs = src.fromBase || !this.roleUpgrade ? new Set<number>() : this.roleUpgrade.seqs
        seqs.add(e.seq)
        this.roleUpgrade = {
          revision: src.revision,
          fingerprint: { roleHash: src.roleHash, memoryHashes: { ...src.memoryHashes } },
          seqs,
          evicted: src.fromBase ? false : (this.roleUpgrade?.evicted ?? false),
        }
        return
      }
      if (src.kind === 'team-topology') {
        if (!this.topology || this.topology.generation !== src.cursor.generation || this.topology.tenure !== src.cursor.tenure ||
          !!this.topology.childIds.length !== !!src.cursor.childIds.length) {
          // This turn's human message is committed just before its topology suffix.
          this.progress = this.progress.filter(p => p.seq === this.humanSeq)
        }
        if (this.topology?.authorityHash !== src.cursor.authorityHash || this.topology?.neighborhoodHash !== src.cursor.neighborhoodHash)
          this.topologySeqs.clear()
        this.topology = src.cursor
        this.topologySeqs.add(e.seq)
      } else if (src.kind === 'team-policy') {
        if (this.policy?.policyHash !== src.policyHash) this.policySeqs.clear()
        this.policy = { policyHash: src.policyHash, mode: src.mode }
        this.policySeqs.add(e.seq)
      } else if (src.kind === 'team-charter') {
        this.charter.observeNotice(src.cursor, e.seq)
      } else if (src.kind === 'team-scoped-brief') {
        if (JSON.stringify(this.brief) !== JSON.stringify(src.cursor)) this.briefSeqs.clear()
        this.brief = src.cursor
        this.briefSeqs.add(e.seq)
      } else if (src.kind === 'team-own-scoped-brief') {
        this.ownBrief.observeNotice(src.cursor, e.seq)
      } else if (src.kind === 'team-task-reminder') {
        this.taskReminder = { key: src.key, seq: e.seq }
        this.checkedCompactionSeq = this.compactedSeq
      } else if (src.kind === 'team-scoped-brief-reminder') {
        if (src.emptyScope) this.emptyBriefReminder = src.emptyScope
        this.progress = []
      } else if (isHumanInputSource(src) && this.humanSeq === undefined) {
        this.humanSeq = e.seq
        this.count(e, 'human')
      }
      return
    }
    this.observeDocumentWrite(e)
    this.observeDirectReport(e)
    if ((e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start' || e.type === 'tool/ptc-dispatch') && e.data.name === 'send_message') {
      if (e.type === 'tool/ptc-dispatch-start') this.pendingPtc.add(e.data.subCallId)
      if (e.type === 'tool/ptc-dispatch' && this.pendingPtc.delete(e.data.subCallId)) return
      this.count(e, 'dispatch')
    }
  }

  private observeDirectReport(e: SessionEvent) {
    if (this.activeTurn === undefined) return
    if (e.type === 'tool/call' && e.data.name === 'send_message') {
      const agent = directReportTarget(e.data.arguments)
      if (agent) this.directReportCalls.set(e.data.callId, { seq: e.seq, agent })
    } else if (e.type === 'tool/ptc-dispatch-start' && e.data.name === 'send_message') {
      const agent = directReportTarget(e.data.arguments)
      if (agent) this.directReportCalls.set(e.data.subCallId, { seq: e.seq, agent })
    } else if (e.type === 'tool/result') {
      const call = this.directReportCalls.get(e.data.message.toolCallId)
      if (!call) return
      this.directReportCalls.delete(e.data.message.toolCallId)
      if (!e.data.message.isError && toolReceipt(e.data.message.content)?.accepted === true)
        this.confirmedDirectReports.push(call)
    } else if (e.type === 'tool/ptc-dispatch') {
      const call = this.directReportCalls.get(e.data.subCallId)
      if (!call) return
      this.directReportCalls.delete(e.data.subCallId)
      if (!e.data.isError && toolReceipt(e.data.content)?.accepted === true)
        this.confirmedDirectReports.push(call)
    }
  }

  private documentFor(name: string) {
    if (name === 'update_team_charter') return this.charter
    if (name === 'update_scoped_brief') return this.ownBrief
  }

  private observeDocumentWrite(e: SessionEvent) {
    if (e.type === 'tool/call') {
      const { name, callId } = e.data
      if (name === 'run_code' || this.documentFor(name)) this.documentCalls.set(callId, { name, seq: e.seq })
    } else if (e.type === 'tool/result') {
      const { toolCallId, isError, content } = e.data.message
      const call = this.documentCalls.get(toolCallId)
      if (!call) return
      this.documentCalls.delete(toolCallId)
      if (call.name === 'run_code') {
        this.charter.observeProgramResult(toolCallId, e.seq)
        this.ownBrief.observeProgramResult(toolCallId, e.seq)
      } else if (!isError) this.documentFor(call.name)?.observeWrite(content, [call.seq, e.seq])
    } else if (e.type === 'tool/ptc-dispatch' && !e.data.isError) {
      const { name, content, rootCallId } = e.data
      const root = this.documentCalls.get(rootCallId)
      this.documentFor(name)?.observeWrite(content, root ? [e.seq, root.seq] : [e.seq], rootCallId)
    }
  }

  private count(e: SessionEvent, kind: 'human' | 'dispatch') {
    // Six humans or ten dispatches suffice even after a brief edit trims the window.
    const matching = this.progress.filter(p => p.kind === kind)
    if (matching.length >= (kind === 'human' ? 6 : 10)) this.progress.splice(this.progress.indexOf(matching[0]), 1)
    this.progress.push({ seq: e.seq, time: e.time, kind })
  }

  get retryContext() {
    return {
      topology: this.topologySeqs.size > 0,
      policy: this.policySeqs.size > 0 && this.policy?.policyHash !== 'none',
      evicted: this.experiences.evicted,
      roleUpgradeEvicted: Boolean(this.roleUpgrade?.evicted),
    }
  }

  private policyNotice(hasReports: boolean, leader: boolean, locale: Locale, options: FederatedPromptOptions) {
    const role = leader ? 'leader' : hasReports ? 'supervisor' : 'member'
    const rules = leader && !hasReports ? null
      : federatedPolicyRules(hasReports ? options.policyOf?.() : undefined, locale, role)
    if (!rules && !this.policy) return null
    const en = locale === 'en'
    const mode = rules?.mode ?? this.policy!.mode
    const priority = en ? 'The user’s latest direct instruction always takes precedence.' : '用户最新直接指令始终优先。'
    const text = rules ? `<${rules.tag} mode="${mode}">\n${rules.text}\n${priority}\n</${rules.tag}>` : ''
    const policyHash = rules ? digest(text) : 'none'
    if (this.policy?.policyHash === policyHash && this.policySeqs.size) return null
    const summary = rules ? (en ? 'Collaboration policy synced' : '已同步席位协作策略')
      : (en ? 'Supervisor policy revoked' : '已撤销主管协作策略')
    const revoke = this.topology?.leader && !leader
      ? (en ? 'The previous team lead policy is revoked.' : '先前的总队长策略已撤销。')
      : !rules || (role === 'member' && this.topology?.childIds.length)
        ? (en ? 'The previous supervisor delegation policy is revoked.' : '先前的主管委派策略已撤销。') : ''
    return createUserMessage({ source: { kind: 'team-policy', form: 'notice', mode, policyHash, summary },
      content: [{ type: 'text', text: [revoke, text].filter(Boolean).join('\n') }] })
  }

  private async turnWillSettleUpward(snapshot: SnapshotView, seatId: string, parent: FederatedSeat,
    stepMessages: readonly UserMessage[], boundary?: DeliveryBoundaryState): Promise<boolean> {
    if (boundary?.hasOpenChildren) return false
    const inputs = [...this.turnInputs, ...stepMessages.filter(m => !isAmbientContextSource(m.source))]
    const isInboundWork = (message: UserMessage) => {
      if (isAmbientContextSource(message.source) || isDirectNoticeSource(message.source)) return false
      if (isKnownExternalTriggerSource(message.source)) return true
      return this.hasInboxEvents && this.inboxIds.has(message.id)
    }
    const human = inputs.some(m => isHumanInputSource(m.source))
    const allRelays = inputs.flatMap(m => isRelayInputSource(m.source) && !isDirectNoticeSource(m.source) ? [m.source] : [])
    const relays = allRelays.filter(source => !('causality' in source && source.causality === 'notice'))
    const relay = relays.length > 0
    const scheduleIds = !human && !relay ? inputs.flatMap(m => scheduleReminderIds(m)) : []
    const hasOpenParentEdge = boundary?.hasOpenParentEdge ?? false
    const hasPendingScheduleReport = boundary?.hasPendingScheduleReport === true
    if (!human && !relay && !scheduleIds.length && allRelays.length > 0) {
      if (!inputs.some(m => !isRelayInputSource(m.source) && isInboundWork(m))) return false
    }
    if (!human && !relay && !scheduleIds.length && !hasOpenParentEdge && !hasPendingScheduleReport &&
      inputs.some(m => m.source.kind === 'subagent-settled' && m.source.form === 'notice')) {
      if (!inputs.some(m => m.source.kind !== 'subagent-settled' && isInboundWork(m))) return false
    }
    if (scheduleIds.length) {
      return boundary?.isReportableSchedule ? boundary.isReportableSchedule(scheduleIds) : true
    }
    if (!human && !relay && inputs.some(m => isDirectNoticeSource(m.source))) {
      if (!inputs.some(isInboundWork)) return false
    }
    if (human) return relay
    if (!relay) return hasPendingScheduleReport || inputs.some(isInboundWork)
    const relaySenders = relays.map(source => {
      const senderSeatId = 'senderSeatId' in source ? source.senderSeatId : undefined
      const senderSessionId = 'senderSessionId' in source ? source.senderSessionId : undefined
      const sender = snapshot.seats.find(s => s.runId === snapshot.run.runId &&
        (s.seatId === senderSeatId || s.currentSessionId === senderSessionId))
      const isParent = senderSeatId === parent.seatId || senderSessionId === parent.currentSessionId
      const sibling = 'relation' in source ? source.relation === 'sibling'
        : sender?.parentSeatId === parent.seatId && sender.seatId !== seatId
      const child = 'relation' in source ? source.relation === 'parent'
        : sender?.parentSeatId === seatId
      const deliveryId = 'deliveryId' in source && typeof source.deliveryId === 'string' ? source.deliveryId : undefined
      const hasHandoffEdge = boundary?.openParentEdgeIds || boundary?.parentToSiblingSessionIds
        ? Boolean(sender && sender.currentSessionId === senderSessionId && deliveryId &&
          (boundary.parentToSiblingSessionIds?.has(sender.currentSessionId) || boundary.openParentEdgeIds?.has(deliveryId)))
        : Boolean(sibling && 'intent' in source && source.intent === 'handoff')
      const inboundHandoff = Boolean(sibling && (!('intent' in source) || source.intent === 'handoff') && hasHandoffEdge)
      return { parent: isParent, child, sibling, inboundHandoff }
    })
    const owesParent = hasOpenParentEdge || relays.some(source =>
      (('senderSeatId' in source && source.senderSeatId === parent.seatId) ||
        ('senderSessionId' in source && source.senderSessionId === parent.currentSessionId)) &&
      !('causality' in source && source.causality === 'notice'))
    const fromSiblingOnly = relaySenders.every(s => s.sibling && !s.parent && !s.child)
    const fromNonParentRelaysOnly = relaySenders.every(s => !s.parent && (s.child || s.sibling))
    const hasInboundHandoff = relaySenders.some(s => s.inboundHandoff)
    if (fromSiblingOnly && !hasInboundHandoff) return false
    if (fromNonParentRelaysOnly && !owesParent && !hasInboundHandoff && !hasPendingScheduleReport) return false
    return true
  }

  async plan(snapshot: SnapshotView, seatId: string, locale: Locale, briefs: ScopedBriefStore, firstStep: 'user' | 'agent-message' | undefined,
    options: FederatedPromptOptions = {}, stepContext?: StepDeliveryContext) {
    const topology = planTopologySuffix(this.topology, snapshot, seatId, locale, !!this.topology && !this.topologySeqs.size, options.dutyOf)
    const cursor = topology.cursor
    const self = snapshot.seats.find(s => s.seatId === seatId)!
    const en = locale === 'en'
    const notices: UserMessage[] = topology.notice ? [topology.notice] : []
    const hasReports = cursor.childIds.length > 0
    const policy = this.policyNotice(hasReports, cursor.leader, locale, options)
    if (policy) notices.push(policy)
    const charterVisible = (cursor.leader && hasReports) || self.parentSeatId === snapshot.run.leaderSeatId
    const [charter, groupBriefs] = await Promise.all([
      charterVisible ? briefs.readCharter(self.runId) : null,
      self.parentSeatId || hasReports ? briefs.list(self.runId) : [],
    ])
    const priority = en
      ? 'Background only. In a conflict, follow the latest direct user instruction or assignment from your direct supervisor.\n'
      : '仅供协作参考。若有冲突，以本轮用户最新直接指令或直属上级最新派单为准。\n'
    const previousCharter = this.charter.previous(receipt => receipt)
    const delivery = planCharterDelivery(previousCharter.cursor, charter, previousCharter.evicted)
    if (delivery.notice) {
      const text = delivery.notice === 'load'
        ? priority + (en ? 'Current team charter:\n' : '当前团队总纲：\n') + charter!.text
        : en ? 'Withdraw the previous team charter.' : '撤回先前的团队总纲及其约束。'
      notices.push(createUserMessage({ source: { kind: 'team-charter', form: 'notice', cursor: delivery.cursor,
        summary: boundContextSummary(en ? 'Team charter' : '团队总纲') }, content: [{ type: 'text', text }] }))
    }
    const parentBrief = groupBriefs.find(brief => !brief.archived && brief.ownerSeatId === self.parentSeatId) ?? null
    const planned = planBriefDelivery(this.brief, { seatGeneration: cursor.generation, parentSeatId: self.parentSeatId,
      brief: parentBrief }, !!this.brief && !this.briefSeqs.size)
    if (planned.notices.length) {
      const text = planned.notices.map(n => n.kind === 'withdraw'
        ? (en ? 'Withdraw the previous supervisor’s brief.' : '撤回原上级简报及其约束。')
        : supervisorPriority[locale] + '\n' + (en ? 'Current direct supervisor’s brief:\n' : '当前直属上级简报：\n') + n.text).join('\n')
      notices.push(createUserMessage({ source: { kind: 'team-scoped-brief', form: 'notice', cursor: planned.cursor,
        summary: boundContextSummary(en ? 'Direct supervisor’s brief' : '直属上级简报') }, content: [{ type: 'text', text }] }))
    }
    const own = hasReports ? groupBriefs.find(brief => !brief.archived && brief.ownerSeatId === seatId) ?? null : null
    // A successful tool result is itself a committed cursor and survives journal replay.
    const previousOwn = this.ownBrief.previous(receipt => ({
      seatGeneration: this.topology?.generation ?? cursor.generation, parentSeatId: seatId,
      ...receipt, cleared: false,
    }))
    const ownDelivery = planBriefDelivery(previousOwn.cursor, {
      seatGeneration: cursor.generation, parentSeatId: hasReports ? seatId : null, brief: own,
    }, previousOwn.evicted)
    if (ownDelivery.notices.length && (own || (previousOwn.cursor && !previousOwn.cursor.cleared))) {
      const text = own?.text
        ? (en ? 'Your group brief for direct reports has been updated:\n' : '你当前挂载给直属下属的小组简报已更新：\n') + own.text
        : en ? 'Your current group brief has been cleared.' : '你当前的小组简报已清空。'
      notices.push(createUserMessage({ source: { kind: 'team-own-scoped-brief', form: 'notice', cursor: ownDelivery.cursor,
        summary: boundContextSummary(en ? 'Your group brief' : '你的小组简报') }, content: [{ type: 'text', text }] }))
    }
    if (firstStep && hasReports) {
      if (!own && !cursor.leader && (this.emptyBriefReminder?.generation !== cursor.generation || this.emptyBriefReminder.tenure !== cursor.tenure)) {
        const text = en ? 'You can use update_scoped_brief to align your group on its assignments and direction.'
          : '可用 update_scoped_brief 对齐小组分工与方向。'
        notices.push(createUserMessage({ source: { kind: 'team-scoped-brief-reminder', form: 'notice',
          summary: boundContextSummary(en ? 'Align your group' : '对齐本组分工'),
          emptyScope: { generation: cursor.generation, tenure: cursor.tenure } }, content: [{ type: 'text', text }] }))
      } else if (own && this.topology?.tenure === cursor.tenure && this.topology.generation === cursor.generation && this.topology.childIds.length) {
        const key = { seatId, generation: cursor.generation, tenure: cursor.tenure, briefId: own.briefId }
        const tracker = new BriefReminderTracker()
        let due = false
        for (const p of this.progress) {
          if (p.time > Date.parse(own.updatedAt) && tracker.observe(key, 0, p.seq, p.kind)) due = true
        }
        if (due || (firstStep === 'user' && tracker.observe(key, 0, (this.progress.at(-1)?.seq ?? 0) + 1, 'human'))) {
          const title = Array.from(own.text.trimStart().split(/\r?\n/, 1)[0]).slice(0, 40).join('')
          const text = en ? 'Review your attached brief “' + title + '” if group assignments or handoffs changed.'
            : '若组内分工或交接已变，请复核自己的简报「' + title + '」。'
          notices.push(createUserMessage({ source: { kind: 'team-scoped-brief-reminder', form: 'notice',
            summary: boundContextSummary(en ? 'Review scoped brief' : '复核主管简报') }, content: [{ type: 'text', text }] }))
        }
      }
    }
    const compactionSeq = this.delegationCheck
    if (compactionSeq !== undefined && hasReports && options.delegationState) {
      const { active, ownScopes = [], buffered } = await options.delegationState()
      const direct = active.filter(edge => cursor.childIds.includes(edge.toSeatId))
      // An overflow retry can append assistant output without ever entering pre-step.
      // Consume a non-empty projection only when its notice is committed.
      if (!direct.length && !ownScopes.length) this.delegationCheck = undefined
      else {
        const owners = [...Map.groupBy(direct, edge => edge.toSeatId).values()].map(group => ({
          name: group[0].toDisplayName, count: group.length, scopes: [...new Set(group.flatMap(edge => edge.scopes ?? []))],
        }))
        const summary = en ? 'Open delegations (read only)' : '未结委派（只读）'
        const text = [summary + ' × ' + direct.length,
          JSON.stringify(ownScopes.length ? { ownScopes, activeDelegations: owners } : owners),
          en ? 'Buffered reports pending: ' + (buffered ? 'yes' : 'no') : '待收缓冲结算：' + (buffered ? '有' : '无')].join('\n')
        notices.push(createUserMessage({ source: { kind: 'team-delegation-state', form: 'notice', summary, compactionSeq },
          content: [{ type: 'text', text }] }))
      }
    }
    let skipExperienceRecovery: Set<string> | undefined
    const atTurnBoundary = stepContext === undefined || stepContext.step === 1
    const upgradeState = atTurnBoundary ? await options.roleUpgradeState?.() : undefined
    if (upgradeState) {
      const { base, latest, snapshotAt } = upgradeState
      const baseFp = snapshotContentFingerprint(base)
      const latestFp = snapshotContentFingerprint(latest)
      const activeUpgrade = this.roleUpgrade
      const needsBaseDiff = !activeUpgrade || activeUpgrade.evicted
      const activeFp = needsBaseDiff ? baseFp : activeUpgrade.fingerprint
      if (sameContentFingerprint(activeFp, latestFp)) {
        options.onRoleUpgradeAligned?.(latest.publishedRevision)
      } else {
        let previous: RoleDeltaSnapshot = base
        let fromBase = true
        if (!needsBaseDiff && activeUpgrade) {
          const prevSnap = await snapshotAt?.(activeUpgrade.revision)
          if (prevSnap && sameContentFingerprint(snapshotContentFingerprint(prevSnap), activeUpgrade.fingerprint)) {
            previous = prevSnap
            fromBase = false
          }
        }
        const delta = computeRoleDelta(previous, latest, {
          locale,
          readSkillNames: this.experiences.readNames(),
        })
        if (delta.changed) {
          skipExperienceRecovery = new Set([...delta.inlined, ...delta.previewed, ...delta.invalidated])
          notices.push(createUserMessage({
            source: {
              kind: 'team-role-upgrade',
              form: 'notice',
              summary: boundContextSummary(en ? `Role updated (r${delta.revision})` : `角色设定已热更新（r${delta.revision}）`),
              revision: delta.revision,
              roleHash: delta.roleHash,
              memoryHashes: delta.memoryHashes,
              inlined: delta.inlined,
              invalidated: delta.invalidated,
              fromBase,
            },
            content: [{ type: 'text', text: delta.text }],
          }))
        } else {
          options.onRoleUpgradeAligned?.(latest.publishedRevision)
        }
      }
    }
    const recovery = this.experiences.recovery(en, skipExperienceRecovery)
    if (recovery) {
      const { text, names, restored } = recovery
      notices.push(createUserMessage({ source: { kind: 'team-experience-recovery', form: 'notice', names, restored,
        summary: en ? 'Compacted experiences' : '已压缩的经验' }, content: [{ type: 'text', text }] }))
    }
    const parent = !cursor.leader && self.parentSeatId
      ? snapshot.seats.find(s => s.runId === snapshot.run.runId && s.seatId === self.parentSeatId && s.status === 'active')
      : undefined
    if (parent && stepContext && stepContext.step > 1 && this.activeTurn === stepContext.turn &&
      this.lastUndeliveredSeq !== undefined &&
      this.remindedDeliveryKey !== `${stepContext.turn}:${this.lastUndeliveredSeq}` &&
      stepContext.messages.some(m => isTranscriptMessageSource(m.source))) {
      const undeliveredSeq = this.lastUndeliveredSeq
      const boundary = await options.deliveryBoundaryState?.(parent)
      const settlesUpward = await this.turnWillSettleUpward(snapshot, seatId, parent, stepContext.messages, boundary)
      const reported = !settlesUpward ? true : options.hasDirectParentReportAfter
        ? await options.hasDirectParentReportAfter(stepContext.turn, undeliveredSeq)
        : this.confirmedDirectReports.some(r => r.seq > undeliveredSeq &&
            (r.agent === parent.seatId || r.agent === parent.displayName))
      if (settlesUpward && !reported) {
        notices.push(createUserMessage({
          source: { kind: 'team-delivery-boundary', form: 'notice', summary: en ? 'Delivery boundary note' : '交付边界提醒',
            turn: stepContext.turn, undeliveredSeq },
          content: [{ type: 'text', text: DELIVERY_BOUNDARY_NOTE[locale] }],
        }))
      }
    }
    const compactedSeq = this.compactedSeq
    if (options.taskSummaryOf && (topology.notice || compactedSeq !== this.checkedCompactionSeq)) {
      // Restoring a document alone does not invalidate a retained task reminder.
      const needsPointer = topology.notice || !this.taskReminder
      const summary = await options.taskSummaryOf(seatId)
      if (needsPointer && summary && (summary.open > 0 || summary.handoff > 0)) {
        const { open, handoff } = summary
        const key = JSON.stringify([cursor.generation, cursor.topologyRevision, open, handoff, compactedSeq])
        if (this.taskReminder?.key !== key) {
          const text = en ? `There are ${open} open tasks on the board${handoff ? ` (${handoff} needing handoff)` : ''}. Check team_task_list as needed.`
            : `当前任务板仍有 ${open} 项未完成任务${handoff ? `（含 ${handoff} 项待交接）` : ''}，请按需调用 team_task_list 核对。`
          notices.push(createUserMessage({ source: { kind: 'team-task-reminder', form: 'notice', key,
            summary: boundContextSummary(en ? 'Open team tasks' : '未完团队任务') }, content: [{ type: 'text', text }] }))
          return notices
        }
      }
      this.checkedCompactionSeq = compactedSeq
    }
    return notices
  }
}

export async function installFederatedPrompt(agent: Agent, runId: string, seatId: string, role: Pick<Snapshot, 'role'>,
  locale: Locale, topology: Pick<FederationStore, 'read' | 'transact'>, briefs: ScopedBriefStore, scope: Context = agent.ctx,
  options: FederatedPromptOptions = {}) {
  const prefix = buildStaticSeatPrefix(role, seatId, locale)
  scope.systemPrompt.suppressRuntimeContext()
  installRolePrompt(agent, () => prefix, scope)
  // A federated root speaks for its seat even when the native subagent preset is installed.
  scope.systemPrompt.context({ name: 'subagent:identity', order: 0, required: true, interpolate: false, text: '' })
  scope.on('system-prompt/assemble', async (_, context, next) => {
    const result = await next()
    if (context.scope !== agent) return result
    return { ...result, sections: result.sections.filter(s => s.name !== 'team:policy' && s.name !== 'tool:schedule') }
  })
  const journal = new SeatPromptJournal()
  let backlog: SessionEvent[] | undefined = []
  const stop = scope.on('session/event', (session, e) => {
    if (session !== agent.session || !session.isOwnSeq(e.seq)) return
    if (backlog) backlog.push(e)
    else {
      journal.observe(e)
      if (e.type === 'user/message' && !e.sourceEventSeqs?.length && e.data.source.kind === 'team-role-upgrade') {
        options.onRoleUpgradeCommitted?.(e.data.source.revision)
      }
    }
  })
  try {
    const query = scope.get('sessionQuery')
    if (!query) throw new Error('Session history is unavailable')
    using cut = await query.observeSession(agent.id, { projectionMode: 'none' })
    for (let i: number = cut.inheritedEventCount; i < cut.events.length; i++) journal.observe(cut.events[i])
    for (const e of backlog) if (e.seq > cut.cursor) journal.observe(e)
    backlog = undefined
  } catch (error) { stop(); throw error }
  let disposed = false
  scope.effect(() => () => { disposed = true })
  const readActive = () => {
    if (disposed) return null
    const { run, seats } = topology.read(runId)
    const seat = seats.find(s => s.seatId === seatId && s.status === 'active' && s.currentSessionId === agent.id)
    return run && seat ? { run, seats, generation: seat.currentGeneration } : null
  }
  // A context-overflow retry skips pre-step. Restore a small cue only if the
  // compactor actually displaced seat context. The next normal step
  // still owns full policy, neighborhood and document synchronization.
  scope.on('agent/request-error', async ({ agent: caller, failure, signal }, next) => {
    if (caller !== agent || signal.aborted || failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE) return next()
    const before = journal.retryContext
    const generation = agent.session.surface.replaceGeneration
    const action = await next()
    if (action?.kind !== 'retry' || signal.aborted || generation === agent.session.surface.replaceGeneration) return action
    const after = journal.retryContext
    const evicted = after.evicted.filter(name => !before.evicted.includes(name))
    const policyLost = before.policy && !after.policy
    const topologyLost = before.topology && !after.topology
    const roleUpgradeLost = !before.roleUpgradeEvicted && after.roleUpgradeEvicted
    if (!policyLost && !topologyLost && !evicted.length && !roleUpgradeLost) return action
    const current = readActive()
    if (!current) return action
    const manager = current.seats.some(s => s.status === 'active' && s.parentSeatId === seatId)
    const en = locale === 'en'
    const text = [
      policyLost && (en ? 'Follow the latest user instructions and stay within your authority.' : '以用户最新指令为准，勿越权。'),
      topologyLost && (en ? 'Check local addresses with list_agents.' : '用 list_agents 核对邻域。'),
      manager && (en ? 'Check outstanding deliveries before reassigning or finalizing.' : '重派或交终稿前先核实未收齐的交付。'),
      roleUpgradeLost && (en
        ? 'Your latest role/experience upgrade notice was compacted; follow the updated rules and reload changed role-exp-* cards via skill if needed.'
        : '此前下发的角色与经验热更新通知已被压缩，请遵守最新规则，必要时用 skill 重读已更新的 role-exp-* 经验卡。'),
      evicted.length && (en ? 'Reread relevant cards via skill: ' : '相关经验先用 skill 重读：') + evicted.join(', '),
    ].filter(Boolean).join(en ? ' ' : '')
    agent.session.append('user/message', createUserMessage({
      source: { kind: 'team-retry-reminder', form: 'notice', summary: en ? 'Check team assignments' : '核对团队分工' },
      content: [{ type: 'text', text }],
    }), { surfaceOp: 'append' })
    return action
  }, { prepend: true })
  scope.on('agent/pre-step', async (payload, next) => {
    if (payload.agent !== agent) return next()
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const firstStep = payload.step !== 1 ? undefined
      : decision.messages.some(m => isHumanInputSource(m.source)) ? 'user'
        : decision.messages.some(m => isRelayInputSource(m.source)) ? 'agent-message' : undefined
    const initial = readActive()
    if (!initial) return { kind: 'reject' as const }
    const matches = (current: ReturnType<typeof readActive>) => current?.run.topologyRevision === initial.run.topologyRevision
      && current.generation === initial.generation
    const stepContext: StepDeliveryContext = { turn: payload.turn, step: payload.step, messages: decision.messages }
    const planned = await journal.plan(initial, seatId, locale, briefs, firstStep, options, stepContext)
    if (!planned.length && matches(readActive())) return decision
    return topology.transact(async () => {
      const latest = readActive()
      if (!latest) return { kind: 'reject' as const }
      const notices = matches(latest) ? planned : await journal.plan(latest, seatId, locale, briefs, firstStep, options, stepContext)
      return notices.length ? { ...decision, messages: [...decision.messages, ...notices] } : decision
    })
  })
}
