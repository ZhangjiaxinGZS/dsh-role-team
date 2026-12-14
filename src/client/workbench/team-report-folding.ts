import type { ContextMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'

type Input = Pick<ContextMessageNode, 'source' | 'content'>
type Row = Input & Pick<ContextMessageNode, 'seq'>

export function teamMessage({ source, content }: Input) {
  if (!source || typeof source !== 'object' || !('kind' in source) ||
      (source.kind !== 'agent-message' && source.kind !== 'team-message' && source.kind !== 'subagent-settled')) return null
  const field = (key: string) => {
    const value: unknown = Reflect.get(source, key)
    return typeof value === 'string' && value.length && value.length <= 256 ? value : undefined
  }
  // Relay prefixes can share a text block with the message or occupy their own block.
  const parts: Array<{ text: string } | { block: unknown }> = []
  for (const block of content) {
    const prev = parts.at(-1)
    if (block.type !== 'text') parts.push({ block })
    else if (prev && 'text' in prev) prev.text += block.text
    else parts.push({ text: block.text })
  }
  let alias: string | undefined
  let settled = source.kind === 'subagent-settled'
  let status = field('stopReason')
  let omitted = false
  const first = parts[0]
  if (first && 'text' in first) {
    const triggerNotice = /^\s*这条通知触发了本轮回复。[ \t]*(?:\r?\n|$)/
    const text = first.text.replace(triggerNotice, '')
    const federationSettlement = source.kind === 'agent-message' && field('deliveryKind') === 'settlement'
    const named = federationSettlement
      ? /^\[([^\r\n]+?) \(gen \d+\) · turn \d+ · (?:human|agent|mixed|system) · ([a-z-]+)(?: · 部分结果)?\](?:\r?\n|$)/.exec(text)
      : null
    const legacy = federationSettlement && !named
      ? /^([^\r\n·]+) · turn \d+ · (?:human|agent|mixed|system) · ([a-z-]+)(?: · 部分结果)?(?:\r?\n|$)/.exec(text)
      : null
    const senderSeatId = field('senderSeatId')
    const settlement = named ?? (senderSeatId === undefined || senderSeatId === legacy?.[1] ? legacy : null)
    if (settlement) {
      first.text = text.slice(settlement[0].length)
      const reason = settlement[2]
      if (reason !== 'completed') {
        settled = true
        status ??= reason
      }
    } else if (settled) {
      // The host may emit the envelope, marker and answer in separate text blocks.
      const prefix = /^Background subagent ([^\r\n]{1,256}?) (finished and will do no further work unless you send it more\.|finished\. It cannot receive follow-up messages\.|was stopped before it finished\.|ran out of room before it finished\.|declined the task\.|failed before it finished\.|ended abnormally \([^\r\n)]*\) before it finished\.)/.exec(text)
      alias = prefix?.[1]
      const summary = field('summary')
      let body = prefix ? text.slice(prefix[0].length) : summary && text.startsWith(summary) ? text.slice(summary.length) : text
      if (!status && prefix) {
        const line = prefix[2]
        status = line.startsWith('finished') ? 'completed' : line.startsWith('was stopped') ? 'aborted'
          : line.startsWith('ran out') ? 'max-tokens' : line.startsWith('declined') ? 'refusal'
          : line.startsWith('failed') ? 'error' : 'unknown'
      }
      omitted = /^\s*It sent you a message just before finishing, so its closing message is omitted\./.test(body)
      // Native notices have a dedicated marker block. Preserve significant Markdown
      // whitespace at the beginning of the following answer (e.g. an indented code block).
      if (content[1]?.type === 'text' && content[1].text === 'Its closing message:' && body.startsWith(content[1].text))
        body = body.slice(content[1].text.length)
      else body = body.replace(/^\s*(?:Its closing message:|It left no closing message\.|It sent you a message just before finishing, so its closing message is omitted\.)[ \t]*(?:\r?\n)?/, '')
      first.text = body.replace(triggerNotice, '')
    } else {
      const prefix = /^Agent ([^\r\n]{1,256}?) sent a message:[ \t]?/.exec(text)
      alias = prefix?.[1]
      first.text = (prefix ? text.slice(prefix[0].length) : text).replace(triggerNotice, '')
    }
  }
  return { senderId: field('senderSessionId') ?? field('senderId'), senderName: field('senderName') ?? alias, parts, settled, status, omitted }
}

export type Message = NonNullable<ReturnType<typeof teamMessage>>
export type ReportMessage = Message & { closingNote?: Message }

type FoldedReport = { message: ReportMessage; consumed?: true }

/** Both sources belong to one turn. Sequence numbers order events across slots. */
export function foldTurnReports(triggers: readonly Row[], contexts: readonly Row[]): ReadonlyMap<number, FoldedReport> {
  const reports = new Map<number, FoldedReport>()
  const pending = new Map<string, number>()
  for (const row of [...triggers, ...contexts].sort((a, b) => a.seq - b.seq)) {
    const message = teamMessage(row)
    if (!message) continue
    reports.set(row.seq, { message })
    const sender = message.senderId ? 'id:' + message.senderId : message.senderName && 'name:' + message.senderName
    if (!sender) continue
    if (!message.settled) {
      pending.set(sender, row.seq)
      continue
    }
    const preceding = pending.get(sender)
    pending.delete(sender)
    if (preceding === undefined || (message.status && message.status !== 'completed')) continue
    const report = reports.get(preceding)!.message
    const hasNote = message.parts.some(part => 'block' in part || part.text.trim())
    reports.set(preceding, { message: { ...report, settled: true, status: 'completed',
      ...(hasNote && { closingNote: message }) } })
    reports.set(row.seq, { message, consumed: true })
  }
  return reports
}
