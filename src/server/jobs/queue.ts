import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { type Job, jobs } from '../db/schema'
import { type EnqueueOptions, type JobKind, type JobPayloads, RETRY_DELAY_BOUNDS, RetryJobError } from './types'

const DEFAULT_MAX_ATTEMPTS = 5

type WakeFn = () => void
const WAKE_KEY = Symbol.for('squash.jobs.wake')
type WakeGlobal = { [WAKE_KEY]?: WakeFn }

/** The worker registers a wake-up callback so new jobs start without waiting for the next poll. */
export function setWakeHandler(fn: WakeFn | undefined): void {
  ;(globalThis as WakeGlobal)[WAKE_KEY] = fn
}

/** Enqueue a job. Returns the id of the (new or coalesced) queued job. */
export async function enqueue<K extends JobKind>(
  kind: K,
  payload: JobPayloads[K],
  options: EnqueueOptions = {},
): Promise<string> {
  const id = enqueueSync(kind, payload, options)
  ;(globalThis as WakeGlobal)[WAKE_KEY]?.()
  return id
}

/** Synchronous enqueue, usable inside a `db.transaction((tx) => …)` by passing `tx`. */
export function enqueueSync<K extends JobKind>(
  kind: K,
  payload: JobPayloads[K],
  options: EnqueueOptions = {},
  db: Pick<ReturnType<typeof getDb>, 'select' | 'insert' | 'update'> = getDb(),
): string {
  const runAt = options.runAt ?? new Date()
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  if (options.dedupeKey) {
    const existing = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.dedupeKey, options.dedupeKey), eq(jobs.status, 'queued')))
      .get()
    if (existing) {
      db.update(jobs)
        .set({ kind, payload, runAt, maxAttempts, attempts: 0, lastError: null })
        .where(eq(jobs.id, existing.id))
        .run()
      return existing.id
    }
  }
  const id = newId('job')
  db.insert(jobs)
    .values({ id, kind, payload, runAt, maxAttempts, dedupeKey: options.dedupeKey ?? null, status: 'queued' })
    .run()
  return id
}

/**
 * Atomically claim the next due job of `kind`. Single UPDATE … RETURNING, so two workers (or two
 * loops) can never claim the same row.
 */
export function claimNext(kind: string, workerId: string, now = new Date()): Job | null {
  const row = getDb()
    .update(jobs)
    .set({ status: 'running', lockedAt: now, lockedBy: workerId, attempts: sql`${jobs.attempts} + 1` })
    .where(
      eq(
        jobs.id,
        sql`(SELECT ${jobs.id} FROM ${jobs} WHERE ${jobs.status} = 'queued' AND ${jobs.kind} = ${kind} AND ${jobs.runAt} <= ${now.getTime()} ORDER BY ${jobs.runAt}, ${jobs.createdAt} LIMIT 1)`,
      ),
    )
    .returning()
    .get()
  return row ?? null
}

export function markDone(id: string): void {
  getDb()
    .update(jobs)
    .set({ status: 'done', finishedAt: new Date(), lockedAt: null, lockedBy: null, lastError: null })
    .where(eq(jobs.id, id))
    .run()
}

/** Exponential backoff: 5s, 10s, 20s, … capped at 10 minutes, with ±20% jitter. */
export function backoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(5_000 * 2 ** Math.max(0, attempt - 1), 10 * 60_000)
  return Math.round(base * (0.8 + random() * 0.4))
}

/** The handler's requested delay (`RetryJobError`, clamped), else the exponential backoff. */
export function retryDelayMs(attempt: number, error: unknown): number {
  if (error instanceof RetryJobError && Number.isFinite(error.delayMs)) {
    return Math.min(RETRY_DELAY_BOUNDS.maxMs, Math.max(RETRY_DELAY_BOUNDS.minMs, Math.round(error.delayMs)))
  }
  return backoffMs(attempt)
}

/**
 * Record a failure: re-queue with backoff (or the delay a `RetryJobError` asked for) while attempts remain, else mark failed.
 * A re-queued job may collide with a newer queued job holding the same dedupeKey; the newer one
 * wins and this one is marked failed as superseded.
 */
export function markFailed(job: Job, error: unknown, permanent = false): 'retry' | 'failed' {
  const message = error instanceof Error ? error.message : String(error)
  const db = getDb()
  if (!permanent && job.attempts < job.maxAttempts) {
    try {
      db.update(jobs)
        .set({
          status: 'queued',
          runAt: new Date(Date.now() + retryDelayMs(job.attempts, error)),
          lockedAt: null,
          lockedBy: null,
          lastError: message,
        })
        .where(eq(jobs.id, job.id))
        .run()
      return 'retry'
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e
      // a newer job with the same dedupeKey is queued; it supersedes this retry
    }
  }
  db.update(jobs)
    .set({ status: 'failed', finishedAt: new Date(), lockedAt: null, lockedBy: null, lastError: message })
    .where(eq(jobs.id, job.id))
    .run()
  return 'failed'
}

/** Put a running job back in the queue without counting the attempt (graceful shutdown). */
export function releaseJob(id: string): void {
  try {
    getDb()
      .update(jobs)
      .set({ status: 'queued', lockedAt: null, lockedBy: null, attempts: sql`max(${jobs.attempts} - 1, 0)` })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'running')))
      .run()
  } catch {
    // dedupe collision: a newer queued job exists, fine to drop this one
    getDb().update(jobs).set({ status: 'failed', lastError: 'superseded during shutdown' }).where(eq(jobs.id, id)).run()
  }
}

/**
 * At boot, any job still `running` was left by a crashed/killed process (there is one worker per
 * instance). Re-queue those with attempts left; fail the rest. Returns how many were recovered.
 */
export function recoverStuckJobs(): { requeued: number; failed: number } {
  const db = getDb()
  const stuck = db.select().from(jobs).where(eq(jobs.status, 'running')).all()
  let requeued = 0
  let failed = 0
  for (const job of stuck) {
    const outcome = markFailed(job, new Error('interrupted: process stopped while the job was running'))
    if (outcome === 'retry') {
      // retry immediately rather than after backoff
      db.update(jobs).set({ runAt: new Date() }).where(eq(jobs.id, job.id)).run()
      requeued++
    } else failed++
  }
  return { requeued, failed }
}

/** Delete finished jobs older than `olderThanMs` (default 14 days). */
export function pruneFinishedJobs(olderThanMs = 14 * 24 * 3600 * 1000): number {
  return getDb()
    .delete(jobs)
    .where(sql`${jobs.status} IN ('done', 'failed') AND ${jobs.finishedAt} < ${Date.now() - olderThanMs}`)
    .returning({ id: jobs.id })
    .all().length
}
