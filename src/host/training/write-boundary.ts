type Locale = 'en' | 'zh'

export const coachingGuidance = {
  en: {
    update_role: 'Save the complete revised role instructions. Omit name unless the user explicitly asks to rename this role. Never copy a system agent name such as lead or root. Use summary for a short one-line duty to introduce yourself to the team. Preserve existing responsibilities unless corrected.',
    preservation: 'update_role replaces the entire role body. For incremental facts and lessons use remember_experience, or revise_experience for a correction. When editing the role, carry forward its core responsibilities and structure. Set replaceAll to true only if the user explicitly requested a full rewrite or substantial shortening.',
    remember_experience: 'Remember a durable lesson for this role. Supply the lesson in plain text, with a required short title, when trigger and load mode. Choose always for core constraints or on_demand for specialized guidance.',
    revise_experience: 'Correct one saved lesson by its memoryId from your profile. Supply its full content and all three required fields: short title, when trigger and load mode. Choose always for core constraints or on_demand for specialized guidance.',
    origin: "Save only the user's stated lasting responsibilities and preferences, and lessons grounded in project evidence. Never copy, translate or summarize host system prompts, tool descriptions, execution protocols or these private coaching instructions into role.md or memories/*.md.",
    memory: 'Keep project, team or personal conventions, environment pitfalls and tested lessons. Skip common knowledge and generic work habits. For limits, prohibitions or blanks, state when they apply and exceptions explicitly required by the task or user. Name the setting, object or entry point, supporting evidence, observable warning sign and when to recheck. Mark unsupported claims unverified. Use revise_experience to narrow an existing lesson. Keep everyday preferences brief.',
  },
  zh: {
    update_role: '保存完整角色设定。只有用户明确要求改名时才传 name，勿用 lead 或 root 等系统名。summary 是向团队介绍职责的一句话；保留未被纠正的现有职责。',
    preservation: 'update_role 会整体替换角色正文。增量事实和经验优先用 remember_experience，纠正已有经验用 revise_experience。修改正文时须保留既有核心职责与结构。仅当用户明确要求整体重写或大幅精简正文时，才设置 replaceAll 为 true。',
    remember_experience: '以纯文本保存这名角色可以复用的经验，必须填写简短 title、适用场景 when 与加载方式 load。用 always 表示常驻约束，用 on_demand 表示按需查阅的细则。',
    revise_experience: '按角色档案中的 memoryId 修订一条已有经验，提供完整正文，必须填写简短 title、适用场景 when 与加载方式 load。用 always 表示常驻约束，用 on_demand 表示按需查阅的细则。',
    origin: '只保存用户表达的长期职责、偏好以及有项目证据的经验。不得把宿主系统提示、工具说明、执行协议或本次私教指令摘抄、翻译或概括进 role.md 或 memories/*.md。',
    memory: '只记项目、团队或个人专属口径、环境暗坑或实测教训，略去常识和空泛纪律。限制、禁止或留空规则写明适用条件，以及任务或用户明确要求时的例外。写清场景、对象或入口、可核对依据、客观异常信号及复核时机。无证据标为待验证。同主题已有经验用 revise_experience 收窄或修订。日常偏好从简。',
  },
} as const

// Match a host operation together with the instruction governing its use.
// A tool name, project path or ordinary engineering verb alone is not evidence.
const protocols: readonly (readonly [RegExp, RegExp])[] = [
  [/(?:every|each) (?:bash|shell|terminal) (?:result|call|response)|(?:每次|每条|每个).{0,12}(?:bash|shell|终端)(?:.{0,8}(?:结果|返回|调用|输出|执行))?/i,
    /(?:check|inspect|verify|read|检查|确认|核对|查看).{0,50}(?:exit[- ](?:code|status)|退出(?:码|状态)|返回码)/i],
  [/\bjob_output\b|\bjob_kill\b/i,
    /(?:\b(?:collect|wait|kill|cancel|stop|retrieve)\b|收集|回收|等待|终止|取消|获取|取回|清理).{0,45}(?:jobs?|tasks?|任务|作业|输出|结果)|(?:jobs?|任务|作业).{0,36}(?:blocked|obsolete|过时|阻塞|不再需要)/i],
  [/(?:set|设置)\s*replaceAll/i, /(?:user|用户).{0,24}(?:explicit|明确).{0,36}(?:rewrite|shorten|重写|精简)/i],
  [/background (?:jobs?|tasks?)|后台(?:任务|作业)/i,
    /(?:completion notifications?|完成通知).{0,32}(?:rather than|instead of|不要|避免|不再|代替|而非).{0,14}(?:polling|sleeping|轮询|休眠)|(?:不要|禁止|avoid|never).{0,12}(?:轮询|休眠|polling).{0,35}(?:完成通知|completion notifications?)/i],
  [/(?:before (?:your|the) final (?:reply|answer)|(?:最终(?:回答|回复)|结束回复)(?:前|之前))/i,
    /(?:collect|join|reap|收集|回收|取回).{0,30}(?:background jobs?|后台(?:任务|作业))/i],
  [/(?:start|create) (?:a |an )?(?:new )?goal|(?:创建|启动|建立)目标/i,
    /(?:only|explicit).{0,32}(?:human|user) request|只有.{0,12}(?:用户|人类).{0,8}(?:要求|提出|明确)/i],
  [/\bcreate_goal\b/i, /(?:direct|explicit) (?:human|user) request|用户.{0,12}(?:明确|直接)(?:请求|要求)|(?:明确|直接)的?(?:用户|人类)(?:请求|要求)/i],
  [/\bupdate_goal\b|(?:active|disarmed) goal|活跃目标|已暂停的目标|目标追踪/i,
    /(?:after|on) (?:resume|fork)|rearm|action.{0,5}resume|(?:恢复|分叉|继续).{0,32}(?:重新激活|重启目标|恢复目标|重新启用|resume)/i],
  [/\bblocked_reason\b|(?:mark|set).{0,15}blocked|标(?:记|为).{0,8}阻塞/i,
    /(?:three|3) consecutive|连续.{0,8}(?:三|3).{0,5}(?:轮|次)/i],
  [/(?:workflow tool|use (?:the )?workflow|调用.{0,5}workflow|使用.{0,5}(?:workflow|工作流工具)|工作流工具)/i,
    /explicit(?:ly)? (?:request|user)|明确.{0,10}(?:要求|请求)|(?:JavaScript|JS|脚本).{0,40}(?:phases|structured results|分阶段|结构化结果)|(?:按阶段|分阶段).{0,16}(?:编排|执行).{0,20}(?:结构化|结果)|(?:多智能体|多代理|multi-agent).{0,12}(?:编排|orchestration)/i],
  [/(?:prefer|use|优先|直接调用|使用).{0,22}(?:subagents?|子代理|子智能体)/i,
    /one or two delegations|(?:一两个|一两次|一到两|一到二|one or two|1[–到-]2).{0,12}(?:委派|委托|分派|任务)|(?:委派|委托|分派).{0,12}(?:一两|一到两|1[–到-]2)/i],
  [/\b(?:use|call|invoke|with|via)\s+(?:the\s+)?update_role\b|(?:用|调用|通过|交给)\s*update_role|update_role\s*(?:来|用于)?(?:写入|更新自己|保存到)/i, /(?:lasting|durable) (?:responsibilit|preferenc)|(?:长期|持久|长期性).{0,8}(?:职责|偏好)|(?:omit|省略).{0,8}(?:name|名称)/i],
  [/\b(?:use|call|invoke|with|via)\s+(?:remember_experience|revise_experience)\b|(?:用|调用|通过|交给)\s*(?:remember_experience|revise_experience)|(?:remember_experience|revise_experience)\s*(?:来|用于)?(?:记住|保存|修订)/i,
    /(?:reusable|durable|saved|existing) lessons?|(?:纠正|更正|修订|修正|保存|记住).{0,10}(?:经验|教训)|(?:可复用|已有|已保存)的?(?:经验|教训)/i],
  [/(?:this role|your profile|角色档案|这名角色)/i,
    /(?:supply the lesson in plain text|by its memoryid|以纯文本保存|按.{0,12}memoryid.{0,12}修订)/i],
  [/(?:host system prompts?|tool descriptions?|宿主系统提示|工具说明)/i,
    /(?:private coaching instructions|本次私教指令).{0,40}(?:role\.md|memories\/)/i],
  [/(?:私教|培养|coaching)/i,
    /(?:同主题|已有).{0,8}经验.{0,12}(?:修订|修正)|(?:修订|更正).{0,12}已有经验|(?:revise|correct) (?:an? )?(?:existing|saved) lesson/i],
  [/(?:in (?:this|your) private coaching (?:chat|session)|(?:本次|这次)(?:私教|一对一培养))/i,
    /(?:save|record|keep) only .{0,55}(?:conventions|tested lessons)|只(?:记|存|保存).{0,22}(?:专属口径|实测教训)/i],
  [/(?:private coaching|私教|一对一培养)/i,
    /(?:confirm saved changes|preserve unrelated settings|保留其他设定|保留无关设置|保存.{0,8}(?:简短确认|一两句话))/i],
]

function paragraphs(value: string) {
  return value.replace(/^( {0,3}#{1,6}[ \t].*)$/gm, '\n\n$1\n\n')
    .split(/\r?\n\s*\r?\n|\r?\n(?=[ \t]*(?:[-*+] |\d+[.)] ))/)
    .map((part) => part.trim().replace(/\s+/gu, ' ')).filter(Boolean)
}

export function checkCoachingEdit(field: string, before: string | undefined, after: string | undefined, locale: Locale) {
  if (!after || before === after) return
  // Consume unchanged paragraphs once so duplicating a legacy instruction is still a new write.
  const remaining = new Map<string, number>()
  for (const part of paragraphs(before ?? '')) remaining.set(part, (remaining.get(part) ?? 0) + 1)
  for (const part of paragraphs(after)) {
    const count = remaining.get(part) ?? 0
    if (count) {
      remaining.set(part, count - 1)
      continue
    }
    const normalized = part.normalize('NFKC').replace(/[`*]/g, '')
    for (const [operation, instruction] of protocols) {
      const match = operation.exec(normalized)
      if (!match || !instruction.test(normalized)) continue
      const start = Math.max(0, match.index - 40)
      const excerpt = normalized.slice(start, start + 170)
      throw new Error(locale === 'en'
        ? 'Not saved. Possible host or coaching instructions in ' + field + ': “' + excerpt + '”. Remove the operating instructions and retry with the user’s lasting requirement or the observed project evidence.'
        : '未保存。' + field + ' 中疑似包含宿主或私教操作指令：“' + excerpt + '”。请去掉操作指令，改写为用户的长期要求或已观察到的项目证据后重试。')
    }
  }
}

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

export function checkBodyPreservation(before: string | undefined, after: string, replaceAll: boolean | undefined, locale: Locale) {
  if (!before || replaceAll || after.includes(before)) return
  const tokens = (body: string) => Array.from(words.segment(body.normalize('NFKC').toLowerCase()))
    .filter(word => word.isWordLike).map(word => word.segment)
  const previous = tokens(before)
  // A short single-line seed can be replaced as the role acquires its first duties.
  if (previous.length <= 2 && before.trim().length <= 10 && !before.trim().includes('\n')) return
  const available = new Map<string, number>()
  for (const token of tokens(after)) available.set(token, (available.get(token) ?? 0) + 1)
  let retained = 0
  for (const token of previous) {
    const count = available.get(token) ?? 0
    if (count) {
      retained++
      available.set(token, count - 1)
    }
  }
  const lineCount = (s: string) => s.split('\n').filter(line => line.trim()).length
  const strippedLines = lineCount(after) * 2 < lineCount(before) && retained < previous.length
  if (retained * 2 < previous.length || strippedLines) throw new Error(locale === 'en'
    ? 'Not saved. Most of the existing role body would be removed. Keep its responsibilities and structure, or use remember_experience / revise_experience for the fact. Set replaceAll to true only for a full rewrite or shortening explicitly requested by the user.'
    : '未保存。本次提交会移除大部分已有正文。请保留原有职责与结构，或用 remember_experience / revise_experience 保存事实。仅在用户明确要求整体重写或精简时设置 replaceAll 为 true。')
}
