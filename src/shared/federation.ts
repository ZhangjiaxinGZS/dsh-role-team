import { z } from 'zod'

const id = z.string().trim().min(1)
const counter = z.int().nonnegative()
const timestamp = z.iso.datetime()
export const federatedRunSchema = z.strictObject({
  runId: id, engine: z.literal('federated-roots-v1'), leaderSeatId: id,
  topologyRevision: counter, maxDepth: z.int().positive().nullable().default(null), updatedAt: timestamp,
})
export const federatedSeatSchema = z.strictObject({
  seatId: id, runId: id, parentSeatId: id.nullable(), displayName: id, roleId: id.nullable(),
  status: z.enum(['active', 'archived']), currentSessionId: id, currentGeneration: counter,
  tenure: counter, updatedAt: timestamp,
})
export type FederatedRun = z.infer<typeof federatedRunSchema>
export type FederatedSeat = z.infer<typeof federatedSeatSchema>

const node = federatedSeatSchema.omit({ status: true, tenure: true, updatedAt: true })
export const topologyDraftSchema = z.strictObject({ leaderSeatId: id, seats: z.array(node) })
export type TopologyDraft = z.infer<typeof topologyDraftSchema>
export const topologyRequestSchema = z.strictObject({
  runId: id, operationId: id, expectedTopologyRevision: counter,
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('move'), seatId: id, parentSeatId: id }),
    z.strictObject({ kind: z.literal('transfer'), leaderSeatId: id }),
    z.strictObject({ kind: z.literal('draft'), draft: topologyDraftSchema, maxDepth: z.int().positive().nullable().optional() }),
    z.strictObject({ kind: z.literal('undo'), operationId: id }),
  ]),
})
export type TopologyRequest = z.infer<typeof topologyRequestSchema>
export interface ReorgActivity {
  runningSeatIds: Iterable<string>
  pendingApprovalSeatIds: Iterable<string>
}

const seatChange = z.strictObject({ seatId: id, before: federatedSeatSchema.nullable(), after: federatedSeatSchema })
export const topologyDiffSchema = z.strictObject({
  changes: z.array(seatChange),
  moved: z.array(z.strictObject({ seatId: id, from: id.nullable(), to: id.nullable() })),
  promoted: id.nullable(), demoted: id.nullable(), becameLeaves: z.array(id), becameManagers: z.array(id),
})
export type TopologyDiff = z.infer<typeof topologyDiffSchema>
export const topologyReceiptSchema = z.strictObject({
  operationId: id, runId: id, requestHash: z.string().length(64),
  beforeRevision: counter, revision: counter, previousLeaderSeatId: id.nullable(),
  leaderSeatId: id, diff: topologyDiffSchema, committedAt: timestamp,
})
export type TopologyReceipt = z.infer<typeof topologyReceiptSchema>
export const reorgIntentSchema = z.strictObject({ nextRun: federatedRunSchema, receipt: topologyReceiptSchema })
export type ReorgIntent = z.infer<typeof reorgIntentSchema>

export class FederationError extends Error {
  constructor(readonly code: 'TEAM_BUSY_REORG_BLOCKED' | 'TOPOLOGY_REVISION_CONFLICT' |
    'INVALID_TOPOLOGY' | 'ADDRESS_UNAVAILABLE' | 'OPERATION_ID_CONFLICT' | 'UNDO_CONFLICT',
    message: string = code, readonly blockingSeatIds: string[] = []) {
    super(message)
    this.name = 'FederationError'
  }
}
