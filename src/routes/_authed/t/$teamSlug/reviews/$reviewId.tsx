import { createFileRoute, Link, notFound, useRouter } from '@tanstack/react-router'
import { useEffect } from 'react'
import { GitHubAvatar } from '@/components/identity'
import { InlineCode } from '@/components/inline-code'
import { Page, PageHeader, Section } from '@/components/page'
import {
  FindingList,
  GitHubLink,
  OutcomeBanner,
  ReviewActions,
  ReviewFacts,
  ReviewTimeline,
} from '@/components/reviews/review-parts'
import { PrStateBadge, ReviewStatusBadge, RiskScore, SeverityBadge } from '@/components/status'
import { isAppError } from '@/lib/errors'
import { pageTitle, shortSha } from '@/lib/format'
import { RISK_LEVEL_LABELS, riskLevel } from '@/lib/risk'
import { getReview } from '@/server/fns/reviews'

export const Route = createFileRoute('/_authed/t/$teamSlug/reviews/$reviewId')({
  loader: async ({ params }) => {
    try {
      return await getReview({ data: { teamSlug: params.teamSlug, reviewId: params.reviewId } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND') || isAppError(e, 'BAD_REQUEST')) throw notFound()
      throw e
    }
  },
  head: ({ params, loaderData }) => ({
    meta: [
      {
        title: pageTitle(
          loaderData ? `${loaderData.repo.name} #${loaderData.pullRequest.number}` : 'Review',
          params.teamSlug,
        ),
      },
    ],
  }),
  staticData: {
    crumb: {
      label: ({ params, loaderData }) => {
        const d = loaderData as { repo: { name: string }; pullRequest: { number: number } } | undefined
        return d ? `${d.repo.name} #${d.pullRequest.number}` : (params.reviewId ?? '')
      },
      mono: true,
    },
  },
  component: ReviewPage,
})

function ReviewPage() {
  const r = Route.useLoaderData()
  const { teamSlug } = Route.useParams()
  const router = useRouter()

  // A queued or running review finishes on its own: keep the page fresh until it does.
  const pending = r.status === 'queued' || r.status === 'running'
  useEffect(() => {
    if (!pending) return
    const t = setInterval(() => void router.invalidate(), 4000)
    return () => clearInterval(t)
  }, [pending, router])

  const pr = r.pullRequest
  const open = r.findings.filter((f) => f.status === 'open').length
  const resolved = r.findings.filter((f) => f.status === 'resolved').length

  return (
    <Page width="reading">
      <PageHeader
        eyebrow={
          <span className="flex flex-wrap items-center gap-x-1.5">
            <GitHubLink href={r.urls.pullRequest}>
              {r.repo.fullName} #{pr.number}
            </GitHubLink>
            <span aria-hidden>·</span>
            <span>{r.id}</span>
          </span>
        }
        title={<span className="[overflow-wrap:anywhere]">{pr.title}</span>}
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <ReviewStatusBadge status={r.status} />
            <PrStateBadge state={pr.state} draft={pr.draft} />
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <GitHubAvatar login={pr.authorLogin} src={pr.authorAvatarUrl} size="xs" />
              <span className="font-mono text-xs text-foreground">{pr.authorLogin}</span>
            </span>
            <span className="min-w-0 truncate font-mono text-xs">
              {pr.headRef} → {pr.baseRef}
            </span>
          </span>
        }
        actions={<ReviewActions review={r} />}
      />

      {pr.headMoved && r.status !== 'queued' && r.status !== 'running' ? (
        <p className="-mt-4 text-xs text-muted-foreground">
          This review is of <span className="font-mono">{shortSha(r.headSha)}</span>; the pull request has moved on to{' '}
          <span className="font-mono">{shortSha(pr.headSha)}</span>.{' '}
          {r.timeline[0] && r.timeline[0].id !== r.id ? (
            <Link
              to="/t/$teamSlug/reviews/$reviewId"
              params={{ teamSlug, reviewId: r.timeline[0].id }}
              className="text-foreground underline underline-offset-4 hover:no-underline"
            >
              See the latest review
            </Link>
          ) : null}
        </p>
      ) : null}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="flex min-w-0 flex-col gap-8">
          <OutcomeBanner review={r} />

          {r.summary || r.riskScore != null ? (
            <Section
              title="Summary"
              // Until a review completes, what is here is the first look squash takes at the diff.
              description={
                pending
                  ? "From a first look at the diff. The review replaces it when it's done."
                  : r.status !== 'completed'
                    ? 'From a first look at the diff. This commit was not reviewed.'
                    : undefined
              }
            >
              <div className="flex flex-col gap-4 rounded-lg border bg-card p-4">
                {r.summary ? (
                  <p className="text-pretty whitespace-pre-line">
                    <InlineCode text={r.summary} />
                  </p>
                ) : null}
                {r.riskScore != null ? (
                  <div className="flex flex-col gap-1.5 border-t pt-4 sm:flex-row sm:items-baseline sm:gap-4">
                    <div className="flex shrink-0 items-center gap-3">
                      <span className="text-muted-foreground">{RISK_LEVEL_LABELS[riskLevel(r.riskScore)]}</span>
                      <RiskScore score={r.riskScore} />
                    </div>
                    {r.riskRationale ? <p className="text-pretty text-muted-foreground">{r.riskRationale}</p> : null}
                  </div>
                ) : null}
              </div>
            </Section>
          ) : null}

          {r.findings.length ? (
            <Section
              title="Findings"
              count={r.findings.length}
              description={findingsLine(resolved, open, r.findings.length - resolved - open)}
            >
              <FindingList review={r} />
            </Section>
          ) : null}

          {r.resolvedHere.length ? (
            <Section
              title="Fixed in this push"
              count={r.resolvedHere.length}
              description="Findings from earlier reviews that this review found fixed. squash replied and resolved their threads."
            >
              <ul className="flex flex-col divide-y rounded-lg border bg-card">
                {r.resolvedHere.map((f) => (
                  <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                    <SeverityBadge severity={f.severity} compact />
                    <Link
                      to="/t/$teamSlug/reviews/$reviewId"
                      params={{ teamSlug, reviewId: f.reviewId }}
                      hash={f.id}
                      className="min-w-0 flex-1 font-medium hover:underline"
                    >
                      <InlineCode text={f.title} />
                    </Link>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {f.path}:{f.line}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </div>

        <aside className="flex min-w-0 flex-col gap-8">
          <Section title="Details">
            <ReviewFacts review={r} />
          </Section>
          {r.timeline.length > 1 ? (
            <Section title="Reviews of this pull request">
              <ReviewTimeline review={r} />
            </Section>
          ) : null}
        </aside>
      </div>
    </Page>
  )
}

function findingsLine(resolved: number, open: number, dismissed: number) {
  const parts = [`${resolved} resolved`, `${open} open`]
  if (dismissed) parts.push(`${dismissed} dismissed`)
  return `${parts.join(' · ')}. Each was posted as a comment on the pull request.`
}
