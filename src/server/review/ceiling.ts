import type { ReviewTrigger } from '@/lib/enums'
import { getEnv } from '../env'

// The cost ceiling (architecture §9.3a). squash reviews large pull requests in parts, so size is no
// longer a question of what a model can hold; it is a question of the operator's inference bill.
// A hostile or accidental 500,000-line PR must not drain it, so above a configured number of
// changed lines (in files squash would review) the review is skipped with a plain note. A
// maintainer asking explicitly (`@squash review`, "Review now") gets a higher ceiling than an
// automatic trigger: someone has decided this one is worth it.

export interface Ceiling {
  maxLines: number
  /** Whether this is the higher, explicit-request ceiling. */
  manual: boolean
  envVar: 'SQUASH_REVIEW_MAX_LINES' | 'SQUASH_REVIEW_MAX_LINES_MANUAL'
}

/** The defaults in env.ts, repeated for an env parsed before these settings existed (see below). */
export const CEILING_DEFAULTS = { auto: 40_000, manual: 100_000 }

export function ceilingFor(trigger: ReviewTrigger): Ceiling {
  const env = getEnv()
  // `getEnv()` is cached on globalThis and survives a dev server's hot reload, so a running
  // instance can hold an env parsed by an older env.ts: fall back to the defaults, never `undefined`.
  const auto = env.SQUASH_REVIEW_MAX_LINES ?? CEILING_DEFAULTS.auto
  const manual = env.SQUASH_REVIEW_MAX_LINES_MANUAL ?? CEILING_DEFAULTS.manual
  if (trigger === 'manual')
    return {
      // never lower than the automatic one, whatever is configured
      maxLines: Math.max(manual, auto),
      manual: true,
      envVar: 'SQUASH_REVIEW_MAX_LINES_MANUAL',
    }
  return { maxLines: auto, manual: false, envVar: 'SQUASH_REVIEW_MAX_LINES' }
}

export interface OverCeiling {
  lines: number
  files: number
  ceiling: Ceiling
  /** The explicit-request ceiling, when it is higher and would admit this PR. */
  manualLines: number | null
}

/** Null when the review may run; otherwise what to tell the PR. */
export function checkCeiling(
  stats: { files: number; additions: number; deletions: number },
  trigger: ReviewTrigger,
): OverCeiling | null {
  const lines = stats.additions + stats.deletions
  const ceiling = ceilingFor(trigger)
  if (lines <= ceiling.maxLines) return null
  const manual = ceiling.manual ? null : ceilingFor('manual').maxLines
  return { lines, files: stats.files, ceiling, manualLines: manual !== null && manual >= lines ? manual : null }
}
