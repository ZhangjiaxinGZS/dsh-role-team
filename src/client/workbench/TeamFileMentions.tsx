import type { Context } from '@deepseek-ai/cordis'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import type { InputTriggerCrumb, InputTriggerSource, ReferenceInsert } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { UserTextNodeProps, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ReferenceChip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Ui } from '../ui.js'

export const teamFileSource = 'role-team-file'
const childSession = /^rt-child-/

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    'role-team-file': { path: string; label: string; kind: 'file' | 'directory' }
  }
}

function normalizePath(path: string) {
  return path.replace(/\\+/gu, '/').replace(/\/+$/u, '')
}

function baseLabel(normalized: string, kind: 'file' | 'directory') {
  const base = normalized.split('/').filter(Boolean).at(-1) || normalized
  return kind === 'directory' ? `${base}/` : base
}

export function fileMentionReference(path: string, kind: 'file' | 'directory'): ReferenceInsert | undefined {
  const normalized = normalizePath(path)
  if (!normalized) return
  const mention = formatFileMention({ path: kind === 'directory' ? `${normalized}/` : normalized, kind: 'file' }, false)
  if (mention === undefined) return
  return {
    source: teamFileSource,
    ref: mention,
    label: baseLabel(normalized, kind),
    appearance: kind === 'directory' ? 'folder' : 'file',
    clipboardText: mention,
  }
}

export const teamFileRule: UserTextRule<typeof teamFileSource> = {
  id: teamFileSource,
  order: 20,
  match(text, from) {
    const token = /(?:^|\s)(@(?:"([^"\r\n]+)"|([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\/?|[A-Za-z0-9._-]+\/|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,12})))(?=$|\s|[,;:!?)\]}])/gu
    token.lastIndex = from
    const m = token.exec(text)
    if (!m) return
    const raw = m[1]
    const rawPath = m[2] ?? m[3]
    if (!rawPath) return
    const start = m.index + (m[0].length - raw.length)
    const kind: 'file' | 'directory' = rawPath.endsWith('/') ? 'directory' : 'file'
    const normalized = normalizePath(rawPath)
    if (!normalized) return
    return {
      id: teamFileSource,
      start,
      end: start + raw.length,
      data: { path: normalized, label: baseLabel(normalized, kind), kind },
    }
  },
}

function TeamFileChip({ node, raw, sessionId }: UserTextNodeProps<typeof teamFileSource>) {
  return childSession.test(sessionId)
    ? <ReferenceChip appearance={node.data.kind === 'directory' ? 'folder' : 'file'} title={node.data.path} label={node.data.label} />
    : <>{raw}</>
}

function parseValue(value: string): { path: string; kind: 'file' | 'directory'; crumb?: boolean } | undefined {
  if (value === '') return { path: '', kind: 'directory', crumb: true }
  try {
    const parsed = JSON.parse(value) as { path?: unknown; kind?: unknown }
    if (typeof parsed.path === 'string' && (parsed.kind === 'file' || parsed.kind === 'directory'))
      return { path: parsed.path, kind: parsed.kind }
  } catch {
    return { path: value, kind: 'directory', crumb: true }
  }
}

export function teamFileMentionSource(call: Ui['call'], t: Ui['t']): InputTriggerSource {
  return {
    trigger: '@',
    name: teamFileSource,
    order: 0,
    showGroupTitle: false,
    header({ sessionId }, { query, drilled }) {
      if (!drilled || !childSession.test(sessionId)) return []
      const slash = query.lastIndexOf('/')
      if (slash < 0) return []
      const dir = normalizePath(query.slice(0, slash))
      if (!dir) return []
      const parts = dir.split('/').filter(Boolean)
      const crumbs: InputTriggerCrumb[] = [{ label: t('fileMentionGroup'), value: '' }]
      parts.forEach((part, index) => {
        crumbs.push({
          label: part,
          value: parts.slice(0, index + 1).join('/'),
          current: index === parts.length - 1,
        })
      })
      return crumbs
    },
    async candidates({ sessionId }, { query, signal }) {
      if (signal.aborted || !childSession.test(sessionId)) return []
      const rows = await call('teamFileReferences', { sessionId, query })
      if (signal.aborted || !rows.length) return []
      return rows.map((row) => {
        const normalized = normalizePath(row.path)
        const dir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
        return {
          name: normalized,
          label: baseLabel(normalized, row.kind),
          description: dir || undefined,
          icon: row.kind === 'directory' ? 'folder' : 'file',
          section: t('fileMentionGroup'),
          value: JSON.stringify({ path: normalized, kind: row.kind }),
          drill: row.kind === 'directory',
        }
      })
    },
    onPick({ session, candidate, action }) {
      if (!childSession.test(session.sessionId) || candidate.value === undefined) return
      const item = parseValue(candidate.value)
      if (!item) return
      if (item.crumb || action === 'drill') {
        if (!item.path) return { text: '@', continue: true }
        const text = formatFileMention({ path: item.path, kind: 'directory' }, false)
        if (text !== undefined) return { text, continue: true }
        return
      }
      const insert = fileMentionReference(item.path, item.kind)
      if (insert) return { insert }
    },
    codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
  }
}

export function registerTeamFileMentions(ctx: Context, call: Ui['call'], t: Ui['t']) {
  ctx.effect(() => ctx.inputTriggers.registerSource(teamFileMentionSource(call, t)))
  ctx.uiConversation.userText.register(teamFileRule)
  ctx.slots.inject('conversation.user.text.node', () =>
    ctx.slots.register({ name: 'conversation.user.text.node', key: teamFileSource }, TeamFileChip),
  )
}
