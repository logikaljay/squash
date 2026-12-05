import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { getDb } from '../db/client'
import { type Finding, findings } from '../db/schema'
import type { RepoRef, ReviewGitHub } from './github'

// Finding resolution (architecture §9.7). Feeds the headline metric — "issues found that got
// resolved" — so every transition is a conditional UPDATE on the current state: replaying a webhook
// or re-running a sync never double-counts and never resurrects something it shouldn't.
//
//   open ──agent reports fixed──────────────▶ resolved (fixed)          squash resolves the thread
//   open ──human resolves the thread────────▶ resolved (thread_resolved)
//   resolved ──human unresolves the thread──▶ open                      (whatever resolved it)
//   open ──👎 outnumber 👍 on the comment───▶ dismissed (reaction)
//   dismissed (reaction) ──👎 withdrawn─────▶ open

/** open → resolved(fixed). Returns the findings that actually transitioned. */
export function markFindingsFixed(reviewId: string, findingIds: string[], now = new Date()): Finding[] {
  if (!findingIds.length) return []
  return getDb()
    .update(findings)
    .set({ status: 'resolved', resolution: 'fixed', resolvedAt: now, resolvedInReviewId: reviewId })
    .where(and(inArray(findings.id, findingIds), eq(findings.status, 'open')))
    .returning()
    .all()
}

function threadMatch(thread: { threadId: string | null; commentIds: number[] }) {
  const conds = []
  if (thread.threadId) conds.push(eq(findings.githubThreadId, thread.threadId))
  if (thread.commentIds.length) conds.push(inArray(findings.githubCommentId, thread.commentIds))
  return conds.length ? or(...conds) : undefined
}

/**
 * A review thread was resolved or unresolved on GitHub. Matches squash findings by thread node id or
 * by any comment id in the thread. Returns the findings that transitioned.
 */
export function applyThreadState(
  thread: { threadId: string | null; commentIds: number[]; resolved: boolean },
  now = new Date(),
): Finding[] {
  const match = threadMatch(thread)
  if (!match) return []
  const db = getDb()
  if (thread.resolved) {
    return db
      .update(findings)
      .set({ status: 'resolved', resolution: 'thread_resolved', resolvedAt: now, resolvedInReviewId: null })
      .where(and(match, eq(findings.status, 'open')))
      .returning()
      .all()
  }
  return db
    .update(findings)
    .set({ status: 'open', resolution: null, resolvedAt: null, resolvedInReviewId: null })
    .where(and(match, eq(findings.status, 'resolved')))
    .returning()
    .all()
}

export type ReactionTransition = 'dismissed' | 'reopened' | null

/** Store reaction counts and apply the 👎 rule. Idempotent. */
export function applyReactionCounts(findingId: string, up: number, down: number, now = new Date()): ReactionTransition {
  const db = getDb()
  db.update(findings).set({ reactionsUp: up, reactionsDown: down }).where(eq(findings.id, findingId)).run()
  if (down > 0 && down > up) {
    const changed = db
      .update(findings)
      .set({ status: 'dismissed', resolution: 'reaction', resolvedAt: now })
      .where(and(eq(findings.id, findingId), eq(findings.status, 'open')))
      .returning({ id: findings.id })
      .all()
    return changed.length ? 'dismissed' : null
  }
  const changed = db
    .update(findings)
    .set({ status: 'open', resolution: null, resolvedAt: null })
    .where(and(eq(findings.id, findingId), eq(findings.status, 'dismissed'), eq(findings.resolution, 'reaction')))
    .returning({ id: findings.id })
    .all()
  return changed.length ? 'reopened' : null
}

/**
 * Pull 👍/👎 counts for every squash comment on the PR that could still change state (open, or
 * dismissed by reaction). Runs before each review (so dismissed findings are not fed back to the
 * model as open) and when the PR closes. Best effort per comment.
 */
export async function syncReactions(
  gh: ReviewGitHub,
  ref: RepoRef,
  pullRequestId: string,
): Promise<{ checked: number; dismissed: number; reopened: number }> {
  const rows = getDb()
    .select()
    .from(findings)
    .where(
      and(
        eq(findings.pullRequestId, pullRequestId),
        isNotNull(findings.githubCommentId),
        or(eq(findings.status, 'open'), and(eq(findings.status, 'dismissed'), eq(findings.resolution, 'reaction'))),
      ),
    )
    .all()
  let dismissed = 0
  let reopened = 0
  for (const f of rows) {
    try {
      const counts = await gh.getReviewCommentReactions(ref, f.githubCommentId as number)
      if (!counts) continue
      const t = applyReactionCounts(f.id, counts.up, counts.down)
      if (t === 'dismissed') dismissed++
      if (t === 'reopened') reopened++
    } catch (error) {
      console.warn(`[squash] reaction sync failed for finding ${f.id}:`, error instanceof Error ? error.message : error)
    }
  }
  return { checked: rows.length, dismissed, reopened }
}
