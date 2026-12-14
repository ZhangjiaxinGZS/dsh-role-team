/**
 * [INPUT]: 依赖 ../ui.js 的 Modal/PathInput/Notice/useAction/useLoad/useUi，依赖 ./copy-lineup.js 的阵容投影与草稿辅助函数
 * [OUTPUT]: 对外提供 TeamSetup 弹窗组件与 RoleChoice 类型，支持新建团队、添加成员与复制团队阵容
 * [POS]: client/team-setup 的建队/加人/复制阵容核心表单组件，被 Workbench.tsx 消费
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { uniqueId } from '../org-tree/model.js'
import { OrgTreeEditor } from '../org-tree/OrgTreeEditor.js'
import type { InitialOrgSeat } from '../org-tree/types.js'
import { useEffect, useRef, useState } from 'react'
import {
  Modal,
  PathInput,
  Notice,
  useAction,
  useLoad,
  useUi,
  type Team,
  type Run,
} from '../ui.js'
import {
  buildCopyLineupDraft,
  formatCopyTeamTitle,
  removeDraftRow,
  resolveAvailableModel,
  rowDisplayLabel,
  type MemberDraftRow,
  type RoleChoice,
  type SeatModelOption,
} from './copy-lineup.js'

export type { RoleChoice } from './copy-lineup.js'

declare module '../ui.js' {
  interface Ui { supportsFederatedCreation?: boolean }
}
interface SetupProps {
  roles: RoleChoice[]
  team?: Team
  source?: Team
  onDone: (run: Run) => void
  close: () => void
}

export function TeamSetup(props: SetupProps) {
  const { supportsFederatedCreation } = useUi()
  if (!props.team && supportsFederatedCreation) return <FederatedSetup {...props} />
  return <LegacySetup {...props} />
}

function FederatedSetup({ roles, source, onDone, close }: SetupProps) {
  const { t, call, presets } = useUi()
  const copy = useLoad(source?.run.runId ?? '', async () => {
    if (!source) return
    const federated = source.engine === 'federated-roots-v1' || (source.run as Run).engine === 'federated-roots-v1'
    const [models, catalog] = await Promise.all([
      source.seats.some(s => s.selection) ? call('seatModels', {}).catch(() => null) : null,
      source.run.agentPreset && presets ? presets.list() : [],
    ])
    // Copy the reporting lines onto fresh seat identities. Sessions and their history belong to the source.
    const leader = uniqueId()
    let seats: InitialOrgSeat[]
    if (federated) {
      const roster = source.seats.filter(s => s.status !== 'archived')
      const ids = new Map(roster.map(s => [s.seatId, s.seatId === source.run.leaderSeatId ? leader : uniqueId()]))
      seats = roster.map(s => ({
        seatId: ids.get(s.seatId)!, parentSeatId: s.parentSeatId ? ids.get(s.parentSeatId) ?? leader : null,
        roleId: roles.some(r => r.id === s.roleId && r.revision !== null) ? s.roleId : null,
        displayName: s.displayName, model: resolveAvailableModel(s.selection, models),
      }))
    } else {
      const draft = buildCopyLineupDraft(source, roles)
      const name = (id: string) => roles.find(r => r.id === id)?.name ?? id
      const ids = new Map(draft.rows.map(row => [row.key, uniqueId()]))
      seats = [{
        seatId: leader, parentSeatId: null, roleId: draft.leaderRoleId || null,
        displayName: draft.leaderRoleId ? name(draft.leaderRoleId) : t('leader'),
        model: resolveAvailableModel(draft.leaderModel, models),
      }, ...draft.rows.map((row, i) => ({
        seatId: ids.get(row.key)!, parentSeatId: ids.get(row.parentKey) ?? leader, roleId: row.roleId,
        displayName: rowDisplayLabel(draft.rows, i, name), model: resolveAvailableModel(row.model, models),
      }))]
    }
    return { initialSeats: seats, initialLeaderSeatId: leader, initialWorkspaceCwd: source.run.workspaceCwd,
      initialLeaderPolicy: source.run.leaderPolicy?.mode === 'delegate' ? undefined : source.run.leaderPolicy,
      initialTitle: formatCopyTeamTitle(source.run.title, t('copyTeamDefaultName')),
      initialPreset: catalog.find(p => !p.broken && p.id === source.run.agentPreset)?.id }
  })
  if (source && !copy.data) return <Modal title={t('copyTeamTitle')} close={close}>
    {copy.error ? <><Notice>{copy.error}</Notice><button onClick={copy.refresh}>{t('retry')}</button></> : t('loading')}
  </Modal>
  return <OrgTreeEditor mode="create" roles={roles} {...copy.data} onClose={close} onCreated={detail => {
    const leader = detail.seats.find(s => s.seatId === detail.run.leaderSeatId)!
    onDone({ ...detail.meta, engine: detail.run.engine, leaderSeatId: leader.seatId, rootSessionId: leader.currentSessionId })
  }} />
}

function LegacySetup({ roles, team, source, onDone, close }: SetupProps) {
  const { call, presets, t } = useUi(),
    a = useAction(),
    eligible = roles.filter((r) => r.revision !== null),
    roleName = (id: string) => eligible.find((r) => r.id === id)?.name ?? id
  const [initialDraft] = useState(() => (source ? buildCopyLineupDraft(source, roles) : null))
  const [name, setName] = useState(() =>
      source ? formatCopyTeamTitle(source.run.title, t('copyTeamDefaultName')) : '',
    ),
    [cwd, setCwd] = useState(team?.run.workspaceCwd ?? source?.run.workspaceCwd ?? ''),
    [leader, setLeader] = useState(() => initialDraft?.leaderRoleId ?? eligible[0]?.id ?? '')
  const [preset, setPreset] = useState(''),
    [presetTouched, setPresetTouched] = useState(false)
  const catalog = useLoad('presets', async () => (team ? [] : ((await presets?.list()) ?? [])))
  const [rows, setRows] = useState<MemberDraftRow[]>(() => initialDraft?.rows ?? []),
    [addRoleId, setAddRoleId] = useState(() => {
      const lead = initialDraft?.leaderRoleId ?? eligible[0]?.id ?? ''
      return eligible.find((r) => r.id !== lead)?.id ?? eligible[0]?.id ?? ''
    }),
    [parent, setParent] = useState(team?.run.leaderSeatId ?? '')
  const [partial, setPartial] = useState<Team>(),
    [createdSeats, setCreatedSeats] = useState<Record<string, string>>({})
  const rowSeq = useRef(0)
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!source) return
    const input = nameRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [source])

  const sourcePresetValid =
    !!source?.run.agentPreset &&
    !!catalog.data?.some((p) => p.id === source.run.agentPreset && !p.broken)
  const resolvedPreset = presetTouched ? preset : sourcePresetValid ? source!.run.agentPreset! : ''
  const selectedAddRole = eligible.some((r) => r.id === addRoleId) ? addRoleId : (eligible[0]?.id ?? '')
  const isZh = /[\u4e00-\u9fff]/.test(t('copyTeamLineup'))
  const addMemberRow = (roleId: string) => {
    if (!roleId) return
    const key = `row-${++rowSeq.current}-${roleId}`
    setRows((prev) => [...prev, { key, roleId, parentKey: '' }])
  }

  const create = async () => {
    if (team) {
      await call('addMember', { runId: team.run.runId, roleId: leader, parentSeatId: parent })
      onDone(team.run)
      return
    }
    const leaderModel =
      initialDraft && leader === initialDraft.sourceLeaderRoleId ? initialDraft.leaderModel : undefined
    const pendingRows = rows.filter((r) => !createdSeats[r.key])
    const needsModelCheck = (!partial && !!leaderModel) || pendingRows.some((r) => !!r.model)
    const availableModels: readonly SeatModelOption[] | null = needsModelCheck
      ? await call('seatModels', {})
          .then((list) => (Array.isArray(list) ? list : null))
          .catch(() => null)
      : null
    const resolvedLeaderModel = resolveAvailableModel(leaderModel, availableModels)
    const current =
      partial ??
      (await call('createTeam', {
        title: name.trim(),
        workspaceCwd: cwd.trim(),
        roleId: leader,
        ...(resolvedPreset && { agentPreset: resolvedPreset }),
        ...(initialDraft?.leaderPolicy && { leaderPolicy: initialDraft.leaderPolicy }),
        ...(resolvedLeaderModel && { model: resolvedLeaderModel }),
      }))
    setPartial(current)
    const ids = { ...createdSeats }
    for (const row of rows) {
      if (ids[row.key]) continue
      const parentSeatId = (row.parentKey && ids[row.parentKey]) || current.run.leaderSeatId
      const model = resolveAvailableModel(row.model, availableModels)
      const added = await call('addMember', {
        runId: current.run.runId,
        roleId: row.roleId,
        parentSeatId,
        ...(model && { model }),
      })
      ids[row.key] = added.seatId
      setCreatedSeats({ ...ids })
    }
    onDone(current.run)
  }

  const skippedNotice = (() => {
    if (!initialDraft) return ''
    const { skippedNames, reparented } = initialDraft
    if (!skippedNames.length && !reparented) return ''
    const sep = isZh ? '、' : ', '
    const skipped = skippedNames.length
      ? t('copyTeamSkippedMembers')
          .replace('{n}', String(skippedNames.length))
          .replace('{names}', () => skippedNames.join(sep))
      : ''
    if (skipped && reparented) return skipped + (isZh ? '' : ' ') + t('copyTeamReparented')
    return skipped || t('copyTeamReparented')
  })()

  const policyNotice = initialDraft?.leaderPolicy
    ? t('copyTeamPolicyCarry').replace('{policy}', () =>
        t(initialDraft.leaderPolicy!.mode === 'custom' ? 'policyCustom' : 'policyBalanced'),
      )
    : ''

  return (
    <Modal
      title={t(team ? 'addMember' : source ? 'copyTeamTitle' : 'newTeam')}
      locked={a.busy}
      close={() => (partial ? onDone(partial.run) : close())}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void a.run(create)
        }}
      >
        {initialDraft?.missingLeaderName !== null && initialDraft?.missingLeaderName !== undefined && eligible.length > 0 && (
          <p className="rt-copy-notice" role="status">
            {t('copyTeamLeaderMissing').replace('{name}', () => initialDraft.missingLeaderName!)}
          </p>
        )}
        {skippedNotice && (
          <p className="rt-copy-notice" role="status">
            {skippedNotice}
          </p>
        )}
        {policyNotice && (
          <p className="rt-copy-notice" role="status">
            {policyNotice}
          </p>
        )}
        <fieldset disabled={a.busy || !!partial}>
          {!team && (
            <>
              <label>
                {t('name')}
                <input
                  ref={nameRef}
                  required
                  data-modal-autofocus
                  maxLength={160}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <PathInput value={cwd} onChange={setCwd} />
            </>
          )}
          {!eligible.length && <p>{t('libraryFirst')}</p>}
          <label>
            {t(team ? 'role' : 'leader')}
            <select required value={leader} onChange={(e) => setLeader(e.target.value)}>
              {eligible.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          {!team && !!catalog.data?.length && (
            <label>
              {t('agentMode')}
              <select
                aria-label={t('agentMode')}
                value={resolvedPreset || catalog.data.find((p) => p.isDefault)?.id || ''}
                onChange={(e) => {
                  setPreset(e.target.value)
                  setPresetTouched(true)
                }}
              >
                {catalog.data.map((p) => (
                  <option key={p.id} value={p.id} disabled={!!p.broken}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Notice>{catalog.error}</Notice>
          {team ? (
            <label>
              {t('parent')}
              <select value={parent} onChange={(e) => setParent(e.target.value)}>
                {team.seats
                  .filter((s) => s.status === 'active' && !s.joining)
                  .map((s) => (
                    <option key={s.seatId} value={s.seatId}>
                      {s.displayName}
                    </option>
                  ))}
              </select>
            </label>
          ) : (
            eligible.length > 0 && (
              <div className="rt-member-list">
                <strong>{t('addAnother')}</strong>
                {rows.map((row, index) => {
                  const label = rowDisplayLabel(rows, index, roleName)
                  const prevRows = rows.slice(0, index)
                  const validParentKey = prevRows.some((p) => p.key === row.parentKey) ? row.parentKey : ''
                  return (
                    <div key={row.key} className="rt-row rt-member-row">
                      <span className="rt-member-name">{label}</span>
                      <select
                        aria-label={label + ' · ' + t('parent')}
                        value={validParentKey}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((r) => (r.key === row.key ? { ...r, parentKey: e.target.value } : r)),
                          )
                        }
                      >
                        <option value="">
                          {t('parent')} · {roleName(leader)}
                        </option>
                        {prevRows.map((p, pIdx) => (
                          <option key={p.key} value={p.key}>
                            {t('parent')} · {rowDisplayLabel(rows, pIdx, roleName)}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        aria-label={t('copyTeamRemoveRow') + ' · ' + label}
                        onClick={() => setRows((prev) => removeDraftRow(prev, row.key))}
                      >
                        {t('copyTeamRemoveRow')}
                      </button>
                    </div>
                  )
                })}
                <div className="rt-row rt-member-add">
                  <select
                    aria-label={t('addMember')}
                    value={selectedAddRole}
                    onChange={(e) => setAddRoleId(e.target.value)}
                  >
                    {eligible.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                  <button type="button" onClick={() => addMemberRow(selectedAddRole)}>
                    {t('add')}
                  </button>
                </div>
              </div>
            )
          )}
        </fieldset>
        <Notice>{a.error}</Notice>
        {partial && a.error && <p>{t('partial')}</p>}
        <footer>
          <button
            type="button"
            disabled={a.busy}
            onClick={() => (partial ? onDone(partial.run) : close())}
          >
            {t('close')}
          </button>
          <button className="rt-primary" disabled={a.busy || !leader}>
            {t(a.busy ? 'working' : partial ? 'retry' : team ? 'add' : 'create')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
