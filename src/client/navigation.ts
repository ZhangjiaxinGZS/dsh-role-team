import { useState, useSyncExternalStore } from 'react'

type Navigation = {
  mobileScreen: 'list' | 'team' | 'role'
  page: 'teams' | 'library'
  role: string
  layout: 'columns' | 'focus'
  team: string | null
}

type RoleView = 'chatOnly' | 'splitView' | 'settingsOnly'
const defaults: Navigation = { mobileScreen: 'list', page: 'teams', role: '', team: null, layout: 'columns' }
const memory = new Map<string, string>()

function read(key: string) {
  if (key === 'mobileScreen') return memory.get(key)
  try {
    return localStorage.getItem('dsh.roleTeam.navigation.' + key) ?? memory.get(key)
  } catch {
    return memory.get(key)
  }
}

function remember(key: string, value: string) {
  memory.set(key, value)
  if (key === 'mobileScreen') return
  try {
    localStorage.setItem('dsh.roleTeam.navigation.' + key, value)
  } catch {
    /* The current window still remembers its selection when storage is unavailable. */
  }
}

export function wasInRoleWorkspace() {
  return read('workspace') === 'true'
}

export function rememberRoleWorkspace(active: boolean) {
  remember('workspace', String(active))
}

const navigationListeners = new Set<() => void>()
function subscribeNavigation(listener: () => void) {
  navigationListeners.add(listener)
  return () => { navigationListeners.delete(listener) }
}

export function rememberNavigation<K extends keyof Navigation>(key: K, value: NonNullable<Navigation[K]>) {
  if (key === 'team' && pendingSeat?.runId !== value) pendingSeat = undefined
  remember(key, value)
  for (const listener of navigationListeners) listener()
}

type TeamOpenListener = (runId: string, sessionId?: string) => void
const workspaceTeamListeners = new Set<TeamOpenListener>()
// Sidebar navigation can complete before the workbench mounts or loads the destination roster.
let pendingSeat: { runId: string; sessionId: string } | undefined

export function useWorkspaceSeat(runId: string) {
  return useSyncExternalStore(subscribeNavigation, () => pendingSeat?.runId === runId ? pendingSeat : undefined)
}
export function acknowledgeWorkspaceSeat(request: NonNullable<typeof pendingSeat>) {
  if (pendingSeat !== request) return
  pendingSeat = undefined
  for (const listener of navigationListeners) listener()
}

export function openWorkspaceTeam(runId: string, sessionId?: string) {
  pendingSeat = sessionId ? { runId, sessionId } : undefined
  remember('team', runId)
  remember('mobileScreen', 'team')
  rememberNavigation('page', 'teams')
  for (const listener of workspaceTeamListeners) listener(runId, sessionId)
}

export function onWorkspaceTeamOpen(listener: TeamOpenListener) {
  workspaceTeamListeners.add(listener)
  return () => { workspaceTeamListeners.delete(listener) }
}

export function useNavigation<K extends keyof Navigation>(key: K) {
  const value = useSyncExternalStore(subscribeNavigation, (): Navigation[K] => {
    const saved = read(key)
    if (key === 'layout' && saved !== 'columns' && saved !== 'focus') return defaults[key]
    if (saved !== undefined && (key !== 'page' || saved === 'teams' || saved === 'library')) {
      return saved as Navigation[K]
    }
    return defaults[key]
  })
  return [
    value,
    (next: NonNullable<Navigation[K]>) => {
      rememberNavigation(key, next)
    },
  ] as const
}

export function rememberRoleView(id: string, view: RoleView) {
  remember('roleView.' + id, view)
}

// RoleDetail is keyed by id. Existing installations used one shared view preference.
export function useRoleView(id: string, forceSplit = false) {
  const [view, update] = useState<RoleView>(() => {
    const saved = read('roleView.' + id) ?? read('roleView')
    if (forceSplit && saved === 'settingsOnly') return 'splitView'
    return saved === 'chatOnly' || saved === 'settingsOnly' ? saved : 'splitView'
  })
  return [
    view,
    (next: RoleView) => {
      rememberRoleView(id, next)
      update(next)
    },
  ] as const
}
