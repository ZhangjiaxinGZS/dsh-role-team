import type {} from '@deepseek-ai/dsh-schedule'
import type { Context } from '@deepseek-ai/cordis'
import type { ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'
import { scheduleScope, type ScheduleScope } from '../../shared/schedules.js'
import { withFederationFile } from './tasks.js'

const id = z.string().min(1)
const status = z.enum(['active', 'paused', 'ended'])
const bindingSchema = z.strictObject({
  scheduleId: id, runId: id, ownerSeatId: id, targetSessionId: id,
  scope: scheduleScope.optional(), bindingRevision: z.int().positive(), reportToParent: z.boolean(), status, updatedAt: z.iso.datetime(),
})
export type ScheduleBinding = z.infer<typeof bindingSchema>
const moveSchema = z.strictObject({
  scope: scheduleScope.optional(), reportToParent: z.boolean().optional(), before: bindingSchema, toSeatId: id, toSessionId: id, nativeUpdatedAt: z.string().nullable(),
})
const changeSchema = z.strictObject({
  kind: z.enum(['rebind', 'undo', 'reset', 'scope']), operationId: id, runId: id, signature: id,
  moves: z.array(moveSchema), result: z.array(bindingSchema).nullable(),
  retiringSessionId: id.nullable(),
})
const receiptSchema = bindingSchema.extend({ occurrenceId: id })
const ledgerSchema = z.strictObject({
  schedule_bindings: z.array(bindingSchema), occurrence_receipts: z.array(receiptSchema), changes: z.array(changeSchema),
})
type Ledger = z.infer<typeof ledgerSchema>
type Change = z.infer<typeof changeSchema>
type Move = z.infer<typeof moveSchema>
type LiveSchedule = { targetSessionId: string | null; updatedAt: string | null; status: ScheduleBinding['status'] }

export interface ScheduleAdapter {
  hasActiveTarget(sessionId: string): Promise<boolean>
  view(scheduleId: string): Promise<LiveSchedule>
  editTarget(scheduleId: string, targetSessionId: string, expectedUpdatedAt: string | null): Promise<void>
}
export function nativeScheduleAdapter(ctx: Context): ScheduleAdapter {
  return {
    async hasActiveTarget(sessionId) {
      return (await ctx.get('schedule')!.catalog()).some(row => row.status === 'active' &&
        row.target.kind !== 'new' && row.target.sessionId === sessionId)
    },
    async view(scheduleId) {
      const row = await ctx.get('schedule')!.view({ id: scheduleId as ScheduleId })
      if ('code' in row) throw new Error(row.code)
      return { targetSessionId: row.target.kind === 'session' ? row.target.sessionId : null,
        updatedAt: row.updatedAt ?? null, status: row.status }
    },
    async editTarget(scheduleId, sessionId, expectedUpdatedAt) {
      const result = await ctx.get('schedule')!.edit({ id: scheduleId as ScheduleId, action: 'update', expectedUpdatedAt,
        patch: { target: { kind: 'session', sessionId: sessionId as SessionId } } })
      if ('code' in result) throw new Error(result.code)
    },
  }
}

type Seat = { status: 'active' | 'archived'; currentSessionId: string; resetSessionId?: string }
type Scope = { runId: string; scheduleId: string }
type Rebind = Scope & { reportToParent?: boolean; fromSeatId: string; toSeatId: string; expectedBindingRevision: number; operationId: string; teamBusy: boolean }
const undoNotice = '已恢复挂载，此前已触发的 occurrence 保留原回执'

function owned(ledger: Ledger, scope: Scope) {
  const row = ledger.schedule_bindings.find(b => b.scheduleId === scope.scheduleId && b.runId === scope.runId)
  if (!row) throw new Error('Schedule not bound to this team')
  return row
}

function prior(ledger: Ledger, kind: Change['kind'], runId: string, operationId: string, signature: string) {
  const op = ledger.changes.find(change => change.kind === kind && change.runId === runId && change.operationId === operationId)
  if (op && op.signature !== signature) throw new Error('Operation ID conflict')
  return op
}

function assertTarget(ledger: Ledger, sessionId: string) {
  if (ledger.changes.some(c => c.retiringSessionId === sessionId)) throw new Error('Session is retiring')
}

export class ScheduleBindingStore {
  constructor(private readonly root: string, private readonly native: ScheduleAdapter,
    private readonly resolveSeat: (runId: string, seatId: string) => Seat | undefined) {}

  private access<T>(work: (ledger: Ledger, save: () => Promise<void>) => Promise<T>) {
    return withFederationFile(this.root, 'schedule-bindings.json',
      () => ({ schedule_bindings: [], occurrence_receipts: [], changes: [] }), value => ledgerSchema.parse(value), work)
  }

  private activeSeat(runId: string, seatId: string) {
    const seat = this.resolveSeat(runId, seatId)
    if (seat?.status !== 'active') throw new Error('Target seat unavailable or archived')
    return seat
  }

  /** Only call after explicit team creation/adoption. Catalog discovery never creates ownership. */
  register(input: Scope & { ownerSeatId: string; reportToParent?: boolean; scope?: ScheduleScope }) {
    return this.access(async (ledger, save) => {
      if (ledger.schedule_bindings.some(b => b.scheduleId === input.scheduleId)) throw new Error('Schedule already bound')
      const targetSessionId = this.activeSeat(input.runId, input.ownerSeatId).currentSessionId
      assertTarget(ledger, targetSessionId)
      const native = await this.native.view(input.scheduleId)
      if (native.targetSessionId !== targetSessionId) throw new Error('Native target conflict')
      const binding = bindingSchema.parse({ ...input, targetSessionId, status: native.status, reportToParent: input.reportToParent ?? false,
        bindingRevision: 1, updatedAt: new Date().toISOString() })
      ledger.schedule_bindings.push(binding)
      await save()
      return binding
    })
  }

  setReporting(input: Scope, reportToParent: boolean) {
    return this.access(async (ledger, save) => {
      const row = owned(ledger, input)
      if (row.reportToParent === reportToParent) return
      await this.plan(ledger, row, row.ownerSeatId, row.targetSessionId)
      row.reportToParent = reportToParent
      row.bindingRevision++
      row.updatedAt = new Date().toISOString()
      await save()
    })
  }

  syncStatus(runId: string, scheduleId: string, status: ScheduleBinding['status']) {
    return this.access(async (ledger, save) => {
      const row = owned(ledger, { runId, scheduleId })
      if (row.status === status) return
      row.status = status
      row.updatedAt = new Date().toISOString()
      await save()
    })
  }

  list(runId: string) {
    return this.access(async ledger => ledger.schedule_bindings.filter(b => b.runId === runId))
  }

  private async plan(ledger: Ledger, before: ScheduleBinding, toSeatId: string, toSessionId: string): Promise<Move> {
    assertTarget(ledger, toSessionId)
    if (ledger.changes.some(c => !c.result && c.moves.some(m => m.before.scheduleId === before.scheduleId)))
      throw new Error('Schedule has a pending change')
    const row = await this.native.view(before.scheduleId)
    if (row.targetSessionId !== before.targetSessionId) throw new Error('Native target conflict')
    return { before: { ...before }, toSeatId, toSessionId, nativeUpdatedAt: row.updatedAt }
  }

  private async releaseUnapplied(ledger: Ledger, save: () => Promise<void>, op: Change) {
    for (const { before } of op.moves) {
      const actual = await this.native.view(before.scheduleId)
      if (actual.targetSessionId !== before.targetSessionId) return
    }
    ledger.changes.splice(ledger.changes.indexOf(op), 1)
    await save()
  }

  /** Persist the entire intent before the first native edit. Publish all new binding revisions in one rename. */
  private async apply(ledger: Ledger, save: () => Promise<void>, op: Change) {
    if (op.result) return op.result
    const resuming = ledger.changes.includes(op)
    if (!resuming) {
      ledger.changes.push(op)
      await save()
    }
    const result: ScheduleBinding[] = []
    try {
      for (const move of op.moves) {
        const seat = this.activeSeat(op.runId, move.toSeatId)
        if (seat.currentSessionId !== move.toSessionId && !(op.kind === 'reset' && seat.resetSessionId === move.toSessionId))
          throw new Error('Target seat generation changed')
        const row = await this.native.view(move.before.scheduleId)
        if ((resuming || move.before.targetSessionId === move.toSessionId) && row.targetSessionId === move.toSessionId) continue
        if (row.targetSessionId !== move.before.targetSessionId) throw new Error('Native target conflict')
        if (row.updatedAt !== move.nativeUpdatedAt) {
          // A delivery also advances the native token. A partial reset needs an explicit retry.
          move.nativeUpdatedAt = row.updatedAt
          await save()
          throw new Error('Native schedule revision conflict')
        }
        await this.native.editTarget(move.before.scheduleId, move.toSessionId, row.updatedAt)
      }
      for (const move of op.moves) {
        const row = await this.native.view(move.before.scheduleId)
        if (row.targetSessionId !== move.toSessionId) throw new Error('Schedule target was not persisted')
        result.push({ ...move.before, reportToParent: move.reportToParent ?? move.before.reportToParent,
          ...(move.scope && { scope: move.scope }), ownerSeatId: move.toSeatId, targetSessionId: move.toSessionId,
          bindingRevision: move.before.bindingRevision + 1, status: row.status, updatedAt: new Date().toISOString() })
      }
    } catch (error) {
      // Preserve an uncertain/partly applied intent. No native write is retried here.
      try { await this.releaseUnapplied(ledger, save, op) }
      catch (recoveryError) { throw new AggregateError([error, recoveryError], 'Schedule change requires reconciliation') }
      throw error
    }
    for (const binding of result) Object.assign(owned(ledger, binding), binding)
    op.result = result
    await save()
    return result
  }

  setScope(input: Scope & { reportToParent?: boolean; scope: ScheduleScope; targetSeatId: string; operationId: string; teamBusy: boolean; expectedBindingRevision?: number }) {
    const { runId, scheduleId, scope, targetSeatId, operationId, expectedBindingRevision } = input
    return this.access(async (ledger, save) => {
      const signature = JSON.stringify([scheduleId, scope, targetSeatId, expectedBindingRevision, ...(input.reportToParent === undefined ? [] : [input.reportToParent])])
      const previous = prior(ledger, 'scope', runId, operationId, signature)
      if (previous?.result) return previous.result[0]
      if (input.teamBusy) throw new Error('TEAM_BUSY_REORG_BLOCKED')
      const row = owned(ledger, input)
      if (expectedBindingRevision !== undefined && row.bindingRevision !== expectedBindingRevision) throw new Error('Binding revision conflict')
      if (row.status === 'ended') throw new Error('Schedule has ended')
      const target = this.activeSeat(runId, targetSeatId)
      if (!previous && row.scope === scope && row.ownerSeatId === targetSeatId &&
          (input.reportToParent === undefined || row.reportToParent === input.reportToParent)) {
        await this.plan(ledger, row, targetSeatId, target.currentSessionId)
        ledger.changes.push({ kind: 'scope', operationId, runId, signature, retiringSessionId: null, result: [{ ...row }], moves: [] })
        await save()
        return row
      }
      const op = previous ?? { kind: 'scope', operationId, runId, signature, retiringSessionId: null, result: null,
        moves: [{ ...await this.plan(ledger, row, targetSeatId, target.currentSessionId), scope, reportToParent: input.reportToParent }] } satisfies Change
      return (await this.apply(ledger, save, op))[0]
    })
  }

  rebindSchedule(input: Rebind) {
    const { runId, scheduleId, fromSeatId, toSeatId, expectedBindingRevision, operationId, teamBusy } = input
    return this.access(async (ledger, save) => {
      const row = owned(ledger, input)
      const signature = JSON.stringify([scheduleId, fromSeatId, toSeatId, expectedBindingRevision, ...(input.reportToParent === undefined ? [] : [input.reportToParent])])
      const previous = prior(ledger, 'rebind', runId, operationId, signature)
      if (previous?.result) return previous.result[0]
      if (teamBusy) throw new Error('TEAM_BUSY_REORG_BLOCKED')
      if (row.ownerSeatId !== fromSeatId || row.bindingRevision !== expectedBindingRevision) throw new Error('Binding revision conflict')
      if (fromSeatId === toSeatId) throw new Error('Schedule already on target seat')
      const target = this.activeSeat(runId, toSeatId)
      const op = previous ?? { kind: 'rebind', operationId, runId, signature, retiringSessionId: null, result: null,
        moves: [{ ...await this.plan(ledger, row, toSeatId, target.currentSessionId), reportToParent: input.reportToParent }] } satisfies Change
      return (await this.apply(ledger, save, op))[0]
    })
  }

  undoRebind(input: Scope & { operationId: string; teamBusy: boolean }) {
    const { runId, scheduleId, operationId, teamBusy } = input
    return this.access(async (ledger, save) => {
      const original = ledger.changes.find(c => c.runId === runId && c.kind === 'rebind' && c.operationId === operationId)
      if (!original?.result || original.result[0].scheduleId !== scheduleId) throw new Error('Unknown rebind')
      const previous = prior(ledger, 'undo', runId, operationId, scheduleId)
      if (previous?.result) return { binding: previous.result[0], message: undoNotice }
      if (teamBusy) throw new Error('TEAM_BUSY_REORG_BLOCKED')
      const row = owned(ledger, input)
      if (row.bindingRevision !== original.result[0].bindingRevision) throw new Error('Undo revision conflict')
      const toSeatId = original.moves[0].before.ownerSeatId
      const seat = this.activeSeat(runId, toSeatId)
      const op = previous ?? { kind: 'undo', operationId, runId, signature: scheduleId, result: null, retiringSessionId: null,
        moves: [{ ...await this.plan(ledger, row, toSeatId, seat.currentSessionId), reportToParent: original.moves[0].before.reportToParent }] } satisfies Change
      return { binding: (await this.apply(ledger, save, op))[0], message: undoNotice }
    })
  }

  /** Caller may archive oldSessionId only after resolution, under its seat-reset/topology lock.
   * Use native archive admission without stopActivity to also fence private/native writers outside this store. */
  migrateSchedulesBeforeReset(runId: string, seatId: string, oldSessionId: string, newSessionId: string) {
    return this.access(async (ledger, save) => {
      const seat = this.activeSeat(runId, seatId)
      const signature = JSON.stringify([seatId, newSessionId])
      const previous = prior(ledger, 'reset', runId, oldSessionId, signature)
      const reserved = seat.currentSessionId === oldSessionId && seat.resetSessionId === newSessionId
      if (newSessionId === oldSessionId || !(reserved || (previous && seat.currentSessionId === newSessionId)))
        throw new Error('Unknown reset generation')
      const moves: Move[] = []
      if (!previous) {
        if (ledger.changes.some(c => !c.result && c.moves.some(m => m.toSessionId === oldSessionId)))
          throw new Error('Schedule has a pending change')
        for (const row of ledger.schedule_bindings) {
          if (row.runId !== runId || row.ownerSeatId !== seatId || row.status === 'ended') continue
          if (row.targetSessionId === newSessionId) continue
          if (row.targetSessionId !== oldSessionId) throw new Error('Unexpected bound generation')
          moves.push(await this.plan(ledger, row, seatId, newSessionId))
        }
      }
      const result = await this.apply(ledger, save, previous ?? { kind: 'reset', operationId: oldSessionId, runId,
        signature, moves, result: null, retiringSessionId: oldSessionId })
      // A private schedule sharing the old destination is never adopted, moved or implicitly deleted.
      if (await this.native.hasActiveTarget(oldSessionId)) throw new Error('An active schedule still targets the retiring session')
      return result
    })
  }

  /** At admission supply the actual native target. Delayed receipts supply the revision stamped at dispatch,
   * since the same native session may have owned this schedule twice (A → B → A). */
  recordOccurrence(input: Scope & { occurrenceId: string; bindingRevision?: number; targetSessionId: string }) {
    return this.access(async (ledger, save) => {
      const current = owned(ledger, input)
      const old = ledger.occurrence_receipts.find(r => r.occurrenceId === input.occurrenceId)
      if (old) {
        if (old.scheduleId !== input.scheduleId || old.runId !== input.runId ||
          (input.bindingRevision !== undefined && old.bindingRevision !== input.bindingRevision) || old.targetSessionId !== input.targetSessionId)
          throw new Error('Occurrence identity conflict')
        return old
      }
      const matches = (b: ScheduleBinding) => b.scheduleId === input.scheduleId && b.targetSessionId === input.targetSessionId &&
        (input.bindingRevision === undefined || b.bindingRevision === input.bindingRevision)
      let binding: ScheduleBinding | undefined = matches(current) ? current : undefined
      if (!binding) {
        // Native delivery can follow a successful edit whose acknowledgement was lost. The intent pins its owner.
        const pending = ledger.changes.filter(c => !c.result && c.runId === input.runId).flatMap(c => c.moves)
          .find(m => m.before.scheduleId === input.scheduleId && m.toSessionId === input.targetSessionId)
        if (pending && (input.bindingRevision === undefined || input.bindingRevision === pending.before.bindingRevision + 1)) {
          binding = { ...pending.before, ...(pending.scope && { scope: pending.scope }), ownerSeatId: pending.toSeatId, targetSessionId: pending.toSessionId,
            bindingRevision: pending.before.bindingRevision + 1, updatedAt: new Date().toISOString() }
        }
      }
      if (!binding && input.bindingRevision !== undefined) {
        binding = ledger.changes.filter(c => c.runId === input.runId && c.result)
          .flatMap(c => c.moves).find(m => matches(m.before))?.before
      }
      if (!binding) throw new Error('Unknown occurrence binding')
      const receipt = receiptSchema.parse({ ...binding, occurrenceId: input.occurrenceId })
      ledger.occurrence_receipts.push(receipt)
      await save()
      return receipt
    })
  }
}
