import type { Snapshot } from './index.js'

type Memories = Snapshot['memories']
type Memory = Memories[number]

export function inlineText({ meta, body }: Memory) {
  return meta.title + (meta.when ? ' — ' + meta.when : '') + '\n' + body
}

export function splitMemories(memories: Memories, available: boolean) {
  return available ? { inline: [], onDemand: memories } : { inline: memories, onDemand: [] }
}

export function memoriesNeedingMigration(memories: Memories) {
  return memories.filter(m => !m.meta.when)
}
