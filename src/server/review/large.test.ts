import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { REVIEW_TRIGGERS } from '@/lib/enums'
import { getDb } from '../db/client'
import { makePullRequest } from '../db/fixtures'
import { reviews } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { getEnv, resetEnv } from '../env'
import { resetWorkerForTests } from '../jobs/worker'
import { holdsBackLargePr, largePrsOnRequest } from './large'
import { recordHeldBack, recordVisibleSkip, scheduleReview, upgradeToManual } from './schedule'
import { allReviews, makeScenario } from './testing/scenario'

setupTestDb()
afterEach(() => {
  delete process.env.SQUASH_REVIEW_LARGE_PRS
  resetEnv()
  resetWorkerForTests()
})

describe('the decision (pure)', () => {
  test('automatic triggers hold back a PR of more than one part; explicit requests never', () => {
    for (const trigger of REVIEW_TRIGGERS)
      for (const parts of [0, 1, 2, 15])
        for (const onRequest of [true, false])
          expect(holdsBackLargePr({ trigger, parts, onRequest })).toBe(onRequest && trigger !== 'manual' && parts > 1)
  })

  test('at the line (one part) is reviewed; one part over is held', () => {
    expect(holdsBackLargePr({ trigger: 'push', parts: 1, onRequest: true })).toBe(false)
    expect(holdsBackLargePr({ trigger: 'push', parts: 2, onRequest: true })).toBe(true)
    expect(holdsBackLargePr({ trigger: 'manual', parts: 2, onRequest: true })).toBe(false)
  })
})

describe('SQUASH_REVIEW_LARGE_PRS', () => {
  test('defaults to on request; `auto` restores automatic reviews; anything else is rejected', () => {
    expect(largePrsOnRequest()).toBe(true)
    process.env.SQUASH_REVIEW_LARGE_PRS = 'auto'
    resetEnv()
    expect(largePrsOnRequest()).toBe(false)
    process.env.SQUASH_REVIEW_LARGE_PRS = 'request'
    resetEnv()
    expect(largePrsOnRequest()).toBe(true)
    process.env.SQUASH_REVIEW_LARGE_PRS = 'yes'
    resetEnv()
    expect(() => getEnv()).toThrow(/SQUASH_REVIEW_LARGE_PRS/)
  })

  test('an env parsed before the setting existed (hot reload) counts as the default', () => {
    const env = getEnv() as { SQUASH_REVIEW_LARGE_PRS?: string }
    delete env.SQUASH_REVIEW_LARGE_PRS
    expect(largePrsOnRequest()).toBe(true)
  })
})

describe('recordHeldBack: one row per PR, refreshed', () => {
  function setup() {
    const s = makeScenario()
    const pr = makePullRequest(s.repo, s.team.id, { headSha: 'a'.repeat(40) })
    return { s, pr }
  }
  const queue = (pr: ReturnType<typeof makePullRequest>, headSha: string, trigger: 'push' | 'opened' = 'push') => {
    return scheduleReview({ pr: { ...pr, headSha }, trigger, requestedBy: null, supersede: [] })
  }

  test('the first hold marks the row; later ones fold into it and delete their own row', () => {
    const { pr } = setup()
    const r1 = queue(pr, 'a'.repeat(40), 'opened')
    getDb().update(reviews).set({ checkRunId: 11 }).where(eq(reviews.id, r1.id)).run()
    expect(recordHeldBack({ reviewId: r1.id, reason: 'large_pr', note: 'n1' })).toEqual({
      outcome: 'held',
      keptId: r1.id,
      checkRunId: 11,
    })
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'large_pr', error: 'n1', model: null })

    const r2 = queue(pr, 'b'.repeat(40))
    getDb().update(reviews).set({ checkRunId: 12 }).where(eq(reviews.id, r2.id)).run()
    expect(recordHeldBack({ reviewId: r2.id, reason: 'large_review_running', note: 'n2' })).toEqual({
      outcome: 'held',
      keptId: r1.id,
      checkRunId: 12,
    })
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({
      id: r1.id,
      headSha: 'b'.repeat(40),
      trigger: 'push',
      skipReason: 'large_review_running',
      error: 'n2',
      checkRunId: 12,
    })
  })

  test('a row of another kind in between starts a new one', () => {
    const { pr } = setup()
    const r1 = queue(pr, 'a'.repeat(40))
    recordHeldBack({ reviewId: r1.id, reason: 'large_pr', note: null })
    const between = recordVisibleSkip({ pr, trigger: 'push', requestedBy: null, reason: 'no_model' })
    getDb()
      .update(reviews)
      .set({ createdAt: new Date(Date.now() + 1000) })
      .where(eq(reviews.id, between.id))
      .run()
    const r3 = queue(pr, 'c'.repeat(40))
    expect(recordHeldBack({ reviewId: r3.id, reason: 'large_pr', note: null })).toMatchObject({ keptId: r3.id })
    expect(
      allReviews()
        .map((r) => r.skipReason)
        .sort(),
    ).toEqual(['large_pr', 'large_pr', 'no_model'])
  })

  test('an explicit request that landed first wins: nothing is held', () => {
    const { pr } = setup()
    const r = queue(pr, 'a'.repeat(40))
    expect(upgradeToManual({ reviewId: r.id, requestedBy: 'carol', supersede: [] })).toBe(true)
    expect(recordHeldBack({ reviewId: r.id, reason: 'large_pr', note: null })).toEqual({ outcome: 'explicit' })
    expect(allReviews()[0]).toMatchObject({ status: 'queued', trigger: 'manual', requestedBy: 'carol' })
  })

  test('a review that is no longer pending is left alone', () => {
    const { pr } = setup()
    const r = queue(pr, 'a'.repeat(40))
    getDb().update(reviews).set({ status: 'skipped', skipReason: 'cancelled' }).where(eq(reviews.id, r.id)).run()
    expect(recordHeldBack({ reviewId: r.id, reason: 'large_pr', note: null })).toEqual({ outcome: 'gone' })
    expect(upgradeToManual({ reviewId: r.id, requestedBy: 'x', supersede: [] })).toBe(false)
  })
})
