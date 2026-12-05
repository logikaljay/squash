import { createFileRoute, notFound, Outlet } from '@tanstack/react-router'
import { RepoHeader } from '@/components/orgs/repo-header'
import { NavTabs, Page } from '@/components/page'
import { isAppError } from '@/lib/errors'
import { getRepoSummary } from '@/server/fns/orgs'

/**
 * Tabbed layout for one repository: Overview · Settings · Rules. Loads the repo (404 inside the
 * shell when it isn't in one of this team's organisations; removed repos still load, for history).
 *
 * Child routes get `context.org` (from the parent) and `context.repo` (`RepoSummary`: id, name,
 * fullName, private, archived, defaultBranch, watched, removedAt, githubUrl, lastReviewAt).
 * In components: `useRepo()` / `useOrg()` from '@/components/orgs/route-context'.
 * Note `settings` is a static segment of the org, so a repo literally named "settings" is
 * reachable only by its tabs' child paths.
 */
export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/$repoName')({
  beforeLoad: async ({ params }) => {
    try {
      const repo = await getRepoSummary({
        data: { teamSlug: params.teamSlug, orgLogin: params.orgLogin, repoName: params.repoName },
      })
      return { repo }
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  staticData: { crumb: { label: ({ params }) => params.repoName ?? '', mono: true } },
  component: RepoLayout,
})

function RepoLayout() {
  const { teamSlug, orgLogin, repoName } = Route.useParams()
  const params = { teamSlug, orgLogin, repoName }
  return (
    <Page>
      <div className="flex flex-col gap-5">
        <RepoHeader />
        <NavTabs
          label="Repository"
          items={[
            { label: 'Overview', to: '/t/$teamSlug/orgs/$orgLogin/$repoName', params, exact: true },
            { label: 'Settings', to: '/t/$teamSlug/orgs/$orgLogin/$repoName/settings', params },
            { label: 'Rules', to: '/t/$teamSlug/orgs/$orgLogin/$repoName/rules', params },
          ]}
        />
      </div>
      <Outlet />
    </Page>
  )
}
