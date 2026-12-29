import type { RootBinding } from './transport.js'

export interface ActiveBackgroundJobInfo {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: 'running' | 'stopping'
  readonly startedAt?: number
  readonly progress?: string
  readonly outputTotal: number
}

export const DEFAULT_STAGNANT_JOB_WINDOW_MS = 180_000
export const DEFAULT_STAGNANT_JOB_POLL_MS = 15_000
export const DEFAULT_MAX_STAGNANT_JOB_NUDGES = 2

export function formatJobElapsed(startedAt: number | undefined, nowMs: number, locale: 'zh' | 'en'): string {
  if (startedAt === undefined || !Number.isFinite(startedAt)) return ''
  const secs = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  if (secs < 60) return locale === 'en' ? `${secs}s` : `${secs} 秒`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return locale === 'en' ? `${mins}m` : `${mins} 分钟`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return locale === 'en'
    ? (remMins ? `${hours}h ${remMins}m` : `${hours}h`)
    : (remMins ? `${hours} 小时 ${remMins} 分钟` : `${hours} 小时`)
}

export function compactJobLabel(label: string, maxLen = 120): string {
  const first = label.trim().split(/\r?\n/u, 1)[0]?.replace(/\s+/gu, ' ').trim() ?? ''
  if (first.length <= maxLen) return first
  return first.slice(0, maxLen - 1) + '…'
}

export function formatBackgroundJobLines(
  jobs: readonly ActiveBackgroundJobInfo[],
  nowMs: number,
  locale: 'zh' | 'en',
): string[] {
  return jobs.map(job => {
    const elapsed = formatJobElapsed(job.startedAt, nowMs, locale)
    const label = compactJobLabel(job.label)
    const meta = [job.kind, elapsed ? (locale === 'en' ? `running ${elapsed}` : `已运行 ${elapsed}`) : '']
      .filter(Boolean)
      .join(' · ')
    return `- ${job.id}${meta ? ` (${meta})` : ''}: ${label || '(unnamed)'}`
  })
}

export interface BackgroundJobWatchdogDeps {
  stagnantMs?: number
  pollMs?: number
  maxSeatNudges?: number
  now?: () => number
  listWatchTargets: () => Promise<readonly {
    runId: string
    seat: RootBinding
    seatName: string
    parent: RootBinding
    parentName: string
    jobs: readonly ActiveBackgroundJobInfo[]
  }[]>
  isRunActive: (runId: string) => boolean
  isSeatIdleWithoutChildren: (runId: string, sessionId: string) => Promise<boolean>
  localeOf: (runId: string) => 'zh' | 'en' | undefined
  wakeSeat: (input: {
    runId: string
    seat: RootBinding
    parentName: string
    jobs: readonly ActiveBackgroundJobInfo[]
    nudgeCount: number
    stagnantMs: number
    locale: 'zh' | 'en'
  }) => Promise<boolean>
  escalateParent: (input: {
    runId: string
    seat: RootBinding
    seatName: string
    parent: RootBinding
    jobs: readonly ActiveBackgroundJobInfo[]
    stagnantMs: number
    locale: 'zh' | 'en'
  }) => Promise<boolean>
  onError?: (error: unknown) => void
}

type TrackedJobProgress = {
  outputTotal: number
  lastActiveAt: number
}

type SeatWatchState = {
  runId: string
  idleSince: number
  jobs: Map<string, TrackedJobProgress>
  nudgeCount: number
  lastNudgeAt: number
  lastFingerprint: string
  escalatedFingerprint?: string
}

/**
 * Host-level watchdog that breaks silent deadlocks caused by lingering or hung
 * background jobs (e.g. forgotten local HTTP test servers after compaction).
 *
 * Unlike a blanket turn-end kill, finite background scripts that keep emitting
 * output or exit on their own are never interrupted. Only when a seat is idle,
 * owes its supervisor an open delegation, and ALL of its background jobs have
 * emitted zero new bytes for `stagnantMs` does the watchdog nudge the seat
 * (with exact job IDs and commands), and escalate to the supervisor if still stuck.
 */
export class BackgroundJobWatchdog {
  private readonly seats = new Map<string, SeatWatchState>()
  private readonly mutedRuns = new Set<string>()
  private readonly now: () => number
  private stagnantMs: number
  private pollMs: number
  private maxSeatNudges: number
  private timer?: ReturnType<typeof setInterval>
  private sweeping = false
  private disposed = false
  private activeSweep?: Promise<void>

  constructor(private readonly deps: BackgroundJobWatchdogDeps) {
    this.stagnantMs = deps.stagnantMs ?? DEFAULT_STAGNANT_JOB_WINDOW_MS
    this.pollMs = deps.pollMs ?? DEFAULT_STAGNANT_JOB_POLL_MS
    this.maxSeatNudges = deps.maxSeatNudges ?? DEFAULT_MAX_STAGNANT_JOB_NUDGES
    this.now = deps.now ?? (() => Date.now())
  }

  start() {
    if (this.disposed || this.timer) return
    this.timer = setInterval(() => {
      void this.sweep()
    }, this.pollMs)
    this.timer.unref?.()
  }

  configure(options: { stagnantMs?: number; pollMs?: number; maxSeatNudges?: number }) {
    if (options.stagnantMs !== undefined) this.stagnantMs = Math.max(0, options.stagnantMs)
    if (options.maxSeatNudges !== undefined) this.maxSeatNudges = Math.max(1, options.maxSeatNudges)
    if (options.pollMs !== undefined) {
      this.pollMs = Math.max(10, options.pollMs)
      if (this.timer) {
        clearInterval(this.timer)
        this.timer = undefined
        this.start()
      }
    }
  }

  noteActivity(sessionId: string, runId?: string) {
    if (runId) this.mutedRuns.delete(runId)
    const state = this.seats.get(sessionId)
    if (!state) return
    state.idleSince = this.now()
  }

  cancelRun(runId: string) {
    this.mutedRuns.add(runId)
    for (const [sid, state] of [...this.seats]) {
      if (state.runId === runId) this.seats.delete(sid)
    }
  }

  noteRunResumed(runId: string) {
    this.mutedRuns.delete(runId)
  }

  async sweep(): Promise<void> {
    if (this.disposed || this.sweeping) return
    this.sweeping = true
    const work = this.runSweep()
      .catch(error => this.deps.onError?.(error))
      .finally(() => {
        this.sweeping = false
        if (this.activeSweep === work) this.activeSweep = undefined
      })
    this.activeSweep = work
    return work
  }

  async dispose() {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.seats.clear()
    this.mutedRuns.clear()
    await this.activeSweep?.catch(() => {})
  }

  private async runSweep() {
    const targets = await this.deps.listWatchTargets()
    if (this.disposed) return
    const nowMs = this.now()
    const seen = new Set<string>()

    for (const target of targets) {
      if (this.disposed) return
      const { runId, seat, seatName, parent, parentName, jobs } = target
      if (!jobs.length || this.mutedRuns.has(runId) || !this.deps.isRunActive(runId)) continue
      const idle = await this.deps.isSeatIdleWithoutChildren(runId, seat.sessionId)
      if (!idle || this.disposed) {
        this.seats.delete(seat.sessionId)
        continue
      }

      seen.add(seat.sessionId)
      let state = this.seats.get(seat.sessionId)
      if (!state || state.runId !== runId) {
        state = {
          runId,
          idleSince: nowMs,
          jobs: new Map(),
          nudgeCount: 0,
          lastNudgeAt: 0,
          lastFingerprint: '',
        }
        this.seats.set(seat.sessionId, state)
      }

      // Sync job output progress; drop settled jobs and reset escalation if job set changed.
      const currentIds = new Set(jobs.map(j => j.id))
      for (const existingId of [...state.jobs.keys()]) {
        if (!currentIds.has(existingId)) state.jobs.delete(existingId)
      }
      for (const job of jobs) {
        const tracked = state.jobs.get(job.id)
        if (!tracked) {
          state.jobs.set(job.id, { outputTotal: job.outputTotal, lastActiveAt: nowMs })
        } else if (job.outputTotal !== tracked.outputTotal) {
          tracked.outputTotal = job.outputTotal
          tracked.lastActiveAt = nowMs
        }
      }

      const fingerprint = JSON.stringify(
        [...jobs].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id))).map(j => [j.id, j.outputTotal]),
      )
      if (state.lastFingerprint && state.lastFingerprint !== fingerprint) {
        state.nudgeCount = 0
        state.lastNudgeAt = 0
        state.escalatedFingerprint = undefined
      }
      state.lastFingerprint = fingerprint

      const allStagnant = jobs.every(job => {
        const tracked = state!.jobs.get(job.id)
        const quietSince = Math.max(state!.idleSince, tracked?.lastActiveAt ?? nowMs)
        return nowMs - quietSince >= this.stagnantMs
      })
      if (!allStagnant) continue

      const locale = this.deps.localeOf(runId) ?? 'zh'
      if (state.nudgeCount < this.maxSeatNudges) {
        if (state.lastNudgeAt > 0 && nowMs - state.lastNudgeAt < this.stagnantMs) continue
        const nextCount = state.nudgeCount + 1
        const delivered = await this.deps.wakeSeat({
          runId,
          seat,
          parentName,
          jobs,
          nudgeCount: nextCount,
          stagnantMs: this.stagnantMs,
          locale,
        })
        if (delivered) {
          state.nudgeCount = nextCount
          state.lastNudgeAt = this.now()
          state.idleSince = state.lastNudgeAt
        }
      } else if (state.escalatedFingerprint !== fingerprint && nowMs - state.lastNudgeAt >= this.stagnantMs) {
        const escalated = await this.deps.escalateParent({
          runId,
          seat,
          seatName,
          parent,
          jobs,
          stagnantMs: this.stagnantMs,
          locale,
        })
        if (escalated) {
          state.escalatedFingerprint = fingerprint
        }
      }
    }

    for (const sid of [...this.seats.keys()]) {
      if (!seen.has(sid)) this.seats.delete(sid)
    }
  }
}
