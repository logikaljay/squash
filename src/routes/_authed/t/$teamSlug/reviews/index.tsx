import { createFileRoute, Link, notFound, useNavigate } from '@tanstack/react-router'
import { InboxIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { scopeParams, scopeValue } from '@/components/analytics/format'
import { ScopeSelect } from '@/components/analytics/scope-select'
import { DataTablePagination, DataTableToolbar, FilterSelect } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { InlineCode } from '@/components/inline-code'
import { Page, PageHeader } from '@/components/page'
import { ReviewTable } from '@/components/reviews/review-table'
import { Button } from '@/components/ui/button'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { REVIEW_STATUSES, ReviewStatus } from '@/lib/enums'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { listReviews } from '@/server/fns/reviews'

const FINDINGS = ['with', 'without'] as const

const search = z.object({
  q: z.string().max(200).optional().catch(undefined),
  status: z.enum(REVIEW_STATUSES).optional().catch(undefined),
  findings: z.enum(FINDINGS).optional().catch(undefined),
  org: z.string().min(1).max(200).optional().catch(undefined),
  repo: z.string().min(1).max(200).optional().catch(undefined),
  page: z.coerce.number().int().min(1).optional().catch(undefined),
})

export const Route = createFileRoute('/_authed/t/$teamSlug/reviews/')({
  validateSearch: search,
  loaderDeps: ({ search }) => search,
  loader: async ({ params, deps }) => {
    try {
      return await listReviews({ data: { teamSlug: params.teamSlug, ...deps } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Reviews', params.teamSlug) }] }),
  component: ReviewsPage,
})

function ReviewsPage() {
  const data = Route.useLoaderData()
  const s = Route.useSearch()
  const { teamSlug } = Route.useParams()
  const navigate = useNavigate({ from: Route.fullPath })

  // Search box: local while typing, debounced into the URL.
  // `pushed` remembers what we wrote, so only outside changes (back button, Clear) reset the box.
  const [q, setQ] = useState(s.q ?? '')
  const pushed = useRef(s.q)
  const debounced = useDebouncedValue(q, 300)
  useEffect(() => {
    const next = debounced.trim() || undefined
    if (next === pushed.current) return
    pushed.current = next
    void navigate({ search: (prev) => ({ ...prev, q: next, page: undefined }), replace: true })
  }, [debounced, navigate])
  useEffect(() => {
    if (s.q !== pushed.current) {
      pushed.current = s.q
      setQ(s.q ?? '')
    }
  }, [s.q])

  const filtered = !!(s.q || s.status || s.findings || data.filters.org || data.filters.repo)
  const set = (patch: Partial<z.infer<typeof search>>) =>
    navigate({ search: (prev) => ({ ...prev, ...patch, page: undefined }) })

  if (data.total === 0 && !filtered) {
    return (
      <Page>
        <PageHeader title="Reviews" description="Every review squash has run for this team, newest first." />
        <EmptyState
          icon={InboxIcon}
          title="No reviews yet"
          description={
            <InlineCode text="squash reviews pull requests in watched repositories when they open or get new commits, or when someone comments `@squash review`. Until then, the inbox is spotless." />
          }
          action={
            <Button asChild variant="outline">
              <Link to="/t/$teamSlug" params={{ teamSlug }}>
                See what’s left to set up
              </Link>
            </Button>
          }
        />
      </Page>
    )
  }

  return (
    <Page>
      <PageHeader title="Reviews" description="Every review squash has run for this team, newest first." />
      <div className="flex flex-col gap-3">
        <DataTableToolbar
          search={{
            value: q,
            onChange: setQ,
            placeholder: 'Search PRs, repos, authors',
            label: 'Search by title, repository, author or #number',
          }}
        >
          <ScopeSelect value={scopeValue(data.filters)} options={data.options} onChange={(v) => set(scopeParams(v))} />
          <FilterSelect
            label="Status"
            value={s.status ?? 'all'}
            onChange={(v) => set({ status: v === 'all' ? undefined : v })}
            allLabel="All statuses"
            options={REVIEW_STATUSES.map((v) => ({ value: v, label: ReviewStatus.label(v) }))}
          />
          <FilterSelect
            label="Findings"
            value={s.findings ?? 'all'}
            onChange={(v) => set({ findings: v === 'all' ? undefined : v })}
            allLabel="With or without findings"
            options={[
              { value: 'with', label: 'With findings' },
              { value: 'without', label: 'No findings' },
            ]}
          />
          {filtered ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQ('')
                void navigate({ search: {} })
              }}
            >
              Clear filters
            </Button>
          ) : null}
        </DataTableToolbar>
        <ReviewTable items={data.items} teamSlug={teamSlug} empty="No reviews match. Clear the search or a filter." />
        <DataTablePagination
          page={data.page}
          pageSize={data.pageSize}
          total={data.total}
          onPageChange={(page) => navigate({ search: (prev) => ({ ...prev, page: page > 1 ? page : undefined }) })}
        />
      </div>
    </Page>
  )
}
