import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import Teams from '@deepseek-ai/dsh-agent-team'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import Schedule from '@deepseek-ai/dsh-schedule'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Query from '@deepseek-ai/dsh-session-query'
import SessionReferences from '@deepseek-ai/dsh-session-reference'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Json from '@deepseek-ai/dsh-storage-json'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as BoardTools from '@deepseek-ai/dsh-tool-agent-team'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import Registry from '@deepseek-ai/dsh-typert-registry'
import Workspace from '@deepseek-ai/dsh-workspace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type RoleTeam from '../src/host/index.js'
import type { FederationRuntime } from '../src/host/federation/runtime.js'
import { rootBinding } from '../src/host/federation/transport.js'
import { serializeMarkdown } from '../src/host/role-store/markdown.js'
import { isSilentTeamNotice } from '../src/shared/message-taxonomy.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

class Catalog extends Query {
  async searchSessions(): Promise<never> {
    throw new Error('Outside this fixture')
  }
  async searchEvents(): Promise<never> {
    throw new Error('Outside this fixture')
  }
}

class TextUploads extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fileUploads')
  }
  registerAgentResolver() {
    return () => {}
  }
  bindPrompt() {
    return { commit() {}, [Symbol.dispose]() {} }
  }
}

type ScriptedCall = { name: string; args?: Record<string, unknown> }
type ScriptedReply = {
  calls?: ScriptedCall[]
  text?: string
  beforeFinish?: (signal: AbortSignal | undefined) => Promise<void>
}

class Adapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  script?: (request: GenerateOptions) => Promise<ScriptedReply>
  reply = 'ok'

  async listModels(provider: string) {
    return [{ id: 'fixture', name: 'fixture', provider }]
  }

  async resolveModel(provider: string, id: string) {
    return { id, provider, name: id }
  }

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const response = await this.script?.(request)
    if (request.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
      return
    }
    if (response?.beforeFinish) {
      await response.beforeFinish(request.signal)
      if (request.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
        return
      }
    }
    const calls = response?.calls ?? []
    if (calls.length) {
      for (const [index, call] of calls.entries()) {
        const id = crypto.randomUUID() as ToolCallId
        const args = JSON.stringify(call.args ?? {})
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = response?.text ?? this.reply
    if (text) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Track B: cross-layer human chat, wait_agent state unity, host quiescence watchdog, and interruptTeam', () => {
  let folder: string
  let cwd: string
  let ctx: Context
  let service: RoleTeam
  let model: Adapter

  const roleId = 'worker'
  const roleDoc = () => serializeMarkdown({ id: roleId, name: 'Worker', summary: 'Execute work' }, 'Follow instructions.')

  const fedRuntime = () => (service as unknown as { federated: FederationRuntime }).federated

  async function boot() {
    ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(Json, { root: join(folder, 'tables') })
    await ctx.plugin(Domain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'native' } })
    await ctx.plugin(Persistence, { root: join(folder, 'logs') })
    await ctx.plugin(Catalog)
    await ctx.plugin(Workspace)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(Teams)
    await ctx.plugin(BoardTools)
    ctx.baseUrl = new URL('../', import.meta.url).href
    await ctx.plugin(Loader)
    await ctx.plugin(AgentPresets, { default: 'ordinary' })
    await ctx.plugin(AgentPreset, {
      id: 'ordinary',
      plugins: [{ id: 'fs', name: '@deepseek-ai/dsh-tool-fs' }],
    })
    await ctx.plugin(DefaultModel, { provider: 'fixture', model: 'fixture' })
    await ctx.plugin(Attachments, { dshHome: folder })
    await ctx.plugin(TextUploads)
    await ctx.plugin(Registry)
    await ctx.plugin(RemoteAccess)
    await ctx.plugin(Gateway)
    await ctx.plugin(SessionController)
    await ctx.plugin(ModelController)
    await ctx.plugin(SessionReferences)
    model = new Adapter()
    ctx.llm.registerAdapter(['fixture'], model)
    await ctx.plugin(SessionTitle, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 256 })
    await ctx.plugin(Schedule)
    const fiber = ctx.plugin((await import('dsh-role-team')).default, { roleStoreDir: join(folder, 'roles') })
    await fiber
    service = ctx.roleTeam
    await service.saveDocument({ roleId, text: roleDoc(), expectedHash: null })
  }

  async function createOrg(locale: 'zh' | 'en' = 'zh') {
    return service.createFederatedTeam({
      operationId: 'track-b-' + crypto.randomUUID(),
      workspaceCwd: cwd,
      title: 'Track B Team',
      locale,
      leaderSeatId: 'chief',
      seats: [
        { seatId: 'chief', parentSeatId: null, roleId, displayName: 'Chief' },
        { seatId: 'manager', parentSeatId: 'chief', roleId, displayName: 'Manager' },
        { seatId: 'worker-a', parentSeatId: 'manager', roleId, displayName: 'Worker A' },
        { seatId: 'worker-b', parentSeatId: 'manager', roleId, displayName: 'Worker B' },
      ],
    })
  }

  async function seatAgent(team: Awaited<ReturnType<typeof createOrg>>, seatId: string): Promise<Agent> {
    const seat = team.seats.find(s => s.seatId === seatId)!
    const res = await ctx.sessionController.resolveAgent(seat.currentSessionId as SessionId)
    if ('error' in res) throw res.error
    return res.agent
  }

  async function promptSeat(agent: Agent, text: string) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }

  async function callTool(agent: Agent, name: string, args: Record<string, unknown>, signal = new AbortController().signal) {
    const step = ToolStep.capture(ctx.tools, agent)
    const batch = await ctx.tools.execute({
      agent,
      signal,
      toolStep: step,
      calls: [{ type: 'tool-call', id: crypto.randomUUID() as ToolCallId, name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0].result
  }

  function parseToolResult(result: Awaited<ReturnType<typeof callTool>>) {
    const raw = result.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
    return JSON.parse(raw)
  }

  function agentMessages(agent: Agent) {
    return agent.session
      .ownEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'agent-message')
  }

  function turnStarts(agent: Agent) {
    return agent.session.ownEvents().filter(e => e.type === 'turn/start')
  }

  beforeEach(async () => {
    folder = await mkdtemp(join(process.cwd(), 'node_modules', '.track-b-'))
    cwd = join(folder, 'project')
    await mkdir(cwd)
    await boot()
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })

  // =========================================================================
  // Task 1: Cross-layer human-AI conversation / steer / cancel / redirect (5 paths)
  // =========================================================================

  it('Task 1 (5 paths): mixed steer settles; suspended chat stays silent & open; explicit stop reports & closes; idle chat stays silent; idle redirect escalates immediately', async () => {
    const team = await createOrg('zh')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const workerB = await seatAgent(team, 'worker-b')
    const { settlement } = fedRuntime()
    const managerBinding = rootBinding(team.seats.find(s => s.seatId === 'manager')!)

    // --- Path ④: Idle member private user chat -> stays silent, does NOT wake idle parent ---
    const mgrTurnsBefore = turnStarts(manager).length
    model.reply = '这是直接答复用户的独立解答。'
    await promptSeat(workerA, '帮我顺手解释下这段正则')
    await settlement.flush()
    await manager.whenIdle()
    expect(agentMessages(manager)).toHaveLength(0)
    expect(turnStarts(manager)).toHaveLength(mgrTurnsBefore)

    // --- Path ①: Running member on parent assignment receives human steer (origin === 'mixed') -> settles & closes edge ---
    const step1Started = Promise.withResolvers<void>()
    const releaseStep1 = Promise.withResolvers<void>()
    let mixedSteps = 0
    model.script = async req => {
      if (req.sessionId !== workerA.id) return { text: 'Manager ok' }
      if (++mixedSteps === 1) {
        return {
          text: 'Initial progress.',
          beforeFinish: async () => {
            step1Started.resolve()
            await releaseStep1.promise
          },
        }
      }
      return { text: 'Adjusted deliverable incorporating user steer.' }
    }
    const assign1 = await callTool(manager, 'send_message', { agent: 'Worker A', message: 'Build report', intent: 'assign' })
    expect(assign1.isError).toBeFalsy()
    await step1Started.promise
    workerA.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '把输出改成表格形式' }] }))
    releaseStep1.resolve()
    await workerA.whenIdle()
    await settlement.flush()
    await manager.whenIdle()
    expect(await settlement.activeDelegationsOf(team.run.runId, managerBinding)).toHaveLength(0)
    expect(agentMessages(manager).at(-1)!.data.content.map(b => (b.type === 'text' ? b.text : '')).join('\n'))
      .toContain('Adjusted deliverable incorporating user steer.')

    // --- Path ②: Suspended member with open delegation receives casual human chat -> silent, keeps delegation OPEN ---
    // Put Worker A into a suspended open delegation (asked parent a question and ended without final report)
    let workerATurn = 0
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        if (++workerATurn === 1) {
          return { calls: [{ name: 'send_message', args: { agent: 'Manager', message: 'Need clarification?', intent: 'question' } }] }
        }
        return { text: '' }
      }
      return { text: 'Manager noted.' }
    }
    await callTool(manager, 'send_message', { agent: 'Worker A', message: 'Task 2', intent: 'assign' })
    await workerA.whenIdle()
    await settlement.flush()
    await fedRuntime().transport.flushCoalescedQuestions(manager.id)
    await manager.whenIdle()
    expect(await settlement.activeDelegationsOf(team.run.runId, managerBinding)).toHaveLength(1)

    const mgrMsgCountBeforeSideChat = agentMessages(manager).length
    const mgrTurnCountBeforeSideChat = turnStarts(manager).length
    model.script = async () => ({ text: '好的，我目前在等主管确认口径，你刚才问的问题答案是 42。' })
    await promptSeat(workerA, '顺便问你个小问题，1+41等于几？')
    await settlement.flush()
    await manager.whenIdle()
    // Must NOT wake manager and MUST keep delegation open!
    expect(agentMessages(manager)).toHaveLength(mgrMsgCountBeforeSideChat)
    expect(turnStarts(manager)).toHaveLength(mgrTurnCountBeforeSideChat)
    expect(await settlement.activeDelegationsOf(team.run.runId, managerBinding)).toHaveLength(1)

    // --- Path ③: Suspended member receives explicit user stop -> sends explicit report to parent -> closes edge without duplicate settlement ---
    let stopStep = 0
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        if (++stopStep === 1) {
          return {
            calls: [{
              name: 'send_message',
              args: { agent: 'Manager', message: '用户已明确叫停 Task 2，现结单同步。', intent: 'report' },
            }],
          }
        }
        return { text: '好的，已按您的要求停止任务并通知主管结单。' }
      }
      return { text: 'Manager acknowledged stop.' }
    }
    await promptSeat(workerA, 'Task 2 取消，不用做了，通知一下你主管')
    await settlement.flush()
    await manager.whenIdle()
    expect(await settlement.activeDelegationsOf(team.run.runId, managerBinding)).toHaveLength(0)
    // Only ONE direct report message arrived (not a duplicate settlement wake!)
    expect(agentMessages(manager)).toHaveLength(mgrMsgCountBeforeSideChat + 1)
    expect(agentMessages(manager).at(-1)!.data.source).toMatchObject({ deliveryKind: 'direct', intent: 'report' })

    // --- Path ⑤: Idle member gets user requirement pivot while sibling B is running a barrier task ->
    //     explicit send_message(parent, question) wakes parent immediately & user reply does NOT cause second report! ---
    const bHold = Promise.withResolvers<void>()
    let pivotStep = 0
    model.script = async req => {
      if (req.sessionId === workerB.id) {
        return { text: 'B done', beforeFinish: async () => { await bHold.promise } }
      }
      if (req.sessionId === workerA.id) {
        if (++pivotStep === 1) {
          return {
            calls: [{
              name: 'send_message',
              args: { agent: 'Manager', message: '用户把全队交付口径改成 JSON，请指示是否同步调整。', intent: 'question' },
            }],
          }
        }
        return { text: '收到，我已经同步给主管协调全局口径。' }
      }
      return { text: 'Manager received pivot question.' }
    }
    await callTool(manager, 'send_message', { agent: 'Worker B', message: 'Long barrier task', intent: 'assign' })
    await vi.waitFor(() => expect(workerB.status).toBe('running'))

    const mgrCountBeforePivot = agentMessages(manager).length
    await promptSeat(workerA, '我们改一下方向，整套交付改成 JSON，帮我知会一下你主管')
    await settlement.flush()
    await fedRuntime().transport.flushCoalescedQuestions(manager.id)
    await manager.whenIdle()
    // Exactly 1 direct question arrived (user-facing reply did NOT trigger a second settlement wake!)
    expect(agentMessages(manager)).toHaveLength(mgrCountBeforePivot + 1)
    expect(agentMessages(manager).at(-1)!.data.source).toMatchObject({ deliveryKind: 'direct', intent: 'question' })

    // Also verify idle member sending unsolicited direct report while sibling B is busy is NOT buffered behind B's barrier!
    let unsolicitedStep = 0
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        if (++unsolicitedStep === 1) {
          return {
            calls: [{
              name: 'send_message',
              args: { agent: 'Manager', message: '用户直接交办的紧急变更已落地。', intent: 'report' },
            }],
          }
        }
        return { text: '已完成并汇报主管。' }
      }
      return { text: 'Manager saw unsolicited report immediately.' }
    }
    const mgrCountBeforeReport = agentMessages(manager).length
    await promptSeat(workerA, '帮我直接改完并 report 给主管')
    await settlement.flush()
    await manager.whenIdle()
    expect(agentMessages(manager)).toHaveLength(mgrCountBeforeReport + 1)
    expect(agentMessages(manager).at(-1)!.data.source).toMatchObject({
      deliveryKind: 'direct',
      intent: 'report',
      independent: true,
    })

    bHold.resolve()
    await workerB.whenIdle()
    await settlement.flush()
    await manager.whenIdle()
  })

  // =========================================================================
  // Task 2: wait_agent nextTurn queued_input_waiting + independent consistency + Host Quiescence Watchdog
  // =========================================================================

  it('Task 2.1: wait_agent (when native subagent tool is enabled) returns queued_input_waiting for nextTurn messages and re-calling wait_agent before turn end NEVER re-sleeps', async () => {
    const disposeNativeSubagent = ctx.tools.register({
      name: 'subagent', description: 'Native private subagent',
      parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    })
    const team = await createOrg('zh')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const { settlement } = fedRuntime()

    const holdA = Promise.withResolvers<void>()
    let managerStep = 0
    let queuedDelivered = false
    const waitResults: Array<Record<string, unknown>> = []

    const unsub = ctx.on('session/event', (session, event) => {
      if (session.id === manager.id && event.type === 'tool/result') {
        const text = event.data.message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
        try {
          const parsed = JSON.parse(text)
          if ('reason' in parsed) waitResults.push(parsed)
        } catch { /* ignore non-JSON */ }
      }
      if (session.id === manager.id && event.type === 'tool/call' && event.data.name === 'wait_agent' && !queuedDelivered) {
        queuedDelivered = true
        setTimeout(() => {
          manager.followup(createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: '队列里的下一轮消息' }],
          }))
        }, 20)
      }
    })

    try {
      model.script = async req => {
        if (req.sessionId === workerA.id) {
          return { text: 'A finished', beforeFinish: async () => { await holdA.promise } }
        }
        if (req.sessionId === manager.id) {
          managerStep++
          if (managerStep === 1) {
            return { calls: [{ name: 'send_message', args: { agent: 'Worker A', message: 'Slow task', intent: 'assign' } }] }
          }
          if (managerStep === 2) {
            // First wait_agent while workerA is running -> followup arrives in nextTurn -> MUST return queued_input_waiting
            return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
          }
          if (managerStep === 3) {
            // Re-calling wait_agent BEFORE ending the turn MUST return queued_input_waiting immediately (never re-sleep!)
            return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
          }
          if (managerStep === 4) {
            // End turn so the queued nextTurn message is delivered as Turn 2!
            return { text: '先结束本轮以接收排队消息。' }
          }
          // Turn 2: now the queued nextTurn message arrived; test schedule reminder in nextTurn too!
          if (managerStep === 5) {
            manager.followup(createUserMessage({
              source: { kind: 'schedule', form: 'notice' } as never,
              content: [{ type: 'text', text: '[SCHEDULE REMINDER]\ntitle: Check\nschedule_id_json: "s1"' }],
            }))
            return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
          }
          return { text: '收到所有排队消息。' }
        }
        return { text: 'ok' }
      }

      await promptSeat(manager, '先派发慢任务然后等待')
      await vi.waitFor(() => expect(waitResults.length).toBeGreaterThanOrEqual(3), { timeout: 4000 })

      expect(waitResults[0]).toMatchObject({
        timedOut: false,
        allSettled: false,
        reason: 'queued_input_waiting',
        activeDelegations: ['Worker A'],
      })
      expect(String(waitResults[0].guidance)).toContain('结束本轮')

      // Second wait_agent in the SAME turn returned immediately with queued_input_waiting (never marked seen!)
      expect(waitResults[1]).toMatchObject({
        timedOut: false,
        allSettled: false,
        reason: 'queued_input_waiting',
        activeDelegations: ['Worker A'],
      })

      // Schedule reminder in nextTurn also triggered queued_input_waiting
      expect(waitResults[2]).toMatchObject({
        timedOut: false,
        allSettled: false,
        reason: 'queued_input_waiting',
      })
    } finally {
      unsub()
      disposeNativeSubagent()
      holdA.resolve()
      await workerA.whenIdle()
      await settlement.flush()
      await manager.whenIdle()
    }
  })

  it('Task 2.2: independent: true child settles into followup immediately while a barrier child is still running (pure async + wait_agent)', async () => {
    const disposeNativeSubagent = ctx.tools.register({
      name: 'subagent', description: 'Native private subagent',
      parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    })
    const team = await createOrg('en')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const workerB = await seatAgent(team, 'worker-b')
    const { settlement } = fedRuntime()

    const holdA = Promise.withResolvers<void>()
    const holdB = Promise.withResolvers<void>()
    let managerStep = 0
    const waitResults: Array<Record<string, unknown>> = []

    const unsub = ctx.on('session/event', (session, event) => {
      if (session.id === manager.id && event.type === 'tool/result') {
        const text = event.data.message.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
        try {
          const parsed = JSON.parse(text)
          if ('reason' in parsed) waitResults.push(parsed)
        } catch { /* ignore non-JSON */ }
      }
      if (session.id === manager.id && event.type === 'tool/call' && event.data.name === 'wait_agent') {
        // Release ONLY independent Worker B while barrier Worker A stays blocked!
        setTimeout(() => holdB.resolve(), 25)
      }
    })

    try {
      model.script = async req => {
        if (req.sessionId === workerA.id) return { text: 'Barrier A done', beforeFinish: async () => { await holdA.promise } }
        if (req.sessionId === workerB.id) return { text: 'Independent B done', beforeFinish: async () => { await holdB.promise } }
        if (req.sessionId === manager.id) {
          managerStep++
          if (managerStep === 1) {
            return {
              calls: [
                { name: 'send_message', args: { agent: 'Worker A', message: 'Slow barrier', intent: 'assign' } },
                { name: 'send_message', args: { agent: 'Worker B', message: 'Fast independent', intent: 'assign', independent: true } },
              ],
            }
          }
          if (managerStep === 2) {
            return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
          }
          return { text: 'Got independent B report while A is still running.' }
        }
        return { text: 'Manager ok' }
      }

      await promptSeat(manager, 'Assign barrier A and independent B, then wait(barrier)')
      await vi.waitFor(() => expect(waitResults).toHaveLength(1), { timeout: 3000 })
      // Independent B's settlement enters nextTurn (followup) without hijacking the active turn -> queued_input_waiting!
      expect(waitResults[0]).toMatchObject({
        timedOut: false,
        allSettled: false,
        reason: 'queued_input_waiting',
        activeDelegations: ['Worker A'],
      })
      expect(workerA.status).toBe('running')
    } finally {
      unsub()
      disposeNativeSubagent()
      holdB.resolve()
      holdA.resolve()
      await workerB.whenIdle()
      await workerA.whenIdle()
      await settlement.flush()
      await manager.whenIdle()
    }
  })

  it('Task 2.3: host-level IdleQuiescenceWatchdog wakes an idle supervisor when delegated workers stall, deduplicates without spamming, and respects pending approvals / compaction', async () => {
    const team = await createOrg('zh')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const runtime = fedRuntime()
    runtime.quiescenceWatchdog.setWindowMs(40)

    // Case 1: Worker A receives assignment, asks a question to a peer (or parent) — actually simpler:
    // Worker A asks parent a question & ends with empty text (open delegation remains, Worker A becomes idle!).
    // Manager replies to the question without sending a message to Worker A and goes IDLE -> stalled subtree!
    let workerCalls = 0
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        if (++workerCalls === 1) {
          return { calls: [{ name: 'send_message', args: { agent: 'Manager', message: 'Blocked, waiting.', intent: 'question' } }] }
        }
        return { text: '' }
      }
      // Manager replies text-only (does NOT send_message to Worker A) and goes idle!
      return { text: '收到，稍后看。' }
    }

    await callTool(manager, 'send_message', { agent: 'Worker A', message: 'Implement feature', intent: 'assign' })
    await workerA.whenIdle()
    await runtime.settlement.flush()
    await manager.whenIdle()

    // Now manager is idle, workerA is idle, delegation edge is STILL open -> watchdog MUST wake manager ONCE!
    await vi.waitFor(() => {
      const wakes = manager.session.ownEvents().filter(e =>
        e.type === 'user/message' && e.data.source.kind === 'team-fan-in-ready' && e.data.source.reason === 'quiescence')
      expect(wakes).toHaveLength(1)
    }, { timeout: 2000 })
    await manager.whenIdle()

    const quiescenceEvents = () => manager.session.ownEvents().filter((e): e is SessionEvent<'user/message'> =>
      e.type === 'user/message' && e.data.source.kind === 'team-fan-in-ready' && e.data.source.reason === 'quiescence')
    expect(isSilentTeamNotice(quiescenceEvents()[0].data.source)).toBe(true)
    expect(quiescenceEvents()[0].data.content.map(b => (b.type === 'text' ? b.text : '')).join('')).toContain('Worker A')

    // Manager went idle again WITHOUT touching Worker A -> deduplication MUST prevent spam!
    await sleep(160)
    expect(quiescenceEvents()).toHaveLength(1)

    // Case 2: Guard against false positives during open compaction or pending approval
    const gateway = ctx.get('typertGateway')!
    const pendingSpy = vi.spyOn(gateway, 'getPendingRemoteEvents').mockReturnValue([
      { event: 'approval/request', agentId: workerA.id } as never,
    ])
    // Advance workerA's seq so fingerprint changes while approval is pending
    const compactionId = crypto.randomUUID() as import('@deepseek-ai/dsh-compaction/types').CompactionId
    workerA.session.append('compaction/start', {
      compactionId,
      turn: null,
    })
    await sleep(140)
    expect(quiescenceEvents()).toHaveLength(1)
    pendingSpy.mockRestore()
    workerA.session.append('compaction/end', {
      compactionId,
      turn: null,
    })

    // Once approval & compaction clear and workerA's seq has changed -> watchdog re-arms and wakes once for new state!
    await vi.waitFor(() => expect(quiescenceEvents()).toHaveLength(2), { timeout: 2000 })
    await manager.whenIdle()
  })

  // =========================================================================
  // Task 3: interruptTeam RPC — clean full stop, zero ghost wakeups, clean resume
  // =========================================================================

  it('Task 3: interruptTeam stops all running seats, cancels straggler & quiescence timers, suppresses aborted ghost wakeups, and allows clean recovery', async () => {
    const team = await createOrg('zh')
    const chief = await seatAgent(team, 'chief')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const workerB = await seatAgent(team, 'worker-b')
    const runtime = fedRuntime()
    runtime.quiescenceWatchdog.setWindowMs(40)

    const holdA = Promise.withResolvers<void>()
    const holdB = Promise.withResolvers<void>()
    let chiefPhase: 'wait' | 'resume' = 'wait'
    let managerPhase: 'dispatch' | 'resume' = 'dispatch'

    model.script = async req => {
      if (req.sessionId === chief.id) {
        if (chiefPhase === 'wait' && !req.messages.some(m => m.role === 'tool')) {
          return { calls: [{ name: 'send_message', args: { agent: 'Manager', message: 'Kick off parallel batch', intent: 'assign' } }] }
        }
        if (chiefPhase === 'wait') {
          return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
        }
        return { text: 'Chief resumed cleanly.' }
      }
      if (req.sessionId === manager.id) {
        if (managerPhase === 'dispatch' && !req.messages.some(m => m.role === 'tool')) {
          return {
            calls: [
              { name: 'send_message', args: { agent: 'Worker A', message: 'Work A', intent: 'assign' } },
              { name: 'send_message', args: { agent: 'Worker B', message: 'Work B', intent: 'assign' } },
            ],
          }
        }
        if (managerPhase === 'dispatch') {
          return { calls: [{ name: 'wait_agent', args: { mode: 'barrier' } }] }
        }
        return { text: 'Manager resumed cleanly.' }
      }
      if (req.sessionId === workerA.id) {
        return {
          text: 'Worker A done',
          beforeFinish: async signal => {
            await new Promise<void>(resolve => {
              const done = () => resolve()
              holdA.promise.then(done)
              signal?.addEventListener('abort', done, { once: true })
            })
          },
        }
      }
      if (req.sessionId === workerB.id) {
        return {
          text: 'Worker B done',
          beforeFinish: async signal => {
            await new Promise<void>(resolve => {
              const done = () => resolve()
              holdB.promise.then(done)
              signal?.addEventListener('abort', done, { once: true })
            })
          },
        }
      }
      return { text: 'ok' }
    }

    const chiefRun = promptSeat(chief, '启动并行任务')
    await vi.waitFor(() => {
      expect(chief.status).toBe('running')
      expect(manager.status).toBe('running')
      expect(workerA.status).toBe('running')
      expect(workerB.status).toBe('running')
    }, { timeout: 3000 })

    // Invoke official interruptTeam RPC while all 4 seats are running!
    const stopped = await service.interruptTeam({ runId: team.run.runId })
    expect(stopped.interruptedCount).toBe(4)
    expect(stopped.interruptedSeatIds.sort()).toEqual(['chief', 'manager', 'worker-a', 'worker-b'])

    await Promise.all([chiefRun, manager.whenIdle(), workerA.whenIdle(), workerB.whenIdle()])
    await runtime.settlement.flush()

    const chiefTurnsAfterStop = turnStarts(chief).length
    const managerTurnsAfterStop = turnStarts(manager).length

    // Wait well past quiescence window (40ms) -> ZERO ghost wakeups on Chief or Manager!
    await sleep(160)
    await runtime.settlement.flush()
    expect(turnStarts(chief)).toHaveLength(chiefTurnsAfterStop)
    expect(turnStarts(manager)).toHaveLength(managerTurnsAfterStop)
    expect(chief.status).toBe('idle')
    expect(manager.status).toBe('idle')
    expect(workerA.status).toBe('idle')
    expect(workerB.status).toBe('idle')

    // All aborted delegation edges were cleanly closed (zero stale edges left behind!)
    expect(await runtime.settlement.activeDelegationsOf(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'chief')!))).toEqual([])
    expect(await runtime.settlement.activeDelegationsOf(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'manager')!))).toEqual([])

    // Subsequent user prompt immediately resumes normal collaboration!
    chiefPhase = 'resume'
    managerPhase = 'resume'
    holdA.resolve()
    holdB.resolve()
    await promptSeat(chief, '重新开始一个新任务')
    expect(turnStarts(chief).length).toBe(chiefTurnsAfterStop + 1)

    // Archived team rejects interruptTeam
    await service.archiveTeam({ runId: team.run.runId })
    await expect(service.interruptTeam({ runId: team.run.runId })).rejects.toThrow(/archived/i)
  })

  it('Task 1.6: middle manager with open child delegation is blocked by ReportNotReady on report when user cancels, while question succeeds', async () => {
    const team = await createOrg('en')
    const chief = await seatAgent(team, 'chief')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const { settlement } = fedRuntime()

    const holdA = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        return { text: 'Worker A still working', beforeFinish: () => holdA.promise }
      }
      return { text: 'ok' }
    }

    try {
      // Chief assigns Manager, Manager assigns Worker A
      await callTool(chief, 'send_message', { agent: 'Manager', intent: 'assign', message: 'Lead feature X' })
      await manager.whenIdle()
      await callTool(manager, 'send_message', { agent: 'Worker A', intent: 'assign', message: 'Build sub-part A' })
      await vi.waitFor(() => expect(workerA.status).toBe('running'))

      // User tells Manager to cancel, Manager tries report -> blocked because Worker A is still open; question succeeds!
      const reportAttempt = parseToolResult(await callTool(manager, 'send_message', { agent: 'Chief', intent: 'report', message: 'User asked to cancel' }))
      expect(reportAttempt).toMatchObject({ accepted: false, status: 'not_sent', reason: 'delegations_pending' })

      const questionAttempt = parseToolResult(await callTool(manager, 'send_message', { agent: 'Chief', intent: 'question', message: 'User wants to cancel while Worker A is still running — please advise.' }))
      expect(questionAttempt).toMatchObject({ accepted: true })
    } finally {
      holdA.resolve()
      await workerA.whenIdle()
      await settlement.flush()
      await manager.whenIdle()
      await chief.whenIdle()
    }
  })

  it('Task 3.2: legacy non-federated team interruptTeam stops active seat cleanly', async () => {
    const { run } = await service.createTeam({
      title: 'Legacy Team',
      roleId,
      workspaceCwd: cwd,
    })
    const resolved = await ctx.sessionController.resolveAgent(run.rootSessionId as SessionId)
    if ('error' in resolved) throw resolved.error
    const leadAgent = resolved.agent
    const holdLead = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === leadAgent.id) {
        return {
          text: 'legacy done',
          beforeFinish: async signal => {
            await new Promise<void>(resolve => {
              const done = () => resolve()
              holdLead.promise.then(done)
              signal?.addEventListener('abort', done, { once: true })
            })
          },
        }
      }
      return { text: 'ok' }
    }

    const leadRun = promptSeat(leadAgent, 'run long task')
    await vi.waitFor(() => expect(leadAgent.status).toBe('running'), { timeout: 3000 })

    const res = await service.interruptTeam({ runId: run.runId })
    expect(res.interruptedCount).toBe(1)
    expect(res.interruptedSeatIds).toEqual([run.leaderSeatId])

    await leadRun
    holdLead.resolve()
    expect(leadAgent.status).toBe('idle')
  })

  // =========================================================================
  // Supplement 1 (P1 #7): manual single-seat stop + mid-level abnormal guard
  // =========================================================================

  it('Supplement 1a (P1 #7): manual single-seat stop is non-urgent (buffers while barrier peer runs), annotates zh/en warning, and wakes normally when last', async () => {
    // Part A: zh team with two barrier workers -> stop Worker A manually while Worker B keeps running
    const teamZh = await createOrg('zh')
    const managerZh = await seatAgent(teamZh, 'manager')
    const workerAZh = await seatAgent(teamZh, 'worker-a')
    const workerBZh = await seatAgent(teamZh, 'worker-b')
    const { settlement } = fedRuntime()

    const holdA = Promise.withResolvers<void>()
    const holdB = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === workerAZh.id) {
        return {
          text: 'A partial draft',
          beforeFinish: async signal => {
            await new Promise<void>(resolve => {
              holdA.promise.then(resolve)
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
        }
      }
      if (req.sessionId === workerBZh.id) {
        return { text: 'B final done', beforeFinish: async () => { await holdB.promise } }
      }
      return { text: 'Manager reviewed both' }
    }

    try {
      await callTool(managerZh, 'send_message', { agent: 'Worker A', message: 'Task A', intent: 'assign' })
      await callTool(managerZh, 'send_message', { agent: 'Worker B', message: 'Task B', intent: 'assign' })
      await vi.waitFor(() => {
        expect(workerAZh.status).toBe('running')
        expect(workerBZh.status).toBe('running')
      })

      const managerTurnsBefore = turnStarts(managerZh).length
      // Manually cancel ONLY Worker A (NOT interruptTeam)
      workerAZh.cancel({ kind: 'user' })
      await workerAZh.whenIdle()
      await settlement.flush()

      // Must NOT wake Manager prematurely while Worker B is still running!
      await sleep(80)
      expect(turnStarts(managerZh)).toHaveLength(managerTurnsBefore)
      expect(managerZh.status).toBe('idle')
      expect(managerZh.inbox.nextStep).toEqual([])
      expect(await settlement.stagedReportsOfParent(teamZh.run.runId, rootBinding(teamZh.seats.find(s => s.seatId === 'manager')!))).toHaveLength(1)

      // Now let Worker B finish -> Manager wakes once and receives BOTH reports (with A's manual-stop annotation!)
      holdB.resolve()
      await workerBZh.whenIdle()
      await settlement.flush()
      await managerZh.whenIdle()

      expect(turnStarts(managerZh)).toHaveLength(managerTurnsBefore + 1)
      const receivedTexts = agentMessages(managerZh)
        .map(e => e.data.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join(''))
      expect(receivedTexts.some(t => t.includes('由用户手动中断，请勿未经确认自动重派。'))).toBe(true)
      expect(receivedTexts.some(t => t.includes('B final done'))).toBe(true)
    } finally {
      holdA.resolve()
      holdB.resolve()
      await Promise.all([workerAZh.whenIdle(), workerBZh.whenIdle(), managerZh.whenIdle()])
    }
  })

  it('Supplement 1a-en (P1 #7): manual stop of sole/last barrier worker wakes supervisor immediately with en warning', async () => {
    const teamEn = await createOrg('en')
    const managerEn = await seatAgent(teamEn, 'manager')
    const workerAEn = await seatAgent(teamEn, 'worker-a')
    const { settlement } = fedRuntime()
    const holdSolo = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === workerAEn.id) {
        return {
          text: 'Solo draft',
          beforeFinish: async signal => {
            await new Promise<void>(resolve => {
              holdSolo.promise.then(resolve)
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
        }
      }
      return { text: 'Manager acknowledged manual stop' }
    }
    try {
      await callTool(managerEn, 'send_message', { agent: 'Worker A', message: 'Solo task', intent: 'assign' })
      await vi.waitFor(() => expect(workerAEn.status).toBe('running'))
      workerAEn.cancel({ kind: 'user' })
      await workerAEn.whenIdle()
      await settlement.flush()
      await managerEn.whenIdle()

      const receivedEn = agentMessages(managerEn)
        .map(e => e.data.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join(''))
      expect(receivedEn.some(t => t.includes('Interrupted manually by the user; do not automatically re-assign without confirmation.'))).toBe(true)
    } finally {
      holdSolo.resolve()
      await Promise.all([workerAEn.whenIdle(), managerEn.whenIdle()])
    }
  })

  it('Supplement 1b (P1 #7): abnormal turn end on middle manager with open child delegation NEVER closes parent edge prematurely', async () => {
    const team = await createOrg('zh')
    const chief = await seatAgent(team, 'chief')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const { settlement } = fedRuntime()
    const chiefBinding = rootBinding(team.seats.find(s => s.seatId === 'chief')!)

    const holdManager = Promise.withResolvers<void>()
    const holdA = Promise.withResolvers<void>()
    let managerCalls = 0
    model.script = async req => {
      if (req.sessionId === workerA.id) {
        return { text: 'Worker A completed work', beforeFinish: async () => { await holdA.promise } }
      }
      if (req.sessionId === manager.id) {
        managerCalls++
        if (managerCalls === 1) {
          return { calls: [{ name: 'send_message', args: { agent: 'Worker A', message: 'Do subwork', intent: 'assign' } }] }
        }
        if (managerCalls === 2) {
          // Hold manager step 2 so user manually aborts Manager while Worker A is STILL running!
          return {
            text: 'Manager interrupted mid-flight',
            beforeFinish: async signal => {
              await new Promise<void>(resolve => {
                holdManager.promise.then(resolve)
                signal?.addEventListener('abort', () => resolve(), { once: true })
              })
            },
          }
        }
        return { text: 'Manager consolidated final report after Worker A finished' }
      }
      return { text: 'Chief ok' }
    }

    try {
      await callTool(chief, 'send_message', { agent: 'Manager', message: 'Own project', intent: 'assign' })
      await vi.waitFor(() => {
        expect(workerA.status).toBe('running')
        expect(manager.status).toBe('running')
        expect(managerCalls).toBe(2)
      })

      // Abort Manager while Worker A is still running!
      manager.cancel({ kind: 'user' })
      await manager.whenIdle()
      await settlement.flush()

      // Chief -> Manager delegation edge MUST STILL BE OPEN!
      const openAfterAbort = await settlement.activeDelegationsOf(team.run.runId, chiefBinding)
      expect(openAfterAbort).toHaveLength(1)
      expect(openAfterAbort[0].toSeatId).toBe('manager')

      // Now Worker A finishes -> wakes Manager -> Manager reports final to Chief -> edge closes cleanly!
      holdA.resolve()
      await workerA.whenIdle()
      await settlement.flush()
      await manager.whenIdle()
      await settlement.flush()
      await chief.whenIdle()

      expect(await settlement.activeDelegationsOf(team.run.runId, chiefBinding)).toEqual([])
      const chiefMsgs = agentMessages(chief)
        .map(e => e.data.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join(''))
      expect(chiefMsgs.some(t => t.includes('Manager consolidated final report after Worker A finished'))).toBe(true)
    } finally {
      holdManager.resolve()
      holdA.resolve()
      await Promise.all([workerA.whenIdle(), manager.whenIdle(), chief.whenIdle()])
    }
  })

  // =========================================================================
  // Supplement 2: bufferedWaves restart recovery in recoverPending
  // =========================================================================

  it('Supplement 2: recoverPending re-arms straggler guard for idle parent with unclaimed buffered report and open barrier edge after restart', async () => {
    const team = await createOrg('zh')
    const manager = await seatAgent(team, 'manager')
    const workerA = await seatAgent(team, 'worker-a')
    const workerB = await seatAgent(team, 'worker-b')
    const runtime = fedRuntime()

    const holdA = Promise.withResolvers<void>()
    const holdB = Promise.withResolvers<void>()
    model.script = async req => {
      if (req.sessionId === workerA.id) return { text: 'Fast A done', beforeFinish: async () => { await holdA.promise } }
      if (req.sessionId === workerB.id) return { text: 'Slow B done', beforeFinish: async () => { await holdB.promise } }
      return { text: 'Manager reviewed recovered buffered report' }
    }

    try {
      await callTool(manager, 'send_message', { agent: 'Worker A', message: 'Fast A', intent: 'assign' })
      await callTool(manager, 'send_message', { agent: 'Worker B', message: 'Slow B', intent: 'assign' })
      await vi.waitFor(() => {
        expect(workerA.status).toBe('running')
        expect(workerB.status).toBe('running')
      })
      holdA.resolve()
      await workerA.whenIdle()
      await runtime.settlement.flush()

      // Worker A's report is staged in host ledger (NOT manager.inbox.nextStep) while Worker B is still open
      expect(manager.status).toBe('idle')
      expect(manager.inbox.nextStep).toEqual([])
      expect(await runtime.settlement.stagedReportsOfParent(team.run.runId, rootBinding(team.seats.find(s => s.seatId === 'manager')!))).toHaveLength(1)

      // Simulate restart: build a fresh FederationSettlement (empty bufferedWaves) with a short straggler window
      const { FederationSettlement } = await import('../src/host/federation/settlement.js')
      const recovered = new FederationSettlement(runtime.transport, {
        localeOf: () => 'zh',
        stragglerGuard: { minWaitMs: 35, budgetMs: 70, coalesceMs: 10, scaleFactor: 2 },
      })
      try {
        await recovered.recoverPending(ctx, team.run.runId)
        // Straggler guard MUST fire automatically after recovery and wake idle Manager with A's staged report!
        await vi.waitFor(() => {
          const stragglerWakes = manager.session.ownEvents().filter(e =>
            e.type === 'user/message' && 'straggler' in e.data.source && e.data.source.straggler === true)
          expect(stragglerWakes).toHaveLength(1)
        }, { timeout: 2000 })
        await manager.whenIdle()
      } finally {
        await recovered.dispose()
      }
    } finally {
      holdA.resolve()
      holdB.resolve()
      await workerA.whenIdle()
      await workerB.whenIdle()
      await runtime.settlement.flush()
      await manager.whenIdle()
    }
  })

  // =========================================================================
  // Supplement 3: hasOpenChildren covers active native private subagents
  // =========================================================================

  it('Supplement 3: active native private subagent blocks premature report and keeps parent delegation open until subagent completes', async () => {
    const team = await createOrg('en')
    const chief = await seatAgent(team, 'chief')
    const manager = await seatAgent(team, 'manager')
    const { settlement } = fedRuntime()
    const chiefBinding = rootBinding(team.seats.find(s => s.seatId === 'chief')!)

    let nativeSubagentRunning = true
    const listSpy = vi.spyOn(ctx.subagents, 'listDescendants').mockImplementation(async sessionId => {
      if (sessionId === manager.id && nativeSubagentRunning) {
        return [{ id: 'native-sub-1' as SessionId, kind: 'child', mode: 'in-process', status: 'running' } as never]
      }
      return []
    })

    try {
      model.script = async req => {
        if (req.sessionId === manager.id) {
          return { text: 'Spawned private subagent, waiting for it.' }
        }
        return { text: 'Chief ok' }
      }

      // Chief assigns Manager -> Manager finishes its turn while native private subagent is STILL running!
      await callTool(chief, 'send_message', { agent: 'Manager', message: 'Analyze with subagent', intent: 'assign' })
      await manager.whenIdle()
      await settlement.flush()

      // Because native subagent is running, settlement stayed SILENT and kept Chief -> Manager edge OPEN!
      expect(await settlement.activeDelegationsOf(team.run.runId, chiefBinding)).toHaveLength(1)
      expect(agentMessages(chief)).toHaveLength(0)

      // Direct send_message(Chief, intent: 'report') MUST also be blocked by ReportNotReady!
      const blocked = parseToolResult(await callTool(manager, 'send_message', {
        agent: 'Chief', intent: 'report', message: 'Trying to report before native subagent ends',
      }))
      expect(blocked).toMatchObject({ accepted: false, status: 'not_sent', reason: 'native_subagents_running' })

      // Once native subagent finishes, Manager can report and close Chief -> Manager cleanly!
      nativeSubagentRunning = false
      const allowed = parseToolResult(await callTool(manager, 'send_message', {
        agent: 'Chief', intent: 'report', message: 'Native subagent finished, here is the final report.',
      }))
      expect(allowed).toMatchObject({ accepted: true })
      await settlement.flush()
      await chief.whenIdle()
      expect(await settlement.activeDelegationsOf(team.run.runId, chiefBinding)).toEqual([])
    } finally {
      listSpy.mockRestore()
    }
  })
})
