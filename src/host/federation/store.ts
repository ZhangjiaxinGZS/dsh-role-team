import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import {
  FederationError, federatedRunSchema, federatedSeatSchema, reorgIntentSchema, topologyReceiptSchema,
  type FederatedSeat, type ReorgIntent,
} from '../../shared/federation.js'

export const federationDomain = defineDomain({
  name: 'role_team_federation',
  version: 1,
  tables: {
    federated_runs: domainTable(federatedRunSchema),
    federated_seats: domainTable(federatedSeatSchema),
    reorg_intents: domainTable(reorgIntentSchema),
    operation_receipts: domainTable(topologyReceiptSchema),
  },
})

type FederationDomain = Domain<typeof federationDomain>
const writers = new WeakMap<FederationDomain, Promise<void>>()

export class FederationStore {
  constructor(private readonly domain: FederationDomain) {}

  listRuns() {
    return Array.from(this.domain.table('federated_runs').entries(), ([, run]) => structuredClone(run))
  }

  listReceipts(runId: string) {
    const rows = Array.from(this.domain.table('operation_receipts').entries(), ([, row]) => row).filter(r => r.runId === runId)
    const pending = this.domain.table('reorg_intents').get(runId)
    if (pending && !rows.some(r => r.operationId === pending.receipt.operationId) && this.receipt(pending.receipt.operationId))
      rows.push(pending.receipt)
    return structuredClone(rows.sort((a, b) => a.revision - b.revision))
  }

  receipt(operationId: string) {
    const receipt = this.domain.table('operation_receipts').get(operationId)
    if (receipt) return structuredClone(receipt)
    // A crash can leave the revision published and its receipt still in the intent.
    for (const [, pending] of this.domain.table('reorg_intents').entries()) {
      if (pending.receipt.operationId === operationId &&
        this.domain.table('federated_runs').get(pending.nextRun.runId)?.topologyRevision === pending.receipt.revision)
        return structuredClone(pending.receipt)
    }
    return undefined
  }

  read(runId: string) {
    const run = this.domain.table('federated_runs').get(runId)
    const seats = new Map<string, FederatedSeat>()
    for (const [key, seat] of this.domain.table('federated_seats').entries())
      if (seat.runId === runId) seats.set(key, seat)
    // The run revision is the publication point. Hide partially written seat rows until then.
    const pending = this.domain.table('reorg_intents').get(runId)
    if (pending && run?.topologyRevision !== pending.nextRun.topologyRevision) {
      for (const { seatId, before } of pending.receipt.diff.changes) {
        if (before) seats.set(seatId, before)
        else seats.delete(seatId)
      }
    }
    return structuredClone({ run, seats: [...seats.values()] })
  }

  /** Serialize all topology writers using this open domain, including recovery after a partial write. */
  transact<T>(plan: (commit: (intent: ReorgIntent) => Promise<ReorgIntent['receipt']>) => T | Promise<T>): Promise<T> {
    const previous = writers.get(this.domain) ?? Promise.resolve()
    const result = previous.then(async () => {
      for (const [, intent] of this.domain.table('reorg_intents').entries()) await this.finish(intent)
      return plan(intent => this.commit(intent))
    })
    writers.set(this.domain, result.then(() => {}, () => {}))
    return result
  }

  recover() { return this.transact(() => {}) }

  /** Called inside transact after validation. One intent owns all its subsequent idempotent writes. */
  private async commit(input: ReorgIntent) {
    const intent = reorgIntentSchema.parse(input)
    const { nextRun, receipt } = intent
    if (receipt.revision === receipt.beforeRevision) {
      await this.domain.table('operation_receipts').put(receipt.operationId, receipt)
      return structuredClone(receipt)
    }
    const seatRows = this.domain.table('federated_seats')
    const sessionOwners = new Map(Array.from(seatRows.entries(), ([, s]) => [s.currentSessionId, s.seatId]))
    for (const { after } of receipt.diff.changes) {
      const owner = seatRows.get(after.seatId)
      const sessionOwner = sessionOwners.get(after.currentSessionId)
      if ((owner && owner.runId !== nextRun.runId) || (sessionOwner && sessionOwner !== after.seatId))
        throw new FederationError('INVALID_TOPOLOGY', 'Seat or session already belongs to another binding')
    }
    await this.domain.table('reorg_intents').put(nextRun.runId, intent)
    await this.finish(intent)
    return structuredClone(receipt)
  }

  private async finish({ nextRun, receipt }: ReorgIntent) {
    const runs = this.domain.table('federated_runs')
    const revision = runs.get(nextRun.runId)?.topologyRevision ?? 0
    if (revision === receipt.beforeRevision) {
      for (const { after } of receipt.diff.changes)
        await this.domain.table('federated_seats').put(after.seatId, after)
      await runs.put(nextRun.runId, nextRun)
    } else if (revision !== receipt.revision) {
      throw new FederationError('TOPOLOGY_REVISION_CONFLICT', 'Reorganization intent no longer matches the run')
    }
    await this.domain.table('operation_receipts').put(receipt.operationId, receipt)
    await this.domain.table('reorg_intents').delete(nextRun.runId)
  }
}
