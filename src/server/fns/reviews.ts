import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { REVIEW_STATUSES } from '@/lib/enums'
import { input } from '@/lib/validate'
import { requireTeam, requireUser } from '../auth/guards'
import { getReviewDetail, listReviews as listReviewsForTeam } from '../review/queries'
import { cancelReview as cancelReviewForUser, requestManualReview } from '../review/service'

// Review activity for the UI (architecture §9): list + detail reads (member) and actions (admin).
// Read logic lives in review/queries.ts.

const teamSlug = z.string().trim().min(1).max(100)
const entityId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid id.')

export const listReviewsInput = z.object({
  teamSlug,
  q: z.string().trim().max(200).optional(),
  status: z.enum(REVIEW_STATUSES).optional(),
  findings: z.enum(['with', 'without']).optional(),
  /** GitHub account login. */
  org: z.string().trim().min(1).max(200).optional(),
  /** `owner/name`. */
  repo: z.string().trim().min(1).max(200).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  /** Default 25. */
  pageSize: z.number().int().min(1).max(50).optional(),
})

/** `{ teamSlug, q?, status?, findings?: 'with'|'without', org?, repo?, page?, pageSize? }` → `ReviewList` (member). */
export const listReviews = createServerFn({ method: 'GET' })
  .validator(input(listReviewsInput))
  .handler(async ({ data }) => {
    const { team } = requireTeam(data.teamSlug)
    return listReviewsForTeam(team.id, data)
  })

export const getReviewInput = z.object({ teamSlug, reviewId: entityId })

/** `{ teamSlug, reviewId }` → `ReviewDetail` (member; NOT_FOUND for other teams' reviews). */
export const getReview = createServerFn({ method: 'GET' })
  .validator(input(getReviewInput))
  .handler(async ({ data }) => {
    const { team } = requireTeam(data.teamSlug)
    return getReviewDetail(team.id, data.reviewId)
  })

export const requestReviewInput = z.object({ teamSlug, pullRequestId: entityId })

/** Queue a manual review of a PR's current head (admin). */
export const requestReview = createServerFn({ method: 'POST' })
  .validator(input(requestReviewInput))
  .handler(async ({ data }) => {
    const user = requireUser()
    return requestManualReview({ user, teamSlug: data.teamSlug, pullRequestId: data.pullRequestId })
  })

export const cancelReviewInput = z.object({ teamSlug, reviewId: entityId })

/** Cancel a queued or running review (admin). */
export const cancelReview = createServerFn({ method: 'POST' })
  .validator(input(cancelReviewInput))
  .handler(async ({ data }) => {
    const user = requireUser()
    return cancelReviewForUser({ user, teamSlug: data.teamSlug, reviewId: data.reviewId })
  })
