import { afterEach, describe, expect, test } from 'bun:test'
import { getEnv, resetEnv } from '../env'
import { ceilingFor, checkCeiling } from './ceiling'
import { partConcurrency } from './parts'
import { overCeilingTitle, renderOverCeilingNotice, renderSummaryComment, SUMMARY_MARKER } from './render'

const stats = (lines: number, files = 100) => ({ files, additions: lines, deletions: 0 })

afterEach(() => {
  delete process.env.SQUASH_REVIEW_MAX_LINES
  delete process.env.SQUASH_REVIEW_MAX_LINES_MANUAL
  resetEnv()
})

describe('the review ceiling', () => {
  test('defaults: a 34,000-line PR is reviewed automatically; explicit requests get more', () => {
    expect(ceilingFor('opened')).toMatchObject({ maxLines: 40_000, manual: false })
    expect(ceilingFor('push').maxLines).toBe(40_000)
    expect(ceilingFor('manual')).toMatchObject({ maxLines: 100_000, manual: true })
    expect(checkCeiling(stats(34_040, 238), 'opened')).toBeNull()
    expect(checkCeiling(stats(40_000), 'push')).toBeNull()
    expect(checkCeiling(stats(40_001), 'push')).toMatchObject({ lines: 40_001, manualLines: 100_000 })
    expect(checkCeiling(stats(60_000), 'manual')).toBeNull()
    expect(checkCeiling(stats(500_000), 'manual')).toMatchObject({ lines: 500_000, manualLines: null })
    // deletions count too
    expect(checkCeiling({ files: 1, additions: 30_000, deletions: 10_001 }, 'opened')?.lines).toBe(40_001)
  })

  test('configurable; the explicit-request ceiling is never lower than the automatic one', () => {
    process.env.SQUASH_REVIEW_MAX_LINES = '5000'
    process.env.SQUASH_REVIEW_MAX_LINES_MANUAL = '2000'
    resetEnv()
    expect(ceilingFor('opened').maxLines).toBe(5_000)
    expect(ceilingFor('manual').maxLines).toBe(5_000)
    expect(checkCeiling(stats(6_000), 'opened')?.manualLines).toBeNull()
  })

  test('the message says it is a configured limit, how big the PR is, and what a maintainer can do', () => {
    const over = checkCeiling(stats(61_234, 412), 'opened')
    if (!over) throw new Error('expected over the ceiling')
    const notice = renderOverCeilingNotice(over)
    expect(notice).toContain("over this instance's review limit")
    expect(notice).toContain('61,234 lines in 412 files')
    expect(notice).toContain('reviews up to 40,000 changed lines automatically')
    expect(notice).toContain('a setting chosen by whoever runs squash')
    expect(notice).toContain('`SQUASH_REVIEW_MAX_LINES`')
    expect(notice).toContain('`@squash review` (up to 100,000 changed lines)')
    expect(overCeilingTitle(over)).toBe('Over the review limit (61,234 of 40,000 lines)')

    const manual = checkCeiling(stats(250_000, 3_000), 'manual')
    if (!manual) throw new Error('expected over the ceiling')
    const m = renderOverCeilingNotice(manual)
    expect(m).toContain('reviews up to 100,000 changed lines when a maintainer asks')
    expect(m).toContain('`SQUASH_REVIEW_MAX_LINES_MANUAL`')
    expect(m).not.toContain('@squash review')

    // shown in the sticky comment whatever the summary settings
    const body = renderSummaryComment({
      show: { summary: false, risk: false },
      summary: null,
      risk: null,
      notice,
      openSeverities: [],
      resolvedCount: 0,
      ctx: null,
    })
    expect(body?.startsWith(SUMMARY_MARKER)).toBe(true)
    expect(body).toContain('61,234 lines')
  })
})

test('an env cached before these settings existed (dev hot reload) still gets the defaults', () => {
  const env = getEnv() as unknown as Record<string, unknown>
  const saved = { ...env }
  try {
    delete env.SQUASH_REVIEW_MAX_LINES
    delete env.SQUASH_REVIEW_MAX_LINES_MANUAL
    delete env.SQUASH_REVIEW_PART_CONCURRENCY
    expect(ceilingFor('opened').maxLines).toBe(40_000)
    expect(ceilingFor('manual').maxLines).toBe(100_000)
    expect(checkCeiling(stats(34_040, 238), 'opened')).toBeNull()
    expect(partConcurrency('claude_code')).toBe(3)
  } finally {
    Object.assign(env, saved)
  }
})
