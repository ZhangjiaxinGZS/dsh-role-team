import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { modelChoice, modelSource, permissionPresetId } from '../../shared/index.js'
import { federationMetaSchema, federationGenerationSchema } from '../../shared/federation-rpc.js'
import { directory, readFileText } from '../role-store/files.js'
import { withFederationFile } from './tasks.js'

const config = z.object({
  seatId: z.string(),
  adoptedRoleRev: z.int(),
  pendingRoleRev: z.int().nullable(),
  model: modelChoice.optional(),
  modelSource: modelSource.optional(),
  permissionSyncRev: z.int().nonnegative().optional(),
  pendingHandoff: z.object({ generation: z.int().positive(), text: z.string().optional() }).optional(),
})
const interruptedEntry = z.strictObject({
  fromSeatId: z.string(),
  fromName: z.string(),
  toSeatId: z.string(),
  toName: z.string(),
  summary: z.string(),
  wasRunning: z.boolean(),
  taskId: z.string().optional(),
})
export const interruptedSnapshotSchema = z.strictObject({
  id: z.string(),
  at: z.iso.datetime(),
  reason: z.enum(['user_pause', 'restart']),
  entries: z.array(interruptedEntry),
})
export type InterruptedSnapshot = z.infer<typeof interruptedSnapshotSchema>

const document = z.object({
  meta: z.object({
    ...federationMetaSchema.shape,
    permissionPreset: z.string().optional(),
    permissionSyncRev: z.int().nonnegative().optional(),
    customPermission: z.object({
      sandbox: permissionPresetId.exclude(['auto']),
      approval: z.enum(['ask', 'never']),
    }).optional(),
  }),
  fingerprint: z.string(),
  deleted: z.boolean(),
  configs: z.array(config),
  generations: z.array(
    federationGenerationSchema.extend({
      baseRoleRev: z.int().optional(),
      handoff: z.string().optional(),
      roleSnapshotHash: z.string(),
      memoryIds: z.array(z.string()),
    }),
  ),
  undoable: z.array(z.string()),
  initialBriefs: z.array(z.object({ seatId: z.string(), text: z.string() })),
  forkSeatMaps: z.array(z.record(z.string(), z.string())).optional(),
  interruptedSnapshot: interruptedSnapshotSchema.optional(),
})
export type FederationMetadata = z.infer<typeof document>
export class FederationMetadataStore {
  private readonly cache = new Map<string, FederationMetadata>()
  constructor(private readonly root: string) {}
  async load() {
    if (!(await directory(this.root, true))) throw new Error('Federation directory unavailable')
    for (const name of await readdir(this.root)) {
      if (!/^meta-[a-f0-9]{64}\.json$/.test(name)) continue
      const file = await readFileText(join(this.root, name))
      if (!file) continue
      const data = document.parse(JSON.parse(file.text))
      if (name !== 'meta-' + data.meta.runId + '.json') throw new Error('Federation metadata identity mismatch')
      this.cache.set(data.meta.runId, data)
    }
  }
  get(id: string) {
    return this.cache.get(id)
  }
  async edit(id: string, change: (doc: FederationMetadata) => void, initial?: FederationMetadata) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid federation ID')
    await withFederationFile(
      this.root,
      'meta-' + id + '.json',
      () => {
        if (!initial) throw new Error('Unknown federation')
        return structuredClone(initial)
      },
      (raw) => document.parse(raw),
      async (doc, save) => {
        change(doc)
        await save()
        this.cache.set(id, doc)
      },
    )
  }
}
