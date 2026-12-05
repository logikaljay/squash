import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { findings, type PullRequest, type Repo, reviews } from '../db/schema'

// Row factories for analytics/review-query tests: reviews and findings with explicit timestamps.

export type NewReviewRow = typeof reviews.$inferInsert
export type NewFindingRow = typeof findings.$inferInsert

export function makeReview(pr: PullRequest, overrides: Partial<NewReviewRow> = {}) {
  return getDb()
    .insert(reviews)
    .values({
      id: newId('rev'),
      teamId: pr.teamId,
      repoId: pr.repoId,
      pullRequestId: pr.id,
      trigger: 'opened',
      status: 'completed',
      headSha: pr.headSha,
      ...overrides,
    })
    .returning()
    .get()
}

export function makeFinding(
  review: { id: string; teamId: string; repoId: string; pullRequestId: string },
  overrides: Partial<NewFindingRow> = {},
) {
  return getDb()
    .insert(findings)
    .values({
      id: newId('fnd'),
      teamId: review.teamId,
      repoId: review.repoId,
      pullRequestId: review.pullRequestId,
      reviewId: review.id,
      fingerprint: newId('fnd'),
      path: 'src/a.ts',
      line: 10,
      severity: 'medium',
      category: 'correctness',
      title: 'A finding',
      body: 'Body',
      ...overrides,
    })
    .returning()
    .get()
}

export type { PullRequest, Repo }
