import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  type StreamChunk,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm'
import Storage from '@deepseek-ai/dsh-storage'
import * as Json from '@deepseek-ai/dsh-storage-json'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import Workspace from '@deepseek-ai/dsh-workspace'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Teams from '@deepseek-ai/dsh-agent-team'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import Schedule from '@deepseek-ai/dsh-schedule'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import RoleTeam from '../src/host/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import {
  resolveSeatModelSource,
  sameModelChoice,
  type ModelChoice,
} from '../src/shared/index.js'
import { TYPERT } from '../src/shared/remote.js'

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
  async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const modelBase: ModelChoice = { provider: 'fixture', model: 'fixture' }
const modelHigh: ModelChoice = { provider: 'fixture', model: 'authoring', reasoningEffort: 'high' }
const modelAuthoring: ModelChoice = { provider: 'fixture', model: 'authoring' }

let folder: string
let cwd: string
let ctx: Context
let service: RoleTeam

async function boot() {
  ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: join(folder, 'tables') })
  await ctx.plugin(Domain, { backend: 'json' })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'native' } })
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
  ctx.llm.registerAdapter(['fixture'], new Adapter())
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
  await ctx.plugin(Schedule)
  const fiber = ctx.plugin(RoleTeam, { roleStoreDir: join(folder, 'roles') })
  await fiber
  service = ctx.roleTeam
}

async function restart() {
  await ctx.fiber.dispose()
  await boot()
}

describe('model routing host & shared layer', () => {
  beforeEach(async () => {
    folder = await mkdtemp(join(process.cwd(), 'node_modules', '.model-routing-host-'))
    cwd = join(folder, 'project')
    await mkdir(cwd)
    await boot()
    await service.saveDocument({
      roleId: 'architect',
      expectedHash: null,
      text: serializeMarkdown({ id: 'architect', name: 'Architect', defaultModel: modelHigh }, 'Lead architecture.'),
    })
    await service.saveDocument({
      roleId: 'engineer',
      expectedHash: null,
      text: serializeMarkdown({ id: 'engineer', name: 'Engineer', defaultModel: modelBase }, 'Build features.'),
    })
    await service.saveDocument({
      roleId: 'writer',
      expectedHash: null,
      text: serializeMarkdown({ id: 'writer', name: 'Writer' }, 'Write docs.'),
    })
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })

  it('validates TYPERT manifest and resolves backward-compatible modelSource rules accurately', () => {
    expect(() => validateTypertManifest('dsh-role-team', TYPERT)).not.toThrow()
    expect(sameModelChoice(modelBase, { provider: 'fixture', model: 'fixture', reasoningEffort: undefined })).toBe(true)
    expect(sameModelChoice(modelHigh, modelAuthoring)).toBe(false)

    expect(resolveSeatModelSource('override', modelHigh, 'architect', modelHigh)).toBe('override')
    expect(resolveSeatModelSource('role-default', modelBase, 'architect', modelHigh)).toBe('role-default')
    expect(resolveSeatModelSource(undefined, undefined, 'architect', modelHigh)).toBe('role-default')
    expect(resolveSeatModelSource(undefined, undefined, null, undefined)).toBe('role-default')
    expect(resolveSeatModelSource(undefined, modelHigh, 'architect', modelHigh)).toBe('role-default')
    expect(resolveSeatModelSource(undefined, modelBase, 'architect', modelHigh)).toBe('override')
    expect(resolveSeatModelSource(undefined, modelBase, 'writer', undefined)).toBe('override')
    expect(resolveSeatModelSource(undefined, modelBase, null, undefined)).toBe('override')
  })

  it('tracks modelSource across federated creation, override, restore-to-default, native switch, and fork', async () => {
    const created = await service.createFederatedTeam({
      operationId: 'op-source-create',
      workspaceCwd: cwd,
      title: 'Core Federation',
      locale: 'en',
      leaderSeatId: 's-lead',
      seats: [
        { seatId: 's-lead', displayName: 'Lead', roleId: 'architect', parentSeatId: null },
        { seatId: 's-arch2', displayName: 'Arch2', roleId: 'architect', parentSeatId: 's-lead', model: modelHigh },
        { seatId: 's-eng', displayName: 'Eng', roleId: 'engineer', parentSeatId: 's-lead', model: modelHigh },
        { seatId: 's-temp', displayName: 'Temp', roleId: null, parentSeatId: 's-lead' },
      ],
    })
    const runId = created.run.runId
    const initialTeam = await service.getTeam({ runId })
    const byId = new Map(initialTeam.seats.map((s) => [s.seatId, s]))

    expect(byId.get('s-lead')?.selection).toEqual(modelHigh)
    expect(byId.get('s-lead')?.modelSource).toBe('role-default')
    // Explicit model matching role default still records 'role-default'.
    expect(byId.get('s-arch2')?.modelSource).toBe('role-default')
    // Explicit model differing from role default records 'override'.
    expect(byId.get('s-eng')?.selection).toEqual(modelHigh)
    expect(byId.get('s-eng')?.modelSource).toBe('override')
    expect(byId.get('s-temp')?.modelSource).toBe('role-default')

    // Explicit override via selectSeatModel.
    const overridden = await service.selectSeatModel({
      seatId: 's-lead',
      generation: 1,
      selection: modelBase,
      source: 'override',
    })
    expect(overridden.selection).toEqual(modelBase)
    expect(overridden.modelSource).toBe('override')

    // Restore s-eng back to role default with explicit source: 'role-default'.
    const restored = await service.selectSeatModel({
      seatId: 's-eng',
      generation: 1,
      selection: modelBase,
      source: 'role-default',
    })
    expect(restored.selection).toEqual(modelBase)
    expect(restored.modelSource).toBe('role-default')

    // Flipping modelSource from 'override' -> 'role-default' even when selection is unchanged must persist!
    const flippedSameModel = await service.selectSeatModel({
      seatId: 's-lead',
      generation: 1,
      selection: modelBase,
      source: 'role-default',
    })
    expect(flippedSameModel.modelSource).toBe('role-default')

    // Calling selectSeatModel without source (e.g. legacy client or chat bar switch to non-default) marks 'override'.
    const implicitOverride = await service.selectSeatModel({
      seatId: 's-lead',
      generation: 1,
      selection: modelAuthoring,
    })
    expect(implicitOverride.selection).toEqual(modelAuthoring)
    expect(implicitOverride.modelSource).toBe('override')

    // Fork preserves modelSource accurately on cloned seats.
    const forked = await service.forkTeam({ runId, title: 'Forked Core' })
    const forkedTeam = await service.getTeam({ runId: forked.runId })
    const forkedByName = new Map(forkedTeam.seats.map((s) => [s.displayName, s]))
    expect(forkedByName.get('Lead')?.modelSource).toBe('override')
    expect(forkedByName.get('Lead')?.selection).toEqual(modelAuthoring)
    expect(forkedByName.get('Eng')?.modelSource).toBe('role-default')
    expect(forkedByName.get('Eng')?.selection).toEqual(modelBase)
  })

  it('derives modelSource backward-compatibly when old federation metadata lacks modelSource', async () => {
    const created = await service.createFederatedTeam({
      operationId: 'op-legacy-meta',
      workspaceCwd: cwd,
      title: 'Legacy Meta Team',
      locale: 'en',
      leaderSeatId: 'lm-lead',
      seats: [
        { seatId: 'lm-lead', displayName: 'Lead', roleId: 'architect', parentSeatId: null },
        { seatId: 'lm-eng', displayName: 'Eng', roleId: 'engineer', parentSeatId: 'lm-lead', model: modelHigh },
        { seatId: 'lm-writer', displayName: 'Writer', roleId: 'writer', parentSeatId: 'lm-lead' },
      ],
    })
    const runId = created.run.runId
    const metaPath = join(folder, 'federation', `meta-${runId}.json`)
    const doc = JSON.parse(await readFile(metaPath, 'utf8')) as {
      configs: Array<{ seatId: string; model?: ModelChoice; modelSource?: string }>
    }
    // Strip modelSource to simulate pre-upgrade metadata on disk.
    for (const cfg of doc.configs) delete cfg.modelSource
    await writeFile(metaPath, JSON.stringify(doc, null, 2))

    await restart()

    const reloaded = await service.getTeam({ runId })
    const byId = new Map(reloaded.seats.map((s) => [s.seatId, s]))
    // lm-lead has model === architect.defaultModel -> derived as 'role-default'
    expect(byId.get('lm-lead')?.modelSource).toBe('role-default')
    // lm-eng has model !== engineer.defaultModel -> derived as 'override'
    expect(byId.get('lm-eng')?.modelSource).toBe('override')
    // lm-writer has no model -> derived as 'role-default'
    expect(byId.get('lm-writer')?.modelSource).toBe('role-default')
  })

  it('queries roleDefaultFollowers across active federated & legacy teams while excluding archived and temp seats', async () => {
    // 1. Active federated team (leader + member + temp seat).
    const fedActive = await service.createFederatedTeam({
      operationId: 'op-fed-active',
      workspaceCwd: cwd,
      title: 'Fed Active',
      locale: 'en',
      leaderSeatId: 'fa-lead',
      seats: [
        { seatId: 'fa-lead', displayName: 'Fed Lead', roleId: 'architect', parentSeatId: null },
        { seatId: 'fa-eng', displayName: 'Fed Eng', roleId: 'engineer', parentSeatId: 'fa-lead', model: modelHigh },
        { seatId: 'fa-temp', displayName: 'Fed Temp', roleId: null, parentSeatId: 'fa-lead' },
      ],
    })

    // 2. Archived federated team (must be excluded!).
    const fedArchived = await service.createFederatedTeam({
      operationId: 'op-fed-arch',
      workspaceCwd: cwd,
      title: 'Fed Archived',
      locale: 'en',
      leaderSeatId: 'far-lead',
      seats: [{ seatId: 'far-lead', displayName: 'Archived Lead', roleId: 'architect', parentSeatId: null }],
    })
    await service.archiveTeam({ runId: fedArchived.run.runId })

    // 3. Active legacy team (leader editable: false, member editable: true).
    const legacyActive = await service.createTeam({ title: 'Legacy Active', roleId: 'architect', workspaceCwd: cwd })
    const legacyMember = await service.addMember({
      runId: legacyActive.run.runId,
      roleId: 'engineer',
      displayName: 'Legacy Eng',
    })
    // Override legacy member, then verify legacy selectSeatModel records modelSource.
    const legacyUpdated = await service.selectSeatModel({
      seatId: legacyMember.seatId,
      generation: 1,
      selection: modelHigh,
    })
    expect(legacyUpdated.modelSource).toBe('override')
    const legacyTeamView = await service.getTeam({ runId: legacyActive.run.runId })
    expect(legacyTeamView.seats.find((s) => s.seatId === legacyActive.run.leaderSeatId)?.modelSource).toBe('role-default')
    expect(legacyTeamView.seats.find((s) => s.seatId === legacyMember.seatId)?.modelSource).toBe('override')

    // 4. Archived legacy team (must be excluded!).
    const legacyArchived = await service.createTeam({ title: 'Legacy Archived', roleId: 'architect', workspaceCwd: cwd })
    await service.archiveTeam({ runId: legacyArchived.run.runId })

    const followers = await service.roleDefaultFollowers({})
    const bySeat = new Map(followers.map((f) => [f.seatId, f]))

    expect(followers).toHaveLength(4)
    expect(bySeat.get('fa-lead')).toEqual({
      runId: fedActive.run.runId,
      teamTitle: 'Fed Active',
      seatId: 'fa-lead',
      displayName: 'Fed Lead',
      roleId: 'architect',
      generation: 1,
      modelSource: 'role-default',
      selection: modelHigh,
      editable: true,
    })
    expect(bySeat.get('fa-eng')).toEqual({
      runId: fedActive.run.runId,
      teamTitle: 'Fed Active',
      seatId: 'fa-eng',
      displayName: 'Fed Eng',
      roleId: 'engineer',
      generation: 1,
      modelSource: 'override',
      selection: modelHigh,
      editable: true,
    })
    expect(bySeat.get(legacyActive.run.leaderSeatId)).toMatchObject({
      runId: legacyActive.run.runId,
      teamTitle: 'Legacy Active',
      roleId: 'architect',
      generation: 1,
      modelSource: 'role-default',
      editable: false,
    })
    expect(bySeat.get(legacyMember.seatId)).toMatchObject({
      runId: legacyActive.run.runId,
      teamTitle: 'Legacy Active',
      roleId: 'engineer',
      generation: 1,
      modelSource: 'override',
      selection: modelHigh,
      editable: true,
    })
    // Temp seat and archived teams are strictly excluded.
    expect(bySeat.has('fa-temp')).toBe(false)
    expect(followers.some((f) => f.runId === fedArchived.run.runId || f.runId === legacyArchived.run.runId)).toBe(false)

    // Restore legacy member to role-default via explicit source.
    const legacyRestored = await service.selectSeatModel({
      seatId: legacyMember.seatId,
      generation: 1,
      selection: modelBase,
      source: 'role-default',
    })
    expect(legacyRestored.modelSource).toBe('role-default')
  })

  it('persists modelPresets atomically across restarts with name-dedupe, id-update, delete, and 50-item cap', async () => {
    expect(await service.listModelPresets({})).toEqual([])

    const p1 = await service.saveModelPreset({
      name: '  Balanced Plan  ',
      defaultModel: modelBase,
      roleModels: { architect: modelHigh, engineer: modelBase },
    })
    expect(p1.id).toMatch(/^[a-f0-9]{32}$/)
    expect(p1.name).toBe('Balanced Plan')
    expect(p1.defaultModel).toEqual(modelBase)
    expect(p1.roleModels).toEqual({ architect: modelHigh, engineer: modelBase })

    // Saving with same name (case-insensitive) overwrites without duplicating.
    const p1Overwrite = await service.saveModelPreset({
      name: 'balanced plan',
      roleModels: { architect: modelAuthoring },
    })
    expect(p1Overwrite.id).toBe(p1.id)
    expect(p1Overwrite.name).toBe('balanced plan')
    expect(p1Overwrite.defaultModel).toBeUndefined()
    expect(p1Overwrite.roleModels).toEqual({ architect: modelAuthoring })

    // Saving with explicit id updates existing preset and renames it.
    const p1Renamed = await service.saveModelPreset({
      id: p1.id,
      name: 'High Power',
      defaultModel: modelHigh,
      roleModels: { architect: modelHigh, engineer: modelHigh },
    })
    expect(p1Renamed.id).toBe(p1.id)
    expect(p1Renamed.name).toBe('High Power')

    const p2 = await service.saveModelPreset({
      name: 'Economy',
      defaultModel: modelBase,
      roleModels: { engineer: modelBase },
    })
    expect(p2.id).not.toBe(p1.id)

    // Verify file exists alongside federation/ and survives full host restart.
    const rawDisk = JSON.parse(await readFile(join(folder, 'model-presets.json'), 'utf8')) as {
      version: number
      presets: unknown[]
    }
    expect(rawDisk.version).toBe(1)
    expect(rawDisk.presets).toHaveLength(2)

    await restart()

    const afterRestart = await service.listModelPresets({})
    expect(afterRestart).toHaveLength(2)
    expect(afterRestart.map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort())
    expect(afterRestart.find((p) => p.id === p1.id)).toMatchObject({
      name: 'High Power',
      defaultModel: modelHigh,
      roleModels: { architect: modelHigh, engineer: modelHigh },
    })

    // Delete existing returns true; deleting missing returns false; persists across restart.
    expect(await service.deleteModelPreset({ id: p2.id })).toBe(true)
    expect(await service.deleteModelPreset({ id: p2.id })).toBe(false)

    await restart()
    expect((await service.listModelPresets({})).map((p) => p.id)).toEqual([p1.id])

    // Cap at 50 presets when saving > 50 distinct items.
    for (let i = 1; i <= 55; i++) {
      await service.saveModelPreset({
        name: `Preset ${i}`,
        roleModels: { engineer: modelBase },
      })
    }
    const capped = await service.listModelPresets({})
    expect(capped).toHaveLength(50)
  })
})
