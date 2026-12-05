import { Link } from '@tanstack/react-router'
import { ArrowRightIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Step } from '@/components/focus-layout'
import { Button } from '@/components/ui/button'
import { useTeam } from '@/hooks/use-team'
import type { TeamReadiness } from '@/server/analytics/readiness'

/**
 * A new team's first minutes: what is left before squash can review anything, in order, each with
 * a link. Done steps tick off; the first open one is "current". Members see the same list but are
 * told who can do the admin-only steps.
 */
export function SetupChecklist({ readiness }: { readiness: TeamReadiness }) {
  const { team, can } = useTeam()
  const admin = can('admin')
  const s = readiness.steps
  const slug = team.slug
  const askAdmin = admin ? null : <p className="text-muted-foreground">An admin of {team.name} can do this.</p>

  const steps: Array<{ done: boolean; title: string; description: ReactNode; action?: ReactNode }> = [
    {
      done: s.orgConnected,
      title: 'Connect a GitHub organisation',
      description: 'Install the squash GitHub App on an organisation or personal account, and pick its repositories.',
      action: (
        <Button asChild size="sm">
          <Link to="/t/$teamSlug/orgs" params={{ teamSlug: slug }}>
            Connect organisation
            <ArrowRightIcon data-icon="inline-end" />
          </Link>
        </Button>
      ),
    },
    {
      done: s.repoWatched,
      title: 'Watch a repository',
      description: 'squash only reviews repositories you watch. Start with one that gets regular pull requests.',
      action: (
        <Button asChild size="sm">
          {readiness.firstOrgLogin ? (
            <Link to="/t/$teamSlug/orgs/$orgLogin" params={{ teamSlug: slug, orgLogin: readiness.firstOrgLogin }}>
              Choose repositories
              <ArrowRightIcon data-icon="inline-end" />
            </Link>
          ) : (
            <Link to="/t/$teamSlug/orgs" params={{ teamSlug: slug }}>
              Choose repositories
              <ArrowRightIcon data-icon="inline-end" />
            </Link>
          )}
        </Button>
      ),
    },
    {
      done: s.providerAdded,
      title: 'Add a model provider',
      description:
        'Bring your own inference: an Anthropic, OpenAI or OpenRouter key, a compatible endpoint, or a Claude or ChatGPT subscription.',
      action: (
        <Button asChild size="sm">
          <Link to="/t/$teamSlug/settings/models" params={{ teamSlug: slug }}>
            Add provider
            <ArrowRightIcon data-icon="inline-end" />
          </Link>
        </Button>
      ),
    },
    {
      done: s.modelChosen,
      title: 'Pick the default model',
      description: 'The model every repository uses unless an organisation or repository overrides it.',
      action: (
        <Button asChild size="sm">
          <Link to="/t/$teamSlug/settings/models" params={{ teamSlug: slug }}>
            Pick a model
            <ArrowRightIcon data-icon="inline-end" />
          </Link>
        </Button>
      ),
    },
    {
      done: s.reviewed,
      title: 'Get your first review',
      description: (
        <>
          Open a pull request in a watched repository, or comment <code>@squash review</code> on an existing one. The
          review lands on the pull request and here.
        </>
      ),
    },
  ]
  const current = steps.findIndex((st) => !st.done)
  const doneCount = steps.filter((st) => st.done).length

  return (
    <section aria-labelledby="setup-title" className="flex flex-col gap-6 rounded-lg border bg-card p-5 md:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex flex-col gap-1">
          <h2 id="setup-title" className="text-heading">
            Set up {team.name}
          </h2>
          <p className="text-pretty text-muted-foreground">
            A few steps before squash can review anything. Numbers appear here after the first review.
          </p>
        </div>
        <span className="num font-mono text-xs text-muted-foreground">
          {doneCount} of {steps.length} done
        </span>
      </div>
      <ol className="flex flex-col">
        {steps.map((st, i) => {
          const state = st.done ? 'done' : i === current ? 'current' : 'upcoming'
          return (
            <Step key={st.title} n={i + 1} title={st.title} description={st.description} state={state}>
              {state === 'current' && st.action ? i < 4 && !admin ? askAdmin : <div>{st.action}</div> : null}
            </Step>
          )
        })}
      </ol>
    </section>
  )
}
