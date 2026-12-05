import type { ProviderKind } from '@/lib/providers'
import { getEnv } from '../env'
import type { AgentResult } from '../inference/index'
import { classifyFailure, type FailureClass } from './errors'
import type { ReviewPart } from './split'

// Running the parts of a large review (architecture §9.3a): bounded concurrency, in-process
// retries per part, one time budget for the whole review, and a clear line between "this part
// failed" (the review goes on and says so) and "the provider is unusable" (the whole review
// stops and fails or retries as one, as a single-pass review would).

export const PART_RUN = {
  /** Attempts per part inside one review job (the job itself is retried as a whole on top). */
  maxAttempts: 3,
  /** Waits between attempts when the provider gives no Retry-After. */
  backoffMs: [15_000, 45_000],
  /**
   * The longest Retry-After honoured in process. A provider that says "come back in an hour"
   * (a subscription usage limit) is out for every part: the whole review is handed back to the job
   * queue with that delay instead of failing part after part.
   */
  maxInProcessWaitMs: 5 * 60_000,
  /**
   * The whole review, all parts. Parts still running then are stopped and, like parts never
   * started, reported as not reviewed. Two hours fits the default ceiling (40,000 lines ≈ 16 parts)
   * three at a time with room for slow models and retries.
   */
  timeBudgetMs: 2 * 3600_000,
}

/** How many parts run at once for this provider. Codex serialises runs per provider anyway. */
export function partConcurrency(providerKind: ProviderKind | null): number {
  if (providerKind === 'codex') return 1
  // `?? 3`: an env cached before this setting existed (dev hot reload) has no value for it.
  return getEnv().SQUASH_REVIEW_PART_CONCURRENCY ?? 3
}

export type PartResult<T> =
  | { part: ReviewPart; ok: true; output: T; usage: AgentResult<T>['usage']; attempts: number }
  | {
      part: ReviewPart
      ok: false
      /** Why, fit to show on the PR: the classified error, or the time budget. */
      failure: FailureClass
      error: unknown
      attempts: number
    }

class TimeBudgetExceeded extends Error {
  constructor() {
    super('the review ran out of time')
    this.name = 'TimeBudgetExceeded'
  }
}

const TIME_BUDGET_FAILURE: FailureClass = {
  code: 'timeout',
  retry: true,
  message: 'The review ran out of time before this part was reviewed',
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Errors after which no other part can succeed either: stop everything and fail as a whole. */
function stopsEverything(f: FailureClass, error: unknown): boolean {
  if (f.code === 'auth' || f.code === 'config') return true
  const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs
  return f.code === 'rate_limit' && typeof retryAfter === 'number' && retryAfter > PART_RUN.maxInProcessWaitMs
}

/**
 * Run every part, at most `concurrency` at a time, in part order. Resolves with one result per
 * part (in part order) when all have finished or the time budget ran out. Throws — after every
 * running part has stopped — when the review is aborted (`signal`: superseded, cancelled, shutdown)
 * or when a part fails in a way no other part can escape (bad credentials, configuration, a
 * provider that is out for longer than `maxInProcessWaitMs`); the caller treats that exactly like
 * a single-pass failure. A rate limit drops concurrency to one for the rest of the review.
 */
export async function runParts<T>(args: {
  parts: ReviewPart[]
  run: (part: ReviewPart, signal: AbortSignal) => Promise<AgentResult<T>>
  concurrency: number
  signal: AbortSignal
  timeBudgetMs?: number
  onPartDone?: (result: PartResult<T>, done: number, total: number) => void
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<PartResult<T>[]> {
  const { parts } = args
  const sleep = args.sleep ?? abortableSleep
  const budgetMs = args.timeBudgetMs ?? PART_RUN.timeBudgetMs
  const deadline = Date.now() + budgetMs
  const budget = new AbortController()
  const stop = new AbortController()
  const timer = setTimeout(() => budget.abort(new TimeBudgetExceeded()), budgetMs)
  const signal = AbortSignal.any([args.signal, budget.signal, stop.signal])
  const results: Array<PartResult<T> | undefined> = new Array(parts.length)
  let fatal: { error: unknown } | null = null
  let limit = Math.max(1, args.concurrency)
  let next = 0
  let active = 0
  let done = 0

  const finish = (i: number, r: PartResult<T>) => {
    results[i] = r
    done++
    try {
      args.onPartDone?.(r, done, parts.length)
    } catch {
      // progress reporting must never break a review
    }
  }

  const runOne = async (i: number) => {
    const part = parts[i] as ReviewPart
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await args.run(part, signal)
        finish(i, { part, ok: true, output: r.output, usage: r.usage, attempts: attempt })
        return
      } catch (error) {
        if (budget.signal.aborted && !args.signal.aborted && !stop.signal.aborted) {
          finish(i, { part, ok: false, failure: TIME_BUDGET_FAILURE, error, attempts: attempt })
          return
        }
        const failure = classifyFailure(error, 'inference')
        if (args.signal.aborted || stop.signal.aborted) {
          finish(i, { part, ok: false, failure, error, attempts: attempt })
          return
        }
        if (stopsEverything(failure, error)) {
          fatal ??= { error }
          stop.abort(error)
          finish(i, { part, ok: false, failure, error, attempts: attempt })
          return
        }
        if (failure.code === 'rate_limit') limit = 1
        const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs
        const wait =
          typeof retryAfter === 'number' && retryAfter > 0
            ? retryAfter
            : (PART_RUN.backoffMs[attempt - 1] ?? PART_RUN.backoffMs.at(-1) ?? 0)
        if (!failure.retry || attempt >= PART_RUN.maxAttempts || Date.now() + wait >= deadline) {
          finish(i, { part, ok: false, failure, error, attempts: attempt })
          return
        }
        await sleep(wait, signal)
        if (signal.aborted) {
          const f =
            budget.signal.aborted && !args.signal.aborted && !stop.signal.aborted ? TIME_BUDGET_FAILURE : failure
          finish(i, { part, ok: false, failure: f, error, attempts: attempt })
          return
        }
      }
    }
  }

  try {
    await new Promise<void>((resolve) => {
      const pump = () => {
        while (active < limit && next < parts.length && !signal.aborted) {
          const i = next++
          active++
          runOne(i).finally(() => {
            active--
            pump()
          })
        }
        if (active === 0 && (next >= parts.length || signal.aborted)) resolve()
      }
      pump()
    })
  } finally {
    clearTimeout(timer)
  }

  if (args.signal.aborted) throw args.signal.reason instanceof Error ? args.signal.reason : new Error('aborted')
  if (fatal) throw (fatal as { error: unknown }).error
  // Parts never started because the time ran out.
  return parts.map(
    (part, i) =>
      results[i] ?? {
        part,
        ok: false as const,
        failure: TIME_BUDGET_FAILURE,
        error: new TimeBudgetExceeded(),
        attempts: 0,
      },
  )
}

/** Sum token usage across part runs; cost only when some run reported one. */
export function sumUsage(usages: Array<AgentResult<unknown>['usage']>): {
  inputTokens: number
  outputTokens: number
  costUsd: number | null
} {
  let inputTokens = 0
  let outputTokens = 0
  let cost: number | null = null
  for (const u of usages) {
    inputTokens += u.inputTokens
    outputTokens += u.outputTokens
    if (typeof u.costUsd === 'number') cost = (cost ?? 0) + u.costUsd
  }
  return { inputTokens, outputTokens, costUsd: cost }
}

/**
 * When the combining call fails: the riskiest part's score (the whole is at least that risky) and
 * the parts' own summaries, one line each. Plainer than a model's synthesis, but never wrong.
 */
export function fallbackCombinedSummary(
  parts: Array<{ label: string; result: { summary: string; risk: { score: number; rationale: string } } | null }>,
): { summary: string; risk: { score: number; rationale: string } } {
  const reviewed = parts.filter((p) => p.result)
  let riskiest = reviewed[0]
  for (const p of reviewed) if ((p.result?.risk.score ?? 0) > (riskiest?.result?.risk.score ?? 0)) riskiest = p
  const lines = reviewed.map((p) => {
    const first = (p.result?.summary ?? '').trim().split(/(?<=[.!?])\s+/)[0] ?? ''
    return `- \`${p.label.replace(/`/g, "'")}\`: ${first}`
  })
  let summary = lines.join('\n')
  if (summary.length > 3900) summary = `${summary.slice(0, 3899)}…`
  return {
    summary,
    risk: riskiest?.result
      ? {
          score: riskiest.result.risk.score,
          rationale: `${riskiest.label}: ${riskiest.result.risk.rationale}`.slice(0, 1000),
        }
      : { score: 1, rationale: 'Nothing was reviewed.' },
  }
}
