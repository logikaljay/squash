import type { FindingSide } from '@/lib/enums'
import { httpStatus, type RepoRef, type ReviewCommentInput, type ReviewGitHub } from '../review/github'
import {
  FINDING_MARKER_RE,
  type RenderableFinding,
  type ReviewContext,
  renderFindingComment,
  renderFixedReply,
  renderReviewBody,
  SUMMARY_MARKER,
} from '../review/render'

// Publishing a review on GitHub (architecture §9.6). Pure orchestration over the `ReviewGitHub`
// port; all copy comes from review/render.ts.

export interface PublishableFinding extends RenderableFinding {
  side: FindingSide
  anchored: boolean
}

export interface PublishResult {
  githubReviewId: number | null
  /** finding id → REST id of its inline comment */
  commentIds: Map<string, number>
  /** True when GitHub rejected the inline comments (422) and everything went into the body. */
  inlineFailed: boolean
}

export function toReviewComment(f: PublishableFinding): ReviewCommentInput {
  return {
    path: f.path,
    body: renderFindingComment(f),
    line: f.line,
    side: f.side,
    ...(f.startLine && f.startLine < f.line ? { startLine: f.startLine, startSide: f.side } : {}),
  }
}

/**
 * Post one COMMENT review: anchored findings inline, the rest in the body. If GitHub still rejects
 * an anchor (422 — e.g. the base branch moved between our diff and GitHub's), retry once with every
 * finding in the body rather than losing the review. Posts nothing when there are no findings.
 *
 * A large review that finished after the PR moved on (`ctx.behind`) is posted against the commit it
 * reviewed: GitHub shows its comments on lines changed since as outdated. If that commit is no
 * longer part of the PR (force-pushed away) there are no lines to comment on: everything goes in the
 * body, and the review is attached to the PR's current head (`commit_id` left out), whose body
 * says which commit it is about. The same last resort applies when GitHub refuses the commit.
 */
export async function publishReview(
  gh: ReviewGitHub,
  ref: RepoRef,
  args: { pullNumber: number; commitId: string; ctx: ReviewContext; findings: PublishableFinding[] },
): Promise<PublishResult> {
  const commentIds = new Map<string, number>()
  if (!args.findings.length) return { githubReviewId: null, commentIds, inlineFailed: false }
  const inline = args.findings.filter((f) => f.anchored)
  const unanchored = args.findings.filter((f) => !f.anchored)
  const behind = args.ctx.behind ?? null

  const bodyOnly = async (commitId: string | null, inlineFailed = true): Promise<PublishResult> => {
    const res = await gh.createReview(ref, {
      pullNumber: args.pullNumber,
      commitId,
      body: renderReviewBody({ ctx: args.ctx, inline: [], unanchored: args.findings, inlineFailed }),
      comments: [],
    })
    return { githubReviewId: res.id, commentIds, inlineFailed }
  }
  // Body only, on the reviewed commit; if GitHub refuses that commit too, on the PR's head.
  const bodyOnlyWithFallback = async (): Promise<PublishResult> => {
    try {
      return await bodyOnly(args.commitId)
    } catch (error) {
      if (httpStatus(error) !== 422 || !behind) throw error
      console.warn('[squash] GitHub refused the reviewed commit (422); posting the review on the PR head instead')
      return bodyOnly(null)
    }
  }

  if (behind?.inPr === false) return bodyOnly(null, inline.length > 0)
  try {
    const res = await gh.createReview(ref, {
      pullNumber: args.pullNumber,
      commitId: args.commitId,
      body: renderReviewBody({ ctx: args.ctx, inline, unanchored }),
      comments: inline.map(toReviewComment),
    })
    for (const c of res.comments) {
      const id = c.body.match(FINDING_MARKER_RE)?.[1]
      if (id) commentIds.set(id, c.id)
    }
    return { githubReviewId: res.id, commentIds, inlineFailed: false }
  } catch (error) {
    if (httpStatus(error) !== 422) throw error
    if (!inline.length) {
      if (!behind) throw error
      console.warn('[squash] GitHub refused the reviewed commit (422); posting the review on the PR head instead')
      return bodyOnly(null, false)
    }
    console.warn('[squash] GitHub rejected inline comments (422); posting findings in the review body instead')
    return bodyOnlyWithFallback()
  }
}

/** Map squash comment ids to their review thread node ids (needed to resolve threads later). */
export async function threadIdsForComments(
  gh: ReviewGitHub,
  ref: RepoRef,
  pullNumber: number,
  commentIds: number[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  if (!commentIds.length) return out
  const wanted = new Set(commentIds)
  for (const t of await gh.listReviewThreads(ref, pullNumber)) {
    if (t.firstCommentId !== null && wanted.has(t.firstCommentId)) out.set(t.firstCommentId, t.id)
  }
  return out
}

/**
 * Create or edit the single sticky summary comment. Uses the stored id; if that comment is gone (or
 * no id is stored), looks for an existing squash comment with the marker before creating a new one,
 * so a lost id never produces a second sticky comment. Returns the comment id.
 */
export async function upsertSummaryComment(
  gh: ReviewGitHub,
  ref: RepoRef,
  args: { issueNumber: number; commentId: number | null; body: string },
): Promise<number> {
  if (!args.body.includes(SUMMARY_MARKER)) throw new Error('summary body must carry the squash:summary marker')
  if (args.commentId) {
    try {
      await gh.updateIssueComment(ref, { commentId: args.commentId, body: args.body })
      return args.commentId
    } catch (error) {
      if (httpStatus(error) !== 404) throw error
    }
  }
  const existing = await gh.findBotIssueComment(ref, { issueNumber: args.issueNumber, marker: SUMMARY_MARKER })
  if (existing) {
    await gh.updateIssueComment(ref, { commentId: existing.id, body: args.body })
    return existing.id
  }
  return (await gh.createIssueComment(ref, { issueNumber: args.issueNumber, body: args.body })).id
}

/**
 * For findings the agent reports fixed: reply briefly in the thread and resolve it. Best effort per
 * finding; the DB transition has already happened. Returns how many threads were resolved.
 */
export async function announceFixed(
  gh: ReviewGitHub,
  ref: RepoRef,
  args: {
    pullNumber: number
    headSha: string
    fixed: Array<{ commentId: number | null; threadId: string | null; reason: string }>
  },
): Promise<number> {
  let resolved = 0
  for (const f of args.fixed) {
    try {
      if (f.commentId)
        await gh.replyToReviewComment(ref, {
          pullNumber: args.pullNumber,
          commentId: f.commentId,
          body: renderFixedReply(args.headSha, f.reason),
        })
      if (f.threadId) {
        await gh.resolveReviewThread(f.threadId)
        resolved++
      }
    } catch (error) {
      console.warn('[squash] could not announce a fixed finding:', error instanceof Error ? error.message : error)
    }
  }
  return resolved
}
