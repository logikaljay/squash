import { createFileRoute, notFound, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { RepoList } from '@/components/orgs/repo-list'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { listRepos } from '@/server/fns/orgs'

const REPO_PAGE_SIZE = 50

const searchSchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  filter: z.enum(['watched', 'unwatched']).optional().catch(undefined),
  /** Keyset cursor of the current page (from the previous page's `nextCursor`). */
  cursor: z.string().max(500).optional().catch(undefined),
  /** 1-based page number, for "51–100 of 4,000". Only meaningful together with `cursor`. */
  page: z.number().int().min(1).optional().catch(undefined),
})

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/_org/')({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => search,
  loader: async ({ params, deps }) => {
    try {
      return await listRepos({
        data: {
          teamSlug: params.teamSlug,
          orgLogin: params.orgLogin,
          q: deps.q || undefined,
          filter: deps.filter ?? 'all',
          cursor: deps.cursor ?? null,
          limit: REPO_PAGE_SIZE,
        },
      })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      if (isAppError(e, 'BAD_REQUEST') && deps.cursor) {
        // A stale or hand-edited cursor: start from the first page of the same view.
        throw redirect({
          to: '/t/$teamSlug/orgs/$orgLogin',
          params: { teamSlug: params.teamSlug, orgLogin: params.orgLogin },
          search: { q: deps.q, filter: deps.filter },
          replace: true,
        })
      }
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle(params.orgLogin, params.teamSlug) }] }),
  component: OrgReposPage,
})

function OrgReposPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <RepoList
      data={data}
      search={search}
      pageSize={REPO_PAGE_SIZE}
      onSearchChange={(next, opts) => navigate({ search: next, replace: opts?.replace ?? true })}
    />
  )
}
