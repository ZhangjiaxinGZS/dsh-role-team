import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { FederationSettlement } from '../src/host/federation/settlement.js'
import { FederationTransport, federationDigest, rootBinding, type FederationHost } from '../src/host/federation/transport.js'
import { SeatPromptJournal } from '../src/host/federation/prompt-sync.js'
import { formatBriefDocument, formatMarkdownDelta, hasBriefContent } from '../src/shared/federation-briefs.js'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rt-living-'))
  dirs.push(dir)
  return dir
}

function makeRun(runId: string, leaderSeatId = 'lead'): FederatedRun {
  return {
    runId,
    engine: 'federated-roots-v1',
    leaderSeatId,
    topologyRevision: 1,
    maxDepth: null,
    updatedAt: new Date(0).toISOString(),
  }
}

function makeSeat(runId: string, seatId: string, parentSeatId: string | null, displayName = seatId): FederatedSeat {
  return {
    runId,
    seatId,
    displayName,
    roleId: null,
    parentSeatId,
    status: 'active',
    currentSessionId: `session-${seatId}`,
    currentGeneration: 1,
    tenure: 1,
    updatedAt: new Date(0).toISOString(),
  }
}

const ev = <T extends SessionEvent = SessionEvent>(raw: Record<string, unknown>) => raw as unknown as T

describe('Pillar 1: Living Delegation Lifecycle (replace: true + close_delegation)', () => {
  it('supersedes prior same-route barrier edges on replace: true, preserves scopes, isolates independent edges, and survives cold replay', async () => {
    const dir = await makeTempDir()
    const runId = 'living-run'
    const run: FederatedRun = makeRun(runId)
    const seats = [
      makeSeat(runId, 'lead', null, 'Lead'),
      makeSeat(runId, 'pm', 'lead', 'PM'),
    ]
    const accepted = new Map<string, Set<string>>()
    const deliveries: { target: string; mode: string; message: UserMessage }[] = []
    const host: FederationHost = {
      async resolveAgent(sessionId) {
        return {
          async accepted() { return accepted.get(sessionId) ?? new Set() },
          isRunning: () => false,
          enqueue(mode, message) {
            deliveries.push({ target: sessionId, mode, message })
            const key = (message.source as Record<string, unknown>).federationKey
            if (typeof key === 'string') {
              const set = accepted.get(sessionId) ?? new Set<string>()
              set.add(key)
              accepted.set(sessionId, set)
            }
          },
          async flush() { return true },
        }
      },
    }
    const store = { read: () => ({ run, seats }) }
    let transport = new FederationTransport(store, dir, host)
    let settlement = new FederationSettlement(transport, { stragglerGuard: false, localeOf: () => 'zh' })
    const lead = rootBinding(seats[0])

    // 1. Initial barrier assignment with scopes
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 1, senderSeq: 1,
      deliveryId: 'ord-1', text: 'Build v1', mode: 'steer', intent: 'assign', scopes: ['site/v1'],
    })
    // 2. Separate independent task on the same route
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 1, senderSeq: 2,
      deliveryId: 'ind-1', text: 'Long background audit', mode: 'steer', intent: 'assign', independent: true,
    })
    expect((await settlement.activeDelegationsOf(runId, lead)).map(e => e.id).sort()).toEqual(['ind-1', 'ord-1'])

    // 3. Replace barrier assignment without specifying scopes -> supersedes ord-1, preserves site/v1, leaves ind-1 intact
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 2, senderSeq: 5,
      deliveryId: 'ord-2', text: 'Actually build v2 + button fix', mode: 'steer', intent: 'assign', replace: true,
    })
    const afterReplace1 = await settlement.activeDelegationsOf(runId, lead)
    expect(afterReplace1.map(e => e.id).sort()).toEqual(['ind-1', 'ord-2'])
    expect(afterReplace1.find(e => e.id === 'ord-2')?.scopes).toEqual(['site/v1'])

    // 4. Replace again with explicit new scopes -> supersedes ord-2 and switches scopes cleanly
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 3, senderSeq: 8,
      deliveryId: 'ord-3', text: 'Resume v3 after restart', mode: 'steer', intent: 'assign', replace: true, scopes: ['site/v3'],
    })
    const afterReplace2 = await settlement.activeDelegationsOf(runId, lead)
    expect(afterReplace2.map(e => e.id).sort()).toEqual(['ind-1', 'ord-3'])
    expect(afterReplace2.find(e => e.id === 'ord-3')?.scopes).toEqual(['site/v3'])

    // 5. Cold crash-replay: wipe delegations ledger and rebuild purely from deliveries.json
    await settlement.dispose()
    await rm(join(dir, 'delegations-' + federationDigest(runId) + '.json'))
    transport = new FederationTransport(store, dir, host)
    settlement = new FederationSettlement(transport, { stragglerGuard: false, localeOf: () => 'zh' })

    const replayed = await settlement.activeDelegationsOf(runId, lead)
    expect(replayed.map(e => e.id).sort()).toEqual(['ind-1', 'ord-3'])
    expect(replayed.find(e => e.id === 'ord-3')?.scopes).toEqual(['site/v3'])
    await settlement.dispose()
  })

  it('closes open delegations via closeDelegationsBySupervisor without waking idle child, flushes unblocked staged sibling reports, notifies tasks only on completed, and survives cold replay', async () => {
    const dir = await makeTempDir()
    const runId = 'close-run'
    const run: FederatedRun = makeRun(runId)
    const seats = [
      makeSeat(runId, 'lead', null, 'Lead'),
      makeSeat(runId, 'pm', 'lead', 'PM'),
      makeSeat(runId, 'mkt', 'lead', 'Market'),
    ]
    const accepted = new Map<string, Set<string>>()
    const deliveries: { target: string; mode: string; text: string }[] = []
    const host: FederationHost = {
      async resolveAgent(sessionId) {
        return {
          async accepted() { return accepted.get(sessionId) ?? new Set() },
          isRunning: () => false,
          enqueue(mode, message) {
            const text = message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
            deliveries.push({ target: sessionId, mode, text })
            const key = (message.source as Record<string, unknown>).federationKey
            if (typeof key === 'string') {
              const set = accepted.get(sessionId) ?? new Set<string>()
              set.add(key)
              accepted.set(sessionId, set)
            }
          },
          async flush() { return true },
        }
      },
    }
    const store = { read: () => ({ run, seats }) }
    const closedTaskCallbacks: Array<{ id: string; taskId?: string }> = []
    let transport = new FederationTransport(store, dir, host)
    let settlement = new FederationSettlement(transport, {
      stragglerGuard: false,
      localeOf: () => 'zh',
      onDelegationsClosed: (_runId, closed) => { closedTaskCallbacks.push(...closed) },
    })
    const lead = rootBinding(seats[0])
    const pm = rootBinding(seats[1])
    const mkt = rootBinding(seats[2])

    // Dispatch to both PM (linked to task-1) and Market
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 1, senderSeq: 1,
      deliveryId: 'assign-pm', text: 'Ship v22', mode: 'steer', intent: 'assign', taskId: 'task-1',
    })
    await transport.send({
      from: lead, toSeatId: 'mkt', turn: 1, senderSeq: 2,
      deliveryId: 'assign-mkt', text: 'Audit SEO', mode: 'steer', intent: 'assign',
    })

    // Market finishes -> held in stagedReports because PM is still open
    const mktEvents: SessionEvent[] = [
      ev({ seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } }),
      ev({
        seq: 2, time: 2, type: 'user/message',
        data: createUserMessage({
          source: { kind: 'agent-message', form: 'relay', senderSessionId: SessionId(lead.sessionId), senderSeatId: 'lead', senderName: 'Lead', senderGeneration: 1, deliveryId: 'assign-mkt', topologyRevision: 1, turn: 1, deliveryKind: 'direct', relation: 'child', intent: 'assign' } as unknown as UserMessage['source'],
          content: [{ type: 'text', text: 'Audit SEO' }],
        }),
      }),
      ev({
        seq: 3, time: 3, type: 'assistant/message',
        data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'SEO audit complete.' }] } },
      }),
    ]
    const mktEnd = ev<SessionEvent<'turn/end'>>({ seq: 4, time: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await settlement.settle(mkt, { id: SessionId(mkt.sessionId), header: {}, isOwnSeq: () => true }, [...mktEvents, mktEnd], mktEnd)
    expect((await settlement.stagedReportsOfParent(runId, lead)).length).toBe(1)

    // PM does a direct user chat write -> emits [静默同步] with close_delegation hint, leaving delegation open
    const pmHumanEvents: SessionEvent[] = [
      ev({ seq: 10, time: 10, type: 'turn/start', data: { turn: 2 } }),
      ev({ seq: 11, time: 11, type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Kill leftover server' }] }) }),
      ev({ seq: 12, time: 12, type: 'tool/call', data: { turn: 2, step: 1, callId: 'c1', name: 'job_kill', arguments: '{}' } }),
      ev({ seq: 13, time: 13, type: 'assistant/message', data: { turn: 2, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Killed server and verified v22.' }] } } }),
    ]
    const pmHumanEnd = ev<SessionEvent<'turn/end'>>({ seq: 14, time: 14, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await settlement.settle(pm, { id: SessionId(pm.sessionId), header: {}, isOwnSeq: () => true }, [...pmHumanEvents, pmHumanEnd], pmHumanEnd)
    const silentSync = deliveries.find(d => d.target === lead.sessionId && d.text.includes('[静默同步]'))
    expect(silentSync?.text).toContain('close_delegation')

    const pmDeliveriesBefore = deliveries.filter(d => d.target === pm.sessionId).length
    // Supervisor explicitly closes PM's delegation as completed
    const closed = await settlement.closeDelegationsBySupervisor(lead, 'pm', { reason: 'completed', note: 'Verified v22 live' })
    expect(closed).toEqual({ closedIds: ['assign-pm'], flushedStagedReports: true })
    // Idle PM was NOT woken
    expect(deliveries.filter(d => d.target === pm.sessionId).length).toBe(pmDeliveriesBefore)
    // Staged Market report was immediately flushed to Lead
    expect(deliveries.some(d => d.target === lead.sessionId && d.text.includes('SEO audit complete.'))).toBe(true)
    // Linked task completion callback fired
    expect(closedTaskCallbacks).toEqual([{ id: 'assign-pm', taskId: 'task-1' }])
    expect(await settlement.activeDelegationsOf(runId, lead)).toEqual([])

    // Test cancelled does NOT complete linked task, and closing a multi-edge workstream closes all same-class edges cleanly
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 2, senderSeq: 20,
      deliveryId: 'assign-pm-2', text: 'Obsolete task', mode: 'steer', intent: 'assign', taskId: 'task-2',
    })
    await transport.send({
      from: lead, toSeatId: 'pm', turn: 2, senderSeq: 21,
      deliveryId: 'assign-pm-2-followup', text: 'Follow-up on obsolete task', mode: 'steer', intent: 'question',
    })
    const cancelled = await settlement.closeDelegationById(runId, 'assign-pm-2-followup', 'cancelled')
    expect(cancelled).toEqual({ closed: true, flushedStagedReports: false })
    expect(closedTaskCallbacks).toHaveLength(1)
    expect(await settlement.activeDelegationsOf(runId, lead)).toEqual([])

    // Cold crash-replay: deleting delegations.json never resurrects supervisor-closed edges
    await settlement.dispose()
    await rm(join(dir, 'delegations-' + federationDigest(runId) + '.json'))
    transport = new FederationTransport(store, dir, host)
    settlement = new FederationSettlement(transport, { stragglerGuard: false, localeOf: () => 'zh' })
    expect(await settlement.activeDelegationsOf(runId, lead)).toEqual([])
    await settlement.dispose()
  })
})

describe('Pillar 2: Standing Rules vs. Current Focus on Charter & Group Briefs', () => {
  it('preserves standingRules when text is rewritten, supports incremental addRules/removeRules, merges on move, clones on fork, and renders/diffs cleanly', async () => {
    const dir = await makeTempDir()
    const store = new ScopedBriefStore(dir)
    const runId = 'site-run'

    // 1. Create charter with standing rules + focus
    const c1 = await store.saveCharter({
      runId,
      expectedHash: null,
      updatedBy: 'leader',
      text: '### 当前焦点\n发布 v8 年度词工具页',
      rulesPatch: { addRules: ['新页面必须挂首页入口', '所有工具页严守展示→制作→保存三步流'] },
    })
    expect(c1?.standingRules).toBe('- 新页面必须挂首页入口\n- 所有工具页严守展示→制作→保存三步流')
    expect(c1?.text).toContain('发布 v8')

    // 2. Rewrite focus text completely WITHOUT passing standingRules -> standingRules MUST survive untouched!
    const c2 = await store.saveCharter({
      runId,
      expectedHash: c1!.hash,
      updatedBy: 'leader',
      text: '### 当前焦点\n推进 v9 锁屏壁纸页与顶栏方案 A',
    })
    expect(c2?.standingRules).toBe('- 新页面必须挂首页入口\n- 所有工具页严守展示→制作→保存三步流')
    expect(c2?.text).toBe('### 当前焦点\n推进 v9 锁屏壁纸页与顶栏方案 A')

    // 3. Incrementally add + remove a rule WITHOUT touching text -> text survives untouched!
    const c3 = await store.saveCharter({
      runId,
      expectedHash: c2!.hash,
      updatedBy: 'leader',
      rulesPatch: {
        addRules: ['上线前必看合站真图核对按钮对比度', '新页面必须挂首页入口'], // duplicate ignored
        removeRules: ['三步流'], // unique substring removes matching rule
      },
    })
    expect(c3?.standingRules).toBe('- 新页面必须挂首页入口\n- 上线前必看合站真图核对按钮对比度')
    expect(c3?.text).toBe(c2?.text)

    // 4. Delta reports rule additions & removals cleanly
    const delta = formatMarkdownDelta(c2!.text, c3!.text, 'zh', c2!.standingRules, c3!.standingRules)
    expect(delta).toContain('新增长期铁律：上线前必看合站真图核对按钮对比度')
    expect(delta).toContain('移除长期铁律：所有工具页严守展示→制作→保存三步流')

    // 5. Formatted document pins standing rules first
    const rendered = formatBriefDocument(c3!, 'zh')
    expect(rendered.indexOf('长期铁律')).toBeGreaterThan(-1)
    expect(rendered.indexOf('长期铁律')).toBeLessThan(rendered.indexOf('当前焦点'))

    // 6. Group brief: standing-rules-only brief is valid, preserved across text rewrites, and cloned on fork
    const b1 = await store.writeSupervisorBrief({
      runId,
      ownerSeatId: 'pm',
      rulesPatch: { addRules: ['全站页脚必须与首页深色体系一致'] },
    })
    expect(hasBriefContent(b1)).toBe(true)
    expect(b1.text).toBe('')
    expect(b1.standingRules).toBe('- 全站页脚必须与首页深色体系一致')

    const b2 = await store.writeSupervisorBrief({
      runId,
      ownerSeatId: 'pm',
      text: '本轮做 Game v2 改造',
    })
    expect(b2.standingRules).toBe('- 全站页脚必须与首页深色体系一致')
    expect(b2.text).toBe('本轮做 Game v2 改造')

    // 7. Standing rules unit limit enforced (400 CJK chars)
    await expect(store.saveCharter({
      runId,
      expectedHash: c3!.hash,
      updatedBy: 'leader',
      standingRules: '规'.repeat(401),
    })).rejects.toThrow(/400/)

    // 8. Fork cloneRun preserves standingRules on both charter and group brief
    const seatMap = new Map([['lead', 'lead-fork'], ['pm', 'pm-fork']])
    await store.cloneRun(runId, 'site-run-fork', seatMap)
    const clonedCharter = await store.readCharter('site-run-fork')
    const clonedBriefs = await store.list('site-run-fork')
    expect(clonedCharter?.standingRules).toBe(c3?.standingRules)
    expect(clonedBriefs.find(b => b.ownerSeatId === 'pm-fork')?.standingRules).toBe('- 全站页脚必须与首页深色体系一致')
  })

  it('delivers standingRules on team-charter & team-scoped-brief and re-anchors them after compaction', async () => {
    const dir = await makeTempDir()
    const store = new ScopedBriefStore(dir)
    const runId = 'prompt-rules'
    const run: FederatedRun = makeRun(runId)
    const seats = [
      makeSeat(runId, 'lead', null, 'Lead'),
      makeSeat(runId, 'pm', 'lead', 'PM'),
      makeSeat(runId, 'dev', 'pm', 'Dev'),
    ]
    await store.saveCharter({
      runId,
      expectedHash: null,
      updatedBy: 'leader',
      standingRules: '- 老流量页 URL 绝不改动',
      text: '推进 v10',
    })
    await store.writeSupervisorBrief({
      runId,
      ownerSeatId: 'pm',
      standingRules: '- 按钮必须用 :where 隔离样式防白底白字',
      text: '修复首页卡片',
    })

    // PM receives charter with standingRules pinned; Dev receives PM's group brief with standingRules pinned
    const pmJournal = new SeatPromptJournal()
    const pmNotices1 = await pmJournal.plan({ run, seats }, 'pm', 'zh', store, 'user')
    const charterNotice1 = pmNotices1.find(n => n.source.kind === 'team-charter')
    const charterText1 = charterNotice1?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
    expect(charterText1).toContain('长期铁律')
    expect(charterText1).toContain('老流量页 URL 绝不改动')
    expect(charterText1).toContain('推进 v10')

    // Simulate committing notice at seq 5, then compacting seq 5 -> standing rules re-anchor automatically
    pmJournal.observe(ev({ seq: 5, time: 5, type: 'user/message', data: charterNotice1! }))
    pmJournal.observe(ev({ seq: 10, time: 10, type: 'compaction/summary', data: { shadowedSeqs: [5] } }))
    const pmNotices2 = await pmJournal.plan({ run, seats }, 'pm', 'zh', store, 'user')
    const reanchored = pmNotices2.find(n => n.source.kind === 'team-charter')
    const reanchoredText = reanchored?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
    expect(reanchoredText).toContain('老流量页 URL 绝不改动')

    const devJournal = new SeatPromptJournal()
    const devNotices = await devJournal.plan({ run, seats }, 'dev', 'zh', store, 'user')
    const briefNotice = devNotices.find(n => n.source.kind === 'team-scoped-brief')
    const briefText = briefNotice?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
    expect(briefText).toContain('长期铁律')
    expect(briefText).toContain('按钮必须用 :where 隔离样式防白底白字')
    // Strict 1-hop: Dev STILL never sees Team Charter!
    expect(devNotices.some(n => n.source.kind === 'team-charter')).toBe(false)
  })
})
