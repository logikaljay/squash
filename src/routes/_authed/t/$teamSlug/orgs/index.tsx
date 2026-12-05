import { createFileRoute, Link, notFound, useRouter } from '@tanstack/react-router'
import { PlugIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { EmptyState } from '@/components/empty-state'
import {
  AppPermissions,
  ClaimInstallationCard,
  ConnectOrgButton,
  INSTALL_ERRORS,
  type InstallOutcome,
  InstallOutcomeAlert,
  UnlinkedInstallations,
  useUnlinkedInstallations,
} from '@/components/orgs/connect'
import { OrgsTable } from '@/components/orgs/orgs-table'
import { Page, PageHeader, Section } from '@/components/page'
import { useTeam } from '@/hooks/use-team'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { listOrgs } from '@/server/fns/orgs'

// Outcomes the install flow (server/github/install.ts) redirects back with. Read once, shown as a
// banner, then removed from the URL so a reload doesn't repeat them.
const searchSchema = z.object({
  connected: z.string().max(100).optional().catch(undefined),
  pending: z.string().max(20).optional().catch(undefined),
  claim: z.coerce.number().int().positive().optional().catch(undefined),
  error: z.string().max(60).optional().catch(undefined),
})
type OrgsSearch = z.infer<typeof searchSchema>

function outcomeOf(search: OrgsSearch): InstallOutcome | null {
  if (search.error) {
    const known = INSTALL_ERRORS.find((e) => e === search.error)
    return { kind: 'error', error: known ?? 'unknown' }
  }
  if (search.connected) return { kind: 'connected', login: search.connected }
  if (search.pending) return { kind: 'pending' }
  return null
}

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/')({
  validateSearch: searchSchema,
  loader: async ({ params }) => {
    try {
      return await listOrgs({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Organisations', params.teamSlug) }] }),
  component: OrgsPage,
})

function OrgsPage() {
  const orgs = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const { team, can } = useTeam()
  const admin = can('admin')
  const instanceAdmin = Route.useRouteContext().me.instanceAdmin

  // Capture the redirect outcome, then clean the URL.
  const [outcome, setOutcome] = useState<InstallOutcome | null>(() => outcomeOf(search))
  const [claim, setClaim] = useState<number | null>(search.claim ?? null)
  const hasParams = Boolean(search.connected || search.pending || search.error || search.claim)
  useEffect(() => {
    if (!hasParams) return
    const next = outcomeOf(search)
    if (next) setOutcome(next)
    if (search.claim) setClaim(search.claim)
    void navigate({ search: {}, replace: true })
  }, [hasParams, search, navigate])

  const { state: unlinked, reload } = useUnlinkedInstallations(admin)
  const onLinked = () => {
    setClaim(null)
    void reload()
    void router.invalidate()
  }

  return (
    <Page>
      <PageHeader
        title="Organisations"
        description="GitHub organisations and personal accounts connected to this team. squash reviews pull requests in the repositories you watch in them."
        actions={orgs.length > 0 ? <ConnectOrgButton /> : null}
      />

      {outcome || claim ? (
        <div className="flex flex-col gap-3">
          {outcome ? <InstallOutcomeAlert outcome={outcome} onDismiss={() => setOutcome(null)} /> : null}
          {claim ? (
            <ClaimInstallationCard
              installationId={claim}
              unlinked={unlinked}
              onDone={() => setClaim(null)}
              onLinked={onLinked}
            />
          ) : null}
        </div>
      ) : null}

      {orgs.length === 0 ? (
        <Section>
          <EmptyState
            icon={PlugIcon}
            title="Connect your first GitHub organisation"
            description={
              admin
                ? 'Connecting installs the squash GitHub App on an organisation or your personal account. You pick which repositories it can see on GitHub, then which ones it reviews here. Nothing is reviewed until you do.'
                : `No GitHub accounts are connected to ${team.name} yet. A team admin can connect one; until then there’s nothing to review.`
            }
            action={<ConnectOrgButton />}
          />
          <AppPermissions />
        </Section>
      ) : (
        <Section>
          <OrgsTable teamSlug={team.slug} orgs={orgs} />
        </Section>
      )}

      {admin ? <UnlinkedInstallations unlinked={unlinked} exclude={claim ?? undefined} onLinked={onLinked} /> : null}

      {instanceAdmin ? (
        <p className="text-sm text-pretty text-muted-foreground">
          Pull requests not being reviewed, or installs not coming back here?{' '}
          <Link to="/instance/github" className="text-foreground underline underline-offset-4">
            Check the GitHub connection
          </Link>
          , which every team on this server shares.
        </p>
      ) : null}
    </Page>
  )
}
