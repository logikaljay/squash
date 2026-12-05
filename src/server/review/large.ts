import type { ReviewTrigger, SkipReason } from '@/lib/enums'
import { getEnv } from '../env'

// Large pull requests are reviewed on request (architecture §5, §9.3a). A review in parts can cost
// tens of millions of tokens, so a PR that would take more than one part is not reviewed by
// automatic triggers (opened, reopened, ready for review, push); `@squash review` and "Review now"
// always can. Deciding needs the diff, so it happens in the `review.run` job after the
// fetch and diff and before any model call (run.ts). Operators who want the old behaviour set
// SQUASH_REVIEW_LARGE_PRS=auto.

/** Skip reasons of a held-back automatic trigger. Rows with either are refreshed, never piled up. */
export const HELD_REASONS = ['large_pr', 'large_review_running'] as const satisfies readonly SkipReason[]
export type HeldReason = (typeof HELD_REASONS)[number]

export const isHeldReason = (reason: string | null | undefined): reason is HeldReason =>
  (HELD_REASONS as readonly string[]).includes(reason ?? '')

export const isAutomaticTrigger = (trigger: ReviewTrigger): boolean => trigger !== 'manual'

/** Whether large PRs wait for an explicit request (the default). */
export function largePrsOnRequest(): boolean {
  // `getEnv()` survives a dev server's hot reload (it is cached on globalThis), so a running
  // instance can hold an env parsed before this setting existed: treat a missing value as the default.
  return (getEnv().SQUASH_REVIEW_LARGE_PRS ?? 'request') === 'request'
}

/**
 * Should this review be held back because the pull request is large? Pure: `parts` is how many
 * parts reviewing the whole PR (not just the latest push) would take.
 */
export function holdsBackLargePr(args: { trigger: ReviewTrigger; parts: number; onRequest: boolean }): boolean {
  return args.onRequest && isAutomaticTrigger(args.trigger) && args.parts > 1
}

/** How big the whole pull request is, for the notices. */
export interface PrSize {
  files: number
  changedLines: number
  parts: number
}
