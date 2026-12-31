import { randomBytes } from 'node:crypto'
import { getEnv } from '../env'
import { claimNext, markDone, markFailed, pruneFinishedJobs, releaseJob, setWakeHandler } from './queue'
import { type JobContext, type JobHandler, type JobKind, PermanentJobError } from './types'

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
  /**
   * In its kind's long lane (`JobContext.enterLongLane`): `waiting` for a turn, holding no slot, or
   * `running`, holding one of the long share.
   */
  long?: 'waiting' | 'running'
  /** Resolves when it is `running` in the long lane. */
  turn?: Promise<void>
}

/** A long job waiting for its turn (`JobContext.enterLongLane`). */
interface LongWaiter {
  jobId: string
  kind: string
  admit: () => void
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
  /** Long jobs waiting for their turn, oldest first. */
  longQueue: LongWaiter[]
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
      longQueue: [],
    }
  }
  // A state left by an older copy of this module may predate a field.
  g[KEY].longQueue ??= []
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

/**
 * How many of a kind's slots long jobs may hold at once (`JobContext.enterLongLane`): all but one,
 * so a long review never leaves the short ones waiting. One when the kind has a single slot.
 */
export function longLimitFor(kind: string): number {
  return Math.max(1, concurrencyFor(kind) - 1)
}

/** Slots of `kind` in use: every job in flight except long jobs waiting for their turn. */
function inFlightOf(kind: string): number {
  let n = 0
  for (const r of state().inFlight.values()) if (r.kind === kind && r.long !== 'waiting') n++
  return n
}

function longRunningOf(kind: string): number {
  let n = 0
  for (const r of state().inFlight.values()) if (r.kind === kind && r.long === 'running') n++
  return n
}

/** Give waiting long jobs their turn, oldest first, while their kind has room. Before any claim. */
function admitLongJobs(): void {
  const s = state()
  if (s.stopping) return
  for (let i = 0; i < s.longQueue.length; ) {
    const w = s.longQueue[i] as LongWaiter
    if (longRunningOf(w.kind) < longLimitFor(w.kind) && inFlightOf(w.kind) < concurrencyFor(w.kind)) {
      s.longQueue.splice(i, 1)
      w.admit()
    } else {
      i++
    }
  }
}

function enterLongLane(
  jobId: string,
  entry: Running,
  options: Parameters<JobContext['enterLongLane']>[0] = {},
): Promise<void> {
  const s = state()
  if (entry.turn) return entry.turn
  const { kind } = entry
  const ahead = s.longQueue.some((w) => w.kind === kind)
  if (!ahead && longRunningOf(kind) < longLimitFor(kind)) {
    entry.long = 'running'
    entry.turn = Promise.resolve()
    return entry.turn
  }
  const signals = [entry.abort.signal, ...(options.signal ? [options.signal] : [])]
  const aborted = signals.find((sig) => sig.aborted)
  if (aborted) return Promise.reject(aborted.reason)
  entry.long = 'waiting'
  entry.turn = new Promise<void>((resolve, reject) => {
    const onAbort = (event: Event) => {
      for (const sig of signals) sig.removeEventListener('abort', onAbort)
      const i = s.longQueue.indexOf(waiter)
      if (i >= 0) s.longQueue.splice(i, 1)
      reject((event.target as AbortSignal).reason)
    }
    const waiter: LongWaiter = {
      jobId,
      kind,
      admit: () => {
        for (const sig of signals) sig.removeEventListener('abort', onAbort)
        entry.long = 'running'
        resolve()
      },
    }
    s.longQueue.push(waiter)
    for (const sig of signals) sig.addEventListener('abort', onAbort, { once: true })
  })
  try {
    options.onWait?.()
  } catch {
    // reporting the wait must never break the job
  }
  // Its slot is free now: the next job may take it.
  schedule(0)
  return entry.turn
}

/**
 * Claim and start every due job that fits under the concurrency limits. Returns the promises of
 * the jobs it started. Exposed for tests (`await Promise.all(runDueJobs())`).
 */
export function runDueJobs(): Promise<void>[] {
  const s = state()
  const started: Promise<void>[] = []
  if (s.stopping) return started
  admitLongJobs()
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
          await handler(job.payload as never, {
            job,
            attempt: job.attempts,
            signal: abort.signal,
            enterLongLane: (options) => enterLongLane(job.id, entry, options),
          })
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
          s.longQueue = s.longQueue.filter((w) => w.jobId !== job.id)
          // A freed slot goes to a long job waiting for its turn before any new job.
          admitLongJobs()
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
  s.longQueue = []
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
