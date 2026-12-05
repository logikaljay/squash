import { createFileRoute, notFound } from '@tanstack/react-router'
import { RepoOverview } from '@/components/orgs/repo-overview'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { getEffectiveRepoSettings, getRepo } from '@/server/fns/orgs'

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/$repoName/')({
  loader: async ({ params }) => {
    const data = { teamSlug: params.teamSlug, orgLogin: params.orgLogin, repoName: params.repoName }
    try {
      const [detail, effective] = await Promise.all([getRepo({ data }), getEffectiveRepoSettings({ data })])
      return { detail, effective }
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle(`${params.orgLogin}/${params.repoName}`) }] }),
  component: RepoOverviewPage,
})

function RepoOverviewPage() {
  const { detail, effective } = Route.useLoaderData()
  return <RepoOverview detail={detail} effective={effective} />
}
