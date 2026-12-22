import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { BRIEF_UNIT_LIMIT, countBriefUnits } from '../../shared/brief-length.js'
import { hash } from '../../shared/index.js'
import type { TeamRuntime } from '../team-runtime/index.js'
import { available, empty, list, memberPage, mentionInsert, mentionableSeats, mobileBrief, scopedTeam, webBriefNote, type Team } from './state.js'
import { directoryKey, directoryTeams, directoryView, webButton } from './directory.js'
import { feeds } from './feeds.js'
import { bind, clip, info, words, type Action, type Caps, type Model, type Scope } from './protocol.js'

const target = z.object({ seatId: z.string(), generation: z.int().nonnegative() })
const save = z.object({ runId: z.string().min(1).optional(), target: z.literal('charter').optional(), expectedHash: hash.nullable(),
  expectedRevision: z.int().positive().nullable().optional(), topologyRevision: z.int().nonnegative().optional(),
  ownerSeatId: z.string().optional(), briefId: z.string().nullable().optional(),
  expectedBindingRevision: z.int().positive().nullable().optional(), shownVersion: z.union([hash, z.literal('empty')]), values: z.record(z.string(), z.string()) })
const stack = (children: Model[], v = 1) => ({ v, type: 'stack', children })
const section = (label: string, key: string) => [info(label), list(key)]
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

export function attachDshGo(host: Context, runtime: TeamRuntime) {
  return host.inject(['dshGo'], scope => registerDshGo(scope, runtime))
}

function registerDshGo(ctx: Context, runtime: TeamRuntime) {
  const data = feeds(ctx, runtime)
  const roster = (scope: Scope) => scopedTeam(runtime, scope)
  type PanelId = 'workbench' | 'overview'
  function actionTeam(panel: PanelId, scope: Scope, runId?: string) {
    const local = panel === 'workbench' ? roster(scope) : undefined
    if (!runId) return local
    if (local) return
    return directoryTeams(runtime).find(team => team.run.runId === runId)
  }
  const turnOf = (id: string) => {
    const agent = ctx.agents.get(id as SessionId)
    return agent && ctx.agents.turnBoundaryOf(agent.session)
  }

  // confirm sends only {confirmed}; each GET gets its own selection key (feeds are shared across devices).
  const selections = new Map<string, {
    panel: PanelId; scopeId?: string; runId?: string; boundRunId: string; topologyRevision?: number
    seatId: string; sessionId: string; generation: number; op: string; openTurn?: number | null; lastTurn?: number; expires: number
  }>()
  ctx.effect(() => () => selections.clear())
  ctx.dshGo.strip('pulse', data('pulse'))
  function seatControls(team: Team, locale: string) {
    const t = words(locale)
    const pageCount = Math.max(1, Math.ceil(team.seats.filter(s => !s.removedAt).length / 50))
    const children: Model[] = Array.from({ length: Math.min(12, pageCount) }, (_, page) => list(memberPage(page)))
    children.push(info(bind('memberNote')))
    if (team.run.status !== 'active') return children
    const activeSeats = team.seats.filter(available)
    const hasRunning = activeSeats.some(s => runtime.native.isSeatRunning(s.currentSessionId))
    if (hasRunning) {
      children.push({
        type: 'actions',
        items: [{ label: t('停止全队', 'Stop team'), icon: 'stop', action: 'stop-team' }],
      })
    }
    const key = randomUUID()
    const options = activeSeats.flatMap(s => {
      const name = clip(s.displayName, 25)
      return (s.parentSeatId || team.engine === 'federated-roots-v1' ? ['interrupt', 'reset'] : ['interrupt']).map(op => ({
        seat: s,
        op,
        label: (op === 'reset' ? t('重置', 'Reset') : t('打断', 'Stop')) + ' · ' + name,
        value: (team.topologyRevision === undefined ? '' : 'f:' + team.topologyRevision + ':') + [op, s.currentGeneration, s.seatId].join(':'),
      }))
    })
    children.push(info(t('点成员可 @ 提及。要打断当前回合或重置成员，请先选择操作，再确认。重置会新建会话。',
      'Tap a member to mention them. Select an operation, then confirm. Reset starts a new session.')))
    if (options.length <= 8) {
      if (options.length) {
        children.push({ type: 'options', id: 'pick:' + key, options: options.map(({ label, value }) => ({ label, value })) })
      }
    } else {
      // Compact scrollable list avoids flat 26-block overflow on large multi-layer teams.
      const rows = options.slice(0, 50).map(({ seat: s, op, value }) => ({
        title: clip(s.displayName, 32),
        trailing: op === 'reset' ? t('重置', 'Reset') : t('打断', 'Stop'),
        action: { id: 'pick:' + key, args: { value } },
      }))
      children.push({ type: 'list', items: rows })
      if (options.length > 50) {
        children.push(info(t('更多席位操作请在网页版进行。', 'More seat controls are available on the web.')))
      }
    }
    children.push({ type: 'confirm', id: 'confirm:' + key, confirmLabel: t('执行所选操作', 'Apply'), cancelLabel: t('取消', 'Cancel') })
    return children
  }

  const seatHandler = (panel: PanelId): Action => async (scope, event) => {
    const t = words(event.locale), key = /^(pick|confirm):([a-f0-9-]{36})$/.exec(event.action ?? '')
    const stale = { toast: t('请重新选择当前席位与操作。', 'Select the seat and operation again.') }
    if (!key) return stale
    const [, action, token] = key
    if (action === 'pick') {
      selections.delete(token)
      const parsed = z.object({ value: z.string() }).safeParse(event.value)
      const choice = parsed.success && /^(?:f:(\d+):)?(interrupt|reset):(\d+):(.+)$/.exec(parsed.data.value)
      const explicit = target.extend({ runId: z.string(), sessionId: z.string(), topologyRevision: z.int().nonnegative().optional(), op: z.enum(['reset', 'interrupt']) }).safeParse(event.value)
      const args = explicit.success ? explicit.data : choice ? {
        topologyRevision: choice[1] === undefined ? undefined : Number(choice[1]),
        op: choice[2], generation: Number(choice[3]), seatId: choice[4], runId: undefined, sessionId: undefined,
      } : undefined
      if (!args) return stale
      const { op, generation, seatId, runId } = args
      const team = actionTeam(panel, scope, runId)
      const seat = team?.run.status === 'active' && team.seats.find(s => available(s) && s.seatId === seatId &&
        s.currentGeneration === generation && (!explicit.success || s.currentSessionId === args.sessionId))
      if (!team || !seat || args.topologyRevision !== team.topologyRevision ||
        (op === 'reset' && !seat.parentSeatId && team.engine === 'native-tree-v1')) return stale
      const turn = turnOf(seat.currentSessionId)
      if (op === 'interrupt' && turn?.openTurnStartSeq == null) return { toast: t('该席位当前没有活动回合。', 'No active turn for this seat.') }
      for (const [id, pick] of selections) if (pick.expires < Date.now()) selections.delete(id)
      if (selections.size >= 128) selections.delete(selections.keys().next().value!)
      selections.set(token, { panel, scopeId: scope.sessionId, runId, boundRunId: team.run.runId, topologyRevision: team.topologyRevision,
        sessionId: seat.currentSessionId, seatId, generation, op, openTurn: turn?.openTurnStartSeq, lastTurn: turn?.lastTurn, expires: Date.now() + 60_000 })
      return { toast: clip((op === 'reset' ? t('确认重置', 'Confirm reset') : t('确认打断', 'Confirm stop')) + ' · ' + seat.displayName, 40) }
    }
    const pick = selections.get(token)
    if (!pick || pick.panel !== panel || pick.scopeId !== scope.sessionId) return stale
    selections.delete(token)
    if (!z.object({ confirmed: z.literal(true) }).safeParse(event.value).success) return []
    const selectedSeat = () => {
      const team = actionTeam(panel, scope, pick.runId)
      if (team?.run.status !== 'active' || team.run.runId !== pick.boundRunId || team.topologyRevision !== pick.topologyRevision) return
      if (pick.topologyRevision !== undefined || pick.op === 'interrupt') {
        const turn = turnOf(pick.sessionId)
        if (turn?.openTurnStartSeq !== pick.openTurn || (pick.topologyRevision !== undefined && turn?.lastTurn !== pick.lastTurn)) return
      }
      return team.seats.find(s => available(s) && s.seatId === pick.seatId &&
        s.currentGeneration === pick.generation && s.currentSessionId === pick.sessionId)
    }
    const seat = selectedSeat()
    if (!seat || Date.now() > pick.expires) return stale
    if (pick.op === 'interrupt') {
      const id = seat.currentSessionId as SessionId
      if (pick.topologyRevision === undefined && seat.parentSeatId) ctx.subagents.interruptByUser(id)
      else ctx.sessionController.cancel({ sessionId: id })
      return { toast: t('已请求打断。', 'Interrupt requested.') }
    }
    // Reset may outlive the 3-second invoke deadline. Start only after the bridge admits the deferred result.
    return {
      pending: true, result: async (signal: AbortSignal) => {
        signal.throwIfAborted()
        if (!selectedSeat() || Date.now() > pick.expires) return stale
        try {
          if (pick.topologyRevision !== undefined) {
            await runtime.federation!.resetFederatedSeat({ runId: pick.boundRunId, seatId: seat.seatId,
              expectedGeneration: pick.generation, expectedTopologyRevision: pick.topologyRevision, handoff: '' })
          } else await runtime.resetSeat({ seatId: seat.seatId, generation: pick.generation, handoff: '' })
          return { toast: t('席位已重置。', 'Seat reset.') }
        } catch { return { toast: t('无法重置，请检查席位与下属状态。', 'Check the seat and its descendants.') } }
      }
    }
  }
  ctx.dshGo.on('workbench', seatHandler('workbench'))
  ctx.dshGo.on('overview', seatHandler('overview'))

  async function briefFields(team: Team, { locale, components }: Caps) {
    const t = words(locale)
    const children: Model[] = [info(bind('text')), info(bind('briefNote'))]
    if (team.engine === 'federated-roots-v1') children.push(webButton(locale))
    if (team.run.status !== 'active' || !components?.includes('form') || !components.includes('textField')) return children
    const base = await mobileBrief(runtime, team).catch(() => undefined)
    if (!base || base.webOnly) return children
    const { text, args, version, unitLimit } = base
    if (Array.from(text).length > 2000 || countBriefUnits(text) > unitLimit ||
      size({ ...args, shownVersion: version, values: { 'data.form.text': text } }) > 4096)
      return [...children, info(t('此简报超出手机编辑上限，请使用网页版。', 'This brief exceeds mobile editing limits. Edit it on the web.'))]
    children.push(info(t(`限 ${unitLimit} 字/词、2000 个字符及 4 KiB 提交大小。如有冲突，复制草稿后重新打开简报。`,
      `Up to ${unitLimit.toLocaleString('en-US')} words/CJK units, 2,000 characters and 4 KiB per submission. On conflict, copy your draft and reopen.`)),
      {
        type: 'form', submit: { id: 'save', args: { ...args, shownVersion: bind('version') } }, submitLabel: t('保存', 'Save'),
        children: [{ type: 'textField', label: t('编辑简报', 'Edit brief'), bind: 'data.form.text', maxLength: 2000, multiline: true, maxLines: 8 }]
      })
    return children
  }
  const overviewFields = (locale: string) => {
    const t = words(locale)
    return [...section(t('活跃团队', 'Active teams'), 'teams'), ...section(t('角色库', 'Roles'), 'roles'), info(bind('overviewNote'))]
  }

  const saveBrief = (panel: PanelId): Action => async (scope, { value, locale }) => {
    const t = words(locale), input = save.safeParse(value)
    // DSH Go hides thrown handler errors. Keep the conflict within its 40-character
    // toast limit and never refresh or replace the submitted draft on conflict.
    const conflict = { toast: t('简报或组织已变更，未保存。请复制草稿后重新打开。', 'Conflict. Copy draft and reopen brief.') }
    const team = input.success && actionTeam(panel, scope, input.data.runId)
    if (input.success && input.data.topologyRevision !== undefined && (!team || team.run.status !== 'active')) return conflict
    if (!team || team.run.status !== 'active' || !input.success) throw new Error(t('当前团队或简报版本无效。', 'Invalid team or brief version.'))
    // A GET may obtain a newly built view before its shared stream has received that revision.
    if (team.engine === 'native-tree-v1' && (input.data.topologyRevision !== undefined || input.data.shownVersion !== (input.data.expectedHash ?? 'empty')))
      throw new Error(t('简报已变更，请复制草稿后刷新。', 'Brief changed. Copy your draft and reopen.'))
    const field = input.data.runId ? 'data.' + directoryKey(input.data.runId) + '.text' : 'data.form.text'
    const text = input.data.values[field]
    if (typeof text !== 'string' || Object.keys(input.data.values).length !== 1) throw new Error(t('简报字段无效。', 'Invalid brief field.'))
    if (Array.from(text).length > 2000 || countBriefUnits(text) > BRIEF_UNIT_LIMIT || size(value) > 4096)
      throw new Error(t('超出手机简报上限。', 'Brief exceeds mobile limits.'))
    let result
    if (team.engine === 'federated-roots-v1') {
      const brief = await mobileBrief(runtime, team)
      if (brief.webOnly) return { toast: t('未保存。请复制草稿后在网页工作台编辑。', 'Copy draft. Use the web workbench.') }
      const currentTeam = actionTeam(panel, scope, input.data.runId)
      const { target: saveTarget, topologyRevision, expectedHash, expectedRevision, shownVersion } = input.data
      if (!currentTeam || currentTeam.run.status !== 'active' || currentTeam.run.runId !== team.run.runId ||
        currentTeam.topologyRevision !== topologyRevision || team.topologyRevision !== topologyRevision ||
        saveTarget !== 'charter' || !('expectedRevision' in brief.args) ||
        brief.args.expectedHash !== expectedHash || brief.args.expectedRevision !== (expectedRevision ?? null) ||
        brief.version !== shownVersion)
        return conflict
      if (countBriefUnits(text) > brief.unitLimit)
        return { toast: t(`超出总纲 ${brief.unitLimit} 字/词上限，未保存。`, `Exceeds ${brief.unitLimit}-unit charter limit.`) }
      result = await runtime.federation!.saveTeamCharter({ runId: team.run.runId, text, expectedHash })
    } else {
      result = await runtime.briefs.save(team.run.runId, text, input.data.expectedHash, 'user')
    }
    if (!result.ok && team.engine === 'federated-roots-v1') return conflict
    // Preserve the native editor’s dirty-draft handling.
    if (!result.ok) throw new Error(t('简报已变更，请复制草稿后刷新。', 'Brief changed. Copy your draft and reopen.'))
    return [{ toast: t('简报已保存。', 'Brief saved.') }, { refresh: panel }]
  }
  const openWeb = () => ({ type: 'open', page: 'web' })
  const stopTeam = (panel: PanelId): Action => async (scope, { value, locale }) => {
    const t = words(locale)
    const parsed = z.object({ runId: z.string().min(1).optional() }).safeParse(value)
    const runId = parsed.success ? parsed.data.runId : undefined
    const team = actionTeam(panel, scope, runId)
    if (!team || team.run.status !== 'active') return { toast: empty(locale) }
    try {
      const result = team.engine === 'federated-roots-v1' && runtime.federation?.interruptTeam
        ? await runtime.federation.interruptTeam(team.run.runId)
        : await runtime.interruptTeam(team.run.runId)
      return [
        {
          toast: result.interruptedCount > 0
            ? t(`已停止 ${result.interruptedCount} 个运行中席位。`, `Stopped ${result.interruptedCount} running seat(s).`)
            : t('当前没有运行中的席位。', 'No running seats to stop.'),
        },
        { refresh: panel },
      ]
    } catch {
      return { toast: t('停止全队失败，请稍后重试。', 'Failed to stop team. Try again.') }
    }
  }

  ctx.dshGo.panel('workbench', {
    data: data('workbench'),
    async view(scope, caps) {
      const { locale, components } = caps, t = words(locale), team = roster(scope)
      if (!team) return directoryView(runtime, caps)
      const controls = seatControls(team, locale)
      const tabs = components?.includes('tabs')
      const status = tabs && components?.includes('badge') ? { type: 'badge', text: bind('status') } : info(bind('status'))
      const header = { type: 'row', children: [info(bind('title')), status, info(bind('directory'))] }
      if (!tabs) return stack([webButton(locale), header, { type: 'stack', children: controls },
        info(t('简报', 'Brief')), info(bind('text')), info(bind('briefNote')), info(t('任务', 'Tasks')), info(bind('taskSummary'))])
      return {
        v: 2, type: 'tabs', items: [
          { label: t('席位', 'Seats'), children: [header, webButton(locale), ...controls] },
          { label: t('简报', 'Brief'), children: await briefFields(team, caps) },
          { label: t('任务', 'Tasks'), children: [info(bind('taskNote')), ...section(t('进行中', 'In progress'), 'in_progress'),
            ...section(t('待办', 'Pending'), 'pending'), ...section(t('已完成', 'Completed'), 'completed')] },
          { label: t('总览', 'Overview'), children: overviewFields(locale) },
        ],
      }
    },
    actions: {
      mention(scope, { value, locale }) {
        const args = target.safeParse(value)
        const team = roster(scope)
        if (!args.success || !team || team.run.status !== 'active') return { toast: empty(locale) }
        const candidates = mentionableSeats(team, scope.sessionId)
        const seat = candidates.find(s => s.seatId === args.data.seatId && s.currentGeneration === args.data.generation)
        if (!seat) {
          const exists = team.seats.some(s => available(s) && s.seatId === args.data.seatId && s.currentGeneration === args.data.generation)
          return { toast: exists
            ? words(locale)('仅可提及直属上级、同级或直属下属。', 'Outside this seat’s neighborhood.')
            : empty(locale) }
        }
        return { insert: mentionInsert(team, seat, candidates, scope.sessionId) }
      },
      'open-web': openWeb,
      'stop-team': stopTeam('workbench'),
      save: saveBrief('workbench'),
    },
  })

  ctx.dshGo.panel('overview', {
    data: data('overview'), view: (_scope, caps) => directoryView(runtime, caps),
    actions: { 'open-web': openWeb, 'stop-team': stopTeam('overview'), save: saveBrief('overview') },
  })
}
