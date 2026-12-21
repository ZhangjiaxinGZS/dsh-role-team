import { useMobileStack } from '../mobile.js'
import { PaneDivider, paneStyle, usePaneWidths } from '../PaneDivider.js'
import { rememberRoleView, useNavigation, useRoleView } from '../navigation.js'
import { duplicateRoleName, roleNameKey, type ModelChoice, type PermissionPresetId } from '../../shared/index.js'
import { useContext, useEffect, useRef, useState } from 'react'
import type { Diagnostic } from '../../shared/index.js'
import { Button, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { MoreMenu, Modal, Notice, useAction, useLoad, useUi, type Training } from '../ui.js'
import type { CoachReturn } from '../coach-roundtrip.js'
import type { RoleChoice } from '../team-setup/TeamSetup.js'
import { Documents, leaveProfile, type ProfileGuard } from './DocumentEditor.js'
import { RoleDefaultsFields, useRoleDefaultCatalogs } from './RoleDefaults.js'
import { TrainingDetail } from './Training.js'
import { useReadReceipt } from '../workbench/activity.js'
import { ActivityLabel } from '../workbench/ActivityLabel.js'
import { SessionCache } from '../workbench/session-cache.js'
export type LibraryRole = RoleChoice & { error?: Diagnostic | null; empty?: boolean; trainingSessionIds?: string[]; latestTraining?: Training }
export function RoleLibrary({
  roles: catalog, mobile = false,
  changed,
  coachReturn,
  onReturnToTeam,
  onClearReturn,
}: {
  mobile?: boolean
  roles: LibraryRole[]
  changed: () => void
  coachReturn?: CoachReturn
  onReturnToTeam?: (ret: CoachReturn) => void
  onClearReturn?: () => void
}) {
  const { t, call } = useUi(),
    [role, setRole] = useNavigation('role'),
    [created, setCreated] = useState<LibraryRole>(),
    [modal, setModal] = useState(''),
    [deleting, setDeleting] = useState<LibraryRole>(),
    [deleted, setDeleted] = useState<string[]>([]),
    roles = (
      created && !catalog.some((r) => r.id === created.id) ? [...catalog, created] : catalog
    ).filter((r) => !deleted.includes(r.id)),
    active = roles.find((r) => r.id === role) ?? roles[0],
    id = active?.id
  const sessions = useContext(SessionCache)
  const guard = useRef<ProfileGuard['current']>(null)
  const { listScreen, setScreen } = useMobileStack(mobile, 'role', !!id)
  useEffect(() => {
    if (mobile && !id && !listScreen) setScreen('list')
  }, [mobile, id, listScreen])
  const listSize = usePaneWidths('roles.list')
  const nameTaken = (name: string, except?: string) =>
    roles.some((r) => r.id !== except && roleNameKey(r.name) === roleNameKey(name))
  useEffect(() => {
    if (created && catalog.some((r) => r.id === created.id)) setCreated(undefined)
  }, [catalog, created])
  return (
    <section className="rt-library">
      <div className="rt-library-grid">
        {(!mobile || listScreen) && <aside style={paneStyle(listSize.widths.list)} className="rt-rolelist rt-list" aria-label={t('rolesList')}>
          <header>
            <h3>{t('rolesList')}</h3>
            <button
              className="rt-icon"
              aria-label={t('newRole')}
              title={t('newRole')}
              onClick={() => setModal('create')}
            >
              <IconPlusOutlineRegular size={16} />{mobile && t('newRole')}
            </button>
          </header>
          {roles.map((r) => (
            <div key={r.id} className="rt-list-row">
              <button
                title={r.name}
                aria-current={id === r.id ? 'page' : undefined}
                onClick={() => {
                  if (id === r.id && mobile) setScreen('role')
                  if (id !== r.id)
                    leaveProfile(guard, {
                      kind: 'switch',
                      proceed: () => {
                        onClearReturn?.()
                        setRole(r.id)
                        if (mobile) setScreen('role')
                      },
                    })
                }}
              >
                <ActivityLabel title={r.name} ids={r.trainingSessionIds ?? []} />
                {mobile && <IconChevronRightOutlineRegular size={16} />}
              </button>
              <MoreMenu name={r.name} actions={{ deleteRole: () => setDeleting(r) }} />
            </div>
          ))}
          {listScreen && !roles.length && <p>{t('emptyRoleHint')}</p>}
        </aside>}
        {!mobile && <PaneDivider label={t('rolesList')} kind="list" pane="list" resize={listSize.resize} />}
        {!listScreen && (id ? (
          <RoleDetail
            key={id} mobile={mobile} back={() => setScreen('list')}
            id={id}
            active={active}
            guard={guard}
            nameTaken={(name) => nameTaken(name, id)}
            changed={changed}
            coachReturn={coachReturn?.roleId === id ? coachReturn : undefined}
            onReturnToTeam={onReturnToTeam}
            onClearReturn={onClearReturn}
          />
        ) : (
          <div className="rt-empty">
            <h2>{t('emptyRoles')}</h2>
            <p>{t('emptyRoleHint')}</p>
          </div>
        ))}
      </div>
      {deleting && (
        <DeleteRole
          role={deleting}
          close={() => setDeleting(undefined)}
          done={() => {
            sessions?.forget('role/' + deleting.id)
            setDeleted((previous) => [...previous, deleting.id])
            if (deleting.id === id) {
              setRole(roles.find((r) => r.id !== deleting.id)?.id ?? '')
            }
            onClearReturn?.()
            setDeleting(undefined)
            changed()
          }}
        />
      )}
      {modal === 'create' && (
        <CreateRole
          close={() => setModal('')}
          nameTaken={nameTaken}
          save={async (name, summary, defaults) => {
            const result = await call('createRole', {
              name,
              summary,
              ...(defaults.defaultModel ? { defaultModel: defaults.defaultModel } : {}),
              ...(defaults.defaultPermission ? { defaultPermission: defaults.defaultPermission } : {}),
            })
            if (!result.ok) {
              if (result.code === 'conflict') throw new Error(t('conflict'))
              throw new Error(result.error.message === duplicateRoleName ? t('duplicateRole') : result.error.message)
            }
            const id = result.status.roleId
            rememberRoleView(id, 'splitView')
            setCreated({ id, name, revision: result.status.publishedRevision, empty: true })
            onClearReturn?.()
            setRole(id)
            if (mobile) setScreen('role')
            changed()
            setModal('')
          }}
        />
      )}
    </section>
  )
}
function RoleDetail({
  id, mobile, back,
  active,
  guard,
  nameTaken,
  changed,
  coachReturn,
  onReturnToTeam,
  onClearReturn,
}: {
  id: string
  mobile: boolean
  back(): void
  nameTaken: (name: string) => boolean
  guard: ProfileGuard
  active?: LibraryRole
  changed: () => void
  coachReturn?: CoachReturn
  onReturnToTeam?: (ret: CoachReturn) => void
  onClearReturn?: () => void
}) {
  const { t, call } = useUi()
  const sessions = useContext(SessionCache)
  const [desktopView, setView] = useRoleView(id, Boolean(coachReturn))
  const [profile, setProfile] = useState(false)
  const view = mobile ? (profile ? 'settingsOnly' : 'chatOnly') : desktopView
  const profileSize = usePaneWidths('roles.settings')
  const training = useLoad(id, () => call('openTraining', { roleId: id }), 2400)
  const listed = active?.latestTraining
  const displayed = training.data ?? (!training.error && listed && sessions?.isReady('role/' + id, listed.sessionId) ? listed : undefined)
  const sessionId = displayed?.sessionId
  const knownSessions = active?.trainingSessionIds
  useReadReceipt([sessionId, ...(knownSessions ?? [])])
  const observed = useRef(new Set<string>())
  useEffect(() => {
    // Opening the detail can create the role's first training session.
    if (!sessionId || !knownSessions || observed.current.has(sessionId)) return
    observed.current.add(sessionId)
    if (!knownSessions.includes(sessionId)) changed()
  }, [sessionId, knownSessions, changed])
  const start = useAction()
  const [replacing, setReplacing] = useState<string>()
  const chatActions = (
    <div className="rt-chat-actions">
      <Button
        size="sm"
        variant="outline"
        icon={<IconPlusOutlineRegular size={14} />}
        disabled={start.busy || !training.data?.trainingId}
        onClick={() => {
          start.clear()
          setReplacing(training.data?.trainingId)
        }}
      >
        {t('newTraining')}
      </Button>
      {!mobile && view === 'chatOnly' && <Button size="sm" variant="outline" onClick={() => setView('splitView')}>{t('card')}</Button>}
    </div>
  )
  const updatedRevision =
    coachReturn && active?.revision != null && active.revision > (coachReturn.baseRevision ?? 0)
      ? active.revision
      : null
  return (
    <div className="rt-detail">
      {mobile && <header className="rt-mobile-nav">
        <button className="rt-icon" aria-label={t('rolesList')}
          onClick={() => leaveProfile(guard, { kind: 'switch', proceed: back })}>←</button>
        <strong>{active?.name}</strong>
        <button aria-pressed={profile} onClick={() => leaveProfile(guard, {
          kind: 'switch', proceed: () => setProfile(!profile),
        })}>{t(profile ? 'training' : 'card')}</button>
      </header>}
      {coachReturn && onReturnToTeam && (
        <div className="rt-coach-return">
          <button
            type="button"
            className="rt-coach-return-back"
            onClick={() => leaveProfile(guard, { kind: 'switch', proceed: () => onReturnToTeam(coachReturn) })}
          >
            <IconChevronLeftOutlineRegular size={16} aria-hidden="true" />
            <span>{t('coachReturnTeam').replace('{title}', () => coachReturn.runTitle)}</span>
          </button>
          {coachReturn.draftUnavailable && <small role="status">{t('draftUnavailable')}</small>}
          {updatedRevision !== null && (
            <small className="rt-coach-updated">
              {t('coachUpdatedHint').replace('{n}', () => String(updatedRevision))}
            </small>
          )}
          <button
            type="button"
            className="rt-icon rt-coach-return-dismiss"
            aria-label={t('coachDismissReturn')}
            title={t('coachDismissReturn')}
            onClick={() => onClearReturn?.()}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
      )}
      {replacing && (
        <Modal title={t('newTraining')} close={() => setReplacing(undefined)} locked={start.busy}>
          <p>{t('freshChatHint')}</p>
          <Notice>{start.error}</Notice>
          <footer>
            <Button variant="outline" data-modal-autofocus disabled={start.busy} onClick={() => setReplacing(undefined)}>
              {t('cancel')}
            </Button>
            <Button
              disabled={start.busy || replacing !== training.data?.trainingId}
              onClick={() => start.run(async () => {
                const fresh = await call('createTraining', {
                  roleId: id,
                  mode: active?.revision == null && active ? 'create' : 'coach',
                  expectedTrainingId: replacing,
                })
                if (sessionId && sessionId !== fresh.sessionId) sessions?.forget('role/' + id, sessionId)
                observed.current.add(fresh.sessionId)
                changed()
                training.refresh()
                setReplacing(undefined)
              })}
            >
              {t('confirm')}
            </Button>
          </footer>
        </Modal>
      )}
      {active?.error && (
        <Notice>
          {active.error.file} · {t('line')} {active.error.line} · {active.error.message}
        </Notice>
      )}
      <div className="rt-split" data-view={view} style={paneStyle(profileSize.widths.settings)}>
        <section className="rt-training">
          <Notice>{training.error}</Notice>
          {training.error && <button onClick={training.refresh}>{t('retry')}</button>}
          {displayed?.trainingId ? (
            <TrainingDetail
              key={displayed.trainingId}
              toolbarActions={chatActions}
              chatHint={active?.empty ? t('firstTopic') : undefined}
              row={displayed}
              refresh={training.refresh}
              changed={changed}
            />
          ) : chatActions}
        </section>
        {view === 'splitView' && (
          <PaneDivider label={t('card')} kind="profile" pane="settings" resize={profileSize.resize} />
        )}
        <Documents
          guard={guard}
          roleId={id}
          revision={active?.revision ?? null}
          changed={changed}
          nameTaken={nameTaken}
          fullscreen={view === 'settingsOnly'}
          toggleSize={mobile ? undefined : () => setView(view === 'settingsOnly' ? 'splitView' : 'settingsOnly')}
          collapse={mobile ? undefined : () => setView('chatOnly')}
        />
      </div>
    </div>
  )
}
function DeleteRole({ role, close, done }: { role: LibraryRole; close: () => void; done: () => void }) {
  const { t, call } = useUi()
  const file = useLoad(role.id, () => call('readDocument', { roleId: role.id }))
  const action = useAction()
  return (
    <Modal title={t('deleteRole')} close={close} locked={action.busy}>
      <p>
        <strong>{role.name}</strong> · {role.id}
      </p>
      <p>{t('deleteRoleHint')}</p>
      <Notice>{file.error || action.error}</Notice>
      <footer>
        <button data-modal-autofocus disabled={action.busy} onClick={close}>
          {t('cancel')}
        </button>
        <button
          className="rt-destructive"
          disabled={action.busy || file.data === undefined}
          onClick={() =>
            action.run(async () => {
              const result = await call('deleteRole', {
                roleId: role.id,
                expectedHash: file.data?.hash ?? null,
              })
              if (!result.ok) {
                file.refresh()
                throw new Error(
                  result.code === 'conflict' ? t('roleDeleteConflict') : result.error.message,
                )
              }
              done()
            })
          }
        >
          {t('deleteRole')}
        </button>
      </footer>
    </Modal>
  )
}
function CreateRole({
  close,
  save,
  nameTaken,
}: {
  close: () => void
  save: (
    name: string,
    summary: string,
    defaults: { defaultModel?: ModelChoice; defaultPermission?: PermissionPresetId },
  ) => Promise<void>
  nameTaken: (name: string) => boolean
}) {
  const { t } = useUi(), action = useAction()
  const { entries, availablePermissions, initialModel, initialPermission } = useRoleDefaultCatalogs()
  const [name, setName] = useState(''), [summary, setSummary] = useState('')
  const [defaultModel, setDefaultModel] = useState<ModelChoice | undefined>()
  const [defaultPermission, setDefaultPermission] = useState<PermissionPresetId | undefined>()
  const effectiveModel = defaultModel ?? initialModel
  const effectivePermission = defaultPermission ?? initialPermission
  const duplicate = nameTaken(name)
  return (
    <Modal title={t('newRole')} close={close} locked={action.busy}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (!duplicate && name.trim())
            void action.run(() =>
              save(name.trim(), summary.trim(), {
                defaultModel: effectiveModel,
                defaultPermission: effectivePermission,
              }),
            )
        }}
      >
        <label>
          {t('name')}
          <input
            data-modal-autofocus
            disabled={action.busy}
            required
            maxLength={160}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          {t('duty')}
          <input disabled={action.busy} maxLength={160} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>
        <RoleDefaultsFields
          entries={entries}
          availablePermissions={availablePermissions}
          model={effectiveModel}
          permission={effectivePermission}
          disabled={action.busy}
          onModelChange={setDefaultModel}
          onPermissionChange={setDefaultPermission}
        />
        <Notice>{duplicate ? t('duplicateRole') : action.error}</Notice>
        <footer>
          <button className="rt-primary" disabled={action.busy || !name.trim() || duplicate}>
            {t('create')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
