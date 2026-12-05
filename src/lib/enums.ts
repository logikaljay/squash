// Client-safe domain enums + display labels. The DB schema uses these same tuples for its enum
// columns, so adding a value here is the one place to do it.

function labels<const T extends string>(values: readonly T[], map: Record<T, string>) {
  return { values, label: (v: T): string => map[v] ?? v, map }
}

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
export type Severity = (typeof SEVERITIES)[number]
export const Severity = labels(SEVERITIES, { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' })
/** Lower is more severe; use for sorting. */
export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 }

export const FINDING_STATUSES = ['open', 'resolved', 'dismissed'] as const
export type FindingStatus = (typeof FINDING_STATUSES)[number]
export const FindingStatus = labels(FINDING_STATUSES, { open: 'Open', resolved: 'Resolved', dismissed: 'Dismissed' })

/**
 * How a finding left `open` — exactly what review/resolution.ts writes: `fixed` (a later review
 * reported it fixed), `thread_resolved` (a human resolved the thread), `reaction` (👎 outnumber 👍;
 * status `dismissed`).
 */
export const FINDING_RESOLUTIONS = ['fixed', 'thread_resolved', 'reaction'] as const
export type FindingResolution = (typeof FINDING_RESOLUTIONS)[number]
export const FindingResolution = labels(FINDING_RESOLUTIONS, {
  fixed: 'Fixed in a later commit',
  thread_resolved: 'Thread resolved on GitHub',
  reaction: 'Reaction',
})

export const FINDING_SIDES = ['LEFT', 'RIGHT'] as const
export type FindingSide = (typeof FINDING_SIDES)[number]

export const REVIEW_STATUSES = ['queued', 'running', 'completed', 'failed', 'skipped', 'superseded'] as const
export type ReviewStatus = (typeof REVIEW_STATUSES)[number]
export const ReviewStatus = labels(REVIEW_STATUSES, {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  skipped: 'Skipped',
  superseded: 'Superseded',
})

/**
 * `reviews.skipReason` values. Only skips a user can act on (or would wonder about) get a row at all;
 * silent policy skips (draft, manual mode, already reviewed, outside contributor) never create one.
 */
export const SKIP_REASONS = [
  'no_model',
  'diff_too_large',
  'no_changes',
  'cancelled',
  'pr_closed',
  'repo_unavailable',
  'large_pr',
  'large_review_running',
] as const
export type SkipReason = (typeof SKIP_REASONS)[number]
export const SkipReason = labels(SKIP_REASONS, {
  no_model: 'No model configured',
  diff_too_large: 'Diff too large',
  no_changes: 'Nothing to review',
  cancelled: 'Cancelled',
  pr_closed: 'PR closed',
  repo_unavailable: 'Repository unavailable',
  large_pr: 'Large PR: waiting for a request',
  large_review_running: 'Earlier review still running',
})

export const REVIEW_TRIGGERS = ['opened', 'push', 'ready_for_review', 'manual'] as const
export type ReviewTrigger = (typeof REVIEW_TRIGGERS)[number]
export const ReviewTrigger = labels(REVIEW_TRIGGERS, {
  opened: 'PR opened',
  push: 'New push',
  ready_for_review: 'Ready for review',
  manual: '@squash review',
})

export const REVIEW_MODES = ['full', 'incremental'] as const
export type ReviewMode = (typeof REVIEW_MODES)[number]
export const ReviewMode = labels(REVIEW_MODES, { full: 'Full', incremental: 'Incremental' })

export const PR_STATES = ['open', 'closed', 'merged'] as const
export type PrState = (typeof PR_STATES)[number]
export const PrState = labels(PR_STATES, { open: 'Open', closed: 'Closed', merged: 'Merged' })

export const SCOPES = ['team', 'org', 'repo'] as const
export type Scope = (typeof SCOPES)[number]
export const Scope = labels(SCOPES, { team: 'Team', org: 'Organisation', repo: 'Repository' })

export const RULE_SOURCES = ['manual', 'learned', 'remember'] as const
export type RuleSource = (typeof RULE_SOURCES)[number]
export const RuleSource = labels(RULE_SOURCES, { manual: 'Manual', learned: 'Learned', remember: '@squash remember' })

export const RULE_STATUSES = ['active', 'suggested', 'disabled', 'dismissed'] as const
export type RuleStatus = (typeof RULE_STATUSES)[number]
export const RuleStatus = labels(RULE_STATUSES, {
  active: 'Active',
  suggested: 'Suggested',
  disabled: 'Disabled',
  dismissed: 'Dismissed',
})

export const ACCOUNT_TYPES = ['Organization', 'User'] as const
export type AccountType = (typeof ACCOUNT_TYPES)[number]

export const REPOSITORY_SELECTIONS = ['all', 'selected'] as const
export type RepositorySelection = (typeof REPOSITORY_SELECTIONS)[number]

export const JOB_STATUSES = ['queued', 'running', 'done', 'failed'] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

/** `processing`: claimed by an in-flight request (stale after a few minutes, then re-runnable). */
export const WEBHOOK_DELIVERY_STATUSES = ['processed', 'ignored', 'error', 'processing'] as const
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number]
