import { z } from 'zod'
import { briefSource } from './briefs.js'
import { hash } from './index.js'

export const briefActorRole = z.enum(['leader', 'supervisor'])
export type BriefActorRole = z.infer<typeof briefActorRole>

export type BriefSectionUpdate = {
  heading: string
  content: string
}

export type BriefSectionPatch = {
  setSections?: readonly BriefSectionUpdate[]
  removeSections?: readonly string[]
}

export type StandingRulesPatch = {
  standingRules?: string
  addRules?: readonly string[]
  removeRules?: readonly string[]
}

function normalizeRuleBody(raw: string): string {
  return raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim()
}

function parseRuleLines(raw: string | undefined): string[] {
  if (!raw?.trim()) return []
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(normalizeRuleBody)
    .filter(Boolean)
}

export function normalizeStandingRules(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  return trimmed
}

export function applyStandingRulesPatch(currentRules: string | undefined, patch: StandingRulesPatch): string {
  if (patch.standingRules !== undefined && !patch.addRules?.length && !patch.removeRules?.length) {
    return normalizeStandingRules(patch.standingRules)
  }
  const base = patch.standingRules !== undefined ? patch.standingRules : (currentRules ?? '')
  const rules = parseRuleLines(base)

  if (patch.removeRules?.length) {
    for (const rawTarget of patch.removeRules) {
      const target = normalizeRuleBody(rawTarget).toLowerCase()
      if (!target) continue
      const exactMatches = rules.filter(r => r.toLowerCase() === target)
      if (exactMatches.length) {
        for (let i = rules.length - 1; i >= 0; i--) {
          if (rules[i].toLowerCase() === target) rules.splice(i, 1)
        }
        continue
      }
      const partialIndices = rules
        .map((r, i) => (r.toLowerCase().includes(target) ? i : -1))
        .filter(i => i !== -1)
      if (partialIndices.length === 1) {
        rules.splice(partialIndices[0], 1)
      }
    }
  }

  if (patch.addRules?.length) {
    const existingKeys = new Set(rules.map(r => r.toLowerCase()))
    for (const rawRule of patch.addRules) {
      const body = normalizeRuleBody(rawRule)
      if (!body) continue
      const key = body.toLowerCase()
      if (existingKeys.has(key)) continue
      existingKeys.add(key)
      rules.push(body)
    }
  }

  return rules.map(r => `- ${r}`).join('\n')
}

export function mergeStandingRules(a: string | undefined, b: string | undefined): string {
  const first = parseRuleLines(a)
  const second = parseRuleLines(b)
  if (!first.length && !second.length) return ''
  return applyStandingRulesPatch(first.map(r => `- ${r}`).join('\n'), { addRules: second })
}

export function hasBriefContent(doc: { text?: string; standingRules?: string } | null | undefined): boolean {
  return Boolean(doc?.text?.trim() || doc?.standingRules?.trim())
}

export function formatBriefDocument(
  doc: { text: string; standingRules?: string },
  locale: 'zh' | 'en' = 'zh',
): string {
  const rules = doc.standingRules?.trim() ?? ''
  const body = doc.text.trim()
  if (!rules) return doc.text
  const en = locale === 'en'
  const rulesBlock = (en
    ? '[Standing Rules — persistent across iterations unless explicitly overridden]\n'
    : '【长期铁律（跨轮次持续生效，未获明确改口不得违反）】\n') + rules
  if (!body) return rulesBlock
  const focusBlock = (en
    ? '[Current Focus & Shared Context]\n'
    : '【当前焦点与共享资料】\n') + doc.text
  return rulesBlock + '\n\n' + focusBlock
}

type MarkdownSection = {
  level: string
  heading: string
  content: string
}

function normalizeHeadingKey(raw: string): string {
  return raw.replace(/^#{1,6}\s*/, '').trim().toLowerCase()
}

function cleanHeadingTitle(raw: string): string {
  return raw.replace(/^#{1,6}\s*/, '').trim()
}

function parseMarkdownSections(text: string): { preamble: string; sections: MarkdownSection[] } {
  const trimmed = text.trim()
  if (!trimmed) return { preamble: '', sections: [] }
  const lines = trimmed.split(/\r?\n/)
  const preambleLines: string[] = []
  const sections: MarkdownSection[] = []
  let current: { level: string; heading: string; lines: string[] } | null = null
  let inFence = false

  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      if (current) current.lines.push(line)
      else preambleLines.push(line)
      continue
    }
    const match = !inFence ? /^(#{2,3})\s+(.+?)\s*$/.exec(line) : null
    if (match) {
      if (current) {
        sections.push({
          level: current.level,
          heading: current.heading,
          content: current.lines.join('\n').trim(),
        })
      }
      current = { level: match[1], heading: match[2].trim(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else {
      preambleLines.push(line)
    }
  }
  if (current) {
    sections.push({
      level: current.level,
      heading: current.heading,
      content: current.lines.join('\n').trim(),
    })
  }
  return { preamble: preambleLines.join('\n').trim(), sections }
}

export function applyMarkdownSectionPatch(currentText: string, patch: BriefSectionPatch): string {
  const { preamble, sections } = parseMarkdownSections(currentText)
  const removeKeys = new Set((patch.removeSections ?? []).map(normalizeHeadingKey).filter(Boolean))
  const next = sections.filter(s => !removeKeys.has(normalizeHeadingKey(s.heading)))

  for (const item of patch.setSections ?? []) {
    const heading = cleanHeadingTitle(item.heading)
    if (!heading) continue
    const key = normalizeHeadingKey(heading)
    const content = item.content.trim()
    const index = next.findIndex(s => normalizeHeadingKey(s.heading) === key)
    if (!content) {
      if (index !== -1) next.splice(index, 1)
      continue
    }
    if (index !== -1) {
      next[index] = { ...next[index], heading, content }
    } else {
      next.push({ level: '###', heading, content })
    }
  }

  const blocks: string[] = []
  if (preamble) blocks.push(preamble)
  for (const section of next) {
    blocks.push(section.content ? `${section.level} ${section.heading}\n${section.content}` : `${section.level} ${section.heading}`)
  }
  return blocks.join('\n\n').trim()
}

export function formatMarkdownDelta(
  previousText: string | undefined,
  currentText: string,
  locale: 'zh' | 'en' = 'zh',
  previousRules?: string,
  currentRules?: string,
): string | null {
  const en = locale === 'en'
  const lines: string[] = []
  const prevRuleLines = parseRuleLines(previousRules)
  const currRuleLines = parseRuleLines(currentRules)
  const prevRuleSet = new Set(prevRuleLines.map(r => r.toLowerCase()))
  const currRuleSet = new Set(currRuleLines.map(r => r.toLowerCase()))
  for (const r of currRuleLines) {
    if (!prevRuleSet.has(r.toLowerCase())) {
      lines.push(en ? `- Added standing rule: ${r}` : `- 新增长期铁律：${r}`)
    }
  }
  for (const r of prevRuleLines) {
    if (!currRuleSet.has(r.toLowerCase())) {
      lines.push(en ? `- Removed standing rule: ${r}` : `- 移除长期铁律：${r}`)
    }
  }
  if (previousText?.trim() && previousText.trim() !== currentText.trim()) {
    const prev = parseMarkdownSections(previousText)
    const curr = parseMarkdownSections(currentText)
    if (prev.preamble !== curr.preamble) {
      lines.push(en ? '- Overview updated' : '- 开头概要已更新')
    }
    const prevMap = new Map(prev.sections.map(s => [normalizeHeadingKey(s.heading), s]))
    const currMap = new Map(curr.sections.map(s => [normalizeHeadingKey(s.heading), s]))

    for (const s of curr.sections) {
      const key = normalizeHeadingKey(s.heading)
      const old = prevMap.get(key)
      if (!old) lines.push(en ? `- Added section "${s.heading}"` : `- 新增小节「${s.heading}」`)
      else if (old.content !== s.content) lines.push(en ? `- Updated section "${s.heading}"` : `- 更新小节「${s.heading}」`)
    }
    for (const s of prev.sections) {
      const key = normalizeHeadingKey(s.heading)
      if (!currMap.has(key)) lines.push(en ? `- Removed section "${s.heading}"` : `- 移除小节「${s.heading}」`)
    }
  } else if (!previousText?.trim() && currentText.trim() && lines.length) {
    lines.push(en ? '- Current focus added' : '- 已补充当前焦点')
  }
  if (!lines.length) return null
  return (en ? 'Charter changes since your last view:\n' : '本次团队总纲变更摘要：\n') + lines.join('\n')
}

export function resolveBriefAttribution(brief: { updatedBy: z.infer<typeof briefSource>; updatedByRole?: BriefActorRole },
  fallbackIsRoot = true): 'user' | BriefActorRole {
  if (brief.updatedBy === 'user') return 'user'
  return brief.updatedByRole ?? (fallbackIsRoot ? 'leader' : 'supervisor')
}

export const teamCharter = z.strictObject({
  runId: z.string().min(1), text: z.string(), standingRules: z.string().optional(),
  hash, updatedAt: z.iso.datetime(),
  updatedBy: briefSource, revision: z.int().positive(),
  updatedBySeatId: z.string().min(1).optional(),
  updatedByRole: briefActorRole.optional(),
})
export type TeamCharter = z.infer<typeof teamCharter>
export type CharterCursor = { hash: string | null; revision: number | null }
export function planCharterDelivery(previous: CharterCursor | null, charter: TeamCharter | null, evicted = false) {
  const active = hasBriefContent(charter) ? charter : null
  const cursor: CharterCursor = { hash: active?.hash ?? null, revision: active?.revision ?? null }
  const changed = previous?.hash !== cursor.hash || previous?.revision !== cursor.revision
  let notice: 'load' | 'withdraw' | null = null
  if (active && (changed || evicted)) notice = 'load'
  if (!active && previous && (previous.hash !== null || evicted)) notice = 'withdraw'
  return { cursor, notice }
}

export const charterUpdateGuidance = {
  zh: '白板分两层且互不覆盖：1）长期铁律（addRules / removeRules / standingRules，上限 400 字）：只记跨轮次绝不能破的规矩、验收底线与全队红线，改当前焦点时自动保留不被刷掉；2）当前焦点（text 或 setSections / removeSections，上限 900 字）：仅在阶段焦点或不做项、各组分工与共享资料变化时更新，严禁写成进度流水账。',
  en: 'This whiteboard has two independent layers that never erase each other: (1) Standing rules (addRules/removeRules/standingRules, max 400 words): durable cross-iteration invariants, acceptance gates, and hard boundaries—preserved automatically when updating focus; (2) Current focus (text or setSections/removeSections, max 900 words): update when phase focus/non-goals, group ownership, or shared paths change. Never write past-tense progress logs.',
}
export const groupBriefUpdateGuidance = {
  zh: '白板分两层且互不覆盖：1）本组长期铁律（addRules / removeRules / standingRules，上限 400 字）：只记本组跨轮次必须守住的规范、验收标准与避坑底线，改本轮焦点时自动保留；2）本组当前焦点（text 或 setSections / removeSections，上限 800 字）：仅在本组焦点与不做项、统一口径或共用资料变化时更新，严禁写成进度流水账。',
  en: 'This group whiteboard has two independent layers that never erase each other: (1) Group standing rules (addRules/removeRules/standingRules, max 400 words): cross-iteration quality rules, acceptance gates, and guardrails—preserved automatically when updating focus; (2) Current focus (text or setSections/removeSections, max 800 words): update when group focus/non-goals, settled approach, or shared paths change. Never write past-tense progress logs.',
}

export const supervisorGroupBriefGuidance = {
  zh: '直属下属看不到全队总纲。过滤跨组管理或无关全局噪音，只把本组直接相关的长期铁律、焦点、已定口径、验收标准与共用文件路径消化翻译后写进小组简报，勿只写“见总纲”。',
  en: 'Your direct reports cannot see the team charter. Filter out unrelated cross-group noise and translate only your group’s standing rules, focus, settled decisions, acceptance criteria, and shared file paths into the group brief. Do not just write “see the charter”.',
}

export const charterWritingGuide = {
  zh: '团队总纲归属整个团队、换总队长自动继承（严格仅总队长与顶层直属下属 1 跳可见）。这是总队长面向直属成员的唯一对齐白板。' + charterUpdateGuidance.zh,
  en: 'The team charter belongs to the team and survives leader handovers (visible 1-hop to the team lead and direct reports only). It is the team lead’s sole alignment whiteboard for direct reports. ' + charterUpdateGuidance.en,
}
export const groupBriefWritingGuide = {
  zh: '小组简报归属当前中层主管席位（严格仅本主管与直属下属 1 跳可见）。' + groupBriefUpdateGuidance.zh + ' ' + supervisorGroupBriefGuidance.zh,
  en: 'The group brief belongs to this group supervisor seat (visible 1-hop to this supervisor and direct reports only). ' + groupBriefUpdateGuidance.en + ' ' + supervisorGroupBriefGuidance.en,
}
export const scopedBrief = z.strictObject({
  runId: z.string().min(1),
  briefId: z.string().min(1),
  ownerSeatId: z.string().min(1),
  bindingRevision: z.int().positive(),
  text: z.string(),
  standingRules: z.string().optional(),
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

export type BriefNotice = { kind: 'withdraw'; briefId: string | null } | { kind: 'load'; briefId: string; text: string; standingRules?: string }

export function planBriefDelivery(previous: BriefCursor | null,
  current: Pick<BriefSeat, 'seatGeneration' | 'parentSeatId'> & { brief: ScopedBrief | null },
  compactionEvicted = false): { cursor: BriefCursor; notices: BriefNotice[] } {
  const { parentSeatId, seatGeneration } = current
  const brief = current.brief?.ownerSeatId === parentSeatId && !current.brief.archived ? current.brief : null
  const active = hasBriefContent(brief)
  const cursor: BriefCursor = {
    parentSeatId, seatGeneration, briefId: brief?.briefId ?? null, bindingRevision: brief?.bindingRevision ?? null,
    contentHash: brief?.hash ?? null, cleared: !active,
  }
  const notices: BriefNotice[] = []
  if (previous && sameCursor(previous, cursor) && !compactionEvicted) return { cursor, notices }
  if (previous?.briefId != null && !sameBinding(previous, cursor)) {
    notices.push({ kind: 'withdraw', briefId: previous.briefId })
  }
  if (brief && active) {
    notices.push({
      kind: 'load',
      briefId: brief.briefId,
      text: brief.text,
      ...(brief.standingRules?.trim() && { standingRules: brief.standingRules }),
    })
  } else if (!notices.length && (brief || previous && (previous.parentSeatId !== parentSeatId || compactionEvicted))) {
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
