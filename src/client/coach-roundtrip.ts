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
    suffix: ` 中的工作（seatId: ${seatId}）。用 inspect_team_overview 了解全队背景，用 read_team_transcript 读取本席位记录。本次单席引用仅授权读取引用时该席位对应代次（generation）的会话。如需与队长或其他成员对比，请先让用户另行引用相应席位或整队。

只沉淀本角色可跨项目复用的内容，不归入他人职责或经验，不写具体案例、一次性项目名或临时路径。检查简介、正文和长期经验。需改简介或正文时，用一次 update_role 填写 summary（一句话职责简介）与 body（职责、判断标准与协作方式），保留适用设定，常驻约束写进 body。确有可复用的方法或避坑经验时才用 remember_experience，附简短 title 和具体适用场景 when，没有就跳过。简述三项各改了什么或为何无需更新。`,
  }
  return {
    prefix: 'Review your work in ', mention,
    suffix: ` (seatId: ${seatId}). Use inspect_team_overview for team context and read_team_transcript for your seat. This seat reference grants access only to its session at the referenced generation. To compare with the lead or other members, ask the user to also reference those seats or the whole team.

Keep only this role’s reusable work. Exclude others’ duties and lessons, specific cases, one-off project names and temporary paths. Assess all three items. If either profile field needs revision, send both summary (one-sentence purpose) and body (duties, decision criteria and collaboration) in one update_role call. Keep valid guidance and put standing constraints in body. Use remember_experience only for transferable methods or pitfalls, with a short title and a specific when trigger. Skip it if none. Briefly report each change or why none was needed.`,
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
      ? `【团队现场复盘】来源：${mention} · 成员「${seatName}」（seatId: ${seatId}）\n请先忽略本培养对话此前的无关话题，使用 read_team_transcript（传 tail: true）读取该 seatId 末尾最近几轮对话（必要时结合 inspect_team_overview 了解团队简报背景）。\n请用 2~3 句话定位核心问题，并提炼成跨项目可复用的通用规则草案（剥离一次性任务名、临时路径与仅属当前团队简报的口径），说明建议落盘位置（常驻约束写进角色正文 body / 新增经验写明 title 与适用场景 when / 修订已有经验）。先给我确认，不要直接修改档案。`
      : `[Team debrief] Source: ${mention} · Member “${seatName}” (seatId: ${seatId})\nIgnore unrelated earlier topics in this chat. Use read_team_transcript (with tail: true) to inspect the most recent turns of this seatId (and inspect_team_overview if you need the team brief for context).\nPinpoint the core issue in 2–3 sentences and draft a reusable cross-project rule (strip one-off task names, temporary paths and team-specific brief details). Recommend where to save it (standing constraints in the role body, a new experience with a title and a when trigger, or revising an existing entry). Wait for my confirmation before saving.`
  }
  return language === 'zh'
    ? `【团队现场复盘】来源：${mention} · 成员「${seatName}」（seatId: ${seatId}）\n请先忽略本培养对话此前的无关话题，使用 read_team_transcript（传 tail: true）读取该 seatId 末尾最近几轮对话核对现场依据（必要时结合 inspect_team_overview 查看团队简报）。\n用户关注点：${trimmed}\n要求：剥离一次性项目细节与当前团队临时口径。若上述关注点已是明确可复用的规则，请优先沉淀为经验（写明 title 与适用场景 when，同主题先修订已有经验，常驻约束写进角色正文 body）并简短汇报改动；若仅描述了现象尚未定口径，请先给出提炼后的通用规则草案与建议落盘位置，待我确认后再保存。`
    : `[Team debrief] Source: ${mention} · Member “${seatName}” (seatId: ${seatId})\nIgnore unrelated earlier topics in this chat. Use read_team_transcript (with tail: true) to inspect the most recent turns of this seatId for objective evidence (and inspect_team_overview if you need the team brief for context).\nUser note: ${trimmed}\nInstructions: Strip one-off project details and temporary team-brief constraints. If my note states a clear reusable rule, save it directly (give experience entries a title and a when trigger, revise an existing entry on the same topic, and put standing constraints in the role body) and summarize briefly. If it only describes a symptom without a settled rule, propose the abstracted rule and target location first and wait for my confirmation before saving.`
}
