import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventWindow, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useEffect, useState } from 'react'
import type { Ui } from '../ui.js'
import { parseFederationSettlementHeader, teamMessage } from './team-report-folding.js'

type TailProps = PropsRuntime<'conversation.chat.turnTail'>
type Receipt = { time: number; text: string; turn?: number }

// A child turn can finish without a notification (for example if its parent is
// offline). Only label a reply whose text actually arrived in the parent's log.
export function receivedReports(window: SessionEventWindow, child: string): Receipt[] {
  const receipts: Receipt[] = []
  const seen = new Set<string>()
  for (const { event } of window.entries) {
    const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : []
    for (const message of messages) {
      if (seen.has(message.id)) continue
      const source = message.source
      if (source.kind === 'agent-message') {
        if (!('deliveryKind' in source) || source.deliveryKind !== 'settlement') continue
        const from = 'from' in source ? source.from : undefined
        const sender = source.senderSessionId ?? (from && typeof from === 'object' && 'sessionId' in from ? from.sessionId : undefined)
        if (sender !== child) continue
        const text = message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
        const senderSeatId = 'senderSeatId' in source && typeof source.senderSeatId === 'string' ? source.senderSeatId : undefined
        const header = parseFederationSettlementHeader(text, senderSeatId)
        if (!header || header.reason !== 'completed' || ('turn' in source && source.turn !== header.turn)) continue
        seen.add(message.id)
        receipts.push({ time: event.time, turn: header.turn, text: text.slice(header.bodyOffset).trim() })
        continue
      }
      if (source.kind !== 'subagent-settled' || source.senderSessionId !== child) continue
      seen.add(message.id)
      const report = teamMessage(message)
      if (!report || report.omitted || (report.status && report.status !== 'completed')) continue
      receipts.push({ time: event.time, text: report.parts.flatMap(part => 'text' in part ? [part.text] : []).join('').trim() })
    }
  }
  return receipts
}

export function registerTeamReportTail(ctx: Context, ui: Pick<Ui, 'retain' | 'call' | 't'>) {
  // All visible turns of one child share one membership check and one parent event feed.
  type Listener = (name: string, receipts: readonly Receipt[]) => void
  type Feed = { listeners: Set<Listener>; name: string; receipts: Receipt[]; release?: () => void }
  // A federated root has no native parent projection. Share one roster poll per visible session.
  type ParentListener = (parent?: SessionId) => void
  type Membership = { listeners: Set<ParentListener>; parent?: SessionId; timer?: number }
  const memberships = new Map<SessionId, Membership>()
  function watchParent(child: SessionId, listener: ParentListener) {
    let membership = memberships.get(child)
    if (!membership) {
      const current: Membership = { listeners: new Set() }
      memberships.set(child, current)
      membership = current
      const poll = async () => {
        let parent: SessionId | undefined
        let repeat = true
        try {
          const roster = await ui.call('teamMentionRoster', { sessionId: child })
          repeat = roster?.scope === 'neighborhood'
          if (repeat && roster?.parentSessionId) parent = roster.parentSessionId as SessionId
        } catch { /* Retry after transient RPC failures. */ }
        if (memberships.get(child) !== current) return
        if (current.parent !== parent) {
          current.parent = parent
          for (const notify of current.listeners) notify(parent)
        }
        if (repeat) current.timer = window.setTimeout(poll, 2500)
      }
      void poll()
    }
    membership.listeners.add(listener)
    listener(membership.parent)
    return () => {
      membership.listeners.delete(listener)
      if (!membership.listeners.size) {
        window.clearTimeout(membership.timer)
        memberships.delete(child)
      }
    }
  }

  const feeds = new Map<string, Feed>()
  function watch(child: SessionId, parent: SessionId, listener: Listener) {
    const key = JSON.stringify([child, parent])
    let feed = feeds.get(key)
    if (!feed) {
      const current: Feed = { listeners: new Set(), name: '', receipts: [] }
      feeds.set(key, current)
      feed = current
      void (async () => {
        const member = await ui.call('teamMessageSender', { sessionId: child, senderId: parent })
        const name = member?.name
        if (!name || (child.startsWith('rt-root-') && member?.fromParent === false) || feeds.get(key) !== current) return
        const ref: SessionReference = ui.retain(parent)
        current.release = () => ref.release()
        await ref.ready
        if (feeds.get(key) !== current) return
        const source = ref.binding.eventSource
        const update = () => {
          const window = source.getSnapshot()
          if (current.name && (window.change.kind === 'settle-assistant' || (window.change.kind === 'append' &&
              !window.change.entries.some(({ event }) => event.type === 'agent/inbox/spliced' || event.type === 'user/message')))) return
          current.name = name
          current.receipts = receivedReports(window, child)
          for (const notify of current.listeners) notify(current.name, current.receipts)
        }
        const unsubscribe = source.subscribe(update)
        current.release = () => { unsubscribe(); ref.release() }
        update()
      })().catch(() => { /* Without confirmation, leave the tail empty. */ })
    }
    feed.listeners.add(listener)
    listener(feed.name, feed.receipts)
    return () => {
      feed.listeners.delete(listener)
      if (!feed.listeners.size) { feeds.delete(key); feed.release?.() }
    }
  }

  function ChildTail({ sessionId, turn, useChat, useSession }: TailProps) {
    const nativeParent = useSession(s => s.subagent?.address.parentSessionId)
    const federatedRoot = sessionId.startsWith('rt-root-')
    const [resolved, setResolved] = useState<SessionId>()
    useEffect(() => federatedRoot ? watchParent(sessionId, setResolved) : undefined, [federatedRoot, sessionId])
    const parent = federatedRoot ? resolved : nativeParent
    const text = useChat(snapshot => {
      for (const key of snapshot.locations.getTurn(turn.turn)) {
        const node = snapshot.nodes.get(key) as ChatNode | undefined
        if (node?.kind === 'turn-tail') return node.data.closing?.blocks.flatMap(b => b.kind === 'text' ? [b.text] : []).join(federatedRoot ? '\n' : '').trim() ?? ''
      }
      return ''
    })
    const until = useChat(snapshot => snapshot.timeline.turns.get(turn.turn + 1)?.start?.time ?? Infinity)
    const ended = turn.end?.time
    const [delivery, setDelivery] = useState<{ parent: SessionId; turn: number; name: string }>()
    useEffect(() => {
      if (!parent || !text || ended === undefined) return
      return watch(sessionId, parent, (name, receipts) => {
        const received = receipts.some(r => (r.turn === undefined ? r.time >= ended && r.time < until : r.turn === turn.turn) && r.text === text)
        setDelivery(prev => {
          if (!received) return undefined
          return prev?.parent === parent && prev.turn === turn.turn && prev.name === name ? prev : { parent, turn: turn.turn, name }
        })
      })
    }, [sessionId, parent, text, ended, until, turn.turn])
    return delivery && delivery.parent === parent && delivery.turn === turn.turn && text ? <small className="rt-report-delivered">{ui.t('reportDelivered').replace('{name}', () => delivery.name)}</small> : null
  }
  function ReportTail(props: TailProps) {
    return /^rt-(?:root|child)-/u.test(props.sessionId) && props.turn.end?.data.reason.kind === 'completed' ? <ChildTail key={props.sessionId} {...props} /> : null
  }
  const slot = 'conversation.chat.turnTail'
  ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'dsh-role-team.report' }, ReportTail))
}
