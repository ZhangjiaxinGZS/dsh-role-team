import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import * as files from '../src/host/role-store/files.js'
import { digest } from '../src/host/role-store/markdown.js'
import { BriefReminderTracker, planBriefDelivery, wasBriefEvicted, type ScopedBrief } from '../src/shared/federation-briefs.js'

let root: string, store: ScopedBriefStore
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'federated-brief-'))
  store = new ScopedBriefStore(root)
})
afterEach(() => rm(root, { recursive: true, force: true }))

const create = (briefId: string, targetSeatId: string, runId = 'run-1') => ({
  runId, briefId, targetSeatId, targetDirectChildCount: 1, teamBusy: false, expectedHash: null, expectedBindingRevision: null,
})
const cas = (brief: ScopedBrief) => ({
  runId: brief.runId, briefId: brief.briefId, expectedHash: brief.hash, expectedBindingRevision: brief.bindingRevision,
})
const save = (brief: ScopedBrief, text: string) => store.saveScopedBrief({ ...cas(brief), text, updatedBy: 'user' })
const move = (brief: ScopedBrief, to: string) => ({ ...create(brief.briefId, to, brief.runId), ...cas(brief) })
const targetVersion = (target: ScopedBrief) => ({ expectedTargetHash: target.hash, expectedTargetBindingRevision: target.bindingRevision })
const member = (parentSeatId: string | null, seatGeneration = 1) => ({ seatId: 'worker', seatGeneration, parentSeatId })
async function written(id: string, owner: string, text: string) {
  return save(await store.attachOrMoveBrief(create(id, owner)), text)
}

it('isolates the charter from group briefs, limits writes, and preserves its CAS history after clearing', async () => {
  const runId = 'run-1'
  const write = (text: string, expectedHash: string | null, updatedBy: 'user' | 'leader' = 'user') =>
    store.saveCharter({ runId, text, expectedHash, updatedBy })
  await expect(write('我'.repeat(501), null)).rejects.toThrow('500')
  await expect(write('  ', null, 'leader')).rejects.toThrow('blank')
  const charter = (await write('我'.repeat(500), null))!
  const group = await written('local', 'chief', 'one '.repeat(800))
  expect(await new ScopedBriefStore(root).readCharter(runId)).toEqual(charter)
  expect(await store.readCharter('another-team')).toBeNull()
  await expect(save(group, 'one '.repeat(801))).rejects.toThrow('800')
  const edits = await Promise.allSettled(['one', 'two'].map(text =>
    new ScopedBriefStore(root).saveCharter({ runId, text, expectedHash: charter.hash, updatedBy: 'user' })))
  expect(edits.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  expect(edits.find(x => x.status === 'rejected')).toMatchObject({ reason: { code: 'BRIEF_CONFLICT' } })
  expect(await write('', (await store.readCharter(runId))!.hash)).toBeNull()
  expect(await store.readCharter(runId)).toBeNull()
  const restored = (await write(charter.text, null))!
  expect(restored.revision).toBe(4)
  await expect(write('stale', charter.hash)).rejects.toThrow('BRIEF_CONFLICT')
  expect(await store.list(runId)).toEqual([group])
})

it('persists team charter attribution and omits agent fields after a manual edit', async () => {
  const runId = 'run-1'
  const charter = (await store.saveCharter({ runId, text: 'Leader charter', expectedHash: null,
    updatedBy: 'leader', updatedBySeatId: 'chief' }))!
  const reader = new ScopedBriefStore(root)
  expect(await reader.readCharter(runId)).toMatchObject({ updatedBy: 'leader', updatedBySeatId: 'chief', updatedByRole: 'leader' })

  await store.saveCharter({ runId, text: 'User charter', expectedHash: charter.hash,
    updatedBy: 'user', updatedBySeatId: 'chief', updatedByRole: 'leader' })
  const manual = await reader.readCharter(runId)
  expect(manual).toMatchObject({ text: 'User charter', updatedBy: 'user' })
  expect(manual).not.toHaveProperty('updatedBySeatId')
  expect(manual).not.toHaveProperty('updatedByRole')
})

it('keeps a team charter independent of archived guidance and the successor’s local brief', async () => {
  const runId = 'run-1'
  const charter = await store.saveCharter({ runId, text: 'Team acceptance criteria', expectedHash: null,
    updatedBy: 'leader', updatedBySeatId: 'former' })
  const former = await written('old-group', 'former', 'Former group path and handoff')
  await store.archiveBrief(cas(former))
  const successor = await written('new-group', 'successor', 'Successor group path and handoff')
  const reader = new ScopedBriefStore(root)
  expect(await reader.readCharter(runId)).toEqual(charter)
  expect(await reader.readParentBrief(runId, 'former')).toBeNull()
  expect(await reader.readParentBrief(runId, 'successor')).toEqual(successor)
})

it('reads old charter and group brief JSON with no actor metadata', async () => {
  const runId = 'legacy'
  const dir = join(root, 'briefs', runId)
  const old = { runId, text: 'Old brief', hash: digest('Old brief'), updatedBy: 'leader', updatedAt: new Date(0).toISOString() }
  const charter = { ...old, revision: 1 }
  const group = { ...old, briefId: 'daily', ownerSeatId: 'boss', bindingRevision: 1, archived: false }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'charter.json'), JSON.stringify(charter))
  await writeFile(join(dir, 'index.json'), JSON.stringify([group]))

  expect(await store.readCharter(runId)).toStrictEqual(charter)
  expect(await store.list(runId)).toStrictEqual([group])
})

describe('scoped brief persistence and CAS', () => {
  it('persists group brief writer roles and clears them on manual edits, moves and archives', async () => {
    const runId = 'run-1'
    const manager = await store.writeSupervisorBrief({ runId, ownerSeatId: 'manager', text: 'Group instructions' })
    const chief = await store.writeSupervisorBrief({ runId, ownerSeatId: 'chief', text: 'Lead instructions', updatedByRole: 'leader' })
    const reader = new ScopedBriefStore(root)
    expect(await reader.list(runId)).toMatchObject([
      { updatedBy: 'leader', updatedBySeatId: 'manager', updatedByRole: 'supervisor' },
      { updatedBy: 'leader', updatedBySeatId: 'chief', updatedByRole: 'leader' },
    ])

    const edited = await save(manager, 'User instructions')
    const target = await store.writeSupervisorBrief({ runId, ownerSeatId: 'target', text: 'Replace this' })
    const moved = await store.attachOrMoveBrief({ ...move(chief, 'target'), conflictMode: 'replace', ...targetVersion(target) })
    const archivable = await store.writeSupervisorBrief({ runId, ownerSeatId: 'another-manager', text: 'Archive this' })
    const archived = await store.archiveBrief(cas(archivable))
    const rows = await reader.list(runId)
    expect(rows).toEqual([edited, moved, expect.objectContaining({ briefId: target.briefId, archived: true }), archived])
    for (const manual of rows) {
      expect(manual.updatedBy).toBe('user')
      expect(manual).not.toHaveProperty('updatedBySeatId')
      expect(manual).not.toHaveProperty('updatedByRole')
    }
  })

  it('reuses parsed snapshots, sees external replacement and deletion, and refreshes every write path', async () => {
    const runId = 'run-1'
    const charter = (await store.saveCharter({ runId, text: 'old charter', expectedHash: null, updatedBy: 'user' }))!
    const original = await store.writeSupervisorBrief({ runId, ownerSeatId: 'boss', text: 'old brief' })
    const reader = new ScopedBriefStore(root)
    const read = vi.spyOn(files, 'readFileText')
    const plan = (target: ScopedBriefStore) => target.planDeliveries(runId, [{ ...member('boss'), cursor: null }])
    try {
      expect(await reader.readCharter(runId)).toEqual(charter)
      expect(await reader.list(runId)).toEqual([original])
      expect(read).toHaveBeenCalledTimes(2)
      read.mockClear()
      for (const target of [store, reader]) {
        const returnedCharter = (await target.readCharter(runId))!
        const returnedRows = await target.list(runId)
        returnedCharter.text = 'mutated caller copy'
        returnedRows[0].text = 'mutated caller copy'
        expect(await target.readCharter(runId)).toEqual(charter)
        expect(await target.list(runId)).toEqual([original])
        expect(await plan(target)).toMatchObject([{ notices: [{ kind: 'load', text: original.text }] }])
      }
      expect(read).not.toHaveBeenCalled()

      const dir = join(root, 'briefs', runId)
      const newCharter = { ...charter, text: 'new charter', hash: digest('new charter'), revision: 2 }
      const newBrief = { ...original, text: 'new brief', hash: digest('new brief') }
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        import { rename, writeFile } from 'node:fs/promises'
        for (const [path, value] of JSON.parse(process.argv[1])) {
          await writeFile(path + '.next', JSON.stringify(value))
          await rename(path + '.next', path)
        }
      `, JSON.stringify([[join(dir, 'charter.json'), newCharter], [join(dir, 'index.json'), [newBrief]]])])
      expect(await reader.readCharter(runId)).toEqual(newCharter)
      expect(await reader.readParentBrief(runId, 'boss')).toEqual(newBrief)
      expect(await plan(reader)).toMatchObject([{ notices: [{ kind: 'load', text: newBrief.text }] }])
      await expect(store.saveCharter({ runId, text: 'stale', expectedHash: charter.hash, updatedBy: 'user' })).rejects.toThrow('BRIEF_CONFLICT')
      await expect(save(original, 'stale')).rejects.toThrow('BRIEF_CONFLICT')
      const next = await save(newBrief, 'panel edit')
      expect(await store.readParentBrief(runId, 'boss')).toEqual(next)
      const archived = await store.archiveBrief(cas(next))
      expect(await store.list(runId)).toEqual([archived])
      expect(await store.readParentBrief(runId, 'boss')).toBeNull()
      expect(await store.saveCharter({ runId, text: '', expectedHash: newCharter.hash, updatedBy: 'user' })).toBeNull()
      expect(await store.readCharter(runId)).toBeNull()
      await rm(join(dir, 'charter.json'))
      await rm(join(dir, 'index.json'))
      expect(await reader.readCharter(runId)).toBeNull()
      expect(await reader.list(runId)).toEqual([])
    } finally {
      read.mockRestore()
    }
  })

  it('isolates identical ids by run across store lifetimes and rejects unsafe run ids', async () => {
    const a = await written('daily', 'manager', 'run one')
    const b = await save(await store.attachOrMoveBrief(create('daily', 'manager', 'run-2')), 'run two')
    const reopened = new ScopedBriefStore(root)
    expect(await reopened.list(a.runId)).toEqual([a])
    expect(await reopened.list(b.runId)).toEqual([b])
    expect(await readdir(root)).toEqual(['briefs'])
    await expect(store.list('../escape')).rejects.toThrow('identifier')
  })

  it('rejects a leaf and a busy move before creating or changing any binding', async () => {
    const init = create('b', 'boss')
    await expect(store.attachOrMoveBrief({ ...init, targetDirectChildCount: 0 })).rejects.toMatchObject({ code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' })
    expect(await readdir(root)).toEqual([])
    const brief = await store.attachOrMoveBrief(init)
    await expect(store.attachOrMoveBrief({ ...move(brief, 'leaf'), targetDirectChildCount: 0 })).rejects.toMatchObject({ code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' })
    await expect(store.attachOrMoveBrief({ ...move(brief, 'other'), teamBusy: true })).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
    expect(await store.list(init.runId)).toEqual([brief])
  })

  it('requires both CAS fields after edits and identical-content rebindings', async () => {
    const empty = await store.attachOrMoveBrief(create('b', 'a'))
    const brief = await save(empty, 'rule')
    await expect(save(empty, 'late')).rejects.toMatchObject({ code: 'BRIEF_CONFLICT' })
    const moved = await store.attachOrMoveBrief(move(brief, 'b'))
    expect(moved.hash).toBe(brief.hash)
    expect(moved.bindingRevision).toBeGreaterThan(brief.bindingRevision)
    await expect(save(brief, 'late')).rejects.toMatchObject({ code: 'BRIEF_CONFLICT' })
    expect(await store.attachOrMoveBrief(move(moved, 'b'))).toEqual(moved)
  })

  it('arbitrates concurrent writers in separate store instances', async () => {
    const b = await written('a', 'boss', 'initial')
    const writers = await Promise.allSettled(['one', 'two'].map(text =>
      new ScopedBriefStore(root).saveScopedBrief({ ...cas(b), text, updatedBy: 'user' })))
    expect(writers.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(writers.filter(x => x.status === 'rejected')[0]).toMatchObject({ reason: { code: 'BRIEF_CONFLICT' } })
  })

  it.each(['replace', 'merge'] as const)('requires explicit %s and a current target version, preserving target history', async mode => {
    const source = await written('source', 'first', 'from source')
    const target = await written('target', 'second', 'from target')
    const drop = move(source, 'second')
    await expect(store.attachOrMoveBrief(drop)).rejects.toMatchObject({
      code: 'BRIEF_TARGET_OCCUPIED', source: { briefId: 'source', preview: source.text, hash: source.hash },
      target: { briefId: 'target', preview: target.text, bindingRevision: target.bindingRevision },
    })
    await expect(store.attachOrMoveBrief({ ...drop, conflictMode: mode })).rejects.toMatchObject({ code: 'BRIEF_CONFLICT' })
    const updatedTarget = await save(target, 'revised target')
    await expect(store.attachOrMoveBrief({ ...drop, conflictMode: mode, ...targetVersion(target) })).rejects.toMatchObject({ code: 'BRIEF_CONFLICT' })
    const result = await store.attachOrMoveBrief({ ...drop, conflictMode: mode, ...targetVersion(updatedTarget) })
    expect(result).toMatchObject({ briefId: source.briefId, ownerSeatId: 'second',
      text: mode === 'merge' ? updatedTarget.text + '\n\n' + source.text : source.text })
    const archived = (await store.list(source.runId)).find(row => row.archived)!
    expect(archived).toMatchObject({ briefId: target.briefId, text: updatedTarget.text })
    await expect(save(archived, 'overwrite')).rejects.toMatchObject({ code: 'BRIEF_ARCHIVED' })
    expect(await store.readParentBrief(source.runId, 'first')).toBeNull()
  })

  it('rejects a stale overwrite when a new target occupant has exactly the same text', async () => {
    const moving = await written('moving', 'one', 'incoming')
    const previous = await written('previous', 'two', 'same')
    const other = await written('other', 'three', 'same')
    const occupant = await store.attachOrMoveBrief({ ...move(other, 'two'), conflictMode: 'replace', ...targetVersion(previous) })
    expect(occupant.hash).toBe(previous.hash)
    await expect(store.attachOrMoveBrief({ ...move(moving, 'two'), conflictMode: 'replace', ...targetVersion(previous) }))
      .rejects.toMatchObject({ code: 'BRIEF_CONFLICT', target: { briefId: occupant.briefId } })
    expect(await store.readParentBrief(moving.runId, 'one')).toEqual(moving)
    expect(await store.readParentBrief(moving.runId, 'two')).toEqual(occupant)
  })

  it('preserves both originals on oversized merge and applies writer-specific blank rules', async () => {
    const a = await written('a', 'one', '字'.repeat(800))
    const b = await written('b', 'two', 'detail')
    await expect(store.attachOrMoveBrief({ ...move(a, 'two'), conflictMode: 'merge', ...targetVersion(b) })).rejects.toThrow('800')
    await expect(save(a, '/'.repeat(12001))).rejects.toThrow('12000')
    await expect(store.saveScopedBrief({ ...cas(a), text: '  ', updatedBy: 'leader' })).rejects.toThrow('blank')
    expect(await store.list(a.runId)).toEqual([a, b])
    const cleared = await save(a, '  ')
    expect(cleared).toMatchObject({ text: '', archived: false, bindingRevision: a.bindingRevision })
  })
})

describe('direct report delivery', () => {
  it('resolves only the direct manager, withdraws archived guidance, and handles an orphan proposal', async () => {
    const top = await written('program', 'lead', 'top secret')
    const mid = await written('phase', 'mid', 'middle rule')
    const roster = [member(null), member('lead'), member('mid'), member('empty-manager')]
    const results = await store.planDeliveries(mid.runId, roster.map(seat => ({ ...seat, cursor: null })))
    expect(results.map(r => r.notices)).toEqual([[], [{ kind: 'load', briefId: top.briefId, text: top.text }],
      [{ kind: 'load', briefId: mid.briefId, text: mid.text }], []])
    expect(await store.detectOrphanedManagerBriefs(mid.runId, new Map([['lead', 2], ['mid', 0]]))).toEqual([mid])
    await store.archiveBrief(cas(mid))
    const [withdrawal] = await store.planDeliveries(mid.runId, [{ ...member('empty-manager'), cursor: results[2].cursor }])
    expect(withdrawal.notices).toEqual([{ kind: 'withdraw', briefId: mid.briefId }])
    expect(await store.readParentBrief(mid.runId, 'mid')).toBeNull()
    expect(await store.detectOrphanedManagerBriefs(mid.runId, new Map([['lead', 2]]))).toEqual([])
  })

  it('reattaches identical text, detects changed binding revisions and generation resets', async () => {
    const a = await written('a', 'first', 'same'), b = await written('b', 'second', 'same')
    const previous = planBriefDelivery(null, { ...member('first'), brief: a }).cursor
    const current = { ...member('second'), brief: b }
    const next = planBriefDelivery(previous, current)
    expect(next.notices.map(n => n.kind)).toEqual(['withdraw', 'load'])
    expect(planBriefDelivery(next.cursor, current).notices).toEqual([])
    expect(planBriefDelivery(next.cursor, { ...current, seatGeneration: 2 }).notices.at(-1)?.kind).toBe('load')
    const moved = await store.attachOrMoveBrief(move(b, 'elsewhere'))
    const back = await store.attachOrMoveBrief(move(moved, 'second'))
    expect(planBriefDelivery(next.cursor, { ...current, brief: back }).notices.at(-1)?.kind).toBe('load')
  })

  it('distinguishes absent and cleared bindings and two empty managers', async () => {
    const b = await written('a', 'mid', 'active rule')
    const prior = planBriefDelivery(null, { ...member('mid'), brief: b })
    const cleared = await save(b, '')
    const empty = planBriefDelivery(prior.cursor, { ...member('mid'), brief: cleared })
    expect(empty.notices).toEqual([{ kind: 'withdraw', briefId: b.briefId }])
    expect(empty.cursor).toMatchObject({ briefId: b.briefId, cleared: true })
    const none = planBriefDelivery(empty.cursor, { ...member('no-brief'), brief: null })
    const switched = planBriefDelivery(none.cursor, { ...member('another'), brief: null })
    expect(none.cursor).toMatchObject({ briefId: null, cleared: true })
    expect(switched.notices).toHaveLength(1)
    expect(planBriefDelivery(switched.cursor, { ...member('another'), brief: null }).notices).toEqual([])
    expect(planBriefDelivery(switched.cursor, { ...member('mid'), brief: b }).notices.at(-1)?.kind).toBe('load')
    expect(planBriefDelivery(null, { ...member('unrelated'), brief: b }).notices).toEqual([])
  })

  it('restores only if every committed matching notice was evicted and only once after redelivery', async () => {
    const b = await written('a', 'mid', 'rule')
    const current = { ...member('mid'), brief: b }
    const { cursor } = planBriefDelivery(null, current)
    const log = [{ seq: 5, cursor }]
    const shadowed = new Set([4])
    const next = () => planBriefDelivery(cursor, current, wasBriefEvicted(cursor, log, shadowed))
    expect(next().notices).toHaveLength(0)
    shadowed.add(5)
    expect(next().notices).toHaveLength(1)
    log.push({ seq: 6, cursor: next().cursor })
    expect(next().notices).toHaveLength(0)
  })

  it('tracks 6 human turns or 10 dispatches independently by seat, generation, tenure and brief', () => {
    const tracker = new BriefReminderTracker()
    const owner = { seatId: 'mid', generation: 2, tenure: 3, briefId: 'daily' }
    for (let seq = 1; seq <= 5; seq++) expect(tracker.observe(owner, 1, seq, 'human')).toBe(false)
    for (const change of [{ seatId: 'lead' }, { generation: 3 }, { tenure: 4 }, { briefId: 'weekly' }])
      expect(tracker.observe({ ...owner, ...change }, 6, 6, 'human')).toBe(false)
    expect(tracker.observe(owner, 1, 6, 'human')).toBe(true)
    expect(tracker.observe(owner, 1, 6, 'human')).toBe(false)
    const newer = { ...owner, tenure: 5 }
    expect(tracker.observe(newer, 10, 9, 'dispatch')).toBe(false)
    for (let seq = 10; seq < 19; seq++) expect(tracker.observe(newer, 10, seq, 'dispatch')).toBe(false)
    expect(tracker.observe(newer, 10, 19, 'dispatch')).toBe(true)
    for (let seq = 20; seq < 25; seq++) tracker.observe(newer, 10, seq, 'human')
    expect(tracker.observe(newer, 10, 25, 'reviewed')).toBe(false)
    expect(tracker.observe(newer, 10, 26, 'human')).toBe(false)
  })
})
