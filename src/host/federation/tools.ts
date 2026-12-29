import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  charterWritingGuide,
  groupBriefWritingGuide,
  hasBriefContent,
  type BriefSectionPatch,
  type StandingRulesPatch,
} from '../../shared/federation-briefs.js'
import { FederationError, type FederatedSeat } from '../../shared/federation.js'
import { federationTask, projectWriteConflicts, taskVisibleToSeat, type FederationTask } from '../../shared/federation-tasks.js'
import { isDirectNoticeSource, type ToolWorkEffect } from '../../shared/message-taxonomy.js'
import { inferScheduleScope, scheduleChange, scheduleDraft, scheduleScope } from '../../shared/schedules.js'
import type { Input } from '../../shared/runtime.js'
import { readToolRegistry, registerSeatTool } from '../isolation/index.js'
import { scheduleTiming, timingFields, toolTiming } from '../team-runtime/schedules.js'
import { isBarrierEdge, type ActiveDelegation, type FederationSettlement, type StagedReport, type StragglerCheckpoint } from './settlement.js'
import { QUIESCENCE_WINDOW_MS, sameQuiescence, waitForStability, type QuiescenceSnapshot } from './quiescence.js'
import type { FederationStore } from './store.js'
import { mayManageTask, type TeamTaskStore } from './tasks.js'
import type { ScopedBriefStore } from './briefs.js'
import { isBufferedReport, messageIntent, rejectUpwardNotice, ReportNotReady, rootBinding, type FederationMessage, type DeliveryReceipt, type IdleNotice, type ScopeWarnings, type RootBinding, type StagedFlushReason } from './transport.js'
import { isDescendantOf, projectNeighborhood } from './topology.js'

type ScheduleEdit = Omit<Input<'changeTeamSchedule'>, 'runId' | 'expectedUpdatedAt'> & { expectedUpdatedAt?: string | null }

export interface FederatedToolServices {
  topology: Pick<FederationStore, 'read' | 'transact'>
  tasks: TeamTaskStore
  briefs: ScopedBriefStore
  schedules: {
    list(): Promise<unknown>
    create(input: Omit<Input<'createTeamSchedule'>, 'runId' | 'ownerSeatId'>): Promise<unknown>
    change(input: ScheduleEdit): Promise<boolean>
  }
  locale?: 'zh' | 'en'
  updateOwnScopes?: FederationSettlement['updateOwnScopes']
  onBriefChanged?: () => void
  onTasksChanged?: () => void
  dutyOf?: (seat: FederatedSeat) => string
  delegations?: {
    activeOf(parent: RootBinding): Promise<ActiveDelegation[]>
    stagedOf?(parent: RootBinding): Promise<readonly StagedReport[]>
    flushStaged?(parent: RootBinding, reason: StagedFlushReason): Promise<boolean | 'running'>
    closeBySupervisor?(
      parent: RootBinding,
      targetSeatId: string,
      options: { reason: 'completed' | 'cancelled'; delegationId?: string; note?: string },
    ): Promise<{ closedIds: string[]; flushedStagedReports: boolean }>
    onChanged(listener: (event: { runId: string; parentSessionId: string; remaining: number }) => void): () => void
    onStragglerCheckpoint?(listener: (event: StragglerCheckpoint) => void): () => void
  }
  waitForDeliveries?: (sessionId: string) => Promise<void>
  quiescence?: {
    snapshot(parent: RootBinding, signal: AbortSignal, watch: (sessionId: string) => void): Promise<QuiescenceSnapshot | undefined>
    onActivity(listener: (sessionId: string, recheck: boolean) => void): () => void
  }
  hasActiveNativeSubagents?: (agent: Agent) => Promise<boolean> | boolean
  send(input: FederationMessage, signal: AbortSignal): Promise<(Pick<DeliveryReceipt, 'status' | 'scopes'> & ScopeWarnings) | IdleNotice>
}

// Keep the tool result and the prompt on the same visibility boundary.
export function neighborhoodWithDuties(seats: readonly FederatedSeat[], self: FederatedSeat, dutyOf?: FederatedToolServices['dutyOf']) {
  const active = seats.filter(s => s.runId === self.runId && s.status === 'active')
  const byId = new Map(active.map(s => [s.seatId, s]))
  const { parent, siblings, children } = projectNeighborhood(active, self.seatId)
  const withDuty = (address: (typeof children)[number]) => ({ ...address, duty: dutyOf?.(byId.get(address.seatId)!) ?? '' })
  const supervisorIds = new Set(active.map(s => s.parentSeatId))
  return {
    parent: parent && withDuty(parent), siblings: siblings.map(withDuty),
    children: children.map(child => ({ ...withDuty(child), canDelegate: supervisorIds.has(child.seatId) })),
  }
}

const id = z.string().trim().min(1)
const revision = z.int().nonnegative()
function toolSpec<S extends z.ZodObject>(effect: ToolWorkEffect, schema: S, readOnly = false) {
  return { effect, schema, isConcurrencySafe: readOnly ? () => true : undefined }
}

const sectionDraft = z.strictObject({
  heading: z.string().trim().min(1).max(120).describe('Markdown section heading without leading # (e.g. "阶段焦点与不做项", "已拍板决定", "共享资料").'),
  content: z.string().max(4000).describe('Section body text; pass empty string to remove that section.'),
})
const sectionPatchFields = {
  setSections: z.array(sectionDraft).max(20).optional().describe('Add or update specific Markdown sections in place without erasing other active sections.'),
  removeSections: z.array(id.max(120)).max(20).optional().describe('Remove obsolete Markdown sections by heading title.'),
}

const standingRulesFields = {
  standingRules: z.string().max(6000).optional().describe('Full standing rules text (cross-iteration invariants/red lines only—never put current version numbers or single-turn filenames here; preserved automatically when only updating text/sections). Pass "" to clear standing rules.'),
  addRules: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe('Append durable cross-iteration standing rules (no version numbers or one-off filenames) without erasing existing rules or current focus.'),
  removeRules: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe('Remove obsolete standing rules by exact text or unique substring.'),
}

function extractSectionPatch(args: Record<string, unknown>): BriefSectionPatch | undefined {
  if (args.setSections === undefined && args.removeSections === undefined) return undefined
  const patch: BriefSectionPatch = {}
  if (args.setSections !== undefined) patch.setSections = args.setSections as BriefSectionPatch['setSections']
  if (args.removeSections !== undefined) patch.removeSections = args.removeSections as string[]
  return patch
}

function extractStandingRulesPatch(args: Record<string, unknown>): StandingRulesPatch | undefined {
  if (args.standingRules === undefined && args.addRules === undefined && args.removeRules === undefined) return undefined
  const patch: StandingRulesPatch = {}
  if (args.standingRules !== undefined) patch.standingRules = args.standingRules as string
  if (args.addRules !== undefined) patch.addRules = args.addRules as string[]
  if (args.removeRules !== undefined) patch.removeRules = args.removeRules as string[]
  return patch
}

const toolSpecs = {
  send_message: toolSpec('work', z.strictObject({
    agent: id, message: id, intent: messageIntent.optional(), scopes: z.array(z.string()).optional(),
    independent: z.boolean().optional(),
    replace: z.boolean().optional().describe('For downward assign/handoff to a direct report only: set true when redirecting, amending, or resuming after restart/error so this order supersedes prior open order(s) on the same route instead of stacking duplicates.'),
    final: z.boolean().optional().describe('For intent "report" to parent only (default true). Reserve final: false strictly for an explicitly requested interim milestone while sub-tasks stay open; never use for routine progress updates.'),
  })),
  list_agents: toolSpec('non-work', z.strictObject({}), true),
  interrupt_agent: toolSpec('work', z.strictObject({ agent: id, expectedTurn: z.int().positive(), expectedGeneration: revision })),
  close_delegation: toolSpec('non-work', z.strictObject({
    agent: id,
    reason: z.enum(['completed', 'cancelled']),
    delegationId: id.optional().describe('Optional specific delegation ID to close; omit to close all open delegations to this direct report.'),
    note: z.string().trim().max(300).optional().describe('Optional brief audit note (e.g. verified live or superseded by user).'),
  })),
  wait_agent: toolSpec('non-work', z.strictObject({
    mode: z.enum(['barrier', 'any', 'all']).optional(),
  })),
  team_task_create: toolSpec('non-work', z.strictObject({
    title: id, description: id.optional(), owner: id.optional(), blockedBy: z.array(id).optional(), expectedRevision: revision.optional(),
    writeScopes: z.array(id).optional(),
  })),
  team_task_list: toolSpec('non-work', z.strictObject({
    status: federationTask.shape.status.optional(), owner: id.optional(), ready: z.boolean().optional(),
  }), true),
  team_task_get: toolSpec('non-work', z.strictObject({ taskId: id }), true),
  team_task_update: toolSpec('non-work', z.strictObject({
    taskId: id, action: z.enum(['claim', 'complete', 'release', 'reassign', 'edit', 'set_dependencies', 'reopen', 'delete']),
    owner: id.optional(), title: id.optional(), description: id.optional(), blockedBy: z.array(id).optional(),
    writeScopes: z.array(id).optional(), expectedRevision: revision.optional(),
  })),
  update_scoped_brief: toolSpec('non-work', z.strictObject({
    text: z.string().optional(),
    ...sectionPatchFields,
    ...standingRulesFields,
    ownScopes: z.array(z.string()).optional(), expectedHash: id.optional(), expectedBindingRevision: revision.optional(),
  })),
  update_team_charter: toolSpec('non-work', z.strictObject({
    text: z.string().optional(),
    ...sectionPatchFields,
    ...standingRulesFields,
    ownScopes: z.array(z.string()).optional(),
    expectedHash: id.nullish(),
  })),
  team_schedule_list: toolSpec('non-work', z.strictObject({}), true),
  team_schedule_create: toolSpec('non-work', scheduleDraft.omit({ timing: true }).extend({ ...timingFields, scope: scheduleScope.optional() })),
  team_schedule_change: toolSpec('non-work', scheduleChange.omit({ timing: true }).extend({
    ...toolTiming.partial().shape, expectedUpdatedAt: scheduleChange.shape.expectedUpdatedAt.optional(),
  })),
}

type FederatedToolName = keyof typeof toolSpecs
type FederatedToolInput<N extends FederatedToolName> = z.output<(typeof toolSpecs)[N]['schema']>

export function federatedToolEffect(name: string): ToolWorkEffect | undefined {
  return Object.hasOwn(toolSpecs, name) ? toolSpecs[name as FederatedToolName].effect : undefined
}

const unavailable = (reason?: string): never => {
  throw new FederationError('ADDRESS_UNAVAILABLE', reason && 'ADDRESS_UNAVAILABLE: ' + reason)
}
function resolveAddress(value: string, candidates: readonly Pick<FederatedSeat, 'seatId' | 'displayName'>[]): string {
  if (candidates.some(seat => seat.seatId === value)) return value
  const matches = candidates.filter(seat => seat.displayName === value)
  if (matches.length > 1)
    return unavailable(`Ambiguous seat name ${JSON.stringify(value)}. Use one of these seat IDs: ${matches.map(seat => seat.seatId).sort().join(', ')}`)
  return matches[0]?.seatId ?? unavailable()
}
type ToolState = { leaderSeatId: string; seats: FederatedSeat[]; self: FederatedSeat }
const scheduleTool = (name: string) => /^schedule[_-]/.test(name)

function isWakingInboxMessage({ source }: UserMessage, hasOpenDelegations: boolean, mode: WaitMode = 'barrier'): boolean {
  if (isDirectNoticeSource(source)) return false
  if (source.kind !== 'agent-message' || !('deliveryKind' in source)) return true
  if (source.deliveryKind === 'direct' && 'relation' in source && source.relation === 'sibling') return false
  const directReport = source.deliveryKind === 'direct' && 'relation' in source && source.relation === 'parent'
    && 'intent' in source && source.intent === 'report'
  if (source.deliveryKind !== 'settlement' && !directReport) return true
  if (mode !== 'all' && 'independent' in source && source.independent === true) return true
  if (!hasOpenDelegations && (!('deliveryMode' in source) || source.deliveryMode !== 'inject')) return true
  return ('intent' in source && source.intent === 'question') ||
    ('urgent' in source && source.urgent === true) ||
    ('abnormal' in source && source.abnormal === true) ||
    ('reason' in source && typeof source.reason === 'string' &&
      source.reason !== 'completed' && source.reason !== 'straggler' && source.reason !== 'reconcile')
}

type WaitMode = 'barrier' | 'any' | 'all'
type WaitResult = {
  timedOut: false
  allSettled: boolean
  activeDelegations: string[]
  reason: 'all_settled' | 'barrier_settled' | 'partial_settled' | 'straggler_checkpoint' | 'input_arrived' | 'queued_input_waiting' | 'delegations_idle'
  idleDelegations?: string[]
  guidance?: string
}

const QUEUED_INPUT_GUIDANCE = {
  zh: '有排队的下一轮用户消息或定时提醒正在等待。请直接结束本轮让宿主投递，不要在结束本轮前再次调用 wait_agent。',
  en: 'Queued next-turn input (such as a user message or scheduled reminder) is waiting. End this turn so the host can deliver it; do not call wait_agent again before ending the turn.',
} as const

function waitForAgent(scope: Context, agent: Agent, services: FederatedToolServices, parent: RootBinding,
  hasNativeSubagents: (signal: AbortSignal) => Promise<boolean>, seen: Set<MessageId>, signal: AbortSignal,
  mode: WaitMode = 'barrier') {
  const activeOf = async () => (await services.delegations?.activeOf(parent)) ?? []
  const { quiescence } = services
  return new Promise<{ result: WaitResult; active: readonly ActiveDelegation[] }>((resolve, reject) => {
    let done = false
    let checking = 0
    let fanIn: { delivered: boolean } | undefined
    let initialBarrier: boolean | undefined
    let knownOpenIds: Set<string> | undefined
    let partialSettled = false
    const inserted = new Map<MessageId, UserMessage>()
    const watched = new Set([parent.sessionId])
    let candidate: AbortController | undefined
    const invalidate = () => {
      candidate?.abort()
      candidate = undefined
    }
    const finish = (settle: () => void) => {
      if (done) return
      done = true
      offDelegations?.()
      offStraggler?.()
      offInbox()
      offDisposed()
      offNativeStart()
      offNativeEnd()
      offActivity?.()
      invalidate()
      signal.removeEventListener('abort', onAbort)
      settle()
    }
    const fail = (error: unknown) => finish(() => reject(error))
    const onAbort = () => fail(signal.reason)
    const markBufferedSeen = () => {
      for (const message of [...(agent.inbox?.nextStep ?? []), ...inserted.values()]) {
        if (isBufferedReport(message)) seen.add(message.id)
      }
    }
    const complete = (reason: WaitResult['reason'], active: readonly ActiveDelegation[], question = false) => finish(() => {
      if (reason === 'barrier_settled' || reason === 'partial_settled' || reason === 'straggler_checkpoint')
        markBufferedSeen()
      const seats = new Map<string, string>()
      for (const { toSeatId, toDisplayName } of active) {
        if (!seats.has(toSeatId)) seats.set(toSeatId, toDisplayName)
      }
      const activeDelegations = [...seats.values()]
      resolve({ active, result: { timedOut: false, allSettled: !active.length && !question && reason !== 'queued_input_waiting', activeDelegations, reason,
        ...(reason === 'delegations_idle' ? { idleDelegations: activeDelegations } : {}),
        ...(reason === 'queued_input_waiting' ? { guidance: QUEUED_INPUT_GUIDANCE[services.locale ?? 'en'] } : {}) } })
    })
    const isInNextTurn = (id: MessageId) => (agent.inbox?.nextTurn ?? []).some(message => message.id === id)
    const wakingStepInputs = (hasOpenDelegations: boolean) =>
      [...(agent.inbox?.nextStep ?? []), ...[...inserted.values()].filter(message => !isInNextTurn(message.id))]
        .filter(message => !seen.has(message.id) && isWakingInboxMessage(message, hasOpenDelegations || fanIn !== undefined, mode))
    // nextTurn messages are invisible to the current turn until turn/end; never mark them seen in this turn.
    const wakingNextTurnInputs = (hasOpenDelegations: boolean) =>
      (agent.inbox?.nextTurn ?? [])
        .filter(message => isWakingInboxMessage(message, hasOpenDelegations || fanIn !== undefined, mode))
    const unreadBuffered = () => [...(agent.inbox?.nextStep ?? []), ...inserted.values()]
      .filter(message => !seen.has(message.id) && isBufferedReport(message))
    const hasOpenTarget = (active: readonly ActiveDelegation[]) =>
      mode === 'barrier' && initialBarrier ? active.some(isBarrierEdge) : active.length > 0
    const checkQuiescence = () => {
      if (!quiescence || done || candidate) return
      const check = new AbortController()
      candidate = check
      const watch = (id: string) => { if (!check.signal.aborted) watched.add(id) }
      void (async () => {
        const first = await quiescence.snapshot(parent, check.signal, watch)
        if (!first?.direct.length || wakingStepInputs(true).length || wakingNextTurnInputs(true).length ||
          !await waitForStability(check.signal, QUIESCENCE_WINDOW_MS)) return
        const second = await quiescence.snapshot(parent, check.signal, watch)
        if (!check.signal.aborted && second?.direct.length && sameQuiescence(first, second) &&
          !wakingStepInputs(true).length && !wakingNextTurnInputs(true).length)
          complete('delegations_idle', second.direct)
      })().catch(() => { /* An unavailable snapshot cannot establish idleness. */ })
        .finally(() => { if (candidate === check) candidate = undefined })
    }
    const offActivity = quiescence?.onActivity((id, recheck) => {
      if (!watched.has(id) || done) return
      invalidate()
      // A non-interrupting steer still advances the caller's session sequence.
      if (recheck || id === parent.sessionId) checkQuiescence()
    })
    const refresh = async () => {
      const revision = ++checking
      let active = await activeOf()
      if (done || revision !== checking) return
      if (initialBarrier === undefined) initialBarrier = active.some(isBarrierEdge)
      const currentIds = new Set(active.map(edge => edge.id))
      if (knownOpenIds) {
        for (const id of knownOpenIds) if (!currentIds.has(id)) partialSettled = true
      }
      knownOpenIds = currentIds
      let openTarget = hasOpenTarget(active)
      let waking = wakingStepInputs(active.length > 0)
      let queued = wakingNextTurnInputs(active.length > 0)
      let anyReports = mode === 'any' ? unreadBuffered() : []
      let stagedReports = mode === 'any' ? ((await services.delegations?.stagedOf?.(parent)) ?? []) : []
      if (done || revision !== checking) return
      if (!waking.length && !queued.length && (!openTarget || (mode === 'any' && (partialSettled || stagedReports.length > 0))) && !fanIn && services.waitForDeliveries) {
        // The ledger can reach zero before the final report is put in the inbox.
        await services.waitForDeliveries(agent.id)
        active = await activeOf()
        if (done || revision !== checking) return
        const latestIds = new Set(active.map(edge => edge.id))
        for (const id of knownOpenIds) if (!latestIds.has(id)) partialSettled = true
        knownOpenIds = latestIds
        openTarget = hasOpenTarget(active)
        waking = wakingStepInputs(active.length > 0)
        queued = wakingNextTurnInputs(active.length > 0)
        anyReports = mode === 'any' ? unreadBuffered() : []
        stagedReports = mode === 'any' ? ((await services.delegations?.stagedOf?.(parent)) ?? []) : []
        if (done || revision !== checking) return
      }
      const readyForAny = mode === 'any' && (partialSettled || anyReports.length > 0 || stagedReports.length > 0)
      if (!waking.length && !queued.length && !readyForAny && (openTarget || fanIn?.delivered === false)) return
      if (!waking.length && !queued.length && readyForAny && fanIn?.delivered === false) return
      const hasNative = active.length === 0 && await hasNativeSubagents(signal)
      if (done || revision !== checking) return
      for (const message of waking) seen.add(message.id)
      for (const message of anyReports) seen.add(message.id)
      if (waking.some(({ source }) => source.kind === 'agent-message' && 'intent' in source && source.intent === 'question')) complete('input_arrived', active, true)
      else if (!active.length && !hasNative) complete('all_settled', active)
      else if (waking.length) complete('input_arrived', active)
      else if (queued.length) complete('queued_input_waiting', active)
      else if (mode === 'barrier' && initialBarrier && !active.some(isBarrierEdge)) complete('barrier_settled', active)
      else if (readyForAny) {
        if (stagedReports.length > 0) await services.delegations?.flushStaged?.(parent, 'partial')
        if (done || revision !== checking) return
        complete('partial_settled', active)
      }
    }
    const offInbox = scope.on('agent/inbox/inserted', ({ agent: recipient, message }) => {
      if (recipient !== agent || done || seen.has(message.id)) return
      if (isDirectNoticeSource(message.source)) return
      // Buffered settlements are still available in nextStep. Keep other live nextStep
      // insertions too; nextTurn messages are read directly from agent.inbox.nextTurn without marking seen.
      if (isWakingInboxMessage(message, true, mode) || (mode === 'any' && isBufferedReport(message))) {
        invalidate()
        if (!isInNextTurn(message.id)) inserted.set(message.id, message)
      }
      void refresh().catch(fail)
    })
    // Invalidate any pending snapshot on admission. The end follows parent
    // notification and also covers native exits without an inbox message.
    const onNativeChange = ({ local }: { local: boolean }) => {
      if (local && !done) void refresh().catch(fail)
    }
    const offNativeStart = scope.on('subagent/start', onNativeChange)
    const offNativeEnd = scope.on('subagent/end', onNativeChange)
    const offDisposed = scope.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) fail(new FederationError('ADDRESS_UNAVAILABLE', 'wait_agent caller was disposed'))
    })
    const offStraggler = mode === 'barrier' ? services.delegations?.onStragglerCheckpoint?.(event => {
      if (done || event.runId !== parent.runId || event.parentSessionId !== agent.id) return
      void (async () => {
        await services.waitForDeliveries?.(agent.id)
        const active = await activeOf()
        if (done) return
        if (!active.length) {
          await refresh()
          return
        }
        if (initialBarrier && !active.some(isBarrierEdge)) {
          complete('barrier_settled', active)
          return
        }
        if (active.some(isBarrierEdge)) {
          await services.delegations?.flushStaged?.(parent, 'partial')
          if (done) return
          complete('straggler_checkpoint', active)
        }
      })().catch(fail)
    }) : undefined
    const offDelegations = services.delegations?.onChanged(event => {
      if (done || event.runId !== parent.runId) return
      if (watched.has(event.parentSessionId)) {
        invalidate()
        checkQuiescence()
      }
      if (event.parentSessionId !== agent.id) return
      const needsFlush = event.remaining === 0 || mode === 'any'
      if (!needsFlush) {
        fanIn = undefined
      } else {
        const final = { delivered: false }
        fanIn = final
        void Promise.resolve().then(() => services.waitForDeliveries?.(agent.id)).then(() => {
          if (done || fanIn !== final) return
          final.delivered = true
          return refresh()
        }).catch(fail)
      }
      void refresh().catch(fail)
    })
    signal.addEventListener('abort', onAbort, { once: true })
    // Subscribe before taking the ledger and inbox snapshots.
    if (signal.aborted) onAbort()
    else {
      void refresh().catch(fail)
      checkQuiescence()
    }
  })
}

/** Install once in the seat's agent scope (or its disposable child fiber). */
export function installFederatedTools(agent: Agent, runId: string, seatId: string, services: FederatedToolServices,
  scope: Context = agent.ctx) {
  const { topology, tasks, briefs } = services
  const language = services.locale ?? 'en'
  const lifetime = new AbortController()
  const activeState = (): ToolState | undefined => {
    if (lifetime.signal.aborted) return
    const { run, seats } = topology.read(runId)
    const self = seats.find(s => s.runId === runId && s.seatId === seatId && s.status === 'active' && s.currentSessionId === agent.id)
    if (!run || !self) return
    return { seats, self, leaderSeatId: run.leaderSeatId }
  }
  const state = () => activeState() ?? unavailable()
  const hasReports = (seats: FederatedSeat[]) => seats.some(s =>
    s.runId === runId && s.status === 'active' && s.parentSeatId === seatId)
  // RC captures ToolStep before pre-step. Start/end are scoped to this tree's root;
  // subscribe before seeding from resident agents so a hot attach cannot miss work.
  const privateRuns = new Map<SessionId, string | undefined>()
  // Optional host probes may be asynchronous. Never put a Promise in get/getAll
  // or let a slow warm-up overwrite a newer lifecycle event.
  let probeVersion = 0, probeActive = false
  const refreshProbe = async () => {
    const version = ++probeVersion
    const check = services.hasActiveNativeSubagents
    if (!check) return
    try {
      const result = check(agent)
      const active = typeof result === 'boolean' ? result : await result
      if (version === probeVersion) probeActive = active
    } catch { if (version === probeVersion) probeActive = false }
  }
  scope.on('subagent/start', info => {
    if (!info.local) return
    privateRuns.set(info.id, info.runId)
    void refreshProbe()
  })
  scope.on('subagent/end', info => {
    const current = privateRuns.get(info.id)
    if (!info.local || (current !== undefined && current !== info.runId)) return
    privateRuns.delete(info.id)
    void refreshProbe()
  })
  const native = scope.get?.('subagents')
  if (native) for (const child of scope.agents.list()) {
    if (child.session.header.origin !== 'subagent') continue
    try {
      if (native.rootOf(child) === agent) privateRuns.set(child.id, undefined)
    } catch { /* An agent being created or torn down has no live root yet. */ }
  }
  const ready = refreshProbe()
  const nativeRunning = () => {
    if (probeActive) return true
    for (const id of privateRuns.keys()) if (scope.agents.get(id)?.status === 'running') return true
    return false
  }
  const hasNativeSubagents = async (signal: AbortSignal) => {
    if (services.hasActiveNativeSubagents) await refreshProbe()
    const running = nativeRunning()
    if (running || !native || services.hasActiveNativeSubagents) return running
    // Recheck cold descendants without making a catalog read a prerequisite for waiting.
    try {
      const rows = await native.listDescendants(agent.id, signal)
      return nativeRunning() || rows.some(row => row.kind === 'child' && row.mode === 'continuable' &&
        row.activity === 'running' && scope.agents.get(row.id)?.status === 'running')
    } catch {
      signal.throwIfAborted()
      return nativeRunning()
    }
  }
  let canSpawnPrivate = false
  function available(name: string) {
    const current = activeState()
    if (!current) return false
    switch (name) {
      case 'update_team_charter': return current.leaderSeatId === seatId && hasReports(current.seats)
      case 'update_scoped_brief': return current.leaderSeatId !== seatId && hasReports(current.seats)
      case 'interrupt_agent': return hasReports(current.seats)
      case 'close_delegation': return hasReports(current.seats)
      case 'wait_agent': return canSpawnPrivate || nativeRunning()
      default: return true
    }
  }
  const pendingBriefWrites = new Set<Promise<unknown>>()
  // DSH may execute exclusive calls in declaration order. A final placed first in
  // the same assistant output as a delegation cannot have incorporated its result.
  let sends: { id: ToolCallId; arguments: string }[] = []
  scope.on('session/event', (source, event) => {
    if (source !== agent.session) return
    if (event.type === 'turn/end') sends = []
    if (event.type === 'assistant/message') sends = event.data.message.content.flatMap(block =>
      block.type === 'tool-call' && block.name === 'send_message' ? [block] : [])
  })
  scope.effect?.(() => () => {
    ++probeVersion
    privateRuns.clear()
    lifetime.abort(new FederationError('ADDRESS_UNAVAILABLE', 'wait_agent scope was disposed'))
  }, 'federation.wait_agent')
  let reportedInput: { rootCallId: ToolCallId; ids: Set<MessageId> } | undefined
  // PTC's root enumerates only run_code. Mask inherited bindings even before
  // their provider loads. Local inclusions remain eligible in this scope.
  const masked = new Set([...Object.keys(toolSpecs), 'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']
    .flatMap(name => [name, name.replaceAll('_', '-')]))
  scope.tools.restrict({ deny: [...masked] })
  const registered = new Map<string, ToolDefinition>()
  function tool<N extends FederatedToolName>(name: N, description: string,
    execute: (input: FederatedToolInput<N>, state: ToolState, exec: Parameters<ToolDefinition['execute']>[1]) => Promise<unknown>) {
    const { schema, isConcurrencySafe } = toolSpecs[name]
    const definition: ToolDefinition = {
      name, description, parameters: { ...z.toJSONSchema(schema) }, isConcurrencySafe,
      output: { schema: { type: 'object' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        if (exec.agent !== agent) return unavailable()
        const input = schema.parse(args) as FederatedToolInput<N>
        const invoke = () => { exec.signal.throwIfAborted(); return execute(input, state(), exec) }
        if (name === 'send_message') {
          while (pendingBriefWrites.size) await Promise.allSettled([...pendingBriefWrites])
          return invoke()
        }
        // Never hold the topology transaction for a wait or a scheduler call.
        if (name === 'wait_agent' || name.startsWith('team_schedule_')) return invoke()
        const result = topology.transact(invoke)
        if (name !== 'update_team_charter' && name !== 'update_scoped_brief') return result
        pendingBriefWrites.add(result)
        return result.finally(() => pendingBriefWrites.delete(result))
      },
    }
    registerSeatTool(scope, agent, definition, () => available(name))
    registered.set(name, definition)
  }

  const visibleSeatIds = (seats: FederatedSeat[]) => {
    const n = projectNeighborhood(seats, seatId)
    const ids = new Set([seatId, ...n.siblings.map(s => s.seatId), ...n.children.map(s => s.seatId)])
    if (n.parent) ids.add(n.parent.seatId)
    return ids
  }
  const conflictReceipt = (seats: FederatedSeat[]) => {
    const fields = { writeScopeWarnings: [] as string[], externalWriteConflict: false }
    const ids = visibleSeatIds(seats)
    const project = (task: FederationTask, candidates: readonly FederationTask[]) => {
      Object.assign(fields, projectWriteConflicts(task, candidates, other => taskVisibleToSeat(other, seatId, ids)))
    }
    return { fields, project }
  }
  const assignable = (seats: FederatedSeat[]) => seats.filter(s => s.seatId === seatId || isDescendantOf(seats, s.seatId, seatId))
  const subtreeOf = (seats: FederatedSeat[]) => new Set(assignable(seats).filter(s => s.seatId !== seatId).map(s => s.seatId))
  const visibleTasks = (seats: FederatedSeat[], ids = visibleSeatIds(seats)) =>
    tasks.projectTasksForSeat(runId, seatId, ids, subtreeOf(seats))
  const projected = async (seats: FederatedSeat[], filters: FederatedToolInput<'team_task_list'> = {}) => {
    const ids = visibleSeatIds(seats)
    const page = await visibleTasks(seats, ids)
    for (const task of page.tasks) ids.add(task.ownerSeatId)
    const visibleSeats = seats.filter(s => ids.has(s.seatId))
    const names = new Map(visibleSeats.map(s => [s.seatId, s.displayName]))
    const nameCounts = new Map<string, number>()
    for (const name of names.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
    const { owner, status, ready } = filters
    const ownerId = owner === undefined || ids.has(owner) ? owner : resolveAddress(owner, visibleSeats)
    const matching = page.tasks.filter(t =>
      (status === undefined || t.status === status) &&
      (ownerId === undefined || t.ownerSeatId === ownerId) &&
      (ready === undefined || t.ready === ready))
    return { revision: page.revision, tasks: matching.map(({ ownerSeatId, ...task }) => {
      const name = names.get(ownerSeatId)
      const ownerName = name || ownerSeatId
      return {
        ...task, ownerName, owner: ownerName,
        ...(!name || nameCounts.get(name) !== 1 ? { ownerSeatId } : {}),
      }
    }) }
  }
  // Read only the caller's direct edges and inbox. Never cache activity in topology or the system prefix.
  function projectLoad(active: readonly ActiveDelegation[], staged: readonly StagedReport[] = []) {
    const current = activeState()
    const children = current?.seats.filter(s => s.runId === runId && s.status === 'active' && s.parentSeatId === seatId)
    if (!children?.length) return
    const names = new Map<string, number>()
    for (const child of children) names.set(child.displayName, (names.get(child.displayName) ?? 0) + 1)
    type DirectReportLoadRow = {
      seat: string
      seatId?: string
      status: 'running' | 'idle'
      openDelegations: number
      independentDelegations?: number
      unreadBufferedReports: number
    }
    const rows = new Map<string, DirectReportLoadRow>(children.map(child => [child.seatId, {
      seat: child.displayName, ...(names.get(child.displayName)! > 1 && { seatId: child.seatId }),
      status: scope.agents.get(child.currentSessionId as SessionId)?.status === 'running' ? 'running' : 'idle',
      openDelegations: 0, unreadBufferedReports: 0,
    }]))
    const bySession = new Map(children.map(child => [child.currentSessionId, child]))
    for (const edge of active) {
      const child = bySession.get(edge.toSessionId)
      if (child && child.seatId === edge.toSeatId && child.currentGeneration === edge.toGeneration) {
        const row = rows.get(child.seatId)!
        row.openDelegations++
        if (edge.independent) row.independentDelegations = (row.independentDelegations ?? 0) + 1
      }
    }
    for (const report of staged) {
      const child = bySession.get(report.from.sessionId)
      if (child && child.seatId === report.from.seatId && child.currentGeneration === report.from.generation)
        rows.get(child.seatId)!.unreadBufferedReports++
    }
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      const { source } = message
      if (!isBufferedReport(message) || source.kind !== 'agent-message' ||
          !('senderSeatId' in source) || !('senderGeneration' in source) ||
          ('causality' in source && source.causality === 'notice')) continue
      const child = bySession.get(source.senderSessionId)
      if (child && child.seatId === source.senderSeatId && child.currentGeneration === source.senderGeneration)
        rows.get(child.seatId)!.unreadBufferedReports++
    }
    return rows
  }
  async function readLoad(self: FederatedSeat) {
    if (!services.delegations) return
    // A failed diagnostic read must not turn an acknowledged send or saved brief into a retry.
    const parent = rootBinding(self)
    const [active, staged] = await Promise.all([
      services.delegations.activeOf(parent).catch(() => undefined),
      services.delegations.stagedOf?.(parent).catch(() => []) ?? Promise.resolve([] as readonly StagedReport[]),
    ])
    if (active) return projectLoad(active, staged)
  }
  const loadTail = (rows: ReturnType<typeof projectLoad>) => rows && { directReportsLoad: [...rows.values()] }

  function liveTurn(seat: FederatedSeat) {
    const live = scope.agents.get(seat.currentSessionId as SessionId)
    if (live?.status !== 'running') return null
    const turn = scope.agents.turnBoundaryOf(live.session)
    return turn.openTurnStartSeq === null ? null : { live, turn: turn.lastTurn }
  }

  let nudgedEmptyGroupBrief = false
  let lastStaleBriefCharterRev = -1

  async function resolveNeighborOrExplainSubagent(
    rawTarget: string,
    candidates: readonly Pick<FederatedSeat, 'seatId' | 'displayName'>[],
  ): Promise<string> {
    try {
      return resolveAddress(rawTarget, candidates)
    } catch (error) {
      if (!(error instanceof FederationError) || error.code !== 'ADDRESS_UNAVAILABLE') throw error
      const subagents = typeof scope.get === 'function' ? scope.get('subagents') : undefined
      if (subagents) {
        try {
          const descendants = await subagents.listDescendants(agent.id)
          const match = descendants.find(d => d.kind === 'child' && (
            d.id === rawTarget ||
            ('name' in d && d.name === rawTarget) ||
            ('label' in d && d.label === rawTarget)
          ))
          if (match) {
            const liveStatus = 'status' in match
              ? String(match.status)
              : ('activity' in match ? String(match.activity) : 'unknown')
            const msg = language === 'zh'
              ? `ADDRESS_UNAVAILABLE: "${rawTarget}" 是你自己的私有子智能体（当前状态：${liveStatus}），不是团队正式席位。请勿用团队 send_message，改用原生子智能体工具（如向该子智能体继续发消息或中断）操作它。`
              : `ADDRESS_UNAVAILABLE: "${rawTarget}" is your own private subagent (status: ${liveStatus}), not a federated team seat. Do not use team send_message—use the native subagent control/messaging tool instead.`
            throw new FederationError('ADDRESS_UNAVAILABLE', msg)
          }
        } catch (inner) {
          if (inner instanceof FederationError) throw inner
        }
      }
      throw error
    }
  }

  tool('send_message', 'Deliver a message to a neighbor by seat ID or unique name. Use assign to delegate work, question to ask or unblock, handoff to transfer work, and report to relay results. Use notice only for passive updates to running peers or direct reports; never send notice to your parent. Optional scopes on assign/handoff may list workspace paths when multiple seats edit the same files concurrently. Set independent: true only on assign/handoff for a standalone/long-running task decoupled from the current batch barrier. Set replace: true on downward assign/handoff when redirecting, amending, or resuming an existing order to the same direct report so it supersedes prior open order(s) cleanly instead of stacking duplicates. After delegating, end your turn; completion reports arrive automatically. Omitted intent defaults to assign for direct reports and question for other neighbors.',
    async (args, { seats, leaderSeatId, self }, exec) => {
      const { parent, siblings, children } = projectNeighborhood(seats, seatId)
      const toSeatId = await resolveNeighborOrExplainSubagent(args.agent, parent ? [parent, ...siblings, ...children] : children)
      if (args.intent === 'notice' && parent?.seatId === toSeatId) rejectUpwardNotice(language)
      const mode = args.intent === 'notice' ? 'inject'
        : children.some(seat => seat.seatId === toSeatId) ? 'steer' : 'followup'
      let receipt
      try {
        if (args.intent === 'report' && args.final !== false && parent?.seatId === toSeatId && sends.some(call => call.id === exec.callId) &&
          sends.some(call => {
            if (call.id === exec.callId) return false
            try {
              const other = toolSpecs.send_message.schema.parse(JSON.parse(call.arguments))
              return other.intent !== 'notice' && children.some(child => child.seatId === resolveAddress(other.agent, [parent, ...siblings, ...children]))
            } catch { return false }
          })) throw new ReportNotReady()
        receipt = await services.send({ from: rootBinding(self), toSeatId, text: args.message, mode, locale: language,
          turn: scope.agents.turnBoundaryOf(agent.session).lastTurn, senderSeq: agent.session.seq - 1,
          deliveryId: exec.callId, ...(args.scopes && { scopes: args.scopes }),
          ...(args.independent !== undefined && { independent: args.independent }),
          ...(args.replace !== undefined && { replace: args.replace }),
          ...(args.final !== undefined && { final: args.final }),
          ...(args.intent ? { intent: args.intent } : {}) }, exec.signal)
      } catch (error) {
        if (!(error instanceof ReportNotReady)) throw error
        const guidance = error.reason === 'background_jobs_running'
          ? (language === 'zh'
            ? '当前仍有正在运行的后台程序阻止最终汇报。若为已用完的本地测试服务或残留进程，请先调用 job_kill 停止后再汇报；若仍在等待结果，请等后台程序完成。'
            : 'Active background job(s) are blocking your final report. Stop leftover servers/commands via job_kill first, or wait for finite jobs to finish before reporting.')
          : error.reason === 'native_subagents_running'
            ? (language === 'zh'
              ? '你启动的私有子智能体仍在运行，请等待其完成后再向上级提交最终汇报。'
              : 'Your private subagent(s) are still running. Wait for them to finish before sending your final report.')
            : 'Do not retry a final report while child delegations remain open. Wait for child results to arrive automatically; only use final: false if your supervisor explicitly requested an interim milestone, or question for blockers.'
        return {
          accepted: false,
          status: 'not_sent',
          reason: error.reason,
          ...(error.details?.length && { blockingJobs: [...error.details] }),
          guidance,
        }
      }
      if (receipt.status === 'not_sent') return receipt
      const accepted = receipt.status === 'confirmed'
      const notice = args.intent === 'notice' && accepted
      const down = (args.intent === undefined || args.intent === 'assign' || args.intent === 'handoff')
        && children.some(child => child.seatId === toSeatId)
      let groupBriefTip: string | undefined
      if (down && accepted && seatId !== leaderSeatId) {
        const [allBriefs, charter] = await Promise.all([
          briefs.list(runId).catch(() => []),
          briefs.readCharter(runId).catch(() => null),
        ])
        const own = allBriefs.find(b => !b.archived && b.ownerSeatId === seatId)
        if (!own || !hasBriefContent(own)) {
          if (!nudgedEmptyGroupBrief) {
            nudgedEmptyGroupBrief = true
            groupBriefTip = language === 'zh'
              ? '提示：你尚未填写本组简报。直属下属看不到团队总纲，若本组有共同焦点、统一口径、红线或共用文件路径，建议用 update_scoped_brief 落盘。'
              : 'Tip: Your group brief is still empty. Direct reports cannot see the team charter—record shared focus, decisions, rules, or reference paths via update_scoped_brief.'
          }
        } else if (
          charter &&
          charter.revision > lastStaleBriefCharterRev &&
          Date.parse(charter.updatedAt) > Date.parse(own.updatedAt)
        ) {
          lastStaleBriefCharterRev = charter.revision
          groupBriefTip = language === 'zh'
            ? `提示：团队总纲已更新至第 ${charter.revision} 版，而你的小组简报仍停留在更早时间；若其中包含已过期的旧版本约束，建议用 update_scoped_brief 按小节更新或清理。`
            : `Tip: The team charter is now at revision ${charter.revision} while your group brief predates it. If older group rules are now stale, refresh or prune affected sections via update_scoped_brief.`
        }
      }
      return { deliveryId: exec.callId, status: receipt.status, accepted,
        ...(notice && { parked: true, recipientWoken: false,
          deliveryEffect: 'queued_for_running_turn' }),
        ...(receipt.scopes && { scopes: receipt.scopes }),
        ...(receipt.scopeConflicts && { scopeConflicts: receipt.scopeConflicts }),
        ...(receipt.externalScopeConflict && { externalScopeConflict: true }),
        ...(receipt.ownershipTransferState && { ownershipTransferState: receipt.ownershipTransferState }),
        ...(groupBriefTip && { groupBriefTip }),
        ...(down && loadTail(await readLoad(self))) }
    })
  tool('list_agents', language === 'zh'
    ? '查看当前邻域地址和用于打断的运行标记。直属下属的完成回报由宿主自动送达，严禁轮询 list_agents 盯下属或同级；派单后请直接结束本轮等待自动唤醒。'
    : 'Read current local addresses and interrupt stamps for active work. Completion reports from direct reports arrive automatically. Do not poll list_agents to monitor reports or peers; end your turn after delegating and wait for automatic wakeup.',
    async (_, { seats, self }) => {
      const n = neighborhoodWithDuties(seats, self, services.dutyOf)
      const load = n.children.length ? await readLoad(self) : undefined
      const byId = new Map(seats.map(s => [s.seatId, s]))
      const withStatus = <T extends (typeof n.siblings)[number]>(node: T) => ({
        ...node, status: scope.agents.get(byId.get(node.seatId)!.currentSessionId as SessionId)?.status === 'running' ? 'running' : 'inactive',
      })
      return {
        parent: n.parent && withStatus(n.parent),
        siblings: n.siblings.map(withStatus),
        children: n.children.map(child => {
          const seat = byId.get(child.seatId)!
          return { ...withStatus(child), generation: seat.currentGeneration, turn: liveTurn(seat)?.turn ?? null,
            ...(load && { directReportsLoad: load.get(child.seatId) }) }
        }),
      }
    })
  tool('interrupt_agent', 'Request a targeted stop for one affected direct report using the stamps from list_agents.',
    async (args, { seats }) => {
      const { children } = projectNeighborhood(seats, seatId)
      if (!children.length) return unavailable('interrupt_agent requires a current direct report.')
      const targetId = resolveAddress(args.agent, children)
      const target = seats.find(s => s.seatId === targetId)!
      const current = liveTurn(target)
      if (target.currentGeneration !== args.expectedGeneration || current?.turn !== args.expectedTurn)
        throw new Error('TURN_OR_GENERATION_CHANGED')
      current.live.cancel({ kind: 'parent' }, { keepInbox: true })
      return { accepted: true }
    })
  tool('close_delegation', language === 'zh'
    ? '主动结单或取消某个直属下属名下的未结委派，不会唤醒空闲下属。适用于：核实工作已在用户私聊/线上落地、或任务已作废无需再等回报的场景；若其他直属的缓冲汇报正等待该下属放行，结单后会自动送达。'
    : 'Close or cancel open delegation(s) for a direct report without waking an idle seat. Use when the work is already verified complete (e.g., via direct user chat) or no longer needed; any sibling staged reports unblocked by closing will be flushed automatically.',
    async (args, { seats, self }) => {
      const { children } = projectNeighborhood(seats, seatId)
      if (!children.length) return unavailable('close_delegation requires a current direct report.')
      if (!services.delegations?.closeBySupervisor) return unavailable()
      const targetId = resolveAddress(args.agent, children)
      const target = seats.find(s => s.seatId === targetId)!
      const result = await services.delegations.closeBySupervisor(rootBinding(self), targetId, {
        reason: args.reason,
        ...(args.delegationId !== undefined && { delegationId: args.delegationId }),
        ...(args.note !== undefined && { note: args.note }),
      })
      services.onTasksChanged?.()
      const recipientRunning = scope.agents.get(target.currentSessionId as SessionId)?.status === 'running'
      return {
        closedCount: result.closedIds.length,
        closedIds: result.closedIds,
        flushedStagedReports: result.flushedStagedReports,
        recipientRunning,
        ...(recipientRunning && args.reason === 'cancelled' && {
          guidance: language === 'zh'
            ? '委派已取消；该下属当前仍在运行，如需立即中止其本轮执行，请配合 list_agents + interrupt_agent。'
            : 'Delegation cancelled; this direct report is still running. Use list_agents + interrupt_agent if you also want to stop its active turn.',
        }),
        ...loadTail(await readLoad(self)),
      }
    })
  tool('wait_agent', language === 'zh'
    ? '仅等待自己启动的原生私有子代理完成工作；联邦直属下属的结果会由宿主在回合结束后自动唤醒送达，请直接结束本轮。'
    : 'Wait only for your own native private subagents to finish. Federated direct report results wake you automatically after you end your turn.',
    async (args, { self }, exec) => {
      if (!reportedInput || reportedInput.rootCallId !== exec.rootCallId)
        reportedInput = { rootCallId: exec.rootCallId, ids: new Set() }
      const { result, active } = await waitForAgent(scope, agent, services, rootBinding(self), hasNativeSubagents,
        reportedInput.ids, AbortSignal.any([exec.signal, lifetime.signal]), args.mode ?? 'barrier')
      const staged = (await services.delegations?.stagedOf?.(rootBinding(self)).catch(() => [])) ?? []
      return { ...result, ...loadTail(projectLoad(active, staged)) }
    })
  tool('team_task_create', 'Create a pending task with optional description, visible dependencies, and writeScopes listing files or directories this task owns. Address the owner by seat ID or unique display name. The board revision is optional.',
    async (args, { seats }) => {
      const owner = args.owner === undefined ? seatId : resolveAddress(args.owner, assignable(seats))
      if (args.blockedBy?.length) {
        const page = await visibleTasks(seats)
        if (args.blockedBy.some(dep => !page.tasks.some(t => t.taskId === dep))) return unavailable()
      }
      const warnings = conflictReceipt(seats)
      const created = await tasks.createAllocatedTask(runId, { title: args.title, description: args.description, ownerSeatId: owner,
        assignedBySeatId: seatId, blockedBy: args.blockedBy, writeScopes: args.writeScopes }, args.expectedRevision, warnings.project)
      services.onTasksChanged?.()
      return { ...created, ...warnings.fields }
    })
  tool('team_task_list', 'Read local tasks and readiness computed on the complete dependency graph. Filter by status, owner seat ID or unique name, and readiness.',
    (args, { seats }) => projected(seats, args))
  tool('team_task_get', 'Read one visible task and the board revision.', async (args, { seats }) => {
    const page = await projected(seats)
    const task = page.tasks.find(t => t.taskId === args.taskId) ?? unavailable()
    return { task, revision: page.revision }
  })
  tool('team_task_update', 'Claim, complete, release, reassign, edit, set dependencies, reopen or delete a task. Pass title, description or writeScopes to edit, blockedBy to set_dependencies, or an owner seat ID or unique name to reassign. The board revision is optional.',
    async (args, { seats }) => {
      const { taskId, action, expectedRevision } = args
      const warnings = action === 'edit' || action === 'claim' || action === 'reassign' ? conflictReceipt(seats) : undefined
      const updated = async (write: Promise<number>) => {
        const revision = await write
        services.onTasksChanged?.()
        return { revision, ...warnings?.fields }
      }
      if (args.owner !== undefined && action !== 'reassign') throw new Error('owner requires reassign')
      if ((args.title !== undefined || args.description !== undefined) && action !== 'edit') throw new Error('title and description require edit')
      if (args.writeScopes !== undefined && action !== 'edit') throw new Error('writeScopes requires edit')
      if (args.blockedBy !== undefined && action !== 'set_dependencies') throw new Error('blockedBy requires set_dependencies')
      const subtree = subtreeOf(seats)
      const authority = { callerSeatId: seatId, callerSubtreeSeatIds: subtree }
      if (args.action === 'reassign') {
        if (!subtree.size) return unavailable('Reassigning a task requires a managed subtree.')
        if (!args.owner) return unavailable('Reassigning a task requires an owner seat ID or display name.')
        const owner = resolveAddress(args.owner, assignable(seats))
        const task = (await tasks.read(runId)).tasks.find(t => t.taskId === taskId)
        if (!task || !mayManageTask(task, authority, true)) return unavailable()
        return updated(tasks.reassign(runId, taskId, owner, authority, expectedRevision, warnings?.project))
      }
      const task = (await tasks.read(runId)).tasks.find(t => t.taskId === taskId) ?? unavailable()
      const status = { claim: 'in_progress', complete: 'completed', release: 'pending' } as const
      if (action === 'claim' || action === 'complete' || action === 'release') {
        if (!(task.ownerSeatId === seatId || action === 'release' && task.needsHandoff && task.assignedBySeatId === seatId)) return unavailable()
        return updated(tasks.transition(runId, taskId, seatId, status[action], expectedRevision, visibleSeatIds(seats), warnings?.project))
      }
      if (!mayManageTask(task, authority, action === 'edit')) return unavailable()
      switch (action) {
        case 'edit': return updated(tasks.editTask(runId, taskId, seatId, subtree, {
          title: args.title, description: args.description, writeScopes: args.writeScopes,
        }, expectedRevision, warnings?.project))
        case 'reopen': return updated(tasks.reopenTask(runId, taskId, seatId, subtree, expectedRevision))
        case 'delete': return updated(tasks.deleteTask(runId, taskId, seatId, subtree, expectedRevision))
        case 'set_dependencies': {
          if (!args.blockedBy) throw new Error('set_dependencies requires blockedBy')
          const ids = visibleSeatIds(seats)
          const page = await visibleTasks(seats, ids)
          const visible = new Set(page.tasks.map(t => t.taskId))
          const blockers = args.blockedBy
          if (blockers.some(id => !visible.has(id))) return unavailable()
          return updated(tasks.setBlockers(runId, taskId, blockers, expectedRevision, { ...authority, visibleSeatIds: ids }))
        }
      }
    })
  tool('update_scoped_brief', groupBriefWritingGuide[language] + (language === 'zh'
    ? '用 ownScopes 登记本席自领范围。省略保留，传 [] 或清空简报释放。仅协调回执中重叠的范围。'
    : ' Register your own scope in ownScopes. Omit to retain, use [] or clear the brief to release. Coordinate only overlaps in the receipt.'),
    async ({ ownScopes, ...args }, { seats, leaderSeatId, self }) => {
      if (seatId === leaderSeatId)
        throw new Error('LEADER_USES_CHARTER: Team lead maintains the team charter via update_team_charter instead of update_scoped_brief.')
      if (!projectNeighborhood(seats, seatId).children.length)
        throw new Error('BRIEF_TARGET_MUST_HAVE_REPORTS: update_scoped_brief requires a current direct report.')
      if (ownScopes !== undefined && !services.updateOwnScopes) return unavailable()
      const sectionPatch = extractSectionPatch(args as Record<string, unknown>)
      const rulesPatch = extractStandingRulesPatch(args as Record<string, unknown>)
      if (!sectionPatch && !rulesPatch && args.text === undefined)
        throw new Error('Provide text, section patch fields (setSections/removeSections), or standing rules fields (standingRules/addRules/removeRules).')
      const saved = await briefs.writeSupervisorBrief({
        runId,
        ownerSeatId: seatId,
        updatedByRole: 'supervisor',
        expectedHash: args.expectedHash,
        expectedBindingRevision: args.expectedBindingRevision,
        ...(sectionPatch ? { sectionPatch } : args.text !== undefined ? { text: args.text } : {}),
        ...(rulesPatch ? { rulesPatch } : {}),
      })
      nudgedEmptyGroupBrief = hasBriefContent(saved)
      const ownership = await services.updateOwnScopes?.(
        rootBinding(self),
        agent.session.seq,
        { briefId: saved.briefId, bindingRevision: saved.bindingRevision, text: hasBriefContent(saved) ? (saved.text || saved.standingRules || '') : '' },
        ownScopes,
      )
      services.onBriefChanged?.()
      return {
        briefId: saved.briefId,
        hash: saved.hash,
        bindingRevision: saved.bindingRevision,
        ...ownership,
        ...loadTail(await readLoad(self)),
      }
    })

  tool('update_team_charter', charterWritingGuide[language] + (language === 'zh'
    ? ' 若总队长亲自编辑文件，可用 ownScopes 登记本席自领范围（省略保留，传 [] 释放）。'
    : ' If the team lead edits files directly, register them in ownScopes (omit to retain, pass [] to release).'),
    async ({ ownScopes, ...args }, { seats, leaderSeatId, self }) => {
      if (leaderSeatId !== seatId || !projectNeighborhood(seats, seatId).children.length) return unavailable()
      if (ownScopes !== undefined && !services.updateOwnScopes) return unavailable()
      const sectionPatch = extractSectionPatch(args as Record<string, unknown>)
      const rulesPatch = extractStandingRulesPatch(args as Record<string, unknown>)
      const current = await briefs.readCharter(runId)
      if (!sectionPatch && !rulesPatch && args.text === undefined) {
        if (ownScopes === undefined || !current)
          throw new Error('Provide text, section patch fields (setSections/removeSections), or standing rules fields (standingRules/addRules/removeRules).')
        const ownership = await services.updateOwnScopes?.(
          rootBinding(self),
          agent.session.seq,
          { briefId: `charter:${runId}`, bindingRevision: 0, text: current.text || current.standingRules || '' },
          ownScopes,
        )
        return {
          hash: current.hash,
          revision: current.revision,
          ...ownership,
          ...loadTail(await readLoad(self)),
        }
      }
      const expectedHash = args.expectedHash === undefined ? current?.hash ?? null : args.expectedHash
      const saved = await briefs.saveCharter({
        runId,
        expectedHash,
        updatedBy: 'leader',
        updatedBySeatId: seatId,
        updatedByRole: 'leader',
        ...(sectionPatch ? { sectionPatch } : args.text !== undefined ? { text: args.text } : {}),
        ...(rulesPatch ? { rulesPatch } : {}),
      })
      const ownership = await services.updateOwnScopes?.(
        rootBinding(self),
        agent.session.seq,
        { briefId: `charter:${runId}`, bindingRevision: 0, text: saved ? (saved.text || saved.standingRules || '') : '' },
        ownScopes,
      )
      services.onBriefChanged?.()
      return {
        hash: saved?.hash ?? null,
        revision: saved?.revision ?? (current ? current.revision + 1 : 0),
        ...ownership,
        ...loadTail(await readLoad(self)),
      }
    })

  tool('team_schedule_list', 'List schedules owned by this seat, including their IDs and edit revisions.',
    async () => ({ schedules: await services.schedules.list() }))
  tool('team_schedule_create', 'Schedule a prompt for this seat at the requested time or frequency. Only the current team leader may create team-wide schedules. Set reportToParent to send each result one hop to the direct supervisor (default false).',
    async ({ title, prompt, scope, reportToParent, ...fields }, { leaderSeatId }) => {
      if (scope === 'team' && seatId !== leaderSeatId) throw new Error('Only the team leader may create team-wide schedules')
      const draft = scheduleDraft.parse({ title, prompt, reportToParent, timing: scheduleTiming(fields) })
      return services.schedules.create({ ...draft, scope: scope ?? inferScheduleScope({ title, prompt, ownerSeatId: seatId, leaderSeatId }) })
    })
  tool('team_schedule_change', 'Pause, resume, update, run or delete a schedule owned by this seat. Use update to change reportToParent. Pass its latest updatedAt from team_schedule_list to guard against concurrent edits.',
    async ({ id, action, title, prompt, expectedUpdatedAt, reportToParent, ...fields }) => {
      const timing = scheduleChange.shape.timing.parse(scheduleTiming(fields))
      return { ok: await services.schedules.change({ id, action, title, prompt, timing, expectedUpdatedAt, reportToParent }) }
    })

  const maskInherited = () => {
    // An inclusion predicate cannot re-enter the registry. Snapshot the effective
    // (post-restriction) tool at install and on every tools/change instead.
    canSpawnPrivate = !!native && !!readToolRegistry(() => {
      const tools = scope.tools
      if (tools.get?.('subagent', agent)) return true
      if (!tools.get?.('run_code', agent)) return false
      // RC.2 only lists run_code at a PTC root. Its public bindings() applies
      // seat restrictions. The selector is optional and internal to RC.2:
      // never infer access from run_code or the global subagent service alone.
      type Root = { bindings?: (scope: Agent) => readonly ToolDefinition[] }
      const registry = tools as unknown as { selectBaseRoot?: (scope: Agent) => Root }
      return registry.selectBaseRoot?.(agent).bindings?.(agent).some(t => t.name === 'subagent')
    })
    // Hiding inherited copies also keeps the tool names in local registration order regardless of preset load order.
    const inherited = readToolRegistry(() => scope.tools.getAll(scopeParentOf(agent)))
    if (!inherited) return
    const names = inherited.map(t => t.name)
      .filter(n => (scheduleTool(n) || registered.has(n)) && !masked.has(n))
    if (!names.length) return
    for (const n of names) masked.add(n)
    scope.tools.restrict({ deny: names })
  }
  maskInherited()
  scope.on('tools/change', maskInherited)
  scope.tools.guard(exec => {
    if (exec.agent !== agent) return
    const definition = registered.get(exec.name)
    if (scheduleTool(exec.name) || definition && (exec.definition !== definition || !available(exec.name)))
      return 'ADDRESS_UNAVAILABLE'
  })
  return ready
}
