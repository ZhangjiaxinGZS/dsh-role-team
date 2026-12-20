// rc.5 mounts the native right sidebar only for the foreground Conversation.
// Keep the workspace in the center while that Conversation supplies its preview surface.
import { useSyncExternalStore, type ComponentType } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionTarget, WorkspacePreview } from './ui.js'
import { openWorkspaceTeam, rememberRoleWorkspace, wasInRoleWorkspace } from './navigation.js'

const rolePanel = 'role-team' as MainPanelId

type WorkspaceProps = PropsRenderSlots<'roleTeam.chat'> & PropsLocale<'roleTeam'>

export function registerPreviewWorkspace(ctx: Context, Main: ComponentType<WorkspaceProps>,
  teamForRoot?: (sessionId: string) => Promise<string | undefined>): WorkspacePreview {
  const content = document.createElement('div')
  content.className = 'rt-workspace-host'
  content.dataset.dshAdapt = 'off'
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const attached = () => content.isConnected
  type ScrollPosition = { element: Element; top: number; left: number }
  let positions: ScrollPosition[] | undefined
  function rememberScroll() {
    if (positions || !content.isConnected) return
    const snapshot: ScrollPosition[] = []
    const record = (element: Element) => {
      const { scrollTop: top, scrollLeft: left } = element
      if (top || left) snapshot.push({ element, top, left })
    }
    record(content)
    content.querySelectorAll('*').forEach(record)
    positions = snapshot
    // React detaches the old ref and attaches the new one in the same commit.
    // Drop unused offsets if navigation reused the outlet or left the workspace.
    queueMicrotask(() => { if (positions === snapshot) positions = undefined })
  }
  function attach(element: HTMLDivElement | null) {
    if (!element) {
      rememberScroll()
    } else if (element !== content.parentElement) {
      rememberScroll()
      if (
        content.isConnected && element.isConnected && content.ownerDocument === element.ownerDocument &&
        'moveBefore' in element && typeof element.moveBefore === 'function'
      ) {
        element.moveBefore(content, null)
      } else {
        element.append(content)
      }
      for (const { element: scroller, top, left } of positions ?? []) {
        if (scroller.scrollTop !== top || scroller.scrollLeft !== left) {
          scroller.scrollTo({ top, left, behavior: 'instant' })
        }
      }
      positions = undefined
    }
    // A transition between center outlets moves the same portal in this commit.
    // After a genuine departure, unmount the workspace and release its session references.
    queueMicrotask(notify)
  }
  function Center() {
    return <div className="rt-workspace-host" data-dsh-adapt="off" ref={attach} />
  }
  function Workspace(props: WorkspaceProps) {
    return useSyncExternalStore(subscribe, attached) ? createPortal(<Main {...props} />, content) : null
  }
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'role-team-workspace',
        locale: 'roleTeam',
        children: { 'roleTeam.chat': { kind: 'single', scope: 'session' } },
      },
      Workspace,
    ),
  )

  let removeCenter: (() => void) | undefined
  let current: string | undefined
  let navigation: AbortSignal | undefined
  let trackPanel: (() => void) | undefined
  let firstMain = true
  ctx.slots.inject('main', () => {
    const layout = ctx.get('layout')
    const unregister = ctx.slots.register({ name: 'main', key: rolePanel }, Center)
    if (!layout) return unregister
    const panel = () => layout.panelInfo.getSnapshot().activePanelId
    let active = wasInRoleWorkspace()
    // rc.5 restores the native session with "preserve". Select once, after the
    // main key exists, and yield to any user interaction before plugin startup.
    if (firstMain && active && panel() === null && !navigator.userActivation?.hasBeenActive) {
      layout.selectPanel(rolePanel)
    }
    firstMain = false
    trackPanel = () => {
      const selected = panel()
      const next = selected === rolePanel || (selected === null && !!removeCenter)
      if (active !== next) {
        active = next
        rememberRoleWorkspace(next)
      }
    }
    trackPanel()
    // openSession retains the next mainView before releasing the old one and revealing the
    // conversation. Observe the settled selection, including clicks while the panel is already null.
    const list = ctx.get('sessions')?.list
    const candidate = () => {
      if (!list || removeCenter || panel() !== null) return
      return Object.values(list.getSnapshot().byId).find(row =>
        row.id.startsWith('rt-root-') && row.retainedBy.mainView)?.id
    }
    let last: string | undefined, disposed = false, queued = false
    const check = () => {
      if (!teamForRoot || !list || queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (disposed) return
        const id = candidate()
        if (id === last) return
        last = id
        if (!id) return
        void teamForRoot(id).then(runId => {
          if (disposed || !runId || candidate() !== id) return
          openWorkspaceTeam(runId, id)
          layout.selectPanel(rolePanel)
        }).catch(error => ctx.logger.warn('Could not open workspace team: ' + String(error)))
      })
    }
    const unsubscribe = layout.panelInfo.subscribe(() => { trackPanel?.(); check() })
    const offSessions = list?.subscribe(check)
    check()
    return () => {
      disposed = true
      offSessions?.()
      unsubscribe()
      trackPanel = undefined
      unregister()
    }
  })
  function leavePreview() {
    release()
    // Opening an ordinary session from preview keeps activePanelId at null.
    trackPanel?.()
  }
  function release() {
    navigation?.removeEventListener('abort', leavePreview)
    navigation = undefined
    current = undefined
    removeCenter?.()
    removeCenter = undefined
    notify()
  }
  ctx.effect(() => release)
  const sidebar = () => ctx.get('sidebarRight') as
    | {
        isExpanded(): boolean
        toggleExpanded(): void
        openResource?(address: string, options?: { params?: { line?: number } }): void
      }
    | undefined
  type Shortcut = { id: string; keys?: readonly string[]; aria?: string }
  const catalog = (ctx.get('shortcuts') as {
    catalog: { getSnapshot(): readonly Shortcut[]; subscribe(fn: () => void): () => void }
  } | undefined)?.catalog
  let defaultTarget: SessionTarget | undefined

  function activate(target: SessionTarget) {
    const layout = ctx.get('layout')
    const id = typeof target === 'string' ? target : target.childSessionId
    const workspace = ctx.get('uiWorkspace') as { openSession(target: SessionTarget): void } | undefined
    if (!layout || !workspace || !ctx.get('sidebarRight') || current === id) return
    if (!removeCenter && layout.panelInfo.getSnapshot().activePanelId !== rolePanel) return
    // Native click handlers can call openResource synchronously. Commit the native
    // sidebar's session/store before allowing the gesture to reach those handlers.
    rememberScroll()
    flushSync(() => {
      navigation?.removeEventListener('abort', leavePreview)
      removeCenter ??= ctx.slots.register({ name: 'main', key: 'conversation', priority: -10 }, Center)
      try {
        workspace.openSession(target)
        current = id
        navigation = layout.beginNavigation()
        navigation.addEventListener('abort', leavePreview, { once: true })
      } catch (error) {
        leavePreview()
        throw error
      }
    })
    notify()
  }
  function openFile(target: SessionTarget, path: string, line?: number) {
    activate(target)
    const rail = sidebar()
    if (!rail?.openResource) return
    const id = typeof target === 'string' ? target : target.childSessionId
    const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/%3A/gi, ':')
    const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    const address = `dsh-resource://file/session/${encodeSegment(id)}/${normalized.split('/').map(encodeSegment).join('/')}`
    if (line === undefined) rail.openResource(address)
    else rail.openResource(address, { params: { line } })
  }
  return {
    activate,
    openFile,
    setDefault(target) {
      defaultTarget = target
      notify()
      return () => {
        if (defaultTarget === target) {
          defaultTarget = undefined
          notify()
        }
      }
    },
    subscribe(listener) {
      const off = subscribe(listener)
      const offLayout = ctx.get('layout')?.panelInfo.subscribe(listener)
      const offKeys = catalog?.subscribe(listener)
      return () => { off(); offLayout?.(); offKeys?.() }
    },
    state() {
      const rail = sidebar()
      if (!rail || (!current && !defaultTarget)) return 'unavailable'
      return current && rail.isExpanded() ? 'open' : 'closed'
    },
    shortcut() {
      // The native shortcut only targets the foreground native session.
      return current ? catalog?.getSnapshot().find(entry => entry.id === 'sidebar.right.toggle') : undefined
    },
    toggle() {
      const rail = sidebar()
      if (!rail) return
      if (!current && defaultTarget) {
        activate(defaultTarget)
        // Returning to a session can itself restore its already expanded sidebar.
        if (!current || rail.isExpanded()) return
      }
      if (current) rail.toggleExpanded()
    },
    leave(id: string) {
      const layout = ctx.get('layout')
      if (layout && current === id) {
        rememberScroll()
        layout.selectPanel(rolePanel)
      }
    },
  }
}
