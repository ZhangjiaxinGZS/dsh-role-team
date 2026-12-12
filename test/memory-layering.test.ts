import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { splitMemories, memoriesNeedingMigration } from '../src/shared/memory-layering.js'
import { memoryMeta, type MemoryMeta } from '../src/shared/index.js'
import { isolate } from '../src/host/isolation/index.js'
import { installMemoryLayering } from '../src/host/team-runtime/memory-layering.js'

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

it('keeps seat restrictions on late PTC bindings and falls back to bounded text when only run_code is visible', async () => {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(SkillRegistry)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create('memory-test' as SessionId)
    const register = (name: string) => ctx.tools.register({
      name, description: name, parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '',
    })
    register('skill')
    isolate(agent, '/roles', () => true, 'en', 'member')
    const snapshot = {
      role: { meta: { id: 'reviewer', name: 'Reviewer' }, body: '' },
      memories: [card('note', 'x'.repeat(17000))],
    }
    const layer = installMemoryLayering(agent, () => snapshot, 'en')
    await expect.poll(() => layer.refresh().onDemand).toHaveLength(1)
    const ptc = new PtcToolRegistry(agent.ctx, { name: 'run_code' })
    const unmount = ptc.mountRoot()
    for (const name of ['session_search', 'session_send_message', 'schedule_edit', 'add_team_member', 'team_schedule_create', 'send_message'])
      register(name)
    expect(ctx.tools.getAll(agent).map(t => t.name)).toEqual(['run_code'])
    expect(ptc.bindings(agent).map(t => t.name)).toEqual(['skill', 'send_message'])
    expect(layer.context()).toHaveLength(16000)
    expect(await ctx.skills.list({ scope: agent })).toEqual([])
    unmount()
    expect(layer.context()).toHaveLength(16000)
    agent.ctx.tools.setRoot(new NativeToolRegistry())
    expect(layer.refresh().onDemand).toHaveLength(1)
    expect(ctx.tools.get('session_send_message', agent)).toBeUndefined()
    expect(ctx.tools.get('send_message', agent)).toBeDefined()
  } finally {
    await ctx.fiber.dispose()
  }
})
