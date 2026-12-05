import { type ReviewStatus, SKIP_REASONS, type SkipReason } from '@/lib/enums'

/** Skips whose `error` column holds a plain note (the PR's size), not an error message. */
export const NOTE_SKIPS: readonly string[] = ['large_pr', 'large_review_running']

// Plain-language "why" and "what now" for reviews that didn't produce a result. The fix is a link
// target the page renders as a button; `null` when there is nothing to do.

export type FixTarget = 'models' | 'orgs' | 'rereview' | null

export interface Explanation {
  title: string
  why: string
  next: string | null
  fix: FixTarget
}

const SKIPS: Record<SkipReason, Explanation> = {
  no_model: {
    title: 'Skipped: no model selected',
    why: 'When this review was due, no model was selected for this repository, so squash had nothing to review with.',
    next: 'Pick a default model for the team (or one for this repository), then request a review.',
    fix: 'models',
  },
  diff_too_large: {
    title: 'Skipped: over the review limit',
    why: 'squash reviews large pull requests in parts, but this one is over the size limit set for this instance (changed lines in files squash reviews; lockfiles, generated and vendored files don’t count), which is there to cap what reviews cost. The summary comment on the pull request gives its size and the limit.',
    next: 'A maintainer can ask for a review with @squash review, which has a higher limit. Whoever runs squash can raise the limits (SQUASH_REVIEW_MAX_LINES, SQUASH_REVIEW_MAX_LINES_MANUAL).',
    fix: null,
  },
  no_changes: {
    title: 'Skipped: nothing to review',
    why: 'Only lockfiles, generated or vendored files changed, or the push only merged the base branch in. There was no code for the model to read.',
    next: null,
    fix: null,
  },
  cancelled: {
    title: 'Cancelled',
    why: 'Someone cancelled this review before it finished. Nothing was posted on the pull request.',
    next: 'Request a review again when you are ready.',
    fix: 'rereview',
  },
  pr_closed: {
    title: 'Skipped: the pull request closed',
    why: 'The pull request was closed or merged before this review ran, so squash stopped.',
    next: null,
    fix: null,
  },
  large_pr: {
    title: 'Waiting for a request: large pull request',
    why: 'Reviewing this pull request takes several parts, which costs many times what an ordinary review does, so squash reviews large pull requests only when someone asks, not on every push. Checking its size took a fetch and a diff; nothing was sent to the model. The pull request’s summary comment and check say the same.',
    next: 'When it’s ready, comment `@squash review` on the pull request, or use Review now. After a review, asking again covers only what changed since.',
    fix: null,
  },
  large_review_running: {
    title: 'Not reviewed: an earlier review was still running',
    why: 'When this commit was pushed, squash was in the middle of reviewing an earlier commit of this large pull request. A review in parts finishes on the commit it started with instead of starting again on every push; it says on the pull request which commits it covered.',
    next: 'To have the newer commits reviewed, comment `@squash review` on the pull request, or use Review now. A new request stops a review that is still running.',
    fix: null,
  },
  repo_unavailable: {
    title: 'Skipped: repository unavailable',
    why: 'squash could not reach the repository. The GitHub App may have lost access to it, or it was archived, removed or unwatched.',
    next: 'Check the organisation’s installation and that the repository is still watched, then request a review.',
    fix: 'orgs',
  },
}

/** Classify a failure message into something a person can act on. Unknown errors stay generic. */
function failure(error: string | null): Explanation {
  const e = (error ?? '').toLowerCase()
  // Whose failure it was comes first (the message starts with it, see server/review/errors.ts):
  // a GitHub or checkout problem that mentions credentials or a timeout is not the model provider's.
  if (e.startsWith('github '))
    return {
      title: 'Failed: GitHub',
      why: 'GitHub refused or didn’t answer something squash needed for this review (reading the pull request, or posting the result), and still didn’t after squash retried.',
      next: 'Request a review again. If it fails the same way, check that the organisation’s installation still has access to this repository.',
      fix: 'orgs',
    }
  if (e.startsWith('squash could not check out'))
    return {
      title: 'Failed: checkout',
      why: 'squash could not fetch or check out the pull request’s code, even after retrying, so there was nothing to review.',
      next: 'Request a review again. If it fails the same way, check that the organisation’s installation still has access to this repository.',
      fix: 'orgs',
    }
  if (e.startsWith('something went wrong'))
    return {
      title: 'Failed: squash hit an error',
      why: 'The review stopped on an error inside squash itself, not at the model provider or GitHub, and squash gave up after retrying. Nothing was posted on the pull request; the check run says the review failed but doesn’t block merging.',
      next: 'Request a review again. If it fails the same way, the message above is what to look for in squash’s server log.',
      fix: 'rereview',
    }
  if (/\b(401|403)\b|auth|credential|api key|invalid x-api-key|unauthori[sz]ed|permission/.test(e))
    return {
      title: 'Failed: the provider rejected the credentials',
      why: 'The model provider refused the request, usually because the key or subscription token is wrong, expired or lacks access to this model.',
      next: 'Test the provider in Settings → Models, update its credentials if needed, then request a review.',
      fix: 'models',
    }
  if (/model.*(not found|does not exist|unknown)|not_found_error|no such model/.test(e))
    return {
      title: 'Failed: model not found',
      why: 'The provider doesn’t recognise the selected model, or this key can’t use it.',
      next: 'Pick a model the provider lists in Settings → Models, then request a review.',
      fix: 'models',
    }
  if (/\b(429|529|503|502)\b|rate.?limit|overloaded|unavailable|econnrefused|enotfound|network/.test(e))
    return {
      title: 'Failed: the provider was unavailable',
      why: 'The model provider was overloaded, rate limiting or unreachable, and still was after squash retried.',
      next: 'This is usually temporary. Request a review again in a few minutes.',
      fix: 'rereview',
    }
  if (/timed? ?out|timeout/.test(e))
    return {
      title: 'Failed: the review timed out',
      why: 'The model didn’t finish within the 15-minute limit, even after retries.',
      next: 'Request a review again; if it keeps timing out, try a faster model or split the pull request.',
      fix: 'rereview',
    }
  if (/schema|output|json|invalid/.test(e))
    return {
      title: 'Failed: the model’s answer was unusable',
      why: 'The model’s answer didn’t match the review format, even after squash asked it to correct itself.',
      next: 'Request a review again. If this model keeps doing it, pick a more capable one.',
      fix: 'rereview',
    }
  if (/refus/.test(e))
    return {
      title: 'Failed: the model declined',
      why: 'The model refused to review this change.',
      next: 'Try a different model for this repository.',
      fix: 'models',
    }
  return {
    title: 'Failed',
    why: 'The review stopped with an error and squash gave up after retrying. Nothing was posted on the pull request; the check run says the review failed but doesn’t block merging.',
    next: 'Request a review again. If it fails the same way, the message above is what to look for in squash’s server log.',
    fix: 'rereview',
  }
}

export function explainReview(
  status: ReviewStatus,
  skipReason: string | null,
  error: string | null,
): Explanation | null {
  if (status === 'failed') return failure(error)
  if (status === 'skipped') {
    if (skipReason && (SKIP_REASONS as readonly string[]).includes(skipReason)) return SKIPS[skipReason as SkipReason]
    return {
      title: 'Skipped',
      why: skipReason ? `squash skipped this review: ${skipReason}.` : 'squash skipped this review.',
      next: null,
      fix: null,
    }
  }
  if (status === 'superseded')
    return {
      title: 'Superseded by a newer push',
      why: 'New commits arrived before this review finished, so squash stopped it and moved on to the newest commit. Nothing from this run was posted.',
      next: null,
      fix: null,
    }
  return null
}
