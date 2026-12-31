import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { jobs } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import { backoffMs, claimNext, enqueue, recoverStuckJobs, retryDelayMs } from './queue'
import { PermanentJobError, RetryJobError, withRetryAfter } from './types'
import {
  concurrencyFor,
  longLimitFor,
  registerHandler,
  resetWorkerForTests,
  runDueJobs,
  startWorker,
  stopWorker,
} from './worker'

const t = setupTestDb()

afterEach(async () => {
  await stopWorker(100)
  resetWorkerForTests()
  delete process.env.SQUASH_REVIEW_CONCURRENCY
  resetEnv()
})

const job = (id: string) => t.db.select().from(jobs).where(eq(jobs.id, id)).get()
const tick = () => Promise.all(runDueJobs())

describe('enqueue', () => {
  test('inserts a queued job', async () => {
    const id = await enqueue('review.run', { reviewId: 'rev_1' })
    expect(job(id)).toMatchObject({ kind: 'review.run', status: 'queued', attempts: 0, maxAttempts: 5 })
    expect(job(id)?.payload).toEqual({ reviewId: 'rev_1' })
  })

  test('dedupeKey coalesces onto the queued job (latest payload wins)', async () => {
    const a = await enqueue('review.run', { reviewId: 'rev_1' }, { dedupeKey: 'pr:1' })
    const b = await enqueue('review.run', { reviewId: 'rev_2' }, { dedupeKey: 'pr:1' })
    expect(b).toBe(a)
    expect(t.db.select().from(jobs).all()).toHaveLength(1)
    expect(job(a)?.payload).toEqual({ reviewId: 'rev_2' })
  })

  test('dedupeKey does not touch a running job; a new one queues behind it', async () => {
    const a = await enqueue('review.run', { reviewId: 'rev_1' }, { dedupeKey: 'pr:1' })
    expect(claimNext('review.run', 'w1')?.id).toBe(a)
    const b = await enqueue('review.run', { reviewId: 'rev_2' }, { dedupeKey: 'pr:1' })
    expect(b).not.toBe(a)
    expect(job(a)?.status).toBe('running')
    expect(job(b)?.status).toBe('queued')
  })
})

describe('claimNext', () => {
  test('claims atomically, oldest due first, never twice', async () => {
    const first = await enqueue('pr.learn', { pullRequestId: 'pr_1' }, { runAt: new Date(Date.now() - 2000) })
    const second = await enqueue('pr.learn', { pullRequestId: 'pr_2' }, { runAt: new Date(Date.now() - 1000) })
    await enqueue('pr.learn', { pullRequestId: 'pr_3' }, { runAt: new Date(Date.now() + 60_000) })

    const c1 = claimNext('pr.learn', 'w1')
    const c2 = claimNext('pr.learn', 'w2')
    expect(c1?.id).toBe(first)
    expect(c2?.id).toBe(second)
    expect(c1).toMatchObject({ status: 'running', lockedBy: 'w1', attempts: 1 })
    expect(claimNext('pr.learn', 'w3')).toBeNull() // third is not due yet
  })

  test('only claims the requested kind', async () => {
    await enqueue('pr.learn', { pullRequestId: 'pr_1' })
    expect(claimNext('review.run', 'w1')).toBeNull()
  })
})

describe('worker', () => {
  test('runs handlers and marks jobs done', async () => {
    const seen: string[] = []
    registerHandler('pr.learn', async ({ pullRequestId }) => {
      seen.push(pullRequestId)
    })
    const id = await enqueue('pr.learn', { pullRequestId: 'pr_9' })
    await tick()
    expect(seen).toEqual(['pr_9'])
    expect(job(id)).toMatchObject({ status: 'done', lockedBy: null })
    expect(job(id)?.finishedAt).toBeInstanceOf(Date)
  })

  test('failures retry with exponential backoff, then fail', async () => {
    registerHandler('pr.learn', async () => {
      throw new Error('boom')
    })
    const id = await enqueue('pr.learn', { pullRequestId: 'pr_1' }, { maxAttempts: 2 })
    const before = Date.now()
    await tick()
    const afterFirst = job(id)
    expect(afterFirst).toMatchObject({ status: 'queued', attempts: 1, lastError: 'boom' })
    expect(afterFirst?.runAt.getTime()).toBeGreaterThanOrEqual(before + 4000)

    // not due yet → nothing runs
    await tick()
    expect(job(id)?.attempts).toBe(1)

    t.db
      .update(jobs)
      .set({ runAt: new Date(0) })
      .where(eq(jobs.id, id))
      .run()
    await tick()
    expect(job(id)).toMatchObject({ status: 'failed', attempts: 2, lastError: 'boom' })
  })

  test('a handler can ask for its retry delay (RetryJobError), e.g. a provider Retry-After', async () => {
    registerHandler('pr.learn', async () => {
      throw new RetryJobError('rate limited', { delayMs: 90_000 })
    })
    const id = await enqueue('pr.learn', { pullRequestId: 'pr_1' }, { maxAttempts: 3 })
    const before = Date.now()
    await tick()
    const row = job(id)
    expect(row).toMatchObject({ status: 'queued', attempts: 1, lastError: 'rate limited' })
    // exactly the requested delay, not the 5 s ± 20 % backoff
    expect(row?.runAt.getTime()).toBeGreaterThanOrEqual(before + 90_000)
    expect(row?.runAt.getTime()).toBeLessThanOrEqual(Date.now() + 90_000)
  })

  test('PermanentJobError fails immediately', async () => {
    registerHandler('pr.learn', async () => {
      throw new PermanentJobError('bad payload')
    })
    const id = await enqueue('pr.learn', { pullRequestId: 'pr_1' })
    await tick()
    expect(job(id)).toMatchObject({ status: 'failed', attempts: 1, lastError: 'bad payload' })
  })

  test('review.run concurrency is bounded by SQUASH_REVIEW_CONCURRENCY', async () => {
    process.env.SQUASH_REVIEW_CONCURRENCY = '2'
    resetEnv()
    expect(concurrencyFor('review.run')).toBe(2)
    let active = 0
    let peak = 0
    const release: Array<() => void> = []
    registerHandler('review.run', async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise<void>((r) => release.push(r))
      active--
    })
    for (let i = 0; i < 5; i++) await enqueue('review.run', { reviewId: `rev_${i}` })
    const started = runDueJobs()
    expect(started).toHaveLength(2)
    expect(runDueJobs()).toHaveLength(0) // still at the limit
    for (const r of release.splice(0)) r()
    await Promise.all(started)
    expect(peak).toBe(2)
    expect(t.db.select().from(jobs).where(eq(jobs.status, 'done')).all()).toHaveLength(2)
  })

  test('startWorker picks up newly enqueued jobs on its own', async () => {
    let done!: () => void
    const finished = new Promise<void>((r) => {
      done = r
    })
    registerHandler('installation.sync', async () => done())
    startWorker({ pollIntervalMs: 20 })
    const id = await enqueue('installation.sync', { installationId: 42 })
    await finished
    await Bun.sleep(10)
    expect(job(id)?.status).toBe('done')
  })

  test('stopWorker waits for in-flight jobs', async () => {
    let finished = false
    registerHandler('installation.sync', async () => {
      await Bun.sleep(30)
      finished = true
    })
    const id = await enqueue('installation.sync', { installationId: 1 })
    startWorker({ pollIntervalMs: 10 })
    await Bun.sleep(5)
    await stopWorker(1000)
    expect(finished).toBe(true)
    expect(job(id)?.status).toBe('done')
  })

  test('stopWorker aborts and re-queues jobs that outlive the grace period', async () => {
    registerHandler('installation.sync', (_payload, { signal }) => {
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    })
    const id = await enqueue('installation.sync', { installationId: 1 })
    startWorker({ pollIntervalMs: 10 })
    await Bun.sleep(5)
    expect(job(id)?.status).toBe('running')
    await stopWorker(20)
    expect(job(id)).toMatchObject({ status: 'queued', attempts: 0, lockedBy: null })
  })
})

describe('the long lane', () => {
  /**
   * `review.run` jobs that each wait for `release[id]()`; a payload id starting with `long` enters
   * the long lane first. Records the order things happen in.
   */
  function laneHandler() {
    const log: string[] = []
    const release = new Map<string, () => void>()
    registerHandler('review.run', async ({ reviewId }, { enterLongLane, signal }) => {
      log.push(`start ${reviewId}`)
      if (reviewId.startsWith('long')) {
        await enterLongLane({ onWait: () => log.push(`wait ${reviewId}`) })
        log.push(`turn ${reviewId}`)
      }
      await new Promise<void>((resolve, reject) => {
        release.set(reviewId, resolve)
        signal.addEventListener('abort', () => reject(signal.reason))
      })
      log.push(`end ${reviewId}`)
    })
    const finish = async (id: string) => {
      release.get(id)?.()
      await Bun.sleep(1)
    }
    return { log, finish }
  }

  test('long jobs hold all but one slot; the next long job hands its slot back and waits its turn', async () => {
    process.env.SQUASH_REVIEW_CONCURRENCY = '2'
    resetEnv()
    expect(longLimitFor('review.run')).toBe(1)
    const { log, finish } = laneHandler()
    for (const id of ['long_a', 'long_b', 'short_c', 'short_d', 'short_e'])
      await enqueue('review.run', { reviewId: id })
    // long_a has the long share; long_b hands its slot back to wait, so the same pass claims short_c
    const all: Promise<void>[] = [...runDueJobs()]
    expect(all).toHaveLength(3)
    await Bun.sleep(1)
    expect(log).toEqual(['start long_a', 'start long_b', 'wait long_b', 'start short_c', 'turn long_a'])
    expect(runDueJobs()).toHaveLength(0) // long_a + short_c fill both slots

    // a short job finishing frees a slot for a new job; long_b still waits for long_a
    await finish('short_c')
    all.push(...runDueJobs())
    await Bun.sleep(1)
    expect(log.slice(-2)).toEqual(['end short_c', 'start short_d'])

    // long_a finishing gives long_b its turn before any new job is claimed
    await finish('long_a')
    expect(log.slice(-2)).toEqual(['end long_a', 'turn long_b'])
    expect(runDueJobs()).toHaveLength(0) // long_b + short_d
    await finish('short_d')
    all.push(...runDueJobs())
    await Bun.sleep(1)
    expect(log.at(-1)).toBe('start short_e')
    await finish('long_b')
    await finish('short_e')
    await Promise.all(all)
    expect(t.db.select().from(jobs).where(eq(jobs.status, 'done')).all()).toHaveLength(5)
  })

  test('with one slot, a long job still runs', async () => {
    process.env.SQUASH_REVIEW_CONCURRENCY = '1'
    resetEnv()
    expect(longLimitFor('review.run')).toBe(1)
    const { log, finish } = laneHandler()
    await enqueue('review.run', { reviewId: 'long_a' })
    const started = runDueJobs()
    await Bun.sleep(1)
    expect(log).toEqual(['start long_a', 'turn long_a'])
    await finish('long_a')
    await Promise.all(started)
  })

  test('a long job waiting for its turn leaves the queue when stopped', async () => {
    process.env.SQUASH_REVIEW_CONCURRENCY = '2'
    resetEnv()
    const { log, finish } = laneHandler()
    await enqueue('review.run', { reviewId: 'long_a' })
    await enqueue('review.run', { reviewId: 'long_b' })
    startWorker({ pollIntervalMs: 10 })
    await Bun.sleep(30)
    expect(log).toEqual(['start long_a', 'start long_b', 'wait long_b', 'turn long_a'])
    // shutdown: long_a outlives the grace period too; both go back to the queue
    await stopWorker(20)
    expect(t.db.select().from(jobs).where(eq(jobs.status, 'queued')).all()).toHaveLength(2)
    await finish('long_a')
    expect(log).not.toContain('turn long_b')
  })
})

describe('recoverStuckJobs', () => {
  test('re-queues running jobs left by a crash, failing those out of attempts', async () => {
    const a = await enqueue('pr.learn', { pullRequestId: 'pr_1' })
    const b = await enqueue('pr.learn', { pullRequestId: 'pr_2' }, { maxAttempts: 1 })
    claimNext('pr.learn', 'dead-worker')
    claimNext('pr.learn', 'dead-worker')
    expect(recoverStuckJobs()).toEqual({ requeued: 1, failed: 1 })
    expect(job(a)).toMatchObject({ status: 'queued', lockedBy: null })
    expect(job(a)?.runAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(job(b)?.status).toBe('failed')
  })
})

describe('dev reloads', () => {
  // The Vite dev server evaluates the server's modules again on every reload, and on a restart it
  // also closes the old copies' module runner. A loop left on an old copy runs stale code, or
  // fails every job ("Vite module runner has been closed"), so the newest copy must own it.
  const KEY = Symbol.for('squash.jobs.worker')
  const live = () => (globalThis as unknown as Record<symbol, { tick: () => void }>)[KEY]
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5))
    expect(done()).toBe(true)
  }
  const anotherCopy = async () =>
    (await import(`./worker.ts?copy=${Math.random()}`)) as unknown as typeof import('./worker')

  test('a newer copy of the worker module takes the loop over', async () => {
    const ran: string[] = []
    registerHandler('pr.learn', async () => void ran.push('stale'))
    startWorker({ pollIntervalMs: 60_000 })
    const staleTick = live()?.tick

    const copy = await anotherCopy()
    expect(copy.startWorker).not.toBe(startWorker)
    copy.registerHandler('pr.learn', async () => void ran.push('fresh'))
    copy.startWorker()
    expect(live()?.tick).not.toBe(staleTick)

    const id = await enqueue('pr.learn', { pullRequestId: 'pr_1' })
    await until(() => job(id)?.status === 'done')
    expect(ran).toEqual(['fresh'])
  })

  test('a job the old copy started hands the loop to the newest copy when it finishes', async () => {
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    registerHandler('pr.learn', () => gate)
    startWorker({ pollIntervalMs: 60_000 }) // no polling: only a finished job or a new one ticks
    const id = await enqueue('pr.learn', { pullRequestId: 'pr_1' })
    await until(() => job(id)?.status === 'running')

    const copy = await anotherCopy()
    copy.startWorker()
    await new Promise((r) => setTimeout(r, 20)) // let the takeover's own first tick pass
    const fresh = live()?.tick
    let ticks = 0
    ;(live() as { tick: () => void }).tick = () => {
      ticks++
      fresh?.()
    }

    release()
    await until(() => job(id)?.status === 'done')
    await until(() => ticks > 0)
  })
})

test('retryDelayMs: requested delays are clamped; anything else uses the backoff', () => {
  expect(retryDelayMs(1, new RetryJobError('x', { delayMs: 12_345 }))).toBe(12_345)
  expect(retryDelayMs(1, new RetryJobError('x', { delayMs: 5 }))).toBe(1_000)
  expect(retryDelayMs(1, new RetryJobError('x', { delayMs: 10 * 3600_000 }))).toBe(3600_000)
  const plain = retryDelayMs(3, new Error('x'))
  expect(plain).toBeGreaterThanOrEqual(16_000)
  expect(plain).toBeLessThanOrEqual(24_000)
})

test('withRetryAfter wraps errors that carry retryAfterMs and leaves others alone', () => {
  const limited = Object.assign(new Error('429'), { retryAfterMs: 30_000 })
  const wrapped = withRetryAfter(limited)
  expect(wrapped).toBeInstanceOf(RetryJobError)
  expect((wrapped as RetryJobError).delayMs).toBe(30_000)
  expect((wrapped as RetryJobError).cause).toBe(limited)
  const plain = new Error('boom')
  expect(withRetryAfter(plain)).toBe(plain)
  expect(withRetryAfter(Object.assign(new Error('x'), { retryAfterMs: Number.NaN }))).toBeInstanceOf(Error)
})

test('backoffMs grows exponentially and is capped', () => {
  const mid = () => 0.5 // no jitter
  expect(backoffMs(1, mid)).toBe(5_000)
  expect(backoffMs(2, mid)).toBe(10_000)
  expect(backoffMs(3, mid)).toBe(20_000)
  expect(backoffMs(20, mid)).toBe(600_000)
})
