import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { IndexRecord } from '../../shared/index.js'
import { policyNotice } from './policy.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-retry-reminder': {
      kind: 'team-retry-reminder'
      form: 'notice'
      summary: string
    }
  }
}

function hasPolicy(agent: Agent, hash: string) {
  return agent.session.surface.nodes.some(seq => {
    const event = agent.session.eventAt(seq)
    return event?.type === 'user/message' && event.data.source.kind === 'team-policy'
      && event.data.source.policyHash === hash
  })
}

// In-step retries skip pre-step. A separate notice leaves the normal policy and brief cursors intact.
export function installRetryReminder(scope: Context, leader: Agent, currentRun: () => IndexRecord<'team_runs'> | undefined) {
  scope.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
    const overflowed =
      (reason.kind === 'error' || reason.kind === 'aborted') &&
      reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
    const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
    if (agent !== leader || (!overflowed && !cut) || signal.aborted) return next()
    const run = currentRun()
    if (!run || (run.leaderPolicy?.mode ?? 'delegate') !== 'delegate') return next()
    const policy = policyNotice(run, null)?.source
    if (policy?.kind !== 'team-policy' || !hasPolicy(agent, policy.policyHash)) return next()
    const generation = agent.session.surface.replaceGeneration
    const action = await next()
    if (action?.kind !== 'retry' || signal.aborted) return action

    const maybeAppendReminder = () => {
      if (signal.aborted || agent.session.surface.replaceGeneration === generation
        || hasPolicy(agent, policy.policyHash)) return
      const current = currentRun()
      if (!current || policyNotice(current, policy.policyHash)) return
      const english = current.locale === 'en'
      const text = english
        ? 'For this retry, follow the latest user request. Check assignments and deliveries first. Use read_team_brief if needed. Delegate unassigned specialist work via send_message. Verify unclear status before resending.'
        : '本次重试以用户最新要求为准。先核对分工和交付，必要时用 read_team_brief 查简报。未分配的专项用 send_message 交给对应成员。状态不清先核实，勿重复派单。'
      agent.session.append('user/message', createUserMessage({
        source: { kind: 'team-retry-reminder', form: 'notice', summary: english ? 'Check team assignments' : '核对团队分工' },
        content: [{ type: 'text', text }],
      }), { surfaceOp: 'append' })
    }

    if (action.beforeResend) {
      const origBeforeResend = action.beforeResend
      return {
        ...action,
        beforeResend: async () => {
          await origBeforeResend()
          maybeAppendReminder()
        },
      }
    }
    maybeAppendReminder()
    return action
  }, { prepend: true })
}
