import { expect, it } from 'vitest'
import { splitMemories, memoriesNeedingMigration } from '../src/shared/memory-layering.js'
import { memoryMeta, type MemoryMeta } from '../src/shared/index.js'

const card = (id: string, body: string, load?: MemoryMeta['load']) => ({
  meta: memoryMeta.parse({ id, title: id, load, scope: 'role_long_term', createdAt: '2026-06-01T00:00:00Z' }), body,
})

it('M4 keeps 3000 rendered characters inline, including always cards later in snapshot order', () => {
  const auto = card('a', 'a'.repeat(2994)), always = card('b', 'b', 'always')
  expect(splitMemories([auto, always], true)).toEqual({ inline: [auto, always], onDemand: [] })
  const longer = { ...auto, body: auto.body + 'a' }
  expect(splitMemories([longer, always], true)).toEqual({ inline: [always], onDemand: [longer] })
  const large = card('c', 'c'.repeat(4000), 'always')
  expect(splitMemories([auto, large], true)).toEqual({ inline: [large], onDemand: [auto] })
})

it('M4 validates optional routing fields without changing legacy metadata', () => {
  const legacy = card('a', 'body').meta
  expect(memoryMeta.parse({ ...legacy, when: '  after approval  ' }).when).toBe('after approval')
  for (const when of ['', 'one\ntwo', 'x'.repeat(201)]) expect(memoryMeta.safeParse({ ...legacy, when }).success).toBe(false)
  expect(memoryMeta.safeParse({ ...legacy, load: 'sometimes' }).success).toBe(false)
})

it('migrates missing routing regardless of card size, position or inline budget', () => {
  const memories = [card('small', 'a'), card('large', 'b'.repeat(5000), 'always'),
    card('when-only', 'c'), card('on-demand', 'd', 'on_demand'), card('complete', 'e', 'always')]
  memories[2].meta.when = memories[4].meta.when = 'Review'
  expect(memoriesNeedingMigration(memories).map(m => m.meta.id)).toEqual(['small', 'large', 'when-only', 'on-demand'])
})
