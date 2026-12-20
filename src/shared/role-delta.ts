import { createHash } from 'node:crypto'
import { structuredPatch } from 'diff'

export type RoleDeltaLocale = 'zh' | 'en'

export interface RoleDeltaRole {
  meta: { name: string; summary?: string }
  body: string
}

export interface RoleDeltaMemory {
  meta: { id: string; title: string; when?: string; load?: 'always' | 'on_demand' }
  body: string
}

export interface RoleDeltaSnapshot {
  publishedRevision: number
  role: RoleDeltaRole
  memories: readonly RoleDeltaMemory[]
}

export interface RoleContentFingerprint {
  roleHash: string
  memoryHashes: Record<string, string>
}

export interface ComputeRoleDeltaOptions {
  locale: RoleDeltaLocale
  /** Skill names (e.g. `role-exp-foo`) previously read or inlined in this session. */
  readSkillNames?: ReadonlySet<string>
  maxCardChars?: number
  maxTotalInlineChars?: number
  previewChars?: number
}

export interface RoleDeltaResult {
  changed: boolean
  revision: number
  roleChanged: boolean
  roleHash: string
  memoryHashes: Record<string, string>
  addedMemories: string[]
  updatedMemories: string[]
  removedMemories: string[]
  invalidated: string[]
  inlined: string[]
  previewed: string[]
  text: string
}

export const DEFAULT_MAX_INLINE_CARD_CHARS = 3_000
export const DEFAULT_MAX_INLINE_TOTAL_CHARS = 8_000
export const DEFAULT_PREVIEW_CHARS = 400

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function roleExperienceSkillName(id: string): string {
  const slug = id.replace(/[-_]+/g, '-').replace(/-$/, '')
  const suffix = slug === id ? '' : '-' + createHash('sha256').update(id).digest('hex').slice(0, 10)
  return 'role-exp-' + slug + suffix
}

export function roleContentHash(role: RoleDeltaRole): string {
  return sha256([role.meta.name, role.meta.summary ?? '', role.body])
}

export function memoryContentHash(memory: RoleDeltaMemory): string {
  return sha256([memory.meta.title, memory.meta.when ?? '', memory.body])
}

export function snapshotContentFingerprint(snapshot: Pick<RoleDeltaSnapshot, 'role' | 'memories'>): RoleContentFingerprint {
  const memoryHashes: Record<string, string> = {}
  const sorted = [...snapshot.memories].sort((a, b) => (a.meta.id < b.meta.id ? -1 : Number(a.meta.id > b.meta.id)))
  for (const memory of sorted) memoryHashes[memory.meta.id] = memoryContentHash(memory)
  return {
    roleHash: roleContentHash(snapshot.role),
    memoryHashes,
  }
}

export function sameContentFingerprint(a: RoleContentFingerprint, b: RoleContentFingerprint): boolean {
  if (a.roleHash !== b.roleHash) return false
  const aKeys = Object.keys(a.memoryHashes)
  const bKeys = Object.keys(b.memoryHashes)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) if (a.memoryHashes[key] !== b.memoryHashes[key]) return false
  return true
}

function matchingReadNames(id: string, readSkillNames?: ReadonlySet<string>): string[] {
  if (!readSkillNames?.size) return []
  const base = roleExperienceSkillName(id)
  const matches: string[] = []
  if (readSkillNames.has(base)) matches.push(base)
  const prefix = base + '-'
  for (const name of readSkillNames) {
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) matches.push(name)
  }
  return matches
}

function charLength(text: string): number {
  return [...text].length
}

function sliceChars(text: string, maxChars: number): string {
  const chars = [...text]
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('') + '...'
}

function renderRoleSection(previous: RoleDeltaRole, latest: RoleDeltaRole, locale: RoleDeltaLocale): string {
  const en = locale === 'en'
  const lines: string[] = [
    en
      ? 'Role profile updated (supersedes the earlier role profile in this generation):'
      : '角色设定已更新（覆盖本代更早的旧人设，后续执行严格以新版为准）：',
  ]
  if (previous.meta.name !== latest.meta.name) {
    lines.push(en
      ? `- Name: ${previous.meta.name} -> ${latest.meta.name}`
      : `- 名称：${previous.meta.name} -> ${latest.meta.name}`)
  }
  const prevSummary = previous.meta.summary ?? ''
  const nextSummary = latest.meta.summary ?? ''
  if (prevSummary !== nextSummary) {
    lines.push(en
      ? `- Summary: ${prevSummary || '(none)'} -> ${nextSummary || '(none)'}`
      : `- 简介：${prevSummary || '（无）'} -> ${nextSummary || '（无）'}`)
  }
  if (previous.body !== latest.body) {
    const patch = structuredPatch('role.md', 'role.md', previous.body, latest.body, '', '', { context: 1 })
    const hunkText = patch.hunks
      .map(h => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join('\n')}`)
      .join('\n')
    const changedLines = patch.hunks.reduce(
      (sum, h) => sum + h.lines.filter(line => line.startsWith('+') || line.startsWith('-')).length,
      0,
    )
    const oldLineCount = previous.body ? previous.body.split(/\r?\n/).length : 0
    const newLineCount = latest.body ? latest.body.split(/\r?\n/).length : 0
    const maxLineCount = Math.max(1, oldLineCount, newLineCount)
    const useFullReplacement =
      !previous.body.trim() ||
      (changedLines / maxLineCount >= 0.7 && hunkText.length >= latest.body.length * 0.9) ||
      (patch.hunks.length > 6 && hunkText.length >= latest.body.length)
    if (useFullReplacement) {
      lines.push(
        en
          ? 'Updated core role body (replaces earlier role.md body in full):'
          : '新版核心正文（完整替换本代旧版 role.md 正文）：',
        latest.body,
      )
    } else if (hunkText) {
      lines.push('```diff', hunkText, '```')
    }
  }
  return lines.join('\n')
}

export function computeRoleDelta(
  previous: RoleDeltaSnapshot,
  latest: RoleDeltaSnapshot,
  options: ComputeRoleDeltaOptions,
): RoleDeltaResult {
  const {
    locale,
    readSkillNames,
    maxCardChars = DEFAULT_MAX_INLINE_CARD_CHARS,
    maxTotalInlineChars = DEFAULT_MAX_INLINE_TOTAL_CHARS,
    previewChars = DEFAULT_PREVIEW_CHARS,
  } = options
  const prevFp = snapshotContentFingerprint(previous)
  const nextFp = snapshotContentFingerprint(latest)
  const roleChanged = prevFp.roleHash !== nextFp.roleHash

  const prevById = new Map(previous.memories.map(m => [m.meta.id, m]))
  const nextById = new Map(latest.memories.map(m => [m.meta.id, m]))

  const added: RoleDeltaMemory[] = []
  const updated: RoleDeltaMemory[] = []
  const removed: RoleDeltaMemory[] = []

  const sortedNextIds = [...nextById.keys()].sort()
  for (const id of sortedNextIds) {
    const nextMem = nextById.get(id)!
    const prevHash = prevFp.memoryHashes[id]
    if (prevHash === undefined) added.push(nextMem)
    else if (prevHash !== nextFp.memoryHashes[id]) updated.push(nextMem)
  }
  const sortedPrevIds = [...prevById.keys()].sort()
  for (const id of sortedPrevIds) {
    if (!nextById.has(id)) removed.push(prevById.get(id)!)
  }

  if (!roleChanged && !added.length && !updated.length && !removed.length) {
    return {
      changed: false,
      revision: latest.publishedRevision,
      roleChanged: false,
      roleHash: nextFp.roleHash,
      memoryHashes: nextFp.memoryHashes,
      addedMemories: [],
      updatedMemories: [],
      removedMemories: [],
      invalidated: [],
      inlined: [],
      previewed: [],
      text: '',
    }
  }

  const invalidatedSet = new Set<string>()
  const invalidatedIds = new Set<string>()
  for (const mem of [...updated, ...removed]) {
    const matches = matchingReadNames(mem.meta.id, readSkillNames)
    if (matches.length) {
      invalidatedIds.add(mem.meta.id)
      for (const name of matches) invalidatedSet.add(name)
    }
  }
  const invalidated = [...invalidatedSet].sort()

  // Priority 1: updated cards previously read in this session; Priority 2: remaining updated & added cards.
  const orderedCards: Array<{ kind: 'updated' | 'added'; memory: RoleDeltaMemory }> = [
    ...updated.filter(m => invalidatedIds.has(m.meta.id)).map(memory => ({ kind: 'updated' as const, memory })),
    ...updated.filter(m => !invalidatedIds.has(m.meta.id)).map(memory => ({ kind: 'updated' as const, memory })),
    ...added.map(memory => ({ kind: 'added' as const, memory })),
  ]

  const en = locale === 'en'
  const inlined: string[] = []
  const previewed: string[] = []
  const cardBlocks: string[] = []
  let inlinedTotal = 0

  for (const { kind, memory } of orderedCards) {
    const skill = roleExperienceSkillName(memory.meta.id)
    const tag = kind === 'updated'
      ? (en ? `[Updated r${latest.publishedRevision}]` : `[已更新 r${latest.publishedRevision}]`)
      : (en ? `[New r${latest.publishedRevision}]` : `[新增 r${latest.publishedRevision}]`)
    const header = `${tag} ${skill} — ${memory.meta.title}` + (memory.meta.when
      ? (en ? `\nWhen to use: ${memory.meta.when}` : `\n适用场景：${memory.meta.when}`)
      : '')
    const bodyChars = charLength(memory.body)
    if (bodyChars <= maxCardChars && inlinedTotal + bodyChars <= maxTotalInlineChars) {
      inlinedTotal += bodyChars
      inlined.push(skill)
      cardBlocks.push(`${header}\n${memory.body}`)
    } else {
      previewed.push(skill)
      const preview = sliceChars(memory.body, previewChars)
      const directive = en
        ? `Mandatory: this card exceeds inline budget. Call skill("${skill}") to read the full latest text before acting on it.`
        : `必读提示：该经验卡超出内联预算，涉及此场景时必须先调用 skill("${skill}") 读取最新全文后再执行。`
      cardBlocks.push(`${header}\n${en ? 'Core preview:' : '核心预览：'}\n${preview}\n${directive}`)
    }
  }

  const sections: string[] = []
  if (invalidated.length) {
    sections.push(
      en
        ? `RED LINE: Previously read ${invalidated.join(', ')} are obsolete and invalidated. Do NOT follow their old text.`
        : `红线声明：此前读过的 ${invalidated.join('、')} 已过期作废，严禁沿用旧文。`,
    )
  }
  if (roleChanged) sections.push(renderRoleSection(previous.role, latest.role, locale))
  if (cardBlocks.length) {
    sections.push(
      (en ? 'Role experience updates:' : '角色经验更新：') + '\n' + cardBlocks.join('\n\n'),
    )
  }
  if (removed.length) {
    const list = removed.map(m => `- ${roleExperienceSkillName(m.meta.id)} (${m.meta.title})`).join('\n')
    sections.push(
      (en
        ? 'Removed role experiences (no longer apply; do not follow):'
        : '已移除的角色经验（已失效，勿再沿用）：') + '\n' + list,
    )
  }

  const text = `<role-upgrade-delta revision="r${latest.publishedRevision}">\n${sections.join('\n\n')}\n</role-upgrade-delta>`

  return {
    changed: true,
    revision: latest.publishedRevision,
    roleChanged,
    roleHash: nextFp.roleHash,
    memoryHashes: nextFp.memoryHashes,
    addedMemories: added.map(m => m.meta.id),
    updatedMemories: updated.map(m => m.meta.id),
    removedMemories: removed.map(m => m.meta.id),
    invalidated,
    inlined,
    previewed,
    text,
  }
}
