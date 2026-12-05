import type { ReviewStatus, ReviewTrigger, SkipReason } from '@/lib/enums'
import type { TriggerMode } from '@/lib/settings'
import { isTrustedAssociation } from './commands'

// The trigger matrix (architecture §5) as one pure function. Every automatic/manual review decision
// goes through `decideReview`; events.ts only gathers its inputs and acts on the result.

export type TriggerEvent = 'opened' | 'reopened' | 'synchronize' | 'ready_for_review' | 'manual'

export interface PendingReview {
  id: string
  status: Extract<ReviewStatus, 'queued' | 'running'>
  headSha: string
  trigger: ReviewTrigger
  requestedBy: string | null
  /**
   * A review in parts that is running in this process. A push does not abort or replace it: it
   * finishes on its own commit (architecture §9.3a). Only an explicit request, a cancel, the PR
   * closing or shutdown stop it.
   */
  large?: boolean
}

export interface TriggerInput {
  event: TriggerEvent
  settings: { triggerMode: TriggerMode; reviewDrafts: boolean; hasModel: boolean }
  pr: {
    state: 'open' | 'closed' | 'merged'
    draft: boolean
    headSha: string
    lastReviewedSha: string | null
    /** `pull_request.author_association`. */
    authorAssociation: string | null
  }
  repo: { private: boolean }
  history: {
    /** Number of `completed` reviews of this PR. */
    completed: number
    /** Queued/running reviews of this PR (normally at most one of each). */
    pending: PendingReview[]
  }
  /** For `manual`: the GitHub login asking. */
  requestedBy?: string | null
}

/**
 * Silent skips never create a `reviews` row: they are policy the user chose (or noise), and rows
 * for them would pollute the activity feed and analytics. Visible skips get a row with a reason a
 * user can act on.
 */
export type SilentSkip =
  | 'pr_not_open'
  | 'manual_mode'
  | 'draft'
  | 'already_reviewed'
  | 'already_pending'
  | 'untrusted_author'

export type TriggerDecision =
  | {
      action: 'review'
      trigger: ReviewTrigger
      requestedBy: string | null
      /** Pending reviews (other heads) to supersede/abort in favour of this one. */
      supersede: string[]
      /**
       * Large reviews of older heads that keep running alongside (a push never stops one). The new
       * review is then held back by the job (`large_review_running`) unless it is explicit.
       */
      alongside: string[]
    }
  | {
      /**
       * `@squash review` on a head that already has an automatic review queued or running: make that
       * one explicit (so it is not held back as a large PR) instead of queueing a duplicate.
       */
      action: 'upgrade'
      reviewId: string
      requestedBy: string | null
      supersede: string[]
    }
  | {
      action: 'skip'
      visible: true
      reason: Extract<SkipReason, 'no_model'>
      trigger: ReviewTrigger
      requestedBy: string | null
    }
  | { action: 'skip'; visible: false; reason: SilentSkip }

const TRIGGER_OF: Record<TriggerEvent, ReviewTrigger> = {
  opened: 'opened',
  reopened: 'opened',
  synchronize: 'push',
  ready_for_review: 'ready_for_review',
  manual: 'manual',
}

const silent = (reason: SilentSkip): TriggerDecision => ({ action: 'skip', visible: false, reason })

export function decideReview(input: TriggerInput): TriggerDecision {
  const { event, settings, pr, history } = input
  if (pr.state !== 'open') return silent('pr_not_open')

  const samePending = history.pending.find((p) => p.headSha === pr.headSha)
  const older = history.pending.filter((p) => p.headSha !== pr.headSha)
  // A running review in parts is never stopped by a push; only an explicit request replaces it.
  const pinned = event === 'manual' ? [] : older.filter((p) => p.large && p.status === 'running')
  const stale = older.filter((p) => !pinned.includes(p))
  const stalePending = stale.map((p) => p.id)

  let trigger = TRIGGER_OF[event]
  let requestedBy: string | null = event === 'manual' ? (input.requestedBy ?? null) : null

  if (event === 'manual') {
    // `@squash review` always works: any mode, drafts, outside authors. A review of this exact head
    // already in the queue/in flight satisfies it; an automatic one is made explicit, so it is not
    // held back as a large PR.
    if (samePending) {
      if (samePending.trigger === 'manual') return silent('already_pending')
      if (!settings.hasModel) return silent('already_pending')
      return { action: 'upgrade', reviewId: samePending.id, requestedBy, supersede: stalePending }
    }
  } else {
    if (samePending) return silent('already_pending') // duplicate/racing delivery for the same head

    // A pending review follows the head: if one is queued/running for an older commit, a push
    // replaces it whatever the mode (so a manual or once-per-PR review is not lost to the push).
    // A running review in parts is the exception: it keeps going on its own commit.
    const carried = event === 'synchronize' ? stale[0] : undefined
    if (carried) {
      trigger = carried.trigger
      requestedBy = carried.requestedBy
    } else {
      if (settings.triggerMode === 'manual') return silent('manual_mode')
      if (pr.draft && !settings.reviewDrafts) return silent('draft')
      if (!input.repo.private && !isTrustedAssociation(pr.authorAssociation)) return silent('untrusted_author')
      if (settings.triggerMode === 'once_per_pr' && history.completed > 0) return silent('already_reviewed')
      // every_push: nothing new since the last completed review (e.g. reopened at the same head)
      if (pr.lastReviewedSha === pr.headSha) return silent('already_reviewed')
    }
  }

  if (!settings.hasModel) return { action: 'skip', visible: true, reason: 'no_model', trigger, requestedBy }
  return { action: 'review', trigger, requestedBy, supersede: stalePending, alongside: pinned.map((p) => p.id) }
}
