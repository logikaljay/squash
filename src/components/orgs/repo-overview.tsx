import { Link } from '@tanstack/react-router'
import { CircleAlertIcon, EyeIcon, EyeOffIcon, GitPullRequestIcon, MessageSquareTextIcon } from 'lucide-react'
import { DataTableFrame } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { Section } from '@/components/page'
import { RelativeTime } from '@/components/relative-time'
import { SourceTag } from '@/components/setting-row'
import { onOff } from '@/components/settings/review-settings-form'
import { StatGrid, StatTile } from '@/components/stat-tile'
import { ReviewStatusBadge, RiskScore } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useTeam } from '@/hooks/use-team'
import { ReviewTrigger } from '@/lib/enums'
import { formatNumber, formatPercent, ratio } from '@/lib/format'
import { PROVIDERS } from '@/lib/providers'
import { type SettingSource, TRIGGER_MODE_LABELS, type TriggerMode } from '@/lib/settings'
import type { EffectiveRepoSettings, RepoDetail } from '@/server/orgs/service'
import { watchBlockedReason } from './repo-header'
import { useOrg, useRepo } from './route-context'
import { useWatchToggle } from './use-watch'

/** The repository Overview tab: watch status, numbers, how it's reviewed, recent reviews. */
export function RepoOverview({ detail, effective }: { detail: RepoDetail; effective: EffectiveRepoSettings }) {
  const repo = useRepo()
  const org = useOrg()
  const { stats } = detail
  const noModel = effective.settings.model.value === null
  return (
    <>
      {!repo.watched ? <NotWatchedAlert /> : null}

      {stats.reviewsTotal === 0 ? (
        <Section title="Reviews">
          <NoReviews
            watched={repo.watched}
            trigger={effective.settings.triggerMode.value}
            largeOnRequest={effective.largePrsOnRequest}
            noModel={noModel}
            appInactive={org.status !== 'active'}
          />
        </Section>
      ) : (
        <Section title="Activity" description={<LastReview at={stats.lastReviewAt} />}>
          <StatGrid>
            <StatTile
              label="Reviews"
              value={formatNumber(stats.reviewsTotal)}
              hint={
                stats.reviewsFailedLast30d > 0
                  ? `${formatNumber(stats.reviewsLast30d)} in 30 days, ${formatNumber(stats.reviewsFailedLast30d)} failed`
                  : `${formatNumber(stats.reviewsLast30d)} in the last 30 days`
              }
            />
            <StatTile label="Pull requests reviewed" value={formatNumber(stats.pullRequestsReviewed)} />
            <StatTile
              label="Open findings"
              value={formatNumber(stats.findingsOpen)}
              hint={`of ${formatNumber(stats.findingsTotal)} found`}
            />
            <StatTile
              label="Resolved findings"
              value={formatNumber(stats.findingsResolved)}
              hint={
                stats.findingsTotal
                  ? `${formatPercent(ratio(stats.findingsResolved, stats.findingsTotal))} of all findings`
                  : undefined
              }
            />
          </StatGrid>
        </Section>
      )}

      <HowReviewed effective={effective} />

      {detail.recentReviews.length > 0 ? (
        <Section title="Recent reviews">
          <RecentReviews detail={detail} />
        </Section>
      ) : null}
    </>
  )
}

function LastReview({ at }: { at: Date | null }) {
  if (!at) return null
  return (
    <>
      Last review <RelativeTime date={at} />.
    </>
  )
}

function NotWatchedAlert() {
  const org = useOrg()
  const repo = useRepo()
  const { can } = useTeam()
  const watch = useWatchToggle()
  const reason = watchBlockedReason({
    canEdit: can('admin'),
    watched: false,
    orgLogin: org.login,
    orgRemoved: org.status === 'removed',
    repoRemoved: !!repo.removedAt,
  })
  return (
    <Alert>
      <EyeOffIcon />
      <AlertTitle>squash isn’t reviewing this repository</AlertTitle>
      <AlertDescription>
        <p>
          It isn’t watched, so new pull requests here are ignored. {reason ?? 'Watch it to have squash review them.'}
        </p>
        {reason ? null : (
          <Button size="sm" disabled={watch.pending(repo.id)} onClick={() => watch.set(repo.id, true)}>
            <EyeIcon data-icon="inline-start" />
            Watch repository
          </Button>
        )}
      </AlertDescription>
    </Alert>
  )
}

/** Each value in effect, as it reads in the settings form: what it means, not how it is stored. */
function effectiveRows(settings: EffectiveRepoSettings['settings']) {
  const v = (key: keyof typeof settings) => settings[key]
  return [
    {
      key: 'triggerMode',
      label: 'Trigger',
      value: TRIGGER_MODE_LABELS[settings.triggerMode.value].label,
      state: v('triggerMode'),
    },
    {
      key: 'reviewDrafts',
      label: 'Draft PRs',
      value: settings.reviewDrafts.value ? 'Reviewed' : 'Wait until ready',
      state: v('reviewDrafts'),
    },
    {
      key: 'incremental',
      label: 'Later pushes',
      value: settings.incremental.value ? 'Only what changed' : 'Whole pull request',
      state: v('incremental'),
    },
    { key: 'prSummary', label: 'PR summary', value: onOff(settings.prSummary.value), state: v('prSummary') },
    { key: 'riskScore', label: 'Risk score', value: onOff(settings.riskScore.value), state: v('riskScore') },
    { key: 'learnRules', label: 'Suggest rules', value: onOff(settings.learnRules.value), state: v('learnRules') },
  ] as const
}

/**
 * Everything that decides what happens to the next pull request here, and which layer each value
 * comes from when that is not this repository, in the same words as the settings pages
 * ("Inherited from acme-inc", "squash default").
 */
function HowReviewed({ effective }: { effective: EffectiveRepoSettings }) {
  const org = useOrg()
  const repo = useRepo()
  const { team } = useTeam()
  const { settings, provider } = effective
  const model = settings.model.value
  // ResolvedSettings says which layer, not its name; on a repo page the only org is this one.
  const named = (source: SettingSource) => (source === 'org' ? org.login : null)
  const repoSettings = (
    <Link
      to="/t/$teamSlug/orgs/$orgLogin/$repoName/settings"
      params={{ teamSlug: team.slug, orgLogin: org.login, repoName: repo.name }}
      className="underline underline-offset-4 hover:text-foreground"
    >
      Settings
    </Link>
  )

  return (
    <Section
      title="How it’s reviewed"
      description={
        <>What squash does with the next pull request here. Change it for this repository only in {repoSettings}.</>
      }
    >
      <dl className="grid overflow-hidden rounded-lg border bg-card sm:grid-cols-2 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1 border-b p-4 sm:col-span-2 lg:col-span-3">
          <dt className="text-muted-foreground">Model</dt>
          <dd className="flex min-w-0 flex-col gap-1">
            {model ? (
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="truncate font-mono font-medium">{model.model}</span>
                {provider ? (
                  <span className="truncate text-muted-foreground">
                    {provider.label}
                    {provider.label !== PROVIDERS[provider.kind]?.label ? ` · ${PROVIDERS[provider.kind]?.label}` : ''}
                  </span>
                ) : null}
              </span>
            ) : (
              <span className="flex items-center gap-1.5 font-medium">
                <CircleAlertIcon aria-hidden className="size-4 text-warning" />
                No model: reviews are skipped until one is chosen
              </span>
            )}
            <SourceTag scope="repo" source={settings.model.source} sourceName={named(settings.model.source)} />
          </dd>
        </div>
        {effectiveRows(settings).map((row) => (
          <div
            key={row.key}
            className="flex min-w-0 flex-col gap-1 border-b p-4 sm:[&:nth-last-child(-n+2)]:border-b-0 lg:[&:nth-last-child(-n+3)]:border-b-0 [&:last-child]:border-b-0"
          >
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="flex min-w-0 flex-col gap-1">
              <span className="font-medium">{row.value}</span>
              <SourceTag scope="repo" source={row.state.source} sourceName={named(row.state.source)} />
            </dd>
          </div>
        ))}
      </dl>
    </Section>
  )
}

function NoReviews({
  watched,
  trigger,
  largeOnRequest,
  noModel,
  appInactive,
}: {
  watched: boolean
  trigger: TriggerMode
  /** Large PRs wait for `@squash review` on this instance. */
  largeOnRequest: boolean
  noModel: boolean
  /** The App is suspended or uninstalled on this account (the header says why). */
  appInactive: boolean
}) {
  if (appInactive) {
    return (
      <EmptyState
        icon={GitPullRequestIcon}
        title="Nothing reviewed here"
        description="squash can’t see this repository’s pull requests until the App is active on its account again."
      />
    )
  }
  if (!watched) {
    return (
      <EmptyState
        icon={GitPullRequestIcon}
        title="Nothing reviewed here"
        description="Reviews of this repository’s pull requests show up here once it’s watched."
      />
    )
  }
  const large = largeOnRequest && trigger !== 'manual' ? ' Large ones wait until someone asks.' : ''
  const when =
    (trigger === 'every_push'
      ? 'squash reviews the next pull request opened here, and again on every push to it.'
      : trigger === 'once_per_pr'
        ? 'squash reviews each new pull request here once.'
        : 'Reviews here are manual only.') + large
  return (
    <EmptyState
      icon={MessageSquareTextIcon}
      title="No reviews yet"
      description={
        <>
          {when} To review a pull request that’s already open, comment{' '}
          <code className="font-mono text-foreground">@squash review</code> on it.
          {noModel ? ' Choose a model first, or the review is skipped.' : ' The quiet won’t last.'}
        </>
      }
    />
  )
}

function RecentReviews({ detail }: { detail: RepoDetail }) {
  const { team } = useTeam()
  return (
    <DataTableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Pull request</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Findings</TableHead>
            <TableHead>Risk</TableHead>
            <TableHead className="text-right">When</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {detail.recentReviews.map((r) => (
            <TableRow key={r.id} className="relative">
              <TableCell className="max-w-[26rem]">
                <Link
                  to="/t/$teamSlug/reviews/$reviewId"
                  params={{ teamSlug: team.slug, reviewId: r.id }}
                  className="flex min-w-0 flex-col after:absolute after:inset-0 focus-visible:outline-none"
                >
                  <span className="truncate font-medium">{r.pullRequest.title}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    <span className="num font-mono">#{r.pullRequest.number}</span> by{' '}
                    <span className="font-mono">{r.pullRequest.authorLogin}</span> · {ReviewTrigger.label(r.trigger)}
                  </span>
                </Link>
              </TableCell>
              <TableCell>
                <ReviewStatusBadge status={r.status} />
              </TableCell>
              <TableCell className="num text-right font-mono text-xs">
                {r.status === 'completed' ? (
                  formatNumber(r.findingsCount)
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell>
                <RiskScore score={r.riskScore} />
              </TableCell>
              <TableCell className="text-right text-muted-foreground">
                <RelativeTime date={r.createdAt} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </DataTableFrame>
  )
}
