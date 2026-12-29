import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import Teams from '@deepseek-ai/dsh-agent-team'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import Schedule from '@deepseek-ai/dsh-schedule'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import SessionReferences from '@deepseek-ai/dsh-session-reference'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Workspace from '@deepseek-ai/dsh-workspace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type RoleTeam from '../src/host/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import { ExperienceJournal } from '../src/host/team-runtime/memory-layering.js'
import { buildStaticSeatPrefix } from '../src/host/federation/prompt-sync.js'
import {
  computeRoleDelta,
  roleExperienceSkillName,
  snapshotContentFingerprint,
  type RoleDeltaSnapshot,
} from '../src/shared/role-delta.js'

class Catalog extends Query {
  async searchSessions(): Promise<never> {
    throw new Error('Outside this fixture')
  }
  async searchEvents(): Promise<never> {
    throw new Error('Outside this fixture')
  }
}

class TextUploads extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fileUploads')
  }
  registerAgentResolver() {
    return () => {}
  }
  bindPrompt() {
    return { commit() {}, [Symbol.dispose]() {} }
  }
}

type ScriptedCall = { name: string; args?: Record<string, unknown> }

class Adapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  nextCalls: ScriptedCall[] = []
  reply = 'ok'

  async listModels(provider: string) {
    return [{ id: 'fixture', name: 'fixture', provider }]
  }

  async resolveModel(provider: string, id: string) {
    return { id, provider, name: id }
  }

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const calls = this.nextCalls
    this.nextCalls = []
    if (calls.length) {
      for (const [index, call] of calls.entries()) {
        const id = crypto.randomUUID() as ToolCallId
        const args = JSON.stringify(call.args ?? {})
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('computeRoleDelta (pure unit checks)', () => {
  const snap = (
    rev: number,
    body: string,
    memories: RoleDeltaSnapshot['memories'] = [],
    name = 'Analyst',
    summary = 'Analyze data',
  ): RoleDeltaSnapshot => ({
    publishedRevision: rev,
    role: { meta: { name, summary }, body },
    memories,
  })

  it('produces compact unified diff for targeted role edits and zero-noise when content hashes match', () => {
    const base = snap(1, 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8')
    const same = snap(3, 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8')
    expect(computeRoleDelta(base, same, { locale: 'zh' }).changed).toBe(false)

    const edited = snap(2, 'Line 1\nLine 2\nLine 3\nLine 4 UPDATED\nLine 5\nLine 6\nLine 7\nLine 8')
    const delta = computeRoleDelta(base, edited, { locale: 'zh' })
    expect(delta.changed).toBe(true)
    expect(delta.roleChanged).toBe(true)
    expect(delta.text).toContain('```diff')
    expect(delta.text).toContain('-Line 4')
    expect(delta.text).toContain('+Line 4 UPDATED')
    // Unchanged far lines must not be reposted.
    expect(delta.text).not.toContain('Line 1')
    expect(delta.text).not.toContain('Line 8')
  })

  it('prioritizes previously read updated cards within 3k/8k inline budget and previews over-budget cards', () => {
    const base = snap(1, 'Base role', [
      { meta: { id: 'card-a', title: 'Card A', when: 'When A' }, body: 'old A' },
      { meta: { id: 'card-b', title: 'Card B', when: 'When B' }, body: 'old B' },
      { meta: { id: 'card-c', title: 'Card C', when: 'When C' }, body: 'old C' },
      { meta: { id: 'card-huge', title: 'Huge Card', when: 'When Huge' }, body: 'old huge' },
    ])
    const latest = snap(2, 'Base role', [
      { meta: { id: 'card-a', title: 'Card A', when: 'When A' }, body: 'A'.repeat(2900) },
      { meta: { id: 'card-b', title: 'Card B', when: 'When B' }, body: 'B'.repeat(2900) },
      { meta: { id: 'card-c', title: 'Card C', when: 'When C' }, body: 'C'.repeat(2900) },
      { meta: { id: 'card-huge', title: 'Huge Card', when: 'When Huge' }, body: 'H'.repeat(3500) },
    ])
    // card-c was previously read -> must get Priority 1 ahead of card-a/card-b!
    const delta = computeRoleDelta(base, latest, {
      locale: 'en',
      readSkillNames: new Set([roleExperienceSkillName('card-c'), roleExperienceSkillName('card-huge')]),
    })
    expect(delta.invalidated).toEqual([roleExperienceSkillName('card-c'), roleExperienceSkillName('card-huge')])
    // card-c (2900) + card-a (2900) = 5800 <= 8000 -> both inlined; card-huge (Priority 1, 3500 > 3000) & card-b (+2900 = 8700 > 8000) -> previewed.
    expect(delta.inlined).toEqual([roleExperienceSkillName('card-c'), roleExperienceSkillName('card-a')])
    expect(delta.previewed).toEqual([roleExperienceSkillName('card-huge'), roleExperienceSkillName('card-b')])
    expect(delta.text).toContain('RED LINE: Previously read')
    expect(delta.text).toContain('skill("role-exp-card-huge")')
    expect(delta.text).toContain('H'.repeat(400) + '...')
    expect(delta.text).not.toContain('H'.repeat(450))
  })

  it('purges invalidated stale r1 body in ExperienceJournal so compaction never restores old card text', () => {
    const journal = new ExperienceJournal()
    journal.observe({ type: 'turn/start', seq: 1, data: { turn: 1 } } as SessionEvent)
    journal.observe({
      type: 'tool/call', seq: 2,
      data: { callId: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'role-exp-old' }) },
    } as SessionEvent)
    journal.observe({
      type: 'tool/result', seq: 3,
      data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'STALE R1 RULE' }] } },
    } as unknown as SessionEvent)
    expect(journal.readNames().has('role-exp-old')).toBe(true)

    // Role upgrade invalidates role-exp-old without inlining (e.g. over-budget or removed).
    journal.observe({
      type: 'user/message', seq: 4,
      data: {
        source: {
          kind: 'team-role-upgrade', form: 'notice', summary: 'Role updated',
          revision: 2, roleHash: 'h2', memoryHashes: {}, inlined: [], invalidated: ['role-exp-old'], fromBase: true,
        },
        content: [{ type: 'text', text: 'delta' }],
      },
    } as unknown as SessionEvent)
    expect(journal.readNames().has('role-exp-old')).toBe(false)

    // Compaction shadows seq 3 -> MUST NOT recover stale r1 body!
    journal.observe({
      type: 'compaction/summary', seq: 5,
      data: { shadowedSeqs: [2, 3], summary: [] },
    } as unknown as SessionEvent)
    expect(journal.recovery(false)).toBeUndefined()
  })
})

describe('Federated zero-click hot role & memory evolution (full host integration)', () => {
  let folder: string
  let cwd: string
  let ctx: Context
  let service: RoleTeam
  let model: Adapter

  const roleId = 'analyst'
  const roleDoc = (body: string, summary = 'Analyze tasks') =>
    serializeMarkdown({ id: roleId, name: 'Analyst', summary }, body)
  const memDoc = (id: string, title: string, when: string, body: string) =>
    serializeMarkdown({ id, title, when, scope: 'role_long_term', createdAt: '2026-06-01T00:00:00Z' }, body)

  async function boot() {
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(Json, { root: join(folder, 'tables') })
    await ctx.plugin(Domain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'native' } })
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(Persistence, { root: join(folder, 'logs') })
    await ctx.plugin(Catalog)
    await ctx.plugin(Workspace)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(Teams)
    await ctx.plugin(BoardTools)
    ctx.baseUrl = new URL('../', import.meta.url).href
    await ctx.plugin(Loader)
    await ctx.plugin(AgentPresets, { default: 'ordinary' })
    await ctx.plugin(AgentPreset, {
      id: 'ordinary',
      plugins: [{ id: 'fs', name: '@deepseek-ai/dsh-tool-fs' }],
    })
    await ctx.plugin(DefaultModel, { provider: 'fixture', model: 'fixture' })
    await ctx.plugin(Attachments, { dshHome: folder })
    await ctx.plugin(TextUploads)
    await ctx.plugin(Registry)
    await ctx.plugin(RemoteAccess)
    await ctx.plugin(Gateway)
    await ctx.plugin(SessionController)
    await ctx.plugin(ModelController)
    await ctx.plugin(SessionReferences)
    ctx.tools.register({
      name: 'skill',
      description: 'Read a skill by name',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async (input, exec) => {
        const name = String((input as { name: string }).name)
        const loaded = await ctx.skills.get(name, { scope: exec.agent })
        return loaded ? loaded.content : 'NOT_FOUND'
      },
    })
    model = new Adapter()
    ctx.llm.registerAdapter(['fixture'], model)
    await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
    await ctx.plugin(Schedule)
    const fiber = ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(folder, 'roles') })
    await fiber
    service = ctx.roleTeam
  }

  async function saveRole(body: string, summary = 'Analyze tasks') {
    const existing = await service.readDocument({ roleId }).catch(() => null)
    const res = await service.saveDocument({
      roleId,
      text: roleDoc(body, summary),
      expectedHash: existing ? existing.hash : null,
    })
    if (!res.ok) throw new Error('saveRole failed: ' + JSON.stringify(res))
    return res.status
  }

  async function saveMemory(id: string, title: string, when: string, body: string) {
    const existing = await service.readDocument({ roleId, memoryId: id }).catch(() => null)
    const res = await service.saveDocument({
      roleId,
      memoryId: id,
      text: memDoc(id, title, when, body),
      expectedHash: existing ? existing.hash : null,
    })
    if (!res.ok) throw new Error('saveMemory failed: ' + JSON.stringify(res))
    return res.status
  }

  async function createTeam(locale: 'zh' | 'en' = 'zh') {
    return service.createFederatedTeam({
      operationId: 'hot-upgrade-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title: 'Hot Upgrade Team',
      locale,
      leaderSeatId: 'chief',
      seats: [
        { seatId: 'chief', parentSeatId: null, roleId, displayName: 'Chief' },
      ],
    })
  }

  async function runTurn(sessionId: string, text: string, calls: ScriptedCall[] = []) {
    const resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) throw resolved.error
    model.nextCalls = calls
    resolved.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await resolved.agent.whenIdle()
    return resolved.agent
  }

  function upgradeNotices(sessionId: string) {
    const agent = ctx.agents.get(sessionId as SessionId)!
    return agent.session
      .ownEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'team-role-upgrade')
  }

  function noticeText(event: SessionEvent<'user/message'>) {
    return event.data.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
  }

  function lastAgentRequest(sessionId: string) {
    const req = model.requests.findLast(r => r.sessionId === sessionId && r.purpose === undefined)
    if (!req) throw new Error('Missing LLM request for ' + sessionId)
    return req
  }

  function systemPromptOf(request: GenerateOptions): string {
    const sys = request.messages.filter(m => m.role === 'system')
    const text = sys.map(m => typeof m.content === 'string'
      ? m.content
      : m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')).join('\n')
    expect(text.length).toBeGreaterThan(0)
    return text
  }

  async function readMetaJson(runId: string) {
    const path = join(folder, 'federation', `meta-${runId}.json`)
    return { path, doc: JSON.parse(await readFile(path, 'utf8')) }
  }

  beforeEach(async () => {
    folder = await mkdtemp(join(process.cwd(), 'node_modules', '.hot-upgrade-'))
    cwd = join(folder, 'project')
    await mkdir(cwd)
    await boot()
    await saveRole('Rule 1: Always check logs.\nRule 2: Keep answers concise.\nRule 3: Cite line numbers.')
    await saveMemory('mem-small', 'Small Card', 'When checking logs', 'Original small v1 guidance.')
    await saveMemory('mem-huge', 'Huge Card', 'When auditing large files', 'Original huge v1 guidance.')
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })

  it('auto-adopts role & memory updates with zero clicks, keeps P0 system prompt byte-identical, invalidates stale reads, handles over-budget preview, and syncs meta.json', async () => {
    const team = await createTeam('zh')
    const sessionId = team.seats[0].currentSessionId
    const baseRev = team.generations[0].adoptedRoleRev

    // Turn 1: seat reads both mem-small and mem-huge via skill tool.
    const agent = await runTurn(sessionId, 'Turn 1', [
      { name: 'skill', args: { name: roleExperienceSkillName('mem-small') } },
      { name: 'skill', args: { name: roleExperienceSkillName('mem-huge') } },
    ])
    const turn1System = systemPromptOf(lastAgentRequest(sessionId))
    expect(turn1System).toContain('Keep answers concise.')
    expect(turn1System).toContain('后续宿主下发的 <role-upgrade-delta> 增量通知可覆盖本初始角色设定中的冲突条款。')
    expect(buildStaticSeatPrefix({ role: { meta: { id: roleId, name: 'Analyst', summary: 'Analyze tasks' }, body: 'Body' } }, 'chief', 'en'))
      .toContain('Later host <role-upgrade-delta> notices supersede any conflicting rules in this initial role prompt.')
    expect(upgradeNotices(sessionId)).toHaveLength(0)

    // Publish updates WITHOUT calling versionDecision:
    // 1) update role.md; 2) update mem-small (inline); 3) update mem-huge (>3000 chars -> preview); 4) add mem-new.
    await saveRole('Rule 1: Always check logs.\nRule 2: Keep answers strictly tabular.\nRule 3: Cite line numbers.')
    await saveMemory('mem-small', 'Small Card', 'When checking logs', 'Updated small v2 guidance.')
    await saveMemory('mem-huge', 'Huge Card', 'When auditing large files', 'HUGE_V2_' + 'X'.repeat(3500))
    const latestPub = await saveMemory('mem-new', 'New Card', 'When deploying', 'Brand new deploy checklist.')

    // Turn 2: zero-click hot upgrade takes effect automatically.
    await runTurn(sessionId, 'Turn 2')
    const turn2System = systemPromptOf(lastAgentRequest(sessionId))
    // P0 system prompt MUST remain 0 bytes changed!
    expect(turn2System).toBe(turn1System)

    const notices = upgradeNotices(sessionId)
    expect(notices).toHaveLength(1)
    const src = notices[0].data.source
    expect(src.kind === 'team-role-upgrade' && src.revision).toBe(latestPub.publishedRevision)
    expect(src.kind === 'team-role-upgrade' && src.invalidated).toEqual([
      roleExperienceSkillName('mem-huge'),
      roleExperienceSkillName('mem-small'),
    ])
    expect(src.kind === 'team-role-upgrade' && src.inlined).toEqual([
      roleExperienceSkillName('mem-small'),
      roleExperienceSkillName('mem-new'),
    ])

    const text = noticeText(notices[0])
    expect(text).toContain('<role-upgrade-delta revision="r' + latestPub.publishedRevision + '">')
    expect(text).toContain('红线声明：此前读过的')
    expect(text).toContain('role-exp-mem-small')
    expect(text).toContain('role-exp-mem-huge')
    expect(text).toContain('Updated small v2 guidance.')
    expect(text).toContain('Brand new deploy checklist.')
    expect(text).toContain('HUGE_V2_')
    expect(text).toContain('skill("role-exp-mem-huge")')
    expect(text).not.toContain('X'.repeat(500))
    expect(text).toContain('Keep answers strictly tabular.')

    // Dynamic skill catalog exposes [已更新 rN] / [新增 rN] tags without reattach, and skill.get returns fresh v2 body.
    const listed = await ctx.skills.list({ scope: agent })
    const smallSkill = listed.find(s => s.name === roleExperienceSkillName('mem-small'))
    const newSkill = listed.find(s => s.name === roleExperienceSkillName('mem-new'))
    expect(smallSkill?.description).toContain(`[已更新 r${latestPub.publishedRevision}]`)
    expect(newSkill?.description).toContain(`[新增 r${latestPub.publishedRevision}]`)
    const loadedHuge = await ctx.skills.get(roleExperienceSkillName('mem-huge'), { scope: agent })
    expect(loadedHuge?.content).toContain('HUGE_V2_' + 'X'.repeat(3500))

    // meta.json asynchronously aligns adoptedRoleRev & memoryIds while preserving baseRoleRev.
    await expect.poll(async () => {
      const { doc } = await readMetaJson(team.run.runId)
      return {
        cfgRev: doc.configs[0].adoptedRoleRev,
        baseRoleRev: doc.generations[0].baseRoleRev,
        genRev: doc.generations[0].adoptedRoleRev,
        memoryIds: doc.generations[0].memoryIds,
      }
    }).toEqual({
      cfgRev: latestPub.publishedRevision,
      baseRoleRev: baseRev,
      genRev: latestPub.publishedRevision,
      memoryIds: expect.arrayContaining(['mem-small', 'mem-huge', 'mem-new']),
    })

    // Turn 3 with no further role changes -> 0 additional upgrade notices and P0 still identical.
    await runTurn(sessionId, 'Turn 3')
    expect(upgradeNotices(sessionId)).toHaveLength(1)
    expect(systemPromptOf(lastAgentRequest(sessionId))).toBe(turn1System)
  })

  it('merges consecutive r1 -> r2 -> r3 edits into a single delta without stacking', async () => {
    const team = await createTeam('en')
    const sessionId = team.seats[0].currentSessionId
    await runTurn(sessionId, 'Turn 1')

    await saveRole('Rule 1: Always check logs.\nRule 2: Intermediate r2 rule.\nRule 3: Cite line numbers.')
    const r3 = await saveRole('Rule 1: Always check logs.\nRule 2: Final r3 rule.\nRule 3: Cite line numbers.')

    await runTurn(sessionId, 'Turn 2')
    const notices = upgradeNotices(sessionId)
    expect(notices).toHaveLength(1)
    expect(notices[0].data.source.kind === 'team-role-upgrade' && notices[0].data.source.revision).toBe(r3.publishedRevision)
    const text = noticeText(notices[0])
    expect(text).toContain('Final r3 rule.')
    expect(text).not.toContain('Intermediate r2 rule.')
  })

  it('emits zero upgrade noise when edits are reverted back to the same content hash', async () => {
    const team = await createTeam('zh')
    const sessionId = team.seats[0].currentSessionId
    await runTurn(sessionId, 'Turn 1')

    const originalBody = 'Rule 1: Always check logs.\nRule 2: Keep answers concise.\nRule 3: Cite line numbers.'
    await saveRole('Rule 1: Temporary change.\nRule 2: Keep answers concise.\nRule 3: Cite line numbers.')
    const reverted = await saveRole(originalBody)

    await runTurn(sessionId, 'Turn 2')
    expect(upgradeNotices(sessionId)).toHaveLength(0)

    // Metadata still silently aligns adoptedRoleRev to the reverted revision.
    await expect.poll(async () => (await readMetaJson(team.run.runId)).doc.configs[0].adoptedRoleRev)
      .toBe(reverted.publishedRevision)
  })

  it('recovers full baseRoleRev -> latest delta after compaction evicts team-role-upgrade without duplicate experience recovery', async () => {
    const team = await createTeam('zh')
    const sessionId = team.seats[0].currentSessionId
    const agent = await runTurn(sessionId, 'Turn 1')
    const turn1System = systemPromptOf(lastAgentRequest(sessionId))

    await saveRole('Rule 1: Always check logs.\nRule 2: Compact-proof v2 rule.\nRule 3: Cite line numbers.')
    await runTurn(sessionId, 'Turn 2')
    const firstUpgrade = upgradeNotices(sessionId)[0]
    expect(firstUpgrade).toBeDefined()

    const r3 = await saveMemory('mem-small', 'Small Card', 'When checking logs', 'Compact-proof small v3 body.')
    await runTurn(sessionId, 'Turn 3')
    const secondUpgrade = upgradeNotices(sessionId)[1]
    expect(secondUpgrade).toBeDefined()

    // Evict BOTH earlier team-role-upgrade messages via compaction/summary.
    const shadowed = [firstUpgrade.seq, secondUpgrade.seq]
    agent.session.append('compaction/summary', {
      compactionId: crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId,
      summary: [{ type: 'text', text: 'Compacted earlier turns' }],
      shadowedSeqs: shadowed,
      shadowedRange: { start: shadowed[0], end: shadowed[shadowed.length - 1] },
      shadowedTokenCount: 200,
      provider: 'fixture',
      model: 'fixture',
    })

    await runTurn(sessionId, 'Turn 4 after compaction')
    const notices = upgradeNotices(sessionId)
    expect(notices).toHaveLength(3)
    const recovered = notices[2]
    expect(recovered.data.source.kind === 'team-role-upgrade' && recovered.data.source.revision).toBe(r3.publishedRevision)
    expect(recovered.data.source.kind === 'team-role-upgrade' && recovered.data.source.fromBase).toBe(true)

    const text = noticeText(recovered)
    // Must re-inject BOTH the r1->r2 role.md change AND the r3 memory change from immutable baseRoleRev!
    expect(text).toContain('Compact-proof v2 rule.')
    expect(text).toContain('Compact-proof small v3 body.')
    expect(systemPromptOf(lastAgentRequest(sessionId))).toBe(turn1System)

    // No duplicate team-experience-recovery notice for mem-small that was already re-inlined by team-role-upgrade.
    const expRecovery = agent.session
      .ownEvents()
      .filter(e => e.type === 'user/message' && e.data.source.kind === 'team-experience-recovery')
    expect(expRecovery).toHaveLength(0)
  })

  it('replays cold restart with zero duplicate notices and loads legacy meta-*.json missing baseRoleRev', async () => {
    const team = await createTeam('zh')
    const runId = team.run.runId
    const sessionId = team.seats[0].currentSessionId
    await runTurn(sessionId, 'Turn 1')
    const turn1System = systemPromptOf(lastAgentRequest(sessionId))

    const r2 = await saveRole('Rule 1: Always check logs.\nRule 2: Restart-persisted rule.\nRule 3: Cite line numbers.')
    await runTurn(sessionId, 'Turn 2')
    expect(upgradeNotices(sessionId)).toHaveLength(1)
    await expect.poll(async () => (await readMetaJson(runId)).doc.configs[0].adoptedRoleRev).toBe(r2.publishedRevision)

    // Shut down host completely and rewrite meta.json to legacy shape (no baseRoleRev, adoptedRoleRev kept).
    await ctx.fiber.dispose()
    const { path, doc } = await readMetaJson(runId)
    const legacyBaseRev = doc.generations[0].baseRoleRev
    expect(legacyBaseRev).toBeDefined()
    delete doc.generations[0].baseRoleRev
    doc.generations[0].adoptedRoleRev = legacyBaseRev
    await writeFile(path, JSON.stringify(doc, null, 2))

    // Cold boot on the exact same storage directory.
    await boot()
    await runTurn(sessionId, 'Turn 3 after cold restart')
    // Replay restored team-role-upgrade from JSONL -> ZERO duplicate upgrade notice!
    expect(upgradeNotices(sessionId)).toHaveLength(1)
    // P0 system prompt still matches original baseRoleRev byte-for-byte!
    expect(systemPromptOf(lastAgentRequest(sessionId))).toBe(turn1System)

    // Publishing r3 after restart from legacy meta.json still works seamlessly and preserves baseRoleRev.
    const r3 = await saveRole('Rule 1: Always check logs.\nRule 2: Post-restart r3 rule.\nRule 3: Cite line numbers.')
    await runTurn(sessionId, 'Turn 4 after r3')
    expect(upgradeNotices(sessionId)).toHaveLength(2)
    expect(noticeText(upgradeNotices(sessionId)[1])).toContain('Post-restart r3 rule.')
    expect(systemPromptOf(lastAgentRequest(sessionId))).toBe(turn1System)
    await expect.poll(async () => {
      const updated = (await readMetaJson(runId)).doc
      return { base: updated.generations[0].baseRoleRev, adopted: updated.generations[0].adoptedRoleRev }
    }).toEqual({ base: legacyBaseRev, adopted: r3.publishedRevision })
  })

  it('resetFederatedSeat opens a fresh generation adopting the latest publishedRevision as its new baseRoleRev', async () => {
    const team = await createTeam('zh')
    const runId = team.run.runId
    const gen1Session = team.seats[0].currentSessionId
    await runTurn(gen1Session, 'Gen 1 Turn 1')

    const latest = await saveRole('Rule 1: Always check logs.\nRule 2: Fresh gen2 baseline rule.\nRule 3: Cite line numbers.')
    await runTurn(gen1Session, 'Gen 1 Turn 2')
    expect(upgradeNotices(gen1Session)).toHaveLength(1)

    const reset = await service.resetSeat({
      seatId: 'chief',
      generation: 1,
      handoff: 'Continue from fresh generation.',
    })
    expect(reset.currentGeneration).toBe(2)

    const { doc } = await readMetaJson(runId)
    const gen2 = doc.generations.find((g: { sessionId: string }) => g.sessionId === reset.currentSessionId)
    expect(gen2.baseRoleRev).toBe(latest.publishedRevision)
    expect(gen2.adoptedRoleRev).toBe(latest.publishedRevision)

    // Gen 2 directly starts with latest role.md in P0 and emits ZERO upgrade notice.
    await runTurn(reset.currentSessionId, 'Gen 2 Turn 1')
    expect(systemPromptOf(lastAgentRequest(reset.currentSessionId))).toContain('Fresh gen2 baseline rule.')
    expect(upgradeNotices(reset.currentSessionId)).toHaveLength(0)

    // Verify fingerprint helper matches latest published snapshot cleanly.
    const roles = await service.listRoles()
    const roleStatus = roles.find(r => r.roleId === roleId)!
    expect(roleStatus.publishedRevision).toBe(latest.publishedRevision)
    expect(snapshotContentFingerprint({
      role: { meta: { name: 'Analyst', summary: 'Analyze tasks' }, body: 'Rule 1: Always check logs.\nRule 2: Fresh gen2 baseline rule.\nRule 3: Cite line numbers.' },
      memories: [],
    }).roleHash).toBeTruthy()
  })

  it.each(['zh', 'en'] as const)('emits team-retry-reminder once when CONTEXT_WINDOW_EXCEEDED compaction evicts team-role-upgrade (%s)', async (locale) => {
    const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter')
    const { BasicCompactionEngine } = await import('@deepseek-ai/dsh-compaction-basic')
    await ctx.plugin(TokenMeter)
    await ctx.plugin(BasicCompactionEngine, { auto: true })

    const team = await createTeam(locale)
    const sessionId = team.seats[0].currentSessionId
    const agent = await runTurn(sessionId, 'Turn 1')

    await saveRole('Rule 1: Always check logs.\nRule 2: Overflow retry rule.\nRule 3: Cite line numbers.')
    await runTurn(sessionId, 'Turn 2')
    const upgradeNotice = upgradeNotices(sessionId)[0]
    expect(upgradeNotice).toBeDefined()

    // Trigger real BasicCompactionEngine overflow compaction followed by a transient retry
    // (proving roleUpgradeLost triggers once and never duplicates on subsequent retries).
    ctx.on('agent/request-finish', ({ reason }, next) =>
      reason.kind === 'error' && reason.failure.code === 'FIXTURE_RETRY'
        ? Promise.resolve({ kind: 'retry' as const })
        : next())

    const original = model.stream.bind(model)
    let overflow = true
    let transient = true
    const spy = vi.spyOn(model, 'stream').mockImplementation(async function* (request): AsyncIterable<StreamChunk> {
      if (request.sessionId === sessionId && request.purpose === undefined &&
        (overflow || (transient && request.messages.some(m => m.source?.kind === 'compact-checkpoint')))) {
        const code = overflow ? 'CONTEXT_WINDOW_EXCEEDED' : 'FIXTURE_RETRY'
        if (overflow) overflow = false
        else transient = false
        model.requests.push(request)
        yield { type: 'finish', reason: { kind: 'error', failure: { code, message: 'retry' } } }
        return
      }
      yield* original(request)
    })

    try {
      await runTurn(sessionId, 'Turn 3 triggers overflow')
    } finally {
      spy.mockRestore()
    }

    const retries = model.requests.filter(r =>
      r.sessionId === sessionId && r.purpose === undefined && r.messages.some(m => m.source?.kind === 'compact-checkpoint'))
    expect(retries).toHaveLength(2)
    for (const { messages } of retries) {
      const cues = messages.filter(m => m.source?.kind === 'team-retry-reminder')
      expect(cues).toHaveLength(1)
      expect(JSON.stringify(cues[0].content)).toContain(
        locale === 'en'
          ? 'Your latest role/experience upgrade notice was compacted; follow the updated rules and reload changed role-exp-* cards via skill if needed.'
          : '此前下发的角色与经验热更新通知已被压缩，请遵守最新规则，必要时用 skill 重读已更新的 role-exp-* 经验卡。',
      )
    }

    const retryReminders = agent.session
      .ownEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'team-retry-reminder')
    expect(retryReminders).toHaveLength(1)

    // On the next normal turn, pre-step still performs full base -> latest role upgrade recovery.
    await runTurn(sessionId, 'Turn 4 normal recovery')
    expect(upgradeNotices(sessionId)).toHaveLength(2)
    expect(noticeText(upgradeNotices(sessionId)[1])).toContain('Overflow retry rule.')
  })

  it('defers <role-upgrade-delta> arriving mid-turn (step > 1) and delivers it cleanly at the next turn boundary (step === 1)', async () => {
    const team = await createTeam('zh')
    const sessionId = team.seats[0].currentSessionId
    const baseRev = team.generations[0].adoptedRoleRev

    // Turn 1 has 2 steps: step 1 triggers a tool call, and while Turn 1 is mid-flight
    // (before step 2 runs), a new role revision is published.
    let stepCalls = 0
    const original = model.stream.bind(model)
    let latestRev: number | null = baseRev
    const spy = vi.spyOn(model, 'stream').mockImplementation(async function* (request): AsyncIterable<StreamChunk> {
      if (request.sessionId === sessionId && request.purpose === undefined) {
        stepCalls++
        if (stepCalls === 1) {
          // Publish a role update while the seat is mid-turn (between step 1 and step 2).
          const pub = await saveRole('Rule 1: Always check logs.\nRule 2: Mid-turn deferred rule.\nRule 3: Cite line numbers.')
          latestRev = pub.publishedRevision
        }
      }
      yield* original(request)
    })

    try {
      await runTurn(sessionId, 'Turn 1 multi-step', [
        { name: 'skill', args: { name: roleExperienceSkillName('mem-small') } },
      ])
    } finally {
      spy.mockRestore()
    }

    // Both step 1 and step 2 executed in Turn 1, yet NO <role-upgrade-delta> was injected mid-turn!
    expect(stepCalls).toBe(2)
    expect(upgradeNotices(sessionId)).toHaveLength(0)
    const step2Req = lastAgentRequest(sessionId)
    expect(step2Req.messages.some(m => m.source?.kind === 'team-role-upgrade')).toBe(false)

    // Turn 2 starts at step === 1 -> deferred upgrade delivers cleanly at the turn boundary!
    await runTurn(sessionId, 'Turn 2 after mid-turn edit')
    const notices = upgradeNotices(sessionId)
    expect(notices).toHaveLength(1)
    expect(notices[0].data.source.kind === 'team-role-upgrade' && notices[0].data.source.revision).toBe(latestRev)
    expect(noticeText(notices[0])).toContain('Mid-turn deferred rule.')
  })
})
