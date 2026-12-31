import { and, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm'
import type { Severity, SkipReason } from '@/lib/enums'
import { getDb } from '../db/client'
import {
  type Finding,
  findings,
  type PullRequest,
  providers,
  pullRequests,
  type Review,
  reviews,
  teams,
} from '../db/schema'
import { getEnv } from '../env'
import type { RepoContext } from '../github/context'
import { announceFixed, publishReview, threadIdsForComments, upsertSummaryComment } from '../github/publish'
import { type JobContext, PermanentJobError, withRetryAfter } from '../jobs/types'
import { flatten, resolveSettings } from '../settings/resolve'
import { checkCeiling } from './ceiling'
import { deps } from './deps'
import { computeReviewDiff, type ExclusionReason, filePath } from './diff'
import { classifyFailure } from './errors'
import { type FirstLook, runFirstLook } from './first-look'
import type { RepoRef, ReviewGitHub } from './github'
import { type HeldReason, holdsBackLargePr, isAutomaticTrigger, largePrsOnRequest } from './large'
import { mockCombinedSummary, mockReviewOutput } from './mock'
import { fallbackCombinedSummary, type PartResult, partConcurrency, runParts, sumUsage } from './parts'
import { findingCap, processReviewOutput } from './postprocess'
import {
  buildCombinePrompt,
  buildReviewPrompt,
  COMBINE_SYSTEM,
  citableRules,
  isOmissionNotice,
  type PromptRule,
  renderPartsMap,
  reviewSystemPrompt,
} from './prompt'
import {
  type CheckConclusion,
  type CheckOutput,
  largePrTitle,
  overCeilingTitle,
  type ReviewContext,
  type ReviewCoverage,
  type ReviewEnding,
  renderCheckCompleted,
  renderCheckInProgress,
  renderCheckWaitingForLargeReview,
  renderLargePrNotice,
  renderLargeReviewRunningCheck,
  renderLargeReviewRunningNotice,
  renderLargeReviewStoppedNotice,
  renderOverCeilingNotice,
  renderSummaryComment,
  renderTooLargeNotice,
  runningNoticeLead,
  type ShownFirstLook,
  SUMMARY_MARKER,
  withFirstLook,
  withReviewEnded,
  withSummaryNotice,
} from './render'
import { syncReactions } from './resolution'
import {
  type AbortKind,
  markRunningReviewLarge,
  pendingReviews,
  REVIEW_JOB_MAX_ATTEMPTS,
  ReviewAbortedError,
  recordHeldBack,
  registerRunningReview,
  runningReviewParts,
} from './schedule'
import {
  type CombinedSummary,
  combinedSummarySchema,
  type ReviewFindingOutput,
  type ReviewOutput,
  reviewOutputSchema,
} from './schema'
import { partForPath, partsByPath, planParts } from './split'
import { HeadUnavailableError, prepareWorkspace, type Workspace } from './workspace'

// The `review.run` job (architecture §9): workspace → diff → rules → agent → post-process →
// publish → resolution, recording everything on the `reviews` row and always leaving that row and
// the `squash` check run in a truthful terminal state.

export const AGENT_LIMITS = { maxSteps: 40, timeoutMs: 15 * 60_000 }
/** The one extra call of a review in parts: combining the parts' summaries (no file tools). */
export const COMBINE_LIMITS = { maxSteps: 3, timeoutMs: 5 * 60_000 }
/** The check run says how far a review in parts has got, at most this often. */
export const PROGRESS_EVERY_MS = 20_000

export interface RunOptions {
  signal?: AbortSignal
  /** 1-based attempt number from the job queue. */
  attempt?: number
  maxAttempts?: number
  /**
   * The job queue's long lane (`JobContext.enterLongLane`): a review in parts enters it before its
   * parts start, so it never takes the last review slot; it may wait there for an earlier large
   * review. Absent (tests that call `runReview` directly), parts start at once.
   */
  enterLongLane?: JobContext['enterLongLane']
}

type Stage = 'inference' | 'git' | 'github' | 'other'

/** Whether the repo is still one squash should act on (watched, linked to a team, installed). */
export function isActiveRepo(ctx: RepoContext | null): ctx is RepoContext & { teamId: string } {
  return (
    !!ctx &&
    !!ctx.teamId &&
    ctx.org.teamId === ctx.teamId &&
    ctx.repo.watched &&
    !ctx.repo.archived &&
    !ctx.repo.removedAt &&
    !ctx.org.removedAt &&
    !ctx.org.suspendedAt
  )
}

export function reviewDetailsUrl(teamId: string, reviewId: string): string | null {
  const team = getDb().select({ slug: teams.slug }).from(teams).where(eq(teams.id, teamId)).get()
  return team ? `${getEnv().SQUASH_URL}/t/${team.slug}/reviews/${reviewId}` : null
}

function loadReview(id: string): Review | undefined {
  return getDb().select().from(reviews).where(eq(reviews.id, id)).get()
}

function loadPr(id: string): PullRequest | undefined {
  return getDb().select().from(pullRequests).where(eq(pullRequests.id, id)).get()
}

function finishRow(review: Review, patch: Partial<Review>): void {
  const now = new Date()
  getDb()
    .update(reviews)
    .set({
      finishedAt: now,
      durationMs: review.startedAt ? now.getTime() - review.startedAt.getTime() : null,
      ...patch,
    })
    .where(eq(reviews.id, review.id))
    .run()
}

function openSeverities(pullRequestId: string): Severity[] {
  return getDb()
    .select({ severity: findings.severity })
    .from(findings)
    .where(and(eq(findings.pullRequestId, pullRequestId), eq(findings.status, 'open')))
    .all()
    .map((r) => r.severity)
}

function resolvedCount(pullRequestId: string): number {
  return getDb()
    .select({ id: findings.id })
    .from(findings)
    .where(and(eq(findings.pullRequestId, pullRequestId), eq(findings.status, 'resolved')))
    .all().length
}

/**
 * The first look an earlier attempt of this review already took (architecture §9.3b). Before a
 * review completes, only the first look writes a summary and risk on its row, with what it cost.
 */
function storedFirstLook(review: Review): FirstLook | null {
  if (review.summary === null || review.riskScore === null) return null
  return {
    summary: review.summary,
    risk: { score: review.riskScore, rationale: review.riskRationale ?? '' },
    usage: {
      inputTokens: review.inputTokens ?? 0,
      outputTokens: review.outputTokens ?? 0,
      ...(review.costUsd !== null ? { costUsd: review.costUsd } : {}),
    },
  }
}

async function completeCheck(
  gh: ReviewGitHub | null,
  ref: RepoRef,
  checkRunId: number | null,
  conclusion: CheckConclusion,
  title: string,
  summary: string,
): Promise<void> {
  if (!gh || !checkRunId) return
  try {
    await gh.updateCheckRun(ref, checkRunId, { status: 'completed', conclusion, output: { title, summary } })
  } catch (error) {
    console.warn(`[squash] could not complete check run ${checkRunId}:`, error instanceof Error ? error.message : error)
  }
}

const ABORT_COPY: Record<AbortKind, { title: string; summary: string }> = {
  superseded: {
    title: 'Superseded',
    summary: 'A newer commit was pushed before this review finished, so squash stopped it.',
  },
  cancelled: { title: 'Cancelled', summary: 'This review was cancelled.' },
  pr_closed: { title: 'PR closed', summary: 'The pull request was closed before the review finished.' },
}

function abortPatch(kind: AbortKind): Partial<Review> {
  return kind === 'superseded' ? { status: 'superseded' } : { status: 'skipped', skipReason: kind satisfies SkipReason }
}

/**
 * Close the check runs of reviews that ended without running to completion here (superseded while
 * queued for a retry, cancelled, PR closed). Best effort.
 */
export async function concludeAbandonedCheckRuns(reviewIds: string[]): Promise<void> {
  if (!reviewIds.length) return
  const rows = getDb()
    .select()
    .from(reviews)
    .where(
      and(
        inArray(reviews.id, reviewIds),
        isNotNull(reviews.checkRunId),
        inArray(reviews.status, ['superseded', 'skipped']),
      ),
    )
    .all()
  for (const r of rows) {
    const ctx = deps().repoContext(r.repoId)
    if (!ctx) continue
    try {
      const gh = await deps().github(ctx.installationId)
      const kind: AbortKind =
        r.status === 'superseded' ? 'superseded' : r.skipReason === 'pr_closed' ? 'pr_closed' : 'cancelled'
      await completeCheck(
        gh,
        { owner: ctx.owner, repo: ctx.name },
        r.checkRunId,
        'cancelled',
        ABORT_COPY[kind].title,
        ABORT_COPY[kind].summary,
      )
      await settleStickyComment(gh, { owner: ctx.owner, repo: ctx.name }, r, kind, false)
    } catch (error) {
      console.warn('[squash] could not conclude abandoned check run:', error instanceof Error ? error.message : error)
    }
  }
}

export async function runReview(reviewId: string, opts: RunOptions = {}): Promise<void> {
  const attempt = opts.attempt ?? 1
  const maxAttempts = opts.maxAttempts ?? REVIEW_JOB_MAX_ATTEMPTS
  let review = loadReview(reviewId)
  if (!review || (review.status !== 'queued' && review.status !== 'running')) return

  const ctx = deps().repoContext(review.repoId)
  if (!isActiveRepo(ctx)) {
    finishRow(review, { status: 'skipped', skipReason: 'repo_unavailable' })
    return
  }
  const ref: RepoRef = { owner: ctx.owner, repo: ctx.name }
  const pr = loadPr(review.pullRequestId)
  if (pr?.state !== 'open') {
    finishRow(review, abortPatch('pr_closed'))
    await concludeAbandonedCheckRuns([review.id])
    return
  }
  if (pr.headSha !== review.headSha) {
    finishRow(review, abortPatch('superseded'))
    await concludeAbandonedCheckRuns([review.id])
    return
  }
  const settings = flatten(await resolveSettings(review.repoId))
  if (!settings.model) {
    finishRow(review, { status: 'skipped', skipReason: 'no_model' })
    await concludeAbandonedCheckRuns([review.id])
    return
  }
  const model = settings.model

  // An automatic trigger while a large review of an earlier commit of this PR is still running here:
  // that review finishes on its own commit, and this one is held back without fetching anything.
  if (isAutomaticTrigger(review.trigger)) {
    const self = review.id
    const busy = pendingReviews(pr.id).find((p) => p.id !== self && p.large)
    if (busy) {
      const parts = runningReviewParts(busy.id)
      const outcome = await holdBack({
        review,
        pr,
        ctx,
        ref,
        gh: null,
        checkRunId: review.checkRunId,
        reason: 'large_review_running',
        note: `squash was still reviewing \`${busy.headSha.slice(0, 7)}\`${parts ? ` (${parts} parts)` : ''} when this commit was pushed.`,
        notice: renderLargeReviewRunningNotice({ reviewingSha: busy.headSha, parts }),
        check: renderLargeReviewRunningCheck({ reviewingSha: busy.headSha, parts }),
      })
      if (outcome !== 'explicit') return
      review = loadReview(reviewId) as Review
    }
  }

  const providerKind =
    getDb().select({ kind: providers.kind }).from(providers).where(eq(providers.id, model.providerId)).get()?.kind ??
    null

  const controller = new AbortController()
  const onOuterAbort = () => controller.abort(opts.signal?.reason)
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
  const unregister = registerRunningReview(reviewId, controller)
  const signal = controller.signal
  const throwIfAborted = () => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }

  const startedAt = review.startedAt ?? new Date()
  getDb()
    .update(reviews)
    .set({ status: 'running', startedAt, providerId: model.providerId, providerKind, model: model.model, error: null })
    .where(eq(reviews.id, reviewId))
    .run()
  review = loadReview(reviewId) as Review
  const detailsUrl = reviewDetailsUrl(ctx.teamId, reviewId)
  const show = { summary: settings.prSummary, risk: settings.riskScore }
  // The first look (architecture §9.3b), once there is one: kept from an earlier attempt of this
  // review, or taken below as soon as the diff is known.
  let look: FirstLook | null = storedFirstLook(review)
  const shownLook = (): ShownFirstLook | null =>
    look ? { summary: show.summary ? look.summary : null, risk: show.risk ? look.risk : null } : null
  // Where the seconds go before the first look is on the pull request: logged when it is taken and
  // when it is posted, because "how soon" is the whole point of it and only a real run can say.
  const began = Date.now()
  const since = () => Date.now() - began
  const lap = { check: 0, checkout: 0, diff: 0 }
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  let lookTakenNow = false

  let stage: Stage = 'github'
  let gh: ReviewGitHub | null = null
  let ws: Workspace | null = null
  let checkRunId = review.checkRunId
  let coverage: ReviewCoverage | null = null
  // Check-run progress updates of a review in parts, chained so none lands after the final one.
  let progress: Promise<void> = Promise.resolve()
  let progressClosed = false
  try {
    gh = await deps().github(ctx.installationId)
    if (checkRunId) {
      await gh.updateCheckRun(ref, checkRunId, {
        status: 'in_progress',
        output: renderCheckInProgress(attempt, maxAttempts, review.error, null, shownLook()),
      })
    } else {
      checkRunId = (
        await gh.createCheckRun(ref, {
          headSha: review.headSha,
          detailsUrl,
          externalId: reviewId,
          output: renderCheckInProgress(1, maxAttempts, null, null, shownLook()),
        })
      ).id
      getDb().update(reviews).set({ checkRunId }).where(eq(reviews.id, reviewId)).run()
    }
    lap.check = since()

    stage = 'git'
    const token = await deps().gitToken(ctx.installationId)
    ws = await prepareWorkspace({
      reviewId,
      repoId: review.repoId,
      remoteUrl: deps().remoteUrl(ctx),
      token,
      prNumber: pr.number,
      baseRef: pr.baseRef,
      headSha: review.headSha,
      lastReviewedSha: pr.lastReviewedSha,
      isFork: pr.isFork,
      signal,
    })
    lap.checkout = since()
    const diff = await computeReviewDiff(ws, {
      lastReviewedSha: pr.lastReviewedSha,
      incremental: settings.incremental,
      signal,
    })
    lap.diff = since()
    getDb().update(reviews).set({ mode: diff.mode, baseSha: diff.fromSha }).where(eq(reviews.id, reviewId)).run()
    const rctx: ReviewContext = { mode: diff.mode, headSha: review.headSha, fromSha: diff.fromSha, detailsUrl }
    throwIfAborted()

    // Large PRs are reviewed only when asked (review/large.ts): decided on the whole PR, before any
    // model call. The trigger is read again: an explicit request may have landed while we fetched.
    const trigger = loadReview(reviewId)?.trigger ?? review.trigger
    const prParts = planParts(diff.prFiles)
    const hold = holdsBackLargePr({ trigger, parts: prParts.length, onRequest: largePrsOnRequest() })
    // A held-back PR that even an explicit request could not review gets the over-the-limit note.
    const over = diff.tooLarge ? null : checkCeiling(diff.stats, hold ? 'manual' : trigger)
    if (diff.tooLarge || over) {
      stage = 'github'
      const notice = over ? renderOverCeilingNotice(over) : renderTooLargeNotice(diff.tooLarge as string)
      const body = renderSummaryComment({
        show: { summary: false, risk: false },
        summary: null,
        risk: null,
        notice,
        openSeverities: openSeverities(pr.id),
        resolvedCount: resolvedCount(pr.id),
        ctx: null,
      }) as string
      const commentId = await upsertSummaryComment(gh, ref, {
        issueNumber: pr.number,
        commentId: pr.summaryCommentId,
        body,
      }).catch(() => pr.summaryCommentId)
      getDb().update(pullRequests).set({ summaryCommentId: commentId }).where(eq(pullRequests.id, pr.id)).run()
      finishRow(review, { status: 'skipped', skipReason: 'diff_too_large', error: null })
      await completeCheck(gh, ref, checkRunId, 'skipped', over ? overCeilingTitle(over) : 'Too large to review', notice)
      return
    }
    if (!diff.files.length) {
      const open = openSeverities(pr.id).length
      getDb().update(pullRequests).set({ lastReviewedSha: review.headSha }).where(eq(pullRequests.id, pr.id)).run()
      finishRow(review, { status: 'skipped', skipReason: 'no_changes', error: null })
      await completeCheck(
        gh,
        ref,
        checkRunId,
        open ? 'neutral' : 'success',
        'Nothing new to review',
        diff.excluded.length
          ? 'Only lockfiles, generated, vendored or binary files changed.'
          : 'These commits change nothing squash reviews (e.g. a merge of the base branch).',
      )
      return
    }
    // First look: a summary and risk for the whole PR from one short call without file tools,
    // posted before the review proper (which takes minutes) and before a large PR is held back.
    // It never fails the review: without it, the review's own summary and risk arrive as before.
    if (!look && (show.summary || show.risk)) {
      const earlier = getDb()
        .select({
          headSha: reviews.headSha,
          summary: reviews.summary,
          riskScore: reviews.riskScore,
          riskRationale: reviews.riskRationale,
        })
        .from(reviews)
        .where(and(eq(reviews.pullRequestId, pr.id), ne(reviews.id, reviewId), isNotNull(reviews.riskScore)))
        .orderBy(desc(reviews.createdAt))
        .limit(1)
        .get()
      try {
        const taken = await runFirstLook(await deps().engine(model.providerId), {
          model: model.model,
          signal,
          onTimeout: (n, error) =>
            console.warn(
              `[squash] review ${reviewId}: the first look got no answer on attempt ${n} (${error instanceof Error ? error.message : error}); trying once more`,
            ),
          input: {
            repoFullName: ctx.repo.fullName,
            pr: {
              number: pr.number,
              title: pr.title,
              body: pr.body ?? null,
              authorLogin: pr.authorLogin,
              baseRef: pr.baseRef,
              headRef: pr.headRef,
            },
            headSha: review.headSha,
            files: diff.prFiles,
            excluded: diff.excluded,
            previous: earlier ? { ...earlier, riskScore: earlier.riskScore as number } : null,
          },
        })
        look = taken
        lookTakenNow = true
        console.log(
          `[squash] review ${reviewId}: first look in ${secs(taken.durationMs)} on ${providerKind ?? '?'} ${model.model} (attempt ${taken.attempt}; ${taken.usage.inputTokens.toLocaleString('en-US')} in / ${taken.usage.outputTokens.toLocaleString('en-US')} out tokens${taken.queuedMs >= 1000 ? `; ${secs(taken.queuedMs)} of it queued behind another run on this provider` : ''}), ${secs(since())} after the review started (check run ${secs(lap.check)}, checkout ${secs(lap.checkout - lap.check)}, diff ${secs(lap.diff - lap.checkout)})`,
        )
      } catch (error) {
        throwIfAborted()
        console.warn(
          `[squash] review ${reviewId}: the first look did not work after ${secs(since() - lap.diff)}; the review goes on without it:`,
          error instanceof Error ? error.message : error,
        )
      }
      throwIfAborted()
      if (look) {
        const cost = sumUsage([look.usage])
        getDb()
          .update(reviews)
          .set({
            summary: look.summary,
            riskScore: look.risk.score,
            riskRationale: look.risk.rationale,
            inputTokens: cost.inputTokens,
            outputTokens: cost.outputTokens,
            costUsd: cost.costUsd,
          })
          .where(and(eq(reviews.id, reviewId), eq(reviews.status, 'running')))
          .run()
        getDb().update(pullRequests).set({ riskScore: look.risk.score }).where(eq(pullRequests.id, pr.id)).run()
      }
    }

    if (hold) {
      stage = 'github'
      const size = {
        files: new Set(diff.prFiles.map(filePath)).size,
        changedLines: diff.prFiles.reduce((n, f) => n + f.additions + f.deletions, 0),
        parts: prParts.length,
      }
      const since =
        diff.mode === 'incremental'
          ? { sha: diff.fromSha, changedLines: diff.stats.additions + diff.stats.deletions }
          : null
      const notice = renderLargePrNotice({ size, since })
      const outcome = await holdBack({
        review,
        pr,
        ctx,
        ref,
        gh,
        checkRunId,
        reason: 'large_pr',
        note: `${size.changedLines.toLocaleString('en-US')} changed lines in ${size.files.toLocaleString('en-US')} files: ${size.parts} parts.`,
        notice,
        check: withFirstLook({ title: largePrTitle(size), summary: notice }, shownLook(), false),
        look,
        show,
      })
      if (outcome !== 'explicit') return
      review = loadReview(reviewId) as Review
    }
    const parts = diff.mode === 'full' ? prParts : planParts(diff.files)
    // From here a push no longer stops this review: it finishes on its own commit (architecture §9.3a).
    if (parts.length > 1) markRunningReviewLarge(reviewId, parts.length)

    // The first look goes where people look, before the slow part starts: the sticky comment (which
    // says the review is still running) and the check run. Best effort; the review goes on. A retry
    // posts it again, which heals a comment the first attempt could not write.
    if (look) {
      stage = 'github'
      const body = renderSummaryComment({
        show,
        summary: look.summary,
        risk: look.risk,
        openSeverities: openSeverities(pr.id),
        resolvedCount: resolvedCount(pr.id),
        ctx: null,
        reviewing: { headSha: review.headSha, detailsUrl },
      })
      try {
        if (body) {
          const commentId = await upsertSummaryComment(gh, ref, {
            issueNumber: pr.number,
            commentId: loadPr(pr.id)?.summaryCommentId ?? null,
            body,
          })
          getDb().update(pullRequests).set({ summaryCommentId: commentId }).where(eq(pullRequests.id, pr.id)).run()
          if (lookTakenNow) {
            console.log(`[squash] review ${reviewId}: first look posted ${secs(since())} after the review started`)
          }
        }
        // (a review in parts reports its progress, with the first look, as soon as it starts)
        if (checkRunId && parts.length <= 1)
          await gh.updateCheckRun(ref, checkRunId, {
            status: 'in_progress',
            output: renderCheckInProgress(attempt, maxAttempts, review.error, null, shownLook()),
          })
      } catch (error) {
        console.warn(
          `[squash] review ${reviewId}: could not post the first look:`,
          error instanceof Error ? error.message : error,
        )
      }
      throwIfAborted()
    }

    stage = 'github'
    await syncReactions(gh, ref, pr.id)
    const existing = getDb().select().from(findings).where(eq(findings.pullRequestId, pr.id)).all()
    const open = existing.filter((f) => f.status === 'open')
    const shaByReview = new Map(
      getDb()
        .select({ id: reviews.id, headSha: reviews.headSha })
        .from(reviews)
        .where(eq(reviews.pullRequestId, pr.id))
        .all()
        .map((r) => [r.id, r.headSha]),
    )

    stage = 'other'
    const reviewRow = review
    const workspace = ws
    const loadRules = async (changedPaths: string[]): Promise<PromptRule[]> => {
      const loaded = await deps()
        .loadRules({
          repoId: reviewRow.repoId,
          changedPaths,
          workspaceDir: workspace.dir,
          ...(workspace.baseRulesDir ? { baseDir: workspace.baseRulesDir } : {}),
        })
        .catch((error: unknown) => {
          console.warn(
            '[squash] loading rules failed; reviewing without them:',
            error instanceof Error ? error.message : error,
          )
          return []
        })
      for (const notice of loaded.filter(isOmissionNotice))
        console.warn(`[squash] review ${reviewId}: rules over the size limit were left out. ${notice.content}`)
      return citableRules(loaded)
    }
    const previous =
      diff.mode === 'incremental'
        ? (getDb()
            .select({ summary: reviews.summary, riskScore: reviews.riskScore, riskRationale: reviews.riskRationale })
            .from(reviews)
            .where(and(eq(reviews.pullRequestId, pr.id), eq(reviews.status, 'completed')))
            .orderBy(desc(reviews.finishedAt))
            .limit(1)
            .get() ?? null)
        : null
    const promptPr = {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? null,
      authorLogin: pr.authorLogin,
      baseRef: pr.baseRef,
      headRef: pr.headRef,
    }
    const openForPrompt = (list: Finding[]) =>
      list.map((f) => ({ ...f, commitSha: shaByReview.get(f.reviewId) ?? null }))
    const workspaceDir = ws.dir

    let output: { summary: string; risk: { score: number; rationale: string } }
    let usage: { inputTokens: number; outputTokens: number; costUsd: number | null }
    let processed: ReturnType<typeof processReviewOutput>
    if (parts.length <= 1) {
      // One pass: exactly the review squash has always done.
      const rules = await loadRules(diff.changedPaths)
      const prompt = buildReviewPrompt({
        repoFullName: ctx.repo.fullName,
        pr: promptPr,
        mode: diff.mode,
        fromSha: diff.fromSha,
        headSha: review.headSha,
        files: diff.files,
        excluded: diff.excluded,
        rules,
        openFindings: openForPrompt(open),
        previous,
        allChangedPaths: diff.changedPaths,
        firstLook: look ? { summary: look.summary, risk: look.risk } : null,
      })

      stage = 'inference'
      const engine = await deps().engine(model.providerId)
      const result = await engine.run({
        model: model.model,
        system: reviewSystemPrompt,
        prompt,
        schema: reviewOutputSchema,
        workspaceDir,
        maxSteps: AGENT_LIMITS.maxSteps,
        timeoutMs: AGENT_LIMITS.timeoutMs,
        signal,
        mockOutput: () =>
          mockReviewOutput({
            files: diff.files,
            openFindings: open.map((f) => ({ id: f.id, path: f.path, title: f.title })),
            workspaceDir,
          }),
      })
      throwIfAborted()
      const parsed = reviewOutputSchema.parse(result.output)
      output = parsed
      usage = sumUsage([...(look ? [look.usage] : []), result.usage])
      processed = processReviewOutput({
        output: parsed,
        index: diff.index,
        rules,
        existing,
        openIds: new Set(open.map((f) => f.id)),
      })
    } else {
      // In parts (architecture §9.3a).
      const concurrency = Math.min(partConcurrency(providerKind), parts.length)
      const owners = partsByPath(parts)
      const openByPart = new Map<number, Finding[]>()
      for (const f of open) {
        const k = partForPath(f.path, parts, owners)
        openByPart.set(k, [...(openByPart.get(k) ?? []), f])
      }
      const rulesByPart = new Map<number, PromptRule[]>()
      const reviewGh = gh
      const runCheckRunId = checkRunId
      let failedSoFar = 0
      let lastProgressAt = 0
      const reportProgress = (done: number, force = false) => {
        if (!runCheckRunId || progressClosed) return
        const now = Date.now()
        if (!force && now - lastProgressAt < PROGRESS_EVERY_MS) return
        lastProgressAt = now
        const output = renderCheckInProgress(
          attempt,
          maxAttempts,
          reviewRow.error,
          { done, total: parts.length, failed: failedSoFar, concurrency },
          shownLook(),
        )
        progress = progress
          .then(() => reviewGh.updateCheckRun(ref, runCheckRunId, { status: 'in_progress', output }))
          .catch(() => undefined)
      }
      // A review in parts never takes the last review slot (the job queue's long lane): while
      // earlier large reviews fill that share, it waits here, its slot handed back, before any part.
      if (opts.enterLongLane) {
        const waitingSince = Date.now()
        let waited = false
        await opts.enterLongLane({
          signal,
          onWait: () => {
            waited = true
            console.log(
              `[squash] review ${reviewId}: waiting for an earlier large review to finish before its ${parts.length} parts start`,
            )
            if (!runCheckRunId) return
            const output = renderCheckWaitingForLargeReview(parts.length, shownLook())
            progress = progress
              .then(() => reviewGh.updateCheckRun(ref, runCheckRunId, { status: 'in_progress', output }))
              .catch(() => undefined)
          },
        })
        throwIfAborted()
        if (waited) console.log(`[squash] review ${reviewId}: its turn came after ${secs(Date.now() - waitingSince)}`)
      }
      reportProgress(0, true)
      console.log(
        `[squash] review ${reviewId}: ${diff.stats.files} files, ${diff.stats.additions + diff.stats.deletions} changed lines → ${parts.length} parts, ${concurrency} at a time`,
      )

      stage = 'inference'
      const engine = await deps().engine(model.providerId)
      const results: PartResult<ReviewOutput>[] = await runParts({
        parts,
        concurrency,
        signal,
        run: async (part, partSignal) => {
          let rules = rulesByPart.get(part.index)
          if (!rules) {
            rules = await loadRules(part.files.map(filePath))
            rulesByPart.set(part.index, rules)
          }
          const partOpen = openByPart.get(part.index) ?? []
          const prompt = buildReviewPrompt({
            repoFullName: ctx.repo.fullName,
            pr: promptPr,
            mode: diff.mode,
            fromSha: diff.fromSha,
            headSha: reviewRow.headSha,
            files: part.files,
            excluded: diff.excluded,
            rules,
            openFindings: openForPrompt(partOpen),
            previous: null,
            part: {
              index: part.index,
              count: parts.length,
              label: part.label,
              notes: part.notes,
              map: renderPartsMap(parts, part.index),
            },
          })
          const r = await engine.run({
            model: model.model,
            system: reviewSystemPrompt,
            prompt,
            schema: reviewOutputSchema,
            workspaceDir,
            maxSteps: AGENT_LIMITS.maxSteps,
            timeoutMs: AGENT_LIMITS.timeoutMs,
            signal: partSignal,
            // Calls someone is waiting on (first looks, single-pass reviews) go before parts.
            background: true,
            mockOutput: () =>
              mockReviewOutput({
                files: part.files,
                openFindings: partOpen.map((f) => ({ id: f.id, path: f.path, title: f.title })),
                workspaceDir,
              }),
          })
          return { ...r, output: reviewOutputSchema.parse(r.output) }
        },
        onPartDone: (r, done) => {
          if (!r.ok) {
            failedSoFar++
            console.warn(
              `[squash] review ${reviewId}: part ${r.part.index}/${parts.length} (${r.part.label}) not reviewed after ${r.attempts} attempt(s): ${r.failure.message}`,
            )
          }
          reportProgress(done)
        },
      })
      progressClosed = true
      await progress
      throwIfAborted()

      const done = results.filter((r): r is Extract<PartResult<ReviewOutput>, { ok: true }> => r.ok)
      const notDone = results.filter((r): r is Extract<PartResult<ReviewOutput>, { ok: false }> => !r.ok)
      const totalLines = parts.reduce((n, p) => n + p.changedLines, 0)
      const missingLines = notDone.reduce((n, r) => n + r.part.changedLines, 0)
      // Honesty rule: a review that covers less than half the change is not published as a
      // review of the PR; it fails (and retries as a whole) like a single pass would.
      if (notDone.length && (!done.length || missingLines * 2 > totalLines)) {
        const first = notDone[0] as Extract<PartResult<ReviewOutput>, { ok: false }>
        if (!done.length) throw first.error
        throw Object.assign(
          new Error(`${notDone.length} of ${parts.length} parts could not be reviewed (${first.failure.message})`),
          {
            kind: first.failure.code,
            retryable: first.failure.retry,
            retryAfterMs: (first.error as { retryAfterMs?: number } | null)?.retryAfterMs,
          },
        )
      }

      // Combine: every part's findings go through post-processing as one answer.
      const rules: PromptRule[] = []
      const findingsOut: ReviewFindingOutput[] = []
      const resolvedOut: ReviewOutput['resolved'] = []
      let outsidePart = 0
      for (const r of done) {
        // Rule cite ids are per prompt (`file:<path>#i` can differ between parts): make them unique.
        const prefix = `p${r.part.index}:`
        for (const rule of rulesByPart.get(r.part.index) ?? []) rules.push({ ...rule, citeId: prefix + rule.citeId })
        for (const f of r.output.findings) {
          const path = diff.index.resolvePath(f.path) ?? f.path
          const own = owners.get(path)
          if (own && !own.includes(r.part.index)) {
            outsidePart++
            continue
          }
          findingsOut.push({ ...f, ...(f.ruleId ? { ruleId: prefix + f.ruleId } : {}) })
        }
        resolvedOut.push(...r.output.resolved)
      }
      if (outsidePart)
        console.log(`[squash] review ${reviewId}: ${outsidePart} finding(s) on another part's files left to that part`)
      processed = processReviewOutput({
        output: { summary: '', risk: { score: 1, rationale: '' }, findings: findingsOut, resolved: resolvedOut },
        index: diff.index,
        rules,
        existing,
        openIds: new Set(open.map((f) => f.id)),
        maxFindings: findingCap(parts.length),
      })

      // One summary and risk for the whole PR, not the last part's.
      const usages = [...(look ? [look.usage] : []), ...done.map((r) => r.usage)]
      const partSummaries = parts.map((part) => {
        const r = done.find((x) => x.part.index === part.index)
        return {
          index: part.index,
          label: part.label,
          files: part.files,
          changedLines: part.changedLines,
          result: r ? { summary: r.output.summary, risk: r.output.risk } : null,
        }
      })
      let combined: CombinedSummary
      try {
        const res = await engine.run({
          model: model.model,
          system: COMBINE_SYSTEM,
          prompt: buildCombinePrompt({
            repoFullName: ctx.repo.fullName,
            pr: promptPr,
            mode: diff.mode,
            previous,
            parts: partSummaries.map((p) => ({ ...p, files: p.files.length })),
            findings: processed.findings.map((f) => ({ severity: f.severity, path: f.path, title: f.title })),
            firstLook: look ? { summary: look.summary, risk: look.risk } : null,
          }),
          schema: combinedSummarySchema,
          maxSteps: COMBINE_LIMITS.maxSteps,
          timeoutMs: COMBINE_LIMITS.timeoutMs,
          signal,
          mockOutput: () => mockCombinedSummary({ parts: partSummaries }),
        })
        combined = combinedSummarySchema.parse(res.output)
        usages.push(res.usage)
      } catch (error) {
        throwIfAborted()
        console.warn(
          `[squash] review ${reviewId}: combining the parts' summaries did not work, using the parts' own:`,
          error instanceof Error ? error.message : error,
        )
        combined = fallbackCombinedSummary(partSummaries)
      }
      throwIfAborted()
      output = combined
      usage = sumUsage(usages)

      const excluded: Partial<Record<ExclusionReason, number>> = {}
      for (const e of diff.excluded) excluded[e.reason] = (excluded[e.reason] ?? 0) + 1
      coverage = {
        parts: parts.length,
        files: new Set(diff.files.map(filePath)).size,
        changedLines: totalLines,
        unreviewed: notDone.map((r) => ({
          index: r.part.index,
          label: r.part.label,
          paths: [...new Set(r.part.files.map(filePath))],
          changedLines: r.part.changedLines,
          reason: r.failure.message,
        })),
        excluded,
        overCap: processed.dropped.filter((d) => d.reason === 'over_cap').length,
      }
      rctx.coverage = coverage
    }

    // Never post on a PR that closed meanwhile. A single pass whose head has moved on is discarded
    // (the newer head gets its own review); a review in parts is published on the commit it
    // reviewed, saying so: redoing every part on each push is what large reviews must not do.
    const fresh = loadPr(pr.id)
    if (fresh?.state !== 'open') throw new ReviewAbortedError('pr_closed')
    if (fresh.headSha !== review.headSha) {
      if (parts.length <= 1) throw new ReviewAbortedError('superseded')
      stage = 'git'
      const inPr = await workspace.stillInPr(review.headSha, fresh.headSha)
      throwIfAborted()
      rctx.behind = {
        prHeadSha: fresh.headSha,
        inPr,
        incrementalNext: settings.incremental && !coverage?.unreviewed.length && inPr !== false,
      }
      console.log(
        `[squash] review ${reviewId}: the PR moved on to ${fresh.headSha.slice(0, 7)}; publishing on ${review.headSha.slice(0, 7)}${inPr === false ? ' (no longer part of the PR)' : ''}`,
      )
    }

    stage = 'github'
    const published = await publishReview(gh, ref, {
      pullNumber: pr.number,
      commitId: review.headSha,
      ctx: rctx,
      findings: processed.findings,
    })

    const partialNote = coverage?.unreviewed.length
      ? `Partly reviewed: ${coverage.unreviewed.length} of ${coverage.parts} parts could not be reviewed (${coverage.unreviewed
          .map((u) => `part ${u.index}, ${u.label}: ${u.reason}`)
          .join('; ')})`.slice(0, 2000)
      : null

    // Persist immediately after posting: from here on nothing may throw into a retry, or the
    // review would be posted twice.
    const now = new Date()
    const finishedReview = review
    const fixed = getDb().transaction((tx) => {
      if (processed.findings.length) {
        tx.insert(findings)
          .values(
            processed.findings.map((f) => ({
              id: f.id,
              teamId: ctx.teamId,
              repoId: finishedReview.repoId,
              pullRequestId: pr.id,
              reviewId,
              fingerprint: f.fingerprint,
              path: f.path,
              startLine: f.startLine,
              line: f.line,
              side: f.side,
              severity: f.severity,
              category: f.category,
              title: f.title,
              body: f.body,
              suggestion: f.suggestion,
              ruleId: f.ruleId,
              githubCommentId: published.commentIds.get(f.id) ?? null,
              createdAt: now,
            })),
          )
          .run()
      }
      const fixedRows = tx
        .update(findings)
        .set({ status: 'resolved', resolution: 'fixed', resolvedAt: now, resolvedInReviewId: reviewId })
        .where(
          and(
            inArray(
              findings.id,
              processed.resolved.map((r) => r.findingId),
            ),
            eq(findings.status, 'open'),
          ),
        )
        .returning()
        .all()
      tx.update(reviews)
        .set({
          status: 'completed',
          summary: output.summary,
          riskScore: output.risk.score,
          riskRationale: output.risk.rationale,
          findingsCount: processed.findings.length,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
          githubReviewId: published.githubReviewId,
          // A partial review completes (its findings are real and posted) but says what it missed.
          error: partialNote,
          finishedAt: now,
          durationMs: now.getTime() - startedAt.getTime(),
        })
        .where(eq(reviews.id, reviewId))
        .run()
      // A partial review does not advance lastReviewedSha: the next review (incremental from the
      // last complete one, or full) covers what this one could not.
      tx.update(pullRequests)
        .set(
          partialNote
            ? { riskScore: output.risk.score }
            : { lastReviewedSha: finishedReview.headSha, riskScore: output.risk.score },
        )
        .where(eq(pullRequests.id, pr.id))
        .run()
      return fixedRows
    })

    await afterPublish({
      gh,
      ref,
      pr,
      reviewId,
      headSha: review.headSha,
      published,
      fixed,
      processed,
      settings,
      output,
      rctx,
      checkRunId,
    })
  } catch (error) {
    progressClosed = true
    await progress
    await handleFailure({
      error,
      review,
      gh,
      ref,
      checkRunId,
      stage,
      signal,
      outerSignal: opts.signal,
      attempt,
      maxAttempts,
      look: shownLook(),
    })
  } finally {
    opts.signal?.removeEventListener('abort', onOuterAbort)
    unregister()
    if (ws) await ws.cleanup().catch((e: unknown) => console.warn('[squash] workspace cleanup failed:', e))
  }
}

/**
 * Hold an automatic trigger back (a large PR, or a large review of an earlier commit still running)
 * and say so where the author looks: the `squash` check on this commit and the sticky comment (an
 * earlier summary is kept; the notice replaces any earlier notice). The DB row is recorded first
 * (`recordHeldBack`: one refreshed row per PR); GitHub is best effort. No model is involved.
 */
async function holdBack(a: {
  review: Review
  pr: PullRequest
  ctx: RepoContext & { teamId: string }
  ref: RepoRef
  gh: ReviewGitHub | null
  checkRunId: number | null
  reason: HeldReason
  note: string
  notice: string
  check: CheckOutput
  /** The first look, when one was taken: the comment then leads with it, under the notice. */
  look?: FirstLook | null
  show?: { summary: boolean; risk: boolean }
}): Promise<'held' | 'explicit' | 'gone'> {
  const held = recordHeldBack({ reviewId: a.review.id, reason: a.reason, note: a.note })
  if (held.outcome !== 'held') return held.outcome
  console.log(`[squash] review ${a.review.id}: held back (${a.reason}); ${a.note}`)
  const db = getDb()
  try {
    const gh = a.gh ?? (await deps().github(a.ctx.installationId))
    const detailsUrl = reviewDetailsUrl(a.ctx.teamId, held.keptId)
    let checkRunId = a.checkRunId
    if (!checkRunId) {
      checkRunId = (
        await gh.createCheckRun(a.ref, {
          headSha: a.review.headSha,
          detailsUrl,
          externalId: held.keptId,
          output: a.check,
        })
      ).id
      db.update(reviews).set({ checkRunId }).where(eq(reviews.id, held.keptId)).run()
    }
    await gh
      .updateCheckRun(a.ref, checkRunId, {
        status: 'completed',
        conclusion: 'skipped',
        output: a.check,
        // the row this check was created for may have been folded into the PR's held-back row
        ...(held.keptId !== a.review.id ? { detailsUrl } : {}),
      })
      .catch((error: unknown) =>
        console.warn('[squash] could not complete the check run:', error instanceof Error ? error.message : error),
      )

    const current = await gh.findBotIssueComment(a.ref, { issueNumber: a.pr.number, marker: SUMMARY_MARKER })
    const counts = { openSeverities: openSeverities(a.pr.id), resolvedCount: resolvedCount(a.pr.id), ctx: null }
    // With a first look of this commit the comment is written afresh around it; without one, an
    // earlier summary stays under the notice.
    const fresh =
      a.look && a.show
        ? renderSummaryComment({
            show: a.show,
            summary: a.look.summary,
            risk: a.look.risk,
            notice: a.notice,
            ...counts,
          })
        : null
    const body =
      fresh ??
      withSummaryNotice(current?.body ?? null, a.notice, {
        show: { summary: false, risk: false },
        summary: null,
        risk: null,
        ...counts,
      })
    // The same notice as last push: leave the comment alone (no edit, no notification).
    if (current && current.body === body) return 'held'
    const commentId = await upsertSummaryComment(gh, a.ref, {
      issueNumber: a.pr.number,
      commentId: current?.id ?? loadPr(a.pr.id)?.summaryCommentId ?? null,
      body,
    })
    db.update(pullRequests).set({ summaryCommentId: commentId }).where(eq(pullRequests.id, a.pr.id)).run()
  } catch (error) {
    console.warn(
      `[squash] review ${a.review.id}: could not post the held-back notice:`,
      error instanceof Error ? error.message : error,
    )
  }
  return 'held'
}

/**
 * A review ended without posting. The sticky comment must not go on saying it is running:
 * - the first look's "review in progress" line (architecture §9.3b) is replaced by how it ended;
 * - a "still reviewing" notice that a held-back push left for a review in parts is replaced by the
 *   same news (only when it was cancelled or failed on an open PR: a superseding request rewrites
 *   the comment itself), and then the progress line just goes, since the notice says it.
 * Best effort.
 */
async function settleStickyComment(
  gh: ReviewGitHub | null,
  ref: RepoRef,
  review: Pick<Review, 'id' | 'pullRequestId' | 'headSha'>,
  how: ReviewEnding,
  wasLarge: boolean,
): Promise<void> {
  const pr = loadPr(review.pullRequestId)
  if (!gh || !pr) return
  // Only a review that took a first look, or a review in parts, can have left anything there.
  const looked = loadReview(review.id)?.riskScore != null
  const mayHaveNotice = wasLarge && (how === 'cancelled' || how === 'failed') && pr.state === 'open'
  if (!looked && !mayHaveNotice) return
  try {
    const current = await gh.findBotIssueComment(ref, { issueNumber: pr.number, marker: SUMMARY_MARKER })
    if (!current) return
    let body = current.body
    const notice = mayHaveNotice && body.includes(runningNoticeLead(review.headSha))
    if (notice)
      body = withSummaryNotice(body, renderLargeReviewStoppedNotice(review.headSha, how as 'cancelled' | 'failed'), {
        show: { summary: false, risk: false },
        summary: null,
        risk: null,
        openSeverities: [],
        resolvedCount: 0,
        ctx: null,
      })
    body = withReviewEnded(body, review.headSha, notice ? null : how) ?? body
    if (body === current.body) return
    await upsertSummaryComment(gh, ref, { issueNumber: pr.number, commentId: current.id, body })
  } catch (error) {
    console.warn('[squash] could not update the summary comment:', error instanceof Error ? error.message : error)
  }
}

/** Everything after the review is posted and persisted. Best effort: never throws. */
async function afterPublish(a: {
  gh: ReviewGitHub
  ref: RepoRef
  pr: PullRequest
  reviewId: string
  headSha: string
  published: Awaited<ReturnType<typeof publishReview>>
  fixed: Finding[]
  processed: ReturnType<typeof processReviewOutput>
  settings: { prSummary: boolean; riskScore: boolean }
  output: { summary: string; risk: { score: number; rationale: string } }
  rctx: ReviewContext
  checkRunId: number | null
}): Promise<void> {
  const db = getDb()
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (error) {
      console.warn(`[squash] review ${a.reviewId}: ${what} failed:`, error instanceof Error ? error.message : error)
    }
  }

  // Thread ids for the new comments (and any fixed finding that is missing one).
  await step('thread lookup', async () => {
    const wanted = [
      ...a.published.commentIds.values(),
      ...a.fixed.filter((f) => f.githubCommentId && !f.githubThreadId).map((f) => f.githubCommentId as number),
    ]
    const threads = await threadIdsForComments(a.gh, a.ref, a.pr.number, wanted)
    for (const [commentId, threadId] of threads) {
      db.update(findings).set({ githubThreadId: threadId }).where(eq(findings.githubCommentId, commentId)).run()
      for (const f of a.fixed) if (f.githubCommentId === commentId) f.githubThreadId = threadId
    }
  })

  await step('announcing fixed findings', async () => {
    const reasons = new Map(a.processed.resolved.map((r) => [r.findingId, r.reason]))
    await announceFixed(a.gh, a.ref, {
      pullNumber: a.pr.number,
      headSha: a.headSha,
      fixed: a.fixed.map((f) => ({
        commentId: f.githubCommentId,
        threadId: f.githubThreadId,
        reason: reasons.get(f.id) ?? '',
      })),
    })
  })

  const open = openSeverities(a.pr.id)
  await step('summary comment', async () => {
    const body = renderSummaryComment({
      show: { summary: a.settings.prSummary, risk: a.settings.riskScore },
      summary: a.output.summary,
      risk: a.output.risk,
      openSeverities: open,
      resolvedCount: resolvedCount(a.pr.id),
      ctx: a.rctx,
    })
    if (!body) return
    const current = loadPr(a.pr.id)
    const id = await upsertSummaryComment(a.gh, a.ref, {
      issueNumber: a.pr.number,
      commentId: current?.summaryCommentId ?? null,
      body,
    })
    db.update(pullRequests).set({ summaryCommentId: id }).where(eq(pullRequests.id, a.pr.id)).run()
  })

  const check = renderCheckCompleted({
    newFindings: a.processed.findings,
    openSeverities: open,
    resolvedNow: a.fixed.length,
    ctx: a.rctx,
  })
  await completeCheck(a.gh, a.ref, a.checkRunId, check.conclusion, check.output.title, check.output.summary)
}

async function handleFailure(a: {
  error: unknown
  review: Review
  gh: ReviewGitHub | null
  ref: RepoRef
  checkRunId: number | null
  stage: Stage
  signal: AbortSignal
  outerSignal?: AbortSignal
  attempt: number
  maxAttempts: number
  /** The first look, as shown, so the check run keeps saying the risk while a retry waits. */
  look?: ShownFirstLook | null
}): Promise<void> {
  // A review in parts that ends without posting: a "still reviewing" notice it left on the sticky
  // comment (via a held-back push) must not outlive it.
  const wasLarge = runningReviewParts(a.review.id) !== null
  const reason = a.signal.reason
  const abort =
    a.error instanceof ReviewAbortedError
      ? a.error
      : a.signal.aborted && reason instanceof ReviewAbortedError
        ? reason
        : a.error instanceof HeadUnavailableError
          ? new ReviewAbortedError('superseded')
          : null
  if (abort) {
    finishRow(a.review, { ...abortPatch(abort.kind), error: null })
    const copy = ABORT_COPY[abort.kind]
    await completeCheck(a.gh, a.ref, a.checkRunId, 'cancelled', copy.title, copy.summary)
    await settleStickyComment(a.gh, a.ref, a.review, abort.kind, wasLarge)
    return
  }
  // Worker shutdown: let the queue put the job back; the row stays `running` and resumes.
  if (a.outerSignal?.aborted) throw a.error

  const failure = classifyFailure(a.error, a.stage)
  console.error(`[squash] review ${a.review.id} failed at ${a.stage} (attempt ${a.attempt}/${a.maxAttempts}):`, a.error)
  if (failure.retry && a.attempt < a.maxAttempts) {
    getDb().update(reviews).set({ status: 'queued', error: failure.message }).where(eq(reviews.id, a.review.id)).run()
    if (a.gh && a.checkRunId) {
      await a.gh
        .updateCheckRun(a.ref, a.checkRunId, {
          status: 'in_progress',
          output: renderCheckInProgress(a.attempt + 1, a.maxAttempts, failure.message, null, a.look),
        })
        .catch(() => undefined)
    }
    // A rate-limited provider usually says when to come back (InferenceError.retryAfterMs): wait
    // that long instead of the queue's generic backoff.
    throw withRetryAfter(a.error)
  }
  finishRow(a.review, { status: 'failed', error: failure.message })
  await settleStickyComment(a.gh, a.ref, a.review, 'failed', wasLarge)
  await completeCheck(
    a.gh,
    a.ref,
    a.checkRunId,
    'neutral',
    'Review failed',
    `squash could not review this commit. ${failure.message}${failure.retry ? ` (gave up after ${a.attempt} attempts)` : ''}`,
  )
  throw new PermanentJobError(failure.message)
}
