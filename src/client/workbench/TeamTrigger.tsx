import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ContextMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { extractMarkdownPlainText, IconChevronDownOutlineRegular, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { foldTurnReports, teamMessage, teamMessagePreviewMarkdown, type Message, type ReportMessage } from './team-report-folding.js'
import { isSilentTeamNotice } from '../../shared/message-taxonomy.js'
import type { Ui } from '../ui.js'

export { teamMessage } from './team-report-folding.js'

type NodeKind = 'turn-trigger' | 'context' | 'turn-process'
type Props<K extends NodeKind> = PropsRuntime<'conversation.chat.node', K> & PropsLocale<'chat'>
type Sender = { name: string | null; fromParent?: boolean } | null
type Text = Ui['t']

const statusLabels: Readonly<Partial<Record<string, Parameters<Text>[0]>>> = {
  completed: 'reportCompleted', aborted: 'reportAborted', interrupted: 'reportAborted', error: 'reportError', failed: 'reportError',
  'max-tokens': 'reportLimit', refusal: 'reportRefused',
}

const relationLabels = {
  parent: 'reportRelationParent',
  child: 'reportRelationChild',
  peer: 'reportRelationPeer',
} as const

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function imageSrcOf(record: Record<string, unknown>, nested?: Record<string, unknown>): string | undefined {
  for (const obj of [record, nested]) {
    if (!obj) continue
    for (const key of ['dataUrl', 'url', 'src'] as const) {
      const value = obj[key]
      if (typeof value === 'string' && /^(?:https?:|data:image\/|blob:)/i.test(value)) return value
    }
    const source = obj.source
    if (source && typeof source === 'object') {
      const s = source as Record<string, unknown>
      if (typeof s.data === 'string' && s.data.length > 0 && typeof s.media_type === 'string' && s.media_type.startsWith('image/')) {
        return `data:${s.media_type};base64,${s.data}`
      }
      if (typeof s.url === 'string' && /^(?:https?:|data:image\/|blob:)/i.test(s.url)) return s.url
    }
  }
}

function AttachmentBlock({ block, t }: { block: unknown; t: Text }) {
  if (!block || typeof block !== 'object') {
    return <div className="rt-report-attachment"><span>{t('reportUnknownAttachment')}</span></div>
  }
  const record = block as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''
  const nested = record.attachment && typeof record.attachment === 'object'
    ? (record.attachment as Record<string, unknown>)
    : record.resource && typeof record.resource === 'object'
      ? (record.resource as Record<string, unknown>)
      : undefined
  const mediaType =
    (typeof record.mediaType === 'string' && record.mediaType) ||
    (typeof record.mimeType === 'string' && record.mimeType) ||
    (typeof nested?.mediaType === 'string' && nested.mediaType) ||
    (typeof nested?.mimeType === 'string' && nested.mimeType) ||
    ''
  const name =
    (typeof record.filename === 'string' && record.filename) ||
    (typeof record.name === 'string' && record.name) ||
    (typeof record.title === 'string' && record.title) ||
    (typeof nested?.filename === 'string' && nested.filename) ||
    (typeof nested?.name === 'string' && nested.name) ||
    (typeof nested?.title === 'string' && nested.title) ||
    (typeof record.path === 'string' && record.path.split(/[\\/]/).filter(Boolean).at(-1)) ||
    (typeof nested?.uri === 'string' && nested.uri.split(/[\\/]/).filter(Boolean).at(-1)) ||
    ''
  const bytes =
    typeof record.bytes === 'number' ? record.bytes
      : typeof record.size === 'number' ? record.size
      : typeof nested?.bytes === 'number' ? nested.bytes
      : typeof nested?.size === 'number' ? nested.size
      : undefined
  const width = typeof record.width === 'number' ? record.width : typeof nested?.width === 'number' ? nested.width : undefined
  const height = typeof record.height === 'number' ? record.height : typeof nested?.height === 'number' ? nested.height : undefined

  const isImage = type === 'image' || mediaType.startsWith('image/')
  if (isImage) {
    const src = imageSrcOf(record, nested)
    const subtype = mediaType.startsWith('image/') ? mediaType.slice(6).toUpperCase() : ''
    const dims = width && height ? `${width}×${height}` : ''
    const size = bytes !== undefined ? formatBytes(bytes) : ''
    const meta = [subtype, dims, size].filter(Boolean).join(' · ')
    if (src) {
      return (
        <figure className="rt-report-image-card">
          <img className="rt-report-image" src={src} alt={name || t('reportImageAttachment')} loading="lazy" />
          {(name || meta) && <figcaption>{[name, meta].filter(Boolean).join(' · ')}</figcaption>}
        </figure>
      )
    }
    return (
      <div className="rt-report-attachment" data-kind="image">
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="2" y="3" width="12" height="10" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="5.5" cy="6.5" r="1" fill="currentColor" />
          <path d="M3.2 11.5 6.8 8.2 9.2 10.4 11 8.8 13.2 11.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <strong>{name || t('reportImageAttachment')}</strong>
        {meta && <small>{meta}</small>}
      </div>
    )
  }

  const isFile = type === 'file' || type === 'document' || type === 'resource' || type === 'audio' || type === 'video' || !!name
  if (isFile) {
    const meta = [mediaType && mediaType.split('/').at(-1)?.toUpperCase(), bytes !== undefined ? formatBytes(bytes) : ''].filter(Boolean).join(' · ')
    return (
      <div className="rt-report-attachment" data-kind="file">
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M4 2.2h5.2L12.5 5.5v8.3a.8.8 0 0 1-.8.8H4a.8.8 0 0 1-.8-.8V3a.8.8 0 0 1 .8-.8Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          <path d="M9 2.4v3.3h3.3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </svg>
        <strong>{name || t('reportFileAttachment')}</strong>
        {meta && <small>{meta}</small>}
      </div>
    )
  }

  const fallbackText = typeof record.text === 'string' ? record.text.trim().slice(0, 120) : ''
  return (
    <div className="rt-report-attachment" data-kind="unknown">
      <strong>{t('reportUnknownAttachment')}</strong>
      {(type || fallbackText) && <small>{[type, fallbackText].filter(Boolean).join(' · ')}</small>}
    </div>
  )
}

function ReportBody({ message, t, id, clamp }: { clamp: boolean; message: Message; t: Text; id: string }) {
  const content = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false), [full, setFull] = useState(false)
  useLayoutEffect(() => {
    if (!clamp) return
    const element = content.current!
    const measure = () => setLong(element.getBoundingClientRect().height > 260)
    measure()
    const observer = typeof ResizeObserver !== 'undefined' && new ResizeObserver(measure)
    if (observer) observer.observe(element)
    return () => { if (observer) observer.disconnect() }
  }, [message, clamp])
  return <div id={id} className="rt-report">
    <div className="rt-report-window" data-full={!clamp || (long && full) || undefined} id={id + '-body'}>
      <div className="rt-team-trigger-body" ref={content}>
        {message.scope && (
          <div className="rt-report-meta">
            <span className="rt-report-scope-tag">{t('reportScopeLabel')}</span>
            <span className="rt-report-scope-value">{message.scope}</span>
          </div>
        )}
        {message.omitted && <small>{t('reportAlreadySent')}</small>}
        {message.parts.map((part, i) => 'text' in part
          ? part.text.trim() && <MarkdownText key={i} text={part.text} omitHtml labels={{
            code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes'),
          }} /> : <AttachmentBlock key={i} block={part.block} t={t} />)}
      </div>
    </div>
    {long && <footer data-clamped={!full || undefined}><button type="button" aria-controls={id + '-body'} aria-expanded={full}
      onClick={() => setFull(!full)}>{t(full ? 'reportCollapse' : 'reportExpand')}</button></footer>}
  </div>
}

function ClosingNote({ message, t }: { message: Message; t: Text }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <div className="rt-closing-note">
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
      {t(open ? 'reportHideClosingNote' : 'reportShowClosingNote')}
    </button>
    {open && <ReportBody clamp={false} id={id} message={message} t={t} />}
  </div>
}

export function TeamMessageCard({ message, name, time, t, fromParent = false }: { fromParent?: boolean; message: ReportMessage; name: string; time: number; t: Text }) {
  const [open, setOpen] = useState(fromParent)
  const id = useId()
  const date = new Date(time)
  const title = t('messageFrom').replace('{name}', () => name)
  const relation = message.relation ? t(relationLabels[message.relation]) : undefined
  const status = message.status && Object.hasOwn(statusLabels, message.status) ? statusLabels[message.status] : undefined
  const markdown = fromParent ? '' : teamMessagePreviewMarkdown(message)
  const summary = useMemo(() => fromParent ? '' : extractMarkdownPlainText(markdown, { mode: 'first-line' }), [fromParent, markdown])
  const alert = message.settled && message.status && message.status !== 'completed'
  return <section className="rt-team-trigger" data-turn-trigger data-alert={alert || undefined} data-status={message.status}>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span className="rt-report-sender">
        {title}
        {relation && <span className="rt-report-relation-tag">{relation}</span>}
        {message.settled && <span className="rt-report-status">{' · ' + t(status ?? 'reportEnded')}</span>}
      </span>
      {!open && !fromParent && <span className="rt-report-summary">{summary}</span>}
      <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
      <IconChevronDownOutlineRegular size={12} />
    </button>
    {open && <ReportBody clamp={fromParent} id={id} message={message} t={t} />}
    {message.closingNote && <ClosingNote message={message.closingNote} t={t} />}
  </section>
}

// Native turn sources return stable immutable arrays. All seats reading the same
// pair share the fold, and dropping an event window also releases its cache.
type Rows = readonly ContextMessageNode[]
const folds = new WeakMap<Rows, WeakMap<Rows, ReturnType<typeof foldTurnReports>>>()
function useTurnReports(useChat: Props<NodeKind>['useChat'], turn: number) {
  const triggerSource = useChat(s => s.nodes.turnDataSource(turn, 'turn-trigger'))
  const contextSource = useChat(s => s.nodes.turnDataSource(turn, 'context'))
  const triggers = useSyncExternalStore(triggerSource.subscribe, triggerSource.getSnapshot)
  const contexts = useSyncExternalStore(contextSource.subscribe, contextSource.getSnapshot)
  let byContext = folds.get(triggers)
  if (!byContext) {
    byContext = new WeakMap()
    folds.set(triggers, byContext)
  }
  let reports = byContext.get(contexts)
  if (!reports) {
    reports = foldTurnReports(triggers, contexts)
    byContext.set(contexts, reports)
  }
  return { contexts, reports }
}

export function registerTeamTrigger(ctx: Context, call: Ui['call'], t: Text) {
  const slot = 'conversation.chat.node'
  // Several historical cards can share a sender. Share the lookup while it is in flight.
  const pending = new Map<string, Promise<Sender>>()
  function Report({ message, sessionId, time, fallback, moved }: {
    message: ReportMessage; sessionId: string; time: number; fallback: ReactNode; moved?: boolean
  }) {
    const { senderId, senderName } = message
    const key = JSON.stringify([sessionId, senderId, senderName])
    const [resolved, resolve] = useState<{ key: string; sender: Sender }>()
    useEffect(() => {
      let live = true
      let lookup = pending.get(key)
      if (!lookup) {
        lookup = call('teamMessageSender', { sessionId, senderId, senderName }).finally(() => pending.delete(key))
        pending.set(key, lookup)
      }
      lookup.then(sender => { if (live) resolve({ key, sender }) }, () => { if (live) resolve({ key, sender: null }) })
      return () => { live = false }
    }, [key, sessionId, senderId, senderName])
    if (resolved?.key !== key) return moved ? null : fallback
    if (!resolved.sender) return fallback
    if (moved) return null
    const alias = senderName && !/^(?:role-|rt-(?:root|child)-|lead$)/.test(senderName) ? senderName : undefined
    return <TeamMessageCard fromParent={resolved.sender.fromParent} message={message} name={resolved.sender.name ?? alias ?? t('messageMember')} time={time} t={t} />
  }

  // Only move context rows inside the native fold range. Partially loaded turns
  // without a visible process controller keep their reports at the original seat.
  function inProcess(seq: number, { node, turnProcess }: Pick<Props<NodeKind>, 'node' | 'turnProcess'>) {
    const loc = node.location
    if (!turnProcess || turnProcess.foldable === false || (loc?.kind !== 'turn' && loc?.kind !== 'step') ||
        loc.turn?.turn === undefined || !(loc.turn.start || loc.turn.end)) return false
    const { processStartSeq, answerAnchorSeq } = turnProcess.spec
    return seq >= processStartSeq && (loc.turn.status !== 'closed' || answerAnchorSeq === null || seq < answerAnchorSeq)
  }

  function ProcessReports(props: Props<'turn-process'>) {
    const { node, useChat, sessionId } = props
    const { contexts, reports } = useTurnReports(useChat, node.data.turn)
    return <>{contexts.filter(row => inProcess(row.seq, props)).map(row => {
      if (isSilentTeamNotice(row.source)) return null
      const report = reports.get(row.seq)
      return report && !report.consumed && <Report key={row.seq} message={report.message} sessionId={sessionId} time={row.time} fallback={null} />
    })}</>
  }

  type RowProps = Props<'turn-trigger' | 'context'>
  function reportRow(props: RowProps, native: ReactNode, message: ReportMessage | null, moved = false) {
    const { node, sessionId } = props
    return message ? <Report key={sessionId + ':' + node.data.seq} message={message} sessionId={sessionId} time={node.data.time} fallback={native}
      moved={moved} /> : native
  }

  function TurnRow({ props, native, turn }: { props: RowProps; native: ReactNode; turn: number }) {
    const { reports } = useTurnReports(props.useChat, turn)
    const report = reports.get(props.node.data.seq)
    if (!report) return reportRow(props, native, teamMessage(props.node.data))
    const moved = report.consumed || (props.node.kind === 'context' && inProcess(props.node.data.seq, props))
    return reportRow(props, native, report.message, moved)
  }

  function register<K extends NodeKind>(key: K, render: (props: Props<K>, native: ReactNode) => ReactNode) {
    function Routed(props: Props<K>) {
      const entry = ctx.slots.entries(slot).find(e => e.options.key === key && e.locale === 'chat' && e.component !== Routed)
      const Native = entry?.component as ComponentType<Props<K>> | undefined
      const native = Native ? <Native {...props} /> : null
      return /^rt-(root|child)-/.test(props.sessionId) ? render(props, native) : native
    }
    ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key, priority: -1, locale: 'chat' }, Routed))
  }
  register('turn-process', (props, native) => <>{native}<ProcessReports key={props.sessionId + ':' + props.node.data.turn} {...props} /></>)
  for (const key of ['turn-trigger', 'context'] as const) {
    register(key, (props, native) => {
      const { data } = props.node
      if (isSilentTeamNotice(data.source)) return null
      const location = props.node.location
      const turn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn?.turn : undefined
      return turn === undefined ? reportRow(props, native, teamMessage(data)) : <TurnRow props={props} native={native} turn={turn} />
    })
  }
}
