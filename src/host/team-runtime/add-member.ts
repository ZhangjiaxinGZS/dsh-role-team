import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { registerSeatTool } from '../isolation/index.js'
import { modelChoice, roleNameKey, type IndexRecord } from '../../shared/index.js'
import type { TeamRuntime } from './index.js'
import { seatAddress } from './roster.js'

const input = z.strictObject({ source: z.enum(['library', 'temporary']),
  name: z.string().trim().min(1).max(80).optional(), roleId: z.string().optional(), model: modelChoice.optional() })

export function installAddMember(team: TeamRuntime, scope: Context, leader: Agent, run: IndexRecord<'team_runs'>) {
  const english = run.locale === 'en'
  registerSeatTool(scope, leader, {
    name: 'add_team_member',
    description: english
      ? 'Only when the user explicitly requests an additional member or a temporary role, add a library role by roleId or name, or a blank temporary role by name. Without that request, never call this tool, add anyone, or proactively suggest adding members.'
      : '仅当用户明确提出补充成员或创建临时角色时调用。按 roleId 或名称添加库内角色，或按名称创建空白临时角色。用户未提严禁调用、严禁擅自加人，也严禁主动提议增补角色。',
    parameters: { ...z.toJSONSchema(input) },
    output: { schema: { type: 'object', additionalProperties: false, required: ['seatId', 'displayName', 'address', 'source', 'roleId'],
      properties: { seatId: { type: 'string' }, displayName: { type: 'string' }, address: { type: 'string' },
        source: { type: 'string' }, roleId: { oneOf: [{ type: 'string' }, { type: 'null' }] } } },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      if (exec.agent !== leader || team.active(run.runId).rootSessionId !== leader.id) throw new Error('Team leader required')
      const { source, roleId, name, model } = input.parse(args)
      let seat
      if (source === 'temporary') {
        if (!name || roleId !== undefined) throw new Error(english ? 'A temporary role requires a name and no roleId.' : '临时角色须提供名称，不能指定 roleId。')
        seat = await team.addTemporaryMember(run.runId, name, model)
      } else {
        const roles = (await team.roles.listRoles()).flatMap(r => {
          const snapshot = team.roles.published(r.roleId)
          return snapshot ? [{ id: r.roleId, name: snapshot.role.meta.name }] : []
        })
        const matches = roles.filter(r => roleId !== undefined ? r.id === roleId : name && roleNameKey(r.name) === roleNameKey(name))
        if (matches.length !== 1) throw new Error((english ? 'No unique library match. Available roles: ' : '未匹配到唯一角色。可用角色：') + roles.map(r => r.name).join(', '))
        seat = await team.addMember({ runId: run.runId, roleId: matches[0].id, model })
      }
      const seats = team.getTeam(run.runId).seats
      return { seatId: seat.seatId, displayName: seats.find(s => s.seatId === seat.seatId)!.displayName,
        address: seatAddress(seats, seat), source, roleId: seat.roleId }
    },
  })
}
