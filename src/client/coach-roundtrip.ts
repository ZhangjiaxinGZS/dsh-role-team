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

export interface PromoteDebriefDraft {
  prefix: string
  mention: { title: string; ref: string }
  suffix: string
}

export function buildPromoteDebriefPrompt(language: 'en' | 'zh', teamTitle: string, runId: string, seatId: string): PromoteDebriefDraft {
  const mention = { title: teamTitle, ref: reviewMention(teamTitle, runId) }
  if (language === 'zh') return {
    prefix: '请复盘你在 ', mention,
    suffix: ` 中的工作（seatId 为 ${seatId}）。先用 inspect_team_overview 了解团队简报、成员分工和任务背景，再用 read_team_transcript 阅读本席位记录，必要时按 generation 回读早期记录。为理解全貌，可以查阅队长及相关成员的上下文。

只沉淀本角色自己的职责和工作方法。其他成员的职责、判断和经验不得记到自己名下。不要写入具体业务案例、一次性项目名或临时路径。

请对照现有档案，逐一评估以下三项。只在本席位记录支持改进时更新，已经够用的内容保留原样。
1. summary（职责简介）能否用一句话准确概括本角色的定位和职责？
2. body（角色正文）是否写清职责、判断标准与协作方式？
3. 长期经验：本角色是否实际用过某种可跨项目复用的方法，或发现了值得复用的避坑经验？

若 summary 或 body 需要调整，在同一次 update_role 调用中填写这两项，保留仍适用的原有设定。只有发现值得新增的跨项目经验时才调用 remember_experience，写明简短的 title、触发条件 when、加载方式 load 和具体方法。优先使用 on_demand，核心通用约束可用 always。没有这样的经验就跳过，不必硬凑。

最后按职责简介、角色正文、长期经验三项分别简述改了什么或为何无需更新，方便我在右侧档案区核对、微调或回滚。`,
  }
  return {
    prefix: 'Review your work in ', mention,
    suffix: ` as seatId ${seatId}. Start with inspect_team_overview to understand the team brief, division of work and task background. Use read_team_transcript to read your seat’s records, including earlier generations by generation when needed. Consult the leader’s or relevant teammates’ transcripts when they clarify the project context.

Keep only this role’s own responsibilities and working methods. Never attribute another member’s duties, judgments or experience to this role. Exclude specific business cases, one-off project names and temporary paths.

Review each of the following against the current profile. Make a change only when this seat’s records support an improvement. Keep any content that already serves its purpose.
1. Does the summary capture this role’s purpose and responsibilities in one sentence?
2. Does the body clearly describe the role’s responsibilities, decision criteria and ways of collaborating?
3. For long-term experience, did this role use a method or identify a pitfall that would help on other projects?

If either summary or body needs revision, include both fields in the same update_role call and preserve existing instructions that still apply. Call remember_experience only for a new lesson worth reusing across projects. Give it a short title, a when trigger, its load mode and the method itself. Prefer on_demand. Use always for core constraints that apply across projects. If there is no such lesson, skip the entry.

Finish with a brief note for each of the three items explaining what changed or why no update was needed, so I can review, adjust or roll back changes in the profile panel on the right.`,
  }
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
