import { EyeIcon, EyeOffIcon, FolderGit2Icon, RefreshCwIcon, Settings2Icon, XIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTablePagination, DataTableToolbar } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { Section } from '@/components/page'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ViewOnlyNote } from '@/components/view-only'
import { useAction } from '@/hooks/use-action'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useTeam } from '@/hooks/use-team'
import { formatNumber, pluralize } from '@/lib/format'
import { bulkSetRepoWatched, resyncOrg } from '@/server/fns/orgs'
import type { RepoPage } from '@/server/orgs/service'
import { RepoTable } from './repo-table'
import { useOrg } from './route-context'
import { useWatchToggle } from './use-watch'

export interface RepoListSearch {
  q?: string
  filter?: 'watched' | 'unwatched'
  cursor?: string
  page?: number
}

type Bulk = { watched: boolean; scope: 'selected' | 'all' }

/**
 * The org's Repositories tab: search, watched filter, keyset pages, per-row Watch switches,
 * row selection and watch/unwatch all. List state lives in the URL (`search`).
 */
export function RepoList({
  data,
  search,
  pageSize,
  onSearchChange,
}: {
  data: RepoPage
  search: RepoListSearch
  pageSize: number
  onSearchChange: (next: RepoListSearch, opts?: { replace?: boolean }) => void
}) {
  const org = useOrg()
  const { team, can } = useTeam()
  const canEdit = can('admin')
  const watch = useWatchToggle()
  const page = search.cursor ? (search.page ?? 2) : 1

  // ── search box (debounced into the URL) ──
  const urlQ = search.q ?? ''
  const [q, setQ] = useState(urlQ)
  const debouncedQ = useDebouncedValue(q.trim(), 250)
  const lastUrlQ = useRef(urlQ)
  const latest = useRef({ filter: search.filter, onSearchChange })
  latest.current = { filter: search.filter, onSearchChange }
  useEffect(() => {
    // The URL changed under us (back/forward, a link): show what it says.
    if (urlQ !== lastUrlQ.current) {
      lastUrlQ.current = urlQ
      setQ(urlQ)
    }
  }, [urlQ])
  useEffect(() => {
    if (debouncedQ === lastUrlQ.current) return
    lastUrlQ.current = debouncedQ
    latest.current.onSearchChange({ q: debouncedQ || undefined, filter: latest.current.filter })
  }, [debouncedQ])

  // ── keyset paging: remember the cursor that opened each page of this view, for "Previous" ──
  const viewKey = `${search.q ?? ''}|${search.filter ?? ''}`
  const cursors = useRef(new Map<string, Array<string | undefined>>())
  const stack = cursors.current.get(viewKey) ?? []
  stack[page - 1] = search.cursor
  cursors.current.set(viewKey, stack)

  function goToPage(next: number) {
    const base = { q: search.q, filter: search.filter }
    if (next === page + 1 && data.nextCursor) {
      onSearchChange({ ...base, cursor: data.nextCursor, page: next }, { replace: false })
    } else if (next < page && next > 1 && stack[next - 1]) {
      onSearchChange({ ...base, cursor: stack[next - 1], page: next }, { replace: false })
    } else {
      onSearchChange(base, { replace: false })
    }
  }

  // ── selection (this page only; cleared when the page changes) ──
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const pageKey = `${viewKey}|${search.cursor ?? ''}`
  const lastPageKey = useRef(pageKey)
  if (lastPageKey.current !== pageKey) {
    lastPageKey.current = pageKey
    if (selection.size) setSelection(new Set())
  }
  const selectedOnPage = useMemo(() => data.repos.filter((r) => selection.has(r.id)), [data.repos, selection])

  // ── bulk ──
  const [bulk, setBulk] = useState<Bulk | null>(null)
  const bulkAction = useAction(bulkSetRepoWatched)
  async function runBulk(b: Bulk) {
    const result = await bulkAction.run({
      data:
        b.scope === 'selected'
          ? { teamSlug: team.slug, orgLogin: org.login, watched: b.watched, repoIds: selectedOnPage.map((r) => r.id) }
          : { teamSlug: team.slug, orgLogin: org.login, watched: b.watched, all: true, q: search.q || undefined },
    })
    if (!result) return
    setSelection(new Set())
    toast.success(
      result.updated === 0
        ? b.watched
          ? 'Already watched'
          : 'Already unwatched'
        : `${pluralize(result.updated, 'repository', 'repositories')} ${b.watched ? 'watched' : 'unwatched'}`,
    )
  }

  const resync = useAction(resyncOrg, { success: 'Repository sync started' })
  const removed = org.status === 'removed'
  const filtered = Boolean(search.q || search.filter)

  if (org.repoCount === 0 && !filtered) {
    return (
      <Section>
        <EmptyState
          icon={FolderGit2Icon}
          title={removed ? 'No repositories' : 'No repositories yet'}
          description={
            removed
              ? `squash can’t see any repositories in ${org.login} any more.`
              : org.repositorySelection === 'selected'
                ? `squash can only see the repositories it was given access to in ${org.login}, and so far that’s none. Choose some on GitHub; they appear here a few seconds later.`
                : `squash is still fetching the repositories of ${org.login} from GitHub. This usually takes a few seconds.`
          }
          action={
            removed || !canEdit ? null : org.repositorySelection === 'selected' ? (
              <Button variant="outline" asChild>
                <a href={org.installationUrl} target="_blank" rel="noreferrer">
                  <Settings2Icon data-icon="inline-start" />
                  Choose repositories on GitHub
                </a>
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={resync.pending}
                onClick={() => resync.run({ data: { teamSlug: team.slug, orgLogin: org.login } })}
              >
                <RefreshCwIcon data-icon="inline-start" />
                Sync repositories
              </Button>
            )
          }
        />
      </Section>
    )
  }

  const unwatchedCount = org.repoCount - org.watchedCount
  const showWatchAll = canEdit && !removed && search.filter !== 'watched' && (filtered || unwatchedCount > 0)
  const showUnwatchAll = canEdit && search.filter !== 'unwatched' && (filtered || org.watchedCount > 0)

  return (
    <Section>
      <p className="text-pretty text-muted-foreground">
        squash reviews pull requests in watched repositories only.
        {org.repositorySelection === 'selected' && !removed ? (
          <>
            {' '}
            Missing one?{' '}
            <a
              href={org.installationUrl}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4 hover:text-foreground"
            >
              Give squash access to it on GitHub
            </a>
            .
          </>
        ) : null}
      </p>
      <DataTableToolbar
        search={{ value: q, onChange: setQ, placeholder: 'Search repositories', label: 'Search repositories' }}
        actions={
          canEdit && selectedOnPage.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="num text-muted-foreground">{formatNumber(selectedOnPage.length)} selected</span>
              <Button
                size="sm"
                disabled={bulkAction.pending || removed}
                onClick={() => runBulk({ watched: true, scope: 'selected' })}
              >
                <EyeIcon data-icon="inline-start" />
                Watch
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={bulkAction.pending}
                onClick={() => runBulk({ watched: false, scope: 'selected' })}
              >
                <EyeOffIcon data-icon="inline-start" />
                Unwatch
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Clear selection"
                onClick={() => setSelection(new Set())}
              >
                <XIcon />
              </Button>
            </div>
          ) : showWatchAll || showUnwatchAll ? (
            <div className="flex flex-wrap items-center gap-2">
              {showWatchAll ? (
                <Button size="sm" variant="outline" onClick={() => setBulk({ watched: true, scope: 'all' })}>
                  <EyeIcon data-icon="inline-start" />
                  {search.q ? 'Watch all matching' : 'Watch all'}
                </Button>
              ) : null}
              {showUnwatchAll ? (
                <Button size="sm" variant="ghost" onClick={() => setBulk({ watched: false, scope: 'all' })}>
                  {search.q ? 'Unwatch all matching' : 'Unwatch all'}
                </Button>
              ) : null}
            </div>
          ) : null
        }
      >
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={search.filter ?? 'all'}
          onValueChange={(v) =>
            v && onSearchChange({ q: search.q, filter: v === 'all' ? undefined : (v as 'watched' | 'unwatched') })
          }
          aria-label="Show"
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="watched">Watched</ToggleGroupItem>
          <ToggleGroupItem value="unwatched">Not watched</ToggleGroupItem>
        </ToggleGroup>
      </DataTableToolbar>

      {!canEdit ? <ViewOnlyNote>Only team admins can change which repositories are watched.</ViewOnlyNote> : null}

      <RepoTable
        teamSlug={team.slug}
        org={org}
        repos={data.repos}
        watch={watch}
        canEdit={canEdit}
        selection={selection}
        onSelectionChange={setSelection}
        empty={
          search.q ? (
            <>
              No repositories match “{search.q}”.{' '}
              <button
                type="button"
                className="underline underline-offset-4 hover:text-foreground"
                onClick={() => setQ('')}
              >
                Clear the search
              </button>
            </>
          ) : search.filter === 'watched' ? (
            'No watched repositories yet. Turn on Watch for a repository and squash reviews its next pull request.'
          ) : search.filter === 'unwatched' ? (
            'Every repository is watched.'
          ) : (
            'No repositories.'
          )
        }
      />

      <DataTablePagination page={page} pageSize={pageSize} total={data.total} onPageChange={goToPage} />

      {bulk?.scope === 'all' ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setBulk(null)}
          destructive={!bulk.watched}
          title={
            bulk.watched
              ? search.q
                ? `Watch the ${pluralize(data.total, 'repository', 'repositories')} matching “${search.q}”?`
                : `Watch every repository in ${org.login}?`
              : search.q
                ? `Unwatch the ${pluralize(data.total, 'repository', 'repositories')} matching “${search.q}”?`
                : `Unwatch every repository in ${org.login}?`
          }
          description={
            bulk.watched
              ? `squash will review new pull requests in ${
                  search.q
                    ? 'each of them'
                    : `all ${pluralize(unwatchedCount, 'repository', 'repositories')} not watched yet`
                }, using your model and your inference budget. Archived repositories are skipped.`
              : `squash stops reviewing pull requests in ${
                  search.q
                    ? 'each of them'
                    : `all ${pluralize(org.watchedCount, 'watched repository', 'watched repositories')}`
                }. Their review history is kept.`
          }
          confirmLabel={bulk.watched ? 'Watch all' : 'Unwatch all'}
          onConfirm={async () => {
            await runBulk(bulk)
            setBulk(null)
          }}
        />
      ) : null}
    </Section>
  )
}
