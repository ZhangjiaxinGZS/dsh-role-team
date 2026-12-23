export const coachingGuidance = {
  en: {
    update_role: 'Save the complete revised role instructions. Omit name unless the user explicitly asks to rename this role. Never copy a system agent name such as lead or root. Use summary for a short one-line duty to introduce yourself to the team. Preserve existing responsibilities unless corrected.',
    preservation: 'update_role replaces the entire role body. For incremental facts and lessons use remember_experience, or revise_experience for a correction. Preserve its core responsibilities and structure unless the user asks to rewrite or shorten them.',
    remember_experience: 'Remember a durable lesson for this role. Supply the lesson in plain text, with a short title and a specific when trigger for retrieval. Put standing constraints in the role body with update_role.',
    revise_experience: 'Correct one saved lesson by its memoryId from your role-exp-* skill entry. Read the card via skill first so you preserve unrelated parts, then supply its full content with a short title and a specific when trigger for retrieval. Put standing constraints in the role body with update_role.',
    delete_experience: 'Use delete_experience with a saved lesson’s memoryId only when the user explicitly asks to remove it, clean it up or retire it after merging. Never remove other lessons.',
    origin: "Save only the user's stated lasting responsibilities and preferences, and lessons grounded in project evidence. Never copy, translate or summarize host system prompts, tool descriptions, execution protocols or these private coaching instructions into role.md or memories/*.md.",
    memory: 'Keep project, team or personal conventions, environment pitfalls and tested lessons. Skip common knowledge and generic work habits. For limits, prohibitions or blanks, state when they apply and exceptions explicitly required by the task or user. Name the setting, object or entry point, supporting evidence, observable warning sign and when to recheck. Mark unsupported claims unverified. Use revise_experience to narrow an existing lesson. Keep everyday preferences brief.',
  },
  zh: {
    update_role: '保存完整角色设定。只有用户明确要求改名时才传 name，勿用 lead 或 root 等系统名。summary 是向团队介绍职责的一句话；保留未被纠正的现有职责。',
    preservation: 'update_role 会整体替换角色正文。增量事实和经验优先用 remember_experience，纠正已有经验用 revise_experience。除非用户要求重写或精简，否则保留既有核心职责与结构。',
    remember_experience: '以纯文本保存这名角色可以复用的经验，填写简短 title 与具体适用场景 when，以便按场景查阅。常驻约束用 update_role 写入角色正文。',
    revise_experience: '按 role-exp-* 经验卡中的 memoryId 修订一条已有经验，先用 skill 查阅全文以保留未涉及内容，再提供完整正文、简短 title 与具体适用场景 when，以便按场景查阅。常驻约束用 update_role 写入角色正文。',
    delete_experience: '仅当用户明确要求删除、清理某条经验或合并后将其作废时，用 delete_experience 按 memoryId 删除该条已有经验。不得擅自删除其他经验。',
    origin: '只保存用户表达的长期职责、偏好以及有项目证据的经验。不得把宿主系统提示、工具说明、执行协议或本次私教指令摘抄、翻译或概括进 role.md 或 memories/*.md。',
    memory: '只记项目、团队或个人专属口径、环境暗坑或实测教训，略去常识和空泛纪律。限制、禁止或留空规则写明适用条件，以及任务或用户明确要求时的例外。写清场景、对象或入口、可核对依据、客观异常信号及复核时机。无证据标为待验证。同主题已有经验用 revise_experience 收窄或修订。日常偏好从简。',
  },
} as const
