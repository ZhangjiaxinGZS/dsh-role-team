import { useEffect, useRef, useState } from 'react'
import { memoriesNeedingMigration } from '../shared/memory-layering.js'
import type { Snapshot } from '../shared/index.js'
import { Notice, useUi, type Ui } from './ui.js'

type Card = Pick<Snapshot['memories'][number]['meta'], 'id' | 'title'>
export type MigrationRole = { id: string; name: string; missing: Card[] }
type Row = MigrationRole & { ids: Set<string>; state: 'waiting' | 'running' | 'done' | 'failed'; error?: string }
type Phase = 'ready' | 'running' | 'verifying' | 'failed' | 'done'
type Status = Awaited<ReturnType<import('../shared/index.js').RoleTeamRpc['listRoles']>>[number]

export function missingCards(snapshot: Snapshot): Card[] {
  return memoriesNeedingMigration(snapshot.memories).map(({ meta: { id, title } }) => ({ id, title }))
}

async function inspect(call: Ui['call'], status: Status): Promise<MigrationRole> {
  if (status.error) throw new Error(status.roleId + ' · ' + status.error.message)
  if (!status.publishedRevision) return { id: status.roleId, name: status.roleId, missing: [] }
  const snapshot = await call('readSnapshot', status.roleId, status.publishedRevision)
  return { id: status.roleId, name: snapshot.role.meta.name, missing: missingCards(snapshot) }
}

function row(role: MigrationRole, previous?: Row): Row {
  const ids = new Set(previous?.ids)
  for (const card of role.missing) ids.add(card.id)
  return { ...role, ids, state: role.missing.length ? 'waiting' : 'done' }
}

function promptFor(cards: Card[], instruction: string) {
  // Stored titles are data, including any native session mentions or slash commands.
  return [instruction, ...cards.map(card => card.id + ' · ' + JSON.stringify(card.title)
    .replaceAll('@[', '@\\u005b').replaceAll('dsh-session:', 'dsh-session\\u003a').replace(/(\s)\//g, '$1\\/'))].join('\n')
}

const pollMs = 1200
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}

// A disconnected RPC must eventually release its worker and expose Retry.
async function bounded<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>, message: string) {
  signal.throwIfAborted()
  const timeout = new AbortController()
  const combined = AbortSignal.any([signal, timeout.signal])
  const timer = setTimeout(() => timeout.abort(new Error(message)), 60_000)
  let stop!: () => void
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(combined.reason)
    combined.addEventListener('abort', stop, { once: true })
  })
  try { return await Promise.race([aborted, operation(combined)]) }
  finally { clearTimeout(timer); combined.removeEventListener('abort', stop) }
}

export function MigrationGate({ initial, enter }: { initial: MigrationRole[]; enter: () => void }) {
  const { call, sendTrainingMessage, waitTrainingSession, t } = useUi()
  const [rows, setRows] = useState(() => initial.map(role => row(role)))
  const [phase, setPhase] = useState<Phase>('ready')
  const [error, setError] = useState('')
  const active = useRef<AbortController>()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
    return () => active.current?.abort()
  }, [])

  async function run() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    const work = new Map(rows.map(r => [r.id, r]))
    const publish = (r: Row) => {
      signal.throwIfAborted()
      work.set(r.id, r)
      setRows([...work.values()])
    }
    const rpc = <T,>(operation: (s: AbortSignal) => Promise<T>, scope = signal) => bounded(scope, operation, t('migrationTimeout'))
    const statusList = (scope = signal) => rpc(() => call('listRoles'), scope)
    setPhase('running')
    setError('')
    async function migrate(initialRow: Row) {
      let current = initialRow
      let lastRevision: number | null | undefined
      async function sync(scope: AbortSignal) {
        const status = (await statusList(scope)).find(s => s.roleId === current.id)
        if (status?.error) throw new Error(status.error.message)
        if (status && lastRevision === status.publishedRevision) return
        const updated = status ? await rpc(() => inspect(call, status), scope) : { ...current, missing: [] }
        scope.throwIfAborted()
        lastRevision = status?.publishedRevision
        current = row(updated, current)
        publish({ ...current, state: current.missing.length ? 'running' : 'done' })
      }

      publish({ ...current, state: 'running', error: undefined })
      try {
        await sync(signal)
        if (!current.missing.length) return
        const { sessionId } = await rpc(() => call('openTraining', { roleId: current.id }))
        for (let attempt = 0; attempt < 2; attempt++) {
          await rpc(s => sendTrainingMessage(sessionId, promptFor(current.missing, t('migrationInstruction')), s))
          const turn = new AbortController()
          const scope = AbortSignal.any([signal, turn.signal])
          async function observeCards() {
            do {
              await pause(pollMs, scope)
              await sync(scope)
            } while (current.missing.length)
            return 'complete' as const
          }
          async function waitForCoach() {
            for (;;) {
              const state = await rpc(s => waitTrainingSession(sessionId, s), scope)
              if (state !== 'running') return state
            }
          }

          const observers = [observeCards(), waitForCoach()] as const
          const state = await Promise.race(observers).finally(async () => {
            turn.abort()
            await Promise.allSettled(observers)
          })
          if (state === 'complete') return
          // Catch a write made between the last progress sample and the host settling.
          await sync(signal)
          if (!current.missing.length) return
          if (state === 'input-required') throw new Error(t('migrationNeedsInput'))
        }
        throw new Error(t('migrationUnfinished'))
      } catch (e) {
        if (!signal.aborted) publish({ ...current, state: 'failed', error: e instanceof Error ? e.message : String(e) })
      }
    }
    try {
      const queue = rows.filter(r => r.missing.length)
      async function worker() {
        for (let item; !signal.aborted && (item = queue.shift());) await migrate(item)
      }
      await Promise.all([worker(), worker()])
      signal.throwIfAborted()
      if ([...work.values()].some(r => r.state === 'failed')) { setPhase('failed'); return }
      setPhase('verifying')
      const verified = new Set<string>()
      for (const status of await statusList()) {
        const fresh = await rpc(() => inspect(call, status))
        verified.add(fresh.id)
        if (work.has(fresh.id) || fresh.missing.length) publish(row(fresh, work.get(fresh.id)))
      }
      for (const r of work.values()) if (!verified.has(r.id)) publish(row({ ...r, missing: [] }, r))
      signal.throwIfAborted()
      const remaining = [...work.values()].some(r => r.missing.length)
      if (remaining) setError(t('migrationFoundMore'))
      setPhase(remaining ? 'failed' : 'done')
    } catch (e) {
      if (!signal.aborted) { setError(e instanceof Error ? e.message : String(e)); setPhase('failed') }
    } finally { active.current = undefined }
  }

  const total = rows.reduce((sum, r) => sum + r.ids.size, 0)
  const count = total - rows.reduce((sum, r) => sum + r.missing.length, 0)
  const percent = total ? Math.floor(count * 100 / total) : 100
  const busy = phase === 'running' || phase === 'verifying'
  const title = phase === 'done' ? 'migrationDone' : phase === 'verifying' ? 'migrationVerifying' : 'migrationTitle'
  return <main className="rt-app rt-gate">
    <section role="dialog" aria-modal="true" aria-labelledby="rt-migration-title">
      <h1 ref={heading} tabIndex={-1} id="rt-migration-title" aria-live="polite">{t(title)}</h1>
      <p>{t('migrationIntro')}</p>
      <div>{t('rolesList')} · {rows.length}　{t('memories')} · {count}/{total} ({percent}%)</div>
      <div className="rt-migration-track" role="progressbar" aria-label={t('memories')}
        aria-valuenow={count} aria-valuemin={0} aria-valuemax={total} data-busy={busy}>
        <span style={{ width: percent + '%' }} />
      </div>
      <ul>{rows.map(r => <li key={r.id} data-state={r.state}>
        <span className="rt-migration-icon" aria-hidden="true">{r.state === 'done' ? '✓' : ''}</span>
        <div><strong>{r.name}</strong> <small>{t(({ waiting: 'migrationWaiting', running: 'migrationRunning', done: 'migrationRoleDone', failed: 'migrationNeedsRetry' } as const)[r.state])}
          {r.state === 'failed' && ' · ' + t('migrationRemaining') + ' ' + r.missing.length}</small>
          <progress value={r.ids.size - r.missing.length} max={r.ids.size} aria-label={r.name}/>
          {r.error && <Notice>{r.error}</Notice>}
        </div><span>{r.ids.size - r.missing.length}/{r.ids.size}</span>
      </li>)}</ul>
      <Notice>{error}</Notice>
      {!busy && <button className="rt-primary" onClick={phase === 'done' ? enter : run}>
        {t(phase === 'done' ? 'migrationEnter' : phase === 'failed' ? 'migrationRetry' : 'migrationStart')}
      </button>}
    </section>
  </main>
}
