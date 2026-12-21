import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import Subagents from '@deepseek-ai/dsh-subagent'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Workspace from '@deepseek-ai/dsh-workspace'
import { expect, it } from 'vitest'
import enUS from '../locales/en-US.json' with { type: 'json' }
import zhCN from '../locales/zh-CN.json' with { type: 'json' }
import RoleTeam from '../src/host/index.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import { policyEditorTemplates } from '../src/shared/policy-editor-templates.js'
import type { LeaderPolicy } from '../src/shared/index.js'

// Same minimal DSH host as federation-scale-cold-seat, using the working-tree plugin.
// Only the offline adapter sees requests. No provider, external session or tool execution.

class LocalQuery extends Query {
  async searchSessions(): Promise<never> { throw new Error('Search not used by this test') }
  async searchEvents(): Promise<never> { throw new Error('Search not used by this test') }
}

class TextUploads extends Service {
  constructor(ctx: Context) { super(ctx, 'fileUploads') }
  registerAgentResolver() { return () => {} }
}

class OfflineModel extends LlmAdapter {
  requests: GenerateOptions[] = []
  async listModels(provider: string) { return [{ id: 'offline', name: 'Offline', provider }] }
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function startHost(ctx: Context, root: string, model: OfflineModel) {
  await ctx.plugin(Storage)
  await ctx.plugin(Json, { root: join(root, 'tables') })
  await ctx.plugin(Domain, { backend: 'json' })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Persistence, { root: join(root, 'logs') })
  await ctx.plugin(LocalQuery)
  await ctx.plugin(Workspace)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(Subagents)
  ctx.baseUrl = new URL('../', import.meta.url).href
  await ctx.plugin(Loader)
  await ctx.plugin(AgentPresets, { default: 'ordinary' })
  await ctx.plugin(AgentPreset, { id: 'ordinary', plugins: [] })
  await ctx.plugin(DefaultModel, { provider: 'offline', model: 'offline' })
  ctx.llm.registerAdapter(['offline'], model)
  await ctx.plugin(Attachments, { dshHome: root })
  await ctx.plugin(TextUploads)
  await ctx.plugin(Registry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(Gateway)
  await ctx.plugin(SessionController)
  await ctx.plugin(ModelController)
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
  await ctx.plugin(RoleTeam, { roleStoreDir: join(root, 'roles'), checkUpdates: false })
}

const seats = ['chief', 'manager', 'worker'] as const
type Seat = typeof seats[number]
const tags = { chief: 'team-leader-policy', manager: 'group-supervisor-policy', worker: 'team-member-policy' }
const textOf = (m: GenerateOptions['messages'][number]) => typeof m.content === 'string'
  ? m.content : m.content.map(b => b.type === 'text' ? b.text : '').join('\n')

it.each(['zh', 'en'] as const)('captures %s federation policy boundaries at the adapter', { timeout: 30_000 }, async locale => {
  const root = await mkdtemp(join(tmpdir(), 'role-team-policy-'))
  const ctx = new Context()
  const model = new OfflineModel()
  const zh = locale === 'zh'
  const task = zh ? '按分工完成交付。' : 'Complete the assigned deliverable.'
  const qc = zh ? '质检职责：独立复核每份直属下属的结论并附证据。' :
    'Quality duty: independently review every direct report’s conclusion and attach evidence.'
  const single = zh ? '用户要求主管安排一次独立复核，由原负责人定案。' :
    'The user requires the supervisor to assign one independent review. The original owner decides.'
  const double = zh ? '同一成果必须由主管指派质量复核，再由总队长另行指派合规复核。两次复核均为必需，原负责人定案。' :
    'The supervisor must assign quality review and the team lead must separately assign compliance review of the same result. Both reviews are mandatory. The owner decides.'
  const gate = zh ? '本任务明确要求协作。主管必须先独立验收样件，再向下属派单，连可独立委派的工作也不得提前派发。' :
    'Collaboration is required. The supervisor must independently accept the sample before delegating anything, including independently delegable work.'
  const template = policyEditorTemplates.federated[locale]
  const records: object[] = []
  const review = zh ? '全程只指派一次，不逐层追加' : 'once across all levels'
  const first = zh ? '先把可独立委派的部分交给负责的直属下属' : 'first delegate independent parts to the responsible direct reports'
  const owner = zh ? '承接工作并掌握依据的人决定结果' : 'The assignee with the evidence decides'
  const priority = zh ? '用户最新直接指令始终优先' : 'The user’s latest direct instruction always takes precedence'
  const qaSummary = zh ? '负责下属结论的独立复核' : 'Independently review subordinate conclusions'
  const balanced = zh ? '按自由协作模式工作' : 'Collaborate freely'
  const leadOnly = zh ? '与用户对齐全局目标和验收口径' : 'Align with the user on team-wide goals'
  try {
    const cwd = join(root, 'project')
    await mkdir(cwd)
    await startHost(ctx, root, model)
    const host = ctx.roleTeam
    for (const role of [...seats, 'inspector']) {
      const value = role === 'inspector' ? qc : 'ROLE-' + role
      const text = serializeMarkdown({ id: role, name: role, summary: role === 'inspector' ? qaSummary : 'DUTY-' + role }, value)
      expect((await host.saveDocument({ roleId: role, text, expectedHash: null })).ok).toBe(true)
    }
    async function create(variant: string, inspect = false) {
      return host.createFederatedTeam({
        operationId: variant, workspaceCwd: cwd, title: variant, locale, leaderSeatId: variant + '-chief',
        seats: seats.map((seat, i) => ({
          seatId: variant + '-' + seat, displayName: seat, parentSeatId: i ? variant + '-' + seats[i - 1] : null,
          roleId: inspect && seat === 'manager' ? 'inspector' : seat,
        })),
      })
    }
    const team = await create('normal')
    const qa = await create('quality', true)
    const set = (policy: LeaderPolicy) => host.updateLeaderPolicy({ runId: team.run.runId, policy })
    async function requestFor(group: typeof team, seat: Seat, input: string) {
      const id = group.seats.find(s => s.displayName === seat)!.currentSessionId
      const resolved = await ctx.sessionController.resolveAgent(SessionId(id))
      if ('error' in resolved) throw resolved.error
      const { agent } = resolved
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] })
      agent.followup(message)
      await agent.whenIdle()
      // A title request or an automatic follow-up can share this session. Correlate the
      // conversational request with the actual triggering input, even for repeated text.
      const requests = model.requests.filter(r => r.sessionId === agent.id && r.purpose === undefined &&
        r.messages.findLast(m => m.role === 'user' && (m.source?.kind === 'user' || m.source?.kind === 'agent-message'))?.id === message.id)
      expect(requests).toHaveLength(1)
      return { request: requests[0], agent }
    }
    async function capture(group: typeof team, seat: Seat, phase: string, input = task) {
      const { request, agent } = await requestFor(group, seat, input)
      const texts = request.messages.map(textOf)
      const context = texts.join('\n')
      const messages = agent.session.ownEvents().filter(e => e.type === 'user/message')
      const notices = messages.filter(e => e.data.source.kind === 'team-policy')
        .map(e => e.data.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n'))
      const topology = messages.filter(e => e.data.source.kind === 'team-topology')
        .at(-1)!.data.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
      expect(context).toContain(topology)
      const latest = notices.at(-1)!
      expect(latest).toContain('<' + tags[seat])
      expect(context).toContain(latest)
      expect(texts).toContain(input)
      const policyHistory = texts.flatMap(t => [...t.matchAll(/<(?:team-leader|group-supervisor|team-member)-policy mode="(\w+)">/g)].map(m => m[1]))
      const tools = (request.tools ?? []).map(t => t.name).sort()
      expect(tools.includes('update_team_charter')).toBe(seat === 'chief')
      expect(tools.includes('update_scoped_brief')).toBe(seat !== 'worker')
      expect(latest).toContain(owner)
      expect(latest).toContain(zh ? '逐级上报请共同上级协调' : 'up the chain to the common supervisor')
      expect(latest.includes(zh ? '遗漏和隐含前提' : 'omissions and hidden assumptions')).toBe(seat !== 'chief')
      expect(latest.includes(zh ? '验证并反馈' : 'verify and report back')).toBe(seat !== 'chief')
      expect(latest.includes(zh ? '自主选择探索方向、工具和验证步骤' : 'choose their own lines of inquiry, tools and verification steps')).toBe(seat !== 'worker')
      expect(latest.includes(zh ? '交叉核对本组汇总' : 'evidence in your group’s synthesis')).toBe(seat === 'manager')
      expect(latest.includes(zh ? '补齐缺口或限定结论' : 'Close gaps or qualify the conclusion')).toBe(seat === 'chief')
      expect(latest).toContain(priority)
      expect(latest).not.toContain(review)
      expect(latest).not.toContain(first)
      if (seat !== 'worker') {
        expect(latest).toContain(zh ? '本条替代此前的管理席协作策略' : 'This policy replaces earlier management policies')
        expect(latest).toContain(zh ? '按指定职责、顺序和次数复核' : 'Honor specified review duties, order and count')
        expect(latest).toContain(zh ? '未要求复核时，不主动复核' : 'Without a review requirement, do not initiate reviews')
        expect(latest).toContain(zh ? '角色职责和任务的明确要求' : 'your role and the task')
        if (seat === 'manager') {
          expect(latest).toContain(zh ? '明确要求的独立复核除外' : 'except for required independent reviews')
          expect(latest).toContain(zh ? '禁止把局部完成当作最终 report' : 'Never present partial progress as the final report')
        }
      }
      expect(context.includes(qc)).toBe(group === qa && seat === 'manager')
      expect(context.includes(qaSummary)).toBe(group === qa)
      if (group === qa && seat !== 'manager') expect(topology).toContain(qaSummary)
      const system = texts[0]
      const body = group !== qa || seat !== 'manager' ? 'ROLE-' + seat : qc
      expect(request.messages[0].role).toBe('system')
      expect(system).toContain(body)
      const result = { phase, seat, input, tools, body, topology, policyHistory, latest,
        firstInLatest: latest.includes(first), reviewLimitInLatest: latest.includes(review),
        gateVisible: context.includes(gate),
        doubleVisible: context.includes(double), singleVisible: context.includes(single) }
      records.push(result)
      return result
    }
    const defaults = new Map<Seat, string>()
    for (const seat of seats) {
      const r = await capture(team, seat, 'default')
      expect(r.policyHistory).toEqual(['delegate'])
      expect(r.latest.includes(leadOnly)).toBe(seat === 'chief')
      defaults.set(seat, r.latest)
    }
    for (const seat of seats) {
      const r = await capture(qa, seat, 'role-only')
      expect(r.latest).toBe(defaults.get(seat))
      expect(r.latest).not.toContain(qc)
    }
    const direct = await capture(qa, 'manager', 'direct-request', single)
    expect(direct.singleVisible).toBe(true)
    expect(direct.latest).toBe(defaults.get('manager'))

    for (const [phase, policy] of [
      ['one-review', { mode: 'custom', customText: single }],
      ['two-reviews', { mode: 'custom', customText: double }],
      ['accept-before-dispatch', { mode: 'custom', customText: gate }],
      ['balanced', { mode: 'balanced' }],
      ['back-to-default', { mode: 'delegate' }],
    ] as const) {
      expect((await set(policy)).leaderPolicy).toEqual(policy)
      for (const seat of seats) {
        const r = await capture(team, seat, phase)
        if (seat === 'worker') {
          expect(r.latest).toBe(defaults.get(seat))
          expect(r.policyHistory).toEqual(['delegate'])
          expect(r.doubleVisible || r.singleVisible || r.gateVisible).toBe(false)
          continue
        }
        expect(r.policyHistory.at(-1)).toBe(policy.mode)
        expect(r.latest.includes(single)).toBe(phase === 'one-review')
        expect(r.latest.includes(double)).toBe(phase === 'two-reviews')
        expect(r.latest.includes(gate)).toBe(phase === 'accept-before-dispatch')
        expect(r.latest.includes(balanced)).toBe(phase === 'balanced')
        if (phase === 'back-to-default') {
          expect(r.latest).toBe(defaults.get(seat))
          expect(r.policyHistory).toEqual(['delegate', 'custom', 'custom', 'custom', 'balanced', 'delegate'])
          expect(r.gateVisible && r.doubleVisible && r.singleVisible).toBe(true)
        }
        if (phase === 'balanced') {
          expect(r.latest).toContain(zh ? '仅在明确要求或确需协作时派发' : 'only when explicitly requested or collaboration is needed')
          expect(r.latest).not.toContain(zh ? '默认派发、等待、汇总' : 'By default, delegate, wait, consolidate')
          expect(r.latest).toContain(zh ? '简单问题直接答复' : 'Answer simple questions directly')
          expect(r.latest).not.toContain(zh ? '匹配专责' : 'matching specialty')
        }
      }
    }

    await expect(set({ mode: 'custom', customText: '  ' })).rejects.toThrow(/Custom policy/)
    await expect(set({ mode: 'custom', customText: 'x'.repeat(1201) })).rejects.toThrow(/1200/)
    for (const seat of seats) {
      const r = await capture(team, seat, 'invalid-update')
      expect(r.latest).toBe(defaults.get(seat))
    }

    expect(template.length).toBeLessThanOrEqual(1200)
    await set({ mode: 'custom', customText: template })
    for (const seat of seats) {
      const r = await capture(team, seat, 'editor-template')
      expect(r.latest.includes(template)).toBe(seat !== 'worker')
      expect(r.latest.includes(leadOnly)).toBe(seat === 'chief')
    }

    // Use a fresh group so the direct requests cannot match custom text from an earlier turn.
    const free = await create('free')
    await host.updateLeaderPolicy({ runId: free.run.runId, policy: { mode: 'balanced' } })
    for (const seat of seats) {
      const r = await capture(free, seat, 'balanced-direct-gate', gate)
      expect(r.gateVisible).toBe(true)
      expect(r.latest).not.toContain(gate)
      expect(r.latest.includes(balanced)).toBe(seat !== 'worker')
      const next = await capture(free, seat, 'balanced-direct-reviews', double)
      expect(next.doubleVisible).toBe(true)
      expect(next.latest).toBe(r.latest)
    }

    // A leader with no reports can also save a policy. Observe its effective scope separately.
    const solo = await host.createFederatedTeam({
      operationId: 'solo', title: 'Solo', workspaceCwd: cwd, locale, leaderSeatId: 'solo-chief',
      seats: [{ seatId: 'solo-chief', displayName: 'chief', parentSeatId: null, roleId: 'chief' }],
    })
    const saved = await host.updateLeaderPolicy({ runId: solo.run.runId, policy: { mode: 'custom', customText: gate } })
    expect(saved.leaderPolicy?.customText).toBe(gate)
    const { request } = await requestFor(solo, 'chief', task)
    const soloText = request.messages.map(textOf).join('\n')
    expect(soloText).toContain('ROLE-chief')
    expect(soloText).not.toContain(gate)
    expect(soloText).not.toContain('<team-leader-policy')
    const scopeHint = (zh ? zhCN : enUS).ui.policyFederatedScope
    expect(scopeHint).toContain(zh ? '仅对有直属下属' : 'who have direct reports')
    expect(scopeHint).toContain(zh ? '单人团队保留设置' : 'Solo teams retain the setting')
    records.push({ phase: 'solo', seat: 'chief', scopeHint, saved: saved.leaderPolicy, gateVisible: soloText.includes(gate),
      policyPresent: soloText.includes('<team-leader-policy'), tools: request.tools?.map(t => t.name).sort() })
    const dir = process.env.ML3_POLICY_EVIDENCE
    if (dir) await writeFile(join(dir, locale + '.json'), JSON.stringify({ locale, records }, null, 2) + '\n')
  } finally {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  }
})
