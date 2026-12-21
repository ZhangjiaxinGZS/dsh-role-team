import { IconUsersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromoteDebriefDraft } from '../coach-roundtrip.js'
import type { Context } from '@deepseek-ai/cordis'
import type { UserTextRule, UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { nextReviewMention, reviewMention, reviewSource } from '../../shared/review-mention.js'
import type { Ui } from '../ui.js'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap { 'role-team-review': { label: string } }
}

export const reviewRule: UserTextRule<typeof reviewSource> = {
  id: reviewSource, order: 5,
  match(text, from) {
    const m = nextReviewMention(text, from)
    if (m) return { id: reviewSource, start: m.start, end: m.end, data: { label: m.label } }
  },
}

function reviewReference(title: string, ref: string, t: Ui['t']) {
  return { source: reviewSource, ref, label: t('reviewTeamPrefix') + ' · ' + title, clipboardText: ref }
}

export function prefillReviewDraft(ctx: Context, binding: SessionBinding, { prefix, mention, suffix }: PromoteDebriefDraft, t: Ui['t']) {
  const input = ctx.get('conversation')?.input
  function initialize(prompt: string) {
    if (input?.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' }) !== 'applied')
      throw new Error(t('draftUnavailable'))
  }
  const reference = reviewReference(mention.title, mention.ref, t)
  if (ctx.get('inputTriggers') && ctx.get('uiConversation')) {
    initialize(prefix + suffix)
    try {
      const editor = input?.for?.(binding.ctx)
      if (editor?.insertReference?.(reference, {
        start: prefix.length, end: prefix.length, draftRev: editor.state.getSnapshot().draftRev,
      })) return
    } catch {
      // An older composer may lack the session-scoped reference API.
    }
  }
  initialize(prefix + reference.clipboardText + suffix)
}

const reviewSession = (sessionId: string) =>
  sessionId.startsWith('rt-training-') || /^rt-(root|child)-/.test(sessionId)

export function reviewTeamSource(call: Ui['call'], t: Ui['t']): InputTriggerSource {
  return {
    trigger: '@', name: reviewSource, order: -5, showGroupTitle: false,
    async candidates({ sessionId }, { query, signal, drilled, quoted }) {
      if (!reviewSession(sessionId) || signal.aborted || drilled || quoted) return []
      const teams = await call('trainingReviewTeams', { sessionId })
      if (signal.aborted) return []
      const search = query.trim().toLowerCase()
      return teams.filter(team => [team.title, team.runId, ...team.memberNames].some(n => n.toLowerCase().includes(search)))
        .map(team => ({
          name: team.title, section: t('reviewTeams'), icon: IconUsersOutlineRegular,
          description: [t('reviewMembers').replace('{count}', String(team.memberCount)), team.includesRole && t('reviewIncludesRole'),
            t('reviewReadOnly'), team.status === 'archived' && t('reviewArchived'), team.memberNames.slice(0, 5).join(', ') + (team.memberCount > 5 ? '…' : '')].filter(Boolean).join(' · '),
          value: reviewMention(team.title, team.runId),
        }))
    },
    onPick({ session, candidate }) {
      if (reviewSession(session.sessionId) && candidate.value) return {
        insert: reviewReference(candidate.name, candidate.value, t),
      }
    },
    codec: { clipboardText: ref => ref, serialize: async ref => ref },
  }
}

export function registerReviewMentions(ctx: Context, call: Ui['call'], t: Ui['t']) {
  ctx.effect(() => ctx.inputTriggers.registerSource(reviewTeamSource(call, t)))
  ctx.uiConversation.userText.register(reviewRule)
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: reviewSource,
  }, ({ node, raw, sessionId }: UserTextNodeProps<typeof reviewSource>) => reviewSession(sessionId)
    ? <span className="rt-team-mention"><IconUsersOutlineRegular size={14} aria-hidden />{t('reviewTeamPrefix')} · {node.data.label}</span> : <>{raw}</>))
}
