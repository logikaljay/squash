import { afterEach, describe, expect, test } from 'bun:test'
import { resetEnv } from '../env'
import { type AgentResult, InferenceError } from '../inference/index'
import { type DiffFile, filePath } from './diff'
import { fallbackCombinedSummary, PART_RUN, partConcurrency, runParts, sumUsage } from './parts'
import type { ReviewPart } from './split'

function part(index: number, changedLines = 100): ReviewPart {
  const f: DiffFile = {
    oldPath: null,
    newPath: `dir${index}/f.ts`,
    status: 'added',
    binary: false,
    hunks: [],
    additions: changedLines,
    deletions: 0,
  }
  return { index, label: `dir${index}/`, files: [f], notes: new Map(), changedLines, chars: changedLines * 50 }
}

const parts = (n: number) => Array.from({ length: n }, (_, i) => part(i + 1))

function ok(output: string, usage: Partial<AgentResult<string>['usage']> = {}): AgentResult<string> {
  return { output, usage: { inputTokens: 1000, outputTokens: 100, ...usage }, steps: 1, durationMs: 1 }
}

const noSleep = async () => {}

/** A run function whose calls stay pending until released, to observe concurrency. */
function gate() {
  const waiting: Array<{ index: number; release: () => void; fail: (e: unknown) => void; signal: AbortSignal }> = []
  let active = 0
  let maxActive = 0
  const run = (p: ReviewPart, signal: AbortSignal) =>
    new Promise<AgentResult<string>>((resolve, reject) => {
      active++
      maxActive = Math.max(maxActive, active)
      const done = () => {
        active--
      }
      signal.addEventListener('abort', () => {
        done()
        reject(new InferenceError('aborted', 'aborted by caller'))
      })
      waiting.push({
        index: p.index,
        signal,
        release: () => {
          done()
          resolve(ok(`part ${p.index}`))
        },
        fail: (e) => {
          done()
          reject(e)
        },
      })
    })
  return { run, waiting, max: () => maxActive }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => {
  delete process.env.SQUASH_REVIEW_PART_CONCURRENCY
  resetEnv()
})

describe('runParts', () => {
  test('runs every part with bounded concurrency and returns results in part order', async () => {
    const g = gate()
    const done: number[] = []
    const promise = runParts({
      parts: parts(7),
      run: g.run,
      concurrency: 3,
      signal: new AbortController().signal,
      onPartDone: (_r, n) => done.push(n),
    })
    for (let round = 0; round < 10 && g.waiting.length < 7; round++) {
      await tick()
      // release in reverse order of start, to show results still come back in part order
      for (const w of g.waiting.splice(0).reverse()) w.release()
    }
    const results = await promise
    expect(g.max()).toBe(3)
    expect(results.map((r) => r.part.index)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(results.every((r) => r.ok)).toBe(true)
    expect(results.map((r) => (r.ok ? r.output : null))).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => `part ${i}`))
    expect(done).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test('a part that keeps failing is reported; the other parts still run', async () => {
    const results = await runParts({
      parts: parts(3),
      run: async (p) => {
        if (p.index === 2) throw new InferenceError('refused', 'The model declined')
        return ok(`part ${p.index}`)
      },
      concurrency: 2,
      signal: new AbortController().signal,
      sleep: noSleep,
    })
    expect(results.map((r) => r.ok)).toEqual([true, false, true])
    const failed = results[1]
    if (failed?.ok !== false) throw new Error('expected a failure')
    expect(failed.failure.code).toBe('refusal')
    expect(failed.attempts).toBe(1) // refusals are not retried
  })

  test('a transient failure is retried in process (honouring Retry-After) and the part succeeds', async () => {
    const waits: number[] = []
    let calls = 0
    const results = await runParts({
      parts: parts(1),
      run: async () => {
        calls++
        if (calls === 1) throw new InferenceError('unavailable', '503 overloaded')
        if (calls === 2) throw new InferenceError('rate_limited', '429', { retryAfterMs: 2_000 })
        return ok('fine')
      },
      concurrency: 1,
      signal: new AbortController().signal,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(results[0]).toMatchObject({ ok: true, output: 'fine', attempts: 3 })
    expect(waits).toEqual([PART_RUN.backoffMs[0] as number, 2_000])
  })

  test('a rate limit drops concurrency to one for the rest of the review', async () => {
    let active = 0
    let limited = false
    const startedAfterLimit: number[] = []
    const results = await runParts({
      parts: parts(8),
      run: async (p) => {
        active++
        // part 1's own retry waits out the Retry-After, not the parts already running
        if (limited && p.index !== 1) startedAfterLimit.push(active)
        await tick()
        await tick()
        active--
        if (p.index === 1 && !limited) {
          limited = true
          throw new InferenceError('rate_limited', '429', { retryAfterMs: 10 })
        }
        return ok(`part ${p.index}`)
      },
      concurrency: 4,
      signal: new AbortController().signal,
      sleep: noSleep,
    })
    expect(results.every((r) => r.ok)).toBe(true)
    // after the 429 no new part starts while another one runs
    expect(startedAfterLimit.length).toBeGreaterThanOrEqual(4)
    expect(startedAfterLimit.every((n) => n === 1)).toBe(true)
  })

  test('bad credentials stop everything: running parts are aborted and the error is thrown', async () => {
    const g = gate()
    const promise = runParts({ parts: parts(5), run: g.run, concurrency: 3, signal: new AbortController().signal })
    await tick()
    expect(g.waiting).toHaveLength(3)
    const [first, ...others] = g.waiting
    first?.fail(new InferenceError('auth', '401 invalid x-api-key', { status: 401 }))
    await expect(promise).rejects.toMatchObject({ kind: 'auth' })
    for (const w of others) expect(w.signal.aborted).toBe(true)
    // parts 4 and 5 never started
    expect(g.waiting.map((w) => w.index)).toEqual([1, 2, 3])
  })

  test('a provider out for longer than the in-process wait stops everything (the job retries later)', async () => {
    const error = new InferenceError('rate_limited', 'usage limit reached', { retryAfterMs: 3 * 3600_000 })
    await expect(
      runParts({
        parts: parts(4),
        run: async () => {
          throw error
        },
        concurrency: 2,
        signal: new AbortController().signal,
        sleep: noSleep,
      }),
    ).rejects.toBe(error)
  })

  test('abort mid-way (a newer push, cancel, shutdown) stops every running part and rethrows the reason', async () => {
    const g = gate()
    const review = new AbortController()
    const promise = runParts({ parts: parts(6), run: g.run, concurrency: 2, signal: review.signal })
    await tick()
    g.waiting[0]?.release()
    await tick()
    const reason = new Error('superseded')
    review.abort(reason)
    await expect(promise).rejects.toBe(reason)
    expect(g.waiting.every((w) => w.signal.aborted)).toBe(true)
    expect(g.waiting.length).toBeLessThan(6)
  })

  test('the time budget: running parts are stopped and unstarted ones reported, as not reviewed', async () => {
    const g = gate()
    const promise = runParts({
      parts: parts(4),
      run: g.run,
      concurrency: 2,
      signal: new AbortController().signal,
      timeBudgetMs: 30,
    })
    await tick()
    g.waiting[0]?.release()
    const results = await promise
    expect(results[0]?.ok).toBe(true)
    for (const r of results.slice(1)) {
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.failure.message).toContain('ran out of time')
    }
  })

  test('concurrency per provider: configurable, and one at a time for Codex', () => {
    expect(partConcurrency('claude_code')).toBe(3)
    expect(partConcurrency('codex')).toBe(1)
    process.env.SQUASH_REVIEW_PART_CONCURRENCY = '6'
    resetEnv()
    expect(partConcurrency('anthropic')).toBe(6)
    expect(partConcurrency('codex')).toBe(1)
  })
})

describe('accounting and combining', () => {
  test('sumUsage adds tokens and cost across parts; no cost when none was reported', () => {
    expect(
      sumUsage([
        { inputTokens: 10, outputTokens: 1 },
        { inputTokens: 5, outputTokens: 2 },
      ]),
    ).toEqual({
      inputTokens: 15,
      outputTokens: 3,
      costUsd: null,
    })
    expect(
      sumUsage([
        { inputTokens: 10, outputTokens: 1, costUsd: 0.25 },
        { inputTokens: 5, outputTokens: 2 },
        { inputTokens: 1, outputTokens: 1, costUsd: 0.5 },
      ]),
    ).toEqual({ inputTokens: 16, outputTokens: 4, costUsd: 0.75 })
  })

  test('the fallback summary covers every reviewed part and takes the riskiest score', () => {
    const r = fallbackCombinedSummary([
      {
        label: 'web/zones/',
        result: { summary: 'Adds zone editing. It also…', risk: { score: 3, rationale: 'UI only.' } },
      },
      { label: 'api/', result: { summary: 'Changes the auth token check.', risk: { score: 8, rationale: 'Auth.' } } },
      { label: 'docs/', result: null },
    ])
    expect(r.summary).toBe('- `web/zones/`: Adds zone editing.\n- `api/`: Changes the auth token check.')
    expect(r.risk).toEqual({ score: 8, rationale: 'api/: Auth.' })
    expect(filePath(part(1).files[0] as DiffFile)).toBe('dir1/f.ts')
  })
})
