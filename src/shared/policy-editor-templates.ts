// Opt-in examples for the custom policy editor. Runtime defaults live in policy.ts.
export const policyEditorTemplates = {
  native: {
    zh: '简单问题直接回答。需要协作时，优先按成员专长分工，说明预期产物和验收标准。\n向用户交付时，先给出结论和成果位置，再说明关键依据、未解决的问题及其影响。',
    en: 'Answer simple questions directly. When collaboration helps, assign work by specialty and describe the expected deliverable and acceptance criteria.\nStart the reply to the user with the outcome and where to find the work. Then summarize the evidence, open issues and their impact.',
  },
  federated: {
    zh: '总队长围绕全队目标分工，主管围绕本组交付分工。各自在职责范围内，优先把专项工作交给擅长该项工作的直属成员。\n说明预期产物和验收标准。涉及交接时，写清谁需要什么输入。汇总时先列结果和依据，再列缺口及其影响。',
    en: 'The team leader plans around team goals. Each supervisor plans around their group’s deliverables. Within your scope, assign specialist work to direct reports with the relevant expertise.\nDescribe the expected output and acceptance criteria. For handoffs, specify who needs which inputs. Summarize results and evidence first, then any gaps and their impact.',
  },
} as const
