import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  BackgroundJobWatchdog,
  formatBackgroundJobLines,
  type ActiveBackgroundJobInfo,
} from '../src/host/federation/background-watchdog.js'
import { SeatPromptJournal } from '../src/host/federation/prompt-sync.js'
import { scheduleTiming } from '../src/host/team-runtime/schedules.js'
import { scheduleDraft } from '../src/shared/schedules.js'
import { CHARTER_UNIT_LIMIT } from '../src/shared/brief-length.js'
import type { ScopedBriefStore } from '../src/host/federation/briefs.js'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'
import type { RootBinding } from '../src/host/federation/transport.js'

const mkBinding = (seatId: string): RootBinding => ({
  runId: 'run-1',
  seatId,
  sessionId: `session-${seatId}`,
  generation: 1,
})

describe('Federation resilience mechanisms', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('BackgroundJobWatchdog ignores actively progressing jobs, nudges stagnant idle seats twice, then escalates once to supervisor', async () => {
    let now = 1_000_000
    let outputTotal = 0
    let idle = true
    const jobs: ActiveBackgroundJobInfo[] = [{
      id: 'bash-http9003',
      kind: 'bash',
      label: 'python3 -m http.server 9003 --bind 127.0.0.1',
      status: 'running',
      startedAt: now - 10_000,
      outputTotal,
    }]
    const seatWakes: Array<{ nudgeCount: number; jobIds: string[] }> = []
    const parentEscalations: Array<{ seatName: string; jobIds: string[] }> = []

    const watchdog = new BackgroundJobWatchdog({
      stagnantMs: 180_000,
      pollMs: 60_000,
      maxSeatNudges: 2,
      now: () => now,
      listWatchTargets: async () => [{
        runId: 'run-1',
        seat: mkBinding('pm'),
        seatName: '产品与体验设计 PM/UX',
        parent: mkBinding('lead'),
        parentName: '上站大师',
        jobs: jobs.map(j => ({ ...j, outputTotal })),
      }],
      isRunActive: () => true,
      isSeatIdleWithoutChildren: async () => idle,
      localeOf: () => 'zh',
      wakeSeat: async input => {
        seatWakes.push({ nudgeCount: input.nudgeCount, jobIds: input.jobs.map(j => j.id) })
        return true
      },
      escalateParent: async input => {
        parentEscalations.push({ seatName: input.seatName, jobIds: input.jobs.map(j => j.id) })
        return true
      },
    })

    // Initial observation seeds idleSince & outputTotal=0
    await watchdog.sweep()
    expect(seatWakes).toHaveLength(0)

    // 2 minutes later, outputTotal grows -> actively working finite script, MUST NOT nudge!
    now += 120_000
    outputTotal = 512
    await watchdog.sweep()
    now += 120_000 // only 2m since last output growth (< 3m)
    await watchdog.sweep()
    expect(seatWakes).toHaveLength(0)

    // 1 more minute with zero output growth (3m stagnant) -> 1st nudge to the seat itself!
    now += 60_000
    await watchdog.sweep()
    expect(seatWakes).toEqual([{ nudgeCount: 1, jobIds: ['bash-http9003'] }])
    expect(parentEscalations).toHaveLength(0)

    // Still stagnant for another 3 minutes -> 2nd nudge to the seat itself
    now += 180_000
    await watchdog.sweep()
    expect(seatWakes).toEqual([
      { nudgeCount: 1, jobIds: ['bash-http9003'] },
      { nudgeCount: 2, jobIds: ['bash-http9003'] },
    ])
    expect(parentEscalations).toHaveLength(0)

    // Still stagnant for another 3 minutes after maxSeatNudges -> escalate ONCE to direct supervisor
    now += 180_000
    await watchdog.sweep()
    expect(parentEscalations).toEqual([{ seatName: '产品与体验设计 PM/UX', jobIds: ['bash-http9003'] }])

    // Repeating sweep with same unchanged stagnant job MUST NOT spam supervisor again
    now += 360_000
    await watchdog.sweep()
    expect(parentEscalations).toHaveLength(1)

    // Running cancelRun mutes and resets; becoming busy resets tracking cleanly
    watchdog.cancelRun('run-1')
    now += 360_000
    await watchdog.sweep()
    expect(seatWakes).toHaveLength(2)

    idle = false
    watchdog.noteRunResumed('run-1')
    await watchdog.sweep()
    await watchdog.dispose()
  })

  it('SeatPromptJournal re-anchors active background jobs after compaction and clears cleanly once settled', async () => {
    const run: FederatedRun = {
      runId: 'run-1',
      engine: 'federated-roots-v1',
      leaderSeatId: 'lead',
      topologyRevision: 1,
      maxDepth: null,
      updatedAt: '2026-12-25T00:00:00.000Z',
    }
    const seats: FederatedSeat[] = [
      { seatId: 'lead', runId: 'run-1', parentSeatId: null, displayName: '上站大师', roleId: 'role-lead', currentSessionId: 's-lead', currentGeneration: 1, tenure: 1, status: 'active', updatedAt: '2026-12-25T00:00:00.000Z' },
      { seatId: 'pm', runId: 'run-1', parentSeatId: 'lead', displayName: 'PM', roleId: 'role-pm', currentSessionId: 's-pm', currentGeneration: 1, tenure: 1, status: 'active', updatedAt: '2026-12-25T00:00:00.000Z' },
    ]
    const briefs = {
      readCharter: async () => null,
      list: async () => [],
    } as unknown as ScopedBriefStore

    const journal = new SeatPromptJournal()
    let liveJobs: ActiveBackgroundJobInfo[] = [{
      id: 'bash-9003',
      kind: 'bash',
      label: 'python3 -m http.server 9003 --bind 127.0.0.1',
      status: 'running',
      startedAt: Date.now() - 90_000,
      outputTotal: 0,
    }]

    const plan = () => journal.plan({ run, seats }, 'pm', 'zh', briefs, 'agent-message', {
      activeBackgroundJobs: () => liveJobs,
    })

    // First turn injects team-background-jobs notice
    const first = await plan()
    const bg1 = first.find(m => m.source.kind === 'team-background-jobs')
    expect(bg1).toBeDefined()
    expect(bg1?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('bash-9003') })

    // Observe committed notices at seq 10..12
    let seq = 10
    for (const msg of first) {
      journal.observe({ type: 'user/message', seq: seq++, time: Date.now(), data: msg } as unknown as SessionEvent)
    }

    // Next step with same jobs -> deduplicated (no redundant notice)
    const second = await plan()
    expect(second.find(m => m.source.kind === 'team-background-jobs')).toBeUndefined()

    // Compaction shadows seq 1..15 -> MUST re-anchor active background job!
    journal.observe({
      type: 'compaction/summary',
      seq: 20,
      time: Date.now(),
      data: { shadowedSeqs: [10, 11, 12, 13, 14, 15] },
    } as unknown as SessionEvent)
    const afterCompaction = await plan()
    const bgAfter = afterCompaction.find(m => m.source.kind === 'team-background-jobs')
    expect(bgAfter).toBeDefined()
    expect(bgAfter?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('python3 -m http.server 9003') })

    // Once background jobs exit, no notice is emitted
    liveJobs = []
    const afterExit = await plan()
    expect(afterExit.find(m => m.source.kind === 'team-background-jobs')).toBeUndefined()
  })

  it('SeatPromptJournal delivers interruptedSnapshot once to the leader on resume and formats job lines cleanly', async () => {
    const run: FederatedRun = {
      runId: 'run-1',
      engine: 'federated-roots-v1',
      leaderSeatId: 'lead',
      topologyRevision: 1,
      maxDepth: null,
      updatedAt: '2026-12-25T00:00:00.000Z',
    }
    const seats: FederatedSeat[] = [
      { seatId: 'lead', runId: 'run-1', parentSeatId: null, displayName: '上站大师', roleId: 'role-lead', currentSessionId: 's-lead', currentGeneration: 1, tenure: 1, status: 'active', updatedAt: '2026-12-25T00:00:00.000Z' },
      { seatId: 'pm', runId: 'run-1', parentSeatId: 'lead', displayName: 'PM', roleId: 'role-pm', currentSessionId: 's-pm', currentGeneration: 1, tenure: 1, status: 'active', updatedAt: '2026-12-25T00:00:00.000Z' },
    ]
    const briefs = { readCharter: async () => null, list: async () => [] } as unknown as ScopedBriefStore
    const journal = new SeatPromptJournal()
    const snap = {
      id: 'snap-1',
      at: '2026-12-25T05:00:00.000Z',
      reason: 'user_pause' as const,
      entries: [{
        fromSeatId: 'lead',
        fromName: '上站大师',
        toSeatId: 'pm',
        toName: 'PM',
        summary: '核对全站面包屑与首页上架方案',
        wasRunning: true,
      }],
    }

    const first = await journal.plan({ run, seats }, 'lead', 'zh', briefs, 'user', {
      interruptedSnapshot: () => snap,
    }, { turn: 2, step: 1, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })] })
    const notice = first.find(m => m.source.kind === 'team-interrupted-snapshot')
    expect(notice).toBeDefined()
    expect(notice?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('上站大师 → PM') })
    expect(notice?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('核对全站面包屑与首页上架方案') })

    // Once committed, same snapshot is never injected a second time
    journal.observe({ type: 'user/message', seq: 30, time: Date.now(), data: notice } as unknown as SessionEvent)
    const second = await journal.plan({ run, seats }, 'lead', 'zh', briefs, 'user', {
      interruptedSnapshot: () => snap,
    }, { turn: 3, step: 1, messages: [] })
    expect(second.find(m => m.source.kind === 'team-interrupted-snapshot')).toBeUndefined()

    const lines = formatBackgroundJobLines([{
      id: 'bash-1',
      kind: 'bash',
      label: 'node server.mjs\nsecond line ignored',
      status: 'running',
      startedAt: 1000,
      outputTotal: 0,
    }], 181_000, 'zh')
    expect(lines[0]).toContain('bash-1')
    expect(lines[0]).toContain('已运行 3 分钟')
    expect(lines[0]).not.toContain('second line')
  })

  it('scheduleTiming strips extraneous time_zone on interval/one-shot schedules and CHARTER_UNIT_LIMIT is 900', () => {
    expect(CHARTER_UNIT_LIMIT).toBe(900)
    const everyTiming = scheduleTiming({
      kind: 'every',
      every_seconds: 14_400,
      time_zone: 'Asia/Shanghai',
    })
    expect(everyTiming).toEqual({ kind: 'every', every_seconds: 14_400 })
    expect(() => scheduleDraft.parse({
      title: '定时巡检',
      prompt: '执行例行巡检',
      timing: everyTiming,
    })).not.toThrow()

    const dailyTiming = scheduleTiming({
      kind: 'daily',
      time: '09:00',
      time_zone: 'Asia/Shanghai',
      every_seconds: 600,
    })
    expect(dailyTiming).toEqual({ kind: 'daily', daily: { time: '09:00', time_zone: 'Asia/Shanghai' } })
  })
})
