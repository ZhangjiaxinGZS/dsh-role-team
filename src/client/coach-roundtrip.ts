import { reviewMention } from '../shared/review-mention.js'

export interface CoachReturn {
  runId: string
  runTitle: string
  seatId: string
  seatName: string
  roleId: string
  layout: 'columns' | 'focus'
  drawerOpen: boolean
  draftUnavailable?: boolean
  baseRevision: number | null
}

export interface CoachLaunch {
  runId: string
  runTitle: string
  seatId: string
  seatName: string
  roleId: string
  layout: 'columns' | 'focus'
  drawerOpen: boolean
  mode: 'openOnly' | 'withContext'
  note: string
  includeContext: boolean
  freshChat: boolean
}

export type TeamLaunch = CoachLaunch | (Omit<CoachLaunch, 'mode' | 'note' | 'includeContext' | 'freshChat'> & { mode: 'promotion' })

export function buildPromoteDebriefPrompt(language: 'en' | 'zh', teamTitle: string, runId: string, seatId: string) {
  const source = reviewMention(teamTitle, runId)
  return language === 'zh'
    ? `请复盘 ${source} 中 seatId 为 ${seatId} 的席位。用 read_team_transcript 仅读取此席位本人的记录，必要时按 generation 回读。禁止读取或混入其他成员的工作或经验。不要将具体业务案例、一次性项目名或临时路径写进档案。请先拟出可复用的角色职责（role.md）和跨项目通用方法（on_demand 按需经验卡及 when 触发条件），待我确认后再保存。`
    : `Review only the records of seatId ${seatId} in ${source}. Use read_team_transcript for this seat alone, selecting earlier generations if needed. Never read or incorporate another member’s work or experience. Exclude specific business cases, one-off project names and temporary paths. Draft reusable responsibilities for role.md and cross-project methods as on_demand experience cards with explicit when triggers. Wait for my confirmation before saving.`
}

export interface TeamRestore {
  token: number
  runId: string
  runTitle: string
  seatId: string
  layout: 'columns' | 'focus'
  drawerOpen: boolean
}

export class MissingRoleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MissingRoleError'
  }
}

export function buildCoachPrompt({
  language,
  runId,
  teamTitle,
  seatId,
  seatName,
  note,
  includeContext,
}: {
  language: 'zh' | 'en'
  runId: string
  teamTitle: string
  seatId: string
  seatName: string
  note: string
  includeContext: boolean
}) {
  const trimmed = note.trim()
  if (!includeContext) return trimmed
  const mention = reviewMention(teamTitle, runId)
  if (!trimmed) {
    return language === 'zh'
      ? `【团队现场复盘】来源：${mention} · 成员「${seatName}」（seatId: ${seatId}）\n请先忽略本培养对话此前的无关话题，使用 read_team_transcript（传 tail: true）读取该 seatId 末尾最近几轮对话（必要时结合 inspect_team_overview 了解团队简报背景）。\n请用 2~3 句话定位核心问题，并提炼成跨项目可复用的通用规则草案（剥离一次性任务名、临时路径与仅属当前团队简报的口径），说明建议落盘位置（改角色设定 / 新增 on_demand 按需经验及触发条件 / 修订已有经验）。先给我确认，不要直接修改档案。`
      : `[Team debrief] Source: ${mention} · Member “${seatName}” (seatId: ${seatId})\nIgnore unrelated earlier topics in this chat. Use read_team_transcript (with tail: true) to inspect the most recent turns of this seatId (and inspect_team_overview if you need the team brief for context).\nPinpoint the core issue in 2–3 sentences and draft a reusable cross-project rule (strip one-off task names, temporary paths and team-specific brief details). Recommend where to save it (role settings, a new on_demand experience with trigger, or revising an existing entry). Wait for my confirmation before saving.`
  }
  return language === 'zh'
    ? `【团队现场复盘】来源：${mention} · 成员「${seatName}」（seatId: ${seatId}）\n请先忽略本培养对话此前的无关话题，使用 read_team_transcript（传 tail: true）读取该 seatId 末尾最近几轮对话核对现场依据（必要时结合 inspect_team_overview 查看团队简报）。\n用户关注点：${trimmed}\n要求：剥离一次性项目细节与当前团队临时口径。若上述关注点已是明确可复用的规则，请优先沉淀为经验（同主题先修订已有经验，仅长期岗位职责变化才改角色设定）并简短汇报改动；若仅描述了现象尚未定口径，请先给出提炼后的通用规则草案与建议落盘位置，待我确认后再保存。`
    : `[Team debrief] Source: ${mention} · Member “${seatName}” (seatId: ${seatId})\nIgnore unrelated earlier topics in this chat. Use read_team_transcript (with tail: true) to inspect the most recent turns of this seatId for objective evidence (and inspect_team_overview if you need the team brief for context).\nUser note: ${trimmed}\nInstructions: Strip one-off project details and temporary team-brief constraints. If my note states a clear reusable rule, save it directly (prefer experience entries and revise an existing one on the same topic; only edit role settings for lasting responsibility changes) and summarize briefly. If it only describes a symptom without a settled rule, propose the abstracted rule and target location first and wait for my confirmation before saving.`
}
