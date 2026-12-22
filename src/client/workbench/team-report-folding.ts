import type { ContextMessageNode } from '@deepseek-ai/dsh-client-ui-conversation/client'

type Input = Pick<ContextMessageNode, 'source' | 'content'>
type Row = Input & Pick<ContextMessageNode, 'seq'>

const TRIGGER_NOTICE = /^\s*这条通知触发了本轮回复。[ \t]*(?:\r?\n|$)/
const BRACKETED_SETTLEMENT_HEADER =
  /^\[([^\r\n]+?) \(gen (\d+)\) · turn (\d+) · (human|agent|mixed|system) · ([a-z-]+)(?: · (?:部分结果|partial result))?\](?:\r?\n|$)/
const LEGACY_SETTLEMENT_HEADER =
  /^([^\r\n·]+) · turn (\d+) · (human|agent|mixed|system) · ([a-z-]+)(?: · (?:部分结果|partial result))?(?:\r?\n|$)/
const DIRECT_MESSAGE_HEADER =
  /^\[(上级来信|下属来信|同级来信|Supervisor message|Direct report(?: message)?|Peer message) · [^\r\n\]]+\](?:[ \t]+(?:纯文字不会发回同级[^\r\n]*|Plain text is not sent back[^\r\n]*))?[ \t]*$/
const DIRECT_MESSAGE_SCOPE =
  /^(?:本次派单范围|Current assignment scope|Delegated scopes)(?:[\s:：[\u3000](.*))?$/i
const SIBLING_HINT_LINE =
  /^(?:纯文字不会发回同级。|Plain text is not sent back\.)[^\r\n]*$/

export type DirectMessageRelation = 'parent' | 'child' | 'peer'

export interface DirectMessageFraming {
  readonly relation?: DirectMessageRelation
  readonly scope?: string
  readonly body: string
}

function parseRelation(label: string): DirectMessageRelation {
  if (label === '上级来信' || label === 'Supervisor message') return 'parent'
  if (label === '同级来信' || label === 'Peer message') return 'peer'
  return 'child'
}

function parseScopeText(line: string): string | undefined {
  const bracket = /\[[^\r\n\]]*\]/.exec(line)
  if (bracket) {
    try {
      const parsed: unknown = JSON.parse(bracket[0])
      if (Array.isArray(parsed)) {
        const items = parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        if (items.length) return items.join(', ')
      }
    } catch { /* Fall back to plain-text parsing below. */ }
  }
  const rest = line
    .replace(/^(?:本次派单范围|Current assignment scope|Delegated scopes)[\s:：\u3000]*/i, '')
    .replace(/(?:。|\.\s+)(?:未列出的共享或相邻项|Confirm unlisted shared)[\s\S]*$/i, '')
    .trim()
    .replace(/[。.]$/, '')
    .trim()
  return rest || undefined
}

export interface FederationSettlementHeader {
  readonly label: string
  readonly generation?: number
  readonly turn: number
  readonly origin: 'human' | 'agent' | 'mixed' | 'system'
  readonly reason: string
  readonly partial: boolean
  readonly bracketed: boolean
  readonly bodyOffset: number
}

export function parseFederationSettlementHeader(
  rawText: string,
  senderSeatId?: string,
): FederationSettlementHeader | null {
  const lead = TRIGGER_NOTICE.exec(rawText)
  const prefixLen = lead ? lead[0].length : 0
  const text = prefixLen ? rawText.slice(prefixLen) : rawText
  const named = BRACKETED_SETTLEMENT_HEADER.exec(text)
  if (named) {
    return {
      label: named[1],
      generation: Number(named[2]),
      turn: Number(named[3]),
      origin: named[4] as FederationSettlementHeader['origin'],
      reason: named[5],
      partial: / · (?:部分结果|partial result)\](?:\r?\n|$)/.test(named[0]),
      bracketed: true,
      bodyOffset: prefixLen + named[0].length,
    }
  }
  const legacy = LEGACY_SETTLEMENT_HEADER.exec(text)
  if (!legacy) return null
  if (senderSeatId !== undefined && senderSeatId !== legacy[1]) return null
  return {
    label: legacy[1],
    turn: Number(legacy[2]),
    origin: legacy[3] as FederationSettlementHeader['origin'],
    reason: legacy[4],
    partial: / · (?:部分结果|partial result)(?:\r?\n|$)/.test(legacy[0]),
    bracketed: false,
    bodyOffset: prefixLen + legacy[0].length,
  }
}

/**
 * Extract structured metadata (sender relation & assignment scope) and strip
 * leading federated direct-message framing lines so both collapsed previews and
 * expanded card bodies show clean human-facing content.
 */
export function extractDirectMessageFraming(rawText: string): DirectMessageFraming {
  const lines = rawText.replace(TRIGGER_NOTICE, '').split(/\r?\n/)
  let i = 0
  let relation: DirectMessageRelation | undefined
  let scope: string | undefined
  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (!trimmed) {
      i++
      continue
    }
    const header = !relation ? DIRECT_MESSAGE_HEADER.exec(trimmed) : null
    if (header) {
      relation = parseRelation(header[1])
      i++
      continue
    }
    if (DIRECT_MESSAGE_SCOPE.test(trimmed)) {
      scope ??= parseScopeText(trimmed)
      i++
      continue
    }
    if (SIBLING_HINT_LINE.test(trimmed)) {
      i++
      continue
    }
    break
  }
  return { relation, scope, body: lines.slice(i).join('\n') }
}

export function stripDirectMessageFraming(rawText: string): string {
  return extractDirectMessageFraming(rawText).body
}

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
  let relation: DirectMessageRelation | undefined
  let scope: string | undefined
  const first = parts[0]
  if (first && 'text' in first) {
    const text = first.text.replace(TRIGGER_NOTICE, '')
    const federationSettlement = source.kind === 'agent-message' && field('deliveryKind') === 'settlement'
    const settlement = federationSettlement ? parseFederationSettlementHeader(text, field('senderSeatId')) : null
    if (settlement) {
      first.text = text.slice(settlement.bodyOffset)
      if (settlement.reason !== 'completed') {
        settled = true
        status ??= settlement.reason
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
      first.text = body.replace(TRIGGER_NOTICE, '')
    } else {
      const prefix = /^Agent ([^\r\n]{1,256}?) sent a message:[ \t]?/.exec(text)
      alias = prefix?.[1]
      const cleaned = (prefix ? text.slice(prefix[0].length) : text).replace(TRIGGER_NOTICE, '')
      const extracted = extractDirectMessageFraming(cleaned)
      relation = extracted.relation
      scope = extracted.scope
      first.text = extracted.body
    }
  }
  return {
    senderId: field('senderSessionId') ?? field('senderId'),
    senderName: field('senderName') ?? alias,
    parts,
    settled,
    status,
    omitted,
    ...(relation ? { relation } : {}),
    ...(scope ? { scope } : {}),
  }
}

export type Message = NonNullable<ReturnType<typeof teamMessage>>
export type ReportMessage = Message & { closingNote?: Message }

export function teamMessagePreviewMarkdown(message: Message): string {
  const raw = message.parts.flatMap((part) => ('text' in part ? [part.text] : [])).join('\n')
  return stripDirectMessageFraming(raw)
}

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
