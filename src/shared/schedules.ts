import { z } from 'zod'

export const scheduleScope = z.enum(['team', 'seat'])
export type ScheduleScope = z.infer<typeof scheduleScope>

export function inferScheduleScope(input: { title: string; prompt: string; ownerSeatId?: string; leaderSeatId?: string }): ScheduleScope {
  if (input.ownerSeatId && input.ownerSeatId !== input.leaderSeatId) return 'seat'
  const text = input.title + ' ' + input.prompt
  if (/全队|团队|站会|例会|日报|周报|汇总|总进度|\b(team|standup|daily|weekly|summary)\b/i.test(text)) return 'team'
  return /前端|后端|测试|设计|运维|构建|接口|\b(frontend|backend|qa|test|devops|api)\b/i.test(text) ? 'seat' : 'team'
}

const text = z.string().trim().min(1)
const clock = z.strictObject({ time: text, time_zone: text })
export const timing = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('after'), after_seconds: z.int().positive() }),
  z.strictObject({ kind: z.literal('at'), at: text }),
  z.strictObject({ kind: z.literal('daily'), daily: clock }),
  z.strictObject({
    kind: z.literal('weekly'),
    weekly: clock.extend({ weekdays: z.array(z.int().min(1).max(7)).min(1).max(7) }),
  }),
  z.strictObject({
    kind: z.literal('cron'),
    cron: z.strictObject({ expression: text, time_zone: text }),
  }),
  z.strictObject({ kind: z.literal('every'), every_seconds: z.int().min(60) }),
  z.strictObject({ kind: z.literal('rrule'), rrule: text }),
])
export const scheduleDraft = z.strictObject({ title: text.max(120), prompt: text, timing, reportToParent: z.boolean().optional() })
export const scheduleChange = z.strictObject({
  id: text,
  action: z.enum(['update', 'pause', 'resume', 'run', 'delete']),
  expectedUpdatedAt: z.string().nullable(),
  title: text.max(120).optional(),
  prompt: text.optional(),
  timing: timing.optional(),
  reportToParent: z.boolean().optional(),
})
export const scheduleRow = scheduleDraft.extend({
  id: text,
  status: z.enum(['active', 'paused', 'ended']),
  scheduledAt: text,
  updatedAt: z.string().nullable(),
})
export const scheduleHistory = z.strictObject({
  records: z.array(
    z.strictObject({ messageId: text, deliveredAt: text, prompt: z.string().optional() }),
  ),
  nextBefore: text.nullable(),
})
export type ScheduleRow = z.infer<typeof scheduleRow>
export type Timing = z.infer<typeof timing>
