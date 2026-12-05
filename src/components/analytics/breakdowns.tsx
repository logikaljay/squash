import { CircleCheckIcon, CircleDotIcon, CircleSlashIcon } from 'lucide-react'
import { SeverityBadge, severityBg } from '@/components/status'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { Severity } from '@/lib/enums'
import { formatNumber, formatPercent } from '@/lib/format'
import { cn } from '@/lib/utils'

// Plain-HTML figures: severity bars and the open/resolved/dismissed split. Every bar has its
// number printed next to it, so nothing depends on colour or hover.

export function SeverityBreakdown({
  rows,
}: {
  rows: Array<{ severity: Severity; total: number; resolved: number; open: number; dismissed: number }>
}) {
  const max = Math.max(1, ...rows.map((r) => r.total))
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((r) => (
        <li key={r.severity} className="grid grid-cols-[5.5rem_minmax(0,1fr)_auto] items-center gap-3">
          <SeverityBadge severity={r.severity} className="justify-self-start" />
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="block h-2 rounded-full bg-foreground/[0.06]"
                role="img"
                aria-label={`${formatNumber(r.total)} ${r.severity}: ${formatNumber(r.resolved)} resolved, ${formatNumber(r.open)} open, ${formatNumber(r.dismissed)} dismissed`}
              >
                <span
                  className={cn('block h-full rounded-full', severityBg(r.severity))}
                  style={{ width: `${(r.total / max) * 100}%`, minWidth: r.total ? 6 : 0 }}
                />
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {formatNumber(r.resolved)} resolved · {formatNumber(r.open)} open · {formatNumber(r.dismissed)} dismissed
            </TooltipContent>
          </Tooltip>
          <span className="num min-w-16 text-right font-mono text-xs">
            {formatNumber(r.total)}
            <span className="text-muted-foreground"> · {r.total ? formatPercent(r.resolved / r.total) : '—'}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

const STATUS = [
  { key: 'resolved', label: 'Resolved', icon: CircleCheckIcon, fill: 'bg-success', text: 'text-success' },
  { key: 'open', label: 'Open', icon: CircleDotIcon, fill: 'bg-warning', text: 'text-warning' },
  {
    key: 'dismissed',
    label: 'Dismissed',
    icon: CircleSlashIcon,
    fill: 'bg-foreground/25',
    text: 'text-muted-foreground',
  },
] as const

/** Thin segmented bar (8px, rounded) + a legend with counts and shares. */
export function StatusSplit({ status }: { status: { open: number; resolved: number; dismissed: number } }) {
  const total = status.open + status.resolved + status.dismissed
  return (
    <div className="flex flex-col gap-3">
      <div
        className="flex h-2 gap-0.5 overflow-hidden rounded-full bg-foreground/[0.06]"
        role="img"
        aria-label={STATUS.map((s) => `${formatNumber(status[s.key])} ${s.label.toLowerCase()}`).join(', ')}
      >
        {total
          ? STATUS.filter((s) => status[s.key] > 0).map((s) => (
              <span key={s.key} className={cn('h-full', s.fill)} style={{ flexGrow: status[s.key] }} />
            ))
          : null}
      </div>
      <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs">
        {STATUS.map((s) => (
          <li key={s.key} className="inline-flex items-center gap-1.5">
            <s.icon className={cn('size-3.5', s.text)} aria-hidden />
            <span className="text-muted-foreground">{s.label}</span>
            <span className="num font-mono">{formatNumber(status[s.key])}</span>
            <span className="num font-mono text-muted-foreground">
              {total ? formatPercent(status[s.key] / total) : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
