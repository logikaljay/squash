import { and, eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import { pullRequests, reviews, type User } from '../db/schema'
import { getRepoSettings } from '../settings/resolve'
import { deps } from './deps'
import { decideAndAct } from './events'
import { concludeAbandonedCheckRuns, isActiveRepo } from './run'
import { abortRunningReview, pendingReviews } from './schedule'

// UI-facing review actions (called from src/server/fns/reviews.ts). Authorization happens here so it
// is testable without a request.

export type RequestReviewResult =
  | { status: 'queued'; reviewId: string }
  | { status: 'already_queued'; reviewId: string }

/** Queue a manual review of a PR's current head (admin). */
export async function requestManualReview(args: {
  user: User
  teamSlug: string
  pullRequestId: string
}): Promise<RequestReviewResult> {
  const { team, user } = requireTeamForUser(args.user, args.teamSlug, 'admin')
  const pr = getDb()
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.id, args.pullRequestId), eq(pullRequests.teamId, team.id)))
    .get()
  if (!pr) throw new AppError('NOT_FOUND', 'Pull request not found.')
  const ctx = deps().repoContext(pr.repoId)
  if (!isActiveRepo(ctx) || ctx.teamId !== team.id)
    throw new AppError('BAD_REQUEST', 'squash is not watching this repository. Turn on reviews for it first.')
  if (pr.state !== 'open') throw new AppError('CONFLICT', 'This pull request is closed.')
  if (!(await getRepoSettings(pr.repoId)).model)
    throw new AppError('BAD_REQUEST', 'No model is configured for this repository. Pick one in settings first.')

  const decision = await decideAndAct({ ctx, pr, event: 'manual', authorAssociation: null, requestedBy: user.login })
  if (decision.action === 'review') {
    const queued = pendingReviews(pr.id).find((p) => p.headSha === pr.headSha && p.status === 'queued')
    return { status: 'queued', reviewId: queued?.id ?? '' }
  }
  // An automatic review of this head was pending and is now an explicit one (large PRs are not held back).
  if (decision.action === 'upgrade') return { status: 'queued', reviewId: decision.reviewId }
  const pending = pendingReviews(pr.id).find((p) => p.headSha === pr.headSha)
  if (pending) return { status: 'already_queued', reviewId: pending.id }
  throw new AppError('CONFLICT', 'This pull request cannot be reviewed right now.')
}

/** Cancel a queued or running review (admin). */
export async function cancelReview(args: {
  user: User
  teamSlug: string
  reviewId: string
}): Promise<{ status: 'cancelled' | 'cancelling' }> {
  const { team } = requireTeamForUser(args.user, args.teamSlug, 'admin')
  const db = getDb()
  const review = db
    .select()
    .from(reviews)
    .where(and(eq(reviews.id, args.reviewId), eq(reviews.teamId, team.id)))
    .get()
  if (!review) throw new AppError('NOT_FOUND', 'Review not found.')
  if (review.status !== 'queued' && review.status !== 'running')
    throw new AppError('CONFLICT', 'This review has already finished.')

  const now = new Date()
  const cancelledQueued = db
    .update(reviews)
    .set({ status: 'skipped', skipReason: 'cancelled', finishedAt: now })
    .where(and(eq(reviews.id, review.id), eq(reviews.status, 'queued')))
    .returning({ id: reviews.id })
    .all()
  if (cancelledQueued.length) {
    await concludeAbandonedCheckRuns([review.id])
    return { status: 'cancelled' }
  }
  // Running: abort it in this process; it records its own terminal state and closes its check run.
  if (abortRunningReview(review.id, 'cancelled')) return { status: 'cancelling' }
  // Marked running but not running here (left by a crashed process): close it out directly.
  db.update(reviews)
    .set({ status: 'skipped', skipReason: 'cancelled', finishedAt: now })
    .where(and(eq(reviews.id, review.id), eq(reviews.status, 'running')))
    .run()
  await concludeAbandonedCheckRuns([review.id])
  return { status: 'cancelled' }
}
