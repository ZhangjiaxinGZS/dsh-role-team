import { z } from 'zod'
import { fileId, leaderPolicy, modelChoice } from './index.js'
import {
  BRIEF_RAW_LIMIT,
  CHARTER_UNIT_LIMIT,
  GROUP_BRIEF_UNIT_LIMIT,
  STANDING_RULES_RAW_LIMIT,
  STANDING_RULES_UNIT_LIMIT,
  countBriefUnits,
} from './brief-length.js'
import { federatedRunSchema, federatedSeatSchema, topologyDraftSchema } from './federation.js'
import { scheduleScope } from './schedules.js'
import { scopedBrief, teamCharter } from './federation-briefs.js'
import { federationTaskBoard, federationTask } from './federation-tasks.js'

const id = z.string().trim().min(1).max(256)
const label = z.string().trim().min(1).max(160)
const revision = z.int().nonnegative()
const run = z.strictObject({ runId: id })
const locale = z.enum(['zh', 'en'])
const validLeaderPolicy = leaderPolicy.refine(
  p => p.mode !== 'custom' || !!p.customText?.trim(), 'Custom policy text is required',
)
const briefText = (limit: number) => z
  .string()
  .max(BRIEF_RAW_LIMIT)
  .refine((s) => countBriefUnits(s) <= limit, 'Brief exceeds unit limit')
const standingRulesText = z
  .string()
  .max(STANDING_RULES_RAW_LIMIT)
  .refine((s) => countBriefUnits(s) <= STANDING_RULES_UNIT_LIMIT, 'Standing rules exceed unit limit')
export const federationMetaSchema = run.extend({
  title: label,
  workspaceCwd: id.max(4096),
  locale,
  status: z.enum(['active', 'archived']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  agentPreset: id.optional(),
  leaderPolicy: leaderPolicy.optional(),
})
export const federationGenerationSchema = z.strictObject({
  seatId: id,
  sessionId: id,
  generation: revision,
  roleId: fileId.nullable(),
  adoptedRoleRev: revision,
  createdAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
})
const schedule = run.extend({
  scheduleId: id,
  title: z.string().optional(),
  prompt: z.string().optional(),
  scope: scheduleScope.optional(),
  timingSummary: z.string().optional(),
  ownerSeatId: id,
  targetSessionId: id,
  bindingRevision: revision,
  reportToParent: z.boolean(),
  status: z.enum(['active', 'paused', 'ended']),
  updatedAt: z.iso.datetime(),
})
export const activeDelegationItem = z.strictObject({
  delegationId: id,
  fromSeatId: id,
  toSeatId: id,
  summary: z.string(),
  startedAt: z.iso.datetime().nullable(),
  independent: z.boolean(),
  scopes: z.array(z.string()),
  settledBuffered: z.boolean(),
  waitingUser: z.boolean(),
  taskId: id.optional(),
})
export type ActiveDelegationItem = z.infer<typeof activeDelegationItem>
export const interruptedEntryItem = z.strictObject({
  fromSeatId: id,
  fromName: z.string(),
  toSeatId: id,
  toName: z.string(),
  summary: z.string(),
  wasRunning: z.boolean(),
  taskId: id.optional(),
})
export const interruptedSnapshotView = z.strictObject({
  id,
  at: z.iso.datetime(),
  reason: z.enum(['user_pause', 'restart']),
  entries: z.array(interruptedEntryItem),
})
export type InterruptedSnapshotView = z.infer<typeof interruptedSnapshotView>

const detail = z.strictObject({
  run: federatedRunSchema,
  meta: federationMetaSchema,
  seats: z.array(federatedSeatSchema),
  generations: z.array(federationGenerationSchema),
  charter: teamCharter.nullable().optional(),
  briefs: z.array(scopedBrief),
  schedules: z.array(schedule),
  tasks: federationTaskBoard,
  activeDelegations: z.array(activeDelegationItem),
  busySeatIds: z.array(id),
  backgroundJobSeatIds: z.array(id).optional(),
  pendingApprovalSeatIds: z.array(id),
  interruptedSnapshot: interruptedSnapshotView.nullable().optional(),
  undoableOperationIds: z.array(id),
  capabilities: z.strictObject({ schedules: z.boolean() }),
})
const briefChange = z.strictObject({
  briefId: id,
  expectedHash: id,
  expectedBindingRevision: revision,
  targetSeatId: id.nullable(),
  conflictMode: z.enum(['merge', 'replace']).optional(),
  expectedTargetHash: id.optional(),
  expectedTargetBindingRevision: revision.optional(),
})
const scheduleChange = z.strictObject({
  scheduleId: id,
  fromSeatId: id,
  toSeatId: id,
  expectedBindingRevision: revision,
  reportToParent: z.boolean().optional(),
})
const draft = z.union([topologyDraftSchema, z.strictObject({ leaderSeatId: id })])
const preview = run.extend({ draft, schedules: z.array(scheduleChange).optional() })
const node = topologyDraftSchema.shape.seats.element
const previewResult = z.strictObject({
  revision,
  busySeatIds: z.array(id),
  draft: topologyDraftSchema,
  leaderChanged: z.boolean(),
  moved: z.array(z.strictObject({ seatId: id, from: id.nullable(), to: id.nullable() })),
  renamed: z.array(z.strictObject({ seatId: id, from: id, to: id })),
  roleChanged: z.array(z.strictObject({ seatId: id, from: fileId.nullable(), to: fileId.nullable() })).optional(),
  added: z.array(node),
  removed: z.array(node),
  orphanedBriefs: z.array(scopedBrief),
  schedules: z.array(schedule),
  removalResources: z.array(
    z.strictObject({
      seatId: id,
      children: z.array(id),
      briefs: z.array(scopedBrief),
      schedules: z.array(schedule),
      tasks: z.array(federationTask),
    }),
  ),
})
export const federationMethods = {
  createFederatedTeam: [
    z.strictObject({
      operationId: id,
      title: label,
      workspaceCwd: z.string().min(1),
      locale: locale.optional(),
      agentPreset: id.optional(),
      leaderPolicy: validLeaderPolicy.optional(),
      leaderSeatId: id,
      maxDepth: z.int().positive().nullable().optional(),
      seats: z
        .array(
          z.strictObject({
            seatId: id,
            parentSeatId: id.nullable(),
            displayName: label,
            roleId: fileId.nullable(),
            model: modelChoice.optional(),
            brief: briefText(GROUP_BRIEF_UNIT_LIMIT).optional(),
          }),
        )
        .min(1),
    }),
    detail,
  ],
  getFederatedTeam: [run, detail],
  previewTeamReorg: [preview, previewResult],
  commitTeamReorg: [
    preview.extend({
      operationId: id,
      expectedTopologyRevision: revision,
      briefs: z.array(briefChange).optional(),
      transferLeaderSchedules: z.boolean().optional(),
      removedSeatSchedulePolicy: z.enum(['pause', 'transfer_to_parent']).optional(),
    }),
    detail,
  ],
  moveTeamAttachment: [
    z.discriminatedUnion('kind', [
      run.extend({ operationId: id, kind: z.literal('brief'), change: briefChange }),
      run.extend({ operationId: id, kind: z.literal('schedule'), change: scheduleChange }),
    ]),
    detail,
  ],
  undoTeamReorg: [run.extend({ operationId: id }), detail],
  saveTeamCharter: [
    run.extend({
      text: briefText(CHARTER_UNIT_LIMIT),
      standingRules: standingRulesText.optional(),
      expectedHash: id.nullable(),
    }),
    z.strictObject({ ok: z.boolean(), charter: teamCharter.nullable().optional(), error: z.string().optional() }),
  ],
  updateTeamScheduleScope: [run.extend({ scheduleId: id, scope: scheduleScope, ownerSeatId: id.optional(), reportToParent: z.boolean().optional() }), detail],
  saveScopedBrief: [
    run.extend({
      ownerSeatId: id,
      briefId: id.nullish(),
      text: briefText(GROUP_BRIEF_UNIT_LIMIT),
      standingRules: standingRulesText.optional(),
      expectedHash: id.nullable(),
      expectedBindingRevision: revision.nullish(),
    }),
    z.strictObject({ ok: z.boolean(), brief: scopedBrief.optional(), error: z.string().optional() }),
  ],
  interruptFederatedSeat: [
    run.extend({ seatId: id, expectedGeneration: revision, expectedTurn: revision }),
    z.strictObject({ accepted: z.literal(true) }),
  ],
  closeFederatedDelegation: [
    run.extend({
      delegationId: id,
      reason: z.enum(['completed', 'cancelled']),
    }),
    z.strictObject({ ok: z.literal(true), closed: z.boolean(), flushedStagedReports: z.boolean() }),
  ],
  dispatchTask: [
    run.extend({
      taskId: id,
      message: z.string().trim().min(1).max(16000).optional(),
      independent: z.boolean().optional(),
    }),
    z.strictObject({
      ok: z.literal(true),
      taskId: id,
      delegationId: id,
      fromSeatId: id,
      toSeatId: id,
    }),
  ],
  resumeInterruptedTeam: [
    run,
    z.strictObject({ ok: z.literal(true), resumed: z.boolean() }),
  ],
  dismissInterruptedSnapshot: [
    run,
    z.strictObject({ ok: z.literal(true) }),
  ],
} as const
