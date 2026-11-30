import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

const packageName = 'dsh-role-team'

// The manager and its navigation service are optional on older and minimal hosts.
interface Manager {
  listBundles(): Promise<RemoteResult<{ name: string; version?: string; update?: 'registry' | 'git' }[]>>
  listVersions(name: string, options: Record<string, never>): Promise<RemoteResult<
    { status: 'refused' } | { status: 'listed'; versions: {
      version: string; bundle: boolean; incompatible?: unknown; deprecated?: string; prerelease: boolean
    }[] }
  >>
}

export function createPluginUpdate(ctx: Context) {
  const navigation = () => ctx.get('pluginNavigation') as { openBundle(name: string): void } | undefined
  const layout = () => ctx.get('layout') as { selectPanel(id: string): void } | undefined
  const manager = () => ctx.get('remote.pluginManager') as Manager | undefined
  return {
    get canOpenPluginPage() { return !!(navigation()?.openBundle || layout()?.selectPanel) },
    openPluginPage(): boolean {
      const nav = navigation()
      if (nav?.openBundle) { nav.openBundle(packageName); return true }
      const panel = layout()
      if (!panel?.selectPanel) return false
      panel.selectPanel('plugins')
      return true
    },
    async checkNativeUpdate() {
      const remote = manager()
      if (!remote) return
      const bundles = await remote.listBundles()
      if (!bundles.ok) return
      const entry = bundles.value.find(bundle => bundle.name === packageName)
      if (entry?.update === 'git') return { channel: 'git' as const, installed: entry.version }
      if (entry?.update !== 'registry') return
      const answer = await remote.listVersions(packageName, {})
      // DSH lists newer versions newest first. Mirror its updateCandidate filter.
      const candidate = answer.ok && answer.value.status === 'listed'
        ? answer.value.versions.find(v => v.bundle && v.incompatible === undefined && v.deprecated === undefined && !v.prerelease)
        : undefined
      return { channel: 'registry' as const, version: candidate?.version }
    },
    subscribe(refresh: () => void) {
      if (!manager()) return
      const remote = ctx.remote as { $on?(event: string, listener: () => void): () => void }
      try { return remote.$on?.('plugin-manager/changed', refresh) }
      catch { /* Some client transports do not forward events. Periodic checks still run. */ }
    },
  }
}
