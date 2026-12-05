import { createFileRoute, Link, notFound, useNavigate } from '@tanstack/react-router'
import { ArrowRightIcon, CalendarOffIcon } from 'lucide-react'
import { z } from 'zod'
import { SeverityBreakdown, StatusSplit } from '@/components/analytics/breakdowns'
import { DEFINITIONS } from '@/components/analytics/definitions'
import {
  DEFAULT_RANGE,
  RANGES,
  type RangeParam,
  rangeDays,
  scopeParams,
  scopeValue,
  utcDay,
} from '@/components/analytics/format'
import { KpiTiles } from '@/components/analytics/kpi-tiles'
import { RepoTable } from '@/components/analytics/repo-table'
import { ScopeSelect } from '@/components/analytics/scope-select'
import { SetupChecklist } from '@/components/analytics/setup-checklist'
import { FindingsTrendChart, ReviewsTrendChart } from '@/components/analytics/trend-charts'
import { RunsPanel, UsagePanel } from '@/components/analytics/usage-panel'
import { EmptyState } from '@/components/empty-state'
import { Page, PageHeader, Section } from '@/components/page'
import { ReviewTable } from '@/components/reviews/review-table'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { isAppError } from '@/lib/errors'
import { pageTitle, pluralize } from '@/lib/format'
import { getTeamAnalytics, getTeamReadiness } from '@/server/fns/analytics'
import { listReviews } from '@/server/fns/reviews'

const search = z.object({
  range: z.enum(RANGES).optional().catch(undefined),
  org: z.string().min(1).max(200).optional().catch(undefined),
  repo: z.string().min(1).max(200).optional().catch(undefined),
})

export const Route = createFileRoute('/_authed/t/$teamSlug/')({
  validateSearch: search,
  loaderDeps: ({ search }) => search,
  loader: async ({ params, deps }) => {
    try {
      const teamSlug = params.teamSlug
      const filter = { org: deps.org, repo: deps.repo }
      const [readiness, analytics, recent] = await Promise.all([
        getTeamReadiness({ data: { teamSlug } }),
        getTeamAnalytics({ data: { teamSlug, days: rangeDays(deps.range), ...filter } }),
        listReviews({ data: { teamSlug, ...filter, pageSize: 6 } }),
      ])
      return { readiness, analytics, recent }
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Overview', params.teamSlug) }] }),
  component: OverviewPage,
})

function OverviewPage() {
  const { readiness, analytics: a, recent } = Route.useLoaderData()
  const { teamSlug } = Route.useParams()
  const s = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const range: RangeParam = s.range ?? DEFAULT_RANGE

  // A team that has never completed a review gets the setup checklist, not a grid of zeros.
  if (!readiness.steps.reviewed) {
    return (
      <Page>
        <PageHeader title="Overview" description="How review is going across the team, once squash is reviewing." />
        <SetupChecklist readiness={readiness} />
        {recent.items.length ? (
          <Section title="Reviews so far" description="None has completed yet. Open one to see why.">
            <ReviewTable items={recent.items} teamSlug={teamSlug} compact />
          </Section>
        ) : null}
      </Page>
    )
  }

  const quiet = a.current.reviewsRun === 0 && a.current.findingsFound === 0 && a.current.findingsResolved === 0
  const filtered = a.filters.org || a.filters.repo
  const where = a.filters.repo ?? a.filters.org

  return (
    <Page>
      <PageHeader
        title="Overview"
        description={
          <>
            {where ? (
              <>
                <span className="font-mono text-foreground">{where}</span>,{' '}
              </>
            ) : null}
            {utcDay(a.range.start, true)} to {utcDay(a.range.end - 1, true)}
            <span className="text-muted-foreground/70"> (UTC)</span>
          </>
        }
        actions={
          <>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={range}
              onValueChange={(v) => v && navigate({ search: (prev) => ({ ...prev, range: v as RangeParam }) })}
              aria-label="Time range"
            >
              {RANGES.map((r) => (
                <ToggleGroupItem key={r} value={r} className="num px-3 font-mono text-xs">
                  {r}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <ScopeSelect
              value={scopeValue(a.filters)}
              options={a.options}
              onChange={(v) => navigate({ search: (prev) => ({ ...prev, ...scopeParams(v) }) })}
            />
          </>
        }
      />

      <KpiTiles current={a.current} previous={a.previous} days={a.range.days} />

      {quiet ? (
        <EmptyState
          icon={CalendarOffIcon}
          title={`No reviews in the last ${a.range.days} days`}
          description={
            filtered
              ? 'Nothing happened here in this period. Try a longer range, or all repositories.'
              : 'A quiet stretch: nobody opened or pushed to a pull request in a watched repository. Try a longer range.'
          }
          action={
            range !== '90d' ? (
              <Button asChild variant="outline">
                <Link to="/t/$teamSlug" params={{ teamSlug }} search={{ ...s, range: '90d' }}>
                  Show 90 days
                </Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="grid gap-8 lg:grid-cols-2 [&>*]:min-w-0">
            <Section
              className="*:last:flex-1"
              title="Findings"
              description={`Raised and resolved per ${a.range.bucketMs > 86_400_000 ? 'week' : 'day'}.`}
            >
              <div className="rounded-lg border bg-card p-4 pt-3">
                <FindingsTrendChart series={a.series} />
              </div>
            </Section>
            <Section
              className="*:last:flex-1"
              title="Reviews"
              description={`Runs per ${a.range.bucketMs > 86_400_000 ? 'week' : 'day'}, by outcome.`}
            >
              <div className="rounded-lg border bg-card p-4 pt-3">
                <ReviewsTrendChart series={a.series} />
              </div>
            </Section>
          </div>

          <div className="grid gap-8 lg:grid-cols-2 [&>*]:min-w-0">
            <Section
              className="*:last:flex-1"
              title="By severity"
              description="Findings raised in this period, and the share resolved so far."
            >
              <div className="flex flex-col justify-center gap-8 rounded-lg border bg-card p-4">
                <SeverityBreakdown rows={a.severity} />
                <div className="border-t pt-4">
                  <StatusSplit status={a.status} />
                </div>
              </div>
            </Section>
            <Section
              className="*:last:flex-1"
              title={a.filters.repo ? 'Repository' : 'Most active repositories'}
              description={a.filters.repo ? undefined : 'By reviews run. Pick one to narrow the page to it.'}
            >
              {a.topRepos.length ? (
                <RepoTable
                  repos={a.topRepos}
                  teamSlug={teamSlug}
                  range={range}
                  more={a.activeRepoCount - a.topRepos.length}
                />
              ) : (
                <p className="rounded-lg border bg-card p-4 text-muted-foreground">No repository activity.</p>
              )}
            </Section>
          </div>

          <div className="grid gap-8 lg:grid-cols-2 [&>*]:min-w-0">
            <Section
              className="*:last:flex-1"
              title="Runs"
              description={`${pluralize(a.current.reviewsRun, 'review')} run in this period.`}
            >
              <RunsPanel a={a} />
            </Section>
            <Section
              className="*:last:flex-1"
              title="Usage"
              description="Tokens by model, as the providers reported them."
            >
              <UsagePanel a={a} />
            </Section>
          </div>
        </>
      )}

      <Section
        title="Recent reviews"
        actions={
          <Button asChild variant="ghost" size="sm">
            <Link to="/t/$teamSlug/reviews" params={{ teamSlug }} search={{ org: s.org, repo: s.repo }}>
              All reviews
              <ArrowRightIcon data-icon="inline-end" />
            </Link>
          </Button>
        }
      >
        <ReviewTable items={recent.items} teamSlug={teamSlug} compact empty="No reviews here yet." />
      </Section>

      <footer className="flex max-w-3xl flex-col gap-1.5 border-t pt-4 text-xs text-pretty text-muted-foreground">
        <p>
          <span className="font-medium text-foreground">Resolution rate.</span> {DEFINITIONS.resolutionRate}
        </p>
        <p>
          <span className="font-medium text-foreground">Resolved.</span> {DEFINITIONS.findingsResolved} Days are UTC;
          changes compare with the {a.range.days} days before.
        </p>
      </footer>
    </Page>
  )
}
