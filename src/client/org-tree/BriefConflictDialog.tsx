import { Modal, Notice, useUi } from '../ui.js'
import type { Brief, BriefMove } from './model.js'

export function BriefConflictDialog({ move, briefs, name, blocked, warning, cancel, choose }: {
  move: BriefMove
  briefs: readonly Brief[]
  name: string
  blocked: boolean
  warning?: string
  cancel(): void
  choose(mode: NonNullable<BriefMove['mode']>): void
}) {
  const { t } = useUi()
  const source = briefs.find(b => !b.archived && b.briefId === move.id)
  const target = briefs.find(b => !b.archived && b.ownerSeatId === move.target)
  return <Modal title={t('orgTreeBriefConflictTitle')} close={cancel}>
    <p>{t('orgTreeBriefConflictDesc').replace('{target}', () => name)}</p>
    <strong>{t('orgTreeMergedPreview')}</strong>
    <pre className="rt-brief-merge-preview">{[target?.text, source?.text].filter(Boolean).join('\n\n')}</pre>
    <Notice>{warning}</Notice>
    <footer>
      <button type="button" onClick={cancel}>{t('cancel')}</button>
      {(['replace', 'merge'] as const).map(mode => (
        <button type="button" disabled={blocked || !source || !target} key={mode} onClick={() => choose(mode)}>
          {t(mode === 'merge' ? 'orgTreeBriefMerge' : 'orgTreeBriefReplace')}
        </button>
      ))}
    </footer>
  </Modal>
}
