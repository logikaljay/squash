import { and, desc, eq, inArray, ne } from 'drizzle-orm'
import type { ReviewTrigger, SkipReason } from '@/lib/enums'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { type PullRequest, type Review, reviews } from '../db/schema'
import { enqueueSync } from '../jobs/queue'
import { type HeldReason, isHeldReason } from './large'
import type { PendingReview } from './trigger'

// Creating, superseding and cancelling `reviews` rows (architecture §9.1), plus the in-process
// registry of running reviews so a newer push / cancel / PR close can abort one mid-flight.

export const REVIEW_JOB_MAX_ATTEMPTS = 4

export const reviewDedupeKey = (pullRequestId: string) => `pr:${pullRequestId}`
/**
 * Reviews queued while a large review of the same PR keeps running use their own key, so they never
 * collide with (or re-point) the running review's job, e.g. when it is re-queued for a retry.
 */
export const alongsideDedupeKey = (pullRequestId: string) => `pr:${pullRequestId}:alongside`

// ── running-review registry ─────────────────────────────────────────────────────────────────────

export type AbortKind = 'superseded' | 'cancelled' | 'pr_closed'

export class ReviewAbortedError extends Error {
  constructor(readonly kind: AbortKind) {
    super(`review ${kind.replace('_', ' ')}`)
    this.name = 'ReviewAbortedError'
  }
}

const RUNNING_KEY = Symbol.for('squash.review.running')
type RunningGlobal = { [RUNNING_KEY]?: Map<string, AbortController> }
function running(): Map<string, AbortController> {
  const g = globalThis as RunningGlobal
  g[RUNNING_KEY] ??= new Map()
  return g[RUNNING_KEY]
}

const LARGE_KEY = Symbol.for('squash.review.runningLarge')
/** reviewId → number of parts */
type LargeGlobal = { [LARGE_KEY]?: Map<string, number> }
function runningLarge(): Map<string, number> {
  const g = globalThis as LargeGlobal
  g[LARGE_KEY] ??= new Map()
  return g[LARGE_KEY]
}

export function registerRunningReview(reviewId: string, controller: AbortController): () => void {
  running().set(reviewId, controller)
  return () => {
    if (running().get(reviewId) === controller) {
      running().delete(reviewId)
      runningLarge().delete(reviewId)
    }
  }
}

/**
 * A running review turned out to need several parts (architecture §9.3a). From now on a push does
 * not abort or replace it: it finishes on its own commit. In-process state, like the abort registry:
 * after a restart the review resumes, plans its parts again and marks itself again.
 */
export function markRunningReviewLarge(reviewId: string, parts: number): void {
  if (running().has(reviewId)) runningLarge().set(reviewId, parts)
}

export function isRunningReviewLarge(reviewId: string): boolean {
  return runningLarge().has(reviewId) && running().has(reviewId)
}

/** How many parts a large review running here has, or null. */
export function runningReviewParts(reviewId: string): number | null {
  return isRunningReviewLarge(reviewId) ? (runningLarge().get(reviewId) ?? null) : null
}

/** Abort a review running in this process. Returns false if it is not running here. */
export function abortRunningReview(reviewId: string, kind: AbortKind): boolean {
  const c = running().get(reviewId)
  if (!c) return false
  if (!c.signal.aborted) c.abort(new ReviewAbortedError(kind))
  return true
}

// ── queries ─────────────────────────────────────────────────────────────────────────────────────

export function pendingReviews(pullRequestId: string): PendingReview[] {
  return getDb()
    .select({
      id: reviews.id,
      status: reviews.status,
      headSha: reviews.headSha,
      trigger: reviews.trigger,
      requestedBy: reviews.requestedBy,
    })
    .from(reviews)
    .where(and(eq(reviews.pullRequestId, pullRequestId), inArray(reviews.status, ['queued', 'running'])))
    .all()
    .map((p) => ({ ...p, large: p.status === 'running' && isRunningReviewLarge(p.id) })) as PendingReview[]
}

export function completedReviewCount(pullRequestId: string): number {
  return getDb()
    .select({ id: reviews.id })
    .from(reviews)
    .where(and(eq(reviews.pullRequestId, pullRequestId), eq(reviews.status, 'completed')))
    .all().length
}

// ── mutations ───────────────────────────────────────────────────────────────────────────────────

function wakeWorker(): void {
  // Same wake-up hook `enqueue()` uses; enqueueSync (needed for the transaction) doesn't call it.
  ;(globalThis as { [k: symbol]: (() => void) | undefined })[Symbol.for('squash.jobs.wake')]?.()
}

/**
 * Queue a review of the PR's current head. In one transaction: queued reviews being replaced become
 * `superseded`, the new row is inserted and `review.run` is enqueued with `dedupeKey = pr:<id>` (so a
 * still-queued job is re-pointed at the new review instead of running twice). Running reviews being
 * replaced are aborted; they mark themselves superseded.
 */
export function scheduleReview(args: {
  pr: PullRequest
  trigger: ReviewTrigger
  requestedBy: string | null
  supersede: string[]
  /** Large reviews of older heads left running (trigger.ts): the job gets its own dedupe key. */
  alongside?: string[]
}): Review {
  const db = getDb()
  const now = new Date()
  const review = db.transaction((tx) => {
    if (args.supersede.length) {
      tx.update(reviews)
        .set({ status: 'superseded', finishedAt: now })
        .where(and(inArray(reviews.id, args.supersede), eq(reviews.status, 'queued')))
        .run()
    }
    const row = tx
      .insert(reviews)
      .values({
        id: newId('rev'),
        teamId: args.pr.teamId,
        repoId: args.pr.repoId,
        pullRequestId: args.pr.id,
        trigger: args.trigger,
        requestedBy: args.requestedBy,
        status: 'queued',
        headSha: args.pr.headSha,
        createdAt: now,
      })
      .returning()
      .get()
    enqueueSync(
      'review.run',
      { reviewId: row.id },
      {
        dedupeKey: args.alongside?.length ? alongsideDedupeKey(args.pr.id) : reviewDedupeKey(args.pr.id),
        maxAttempts: REVIEW_JOB_MAX_ATTEMPTS,
      },
      tx,
    )
    return row
  })
  for (const id of args.supersede) abortRunningReview(id, 'superseded')
  wakeWorker()
  return review
}

/**
 * `@squash review` / "Review now" on a head whose automatic review is already queued or running:
 * make that review explicit instead of queueing a second one. The job reads the trigger again
 * before it decides to hold a large PR back, so an upgrade that lands while it fetches still counts.
 * Returns false when the review is no longer pending (the caller then schedules a new one).
 */
export function upgradeToManual(args: { reviewId: string; requestedBy: string | null; supersede: string[] }): boolean {
  const db = getDb()
  const now = new Date()
  const upgraded = db.transaction((tx) => {
    const n = tx
      .update(reviews)
      .set({ trigger: 'manual', requestedBy: args.requestedBy })
      .where(and(eq(reviews.id, args.reviewId), inArray(reviews.status, ['queued', 'running'])))
      .returning({ id: reviews.id })
      .all().length
    if (n && args.supersede.length)
      tx.update(reviews)
        .set({ status: 'superseded', finishedAt: now })
        .where(and(inArray(reviews.id, args.supersede), eq(reviews.status, 'queued')))
        .run()
    return n > 0
  })
  if (upgraded) for (const id of args.supersede) abortRunningReview(id, 'superseded')
  return upgraded
}

/**
 * A skip worth showing (no model configured…). Repeated identical skips on the same PR update the
 * latest row instead of adding one per push, so the activity feed doesn't fill up with them.
 */
export function recordVisibleSkip(args: {
  pr: PullRequest
  trigger: ReviewTrigger
  requestedBy: string | null
  reason: SkipReason
}): Review {
  const db = getDb()
  const now = new Date()
  const latest = db
    .select()
    .from(reviews)
    .where(eq(reviews.pullRequestId, args.pr.id))
    .orderBy(desc(reviews.createdAt))
    .limit(1)
    .get()
  if (latest?.status === 'skipped' && latest.skipReason === args.reason) {
    return db
      .update(reviews)
      .set({
        headSha: args.pr.headSha,
        trigger: args.trigger,
        requestedBy: args.requestedBy,
        createdAt: now,
        finishedAt: now,
      })
      .where(eq(reviews.id, latest.id))
      .returning()
      .get()
  }
  return db
    .insert(reviews)
    .values({
      id: newId('rev'),
      teamId: args.pr.teamId,
      repoId: args.pr.repoId,
      pullRequestId: args.pr.id,
      trigger: args.trigger,
      requestedBy: args.requestedBy,
      status: 'skipped',
      skipReason: args.reason,
      headSha: args.pr.headSha,
      createdAt: now,
      finishedAt: now,
    })
    .returning()
    .get()
}

export type HeldOutcome =
  | { outcome: 'held'; keptId: string; checkRunId: number | null }
  /** Someone asked for this review explicitly meanwhile (`upgradeToManual`): review it after all. */
  | { outcome: 'explicit' }
  /** No longer pending (cancelled, PR closed): nothing to record. */
  | { outcome: 'gone' }

/**
 * Hold back an automatic review (a large PR, or a large review of an older commit still running).
 * One row per PR, like `recordVisibleSkip`: when the PR's previous row is already a held-back one,
 * that row is refreshed with this review's commit and check run and this row is deleted, so the
 * activity feed shows one row that follows the PR instead of one per push. In one transaction that
 * re-reads the trigger, so an explicit request that landed meanwhile is never lost.
 */
export function recordHeldBack(args: { reviewId: string; reason: HeldReason; note: string | null }): HeldOutcome {
  const now = new Date()
  return getDb().transaction((tx): HeldOutcome => {
    const row = tx.select().from(reviews).where(eq(reviews.id, args.reviewId)).get()
    if (!row || (row.status !== 'queued' && row.status !== 'running')) return { outcome: 'gone' }
    if (row.trigger === 'manual') return { outcome: 'explicit' }
    const prev = tx
      .select()
      .from(reviews)
      .where(and(eq(reviews.pullRequestId, row.pullRequestId), ne(reviews.id, row.id)))
      .orderBy(desc(reviews.createdAt))
      .limit(1)
      .get()
    // The first look (review/first-look.ts) is the only thing a held-back review sends to a model:
    // its summary, risk and tokens are on the row already and stay; without one, nothing was sent.
    const looked = row.riskScore !== null
    const patch = {
      status: 'skipped' as const,
      skipReason: args.reason,
      error: args.note,
      headSha: row.headSha,
      trigger: row.trigger,
      requestedBy: row.requestedBy,
      checkRunId: row.checkRunId,
      mode: null,
      baseSha: null,
      providerId: looked ? row.providerId : null,
      providerKind: looked ? row.providerKind : null,
      model: looked ? row.model : null,
      summary: looked ? row.summary : null,
      riskScore: looked ? row.riskScore : null,
      riskRationale: looked ? row.riskRationale : null,
      durationMs: null,
      finishedAt: now,
    }
    if (prev?.status === 'skipped' && isHeldReason(prev.skipReason)) {
      // One row follows the PR: it describes the latest commit, and its tokens are what every
      // first look of the held-back pushes cost together.
      const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0))
      tx.update(reviews)
        .set({
          ...patch,
          inputTokens: add(prev.inputTokens, row.inputTokens),
          outputTokens: add(prev.outputTokens, row.outputTokens),
          costUsd: add(prev.costUsd, row.costUsd),
          createdAt: now,
          startedAt: null,
        })
        .where(eq(reviews.id, prev.id))
        .run()
      tx.delete(reviews).where(eq(reviews.id, row.id)).run()
      return { outcome: 'held', keptId: prev.id, checkRunId: row.checkRunId }
    }
    tx.update(reviews).set(patch).where(eq(reviews.id, row.id)).run()
    return { outcome: 'held', keptId: row.id, checkRunId: row.checkRunId }
  })
}

/**
 * Stop pending work for a PR: queued reviews are marked skipped with `reason`; running ones are
 * aborted (they record their own terminal state). Returns the affected review ids.
 */
export function stopPendingReviews(
  pullRequestId: string,
  reason: Extract<SkipReason, 'pr_closed' | 'cancelled'>,
): string[] {
  const pending = pendingReviews(pullRequestId)
  const queued = pending.filter((p) => p.status === 'queued').map((p) => p.id)
  if (queued.length) {
    getDb()
      .update(reviews)
      .set({ status: 'skipped', skipReason: reason, finishedAt: new Date() })
      .where(and(inArray(reviews.id, queued), eq(reviews.status, 'queued')))
      .run()
  }
  for (const p of pending) if (p.status === 'running') abortRunningReview(p.id, reason)
  return pending.map((p) => p.id)
}
