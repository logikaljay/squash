import { CircleArrowRightIcon, CircleCheckIcon, CircleMinusIcon, CircleXIcon, LoaderCircleIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { formatCompact, formatDuration, formatNumber, formatUsd, pluralize } from '@/lib/format'
import { providerLabel } from '@/lib/providers'
import { cn } from '@/lib/utils'
import type { TeamAnalytics } from '@/server/analytics/queries'
import { DEFINITIONS } from './definitions'
import { DefinedLabel } from './kpi-tiles'

function Row({ label, value, className }: { label: ReactNode; value: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-baseline justify-between gap-4 py-1.5', className)}>
      <dt className="min-w-0 text-muted-foreground">{label}</dt>
      <dd className="num shrink-0 text-right font-mono text-xs">{value}</dd>
    </div>
  )
}

/** How reviews ran: outcomes, speed, time to resolution. */
export function RunsPanel({ a }: { a: TeamAnalytics }) {
  const o = a.outcomes
  const items = [
    { label: 'Completed', n: o.completed, icon: CircleCheckIcon, cls: 'text-success' },
    { label: 'Failed', n: o.failed, icon: CircleXIcon, cls: 'text-destructive' },
    { label: 'Skipped', n: o.skipped, icon: CircleMinusIcon, cls: 'text-muted-foreground' },
    { label: 'Superseded by a newer push', n: o.superseded, icon: CircleArrowRightIcon, cls: 'text-muted-foreground' },
    { label: 'Queued or running', n: o.pending, icon: LoaderCircleIcon, cls: 'text-info' },
  ].filter((i) => i.n > 0 || i.label === 'Completed' || i.label === 'Failed')
  return (
    <div className="flex flex-col rounded-lg border bg-card px-4 py-2.5">
      <dl className="flex flex-col divide-y">
        {items.map((i) => (
          <Row
            key={i.label}
            label={
              <span className="inline-flex items-center gap-1.5">
                <i.icon aria-hidden className={cn('size-3.5', i.cls)} />
                {i.label}
              </span>
            }
            value={formatNumber(i.n)}
          />
        ))}
        <Row
          label={<DefinedLabel definition={DEFINITIONS.reviewDuration}>Median review time</DefinedLabel>}
          value={formatDuration(a.medianReviewDurationMs)}
        />
        <Row
          label={<DefinedLabel definition={DEFINITIONS.timeToResolve}>Median time to resolve</DefinedLabel>}
          value={formatDuration(a.current.medianTimeToResolveMs)}
        />
      </dl>
    </div>
  )
}

/** Tokens per model, with cost only where the provider reported one. */
export function UsagePanel({ a }: { a: TeamAnalytics }) {
  const u = a.usage
  return (
    <div className="flex flex-col rounded-lg border bg-card px-4 py-2.5">
      <dl className="flex flex-col divide-y">
        <Row
          label="Tokens"
          value={
            <>
              {formatCompact(u.inputTokens)} <span className="text-muted-foreground">in ·</span>{' '}
              {formatCompact(u.outputTokens)} <span className="text-muted-foreground">out</span>
            </>
          }
        />
        <Row
          label={<DefinedLabel definition={DEFINITIONS.cost}>Reported cost</DefinedLabel>}
          value={
            u.costUsd == null ? (
              <span className="text-muted-foreground">Not reported</span>
            ) : (
              <>
                {formatUsd(u.costUsd)}{' '}
                {u.costReviews < u.tokenReviews ? (
                  <span className="text-muted-foreground">
                    ({u.costReviews} of {pluralize(u.tokenReviews, 'review')})
                  </span>
                ) : null}
              </>
            )
          }
        />
        {u.byModel.slice(0, 4).map((m) => (
          <Row
            key={`${m.providerKind}:${m.model}`}
            label={
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-mono text-xs text-foreground">{m.model ?? 'Unknown model'}</span>
                <span className="text-xs">
                  {m.providerKind ? providerLabel(m.providerKind) : 'Deleted provider'} ·{' '}
                  {pluralize(m.reviews, 'review')}
                </span>
              </span>
            }
            value={
              <>
                {formatCompact(m.inputTokens + m.outputTokens)}
                <span className="text-muted-foreground"> tokens</span>
                {m.costUsd != null ? <span className="block text-muted-foreground">{formatUsd(m.costUsd)}</span> : null}
              </>
            }
          />
        ))}
      </dl>
    </div>
  )
}
