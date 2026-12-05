import { createFileRoute, notFound } from '@tanstack/react-router'
import { ReviewSettingsForm } from '@/components/settings/review-settings-form'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { getSettings } from '@/server/fns/settings'
import type { ScopeSettings } from '@/server/settings/service'

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/$repoName/settings')({
  staticData: { crumb: { label: 'Settings' } },
  loader: async ({ params }): Promise<ScopeSettings> => {
    try {
      return await getSettings({
        data: { teamSlug: params.teamSlug, orgLogin: params.orgLogin, repoName: params.repoName },
      })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Settings', `${params.orgLogin}/${params.repoName}`) }] }),
  component: RepoSettingsPage,
})

function RepoSettingsPage() {
  const data = Route.useLoaderData()
  const { teamSlug, orgLogin, repoName } = Route.useParams()
  return (
    <ReviewSettingsForm
      data={data}
      target={{ teamSlug, orgLogin, repoName }}
      title="Repository settings"
      description={
        <>
          Override settings for <span className="font-mono text-foreground">{data.scopeName}</span> only. Anything you
          leave alone follows <span className="font-mono text-foreground">{data.org?.login ?? orgLogin}</span> and the
          team.
        </>
      }
    />
  )
}
