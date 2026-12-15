import type {} from '@deepseek-ai/dsh-tool-registry-ptc/client'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition, ToolCallBlock, ToolResultNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { trainingReceipt, trainingRecord, trainingRecordType, type TrainingReceipt } from '../../shared/role-diff.js'

type Change = TrainingReceipt['changes'][number] | { field: 'name' | 'summary' | 'body'; savedText: string }
export type Receipt = {
  callId: string; seq: number; revision?: number; summary: TrainingReceipt['summary']; changes: Change[]
  source?: 'session' | 'agy-text'
}
const legacy = {
  update_role: ['已保存「', 'Saved role profile', '已保存角色设定'],
  remember_experience: ['已记住经验「', 'Added experience', '新增经验'],
  revise_experience: ['已修订经验「', 'Revised experience', '修订经验'],
  delete_experience: ['已删除经验「', 'Deleted experience', '删除经验'],
} as const
type Tool = keyof typeof legacy
const isTrainingTool = (name: unknown): name is Tool => typeof name === 'string' && Object.hasOwn(legacy, name)
const toolNames = Object.keys(legacy) as Tool[]
const rolePrefixes = {
  name: /^(?:更新名称|Updated name\b)/,
  summary: /^(?:更新职责简介|Updated duty summary\b)/,
  body: /^(?:更新正文|正文新增|Updated instructions\b|Added section\b)/,
}
const roleConfirmations = Object.values(rolePrefixes)
const confirmations = {
  remember_experience: /^(?:新增经验|Added experience\b)/,
  revise_experience: /^(?:修订经验|Revised experience\b)/,
  delete_experience: /^(?:删除经验|Deleted experience\b)/,
}
function confirmed(text: string, name: Tool) {
  return text.startsWith(legacy[name][0]) || text === 'Saved to your role profile.' || text === '已记入角色档案。'
    || (name === 'update_role' ? roleConfirmations.some(re => re.test(text)) : confirmations[name].test(text))
}

function objectArgs(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

type Outcome = Pick<ToolResultNode, 'content' | 'error' | 'meta'> & { isError?: boolean }
function structured(callId: string, seq: number, meta: unknown): Receipt | null {
  const parsed = trainingReceipt.safeParse(meta)
  return parsed.success && parsed.data.changes.length ? { ...parsed.data, callId, seq } : null
}

function receipt(callId: string, seq: number, name: string, raw: unknown, result: Outcome): Receipt | null {
  const mirror = name === 'agy_tool'
  if (result.isError || result.error) return null
  const wrapper = mirror ? objectArgs(raw) : null
  const tool = mirror ? wrapper?.tool : name
  if (!isTrainingTool(tool)) return null
  if (result.meta !== undefined && !(mirror && result.meta === null)) return structured(callId, seq, result.meta)

  const args = objectArgs(mirror ? wrapper?.input : raw)
  if (!args) return null
  const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
  if (!confirmed(text, tool) || /^(?:Error:|已保存，无新改动。|Already saved\.)/im.test(text)) return null
  if (/^(?:更新(?:名称|职责简介|正文)|正文新增|(?:新增|修订|删除)经验)失败/.test(text)) return null
  if (/^(?:Updated (?:name|instructions|duty summary)|(?:Added|Revised|Deleted) experience) failed\b/i.test(text)) return null
  const [, en, zh] = legacy[tool]
  const changes: Change[] = []
  if (tool === 'update_role') {
    const parts = text.split(/；| · /)
    const specific = roleConfirmations.some(re => re.test(text))
    for (const field of ['name', 'summary', 'body'] as const) {
      const value = args[field]
      if (specific && !parts.some(part => rolePrefixes[field].test(part))) continue
      if (typeof value === 'string') changes.push({ field, savedText: value })
    }
  } else if (tool === 'delete_experience') {
    if (typeof args.memoryId !== 'string' || !args.memoryId) return null
    // Old mirrors have no deleted body. Never manufacture a removal patch from input.
    const title = /[「“]([^」”]+)[」”]/.exec(text)?.[1] ?? args.memoryId
    changes.push({ field: 'deletedExperience', title, body: '' })
  } else {
    if (typeof args.body !== 'string') return null
    changes.push({ field: tool === 'revise_experience' ? 'revisedExperience' : 'newExperience',
      title: typeof args.title === 'string' ? args.title : Array.from(args.body.split('\n')[0]).slice(0, 80).join(''), body: args.body })
  }
  if (!changes.length) return null
  return { callId, seq, summary: { en, zh }, changes, ...(mirror && { source: 'agy-text' as const }) }
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'role-team-training-change': Receipt }
}

// Plugin records travel as opaque events, outside the host's SessionEventMap.
function isChangeRecord(event: SessionEventLike) {
  const type: string = event.type
  return type === 'role-team/training-change'
    || (type === trainingRecordType && 'ignorable' in event && event.ignorable === true)
}

function settled(event: SessionEventLike, start?: SessionEventLike): Receipt | null {
  if (isChangeRecord(event)) {
    const parsed = trainingRecord.safeParse(event.data)
    if (!parsed.success || !parsed.data.receipt.changes.length) return null
    return { ...parsed.data.receipt, callId: parsed.data.callId, seq: event.seq, source: 'session' }
  }
  if (event.type === 'tool/ptc-dispatch') {
    const d = event.data
    if (start?.type === 'tool/ptc-dispatch-start' && start.data.name !== d.name) return null
    return receipt(d.subCallId, event.seq, d.name, d.arguments, d)
  }
  if (event.type === 'tool/result' && start?.type === 'tool/call') {
    const { message, error, meta } = event.data
    return receipt(message.source.callId, event.seq, start.data.name, start.data.arguments, { ...message, error, meta })
  }
  return null
}

// A bridge dispatch can settle before the model emits run_code under a different ID.
export const trainingChangeDefinition: ConversationNodeDefinition<Receipt | null> = {
  kind: 'role-team-training-change',
  target: 'chat',
  match(event) {
    // Use a separate assembly key so a later tool result cannot replace a durable receipt.
    if (isChangeRecord(event)) return { id: 'receipt/' + event.seq, role: 'start' }
    if (event.type === 'tool/call' && (isTrainingTool(event.data.name)
      || (event.data.name === 'agy_tool' && isTrainingTool(objectArgs(event.data.arguments)?.tool))))
      return { id: event.data.callId, role: 'start' }
    if (event.type === 'tool/result' && (!('surfaceOp' in event) || event.surfaceOp === 'append')) {
      // Native results carry only the call ID. Discard unrelated results before allocating a context.
      const { meta, message } = event.data
      if ((meta && typeof meta === 'object' && 'kind' in meta && meta.kind === 'role-team-change')
        || (meta == null && message.content.some(b => b.type === 'text'
          && toolNames.some(name => confirmed(b.text.trimStart(), name)))))
        return { id: message.source.callId, role: 'update' }
    }
    if ((event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') && isTrainingTool(event.data.name))
      return { id: event.data.subCallId, role: 'start' } // A settlement also carries the call arguments on historical windows without a start.
    return null
  },
  start: (_, match) => settled(match.event),
  update: (context, match) => settled(match.event, context.start?.event),
  buildViewNode({ start, state, key, id }) {
    if (!start || !state) return null
    return { key, id, kind: 'role-team-training-change', target: 'chat', anchorSeq: start.event.seq,
      location: start.location, visibility: 'hidden', data: state } satisfies ChatNode<'role-team-training-change'>
  },
}

export function trainingChanges(roots: readonly ToolCallBlock[], projected: readonly Receipt[] = []): Receipt[] {
  const candidates = [...projected]
  function visit(node: ToolCallBlock) {
    if ('kind' in node && node.kind === 'tool-result' && node.call?.name === node.name) {
      const saved = receipt(node.callId, node.seq, node.name, node.call.argsRaw, node)
      if (saved) candidates.push(saved)
    }
    node.subCalls.forEach(visit)
  }
  roots.forEach(visit)
  // Reverse MCP may assign a different call ID to a mirror in the same turn.
  const authoritative = projected.some(r => r.source === 'session')
  const calls = new Set<string>(), revisions = new Set<number>()
  const rank = (r: Receipt) => {
    const patched = r.changes.some(c => ('hunks' in c && c.hunks?.length)
      || ('titleHunks' in c && c.titleHunks?.length) || ('routingHunks' in c && c.routingHunks?.length))
    return (r.revision ? 4 : 0) + (patched ? 2 : 0) + (r.source === 'session' ? 1 : 0)
  }
  return candidates.sort((a, b) => rank(b) - rank(a)).filter(r => {
    if (authoritative && r.source === 'agy-text') return false
    if (calls.has(r.callId) || (r.revision !== undefined && revisions.has(r.revision))) return false
    calls.add(r.callId)
    if (r.revision !== undefined) revisions.add(r.revision)
    return true
  }).sort((a, b) => a.seq - b.seq)
}
