import { Link } from '@tanstack/react-router'
import { DataTableFrame } from '@/components/data-table'
import { RepoIdentity } from '@/components/identity'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatNumber, formatPercent } from '@/lib/format'
import type { RepoActivity } from '@/server/analytics/queries'
import type { RangeParam } from './format'

/** Most active repositories. A repo name narrows the whole Overview to it. */
export function RepoTable({
  repos,
  teamSlug,
  range,
  more,
}: {
  repos: RepoActivity[]
  teamSlug: string
  range: RangeParam
  more: number
}) {
  const maxRuns = Math.max(1, ...repos.map((r) => r.reviewsRun))
  return (
    <DataTableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Repository</TableHead>
            <TableHead className="text-right">Reviews</TableHead>
            <TableHead className="text-right">Findings</TableHead>
            <TableHead className="text-right">Resolved</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {repos.map((r) => (
            <TableRow key={r.fullName}>
              <TableCell className="max-w-[16rem]">
                <Link
                  to="/t/$teamSlug"
                  params={{ teamSlug }}
                  search={{ range, repo: r.fullName }}
                  className="flex min-w-0 flex-col gap-1.5 hover:underline"
                  title={`Show only ${r.fullName}`}
                >
                  <RepoIdentity owner={r.orgLogin} name={r.name} isPrivate={r.isPrivate} />
                  <span aria-hidden className="block h-1 rounded-full bg-foreground/[0.06]">
                    <span
                      className="block h-full rounded-full bg-chart-1"
                      style={{ width: `${(r.reviewsRun / maxRuns) * 100}%` }}
                    />
                  </span>
                </Link>
              </TableCell>
              <TableCell className="num text-right font-mono text-xs">{formatNumber(r.reviewsRun)}</TableCell>
              <TableCell className="num text-right font-mono text-xs">{formatNumber(r.findingsFound)}</TableCell>
              <TableCell
                className="num text-right font-mono text-xs"
                title={
                  r.mergedFindings
                    ? `${r.mergedResolved} of ${r.mergedFindings} findings on merged PRs`
                    : 'No merged PRs with findings in this period'
                }
              >
                {formatPercent(r.resolutionRate)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {more > 0 ? (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">
          {formatNumber(more)} more {more === 1 ? 'repository' : 'repositories'} with activity
        </p>
      ) : null}
    </DataTableFrame>
  )
}
