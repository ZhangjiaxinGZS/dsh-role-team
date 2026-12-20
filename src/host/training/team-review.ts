import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { FederatedRuntimeView, FederatedTeamSnapshot } from '../federation/types.js'
import { nextReviewMention } from '../../shared/review-mention.js'
import { isHumanInputSource, isTranscriptMessageSource } from '../../shared/message-taxonomy.js'
import type { IndexRecord } from '../../shared/index.js'
import { registerSeatTool } from '../isolation/index.js'
import type { TeamRuntime } from '../team-runtime/index.js'

type Training = IndexRecord<'training_sessions'>
const reviewInput = z.strictObject({ runId: z.string().min(1).max(128), seatId: z.string().min(1).max(256).optional() })
const overviewInput = reviewInput.extend({ sessionId: z.string().min(1).optional() })
const transcriptInput = reviewInput.extend({
  generation: z.int().positive().optional(), fromTurn: z.int().min(1).optional(), limit: z.int().min(1).max(15).optional(), tail: z.boolean().optional() })
// Tool outputs use the host's enforced JSON Schema subset (oneOf, no Zod anyOf/minimum keywords).
function objectResult(properties: Record<string, JsonSchemaNode>, optional: string[] = []): JsonSchemaNode {
  return { type: 'object', properties, additionalProperties: false, required: Object.keys(properties).filter(k => !optional.includes(k)) }
}
const str = { type: 'string' } as const, int = { type: 'integer' } as const, bool = { type: 'boolean' } as const
const nullableInt: JsonSchemaNode = { oneOf: [int, { type: 'null' }] }
const roleRef: JsonSchemaNode = { oneOf: [str, { type: 'null' }] }
const generationSummary = objectResult({ generation: int, sessionId: str, totalTurns: nullableInt, roleId: roleRef, isSelf: bool }, ['roleId', 'isSelf'])
const reviewTask = objectResult({ subject: str, status: str, taskId: str, ownerSeatId: str, assignedBySeatId: str,
  blockedBy: { type: 'array', items: str }, needsHandoff: bool }, ['taskId', 'ownerSeatId', 'assignedBySeatId', 'blockedBy', 'needsHandoff'])
const overviewOutput = objectResult({
  runId: str, title: str, status: str, workspaceCwd: str, brief: str, charter: str,
  scopedBriefs: { type: 'array', items: objectResult({ ownerSeatId: str, ownerDisplayName: str, text: str }) },
  seats: { type: 'array', items: objectResult({ seatId: str, displayName: str, roleId: roleRef, status: str, isLeader: bool, isSelf: bool,
    currentSessionId: str, currentGeneration: int, generations: { type: 'array', items: generationSummary } }) },
  taskBoard: objectResult({ revision: int, total: int, tasks: { type: 'array', items: reviewTask } }, ['revision']),
}, ['taskBoard', 'charter', 'scopedBriefs'])
const transcriptOutput = objectResult({
  seatId: str, generation: int, totalTurns: int, hasMore: bool, nextTurn: nullableInt,
  turns: { type: 'array', items: objectResult({ turn: int, text: str, truncated: bool }, ['truncated']) },
})
const readable = (status?: string) => status === 'active' || status === 'archived'

function mayReadSessions(team: TeamRuntime, principal: Principal, sessions: Set<string>) {
  const access = team.native.ctx.get('remoteAccess') as unknown as RemoteAccess | undefined
  return sessions.size > 0 && access?.decide({ principal, action: 'session/page',
    resources: [...sessions].map(id => ({ kind: 'session', id: id as SessionId })),
  }).kind === 'allow'
}

type ReviewSeat = Pick<IndexRecord<'team_seats'>, 'seatId' | 'displayName' | 'roleId' | 'status' | 'currentSessionId' | 'currentGeneration'>
type ReviewGeneration = Pick<IndexRecord<'seat_generations'>, 'seatId' | 'generation' | 'sessionId' | 'archivedAt'> &
  { roleId?: string | null; createdAt?: string }
interface ReviewTeam {
  run: Pick<IndexRecord<'team_runs'>, 'runId' | 'title' | 'status' | 'leaderSeatId' | 'createdAt' | 'updatedAt' | 'workspaceCwd'>
  seats: ReviewSeat[]
  generations: ReviewGeneration[]
  rootSessionId?: string
  federation?: FederatedRuntimeView
}
function federatedReview(view: FederatedRuntimeView, snapshot: FederatedTeamSnapshot): ReviewTeam {
  const { run, meta, seats, generations } = snapshot
  return { run: { ...meta, leaderSeatId: run.leaderSeatId,
    updatedAt: Date.parse(run.updatedAt) > Date.parse(meta.updatedAt) ? run.updatedAt : meta.updatedAt }, seats, generations, federation: view }
}

function nativeReview(team: TeamRuntime, runId: string): ReviewTeam | undefined {
  if (!readable(team.index.runs.get(runId)?.status)) return
  const { run, seats } = team.getTeam(runId)
  const ids = new Set(seats.map(s => s.seatId))
  // Native history predates per-generation role IDs. Preserve its seat-level attribution.
  const generations = team.index.generations.list().filter(g => ids.has(g.seatId))
  return { run, seats, generations, rootSessionId: run.rootSessionId }
}

function reviewTeam(team: TeamRuntime, runId: string) {
  const view = team.federation
  const snapshot = view?.getTeam(runId)
  return view && snapshot ? federatedReview(view, snapshot) : nativeReview(team, runId)
}

function canRead(team: TeamRuntime, review: ReviewTeam | undefined, principal?: Principal): review is ReviewTeam {
  if (!review || !readable(review.run.status)) return false
  if (!principal) return true // Local Desktop/Web owner
  const sessions = new Set(review.seats.map(s => s.currentSessionId))
  for (const g of review.generations) sessions.add(g.sessionId)
  return mayReadSessions(team, principal, sessions)
}

function findSeatRunId(team: TeamRuntime, sessionId: string): string | undefined {
  const federated = team.federation?.listTeams() ?? []
  for (const snapshot of federated) {
    if (
      snapshot.seats.some(s => s.currentSessionId === sessionId) ||
      snapshot.generations.some(g => g.sessionId === sessionId)
    ) {
      return snapshot.run.runId
    }
  }
  const seat = team.index.seats.list().find(s => s.currentSessionId === sessionId)
  if (seat) return seat.runId
  const gen = team.index.generations.list().find(g => g.sessionId === sessionId)
  if (gen) return team.index.seats.get(gen.seatId)?.runId
  return team.index.runs.list().find(r => r.rootSessionId === sessionId)?.runId
}

export async function reviewTeams(team: TeamRuntime, sessionId: string, principal?: Principal) {
  if (principal && !mayReadSessions(team, principal, new Set([sessionId]))) return []
  let roleId: string | undefined
  let excludeRunId: string | undefined
  if (sessionId.startsWith('rt-training-')) {
    const row = team.training.current().find(r => r.sessionId === sessionId)
    if (!row) return []
    roleId = row.roleId
  } else if (/^rt-(root|child)-/.test(sessionId)) {
    excludeRunId = findSeatRunId(team, sessionId)
    if (!excludeRunId) return []
  } else {
    return []
  }
  const view = team.federation
  const federated = view?.listTeams().map(s => federatedReview(view, s)) ?? []
  const ids = new Set(federated.map(t => t.run.runId))
  const native = team.index.runs.list().filter(r => !ids.has(r.runId)).map(r => nativeReview(team, r.runId))
  const runs = [...native, ...federated].filter(
    (t): t is ReviewTeam => canRead(team, t, principal) && (!excludeRunId || t.run.runId !== excludeRunId),
  )
  if (!runs.length) return []
  // The picker uses activity summaries only and never opens transcripts.
  const { items } = await team.native.ctx.sessionController.list({}, new AbortController().signal)
  const activity = new Map(items.map(s => [s.sessionId as string, s.updatedAt]))
  return runs.map(({ run, seats, generations }) => {
    let updated = Date.parse(run.updatedAt ?? run.createdAt)
    for (const s of seats) updated = Math.max(updated, activity.get(s.currentSessionId) ?? 0)
    for (const g of generations) updated = Math.max(updated, activity.get(g.sessionId) ?? 0,
      g.createdAt ? Date.parse(g.createdAt) : 0, g.archivedAt ? Date.parse(g.archivedAt) : 0)
    const listed = run.status === 'archived' ? seats : seats.filter(s => s.status !== 'archived')
    return { updated, runId: run.runId, title: run.title, status: run.status === 'archived' ? 'archived' as const : 'active' as const,
      includesRole: !!roleId && (seats.some(s => s.roleId === roleId) || generations.some(g => g.roleId === roleId)),
      memberCount: listed.length, memberNames: listed.map(s => s.displayName) }
  }).sort((a, b) => Number(b.includesRole) - Number(a.includesRole) || b.updated - a.updated || a.runId.localeCompare(b.runId))
    .map(({ updated, ...candidate }) => candidate)
}

async function withEvents<T>(team: TeamRuntime, id: string, read: (events: readonly SessionEvent[], start: number) => T, signal?: AbortSignal) {
  const query = team.native.ctx.sessionQuery
  if (query.observeSession) {
    using cut = await query.observeSession(id as SessionId, { projectionMode: 'none', signal })
    return read(cut.events, cut.inheritedEventCount)
  }
  // Older Desktop builds expose readSession without observation leases.
  const cut = await query.readSession(id as SessionId)
  signal?.throwIfAborted()
  return read(cut.events, cut.inheritedEventCount)
}

const budget = 16000
type Turn = { turn: number; text: string; truncated?: boolean }
function appendMessage(turn: Turn, label: string, message: Message) {
  if (turn.truncated) return
  for (const block of message.content) {
    if (block.type !== 'text' || !block.text) continue
    const prefix = (turn.text ? '\n' : '') + label + ': '
    const remaining = budget - turn.text.length
    turn.text += (prefix + block.text.slice(0, remaining)).slice(0, remaining)
    if (prefix.length + block.text.length > remaining) { turn.truncated = true; return }
  }
}

function transcript(events: readonly SessionEvent[], start: number, fromTurn: number | undefined, limit: number, seatId: string, generation: number, tail = false) {
  let from = fromTurn ?? 1
  if (tail && fromTurn === undefined) {
    let total = 0
    for (let i = start; i < events.length; i++) if (events[i].type === 'turn/start') total++
    from = Math.max(1, total - limit + 1)
  }
  let count = 0, turn: Turn | undefined
  const turns: Turn[] = []
  for (let i = start; i < events.length; i++) {
    const e = events[i]
    if (e.type === 'turn/start') {
      count++
      turn = count >= from && turns.length < limit ? { turn: count, text: '' } : undefined
      if (turn) turns.push(turn)
    } else if (e.type === 'turn/end') turn = undefined
    else if (turn && e.type === 'assistant/message' && e.surfaceOp === 'append') appendMessage(turn, 'assistant', e.data.message)
    else if (turn && e.type === 'user/message' && e.surfaceOp === 'append') {
      const source = e.data.source
      if (isTranscriptMessageSource(source)) appendMessage(turn, isHumanInputSource(source) ? 'user' : source.kind, e.data)
    }
  }
  const page = () => {
    const next = from + turns.length, hasMore = next <= count
    return { seatId, generation, totalTurns: count, hasMore, nextTurn: hasMore ? next : null, turns }
  }
  // Keep later turns pageable. Only truncate text when one single turn exceeds the complete wire budget.
  while (turns.length > 1 && Buffer.byteLength(JSON.stringify(page())) > budget) turns.pop()
  if (turns.length && Buffer.byteLength(JSON.stringify(page())) > budget) {
    const first = turns[0], text = first.text
    first.truncated = true
    let lo = 0, hi = text.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      first.text = text.slice(0, mid)
      if (Buffer.byteLength(JSON.stringify(page())) <= budget) lo = mid
      else hi = mid - 1
    }
    first.text = text.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, '')
  }
  return page()
}

const briefBudget = 4000

function clipBrief(text: string, limit: number) {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

// Short sections keep their full text; divide the remaining space among longer sections.
function fairTextLimit(texts: string[], available: number) {
  const lengths = texts.map(text => text.length).sort((a, b) => a - b)
  for (const [i, length] of lengths.entries()) {
    const share = Math.floor(available / (lengths.length - i))
    if (length > share) return share
    available -= length
  }
  return briefBudget
}

async function federatedBriefs(view: FederatedRuntimeView, runId: string, seats: ReviewSeat[]) {
  const [document, briefs] = await Promise.all([view.readCharter(runId), view.listBriefs(runId)])
  const charter = clipBrief(document?.text ?? '', briefBudget)
  const names = new Map(seats.map(s => [s.seatId, s.displayName]))
  const active = briefs.filter(b => !b.archived).sort((a, b) => a.ownerSeatId.localeCompare(b.ownerSeatId))
  const textLimit = fairTextLimit(active.map(b => b.text), briefBudget)
  const scopedBriefs = active.map(({ ownerSeatId, text }) => ({
    ownerSeatId, ownerDisplayName: names.get(ownerSeatId) ?? ownerSeatId, text: clipBrief(text, textLimit),
  }))
  const sections = scopedBriefs.map(b => '[' + b.ownerSeatId + ' · ' + b.ownerDisplayName + ']\n' + b.text)
  if (charter) sections.unshift('[Team Charter]\n' + charter)
  const sectionLimit = fairTextLimit(sections, briefBudget - 2 * Math.max(0, sections.length - 1))
  const brief = clipBrief(sections.map(s => clipBrief(s, sectionLimit)).join('\n\n'), briefBudget)
  return { brief, charter, scopedBriefs }
}

async function overview(team: TeamRuntime, review: ReviewTeam, roleId: string, target: { seatId?: string; sessionId?: string }, signal: AbortSignal) {
  const { run, seats, generations: history, federation } = review
  const { runId } = run
  const matching = history.filter(g => g.roleId === roleId && (!target.seatId || g.seatId === target.seatId))
  const onlySeat = new Set(matching.map(g => g.seatId)).size === 1
  const self = target.sessionId ? matching.find(g => g.sessionId === target.sessionId)
    : onlySeat ? matching.reduce((a, b) => a.generation > b.generation ? a : b) : undefined
  const summary = federation ? await federatedBriefs(federation, runId, seats)
    : { brief: (await team.briefs.read(runId))?.text.slice(0, 4000) ?? '' }
  const tasks = new Map<string, { subject: string; status: string }>()
  const roster = []
  for (const s of seats) {
    const generations = []
    for (const g of history.filter(g => g.seatId === s.seatId).sort((a,b) => a.generation - b.generation)) {
      const totalTurns = await withEvents(team, g.sessionId, (events, start) => {
        let count = 0
        for (let i = start; i < events.length; i++) {
          const e = events[i]
          if (e.type === 'turn/start') count++
          if (g.sessionId === review.rootSessionId && e.type === 'team/task' && e.data.teamId === review.rootSessionId) {
            const t = e.data.task
            if (t.status === 'deleted') tasks.delete(t.id)
            else tasks.set(t.id, { subject: t.subject.slice(0, 160), status: t.status })
          }
        }
        return count
      }, signal).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null
        throw error
      })
      generations.push({ generation: g.generation, sessionId: g.sessionId, totalTurns, ...(federation && { roleId: g.roleId, isSelf: g === self }) })
    }
    roster.push({ seatId: s.seatId, displayName: s.displayName, roleId: s.roleId, status: s.status,
      isLeader: s.seatId === run.leaderSeatId, isSelf: federation ? self?.sessionId === s.currentSessionId : s.roleId === roleId, currentSessionId: s.currentSessionId,
      currentGeneration: s.currentGeneration, generations })
  }
  const result = { runId, title: run.title, status: run.status, workspaceCwd: run.workspaceCwd, ...summary, seats: roster }
  if (federation) {
    const board = await federation.readTasks(runId)
    return { ...result, taskBoard: { total: board.tasks.length, revision: board.revision,
      tasks: board.tasks.map(({ title, ...fields }) => ({ ...fields, subject: title })) } }
  }
  return { ...result, ...(tasks.size && { taskBoard: { total: tasks.size, tasks: [...tasks.values()].slice(0, 20) } }) }
}

interface ReviewInstallOptions {
  sessionId: string
  roleId: string
  locale?: 'zh' | 'en'
  excludeRunId?: string
  isAuthorized: () => boolean
  conditional?: boolean
}

async function installReviewTools(
  team: TeamRuntime,
  agent: Agent,
  opts: ReviewInstallOptions,
  scope: Context = agent.ctx,
) {
  // Seat mentions pin the source session, even if this session is reopened
  // after a reset. A bare team mention authorizes team-wide read-only review.
  const grants = new Map<string, { principal?: Principal; all: boolean; sessions: Map<string, ReviewGeneration>; last?: ReviewGeneration }>()
  function observe(e: SessionEvent) {
    if (e.type !== 'user/message' || e.surfaceOp !== 'append' || e.sourceEventSeqs?.length) return
    const source = e.data.source
    // Desktop/Web prompt admission stamps rpcId. Synthetic injections can also carry a plain 'user' kind.
    if (source.kind !== 'user' || !('rpcId' in source) || !source.rpcId) return
    for (const block of e.data.content) if (block.type === 'text') {
      let from = 0
      for (let m; (m = nextReviewMention(block.text, from)); from = m.end) {
        if (opts.excludeRunId && m.runId === opts.excludeRunId) continue
        const review = reviewTeam(team, m.runId)
        if (canRead(team, review, source.principal)) {
          const prior = grants.get(m.runId)
          const next = nextReviewMention(block.text, m.end)
          const remainder = block.text.slice(m.end, next?.start).split(/\r?\n/u, 1)[0]
          const seatId = /[（(]seatId:\s*([^)）]+)[)）]/u.exec(remainder)?.[1].trim()
          if (!seatId && /[（(]seatId:/u.test(remainder)) continue
          // The UI supplies a seat ID, not a generation. Use the timestamp of the
          // admitted user message, never the seat's generation at replay time.
          const sourceSeat = seatId && review.seats.find(s => s.seatId === seatId)
          const last = sourceSeat ? review.generations.filter(g => g.seatId === seatId &&
            (!g.createdAt || Date.parse(g.createdAt) <= e.time) && (!g.archivedAt || Date.parse(g.archivedAt) > e.time))
            .sort((a, b) => b.generation - a.generation)[0] : undefined
          if (seatId && !last) continue
          const sessions = prior?.sessions ?? new Map<string, ReviewGeneration>()
          if (last) sessions.set(last.sessionId, last)
          grants.set(m.runId, { principal: prior && !prior.principal ? undefined : source.principal,
            all: !seatId || !!prior?.all, sessions, last })
        }
      }
    }
  }
  scope.on('session/event', (session, e) => { if (session === agent.session && session.isOwnSeq(e.seq)) observe(e) })
  if (agent.session.firstLiveSeq > agent.session.inheritedEventCount) {
    await withEvents(team, opts.sessionId, (events, start) => {
      for (let i = start; i < events.length; i++) observe(events[i])
    })
  }
  const english = opts.locale === 'en'
  for (const name of ['inspect_team_overview', 'read_team_transcript'] as const) {
    const overviewTool = name === 'inspect_team_overview'
    const def: ToolDefinition = {
      name,
      description: overviewTool
        ? 'Inspect all seats, generations, tasks and the brief in a team explicitly mentioned by the user (read only). Federated teams also return the team charter and scoped briefs by supervisor. Supply seatId or sessionId to identify the reviewed seat when a role is shared.'
        : 'Read a page of conversation from one seat in a team explicitly mentioned by the user. Seat mentions authorize only the referenced sessions. Defaults to the referenced seat or the team leader for a whole-team mention. Supply generation for authorized history; fromTurn is 1-based, limit is 1–15. Pass tail: true (without fromTurn) to read the most recent limit turns directly.',
      parameters: { ...z.toJSONSchema(overviewTool ? overviewInput : transcriptInput) },
      output: { schema: overviewTool ? overviewOutput : transcriptOutput, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const input = overviewTool ? overviewInput.parse(args) : transcriptInput.parse(args)
        const { runId, seatId } = input
        const grant = grants.get(runId)
        const authorized = exec.agent === agent && !!grant && opts.isAuthorized()
        const review = authorized ? reviewTeam(team, runId) : undefined
        if (!grant || !canRead(team, review, grant.principal))
          throw new Error(english ? 'Team review access denied. Mention this team with @ in this chat first.' : '无权读取该团队。请先在当前对话中用 @ 引用该团队。')
        const sessionId = 'sessionId' in input ? input.sessionId : undefined
        const specific = sessionId ? grant.sessions.get(sessionId)
          : seatId ? [...grant.sessions.values()].findLast(g => g.seatId === seatId) : grant.last
        const denied = () => new Error(english ? 'Seat review access denied. Mention this seat or the whole team first.'
          : '无权复盘该席位或代次。请先引用相应席位或整个团队。')
        if (!grant.all && (!specific || (seatId && seatId !== specific.seatId))) throw denied()
        if (overviewTool) return overview(team, review, opts.roleId, {
          seatId: seatId ?? specific?.seatId, sessionId: sessionId ?? (grant.all ? undefined : specific?.sessionId),
        }, exec.signal)
        const { fromTurn, limit = 5, tail = false, generation: requestedGeneration } = transcriptInput.parse(args)
        const { run, seats } = review
        const seat = seats.find(s => s.seatId === (seatId ?? (grant.all ? run.leaderSeatId : specific?.seatId)))
        if (!seat) throw new Error(english ? 'Seat does not belong to the mentioned team.' : '该席位不属于所引用的团队。')
        const generation = requestedGeneration ?? (!grant.all && specific ? specific.generation : seat.currentGeneration)
        const history = review.generations.find(g => g.seatId === seat.seatId && g.generation === generation)
        if (!grant.all && (!history || !grant.sessions.has(history.sessionId))) throw denied()
        if (!history) throw new Error(english ? 'Seat generation not found.' : '未找到该席位代次。')
        return withEvents(team, history.sessionId, (events, start) =>
          transcript(events, start, fromTurn, limit, seat.seatId, generation, tail), exec.signal)
      },
    }
    if (opts.conditional) {
      registerSeatTool(scope, agent, def, () => opts.isAuthorized() && grants.size > 0)
    } else {
      scope.tools.register(def)
    }
  }
  return () => {
    const teams = [...grants].flatMap(([id, { principal }]) => {
      const review = reviewTeam(team, id)
      return canRead(team, review, principal) ? [id + ' ' + JSON.stringify(review.run.title)] : []
    })
    return teams.length ? (english ? 'Teams authorized for read-only review' : '已授权只读复盘的团队') + ': ' + teams.join(', ')
      + (english ? '. Use inspect_team_overview then read_team_transcript to verify reusable lessons.' : '。按需用 inspect_team_overview、read_team_transcript 核对证据，再沉淀可复用经验。') : ''
  }
}

export async function installTeamReview(team: TeamRuntime, agent: Agent, row: Training, scope: Context = agent.ctx) {
  return installReviewTools(team, agent, {
    sessionId: row.sessionId,
    roleId: row.roleId,
    locale: row.locale,
    isAuthorized: () => team.training.current(row.roleId).some(r => r.trainingId === row.trainingId),
  }, scope)
}

export async function installSeatTeamReview(
  team: TeamRuntime,
  agent: Agent,
  opts: { sessionId: string; runId: string; roleId?: string | null; locale: 'zh' | 'en'; active: () => boolean },
  scope: Context = agent.ctx,
) {
  return installReviewTools(team, agent, {
    sessionId: opts.sessionId,
    roleId: opts.roleId ?? '',
    locale: opts.locale,
    excludeRunId: opts.runId,
    isAuthorized: opts.active,
    conditional: true,
  }, scope)
}
