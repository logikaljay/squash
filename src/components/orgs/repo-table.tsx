import { Link } from '@tanstack/react-router'
import { ArchiveIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { DataTableFrame, TableEmptyRow } from '@/components/data-table'
import { RepoIdentity } from '@/components/identity'
import { RelativeTime } from '@/components/relative-time'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { OrgSummary, RepoSummary } from '@/server/orgs/service'

export interface WatchState {
  watched: (repo: RepoSummary) => boolean
  set: (repoId: string, watched: boolean) => void
}

/**
 * The repositories of one account with a Watch switch per row. Admins also get row checkboxes
 * (`selection`); members see the switches disabled with the reason on hover.
 */
export function RepoTable({
  teamSlug,
  org,
  repos,
  watch,
  canEdit,
  selection,
  onSelectionChange,
  empty,
}: {
  teamSlug: string
  org: OrgSummary
  repos: RepoSummary[]
  watch: WatchState
  canEdit: boolean
  selection: ReadonlySet<string>
  onSelectionChange: (next: Set<string>) => void
  /** Text for the empty row (no matches). */
  empty: ReactNode
}) {
  const selectable = canEdit
  const allSelected = repos.length > 0 && repos.every((r) => selection.has(r.id))
  const someSelected = !allSelected && repos.some((r) => selection.has(r.id))
  const cols = selectable ? 4 : 3

  function toggleRow(id: string, on: boolean) {
    const next = new Set(selection)
    if (on) next.add(id)
    else next.delete(id)
    onSelectionChange(next)
  }

  return (
    <DataTableFrame>
      <Table className="table-fixed">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            {selectable ? (
              <TableHead className="w-10">
                <Checkbox
                  aria-label="Select all repositories on this page"
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(v) => onSelectionChange(v === true ? new Set(repos.map((r) => r.id)) : new Set())}
                  disabled={repos.length === 0}
                />
              </TableHead>
            ) : null}
            <TableHead>Repository</TableHead>
            <TableHead className="hidden w-40 sm:table-cell">Last review</TableHead>
            <TableHead className="w-24 text-right">Watch</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {repos.length === 0 ? (
            <TableEmptyRow colSpan={cols}>{empty}</TableEmptyRow>
          ) : (
            repos.map((repo) => {
              const on = watch.watched(repo)
              const reason = !canEdit
                ? 'Only team admins can change which repositories are watched.'
                : org.status === 'removed' && !on
                  ? `The squash App was uninstalled from ${org.login}.`
                  : null
              return (
                <TableRow key={repo.id} data-state={selection.has(repo.id) ? 'selected' : undefined}>
                  {selectable ? (
                    <TableCell>
                      <Checkbox
                        aria-label={`Select ${repo.name}`}
                        checked={selection.has(repo.id)}
                        onCheckedChange={(v) => toggleRow(repo.id, v === true)}
                      />
                    </TableCell>
                  ) : null}
                  <TableCell className="py-2.5">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <Link
                          to="/t/$teamSlug/orgs/$orgLogin/$repoName"
                          params={{ teamSlug, orgLogin: org.login, repoName: repo.name }}
                          className="min-w-0 hover:underline hover:underline-offset-4"
                        >
                          <RepoIdentity owner={org.login} name={repo.name} isPrivate={repo.private} showOwner={false} />
                        </Link>
                        {repo.archived ? (
                          <Badge variant="outline" className="gap-1 pl-1.5 font-normal text-muted-foreground">
                            <ArchiveIcon data-icon="inline-start" />
                            Archived
                          </Badge>
                        ) : null}
                      </div>
                      <span className="text-xs text-muted-foreground sm:hidden">
                        {repo.lastReviewAt ? (
                          <>
                            Reviewed <RelativeTime date={repo.lastReviewAt} />
                          </>
                        ) : (
                          'Not reviewed yet'
                        )}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground sm:table-cell">
                    {repo.lastReviewAt ? <RelativeTime date={repo.lastReviewAt} /> : <span>—</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <WatchSwitch
                      label={`Watch ${repo.fullName}`}
                      checked={on}
                      onChange={(v) => watch.set(repo.id, v)}
                      disabledReason={reason}
                    />
                  </TableCell>
                </TableRow>
              )
            })
          )}
        </TableBody>
      </Table>
    </DataTableFrame>
  )
}

/** A Watch switch; when it can't be used, it is disabled and says why on hover/focus. */
export function WatchSwitch({
  label,
  checked,
  onChange,
  disabledReason,
  id,
  className,
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
  disabledReason?: string | null
  id?: string
  className?: string
}) {
  const control = (
    <Switch
      id={id}
      aria-label={label}
      checked={checked}
      onCheckedChange={onChange}
      disabled={!!disabledReason}
      className={className}
    />
  )
  if (!disabledReason) return control
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users reach the reason of a disabled control */}
        <span tabIndex={0} className={cn('inline-flex rounded-full')}>
          {control}
        </span>
      </TooltipTrigger>
      <TooltipContent>{disabledReason}</TooltipContent>
    </Tooltip>
  )
}
