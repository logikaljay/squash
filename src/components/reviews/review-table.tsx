import { Link, useNavigate } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { DataTableFrame, TableEmptyRow } from '@/components/data-table'
import { RelativeTime } from '@/components/relative-time'
import { PrStateIcon, ReviewStatusBadge, RiskScore } from '@/components/status'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ReviewMode, ReviewTrigger } from '@/lib/enums'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ReviewListItem } from '@/server/review/queries'
import { FindingsCount } from './findings-count'

/**
 * Review activity as a table. `compact` (Overview) keeps PR, status, findings and when; the full
 * list adds trigger, risk, model and how long it took. The pull request column takes whatever width
 * is left (titles are only cut when the window really is too small); every other column is one
 * fact on one line. The PR title links to the review; the whole row is clickable too.
 *
 * The table shows as much as its own width can hold, not more: columns appear in order of how much
 * they matter as it gets wider (container queries on the frame, so it works the same in a narrow
 * window, beside an open sidebar, or on a phone). Everything hidden is on the review's own page.
 */
const COL = {
  when: 'hidden @md:table-cell',
  findings: 'hidden @lg:table-cell',
  risk: 'hidden @4xl:table-cell',
  trigger: 'hidden @6xl:table-cell',
  model: 'hidden @7xl:table-cell',
  took: 'hidden @[88rem]:table-cell',
} as const

export function ReviewTable({
  items,
  teamSlug,
  compact = false,
  empty,
}: {
  items: ReviewListItem[]
  teamSlug: string
  compact?: boolean
  empty?: ReactNode
}) {
  const navigate = useNavigate()
  const cols = compact ? 4 : 8
  return (
    <DataTableFrame className="@container">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Pull request</TableHead>
            {compact ? null : <TableHead className={COL.trigger}>Trigger</TableHead>}
            <TableHead>Status</TableHead>
            <TableHead className={COL.findings}>Findings</TableHead>
            {compact ? null : (
              <>
                <TableHead className={COL.risk}>Risk</TableHead>
                <TableHead className={COL.model}>Model</TableHead>
                <TableHead className={cn(COL.took, 'text-right')}>Took</TableHead>
              </>
            )}
            <TableHead className={cn(COL.when, 'text-right')}>When</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 ? (
            <TableEmptyRow colSpan={cols}>{empty ?? 'No reviews.'}</TableEmptyRow>
          ) : (
            items.map((r) => (
              <TableRow
                key={r.id}
                className="cursor-pointer"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('a,button')) return
                  void navigate({ to: '/t/$teamSlug/reviews/$reviewId', params: { teamSlug, reviewId: r.id } })
                }}
              >
                {/* w-full + max-w-0: this column absorbs the spare width and truncates only then. */}
                <TableCell className="w-full max-w-0 min-w-56">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <PrStateIcon state={r.pullRequest.state} draft={r.pullRequest.draft} className="mt-0.5" />
                    <div className="flex min-w-0 flex-col">
                      <Link
                        to="/t/$teamSlug/reviews/$reviewId"
                        params={{ teamSlug, reviewId: r.id }}
                        className="truncate font-medium hover:underline"
                        title={r.pullRequest.title}
                      >
                        {r.pullRequest.title}
                      </Link>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {r.repo.name} #{r.pullRequest.number} · {r.pullRequest.authorLogin}
                      </span>
                    </div>
                  </div>
                </TableCell>
                {compact ? null : (
                  <TableCell className={cn(COL.trigger, 'whitespace-nowrap text-muted-foreground')}>
                    {ReviewTrigger.label(r.trigger)}
                    {/* A full review is the norm; only the exception is worth a word. */}
                    {r.mode === 'incremental' ? (
                      <span className="text-xs"> · {ReviewMode.label(r.mode).toLowerCase()}</span>
                    ) : null}
                  </TableCell>
                )}
                <TableCell>
                  <ReviewStatusBadge status={r.status} />
                </TableCell>
                <TableCell className={COL.findings}>
                  <FindingsCount bySeverity={r.bySeverity} completed={r.status === 'completed'} />
                </TableCell>
                {compact ? null : (
                  <>
                    <TableCell className={COL.risk}>
                      <RiskScore score={r.riskScore} />
                    </TableCell>
                    <TableCell className={cn(COL.model, 'max-w-56 truncate font-mono text-xs')} title={r.model ?? ''}>
                      {r.model ?? <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className={cn(COL.took, 'num whitespace-nowrap text-right text-muted-foreground')}>
                      {r.durationMs != null ? formatDuration(r.durationMs) : '—'}
                    </TableCell>
                  </>
                )}
                <TableCell className={cn(COL.when, 'whitespace-nowrap text-right text-muted-foreground')}>
                  <RelativeTime date={r.createdAt} />
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </DataTableFrame>
  )
}
