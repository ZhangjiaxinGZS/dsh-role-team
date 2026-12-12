import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SkillProviderControl, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { Snapshot } from '../../shared/index.js'

import { readToolRegistry } from '../isolation/index.js'
import { inlineText, splitMemories } from '../../shared/memory-layering.js'

type MemorySnapshot = Pick<Snapshot, 'role' | 'memories'>

function skillName(id: string) {
  const slug = id.replace(/[-_]+/g, '-').replace(/-$/, '')
  const suffix = slug === id ? '' : '-' + createHash('sha256').update(id).digest('hex').slice(0, 10)
  return 'role-exp-' + slug + suffix
}

export function installMemoryLayering(agent: Agent, memory: () => MemorySnapshot, locale: 'zh' | 'en', scope: Context = agent.ctx) {
  let control: SkillProviderControl | undefined
  let cached: { snapshot: MemorySnapshot; available: boolean; plan: ReturnType<typeof splitMemories> } | undefined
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
    if (!cached || cached.snapshot !== snapshot || cached.available !== available) {
      cached = { snapshot, available, plan: splitMemories(snapshot.memories, available) }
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
    skillScope.on('tools/change', () => {
      if (cached && channelAvailable(cached.snapshot) !== cached.available) control?.invalidate()
    })
  })
  return {
    refresh: plan,
    context() {
      const { inline, onDemand } = plan()
      const hint = !onDemand.length ? '' : locale === 'en'
        ? `There are ${onDemand.length} role-exp-* experiences. Inspect the task inputs first, then use skill only for entries whose descriptions match.`
        : `另有 ${onDemand.length} 条 role-exp-* 角色经验。先查看当前任务输入确认具体场景，再仅对描述命中的条目用 skill 查阅全文。`
      return [inline.map(inlineText).join('\n').slice(0, 16000), hint].filter(Boolean).join('\n')
    },
  }
}
