import { splitMemories } from '../../shared/memory-layering.js'
import { roleDiff } from '../../shared/role-diff.js'
import { RoleDiffView } from './RoleDiffView.js'
import {
  Button,
  IconEditOutlineRegular,
  MarkdownText,
  IconCloseOutlineRegular,
  Tooltip,
  IconPlusOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { z } from 'zod'
import { createContext, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from 'react'
import {
  duplicateRoleName,
  memoryMeta,
  roleMeta,
  type EditResult,
  type FileContents,
  type FileRef,
  type MemoryMeta,
  type RoleMeta,
} from '../../shared/index.js'
import { DocumentError, parseMarkdown, serializeMarkdown } from '../../shared/markdown.js'
import { MoreMenu, Modal, Notice, useAction, useLoad, useUi } from '../ui.js'
import { RoleDefaultsPanel } from './RoleDefaults.js'

// Allow intermediate empty or trailing-space names in the form, while the write contract stays strict.
type Conflict = Extract<EditResult, { code: 'conflict' }>
type Buffer = { text: string; base: FileContents | null; conflict?: Conflict }
export type Departure = { kind: 'collapse' | 'switch'; proceed: (savedHash?: string) => void }
export type ProfileGuard = RefObject<((request: Departure) => void) | null>

export function leaveProfile(guard: ProfileGuard, request: Departure) {
  if (guard.current) guard.current(request)
  else request.proceed()
}

export const EditorBuffers = createContext<Map<string, Buffer> | null>(null)
const roleForm = roleMeta.extend({ name: z.string(), summary: z.string().optional() })
const memoryForm = memoryMeta.extend({ title: z.string(), when: z.string().optional() })
const iconPaths = {
    back: 'M13 4l-6 6 6 6M7 10h10',
    history: 'M2 3v5h5M2.5 8a7.5 7.5 0 1 1 .7 6M10 5.5V10l3 2',
    expand: 'M11 3h6v6M17 3l-6 6M9 17H3v-6M3 17l6-6',
    restore: 'M17 3l-6 6m0-5v5h5M3 17l6-6m-5 0h5v5',
}
function ProfileIcon({ kind }: { kind: keyof typeof iconPaths }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={iconPaths[kind]} />
  </svg>
}

function Markdown({ text }: { text: string }) {
  const { t } = useUi()
  return <MarkdownText text={text} omitHtml labels={{
    code: { copyLabel: t('copyCode'), copiedLabel: t('copiedCode') },
    footnotes: t('footnotes'),
  }} />
}

function ProfileFields({ meta, body }: { meta: RoleMeta; body: string }) {
  const { t } = useUi()
  return (
    <dl className="rt-profile-fields">
      <dt>{t('name')}</dt>
      <dd><h2 className="rt-profile-name" title={meta.name}>{meta.name}</h2></dd>
      <dt>{t('duty')}</dt>
      <dd>{meta.summary || '—'}</dd>
      <dt>{t('body')}</dt>
      <dd className="rt-profile-body" tabIndex={body ? 0 : undefined} aria-label={t('body')}>
        {body ? <Markdown text={body} /> : '—'}
      </dd>
    </dl>
  )
}

export function Documents({
  roleId,
  revision,
  changed,
  nameTaken,
  fullscreen,
  organizeMemories,
  toggleSize,
  collapse,
  guard,
}: {
  guard?: ProfileGuard
  roleId: string
  nameTaken?: (name: string) => boolean
  fullscreen?: boolean
  organizeMemories?: (text: string) => Promise<void>
  toggleSize?: () => void
  collapse?: () => void
  revision: number | null
  changed: () => void
}) {
  const { call, t } = useUi()
  const [version, refresh] = useState(0)
  const [entry, setEntry] = useState<{ id: string; file: FileContents; remove: boolean }>()
  const localGuard = useRef<ProfileGuard['current']>(null)
  const profileGuard = guard ?? localGuard
  const [panel, setPanel] = useState<{ mode: 'read' } | { mode: 'edit'; initial: FileContents | null } | { mode: 'history'; hash: string }>({ mode: 'read' })
  const [tab, setTab] = useState<'profile' | 'defaults'>('profile')
  const buffers = useContext(EditorBuffers)
  const [adding, setAdding] = useState(false)
  const action = useAction()
  const updated = () => {
    refresh((n) => n + 1)
    changed()
  }
  const memories = useLoad(JSON.stringify([roleId, revision, version]), async () => {
    if (!revision) return []
    return Promise.all(
      (await call('listMemories', roleId)).map(async (id) => {
        const file = await call('readDocument', { roleId, memoryId: id })
        if (!file) return null
        const parsed = parseMarkdown(file.text, memoryMeta, id, id + '.md')
        return { id, file, ...parsed }
      }),
    )
  })
  const organization = useAction()
  const missingWhen = useMemo(() => {
    const cards = (memories.data ?? []).filter(m => m !== null)
    return splitMemories(cards, true).onDemand.filter(m => !m.meta.when)
  }, [memories.data])
  const role = useLoad(roleId, async () => {
    const file = await call('readDocument', { roleId })
    if (!file) return { file, profile: { meta: { id: roleId, name: roleId }, body: '' } }
    try {
      return { file, profile: parseMarkdown(file.text, roleMeta, roleId, roleId + '/role.md') }
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error
      return { file, error: error.detail.file + ' · ' + t('line') + ' ' + error.detail.line + ' · ' + error.message }
    }
  }, 0, JSON.stringify([revision, version]))
  const edit = () => { if (role.data) setPanel({ mode: 'edit', initial: role.data.file }) }
  const read = () => setPanel({ mode: 'read' })
  return (
    <aside className="rt-docs">
      <header>
        <div className="rt-row">
          {panel.mode === 'history' ? (
            <Button size="sm" variant="outline" icon={<ProfileIcon kind="back" />} onClick={read}>
              {t('back')}
            </Button>
          ) : <>
            <h3>{t('card')}</h3>
            {panel.mode === 'read' && tab === 'profile' && <Button size="sm" variant="outline" icon={<IconEditOutlineRegular size={14} />}
              disabled={!role.data} onClick={edit}>{t('edit')}</Button>}
          </>}
        </div>
        <div className="rt-row">
          {panel.mode === 'read' && <Button size="sm" variant="outline" icon={<ProfileIcon kind="history" />}
            disabled={!role.data?.file} onClick={() => {
              if (role.data?.file)
                leaveProfile(profileGuard, {
                  kind: 'switch',
                  proceed: savedHash => setPanel({ mode: 'history', hash: savedHash ?? role.data!.file!.hash }),
                })
            }}>{t('roleHistory')}</Button>}
          {toggleSize && (
            <Tooltip label={t(fullscreen ? 'restoreSplit' : 'expandProfile')} side="bottom">
              <button className="rt-icon" onClick={toggleSize} aria-label={t(fullscreen ? 'restoreSplit' : 'expandProfile')}>
                <ProfileIcon kind={fullscreen ? 'restore' : 'expand'} />
              </button>
            </Tooltip>
          )}
          {collapse && !fullscreen && (
            <Tooltip label={t('collapseProfile')} side="bottom">
              <button className="rt-icon" onClick={() => leaveProfile(profileGuard, { kind: 'collapse', proceed: () => { read(); collapse() } })} aria-label={t('collapseProfile')}>
                <IconCloseOutlineRegular size={16} />
              </button>
            </Tooltip>
          )}
        </div>
      </header>
      {panel.mode !== 'history' && (
        <div className="rt-docs-tabs">
          <div className="rt-view-navigation rt-segment" role="tablist" aria-label={t('card')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'profile'}
              onClick={() => {
                if (tab !== 'profile')
                  leaveProfile(profileGuard, { kind: 'switch', proceed: () => setTab('profile') })
              }}
            >
              {t('profileTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'defaults'}
              onClick={() => {
                if (tab !== 'defaults')
                  leaveProfile(profileGuard, {
                    kind: 'switch',
                    proceed: () => {
                      read()
                      setTab('defaults')
                    },
                  })
              }}
            >
              {t('defaultsTab')}
            </button>
          </div>
        </div>
      )}
      <Notice>{role.error || memories.error || (panel.mode === 'read' && role.data?.error)}</Notice>
      {panel.mode === 'read' && tab === 'defaults' && role.data?.profile && (
        <RoleDefaultsPanel
          key={roleId}
          roleId={roleId}
          file={role.data.file}
          meta={role.data.profile.meta}
          body={role.data.profile.body}
          guard={profileGuard}
          changed={updated}
        />
      )}
      {panel.mode === 'read' && tab === 'profile' && role.data?.profile && (
        <article className="rt-profile-text" onDoubleClick={edit}>
          <ProfileFields {...role.data.profile} />
        </article>
      )}
      {panel.mode === 'edit' && tab === 'profile' && (
        <DocumentEditor
          key={roleId}
          nameTaken={nameTaken}
          file={{ roleId }}
          guard={profileGuard}
          initial={role.data ? role.data.file : panel.initial}
          cancel={read}
          changed={() => {
            read()
            updated()
          }}
        />
      )}
      {panel.mode === 'history' && (
        <RoleHistory
          roleId={roleId}
          hash={panel.hash}
          current={role.data?.profile}
          dirty={() => !!buffers?.has(roleId + '/role.md')}
          done={() => {
            read()
            updated()
          }}
        />
      )}
      {panel.mode === 'read' && tab === 'profile' && (
        <section className="rt-experiences">
          <header className="rt-row">
            <h3>{t('memories')}</h3>
            <Button
              size="sm"
              variant="outline"
              icon={<IconPlusOutlineRegular size={14} />}
              onClick={() => setAdding(true)}
            >
              {t('newMemory')}
            </Button>
          </header>
          {organizeMemories && missingWhen.length > 0 && (
            <aside className="rt-memory-reminder">
              <span>{t('memoryMissingWhen')}</span>
              <Button size="sm" variant="outline" disabled={organization.busy}
                onClick={() => organization.run(async () => {
                  // Titles are quoted data. Keep stored mentions and slash commands inert in a human message.
                  const targets = missingWhen.map(({ meta }) => {
                    const title = JSON.stringify(meta.title)
                      .replaceAll('@[', '@\\u005b').replaceAll('dsh-session:', 'dsh-session\\u003a')
                      .replace(/(\s)\//g, '$1\\/')
                    return meta.id + ' · ' + title
                  })
                  await organizeMemories([t('memoryOrganizePrompt'), ...targets].join('\n'))
                })}>{t('memoryOrganize')}</Button>
              <Notice>{organization.error}</Notice>
            </aside>
          )}
          {memories.data?.map(
            (m) =>
              m && (
                <article key={m.id} className="rt-experience-card">
                  <div>
                    {m.meta.title !== m.body && <strong>{m.meta.title}</strong>}
                    <small>{t(loadLabel(m.meta.load))}{m.meta.when && ' · ' + t('memoryWhen') + ': ' + m.meta.when}</small>
                    <Markdown text={m.body} />
                  </div>
                  <MoreMenu
                    name={m.meta.title}
                    actions={{
                      edit: () => setEntry({ ...m, remove: false }),
                      deleteMemory: () => {
                        action.clear()
                        setEntry({ ...m, remove: true })
                      },
                    }}
                  />
                </article>
              ),
          )}
          {!memories.data?.some(Boolean) && <small>{t('rememberHint')}</small>}
        </section>
      )}
      {adding && (
        <ExperienceForm
          roleId={roleId}
          close={() => setAdding(false)}
          done={() => {
            setAdding(false)
            updated()
          }}
        />
      )}
      {entry &&
        (entry.remove ? (
          <Modal title={t('deleteMemory')} locked={action.busy} close={() => setEntry(undefined)}>
            <p>{t('deleteHint')}</p>
            <Notice>{action.error}</Notice>
            <button
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const result = await call('deleteDocument', {
                    roleId,
                    memoryId: entry.id,
                    expectedHash: entry.file.hash,
                  })
                  if (!result.ok) {
                    updated()
                    throw new Error(t('conflict'))
                  }
                  setEntry(undefined)
                  updated()
                })
              }
            >
              {t('deleteMemory')}
            </button>
          </Modal>
        ) : (
          <Modal title={t('editExperience')} close={() => setEntry(undefined)}>
            <DocumentEditor
              file={{ roleId, memoryId: entry.id }}
              initial={entry.file}
              changed={() => {
                setEntry(undefined)
                updated()
              }}
            />
          </Modal>
        ))}
    </aside>
  )
}
function RoleHistory({
  roleId,
  hash,
  current,
  dirty,
  done,
}: {
  roleId: string
  current?: { meta: RoleMeta; body: string }
  hash: string
  dirty: () => boolean
  done: () => void
}) {
  const { call, t, language = 'en' } = useUi(),
    action = useAction()
  const rows = useLoad(roleId, () => call('roleHistory', { roleId }))
  const [revision, select] = useState<number>()
  const entry = rows.data?.find((r) => r.publishedRevision === revision) ?? rows.data?.[0]
  const [full, setFull] = useState(false)
  const diff = useMemo(() => current && entry ? roleDiff(current, entry.role) : undefined, [current, entry])
  return (
    <section className="rt-history" aria-label={t('roleHistory')}>
      <Notice>{rows.error || action.error}</Notice>
      {entry ? (
        <>
          <div className="rt-history-index">
            <h3>{t('versions')}</h3>
            <ol className="rt-history-list" aria-label={t('revision')}>
              {rows.data?.map((r) => (
                <li key={r.publishedRevision}>
                  <button
                    aria-pressed={r.publishedRevision === entry.publishedRevision}
                    onClick={() => select(r.publishedRevision)}
                  >
                    {t('revision')} {r.publishedRevision} · {new Date(r.publishedAt).toLocaleString()}
                    <small>{r.changeSummary[language]}</small>
                  </button>
                </li>
              ))}
            </ol>
          </div>
          <article className="rt-history-preview">
            <header>
              <h3>{t('versionPreview')} · {t('revision')} {entry.publishedRevision}</h3>
              <div className="rt-history-modes" role="group" aria-label={t('versionPreview')}>
                <button aria-pressed={!full} onClick={() => setFull(false)}>{t('diffCurrent')}</button>
                <button aria-pressed={full} onClick={() => setFull(true)}>{t('fullVersion')}</button>
              </div>
              <button
                className="rt-primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    if (dirty()) throw new Error(t('finishEditing'))
                    const result = await call('restoreRole', {
                      roleId,
                      revision: entry.publishedRevision,
                      expectedHash: hash,
                    })
                    if (!result.ok)
                      throw new Error(
                        result.code === 'conflict' ? t('restoreConflict') : result.error.message,
                      )
                    if (result.status.error) throw new Error(result.status.error.message)
                    done()
                  })
                }
              >
                {t('restoreRole')}
              </button>
            </header>
            <div className="rt-history-content">
              {full ? <ProfileFields meta={entry.role.meta} body={entry.role.body} /> :
                diff ? <RoleDiffView changes={diff.changes} t={t} /> : <Notice>{t('noComparison')}</Notice>}
              {full && entry.role.meta.defaultModel && <p>{t('defaultModel')} · {Object.values(entry.role.meta.defaultModel).join(' / ')}</p>}
              {full && entry.role.meta.defaultPermission && <p>{t('defaultPermission')} · {entry.role.meta.defaultPermission}</p>}
            </div>
          </article>
        </>
      ) : (
        <p>{t(rows.data ? 'noVersions' : 'loading')}</p>
      )}
    </section>
  )
}
type Routing = Pick<MemoryMeta, 'when' | 'load'>
function loadLabel(load: Routing['load']) {
  return load === 'always' ? 'memoryAlways' : load === 'on_demand' ? 'memoryOnDemand' : 'memoryAuto'
}

function MemoryRouting({ value, change }: { value: Routing; change: (patch: Routing) => void }) {
  const { t } = useUi()
  return <>
    <label>{t('memoryLoad')}
      <select value={value.load ?? ''} onChange={e => change({ load: (e.target.value || undefined) as Routing['load'] })}>
        <option value="">{t('memoryAuto')}</option>
        <option value="always">{t('memoryAlways')}</option>
        <option value="on_demand">{t('memoryOnDemand')}</option>
      </select>
    </label>
    <label>{t('memoryWhen')}
      <input maxLength={200} value={value.when ?? ''} onChange={e => change({ when: e.target.value || undefined })} />
    </label>
    {value.load === 'on_demand' && !value.when?.trim() && <small>{t('memoryWhenHint')}</small>}
  </>
}

function ExperienceForm({
  roleId,
  close,
  done,
}: {
  roleId: string
  close: () => void
  done: () => void
}) {
  const { call, t } = useUi(),
    action = useAction()
  const [body, setBody] = useState(''),
    [title, setTitle] = useState(''),
    [routing, setRouting] = useState<Routing>({})
  return (
    <Modal title={t('newMemory')} locked={action.busy} close={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void action.run(async () => {
            await call('rememberExperience', {
              roleId,
              body: body.trim(),
              ...(routing.load && { load: routing.load }),
              ...(routing.when?.trim() && { when: routing.when.trim() }),
              ...(title.trim() && { title: title.trim() }),
            })
            done()
          })
        }}
      >
        <label>
          {t('experienceBody')}
          <textarea
            required
            data-modal-autofocus
            maxLength={24000}
            rows={4}
            value={body}
            placeholder={t('experienceExample')}
            onChange={(e) => setBody(e.target.value)}
          />
        </label>
        <MemoryRouting value={routing} change={patch => setRouting(old => ({ ...old, ...patch }))} />
        <details>
          <summary>{t('optionalTitle')}</summary>
          <label>
            {t('memoryTitle')}
            <input maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
        </details>
        <Notice>{action.error}</Notice>
        <footer>
          <button className="rt-primary" disabled={action.busy || !body.trim()}>
            {t('remember')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
export function DocumentEditor({
  file,
  initial,
  changed,
  cancel,
  nameTaken,
  guard,
}: {
  guard?: ProfileGuard
  nameTaken?: (name: string) => boolean
  cancel?: () => void
  file: FileRef
  initial: FileContents | null
  changed: () => void
}) {
  const { call, t } = useUi(),
    a = useAction(),
    id = file.memoryId ?? file.roleId,
    path = file.roleId + '/' + (file.memoryId ? 'memories/' + id + '.md' : 'role.md')
  const [template] = useState(() =>
    serializeMarkdown(
      file.memoryId
        ? {
            id,
            title: '',
            scope: 'role_long_term',
            createdAt: new Date().toISOString(),
          }
        : { id, name: id },
      '',
    ),
  )
  const buffers = useContext(EditorBuffers),
    [draft] = useState(() => buffers?.get(path))
  const [base, setBase] = useState(draft ? draft.base : initial),
    [text, write] = useState(draft?.text ?? initial?.text ?? template),
    [conflict, setConflict] = useState<Conflict | undefined>(draft?.conflict),
    [saved, setSaved] = useState(false)
  useEffect(() => {
    if (text !== (base?.text ?? template) || conflict)
      buffers?.set(path, { text, base, conflict })
    else buffers?.delete(path)
  }, [buffers, path, text, base, conflict, template])
  // Refresh a clean editor after external saves or approved proposals. A dirty buffer retains its CAS base.
  const [observed, setObserved] = useState(initial?.hash)
  if (initial?.hash !== observed) {
    setObserved(initial?.hash)
    if (!conflict && text === (base?.text ?? template)) {
      setBase(initial)
      write(initial?.text ?? template)
    }
  }
  let parsed: { meta: RoleMeta | MemoryMeta; body: string } | undefined,
    diagnosis = ''
  try {
    parsed = file.memoryId
      ? parseMarkdown(text, memoryForm, id, path)
      : parseMarkdown(text, roleForm, id, path)
    const check = (file.memoryId ? memoryMeta : roleMeta).safeParse(parsed.meta)
    if (!check.success)
      parseMarkdown<RoleMeta | MemoryMeta>(text, file.memoryId ? memoryMeta : roleMeta, id, path)
  } catch (e) {
    diagnosis =
      e instanceof DocumentError
        ? e.detail.file + ' · ' + t('line') + ' ' + e.detail.line + ' · ' + e.message
        : String(e)
  }
  if (!diagnosis && parsed && 'name' in parsed.meta && nameTaken?.(parsed.meta.name)) diagnosis = t('duplicateRole')
  const doc = parsed
  const dirty = text !== (base?.text ?? template)
  const [departure, setDeparture] = useState<Departure>()
  useImperativeHandle(guard, () => (request: Departure) => {
    if (a.busy) return
    if (dirty || conflict) setDeparture(request)
    else request.proceed()
  })

  const readable = (value: string) => {
    try {
      const data = file.memoryId
        ? parseMarkdown(value, memoryMeta, id, path)
        : parseMarkdown(value, roleMeta, id, path)
      return ['name' in data.meta ? data.meta.name : [data.meta.title, t(loadLabel(data.meta.load)), data.meta.when].filter(Boolean).join(' · '), data.body].join('\n')
    } catch {
      return value
    }
  }
  const edit = (value: string) => {
    write(value)
    setSaved(false)
  }
  const original = base?.text ?? template
  const originalFields = useMemo(() => {
    if (file.memoryId) return
    try {
      const { meta, body } = parseMarkdown(original, roleForm, id, path)
      return serializeMarkdown({ ...meta, summary: meta.summary || undefined }, body)
    } catch { /* A malformed source stays editable as raw text. */ }
  }, [file.memoryId, original, id, path])
  function editFields(meta: RoleMeta | MemoryMeta, body: string) {
    const next = serializeMarkdown('name' in meta ? { ...meta, summary: meta.summary || undefined } : meta, body)
    // Restoring the fields also restores any original comments and formatting.
    edit(next === originalFields ? original : next)
  }
  const save = (afterSave?: () => void) => a.run(async () => {
    try {
      const result = await call('saveDocument', {
        ...file,
        text,
        expectedHash: base?.hash ?? null,
      })
      if (!result.ok) {
        if (result.code === 'conflict') setConflict(result)
        else if (result.error.message === duplicateRoleName) throw new Error(t('duplicateRole'))
        else
          throw new Error(
            result.error.file +
              ' · ' +
              t('line') +
              ' ' +
              result.error.line +
              ' · ' +
              result.error.message,
          )
        return
      }
      buffers?.delete(path)
      setBase(result.hash ? { text, hash: result.hash } : null)
      setSaved(true)
      changed()
      afterSave?.()
    } finally {
      setDeparture(undefined)
    }
  })
  return (
    <div className="rt-editor">
      {departure && (
        <Modal title={t('savedDirty')} close={() => setDeparture(undefined)} locked={a.busy}>
          <p>{t(departure.kind === 'collapse' ? 'unsavedCollapse' : 'unsavedSwitch')}</p>
          <Notice>{diagnosis || (conflict && t('conflict'))}</Notice>
          <footer>
            <Button size="sm" variant="outline" data-modal-autofocus disabled={a.busy}
              onClick={() => setDeparture(undefined)}>{t('keepEditing')}</Button>
            <Button size="sm" variant="outline" disabled={a.busy} onClick={() => {
              buffers?.delete(path)
              departure.proceed()
            }}>{t(departure.kind === 'collapse' ? 'discardCollapse' : 'discardSwitch')}</Button>
            <Button size="sm" disabled={a.busy || !!diagnosis || !!conflict}
              onClick={() => save(departure.proceed)}>{t(departure.kind === 'collapse' ? 'saveCollapse' : 'saveSwitch')}</Button>
          </footer>
        </Modal>
      )}
      {!parsed ? (
        <label>
          {t('repairFile')}
          <textarea
            className="rt-code"
            value={text}
            spellCheck={false}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
      ) : (
        doc && (
          <>
            <label>
              {t(file.memoryId ? 'memoryTitle' : 'name')}
              <input
                value={'name' in doc.meta ? doc.meta.name : doc.meta.title}
                onChange={(e) =>
                  editFields({ ...doc.meta, [file.memoryId ? 'title' : 'name']: e.target.value }, doc.body)
                }
              />
            </label>
            {'title' in doc.meta && <MemoryRouting value={doc.meta} change={patch => editFields({ ...doc.meta, ...patch }, doc.body)} />}
            {'name' in doc.meta && (
              <label>
                {t('duty')}
                <input
                  maxLength={160}
                  value={doc.meta.summary ?? ''}
                  onChange={(e) =>
                    editFields({ ...doc.meta, summary: e.target.value }, doc.body)
                  }
                />
              </label>
            )}
            <label>
              {t(file.memoryId ? 'experienceBody' : 'body')}
              <textarea
                value={doc.body}
                onChange={(e) => editFields(doc.meta, e.target.value)}
              />
            </label>
          </>
        )
      )}
      <Notice>{diagnosis || a.error}</Notice>
      {conflict && (
        <section className="rt-conflict" role="alert">
          <h4>{t('conflict')}</h4>
          <div className="rt-diff">
            <div>
              {t('disk')}
              <pre>{conflict.current ? readable(conflict.current.text) : t('deleted')}</pre>
            </div>
            <div>
              {t('mine')}
              <pre>{readable(text)}</pre>
            </div>
          </div>
          <button
            onClick={() => {
              setBase(conflict.current)
              write(conflict.current?.text ?? template)
              setConflict(undefined)
            }}
          >
            {t('useDisk')}
          </button>
          <button
            onClick={() => {
              setBase(conflict.current)
              setConflict(undefined)
            }}
          >
            {t('merge')}
          </button>
        </section>
      )}
      <footer>
        <small>{t(saved ? 'saved' : dirty ? 'savedDirty' : 'editNext')}</small>
        {cancel && <Button size="sm" variant="outline" disabled={a.busy} onClick={() => {
          buffers?.delete(path)
          cancel()
        }}>{t('cancel')}</Button>}
        <button
          className="rt-primary"
          disabled={a.busy || !dirty || !!diagnosis || !!conflict}
          onClick={() => save()}
        >
          {t('save')}
        </button>
      </footer>
    </div>
  )
}
