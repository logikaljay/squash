import { createFileRoute, notFound } from '@tanstack/react-router'
import { ReviewSettingsForm } from '@/components/settings/review-settings-form'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { getSettings } from '@/server/fns/settings'
import type { ScopeSettings } from '@/server/settings/service'

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/_org/settings')({
  staticData: { crumb: { label: 'Settings' } },
  loader: async ({ params }): Promise<ScopeSettings> => {
    try {
      return await getSettings({ data: { teamSlug: params.teamSlug, orgLogin: params.orgLogin } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Settings', params.orgLogin) }] }),
  component: OrgSettingsPage,
})

function OrgSettingsPage() {
  const data = Route.useLoaderData()
  const { teamSlug, orgLogin } = Route.useParams()
  return (
    <ReviewSettingsForm
      data={data}
      target={{ teamSlug, orgLogin }}
      title="Organisation settings"
      description={
        <>
          Override the team defaults for every repository in{' '}
          <span className="font-mono text-foreground">{data.scopeName}</span>. Anything you leave alone follows the
          team.
        </>
      }
    />
  )
}
