import { and, eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { type PullRequest, pullRequests, teams } from '../db/schema'
import { getEnv } from '../env'
import type { RepoContext } from '../github/context'
import type {
  IssueCommentEvent,
  PullRequestEvent,
  PullRequestReviewCommentEvent,
  PullRequestReviewThreadEvent,
} from '../github/types'
import { enqueue } from '../jobs/queue'
import { flatten, resolveSettings } from '../settings/resolve'
import { type Command, isBotUser, isTrustedAssociation, parseCommand } from './commands'
import { deps } from './deps'
import type { PullRequestInfo, RepoRef, ReviewGitHub } from './github'
import { renderCommandFailedReply, renderNoModelReply, renderRememberReply } from './render'
import { applyThreadState } from './resolution'
import { concludeAbandonedCheckRuns, isActiveRepo } from './run'
import {
  completedReviewCount,
  pendingReviews,
  recordVisibleSkip,
  scheduleReview,
  stopPendingReviews,
  upgradeToManual,
} from './schedule'
import { decideReview, type TriggerDecision, type TriggerEvent } from './trigger'

// GitHub events → review pipeline (architecture §6/§9.1). Called by the webhook router with raw
// payloads. Events for repos squash doesn't act on (unknown, unwatched, unclaimed org, archived)
// return immediately after one indexed lookup and never throw.

export type { IssueCommentEvent, PullRequestEvent, PullRequestReviewCommentEvent, PullRequestReviewThreadEvent }

type ActiveContext = RepoContext & { teamId: string }

function activeContext(githubRepoId: number | undefined | null): ActiveContext | null {
  if (typeof githubRepoId !== 'number') return null
  const ctx = deps().repoContextByGithubId(githubRepoId)
  return isActiveRepo(ctx) ? ctx : null
}

const refOf = (ctx: RepoContext): RepoRef => ({ owner: ctx.owner, repo: ctx.name })

// ── pull_requests rows ──────────────────────────────────────────────────────────────────────────

/** The subset of a webhook `pull_request` object we read. */
interface PrPayload {
  number: number
  id: number
  title: string
  body?: string | null
  user?: { login?: string; avatar_url?: string } | null
  author_association?: string
  state: string
  merged?: boolean | null
  merged_at?: string | null
  closed_at?: string | null
  updated_at: string
  draft?: boolean
  base: { ref: string; repo: { full_name: string } }
  head: { ref: string; sha: string; repo?: { full_name: string } | null }
}

export function prInfoFromPayload(p: PrPayload): PullRequestInfo {
  return {
    number: p.number,
    githubId: p.id,
    title: p.title,
    body: p.body ?? null,
    authorLogin: p.user?.login ?? 'ghost',
    authorAvatarUrl: p.user?.avatar_url ?? null,
    authorAssociation: p.author_association ?? null,
    state: p.state === 'open' ? 'open' : 'closed',
    merged: !!p.merged || !!p.merged_at,
    draft: !!p.draft,
    baseRef: p.base.ref,
    headRef: p.head.ref,
    headSha: p.head.sha,
    // A deleted fork has head.repo = null; it is still a fork PR.
    isFork: !p.head.repo || p.head.repo.full_name !== p.base.repo.full_name,
    updatedAt: new Date(p.updated_at),
    closedAt: p.closed_at ? new Date(p.closed_at) : null,
    mergedAt: p.merged_at ? new Date(p.merged_at) : null,
  }
}

/**
 * Insert or update the PR row. `updatedAt` mirrors GitHub's `updated_at`, so a delivery that arrives
 * out of order (older than what is stored) cannot roll the head or state back.
 */
export function upsertPullRequest(ctx: ActiveContext, info: PullRequestInfo): PullRequest {
  const db = getDb()
  const values = {
    teamId: ctx.teamId,
    repoId: ctx.repo.id,
    number: info.number,
    githubId: info.githubId,
    title: info.title,
    body: info.body,
    authorLogin: info.authorLogin,
    authorAvatarUrl: info.authorAvatarUrl,
    state: info.merged ? ('merged' as const) : info.state,
    draft: info.draft,
    baseRef: info.baseRef,
    headRef: info.headRef,
    headSha: info.headSha,
    isFork: info.isFork,
    updatedAt: info.updatedAt,
    closedAt: info.state === 'open' ? null : (info.closedAt ?? new Date()),
    mergedAt: info.merged ? (info.mergedAt ?? new Date()) : null,
  }
  const existing = db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.repoId, ctx.repo.id), eq(pullRequests.number, info.number)))
    .get()
  if (!existing) {
    return db
      .insert(pullRequests)
      .values({ id: newId('pr'), createdAt: info.updatedAt, ...values })
      .onConflictDoUpdate({ target: [pullRequests.repoId, pullRequests.number], set: values })
      .returning()
      .get()
  }
  if (existing.updatedAt.getTime() > info.updatedAt.getTime()) return existing
  return db.update(pullRequests).set(values).where(eq(pullRequests.id, existing.id)).returning().get()
}

// ── trigger ─────────────────────────────────────────────────────────────────────────────────────

export async function decideAndAct(args: {
  ctx: ActiveContext
  pr: PullRequest
  event: TriggerEvent
  authorAssociation: string | null
  requestedBy?: string | null
}): Promise<TriggerDecision> {
  const s = flatten(await resolveSettings(args.ctx.repo.id))
  const decision = decideReview({
    event: args.event,
    settings: { triggerMode: s.triggerMode, reviewDrafts: s.reviewDrafts, hasModel: !!s.model },
    pr: {
      state: args.pr.state,
      draft: args.pr.draft,
      headSha: args.pr.headSha,
      lastReviewedSha: args.pr.lastReviewedSha,
      authorAssociation: args.authorAssociation,
    },
    repo: { private: args.ctx.repo.private },
    history: { completed: completedReviewCount(args.pr.id), pending: pendingReviews(args.pr.id) },
    requestedBy: args.requestedBy ?? null,
  })
  if (decision.action === 'upgrade') {
    if (upgradeToManual(decision)) {
      await concludeAbandonedCheckRuns(decision.supersede)
      return decision
    }
    // It finished in the meantime: queue the explicit review like any other.
    const review: TriggerDecision = {
      action: 'review',
      trigger: 'manual',
      requestedBy: decision.requestedBy,
      supersede: decision.supersede,
      alongside: [],
    }
    scheduleReview({ pr: args.pr, ...review })
    await concludeAbandonedCheckRuns(decision.supersede)
    return review
  }
  if (decision.action === 'review') {
    scheduleReview({
      pr: args.pr,
      trigger: decision.trigger,
      requestedBy: decision.requestedBy,
      supersede: decision.supersede,
      alongside: decision.alongside,
    })
    await concludeAbandonedCheckRuns(decision.supersede)
  } else if (decision.visible) {
    recordVisibleSkip({
      pr: args.pr,
      trigger: decision.trigger,
      requestedBy: decision.requestedBy,
      reason: decision.reason,
    })
  }
  return decision
}

const PR_TRIGGERS: Partial<Record<string, TriggerEvent>> = {
  opened: 'opened',
  reopened: 'reopened',
  synchronize: 'synchronize',
  ready_for_review: 'ready_for_review',
}

const PR_ACTIONS_WE_TRACK = new Set([
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
  'converted_to_draft',
  'edited',
  'closed',
])

export async function handlePullRequestEvent(payload: PullRequestEvent): Promise<void> {
  if (!PR_ACTIONS_WE_TRACK.has(payload.action)) return
  const ctx = activeContext(payload.repository?.id)
  if (!ctx) return
  const p = payload.pull_request as unknown as PrPayload
  const pr = upsertPullRequest(ctx, prInfoFromPayload(p))

  if (payload.action === 'closed') {
    await onPullRequestClosed(pr)
    return
  }
  const event = PR_TRIGGERS[payload.action]
  if (event) await decideAndAct({ ctx, pr, event, authorAssociation: p.author_association ?? null })
}

async function onPullRequestClosed(pr: PullRequest): Promise<void> {
  const stopped = stopPendingReviews(pr.id, 'pr_closed')
  await concludeAbandonedCheckRuns(stopped)
  // Reaction sync + learning hand-off talk to GitHub/the model: do them in a job.
  await enqueue('review.pr_closed', { pullRequestId: pr.id }, { dedupeKey: `pr_closed:${pr.id}`, maxAttempts: 3 })
}

// ── comment commands ────────────────────────────────────────────────────────────────────────────

interface CommandSource {
  ctx: ActiveContext
  prNumber: number
  commentId: number
  target: 'issue_comment' | 'review_comment'
  login: string
  htmlUrl: string
  /** For review-comment commands: the PR object from the payload (saves a GitHub round trip). */
  prPayload?: PrPayload
}

async function commandFor(body: string | null | undefined): Promise<Command | null> {
  if (!body || !/squash/i.test(body)) return null
  const slug = await deps()
    .appSlug()
    .catch(() => null)
  return parseCommand(body, slug ? [slug] : [])
}

function teamSlug(teamId: string): string | null {
  return getDb().select({ slug: teams.slug }).from(teams).where(eq(teams.id, teamId)).get()?.slug ?? null
}

function repoPageUrl(ctx: ActiveContext, tab: 'settings' | 'rules'): string | null {
  const slug = teamSlug(ctx.teamId)
  if (!slug) return null
  return `${getEnv().SQUASH_URL}/t/${slug}/orgs/${encodeURIComponent(ctx.org.accountLogin)}/${encodeURIComponent(ctx.repo.name)}/${tab}`
}

async function reply(gh: ReviewGitHub, src: CommandSource, body: string): Promise<void> {
  if (src.target === 'review_comment')
    await gh.replyToReviewComment(refOf(src.ctx), { pullNumber: src.prNumber, commentId: src.commentId, body })
  else await gh.createIssueComment(refOf(src.ctx), { issueNumber: src.prNumber, body })
}

async function acknowledge(gh: ReviewGitHub, src: CommandSource): Promise<void> {
  await gh
    .addReaction(refOf(src.ctx), { target: src.target, commentId: src.commentId, content: 'eyes' })
    .catch((e: unknown) => console.warn('[squash] could not react to command:', e instanceof Error ? e.message : e))
}

async function runCommand(command: Command, src: CommandSource): Promise<void> {
  const gh = await deps().github(src.ctx.installationId)
  await acknowledge(gh, src)

  if (command.kind === 'remember') {
    try {
      await deps().rememberRule({
        repoId: src.ctx.repo.id,
        text: command.text,
        authorLogin: src.login,
        sourceUrl: src.htmlUrl,
      })
      await reply(gh, src, renderRememberReply(command.text, repoPageUrl(src.ctx, 'rules')))
    } catch (error) {
      // The rules module's AppErrors (duplicate of a disabled rule, too long, …) are written to be
      // posted back on the PR; anything else gets a generic apology.
      if (!isAppError(error)) console.error('[squash] @squash remember failed:', error)
      const message =
        isAppError(error) && error.code !== 'INTERNAL' ? error.message : renderCommandFailedReply('save that')
      await reply(gh, src, message).catch(() => undefined)
    }
    return
  }

  // `@squash review`: always use GitHub's current view of the PR (the stored row may be stale or
  // missing if the repo was watched after the PR opened).
  const info = src.prPayload ? prInfoFromPayload(src.prPayload) : await gh.getPullRequest(refOf(src.ctx), src.prNumber)
  const pr = upsertPullRequest(src.ctx, info)
  const decision = await decideAndAct({
    ctx: src.ctx,
    pr,
    event: 'manual',
    authorAssociation: info.authorAssociation,
    requestedBy: src.login,
  })
  if (decision.action === 'skip' && decision.visible && decision.reason === 'no_model')
    await reply(gh, src, renderNoModelReply(repoPageUrl(src.ctx, 'settings')))
  else if (decision.action === 'skip' && decision.reason === 'pr_not_open')
    await reply(gh, src, "This pull request is closed, so there's nothing to review.")
}

interface CommentPayload {
  id: number
  body?: string | null
  html_url: string
  author_association?: string
  user?: { login?: string; type?: string } | null
  performed_via_github_app?: unknown
}

/** Shared gate: created, human, trusted, and actually a command. */
async function commandFromComment(action: string, comment: CommentPayload): Promise<Command | null> {
  if (action !== 'created') return null
  if (isBotUser(comment.user) || comment.performed_via_github_app) return null
  if (!isTrustedAssociation(comment.author_association)) return null
  return commandFor(comment.body)
}

export async function handleIssueCommentEvent(payload: IssueCommentEvent): Promise<void> {
  if (payload.action !== 'created' || !payload.issue?.pull_request) return
  const ctx = activeContext(payload.repository?.id)
  if (!ctx) return
  const comment = payload.comment as unknown as CommentPayload
  const command = await commandFromComment(payload.action, comment)
  if (!command) return
  await runCommand(command, {
    ctx,
    prNumber: payload.issue.number,
    commentId: comment.id,
    target: 'issue_comment',
    login: comment.user?.login ?? 'unknown',
    htmlUrl: comment.html_url,
  })
}

export async function handleReviewCommentEvent(payload: PullRequestReviewCommentEvent): Promise<void> {
  if (payload.action !== 'created') return
  const ctx = activeContext(payload.repository?.id)
  if (!ctx) return
  const comment = payload.comment as unknown as CommentPayload
  const command = await commandFromComment(payload.action, comment)
  if (!command) return
  const prPayload = payload.pull_request as unknown as PrPayload
  await runCommand(command, {
    ctx,
    prNumber: prPayload.number,
    commentId: comment.id,
    target: 'review_comment',
    login: comment.user?.login ?? 'unknown',
    htmlUrl: comment.html_url,
    // The review-comment payload's PR object lacks `merged`/`draft` on some actions; fetch instead
    // when anything looks off.
    prPayload: prPayload.head?.sha && prPayload.updated_at ? prPayload : undefined,
  })
}

// ── review threads ──────────────────────────────────────────────────────────────────────────────

export async function handleReviewThreadEvent(payload: PullRequestReviewThreadEvent): Promise<void> {
  if (payload.action !== 'resolved' && payload.action !== 'unresolved') return
  // Thread state is tracked for any repo squash knows (even if no longer watched): the findings exist.
  const repoId = payload.repository?.id
  if (typeof repoId !== 'number' || !deps().repoContextByGithubId(repoId)) return
  const thread = payload.thread as unknown as { node_id?: string; comments?: Array<{ id: number }> }
  applyThreadState({
    threadId: thread.node_id ?? null,
    commentIds: (thread.comments ?? []).map((c) => c.id).filter((id) => typeof id === 'number'),
    resolved: payload.action === 'resolved',
  })
}
