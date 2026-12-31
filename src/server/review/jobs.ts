import { eq } from 'drizzle-orm'
import { getDb } from '../db/client'
import { pullRequests } from '../db/schema'
import { registerHandler } from '../jobs/worker'
import { deps } from './deps'
import { syncReactions } from './resolution'
import { runReview } from './run'
import { cleanupStaleWorkspaces } from './workspace'

/** A PR closed: final reaction sync (so 👎s count), then hand off to rule learning. */
export async function runPullRequestClosed(pullRequestId: string): Promise<void> {
  const pr = getDb().select().from(pullRequests).where(eq(pullRequests.id, pullRequestId)).get()
  if (!pr) return
  const ctx = deps().repoContext(pr.repoId)
  if (ctx) {
    const gh = await deps().github(ctx.installationId)
    await syncReactions(gh, { owner: ctx.owner, repo: ctx.name }, pr.id)
  }
  await deps().enqueueLearning(pr.id)
}

/**
 * Called by boot (jobs/registry.ts) for every copy of the server code: once in production, again
 * after each dev reload. Only registers; anything that must happen once per process goes in boot.
 */
export function registerReviewJobs(): void {
  registerHandler('review.run', ({ reviewId }, { signal, attempt, job, enterLongLane }) =>
    runReview(reviewId, { signal, attempt, maxAttempts: job.maxAttempts, enterLongLane }),
  )
  registerHandler('review.pr_closed', ({ pullRequestId }) => runPullRequestClosed(pullRequestId))
}

/** Once per process, at boot: clear the workspaces a previous process left behind. */
export function removeLeftoverWorkspaces(): void {
  cleanupStaleWorkspaces()
    .then((n) => {
      if (n) console.log(`[squash] removed ${n} stale review workspace(s)`)
    })
    .catch((error: unknown) => console.warn('[squash] stale workspace cleanup failed:', error))
}
