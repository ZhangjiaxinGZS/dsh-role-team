import { useSyncExternalStore } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { trainingChangeDefinition } from './roles/training-change-events.js'
import { registerTrainingChangeTail } from './roles/TrainingChangeTail.js'
import type {
  ConversationStore,
  ConversationSessionHeaderInjected,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type {
  PermissionSelectProps,
  PermissionSelectInjected,
} from '@deepseek-ai/dsh-client-ui-permission-presets/client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/remote'
import type {} from '@deepseek-ai/dsh-permission-presets/remote'
import { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { LocaleNamespaceMap, SlotComponent, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-settings-controller/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import en from '../../locales/en-US.json' with { type: 'json' }
import zh from '../../locales/zh-CN.json' with { type: 'json' }
import css from './ui.css'
import orgTreeCss from './org-tree/org-tree.css'
import { TYPERT_REMOTE } from '../shared/remote.js'
import { createPluginUpdate } from './plugin-update.js'
import { Client, unwrap, type Labels, type Ui } from './ui.js'
import { WorkspaceSessions } from './workbench/session-cache.js'
import { observeCompletions } from './workbench/activity.js'
import { prefillReviewDraft, registerReviewMentions } from './roles/ReviewMentions.js'
import { registerTeamMentions } from './workbench/TeamMentions.js'
import { registerTeamFileMentions } from './workbench/TeamFileMentions.js'
import { registerTeamTrigger } from './workbench/TeamTrigger.js'
import { registerTeamReportTail } from './workbench/TeamReportTail.js'
import { registerPreviewWorkspace } from './preview.js'
import { registerSidebarTeamFolding, TEAM_MUTATION_METHODS } from './sidebar-folding.js'
import { IconUsersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { App, LibrarySettings } from './App.js'
import { ChildControls, ChildPermission, SessionChat, SessionPreset, type MemberPickerBinding } from './workbench/SessionPane.js'
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.session.row.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: { readonly sessionId: SessionId } }
    'conversation.session.panel.activity.icon': { kind: 'keyed'; scope: 'session'; inline: true }
    'roleTeam.leadPermission': SlotMap['conversation.input.permission']
    'roleTeam.modelLabel': SlotMap['conversation.input.model.label']
    'roleTeam.modelOptions': SlotMap['conversation.input.model.options']
    'roleTeam.modelPane': SlotMap['conversation.input.model.pane']
    'roleTeam.headerActions': SlotMap['conversation.session.header.actions']
    'roleTeam.headerUtilities': SlotMap['conversation.session.header.utilities']
    'roleTeam.sessionPanelActivityIcon': { kind: 'keyed'; scope: 'session'; inline: true }
    'roleTeam.chat': { kind: 'single'; scope: 'session' }
  }
  interface LocaleNamespaceMap {
    roleTeam: Labels
  }
}
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    roleTeam: unknown
  }
}
export const inject = ['remote', 'sessions', 'slots', 'locale']
export async function apply(ctx: Context) {
  await ctx.remote.$mount(TYPERT_REMOTE)
  ctx.inject(['remote.roleTeam'], mount)
}

function mount(ctx: Context) {
  ctx.effect(() => ctx.locale.register('roleTeam', { en: en.ui, zh: zh.ui }))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = css + '\n' + orgTreeCss
    document.head.append(style)
    return () => style.remove()
  })
  const t = ctx.locale.bind('roleTeam')
  const options = { source: 'roleTeam' as const, facets: { conversation: true as const } }
  const presetRemote = () =>
    ctx.get(
      'remote.agentPresets',
    ) as import('@deepseek-ai/dsh-typert-protocol').TypertRemoteNamespaceMap['agentPresets']
  const sessionRemote = () =>
    ctx.get('remote.session') as import('@deepseek-ai/dsh-typert-protocol').TypertRemoteNamespaceMap['session']
  const sharedSessions = new WorkspaceSessions()
  ctx.effect(() => () => sharedSessions.clear())
  let refreshSidebarFolding = () => {}
  const shared: Ui = {
    sessions: sharedSessions,
    cache: new Map<string, unknown>(),
    get supportsFederatedCreation() { return typeof ctx.remote.roleTeam?.createFederatedTeam === 'function' },
    pluginUpdate: createPluginUpdate(ctx),
    get language(): 'zh' | 'en' { return ctx.locale.getLocale().active === 'zh' ? 'zh' : 'en' },
    t,
    presets: {
      async list() {
        const { presets } = unwrap(await presetRemote().list())
        const labels = ctx.locale.bind('settings.agentPreset')
        return presets.map((p) => ({ ...p, label: presetDisplayText(p, labels).name }))
      },
      async select(id, preset) {
        return unwrap(await presetRemote().select(id, preset))
      },
    },
    permissions: {
      async list() {
        const remote = ctx.get('remote.permissionPresets') as
          | import('@deepseek-ai/dsh-typert-protocol').TypertRemoteNamespaceMap['permissionPresets']
          | undefined
        if (!remote) return null
        return unwrap(await remote.catalog())
      },
    },
    prefillTrainingDraft: (binding, draft) => prefillReviewDraft(ctx, binding, draft, t),
    async sendTrainingMessage(sessionId, text, signal) {
      unwrap(await sessionRemote().prompt({
        sessionId: sessionId as SessionId,
        requestId: crypto.getRandomValues(new Uint32Array(4)).join('-') as SessionRequestId,
        mode: 'queue', content: [{ type: 'text', text }],
      }, signal))
    },
    async waitTrainingSession(sessionId, signal) {
      // A wait deadline ends this observation only. The host keeps running the turn.
      const { reason } = unwrap(await sessionRemote().wait({
        sessionId: sessionId as SessionId, timeoutMs: 30_000, maxMessages: 1,
      }, signal))
      return reason === 'timeout' ? 'running' : reason
    },
    retain: (target) => ctx.sessions.retain(target, options),
    sessionList: ctx.sessions.list,
    call: (async (method, ...args) => {
      const input =
        method === 'createFederatedTeam' || method === 'createTeam' || method === 'createTraining' || method === 'openTraining'
          ? [{ ...Object(args[0]), locale: ctx.locale.getLocale().active === 'zh' ? 'zh' : 'en' }]
          : args
      const result = unwrap(await Reflect.apply(ctx.remote.roleTeam[method], ctx.remote.roleTeam, input), t)
      if (TEAM_MUTATION_METHODS.has(method)) refreshSidebarFolding()
      return result
    }) as Ui['call'],
    SessionProvider: ({ children }) => children,
    chat: () => null,
    async pick() {
      const desktop = (globalThis as typeof globalThis & {
        __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> }
      }).__DSH_DIRECTORY_PICKER__
      if (desktop?.pick) return desktop.pick()
      const workspace = ctx.get('uiWorkspace') as { pickDirectory?(): Promise<string | null> } | undefined
      if (workspace?.pickDirectory) return workspace.pickDirectory()
      const remote = ctx.get('remote.directoryPicker') as { pick?(): Promise<RemoteResult<string | null>> } | undefined
      if (remote?.pick) return unwrap(await remote.pick())
    },
  }
  ctx.inject(['inputTriggers', 'uiConversation'], scope => {
    registerTeamMentions(scope, shared.call, t)
    registerTeamFileMentions(scope, shared.call, t)
    registerReviewMentions(scope, shared.call, t)
  })
  // The workspace can outlive the optional status service. Rebind mounted panes
  // when it arrives or unloads, without rerendering Main on every status change.
  let status: Ui['sessionStatus']
  const statusListeners = new Set<() => void>()
  const subscribeStatus = (notify: () => void) => {
    statusListeners.add(notify)
    return () => { statusListeners.delete(notify) }
  }
  ctx.inject(['uiSession', 'uiSession.sessionStatus'], scope => scope.effect(() => {
    status = scope.uiSession.sessionStatus
    const stop = observeCompletions(status)
    for (const notify of statusListeners) notify()
    return () => {
      stop()
      status = undefined
      for (const notify of statusListeners) notify()
    }
  }))
  registerTeamTrigger(ctx, shared.call, t)
  registerTeamReportTail(ctx, shared)
  ctx.inject(['uiConversation'], scope => scope.uiConversation.events.register(trainingChangeDefinition))
  registerTrainingChangeTail(ctx, shared)
  function Main({
    SessionProvider,
    renderSlot,
    t,
  }: PropsRenderSlots<'roleTeam.chat'> & PropsLocale<'roleTeam'>) {
    const sessionStatus = useSyncExternalStore(subscribeStatus, () => status)
    return (
      <Client.Provider
        value={{ ...shared, sessionStatus, t, SessionProvider, chat: () => renderSlot('roleTeam.chat', {}) }}
      >
        <App />
      </Client.Provider>
    )
  }
  ctx.slots.inject('sidebar.session.row.trailing', () =>
    ctx.slots.register(
      { name: 'sidebar.session.row.trailing', id: 'role-team-session-badge', order: 5, locale: 'roleTeam' },
      ({ sessionId, t }) => sessionId.startsWith('rt-root-') ? (
        <span className="rt-session-team-badge" role="img" aria-label={t('reviewTeamPrefix')}>
          <IconUsersOutlineRegular size={14} />
        </span>
      ) : null,
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: 'role-team',
        order: 12,
        locale: 'roleTeam',
        label: () => t('title'),
      },
      ({ size }: PropsRuntime<'sidebar.panellist'>) => (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.3 20.7V3.3H14.3L19.5 8.5V11.3L15.6 15.2L19.7 20.7"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M7.4 6.6H13.5L16 9.1V9.3H14.6L12.9 11V21.5H10.1V11L8.4 9.3H7.4Z"
            fill="currentColor"
          />
        </svg>
      ),
    ),
  )
  shared.preview = registerPreviewWorkspace(ctx, Main, async id => {
    const runs = await shared.call('listTeams', { includeMemberCounts: true })
    return runs.find(run => (run.status === 'active' || run.status === 'archived') &&
      (run.rootSessionId === id || run.memberSessionIds?.includes(id)))?.runId
  })
  refreshSidebarFolding = registerSidebarTeamFolding(ctx, shared.call, t)
  // Share the host's per-session view store and selection action. The host owns its header outlet.
  ctx.slots.inject('roleTeam.chat', () => {
    const slot = 'conversation.session.header'
    let active: StoredEntry | undefined
    let remove: (() => void) | undefined
    const sync = () => {
      const entry = ctx.slots.entriesOfSlot(slot)[0]
      if (entry === active) return
      remove?.()
      remove = undefined
      active = entry
      if (!entry?.store || !entry.inject) return
      remove = ctx.slots.register(
        {
          name: 'roleTeam.chat',
          children: {
            'roleTeam.headerActions': { kind: 'list', scope: 'session' },
            'roleTeam.headerUtilities': { kind: 'list', scope: 'session' },
          },
          store: entry.store as ConversationStore,
          inject: entry.inject as unknown as (
            id: SessionId,
            actions: BoundActions<ConversationStore>,
          ) => ConversationSessionHeaderInjected,
        },
        SessionChat,
      )
    }
    sync()
    const unsubscribe = ctx.slots.subscribe(slot, sync)
    return () => {
      unsubscribe()
      remove?.()
    }
  })
  mirrorSessionSlot(ctx, 'conversation.session.header.actions', 'roleTeam.headerActions')
  mirrorSessionSlot(
    ctx,
    'conversation.session.header.utilities',
    'roleTeam.headerUtilities',
    (entry) => entry.options.id === 'session-panel',
  )
  mirrorSessionSlot(
    ctx,
    'conversation.session.panel.activity.icon',
    'roleTeam.sessionPanelActivityIcon',
  )
  mirrorSessionSlot(ctx, 'conversation.input.model.label', 'roleTeam.modelLabel')
  mirrorSessionSlot(ctx, 'conversation.input.model.options', 'roleTeam.modelOptions')
  mirrorSessionSlot(ctx, 'conversation.input.model.pane', 'roleTeam.modelPane')
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'role-team-member-permission',
        children: { 'roleTeam.leadPermission': { kind: 'single', scope: 'session' } },
      },
      ChildPermission,
    ),
  )
  // Reuse the installed permission picker, including its catalog and risk confirmation.
  // Only this outlet is rendered under the lead session; the rest of the composer stays member-scoped.
  ctx.slots.inject('roleTeam.leadPermission', () => {
    const slot = 'conversation.input.permission'
    let active: StoredEntry | undefined
    let remove: (() => void) | undefined
    const sync = () => {
      const entry = ctx.slots.entriesOfSlot(slot)[0]
      if (entry === active) return
      remove?.()
      remove = undefined
      active = entry
      if (entry?.locale !== 'permission.access' || !entry.inject) return
      remove = ctx.slots.register(
        {
          name: 'roleTeam.leadPermission',
          locale: entry.locale,
          inject: entry.inject as unknown as (id: SessionId) => PermissionSelectInjected,
        },
        entry.component as SlotComponent<PermissionSelectProps>,
      )
    }
    sync()
    const unsubscribe = ctx.slots.subscribe(slot, sync)
    return () => {
      unsubscribe()
      remove?.()
    }
  })
  // The host deliberately disables its root-session select RPC for addressed children.
  // Use its installed picker and shared catalog, but commit through the seat/generation RPC.
  ctx.inject(['modelDirectories'], scope => scope.slots.inject('conversation.input.right', () => {
    const slot = 'conversation.input.model'
    let active: StoredEntry | undefined
    let remove: (() => void) | undefined
    const sync = () => {
      const entry = scope.slots.entriesOfSlot(slot)[0]
      if (entry === active) return
      remove?.()
      remove = undefined
      active = entry
      if (entry?.locale !== 'model' || !entry.inject) return
      const binding: MemberPickerBinding = {
        Picker: entry.component as MemberPickerBinding['Picker'],
        modelFace: entry.inject as unknown as MemberPickerBinding['modelFace'],
        async loadCatalog(leader) {
          const reference = shared.retain(leader)
          try {
            await reference.ready
            return await scope.modelDirectories.directoryFor(leader).load()
          } finally { reference.release() }
        },
        async save(seat, selection) {
          const result = await scope.remote.roleTeam.selectSeatModel({
            seatId: seat.seatId, generation: seat.currentGeneration, selection,
          })
          return result.ok ? { ok: true, value: undefined } : result
        },
      }
      remove = scope.slots.register({
        name: 'conversation.input.right',
        id: 'role-team-member-settings',
        children: {
          'roleTeam.modelLabel': { kind: 'single', scope: 'session', inline: true },
          'roleTeam.modelOptions': { kind: 'list', scope: 'session' },
          'roleTeam.modelPane': { kind: 'keyed', scope: 'session' },
        },
        locale: 'model',
        inject: () => binding,
      }, ChildControls)
    }
    sync()
    const unsubscribe = scope.slots.subscribe(slot, sync)
    return () => { unsubscribe(); remove?.() }
  }))
  ctx.inject(['remote.settings'], (scope) => {
    const settings = scope.get(
      'remote.settings',
    ) as import('@deepseek-ai/dsh-typert-protocol').TypertRemoteNamespaceMap['settings']
    const settingsFace: Ui['settings'] = {
      async read() {
        const view = unwrap(await settings.describe())
        const row = view.namespaces.find((n) => n.ns === 'role-team')
        return { writable: view.writable && !!row, revision: row?.revision ?? 0 }
      },
      async write(path, revision) {
        unwrap(await settings.update('role-team', { roleStoreDir: path }, revision))
      },
    }
    function Settings({ t }: PropsLocale<'roleTeam'>) {
      return (
        <Client.Provider value={{ ...shared, settings: settingsFace, t }}>
          <LibrarySettings />
        </Client.Provider>
      )
    }
    scope.slots.inject('settings.section', () =>
      scope.slots.register(
        { name: 'settings.section', id: 'role-team', locale: 'roleTeam', label: () => t('title') },
        Settings,
      ),
    )
  })
}

// Native owners exclusively declare their outlets. Mirror the live registrations
// into the embedded pane so each contribution receives its actual session and locale.
function mirrorSessionSlot(ctx: Context,
  source: 'conversation.input.model.pane' | 'conversation.session.header.actions' | 'conversation.session.header.utilities' | 'conversation.session.panel.activity.icon' | 'conversation.input.model.label' | 'conversation.input.model.options',
  outlet: 'roleTeam.modelPane' | 'roleTeam.headerActions' | 'roleTeam.headerUtilities' | 'roleTeam.sessionPanelActivityIcon' | 'roleTeam.modelLabel' | 'roleTeam.modelOptions',
  predicate?: (entry: StoredEntry) => boolean,
) {
  ctx.slots.inject(outlet, () => {
    const mounted = new Map<StoredEntry, () => void>()
    const sync = () => {
      const entries = ctx.slots.entriesOfSlot(source).filter(entry => !predicate || predicate(entry))
      for (const [entry, dispose] of mounted) {
        if (entries.includes(entry)) continue
        dispose()
        mounted.delete(entry)
      }
      for (const entry of entries) {
        if (mounted.has(entry)) continue
        const metadata = {
          ...entry.options,
          ...(entry.locale && { locale: entry.locale as keyof LocaleNamespaceMap }),
          ...(entry.store && { store: entry.store }),
          inject: (entry.inject ?? (() => ({}))) as (id: SessionId) => Record<string, unknown>,
        }
        const component = entry.component as SlotComponent<object>
        if (outlet === 'roleTeam.headerActions' && entry.options.id === 'agent-preset') {
          const NativeChip = entry.component as SlotComponent<PropsRuntime<'roleTeam.headerActions'>>
          mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet, id: entry.options.id },
            props => <SessionPreset {...props}><NativeChip {...props} /></SessionPreset>))
        } else if (outlet === 'roleTeam.headerUtilities' && entry.options.id === 'session-panel') {
          const NativeToggle = entry.component as SlotComponent<Record<string, unknown>>
          mounted.set(entry, ctx.slots.register({
            ...metadata,
            name: outlet,
            id: entry.options.id,
            children: {
              'roleTeam.sessionPanelActivityIcon': { kind: 'keyed', scope: 'session', inline: true },
            },
          }, (props: Record<string, unknown> & PropsRenderSlots<'roleTeam.sessionPanelActivityIcon'>) => {
            const ownRenderSlot = props.renderSlot
            const renderSlot = (
              slotName: string,
              ownerProps: Record<string, never>,
              opts?: { entryKey?: string },
            ) => ownRenderSlot(
              slotName === 'conversation.session.panel.activity.icon'
                ? 'roleTeam.sessionPanelActivityIcon'
                : slotName as 'roleTeam.sessionPanelActivityIcon',
              ownerProps,
              opts as { entryKey: string },
            )
            return <NativeToggle {...props} renderSlot={renderSlot} />
          }))
        } else if (outlet === 'roleTeam.modelLabel') {
          mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet }, component))
        } else if (outlet === 'roleTeam.modelPane' || outlet === 'roleTeam.sessionPanelActivityIcon') {
          if (entry.options.key !== undefined)
            mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet, key: entry.options.key }, component))
        } else if (entry.options.id) {
          mounted.set(entry, ctx.slots.register({ ...metadata, name: outlet, id: entry.options.id }, component))
        }
      }
    }
    sync()
    const unsubscribe = ctx.slots.subscribe(source, sync)
    return () => {
      unsubscribe()
      for (const dispose of mounted.values()) dispose()
    }
  })
}
