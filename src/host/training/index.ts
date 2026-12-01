import { randomUUID } from 'node:crypto'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { directory } from '../role-store/files.js'
import { z } from 'zod'
import { experienceDiff, roleDiff, trainingReceipt, type TrainingReceipt } from '../../shared/role-diff.js'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { fileId, roleMeta, memoryMeta, type EditResult, type IndexRecord } from '../../shared/index.js'
import type { Input } from '../../shared/runtime.js'
import { checkBodyPreservation, checkCoachingEdit, coachingGuidance } from './write-boundary.js'
import { RoleStore } from '../role-store/index.js'
import { digest, parseMarkdown, serializeMarkdown } from '../role-store/markdown.js'
import type { Index } from '../storage/index.js'
import { trainingTools, workspacePath, installRolePrompt } from '../isolation/index.js'
import { installTeamReview } from './team-review.js'
import type { TeamRuntime } from '../team-runtime/index.js'
import type { NativeTeam } from '../team-runtime/native.js'

type Training = IndexRecord<'training_sessions'>
const text = z.string().trim().min(1).max(24000)
const routingFields = { when: memoryMeta.shape.when, load: memoryMeta.shape.load }
type Routing = Pick<Input<'rememberExperience'>, 'when' | 'load'>
const inputs = [
  z.strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    summary: roleMeta.shape.summary,
    body: text,
    replaceAll: z.boolean().optional(),
  }),
  z.strictObject({ body: text, title: z.string().trim().min(1).max(160).regex(/^[^\r\n\u2028\u2029]+$/).optional(), ...routingFields }),
  z.strictObject({ memoryId: fileId, title: z.string().trim().min(1).max(160), body: text, ...routingFields }),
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
    if (sourceRunId && this.index.runs.get(sourceRunId)?.status !== 'active')
      throw new Error('Unknown active team')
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
  async rememberExperience(roleId: string, body: string, title?: string, routing: Routing = {}) {
    return (await this.saveExperience(roleId, body, title, 'zh', routing)).id
  }
  private async saveExperience(roleId: string, body: string, title?: string, locale: 'en' | 'zh' = 'zh', routing: Routing = {}) {
    const content = text.parse(body)
    const ref = { roleId: fileId.parse(roleId), memoryId: 'note-' + digest(content).slice(0, 32) }
    const role = await this.roles.readDocument({ roleId })
    if (!role && !this.current(roleId).length) throw new Error('Role not found')
    const current = await this.roles.readDocument(ref)
    const entry = current && parseMarkdown(current.text, memoryMeta, ref.memoryId, 'memory.md')
    const sameRouting = (meta: Routing) => (routing.when === undefined || meta.when === routing.when) &&
      (routing.load === undefined || meta.load === routing.load)
    if (entry && !sameRouting(entry.meta))
      throw new Error('This experience already exists with different loading settings. Revise the existing entry.')
    if (entry && entry.body !== content)
      throw new Error('This experience was edited. Review the existing entry.')
    const meta = {
      id: ref.memoryId,
      title: title ?? Array.from(content.split('\n')[0]).slice(0, 80).join(''),
      ...routing,
      scope: 'role_long_term',
      createdAt: new Date().toISOString(),
    }
    if (!entry) {
      checkCoachingEdit('memory body', undefined, content, locale)
      checkCoachingEdit('title', undefined, meta.title, locale)
      checkCoachingEdit('when', undefined, meta.when, locale)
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
      if (concurrent.body === content && sameRouting(concurrent.meta)) return { id: ref.memoryId, receipt: undefined }
    }
    const revision = saved(result).status.publishedRevision!
    if (result.unchanged) return { id: ref.memoryId, receipt: undefined }
    const receipt: TrainingReceipt = { kind: 'role-team-change', revision,
      ...experienceDiff(undefined, { ...meta, body: content }) }
    return { id: ref.memoryId, receipt }
  }
  async install(agent: Agent, row: Training, team: TeamRuntime) {
    const ref = { roleId: row.roleId }
    let base = await this.roles.readDocument(ref)
    const loadSnapshot = async () => {
      const status = (await this.roles.listRoles()).find((r) => r.roleId === row.roleId)
      return status?.publishedRevision
        ? this.roles.readSnapshot(row.roleId, status.publishedRevision)
        : undefined
    }
    let snapshot = await loadSnapshot()
    const presets = this.native.ctx.get('permissionPresets')
    if (row.initializing && presets) {
      const previous = this.current(row.roleId).at(-1)
      const preset = snapshot?.role.meta.defaultPermission ?? (previous
        ? await this.native.ctx.sessionQuery.inspectSession(previous.sessionId as SessionId, (session) => presets.current(session))
        : 'danger-full-access')
      presets.set(agent.session, preset)
    }
    const locale = row.locale ?? 'zh'
    const guidance = coachingGuidance[locale]
    const reviewPrompt = await installTeamReview(team, agent, row)
    installRolePrompt(agent, () =>
      [
        row.locale === 'en'
          ? 'Reply in English. In this private coaching chat, update your own role with update_role when learning a lasting responsibility or preference. Preserve unrelated settings. Keep the current role name unless the user explicitly requests a rename. Use remember_experience for reusable lessons and revise_experience to correct a saved lesson. Confirm saved changes in one or two short sentences. Keep one-off requests and team-specific details out of the role profile.'
          : '请用中文回复。在这次一对一培养中，学到持久的职责或偏好时，用 update_role 直接更新自己的角色设定，保留其他设定。只有用户明确要求改名才传 name，不要使用 lead、root 等系统名称。值得复用的经验用 remember_experience 记住，纠正已有经验用 revise_experience。保存成功后用一两句话确认即可。临时要求和团队专属细节留在本次对话或关联团队。',
        reviewPrompt(),
        guidance.preservation,
        guidance.origin,
        guidance.memory,
        snapshot?.role.meta.name ?? row.roleId,
        snapshot?.role.meta.summary,
        snapshot?.role.body,
        ...(snapshot?.memories.map((m) => '[' + m.meta.id + '] (' + (m.meta.load ?? 'auto') + ') ' + m.meta.title + (m.meta.when ? ' — ' + m.meta.when : '') + '\n' + m.body) ?? []),
      ]
        .filter(Boolean)
        .join('\n'),
    )
    trainingTools.forEach((name, i) =>
      agent.ctx.tools.register({
        name,
        description: [guidance[name], guidance.origin, name === 'update_role' ? guidance.preservation : guidance.memory]
          .filter(Boolean).join(' '),
        // Zod also attaches a non-enumerable ~standard validator. PTC accepts only JSON data.
        parameters: { ...z.toJSONSchema(inputs[i]) },
        output: {
          schema: { oneOf: [{ type: 'object', properties: {
            kind: { type: 'string', const: 'role-team-change' }, revision: { type: 'integer' },
            summary: { type: 'object' }, changes: { type: 'array', items: { type: 'object' } },
          }, required: ['kind', 'revision', 'summary', 'changes'] }, { type: 'null' }] },
          render: (_args, value) => [{ type: 'text', text: value === null
            ? (row.locale === 'en' ? 'Already saved.' : '已保存，无新改动。')
            : trainingReceipt.parse(value).summary[row.locale ?? 'zh'] }],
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
            const { name: displayName, summary, body, replaceAll } = inputs[0].parse(args)
            const previous = base ? parseMarkdown(base.text, roleMeta, row.roleId, 'role.md') : undefined
            const meta = previous?.meta ?? { id: row.roleId, name: row.roleId }
            if (displayName && displayName !== meta.name && /^(lead|root)$/i.test(displayName))
              throw new Error(
                row.locale === 'en'
                  ? 'Reserved system name. Omit name to keep the current role name.'
                  : '系统名称不能用于改名。省略 name 即可保留当前角色名称。',
              )
            checkCoachingEdit('name', meta.name, displayName, locale)
            checkCoachingEdit('summary', meta.summary, summary, locale)
            checkCoachingEdit('role body', previous?.body, body, locale)
            const next = serializeMarkdown(
              { ...meta, name: displayName ?? meta.name, ...(summary !== undefined && { summary }) },
              body,
            )
            const result = await this.roles.saveDocumentWithOutcome({
              ...ref,
              text: next,
              expectedHash: base?.hash ?? null,
            }, () => checkBodyPreservation(previous?.body, body, replaceAll, locale))
            if (!result.ok && result.code === 'conflict') {
              base = result.current
              snapshot = await loadSnapshot()
              throw new Error(
                'Role changed. Merge your updates with these current settings: ' + (base?.text ?? ''),
              )
            }
            const { hash, status } = saved(result)
            base = { text: next, hash: hash! }
            const diff = roleDiff(previous, parseMarkdown(next, roleMeta, row.roleId, 'role.md'))
            if (!result.unchanged && diff.changes.length) receipt = { kind: 'role-team-change', revision: status.publishedRevision!,
              summary: diff.summary, changes: diff.changes }
          } else if (name === 'revise_experience') {
            const { memoryId, title, body, when, load } = inputs[2].parse(args)
            const known = snapshot?.memories.find((m) => m.meta.id === memoryId)
            if (!known) throw new Error('Unknown published experience for this role')
            const file = await this.roles.readDocument({ ...ref, memoryId })
            const current = file && parseMarkdown(file.text, memoryMeta, memoryId, 'memory.md')
            if (
              !file ||
              !current ||
              current.body !== known.body ||
              current.meta.title !== known.meta.title ||
              current.meta.when !== known.meta.when || current.meta.load !== known.meta.load
            ) {
              snapshot = await loadSnapshot()
              throw new Error('The experience changed. Check the updated role profile before editing.')
            }
            const meta = {
              ...current.meta, title,
              ...(when !== undefined && { when }),
              ...(load !== undefined && { load }),
            }
            checkCoachingEdit('when', current.meta.when, meta.when, locale)
            checkCoachingEdit('title', current.meta.title, title, locale)
            checkCoachingEdit('memory body', current.body, body, locale)
            const result = await this.roles.saveDocumentWithOutcome({
              ...ref, memoryId, expectedHash: file.hash, text: serializeMarkdown(meta, body),
            })
            const { status } = saved(result)
            if (!result.unchanged) receipt = { kind: 'role-team-change',
              revision: status.publishedRevision!, ...experienceDiff({ ...current.meta, body: current.body }, { ...meta, body }) }
          } else {
            const { body, title, ...routing } = inputs[1].parse(args)
            receipt = (await this.saveExperience(row.roleId, body, title, locale, routing)).receipt
          }
          snapshot = await loadSnapshot()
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
