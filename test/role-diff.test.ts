import { expect, it } from 'vitest'
import { deletedExperienceDiff, experienceDiff, roleDiff } from '../src/shared/role-diff.js'

const meta = { id: 'editor', name: 'Editor' }

it('records the removed title, body and trigger without adding a blank line', () => {
  const before = { title: 'Forms', when: 'Filing', body: 'one\ntwo\n' }
  expect(deletedExperienceDiff(before)).toMatchObject({
    summary: { zh: '删除经验「Forms」 (-2 行)', en: 'Deleted experience “Forms” (-2 lines)' },
    changes: [{ field: 'deletedExperience', title: 'Forms', body: before.body,
      hunks: [{ lines: ['-one', '-two'] }], routingHunks: [{ lines: ['-when: Filing'] }] }],
  })
  expect(deletedExperienceDiff({ title: 'Old', body: 'one' }).changes[0].routingHunks).toEqual([])
})

it('reports sections, compact disjoint hunks and independent line counts in both languages', () => {
  const base = '## Existing\nold\n' + 'keep\n'.repeat(12)
  const after = base.replace('old', 'new') + '## New heading\nnew details\n'
  const result = roleDiff({ meta, body: base }, { meta, body: after })
  expect(result).toMatchObject({ added: 3, removed: 1, changedSections: ['Existing'], addedSections: ['New heading'] })
  expect(result.changes[0].hunks).toHaveLength(2)
  expect(result.summary.zh).toContain('正文新增「New heading」')
  expect(result.summary.en).toContain('Added section')
  expect(result.summary.en).toContain('+3/-1')
})
it('summarizes profile fields independently, initial versions and unchanged snapshots', () => {
  const role = { meta, body: '' }
  expect(roleDiff(undefined, role).summary.zh).toBe('初始版本')
  expect(roleDiff(role, role).changes).toEqual([])
  const result = roleDiff(role, { ...role, meta: { ...meta, name: 'Writer', summary: 'Review',
    defaultModel: { provider: 'host', model: 'main' }, defaultPermission: 'read-only' } })
  expect(result.changes.map(c => c.field)).toEqual(['name', 'summary', 'defaultModel', 'defaultPermission'])
  expect(result.summary.zh).toContain('更新职责简介')
  expect(result.summary.en).toContain('default permissions')
})

it('recognizes setext headings and skips headings inside fenced examples', () => {
  const role = { meta, body: 'Before' }
  const after = { meta, body: 'Before\n\nGuidelines\n==========\n~~~md\n## Example only\n~~~' }
  expect(roleDiff(role, after).addedSections).toEqual(['Guidelines'])
})

it('counts changed body lines independently of title edits and keeps context', () => {
  const diff = experienceDiff({ title: 'Old', body: 'context\nobsolete\ntail' },
    { title: 'New', body: 'context\nreplacement\nextra\ntail' })
  expect(diff.summary).toEqual({ en: 'Revised experience (+2/-1 lines)', zh: '修订经验 (+2/-1 行)' })
  expect(diff.changes[0]).toMatchObject({ field: 'revisedExperience',
    titleHunks: [{ lines: ['-Old', '+New'] }],
    hunks: [{ lines: [' context', '-obsolete', '+replacement', '+extra', ' tail'] }] })
})

it('distinguishes title-only edits and all-added experiences', () => {
  const note = { title: 'Title', body: 'one\ntwo' }
  const rename = experienceDiff({ ...note, title: 'Before' }, note)
  expect(rename.changes[0]).toMatchObject({ hunks: [], titleHunks: [{ lines: ['-Before', '+Title'] }] })
  expect(rename.summary.zh).toBe('修订经验标题（正文 +0/-0 行）')
  const added = experienceDiff(undefined, note)
  expect(added.changes[0]).toMatchObject({ field: 'newExperience', hunks: [{ lines: ['+one', '+two'] }] })
  expect(added.summary.en).toBe('Added experience (+2/-0 lines)')
  expect(experienceDiff(note, { ...note, body: note.body + '\nthree' }).summary.en).toContain('+1/-0')
})

it('reports only the trigger when routing metadata changes', () => {
  const old = { title: 'Check', body: 'Review', when: 'Before sign-off', load: 'always' }
  const normalized = { ...old, load: 'on_demand' }
  expect(experienceDiff(old, normalized).changes[0].routingHunks).toBeUndefined()
  const diff = experienceDiff(old, { ...normalized, when: 'At handover' })
  expect(diff.changes[0].routingHunks).toEqual([{ start: 1, lines: ['-when: Before sign-off', '+when: At handover'] }])
  expect(diff.summary.en).toContain('Trigger changed')
})
