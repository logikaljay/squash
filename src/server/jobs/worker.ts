import { randomBytes } from 'node:crypto'
import { getEnv } from '../env'
import { claimNext, markDone, markFailed, pruneFinishedJobs, releaseJob, setWakeHandler } from './queue'
import { type JobHandler, type JobKind, PermanentJobError } from './types'

// In-process worker (architecture §7). One per process, started by boot().
// State lives on globalThis so the Vite dev server re-evaluating this module doesn't start a second
// one. The loop itself is reached through that state (`tick`), never through a function a timer
// captured: in dev the server's modules are replaced on every reload and thrown away on a restart,
// and a loop left running on the old ones executes stale code, or none at all (their lazy imports
// fail with "Vite module runner has been closed"). Each new copy of this module takes the loop
// over in startWorker(); boot() calls it for every copy.

type AnyHandler = JobHandler<JobKind>

interface Running {
  kind: string
  promise: Promise<void>
  abort: AbortController
  /** Set by stopWorker when it gives up waiting and re-queues the job. */
  released: boolean
}

interface WorkerState {
  id: string
  handlers: Map<string, AnyHandler>
  started: boolean
  stopping: boolean
  timer: ReturnType<typeof setTimeout> | null
  inFlight: Map<string, Running>
  pollIntervalMs: number
  ticking: boolean
  lastPruneAt: number
  /** The loop body of the newest copy of this module (see the note at the top). */
  tick: () => void
}

const KEY = Symbol.for('squash.jobs.worker')
type WorkerGlobal = { [KEY]?: WorkerState }

function state(): WorkerState {
  const g = globalThis as WorkerGlobal
  if (!g[KEY]) {
    g[KEY] = {
      id: `worker_${process.pid}_${randomBytes(3).toString('hex')}`,
      handlers: new Map(),
      started: false,
      stopping: false,
      timer: null,
      inFlight: new Map(),
      pollIntervalMs: 1000,
      ticking: false,
      lastPruneAt: 0,
      tick,
    }
  }
  return g[KEY]
}

/** Register the handler for a job kind. Re-registering replaces it (HMR-safe). */
export function registerHandler<K extends JobKind>(kind: K, fn: JobHandler<K>): void {
  state().handlers.set(kind, fn as unknown as AnyHandler)
}

export function hasHandler(kind: JobKind): boolean {
  return state().handlers.has(kind)
}

/** Max parallel jobs per kind. `review.run` is bounded by SQUASH_REVIEW_CONCURRENCY. */
export function concurrencyFor(kind: string): number {
  if (kind === 'review.run') return getEnv().SQUASH_REVIEW_CONCURRENCY
  return 4
}

function inFlightOf(kind: string): number {
  let n = 0
  for (const r of state().inFlight.values()) if (r.kind === kind) n++
  return n
}

/**
 * Claim and start every due job that fits under the concurrency limits. Returns the promises of
 * the jobs it started. Exposed for tests (`await Promise.all(runDueJobs())`).
 */
export function runDueJobs(): Promise<void>[] {
  const s = state()
  const started: Promise<void>[] = []
  if (s.stopping) return started
  for (const [kind, handler] of s.handlers) {
    while (inFlightOf(kind) < concurrencyFor(kind)) {
      const job = claimNext(kind, s.id)
      if (!job) break
      const abort = new AbortController()
      const entry: Running = { kind, abort, released: false, promise: Promise.resolve() }
      // Register before starting: a handler that throws synchronously finishes immediately.
      s.inFlight.set(job.id, entry)
      entry.promise = (async () => {
        try {
          await handler(job.payload as never, { job, attempt: job.attempts, signal: abort.signal })
          if (!entry.released) markDone(job.id)
        } catch (error) {
          // stopWorker() already put the job back in the queue
          if (entry.released) return
          const outcome = markFailed(job, error, error instanceof PermanentJobError)
          console.error(
            `[squash] job ${job.kind} ${job.id} failed (attempt ${job.attempts}/${job.maxAttempts}, ${outcome}):`,
            error instanceof Error ? error.message : error,
          )
        } finally {
          if (s.inFlight.get(job.id) === entry) s.inFlight.delete(job.id)
          if (s.started && !s.stopping) schedule(0)
        }
      })()
      started.push(entry.promise)
    }
  }
  return started
}

function schedule(delay: number) {
  const s = state()
  if (!s.started || s.stopping) return
  if (s.timer) clearTimeout(s.timer)
  // Looked up when the timer fires: whichever copy of this module scheduled it, the newest runs.
  s.timer = setTimeout(() => state().tick(), delay)
}

function tick() {
  const s = state()
  s.timer = null
  if (!s.started || s.stopping || s.ticking) return
  s.ticking = true
  try {
    runDueJobs()
    if (Date.now() - s.lastPruneAt > 3600_000) {
      s.lastPruneAt = Date.now()
      pruneFinishedJobs()
    }
  } catch (error) {
    console.error('[squash] worker tick failed:', error)
  } finally {
    s.ticking = false
    schedule(s.pollIntervalMs)
  }
}

/**
 * Start the loop, or take over one that an earlier copy of this module started (dev reloads and
 * restarts): from here on this copy's loop claims the jobs. Safe to call again.
 */
export function startWorker(options: { pollIntervalMs?: number } = {}): void {
  const s = state()
  if (options.pollIntervalMs) s.pollIntervalMs = options.pollIntervalMs
  s.tick = tick
  setWakeHandler(() => schedule(0))
  if (!s.started) {
    s.started = true
    s.stopping = false
  }
  schedule(0)
}

/**
 * Stop claiming jobs, wait up to `graceMs` for in-flight jobs, then abort the rest and put them
 * back in the queue (their attempt is not counted).
 */
export async function stopWorker(graceMs = 25_000): Promise<void> {
  const s = state()
  if (!s.started && s.inFlight.size === 0) return
  s.stopping = true
  s.started = false
  setWakeHandler(undefined)
  if (s.timer) clearTimeout(s.timer)
  s.timer = null
  const pending = [...s.inFlight.values()].map((r) => r.promise)
  if (pending.length) {
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), graceMs).unref?.())
    const result = await Promise.race([Promise.allSettled(pending), timeout])
    if (result === 'timeout') {
      for (const [id, r] of s.inFlight) {
        r.released = true
        releaseJob(id)
        r.abort.abort(new Error('worker shutting down'))
      }
    }
  }
  s.inFlight.clear()
  s.stopping = false
}

export function workerStatus(): { running: boolean; workerId: string; inFlight: number; kinds: string[] } {
  const s = state()
  return { running: s.started, workerId: s.id, inFlight: s.inFlight.size, kinds: [...s.handlers.keys()] }
}

/** Tests: forget handlers and state. */
export function resetWorkerForTests(): void {
  const s = state()
  if (s.timer) clearTimeout(s.timer)
  delete (globalThis as WorkerGlobal)[KEY]
  setWakeHandler(undefined)
}
