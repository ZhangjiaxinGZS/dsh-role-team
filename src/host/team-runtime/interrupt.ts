import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { registerSeatTool } from '../isolation/index.js'
import type { Seat, TeamRuntime } from './index.js'

const input = z.strictObject({ agent: z.string().min(1) })

export function installInterrupt(team: TeamRuntime, agent: Agent, seat: Seat, english: boolean, scope: Context = agent.ctx) {
  const denied = english ? 'Choose one active descendant in your team by its roster address.'
    : '请按花名册地址选择本队的一名活跃下属。'
  const ready = (s: Seat | undefined) => s?.status === 'active' && !s.joining && !s.removing
  const canLead = () => {
    const caller = team.index.seats.get(seat.seatId)
    return team.index.runs.get(seat.runId)?.status === 'active' && ready(caller)
      && caller?.currentSessionId === agent.id && team.index.seats.list().some(
        s => s.runId === seat.runId && s.parentSeatId === seat.seatId && ready(s))
  }

  function targetId(args: unknown): SessionId | undefined {
    const parsed = input.safeParse(args)
    if (!parsed.success || !canLead()) return
    const target = parsed.data.agent
    const seats = team.index.seats
    const address = team.mentionRoster(seat.runId).members.find(m => m.address === target)
    let row = address ? seats.get(address.seatId) : seats.list().find(s => s.currentSessionId === target)
    const id = row?.currentSessionId as SessionId | undefined
    while (row && ready(row) && row.runId === seat.runId && row.parentSeatId) {
      if (row.parentSeatId === seat.seatId) return id
      row = seats.get(row.parentSeatId)
    }
  }

  // Hide the inherited control even when this seat has no interrupt authority.
  scope.tools.restrict({ deny: ['interrupt_agent'] })
  registerSeatTool(scope, agent, {
    name: 'interrupt_agent',
    description: english ? 'Request an interrupt for one affected descendant by roster address. Returns immediately.'
      : '按花名册地址请求中断一名受影响下属的当前工作，受理后立即返回。',
    parameters: { ...z.toJSONSchema(input) },
    output: {
      schema: { type: 'object', properties: { accepted: { type: 'boolean' } },
        required: ['accepted'], additionalProperties: false },
      render: () => [{ type: 'text', text: english ? 'Interrupt request accepted.' : '中断请求已受理。' }],
    },
    execute: async (args, exec) => {
      const id = exec.agent === agent && targetId(args)
      if (!id) throw new Error(denied)
      exec.signal.throwIfAborted()
      team.native.ctx.subagents.interrupt(id, { kind: 'ancestor', agent })
      return { accepted: true }
    },
  }, canLead)

  scope.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'interrupt_agent' && exec.agent === agent && !targetId(exec.arguments))
      return { kind: 'deny', reason: denied }
    return next()
  })
}
