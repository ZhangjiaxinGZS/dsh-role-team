import type { Snapshot } from './index.js'

type Memories = Snapshot['memories']
type Memory = Memories[number]
export const INLINE_AUTO_THRESHOLD = 3000

export function inlineText({ meta, body }: Memory) {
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

export function memoriesNeedingMigration(memories: Memories) {
  return memories.filter(m => !m.meta.when || !m.meta.load)
}
