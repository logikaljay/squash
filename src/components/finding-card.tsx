import type { ReactNode } from 'react'
import { SquashMark } from '@/components/brand'
import { FindingStatusBadge, SeverityBadge } from '@/components/status'
import type { FindingStatus, Severity } from '@/lib/enums'
import { cn } from '@/lib/utils'

/**
 * One finding, as squash would post it on the PR. Use inside DiffBlock `annotations`, or on its
 * own in lists. `body` is plain text (rendered with line breaks); pass a node for richer content.
 */
export function FindingCard({
  severity,
  title,
  body,
  category,
  location,
  status,
  suggestion,
  actions,
  className,
}: {
  severity: Severity
  title: ReactNode
  body?: ReactNode
  category?: string
  /** `path:line`, shown in mono. */
  location?: string
  status?: FindingStatus
  /** Replacement code, shown as a suggestion block. */
  suggestion?: string
  actions?: ReactNode
  className?: string
}) {
  return (
    <article className={cn('flex flex-col gap-2.5 rounded-lg border bg-card p-3.5 shadow-xs', className)}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <SquashMark className="size-4" />
        <SeverityBadge severity={severity} />
        {category ? <span className="font-mono text-xs text-muted-foreground">{category}</span> : null}
        {status ? <FindingStatusBadge status={status} className="ml-auto" /> : null}
      </header>
      <h3 className="font-medium text-pretty">{title}</h3>
      {location ? <div className="-mt-1.5 truncate font-mono text-xs text-muted-foreground">{location}</div> : null}
      {body ? <div className="text-pretty whitespace-pre-line text-muted-foreground">{body}</div> : null}
      {suggestion ? (
        <div className="overflow-hidden rounded-md border">
          <div className="border-b bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground">Suggested change</div>
          <pre className="overflow-x-auto bg-diff-add px-2.5 py-1.5 text-[0.8125rem] leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">
            <code>{suggestion}</code>
          </pre>
        </div>
      ) : null}
      {actions ? <footer className="flex items-center gap-2 pt-0.5">{actions}</footer> : null}
    </article>
  )
}
