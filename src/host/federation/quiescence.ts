import type { ActiveDelegation, DelegationsChanged } from './settlement.js'
import type { RootBinding } from './transport.js'

export type QuiescenceSnapshot = {
  direct: readonly ActiveDelegation[]
  edgeIds: ReadonlySet<string>
  versions: ReadonlyMap<string, number | null>
}

export const QUIESCENCE_WINDOW_MS = 200
export const DEFAULT_IDLE_QUIESCENCE_WINDOW_MS = 2_500

export function waitForStability(signal: AbortSignal, windowMs = QUIESCENCE_WINDOW_MS): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const cancel = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve(true)
    }, windowMs)
    timer.unref?.()
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export function sameQuiescence(a: QuiescenceSnapshot, b: QuiescenceSnapshot): boolean {
  return a.edgeIds.size === b.edgeIds.size && [...a.edgeIds].every(id => b.edgeIds.has(id)) &&
    a.versions.size === b.versions.size && [...a.versions].every(([id, seq]) => b.versions.get(id) === seq)
}

/**
 * Deduplication fingerprint scoped to subordinate state (open edges + descendant session versions).
 * Excludes the parent's own session seq so waking the parent without touching children never loops.
 */
export function subordinateQuiescenceFingerprint(parentSessionId: string, snapshot: QuiescenceSnapshot): string {
  const edges = [...snapshot.edgeIds].sort()
  const versions = [...snapshot.versions.entries()]
    .filter(([id]) => id !== parentSessionId)
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
  return JSON.stringify([edges, versions])
}

export interface IdleQuiescenceWatchdogDeps {
  windowMs?: number
  snapshot: (
    parent: RootBinding,
    signal: AbortSignal,
    watch: (sessionId: string) => void,
    options?: { skipParentDeliveryWait?: boolean },
  ) => Promise<QuiescenceSnapshot | undefined>
  onActivity: (listener: (sessionId: string, recheck: boolean) => void) => () => void
  onDelegationsChanged: (listener: (event: DelegationsChanged) => void) => () => void
  resolveParent: (runId: string, parentSessionId: string) => RootBinding | undefined
  runIdOfSession?: (sessionId: string) => string | undefined
  isRunActive: (runId: string) => boolean
  isParentRunning: (parentSessionId: string) => boolean
  hasPendingParentInput: (parentSessionId: string) => boolean
  localeOf: (runId: string) => 'zh' | 'en' | undefined
  wakeParent: (
    parent: RootBinding,
    isStillQuiescent: (inParentQueue: boolean) => Promise<boolean>,
    idleSeats: readonly string[],
    locale?: 'zh' | 'en',
  ) => Promise<boolean>
  onError?: (error: unknown) => void
}

type ParentWatchEntry = {
  runId: string
  parent: RootBinding
  watched: Set<string>
  candidate?: AbortController
}

/**
 * Host-level quiescence watchdog for idle supervisors with open delegations.
 * Mirrors wait_agent's quiescence check when the supervisor is idle (e.g. async Fan-In or after
 * exiting wait_agent) so stalled subtrees cannot hang silently forever.
 */
export class IdleQuiescenceWatchdog {
  private readonly entries = new Map<string, ParentWatchEntry>()
  private readonly wokenFingerprints = new Map<string, string>()
  private readonly mutedRuns = new Set<string>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly stopListeners: (() => void)[]
  private windowMs: number
  private disposed = false

  constructor(private readonly deps: IdleQuiescenceWatchdogDeps) {
    this.windowMs = deps.windowMs ?? DEFAULT_IDLE_QUIESCENCE_WINDOW_MS
    this.stopListeners = [
      deps.onDelegationsChanged(event => this.handleDelegationsChanged(event)),
      deps.onActivity((sessionId, recheck) => this.handleActivity(sessionId, recheck)),
    ]
  }

  setWindowMs(ms: number) {
    this.windowMs = Math.max(0, ms)
  }

  trackParent(parent: RootBinding) {
    if (this.disposed || this.mutedRuns.has(parent.runId) || !this.deps.isRunActive(parent.runId)) return
    let entry = this.entries.get(parent.sessionId)
    if (!entry) {
      entry = { runId: parent.runId, parent, watched: new Set([parent.sessionId]) }
      this.entries.set(parent.sessionId, entry)
    } else {
      entry.parent = parent
      entry.runId = parent.runId
      entry.watched.add(parent.sessionId)
    }
    this.scheduleCheck(entry)
  }

  cancelRun(runId: string) {
    this.mutedRuns.add(runId)
    for (const [sessionId, entry] of [...this.entries]) {
      if (entry.runId !== runId) continue
      this.abortEntry(entry)
      this.entries.delete(sessionId)
      this.wokenFingerprints.delete(sessionId)
    }
  }

  noteRunResumed(runId: string) {
    this.mutedRuns.delete(runId)
  }

  async dispose() {
    this.disposed = true
    for (const stop of this.stopListeners) stop()
    this.stopListeners.length = 0
    for (const entry of this.entries.values()) this.abortEntry(entry)
    this.entries.clear()
    this.wokenFingerprints.clear()
    this.mutedRuns.clear()
    await Promise.allSettled(this.inFlight)
  }

  private abortEntry(entry: ParentWatchEntry) {
    entry.candidate?.abort()
    entry.candidate = undefined
  }

  private handleDelegationsChanged(event: DelegationsChanged) {
    if (this.disposed) return
    if (event.remaining === 0) {
      const existing = this.entries.get(event.parentSessionId)
      if (existing) {
        this.abortEntry(existing)
        this.entries.delete(event.parentSessionId)
      }
      this.wokenFingerprints.delete(event.parentSessionId)
      return
    }
    if (this.mutedRuns.has(event.runId) || !this.deps.isRunActive(event.runId)) return
    const parent = this.deps.resolveParent(event.runId, event.parentSessionId)
    if (!parent) return
    let entry = this.entries.get(parent.sessionId)
    if (!entry) {
      entry = { runId: parent.runId, parent, watched: new Set([parent.sessionId]) }
      this.entries.set(parent.sessionId, entry)
    } else {
      entry.parent = parent
      entry.runId = parent.runId
      entry.watched.add(parent.sessionId)
      this.abortEntry(entry)
    }
    this.scheduleCheck(entry)
  }

  private handleActivity(sessionId: string, recheck: boolean) {
    if (this.disposed) return
    if (!recheck) {
      const runId = this.deps.runIdOfSession?.(sessionId)
      if (runId) this.mutedRuns.delete(runId)
    }
    for (const entry of [...this.entries.values()]) {
      if (!entry.watched.has(sessionId)) continue
      this.abortEntry(entry)
      if (recheck && !this.mutedRuns.has(entry.runId)) {
        this.scheduleCheck(entry)
      }
    }
  }

  private canCheckIdleParent(entry: ParentWatchEntry): boolean {
    if (this.disposed || this.mutedRuns.has(entry.runId)) return false
    if (!this.deps.isRunActive(entry.runId)) return false
    if (this.deps.isParentRunning(entry.parent.sessionId)) return false
    if (this.deps.hasPendingParentInput(entry.parent.sessionId)) return false
    return true
  }

  private scheduleCheck(entry: ParentWatchEntry) {
    if (entry.candidate || !this.canCheckIdleParent(entry)) return
    const check = new AbortController()
    entry.candidate = check
    const watch = (id: string) => {
      if (!check.signal.aborted) entry.watched.add(id)
    }
    const work = (async () => {
      const first = await this.deps.snapshot(entry.parent, check.signal, watch)
      if (check.signal.aborted || !first?.direct.length || !this.canCheckIdleParent(entry)) return
      const fp1 = subordinateQuiescenceFingerprint(entry.parent.sessionId, first)
      if (this.wokenFingerprints.get(entry.parent.sessionId) === fp1) return
      if (!(await waitForStability(check.signal, this.windowMs))) return
      if (check.signal.aborted || !this.canCheckIdleParent(entry)) return
      const second = await this.deps.snapshot(entry.parent, check.signal, watch)
      if (check.signal.aborted || !second?.direct.length || !sameQuiescence(first, second)) return
      if (!this.canCheckIdleParent(entry)) return
      const fp2 = subordinateQuiescenceFingerprint(entry.parent.sessionId, second)
      if (this.wokenFingerprints.get(entry.parent.sessionId) === fp2) return

      this.wokenFingerprints.set(entry.parent.sessionId, fp2)
      const idleNames = [...new Set(second.direct.map(edge => edge.toDisplayName))]
      const isStillQuiescent = async (inParentQueue: boolean) => {
        if (!this.canCheckIdleParent(entry)) return false
        const current = await this.deps.snapshot(entry.parent, new AbortController().signal, () => {}, {
          skipParentDeliveryWait: inParentQueue,
        })
        return !!current?.direct.length && sameQuiescence(second, current)
      }
      try {
        await this.deps.wakeParent(entry.parent, isStillQuiescent, idleNames, this.deps.localeOf(entry.runId))
      } catch (error) {
        if (this.wokenFingerprints.get(entry.parent.sessionId) === fp2) {
          this.wokenFingerprints.delete(entry.parent.sessionId)
        }
        this.deps.onError?.(error)
      }
    })()
      .catch(error => this.deps.onError?.(error))
      .finally(() => {
        if (entry.candidate === check) entry.candidate = undefined
        this.inFlight.delete(work)
      })
    this.inFlight.add(work)
  }
}
