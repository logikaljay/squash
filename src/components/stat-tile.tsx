import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/**
 * A row of numbers sharing one frame, divided by hairlines.
 *   <StatGrid><StatTile label="Reviews" value={formatNumber(n)} /> …</StatGrid>
 */
export function StatGrid({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border lg:grid-cols-4 [&>*]:bg-card',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * One number. Format the value yourself (`formatNumber`, `formatPercent`, …) so units stay explicit.
 * `delta` is a short comparison ("+12% vs last 30 days"); `tone` colours it.
 */
export function StatTile({
  label,
  value,
  hint,
  delta,
  tone = 'neutral',
  loading = false,
  className,
}: {
  label: ReactNode
  value: ReactNode
  hint?: ReactNode
  delta?: ReactNode
  tone?: 'neutral' | 'good' | 'bad'
  loading?: boolean
  className?: string
}) {
  // "+12%" and "−3 pts" are numbers (mono); "No change" is words.
  const numeric = typeof delta !== 'string' || /^[+−-]?\d/.test(delta)
  return (
    <div className={cn('flex min-w-0 flex-col gap-2 p-4', className)}>
      <div className="truncate text-muted-foreground">{label}</div>
      {loading ? (
        <Skeleton className="h-8 w-20" />
      ) : (
        <div className="num truncate font-mono text-[1.75rem] leading-8 font-medium tracking-tight">{value}</div>
      )}
      {delta || hint ? (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
          {delta ? (
            <span
              className={cn(
                numeric && 'num font-mono',
                tone === 'good' && 'text-success',
                tone === 'bad' && 'text-destructive',
                tone === 'neutral' && 'text-foreground',
              )}
            >
              {delta}
              {/* The colour says better or worse; say it in words too. */}
              {tone === 'good' ? <span className="sr-only"> (better)</span> : null}
              {tone === 'bad' ? <span className="sr-only"> (worse)</span> : null}
            </span>
          ) : null}
          {hint ? <span className="truncate">{hint}</span> : null}
        </div>
      ) : null}
    </div>
  )
}
