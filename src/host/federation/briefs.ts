import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { lockFederationPath } from './lock.js'
import { z } from 'zod'
import { BRIEF_RAW_LIMIT, GROUP_BRIEF_UNIT_LIMIT, CHARTER_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'
import { briefTargetError, planBriefDelivery, scopedBrief, teamCharter, type BriefActorRole, type TeamCharter, type BriefCursor, type BriefSeat, type ScopedBrief } from '../../shared/federation-briefs.js'
import { directory, missing, readFileText, stageText } from '../role-store/files.js'
import { digest } from '../role-store/markdown.js'

type ExpectedVersion = { expectedHash: string; expectedBindingRevision: number }
type Move = {
  runId: string
  briefId: string
  targetSeatId: string
  // These facts must come from the host's committed tree under its reorganization lock.
  targetDirectChildCount: number
  teamBusy: boolean
  expectedHash: string | null
  expectedBindingRevision: number | null
  conflictMode?: 'replace' | 'merge'
  expectedTargetHash?: string
  expectedTargetBindingRevision?: number
}

function summary(brief: ScopedBrief | undefined) {
  if (!brief) return null
  const { briefId, ownerSeatId, bindingRevision, hash, text } = brief
  return { briefId, ownerSeatId, bindingRevision, hash, preview: Array.from(text).slice(0, 80).join('') }
}
export class ScopedBriefError extends Error {
  constructor(readonly code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' | 'BRIEF_TARGET_OCCUPIED' |
    'TEAM_BUSY_REORG_BLOCKED' | 'BRIEF_CONFLICT' | 'BRIEF_ARCHIVED',
    readonly source: ReturnType<typeof summary> = null, readonly target: ReturnType<typeof summary> = null) {
    super(code)
  }
}

function checkVersion(brief: ScopedBrief | undefined, hash: string | null, revision: number | null) {
  if ((brief?.hash ?? null) !== hash || (brief?.bindingRevision ?? null) !== revision)
    throw new ScopedBriefError('BRIEF_CONFLICT', summary(brief))
}

function checkedText(text: string, updatedBy: ScopedBrief['updatedBy'], limit = GROUP_BRIEF_UNIT_LIMIT) {
  if (text.length > BRIEF_RAW_LIMIT) throw new Error('Team brief exceeds ' + BRIEF_RAW_LIMIT + ' raw characters')
  if (countBriefUnits(text) > limit) throw new Error('Team brief exceeds ' + limit + ' words or CJK characters')
  const trimmed = text.trim()
  if (updatedBy === 'leader' && !trimmed) throw new Error('Team brief cannot be blank')
  return updatedBy === 'leader' || !trimmed ? trimmed : text
}

export function userEditedBrief({ updatedBySeatId: _seat, updatedByRole: _role, ...brief }: ScopedBrief) {
  return { ...brief, updatedBy: 'user' as const }
}

function nextBindingRevision(rows: ScopedBrief[]) {
  // A new occupant can have identical text. A run-wide revision also makes target CAS unambiguous.
  return rows.reduce((max, row) => Math.max(max, row.bindingRevision), 0) + 1
}

async function fileVersion(path: string) {
  const info = await lstat(path).catch(error => {
    if (missing(error)) return null
    throw error
  })
  if (!info) return null
  if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a regular, unshared file: ' + path)
  const { mtimeMs, size, ctimeMs, dev, ino } = info
  return { mtimeMs, size, ctimeMs, dev, ino }
}

type FileVersion = NonNullable<Awaited<ReturnType<typeof fileVersion>>>
type ReadCache<T> = Map<string, { version: FileVersion; value: T }>
function sameVersion(a: FileVersion, b: FileVersion) {
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs && a.dev === b.dev && a.ino === b.ino
}

export class ScopedBriefStore {
  private readonly charters: ReadCache<TeamCharter | null> = new Map()
  private readonly indexes: ReadCache<ScopedBrief[]> = new Map()

  constructor(private readonly dataRoot: string) {}

  private async dir(runId: string, create: boolean) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw new Error('Invalid team identifier')
    const briefs = join(this.dataRoot, 'briefs')
    const path = join(briefs, runId)
    return await directory(briefs, create) && await directory(path, create) ? path : null
  }

  private async charterRecord(dir: string, runId: string) {
    const file = await readFileText(join(dir, 'charter.json'))
    if (!file) return null
    const charter = teamCharter.parse(JSON.parse(file.text))
    if (charter.runId !== runId) throw new Error('Mismatched charter run')
    return charter
  }

  private async cached<T>(runId: string, name: string, cache: ReadCache<T>, empty: T,
    read: (dir: string, runId: string) => Promise<T>) {
    const dir = await this.dir(runId, false)
    const version = dir && await fileVersion(join(dir, name))
    if (!dir || !version) {
      cache.delete(runId)
      return empty
    }
    const previous = cache.get(runId)
    if (previous && sameVersion(previous.version, version)) return previous.value
    const value = await read(dir, runId)
    const after = await fileVersion(join(dir, name))
    // A concurrent rename may have changed which file the read opened.
    if (after && sameVersion(version, after)) cache.set(runId, { version, value })
    return value
  }

  private async commit<T>(runId: string, path: string, cache: ReadCache<T>, value: T) {
    const stage = await stageText(path, JSON.stringify(value))
    try { await stage.commit(false) } finally { await stage.discard() }
    const version = await fileVersion(path)
    if (version) cache.set(runId, { version, value })
    else cache.delete(runId)
  }

  async readCharter(runId: string) {
    const charter = await this.cached(runId, 'charter.json', this.charters, null, this.charterRecord)
    return charter?.text ? { ...charter } : null
  }

  async saveCharter(input: { runId: string; text: string; expectedHash: string | null; updatedBy: TeamCharter['updatedBy']
    updatedBySeatId?: string; updatedByRole?: BriefActorRole }) {
    const { runId, updatedBy, updatedBySeatId, updatedByRole } = input
    const text = checkedText(input.text, updatedBy, CHARTER_UNIT_LIMIT)
    const dir = await this.dir(runId, true)
    if (!dir) throw new Error('Charter directory unavailable')
    const release = await lockFederationPath(dir)
    try {
      const previous = await this.charterRecord(dir, runId)
      const visible = previous?.text ? previous : null
      if ((visible?.hash ?? null) !== input.expectedHash) throw new ScopedBriefError('BRIEF_CONFLICT')
      if ((visible?.text ?? '') === text) return visible
      const revision = (previous?.revision ?? 0) + 1
      const charter = teamCharter.parse({ runId, text, hash: digest(JSON.stringify([revision, text])), revision,
        updatedBy, updatedAt: new Date().toISOString(),
        ...(updatedBy === 'leader' && {
          updatedByRole: updatedByRole ?? 'leader',
          ...(updatedBySeatId !== undefined && { updatedBySeatId }),
        }),
      })
      await this.commit(runId, join(dir, 'charter.json'), this.charters, { ...charter })
      return text ? charter : null
    } finally { await release() }
  }

  private async rows(dir: string, runId: string) {
    const file = await readFileText(join(dir, 'index.json'))
    if (!file) return []
    const rows = scopedBrief.array().parse(JSON.parse(file.text))
    if (rows.some(brief => brief.runId !== runId)) throw new Error('Mismatched scoped brief run')
    return rows
  }

  async list(runId: string) {
    const rows = await this.cached(runId, 'index.json', this.indexes, [], this.rows)
    return rows.map(brief => ({ ...brief }))
  }

  // One staged rename commits the source move and target archive together. Readers
  // see either complete snapshot, including when another process owns the writer lock.
  private async mutate(runId: string, update: (rows: ScopedBrief[]) => ScopedBrief) {
    const dir = await this.dir(runId, true)
    if (!dir) throw new Error('Scoped brief directory unavailable')
    const release = await lockFederationPath(dir)
    try {
      const rows = await this.rows(dir, runId)
      const result = update(rows)
      const index = rows.findIndex(row => row.briefId === result.briefId)
      if (rows[index] === result) return result
      scopedBrief.parse(result)
      if (index === -1) rows.push(result)
      else rows[index] = result
      await this.commit(runId, join(dir, 'index.json'), this.indexes, rows.map(brief => ({ ...brief })))
      return result
    } finally { await release() }
  }

  async attachOrMoveBrief(input: Move) {
    const { runId, briefId, targetSeatId, targetDirectChildCount } = input
    const error = briefTargetError(targetDirectChildCount, input.teamBusy)
    if (error) throw new ScopedBriefError(error)
    return this.mutate(runId, rows => {
      const source = rows.find(row => row.briefId === briefId)
      checkVersion(source, input.expectedHash, input.expectedBindingRevision)
      if (source?.archived) throw new ScopedBriefError('BRIEF_ARCHIVED', summary(source))
      const target = rows.find(row => !row.archived && row.ownerSeatId === targetSeatId)
      if (target && target === source) return target
      let text = source?.text ?? ''
      const bindingRevision = nextBindingRevision(rows)
      const updatedAt = new Date().toISOString()
      if (target) {
        if (input.conflictMode !== 'replace' && input.conflictMode !== 'merge')
          throw new ScopedBriefError('BRIEF_TARGET_OCCUPIED', summary(source), summary(target))
        if (target.hash !== input.expectedTargetHash || target.bindingRevision !== input.expectedTargetBindingRevision)
          throw new ScopedBriefError('BRIEF_CONFLICT', summary(source), summary(target))
        if (input.conflictMode === 'merge') text = checkedText([target.text, text].filter(Boolean).join('\n\n'), 'user')
        rows[rows.indexOf(target)] = { ...userEditedBrief(target), archived: true, bindingRevision, updatedAt }
      } else if (input.conflictMode || input.expectedTargetHash !== undefined || input.expectedTargetBindingRevision !== undefined) {
        throw new ScopedBriefError('BRIEF_CONFLICT', summary(source))
      }
      return { runId, briefId, ownerSeatId: targetSeatId, bindingRevision, text, hash: digest(text), updatedBy: 'user', updatedAt, archived: false }
    })
  }

  private edit(input: { runId: string; briefId: string } & ExpectedVersion,
    update: (brief: ScopedBrief, rows: ScopedBrief[]) => ScopedBrief) {
    return this.mutate(input.runId, rows => {
      const brief = rows.find(row => row.briefId === input.briefId)
      if (!brief) throw new ScopedBriefError('BRIEF_CONFLICT')
      checkVersion(brief, input.expectedHash, input.expectedBindingRevision)
      if (brief.archived) throw new ScopedBriefError('BRIEF_ARCHIVED', summary(brief))
      return update(brief, rows)
    })
  }

  writeSupervisorBrief(input: { runId: string; ownerSeatId: string; text: string; updatedByRole?: BriefActorRole
    expectedHash?: string; expectedBindingRevision?: number }) {
    return this.mutate(input.runId, rows => {
      const current = rows.find(b => b.ownerSeatId === input.ownerSeatId && !b.archived)
      if ((input.expectedHash !== undefined && input.expectedHash !== current?.hash) ||
          (input.expectedBindingRevision !== undefined && input.expectedBindingRevision !== current?.bindingRevision))
        throw new ScopedBriefError('BRIEF_CONFLICT', summary(current))
      // Only an explicit empty string can withdraw an existing supervisor brief.
      const text = current && input.text === '' ? '' : checkedText(input.text, 'leader')
      if (current?.text === text) return current
      return { runId: input.runId, briefId: current?.briefId ?? randomUUID(), ownerSeatId: input.ownerSeatId,
        bindingRevision: current?.bindingRevision ?? nextBindingRevision(rows), text, hash: digest(text),
        archived: false, updatedBy: 'leader', updatedBySeatId: input.ownerSeatId,
        updatedByRole: input.updatedByRole ?? 'supervisor', updatedAt: new Date().toISOString() }
    })
  }

  saveScopedBrief(input: { runId: string; briefId: string; text: string; updatedBy: ScopedBrief['updatedBy'] } & ExpectedVersion) {
    return this.edit(input, brief => {
      const text = checkedText(input.text, input.updatedBy)
      if (text === brief.text) return brief
      const edited = input.updatedBy === 'user' ? userEditedBrief(brief) : brief
      return { ...edited, text, hash: digest(text), updatedBy: input.updatedBy, updatedAt: new Date().toISOString() }
    })
  }

  archiveBrief(input: { runId: string; briefId: string } & ExpectedVersion) {
    return this.edit(input, (brief, rows) => ({ ...userEditedBrief(brief), archived: true,
      bindingRevision: nextBindingRevision(rows), updatedAt: new Date().toISOString() }))
  }

  async detectOrphanedManagerBriefs(runId: string, seatChildCounts: ReadonlyMap<string, number>) {
    return (await this.list(runId)).filter(row => !row.archived && (seatChildCounts.get(row.ownerSeatId) ?? 0) < 1)
  }

  async readParentBrief(runId: string, parentSeatId: string | null) {
    if (parentSeatId === null) return null
    return (await this.list(runId)).find(row => !row.archived && row.ownerSeatId === parentSeatId) ?? null
  }

  // Call on topology/binding changes or before a seat step. Acknowledge a plan's
  // cursor only after its notices have been committed to that generation's log.
  async planDeliveries(runId: string, seats: readonly (BriefSeat & { cursor: BriefCursor | null; compactionEvicted?: boolean })[]) {
    const byOwner = new Map((await this.list(runId)).filter(row => !row.archived).map(row => [row.ownerSeatId, row]))
    return seats.map(seat => {
      const brief = seat.parentSeatId === null ? null : byOwner.get(seat.parentSeatId) ?? null
      return { seatId: seat.seatId, ...planBriefDelivery(seat.cursor, { ...seat, brief }, seat.compactionEvicted) }
    })
  }
}
