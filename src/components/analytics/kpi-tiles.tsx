import { InfoIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { StatGrid, StatTile } from '@/components/stat-tile'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatNumber, formatPercent, pluralize } from '@/lib/format'
import type { PeriodTotals } from '@/server/analytics/queries'
import { DEFINITIONS } from './definitions'
import { countDelta, deltaTone, rateDelta } from './format'

/** A label with its definition one hover/focus away. */
export function DefinedLabel({ children, definition }: { children: ReactNode; definition: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      {children}
      <Tooltip>
        <TooltipTrigger
          className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground/70 hover:text-foreground"
          aria-label={`What “${typeof children === 'string' ? children : 'this'}” means`}
        >
          <InfoIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent className="max-w-72 text-pretty">{definition}</TooltipContent>
      </Tooltip>
    </span>
  )
}

/** The four numbers the Overview leads with, each against the previous period. */
export function KpiTiles({ current, previous, days }: { current: PeriodTotals; previous: PeriodTotals; days: number }) {
  const vs = `vs previous ${days} days`
  const prs = countDelta(current.prsReviewed, previous.prsReviewed)
  const found = countDelta(current.findingsFound, previous.findingsFound)
  const resolved = countDelta(current.findingsResolved, previous.findingsResolved)
  const rate = rateDelta(current.resolutionRate, previous.resolutionRate)
  return (
    <StatGrid>
      <StatTile
        label={<DefinedLabel definition={DEFINITIONS.prsReviewed}>PRs reviewed</DefinedLabel>}
        value={formatNumber(current.prsReviewed)}
        delta={prs?.text}
        tone={deltaTone(prs, null)}
        hint={prs ? vs : `${pluralize(current.reviewsRun, 'review')} run`}
      />
      <StatTile
        label={<DefinedLabel definition={DEFINITIONS.findingsFound}>Findings</DefinedLabel>}
        value={formatNumber(current.findingsFound)}
        delta={found?.text}
        tone={deltaTone(found, null)}
        hint={found ? vs : undefined}
      />
      <StatTile
        label={<DefinedLabel definition={DEFINITIONS.findingsResolved}>Resolved</DefinedLabel>}
        value={formatNumber(current.findingsResolved)}
        delta={resolved?.text}
        tone={deltaTone(resolved, true)}
        hint={resolved ? vs : undefined}
      />
      <StatTile
        label={<DefinedLabel definition={DEFINITIONS.resolutionRate}>Resolution rate</DefinedLabel>}
        value={formatPercent(current.resolutionRate)}
        delta={rate?.text}
        tone={deltaTone(rate, true)}
        hint={
          current.merged.findings
            ? `of ${formatNumber(current.merged.findings)} on merged PRs`
            : 'No merged PRs with findings'
        }
      />
    </StatGrid>
  )
}
