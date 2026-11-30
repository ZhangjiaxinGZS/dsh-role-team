import gt from 'semver/functions/gt.js'
import { useEffect, useState } from 'react'
import { CopyButton, Modal, useLoad, useUi } from './ui.js'

export function UpdateNotice() {
  const { call, pluginUpdate, t } = useUi()
  const { data, error, refresh } = useLoad('release-update', async () => {
    if (pluginUpdate?.canOpenPluginPage) {
      const status = await call('checkUpdate', { statusOnly: true })
      if (!status.enabled) return
      const native = await pluginUpdate.checkNativeUpdate().catch(() => undefined)
      if (native?.channel === 'registry') {
        if (!native.version) return
        return { native: true, latestVersion: native.version }
      }
      if (native?.channel === 'git') {
        const release = await call('checkUpdate', {})
        if (release.enabled && release.latestVersion && (native.installed
          ? gt(release.latestVersion, native.installed) : release.hasUpdate)) {
          return { native: true, latestVersion: release.latestVersion }
        }
        return
      }
    }
    const release = await call('checkUpdate', {})
    if (release.enabled && release.hasUpdate) return { native: false, latestVersion: release.latestVersion, release }
  }, 6 * 60 * 60 * 1000)
  useEffect(() => pluginUpdate?.subscribe(refresh), [pluginUpdate, refresh])
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState('')
  const version = data?.latestVersion
  if (error || !version || dismissed === version) return null
  const key = 'dsh-role-team:ignored-release:' + version
  try { if (localStorage.getItem(key)) return null } catch { /* Storage can be disabled. */ }
  const ignore = () => {
    try { localStorage.setItem(key, '1') } catch { /* Dismiss for this mount. */ }
    setDismissed(version)
    setOpen(false)
  }
  const jumpLabel = data.native ? t('updateAvailable') + ' v' + version + ' · ' + t('updateOpenPlugin') : undefined
  const file = `"$PWD/dsh-role-team-${version}.tgz"`
  return <>
    <button type="button" className="rt-update-badge" title={jumpLabel} aria-label={jumpLabel}
      aria-haspopup={data.native ? undefined : 'dialog'} onClick={() => {
        if (!data.native) setOpen(true)
        else if (!pluginUpdate?.openPluginPage()) refresh()
      }}>
      {t('updateAvailable')} v{version}
    </button>
    {open && data.release && <Modal title={t('updateTitle')} close={() => setOpen(false)}>
      <div className="rt-update-details">
        <dl>
          <div><dt>{t('updateCurrent')}</dt><dd>v{data.release.currentVersion}</dd></div>
          <div><dt>{t('updateLatest')}</dt><dd>v{version}</dd></div>
        </dl>
        <a href={data.release.releaseUrl} target="_blank" rel="noreferrer">{t('updateRelease')}</a>
        <p>{t('updateInstructions')}</p>
        {([
          ['Web', 'dsh plugin --profile web'],
          ['Desktop (macOS)', '"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop'],
        ] as const).map(([platform, cli]) => {
          const command = `shasum -a 256 -c SHA256SUMS.txt && ${cli} add ${file}`
          return <section key={platform}>
            <div><strong>{platform}</strong><CopyButton text={command} label={t('updateCopy') + ' · ' + platform} /></div>
            <code>{command}</code>
          </section>
        })}
        {pluginUpdate?.canOpenPluginPage && <button type="button" onClick={() => {
          if (pluginUpdate.openPluginPage()) setOpen(false)
        }}>{t('updatePluginPage')}</button>}
        <button type="button" onClick={ignore}>{t('updateIgnore')}</button>
      </div>
    </Modal>}
  </>
}
