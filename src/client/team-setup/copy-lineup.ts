/**
 * [INPUT]: 依赖 ../../shared/index.js 的 LeaderPolicy/ModelChoice，依赖 ../ui.js 的 Seat/Team
 * [OUTPUT]: 对外提供复制团队阵容的纯投影与草稿辅助函数（formatCopyTeamTitle/buildCopyLineupDraft/removeDraftRow/rowDisplayLabel/resolveAvailableModel）
 * [POS]: client/team-setup 的纯数据投影层，被 TeamSetup.tsx 与单元测试消费
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { LeaderPolicy, ModelChoice } from '../../shared/index.js'
import type { Seat, Team } from '../ui.js'

export type RoleChoice = { id: string; name: string; revision: number | null }

export type MemberDraftRow = {
  key: string
  roleId: string
  parentKey: string
  model?: ModelChoice
}

export type SeatModelOption = {
  provider: string
  model: string
  efforts: { id: string }[]
}

export type CopyLineupDraft = {
  leaderRoleId: string
  leaderModel?: ModelChoice
  sourceLeaderRoleId: string | null
  missingLeaderName: string | null
  rows: MemberDraftRow[]
  skippedNames: string[]
  reparented: boolean
  leaderPolicy?: LeaderPolicy
}

const TITLE_PLACEHOLDER = '{title}'

export function formatCopyTeamTitle(sourceTitle: string, template: string, maxLen = 160): string {
  const base = sourceTitle.trim()
  const overhead = Math.max(0, template.length - TITLE_PLACEHOLDER.length)
  const budget = Math.max(1, maxLen - overhead)
  const clipped = base.length > budget ? (base.slice(0, budget).trimEnd() || base.slice(0, budget)) : base
  return template.replace(TITLE_PLACEHOLDER, () => clipped).slice(0, maxLen)
}

function isLiveSourceSeat(seat: Seat, archivedTeam: boolean): boolean {
  if (seat.removedAt || seat.removing || seat.joining) return false
  if (!archivedTeam && seat.status === 'archived') return false
  return true
}

function carryLeaderPolicy(policy: LeaderPolicy | undefined): LeaderPolicy | undefined {
  if (!policy || policy.mode === 'delegate') return undefined
  if (policy.mode === 'custom') {
    const customText = policy.customText?.trim()
    return customText ? { mode: 'custom', customText } : undefined
  }
  return { mode: 'balanced' }
}

function topologicalOrder(rows: MemberDraftRow[]): MemberDraftRow[] {
  const childrenByParent = new Map<string, MemberDraftRow[]>()
  for (const row of rows) {
    const list = childrenByParent.get(row.parentKey) ?? []
    list.push(row)
    childrenByParent.set(row.parentKey, list)
  }
  const ordered: MemberDraftRow[] = []
  const placed = new Set<string>()
  const visit = (row: MemberDraftRow) => {
    if (placed.has(row.key)) return
    placed.add(row.key)
    ordered.push(row)
    for (const child of childrenByParent.get(row.key) ?? []) visit(child)
  }
  for (const root of childrenByParent.get('') ?? []) visit(root)
  for (const row of rows) visit(row)
  return ordered
}

export function buildCopyLineupDraft(source: Team, roles: RoleChoice[]): CopyLineupDraft {
  const eligible = roles.filter((r) => r.revision !== null)
  const eligibleIds = new Set(eligible.map((r) => r.id))
  const archivedTeam = source.run.status === 'archived'
  const seatById = new Map(source.seats.map((s) => [s.seatId, s]))
  const leaderSeat = seatById.get(source.run.leaderSeatId)
  const leaderValid = !!leaderSeat?.roleId && eligibleIds.has(leaderSeat.roleId)
  const leaderRoleId = leaderValid ? leaderSeat.roleId! : (eligible[0]?.id ?? '')
  const leaderModel = leaderValid ? leaderSeat.selection : undefined
  const missingLeaderName = leaderValid ? null : (leaderSeat?.displayName ?? '')

  const keptSeats: Seat[] = []
  const keptIds = new Set<string>()
  const skippedNames: string[] = []
  for (const seat of source.seats) {
    if (seat.seatId === source.run.leaderSeatId) continue
    if (!isLiveSourceSeat(seat, archivedTeam)) continue
    if (!seat.roleId || !eligibleIds.has(seat.roleId)) {
      skippedNames.push(seat.displayName)
      continue
    }
    keptSeats.push(seat)
    keptIds.add(seat.seatId)
  }

  let reparented = false
  const keyOf = (seatId: string) => `copy-${seatId}`
  const rawRows: MemberDraftRow[] = keptSeats.map((seat) => {
    let parentKey = ''
    let cursor = seat.parentSeatId
    const directParent = cursor
    const visited = new Set<string>([seat.seatId])
    while (cursor && cursor !== source.run.leaderSeatId && !visited.has(cursor)) {
      if (keptIds.has(cursor)) {
        parentKey = keyOf(cursor)
        break
      }
      visited.add(cursor)
      cursor = seatById.get(cursor)?.parentSeatId ?? null
    }
    if (directParent && directParent !== source.run.leaderSeatId && !keptIds.has(directParent)) {
      reparented = true
    }
    return {
      key: keyOf(seat.seatId),
      roleId: seat.roleId!,
      parentKey,
      ...(seat.selection && { model: seat.selection }),
    }
  })

  return {
    leaderRoleId,
    ...(leaderModel && { leaderModel }),
    sourceLeaderRoleId: leaderValid ? leaderSeat.roleId! : null,
    missingLeaderName,
    rows: topologicalOrder(rawRows),
    skippedNames,
    reparented,
    leaderPolicy: carryLeaderPolicy(source.run.leaderPolicy),
  }
}

export function removeDraftRow(rows: readonly MemberDraftRow[], key: string): MemberDraftRow[] {
  const removed = rows.find((r) => r.key === key)
  if (!removed) return [...rows]
  return rows
    .filter((r) => r.key !== key)
    .map((r) => (r.parentKey === key ? { ...r, parentKey: removed.parentKey } : r))
}

export function rowDisplayLabel(
  rows: readonly MemberDraftRow[],
  index: number,
  roleName: (roleId: string) => string,
): string {
  const target = rows[index]
  if (!target) return ''
  const name = roleName(target.roleId)
  let total = 0
  let ordinal = 0
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].roleId !== target.roleId) continue
    total += 1
    if (i <= index) ordinal += 1
  }
  return total > 1 ? `${name} #${ordinal}` : name
}

export function resolveAvailableModel(
  choice: ModelChoice | undefined,
  models: readonly SeatModelOption[] | null,
): ModelChoice | undefined {
  if (!choice) return undefined
  if (models === null) return choice
  const match = models.find((m) => m.provider === choice.provider && m.model === choice.model)
  if (!match) return undefined
  if (choice.reasoningEffort && !match.efforts.some((e) => e.id === choice.reasoningEffort)) {
    return { provider: choice.provider, model: choice.model }
  }
  return choice
}
