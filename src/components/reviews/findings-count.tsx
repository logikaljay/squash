import { SeverityBadge } from '@/components/status'
import { SEVERITIES, type Severity } from '@/lib/enums'
import { cn } from '@/lib/utils'

/** Findings of one review by severity (pips + count), or "None" — zero findings is a good outcome. */
export function FindingsCount({
  bySeverity,
  completed,
  className,
}: {
  bySeverity: Partial<Record<Severity, number>>
  /** Only a completed review can have "none"; anything else shows a dash. */
  completed: boolean
  className?: string
}) {
  const present = SEVERITIES.filter((s) => bySeverity[s])
  if (present.length === 0)
    return <span className={cn('text-muted-foreground', className)}>{completed ? 'None' : '—'}</span>
  return (
    <span className={cn('flex items-center gap-3', className)}>
      {present.map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5">
          <SeverityBadge severity={s} compact />
          <span className="num font-mono text-xs">{bySeverity[s]}</span>
        </span>
      ))}
    </span>
  )
}
