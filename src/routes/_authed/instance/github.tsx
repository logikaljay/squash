import { createFileRoute, Link, redirect } from '@tanstack/react-router'
import { ArrowLeftIcon } from 'lucide-react'
import { FocusLayout } from '@/components/focus-layout'
import {
  AdminsSection,
  AppSummary,
  CredentialsSection,
  DeliveriesSection,
  fallbackSettingsUrl,
  GitHubOnlySection,
  HealthSection,
  RemoveSection,
  useConnectionHealth,
  WebhookAddressSection,
  WebhookSecretSection,
} from '@/components/instance/github-connection'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { type ConnectionOverview, getGitHubConnection } from '@/server/fns/github-connection'

/**
 * /instance/github — the instance's connection to GitHub after setup (architecture §6): health,
 * the webhook address, the webhook secret, credentials, removal. Instance admins only; everyone
 * else gets a short explanation (and the server refuses every function anyway).
 */
export const Route = createFileRoute('/_authed/instance/github')({
  loader: async (): Promise<{ overview: ConnectionOverview | null }> => {
    let overview: ConnectionOverview
    try {
      overview = await getGitHubConnection()
    } catch (e) {
      if (isAppError(e, 'FORBIDDEN')) return { overview: null }
      throw e
    }
    if (!overview.configured) throw redirect({ to: '/setup' })
    return { overview }
  },
  head: () => ({ meta: [{ title: pageTitle('GitHub connection') }] }),
  component: GitHubConnectionPage,
})

function GitHubConnectionPage() {
  const { overview } = Route.useLoaderData()
  const { me } = Route.useRouteContext()
  const back = me.teams[0]
  const aside = back ? (
    <Link
      to="/t/$teamSlug"
      params={{ teamSlug: back.slug }}
      className="inline-flex items-center gap-1 text-sm hover:text-foreground"
    >
      <ArrowLeftIcon className="size-3.5" />
      Back to {back.name}
    </Link>
  ) : null

  if (!overview?.configured) {
    return (
      <FocusLayout aside={aside}>
        <div className="flex flex-col gap-3">
          <p className="font-mono text-eyebrow text-muted-foreground">instance</p>
          <h1 className="text-title">GitHub connection</h1>
          <p className="text-pretty text-muted-foreground">
            Only instance admins can manage the GitHub connection. It belongs to the whole server, so owning a team
            isn’t enough. Whoever runs squash can make you one by adding your GitHub login to <code>SQUASH_ADMINS</code>{' '}
            and restarting it.
          </p>
        </div>
      </FocusLayout>
    )
  }
  return <Connected overview={overview} aside={aside} />
}

function Connected({
  overview,
  aside,
}: {
  overview: Extract<ConnectionOverview, { configured: true }>
  aside: React.ReactNode
}) {
  const health = useConnectionHealth()
  const settingsUrl = health.health?.app?.settingsUrl ?? fallbackSettingsUrl(overview)
  return (
    <FocusLayout width="lg" aside={aside}>
      <div className="flex flex-col gap-3">
        <p className="font-mono text-eyebrow text-muted-foreground">instance</p>
        <h1 className="text-title">GitHub connection</h1>
        <p className="text-pretty text-muted-foreground">
          One GitHub App connects squash to GitHub for every team on this server: it signs people in, brings pull
          request events and posts reviews.
        </p>
      </div>
      <AppSummary overview={overview} health={health} settingsUrl={settingsUrl} />
      <WebhookAddressSection overview={overview} health={health} />
      <HealthSection state={health} settingsUrl={settingsUrl} />
      <DeliveriesSection overview={overview} health={health} />
      <WebhookSecretSection overview={overview} health={health} />
      <GitHubOnlySection overview={overview} settingsUrl={settingsUrl} />
      <CredentialsSection overview={overview} health={health} />
      <RemoveSection overview={overview} />
      <AdminsSection overview={overview} />
    </FocusLayout>
  )
}
