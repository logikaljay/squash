import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ArrowRightIcon, ArrowUpRightIcon, CpuIcon, TriangleAlertIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'
import { GitHubIcon } from '@/components/brand'
import { FocusLayout, Step } from '@/components/focus-layout'
import { OrgIdentity } from '@/components/identity'
import { CreateTeamForm } from '@/components/team-form'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { errorMessage, isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { roleAtLeast } from '@/lib/roles'
import { linkInstallation } from '@/server/fns/orgs'
import type { Me } from '@/server/fns/session'
import { getTeamFootprint, type TeamFootprint } from '@/server/fns/teams'

type TeamSummary = Me['teams'][number]

const searchSchema = z.object({
  /** The team being set up (after step 1). */
  team: z.string().optional(),
  /** Set by /api/github/installed when the App was installed on github.com before the user had a team. */
  installation_id: z.coerce.number().int().positive().optional(),
})

type Search = z.infer<typeof searchSchema>

/** The team this page is about: the one in the URL, else (when linking an install) an admin team, else the first. */
function pickTeam(teams: TeamSummary[], search: Search): TeamSummary | undefined {
  const named = teams.find((t) => t.slug === search.team)
  if (named) return named
  if (search.installation_id) return teams.find((t) => roleAtLeast(t.role, 'admin'))
  return teams[0]
}

export const Route = createFileRoute('/_authed/onboarding')({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => search,
  // `loader` before `head` so TanStack infers loaderData.
  loader: async ({ context, deps }): Promise<{ footprint: TeamFootprint | null }> => {
    const team = pickTeam(context.me.teams, deps)
    if (!team) return { footprint: null }
    try {
      return { footprint: await getTeamFootprint({ data: { teamSlug: team.slug } }) }
    } catch {
      // Progress is a nicety; the steps still work without it.
      return { footprint: null }
    }
  },
  head: () => ({ meta: [{ title: pageTitle('Get started') }] }),
  component: Onboarding,
})

function Onboarding() {
  const { me } = Route.useRouteContext()
  const search = Route.useSearch()
  const { footprint } = Route.useLoaderData()
  const navigate = useNavigate()
  const team = pickTeam(me.teams, search)
  const isAdmin = team ? roleAtLeast(team.role, 'admin') : false
  const installationId = search.installation_id
  const claim = useClaim()

  const connected = (footprint?.orgs.length ?? 0) > 0
  const modelReady = Boolean(footprint && footprint.providers > 0 && footprint.hasDefaultModel)
  const steps = { team: Boolean(team), github: connected, model: modelReady }
  const current = !steps.team ? 1 : !steps.github ? 2 : !steps.model ? 3 : 0
  const state = (n: 1 | 2 | 3, done: boolean): 'done' | 'current' | 'upcoming' =>
    done ? 'done' : current === n ? 'current' : 'upcoming'

  async function onCreated(slug: string) {
    if (installationId) {
      const ok = await claim.run(slug, installationId)
      await navigate({
        to: '/onboarding',
        search: ok ? { team: slug } : { team: slug, installation_id: installationId },
        replace: true,
      })
      return
    }
    await navigate({ to: '/onboarding', search: { team: slug }, replace: true })
  }

  return (
    <FocusLayout
      aside={
        team ? (
          <Link to="/t/$teamSlug" params={{ teamSlug: team.slug }} className="text-sm hover:text-foreground">
            {current === 0 ? `Go to ${team.name}` : `Skip to ${team.name}`}
          </Link>
        ) : null
      }
    >
      <div className="flex flex-col gap-3">
        <p className="font-mono text-eyebrow text-muted-foreground">welcome, {me.user.login}</p>
        <h1 className="text-title">
          {current === 0 ? 'Ready for the next pull request' : 'Three steps to your first review'}
        </h1>
        <p className="text-pretty text-muted-foreground">
          {current === 0
            ? 'GitHub is connected and a model is set. squash reviews new pull requests on the repositories you watch.'
            : 'A team holds your GitHub organisations, your models and your settings. Set one up, connect GitHub, and add a model. squash takes it from there on the next pull request.'}
        </p>
      </div>

      {installationId && !team ? (
        <Alert>
          <GitHubIcon />
          <AlertTitle>The squash App is installed on GitHub</AlertTitle>
          <AlertDescription>
            Create a team and the account you installed it on is connected to it straight away.
          </AlertDescription>
        </Alert>
      ) : null}

      <ol className="flex flex-col">
        <Step
          n={1}
          state={state(1, steps.team)}
          title={team ? `Team created: ${team.name}` : 'Create your team'}
          description={team ? undefined : 'You’ll be its owner. Invite people once it exists.'}
        >
          {team ? null : (
            <CreateTeamForm
              autoFocus
              submitLabel={installationId ? 'Create team and connect' : 'Create team'}
              onCreated={onCreated}
            />
          )}
        </Step>

        <Step
          n={2}
          state={team ? state(2, steps.github) : 'upcoming'}
          title={connected ? 'GitHub connected' : 'Connect GitHub'}
          description={
            connected
              ? undefined
              : 'Install the squash GitHub App on an organisation or your personal account, and choose which repositories it can see.'
          }
        >
          {team ? (
            <div className="flex flex-col items-start gap-3">
              {connected && footprint ? (
                <>
                  <div className="flex flex-wrap gap-x-4 gap-y-2">
                    {footprint.orgs.map((o) => (
                      <OrgIdentity key={o.login} login={o.login} avatarUrl={o.avatarUrl} accountType={o.accountType} />
                    ))}
                  </div>
                  <p className="text-muted-foreground">
                    {footprint.watchedRepos === 0 ? (
                      <>
                        Nothing is watched yet: squash only reviews repositories you{' '}
                        <Link
                          to="/t/$teamSlug/orgs"
                          params={{ teamSlug: team.slug }}
                          className="text-foreground underline underline-offset-4"
                        >
                          turn Watch on for
                        </Link>
                        .
                      </>
                    ) : (
                      <>
                        Watching {footprint.watchedRepos} {footprint.watchedRepos === 1 ? 'repository' : 'repositories'}
                        .{' '}
                        <Link
                          to="/t/$teamSlug/orgs"
                          params={{ teamSlug: team.slug }}
                          className="text-foreground underline underline-offset-4"
                        >
                          Manage organisations
                        </Link>
                      </>
                    )}
                  </p>
                </>
              ) : null}

              {installationId && isAdmin ? (
                <ClaimPanel teamSlug={team.slug} teamName={team.name} installationId={installationId} claim={claim} />
              ) : null}

              {!connected && !installationId ? (
                !isAdmin ? (
                  <p className="text-muted-foreground">
                    Connecting GitHub needs an admin of {team.name}. Ask one to do it from Organisations.
                  </p>
                ) : me.githubConfigured ? (
                  <Button asChild>
                    <a href={`/api/github/install?team=${encodeURIComponent(team.slug)}`}>
                      <GitHubIcon data-icon="inline-start" />
                      Connect GitHub
                      <ArrowUpRightIcon data-icon="inline-end" />
                    </a>
                  </Button>
                ) : (
                  <p className="text-muted-foreground">
                    This instance has no GitHub App yet. Whoever runs this server needs to finish{' '}
                    <Link to="/setup" className="text-foreground underline underline-offset-4">
                      setup
                    </Link>{' '}
                    first.
                  </p>
                )
              ) : null}
            </div>
          ) : null}
        </Step>

        <Step
          n={3}
          state={team ? state(3, steps.model) : 'upcoming'}
          title={modelReady ? 'Model added' : 'Add a model'}
          description={
            modelReady
              ? undefined
              : footprint && footprint.providers > 0
                ? 'You’ve added a provider. Pick the default model the team reviews with.'
                : 'squash reviews with your inference. Add an API key, an OpenAI-compatible endpoint, or a Claude or ChatGPT subscription, then pick the default model.'
          }
        >
          {team ? (
            <div className="flex flex-wrap items-center gap-2">
              {!modelReady ? (
                isAdmin ? (
                  <Button variant={current === 3 ? 'default' : 'outline'} asChild>
                    <Link to="/t/$teamSlug/settings/models" params={{ teamSlug: team.slug }}>
                      <CpuIcon data-icon="inline-start" />
                      {footprint && footprint.providers > 0 ? 'Pick a default model' : 'Add a model provider'}
                    </Link>
                  </Button>
                ) : (
                  <p className="text-muted-foreground">Adding a model needs an admin of {team.name}.</p>
                )
              ) : null}
              <Button variant={current === 0 ? 'default' : 'ghost'} asChild>
                <Link to="/t/$teamSlug" params={{ teamSlug: team.slug }}>
                  Go to {team.name}
                  <ArrowRightIcon data-icon="inline-end" />
                </Link>
              </Button>
            </div>
          ) : null}
        </Step>
      </ol>
    </FocusLayout>
  )
}

type ClaimError = { kind: 'reauth' | 'not_visible' | 'elsewhere' | 'other'; message: string }

/**
 * Link an installation to a team; keeps the error so the page can explain it. A missing/expired
 * GitHub token comes back as `{ ok: false, error: 'reauth' }` (not UNAUTHENTICATED, which `useAction`
 * reserves for a squash session that really ended).
 */
function useClaim() {
  const [error, setError] = useState<ClaimError | null>(null)
  const action = useAction(linkInstallation, {
    onError: (e) => {
      if (isAppError(e, 'NOT_FOUND')) setError({ kind: 'not_visible', message: errorMessage(e) })
      else if (isAppError(e, 'CONFLICT')) setError({ kind: 'elsewhere', message: errorMessage(e) })
      else setError({ kind: 'other', message: errorMessage(e) })
    },
  })

  async function run(teamSlug: string, installationId: number): Promise<boolean> {
    setError(null)
    const r = await action.run({ data: { teamSlug, installationId } })
    if (!r) return false
    if (!r.ok) {
      setError({ kind: 'reauth', message: 'Sign in with GitHub again to continue.' })
      return false
    }
    toast.success(`${r.accountLogin} connected`)
    return true
  }

  return { run, pending: action.pending, error }
}

function ClaimPanel({
  teamSlug,
  teamName,
  installationId,
  claim,
}: {
  teamSlug: string
  teamName: string
  installationId: number
  claim: ReturnType<typeof useClaim>
}) {
  const navigate = useNavigate()
  const here = `/onboarding?team=${encodeURIComponent(teamSlug)}&installation_id=${installationId}`
  const e = claim.error

  async function connect() {
    if (await claim.run(teamSlug, installationId)) {
      await navigate({ to: '/onboarding', search: { team: teamSlug }, replace: true })
    }
  }

  return (
    <div className="flex w-full flex-col items-start gap-3">
      {e ? (
        <Alert>
          <TriangleAlertIcon className="text-warning" />
          <AlertTitle>
            {e.kind === 'reauth'
              ? 'Sign in with GitHub again to finish'
              : e.kind === 'not_visible'
                ? 'Your GitHub account can’t see that installation'
                : e.kind === 'elsewhere'
                  ? 'Already connected to another team'
                  : 'GitHub didn’t answer'}
          </AlertTitle>
          <AlertDescription>
            {e.kind === 'reauth'
              ? 'squash checks with GitHub that you can see the installation before connecting it, and needs a fresh sign-in to ask.'
              : e.kind === 'not_visible'
                ? 'It may have been uninstalled, or installed by someone whose installations you can’t see. Install the App again from here instead.'
                : e.kind === 'elsewhere'
                  ? 'That GitHub account is already connected to another team on this instance. Ask that team’s admin to disconnect it first.'
                  : `${e.message} Try again in a moment.`}
          </AlertDescription>
        </Alert>
      ) : (
        <p className="text-muted-foreground">
          You installed the App on GitHub (installation <span className="num font-mono">{installationId}</span>).
          Connect it to {teamName} to see its repositories.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {e?.kind === 'reauth' ? (
          <Button asChild>
            <a href={`/api/auth/github?redirect=${encodeURIComponent(here)}`}>
              <GitHubIcon data-icon="inline-start" />
              Sign in with GitHub
            </a>
          </Button>
        ) : e?.kind === 'not_visible' ? (
          <Button asChild>
            <a href={`/api/github/install?team=${encodeURIComponent(teamSlug)}`}>
              <GitHubIcon data-icon="inline-start" />
              Connect GitHub
              <ArrowUpRightIcon data-icon="inline-end" />
            </a>
          </Button>
        ) : e?.kind === 'elsewhere' ? null : (
          <Button onClick={connect} disabled={claim.pending}>
            {claim.pending ? <Spinner data-icon="inline-start" /> : <GitHubIcon data-icon="inline-start" />}
            {e ? 'Try again' : `Connect to ${teamName}`}
          </Button>
        )}
        {e ? (
          <Button variant="ghost" asChild>
            <Link to="/onboarding" search={{ team: teamSlug }} replace>
              Skip this
            </Link>
          </Button>
        ) : null}
      </div>
    </div>
  )
}
