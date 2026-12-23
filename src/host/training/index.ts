import { randomUUID } from 'node:crypto'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { directory } from '../role-store/files.js'
import { z } from 'zod'
import { deletedExperienceDiff, experienceDiff, roleDiff, trainingReceipt, trainingRecordType, type TrainingReceipt } from '../../shared/role-diff.js'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { fileId, roleMeta, memoryMeta, memoryWriteFields, type EditResult, type IndexRecord } from '../../shared/index.js'
import { roleExperienceSkillName } from '../../shared/role-delta.js'
import type { Input } from '../../shared/runtime.js'
import { coachingGuidance } from './write-boundary.js'
import { RoleStore } from '../role-store/index.js'
import { digest, parseMarkdown, serializeMarkdown } from '../role-store/markdown.js'
import type { Index } from '../storage/index.js'
import { trainingTools, workspacePath, installRolePrompt } from '../isolation/index.js'
import { installTeamReview } from './team-review.js'
import type { FederatedRuntimeView } from '../federation/types.js'
import type { TeamRuntime } from '../team-runtime/index.js'
import { ExperienceJournal, installMemoryLayering } from '../team-runtime/memory-layering.js'
import type { NativeTeam } from '../team-runtime/native.js'

type Training = IndexRecord<'training_sessions'>
const text = z.string().trim().min(1).max(24000)
const inputs = [
  z.strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    summary: roleMeta.shape.summary,
    body: text,
    replaceAll: z.boolean().optional(),
  }),
  z.strictObject({ body: text, ...memoryWriteFields.shape }),
  z.strictObject({ memoryId: fileId, body: text, ...memoryWriteFields.shape }),
  z.strictObject({ memoryId: fileId }),
] as const
function saved(result: EditResult) {
  if (!result.ok)
    throw new Error(
      result.code === 'conflict'
        ? 'Role changed during editing. Read the current settings and retry.'
        : result.error.message,
    )
  if (result.status.error) throw new Error(result.status.error.message)
  return result
}

export class TrainingRuntime {
  federation?: FederatedRuntimeView

  constructor(
    readonly index: Index,
    readonly roles: RoleStore,
    readonly native: NativeTeam,
  ) {}
  current(roleId?: string) {
    const rows = this.index.training.list().filter((r) => !r.initializing)
    const superseded = new Set(rows.flatMap((r) => r.replaces ?? []))
    return rows.filter((r) => !superseded.has(r.trainingId) && (!roleId || roleId === r.roleId))
  }
  private async retirePrevious(row: Training) {
    if (!row.replaces?.length) return
    for (const id of row.replaces) {
      const old = this.index.training.get(id)
      if (!old || old.roleId !== row.roleId || old.trainingId === row.trainingId) continue
      await this.archiveTraining(old)
    }
    await this.index.training.update(row.trainingId, (state) => ({ ...state, replaces: undefined }))
  }
  private async archiveTraining(row: Training) {
    try {
      await this.native.archive(row.sessionId)
    } catch (error) {
      if (!(error instanceof Error && error.name === 'WorkspaceUnknownSessionError')) throw error
    }
    await this.index.training.delete(row.trainingId)
  }
  private async endRoleTraining(roleId: string) {
    for (const row of this.index.training.list())
      if (row.roleId === roleId) await this.archiveTraining(row)
  }
  async deleteRole(request: Input<'deleteRole'>) {
    const result = await this.roles.retireRole(request, this.current(request.roleId).length > 0)
    if (result.ok) await this.endRoleTraining(request.roleId)
    return result
  }
  async listTrainings(roleId?: string) {
    const rows = this.current(roleId)
    const retired = new Set<string>()
    for (const id of new Set(rows.map((row) => row.roleId)))
      if (await this.roles.isRetired(id)) retired.add(id)
    return rows.filter((row) => !retired.has(row.roleId))
  }
  async recover(roleId: string) {
    if (await this.roles.isRetired(roleId)) return this.endRoleTraining(roleId)
    for (const row of this.index.training.list()) {
      if (row.roleId !== roleId || !row.initializing) continue
      if (await this.native.exists(row.sessionId)) {
        await this.index.training.update(row.trainingId, (state) => ({
          ...state,
          initializing: undefined,
        }))
      } else {
        await this.index.training.delete(row.trainingId)
      }
    }
    for (const row of this.current(roleId)) await this.retirePrevious(row)
  }
  async openTraining(request: Input<'openTraining'>) {
    const current = (await this.listTrainings(request.roleId)).at(-1)
    if (
      current &&
      !this.native.ctx.workspaceRegistry.archivedSessionIds.some((id) => id === current.sessionId)
    ) {
      await this.native.retryLegacySessions([current.sessionId])
      return current
    }
    return this.createTraining({
      ...request,
      mode: current && !(await this.roles.readDocument({ roleId: request.roleId })) ? 'create' : 'coach',
    })
  }
  async createTraining(input: Input<'createTraining'>) {
    const { mode, sourceRunId } = input
    const roleId = fileId.parse(input.roleId)
    if (await this.roles.isRetired(roleId)) throw new Error('Role ID is retired: ' + roleId)
    if (sourceRunId) {
      const status = this.index.runs.get(sourceRunId)?.status ?? this.federation?.getTeam(sourceRunId)?.meta.status
      if (status !== 'active' && !(mode === 'debrief' && status === 'archived'))
        throw new Error('Unknown active team')
    }
    if (mode !== 'create' && !(await this.roles.readDocument({ roleId })))
      throw new Error('Role must exist for coaching')
    const previous = this.current(roleId).at(-1)
    if (input.expectedTrainingId && input.expectedTrainingId !== previous?.trainingId)
      throw new Error('The conversation has already been replaced.')
    const row: Training = {
      trainingId: randomUUID(),
      sessionId: 'rt-training-' + randomUUID(),
      roleId,
      mode,
      sourceRunId,
      locale: input.locale,
      initializing: true,
      replaces: this.index.training
        .list()
        .filter((r) => r.roleId === roleId)
        .map((r) => r.trainingId),
    }
    await this.index.training.put(row)
    let sandbox: string | undefined
    try {
      let cwd: string
      if (input.workspaceCwd !== undefined) {
        cwd = await workspacePath(input.workspaceCwd, this.roles.root)
      } else {
        // Keep the directory for the lifetime of the native session, including cold restores.
        if (dirname(this.roles.root) === this.roles.root)
          throw new Error('A filesystem root cannot have a separate sibling training sandbox')
        const parent = this.roles.root + '.training-sandboxes'
        await directory(parent, true)
        const roleSandbox = join(await workspacePath(parent, this.roles.root), roleId)
        await directory(roleSandbox, true)
        sandbox = await mkdtemp(join(await workspacePath(roleSandbox, this.roles.root), 'session-'))
        cwd = sandbox
      }
      await this.native.create(row.sessionId, cwd)
    } catch (error) {
      await this.index.training.delete(row.trainingId)
      if (sandbox) await rmdir(sandbox)
      throw error
    }
    await this.index.training.update(row.trainingId, (state) => ({ ...state, initializing: undefined }))
    await this.retirePrevious(row)
    return this.getTraining(row.trainingId)
  }
  getTraining(id: string) {
    const row = this.current().find((r) => r.trainingId === id)
    if (!row) throw new Error('Training session not found')
    return row
  }
  async rememberExperience(roleId: string, body: string, title: string, when: string) {
    return (await this.saveExperience(roleId, body, title, when)).id
  }
  private async saveExperience(roleId: string, body: string, title: string, when: string) {
    const fields = memoryWriteFields.parse({ title, when })
    const content = text.parse(body)
    const ref = { roleId: fileId.parse(roleId), memoryId: 'note-' + digest(content).slice(0, 32) }
    const role = await this.roles.readDocument({ roleId })
    if (!role && !this.current(roleId).length) throw new Error('Role not found')
    const current = await this.roles.readDocument(ref)
    const entry = current && parseMarkdown(current.text, memoryMeta, ref.memoryId, 'memory.md')
    if (entry && entry.meta.when !== fields.when)
      throw new Error('This experience already exists with a different trigger. Revise the existing entry.')
    if (entry && entry.body !== content)
      throw new Error('This experience was edited. Review the existing entry.')
    const meta = {
      id: ref.memoryId,
      ...fields,
      load: 'on_demand' as const,
      scope: 'role_long_term',
      createdAt: new Date().toISOString(),
    }
    if (!role) {
      const created = await this.roles.saveDocument({
        roleId,
        expectedHash: null,
        text: serializeMarkdown({ id: roleId, name: roleId }, ''),
      })
      if (!created.ok && created.code !== 'conflict') saved(created)
    }
    if (entry) return { id: ref.memoryId, receipt: undefined }
    const result = await this.roles.saveDocumentWithOutcome({
      ...ref,
      expectedHash: current?.hash ?? null,
      text: serializeMarkdown(meta, content),
    })
    if (!result.ok && result.code === 'conflict' && result.current) {
      const concurrent = parseMarkdown(result.current.text, memoryMeta, ref.memoryId, 'memory.md')
      if (concurrent.body === content && concurrent.meta.when === fields.when) return { id: ref.memoryId, receipt: undefined }
    }
    const revision = saved(result).status.publishedRevision!
    if (result.unchanged) return { id: ref.memoryId, receipt: undefined }
    const receipt: TrainingReceipt = { kind: 'role-team-change', revision, memoryId: ref.memoryId,
      ...experienceDiff(undefined, { ...meta, body: content }) }
    return { id: ref.memoryId, receipt }
  }
  async install(agent: Agent, row: Training, team: TeamRuntime, scope: Context = agent.ctx) {
    const ref = { roleId: row.roleId }
    let base = await this.roles.readDocument(ref)
    const loadSnapshot = async () => {
      const status = (await this.roles.listRoles()).find((r) => r.roleId === row.roleId)
      return status?.publishedRevision
        ? this.roles.readSnapshot(row.roleId, status.publishedRevision)
        : undefined
    }
    let snapshot = await loadSnapshot()
    let refreshMemories: (() => void) | undefined
    const syncSnapshot = async () => {
      snapshot = await loadSnapshot()
      refreshMemories?.()
    }
    const resolveMemoryId = (raw: string) => {
      const memories = snapshot?.memories ?? []
      if (memories.some(m => m.meta.id === raw)) return raw
      if (raw.startsWith('role-exp-')) {
        const direct = memories.filter(m => roleExperienceSkillName(m.meta.id) === raw)
        if (direct.length === 1) return direct[0].meta.id
        const stripped = raw.replace(/-\d+$/, '')
        const baseMatch = memories.filter(m => roleExperienceSkillName(m.meta.id) === stripped)
        if (baseMatch.length === 1) return baseMatch[0].meta.id
      }
      return raw
    }
    const readPublishedExperience = async (rawMemoryId: string, changed: string) => {
      const memoryId = resolveMemoryId(rawMemoryId)
      const known = snapshot?.memories.find(m => m.meta.id === memoryId)
      if (!known) throw new Error('Unknown published experience for this role')
      // Other tools in this turn may publish unrelated edits. Check only the target
      // against the coaching snapshot, then use its exact hash for the final write.
      const file = await this.roles.readDocument({ ...ref, memoryId })
      const current = file && parseMarkdown(file.text, memoryMeta, memoryId, 'memory.md')
      if (!file || !current || current.body !== known.body
        || current.meta.title !== known.meta.title || current.meta.when !== known.meta.when) {
        await syncSnapshot()
        throw new Error(changed)
      }
      return { memoryId, current, file }
    }
    const presets = this.native.ctx.get('permissionPresets')
    if (row.initializing && presets) {
      const previous = this.current(row.roleId).at(-1)
      let preset: string | undefined = snapshot?.role.meta.defaultPermission
      if (preset === undefined && previous) {
        using cut = await this.native.ctx.sessionQuery.observeSession(previous.sessionId as SessionId)
        preset = cut.projections?.values.permissions?.currentValue
        if (!preset) throw new Error('Cannot recover the previous training permission preset')
      }
      presets.set(agent.session, preset ?? 'danger-full-access')
    }
    const locale = row.locale ?? 'zh'
    const guidance = coachingGuidance[locale]
    const reviewPrompt = await installTeamReview(team, agent, row, scope)
    const emptySnapshot = { role: { meta: { id: row.roleId, name: row.roleId }, body: '' }, memories: [] }
    const memories = installMemoryLayering(
      agent,
      () => snapshot ?? emptySnapshot,
      locale,
      scope,
      {
        includeMemoryId: true,
        onDemandHint: (count) => locale === 'en'
          ? `There are ${count} saved role-exp-* long-term experiences. Inspect the current request first, and call skill on matching entries to read full contents before answering from, revising, or deleting them.`
          : `已保存 ${count} 条 role-exp-* 长期经验。先看当前问题，仅对相关条目调用 skill 查阅完整正文；修订（revise_experience）或删除（delete_experience）前先用 skill 核对原文。`,
      },
    )
    refreshMemories = () => { memories.refresh() }
    const experienceJournal = new ExperienceJournal()
    let backlog: SessionEvent[] | undefined = []
    const stopJournal = scope.on('session/event', (session, e) => {
      if (session !== agent.session || !session.isOwnSeq(e.seq)) return
      if (backlog) backlog.push(e)
      else experienceJournal.observe(e)
    })
    try {
      const query = scope.get('sessionQuery')
      if (query) {
        using cut = await query.observeSession(agent.id, { projectionMode: 'none' })
        for (let i: number = cut.inheritedEventCount; i < cut.events.length; i++) experienceJournal.observe(cut.events[i])
        for (const e of backlog) if (e.seq > cut.cursor) experienceJournal.observe(e)
      }
      backlog = undefined
    } catch (error) { stopJournal(); throw error }
    scope.on('agent/pre-step', async (payload, next) => {
      if (payload.agent !== agent) return next()
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const en = locale === 'en'
      const recovery = experienceJournal.recovery(en)
      if (!recovery) return decision
      const { text: body, names, restored } = recovery
      const notice = createUserMessage({
        source: {
          kind: 'team-experience-recovery',
          form: 'notice',
          names,
          restored,
          summary: en ? 'Compacted experiences' : '已压缩的经验',
        },
        content: [{ type: 'text', text: body }],
      })
      return { ...decision, messages: [...decision.messages, notice] }
    })
    installRolePrompt(agent, () =>
      [
        row.locale === 'en'
          ? 'Reply in English. In this private coaching chat, update your own role with update_role when learning a lasting responsibility or preference. Preserve unrelated settings. Keep the current role name unless the user explicitly requests a rename. Use remember_experience for reusable lessons and revise_experience to correct a saved lesson. Confirm saved changes in one or two short sentences. Keep one-off requests and team-specific details out of the role profile.'
          : '请用中文回复。在这次一对一培养中，学到持久的职责或偏好时，用 update_role 直接更新自己的角色设定，保留其他设定。只有用户明确要求改名才传 name，不要使用 lead、root 等系统名称。值得复用的经验用 remember_experience 记住，纠正已有经验用 revise_experience。保存成功后用一两句话确认即可。临时要求和团队专属细节留在本次对话或关联团队。',
        reviewPrompt(),
        guidance.delete_experience,
        guidance.preservation,
        guidance.origin,
        guidance.memory,
        snapshot?.role.meta.name ?? row.roleId,
        snapshot?.role.meta.summary,
        snapshot?.role.body,
        memories.context(),
      ]
        .filter(Boolean)
        .join('\n'),
      scope,
    )
    trainingTools.forEach((name, i) =>
      scope.tools.register({
        name,
        description: [
          guidance[name], guidance.origin,
          name === 'update_role' ? guidance.preservation : name !== 'delete_experience' && guidance.memory,
        ].filter(Boolean).join(' '),
        // Zod also attaches a non-enumerable ~standard validator. PTC accepts only JSON data.
        parameters: { ...z.toJSONSchema(inputs[i]) },
        output: {
          schema: { oneOf: [{ type: 'object', properties: {
            kind: { type: 'string', const: 'role-team-change' }, revision: { type: 'integer' }, memoryId: { type: 'string' },
            summary: { type: 'object' }, changes: { type: 'array', items: { type: 'object' } },
          }, required: ['kind', 'revision', 'summary', 'changes'] }, { type: 'null' }] },
          render: (_args, value) => {
            if (value === null) return [{ type: 'text', text: locale === 'en' ? 'Already saved.' : '已保存，无新改动。' }]
            const { summary, memoryId } = trainingReceipt.parse(value)
            return [{ type: 'text', text: summary[locale] + (memoryId ? ' [' + memoryId + ']' : '') }]
          },
          presentationMeta: (_args, value) => value,
        },
        execute: async (args, exec) => {
          exec.signal.throwIfAborted()
          if (
            exec.agent !== agent ||
            !this.current(row.roleId).some((t) => t.trainingId === row.trainingId)
          )
            throw new Error('Training session mismatch')
          let receipt: TrainingReceipt | undefined
          if (name === 'update_role') {
            const { name: displayName, summary, body } = inputs[0].parse(args)
            const previous = base ? parseMarkdown(base.text, roleMeta, row.roleId, 'role.md') : undefined
            const meta = previous?.meta ?? { id: row.roleId, name: row.roleId }
            if (displayName && displayName !== meta.name && /^(lead|root)$/i.test(displayName))
              throw new Error(
                row.locale === 'en'
                  ? 'Reserved system name. Omit name to keep the current role name.'
                  : '系统名称不能用于改名。省略 name 即可保留当前角色名称。',
              )
            const next = serializeMarkdown(
              { ...meta, name: displayName ?? meta.name, ...(summary !== undefined && { summary }) },
              body,
            )
            const result = await this.roles.saveDocumentWithOutcome({
              ...ref,
              text: next,
              expectedHash: base?.hash ?? null,
            })
            if (!result.ok && result.code === 'conflict') {
              base = result.current
              await syncSnapshot()
              throw new Error(
                'Role changed. Merge your updates with these current settings: ' + (base?.text ?? ''),
              )
            }
            const { hash, status } = saved(result)
            base = { text: next, hash: hash! }
            const diff = roleDiff(previous, parseMarkdown(next, roleMeta, row.roleId, 'role.md'))
            if (!result.unchanged && diff.changes.length) receipt = { kind: 'role-team-change', revision: status.publishedRevision!,
              summary: diff.summary, changes: diff.changes }
          } else if (name === 'delete_experience') {
            const { memoryId: rawMemoryId } = inputs[3].parse(args)
            const changed = 'The experience changed. Reload it via skill to review the latest experience and confirm deletion again.'
            const { memoryId, current, file } = await readPublishedExperience(rawMemoryId, changed)
            const result = await this.roles.deleteDocument({ ...ref, memoryId, expectedHash: file.hash })
            if (!result.ok && result.code === 'conflict') {
              await syncSnapshot()
              throw new Error(changed)
            }
            const { status } = saved(result)
            receipt = { kind: 'role-team-change', revision: status.publishedRevision!,
              ...deletedExperienceDiff({ ...current.meta, body: current.body }) }
          } else if (name === 'revise_experience') {
            const { memoryId: rawMemoryId, title, body, when } = inputs[2].parse(args)
            const changed = 'The experience changed. Reload it via skill to inspect the latest content before editing.'
            const { memoryId, current, file } = await readPublishedExperience(rawMemoryId, changed)
            const meta = { ...current.meta, title, when, load: 'on_demand' as const }
            const result = await this.roles.saveDocumentWithOutcome({
              ...ref, memoryId, expectedHash: file.hash, text: serializeMarkdown(meta, body),
            })
            if (!result.ok && result.code === 'conflict') {
              await syncSnapshot()
              throw new Error(changed)
            }
            const { status } = saved(result)
            if (!result.unchanged) receipt = { kind: 'role-team-change',
              revision: status.publishedRevision!, ...experienceDiff({ ...current.meta, body: current.body }, { ...meta, body }) }
          } else {
            const { body, title, when } = inputs[1].parse(args)
            receipt = (await this.saveExperience(row.roleId, body, title, when)).receipt
          }
          if (receipt) appendPluginRecord(agent.session, trainingRecordType, {
            callId: exec.callId ?? 'rt-' + receipt.revision, receipt,
          })
          await syncSnapshot()
          return receipt ?? null
        },
      }),
    )
  }
  async confirmProposal({ trainingId, proposalId }: Input<'confirmProposal'>) {
    const row = this.getTraining(trainingId)
    const item = row.proposals?.find((p) => p.id === proposalId)
    if (!item || item.status === 'rejected')
      throw new Error('Proposal unavailable in this training session')
    const ref = { roleId: row.roleId, memoryId: item.memoryId }
    if (item.status === 'confirmed') {
      const current = await this.roles.readDocument(ref)
      if (current?.text !== item.text)
        return { ok: false as const, code: 'conflict' as const, current, proposed: item.text }
      const status = (await this.roles.listRoles()).find((r) => r.roleId === row.roleId)!
      return { ok: true as const, status, hash: current.hash }
    }
    if (item.memoryId && !(await this.roles.readDocument({ roleId: row.roleId })))
      throw new Error('Confirm the role before publishing its first memory')
    let result = await this.roles.saveDocument({
      ...ref,
      expectedHash:
        item.memoryId && item.before !== null && !(await this.roles.readDocument(ref))
          ? null
          : item.expectedHash,
      text: item.text,
    })
    if (!result.ok && result.code === 'conflict' && result.current?.text === item.text) {
      const status = (await this.roles.listRoles()).find((r) => r.roleId === row.roleId)!
      result = { ok: true, hash: result.current.hash, status }
    }
    if (result.ok && result.status.error === null) {
      await this.index.training.update(trainingId, (state) => ({
        ...state,
        proposals: state.proposals?.map((p) =>
          p.id === proposalId ? { ...p, status: 'confirmed' } : p,
        ),
      }))
    }
    return result
  }
}
