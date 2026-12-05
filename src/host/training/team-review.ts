import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { generationKey } from '../storage/index.js'
import { nextReviewMention } from '../../shared/review-mention.js'
import type { IndexRecord } from '../../shared/index.js'
import type { TeamRuntime } from '../team-runtime/index.js'

type Training = IndexRecord<'training_sessions'>
const overviewInput = z.strictObject({ runId: z.string().min(1).max(128) })
const transcriptInput = overviewInput.extend({ seatId: z.string().min(1).max(256).optional(),
  generation: z.int().positive().optional(), fromTurn: z.int().min(1).optional(), limit: z.int().min(1).max(15).optional(), tail: z.boolean().optional() })
// Tool outputs use the host's enforced JSON Schema subset (oneOf, no Zod anyOf/minimum keywords).
function objectResult(properties: Record<string, JsonSchemaNode>, optional: string[] = []): JsonSchemaNode {
  return { type: 'object', properties, additionalProperties: false, required: Object.keys(properties).filter(k => !optional.includes(k)) }
}
const str = { type: 'string' } as const, int = { type: 'integer' } as const, bool = { type: 'boolean' } as const
const nullableInt: JsonSchemaNode = { oneOf: [int, { type: 'null' }] }
const generationSummary = objectResult({ generation: int, sessionId: str, totalTurns: nullableInt })
const overviewOutput = objectResult({
  runId: str, title: str, status: str, workspaceCwd: str, brief: str,
  seats: { type: 'array', items: objectResult({ seatId: str, displayName: str, roleId: { oneOf: [str, { type: 'null' }] }, status: str, isLeader: bool, isSelf: bool,
    currentSessionId: str, currentGeneration: int, generations: { type: 'array', items: generationSummary } }) },
  taskBoard: objectResult({ total: int, tasks: { type: 'array', items: objectResult({ subject: str, status: str }) } }),
}, ['taskBoard'])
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

function canRead(team: TeamRuntime, runId: string, principal?: Principal) {
  if (!readable(team.index.runs.get(runId)?.status)) return false
  if (!principal) return true // Local Desktop/Web owner
  const seats = team.index.seats.list().filter(s => s.runId === runId)
  const ids = new Set(seats.map(s => s.seatId))
  const sessions = new Set(seats.map(s => s.currentSessionId))
  for (const g of team.index.generations.list()) if (ids.has(g.seatId)) sessions.add(g.sessionId)
  return mayReadSessions(team, principal, sessions)
}

export async function reviewTeams(team: TeamRuntime, sessionId: string, principal?: Principal) {
  if (principal && !mayReadSessions(team, principal, new Set([sessionId]))) return []
  const row = team.training.current().find(r => r.sessionId === sessionId)
  if (!row || !sessionId.startsWith('rt-training-')) return []
  const runs = team.index.runs.list().filter(run => canRead(team, run.runId, principal))
  if (!runs.length) return []
  // Use the native light-weight activity summaries; the picker never opens team transcripts.
  const { items } = await team.native.ctx.sessionController.list({}, new AbortController().signal)
  const activity = new Map(items.map(s => [s.sessionId as string, s.updatedAt]))
  const generations = team.index.generations.list()
  return runs.map(run => {
    const { seats } = team.getTeam(run.runId)
    const ids = new Set(seats.map(s => s.seatId))
    let updated = Date.parse(run.updatedAt ?? run.createdAt)
    for (const s of seats) updated = Math.max(updated, activity.get(s.currentSessionId) ?? 0)
    for (const g of generations) if (ids.has(g.seatId))
      updated = Math.max(updated, activity.get(g.sessionId) ?? 0, g.archivedAt ? Date.parse(g.archivedAt) : 0)
    const listed = run.status === 'archived' ? seats : seats.filter(s => s.status !== 'archived')
    return { updated, runId: run.runId, title: run.title, status: run.status === 'archived' ? 'archived' as const : 'active' as const,
      includesRole: seats.some(s => s.roleId === row.roleId), memberCount: listed.length, memberNames: listed.map(s => s.displayName) }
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
      if (source.kind === 'user') appendMessage(turn, 'user', e.data)
      else if (source.kind === 'agent-message' || source.kind === 'team-message' || source.kind === 'subagent-settled')
        appendMessage(turn, source.kind, e.data)
    }
  }
  const page = () => {
    const next = from + turns.length, hasMore = next <= count
    return { seatId, generation, totalTurns: count, hasMore, nextTurn: hasMore ? next : null, turns }
  }
  // Keep later turns pageable. Only truncate text when one single turn exceeds the complete wire budget.
  while (turns.length > 1 && JSON.stringify(page()).length > budget) turns.pop()
  if (turns.length && JSON.stringify(page()).length > budget) {
    const first = turns[0], text = first.text
    first.truncated = true
    let lo = 0, hi = text.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      first.text = text.slice(0, mid)
      if (JSON.stringify(page()).length <= budget) lo = mid
      else hi = mid - 1
    }
    first.text = text.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, '')
  }
  return page()
}

async function overview(team: TeamRuntime, runId: string, roleId: string, signal: AbortSignal) {
  const { run, seats } = team.getTeam(runId)
  const brief = await team.briefs.read(runId)
  const history = team.index.generations.list()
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
          if (g.sessionId === run.rootSessionId && e.type === 'team/task' && e.data.teamId === run.rootSessionId) {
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
      generations.push({ generation: g.generation, sessionId: g.sessionId, totalTurns })
    }
    roster.push({ seatId: s.seatId, displayName: s.displayName, roleId: s.roleId, status: s.status,
      isLeader: s.seatId === run.leaderSeatId, isSelf: s.roleId === roleId, currentSessionId: s.currentSessionId,
      currentGeneration: s.currentGeneration, generations })
  }
  return { runId, title: run.title, status: run.status, workspaceCwd: run.workspaceCwd, brief: brief?.text.slice(0, 4000) ?? '',
    seats: roster, ...(tasks.size && { taskBoard: { total: tasks.size, tasks: [...tasks.values()].slice(0, 20) } }) }
}

export async function installTeamReview(team: TeamRuntime, agent: Agent, row: Training, scope: Context = agent.ctx) {
  const grants = new Map<string, Principal | undefined>()
  function observe(e: SessionEvent) {
    if (e.type !== 'user/message' || e.surfaceOp !== 'append' || e.sourceEventSeqs?.length) return
    const source = e.data.source
    // Desktop/Web prompt admission stamps rpcId. Synthetic injections can also carry a plain 'user' kind.
    if (source.kind !== 'user' || !('rpcId' in source) || !source.rpcId) return
    for (const block of e.data.content) if (block.type === 'text') {
      let from = 0
      for (let m; (m = nextReviewMention(block.text, from)); from = m.end) {
        if (canRead(team, m.runId, source.principal) && (!grants.has(m.runId) || grants.get(m.runId)))
          grants.set(m.runId, source.principal)
      }
    }
  }
  scope.on('session/event', (session, e) => { if (session === agent.session && session.isOwnSeq(e.seq)) observe(e) })
  if (agent.session.firstLiveSeq > agent.session.inheritedEventCount) {
    await withEvents(team, row.sessionId, (events, start) => {
      for (let i = start; i < events.length; i++) observe(events[i])
    })
  }
  const english = row.locale === 'en'
  for (const name of ['inspect_team_overview', 'read_team_transcript'] as const) {
    const overviewTool = name === 'inspect_team_overview'
    scope.tools.register({ name,
      description: overviewTool ? 'Inspect all seats, generations, brief and tasks in a team explicitly mentioned by the user (read only).'
        : 'Read a page of conversation from one seat in a team explicitly mentioned by the user. Defaults to its leader and current generation. Supply generation to read an earlier session of that seat; fromTurn is 1-based, limit is 1–15. Pass tail: true (without fromTurn) to read the most recent limit turns directly.',
      parameters: { ...z.toJSONSchema(overviewTool ? overviewInput : transcriptInput) },
      output: { schema: overviewTool ? overviewOutput : transcriptOutput, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const input: z.infer<typeof transcriptInput> = overviewTool ? overviewInput.parse(args) : transcriptInput.parse(args)
        const { runId, seatId, fromTurn, limit = 5, tail = false } = input
        if (exec.agent !== agent || !team.training.current(row.roleId).some(r => r.trainingId === row.trainingId)
          || !grants.has(runId) || !canRead(team, runId, grants.get(runId)))
          throw new Error(english ? 'Team review access denied. Mention this team with @ in this coaching chat.' : '无权读取该团队。请先在当前培养对话中用 @ 引用该团队。')
        if (overviewTool) return overview(team, runId, row.roleId, exec.signal)
        const { run, seats } = team.getTeam(runId)
        const seat = seats.find(s => s.seatId === (seatId ?? run.leaderSeatId))
        if (!seat) throw new Error(english ? 'Seat does not belong to the mentioned team.' : '该席位不属于所引用的团队。')
        const generation = input.generation ?? seat.currentGeneration
        const history = team.index.generations.get(generationKey(seat.seatId, generation))
        if (!history) throw new Error(english ? 'Seat generation not found.' : '未找到该席位代次。')
        return withEvents(team, history.sessionId, (events, start) =>
          transcript(events, start, fromTurn, limit, seat.seatId, generation, tail), exec.signal)
      },
    })
  }
  return () => {
    const teams = [...grants].filter(([id, principal]) => canRead(team, id, principal))
      .map(([id]) => id + ' ' + JSON.stringify(team.index.runs.get(id)?.title))
    return teams.length ? (english ? 'Teams authorized for read-only review' : '已授权只读复盘的团队') + ': ' + teams.join(', ')
      + (english ? '. Use inspect_team_overview then read_team_transcript to verify reusable lessons.' : '。按需用 inspect_team_overview、read_team_transcript 核对证据，再沉淀可复用经验。') : ''
  }
}
