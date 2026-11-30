import { createHash } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SkillProviderControl, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { Snapshot } from '../../shared/index.js'

type Memories = Snapshot['memories']
type Memory = Memories[number]
export const INLINE_AUTO_THRESHOLD = 3000

function inlineText({ meta, body }: Memory) {
  return meta.title + (meta.when ? ' — ' + meta.when : '') + '\n' + body
}

export function splitMemories(memories: Memories, available: boolean) {
  const inline: Memories = [], onDemand: Memories = []
  // Reserve space for every explicit always card, regardless of its position.
  // The joined text has one fewer newline than there are cards.
  let remaining = INLINE_AUTO_THRESHOLD + 1
  const size = (m: Memory) => inlineText(m).length + 1
  for (const m of memories) if (m.meta.load === 'always') remaining -= size(m)
  for (const m of memories) {
    if (available && (m.meta.load === 'on_demand' || (!m.meta.load && size(m) > remaining))) {
      onDemand.push(m)
    } else {
      inline.push(m)
      if (!m.meta.load) remaining -= size(m)
    }
  }
  return { inline, onDemand }
}

function skillName(id: string) {
  const slug = id.replace(/[-_]+/g, '-').replace(/-$/, '')
  const suffix = slug === id ? '' : '-' + createHash('sha256').update(id).digest('hex').slice(0, 10)
  return 'role-exp-' + slug + suffix
}

export function installMemoryLayering(agent: Agent, memory: () => Snapshot, locale: 'zh' | 'en') {
  let control: SkillProviderControl | undefined
  let cached: { snapshot: Snapshot; available: boolean; plan: ReturnType<typeof splitMemories> } | undefined
  function channelAvailable(snapshot: Snapshot) {
    const policy = snapshot.role.meta.tools
    return !!control && !control.signal.aborted && !policy?.deny?.includes('skill') &&
      (!policy?.allow || policy.allow.includes('skill')) &&
      !!agent.ctx.get('tools')?.definitions(agent).some(t => t.name === 'skill')
  }
  function plan() {
    const snapshot = memory()
    const available = channelAvailable(snapshot)
    if (!cached || cached.snapshot !== snapshot || cached.available !== available) {
      cached = { snapshot, available, plan: splitMemories(snapshot.memories, available) }
      control?.invalidate()
    }
    return cached.plan
  }
  agent.ctx.inject(['skills'], scope => {
    const registry = scope.skills
    registry.registerProvider(lifecycle => {
      control = lifecycle
      return {
        name: 'role-team-experience',
        async list(options: SkillViewOptions) {
          // Native scopes inherit providers. A child gets only its own seat's memories.
          if (options.scope !== agent) return []
          const { onDemand } = plan()
          if (!onDemand.length) return []
          // Native scope precedence beats rank. Reserve inherited names before naming our cards.
          const inherited = await registry.snapshot({ ...options, scope: scopeParentOf(agent) })
          const used = new Set(inherited.skills.map(s => s.name))
          const candidates = onDemand.map(({ meta }) => {
            const base = skillName(meta.id)
            let name = base
            for (let n = 2; used.has(name); n++) name = base + '-' + n
            used.add(name)
            return { name, locator: meta.id, provider: 'role-team-experience', source: 'runtime', rank: Number.MAX_SAFE_INTEGER,
              description: '[Role experience] ' + meta.title + (meta.when ? ' — ' + meta.when : ''),
              whenToUse: meta.when, invocation: { modelInvocable: true, userInvocable: false } }
          })
          return { candidates, complete: inherited.complete }
        },
        async get(candidate, options: SkillViewOptions) {
          if (options.scope !== agent) return
          const entry = plan().onDemand.find(m => m.meta.id === candidate.locator)
          if (!entry) return
          const { title } = entry.meta
          const content = title && !entry.body.startsWith(title) ? title + '\n' + entry.body : entry.body
          return { ...candidate, content }
        },
      }
    })
    scope.on('tools/change', () => {
      if (cached && channelAvailable(cached.snapshot) !== cached.available) control?.invalidate()
    })
  })
  return {
    refresh: plan,
    context() {
      const { inline, onDemand } = plan()
      const hint = !onDemand.length ? '' : locale === 'en'
        ? `Use skill to read the full text of the ${onDemand.length} role-exp-* experiences when their descriptions match.`
        : `另有 ${onDemand.length} 条 role-exp-* 角色经验，命中适用场景时先用 skill 查阅全文。`
      return [inline.map(inlineText).join('\n').slice(0, 16000), hint].filter(Boolean).join('\n')
    },
  }
}
