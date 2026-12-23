import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SkillProviderControl, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { Snapshot } from '../../shared/index.js'

import { readToolRegistry } from '../isolation/index.js'
import { inlineText, splitMemories } from '../../shared/memory-layering.js'
import { memoryContentHash, roleExperienceSkillName } from '../../shared/role-delta.js'

type MemorySnapshot = Pick<Snapshot, 'role' | 'memories'>

export interface MemoryLayeringOptions {
  /** Immutable generation baseline snapshot used for static system-prompt context(). */
  baseSnapshot?: () => MemorySnapshot
  /** Content hashes of memories at baseRoleRev, keyed by memory meta.id, for [New rN] / [Updated rN] tags. */
  baseMemoryHashes?: () => Readonly<Record<string, string>> | undefined
  /** Latest published revision number used in [New rN] / [Updated rN] tags. */
  revisionOf?: () => number | undefined
  /** Include exact memoryId in skill catalog/content and inline fallback (used by coaching CRUD tools). */
  includeMemoryId?: boolean
  /** Custom hint text when memories are exposed via the role-exp-* skill channel. */
  onDemandHint?: (count: number) => string
}

function skillName(id: string) {
  return roleExperienceSkillName(id)
}

function memoriesFingerprint(snapshot: MemorySnapshot) {
  return snapshot.memories
    .map(m => `${m.meta.id}:${memoryContentHash(m)}:${m.meta.load ?? ''}`)
    .sort()
    .join('|')
}

export function installMemoryLayering(
  agent: Agent,
  memory: () => MemorySnapshot,
  locale: 'zh' | 'en',
  scope: Context = agent.ctx,
  options?: MemoryLayeringOptions,
) {
  let control: SkillProviderControl | undefined
  let cached: {
    snapshot: MemorySnapshot
    fingerprint: string
    revision: number | undefined
    available: boolean
    plan: ReturnType<typeof splitMemories>
  } | undefined
  function channelAvailable(snapshot: MemorySnapshot) {
    const policy = snapshot.role.meta.tools
    return !!control && !control.signal.aborted && !policy?.deny?.includes('skill') &&
      (!policy?.allow || policy.allow.includes('skill')) &&
      // A PTC-only root exposes run_code, but no public lookup for individual bindings.
      // Keep bounded inline memory unless the skill loader is verifiably available.
      !!readToolRegistry(() => scope.get('tools')?.get('skill', agent))
  }
  function plan() {
    const snapshot = memory()
    const available = channelAvailable(snapshot)
    const revision = options?.revisionOf?.()
    const fingerprint = memoriesFingerprint(snapshot)
    if (!cached || cached.snapshot !== snapshot || cached.fingerprint !== fingerprint ||
      cached.revision !== revision || cached.available !== available) {
      cached = { snapshot, fingerprint, revision, available, plan: splitMemories(snapshot.memories, available) }
      control?.invalidate()
    }
    return cached.plan
  }
  scope.inject(['skills'], skillScope => {
    const registry = skillScope.skills
    registry.registerProvider(lifecycle => {
      control = lifecycle
      return {
        name: 'role-team-experience',
        async list(viewOptions: SkillViewOptions) {
          // Native scopes inherit providers. A child gets only its own seat's memories.
          if (viewOptions.scope !== agent) return []
          const { onDemand } = plan()
          if (!onDemand.length) return []
          // Native scope precedence beats rank. Reserve inherited names before naming our cards.
          const inherited = await registry.snapshot({ ...viewOptions, scope: scopeParentOf(agent) })
          const used = new Set(inherited.skills.map(s => s.name))
          const baseHashes = options?.baseMemoryHashes?.()
          const rev = options?.revisionOf?.()
          const candidates = onDemand.map((entry) => {
            const { meta } = entry
            const base = skillName(meta.id)
            let name = base
            for (let n = 2; used.has(name); n++) name = base + '-' + n
            used.add(name)
            let tag = ''
            if (baseHashes && rev !== undefined) {
              const prevHash = baseHashes[meta.id]
              if (prevHash === undefined) tag = locale === 'en' ? `[New r${rev}] ` : `[新增 r${rev}] `
              else if (prevHash !== memoryContentHash(entry)) tag = locale === 'en' ? `[Updated r${rev}] ` : `[已更新 r${rev}] `
            }
            const prefix = options?.includeMemoryId ? `[Role experience ${meta.id}] ` : '[Role experience] '
            return { name, locator: meta.id, provider: 'role-team-experience', source: 'runtime', rank: Number.MAX_SAFE_INTEGER,
              description: tag + prefix + meta.title + (meta.when ? ' — ' + meta.when : ''),
              whenToUse: meta.when, invocation: { modelInvocable: true, userInvocable: false } }
          })
          return { candidates, complete: inherited.complete }
        },
        async get(candidate, viewOptions: SkillViewOptions) {
          if (viewOptions.scope !== agent) return
          const entry = plan().onDemand.find(m => m.meta.id === candidate.locator)
          if (!entry) return
          const { title, id } = entry.meta
          const body = title && !entry.body.startsWith(title) ? title + '\n' + entry.body : entry.body
          const content = options?.includeMemoryId ? `[memoryId: ${id}]\n` + body : body
          return { ...candidate, content }
        },
      }
    })
    skillScope.on('tools/change', () => {
      if (cached && channelAvailable(cached.snapshot) !== cached.available) control?.invalidate()
    })
  })
  if (options?.baseSnapshot) {
    scope.on('agent/pre-step', (payload, next) => {
      if (payload.agent === agent) plan()
      return next()
    }, { prepend: true })
  }
  const formatInline = (entry: MemorySnapshot['memories'][number]) =>
    options?.includeMemoryId ? `[${entry.meta.id}] ` + inlineText(entry) : inlineText(entry)
  const formatHint = (count: number) => {
    if (!count) return ''
    if (options?.onDemandHint) return options.onDemandHint(count)
    return locale === 'en'
      ? `There are ${count} role-exp-* experiences. Inspect the task inputs first, then use skill only for entries whose descriptions match.`
      : `另有 ${count} 条 role-exp-* 角色经验。先查看当前任务输入确认具体场景，再仅对描述命中的条目用 skill 查阅全文。`
  }
  let latchedBaseContext: string | undefined
  return {
    refresh: plan,
    context() {
      const base = options?.baseSnapshot?.()
      if (base) {
        // Latch the initial generation prefix once so no-skill seats stay byte-immutable across
        // hot upgrades and never both rewrite the static prefix and double-inject via <role-upgrade-delta>.
        if (latchedBaseContext !== undefined) return latchedBaseContext
        const { inline, onDemand } = splitMemories(base.memories, channelAvailable(base))
        latchedBaseContext = [inline.map(formatInline).join('\n').slice(0, 16000), formatHint(onDemand.length)].filter(Boolean).join('\n')
        return latchedBaseContext
      }
      const { inline, onDemand } = plan()
      return [inline.map(formatInline).join('\n').slice(0, 16000), formatHint(onDemand.length)].filter(Boolean).join('\n')
    },
  }
}

const MAX_CARD_CHARS = 1500
const MAX_RECOVERY_CHARS = 4000
type ExperienceRead = { turn?: number; seqs: Set<number>; body?: string; reminder?: number }

function experienceName(args: unknown) {
  try {
    const input = typeof args === 'string' ? JSON.parse(args) : args
    if (typeof input?.name === 'string' && /^role-exp-[\w-]+$/u.test(input.name)) return input.name as string
  } catch { /* A malformed skill call cannot establish a read. */ }
}

/** Replay only successful skill loads. Tool calls and PTC subcalls are log-only:
 * the model sees the native result or the enclosing run_code result. */
export class ExperienceJournal {
  private turn?: number
  private readonly calls = new Map<string, string>()
  private readonly programs = new Map<string, Map<number, string>>()
  private readonly reads = new Map<string, ExperienceRead>()

  observe(e: SessionEvent) {
    if (e.type === 'turn/start' || e.type === 'turn/end') {
      this.turn = e.type === 'turn/start' ? e.data.turn : undefined
      this.calls.clear()
      this.programs.clear()
      for (const read of this.reads.values()) read.body = undefined
    } else if (e.type === 'tool/call' && e.data.name === 'skill') {
      const name = experienceName(e.data.arguments)
      if (name) this.calls.set(e.data.callId, name)
    } else if (e.type === 'tool/ptc-dispatch' && e.data.name === 'skill' && !e.data.isError) {
      const name = experienceName(e.data.arguments)
      if (!name) return
      this.record(name, e.data.content, e.seq)
      const program = this.programs.get(e.data.rootCallId) ?? new Map<number, string>()
      program.set(e.seq, name)
      this.programs.set(e.data.rootCallId, program)
    } else if (e.type === 'tool/result') {
      const { toolCallId, content, isError } = e.data.message
      const name = this.calls.get(toolCallId)
      this.calls.delete(toolCallId)
      if (name && !isError) this.record(name, content, e.seq)
      for (const [dispatch, card] of this.programs.get(toolCallId) ?? []) {
        const seqs = this.reads.get(card)!.seqs
        seqs.delete(dispatch)
        seqs.add(e.seq)
      }
      this.programs.delete(toolCallId)
    } else if (e.type === 'compaction/summary') {
      const shadowed = new Set<number>(e.data.shadowedSeqs)
      for (const read of this.reads.values()) {
        for (const seq of read.seqs) if (shadowed.has(seq)) read.seqs.delete(seq)
        if (read.reminder !== undefined && shadowed.has(read.reminder)) read.reminder = undefined
      }
    } else if (e.type === 'user/message' && !e.sourceEventSeqs?.length && e.data.source.kind === 'team-experience-recovery') {
      const { names, restored } = e.data.source
      for (const name of names) {
        const read = this.reads.get(name)
        if (!read) continue
        if (restored.includes(name)) read.seqs.add(e.seq)
        else read.reminder = e.seq
      }
    } else if (e.type === 'user/message' && !e.sourceEventSeqs?.length && e.data.source.kind === 'team-role-upgrade') {
      const { invalidated, inlined } = e.data.source
      for (const name of invalidated) this.reads.delete(name)
      for (const name of inlined) {
        const seqs = this.reads.get(name)?.seqs ?? new Set<number>()
        seqs.add(e.seq)
        this.reads.set(name, { turn: this.turn, seqs, body: undefined })
      }
    }
  }

  private record(name: string, blocks: readonly ContentBlock[], seq: number) {
    const text = blocks.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
    // Strip only the official renderSkillContent envelope, preserving the original card verbatim.
    const body = text.match(/^<skill_content [\s\S]*?<skill_instructions>\n([\s\S]*)\n<\/skill_instructions>\n<\/skill_content>$/u)?.[1] ?? text
    const seqs = this.reads.get(name)?.seqs ?? new Set<number>()
    seqs.add(seq)
    this.reads.set(name, { turn: this.turn, seqs, body: [...body].length <= MAX_CARD_CHARS ? body : undefined })
  }

  readNames(): ReadonlySet<string> {
    return new Set(this.reads.keys())
  }

  get evicted() {
    return [...this.reads].filter(([, read]) => !read.seqs.size).map(([name]) => name)
  }

  recovery(en: boolean, exclude?: ReadonlySet<string>) {
    const names = this.evicted.filter(name => !exclude?.has(name) && this.reads.get(name)!.reminder === undefined)
    if (!names.length) return
    const restored: string[] = [], cards: string[] = []
    let remaining = MAX_RECOVERY_CHARS
    for (const name of names) {
      const { turn, body } = this.reads.get(name)!
      if (!body || turn === undefined || turn !== this.turn) continue
      const length = [...body].length
      if (length > remaining) continue
      remaining -= length
      restored.push(name)
      cards.push('[' + name + ']\n' + body)
    }
    const hint = en
      ? 'Compaction evicted these experiences. If still relevant, reload via skill before acting unless restored below. Never rely on the summary alone.'
      : '以下经验原文已被压缩驱逐。若仍涉及，除下方已恢复的原文外，先用 skill 重读，勿凭压缩摘要执行。'
    return { names, restored, text: [hint + ' ' + names.join(', '), ...cards].join('\n') }
  }
}
