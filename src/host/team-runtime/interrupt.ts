import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { Seat, TeamRuntime } from './index.js'

const input = z.strictObject({ agent: z.string().min(1) })
const receipt = z.strictObject({ accepted: z.boolean(), settled: z.boolean() })

export function installInterrupt(team: TeamRuntime, agent: Agent, seat: Seat, english: boolean) {
  const denied = english ? 'Choose one active descendant in your team by its roster address.'
    : '请按花名册地址选择本队的一名活跃下属。'
  const ready = (s: Seat | undefined) => s?.status === 'active' && !s.joining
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

  agent.ctx.tools.register({
    name: 'interrupt_agent',
    description: english ? 'Stop one affected descendant by roster address and wait for its current work to settle.'
      : '按花名册地址停止一名受影响下属的当前工作，并等待其停稳。',
    parameters: { ...z.toJSONSchema(input) },
    output: {
      schema: { type: 'object', properties: { accepted: { type: 'boolean' }, settled: { type: 'boolean' } },
        required: ['accepted', 'settled'], additionalProperties: false },
      render: (_, value) => [{ type: 'text', text: receipt.parse(value).settled
        ? (english ? 'The target has stopped. You can send the revised instruction.' : '目标已停稳，可以发送新指令。')
        : (english ? 'Request accepted. No live target was available to wait for.' : '已受理，当时没有可等待的运行实例。') }],
    },
    execute: async (args, exec) => {
      const id = exec.agent === agent && targetId(args)
      if (!id) throw new Error(denied)
      exec.signal.throwIfAborted()
      const live = team.native.ctx.agents.get(id)
      team.native.ctx.subagents.interrupt(id, { kind: 'ancestor', agent })
      if (live) {
        // Cancellation is cooperative. Let a follow-up wake the target after teardown.
        const stopped = Promise.withResolvers<never>()
        const abort = () => stopped.reject(exec.signal.reason)
        exec.signal.addEventListener('abort', abort, { once: true })
        try {
          exec.signal.throwIfAborted()
          await Promise.race([live.whenIdle(), stopped.promise])
        } finally {
          exec.signal.removeEventListener('abort', abort)
        }
      }
      return { accepted: true, settled: !!live }
    },
  }, { when: context => context.agent === agent && canLead() })

  agent.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'interrupt_agent' && exec.agent === agent && !targetId(exec.arguments))
      return { kind: 'deny', reason: denied }
    return next()
  })
}
