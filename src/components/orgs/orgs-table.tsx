import { Link } from '@tanstack/react-router'
import { ChevronRightIcon } from 'lucide-react'
import { DataTableFrame } from '@/components/data-table'
import { accountAvatarShape, GitHubAvatar } from '@/components/identity'
import { RelativeTime } from '@/components/relative-time'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { OrgSummary } from '@/server/orgs/service'
import { accountTypeLabel, OrgStatusBadge } from './org-status'

/** The team's connected GitHub accounts. Each row opens the account's repositories. */
export function OrgsTable({ teamSlug, orgs }: { teamSlug: string; orgs: OrgSummary[] }) {
  return (
    <DataTableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Account</TableHead>
            <TableHead className="hidden sm:table-cell">Status</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Watched</TableHead>
            <TableHead className="hidden md:table-cell">Connected</TableHead>
            <TableHead className="w-8">
              <span className="sr-only">Open</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orgs.map((org) => (
            <TableRow
              key={org.id}
              className={cn('group relative', org.status === 'removed' && 'text-muted-foreground')}
            >
              <TableCell className="max-w-[16rem] py-3 sm:max-w-[28rem]">
                <Link
                  to="/t/$teamSlug/orgs/$orgLogin"
                  params={{ teamSlug, orgLogin: org.login }}
                  className="flex min-w-0 items-center gap-3 after:absolute after:inset-0 focus-visible:outline-none"
                >
                  <GitHubAvatar
                    login={org.login}
                    src={org.avatarUrl}
                    size="lg"
                    shape={accountAvatarShape(org.accountType)}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-mono font-medium text-foreground">{org.login}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {accountTypeLabel(org.accountType)}
                      {org.repositorySelection === 'selected' ? ' · selected repositories' : ''}
                    </span>
                    <span className="num truncate text-xs text-muted-foreground sm:hidden">
                      {formatNumber(org.watchedCount)} of {formatNumber(org.repoCount)} watched
                    </span>
                    {org.status !== 'active' ? <OrgStatusBadge status={org.status} className="mt-1 sm:hidden" /> : null}
                  </span>
                </Link>
              </TableCell>
              <TableCell className="hidden sm:table-cell">
                <OrgStatusBadge status={org.status} />
              </TableCell>
              <TableCell className="hidden text-right whitespace-nowrap sm:table-cell">
                <span className="num font-mono">
                  <span className="text-foreground">{formatNumber(org.watchedCount)}</span>
                  <span className="text-muted-foreground"> of {formatNumber(org.repoCount)}</span>
                </span>
              </TableCell>
              <TableCell className="hidden text-muted-foreground md:table-cell">
                <RelativeTime date={org.createdAt} />
              </TableCell>
              <TableCell className="pr-3">
                <ChevronRightIcon
                  aria-hidden
                  className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </DataTableFrame>
  )
}
