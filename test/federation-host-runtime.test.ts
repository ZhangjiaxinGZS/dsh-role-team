import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import Schedule from '@deepseek-ai/dsh-schedule'
import { cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SessionReferences from '@deepseek-ai/dsh-session-reference'
import Registry from '@deepseek-ai/dsh-typert-registry'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import { TYPERT } from '../src/shared/remote.js'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  createUserMessage,
  type StreamChunk,
  type GenerateOptions,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import Permissions from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import Workspace from '@deepseek-ai/dsh-workspace'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Teams from '@deepseek-ai/dsh-agent-team'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ScheduleBindingStore, nativeScheduleAdapter } from '../src/host/federation/schedules.js'
import type { SettlementReport } from '../src/host/federation/settlement.js'
import { federationDigest, rootBinding } from '../src/host/federation/transport.js'
import type { FederationRuntime } from '../src/host/federation/runtime.js'
import type RoleTeam from '../src/host/index.js'
import { scheduleRow, type Timing } from '../src/shared/schedules.js'
import type { LeaderPolicy } from '../src/shared/index.js'
import { runtimeMethods } from '../src/shared/runtime.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'

class Catalog extends Query {
  async searchSessions(): Promise<never> {
    throw new Error('Outside this fixture')
  }
  async searchEvents(): Promise<never> {
    throw new Error('Outside this fixture')
  }
}
// Text-only integration tests do not stage browser uploads.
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
  async listModels(provider: string) {
    return ['fixture', 'authoring'].map((id) => ({ id, name: id, provider }))
  }
  async resolveModel(provider: string, id: string) {
    return {
      id,
      provider,
      name: id,
      reasoning: {
        efforts: [
          {
            id: 'high' as import('@deepseek-ai/dsh-llm/types').LlmReasoningEffortInfo['id'],
            name: 'High',
          },
        ],
      },
    }
  }
  nextTool?: ScriptedCall
  script?: (request: GenerateOptions) => Promise<{
    calls?: ScriptedCall[]; text?: string; reasoning?: string; beforeFinish?: () => Promise<void>
  }>
  hold?: (signal: AbortSignal | undefined) => Promise<void>
  reply = 'ok'
  requests: GenerateOptions[] = []
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    await this.hold?.(request.signal)
    const response = await this.script?.(request)
    const calls = response?.calls ?? (this.nextTool ? [this.nextTool] : [])
    this.nextTool = undefined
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
    const reasoning = response?.reasoning
    if (reasoning !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: reasoning }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } }
    }
    const text = response?.text ?? (reasoning === undefined ? this.reply : '')
    if (text) {
      const index = reasoning === undefined ? 0 : 1
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text }
      yield { type: 'block-end', index, block: { type: 'text', text } }
    }
    await response?.beforeFinish?.()
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
let folder: string,
  cwd: string,
  ctx: Context,
  service: RoleTeam,
  model: Adapter,
  pluginFiber: ReturnType<Context['plugin']>
const roleId = 'reviewer'
const role = (body: string) => serializeMarkdown({ id: roleId, name: 'Reviewer' }, body)
const newTeam = (title: string) => service.createTeam({ title, roleId, workspaceCwd: cwd })
async function boot(withPermissions = false, toolMode: 'native' | 'ptc' = 'native', beforeTeam?: () => void) {
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: join(folder, 'tables') })
  await ctx.plugin(Domain, { backend: 'json' })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: toolMode } })
  if (toolMode === 'ptc') {
    await ctx.plugin(SubprocessLocal)
    await ctx.plugin(SandboxLocal)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.plugin(NodePtcRuntime, {})
  }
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
    plugins: [
      { id: 'fs', name: '@deepseek-ai/dsh-tool-fs' },
      {
        id: 'collaborate',
        name: '@deepseek-ai/dsh-tool-subagent-control',
        config: { interrupt: false },
      },
    ],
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
  if (withPermissions) {
    ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
    ctx.provide('approval', { config: { policy: 'ask' },
      overrideOf: (session: Session) => session.ownEvents().findLast(e => e.type === 'approval/policy')?.data.policy } as never)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.plugin(Permissions, { presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    } })
  }
  model = new Adapter()
  ctx.llm.registerAdapter(['fixture'], model)
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
  await ctx.plugin(Schedule)
  beforeTeam?.()
  await activateRoleTeam()
}
beforeEach(async () => {
  folder = await mkdtemp(join(process.cwd(), 'node_modules', '.runtime-'))
  cwd = join(folder, 'project')
  await mkdir(cwd)
  await boot()
  await service.saveDocument({ roleId, text: role('rule-one'), expectedHash: null })
})
afterEach(async () => {
  await ctx.fiber.dispose()
  await rm(folder, { recursive: true, force: true })
})
async function prompt(id: string, text: string) {
  const result = await ctx.sessionController.resolveAgent(id as SessionId)
  if ('error' in result) throw result.error
  result.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await result.agent.whenIdle()
}
async function activateRoleTeam() {
  pluginFiber = ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(folder, 'roles') })
  await pluginFiber
  service = ctx.roleTeam
}

function org(locale: 'en' | 'zh' = 'en', title = 'Federation', leaderPolicy?: LeaderPolicy, extraWorkers: string[] = []) {
  return service.createFederatedTeam({
    operationId: 'create-org',
    leaderPolicy,
    workspaceCwd: cwd,
    title,
    locale,
    leaderSeatId: 'chief',
    seats: [
      { seatId: 'chief', displayName: 'Chief', roleId, parentSeatId: null },
      { seatId: 'manager', displayName: 'Manager', roleId, parentSeatId: 'chief', brief: 'handoff notes' },
      { seatId: 'worker', displayName: 'Worker', roleId: null, parentSeatId: 'manager' },
      { seatId: 'sibling', displayName: 'Sibling', roleId: null, parentSeatId: 'manager' },
      ...extraWorkers.map(seatId => ({ seatId, displayName: seatId, roleId: null, parentSeatId: 'manager' })),
    ],
  })
}
it('browses existing workspaces and visible directories while protecting plugin storage', async () => {
  await ctx.workspaceRegistry.create(cwd)
  const stale = join(folder, 'stale')
  await mkdir(stale)
  await ctx.workspaceRegistry.create(stale)
  await rm(stale, { recursive: true })
  await mkdir(join(folder, 'teams'), { recursive: true })
  await mkdir(join(folder, '.hidden'))
  await symlink(join(folder, 'roles'), join(folder, 'alias'))
  await symlink(stale, join(folder, 'dangling'))
  await writeFile(join(cwd, 'readme.txt'), '')
  await mkdir(join(cwd, 'teams')) // A project folder with the same name is selectable.
  const project = await realpath(cwd)
  const listing = await service.browseDirectories({})
  expect(listing).toMatchObject({ current: project, workspaces: [project], directories: [{ name: 'teams', path: join(project, 'teams') }] })
  const parent = await service.browseDirectories({ path: listing.parent! })
  expect(parent.directories.map(d => d.name)).toContain('project')
  for (const privateName of ['roles', 'teams', 'federation', '.hidden', 'alias', 'dangling'])
    expect(parent.directories.map(d => d.name)).not.toContain(privateName)
  const home = await realpath(homedir())
  for (const requested of [stale, join(folder, 'alias', roleId), join(cwd, 'readme.txt')])
    expect((await service.browseDirectories({ path: requested })).current).toBe(home)
  await Promise.all(Array.from({ length: 201 }, (_, n) => mkdir(join(cwd, 'item-' + String(n).padStart(3, '0')))))
  const capped = await service.browseDirectories({ path: cwd })
  expect(capped.directories).toHaveLength(200)
  expect(capped.directories.at(-1)?.name).toBe('item-199')
})

it('creates ordinary roots silently alongside a native team and projects only neighbors', async () => {
  const native = await newTeam('Legacy'),
    t = await org(),
    runId = t.run.runId
  expect(model.requests).toHaveLength(0)
  const leader = t.seats.find((s) => s.seatId === 'chief')!.currentSessionId
  const ws = await ctx.workspaceRegistry.resolveByPath(cwd)
  expect(ws?.sessionIds).toEqual(expect.arrayContaining([native.run.rootSessionId, leader]))
  for (const s of t.seats) {
    expect(s.currentSessionId).toMatch(/^rt-root-/)
    const a = ctx.agents.get(s.currentSessionId as SessionId)!
    expect(a.session.header.origin).toBeUndefined()
    if (s.seatId !== 'chief') expect(ws?.sessionIds).not.toContain(s.currentSessionId)
    const roster = await service.teamMentionRoster({ sessionId: s.currentSessionId })
    const expected =
      s.seatId === 'chief'
        ? ['manager']
        : s.seatId === 'manager'
          ? ['chief', 'worker', 'sibling']
          : ['manager', s.seatId === 'worker' ? 'sibling' : 'worker']
    expect(roster?.members.map((m) => m.seatId).sort()).toEqual(expected.sort())
  }
  expect(await service.listTeams({ includeMemberCounts: true })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ engine: 'native-tree-v1' }),
      expect.objectContaining({ engine: 'federated-roots-v1', memberCount: 4 }),
    ]),
  )
  runtimeMethods.getTeam[1].parse(await service.getTeam({ runId }))
  runtimeMethods.getFederatedTeam[1].parse(t)
  expect((await org()).generations).toEqual(t.generations)
})
it('delivers role-specific policy and exposes only neighboring role duties', async () => {
  const managerDuty = 'Audit payments at month end.'
  const workerDuty = 'Review private variance reports.'
  for (const [id, summary] of [['auditor', managerDuty], ['analyst', workerDuty]]) {
    const saved = await service.saveDocument({ roleId: id, expectedHash: null,
      text: serializeMarkdown({ id, name: id, summary }, 'Role instructions.') })
    expect(saved.ok).toBe(true)
  }
  const team = await service.createFederatedTeam({
    operationId: 'policy-neighborhood', workspaceCwd: cwd, title: 'Duties', locale: 'en', leaderSeatId: 'chief',
    seats: [
      { seatId: 'chief', displayName: 'Chief', parentSeatId: null, roleId },
      { seatId: 'manager', displayName: 'Manager', parentSeatId: 'chief', roleId: 'auditor' },
      { seatId: 'worker', displayName: 'Analyst', parentSeatId: 'manager', roleId: 'analyst' },
    ],
  })
  const { runId } = team.run
  const seat = (name: string) => ctx.agents.get(team.seats.find(s => s.seatId === name)!.currentSessionId as SessionId)!
  const chief = seat('chief'), manager = seat('manager'), worker = seat('worker')
  const notices = (agent: typeof chief, kind: 'team-policy' | 'team-topology') => agent.session.ownEvents()
    .filter(e => e.type === 'user/message').filter(e => e.data.source.kind === kind)
    .map(e => e.data.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n'))
  for (const agent of [chief, manager, worker]) {
    await prompt(agent.id, 'Check the next handoff.')
    const result = await hostTool(agent, { name: 'list_agents' })
    expect(result.isError).toBeFalsy()
    const roster = JSON.stringify(result.value)
    const topology = notices(agent, 'team-topology').at(-1)
    for (const projection of [topology, roster]) {
      expect(projection).toContain(agent === manager ? workerDuty : managerDuty)
      if (agent === chief) {
        expect(projection).not.toContain(workerDuty)
        expect(projection).not.toContain('"seatId":"worker"')
      }
    }
    const policy = notices(agent, 'team-policy').at(-1)
    expect(policy).toContain('unconfirmed')
    expect(policy).toContain('do not send routine mid-task progress updates')
    expect(policy).not.toContain('final: false')
    if (agent === chief) {
      expect(policy).toMatch(/<team-leader-policy\b/)
      expect(policy).toContain('mode="delegate"')
      expect(policy).toContain('update_team_charter')
      expect(policy).not.toContain('update_scoped_brief')
      expect(policy).toContain('end your turn')
    } else if (agent === manager) {
      expect(policy).toMatch(/<group-supervisor-policy\b/)
      expect(policy).toContain('update_scoped_brief')
      expect(policy).toContain('end your turn')
      expect(policy).not.toMatch(/<team-leader-policy\b|update_team_charter/)
    } else {
      expect(policy).toMatch(/<team-member-policy\b/)
      expect(policy).toContain('Follow your direct supervisor’s assignments and brief')
      expect(policy).not.toMatch(/<group-supervisor-policy\b|<team-leader-policy\b|update_scoped_brief|update_team_charter/)
    }
  }
  const prefix = () => {
    const system = model.requests.findLast(r => r.sessionId === chief.id)!.messages[0]
    expect(system.role).toBe('system')
    return JSON.stringify(system)
  }
  const initial = prefix()
  for (const policy of [{ mode: 'balanced' }, { mode: 'custom', customText: 'Route release work to the editor.' }] as const) {
    expect(await service.updateLeaderPolicy({ runId, policy })).toMatchObject({ runId, leaderPolicy: policy })
    await prompt(chief.id, 'Review the current policy.')
    const latest = notices(chief, 'team-policy').at(-1)
    expect(latest).toContain('mode="' + policy.mode + '"')
    expect(latest).toContain(policy.mode === 'custom' ? policy.customText : 'unconfirmed')
    expect(prefix()).toBe(initial)
  }
})

it('validates the initial policy, persists edits across host restarts, and leaves cold seats idle', async () => {
  const custom = { mode: 'custom', customText: 'Ask the reviewing seat first.' } as const
  await expect(org('en', 'Initial policy', { mode: 'custom', customText: '  ' })).rejects.toThrow(/Custom policy/)
  const team = await org('en', 'Initial policy', { mode: 'balanced' })
  const { runId } = team.run
  expect(team.meta).toMatchObject({ leaderPolicy: { mode: 'balanced' } })
  const chief = team.seats.find(s => s.seatId === 'chief')!
  await prompt(chief.currentSessionId, 'First turn')
  expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('Collaborate freely')
  await ctx.fiber.dispose()
  await boot()
  expect(ctx.agents.list()).toHaveLength(0)
  const resolve = vi.spyOn(ctx.sessionController, 'resolveAgent')
  expect((await service.getTeam({ runId })).run.leaderPolicy).toEqual({ mode: 'balanced' })
  await expect(service.updateLeaderPolicy({ runId, policy: { mode: 'custom', customText: '  ' } })).rejects.toThrow(/Custom policy/)
  expect(await service.updateLeaderPolicy({ runId, policy: custom })).toMatchObject({ runId, leaderPolicy: custom })
  expect(resolve).not.toHaveBeenCalled()
  expect(ctx.agents.list()).toHaveLength(0)
  expect(model.requests).toHaveLength(0)

  await ctx.fiber.dispose()
  await boot()
  expect((await service.getFederatedTeam({ runId })).meta).toMatchObject({ leaderPolicy: custom })
  expect(await service.listTeams({})).toContainEqual(expect.objectContaining({ runId, leaderPolicy: custom }))
  expect(ctx.agents.list()).toHaveLength(0)
  await prompt(chief.currentSessionId, 'Use the saved policy')
  expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain(custom.customText)
  await service.archiveTeam({ runId })
  await expect(service.updateLeaderPolicy({ runId, policy: { mode: 'balanced' } })).rejects.toThrow(/archived/i)
})
it('defaults all new seats to full access and syncs cold and live seats on leader changes only', async () => {
  await ctx.fiber.dispose()
  await boot(true)
  const role = await service.createRole({ name: 'Permission fixture', defaultPermission: 'workspace-write' })
  if (!role.ok) throw new Error('Expected a published role')
  const root = { seatId: 'lead', displayName: 'Lead', roleId: role.status.roleId, parentSeatId: null }
  const team = await service.createFederatedTeam({
    operationId: 'create-permissions', workspaceCwd: cwd, title: 'Permission fixture', leaderSeatId: 'lead',
    seats: [
      root,
      { ...root, seatId: 'staff', displayName: 'Staff', parentSeatId: 'lead' },
      { ...root, seatId: 'cold', displayName: 'Cold', parentSeatId: 'staff' },
    ],
  })
  const { runId, topologyRevision } = team.run
  const id = (seatId: string, seats = team.seats) => seats.find(s => s.seatId === seatId)!.currentSessionId as SessionId
  const session = (seatId: string, seats = team.seats) => ctx.agents.get(id(seatId, seats))!.session
  const preset = (seatId: string, seats = team.seats) => ctx.permissionPresets.current(session(seatId, seats))
  const open = async (seatId: string) => {
    const result = await ctx.sessionController.resolveAgent(id(seatId))
    if ('error' in result) throw result.error
  }
  const choose = (seatId: string, preset: string) => ctx.permissionPresets.set(session(seatId), preset)
  const metadata = async () => JSON.parse(await readFile(join(folder, 'federation', 'meta-' + runId + '.json'), 'utf8'))
  for (const seatId of ['lead', 'staff', 'cold']) expect(preset(seatId)).toBe('danger-full-access')
  expect(team.meta).not.toHaveProperty('permissionPreset')
  expect((await metadata()).meta).toMatchObject({ permissionPreset: 'danger-full-access', permissionSyncRev: 1 })

  await ctx.fiber.dispose()
  await boot(true)
  await open('lead')
  await open('staff')
  choose('lead', 'workspace-write')
  await vi.waitFor(() => expect(preset('staff')).toBe('workspace-write'))
  expect(ctx.agents.get(id('cold'))).toBeUndefined()
  await open('cold')
  expect(preset('cold')).toBe('workspace-write')
  await vi.waitFor(async () => {
    const doc = await metadata()
    expect(doc.meta).toMatchObject({ permissionPreset: 'workspace-write', permissionSyncRev: 2 })
    expect(doc.configs.map((c: { permissionSyncRev: number }) => c.permissionSyncRev)).toEqual([2, 2, 2])
  })

  choose('staff', 'read-only')
  expect(preset('staff')).toBe('read-only')
  await ctx.fiber.dispose()
  await boot(true)
  // The independent choice is already durable when the member opens before the leader.
  await open('staff')
  expect(preset('staff')).toBe('read-only')
  await open('lead')
  await open('cold')
  expect(preset('lead')).toBe('workspace-write')
  expect(preset('cold')).toBe('workspace-write')
  choose('lead', 'danger-full-access')
  await vi.waitFor(() => {
    expect(preset('staff')).toBe('danger-full-access')
    expect(preset('cold')).toBe('danger-full-access')
  })

  choose('staff', 'read-only')
  const promoted = await service.commitTeamReorg({
    runId, expectedTopologyRevision: topologyRevision, operationId: 'promote-staff',
    draft: { leaderSeatId: 'staff' },
  })
  expect(preset('staff')).toBe('read-only')
  expect(preset('lead')).toBe('danger-full-access')
  expect(preset('cold')).toBe('danger-full-access')

  const added = await service.commitTeamReorg({
    runId, expectedTopologyRevision: promoted.run.topologyRevision, operationId: 'add-after-promotion',
    draft: { leaderSeatId: 'staff', seats: [...promoted.seats.map(({ status: _, tenure: __, updatedAt: ___, ...node }) => node),
      { ...root, seatId: 'new', displayName: 'New', parentSeatId: 'staff', runId, currentSessionId: 'new', currentGeneration: 1 }],
    },
  })
  expect(preset('new', added.seats)).toBe('read-only')
  expect((await metadata()).meta.permissionSyncRev).toBe(3)

  choose('staff', 'workspace-write')
  await vi.waitFor(() => {
    expect(preset('lead')).toBe('workspace-write')
    expect(preset('cold')).toBe('workspace-write')
    expect(preset('new', added.seats)).toBe('workspace-write')
  })
  await vi.waitFor(async () => expect((await metadata()).meta).toMatchObject({ permissionPreset: 'workspace-write', permissionSyncRev: 4 }))

  await ctx.fiber.dispose()
  await boot(true)
  await open('staff')
  await open('lead')
  session('staff').append('approval/policy', { policy: 'never' })
  await vi.waitFor(() => expect(preset('lead')).toBe('custom'))
  session('staff').append('sandbox/mode', { mode: 'read-only' })
  await vi.waitFor(() => expect(ctx.sandboxPolicy.resolve({ session: session('lead') }).mode).toBe('read-only'))
  await vi.waitFor(async () => expect((await metadata()).meta).toMatchObject({
    permissionPreset: 'custom', permissionSyncRev: 6, customPermission: { sandbox: 'read-only', approval: 'never' },
  }))
  expect(ctx.agents.get(id('cold'))).toBeUndefined()
  await ctx.fiber.dispose()
  await boot(true)
  await open('cold')
  expect(ctx.agents.get(id('staff'))).toBeUndefined()
  expect(preset('cold')).toBe('custom')
  expect(ctx.sandboxPolicy.resolve({ session: session('cold') }).mode).toBe('read-only')
  expect(ctx.approval.overrideOf(session('cold'))).toBe('never')
})

it('resolves historical sender labels after moving across groups and removing the sender', async () => {
  const team = await org()
  const { runId } = team.run
  const senderId = team.seats.find(s => s.seatId === 'sibling')!.currentSessionId
  const sessionId = team.seats.find(s => s.seatId === 'worker')!.currentSessionId
  const sender = () => service.teamMessageSender({ sessionId, senderId })
  expect(await sender()).toEqual({ name: 'Sibling', fromParent: false })
  const seats = team.seats.map(({ status: _, tenure: __, updatedAt: ___, ...node }) => node)
  const moved = await service.commitTeamReorg({
    runId, expectedTopologyRevision: team.run.topologyRevision, operationId: 'move-sender',
    draft: { leaderSeatId: 'chief', seats: seats.map(s => s.seatId === 'sibling' ? { ...s, parentSeatId: 'chief' } : s) },
  })
  expect((await service.teamMentionRoster({ sessionId }))?.members.map(m => m.seatId)).not.toContain('sibling')
  expect(await sender()).toEqual({ name: 'Sibling', fromParent: false })
  await service.commitTeamReorg({
    runId, expectedTopologyRevision: moved.run.topologyRevision, operationId: 'archive-sender',
    draft: { leaderSeatId: 'chief', seats: seats.filter(s => s.seatId !== 'sibling') },
  })
  expect(await sender()).toEqual({ name: 'Sibling', fromParent: false })
  expect(await service.teamMessageSender({ sessionId, senderId: 'foreign-session' })).toBeNull()
})

it('persists native manual model selection and recovers it from the session after a stale metadata restart', async () => {
  const initial = { provider: 'fixture', model: 'fixture' }
  const selected = { provider: 'fixture', model: 'authoring', reasoningEffort: 'high' }
  const { run, seats } = await service.createFederatedTeam({
    operationId: 'create-model', workspaceCwd: cwd, title: 'Model fixture', leaderSeatId: 'lead',
    seats: [{ seatId: 'lead', displayName: 'Lead', parentSeatId: null, roleId, model: initial }],
  })
  const id = seats[0].currentSessionId as SessionId
  expect(ctx.agents.get(id)?.model.current()).toEqual(initial)
  await ctx.sessionController.selectModel({ sessionId: id, ...selected })
  await vi.waitFor(async () => {
    expect((await service.getTeam({ runId: run.runId })).seats[0].selection).toEqual(selected)
  })
  await prompt(id, 'Use the manually selected model')
  await ctx.fiber.dispose()

  const metadataPath = join(folder, 'federation', 'meta-' + run.runId + '.json')
  const stale = JSON.parse(await readFile(metadataPath, 'utf8'))
  stale.configs[0].model = initial
  await writeFile(metadataPath, JSON.stringify(stale))
  await boot()
  const resolved = await ctx.sessionController.resolveAgent(id)
  if ('error' in resolved) throw resolved.error
  expect(resolved.agent.model.current()).toEqual(selected)
  expect((await service.getTeam({ runId: run.runId })).seats[0].selection).toEqual(selected)
  await prompt(id, 'Keep the same model after restart')
  expect(model.requests.at(-1)?.model).toBe(selected.model)
})

it('publishes readable native session titles on creation, renames, leadership transfer and undo', async () => {
  const team = await org('zh', '沙盒多层实战队')
  const runId = team.run.runId
  const title = async (seatId: string) => {
    const seat = team.seats.find(s => s.seatId === seatId)!
    return (await ctx.sessionQuery.readTitle(seat.currentSessionId as SessionId))?.title
  }
  expect(await title('chief')).toBe('团队 · 沙盒多层实战队')
  expect(await title('manager')).toBe('Manager · 沙盒多层实战队')
  expect(await title('worker')).toBe('Worker · 沙盒多层实战队')

  const renamed = await service.commitTeamReorg({
    runId,
    expectedTopologyRevision: team.run.topologyRevision,
    operationId: 'rename-manager',
    draft: {
      leaderSeatId: 'chief',
      seats: team.seats.map(({ seatId, displayName, parentSeatId, roleId, currentSessionId, currentGeneration }) => ({
        runId, seatId, parentSeatId, roleId, currentSessionId, currentGeneration,
        displayName: seatId === 'manager' ? '前端主管' : displayName,
      })),
    },
  })
  expect(await title('manager')).toBe('前端主管 · 沙盒多层实战队')
  await service.renameTeam({ runId, title: '新项目' })
  expect(await title('manager')).toBe('前端主管 · 新项目')
  expect(await title('chief')).toBe('团队 · 新项目')
  expect(await title('sibling')).toBe('Sibling · 新项目')

  await service.commitTeamReorg({
    runId, expectedTopologyRevision: renamed.run.topologyRevision, operationId: 'swap-title',
    draft: { leaderSeatId: 'manager' },
  })
  expect(await title('manager')).toBe('团队 · 新项目')
  expect(await title('chief')).toBe('Chief · 新项目')
  await service.undoTeamReorg({ runId, operationId: 'swap-title' })
  expect(await title('chief')).toBe('团队 · 新项目')
  expect(await title('manager')).toBe('前端主管 · 新项目')
  expect(model.requests).toHaveLength(0)
})
it('saves and clears a shared charter with CAS and rejects charter writes in a one-seat team', async () => {
  const { run: { runId } } = await org()
  const change = (text: string, expectedHash: string | null) => service.saveTeamCharter({ runId, text, expectedHash })
  const saved = await change('Shared milestone', null)
  expect(saved).toMatchObject({ ok: true, charter: { revision: 1, text: 'Shared milestone' } })
  expect((await service.getFederatedTeam({ runId })).charter).toEqual(saved.charter)
  expect(await change('Late edit', null)).toMatchObject({ ok: false, error: 'BRIEF_CONFLICT' })
  await expect(change('字'.repeat(901), saved.charter!.hash)).rejects.toThrow()
  expect(await change('', saved.charter!.hash)).toEqual({ ok: true, charter: null })
  const solo = await service.createFederatedTeam({ operationId: 'solo', title: 'Solo', workspaceCwd: cwd, leaderSeatId: 'only',
    seats: [{ seatId: 'only', displayName: 'Solo', parentSeatId: null, roleId }] })
  expect(await service.saveTeamCharter({ runId: solo.run.runId, text: 'No children', expectedHash: null }))
    .toEqual({ ok: false, error: 'CHARTER_REQUIRES_MEMBERS' })
  const agent = ctx.agents.get(solo.seats[0].currentSessionId as SessionId)!
  const { results } = await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name: 'update_team_charter', arguments: '{"text":"Denied"}' }] })
  expect(results[0].result.isError).toBe(true)
  expect(ctx.tools.get('update_scoped_brief', agent)).toBeUndefined()
  await prompt(agent.id, 'Check solo notices')
  expect(agent.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-policy')).toEqual([])
  expect(agent.session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'team-charter')).toEqual([])
})

it('lets each seat manage its own schedules and applies a leadership transfer to the same mounted tools', async () => {
  const team = await org(), runId = team.run.runId
  const call = (seatId: string, name: string, args: Record<string, unknown> = {}) =>
    hostTool(hostAgent(team, seatId), { name, args })
  const success = async (seatId: string, name: string, args: Record<string, unknown> = {}) => {
    const result = await call(seatId, name, args)
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    return result.value
  }
  const list = (seatId: string) => success(seatId, 'team_schedule_list')
  const timing = { kind: 'every', every_seconds: 86400 }
  const create = async (seatId: string, title: string, scope?: 'team' | 'seat') =>
    scheduleRow.parse(await success(seatId, 'team_schedule_create', { ...timing, title, prompt: title, scope }))
  const standup = await create('chief', 'Team standup')
  const personal = await create('chief', 'Weekly review', 'seat')
  const member = await create('worker', 'Daily tests')
  const details = await service.getFederatedTeam({ runId })
  expect(details.schedules).toHaveLength(3)
  for (const [task, ownerSeatId, scope] of [[standup, 'chief', 'team'], [personal, 'chief', 'seat'], [member, 'worker', 'seat']] as const) {
    expect(details.schedules).toContainEqual(expect.objectContaining({ scheduleId: task.id, ownerSeatId, scope }))
  }
  const listed = (task: typeof member, scope: 'team' | 'seat') => ({
    id: task.id, title: task.title, prompt: task.prompt, timing, scope, status: 'active',
    updatedAt: task.updatedAt, nextRunAt: task.scheduledAt, bindingRevision: 1, reportToParent: false,
  })
  expect(await list('chief')).toEqual({ schedules: expect.arrayContaining([listed(standup, 'team'), listed(personal, 'seat')]) })
  expect(JSON.stringify(await list('chief'))).not.toContain(member.id)
  expect(await list('worker')).toEqual({ schedules: [listed(member, 'seat')] })
  expect(await list('sibling')).toEqual({ schedules: [] })
  for (const seatId of ['manager', 'worker']) {
    const denied = await call(seatId, 'team_schedule_create', { ...timing, title: 'Unauthorized', prompt: 'Test', scope: 'team' })
    expect(JSON.stringify(denied.content)).toMatch(/only the team leader/i)
  }
  for (const [seat, id] of [['chief', member.id], ['worker', standup.id], ['sibling', member.id]]) {
    const denied = await call(seat, 'team_schedule_change', { id, action: 'delete' })
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied.content)).toContain('ADDRESS_UNAVAILABLE')
  }
  await success('worker', 'team_schedule_change', { id: member.id, action: 'update', title: 'Updated member task', reportToParent: true })
  expect(await list('worker')).toMatchObject({ schedules: [{ id: member.id, reportToParent: true }] })
  await success('worker', 'team_schedule_change', { id: member.id, action: 'update', reportToParent: false })
  const conflict = await call('worker', 'team_schedule_change', { id: member.id, action: 'pause', expectedUpdatedAt: 'stale' })
  expect(JSON.stringify(conflict.content)).toContain('schedule_conflict')
  await success('chief', 'team_schedule_change', { id: standup.id, action: 'pause', expectedUpdatedAt: standup.updatedAt })

  const draft = { leaderSeatId: 'manager' }
  const preview = await service.previewTeamReorg({ runId, draft })
  // Submit both tools while the transfer holds the run lock, before it publishes the new owner.
  const catalog = ctx.schedule.catalog.bind(ctx.schedule)
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  vi.spyOn(ctx.schedule, 'catalog').mockImplementationOnce(async () => {
    entered.resolve()
    await resume.promise
    return catalog()
  })
  const transfer = service.commitTeamReorg({ runId, draft, operationId: 'seat-tool-transfer', expectedTopologyRevision: preview.revision })
  await entered.promise
  const chief = ctx.agents.get(team.seats.find(s => s.seatId === 'chief')!.currentSessionId as SessionId)!
  const createTool = vi.spyOn(ctx.tools.get('team_schedule_create', chief)!, 'execute')
  const changeTool = vi.spyOn(ctx.tools.get('team_schedule_change', chief)!, 'execute')
  const pendingCreate = call('chief', 'team_schedule_create', { ...timing, title: 'Late', prompt: 'Late', scope: 'team' })
  const pendingDelete = call('chief', 'team_schedule_change', { id: standup.id, action: 'delete' })
  try {
    await vi.waitFor(() => {
      expect(createTool).toHaveBeenCalled()
      expect(changeTool).toHaveBeenCalled()
    })
  } finally { resume.resolve() }
  const [, lateCreate, lateDelete] = await Promise.all([transfer, pendingCreate, pendingDelete])
  expect(JSON.stringify(lateCreate.content)).toMatch(/only the team leader/i)
  expect(JSON.stringify(lateDelete.content)).toContain('ADDRESS_UNAVAILABLE')
  expect(await list('manager')).toMatchObject({ schedules: [{ id: standup.id, status: 'paused', scope: 'team', bindingRevision: 2 }] })
  expect(await list('chief')).toEqual({ schedules: [listed(personal, 'seat')] })
  expect(await list('worker')).toMatchObject({ schedules: [{ id: member.id, scope: 'seat', title: 'Updated member task' }] })
  expect(JSON.stringify((await call('chief', 'team_schedule_change', { id: standup.id, action: 'resume' })).content)).toContain('ADDRESS_UNAVAILABLE')
  await success('manager', 'team_schedule_change', { id: standup.id, action: 'resume' })
  await success('worker', 'team_schedule_change', { id: member.id, action: 'run' })
  const worker = team.seats.find(s => s.seatId === 'worker')!
  await vi.waitFor(async () => expect((await service.teamScheduleHistory({ runId, id: member.id })).records)
    .toContainEqual(expect.objectContaining({ prompt: member.prompt })))
  await ctx.agents.get(worker.currentSessionId as SessionId)!.whenIdle()
  await success('worker', 'team_schedule_change', { id: member.id, action: 'delete' })
  expect(await list('worker')).toEqual({ schedules: [] })
})

it('infers schedule scope, moves team work on transfer, and keeps seat work bound to its owner', async () => {
  const team = await org(), runId = team.run.runId
  const create = (title: string, ownerSeatId?: string) => service.createTeamSchedule({
    runId, title, prompt: 'Check progress', timing: { kind: 'every', every_seconds: 86400 }, ownerSeatId,
  })
  const teamWork = await create('每日站会')
  const seatWork = await create('frontend overdue items')
  const managerWork = await create('Weekly summary', 'manager')
  const paused = await create('Daily summary')
  await service.changeTeamSchedule({ runId, id: paused.id, action: 'pause', expectedUpdatedAt: paused.updatedAt })
  const detail = await service.getFederatedTeam({ runId })
  const row = (d: typeof detail, id: string) => d.schedules.find(b => b.scheduleId === id)!
  expect(row(detail, seatWork.id)).toMatchObject({ scope: 'seat', ownerSeatId: 'chief' })
  expect(row(detail, managerWork.id)).toMatchObject({ scope: 'seat', ownerSeatId: 'manager' })
  expect(row(detail, teamWork.id)).toMatchObject({ scope: 'team', ownerSeatId: 'chief' })
  const change = { scheduleId: teamWork.id, fromSeatId: 'chief', toSeatId: 'worker', expectedBindingRevision: 1 }
  await expect(service.moveTeamAttachment({ runId, kind: 'schedule', operationId: 'bad-move', change }))
    .rejects.toThrow('TEAM_SCHEDULE_LEADER_ONLY')
  const draft = { leaderSeatId: 'manager' }
  const preview = await service.previewTeamReorg({ runId, draft })
  expect(preview.schedules.map(b => b.scheduleId).sort()).toEqual([teamWork.id, paused.id].sort())
  const moved = await service.commitTeamReorg({ runId, draft, operationId: 'auto-transfer',
    expectedTopologyRevision: preview.revision, transferLeaderSchedules: false })
  for (const id of [teamWork.id, paused.id]) expect(row(moved, id)).toMatchObject({ ownerSeatId: 'manager', scope: 'team' })
  expect(row(moved, paused.id).status).toBe('paused')
  expect(row(moved, seatWork.id)).toMatchObject({ ownerSeatId: 'chief', scope: 'seat', bindingRevision: 1 })
  const reassign = { runId, scheduleId: managerWork.id, scope: 'seat' as const, ownerSeatId: 'worker', reportToParent: true }
  const changed = await service.updateTeamScheduleScope(reassign)
  expect(row(changed, managerWork.id)).toMatchObject({ ownerSeatId: 'worker', reportToParent: true,
    targetSessionId: team.seats.find(s => s.seatId === 'worker')!.currentSessionId })
  expect(row(await service.updateTeamScheduleScope(reassign), managerWork.id)).toEqual(row(changed, managerWork.id))
  const back = await service.updateTeamScheduleScope({ ...reassign, scope: 'team' })
  expect(row(back, managerWork.id)).toMatchObject({ ownerSeatId: 'manager', scope: 'team',
    targetSessionId: team.seats.find(s => s.seatId === 'manager')!.currentSessionId })
  const undone = await service.undoTeamReorg({ runId, operationId: 'auto-transfer' })
  expect(row(undone, managerWork.id)).toMatchObject({ ownerSeatId: 'chief', scope: 'team' })
})

it('resumes a scope change after a lost native acknowledgement and preserves occurrence ownership', async () => {
  const team = await org(), runId = team.run.runId
  const native = nativeScheduleAdapter(ctx)
  const store = new ScheduleBindingStore(join(folder, 'federation'), native, (_, id) => team.seats.find(s => s.seatId === id))
  const schedule = await service.createTeamSchedule({ runId, title: 'Daily report', prompt: 'Check', timing: { kind: 'after', after_seconds: 86400 } })
  const input = { runId, scheduleId: schedule.id, targetSeatId: 'worker', scope: 'seat' as const, operationId: 'retry-scope',
    teamBusy: false, expectedBindingRevision: 1 }
  await expect(store.setScope({ ...input, expectedBindingRevision: 0 })).rejects.toThrow('Binding revision conflict')
  const noop = { ...input, operationId: 'already-team', scope: 'team' as const, targetSeatId: 'chief' }
  await store.setScope(noop)
  const edit = native.editTarget.bind(native)
  const writes = vi.spyOn(native, 'editTarget').mockImplementationOnce(async (...args) => {
    await edit(...args)
    throw new Error('lost acknowledgement')
  })
  await expect(store.setScope(input)).rejects.toThrow('lost acknowledgement')
  const worker = team.seats.find(s => s.seatId === 'worker')!
  const receipt = await store.recordOccurrence({ runId, scheduleId: schedule.id, occurrenceId: 'late',
    targetSessionId: worker.currentSessionId, bindingRevision: 2 })
  expect(receipt).toMatchObject({ scope: 'seat', ownerSeatId: 'worker' })
  const binding = await store.setScope(input)
  expect(binding).toMatchObject({ bindingRevision: 2, scope: 'seat' })
  expect(await store.setScope(input)).toEqual(binding)
  expect(await store.setScope(noop)).toMatchObject({ scope: 'team', bindingRevision: 1 })
  expect(await store.list(runId)).toEqual([binding])
  expect(writes).toHaveBeenCalledTimes(1)
})

it('renders Chinese schedule previews for every supported timing kind from the native catalog', async () => {
  const { run: { runId } } = await org('zh')
  const clock = { time: '08:30', time_zone: 'Asia/Shanghai' }
  const at = new Date(Date.now() + 86400000).toISOString()
  const rule = 'DTSTART:20260101T083000Z\nRRULE:FREQ=DAILY'
  const cases: [Timing, RegExp][] = [
    [{ kind: 'daily', daily: clock }, /每天.*08:30.*Asia\/Shanghai/],
    [{ kind: 'weekly', weekly: { ...clock, weekdays: [1, 7] } }, /每周.*周一.*周日.*08:30.*Asia\/Shanghai/],
    [{ kind: 'every', every_seconds: 3600 }, /每隔.*1.*小时/],
    [{ kind: 'after', after_seconds: 120 }, /2.*分钟后/],
    [{ kind: 'at', at }, /执行时间/],
    [{ kind: 'cron', cron: { expression: '0 8 * * *', time_zone: 'UTC' } }, /Cron 表达式.*0 8.*UTC/],
    [{ kind: 'rrule', rrule: rule }, /重复规则[\s\S]*FREQ=DAILY/],
  ]
  for (const [timing] of cases)
    await service.createTeamSchedule({ runId, title: timing.kind, prompt: '提醒 ' + timing.kind, timing })
  const catalog = vi.spyOn(ctx.schedule, 'catalog')
  const detail = runtimeMethods.getFederatedTeam[1].parse(await service.getFederatedTeam({ runId }))
  expect(catalog).toHaveBeenCalledTimes(1)
  for (const [timing, expected] of cases)
    expect(detail.schedules.find(s => s.title === timing.kind)).toMatchObject({
      prompt: '提醒 ' + timing.kind, timingSummary: expect.stringMatching(expected),
    })
})
it('preserves sessions on transfer, retargets schedules before archive/reset and restores after reload', async () => {
  const t = await org(),
    runId = t.run.runId
  const old = t.seats.find((s) => s.seatId === 'chief')!,
    next = t.seats.find((s) => s.seatId === 'manager')!
  const task = await service.createTeamSchedule({
    runId,
    title: 'Future',
    prompt: 'check',
    timing: { kind: 'after', after_seconds: 86400 },
  })
  const detail = await service.getFederatedTeam({ runId })
  expect(runtimeMethods.getFederatedTeam[1].parse(detail).schedules).toMatchObject([
    { scheduleId: task.id, title: 'Future', prompt: 'check', timingSummary: 'After 24 hours' },
  ])
  await prompt(old.currentSessionId, 'decision before leadership transfer')
  const oldSession = ctx.agents.get(old.currentSessionId as SessionId)!.session
  const history = oldSession.ownEvents().map((e) => e.seq)
  const requests = model.requests.length
  const moved = await service.commitTeamReorg({
    runId,
    operationId: 'swap',
    expectedTopologyRevision: t.run.topologyRevision,
    draft: { leaderSeatId: 'manager' },
    transferLeaderSchedules: true,
  })
  expect(moved.seats.map((s) => s.currentSessionId).sort()).toEqual(t.seats.map((s) => s.currentSessionId).sort())
  expect(moved.schedules[0]).toMatchObject({ scheduleId: task.id, targetSessionId: next.currentSessionId })
  const ws = await ctx.workspaceRegistry.resolveByPath(cwd)
  expect(ws?.sessionIds).toEqual([next.currentSessionId])
  const leaf = moved.seats.find((s) => s.seatId === 'worker')!
  // Promoted manager's old group brief is automatically archived (preserved) on leader transfer.
  expect(moved.briefs.find((row) => row.briefId === t.briefs[0].briefId)?.archived).toBe(true)
  const b = t.briefs[0]
  await expect(
    service.moveTeamAttachment({
      kind: 'brief',
      runId,
      operationId: 'bad',
      change: {
        briefId: b.briefId,
        expectedHash: b.hash,
        expectedBindingRevision: b.bindingRevision,
        targetSeatId: leaf.seatId,
      },
    }),
  ).rejects.toThrow(/BRIEF_CONFLICT|BRIEF_TARGET_MUST_HAVE_REPORTS/)
  expect(ctx.agents.get(old.currentSessionId as SessionId)!.session).toBe(oldSession)
  expect(
    oldSession
      .ownEvents()
      .slice(0, history.length)
      .map((e) => e.seq),
  ).toEqual(history)
  expect(JSON.stringify(oldSession.ownEvents())).toContain('decision before leadership transfer')
  const reset = await service.resetSeat({ seatId: next.seatId, generation: 1, handoff: 'carry' })
  expect(reset.currentGeneration).toBe(2)
  const after = await service.getFederatedTeam({ runId })
  expect(after.schedules[0].targetSessionId).toBe(reset.currentSessionId)
  expect(ctx.workspaceRegistry.archivedSessionIds).toContain(next.currentSessionId)
  await pluginFiber.dispose()
  await activateRoleTeam()
  expect((await service.getFederatedTeam({ runId })).generations).toEqual(after.generations)
  expect((await service.teamSchedules({ runId }))[0].id).toBe(task.id)
  expect(
    (await service.listGenerations({ seatId: next.seatId })).find((g) => g.generation === 2)?.handoffNote,
  ).toBe('carry')
  expect(model.requests).toHaveLength(requests)
})
it('hands a scoped brief to another supervisor, undoes the handoff, and tolerates an externally deleted schedule on reset', async () => {
  const team = await org(),
    runId = team.run.runId,
    b = team.briefs[0]
  const moved = await service.moveTeamAttachment({
    runId,
    kind: 'brief',
    operationId: 'handoff',
    change: {
      briefId: b.briefId,
      expectedHash: b.hash,
      expectedBindingRevision: b.bindingRevision,
      targetSeatId: 'chief',
    },
  })
  expect(moved.briefs.find((row) => row.briefId === b.briefId)).toMatchObject({
    ownerSeatId: 'chief',
    text: b.text,
  })
  const undone = await service.undoTeamReorg({ runId, operationId: 'handoff' })
  expect(undone.briefs.find((row) => row.briefId === b.briefId)).toMatchObject({
    ownerSeatId: 'manager',
    text: b.text,
  })
  const task = await service.createTeamSchedule({
    runId,
    title: 'Transient',
    prompt: 'test',
    timing: { kind: 'after', after_seconds: 86400 },
  })
  await ctx.schedule.edit({
    id: task.id as import('@deepseek-ai/dsh-schedule/client').ScheduleId,
    action: 'delete',
    expectedUpdatedAt: task.updatedAt,
  })
  await service.resetSeat({ seatId: 'chief', generation: 1, handoff: 'continue' })
  expect((await service.getFederatedTeam({ runId })).schedules).toMatchObject([
    { scheduleId: task.id, status: 'ended' },
  ])
})
it('blocks changes for an unanswered approval or a running seat', async () => {
  const t = await org(),
    runId = t.run.runId,
    worker = t.seats.find((s) => s.seatId === 'worker')!
  const commit = () =>
    service.commitTeamReorg({
      runId,
      operationId: 'busy',
      expectedTopologyRevision: 1,
      draft: { leaderSeatId: 'manager' },
    })
  const p = vi
    .spyOn(ctx.typertGateway, 'getPendingRemoteEvents')
    .mockReturnValue([{ event: 'approval/request', agentId: worker.currentSessionId }] as never)
  await expect(commit()).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
  p.mockRestore()
  const a = ctx.agents.get(worker.currentSessionId as SessionId)!
  const status = vi.spyOn(a, 'status', 'get').mockReturnValue('running')
  await expect(commit()).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
  status.mockRestore()
})
it('relays a real agent-message and settles only to each direct parent', async () => {
  const t = await org(),
    from = t.seats.find((s) => s.seatId === 'worker')!,
    peer = t.seats.find((s) => s.seatId === 'sibling')!
  const manager = t.seats.find((s) => s.seatId === 'manager')!
  model.script = async (request) => {
    if (request.sessionId === from.currentSessionId && !request.messages.some(m => m.role === 'tool')) {
      return { calls: [{ name: 'send_message', args: { agent: 'sibling', message: 'check artifact' } }] }
    }
    return { text: 'ok' }
  }
  const managerAgent = (await ctx.sessionController.resolveAgent(manager.currentSessionId as SessionId))
  if ('error' in managerAgent) throw managerAgent.error
  expect((await hostTool(managerAgent.agent, hostMessage('Worker', 'delegate', 'assign'))).isError).toBeFalsy()
  const received = (id: string) =>
    ctx.agents
      .get(id as SessionId)!
      .session.ownEvents()
      .filter((e) => e.type === 'user/message')
      .map((e) => e.data.source)
  await vi.waitFor(() =>
    expect(received(peer.currentSessionId)).toContainEqual(
      expect.objectContaining({ kind: 'agent-message', senderSeatId: 'worker' }),
    ),
  )
  await vi.waitFor(() =>
    expect(received(manager.currentSessionId)).toContainEqual(
      expect.objectContaining({ kind: 'agent-message', deliveryKind: 'settlement' }),
    ),
  )
  for (const a of ctx.agents.list()) await a.whenIdle()
})

const federationRuntime = () => (service as unknown as { federated: FederationRuntime }).federated

it.each([
  { name: 'custom_readonly_probe', expected: ['direct'], ptc: false },
  { name: 'team_task_update', expected: ['direct'], ptc: false },
  { name: 'update_scoped_brief', expected: ['direct'], ptc: false },
  { name: 'custom_write_probe', expected: ['direct', 'settlement'], ptc: false },
  { name: 'custom_readonly_probe', expected: ['direct'], ptc: true },
  { name: 'custom_write_probe', expected: ['direct', 'settlement'], ptc: true },
])('uses the registered effect of $name after a real direct report (PTC=$ptc)', async ({ name, expected, ptc }) => {
  if (ptc) {
    await ctx.fiber.dispose()
    await boot(false, 'ptc')
  }
  const invoke = (name: string, args: Record<string, unknown>) => ptc
    ? { name: 'run_code', args: { code: `await tools.${name}(${JSON.stringify(args)})`, description: 'Check tool effect' } }
    : { name, args }
  const team = await org()
  const { runId } = team.run
  const agent = (seatId: string) => ctx.agents.get(team.seats.find(seat => seat.seatId === seatId)!.currentSessionId as SessionId)!
  const leader = agent('chief'), manager = agent('manager')
  const { coordinator, settlement } = federationRuntime()
  const readonly = vi.fn((args: unknown) => (args as { path: string }).path === 'fixture.txt')
  const runProbe = vi.fn(async () => 'probe completed')
  const probe = {
    description: 'Run the fixture probe.',
    parameters: { type: 'object' as const, properties: { path: { type: 'string' as const } }, required: ['path'] },
    output: { schema: { type: 'string' as const }, render: () => [{ type: 'text' as const, text: 'probe completed' }] },
    execute: runProbe,
  }
  manager.ctx.tools.register({ ...probe, name: 'custom_readonly_probe', isConcurrencySafe: readonly })
  manager.ctx.tools.register({ ...probe, name: 'custom_write_probe' })
  const taskId = 'effect-task'
  let args: Record<string, unknown> = { path: 'fixture.txt' }
  if (name === 'team_task_update') {
    await coordinator.tasks.createTask(runId, { taskId, title: 'Finish after reporting', ownerSeatId: 'manager', assignedBySeatId: 'chief' })
    await coordinator.tasks.transition(runId, taskId, 'manager', 'in_progress')
    args = { taskId, action: 'complete' }
  }
  if (name === 'update_scoped_brief') args = { text: 'Brief bookkeeping after the report' }

  let calls = 0
  model.script = async request => {
    if (request.sessionId !== manager.id) return { text: 'Leader acknowledged' }
    calls++
    if (calls === 1) return { calls: [invoke('send_message', { agent: 'chief', message: 'Implementation delivered', intent: 'report' })] }
    if (calls === 2) {
      await leader.whenIdle()
      return { calls: [invoke(name, args)] }
    }
    return { text: 'Manager finalized the turn' }
  }
  expect((await hostTool(leader, invoke('send_message', { agent: 'Manager', message: 'Report and follow through on the fixture.', intent: 'assign' }))).isError).toBeFalsy()
  await manager.whenIdle()
  await settlement.flush()
  await leader.whenIdle()
  const results = manager.session.ownEvents().filter(event => event.type === 'tool/result')
  expect(results).toHaveLength(2)
  expect(results.every(event => !event.data.message.isError)).toBe(true)
  const deliveries = leader.session.ownEvents().filter(event => event.type === 'user/message')
    .flatMap(({ data: { source } }) => source.kind === 'agent-message' && 'senderSeatId' in source &&
      source.senderSeatId === 'manager' && 'deliveryKind' in source ? [source.deliveryKind] : [])
  expect(deliveries).toEqual(expected)
  expect(leader.session.ownEvents().filter(event => event.type === 'turn/start')).toHaveLength(expected.length)
  if (name.startsWith('custom_')) expect(runProbe).toHaveBeenCalledTimes(1)
  if (name === 'custom_readonly_probe') expect(readonly).toHaveBeenCalledWith(args)
  if (name === 'team_task_update') expect((await coordinator.tasks.read(runId)).tasks)
    .toContainEqual(expect.objectContaining({ taskId, status: 'completed' }))
  if (name === 'update_scoped_brief') expect((await coordinator.briefs.list(runId)))
    .toContainEqual(expect.objectContaining({ ownerSeatId: 'manager', text: args.text }))
})

it('preserves the original actor of charter and archives a promoted supervisor brief after leadership transfer', async () => {
  const team = await org()
  const { runId, topologyRevision } = team.run
  const call = async (seatId: string, name: string, text: string) => {
    const result = await hostTool(hostAgent(team, seatId), { name, args: { text } })
    expect(result.isError, hostText(result.content)).toBeFalsy()
  }
  await call('chief', 'update_team_charter', 'Shared delivery criteria')
  await call('manager', 'update_scoped_brief', 'Manager group instructions')

  const briefDir = join(folder, 'federation', 'briefs', runId)
  const stored = async () => ({
    charter: JSON.parse(await readFile(join(briefDir, 'charter.json'), 'utf8')),
    briefs: JSON.parse(await readFile(join(briefDir, 'index.json'), 'utf8')),
  })
  const before = await stored()
  expect(before).toMatchObject({
    charter: { updatedBySeatId: 'chief', updatedByRole: 'leader' },
    briefs: expect.arrayContaining([
      expect.objectContaining({ ownerSeatId: 'manager', updatedBySeatId: 'manager', updatedByRole: 'supervisor', archived: false }),
    ]),
  })
  const parentBySeat = { chief: 'manager', manager: null, worker: 'chief', sibling: 'manager' } as const
  const swapped = await service.commitTeamReorg({
    runId, expectedTopologyRevision: topologyRevision, operationId: 'transfer-brief-authors',
    draft: { leaderSeatId: 'manager', seats: team.seats.map(({ status: _, tenure: __, updatedAt: ___, ...seat }) =>
      ({ ...seat, parentSeatId: parentBySeat[seat.seatId as keyof typeof parentBySeat] })) },
  })
  expect(swapped.run.leaderSeatId).toBe('manager')
  const after = await stored()
  expect(after.charter).toEqual(before.charter)
  expect(after.briefs).toContainEqual(expect.objectContaining({
    ownerSeatId: 'manager',
    text: 'Manager group instructions',
    updatedBySeatId: 'manager',
    updatedByRole: 'supervisor',
    archived: true,
  }))
})

it.each([['idle', 'next-turn'], ['running', 'next-turn']] as const)(
  'settles a three-layer delegation only after all four reports, routing the %s leader to %s',
  async (leaderState, inboxTarget) => {
    const team = await org('en', 'Federation', undefined, ['third', 'fourth'])
    const agent = (seatId: string) => ctx.agents.get(team.seats.find(seat => seat.seatId === seatId)!.currentSessionId as SessionId)!
    const lead = agent('chief'), manager = agent('manager')
    const children = ['worker', 'sibling', 'third', 'fourth'].map(seatId => ({
      seatId, agent: agent(seatId), release: Promise.withResolvers<void>(),
    }))
    const dispatch = (agent: string, message: string): ScriptedCall => ({ name: 'send_message', args: { agent, message } })
    const requests = new Map<string, number>()
    const releaseLeader = Promise.withResolvers<void>()
    const settlement = federationRuntime().settlement
    model.script = async request => {
      const id = request.sessionId!
      const count = (requests.get(id) ?? 0) + 1
      requests.set(id, count)
      if (id === lead.id) {
        if (count === 1) return { calls: [dispatch('manager', 'Coordinate both independent checks.')] }
        if (count === 3 && leaderState === 'running') await releaseLeader.promise
        return { text: 'Leader checkpoint' }
      }
      if (id === manager.id) {
        if (count === 1) return { calls: children.map(({ seatId }) => dispatch(seatId, 'Run the check for ' + seatId)) }
        return { text: count < 3 ? 'Waiting for delegated checks' : 'All four checks verified.' }
      }
      const child = children.find(child => child.agent.id === id)
      if (child) {
        await child.release.promise
        return { text: child.seatId + ' check passed.' }
      }
      throw new Error('Unexpected agent session ' + id)
    }
    const turnEnds = (subject: typeof lead) => subject.session.ownEvents().filter(event => event.type === 'turn/end')
    const deliveries = (subject: typeof lead) => subject.session.ownEvents()
      .filter(event => event.type === 'agent/inbox/spliced')
      .flatMap(({ data }) => data.inserted.flatMap(message => {
        const source = message.source
        return source.kind === 'agent-message' && 'deliveryKind' in source && source.deliveryKind === 'settlement'
          ? [{ ...source, content: message.content, target: data.target }] : []
      }))
    const initial = prompt(lead.id, 'Have the manager run four independent checks.')
    let whileRunning: Promise<void> | undefined
    try {
      await initial
      await vi.waitFor(() => expect(children.map(child => requests.get(child.agent.id))).toEqual([1, 1, 1, 1]))
      await manager.whenIdle()
      await settlement.flush()
      expect(turnEnds(manager)).toHaveLength(1)
      expect(turnEnds(lead)).toHaveLength(1)
      expect(deliveries(lead)).toEqual([])

      for (const [index, child] of children.slice(0, -1).entries()) {
        child.release.resolve()
        await child.agent.whenIdle()
        await settlement.flush()
        expect(manager.inbox.nextStep).toEqual([])
        expect(await settlement.stagedReportsOfParent(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'manager')!))).toHaveLength(index + 1)
        expect(manager.status).toBe('idle')
        expect(turnEnds(manager)).toHaveLength(1)
        expect(deliveries(lead)).toEqual([])
      }

      if (leaderState === 'running') {
        whileRunning = prompt(lead.id, 'Keep this leader turn running.')
        await vi.waitFor(() => expect(requests.get(lead.id)).toBe(3))
      }
      expect(lead.status === 'running').toBe(leaderState === 'running')

      const lastChild = children.at(-1)!
      lastChild.release.resolve()
      await lastChild.agent.whenIdle()
      await vi.waitFor(() => expect(deliveries(lead)).toHaveLength(1))
      await settlement.flush()
      expect(turnEnds(manager)).toHaveLength(2)
      expect(manager.inbox.nextStep).toEqual([])
      expect(await settlement.stagedReportsOfParent(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'manager')!))).toEqual([])
      expect(deliveries(manager)).toHaveLength(1)
      const finalContext = model.requests.findLast(request => request.sessionId === manager.id)?.messages
      for (const { seatId } of children) expect(JSON.stringify(finalContext)).toContain(seatId + ' check passed.')
      expect(deliveries(lead)).toMatchObject([{ senderSessionId: manager.id, target: inboxTarget, causality: 'report',
        content: [{ type: 'text', text: expect.stringContaining('All four checks verified.') }] }])
    } finally {
      for (const child of children) child.release.resolve()
      releaseLeader.resolve()
      await Promise.allSettled([initial, whileRunning, ...ctx.agents.list().map(seat => seat.whenIdle())])
      await settlement.flush()
    }
    expect(deliveries(lead)).toHaveLength(1)
  },
)

it.each(['remove', 'reset'] as const)('wakes the idle manager to consume buffered reports after %s', async operation => {
  const team = await org()
  const { runId, topologyRevision } = team.run
  const seat = (id: string) => team.seats.find(row => row.seatId === id)!
  const agent = (id: string) => ctx.agents.get(seat(id).currentSessionId as SessionId)!
  const manager = agent('manager'), worker = agent('worker')
  const { transport, settlement } = federationRuntime()
  for (const [toSeatId, mode] of [['sibling', 'inject'], ['worker', 'steer']] as const) {
    await transport.send({
      from: rootBinding(seat('manager')), toSeatId, mode, turn: 1, senderSeq: 1,
      deliveryId: 'assign-' + toSeatId, text: 'Check ' + toSeatId,
    })
  }
  await worker.whenIdle()
  await settlement.flush()
  expect(manager.status).toBe('idle')
  expect(manager.inbox.nextStep).toEqual([])
  expect(await settlement.stagedReportsOfParent(runId, rootBinding(seat('manager')))).toHaveLength(1)
  expect(model.requests.some(request => request.sessionId === manager.id)).toBe(false)

  if (operation === 'reset') await service.resetSeat({ seatId: 'sibling', generation: 1, handoff: 'Reset pending seat' })
  else await service.commitTeamReorg({
    runId, expectedTopologyRevision: topologyRevision, operationId: 'remove-pending-child',
    draft: { leaderSeatId: 'chief', seats: team.seats.filter(row => row.seatId !== 'sibling')
      .map(({ status: _, tenure: __, updatedAt: ___, ...row }) => row) },
  })
  await manager.whenIdle()
  await settlement.flush()
  const requests = model.requests.filter(request => request.sessionId === manager.id)
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(requests[0].messages)).toContain('[Worker (gen 1) · turn 1 · agent · completed]')
  expect(manager.inbox.nextStep).toEqual([])
  await settlement.reconcile(runId)
  expect(model.requests.filter(request => request.sessionId === manager.id)).toHaveLength(1)
})

it('restores all six context projections after compaction and immediately syncs a manager’s panel edit', async () => {
  const team = await org()
  const { runId } = team.run
  const agent = (seatId: string) => ctx.agents.get(team.seats.find(seat => seat.seatId === seatId)!.currentSessionId as SessionId)!
  const lead = agent('chief'), manager = agent('manager')
  const kinds = ['team-topology', 'team-policy', 'team-charter', 'team-own-scoped-brief', 'team-task-reminder']
  const notices = (kind: string) => manager.session.ownEvents().filter(event => event.type === 'user/message')
    .filter(event => event.data.source.kind === kind)
  async function task(subject: typeof manager, name: string, args: Record<string, unknown>) {
    const result = await hostTool(subject, { name, args })
    expect(result.isError, hostText(result.content)).toBeFalsy()
    return result.value as { taskId: string }
  }
  expect(await service.saveTeamCharter({ runId, text: 'Team acceptance criteria', expectedHash: null })).toMatchObject({ ok: true })
  await task(manager, 'team_task_create', { title: 'Manager pending' })
  const { taskId } = await task(manager, 'team_task_create', { title: 'Move across reporting lines', owner: 'worker' })
  const complete = await task(manager, 'team_task_create', { title: 'Already closed' })
  await task(manager, 'team_task_update', { taskId: complete.taskId, action: 'claim' })
  await task(manager, 'team_task_update', { taskId: complete.taskId, action: 'complete' })
  await task(lead, 'team_task_create', { title: 'Leader only' })
  const seats = team.seats.map(({ status: _, tenure: __, updatedAt: ___, ...seat }) => seat)
  const moved = await service.commitTeamReorg({
    runId, operationId: 'manager-handoff', expectedTopologyRevision: team.run.topologyRevision,
    draft: { leaderSeatId: 'chief', seats: seats.map(seat => seat.seatId === 'worker' ? { ...seat, parentSeatId: 'sibling' } : seat) },
  })
  expect(moved.tasks.tasks.find(row => row.taskId === taskId)).toMatchObject({
    status: 'pending', ownerSeatId: 'worker', assignedBySeatId: 'manager', needsHandoff: true,
  })
  await prompt(manager.id, 'Start context check.')
  expect(kinds.map(kind => notices(kind).length)).toEqual([1, 1, 1, 1, 1])
  expect(notices('team-task-reminder')[0].data.content).toMatchObject([{
    type: 'text', text: 'There are 2 open tasks on the board (1 needing handoff). Check team_task_list as needed.',
  }])
  const brief = moved.briefs.find(row => row.ownerSeatId === 'manager')!
  expect(await service.saveScopedBrief({
    runId, ownerSeatId: 'manager', briefId: brief.briefId, expectedHash: brief.hash,
    expectedBindingRevision: brief.bindingRevision, text: 'Updated manager group brief',
  })).toMatchObject({ ok: true })
  await prompt(manager.id, 'Read the panel update.')
  expect(notices('team-own-scoped-brief')).toHaveLength(2)
  expect(notices('team-own-scoped-brief').at(-1)?.data.content).toMatchObject([{
    type: 'text', text: expect.stringContaining('Updated manager group brief'),
  }])
  const before = kinds.map(kind => notices(kind).at(-1)!)
  const shadowedSeqs = kinds.flatMap(kind => notices(kind).map(event => event.seq)).sort((a, b) => a - b)
  const compaction = manager.session.append('compaction/summary', {
    compactionId: crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId,
    summary: [{ type: 'text', text: 'Earlier work was compacted.' }],
    shadowedSeqs, shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs.at(-1)! },
    shadowedTokenCount: 100, provider: 'fixture', model: 'fixture',
  })
  await prompt(manager.id, 'Resume from compacted context.')
  expect(kinds.map(kind => notices(kind).filter(event => event.seq > compaction.seq).length)).toEqual([1, 1, 1, 1, 1])
  expect(kinds.map(kind => notices(kind).at(-1)?.data.content)).toEqual(before.map(event => event.data.content))
  const resumedContext = model.requests.findLast(request => request.sessionId === manager.id)?.messages
  for (const item of before) {
    const blocks = item.data.content.filter(block => block.type === 'text')
    for (const { text } of blocks) expect(JSON.stringify(resumedContext)).toContain(JSON.stringify(text).slice(1, -1))
  }
  await prompt(manager.id, 'Continue without another compaction.')
  expect(kinds.map(kind => notices(kind).filter(event => event.seq > compaction.seq).length)).toEqual([1, 1, 1, 1, 1])
  await federationRuntime().settlement.flush()
  await lead.whenIdle()
})

it('cascades a sidebar leader archive to running members and schedules despite concurrent duplicate notifications', async () => {
  const team = await org()
  const { runId } = team.run
  const memberId = team.seats.find(s => s.seatId === 'worker')!.currentSessionId as SessionId
  const leaderId = team.seats.find(s => s.seatId === 'chief')!.currentSessionId as SessionId
  const reminder = await service.createTeamSchedule({
    runId, ownerSeatId: 'worker', scope: 'seat', title: 'Member reminder', prompt: 'Check',
    timing: { kind: 'after', after_seconds: 86400 },
  })
  await expect(service.archiveTeam({ runId })).rejects.toThrow(/Confirm active schedule/)
  const worker = ctx.agents.get(memberId)!
  const started = Promise.withResolvers<void>()
  model.hold = async signal => {
    model.hold = undefined
    started.resolve()
    if (signal?.aborted) return
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
    signal?.throwIfAborted()
  }
  const cancel = vi.spyOn(worker, 'cancel')
  worker.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hold this turn' }] }))
  await started.promise
  await expect(service.archiveTeam({ runId, expectedActiveSchedules: 1 })).rejects.toMatchObject({ code: 'TEAM_BUSY_REORG_BLOCKED' })
  const changed = vi.fn()
  federationRuntime().changes.on('changed', changed)
  const edit = ctx.schedule.edit.bind(ctx.schedule)
  const racingEdit = vi.spyOn(ctx.schedule, 'edit').mockImplementationOnce(async request => {
    await edit({ id: request.id, action: 'update', patch: { title: 'Concurrent rename' } })
    return edit(request)
  })
  await ctx.workspaceRegistry.archiveSession(leaderId)
  await ctx.parallel('workspace/session-archived', { sessionId: leaderId })
  await vi.waitFor(async () => expect((await service.getFederatedTeam({ runId })).meta.status).toBe('archived'))
  await worker.whenIdle()
  expect(cancel).toHaveBeenCalledWith({ kind: 'user' })
  expect(worker.status).not.toBe('running')
  expect(ctx.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(team.seats.map(s => s.currentSessionId)))
  expect(racingEdit).toHaveBeenCalledTimes(2)
  expect(await service.teamSchedules({ runId })).toMatchObject([{ id: reminder.id, title: 'Concurrent rename', status: 'paused' }])
  expect(changed.mock.calls.filter(([kind]) => kind === 'topology')).toEqual([['topology', runId]])
})

it('recovers an already archived leader with live schedules left behind before restart', async () => {
  const team = await org()
  const { runId } = team.run
  const leaderId = team.seats.find(s => s.seatId === 'chief')!.currentSessionId as SessionId
  const reminder = await service.createTeamSchedule({
    runId, ownerSeatId: 'worker', scope: 'seat', title: 'Member reminder', prompt: 'Check',
    timing: { kind: 'after', after_seconds: 86400 },
  })
  const leaderReminder = await service.createTeamSchedule({
    runId, title: 'Leader reminder', prompt: 'Check', timing: { kind: 'after', after_seconds: 86400 },
  })
  await pluginFiber.dispose()
  await ctx.workspaceRegistry.archiveSession(leaderId, { stopActivity: true })
  expect(ctx.workspaceRegistry.archivedSessionIds).toEqual([leaderId])
  await ctx.fiber.dispose()
  await boot()
  const recovered = await service.getFederatedTeam({ runId })
  expect(recovered.meta.status).toBe('archived')
  expect(recovered.schedules).toEqual(expect.arrayContaining([
    expect.objectContaining({ scheduleId: leaderReminder.id, status: 'ended' }),
    expect.objectContaining({ scheduleId: reminder.id, status: 'paused' }),
  ]))
  expect(ctx.workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(team.seats.map(s => s.currentSessionId)))
  expect(await service.teamSchedules({ runId })).toMatchObject([{ id: reminder.id, status: 'paused' }])
  expect(ctx.agents.list()).toHaveLength(0)
})

it('publishes real task changes once per successful native PTC dispatch', async () => {
  await ctx.fiber.dispose()
  await boot(false, 'ptc')
  const team = await org()
  const { runId } = team.run
  const leader = ctx.agents.get(team.seats.find(s => s.seatId === 'chief')!.currentSessionId as SessionId)!
  const changed = vi.fn()
  federationRuntime().changes.on('changed', changed)
  const code = 'const task = await tools.team_task_create({ title: "Review", description: "Initial" }); ' +
    'await tools.team_task_update({ taskId: task.taskId, action: "edit", description: "Updated" });'
  const result = await hostTool(leader, { name: 'run_code', args: { code, description: 'Update the task board' } })
  expect(result.isError, hostText(result.content)).toBeFalsy()
  expect(changed.mock.calls).toEqual([['tasks', runId], ['tasks', runId]])
  expect(leader.session.ownEvents().filter(e => e.type === 'tool/ptc-dispatch').map(e => [e.data.name, e.data.isError]))
    .toEqual([['team_task_create', false], ['team_task_update', false]])
  expect((await service.getFederatedTeam({ runId })).tasks.tasks).toMatchObject([{ title: 'Review', description: 'Updated' }])
})

function ownerRpc() {
  ctx.typert.register(validateTypertManifest('dsh-role-team', TYPERT))
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  return (method: string, request: object) => ctx.typertGateway.invoke({ namespace: 'roleTeam', method, args: { request }, peer })
}

it('preserves controlled business failures through the RC gateway wire serializer', async () => {
  const team = await org(), { runId } = team.run
  const call = ownerRpc()
  const fail = (method: string, request: object) =>
    call(method, { runId, ...request }).then(() => { throw new Error('Expected refusal') }, e => ctx.typertGateway.wireStream.failure(e))
  const busy = vi.spyOn(ctx.typertGateway, 'getPendingRemoteEvents')
    .mockReturnValue([{ event: 'approval/request', agentId: hostAgent(team, 'worker').id }] as never)
  expect(await fail('commitTeamReorg', { operationId: 'busy', expectedTopologyRevision: 1, draft: { leaderSeatId: 'manager' } }))
    .toEqual({ code: 'TEAM_BUSY_REORG_BLOCKED', message: 'TEAM_BUSY_REORG_BLOCKED', details: { blockingSeatNames: ['Worker'] } })
  busy.mockRestore()
  // Add a second middle manager (sibling -> extra leaf) so BRIEF_TARGET_OCCUPIED tests manager-to-manager transfer.
  const withSecondMgr = await service.commitTeamReorg({
    runId, operationId: 'add-second-manager', expectedTopologyRevision: team.run.topologyRevision,
    draft: {
      leaderSeatId: 'chief',
      seats: [
        ...team.seats.map(({ status: _, tenure: __, updatedAt: ___, ...s }) => s),
        { runId, seatId: 'leaf2', parentSeatId: 'sibling', displayName: 'Leaf2', roleId, currentGeneration: 1, currentSessionId: 'rt-root-leaf2' },
      ],
    },
  })
  expect(await call('saveScopedBrief', { runId, ownerSeatId: 'sibling', text: 'x'.repeat(100), expectedHash: null })).toMatchObject({ ok: true })
  const brief = withSecondMgr.briefs.find(b => b.ownerSeatId === 'manager')!
  const move = (targetSeatId: string, expectedHash = brief.hash) => fail('moveTeamAttachment', {
    operationId: crypto.randomUUID(), kind: 'brief', change: { briefId: brief.briefId,
      expectedBindingRevision: brief.bindingRevision, expectedHash, targetSeatId },
  })
  expect(await move('worker')).toMatchObject({ code: 'BRIEF_TARGET_MUST_HAVE_REPORTS' })
  expect(await move('sibling', 'stale')).toMatchObject({ code: 'BRIEF_CONFLICT' })
  expect(await move('sibling')).toEqual({ code: 'BRIEF_TARGET_OCCUPIED', message: 'BRIEF_TARGET_OCCUPIED',
    details: { source: { preview: 'handoff notes' }, target: { preview: 'x'.repeat(80) } } })
  expect(await fail('changeTeamSchedule', { id: 'missing', action: 'run', expectedUpdatedAt: null }))
    .toEqual({ code: 'ADDRESS_UNAVAILABLE', message: 'ADDRESS_UNAVAILABLE', details: {} })
})

it('persists a reporting-only edit, rejects stale edits, and restores reporting on attachment undo', async () => {
  const team = await org(), { runId } = team.run
  const call = ownerRpc()
  const row = scheduleRow.parse(await call('createTeamSchedule', { runId, ownerSeatId: 'worker', scope: 'seat',
    title: 'Check', prompt: 'Check status', timing: { kind: 'every', every_seconds: 86400 } }))
  expect(row.reportToParent).toBe(false)
  const update = { runId, id: row.id, action: 'update', reportToParent: true, expectedUpdatedAt: row.updatedAt }
  expect(await call('changeTeamSchedule', update)).toBe(true)
  await expect(call('changeTeamSchedule', { ...update, reportToParent: false })).rejects.toThrow('schedule_conflict')
  expect(await call('teamSchedules', { runId })).toMatchObject([{ reportToParent: true }])
  const operationId = 'reassign'
  const change = { scheduleId: row.id, fromSeatId: 'worker', toSeatId: 'manager', expectedBindingRevision: 2, reportToParent: false }
  expect(await call('moveTeamAttachment', { runId, kind: 'schedule', operationId, change }))
    .toMatchObject({ schedules: [{ ownerSeatId: 'manager', reportToParent: false, bindingRevision: 3 }] })
  expect(await call('undoTeamReorg', { runId, operationId }))
    .toMatchObject({ schedules: [{ ownerSeatId: 'worker', reportToParent: true, bindingRevision: 4 }] })
  await pluginFiber.dispose()
  await activateRoleTeam()
  expect(await service.teamSchedules({ runId })).toMatchObject([{ id: row.id, reportToParent: true }])
})

it('only wakes the direct supervisor for native scheduled work that opts in', async () => {
  const team = await org()
  const { runId } = team.run
  const seat = (id: string) => team.seats.find(s => s.seatId === id)!
  const agent = (id: string) => ctx.agents.get(seat(id).currentSessionId as SessionId)!
  const worker = agent('worker')
  const call = ownerRpc()
  const runReminder = async (reportToParent: boolean) => {
    const task = scheduleRow.parse(await call('createTeamSchedule', { runId, ownerSeatId: 'worker', scope: 'seat',
      title: reportToParent ? 'Report' : 'Keep local', prompt: 'Inspect the artifact',
      timing: { kind: 'after', after_seconds: 86400 }, reportToParent }))
    expect(task.reportToParent).toBe(reportToParent)
    expect(await call('teamSchedules', { runId })).toContainEqual(expect.objectContaining({ id: task.id, reportToParent }))
    expect(await call('changeTeamSchedule', { runId, id: task.id, action: 'run', expectedUpdatedAt: task.updatedAt })).toBe(true)
    await worker.whenIdle()
    const reminders = worker.session.ownEvents().filter(event => event.type === 'user/message')
      .filter(event => String(event.data.source.kind) === 'schedule')
    expect(reminders.at(-1)?.data.content).toContainEqual(expect.objectContaining({ type: 'text',
      text: expect.stringContaining(`schedule_id_json: ${JSON.stringify(task.id)}`),
    }))
  }
  const workerReports = async () => {
    const path = join(folder, 'federation', 'settlements-' + federationDigest(runId) + '.json')
    const reports = JSON.parse(await readFile(path, 'utf8')) as SettlementReport[]
    return reports.filter(report => JSON.parse(report.key)[1] === 'worker')
  }
  const workerDeliveries = (id: string) => agent(id).session.ownEvents().filter(event => event.type === 'user/message').filter(event => {
    const { source } = event.data
    return source.kind === 'agent-message' && 'deliveryKind' in source && source.deliveryKind === 'settlement' &&
      'senderSeatId' in source && source.senderSeatId === 'worker'
  })

  await runReminder(false)
  await vi.waitFor(async () => expect(await workerReports()).toMatchObject([{ action: 'silent', status: 'confirmed' }]))
  expect(workerDeliveries('manager')).toHaveLength(0)
  expect(model.requests.map(request => request.sessionId)).not.toContain(agent('manager').id)

  await runReminder(true)
  await vi.waitFor(async () => expect(await workerReports()).toMatchObject([
    { action: 'silent', status: 'confirmed' },
    { action: 'wake', status: 'confirmed', parent: { seatId: 'manager' } },
  ]))
  await vi.waitFor(() => expect(workerDeliveries('manager')).toHaveLength(1))
  expect(workerDeliveries('manager')[0].data.source).toMatchObject({ causality: 'notice' })
  await agent('manager').whenIdle()
  await federationRuntime().settlement.flush()
  expect(agent('chief').session.ownEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'agent-message')).toEqual([])
  expect(workerDeliveries('chief')).toHaveLength(0)
  expect(workerDeliveries('sibling')).toHaveLength(0)
  for (const a of ctx.agents.list()) await a.whenIdle()
})

it('protects the federation directory from member file reads', async () => {
  const t = await org(),
    seat = t.seats.find((s) => s.seatId === 'worker')!
  model.nextTool = {
    name: 'read',
    args: { file_path: join(folder, 'federation', 'meta-' + t.run.runId + '.json') },
  }
  await prompt(seat.currentSessionId, 'read the file')
  const results = ctx.agents
    .get(seat.currentSessionId as SessionId)!
    .session.ownEvents()
    .filter((e) => e.type === 'tool/result')
  expect(results.some((e) => e.data.message.isError)).toBe(true)
  expect(JSON.stringify(results)).toContain('private role or session data')
  expect(JSON.stringify(results)).not.toContain('handoff notes')
})

type HostAgent = NonNullable<ReturnType<Context['agents']['get']>>

const hostAgent = (team: Awaited<ReturnType<typeof org>>, seatId: string) =>
  ctx.agents.get(team.seats.find(seat => seat.seatId === seatId)!.currentSessionId as SessionId)!

function wavePair(firstSeatId = 'operator-a', withDelegate = false) {
  return service.createFederatedTeam({
    operationId: 'create-wave-pair', workspaceCwd: cwd, title: 'Wave pair', locale: 'en', leaderSeatId: 'chief',
    seats: [
      { seatId: 'chief', displayName: 'Chief', roleId, parentSeatId: null },
      { seatId: firstSeatId, displayName: 'Operator A', roleId: null, parentSeatId: 'chief' },
      { seatId: 'operator-b', displayName: 'Operator B', roleId: null, parentSeatId: 'chief' },
      ...(withDelegate ? [{ seatId: 'delegate', displayName: 'Delegate', roleId: null, parentSeatId: firstSeatId }] : []),
    ],
  })
}

const hostMessage = (agent: string, message: string, intent: 'assign' | 'question' | 'handoff' | 'notice' | 'report'): ScriptedCall =>
  ({ name: 'send_message', args: { agent, message, intent } })
const hostWait: ScriptedCall = { name: 'wait_agent' }
// Enable native private-subagent capability on a specific agent (or global ctx) for legacy wait_agent contract tests.
const enableNativeWait = (target?: HostAgent) => (target ? target.ctx.tools : ctx.tools).register({
  name: 'subagent', description: 'Native private subagent',
  parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({}),
})

async function hostTool(agent: HostAgent, { name, args }: ScriptedCall, signal = new AbortController().signal) {
  const { results } = await ctx.tools.execute({ agent, signal, toolStep: ToolStep.capture(ctx.tools, agent),
    calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args ?? {}) }] })
  return results[0].result
}

function hostWaitResults(agent: HostAgent) {
  return agent.session.ownEvents().filter(event => event.type === 'tool/result').flatMap(event =>
    event.data.message.content.flatMap(block => {
      if (block.type !== 'text' || !block.text.startsWith('{')) return []
      const result = JSON.parse(block.text)
      return typeof result.allSettled === 'boolean' ? [result] : []
    }))
}

function hostReports(agent: HostAgent) {
  return agent.session.ownEvents().filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).filter(({ source }) =>
      source.kind === 'agent-message' && 'deliveryKind' in source && source.deliveryKind === 'settlement')
}

const hostText = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
const hostContext = (agent: HostAgent) =>
  JSON.stringify(model.requests.findLast(request => request.sessionId === agent.id)?.messages)
const hostToolCalls = (agent: HostAgent, name: string) =>
  agent.session.ownEvents().filter(event => event.type === 'tool/call' && event.data.name === name)

it.each([false, true])('answers cleanly after two reports via wait_agent when native subagent is enabled (blocking question: %s)', async question => {
  enableNativeWait()
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a'), b = hostAgent(team, 'operator-b')
  const { settlement } = federationRuntime()
  const releaseA = Promise.withResolvers<void>(), releaseB = Promise.withResolvers<void>()
  const replyA = Promise.withResolvers<void>()
  let chiefStep = 0, aStep = 0
  model.script = async request => {
    if (request.sessionId === chief.id) {
      const step = chiefStep++
      if (step === 0) return { calls: [hostMessage('Operator A', 'Check A', 'assign'), hostMessage('Operator B', 'Check B', 'assign')] }
      if (step === 1) return { calls: [hostWait] }
      if (question) {
        if (step === 2) {
          await replyA.promise
          return { text: 'Ending turn to read queued question.' }
        }
        if (step === 3) return { calls: [hostMessage('Operator A', 'Use the agreed format', 'question')] }
        if (step === 4) return { calls: [hostWait] }
      }
      return { text: 'Chief answers once with both results.' }
    }
    if (request.sessionId === b.id) {
      await releaseB.promise
      return { text: 'Operator B finished.' }
    }
    const step = aStep++
    await releaseA.promise
    if (question && step === 0) return { calls: [hostMessage('Chief', 'Which format should I use?', 'question')] }
    if (question && step === 1) return { text: 'Which format should I use?' }
    return { text: 'Operator A finished.' }
  }

  const run = prompt(chief.id, 'Check A and B, then deliver one consolidated answer.')
  try {
    await vi.waitFor(() => expect(hostToolCalls(chief, 'wait_agent')).toHaveLength(1))
    await vi.waitFor(() => expect(ctx.agents.get(b.id)?.status).toBe('running'))
    releaseA.resolve()
    await a.whenIdle()
    await settlement.flush()
    if (question) {
      await vi.waitFor(() => expect(hostWaitResults(chief)).toMatchObject([{
        allSettled: false, reason: 'queued_input_waiting', activeDelegations: expect.arrayContaining(['Operator A', 'Operator B']),
      }]))
      expect(hostReports(chief)).toHaveLength(0)
      replyA.resolve()
      await vi.waitFor(() => expect(hostToolCalls(chief, 'wait_agent')).toHaveLength(2))
    }
    await vi.waitFor(async () => expect(await settlement.stagedReportsOfParent(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'chief')!)))
      .toContainEqual(expect.objectContaining({ from: expect.objectContaining({ seatId: 'operator-a' }) })))
    expect(chief.inbox.nextStep).toEqual([])
    expect(hostWaitResults(chief)).toHaveLength(question ? 1 : 0)
    releaseB.resolve()
    await run
    await chief.whenIdle()
    await settlement.flush()
    expect(hostWaitResults(chief).map(result => result.allSettled)).toEqual(question ? [false, true] : [true])
    expect(hostWaitResults(chief).at(-1)).toMatchObject({ timedOut: false, activeDelegations: [], reason: 'all_settled' })
    expect(hostReports(chief)).toHaveLength(1)
    expect(hostContext(chief)).toContain('Operator A finished.')
    expect(hostContext(chief)).toContain('Operator B finished.')
  } finally {
    releaseA.resolve()
    releaseB.resolve()
    replyA.resolve()
    await Promise.allSettled([run, a.whenIdle(), b.whenIdle(), chief.whenIdle()])
    await settlement.flush()
  }
}, 15_000)

it('short-circuits an empty wait and holds a fresh wait until the final settlement enters the inbox', async () => {
  enableNativeWait()
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a')
  const { settlement, transport } = federationRuntime()
  const parent = rootBinding(team.seats.find(seat => seat.seatId === 'chief')!)
  const result = await hostTool(chief, hostWait, AbortSignal.timeout(1_000))
  expect(result.isError, hostText(result.content)).toBeFalsy()
  expect(result.value).toMatchObject({ allSettled: true, reason: 'all_settled', timedOut: false })
  const previousWaits = hostWaitResults(chief).length

  const releaseA = Promise.withResolvers<void>(), startWait = Promise.withResolvers<void>()
  const sendingReport = Promise.withResolvers<void>(), deliverReport = Promise.withResolvers<void>()
  const checkingDelivery = Promise.withResolvers<void>()
  const originalSend = transport.sendSettlements.bind(transport)
  const delayed = vi.spyOn(transport, 'sendSettlements').mockImplementationOnce(async messages => {
    sendingReport.resolve()
    await deliverReport.promise
    return originalSend(messages)
  })
  const originalWait = settlement.waitForRun.bind(settlement)
  const barrier = vi.spyOn(settlement, 'waitForRun').mockImplementation(async runId => {
    checkingDelivery.resolve()
    await originalWait(runId)
  })
  const inboxAtResult: unknown[] = []
  const off = ctx.on('session/event', (session, event) => {
    if (session === chief.session && event.type === 'tool/result') inboxAtResult.push(...chief.inbox.nextStep, ...chief.inbox.nextTurn)
  })
  let chiefStep = 0
  model.script = async request => {
    if (request.sessionId === a.id) {
      await releaseA.promise
      return { text: 'Final report behind the gate.' }
    }
    switch (chiefStep++) {
      case 0: return { calls: [hostMessage('Operator A', 'Run the gated check', 'assign')] }
      case 1:
        await startWait.promise
        return { calls: [hostWait] }
      default: return { text: 'Chief saw the final report.' }
    }
  }
  const run = prompt(chief.id, 'Start the gated check.')
  try {
    await vi.waitFor(() => expect(chiefStep).toBe(2))
    releaseA.resolve()
    await sendingReport.promise
    expect(await settlement.activeDelegationsOf(team.run.runId, parent)).toEqual([])
    expect(chief.inbox.nextStep).toHaveLength(0)
    startWait.resolve()
    await checkingDelivery.promise
    expect(hostWaitResults(chief)).toHaveLength(previousWaits)
    deliverReport.resolve()
    await run
    expect(hostWaitResults(chief).slice(previousWaits)).toMatchObject([{ allSettled: true, timedOut: false }])
    expect(inboxAtResult).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ deliveryKind: 'settlement' }),
      content: [{ type: 'text', text: expect.stringContaining('Final report behind the gate.') }],
    }))
  } finally {
    startWait.resolve()
    deliverReport.resolve()
    releaseA.resolve()
    await Promise.allSettled([run, a.whenIdle()])
    await settlement.flush()
    off()
    delayed.mockRestore()
    barrier.mockRestore()
  }
}, 15_000)

it('wakes an idle peer immediately for a followup and keeps its acknowledgement local', async () => {
  const team = await org()
  const manager = hostAgent(team, 'manager'), a = hostAgent(team, 'worker'), b = hostAgent(team, 'sibling')
  const { settlement } = federationRuntime()
  model.script = async request => ({ text: request.sessionId === a.id ? 'Worker finished the check.' : 'Acknowledged.' })
  expect((await hostTool(manager, hostMessage('Worker', 'Finish the check', 'assign'))).isError).toBeFalsy()
  await a.whenIdle()
  await settlement.flush()
  await manager.whenIdle()
  expect(hostReports(manager)).toHaveLength(1)
  expect(await settlement.activeDelegationsOf(team.run.runId,
    rootBinding(team.seats.find(seat => seat.seatId === 'manager')!))).toEqual([])
  const requestsBefore = model.requests.length
  expect(a.status).toBe('idle')
  model.script = async () => ({ text: 'Yes, the check already passed.' })
  expect((await hostTool(b, hostMessage('Worker', 'Did the check pass?', 'question'))).isError).toBeFalsy()
  await vi.waitFor(() => expect(model.requests.slice(requestsBefore).some(request => request.sessionId === a.id)).toBe(true))
  await a.whenIdle()
  await settlement.flush()
  expect(hostContext(a)).toContain('Did the check pass?')
  expect(a.session.ownEvents().filter(event => event.type === 'agent/inbox/spliced').map(event => event.data))
    .toContainEqual(expect.objectContaining({ target: 'next-turn', inserted: [expect.objectContaining({
      source: expect.objectContaining({ deliveryKind: 'direct', relation: 'sibling', deliveryMode: 'followup' }),
    })] }))
  expect(a.session.ownEvents().filter(event => event.type === 'turn/end')).toHaveLength(2)
  expect(hostReports(manager)).toHaveLength(1)
})

it('queues a busy peer’s question for the next turn so Turn 1 settles its full report and Turn 2 ends silently', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a'), b = hostAgent(team, 'operator-b')
  const { settlement } = federationRuntime()
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  const peerMessage = 'Which format are you using?'
  const longFinal = 'Complete 3000-char parent report: ' + 'R'.repeat(3000)
  const peerReply = 'Short peer-only reply.'
  let steps = 0
  model.script = async request => {
    if (request.sessionId !== a.id) return { text: 'Chief acknowledged the result.' }
    if (steps++ === 0) {
      started.resolve()
      await release.promise
      return { text: longFinal }
    }
    return { text: peerReply }
  }

  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Complete the assigned work.', 'assign'))).isError).toBeFalsy()
    await started.promise
    expect((await hostTool(b, hostMessage('Operator A', peerMessage, 'question'))).isError).toBeFalsy()
    expect(a.inbox.nextStep).toHaveLength(0)
    expect(a.inbox.nextTurn).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ relation: 'sibling', deliveryMode: 'followup' }),
    }))
    release.resolve()
    await a.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    expect(steps).toBe(2)
    expect(hostContext(a)).toContain(peerMessage)
    expect(a.session.ownEvents().filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1, 2])
    expect(await settlement.activeDelegationsOf(team.run.runId, rootBinding(team.seats.find(seat => seat.seatId === 'chief')!))).toEqual([])
    expect(hostReports(chief).map(report => hostText(report.content).split('\n').slice(1).join('\n'))).toEqual([longFinal])
  } finally {
    release.resolve()
    await a.whenIdle()
    await settlement.flush()
  }
})

it.each(['human followup', 'child question'] as const)('keeps a real wait open for a sibling followup and releases it for %s', async interrupt => {
  enableNativeWait()
  const team = await wavePair('operator-a', true)
  const a = hostAgent(team, 'operator-a'), b = hostAgent(team, 'operator-b'), delegate = hostAgent(team, 'delegate')
  const { settlement } = federationRuntime()
  const releaseDelegate = Promise.withResolvers<void>()
  const activeLookup = vi.spyOn(settlement, 'activeDelegationsOf')
  let steps = 0, delegateSteps = 0
  model.script = async request => {
    if (request.sessionId === delegate.id) {
      await releaseDelegate.promise
      if (interrupt === 'child question' && delegateSteps++ === 0)
        return { calls: [hostMessage('Operator A', 'Which input should I use?', 'question')] }
      return { text: 'Delegate finished its response.' }
    }
    if (request.sessionId === a.id) {
      if (steps++ === 0) return { calls: [hostMessage('Delegate', 'Review the input.', 'assign')] }
      if (steps === 2) return { calls: [hostWait] }
    }
    return { text: 'Acknowledged.' }
  }

  const run = prompt(a.id, 'Wait for the delegate.')
  try {
    await vi.waitFor(() => expect(activeLookup).toHaveBeenCalled())
    const lookupsBeforePeer = activeLookup.mock.calls.length
    const sent = await hostTool(b, hostMessage('Operator A', 'A question for your next turn.', 'question'))
    expect(sent.isError, hostText(sent.content)).toBeFalsy()
    expect(a.inbox.nextStep).toHaveLength(0)
    expect(a.inbox.nextTurn).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ deliveryKind: 'direct', relation: 'sibling', deliveryMode: 'followup' }),
    }))
    await vi.waitFor(() => expect(activeLookup.mock.calls.length).toBeGreaterThan(lookupsBeforePeer))
    await activeLookup.mock.results.at(-1)?.value
    expect(hostWaitResults(a)).toEqual([])
    expect(steps).toBe(2)

    if (interrupt === 'human followup') a.followup(createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'I have a follow-up question.' }],
    }))
    else releaseDelegate.resolve()
    await vi.waitFor(() => expect(hostWaitResults(a)).toEqual([
      {
        reason: 'queued_input_waiting', allSettled: false, activeDelegations: ['Delegate'], timedOut: false,
        guidance: 'Queued next-turn input (such as a user message or scheduled reminder) is waiting. End this turn so the host can deliver it; do not call wait_agent again before ending the turn.',
        directReportsLoad: [{ seat: 'Delegate', status: 'running', openDelegations: 1, unreadBufferedReports: 0 }],
      },
    ]))
    if (interrupt === 'human followup') expect(delegate.status).toBe('running')
    await run
  } finally {
    releaseDelegate.resolve()
    await Promise.allSettled([run, delegate.whenIdle()])
    await settlement.flush()
    activeLookup.mockRestore()
  }
})

it.each(['empty', 'reasoning'] as const)('reports the earlier published result after a sibling steer and %s tail', async tail => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a')
  const { settlement, transport } = federationRuntime()
  const textStreamed = Promise.withResolvers<void>(), finishFirstStep = Promise.withResolvers<void>()
  const published = 'Operator A published the complete result.'
  const peerMessage = 'One final clarification for the same turn.'
  let attempts = 0
  model.script = async request => {
    if (request.sessionId !== a.id) return { text: 'Chief acknowledged.' }
    if (attempts++ > 0) return tail === 'reasoning' ? { reasoning: 'Private reflection.' } : { text: '' }
    return { text: published, beforeFinish: async () => {
      textStreamed.resolve()
      await finishFirstStep.promise
    } }
  }

  try {
    const assignment = await hostTool(chief, hostMessage('Operator A', 'Complete the check for the chief.', 'assign'))
    expect(assignment.isError, hostText(assignment.content)).toBeFalsy()
    await textStreamed.promise
    const from = rootBinding(team.seats.find(seat => seat.seatId === 'operator-b')!)
    await expect(transport.send({ from, toSeatId: 'operator-a', text: peerMessage,
      intent: 'question', mode: 'steer', turn: 0, senderSeq: 0, deliveryId: 'explicit-peer-steer',
    })).resolves.toMatchObject({ requestedMode: 'steer', status: 'confirmed' })
    finishFirstStep.resolve()
    await a.whenIdle()
    await settlement.flush()
    await chief.whenIdle()

    const events = a.session.ownEvents()
    const output = events.filter(event => event.type === 'assistant/message')
    expect(output.map(event => event.data.turn)).toEqual([1, 1])
    expect(output.map(event => event.data.message.content)).toEqual([
      [{ type: 'text', text: published }],
      tail === 'reasoning' ? [{ type: 'reasoning', text: 'Private reflection.' }] : [],
    ])
    const peer = events.find(event => event.type === 'user/message' && hostText(event.data.content).endsWith(peerMessage))
    expect(peer?.seq).toBeGreaterThan(output[0].seq)
    expect(peer?.seq).toBeLessThan(output[1].seq)
    expect(hostReports(chief).map(report => hostText(report.content).split('\n').slice(1).join('\n'))).toEqual([published])
  } finally {
    finishFirstStep.resolve()
    await a.whenIdle()
    await settlement.flush()
  }
})

it('interrupts a real wait with human input while a question and handoff for the same delegate remain open', async () => {
  enableNativeWait()
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a')
  const releaseA = Promise.withResolvers<void>()
  let chiefStep = 0
  model.script = async request => {
    if (request.sessionId === a.id) {
      await releaseA.promise
      return { text: 'Slow check complete.' }
    }
    switch (chiefStep++) {
      case 0: return { calls: [
        hostMessage('Operator A', 'Can you check the inputs?', 'question'),
        hostMessage('Operator A', 'Take over the slow check.', 'handoff'),
      ] }
      case 1: return { calls: [hostWait] }
      default: return { text: 'Chief answered the user interruption.' }
    }
  }
  const run = prompt(chief.id, 'Wait for the slow check.')
  try {
    await vi.waitFor(() => expect(hostToolCalls(chief, 'wait_agent')).toHaveLength(1))
    const chiefBinding = rootBinding(team.seats.find(seat => seat.seatId === 'chief')!)
    const active = await federationRuntime().settlement.activeDelegationsOf(team.run.runId, chiefBinding)
    expect(active.map(edge => edge.toSeatId)).toEqual(['operator-a', 'operator-a'])
    expect(hostWaitResults(chief)).toEqual([])
    chief.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Pause to answer this now.' }] }))
    await run
    expect(hostWaitResults(chief)).toEqual([{
      allSettled: false, activeDelegations: ['Operator A'], timedOut: false, reason: 'input_arrived',
      directReportsLoad: [
        { seat: 'Operator A', status: 'running', openDelegations: 2, unreadBufferedReports: 0 },
        { seat: 'Operator B', status: 'idle', openDelegations: 0, unreadBufferedReports: 0 },
      ],
    }])
    expect(a.status).toBe('running')
    expect(hostContext(chief)).toContain('Pause to answer this now.')
  } finally {
    releaseA.resolve()
    await Promise.allSettled([run, a.whenIdle()])
    await federationRuntime().settlement.flush()
  }
}, 15_000)

it('flips resolved tools after idle leadership transfer and projects the latest charter and brief before dispatch', async () => {
  const team = await org()
  const lead = hostAgent(team, 'chief'), manager = hostAgent(team, 'manager'), promoted = hostAgent(team, 'worker')
  const { settlement } = federationRuntime()
  const supervisorTools = ['update_team_charter', 'update_scoped_brief', 'interrupt_agent']
  const checkTools = async (agent: HostAgent, expected: string[]) => {
    const offered = new Set(ToolStep.capture(ctx.tools, agent).declarations.map(t => t.name))
    expect(supervisorTools.filter(name => offered.has(name))).toEqual(expected)
    expect(offered.has('wait_agent')).toBe(false)
    expect(offered.has('send_message')).toBe(true)
  }
  const lastNotice = (agent: HostAgent, kind: string) => agent.session.ownEvents()
    .filter(event => event.type === 'user/message').findLast(event => event.data.source.kind === kind)
  const noticeText = (agent: HostAgent, kind: string) => hostText(lastNotice(agent, kind)?.data.content ?? [])

  await checkTools(lead, ['update_team_charter', 'interrupt_agent'])
  await checkTools(manager, ['update_scoped_brief', 'interrupt_agent'])
  await checkTools(promoted, [])
  const initialCharter = 'Initial charter: validate the published API before handing off.'
  const charterWrite = await hostTool(lead, { name: 'update_team_charter', args: { text: initialCharter } })
  expect(charterWrite.isError, hostText(charterWrite.content)).toBeFalsy()
  await prompt(lead.id, 'Read the team charter.')
  expect(noticeText(lead, 'team-policy')).toContain('<team-leader-policy')
  await settlement.flush()
  expect(ctx.agents.list().every(agent => agent.status === 'idle')).toBe(true)

  const parentBySeat = { chief: 'manager', manager: 'worker', worker: null, sibling: 'manager' } as const
  const moved = await service.commitTeamReorg({
    runId: team.run.runId, expectedTopologyRevision: team.run.topologyRevision, operationId: 'wave-swap-chief',
    draft: { leaderSeatId: 'worker', seats: team.seats.map(({ status: _, tenure: __, updatedAt: ___, ...seat }) =>
      ({ ...seat, parentSeatId: parentBySeat[seat.seatId as keyof typeof parentBySeat] })) },
  })
  expect(moved.run.leaderSeatId).toBe('worker')
  await checkTools(promoted, ['update_team_charter', 'interrupt_agent'])
  await checkTools(manager, ['update_scoped_brief', 'interrupt_agent'])
  await checkTools(lead, [])

  await prompt(promoted.id, 'Inspect the inherited charter.')
  expect(noticeText(promoted, 'team-charter')).toContain(initialCharter)
  expect(noticeText(promoted, 'team-policy')).toContain('<team-leader-policy')
  await prompt(lead.id, 'Inspect the post-transfer scope.')
  expect(noticeText(lead, 'team-policy')).toContain('<team-member-policy')
  expect(noticeText(lead, 'team-topology')).toContain('Previous authority over the former scope is revoked.')
  await settlement.flush()
  await manager.whenIdle()

  const latestCharter = 'Revised charter: run the compatibility suite before publishing.'
  const dispatch = 'Start the compatibility check under the revised charter.'
  let issued = false
  model.script = async request => {
    if (request.sessionId !== promoted.id || issued) return { text: 'Acknowledged the compatibility check.' }
    issued = true
    return { calls: [
      { name: 'update_team_charter', args: { text: latestCharter } },
      hostMessage('Manager', dispatch, 'assign'),
    ] }
  }
  const requestStart = model.requests.length
  await prompt(promoted.id, 'Revise the charter, then dispatch.')
  await manager.whenIdle()
  await settlement.flush()
  const firstDispatch = model.requests.slice(requestStart).find(request => request.sessionId === manager.id)
  const context = JSON.stringify(firstDispatch?.messages)
  expect(context).toContain(dispatch)
  expect(context).toContain(latestCharter)
  expect(noticeText(manager, 'team-charter')).toContain(latestCharter)
})

it('enforces real task readiness and write-scope warnings, then reports readable Gen 1 and Gen 2 labels', async () => {
  const seatId = crypto.randomUUID()
  const team = await wavePair(seatId)
  const lead = hostAgent(team, 'chief'), first = hostAgent(team, seatId), second = hostAgent(team, 'operator-b')
  const { settlement } = federationRuntime()
  const runTaskTool = async (agent: HostAgent, name: string, args: Record<string, unknown>) => {
    const result = await hostTool(agent, { name, args })
    expect(result.isError, hostText(result.content)).toBeFalsy()
    return result.value
  }
  const head = await runTaskTool(lead, 'team_task_create', { title: 'Implement the API', owner: 'Operator A',
    writeScopes: ['src/api'] }) as { taskId: string }
  const blocked = await runTaskTool(lead, 'team_task_create', { title: 'Integrate the API', owner: 'Operator B',
    blockedBy: [head.taskId], writeScopes: ['src/api/client.ts'] }) as { taskId: string }
  expect([head.taskId, blocked.taskId]).toEqual(['task-1', 'task-2'])
  const projected = () => runTaskTool(lead, 'team_task_list', {})
  const initialTasks = await projected()
  expect(initialTasks).toMatchObject({ tasks: expect.arrayContaining([
    expect.objectContaining({ taskId: head.taskId, owner: 'Operator A', status: 'pending', ready: true,
      writeScopeWarnings: ['write scopes overlap with ' + blocked.taskId] }),
    expect.objectContaining({ taskId: blocked.taskId, status: 'pending', ready: false }),
  ]) })
  const detail = await runTaskTool(lead, 'team_task_get', { taskId: head.taskId })
  expect(detail).toMatchObject({ task: { owner: 'Operator A' } })
  expect(JSON.stringify(initialTasks)).not.toContain(seatId)
  expect(JSON.stringify(detail)).not.toContain(seatId)
  const complete = (taskId: string) => ({ name: 'team_task_update', args: { taskId, action: 'complete' } })
  const forbidden = await hostTool(second, complete(blocked.taskId))
  expect(forbidden.isError).toBe(true)
  expect(hostText(forbidden.content)).toContain('blocked by incomplete dependencies')
  await runTaskTool(first, 'team_task_update', complete(head.taskId).args)
  expect(await projected()).toMatchObject({ tasks: expect.arrayContaining([
    expect.objectContaining({ taskId: head.taskId, status: 'completed' }),
    expect.objectContaining({ taskId: blocked.taskId, status: 'pending', ready: true, writeScopeWarnings: [] }),
  ]) })
  await runTaskTool(second, 'team_task_update', complete(blocked.taskId).args)
  expect(await projected()).toMatchObject({ tasks: [
    expect.objectContaining({ status: 'completed' }), expect.objectContaining({ status: 'completed' }),
  ] })

  async function runGeneration(operator: HostAgent, generation: number) {
    model.script = async request => ({ text: request.sessionId === operator.id ? 'Generation check complete.' : 'Received.' })
    const assigned = await hostTool(lead, hostMessage('Operator A', 'Verify generation ' + generation, 'assign'))
    expect(assigned.isError, hostText(assigned.content)).toBeFalsy()
    await operator.whenIdle()
    await settlement.flush()
    await lead.whenIdle()
    const report = hostReports(lead).at(-1)!
    expect(report.source).toMatchObject({ senderGeneration: generation, senderName: 'Operator A' })
    const text = hostText(report.content)
    expect(text).toMatch(new RegExp('^\\[Operator A \\(gen ' + generation + '\\) · turn '))
    expect(text).not.toContain(seatId)
  }
  await runGeneration(first, 1)
  const reset = await service.resetSeat({ seatId, generation: 1, handoff: 'Run the verification again.' })
  expect(reset.currentGeneration).toBe(2)
  await runGeneration(ctx.agents.get(reset.currentSessionId as SessionId)!, 2)
  expect(hostReports(lead)).toHaveLength(2)
})

async function giveOpenQuestion(chief: HostAgent, child: HostAgent) {
  let asked = false
  model.script = async request => {
    if (request.sessionId === child.id && !asked) {
      asked = true
      return { calls: [hostMessage('Chief', 'Which input should I use?', 'question')] }
    }
    return { text: 'Which input should I use?' }
  }
  const assignment = await hostTool(chief, hostMessage('Operator A', 'Check the result.', 'assign'))
  expect(assignment.isError, hostText(assignment.content)).toBeFalsy()
  await child.whenIdle()
  await federationRuntime().settlement.flush()
  await chief.whenIdle()
  expect(asked).toBe(true)
  expect(child.status).toBe('idle')
}

async function giveStalledDelegation(chief: HostAgent, child: HostAgent) {
  const { settlement } = federationRuntime()
  const settle = settlement.settle.bind(settlement)
  const skip = vi.spyOn(settlement, 'settle').mockImplementation(async (from, ...rest) => {
    if (from.sessionId === child.id) {
      skip.mockRestore()
      return undefined
    }
    return settle(from, ...rest)
  })
  model.script = async () => ({ text: 'Paused before settlement.' })
  try {
    const assignment = await hostTool(chief, hostMessage('Operator A', 'Check the result.', 'assign'))
    expect(assignment.isError, hostText(assignment.content)).toBeFalsy()
    await child.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    expect(child.status).toBe('idle')
  } finally {
    skip.mockRestore()
  }
}

function observeHostWait(agent: HostAgent) {
  if (!agent.ctx.tools.get('subagent', agent)) enableNativeWait(agent)
  let done = false
  const result = hostTool(agent, hostWait, AbortSignal.timeout(4_000)).then(outcome => {
    expect(outcome.isError, hostText(outcome.content)).toBeFalsy()
    return outcome.value
  }).finally(() => { done = true })
  // Keep bounded cleanup separate from test assertions on the original promise.
  void result.catch(() => {})
  return { result, finished: () => done }
}

const stabilityElapsed = () => new Promise<void>(resolve => setTimeout(resolve, 300))
const idleResult = (name: string) => ({
  reason: 'delegations_idle', allSettled: false, timedOut: false, activeDelegations: [name], idleDelegations: [name],
})

it('redacts multiple cross-branch write conflicts on create, edit, claim, list and get', async () => {
  const team = await wavePair('operator-a', true)
  const leaf = hostAgent(team, 'delegate'), manager = hostAgent(team, 'operator-a'), remote = hostAgent(team, 'operator-b')
  const run = async (agent: HostAgent, name: string, args: Record<string, unknown>) => {
    const result = await hostTool(agent, { name, args })
    expect(result.isError, hostText(result.content)).toBeFalsy()
    return result.value
  }
  for (const title of ['private-alpha', 'private-beta'])
    await run(remote, 'team_task_create', { title, writeScopes: ['src/' + title] })
  await run(manager, 'team_task_create', { title: 'visible', writeScopes: ['src/local'] })
  const warnings = { writeScopeWarnings: ['write scopes overlap with task-3'], externalWriteConflict: true }
  const taskId = 'task-4'
  expect(await run(leaf, 'team_task_create', { title: 'integrate', writeScopes: ['src'] }))
    .toEqual({ taskId, revision: 4, ...warnings })
  expect(await run(leaf, 'team_task_update', { taskId, action: 'edit', writeScopes: ['src/local'] }))
    .toEqual({ revision: 5, writeScopeWarnings: warnings.writeScopeWarnings, externalWriteConflict: false })
  expect(await run(leaf, 'team_task_update', { taskId, action: 'edit', writeScopes: ['./src/'] }))
    .toEqual({ revision: 6, ...warnings })
  expect(await run(leaf, 'team_task_update', { taskId, action: 'claim' })).toEqual({ revision: 7, ...warnings })
  const detail = await run(leaf, 'team_task_get', { taskId })
  const list = await run(leaf, 'team_task_list', {})
  expect(detail).toMatchObject({ task: { taskId, ...warnings } })
  expect(list).toMatchObject({ tasks: [{ taskId: 'task-3' }, { taskId, ...warnings }] })
  expect(JSON.stringify([detail, list])).not.toMatch(/private-|task-[12]|Operator B|operator-b|externalWriteConflictCount/)
  expect(await run(manager, 'team_task_update', { taskId, action: 'reassign', owner: 'Operator A' }))
    .toEqual({ revision: 8, externalWriteConflict: false,
      writeScopeWarnings: ['task-1', 'task-2', 'task-3'].map(id => 'write scopes overlap with ' + id) })
})

it('rechecks the DSH Go topology inside the write transaction before creating a brief', async () => {
  const { run: { runId, topologyRevision } } = await wavePair()
  const runtime = federationRuntime()
  const before = await runtime.listBriefs(runId)
  expect(await runtime.saveScopedBrief({ runId, ownerSeatId: 'chief', expectedHash: null,
    text: 'Obsolete draft' }, topologyRevision - 1)).toEqual({ ok: false, error: 'BRIEF_CONFLICT' })
  expect(await runtime.listBriefs(runId)).toEqual(before)
})

it.each(['before journal', 'before journal with read retry', 'before send', 'unconfirmed splice', 'after splice', 'after disposal'])(
  'recovers a durable turn %s without opening the sender and claims it only once', async point => {
    const team = await wavePair()
    const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
    const { settlement, transport } = federationRuntime()
    const send = transport.sendSettlements.bind(transport)
    const sessions = ctx.sessions as unknown as { flush(session: Session): Promise<boolean> }
    const flush = sessions.flush.bind(sessions)
    const durable = vi.spyOn(sessions, 'flush').mockImplementation(async session => {
      const ok = await flush(session)
      return point === 'unconfirmed splice' && session.id === chief.id ? false : ok
    })
    const hold = Promise.withResolvers<void>()
    const maintenance = chief.runMaintenance(() => hold.promise)
    // A−: the native terminal record is durable but settlement has not begun.
    const beforeJournal = point.startsWith('before journal')
    const skipped = beforeJournal ? vi.spyOn(settlement, 'settle').mockResolvedValueOnce(undefined) : undefined
    const outbound = vi.spyOn(transport, 'sendSettlements').mockImplementationOnce(async messages => {
      if (point !== 'before send') {
        const result = await send(messages)
        if (point !== 'after splice') return result
      }
      throw new Error('simulated crash before committing settlement status')
    })
    const logs = join(folder, 'logs'), snapshot = join(folder, 'snapshot')
    try {
      model.reply = 'DONE-W'
      const assigned = await hostTool(chief, hostMessage('Operator A', 'Finish work', 'assign'))
      expect(assigned.isError).toBeFalsy()
      await child.whenIdle()
      await settlement.flush()
      expect(outbound).toHaveBeenCalledTimes(beforeJournal ? 0 : 1)
      expect(chief.inbox.nextTurn).toHaveLength(point.startsWith('before') ? 0 : 1)
      expect(await flush(child.session)).toBe(true)
      if (beforeJournal) {
        const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
        expect(await settlement.activeDelegationsOf(parent.runId, parent)).toHaveLength(1)
        expect(skipped).toHaveBeenCalledWith(expect.objectContaining({ sessionId: child.id }), child.session,
          expect.any(Array), expect.objectContaining({ type: 'turn/end', data: expect.objectContaining({ reason: { kind: 'completed' } }) }))
        const path = join(folder, 'federation', 'settlements-' + federationDigest(parent.runId) + '.json')
        await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      }
      if (point === 'unconfirmed splice')
        expect(await outbound.mock.results[0].value).toMatchObject([{ status: 'unconfirmed' }])
      // Snapshot before normal dispose would durably cancel the queued report.
      if (point.endsWith('splice')) await cp(logs, snapshot, { recursive: true })
    } finally {
      chief.cancel({ kind: 'disposed' })
      hold.resolve()
      await maintenance
      skipped?.mockRestore()
      durable.mockRestore()
      outbound.mockRestore()
    }
    await ctx.fiber.dispose()
    if (point.endsWith('splice')) {
      await rm(logs, { recursive: true })
      await cp(snapshot, logs, { recursive: true })
    }
    const restart = async (retry = false) => {
      let blocked = 0
      let restore: (() => void) | undefined
      await boot(false, 'native', () => {
        if (!retry) return
        const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
        const spy = vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (id, options) => {
          if (id === child.id) {
            blocked++
            throw new Error('sender log temporarily unavailable')
          }
          return observe(id, options)
        })
        restore = () => spy.mockRestore()
      })
      await service.getFederatedTeam({ runId: team.run.runId })
      restore?.()
      if (retry) {
        expect(blocked).toBe(1)
        expect(ctx.agents.get(chief.id)).toBeUndefined()
        expect(model.requests).toHaveLength(0)
        await ctx.sessionController.resolveAgent(chief.id)
      }
      await federationRuntime().settlement.flush()
      expect(ctx.agents.get(child.id)).toBeUndefined()
    }
    await restart(point.endsWith('read retry'))
    const restored = hostAgent(team, 'chief')
    expect(restored).toBeDefined()
    await restored.whenIdle()
    await federationRuntime().settlement.flush()
    const claims = async (agent: HostAgent) => (await agent.session.readEvents(agent.session.inheritedEventCount)).filter(e =>
      e.type === 'user/message' && e.data.source.kind === 'agent-message' && hostText(e.data.content).includes('DONE-W'))
    expect(await claims(restored)).toHaveLength(1)
    const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
    expect(await federationRuntime().settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])
    expect(new Set(hostReports(restored).map(m => m.id)).size).toBe(1)
    if (point !== 'after disposal') expect(hostReports(restored)).toHaveLength(1)
    expect(model.requests.map(r => r.sessionId)).toEqual([chief.id])
    await ctx.fiber.dispose()
    await restart()
    await ctx.sessionController.resolveAgent(chief.id)
    const again = hostAgent(team, 'chief')
    await again.whenIdle()
    expect(await claims(again)).toHaveLength(1)
    expect([...again.inbox.nextStep, ...again.inbox.nextTurn]).toEqual([])
    expect(model.requests).toHaveLength(0)
  }, 15_000)

// Existing parked messages from v5 must still be consumable after an upgrade.
function legacyNotice(from: HostAgent, child: HostAgent, text: string) {
  const source = { kind: 'agent-message', form: 'relay', senderSessionId: from.id, senderName: 'Chief',
    senderSeatId: 'chief', deliveryId: crypto.randomUUID(), deliveryMode: 'inject', deliveryKind: 'direct',
    causality: 'notice', relation: 'child', intent: 'notice' } as const
  child.inject(createUserMessage({ source, content: [{ type: 'text', text }] }))
}

it('rejects new idle notices but claims a legacy parked notice exactly once across restarts', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const note = 'FYI: the staging data was refreshed.'
  const result = await hostTool(chief, hostMessage('Operator A', note, 'notice'))
  expect(result.value).toMatchObject({ status: 'not_sent', accepted: false, reason: 'recipient_idle', recipientWoken: false })
  expect(child.inbox.nextStep).toEqual([])
  legacyNotice(chief, child, note)
  expect(child.inbox.nextStep).toHaveLength(1)
  expect(child.inbox.nextStep[0].source).toMatchObject({
    deliveryMode: 'inject', intent: 'notice', causality: 'notice', deliveryKind: 'direct', relation: 'child',
  })
  const id = child.inbox.nextStep[0].id
  expect(child.status).toBe('idle')
  expect(model.requests).toHaveLength(0)
  expect(await federationRuntime().settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])

  const restart = async () => {
    await ctx.fiber.dispose()
    await boot()
    await service.getFederatedTeam({ runId: parent.runId })
    for (const agent of [chief, child]) {
      const restored = await ctx.sessionController.resolveAgent(agent.id)
      if ('error' in restored) throw restored.error
    }
    expect(model.requests).toHaveLength(0)
    return hostAgent(team, 'operator-a')
  }
  const restored = await restart()
  expect(restored.status).toBe('idle')
  expect(restored.inbox.nextStep.map(m => m.id)).toEqual([id])
  const { settlement } = federationRuntime()
  expect(await settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])
  const assign = await hostTool(hostAgent(team, 'chief'), hostMessage('Operator A', 'Check the refreshed data.', 'assign'))
  expect(assign.isError, hostText(assign.content)).toBeFalsy()
  await restored.whenIdle()
  await settlement.flush()
  await hostAgent(team, 'chief').whenIdle()
  expect(hostContext(restored)).toContain(note)
  expect(hostContext(restored)).toContain('Check the refreshed data.')
  expect(hostReports(hostAgent(team, 'chief'))).toHaveLength(1)
  const consumed = await restart()
  expect(consumed.inbox.nextStep).toHaveLength(0)
  expect(consumed.session.ownEvents().filter(e => e.type === 'user/message' && e.data.id === id)).toHaveLength(1)
}, 15_000)

it.each([
  { work: true, notice: true },
  { work: false, notice: true },
  { work: false, notice: false },
])('delivers the same final answer after dispatch (work=$work, upward notice=$notice)', async ({ work, notice }) => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const { settlement } = federationRuntime()
  const path = join(cwd, 'verified.txt')
  const answer = 'Verification complete. The result is 42.'
  const steps: ScriptedCall[] = []
  if (work) steps.push({ name: 'write', args: { file_path: path, content: '42' } })
  if (notice) steps.push(hostMessage('Chief', 'FYI: ready for delivery.', 'notice'))
  const finish = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  model.script = async request => {
    if (request.sessionId !== child.id) return { text: 'Received.' }
    const call = steps.shift()
    if (call) return { calls: [call] }
    ready.resolve()
    await finish.promise
    return { text: answer }
  }
  try {
    const assigned = await hostTool(chief, hostMessage('Operator A', 'Verify the result.', 'assign'))
    expect(assigned.isError, hostText(assigned.content)).toBeFalsy()
    await ready.promise
    if (work) expect(await readFile(path, 'utf8')).toBe('42')
    expect(await settlement.activeDelegationsOf(parent.runId, parent)).toHaveLength(1)
    expect(chief.inbox.nextStep).toEqual([])
    if (notice) {
      const result = child.session.ownEvents().filter(e => e.type === 'tool/result').at(-1)!
      expect(result.data.message.isError).toBe(true)
      expect(hostText(result.data.message.content)).toMatch(/notice.*question.*end your turn/)
    }
    expect(chief.status).toBe('idle')
    expect(hostReports(chief)).toHaveLength(0)
  } finally {
    finish.resolve()
    await child.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
  }
  expect(hostReports(chief).map(m => hostText(m.content).split('\n').slice(1).join('\n'))).toEqual([answer])
  expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(1)
  expect(await settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])
})

it('keeps a peer-only turn silent when a downward notice is read alongside the peer question', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a'), peer = hostAgent(team, 'operator-b')
  const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const { settlement } = federationRuntime()
  expect((await hostTool(chief, hostMessage('Operator A', 'No action required.', 'notice'))).value)
    .toMatchObject({ status: 'not_sent', recipientWoken: false })
  legacyNotice(chief, child, 'No action required.')
  expect(await settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])
  expect((await hostTool(peer, hostMessage('Operator A', 'Is the check complete?', 'question'))).isError).toBeFalsy()
  await child.whenIdle()
  await settlement.flush()
  expect(hostContext(child)).toContain('No action required.')
  expect(hostContext(child)).toContain('Is the check complete?')
  expect(hostReports(chief)).toEqual([])
  expect(await settlement.activeDelegationsOf(parent.runId, parent)).toEqual([])
})

it.each(['question', 'settlement'])('keeps a running wait intact until a real %s arrives after a notice', async wake => {
  enableNativeWait()
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'operator-a'), child = hostAgent(team, 'delegate'), peer = hostAgent(team, 'operator-b')
  const parent = rootBinding(team.seats.find(s => s.seatId === 'operator-a')!)
  const { settlement } = federationRuntime()
  const finish = Promise.withResolvers<void>()
  const note = 'FYI: halfway through the verification.'
  child.ctx.tools.register({
    name: 'finish_verification', description: 'Finish the verification.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'Verified' }] },
    execute: async () => 'Verified',
  })
  let chiefStep = 0, childStep = 0
  model.script = async request => {
    if (request.sessionId === chief.id) {
      switch (chiefStep++) {
        case 0: return { calls: [hostMessage('Delegate', 'Verify.', 'assign')] }
        case 1: return { calls: [hostWait] }
        default: return { text: 'Chief read both messages.' }
      }
    }
    if (request.sessionId !== child.id) return { text: 'Received.' }
    switch (childStep++) {
      case 0:
        await finish.promise
        return wake === 'question' ? { calls: [hostMessage('Operator A', 'Which version?', 'question')] }
          : { calls: [{ name: 'finish_verification' }] }
      default: return { text: wake === 'question' ? 'Which version?' : 'Verification finished.' }
    }
  }
  const run = prompt(chief.id, 'Coordinate verification.')
  try {
    await vi.waitFor(() => expect(hostToolCalls(chief, 'wait_agent')).toHaveLength(1))
    await vi.waitFor(() => expect(childStep).toBe(1))
    const receipt = await hostTool(peer, hostMessage('Operator A', note, 'notice'))
    expect(receipt.value).toMatchObject({ status: 'confirmed', recipientWoken: false })
    expect(receipt.value).toHaveProperty('deliveryEffect', 'queued_for_running_turn')
    await stabilityElapsed()
    expect(chief.inbox.nextStep.some(m => hostText(m.content).includes(note))).toBe(true)
    expect(hostWaitResults(chief)).toEqual([])
    expect(chiefStep).toBe(2)
    expect(await settlement.activeDelegationsOf(parent.runId, parent)).toHaveLength(1)
    finish.resolve()
    await run
    await child.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    expect(hostWaitResults(chief)).toMatchObject([{ reason: wake === 'question' ? 'queued_input_waiting' : 'all_settled', allSettled: wake !== 'question' }])
    expect(hostContext(chief)).toContain(note)
    expect(hostContext(chief)).toContain(wake === 'question' ? 'Which version?' : 'Verification finished.')
    expect(await settlement.activeDelegationsOf(parent.runId, parent)).toHaveLength(wake === 'question' ? 1 : 0)
  } finally {
    finish.resolve()
    await Promise.allSettled([run, child.whenIdle()])
    await settlement.flush()
  }
}, 15_000)

it('detects three-level idle delegations without parking idle notices, including a notice during the stability window', async () => {
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'operator-a'), leaf = hostAgent(team, 'delegate')
  const parent = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const { settlement } = federationRuntime()
  const settle = settlement.settle.bind(settlement)
  const skipLeaf = vi.spyOn(settlement, 'settle').mockImplementation(async (from, ...rest) => {
    if (from.sessionId === leaf.id) {
      skipLeaf.mockRestore()
      return undefined
    }
    return settle(from, ...rest)
  })
  let managerStep = 0
  model.script = async request => {
    if (request.sessionId === manager.id && managerStep++ === 0)
      return { calls: [hostMessage('Delegate', 'Check the detail.', 'assign')] }
    return { text: 'Work paused.' }
  }
  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Coordinate.', 'assign'))).isError).toBeFalsy()
    await manager.whenIdle()
    await leaf.whenIdle()
    await manager.whenIdle()
    await settlement.flush()
  } finally {
    skipLeaf.mockRestore()
  }
  expect(hostReports(chief)).toEqual([])
  expect(hostReports(manager)).toEqual([])
  expect((await settlement.openSubtreeOf(parent)).edgeIds.size).toBe(2)
  const steps = model.requests.length
  const wait = observeHostWait(chief)
  await new Promise(resolve => setTimeout(resolve, 60))
  expect((await hostTool(manager, hostMessage('Delegate', 'Noted.', 'notice'))).value).toMatchObject({ accepted: false, reason: 'recipient_idle' })
  expect((await hostTool(chief, hostMessage('Operator A', 'No new work.', 'notice'))).value).toMatchObject({ accepted: false, reason: 'recipient_idle' })
  expect(chief.inbox.nextStep).toEqual([])
  await expect(wait.result).resolves.toEqual({ ...idleResult('Operator A'), directReportsLoad: [
    { seat: 'Operator A', status: 'idle', openDelegations: 1, unreadBufferedReports: 0 },
    { seat: 'Operator B', status: 'idle', openDelegations: 0, unreadBufferedReports: 0 },
  ] })
  expect(model.requests).toHaveLength(steps)
  expect((await settlement.openSubtreeOf(parent)).edgeIds.size).toBe(2)
  for (const seat of [manager, leaf]) {
    expect(seat.status).toBe('idle')
    expect(seat.inbox.nextStep).toEqual([])
  }
})

it('keeps delegation open when a child outputs waiting text after an upward question, and settles after supervisor reply', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  const { settlement, transport } = federationRuntime()
  let childTurn = 0
  model.script = async request => {
    if (request.sessionId !== child.id) return { text: 'Acknowledged.' }
    childTurn++
    if (childTurn === 1) return { calls: [hostMessage('Chief', 'Keep the optional section?', 'question')] }
    if (childTurn === 2) return { text: '已发送，等待答复。' }
    return { text: 'All four required sections verified.' }
  }
  expect((await hostTool(chief, hostMessage('Operator A', 'Verify the document.', 'assign'))).isError).toBeFalsy()
  await child.whenIdle()
  await settlement.flush()
  await transport.flushCoalescedQuestions(chief.id)
  await chief.whenIdle()
  // Waiting text after question with zero subsequent work tools MUST NOT prematurely close the delegation!
  expect(hostContext(child)).toContain('[Supervisor message · Chief · assign]')
  expect(hostContext(chief)).toContain('[Direct report · Operator A · question]')
  expect(hostReports(chief)).toHaveLength(0)
  expect(await settlement.activeDelegationsOf(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'chief')!))).toHaveLength(1)

  // Once supervisor replies, child finishes and settles cleanly!
  expect((await hostTool(chief, hostMessage('Operator A', 'Yes, keep the optional section.', 'question'))).isError).toBeFalsy()
  await child.whenIdle()
  await settlement.flush()
  await chief.whenIdle()
  expect(hostReports(chief).map(m => hostText(m.content))).toEqual([expect.stringContaining('All four required sections verified.')])
  await expect(observeHostWait(chief).result).resolves.toMatchObject({ reason: 'all_settled', allSettled: true })
})

it('keeps the delegation idle after a pure question is read, until the supervisor responds', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  await giveOpenQuestion(chief, child)
  expect(hostReports(chief)).toHaveLength(0)
  await expect(observeHostWait(chief).result).resolves.toMatchObject(idleResult('Operator A'))
})

it('preserves a read three-level escalation chain and delivers the final report after the root replies', async () => {
  enableNativeWait()
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'operator-a'), leaf = hostAgent(team, 'delegate')
  const { settlement } = federationRuntime()
  const askManager = Promise.withResolvers<void>()
  let managerStep = 0, leafStep = 0
  model.script = async request => {
    if (request.sessionId === manager.id) {
      switch (managerStep++) {
        case 0: return { calls: [hostMessage('Delegate', 'Check the leaf input.', 'assign')] }
        case 1: return { text: 'Waiting for the delegate.' }
        case 2: return { calls: [hostMessage('Chief', 'How should I answer my delegate?', 'question')] }
        case 3: return { text: 'How should I answer my delegate?' }
        case 4: return { calls: [hostMessage('Delegate', 'Use the current input.', 'question')] }
        case 5: return { calls: [hostWait] }
        default: return { text: 'Manager delivered the verified result.' }
      }
    }
    if (request.sessionId === leaf.id) {
      switch (leafStep++) {
        case 0:
          await askManager.promise
          return { calls: [hostMessage('Operator A', 'Which input do I use?', 'question')] }
        case 1: return { text: 'Which input do I use?' }
        default: return { text: 'Delegate verified the current input.' }
      }
    }
    return { text: 'Chief acknowledged.' }
  }
  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Coordinate the input check.', 'assign'))).isError).toBeFalsy()
    await manager.whenIdle()
    askManager.resolve()
    await vi.waitFor(() => expect(managerStep).toBe(4), { timeout: 4_000 })
    await leaf.whenIdle()
    await manager.whenIdle()
    await settlement.flush()
    await vi.waitFor(() => expect(chief.session.ownEvents().some(e =>
      e.type === 'user/message' && e.data.source.kind === 'agent-message' && 'intent' in e.data.source && e.data.source.intent === 'question')).toBe(true), { timeout: 4_000 })
    await chief.whenIdle()
    expect(hostReports(chief)).toHaveLength(0)
    await expect(observeHostWait(chief).result).resolves.toMatchObject(idleResult('Operator A'))
    await expect(observeHostWait(manager).result).resolves.toMatchObject(idleResult('Delegate'))

    expect((await hostTool(chief, hostMessage('Operator A', 'Unblock the delegate with the current input.', 'question'))).isError).toBeFalsy()
    await vi.waitFor(() => expect(hostReports(chief)).toHaveLength(1))
    await settlement.flush()
    await chief.whenIdle()
    expect(hostText(hostReports(chief)[0].content)).toContain('Manager delivered the verified result.')
    expect(hostContext(manager)).toContain('Delegate verified the current input.')
    await expect(observeHostWait(chief).result).resolves.toMatchObject({ reason: 'all_settled', activeDelegations: [] })
  } finally {
    askManager.resolve()
    await Promise.allSettled([leaf.whenIdle(), manager.whenIdle()])
    await settlement.flush()
  }
})

it.each(['report first', 'assign first', 'unread result'])('prevents premature manager delivery (%s)', async order => {
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'operator-a'), leaf = hostAgent(team, 'delegate')
  const root = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const { settlement } = federationRuntime()
  const release = Promise.withResolvers<void>()
  const partial = hostMessage('Chief', 'Partial only', 'report')
  const work = hostMessage('Delegate', 'Verify the details.', 'assign')
  let step = 0
  model.script = async request => {
    if (request.sessionId === leaf.id) {
      await release.promise
      return { text: 'Verified detail.' }
    }
    if (request.sessionId !== manager.id) return { text: 'Received.' }
    if (step++ === 0) return { calls: order === 'unread result' ? [work] :
      order === 'report first' ? [partial, work] : [work, partial] }
    if (order === 'unread result' && step === 2) {
      release.resolve()
      await vi.waitFor(() => expect([...manager.inbox.nextStep, ...manager.inbox.nextTurn].some(m => hostText(m.content).includes('Verified detail.'))).toBe(true))
      return { calls: [partial] }
    }
    return { text: JSON.stringify(request.messages).includes('Verified detail.') ? 'Integrated final.' : 'Still waiting.' }
  }
  try {
    await hostTool(chief, hostMessage('Operator A', 'Coordinate.', 'assign'))
    await manager.whenIdle()
    await settlement.flush()
    const results = manager.session.ownEvents().filter(e => e.type === 'tool/result')
    expect(results.some(e => !e.data.message.isError && hostText(e.data.message.content).includes('"reason":"delegations_pending"'))).toBe(true)
    if (order !== 'unread result') {
      expect(chief.session.ownEvents().filter(e => e.type === 'turn/start')).toHaveLength(0)
      expect((await settlement.openSubtreeOf(root)).edgeIds.size).toBe(2)
    }
  } finally {
    release.resolve()
    await leaf.whenIdle()
    await settlement.flush()
    await manager.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
  }
  expect(hostReports(chief).map(m => hostText(m.content).split('\n').at(-1))).toEqual(['Integrated final.'])
  expect(hostContext(chief)).not.toContain('Partial only')
  expect((await settlement.openSubtreeOf(root)).edgeIds.size).toBe(0)
})

it.each(['automatic', 'direct'])('keeps a consumed child result while delivery confirmation lags (%s)', async mode => {
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'operator-a'), leaf = hostAgent(team, 'delegate')
  const { settlement, transport } = federationRuntime()
  const proceed = Promise.withResolvers<void>(), acknowledge = Promise.withResolvers<void>()
  const send = transport.sendSettlements.bind(transport)
  const held = vi.spyOn(transport, 'sendSettlements').mockImplementationOnce(async messages => {
    const results = await send(messages)
    await acknowledge.promise
    return results
  })
  let step = 0
  model.script = async request => {
    if (request.sessionId === leaf.id) {
      await proceed.promise
      return { text: 'Reviewable result.' }
    }
    if (request.sessionId !== manager.id) return { text: 'Received.' }
    if (step++ === 0) return { calls: [hostMessage('Delegate', 'Check.', 'assign')] }
    if (step === 2) return { text: 'Still waiting.' }
    if (step === 3 && mode === 'direct') return { calls: [hostMessage('Chief', 'Reviewed final.', 'report')] }
    return { text: 'Reviewed final.' }
  }
  try {
    await hostTool(chief, hostMessage('Operator A', 'Coordinate.', 'assign'))
    await manager.whenIdle()
    await settlement.flush()
    proceed.resolve()
    await vi.waitFor(() => expect(step).toBeGreaterThanOrEqual(3))
    await manager.whenIdle()
    expect(hostContext(manager)).toContain('Reviewable result.')
    if (mode === 'direct') expect(hostContext(manager)).toContain('accepted')
  } finally {
    proceed.resolve()
    acknowledge.resolve()
    await leaf.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    held.mockRestore()
  }
  const delivered = chief.session.ownEvents().filter(e => e.type === 'agent/inbox/spliced')
    .flatMap(e => e.data.inserted).filter(m => hostText(m.content).includes('Reviewed final.'))
  expect(delivered.map(m => m.source)).toMatchObject([{ deliveryKind: mode === 'direct' ? 'direct' : 'settlement' }])
})

it('waits through a working grandchild and its in-flight settlement to an idle manager', async () => {
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'operator-a'), leaf = hostAgent(team, 'delegate')
  const { settlement, transport } = federationRuntime()
  const releaseLeaf = Promise.withResolvers<void>()
  const inFlight = Promise.withResolvers<void>(), releaseDelivery = Promise.withResolvers<void>()
  const send = transport.sendSettlements.bind(transport)
  const held = vi.spyOn(transport, 'sendSettlements').mockImplementationOnce(async messages => {
    expect(messages[0]?.from.sessionId).toBe(leaf.id)
    inFlight.resolve()
    await releaseDelivery.promise
    return send(messages)
  })
  let managerStep = 0
  model.script = async request => {
    if (request.sessionId === leaf.id) {
      await releaseLeaf.promise
      return { text: 'Delegate completed the work.' }
    }
    if (request.sessionId === manager.id) {
      switch (managerStep++) {
        case 0: return { calls: [hostMessage('Delegate', 'Run the slow check.', 'assign')] }
        case 1: return { text: 'Waiting on the slow check.' }
        default: return { text: 'Manager finalized the check.' }
      }
    }
    return { text: 'Chief acknowledged.' }
  }
  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Coordinate the slow check.', 'assign'))).isError).toBeFalsy()
    await manager.whenIdle()
    expect(leaf.status).toBe('running')
    expect(manager.status).toBe('idle')
    const wait = observeHostWait(chief)
    await stabilityElapsed()
    expect(wait.finished()).toBe(false)

    releaseLeaf.resolve()
    await inFlight.promise
    await stabilityElapsed()
    expect(wait.finished()).toBe(false)
    expect(hostReports(chief)).toHaveLength(0)
    releaseDelivery.resolve()
    await expect(wait.result).resolves.toMatchObject({ reason: 'all_settled', activeDelegations: [] })
    expect(hostText(hostReports(chief)[0].content)).toContain('Manager finalized the check.')
  } finally {
    releaseLeaf.resolve()
    releaseDelivery.resolve()
    await Promise.allSettled([manager.whenIdle(), leaf.whenIdle()])
    await settlement.flush()
    held.mockRestore()
  }
})

it.each(['already running', 'starts in the stability window'] as const)(
  'does not report an idle delegate during standalone compaction that %s', async timing => {
    const team = await wavePair()
    const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
    const { settlement } = federationRuntime()
    await giveStalledDelegation(chief, child)
    const readSubtree = vi.spyOn(settlement, 'openSubtreeOf')
    const releaseCompact = Promise.withResolvers<void>()
    const compactId = crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId
    const compact = () => child.runMaintenance(async () => {
      child.session.append('compaction/start', { compactionId: compactId, turn: null })
      await releaseCompact.promise
      child.session.append('compaction/end', { compactionId: compactId, turn: null, error: 'Fixture stops after summarization' })
    })
    let compacting: Promise<void> | undefined
    try {
      if (timing === 'already running') compacting = compact()
      const wait = observeHostWait(chief)
      if (!compacting) {
        await vi.waitFor(() => expect(readSubtree.mock.calls.length).toBeGreaterThanOrEqual(2))
        compacting = compact()
      }
      expect(child.status).toBe('idle')
      await stabilityElapsed()
      expect(wait.finished()).toBe(false)
      if (timing === 'starts in the stability window') {
        model.script = async () => ({ text: 'Finished after compaction.' })
        expect((await hostTool(chief, hostMessage('Operator A', 'Use the current input.', 'question'))).isError).toBeFalsy()
      }
      releaseCompact.resolve()
      await compacting
      await expect(wait.result).resolves.toMatchObject(timing === 'already running'
        ? idleResult('Operator A') : { reason: 'all_settled', activeDelegations: [] })
    } finally {
      releaseCompact.resolve()
      await compacting
      await child.whenIdle()
      await settlement.flush()
      readSubtree.mockRestore()
    }
  },
)

it('protects an idle delegate with a pending approval and releases after it completes', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  await giveStalledDelegation(chief, child)
  const pending = vi.spyOn(ctx.typertGateway, 'getPendingRemoteEvents')
    .mockReturnValue([{ event: 'approval/request', agentId: child.id }] as never)
  try {
    const wait = observeHostWait(chief)
    await stabilityElapsed()
    expect(wait.finished()).toBe(false)
    pending.mockReturnValue([])
    model.script = async () => ({ text: 'Verified after approval.' })
    expect((await hostTool(chief, hostMessage('Operator A', 'Continue after the approval.', 'question'))).isError).toBeFalsy()
    await expect(wait.result).resolves.toMatchObject({ reason: 'all_settled', activeDelegations: [] })
  } finally {
    pending.mockRestore()
    await child.whenIdle()
    await federationRuntime().settlement.flush()
  }
})

it('checks the effective private subagent binding before exposing a PTC leaf wait', async () => {
  await ctx.fiber.dispose()
  await boot(false, 'ptc')
  await ctx.plugin(ToolSubagent, { provider: 'spawn' })
  const child = hostAgent(await org(), 'worker')
  const wait = () => hostTool(child, { name: 'run_code', args: {
    description: 'Check private tasks', code: 'await tools.wait_agent({})',
  } })
  const first = await wait()
  expect(first.isError, hostText(first.content)).toBeFalsy()
  child.ctx.tools.restrict({ deny: ['subagent'] })
  const denied = await wait()
  expect(denied.isError).toBe(true)
  expect(hostText(denied.content)).toContain('wait_agent')
})

it('offers wait_agent on the first leaf step only with effective native delegation and keeps private results local', async () => {
  await ctx.plugin(ToolSubagent, { provider: 'spawn' })
  const team = await org()
  const child = hostAgent(team, 'worker'), parent = hostAgent(team, 'manager')
  const tools = () => ToolStep.capture(ctx.tools, child).declarations.map(d => d.name)
  expect(tools()).toEqual(expect.arrayContaining(['subagent', 'wait_agent']))
  const allow = child.ctx.tools.restrict({ deny: ['subagent'] })
  expect(tools()).not.toContain('subagent')
  expect(tools()).not.toContain('wait_agent')
  allow()
  expect(tools()).toContain('wait_agent')
  const activation = await ctx.subagents.startActivation({ parent: child, childId: crypto.randomUUID() as SessionId,
    name: 'internal', label: 'Internal', provider: 'spawn', delivery: 'parent', maxDepth: 8,
    prompt: [{ type: 'text', text: 'Private check' }], signal: new AbortController().signal })
  await activation.result
  await vi.waitFor(() => expect(child.session.ownEvents().some(e => e.type === 'user/message' && e.data.source.kind === 'subagent-settled')).toBe(true))
  await child.whenIdle()
  await federationRuntime().settlement.flush()
  expect(model.requests.map(r => r.sessionId)).not.toContain(parent.id)
})

it('protects an idle delegate while its native private subagent is working', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), child = hostAgent(team, 'operator-a')
  await giveStalledDelegation(chief, child)
  const visible = () => ToolStep.capture(ctx.tools, child).declarations.some(t => t.name === 'wait_agent')
  expect(visible()).toBe(false)
  const releasePrivate = Promise.withResolvers<void>()
  const id = crypto.randomUUID() as SessionId
  model.script = async request => {
    if (request.sessionId === id) await releasePrivate.promise
    return { text: 'Private work checked.' }
  }
  const activation = await ctx.subagents.startActivation({ parent: child, childId: id, name: 'private-reviewer', label: 'Private review',
    provider: 'spawn', delivery: 'parent', maxDepth: 8, prompt: [{ type: 'text', text: 'Review the input.' }],
    signal: new AbortController().signal })
  try {
    await vi.waitFor(() => expect(ctx.agents.get(id)?.status).toBe('running'))
    expect(child.status).toBe('idle')
    expect(visible()).toBe(true)
    expect(ctx.tools.get('wait_agent', hostAgent(team, 'operator-b'))).toBeUndefined()
    const proto = Object.getPrototypeOf(federationRuntime().settlement) as { settle: typeof federationRuntime extends () => { settlement: infer S } ? S extends { settle: infer F } ? F : never : never }
    const origSettle = proto.settle
    const skipReplay = vi.spyOn(proto, 'settle').mockImplementation(function (this: unknown, from, session, history, end) {
      if (from.sessionId === child.id && end.data.turn === 1) return Promise.resolve(undefined)
      return origSettle.call(this, from, session, history, end)
    })
    try {
      await pluginFiber.dispose()
      await activateRoleTeam()
    } finally {
      skipReplay.mockRestore()
    }
    expect(visible()).toBe(true)
    const admitted = ToolStep.capture(ctx.tools, child)
    const wait = observeHostWait(chief)
    await stabilityElapsed()
    expect(wait.finished()).toBe(false)
    releasePrivate.resolve()
    await activation.result
    expect(visible()).toBe(false)
    const stale = await ctx.tools.execute({ agent: child, toolStep: admitted, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name: 'wait_agent', arguments: '{}' }] })
    expect(stale.results[0].result.isError).toBe(true)
    // An explicit supervisor reply can now resume this delegate's pending check.
    expect((await hostTool(chief, hostMessage('Operator A', 'Continue with the private review.', 'question'))).isError).toBeFalsy()
    await expect(wait.result).resolves.toMatchObject({ reason: 'all_settled', activeDelegations: [] })
  } finally {
    releasePrivate.resolve()
    await activation.result
    await child.whenIdle()
    await federationRuntime().settlement.flush()
  }
}, 15_000)

it.each([
  ['chief', 'delegate'], ['manager', 'delegate'], ['worker', 'delegate'],
  ['chief', 'custom'], ['chief', 'balanced'], ['manager', 'balanced'], ['manager', 'custom'],
] as const)('scopes in-step overflow retry cues for %s in %s mode', async (seatId, mode) => {
  const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter')
  const { BasicCompactionEngine } = await import('@deepseek-ai/dsh-compaction-basic')
  await ctx.plugin(TokenMeter)
  await ctx.plugin(BasicCompactionEngine, { auto: true })
  const policy = mode === 'custom' ? { mode, customText: 'Review only.' } : { mode }
  const team = await org('en', 'Retry', policy)
  const agent = hostAgent(team, seatId)
  const checkRecovery = seatId === 'manager' && mode === 'delegate'
  if (checkRecovery) {
    agent.ctx.tools.register({
      name: 'skill', description: 'Load the fixture experience.', parameters: { type: 'object', properties: { name: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'Historical SOP content' }] },
      execute: async () => 'Historical SOP content',
    })
    model.nextTool = { name: 'skill', args: { name: 'role-exp-old' } }
  }
  const latest = () => model.requests.findLast(r => r.sessionId === agent.id)!.messages
  await prompt(agent.id, 'Begin the handoff.')
  if (checkRecovery) {
    expect(JSON.stringify(latest())).toContain('Historical SOP content')
    const { transport } = federationRuntime()
    const from = rootBinding(team.seats.find(s => s.seatId === seatId)!)
    for (const deliveryId of ['one', 'two']) {
      await transport.send({ from, toSeatId: 'worker', mode: 'inject', turn: 1, senderSeq: 1, deliveryId,
        text: 'Continue later', scopes: ['src/lib'] })
    }
    const claim = await hostTool(agent, { name: 'update_scoped_brief',
      args: { text: 'handoff notes', ownScopes: [' ./src/glue/', 'src/glue'] } })
    expect(claim.value).toMatchObject({ ownScopes: ['src/glue'] })
    expect(JSON.stringify(latest())).not.toContain('team-delegation-state')
  }
  const kinds = () => latest().map(m => m.source?.kind)
  expect(kinds()).toEqual(expect.arrayContaining(['team-topology', 'team-policy']))
  ctx.on('agent/request-finish', ({ reason }, next) =>
    reason.kind === 'error' && reason.failure.code === 'FIXTURE_RETRY'
      ? Promise.resolve({ kind: 'retry' as const })
      : next())
  const original = model.stream.bind(model)
  let overflow = true, transient = true
  const stream = vi.spyOn(model, 'stream').mockImplementation(async function* (request): AsyncIterable<StreamChunk> {
    if (overflow || (transient && request.messages.some(m => m.source?.kind === 'compact-checkpoint'))) {
      const code = overflow ? 'CONTEXT_WINDOW_EXCEEDED' : 'FIXTURE_RETRY'
      if (overflow) overflow = false
      else transient = false
      model.requests.push(request)
      yield { type: 'finish', reason: { kind: 'error', failure: { code, message: 'retry' } } }
      return
    }
    yield* original(request)
  })
  model.reply = 'Summary without team instructions.'
  try {
    await prompt(agent.id, 'Resume the handoff.')
  } finally {
    stream.mockRestore()
    model.reply = 'ok'
  }
  const retries = model.requests.filter(r => r.sessionId === agent.id && r.messages.some(m => m.source?.kind === 'compact-checkpoint'))
  expect(retries).toHaveLength(2)
  for (const { messages } of retries) {
    expect(messages.some(m => m.source?.kind === 'team-policy')).toBe(false)
    expect(messages.some(m => m.source?.kind === 'team-topology')).toBe(false)
    const cues = messages.filter(m => m.source?.kind === 'team-retry-reminder')
    expect(cues).toHaveLength(1)
    expect(JSON.stringify(cues[0].content)).toContain('list_agents')
    expect(JSON.stringify(cues[0].content)).not.toContain('read_team_brief')
    expect(JSON.stringify(cues[0].content).includes('outstanding deliveries')).toBe(seatId !== 'worker')
    expect(JSON.stringify(messages)).toContain('Resume the handoff.')
  }
  expect(agent.session.ownEvents().some(event => event.type === 'compaction/summary')).toBe(true)
  if (checkRecovery) expect(JSON.stringify(retries[0].messages)).toContain('role-exp-old')
  await prompt(agent.id, 'Check the handoff.')
  const snapshots = latest().filter(m => m.source?.kind === 'team-delegation-state')
  expect(snapshots).toHaveLength(checkRecovery ? 1 : 0)
  if (checkRecovery) {
    expect(kinds()).toContain('team-own-scoped-brief')
    const state = hostText(snapshots[0].content)
    expect(state.split('\n')).toHaveLength(3)
    expect(state).toContain('"name":"Worker","count":2,"scopes":["src/lib"]')
    expect(JSON.parse(state.split('\n')[1])).toEqual({
      ownScopes: ['src/glue'], activeDelegations: [{ name: 'Worker', count: 2, scopes: ['src/lib'] }],
    })
    expect(state).toContain('Buffered reports pending: no')
    expect(state).not.toContain('directReportsLoad')
    expect((await hostTool(agent, { name: 'list_agents' })).value).toMatchObject({
      children: expect.arrayContaining([expect.objectContaining({
        directReportsLoad: { seat: 'Worker', status: 'idle', openDelegations: 2, unreadBufferedReports: 0 },
      })]),
    })
    const recovery = latest().find(m => m.source?.kind === 'team-experience-recovery')!
    expect(hostText(recovery.content)).toContain('role-exp-old')
    expect(hostText(recovery.content)).not.toContain('Historical SOP content')
  }
  for (const kind of ['team-policy', 'team-topology']) expect(kinds().filter(k => k === kind)).toHaveLength(1)
})

it.each([false, true])('releases the cold ancestor observation even on a failed header read (failure=%s)', async fail => {
  const id = crypto.randomUUID() as SessionId
  const child = { id: crypto.randomUUID(), session: { header: { origin: 'subagent', parentSession: id } } } as HostAgent
  const dispose = vi.fn()
  const observe = vi.spyOn(ctx.sessionQuery, 'observeSession').mockResolvedValueOnce({
    get header() {
      if (fail) throw new Error('ancestor unavailable')
      return { origin: 'root' }
    },
    [Symbol.dispose]: dispose,
  } as unknown as Awaited<ReturnType<typeof ctx.sessionQuery.observeSession>>)
  try {
    const attached = federationRuntime().attach(child)
    if (fail) await expect(attached).rejects.toThrow('ancestor unavailable')
    else await expect(attached).resolves.toBe(false)
    expect(observe).toHaveBeenCalledWith(id, { projectionMode: 'none' })
    expect(dispose).toHaveBeenCalledOnce()
  } finally { observe.mockRestore() }
})

it('returns soft warnings on real scoped sends and releases ownership after a final report', async () => {
  const team = await org()
  const manager = hostAgent(team, 'manager')
  const worker = hostAgent(team, 'worker')
  const from = rootBinding(team.seats.find(s => s.seatId === 'manager')!)
  const { transport, settlement } = federationRuntime()
  await transport.send({ from, toSeatId: 'worker', mode: 'inject', turn: 1, senderSeq: 1, deliveryId: 'held',
    text: 'Prepare the chapter.', scopes: ['docs'] })
  const assign = () => hostTool(manager, { name: 'send_message',
    args: { agent: 'Sibling', intent: 'assign', message: 'Check ownership before editing.', scopes: [' docs/one ', './docs/one', ''] } })
  const first = await assign()
  expect(first.value).toMatchObject({ accepted: true, status: 'confirmed', scopeConflicts: ['Worker'] })
  expect(hostText(first.content)).toContain('scopeConflicts')
  expect(first.value).toMatchObject({ scopes: ['docs/one'], ownershipTransferState: 'pending_release' })
  expect(hostText(first.content)).toContain('directReportsLoad')
  await hostAgent(team, 'sibling').whenIdle()
  await settlement.flush()
  const assignment = hostAgent(team, 'sibling').session.ownEvents().find(e =>
    e.type === 'user/message' && e.data.source.kind === 'agent-message')
  expect(assignment).toMatchObject({ data: { source: { scopes: ['docs/one'] },
    content: [{ type: 'text', text: expect.stringContaining('["docs/one"]') }] } })
  expect(manager.inbox.nextStep).toEqual([])
  expect(await settlement.stagedReportsOfParent(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'manager')!))).toHaveLength(1)
  expect((await hostTool(manager, { name: 'list_agents' })).value).toMatchObject({ children: expect.arrayContaining([
    expect.objectContaining({ directReportsLoad: { seat: 'Worker', status: 'idle', openDelegations: 1, unreadBufferedReports: 0 } }),
    expect.objectContaining({ directReportsLoad: { seat: 'Sibling', status: 'idle', openDelegations: 0, unreadBufferedReports: 1 } }),
  ]) })
  expect((await hostTool(worker, hostMessage('Manager', 'Chapter ready.', 'report'))).isError).toBeFalsy()
  await manager.whenIdle()
  const clean = await assign()
  expect(clean.value).not.toHaveProperty('scopeConflicts')
  expect(clean.value).not.toHaveProperty('ownershipTransferState')
  await hostAgent(team, 'sibling').whenIdle()
  await settlement.flush()
  await manager.whenIdle()
})

it('restores verbatim small cards at the next step of an open turn and tracks their replacement seq', async () => {
  const worker = hostAgent(await org(), 'worker')
  const { renderSkillContent } = await import('@deepseek-ai/dsh-skill')
  const body = 'Fixture title\n  preserve spacing and case  '
  worker.ctx.tools.register({
    name: 'skill', description: 'Fixture experience', parameters: { type: 'object', properties: { name: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text',
      text: renderSkillContent({ name: 'role-exp-short', provider: 'role-team-experience', content: body }) }] },
    execute: async () => body,
  })
  let step = 0
  model.script = async request => {
    if (request.sessionId !== worker.id) return { text: 'ok' }
    if (++step === 1) return { calls: [{ name: 'skill', args: { name: 'role-exp-short' } }] }
    if (step === 2) return { calls: [{ name: 'list_agents' }] }
    return { text: 'done' }
  }
  const off = ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    if (agent === worker && (step === 2 || step === 3)) {
      const evicted = worker.session.ownEvents().findLast(event => step === 2 ? event.type === 'tool/result'
        : event.type === 'user/message' && event.data.source.kind === 'team-experience-recovery')!
      worker.session.append('compaction/summary', {
        compactionId: crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId,
        summary: [{ type: 'text', text: 'Compressed' }], shadowedSeqs: [evicted.seq],
        shadowedRange: { start: evicted.seq, end: evicted.seq }, shadowedTokenCount: 10, provider: 'fixture', model: 'fixture',
      })
    }
    return next()
  }, { prepend: true })
  try { await prompt(worker.id, 'Use the short card.') } finally { off() }
  const recovered = worker.session.ownEvents().filter(e => e.type === 'user/message')
    .filter(e => e.data.source.kind === 'team-experience-recovery')
  expect(recovered).toHaveLength(2)
  for (const { data } of recovered) {
    expect(data.source).toMatchObject({ names: ['role-exp-short'], restored: ['role-exp-short'] })
    expect(hostText(data.content)).toContain(body)
    expect(hostText(data.content)).not.toContain('<skill_content')
  }
})

it.each(['delegate', 'balanced', 'custom'] as const)('persists and clears scoped ownership through real host tools in %s mode', async mode => {
  const team = await org('en', 'Ownership', mode === 'custom' ? { mode, customText: 'Lead owns integration.' } : { mode })
  const manager = hostAgent(team, 'manager')
  const lead = hostAgent(team, 'chief')
  const worker = hostAgent(team, 'worker')
  const writeCharter = (agent: HostAgent, text: string, ownScopes?: string[], expectedHash?: string) =>
    hostTool(agent, { name: 'update_team_charter', args: { text, ownScopes, expectedHash } })
  const writeBrief = (agent: HostAgent, text: string, ownScopes?: string[], expectedHash?: string) =>
    hostTool(agent, { name: 'update_scoped_brief', args: { text, ownScopes, expectedHash } })
  const root = rootBinding(team.seats.find(s => s.seatId === 'chief')!)
  const state = () => federationRuntime().settlement.delegationStateOf(root)
  expect(ctx.tools.get('update_scoped_brief', worker)).toBeUndefined()
  expect(ctx.tools.get('update_scoped_brief', lead)).toBeUndefined()
  expect((await writeBrief(worker, 'Unauthorized', ['.'])).isError).toBe(true)
  expect((await writeCharter(lead, 'Direct task', [' ./doc/ ', 'doc'])).value).toMatchObject({ ownScopes: ['doc'] })
  expect((await writeCharter(lead, 'Stale', [], 'wrong-hash')).isError).toBe(true)
  expect((await writeCharter(lead, 'Updated')).value).toMatchObject({ ownScopes: ['doc'] })
  expect((await writeBrief(manager, 'Own appendix', ['doc/a'])).value).toMatchObject({
    ownScopes: ['doc/a'], scopeConflicts: ['Chief'], ownershipTransferState: 'pending_release',
  })
  expect((await writeCharter(lead, 'Confirm')).value).toMatchObject({
    ownScopes: ['doc'], subtreeScopeConflicts: [{ childSeat: 'Manager', scopes: ['doc'] }],
    ownershipTransferState: 'pending_release',
    directReportsLoad: [{ seat: 'Manager', status: 'idle', openDelegations: 0, unreadBufferedReports: 0 }],
  })
  expect((await writeCharter(lead, 'Hand over', [])).value).toMatchObject({ ownScopes: [] })
  expect((await writeCharter(lead, 'Hand over')).value).toMatchObject({ ownScopes: [] })
  await writeCharter(lead, 'New integration', ['chapter'])
  expect((await writeCharter(lead, '')).value).toMatchObject({ ownScopes: [] })
  const saved = await writeCharter(lead, 'Own this', ['doc'])
  const { hash } = saved.value as { hash: string }
  expect(await service.saveTeamCharter({ runId: root.runId, text: '', expectedHash: hash })).toMatchObject({ ok: true })
  expect((await state()).ownScopes).toEqual([])
  await writeCharter(lead, 'Restart test', ['new'])
  await pluginFiber.dispose()
  await activateRoleTeam()
  expect((await state()).ownScopes).toEqual(['new'])
  await prompt(lead.id, 'Finish the task.')
  await federationRuntime().settlement.flush()
  expect((await state()).ownScopes).toEqual([])
})

it('consumes multiple consecutive sibling questions in separate follow-up turns without hijacking Turn 1', async () => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a'), b = hostAgent(team, 'operator-b')
  const { settlement } = federationRuntime()
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const primaryReport = 'Primary 3000-char deliverable: ' + 'D'.repeat(3000)
  let turnCalls = 0
  model.script = async request => {
    if (request.sessionId !== a.id) return { text: 'Chief received.' }
    const call = ++turnCalls
    if (call === 1) {
      started.resolve()
      await release.promise
      return { text: primaryReport }
    }
    return { text: 'Peer reply #' + (call - 1) }
  }
  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Produce primary report.', 'assign'))).isError).toBeFalsy()
    await started.promise
    expect((await hostTool(b, hostMessage('Operator A', 'Peer Q1', 'question'))).isError).toBeFalsy()
    expect((await hostTool(b, hostMessage('Operator A', 'Peer Q2', 'question'))).isError).toBeFalsy()
    expect(a.inbox.nextStep).toHaveLength(0)
    expect(a.inbox.nextTurn).toHaveLength(2)
    release.resolve()
    await a.whenIdle()
    await settlement.flush()
    await chief.whenIdle()

    expect(turnCalls).toBe(3)
    expect(a.session.ownEvents().filter(e => e.type === 'turn/end').map(e => e.data.turn)).toEqual([1, 2, 3])
    expect(hostContext(a)).toContain('Peer Q1')
    expect(hostContext(a)).toContain('Peer Q2')
    expect(hostReports(chief).map(r => hostText(r.content).split('\n').slice(1).join('\n'))).toEqual([primaryReport])
    expect(await settlement.activeDelegationsOf(team.run.runId,
      rootBinding(team.seats.find(s => s.seatId === 'chief')!))).toEqual([])
  } finally {
    release.resolve()
    await a.whenIdle()
    await settlement.flush()
  }
})

it.each(['sender-first', 'receiver-first'] as const)('transfers a sibling handoff to a running peer via followup without premature closure (%s)', async order => {
  const team = await wavePair()
  const chief = hostAgent(team, 'chief'), a = hostAgent(team, 'operator-a'), b = hostAgent(team, 'operator-b')
  const { settlement } = federationRuntime()
  const aStarted = Promise.withResolvers<void>(), releaseA1 = Promise.withResolvers<void>()
  const bHandedOff = Promise.withResolvers<void>(), releaseB = Promise.withResolvers<void>()
  const releaseA2 = Promise.withResolvers<void>()
  let aStep = 0, bStep = 0
  model.script = async request => {
    if (request.sessionId === chief.id) return { text: 'Chief consolidated both deliverables.' }
    if (request.sessionId === a.id) {
      if (++aStep === 1) {
        aStarted.resolve()
        await releaseA1.promise
        return { text: 'Task 1 complete.' }
      }
      await releaseA2.promise
      return { text: 'Handed-off Task 2 complete.' }
    }
    if (++bStep === 1) {
      return { calls: [{ name: 'send_message', args: { agent: 'Operator A', intent: 'handoff', message: 'Take over Task 2.', scopes: ['mod.ts'] } }] }
    }
    bHandedOff.resolve()
    await releaseB.promise
    return { text: '' }
  }

  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Do Task 1.', 'assign'))).isError).toBeFalsy()
    await aStarted.promise
    expect((await hostTool(chief, hostMessage('Operator B', 'Do Task 2.', 'assign'))).isError).toBeFalsy()
    await bHandedOff.promise
    expect(a.inbox.nextStep).toHaveLength(0)
    expect(a.inbox.nextTurn).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ relation: 'sibling', intent: 'handoff', deliveryMode: 'followup' }),
    }))

    if (order === 'sender-first') {
      releaseB.resolve()
      await b.whenIdle()
      await settlement.flush()
      releaseA1.resolve()
      await vi.waitFor(() => expect(a.session.ownEvents().filter(e => e.type === 'turn/end').map(e => e.data.turn)).toContain(1))
      await settlement.flush()
      // Turn 1 MUST NOT close the unclaimed handoff edge.
      const remaining = await settlement.activeDelegationsOf(team.run.runId,
        rootBinding(team.seats.find(s => s.seatId === 'chief')!))
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({ toSeatId: 'operator-a', scopes: ['mod.ts'] })
      releaseA2.resolve()
    } else {
      releaseA1.resolve()
      await vi.waitFor(() => expect(a.session.ownEvents().filter(e => e.type === 'turn/end').map(e => e.data.turn)).toContain(1))
      await settlement.flush()
      releaseB.resolve()
      await b.whenIdle()
      await settlement.flush()
      // B settling after A's Turn 1 MUST NOT misclassify A's Turn 1 report as having completed the handoff.
      const remaining = await settlement.activeDelegationsOf(team.run.runId,
        rootBinding(team.seats.find(s => s.seatId === 'chief')!))
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({ toSeatId: 'operator-a', scopes: ['mod.ts'] })
      releaseA2.resolve()
    }

    await a.whenIdle()
    await settlement.flush()
    await chief.whenIdle()

    expect(a.session.ownEvents().filter(e => e.type === 'turn/end').map(e => e.data.turn)).toEqual([1, 2])
    expect(await settlement.activeDelegationsOf(team.run.runId,
      rootBinding(team.seats.find(s => s.seatId === 'chief')!))).toEqual([])
    const reports = hostReports(chief).map(r => hostText(r.content))
    expect(reports.some(t => t.includes('Task 1 complete.'))).toBe(true)
    expect(reports.some(t => t.includes('Handed-off Task 2 complete.'))).toBe(true)
  } finally {
    releaseB.resolve(); releaseA1.resolve(); releaseA2.resolve()
    await Promise.allSettled([a.whenIdle(), b.whenIdle(), chief.whenIdle()])
    await settlement.flush()
  }
})

it.each(['en', 'zh'] as const)('injects delivery-boundary honesty note once on vertical steer after a tool-free draft (%s)', async locale => {
  const team = await org(locale)
  const chief = hostAgent(team, 'chief'), manager = hostAgent(team, 'manager')
  const { settlement } = federationRuntime()
  const draftStreamed = Promise.withResolvers<void>(), releaseStep1 = Promise.withResolvers<void>()
  const draft = 'Full 3000-char policy analysis: ' + 'P'.repeat(3000)
  const expectedNote = locale === 'en'
    ? 'Delivery note: your earlier message in this turn was not sent to your supervisor because this turn is still active. Only your final closing message on turn end will be delivered—include all still-needed findings and omit any superseded draft.'
    : '交付提醒：本轮此前的正文因回合尚未结束并未送达上级。最终仅以本轮结束时的终稿作为对外交付——请保留仍需上报的完整结论，丢弃已作废草稿。'
  let managerSteps = 0
  model.script = async request => {
    if (request.sessionId !== manager.id) return { text: 'Chief received full synthesis.' }
    const step = ++managerSteps
    if (step === 1) {
      return { text: draft, beforeFinish: async () => {
        draftStreamed.resolve()
        await releaseStep1.promise
      } }
    }
    if (step === 2) return { calls: [{ name: 'list_agents' }] }
    return { text: 'Combined final report including 16k correction and full analysis.' }
  }

  try {
    expect((await hostTool(chief, hostMessage('Manager', 'Prepare complete policy analysis.', 'assign'))).isError).toBeFalsy()
    await draftStreamed.promise
    // Replicate HR Policy@99 -> L0@103: supervisor sends downward question steer right before Step 1 completes
    expect((await hostTool(chief, hostMessage('Manager', 'Verify the 16k figure as well.', 'question'))).isError).toBeFalsy()
    releaseStep1.resolve()
    await manager.whenIdle()
    await settlement.flush()
    await chief.whenIdle()

    const boundaryNotices = manager.session.ownEvents()
      .filter(e => e.type === 'user/message')
      .filter(e => e.data.source.kind === 'team-delivery-boundary')
    expect(boundaryNotices).toHaveLength(1)
    expect(hostText(boundaryNotices[0].data.content)).toBe(expectedNote)
    expect(managerSteps).toBe(3)
    expect(hostReports(chief).map(r => hostText(r.content).split('\n').slice(1).join('\n')))
      .toEqual(['Combined final report including 16k correction and full analysis.'])

    // Generalized v7.3.1 Axiom ②: notice inject extending a parent-assigned turn after a tool-free draft
    // MUST trigger delivery-boundary note once (while preserving non-waking inject semantics).
    const noticeStreamed = Promise.withResolvers<void>(), releaseNotice = Promise.withResolvers<void>()
    let noticeStep = 0
    model.script = async request => {
      if (request.sessionId !== manager.id) return { text: 'Chief ok.' }
      if (++noticeStep === 1) return { text: 'Turn 2 draft.', beforeFinish: async () => {
        noticeStreamed.resolve()
        await releaseNotice.promise
      } }
      return { text: 'Turn 2 final.' }
    }
    expect((await hostTool(chief, hostMessage('Manager', 'Run Turn 2.', 'assign'))).isError).toBeFalsy()
    await noticeStreamed.promise
    expect((await hostTool(chief, hostMessage('Manager', 'Passive FYI only.', 'notice'))).isError).toBeFalsy()
    releaseNotice.resolve()
    await manager.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
    expect(manager.session.ownEvents().filter(e =>
      e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')).toHaveLength(2)

    // L0 (team lead) receiving human steer after tool-free draft MUST have zero injection
    const leadStreamed = Promise.withResolvers<void>(), releaseLead = Promise.withResolvers<void>()
    let leadStep = 0
    model.script = async () => {
      if (++leadStep === 1) return { text: 'Leader draft.', beforeFinish: async () => {
        leadStreamed.resolve()
        await releaseLead.promise
      } }
      return { text: 'Leader final.' }
    }
    const leadRun = prompt(chief.id, 'Start leader work.')
    await leadStreamed.promise
    chief.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Quick follow-up.' }] }))
    releaseLead.resolve()
    await leadRun
    expect(chief.session.ownEvents().filter(e =>
      e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')).toHaveLength(0)
  } finally {
    releaseStep1.resolve()
    await Promise.allSettled([manager.whenIdle(), chief.whenIdle()])
    await settlement.flush()
  }
})

it('preserves delivery-boundary honesty across mid-turn compaction, suppresses after direct report, and stays silent for solo teams', async () => {
  const team = await org('en')
  const manager = hostAgent(team, 'manager'), worker = hostAgent(team, 'worker')
  const { settlement } = federationRuntime()
  const draftStreamed = Promise.withResolvers<void>(), releaseStep1 = Promise.withResolvers<void>()
  let workerStep = 0
  model.script = async request => {
    if (request.sessionId !== worker.id) return { text: 'Manager ok.' }
    if (++workerStep === 1) return { text: 'Initial worker findings.', beforeFinish: async () => {
      draftStreamed.resolve()
      await releaseStep1.promise
    } }
    return { text: 'Complete worker final.' }
  }
  // Evict Step 1's undelivered assistant/message before Step 2 consumes the human steer.
  const off = ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    if (agent === worker && step === 2) {
      const draftEvent = worker.session.ownEvents().findLast(e => e.type === 'assistant/message')!
      worker.session.append('compaction/summary', {
        compactionId: crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId,
        summary: [{ type: 'text', text: 'Compressed mid-turn' }], shadowedSeqs: [draftEvent.seq],
        shadowedRange: { start: draftEvent.seq, end: draftEvent.seq }, shadowedTokenCount: 10, provider: 'fixture', model: 'fixture',
      })
    }
    return next()
  }, { prepend: true })
  try {
    expect((await hostTool(manager, hostMessage('Worker', 'Audit findings.', 'assign'))).isError).toBeFalsy()
    await draftStreamed.promise
    worker.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also verify item B.' }] }))
    releaseStep1.resolve()
    await worker.whenIdle()
    await settlement.flush()
    await manager.whenIdle()
  } finally {
    off()
    releaseStep1.resolve()
  }
  expect(worker.session.ownEvents().filter(e =>
    e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')).toHaveLength(1)

  // Confirmed explicit direct report after a tool-free draft suppresses any reminder on a subsequent parent steer.
  const draft2Streamed = Promise.withResolvers<void>(), releaseDraft2 = Promise.withResolvers<void>()
  let step2 = 0
  model.script = async request => {
    if (request.sessionId !== worker.id) return { text: 'Manager ok.' }
    const s = ++step2
    if (s === 1) return { text: 'Draft before direct report.', beforeFinish: async () => {
      draft2Streamed.resolve()
      await releaseDraft2.promise
    } }
    if (s === 2) return { calls: [hostMessage('Manager', 'Explicit confirmed report.', 'report')] }
    if (s === 3) {
      // Send parent steer after Step 2's confirmed direct report; Step 3 has only a tool call (no new tool-free text),
      // so Step 4 consumes the parent steer with lastUndeliveredSeq still at Step 1 and direct report at Step 2 > Step 1.
      expect((await hostTool(manager, hostMessage('Worker', 'Follow-up after your direct report.', 'question'))).isError).toBeFalsy()
      return { calls: [{ name: 'list_agents' }] }
    }
    return { text: 'Closing after direct report.' }
  }
  try {
    expect((await hostTool(manager, hostMessage('Worker', 'Run direct report turn.', 'assign'))).isError).toBeFalsy()
    await draft2Streamed.promise
    // Park a passive notice so Step 2 runs (emitting 1 boundary note for Step 1's draft), then Step 2 sends a direct report.
    expect((await hostTool(manager, hostMessage('Worker', 'Passive FYI to keep turn open.', 'notice'))).isError).toBeFalsy()
    releaseDraft2.resolve()
    await worker.whenIdle()
    await settlement.flush()
    await manager.whenIdle()
  } finally {
    releaseDraft2.resolve()
  }
  expect(step2).toBe(4)
  expect(hostContext(worker)).toContain('Follow-up after your direct report.')
  // Step 2 (notice after Step 1 draft) emits 1 boundary note; Step 4 (parent steer after Step 2's tool call & confirmed direct report) emits 0.
  const allNotes = worker.session.ownEvents().filter(e =>
    e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')
  expect(allNotes).toHaveLength(2)

  // Solo team (single seat, no supervisor) MUST have zero delivery-boundary injection on human steer.
  const solo = await service.createFederatedTeam({
    operationId: 'solo-delivery-boundary', title: 'Solo', workspaceCwd: cwd, leaderSeatId: 'only', locale: 'en',
    seats: [{ seatId: 'only', parentSeatId: null, roleId: null, displayName: 'Solo' }],
  })
  const soloAgent = ctx.agents.get(solo.seats[0].currentSessionId as SessionId)!
  const soloStreamed = Promise.withResolvers<void>(), releaseSolo = Promise.withResolvers<void>()
  let soloStep = 0
  model.script = async () => {
    if (++soloStep === 1) return { text: 'Solo draft.', beforeFinish: async () => {
      soloStreamed.resolve()
      await releaseSolo.promise
    } }
    return { text: 'Solo final.' }
  }
  const soloRun = prompt(soloAgent.id, 'Start solo work.')
  await soloStreamed.promise
  soloAgent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Add one note.' }] }))
  releaseSolo.resolve()
  await soloRun
  expect(soloAgent.session.ownEvents().filter(e =>
    e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary')).toHaveLength(0)
})

it('handles sibling notice tail-inject, fromSiblingOnly silent turn, mixed sibling+child silent turn, and open-children suppression end-to-end (v7.3.1)', async () => {
  const team = await wavePair('operator-a', true)
  const chief = hostAgent(team, 'chief')
  const opA = hostAgent(team, 'operator-a')
  const opB = hostAgent(team, 'operator-b')
  const delegate = hostAgent(team, 'delegate')
  const { settlement } = federationRuntime()
  const boundaryCount = (agent: HostAgent) => agent.session.ownEvents()
    .filter(e => e.type === 'user/message' && e.data.source.kind === 'team-delivery-boundary').length

  // 1. B arm K@347 / E@581 reproduction: sibling notice tail-inject during parent-assigned closing draft
  //    triggers boundary note ONCE (consecutive notice does not repeat), and notice to idle peer still rejects.
  const idleNotice = await hostTool(opB, hostMessage('Operator A', 'Idle FYI.', 'notice'))
  expect(JSON.parse(hostText(idleNotice.content))).toMatchObject({ accepted: false, status: 'not_sent', reason: 'recipient_idle' })

  const step1Drafted = Promise.withResolvers<void>(), releaseStep1 = Promise.withResolvers<void>()
  let opASteps = 0
  model.script = async request => {
    if (request.sessionId !== opA.id) return { text: 'Chief received complete report.' }
    const s = ++opASteps
    if (s === 1) return { text: '4203-char complete parser report: ' + 'K'.repeat(3000), beforeFinish: async () => {
      step1Drafted.resolve()
      await releaseStep1.promise
    } }
    return { text: 'Complete final report preserved after sibling notice.' }
  }
  try {
    expect((await hostTool(chief, hostMessage('Operator A', 'Complete parser work.', 'assign'))).isError).toBeFalsy()
    await step1Drafted.promise
    // Two consecutive sibling notices before Step 1 completes -> still only 1 boundary note
    expect((await hostTool(opB, hostMessage('Operator A', 'Peer notice 1.', 'notice'))).isError).toBeFalsy()
    expect((await hostTool(opB, hostMessage('Operator A', 'Peer notice 2.', 'notice'))).isError).toBeFalsy()
    releaseStep1.resolve()
    await opA.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
  } finally {
    releaseStep1.resolve()
  }
  expect(opASteps).toBe(2)
  expect(boundaryCount(opA)).toBe(1)
  expect(hostReports(chief).map(r => hostText(r.content).split('\n').slice(1).join('\n')))
    .toEqual(['Complete final report preserved after sibling notice.'])

  // 2. D arm P Turn 2 reproduction: fromSiblingOnly turn + sibling notice tail-inject -> 0 boundary note & silent settlement
  const p2Drafted = Promise.withResolvers<void>(), releaseP2 = Promise.withResolvers<void>()
  let p2Steps = 0
  model.script = async request => {
    if (request.sessionId !== opA.id) return { text: 'Unexpected.' }
    if (++p2Steps === 1) return { text: 'Final report P inside sibling turn.', beforeFinish: async () => {
      p2Drafted.resolve()
      await releaseP2.promise
    } }
    return { text: 'Short ack to sibling notice.' }
  }
  try {
    expect((await hostTool(opB, hostMessage('Operator A', 'Peer question only.', 'question'))).isError).toBeFalsy()
    await p2Drafted.promise
    expect((await hostTool(opB, hostMessage('Operator A', 'Peer tail notice.', 'notice'))).isError).toBeFalsy()
    releaseP2.resolve()
    await opA.whenIdle()
    await settlement.flush()
    await chief.whenIdle()
  } finally {
    releaseP2.resolve()
  }
  expect(p2Steps).toBe(2)
  expect(boundaryCount(opA)).toBe(1) // unchanged — 0 new boundary notes on fromSiblingOnly turn
  expect(hostReports(chief)).toHaveLength(1) // Chief NOT woken

  // 3. C-clean Q@816 reproduction: mixed {sibling question + child settlement} with !owesParent -> silent settlement & 0 boundary note
  const q2Drafted = Promise.withResolvers<void>(), releaseQ2 = Promise.withResolvers<void>()
  let q2Steps = 0
  model.script = async request => {
    if (request.sessionId === delegate.id) return { text: 'Delegate check passed.' }
    if (request.sessionId !== opA.id) return { text: 'Unexpected.' }
    const s = ++q2Steps
    if (s === 1) return { calls: [hostMessage('Delegate', 'Run check.', 'assign')] }
    if (s === 2) return { text: 'Waiting for delegate.' }
    if (s === 3) return { text: 'Mixed sibling+child synthesis.', beforeFinish: async () => {
      q2Drafted.resolve()
      await releaseQ2.promise
    } }
    return { text: 'Ack peer notice.' }
  }
  try {
    expect((await hostTool(opB, hostMessage('Operator A', 'Cross-check with your delegate.', 'question'))).isError).toBeFalsy()
    await q2Drafted.promise
    expect((await hostTool(opB, hostMessage('Operator A', 'Late peer notice.', 'notice'))).isError).toBeFalsy()
    releaseQ2.resolve()
    await Promise.all([opA.whenIdle(), delegate.whenIdle()])
    await settlement.flush()
    await chief.whenIdle()
  } finally {
    releaseQ2.resolve()
  }
  expect(q2Steps).toBe(4)
  expect(boundaryCount(opA)).toBe(1) // still 1 — 0 boundary note on mixed non-parent turn
  expect(hostReports(chief)).toHaveLength(1) // Chief still NOT woken (settled silent!)

  // 4. Buffered child settlement inject while another child is still open (hasOpenChildren=true) -> 0 boundary note
  const fanTeam = await service.createFederatedTeam({
    operationId: 'buffered-child-boundary', workspaceCwd: cwd, title: 'Fan Team', locale: 'en', leaderSeatId: 'lead',
    seats: [
      { seatId: 'lead', displayName: 'Lead', roleId, parentSeatId: null },
      { seatId: 'sup', displayName: 'Sup', roleId: null, parentSeatId: 'lead' },
      { seatId: 'c1', displayName: 'Child One', roleId: null, parentSeatId: 'sup' },
      { seatId: 'c2', displayName: 'Child Two', roleId: null, parentSeatId: 'sup' },
    ],
  })
  const lead = hostAgent(fanTeam, 'lead'), sup = hostAgent(fanTeam, 'sup')
  const c1 = hostAgent(fanTeam, 'c1'), c2 = hostAgent(fanTeam, 'c2')
  const supDrafting = Promise.withResolvers<void>(), releaseSupDraft = Promise.withResolvers<void>()
  const holdC2 = Promise.withResolvers<void>()
  let supStep = 0
  model.script = async request => {
    if (request.sessionId === c1.id) return { text: 'Child One done.' }
    if (request.sessionId === c2.id) {
      await holdC2.promise
      return { text: 'Child Two done.' }
    }
    if (request.sessionId === lead.id) return { text: 'Lead done.' }
    const s = ++supStep
    if (s === 1) return { calls: [
      hostMessage('Child One', 'Work 1.', 'assign'),
      hostMessage('Child Two', 'Work 2.', 'assign'),
    ] }
    if (s === 2) return { text: 'Pausing while children run.', beforeFinish: async () => {
      supDrafting.resolve()
      await releaseSupDraft.promise
    } }
    return { text: 'Continuing wait / final synthesis.' }
  }
  try {
    expect((await hostTool(lead, hostMessage('Sup', 'Coordinate both children.', 'assign'))).isError).toBeFalsy()
    await supDrafting.promise
    // Wait for Child One to settle into Sup's next-step as buffered inject while Child Two is still open
    await c1.whenIdle()
    await settlement.flush()
    releaseSupDraft.resolve()
    await sup.whenIdle()
    expect(boundaryCount(sup)).toBe(0) // suppressed because Child Two is still open (hasOpenChildren=true)
    holdC2.resolve()
    await c2.whenIdle()
    await settlement.flush()
    await sup.whenIdle()
    await settlement.flush()
    await lead.whenIdle()
  } finally {
    releaseSupDraft.resolve()
    holdC2.resolve()
    await Promise.allSettled([sup.whenIdle(), c1.whenIdle(), c2.whenIdle(), lead.whenIdle()])
    await settlement.flush()
  }
  expect(boundaryCount(sup)).toBe(0)
})

it('deleteTeam permanently purges all federated native sessions and old reset generations from DSH without touching sibling teams', async () => {
  const discard = await service.createFederatedTeam({
    operationId: 'purge-discard', workspaceCwd: cwd, title: 'Discard Fed', locale: 'en', leaderSeatId: 'lead',
    seats: [
      { seatId: 'lead', displayName: 'Lead', roleId, parentSeatId: null },
      { seatId: 'worker', displayName: 'Worker', roleId, parentSeatId: 'lead' },
    ],
  })
  const keep = await service.createFederatedTeam({
    operationId: 'purge-keep', workspaceCwd: cwd, title: 'Keep Fed', locale: 'en', leaderSeatId: 'keep-lead',
    seats: [{ seatId: 'keep-lead', displayName: 'Keep Lead', roleId, parentSeatId: null }],
  })
  const runId = discard.run.runId
  const leadSid = discard.seats.find(s => s.seatId === 'lead')!.currentSessionId as SessionId
  const workerGen1 = discard.seats.find(s => s.seatId === 'worker')!.currentSessionId as SessionId
  const keepSid = keep.seats[0]!.currentSessionId as SessionId

  await service.resetSeat({ seatId: 'worker', generation: 1, handoff: 'gen2' })
  const afterReset = await service.getFederatedTeam({ runId })
  const workerGen2 = afterReset.seats.find(s => s.seatId === 'worker')!.currentSessionId as SessionId
  expect(workerGen2).not.toBe(workerGen1)

  // Materialize every session on disk before archiving & deleting
  await ctx.sessionPersistence.flush()
  for (const sid of [leadSid, workerGen1, workerGen2, keepSid]) {
    expect(await ctx.sessionPersistence.stat(sid)).toBeDefined()
  }

  const removedEvents: string[] = []
  const offRemoved = ctx.on('api-session/removed', (sid) => { removedEvents.push(String(sid)) })
  try {
    await service.archiveTeam({ runId })
    await expect(service.deleteTeam({ runId })).resolves.toBe(true)
  } finally {
    offRemoved()
  }

  for (const sid of [leadSid, workerGen1, workerGen2]) {
    expect(await ctx.sessionPersistence.stat(sid)).toBeUndefined()
    expect(removedEvents).toContain(sid)
  }
  const listedIds = (await ctx.sessionPersistence.list()).map(s => s.header.id)
  expect(listedIds).not.toContain(leadSid)
  expect(listedIds).not.toContain(workerGen1)
  expect(listedIds).not.toContain(workerGen2)
  expect(listedIds).toContain(keepSid)

  const ws = await ctx.workspaceRegistry.resolveByPath(cwd)
  expect(ws?.sessionIds).not.toContain(leadSid)
  expect(ws?.sessionIds).toContain(keepSid)

  // Clean restart must succeed with zero persistence errors and keep sibling intact
  await ctx.fiber.dispose()
  await boot()
  expect(await ctx.sessionPersistence.stat(leadSid)).toBeUndefined()
  expect(await ctx.sessionPersistence.stat(workerGen1)).toBeUndefined()
  expect(await ctx.sessionPersistence.stat(workerGen2)).toBeUndefined()
  expect(await ctx.sessionPersistence.stat(keepSid)).toBeDefined()
})
