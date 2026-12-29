import { useIsMobile } from './mobile.js'
import { MigrationGate, missingCards, type MigrationRole } from './MigrationGate.js'
import { UpdateNotice } from './UpdateNotice.js'
import { rememberNavigation, useNavigation } from './navigation.js'
import {
  buildCoachPrompt, buildPromoteDebriefPrompt,
  MissingRoleError,
  type TeamLaunch,
  type CoachReturn,
  type TeamRestore,
} from './coach-roundtrip.js'
import { Button, IconPanelLeftOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { useState, useRef, useEffect, useMemo, useSyncExternalStore } from 'react'
import { type WorkspacePreview, Notice, useAction, useLoad, useUi } from './ui.js'
import { RoleLibrary, type LibraryRole } from './roles/RoleLibrary.js'
import { EditorBuffers } from './roles/DocumentEditor.js'
import { sessionTarget } from './workbench/SessionPane.js'
import { Workbench } from './workbench/Workbench.js'
import { SessionCache, WorkspaceSessions } from './workbench/session-cache.js'

export function PreviewToggle({ preview }: { preview: WorkspacePreview }) {
  const { t } = useUi()
  const state = useSyncExternalStore(preview.subscribe, preview.state)
  const shortcut = useSyncExternalStore(preview.subscribe, preview.shortcut)
  const label = t(state === 'open' ? 'closePreview' : 'openPreview')
  return (
    <div className="rt-preview-toggle">
      <Tooltip label={label} shortcutKeys={shortcut?.keys} side="bottom" delayMs={500}>
        <Button size="sm" aria-label={label} aria-keyshortcuts={shortcut?.aria}
          aria-expanded={state === 'open'} disabled={state === 'unavailable'} onClick={preview.toggle}>
          <IconPanelLeftOutlineRegular size={16} aria-hidden="true" />
        </Button>
      </Tooltip>
    </div>
  )
}

export function App() {
  const [generation, refresh] = useState(0)
  return <RoleWorkspace key={generation} recheck={() => refresh(g => g + 1)} />
}

function RoleWorkspace({ recheck }: { recheck: () => void }) {
  const [migration, setMigration] = useState<MigrationRole[]>()
  const { cache, sessions: sharedSessions, call, sendTrainingMessage, prefillTrainingDraft, retain, language, t, preview } = useUi(),
    [view, open] = useNavigation('page')
  const mobile = useIsMobile()
  const [screen, setScreen] = useNavigation('mobileScreen')
  const detail = screen === (view === 'teams' ? 'team' : 'role')
  const [promotedRole, setPromotedRole] = useState<LibraryRole>()
  const [coachReturn, setCoachReturn] = useState<CoachReturn>()
  const [teamRestore, setTeamRestore] = useState<TeamRestore>()
  const restoreSeq = useRef(0)
  const [buffers] = useState(() => new Map())
  type SnapshotMeta = {
    name: string
    summary?: string
    defaultModel?: import('../shared/index.js').ModelChoice
    revision: number
    empty: boolean
    missing: MigrationRole['missing']
  }
  const [names] = useState(() => {
    const key = '__role_snapshot_meta__'
    const existing = cache?.get(key) as Map<string, SnapshotMeta> | undefined
    if (existing) return existing
    const entries = new Map<string, SnapshotMeta>()
    cache?.set(key, entries)
    return entries
  })
  const sessions = useMemo(() => sharedSessions ?? new WorkspaceSessions(), [sharedSessions])
  useEffect(() => {
    if (!sharedSessions) return () => sessions.clear()
  }, [sessions, sharedSessions])
  const catalog = useLoad(
    'library',
    async () => {
      const [files, trainings] = await Promise.all([call('listRoles'), call('listTrainings', {})])
      const rows = await Promise.all(
        files.map(async (f) => {
          let meta = names.get(f.roleId)
          if (f.publishedRevision && meta?.revision !== f.publishedRevision) {
            const snap = await call('readSnapshot', f.roleId, f.publishedRevision)
            meta = {
              name: snap.role.meta.name,
              summary: snap.role.meta.summary,
              defaultModel: snap.role.meta.defaultModel,
              revision: f.publishedRevision,
              empty: !snap.role.body.trim(),
              missing: missingCards(snap),
            }
            names.set(f.roleId, meta)
          }
          return {
            id: f.roleId,
            name: f.publishedRevision && meta ? meta.name : f.roleId,
            summary: f.publishedRevision ? meta?.summary : undefined,
            defaultModel: f.publishedRevision ? meta?.defaultModel : undefined,
            revision: f.publishedRevision,
            error: f.error,
            missing: f.publishedRevision && meta ? meta.missing : [],
            empty: f.publishedRevision ? meta?.empty : undefined,
          }
        }),
      )
      const catalog = new Map<string, LibraryRole & MigrationRole & { trainingSessionIds: string[] }>(
        rows.map(row => [row.id, { ...row, trainingSessionIds: [] }]),
      )
      for (const training of trainings) {
        const { roleId, sessionId } = training
        let row = catalog.get(roleId)
        if (!row) {
          row = { id: roleId, name: roleId, revision: null, trainingSessionIds: [], missing: [] }
          catalog.set(roleId, row)
        }
        row.trainingSessionIds.push(sessionId)
        row.latestTraining = training
      }
      return Array.from(catalog.values())
    },
    migration ? 0 : 6000, undefined, 'library',
  )
  // Catalog refresh also catches deletions and replacements from another window.
  const previousCatalog = useRef(catalog.data)
  useEffect(() => {
    if (!catalog.data) return
    const current = new Map(catalog.data.map(role => [role.id, role.trainingSessionIds]))
    for (const role of previousCatalog.current ?? []) {
      const ids = current.get(role.id)
      if (!ids) sessions.forget('role/' + role.id)
      else for (const id of role.trainingSessionIds) {
        if (!ids.includes(id)) sessions.forget('role/' + role.id, id)
      }
    }
    previousCatalog.current = catalog.data
  }, [catalog.data, sessions])
  useEffect(() => {
    if (promotedRole && catalog.data?.some(r => r.id === promotedRole.id)) setPromotedRole(undefined)
  }, [catalog.data, promotedRole])
  // A cached migration may have already finished in this or another window.
  const initialCatalog = useRef(catalog.data)
  const needed = catalog.data?.filter(r => r.missing.length)
  useEffect(() => {
    if (catalog.data !== initialCatalog.current && !migration && needed?.length) setMigration(needed)
  }, [catalog.data, migration])
  if (migration || needed?.length) return <MigrationGate initial={migration ?? needed!} enter={recheck} />
  if (!catalog.data && (catalog.error || view !== 'teams')) return <main className="rt-app" aria-busy={!catalog.error}>
    {catalog.error ? <><Notice>{catalog.error}</Notice><button onClick={catalog.refresh}>{t('retry')}</button></> : t('loading')}
  </main>
  async function coachFromTeam(launch: TeamLaunch) {
    const [liveRoles, liveTrainings] = await Promise.all([
      call('listRoles'),
      call('listTrainings', { roleId: launch.roleId }),
    ])
    const liveRole = liveRoles.find((r) => r.roleId === launch.roleId)
    if (!liveRole && !liveTrainings.length) {
      catalog.refresh()
      throw new MissingRoleError(t('coachRoleMissing'))
    }
    const promptLanguage = language ?? (t('coachSubmit') === '带着问题去培养' ? 'zh' : 'en')
    let draftUnavailable = false
    if (launch.mode === 'promotion') {
      const training = await call('createTraining', { roleId: launch.roleId, mode: 'debrief', sourceRunId: launch.runId })
      const lease = sessions.acquire('role/' + launch.roleId, sessionTarget(training.sessionId), retain)
      try {
        await lease.reference.ready
        prefillTrainingDraft(lease.reference.binding, buildPromoteDebriefPrompt(promptLanguage, launch.runTitle, launch.runId, launch.seatId))
      } catch {
        draftUnavailable = true
      } finally {
        lease.release()
      }
      // The catalog refresh can finish after navigation. Mount the new chat immediately.
      setPromotedRole({ id: launch.roleId, name: launch.seatName, revision: 1, empty: true,
        trainingSessionIds: [training.sessionId], latestTraining: training })
      catalog.refresh()
    } else if (launch.mode === 'withContext') {
      const training = launch.freshChat
        ? await call('createTraining', { roleId: launch.roleId, mode: 'debrief', sourceRunId: launch.runId })
        : await call('openTraining', { roleId: launch.roleId })
      if (launch.freshChat) sessions.forget('role/' + launch.roleId)
      const prompt = buildCoachPrompt({
        language: promptLanguage,
        runId: launch.runId,
        teamTitle: launch.runTitle,
        seatId: launch.seatId,
        seatName: launch.seatName,
        note: launch.note,
        includeContext: launch.includeContext,
      })
      await sendTrainingMessage(training.sessionId, prompt)
      catalog.refresh()
    }
    rememberNavigation('role', launch.roleId)
    setCoachReturn({
      runId: launch.runId,
      runTitle: launch.runTitle,
      seatId: launch.seatId,
      seatName: launch.seatName,
      roleId: launch.roleId,
      layout: launch.layout,
      drawerOpen: launch.drawerOpen,
      baseRevision: liveRole?.publishedRevision ?? null,
      draftUnavailable,
    })
    setScreen('role')
    open('library')
  }
  function returnToTeam(ret: CoachReturn) {
    rememberNavigation('team', ret.runId)
    rememberNavigation('layout', ret.layout)
    setCoachReturn(undefined)
    setTeamRestore({
      token: ++restoreSeq.current,
      runId: ret.runId,
      runTitle: ret.runTitle,
      seatId: ret.seatId,
      layout: ret.layout,
      drawerOpen: ret.drawerOpen,
    })
    setScreen('team')
    open('teams')
  }
  const roles = catalog.data ?? []
  return (
    <main className="rt-app" data-dsh-adapt="off" data-mobile={mobile || undefined}>
      {(!mobile || !detail) && <header className="rt-top" data-window-drag>
        <h1>{t('title')}</h1>
        <nav>
          {(['teams', 'library'] as const).map((k) => (
            <button
              key={k}
              aria-current={view === k ? 'page' : undefined}
              onClick={() => {
                if (k === 'teams') setCoachReturn(undefined)
                setScreen('list')
                open(k)
              }}
            >
              {t(k)}
            </button>
          ))}
        </nav>
        {!mobile && <UpdateNotice />}
        {!mobile && preview && <PreviewToggle preview={preview} />}
      </header>}
      <Notice>{catalog.error}</Notice>
      <SessionCache.Provider value={sessions}>
        {view === 'teams' ? (
          <Workbench
            mobile={mobile} onLibrary={() => { setScreen('list'); setCoachReturn(undefined); open('library') }}
            roles={roles}
            onRolesChanged={catalog.refresh}
            onCoachSeat={coachFromTeam}
            restore={teamRestore}
            onRestoreHandled={(token) => setTeamRestore((prev) => (prev?.token === token ? undefined : prev))}
          />
        ) : (
          <EditorBuffers.Provider value={buffers}>
            <RoleLibrary mobile={mobile}
              roles={promotedRole && !roles.some(r => r.id === promotedRole.id) ? [...roles, promotedRole] : roles}
              changed={catalog.refresh}
              coachReturn={coachReturn}
              onReturnToTeam={returnToTeam}
              onClearReturn={() => setCoachReturn(undefined)}
            />
          </EditorBuffers.Provider>
        )}
      </SessionCache.Provider>
    </main>
  )
}
export function LibrarySettings() {
  const { call, t, settings, pick } = useUi(),
    info = useLoad('settings', () => call('libraryInfo', {})),
    access = useLoad('settings-access', async () => settings?.read()),
    a = useAction(),
    [value, setValue] = useState<string>()
  const data = info.data,
    path = value ?? data?.configuredPath ?? ''
  return (
    <section className="rt-settings">
      <h2>{t('libraryPath')}</h2>
      <code>{data?.activePath}</code>
      <p>{t('pathHint')}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void a.run(async () => {
            if (!access.data?.writable || !settings) return
            try {
              await settings.write(path.trim(), access.data.revision)
            } finally {
              access.refresh()
              info.refresh()
            }
            setValue(undefined)
          })
        }}
      >
        <label>
          {t('configured')}
          <span className="rt-inline">
            <input
              required
              disabled={!access.data?.writable}
              value={path}
              onChange={(e) => setValue(e.target.value)}
            />
            {pick && (
              <button
                type="button"
                disabled={!access.data?.writable}
                onClick={() =>
                  a.run(async () => {
                    const p = await pick()
                    if (p) setValue(p)
                  })
                }
              >
                {t('browse')}
              </button>
            )}
          </span>
        </label>
        {data && !access.data?.writable && <small>{t('settingsUnavailable')}</small>}
        <Notice>{a.error || info.error || access.error}</Notice>
        <button
          className="rt-primary"
          disabled={a.busy || !access.data?.writable || !path.trim() || path === data?.configuredPath}
        >
          {t('save')}
        </button>
      </form>
    </section>
  )
}
