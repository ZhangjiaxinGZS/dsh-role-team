import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { EventEmitter } from 'node:events'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { parse } from 'yaml'
import { z } from 'zod'
import { BRIEF_RAW_LIMIT, BRIEF_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'
import { hash, teamBrief, type BriefSaveResult, type TeamBrief } from '../../shared/index.js'
import { directory, readFileText, stageText } from '../role-store/files.js'
import { digest } from '../role-store/markdown.js'
import { generationKey } from '../storage/index.js'
import type { TeamRuntime } from './index.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-brief': {
      kind: 'team-brief'
      form: 'notice'
      summary: string
      briefHash: string | null
      updatedAt: string
      updatedBy: 'user' | 'leader'
    }
  }
}

export const briefContents = {
  zh: `团队简报是全队共用的白板速览。用 Markdown 短句分条，日常建议 300–500 字/词，硬上限 ${BRIEF_UNIT_LIMIT} 字/词。链接、路径、域名、邮箱和标点不计入。只写全局目标、团队共定的规矩与用户红线、已拍板的关键取舍、当前阶段、关键产物路径和待决项。细则已有工作区路径或文档链接时，只写一句结论并附路径或链接。严禁抄入检查清单、参数指标、接口或函数名、全量路由、临时进程或快照 ID。更新进度或清理过期项时，保留仍生效的目标、规矩与决定。`,
  en: `Use the shared brief as the team’s whiteboard. Write short Markdown bullets. Aim for 300–500 words or CJK characters, with a hard limit of ${BRIEF_UNIT_LIMIT}. Links, paths, domains, email addresses and punctuation do not count. Include only the overall goal, agreed rules and user constraints, settled trade-offs, current stage, key artifact paths and open questions. When details have a workspace path or document link, give a one-sentence conclusion and that reference. Never copy checklists, parameters or metrics, interface or function names, full route lists, or temporary process or snapshot IDs. When updating progress or removing stale items, keep goals, rules and decisions that still apply.`,
}

export function briefNotice(brief: TeamBrief | null, english: boolean) {
  const updatedAt = brief?.updatedAt ?? new Date().toISOString()
  const updatedBy = brief?.updatedBy ?? 'user'
  return createUserMessage({
    source: {
      kind: 'team-brief', form: 'notice', briefHash: brief?.hash ?? null,
      summary: boundContextSummary(english ? 'Team brief loaded' : '已载入团队简报'),
      updatedAt, updatedBy,
    },
    content: [{ type: 'text', text: [
      `<team-brief-update updated_at="${updatedAt}" updated_by="${updatedBy}">`,
      english ? 'Note: The user’s latest direct instruction always overrides this brief.' : '说明：用户最新直接指令的优先级始终高于本简报。',
      brief?.text ?? (english ? 'The shared brief was cleared. Discard its previous constraints.' : '团队简报已清空，原简报中的约束已撤回。'), '</team-brief-update>',
    ].join('\n') }],
  })
}

export class TeamBriefs {
  readonly changes = new EventEmitter<{ changed: [runId: string] }>()

  constructor(private readonly team: TeamRuntime) {}

  private async dir(runId: string, create = false) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) throw new Error('Invalid team identifier')
    const root = join(dirname(this.team.roles.root), 'teams')
    const path = join(root, runId)
    return await directory(root, create) && await directory(path, create) ? path : null
  }

  async read(runId: string): Promise<TeamBrief | null> {
    const dir = await this.dir(runId)
    const file = dir && await readFileText(join(dir, 'brief.md'))
    if (!file) return null
    const header = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(file.text)
    if (!header || header.index !== 0) throw new Error('Invalid team brief frontmatter')
    return teamBrief.parse({ ...parse(header[1]), hash: file.hash, text: file.text.slice(header[0].length) })
  }

  private async locked<T>(dir: string, work: () => Promise<T>) {
    // The lock lives beside the directory, so deleting an archived team cannot unlink a held lock.
    const release = await lockfile.lock(dir, { retries: { retries: 40, minTimeout: 10, maxTimeout: 200 } })
    try { return await work() } finally { await release() }
  }

  async remove(runId: string) {
    const dir = await this.dir(runId)
    if (dir) await this.locked(dir, () => rm(dir, { recursive: true, force: true }))
  }

  save(runId: string, text: string, expectedHash: string | null | undefined, updatedBy: TeamBrief['updatedBy']): Promise<BriefSaveResult> {
    return this.team.ordered('brief/' + runId, async () => {
      const run = this.team.active(runId)
      const dir = await this.dir(runId, true)
      if (!dir) throw new Error('Team brief directory is unavailable')
      return this.locked(dir, async (): Promise<BriefSaveResult> => {
        const result = await this.publish(dir, runId, text, expectedHash, updatedBy)
        if (result.ok) {
          const seat = this.team.seat(run.leaderSeatId)
          const sid = run.rootSessionId as SessionId
          // A cold leader has no in-flight events. Saving its brief need not open its transcript.
          const briefProgressReset = { at: new Date().toISOString(), fromSeq: this.team.native.ctx.get('agents')?.get(sid)?.session.seq }
          const seen = updatedBy === 'leader' && result.brief ? { seenBriefHash: result.brief.hash } : {}
          await this.team.ordered('seen/' + run.rootSessionId, () => this.team.index.generations.update(
            generationKey(seat.seatId, seat.currentGeneration), g => ({ ...g, ...seen, briefProgressReset }),
          ))
        }
        return result
      })
    })
  }

  private notifyRunning(runId: string, brief: TeamBrief | null) {
    const { ctx } = this.team.native
    this.changes.emit('changed', runId)
    const agents = ctx.get('agents')
    if (!agents) return
    const { run, seats } = this.team.getTeam(runId)
    for (const seat of seats) {
      if (seat.status !== 'active' || seat.joining || seat.removing || (brief?.updatedBy === 'leader' && seat.seatId === run.leaderSeatId)) continue
      const agent = agents.get(seat.currentSessionId as SessionId)
      if (agent?.status !== 'running' || agent.inbox.nextStep.some(message => message.source.kind === 'team-brief')) continue
      // Keep an open turn alive for the new brief. Pre-step resolves the newest committed revision.
      try {
        agent.inject(briefNotice(brief, run.locale === 'en'))
      } catch (error) {
        // The brief is already durable. A seat closing during delivery reads it on its next step.
        ctx.logger.warn('Could not deliver the updated brief to ' + seat.currentSessionId + ': ' + String(error))
      }
    }
  }

  private async publish(dir: string, runId: string, text: string, expectedHash: string | null | undefined,
    updatedBy: TeamBrief['updatedBy']): Promise<BriefSaveResult> {
    const current = await this.read(runId)
    if (expectedHash !== undefined && expectedHash !== (current?.hash ?? null))
      return { ok: false, code: 'conflict', current }
    if (text.length > BRIEF_RAW_LIMIT) throw new Error(`Team brief exceeds ${BRIEF_RAW_LIMIT} raw characters. Link to long logs and summarize the outcome in one sentence.`)
    const units = countBriefUnits(text)
    if (units > BRIEF_UNIT_LIMIT) throw new Error(`Team brief exceeds ${BRIEF_UNIT_LIMIT} words or CJK characters (got ${units}). Keep the conclusion, link to the detailed workspace files, and keep goals, rules and decisions that still apply.`)
    if (updatedBy === 'leader') {
      text = text.trim()
      if (!text) throw new Error('Team brief cannot be blank')
    }
    if (!text.trim()) {
      if (current) {
        await rm(join(dir, 'brief.md'))
        this.notifyRunning(runId, null)
      }
      return { ok: true, brief: null }
    }
    if (current && current.text === text) return { ok: true, brief: current }
    const updatedAt = new Date().toISOString()
    const body = `---\nupdatedAt: "${updatedAt}"\nupdatedBy: "${updatedBy}"\n---\n${text}`
    const stage = await stageText(join(dir, 'brief.md'), body)
    try { await stage.commit(false) } finally { await stage.discard() }
    const brief = { text, hash: digest(body), updatedAt, updatedBy }
    this.notifyRunning(runId, brief)
    return { ok: true, brief }
  }

  install(agent: Agent, runId: string, isLeader: boolean, scope: Context, locale: 'zh' | 'en') {
    const output = { schema: { type: 'string' as const }, render: (_: unknown, value: string) => [{ type: 'text' as const, text: value }] }
    scope.tools.register({
      name: 'read_team_brief', description: 'Read the current shared team brief and revision hash.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, output,
      execute: async (_, exec) => {
        this.team.active(runId)
        if (exec.agent !== agent) throw new Error('Team brief is session scoped')
        const brief = await this.read(runId)
        return JSON.stringify(brief ? { exists: true, ...brief } : { exists: false, text: '', hash: null, updatedAt: null, updatedBy: null })
      },
    })
    if (!isLeader) return
    scope.tools.register({
      name: 'update_team_brief', description: locale === 'en' ? 'Update this team’s shared brief. ' + briefContents.en : '更新团队共享简报。' + briefContents.zh,
      parameters: { type: 'object', properties: {
        text: { type: 'string', description: locale === 'en' ? 'Concise Markdown brief.' : '简短 Markdown 简报。' },
        expectedHash: { type: 'string', description: 'Optional SHA-256 hash from the last read_team_brief call for conflict detection. Omit to update the latest revision.' },
      }, required: ['text'], additionalProperties: false }, output,
      execute: async (args, exec) => {
        if (exec.agent !== agent || this.team.active(runId).rootSessionId !== agent.id)
          throw new Error('Only the team leader can update the team brief')
        const input = z.strictObject({ text: z.string(), expectedHash: hash.optional() }).parse(args)
        return JSON.stringify(await this.save(runId, input.text, input.expectedHash, 'leader'))
      },
    })
  }
}
