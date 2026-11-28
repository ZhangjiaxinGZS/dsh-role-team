import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ContextMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { extractMarkdownPlainText, IconChevronDownOutlineRegular, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { foldTurnReports, teamMessage, type Message, type ReportMessage } from './team-report-folding.js'
import type { Ui } from '../ui.js'

export { teamMessage } from './team-report-folding.js'

type Input = Pick<ContextMessageNode, 'source' | 'content'>
type NodeKind = 'turn-trigger' | 'context' | 'turn-process'
type Props<K extends NodeKind> = PropsRuntime<'conversation.chat.node', K> & PropsLocale<'chat'>
type Sender = { name: string | null; fromParent?: boolean } | null
type Text = Ui['t']

const statusLabels: Readonly<Partial<Record<string, Parameters<Text>[0]>>> = {
  completed: 'reportCompleted', aborted: 'reportAborted', interrupted: 'reportAborted', error: 'reportError', failed: 'reportError',
  'max-tokens': 'reportLimit', refusal: 'reportRefused',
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
        {message.omitted && <small>{t('reportAlreadySent')}</small>}
        {message.parts.map((part, i) => 'text' in part
          ? part.text.trim() && <MarkdownText key={i} text={part.text} omitHtml labels={{
            code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes'),
          }} /> : <pre key={i}>{JSON.stringify(part.block, null, 2)?.slice(0, 8000)}</pre>)}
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
  const status = message.status && Object.hasOwn(statusLabels, message.status) ? statusLabels[message.status] : undefined
  const markdown = fromParent ? '' : message.parts.flatMap(part => 'text' in part ? [part.text] : []).join('\n')
  const summary = useMemo(() => fromParent ? '' : extractMarkdownPlainText(markdown, { mode: 'first-line' }), [fromParent, markdown])
  const alert = message.settled && message.status && message.status !== 'completed'
  return <section className="rt-team-trigger" data-turn-trigger data-alert={alert || undefined} data-status={message.status}>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span className="rt-report-sender">{title}{message.settled && <span className="rt-report-status">{' · ' + t(status ?? 'reportEnded')}</span>}</span>
      {!open && !fromParent && <span className="rt-report-summary">{summary}</span>}
      <time dateTime={date.toISOString()} title={date.toLocaleString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
      <IconChevronDownOutlineRegular size={12} />
    </button>
    {open && <ReportBody clamp={fromParent} id={id} message={message} t={t} />}
    {message.closingNote && <ClosingNote message={message.closingNote} t={t} />}
  </section>
}

function syncSnapshot({ source, content }: Input, t: Text) {
  if (!source || typeof source !== 'object' || !('kind' in source) ||
      (source.kind !== 'team-policy' && source.kind !== 'team-brief')) return null
  const text = content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
  if (source.kind === 'team-policy') {
    const mode = Reflect.get(source, 'mode')
    const name = mode === 'custom' ? 'policyCustom' : mode === 'balanced' ? 'policyBalanced' : 'policyDelegate'
    return { policy: true, title: t('policySynced') + ' · ' + t(name),
      body: text.replace(/^<team-leader-policy\b[^>]*>\r?\n?/, '').replace(/\r?\n?<\/team-leader-policy>\s*$/, '') }
  }
  const body = text
    .replace(/^<team-brief-update\b[^>]*>\r?\n?/, '').replace(/\r?\n?<\/team-brief-update>\s*$/, '')
    .replace(/^(?:说明：用户最新直接指令的优先级始终高于本简报。|Note: The user’s latest direct instruction always overrides this brief\.)\r?\n/, '')
  return { body, policy: false, title: t('briefSynced') + ' · ' + t(Reflect.get(source, 'updatedBy') === 'leader' ? 'briefUpdatedByLeader' : 'briefUpdatedByUser') }
}

function SyncNotice({ notice, time, t }: { notice: NonNullable<ReturnType<typeof syncSnapshot>>; time: number; t: Text }) {
  const [open, setOpen] = useState(false)
  const id = useId(), date = new Date(time)
  return <section className="rt-team-trigger" data-brief-notice={!notice.policy || undefined} data-policy-notice={notice.policy || undefined}>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span>{notice.title}</span>
      <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
      <IconChevronDownOutlineRegular size={12}/>
    </button>
    {open && <div id={id} className="rt-team-trigger-body"><MarkdownText text={notice.body} omitHtml labels={{
      code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') }, footnotes: t('footnotes'),
    }}/></div>}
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
      const notice = syncSnapshot(row, t)
      if (notice) return <SyncNotice key={row.seq} notice={notice} time={row.time} t={t}/>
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
      const notice = syncSnapshot(data, t)
      if (notice) return props.node.kind === 'context' && inProcess(data.seq, props)
        ? null : <SyncNotice notice={notice} time={data.time} t={t}/>
      const location = props.node.location
      const turn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn?.turn : undefined
      return turn === undefined ? reportRow(props, native, teamMessage(data)) : <TurnRow props={props} native={native} turn={turn} />
    })
  }
}
