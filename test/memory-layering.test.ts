import { expect, it } from 'vitest'
import { splitMemories, memoriesNeedingMigration } from '../src/shared/memory-layering.js'
import { memoryMeta, type MemoryMeta } from '../src/shared/index.js'

const card = (id: string, body: string, load?: MemoryMeta['load']) => ({
  meta: memoryMeta.parse({ id, title: id, load, scope: 'role_long_term', createdAt: '2026-06-01T00:00:00Z' }), body,
})

it('routes every card in order through skills when available, or inline otherwise', () => {
  const memories = [card('a', 'short'), card('b', 'legacy rule', 'always'), card('c', 'detail', 'on_demand')]
  expect(splitMemories(memories, true)).toEqual({ inline: [], onDemand: memories })
  expect(splitMemories(memories, false)).toEqual({ inline: memories, onDemand: [] })
})

it('M4 validates optional routing fields without changing legacy metadata', () => {
  const legacy = card('a', 'body').meta
  expect(memoryMeta.parse({ ...legacy, when: '  after approval  ' }).when).toBe('after approval')
  for (const when of ['', 'one\ntwo', 'x'.repeat(201)]) expect(memoryMeta.safeParse({ ...legacy, when }).success).toBe(false)
  expect(memoryMeta.safeParse({ ...legacy, load: 'sometimes' }).success).toBe(false)
})

it('migrates only cards missing a trigger, including legacy files', () => {
  const memories = [card('small', 'a'), card('large', 'b'.repeat(5000), 'always'),
    card('when-only', 'c'), card('on-demand', 'd', 'on_demand'), card('complete', 'e', 'always')]
  memories[2].meta.when = memories[4].meta.when = 'Review'
  expect(memoriesNeedingMigration(memories).map(m => m.meta.id)).toEqual(['small', 'large', 'on-demand'])
})
