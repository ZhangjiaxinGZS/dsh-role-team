import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useEffect, useSyncExternalStore } from 'react'
import { useUi, type Ui } from '../ui.js'

type StatusStore = NonNullable<Ui['sessionStatus']>
const read = new WeakMap<StatusStore, Set<SessionId>>()
const inFlight = new WeakMap<StatusStore, Set<SessionId>>()
const viewing = new WeakMap<StatusStore, Map<SessionId, number>>()
const views = new Set<() => void>()

function storeSet(map: WeakMap<StatusStore, Set<SessionId>>, store: StatusStore) {
  let set = map.get(store)
  if (!set) {
    set = new Set<SessionId>()
    map.set(store, set)
  }
  return set
}

function viewingMap(store: StatusStore) {
  let map = viewing.get(store)
  if (!map) {
    map = new Map<SessionId, number>()
    viewing.set(store, map)
  }
  return map
}

// Embedded team and training panes do not own the host mainView, so the host's
// main-view acknowledger never clears their completionUnread flag on its own.
// Keep an optimistic local receipt AND persist mark(id, false) to the host so
// switching pages or reloading never resurrects stale unread dots.
export function observeCompletions(store: StatusStore) {
  const acknowledged = storeSet(read, store)
  const pending = storeSet(inFlight, store)
  const activeViews = viewingMap(store)
  return store.subscribe(() => {
    const snap = store.getSnapshot()
    for (const id of [...acknowledged]) {
      const state = snap.get(id)
      // A new turn starting always supersedes an earlier read receipt.
      if (state?.running) {
        acknowledged.delete(id)
        continue
      }
      // Once the host confirms completionUnread is cleared (and no mark RPC is
      // still in flight or view active), drop the local receipt so the next
      // genuine completion can alert again.
      if (!state?.completionUnread && !pending.has(id) && !(activeViews.get(id) ?? 0)) {
        acknowledged.delete(id)
      }
    }
  })
}

function activity(
  store: StatusStore | undefined,
  id: string,
  extraWorkingIds?: ReadonlySet<string>,
  backgroundJobIds?: ReadonlySet<string>,
): SeatActivityState {
  const key = id as SessionId
  const value = store?.getSnapshot().get(key)
  if (value?.pendingInteraction?.kind === 'approval') return 'seatApproval'
  if (value?.running) return 'seatWorking'
  if (backgroundJobIds?.has(id)) return 'seatBackgroundJob'
  if (extraWorkingIds?.has(id)) return 'seatWorking'
  if (store && value?.completionUnread && !read.get(store)?.has(key)) return 'seatUnread'
  return 'seatIdle'
}

const emptySubscribe = () => () => {}
const emptySnapshot = () => undefined

export function useActivitySummary(ids: readonly string[], extraWorkingIds?: ReadonlySet<string>) {
  const { sessionStatus } = useUi()
  const store = ids.length ? sessionStatus : undefined
  const snapshot = useSyncExternalStore(store?.subscribe ?? emptySubscribe, store?.getSnapshot ?? emptySnapshot)
  const workingIds: string[] = []
  const approvalIds: string[] = []
  for (const id of ids) {
    const status = snapshot?.get(id as SessionId)
    if (status?.pendingInteraction?.kind === 'approval') approvalIds.push(id)
    else if (status?.running || extraWorkingIds?.has(id)) workingIds.push(id)
  }
  return { working: workingIds.length, approval: approvalIds.length, workingIds, approvalIds }
}

export type SeatActivityState = 'seatApproval' | 'seatWorking' | 'seatBackgroundJob' | 'seatDelegated' | 'seatUnread' | 'seatIdle'

export function useActivity(
  ids: readonly string[],
  leader: string,
  aggregate: boolean,
  options?: {
    hasActiveDelegations?: boolean
    pendingApproval?: boolean
    extraWorkingIds?: ReadonlySet<string>
    backgroundJobIds?: ReadonlySet<string>
  },
): SeatActivityState {
  const { sessionStatus: store } = useUi()
  const hasActiveDelegations = !!options?.hasActiveDelegations
  const pendingApproval = !!options?.pendingApproval
  const extraWorkingIds = options?.extraWorkingIds
  const backgroundJobIds = options?.backgroundJobIds
  return useSyncExternalStore(listener => {
    views.add(listener)
    const stop = store?.subscribe(listener)
    return () => { views.delete(listener); stop?.() }
  }, () => {
    if (pendingApproval) return 'seatApproval'
    let result: SeatActivityState = 'seatIdle'
    for (const id of ids) {
      const state = activity(store, id, extraWorkingIds, backgroundJobIds)
      if (state === 'seatApproval') return state
      if (state === 'seatWorking') result = state
      else if (state === 'seatBackgroundJob' && result !== 'seatWorking') result = state
      if (state === 'seatUnread' && result === 'seatIdle' && !hasActiveDelegations && (!aggregate || id === leader)) {
        result = state
      }
    }
    if (result === 'seatIdle' && hasActiveDelegations) return 'seatDelegated'
    return result
  })
}

export function useReadReceipt(input: string | readonly (string | undefined)[] | undefined) {
  const { sessionStatus: store } = useUi()
  const keyList = Array.isArray(input)
    ? [...new Set(input.filter((v): v is string => typeof v === 'string' && v.length > 0))]
    : input ? [input] : []
  const signature = keyList.join('\0')
  useEffect(() => {
    if (!store || !signature) return
    const keys = signature.split('\0') as SessionId[]
    const activeViews = viewingMap(store)
    for (const key of keys) activeViews.set(key, (activeViews.get(key) ?? 0) + 1)
    let disposed = false
    const persistRead = (key: SessionId) => {
      if (typeof store.mark !== 'function') return
      if (store.readingReady && !store.readingReady.getSnapshot()) return
      const pending = storeSet(inFlight, store)
      if (pending.has(key)) return
      pending.add(key)
      void Promise.resolve(store.mark(key, false))
        .catch(() => {})
        .finally(() => {
          pending.delete(key)
          if (!disposed && store.getSnapshot().get(key)?.completionUnread) {
            // If a newer turn completed while the previous mark was in flight, re-check.
            mark()
          }
        })
    }
    const mark = () => {
      if (disposed || document.hidden || !document.hasFocus()) return
      const snap = store.getSnapshot()
      const seen = storeSet(read, store)
      let changed = false
      for (const key of keys) {
        if (!snap.get(key)?.completionUnread) continue
        if (!seen.has(key)) {
          seen.add(key)
          changed = true
        }
        persistRead(key)
      }
      if (changed) {
        for (const notify of views) notify()
      }
    }
    mark()
    const stop = store.subscribe(mark)
    const stopReady = store.readingReady?.subscribe(mark)
    document.addEventListener('visibilitychange', mark)
    window.addEventListener('focus', mark)
    return () => {
      disposed = true
      stop()
      stopReady?.()
      document.removeEventListener('visibilitychange', mark)
      window.removeEventListener('focus', mark)
      for (const key of keys) {
        const next = (activeViews.get(key) ?? 1) - 1
        if (next <= 0) activeViews.delete(key)
        else activeViews.set(key, next)
      }
    }
  }, [signature, store])
}
