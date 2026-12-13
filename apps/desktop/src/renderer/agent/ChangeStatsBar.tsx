import { useTranslation } from 'react-i18next'
import { CircleCheck } from 'lucide-react'
import { AppIcon } from '@/components/AppIcon'
import { AppTooltip } from '@/components/AppTooltip'
import type { TFunction } from 'i18next'
import type { ChangeClass } from '../../shared/review'
import { changeStatKey, type ChangeStat } from './changeStats'

/** The sign each class figure is shown with, as in a diff stat. */
const CLASS_SIGN: Record<ChangeClass, string> = { added: '+', removed: '−', modified: '~' }

/** How one figure reads: `short` on screen, `full` for its tooltip and for
 *  screen readers, `tone` its colour. */
function figure(stat: ChangeStat, t: TFunction): { short: string; full: string; tone: string } {
  switch (stat.kind) {
    case 'class': return {
      short: `${CLASS_SIGN[stat.class]}${stat.count}`,
      full: t(`changes.stats.${stat.class}`, { count: stat.count }),
      tone: `class-${stat.class}${stat.count === 0 ? ' is-zero' : ''}`,
    }
    case 'confirmed': return {
      short: '',
      full: (stat.otherUnconfirmed ?? 0) > 0
        ? t('changes.stats.confirmed_elsewhere', { count: stat.otherUnconfirmed })
        : t('changes.stats.confirmed', { count: stat.count }),
      tone: 'confirmed',
    }
  }
}

/** The Changes tab's diff stat (`changeStats.ts`), at its toolbar's start:
 *  the figures in a row, each signed and coloured like its range headings'
 *  class, what they count in their tooltips; once every range is confirmed,
 *  that alone, in words. */
export function ChangeStatsBar({ stats }: { stats: readonly ChangeStat[] }) {
  const { t } = useTranslation()
  if (!stats.length) return null
  if (stats[0]!.kind === 'confirmed') {
    const f = figure(stats[0]!, t)
    return <p className="agent-changes-stats" role="status">
      <span className={`agent-changes-stat ${f.tone}`}><AppIcon icon={CircleCheck} size="body" />{f.full}</span>
    </p>
  }
  return <p className="agent-changes-stats">
    <span className="sr-only">{t('changes.stats.label')}</span>
    {stats.map(stat => {
      const f = figure(stat, t)
      return <AppTooltip key={changeStatKey(stat)} label={f.full} render={<span className={`agent-changes-stat ${f.tone}`} />}>
        <span aria-hidden="true">{f.short}</span><span className="sr-only">{f.full}</span>
      </AppTooltip>
    })}
  </p>
}
