import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  applyMarkdownSectionPatch,
  formatMarkdownDelta,
} from '../src/shared/federation-briefs.js'
import { ScopedBriefStore } from '../src/host/federation/briefs.js'
import { SeatPromptJournal } from '../src/host/federation/prompt-sync.js'
import type { FederatedRun, FederatedSeat } from '../src/shared/federation.js'

const dirs: string[] = []
function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'rt-one-board-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Markdown section patching, 1-manager-1-board, and handover continuity', () => {
  it('patches arbitrary Markdown sections incrementally without erasing untouched sections or code fences', () => {
    const initial = [
      '### 阶段焦点与不做项',
      '- 本阶段只打 V3 草稿',
      '- 暂不接支付与登录',
      '',
      '### 已拍板决定与红线',
      '- 严禁上线 publish',
      '',
      '### 共享资料',
      '```md',
      '### not-a-heading-inside-code',
      '```',
      '- `radar/seo.md`',
    ].join('\n')

    const updated = applyMarkdownSectionPatch(initial, {
      setSections: [
        { heading: '已拍板决定与红线', content: '- 严禁上线 publish\n- 禁止使用水印' },
        { heading: '各组分工与拍板权', content: '- SEO 拍板页面结构\n- PM/UX 拍板交互' },
      ],
    })

    expect(updated).toContain('### 阶段焦点与不做项\n- 本阶段只打 V3 草稿\n- 暂不接支付与登录')
    expect(updated).toContain('### 已拍板决定与红线\n- 严禁上线 publish\n- 禁止使用水印')
    expect(updated).toContain('### 各组分工与拍板权\n- SEO 拍板页面结构\n- PM/UX 拍板交互')
    expect(updated).toContain('### not-a-heading-inside-code')

    const removed = applyMarkdownSectionPatch(updated, { removeSections: ['共享资料'] })
    expect(removed).not.toContain('### 共享资料')
    expect(removed).toContain('### 阶段焦点与不做项')

    const delta = formatMarkdownDelta(initial, removed, 'zh')
    expect(delta).toContain('更新小节「已拍板决定与红线」')
    expect(delta).toContain('新增小节「各组分工与拍板权」')
    expect(delta).toContain('移除小节「共享资料」')
  })

  it('persists section-level charter and group brief patches via ScopedBriefStore', async () => {
    const store = new ScopedBriefStore(tempRoot())
    const runId = 'run-section-patch'

    const c1 = await store.saveCharter({
      runId,
      sectionPatch: {
        setSections: [
          { heading: '阶段焦点', content: '交付 V3 草稿' },
          { heading: '全队红线', content: '- 严禁 publish' },
        ],
      },
      expectedHash: null,
      updatedBy: 'leader',
      updatedBySeatId: 'l1',
    })
    expect(c1?.text).toContain('### 阶段焦点\n交付 V3 草稿')
    expect(c1?.text).toContain('### 全队红线\n- 严禁 publish')

    const c2 = await store.saveCharter({
      runId,
      sectionPatch: {
        setSections: [{ heading: '共享资料', content: '- `site/ui/v3/design-spec.md`' }],
      },
      expectedHash: c1!.hash,
      updatedBy: 'leader',
      updatedBySeatId: 'l1',
    })
    expect(c2?.text).toContain('### 阶段焦点\n交付 V3 草稿')
    expect(c2?.text).toContain('### 全队红线\n- 严禁 publish')
    expect(c2?.text).toContain('### 共享资料\n- `site/ui/v3/design-spec.md`')

    const g1 = await store.writeSupervisorBrief({
      runId,
      ownerSeatId: 'l2',
      sectionPatch: {
        setSections: [{ heading: '本组焦点', content: '落完 6+1 页面交互' }],
      },
    })
    expect(g1.text).toContain('### 本组焦点\n落完 6+1 页面交互')
  })

  it('re-anchors active charter after compaction and hands over archived brief content when an L2 manager is promoted to team lead', async () => {
    const store = new ScopedBriefStore(tempRoot())
    const runId = 'run-handover'
    const now = new Date().toISOString()
    const run: FederatedRun = {
      runId,
      engine: 'federated-roots-v1',
      leaderSeatId: 'l1',
      topologyRevision: 1,
      maxDepth: 4,
      updatedAt: now,
    }
    const seats: FederatedSeat[] = [
      { runId, seatId: 'l1', parentSeatId: null, displayName: '上站大师', roleId: 'r1', status: 'active', currentSessionId: 's1', currentGeneration: 1, tenure: 1, updatedAt: now },
      { runId, seatId: 'l2', parentSeatId: 'l1', displayName: 'PM/UX', roleId: 'r2', status: 'active', currentSessionId: 's2', currentGeneration: 1, tenure: 1, updatedAt: now },
      { runId, seatId: 'l3', parentSeatId: 'l2', displayName: '程序员', roleId: 'r3', status: 'active', currentSessionId: 's3', currentGeneration: 1, tenure: 1, updatedAt: now },
    ]
    const c1 = await store.saveCharter({
      runId,
      text: '### 阶段焦点\n交付 V3 草稿\n\n### 全队红线\n- 严禁上线 publish',
      expectedHash: null,
      updatedBy: 'leader',
      updatedBySeatId: 'l1',
    })
    const l2Brief = await store.writeSupervisorBrief({
      runId,
      ownerSeatId: 'l2',
      text: '### 本组规矩\n- 先编辑再下载',
    })

    // L2 sees charter on Turn 1; L3 does NOT see charter (strict 1-hop) and sees L2's group brief
    const l2Journal = new SeatPromptJournal()
    const l3Journal = new SeatPromptJournal()
    const l2Init = await l2Journal.plan({ run, seats }, 'l2', 'zh', store, 'user')
    const l3Init = await l3Journal.plan({ run, seats }, 'l3', 'zh', store, 'user')
    expect(l2Init.some(m => m.source.kind === 'team-charter')).toBe(true)
    expect(l3Init.some(m => m.source.kind === 'team-charter')).toBe(false)
    expect(l3Init.some(m => m.source.kind === 'team-scoped-brief')).toBe(true)

    let seq = 1
    const asSeq = (n: number) => n as SessionSeq
    for (const m of l2Init) {
      l2Journal.observe({ type: 'user/message', seq: asSeq(seq++), time: Date.now(), data: m, surfaceOp: 'append' })
    }
    // Simulate charter update -> L2 sees section delta
    await store.saveCharter({
      runId,
      sectionPatch: { setSections: [{ heading: '已拍板决定', content: '- 仅免费模式，暂不接支付' }] },
      expectedHash: c1!.hash,
      updatedBy: 'leader',
      updatedBySeatId: 'l1',
    })
    const l2Delta = await l2Journal.plan({ run, seats }, 'l2', 'zh', store, 'user')
    const charterUpdateNotice = l2Delta.find(m => m.source.kind === 'team-charter')
    expect(JSON.stringify(charterUpdateNotice?.content)).toContain('新增小节「已拍板决定」')
    for (const m of l2Delta) {
      l2Journal.observe({ type: 'user/message', seq: asSeq(seq++), time: Date.now(), data: m, surfaceOp: 'append' })
    }

    // Simulate compaction shadowing up to seq -> charter automatically re-anchors on next turn
    l2Journal.observe({
      type: 'compaction/summary',
      seq: asSeq(seq++),
      time: Date.now(),
      data: {
        compactionId: 'cmp-1' as never,
        summary: [{ type: 'text', text: 'Compacted' }],
        shadowedSeqs: Array.from({ length: seq - 1 }, (_, i) => asSeq(i + 1)),
        shadowedRange: { start: asSeq(1), end: asSeq(seq - 1) },
        shadowedTokenCount: 1000,
        provider: 'fixture',
        model: 'fixture',
      },
    })
    const l2PostCompaction = await l2Journal.plan({ run, seats }, 'l2', 'zh', store, 'user')
    expect(l2PostCompaction.some(m => m.source.kind === 'team-charter')).toBe(true)
    for (const m of l2PostCompaction) {
      l2Journal.observe({ type: 'user/message', seq: asSeq(seq++), time: Date.now(), data: m, surfaceOp: 'append' })
    }

    // Now simulate promoting L2 to Team Leader and archiving L2's old group brief
    await store.archiveBrief({
      runId,
      briefId: l2Brief.briefId,
      expectedHash: l2Brief.hash,
      expectedBindingRevision: l2Brief.bindingRevision,
    })
    const promotedRun: FederatedRun = { ...run, leaderSeatId: 'l2', topologyRevision: 2 }
    const promotedSeats: FederatedSeat[] = [
      { ...seats[1], parentSeatId: null, tenure: 2 },
      { ...seats[0], parentSeatId: 'l2', tenure: 2 },
      { ...seats[2], parentSeatId: 'l2', tenure: 2 },
    ]
    const handoverNotices = await l2Journal.plan({ run: promotedRun, seats: promotedSeats }, 'l2', 'zh', store, 'user')
    const topoNotice = handoverNotices.find(m => m.source.kind === 'team-topology')
    expect(JSON.stringify(topoNotice?.content)).toContain('你已晋升为总队长')
    expect(JSON.stringify(topoNotice?.content)).toContain('原作为中层主管维护的小组简报已自动归档留底')
    expect(JSON.stringify(topoNotice?.content)).toContain('先编辑再下载')
  })
})
