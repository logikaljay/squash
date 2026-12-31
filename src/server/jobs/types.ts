import type { Job } from '../db/schema'

/**
 * Job kinds and their payloads (architecture §7). To add a kind, add a line here — that is the
 * only shared edit; register its handler from your own module (see jobs/registry.ts).
 */
export interface JobPayloads {
  'review.run': { reviewId: string }
  'installation.sync': { installationId: number }
  'pr.learn': { pullRequestId: string }
  /** Review pipeline: a PR closed — sync reactions on squash's comments, then hand off to learning. */
  'review.pr_closed': { pullRequestId: string }
}

export type JobKind = keyof JobPayloads

export interface JobContext {
  job: Job
  /** 1 on the first try. */
  attempt: number
  /** Aborted on shutdown (after a grace period). Pass it to fetch/LLM calls. */
  signal: AbortSignal
  /**
   * Says that this job will run for a long time (a review in parts). A kind's long jobs may hold
   * all but one of its slots (`longLimitFor`), so the short ones always keep one. When that share
   * is full, the job hands its slot back, `onWait` is called, and the promise resolves when its
   * turn comes (oldest first, ahead of new jobs). It rejects if `signal` (or the job's own signal)
   * aborts while it waits. Calling it again changes nothing.
   */
  enterLongLane: (options?: { signal?: AbortSignal; onWait?: () => void }) => Promise<void>
}

export type JobHandler<K extends JobKind> = (payload: JobPayloads[K], ctx: JobContext) => Promise<void>

export interface EnqueueOptions {
  /**
   * Coalescing key. If a job with this key is still *queued*, it is replaced (payload, runAt and
   * maxAttempts updated, attempts reset) instead of adding a second job. Running jobs are not
   * affected: a new queued job is added behind them.
   */
  dedupeKey?: string
  /** Earliest time to run. Default: now. */
  runAt?: Date
  /** Default 5. */
  maxAttempts?: number
}

/**
 * Throw from a handler to retry after a specific delay instead of the exponential backoff, e.g.
 * when a provider answered 429 with `Retry-After`. Still counts as an attempt (`maxAttempts` holds);
 * the delay is clamped to [1 s, 1 h].
 */
export class RetryJobError extends Error {
  readonly delayMs: number
  constructor(message: string, options: { delayMs: number; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RetryJobError'
    this.delayMs = options.delayMs
  }
}

/** Bounds for a handler-requested retry delay (`RetryJobError`). */
export const RETRY_DELAY_BOUNDS = { minMs: 1_000, maxMs: 3600_000 }

/**
 * If `error` carries a usable `retryAfterMs` (InferenceError from a rate-limited provider), wrap it
 * so the queue waits that long; otherwise return it unchanged. For handlers that rethrow.
 */
export function withRetryAfter(error: unknown): unknown {
  const ms = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return error
  return new RetryJobError(error instanceof Error ? error.message : String(error), { delayMs: ms, cause: error })
}

/** Throw from a handler to fail the job immediately, without further retries. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PermanentJobError'
  }
}
