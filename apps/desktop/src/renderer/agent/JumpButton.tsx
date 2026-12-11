import { useTranslation } from 'react-i18next'
import { SquareArrowOutUpRight } from 'lucide-react'
import { AppIcon } from '@/components/AppIcon'
import { AppTooltip } from '@/components/AppTooltip'
import { useShownTimelineId } from '../state/compositionAnchorStore'
import { useProjectStore } from '../state/projectStore'
import { canJump, jump, type LocateItem } from './locate'

/** The agent view's Jump: moves the playhead to where a review item starts
 *  playing and nothing else — the editor's Locate selects and navigates. Offered
 *  while the item plays in the film; `why` names a reason it has no place at
 *  all. */
export function JumpButton({ item, why = null, onJump }: { item: LocateItem; why?: string | null; onJump?: () => void }) {
  const { t } = useTranslation()
  // Read so a row re-renders when the composition shown or the project moves.
  useShownTimelineId()
  useProjectStore(s => s.summary)
  const can = canJump(item)
  const title = can ? t('agent_panel.jump') : why ?? t('agent_panel.jump_elsewhere')
  return <AppTooltip side="bottom" label={title}>
    <button type="button" aria-label={t('agent_panel.jump')} disabled={!can}
      onClick={() => { onJump?.(); jump(item) }}><AppIcon icon={SquareArrowOutUpRight} size="body" /></button>
  </AppTooltip>
}
