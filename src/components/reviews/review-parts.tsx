import { Link, useNavigate } from '@tanstack/react-router'
import {
  CircleCheckIcon,
  CircleMinusIcon,
  CircleXIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  SquareIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { GitHubIcon } from '@/components/brand'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { FindingCard } from '@/components/finding-card'
import { InlineCode } from '@/components/inline-code'
import { RelativeTime } from '@/components/relative-time'
import { ReviewStatusBadge } from '@/components/status'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useAction } from '@/hooks/use-action'
import { useTeam } from '@/hooks/use-team'
import { FindingResolution, ReviewMode, ReviewTrigger } from '@/lib/enums'
import { formatDuration, formatNumber, formatUsd, shortSha } from '@/lib/format'
import { providerLabel } from '@/lib/providers'
import { cn } from '@/lib/utils'
import { cancelReview, requestReview } from '@/server/fns/reviews'
import type { ReviewDetail, ReviewFinding } from '@/server/review/queries'
import { explainReview, NOTE_SKIPS } from './explain'

const ext = { target: '_blank', rel: 'noreferrer' } as const

/** An outbound link to GitHub, marked as such. */
export function GitHubLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={href}
      {...ext}
      className={cn('inline-flex items-center gap-1 underline-offset-4 hover:underline', className)}
    >
      {children}
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0 opacity-60" />
      <span className="sr-only">(opens GitHub)</span>
    </a>
  )
}

// ── actions ─────────────────────────────────────────────────────────────────────────────────────

export function ReviewActions({ review }: { review: ReviewDetail }) {
  const { team, can } = useTeam()
  const navigate = useNavigate()
  const rerun = useAction(requestReview, {
    success: (r) => (r.status === 'queued' ? 'Review requested' : 'A review of this commit is already queued'),
    onSuccess: (r) => {
      if (r.reviewId && r.reviewId !== review.id)
        return navigate({ to: '/t/$teamSlug/reviews/$reviewId', params: { teamSlug: team.slug, reviewId: r.reviewId } })
    },
  })
  const cancel = useAction(cancelReview, {
    success: (r) => (r.status === 'cancelled' ? 'Review cancelled' : 'Cancelling review'),
  })
  const pending = review.status === 'queued' || review.status === 'running'
  const canRerun = can('admin') && review.pullRequest.state === 'open' && review.repo.watched && !pending
  return (
    <>
      <Button asChild variant="outline">
        <a href={review.urls.pullRequest} {...ext}>
          <GitHubIcon data-icon="inline-start" />
          Open pull request
        </a>
      </Button>
      {can('admin') && pending ? (
        <ConfirmDialog
          trigger={
            <Button variant="outline" disabled={cancel.pending}>
              <SquareIcon data-icon="inline-start" />
              Cancel review
            </Button>
          }
          title="Cancel this review?"
          description="squash stops working on it and marks the check run cancelled. Nothing is posted on the pull request."
          confirmLabel="Cancel review"
          onConfirm={() => cancel.run({ data: { teamSlug: team.slug, reviewId: review.id } })}
        />
      ) : null}
      {canRerun ? (
        <Button
          disabled={rerun.pending}
          onClick={() => rerun.run({ data: { teamSlug: team.slug, pullRequestId: review.pullRequest.id } })}
        >
          <RotateCwIcon data-icon="inline-start" className={cn(rerun.pending && 'animate-spin')} />
          {review.status === 'skipped' && NOTE_SKIPS.includes(review.skipReason ?? '')
            ? 'Review now'
            : review.pullRequest.headMoved
              ? 'Review latest commit'
              : 'Review again'}
        </Button>
      ) : null}
    </>
  )
}

// ── outcome banner ──────────────────────────────────────────────────────────────────────────────

/** What happened, in a sentence or two, for every state that isn't "completed with findings". */
export function OutcomeBanner({ review }: { review: ReviewDetail }) {
  const { team, can } = useTeam()
  if (review.status === 'queued' || review.status === 'running') {
    return (
      <Alert>
        <LoaderCircleIcon className="animate-spin text-info!" />
        <AlertTitle>{review.status === 'queued' ? 'Waiting for a free worker' : 'Reviewing now'}</AlertTitle>
        <AlertDescription>
          {review.status === 'queued' ? (
            'This review is queued. It starts as soon as a worker is free; this page updates on its own.'
          ) : (
            <>
              Started {review.startedAt ? <RelativeTime date={review.startedAt} /> : 'just now'}. Results appear here
              and on the pull request when it finishes; this page updates on its own.
            </>
          )}
        </AlertDescription>
      </Alert>
    )
  }
  if (review.status === 'completed') {
    // A large review in parts that could not review all of them completes with a note saying so.
    if (review.error)
      return (
        <Alert>
          <TriangleAlertIcon className="text-warning!" />
          <AlertTitle>Partly reviewed</AlertTitle>
          <AlertDescription className="flex flex-col gap-2.5 text-pretty">
            <div className="text-foreground">
              This pull request was reviewed in parts and some of them could not be reviewed. The findings below cover
              the rest; the pull request’s summary comment lists the files that were not reviewed. The next review
              covers them again.
            </div>
            <pre className="max-h-40 overflow-auto rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
              {review.error}
            </pre>
          </AlertDescription>
        </Alert>
      )
    if (review.findings.length > 0) return null
    return (
      <Alert>
        <CircleCheckIcon className="text-success!" />
        <AlertTitle>No issues found</AlertTitle>
        <AlertDescription>
          squash read this change and found nothing worth flagging. That’s the result you want: nothing was posted on
          the pull request{review.resolvedHere.length ? ', apart from marking earlier findings fixed' : ''}.
        </AlertDescription>
      </Alert>
    )
  }
  const explained = explainReview(review.status, review.skipReason, review.error)
  if (!explained) return null
  // Advice to "review again" is moot once the pull request has closed.
  const closed = review.pullRequest.state !== 'open'
  // A held-back review's `error` is a note on the PR's size, not an error.
  const note = review.status === 'skipped' && NOTE_SKIPS.includes(review.skipReason ?? '')
  const x =
    closed && (explained.fix === 'rereview' || note)
      ? { ...explained, next: 'The pull request has closed since, so there is nothing more to do here.', fix: null }
      : explained
  const failed = review.status === 'failed'
  const admin = can('admin')
  // Members can't use Review now; the comment works for anyone trusted on the repository.
  const next = note && !admin ? x.next?.replace(', or use Review now', '') : x.next
  const fix =
    x.fix === 'models' ? (
      <Button asChild size="sm" variant="outline">
        <Link to="/t/$teamSlug/settings/models" params={{ teamSlug: team.slug }}>
          {admin ? 'Open model settings' : 'View model settings'}
        </Link>
      </Button>
    ) : x.fix === 'orgs' ? (
      <Button asChild size="sm" variant="outline">
        <Link to="/t/$teamSlug/orgs" params={{ teamSlug: team.slug }}>
          Open organisations
        </Link>
      </Button>
    ) : null
  return (
    <Alert variant={failed ? 'destructive' : 'default'}>
      {failed ? <CircleXIcon /> : <CircleMinusIcon className="text-muted-foreground!" />}
      <AlertTitle>{x.title}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2.5 text-pretty">
        <div className="text-foreground">
          <InlineCode text={x.why} />
        </div>
        {review.error && note ? (
          <div className="text-foreground">
            <InlineCode text={review.error} />
          </div>
        ) : review.error ? (
          <pre className="max-h-40 overflow-auto rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
            {review.error}
          </pre>
        ) : null}
        {next ? (
          <div className="text-muted-foreground">
            <InlineCode text={next} />
            {!admin && x.fix ? ' An admin can do this.' : ''}
          </div>
        ) : null}
        {fix ? <div>{fix}</div> : null}
      </AlertDescription>
    </Alert>
  )
}

// ── findings ────────────────────────────────────────────────────────────────────────────────────

function location(f: ReviewFinding) {
  const lines = f.startLine && f.startLine < f.line ? `${f.startLine}–${f.line}` : `${f.line}`
  return `${f.path}:${lines}${f.side === 'LEFT' ? ' (removed lines)' : ''}`
}

function resolutionText(f: ReviewFinding, reviewId: string, teamSlug: string, prState: string): ReactNode {
  if (f.status === 'open') {
    if (f.reactionsDown > 0 && f.reactionsDown >= f.reactionsUp) return 'Open · marked 👎 on GitHub'
    return prState === 'merged' ? 'Left open at merge' : prState === 'closed' ? 'Open when the PR closed' : 'Still open'
  }
  const when = f.resolvedAt ? (
    <>
      {' '}
      <RelativeTime date={f.resolvedAt} />
    </>
  ) : null
  if (f.status === 'dismissed')
    return (
      <>
        Dismissed as wrong{f.resolution === 'reaction' ? ` (👎 ${f.reactionsDown} vs 👍 ${f.reactionsUp})` : ''}
        {when}
      </>
    )
  const how = f.resolution ? FindingResolution.label(f.resolution) : 'Resolved'
  if (f.resolution === 'fixed' && f.resolvedInReviewId && f.resolvedInReviewId !== reviewId)
    return (
      <>
        Fixed, confirmed by{' '}
        <Link
          to="/t/$teamSlug/reviews/$reviewId"
          params={{ teamSlug, reviewId: f.resolvedInReviewId }}
          className="underline underline-offset-4 hover:no-underline"
        >
          a later review
        </Link>
        {when}
      </>
    )
  return (
    <>
      {how}
      {when}
    </>
  )
}

export function FindingList({ review }: { review: ReviewDetail }) {
  const { team } = useTeam()
  return (
    <ol className="flex flex-col gap-3">
      {review.findings.map((f) => (
        <li key={f.id} id={f.id}>
          <FindingCard
            severity={f.severity}
            category={f.category}
            title={<InlineCode text={f.title} />}
            location={location(f)}
            body={<InlineCode text={f.body} />}
            suggestion={f.suggestion ?? undefined}
            status={f.status}
            actions={
              <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 border-t pt-2.5 text-xs text-muted-foreground">
                <span className="mr-auto">{resolutionText(f, review.id, team.slug, review.pullRequest.state)}</span>
                {f.commentUrl ? <GitHubLink href={f.commentUrl}>Comment on GitHub</GitHubLink> : null}
                <GitHubLink href={f.fileUrl}>View file</GitHubLink>
              </div>
            }
          />
        </li>
      ))}
    </ol>
  )
}

// ── facts & timeline ────────────────────────────────────────────────────────────────────────────

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  )
}

export function ReviewFacts({ review: r }: { review: ReviewDetail }) {
  const tokens = r.inputTokens != null || r.outputTokens != null
  return (
    <dl className="flex flex-col divide-y rounded-lg border bg-card p-4">
      <Fact label="Trigger">
        {ReviewTrigger.label(r.trigger)}
        {r.requestedBy ? <span className="text-muted-foreground"> by {r.requestedBy}</span> : null}
      </Fact>
      <Fact label={r.mode ? 'What was reviewed' : 'Commits'}>
        {r.mode ? <span>{ReviewMode.label(r.mode)} review</span> : null}
        <span className="flex flex-wrap items-center gap-1 font-mono text-xs">
          {r.baseSha ? (
            <>
              <span className="text-muted-foreground">{shortSha(r.baseSha)}</span>
              <span className="text-muted-foreground">→</span>
            </>
          ) : null}
          <GitHubLink href={r.urls.headCommit}>{shortSha(r.headSha)}</GitHubLink>
        </span>
        {r.urls.compare ? (
          <GitHubLink href={r.urls.compare} className="text-xs text-muted-foreground">
            {r.mode === 'incremental' ? 'Changes since the last review' : 'Compare with the base'}
          </GitHubLink>
        ) : null}
      </Fact>
      <Fact label="Model">
        {r.model ? <span className="font-mono text-xs">{r.model}</span> : '—'}
        {r.providerKind ? (
          <span className="block text-xs text-muted-foreground">
            {r.providerLabel ?? `${providerLabel(r.providerKind)} (provider deleted)`}
          </span>
        ) : null}
      </Fact>
      <Fact label="Tokens">
        {tokens ? (
          <span className="num font-mono text-xs">
            {formatNumber(r.inputTokens ?? 0)} <span className="text-muted-foreground">in ·</span>{' '}
            {formatNumber(r.outputTokens ?? 0)} <span className="text-muted-foreground">out</span>
          </span>
        ) : (
          '—'
        )}
        {r.costUsd != null ? (
          <span className="num block font-mono text-xs text-muted-foreground">{formatUsd(r.costUsd)}</span>
        ) : null}
      </Fact>
      <Fact label="Duration">
        {r.durationMs == null ? '—' : <span className="num font-mono text-xs">{formatDuration(r.durationMs)}</span>}
      </Fact>
      <Fact label="Requested">
        <RelativeTime date={r.createdAt} />
        {r.finishedAt ? (
          <span className="block text-xs text-muted-foreground">
            finished <RelativeTime date={r.finishedAt} />
          </span>
        ) : null}
      </Fact>
    </dl>
  )
}

export function ReviewTimeline({ review }: { review: ReviewDetail }) {
  const { team } = useTeam()
  if (review.timeline.length < 2) return null
  return (
    <ol className="flex flex-col rounded-lg border bg-card py-1">
      {review.timeline.map((t) => {
        const current = t.id === review.id
        return (
          <li key={t.id}>
            <Link
              to="/t/$teamSlug/reviews/$reviewId"
              params={{ teamSlug: team.slug, reviewId: t.id }}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'flex items-center justify-between gap-3 px-3 py-2 hover:bg-muted/50',
                current && 'bg-muted/60 font-medium',
              )}
            >
              <span className="flex min-w-0 flex-col gap-1">
                <ReviewStatusBadge status={t.status} className="self-start" />
                <span className="font-mono text-xs text-muted-foreground">
                  {shortSha(t.headSha)} · {t.findingsCount} found
                </span>
              </span>
              <RelativeTime date={t.createdAt} className="text-xs text-muted-foreground" />
            </Link>
          </li>
        )
      })}
    </ol>
  )
}
