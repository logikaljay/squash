import { createFileRoute, notFound } from '@tanstack/react-router'
import { ReviewSettingsForm } from '@/components/settings/review-settings-form'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { getSettings } from '@/server/fns/settings'
import type { ScopeSettings } from '@/server/settings/service'

export const Route = createFileRoute('/_authed/t/$teamSlug/settings/')({
  loader: async ({ params }): Promise<ScopeSettings> => {
    try {
      return await getSettings({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Settings', params.teamSlug) }] }),
  component: ReviewDefaultsPage,
})

function ReviewDefaultsPage() {
  const data = Route.useLoaderData()
  const { teamSlug } = Route.useParams()
  return (
    <ReviewSettingsForm
      data={data}
      target={{ teamSlug }}
      title="Review defaults"
      description="What squash does on every repository, unless an organisation or repository overrides it."
    />
  )
}
