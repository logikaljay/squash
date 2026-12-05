import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { addMember, makeOrg, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { reviews, type User } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetWorkerForTests } from '../jobs/worker'
import { writeSettingsOverrides } from '../settings/resolve'
import { registerRunningReview, scheduleReview } from './schedule'
import { cancelReview, requestManualReview } from './service'
import { type Harness, installHarness } from './testing/harness'
import { allReviews, makeScenario, type Scenario } from './testing/scenario'

const t = setupTestDb()
let h: Harness
let s: Scenario
let owner: User

beforeEach(() => {
  h = installHarness()
  s = makeScenario()
  owner = makeUser({ login: 'boss' })
  addMember(s.team, owner, 'admin')
})
afterEach(() => {
  resetWorkerForTests()
  h.restore()
})

const pr = () => makePullRequest(s.repo, s.team.id, { headSha: 'c'.repeat(40) })

describe('requestManualReview', () => {
  test('an automatic review of the head that is still queued is made explicit, not duplicated', async () => {
    const p = pr()
    const auto = scheduleReview({ pr: p, trigger: 'push', requestedBy: null, supersede: [] })
    expect(await requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: p.id })).toEqual({
      status: 'queued',
      reviewId: auto.id,
    })
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ id: auto.id, trigger: 'manual', requestedBy: 'boss', status: 'queued' })
  })

  test('queues a manual review, then reports it as already queued', async () => {
    const p = pr()
    const first = await requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: p.id })
    expect(first.status).toBe('queued')
    expect(allReviews()[0]).toMatchObject({ id: first.reviewId, trigger: 'manual', requestedBy: 'boss' })
    expect(await requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: p.id })).toEqual({
      status: 'already_queued',
      reviewId: first.reviewId,
    })
  })

  test('authorization: admins only, never across teams', async () => {
    const p = pr()
    const member = makeUser()
    addMember(s.team, member, 'member')
    await expect(requestManualReview({ user: member, teamSlug: 'acme', pullRequestId: p.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(
      requestManualReview({ user: makeUser(), teamSlug: 'acme', pullRequestId: p.id }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    const other = makeTeam(owner, { slug: 'other' })
    const otherPr = makePullRequest(makeRepo(makeOrg(other), { watched: true }), other.id)
    await expect(
      requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: otherPr.id }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  test('closed PRs, unwatched repos and missing models are refused without creating rows', async () => {
    const closed = makePullRequest(s.repo, s.team.id, { state: 'closed' })
    await expect(
      requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: closed.id }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    const unwatched = makePullRequest(makeRepo(s.org, { watched: false }), s.team.id)
    await expect(
      requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: unwatched.id }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
    writeSettingsOverrides({ teamId: s.team.id, scope: 'team', scopeId: s.team.id, patch: { model: null } })
    await expect(requestManualReview({ user: owner, teamSlug: 'acme', pullRequestId: pr().id })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
    expect(allReviews()).toHaveLength(0)
  })
})

describe('cancelReview', () => {
  test('a queued review is skipped as cancelled; a finished one cannot be cancelled', async () => {
    const r = scheduleReview({ pr: pr(), trigger: 'manual', requestedBy: null, supersede: [] })
    expect(await cancelReview({ user: owner, teamSlug: 'acme', reviewId: r.id })).toEqual({ status: 'cancelled' })
    expect(t.db.select().from(reviews).where(eq(reviews.id, r.id)).get()).toMatchObject({
      status: 'skipped',
      skipReason: 'cancelled',
    })
    await expect(cancelReview({ user: owner, teamSlug: 'acme', reviewId: r.id })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  test('a running review is aborted in-process', async () => {
    const r = scheduleReview({ pr: pr(), trigger: 'manual', requestedBy: null, supersede: [] })
    t.db.update(reviews).set({ status: 'running' }).where(eq(reviews.id, r.id)).run()
    const controller = new AbortController()
    const unregister = registerRunningReview(r.id, controller)
    expect(await cancelReview({ user: owner, teamSlug: 'acme', reviewId: r.id })).toEqual({ status: 'cancelling' })
    expect(controller.signal.aborted).toBe(true)
    unregister()
  })

  test('a running review orphaned by a crash is closed out directly', async () => {
    const r = scheduleReview({ pr: pr(), trigger: 'manual', requestedBy: null, supersede: [] })
    t.db.update(reviews).set({ status: 'running' }).where(eq(reviews.id, r.id)).run()
    expect(await cancelReview({ user: owner, teamSlug: 'acme', reviewId: r.id })).toEqual({ status: 'cancelled' })
  })

  test('other teams cannot cancel', async () => {
    const r = scheduleReview({ pr: pr(), trigger: 'manual', requestedBy: null, supersede: [] })
    makeTeam(makeUser({ login: 'x' }), { slug: 'theirs' })
    await expect(cancelReview({ user: owner, teamSlug: 'theirs', reviewId: r.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })
})
