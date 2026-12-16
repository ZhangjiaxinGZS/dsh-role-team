import { z } from 'zod'
import { briefSource } from './briefs.js'
import { hash } from './index.js'

export const briefActorRole = z.enum(['leader', 'supervisor'])
export type BriefActorRole = z.infer<typeof briefActorRole>

export function resolveBriefAttribution(brief: { updatedBy: z.infer<typeof briefSource>; updatedByRole?: BriefActorRole },
  fallbackIsRoot = true): 'user' | BriefActorRole {
  if (brief.updatedBy === 'user') return 'user'
  return brief.updatedByRole ?? (fallbackIsRoot ? 'leader' : 'supervisor')
}

export const teamCharter = z.strictObject({
  runId: z.string().min(1), text: z.string(), hash, updatedAt: z.iso.datetime(),
  updatedBy: briefSource, revision: z.int().positive(),
  updatedBySeatId: z.string().min(1).optional(),
  updatedByRole: briefActorRole.optional(),
})
export type TeamCharter = z.infer<typeof teamCharter>
export type CharterCursor = { hash: string | null; revision: number | null }
export function planCharterDelivery(previous: CharterCursor | null, charter: TeamCharter | null, evicted = false) {
  const cursor: CharterCursor = { hash: charter?.hash ?? null, revision: charter?.revision ?? null }
  const changed = previous?.hash !== cursor.hash || previous?.revision !== cursor.revision
  let notice: 'load' | 'withdraw' | null = null
  if (charter && (changed || evicted)) notice = 'load'
  if (!charter && previous && (previous.hash !== null || evicted)) notice = 'withdraw'
  return { cursor, notice }
}

export const charterUpdateGuidance = {
  zh: '仅在面向用户的整体目标、全队红线或验收口径、主要阶段或方向、跨组关键决定实际变化时更新总纲。常规检查点或无实质变化时不要重写，不要把总纲当成每轮进度流水账。',
  en: 'Update the charter only for material changes to user-facing goals, team-wide constraints or acceptance criteria, phase or direction, or key cross-group decisions. Keep routine progress out.',
}
export const groupBriefUpdateGuidance = {
  zh: '仅在本组任务分工、归属边界、交付形式、交接规则或执行要求实际变化时更新小组简报。不要在每轮确认时重写简报。',
  en: 'Update only when group assignments, ownership, deliverable formats, handoffs, or requirements change. Skip routine confirmations.',
}
export const leadGroupBriefGuidance = {
  zh: '引用总纲，严禁复写其中的全局阶段、参数或红线。两层团队或简单任务没有独立的组内路径或交接细则时，只维护总纲，不要空壳双写。多分支或确有直属交接细则时，才按需写小组简报。',
  en: 'Refer to the charter for team-wide phases, parameters, and constraints without copying them. For a two-level team or simple task without distinct group paths or handoffs, maintain only the charter. Add a brief as needed for multiple branches or specific handoffs.',
}

export const supervisorGroupBriefGuidance = {
  zh: '直属下属看不到全队总纲。过滤无关全局信息，只把本组直接相关的红线、规格文件路径、验收口径与交接约定转成可执行要求写进小组简报，勿只写“见总纲”。',
  en: 'Your direct reports cannot see the charter. Translate only your group’s relevant constraints, spec file paths, acceptance criteria and handoffs into actionable instructions in the brief. Omit unrelated global details. Do not just write “see the charter”.',
}

export const charterWritingGuide = {
  zh: '团队总纲归属团队，由继任总队长自动继承。用 Markdown 短句分条，建议 150–300 字/词，上限 500。只写面向用户的整体目标、当前阶段或方向、全队红线与总验收口径、跨组关键决定。保留仍生效的目标与红线。严禁抄入单组实现细节、代码、函数或接口名、参数指标、检查清单或日志快照。' + charterUpdateGuidance.zh,
  en: 'The charter belongs to the team and passes automatically to the next team lead. Use short Markdown bullets, ideally 150–300 words or CJK characters, maximum 500. Cover only user-facing overall goals, the current phase or direction, team-wide constraints and acceptance criteria, and key cross-group decisions. Keep goals and constraints that still apply. Omit group implementation details, code, function or API names, parameters, metrics, checklists and logs. ' + charterUpdateGuidance.en,
}
export const groupBriefWritingGuide = {
  zh: '小组简报归属当前管理席位。用 Markdown 短句分条，建议 200–400 字/词，上限 800。写明直属分工、关键工作区路径或文档链接、交付与交接约定。严禁抄入长检查清单、参数表、函数名清单或临时进程 ID。' + groupBriefUpdateGuidance.zh + '总队长：' + leadGroupBriefGuidance.zh + '中层主管：' + supervisorGroupBriefGuidance.zh,
  en: 'The group brief belongs to the current managing seat. Use short Markdown bullets, ideally 200–400 words or CJK characters, maximum 800. Cover direct assignments, key workspace paths or document links, and deliverable and handoff agreements. Omit long checklists, parameter tables, lists of function names and temporary process IDs. ' + groupBriefUpdateGuidance.en + ' For the team lead: ' + leadGroupBriefGuidance.en + ' For group supervisors: ' + supervisorGroupBriefGuidance.en,
}
export const scopedBrief = z.strictObject({
  runId: z.string().min(1),
  briefId: z.string().min(1),
  ownerSeatId: z.string().min(1),
  bindingRevision: z.int().positive(),
  text: z.string(),
  hash,
  updatedAt: z.iso.datetime(),
  updatedBy: briefSource,
  updatedBySeatId: z.string().min(1).optional(),
  updatedByRole: briefActorRole.optional(),
  archived: z.boolean(),
})
export type ScopedBrief = z.infer<typeof scopedBrief>
export function briefTargetError(targetDirectChildCount: number, teamBusy: boolean) {
  if (!Number.isSafeInteger(targetDirectChildCount) || targetDirectChildCount < 1) return 'BRIEF_TARGET_MUST_HAVE_REPORTS'
  if (teamBusy !== false) return 'TEAM_BUSY_REORG_BLOCKED'
  return null
}
export type BriefSeat = { seatId: string; seatGeneration: number; parentSeatId: string | null }
export type BriefCursor = {
  seatGeneration: number
  parentSeatId: string | null
  briefId: string | null
  bindingRevision: number | null
  contentHash: string | null
  cleared: boolean
}

function sameBinding(a: BriefCursor, b: BriefCursor) {
  return a.seatGeneration === b.seatGeneration && a.parentSeatId === b.parentSeatId &&
    a.briefId === b.briefId && a.bindingRevision === b.bindingRevision
}
function sameCursor(a: BriefCursor, b: BriefCursor) {
  return sameBinding(a, b) && a.contentHash === b.contentHash && a.cleared === b.cleared
}

// Include the newly committed notice on the next pre-step. Replaying a compaction
// then cannot restore twice, even if multiple notices carried identical text.
export function wasBriefEvicted(cursor: BriefCursor | null, notices: readonly { seq: number; cursor: BriefCursor }[],
  shadowedSeqs: ReadonlySet<number>) {
  if (!cursor || !shadowedSeqs.size) return false
  const matching = notices.filter(notice => sameCursor(notice.cursor, cursor))
  return matching.length > 0 && matching.every(notice => shadowedSeqs.has(notice.seq))
}

export type BriefNotice = { kind: 'withdraw'; briefId: string | null } | { kind: 'load'; briefId: string; text: string }

export function planBriefDelivery(previous: BriefCursor | null,
  current: Pick<BriefSeat, 'seatGeneration' | 'parentSeatId'> & { brief: ScopedBrief | null },
  compactionEvicted = false): { cursor: BriefCursor; notices: BriefNotice[] } {
  const { parentSeatId, seatGeneration } = current
  const brief = current.brief?.ownerSeatId === parentSeatId && !current.brief.archived ? current.brief : null
  const cursor: BriefCursor = {
    parentSeatId, seatGeneration, briefId: brief?.briefId ?? null, bindingRevision: brief?.bindingRevision ?? null,
    contentHash: brief?.hash ?? null, cleared: !brief?.text,
  }
  const notices: BriefNotice[] = []
  if (previous && sameCursor(previous, cursor) && !compactionEvicted) return { cursor, notices }
  if (previous?.briefId != null && !sameBinding(previous, cursor)) {
    notices.push({ kind: 'withdraw', briefId: previous.briefId })
  }
  if (brief?.text) notices.push({ kind: 'load', briefId: brief.briefId, text: brief.text })
  else if (!notices.length && (brief || previous && (previous.parentSeatId !== parentSeatId || compactionEvicted))) {
    notices.push({ kind: 'withdraw', briefId: brief?.briefId ?? null })
  }
  return { cursor, notices }
}

export type BriefReminderKey = { seatId: string; generation: number; tenure: number; briefId: string }

// Feed committed human turns (one per turn) and deduplicated send_message calls.
// The host supplies the first eligible seq for each tenure when replaying a log.
export class BriefReminderTracker {
  private readonly positions = new Map<string, { seq: number; humans: number; dispatches: number }>()

  observe(key: BriefReminderKey, firstSeq: number, seq: number, event: 'human' | 'dispatch' | 'reviewed'): boolean {
    const id = JSON.stringify([key.seatId, key.generation, key.tenure, key.briefId])
    const pos = this.positions.get(id) ?? { seq: -1, humans: 0, dispatches: 0 }
    if (seq < firstSeq || seq <= pos.seq) return false
    pos.seq = seq
    if (event === 'human') pos.humans++
    if (event === 'dispatch') pos.dispatches++
    const due = pos.humans >= 6 || pos.dispatches >= 10
    if (due || event === 'reviewed') {
      pos.humans = 0
      pos.dispatches = 0
    }
    this.positions.set(id, pos)
    return due
  }
}
