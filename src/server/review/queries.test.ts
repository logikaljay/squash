import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { makeFinding, makeReview } from '../analytics/testing'
import { getDb } from '../db/client'
import { makeOrg, makeProvider, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { findings } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { getReviewDetail, listReviews } from './queries'

setupTestDb()

const at = (min: number) => new Date(Date.UTC(2026, 11, 1) + min * 60_000)

function world() {
  const team = makeTeam(makeUser())
  const org = makeOrg(team, { accountLogin: 'acme' })
  const api = makeRepo(org, { name: 'api', watched: true })
  const web = makeRepo(org, { name: 'web', watched: true })
  const labs = makeOrg(team, { accountLogin: 'labs' })
  const ml = makeRepo(labs, { name: 'ml', watched: true })
  return { team, api, web, ml }
}

test('lists newest first with PR, repo and findings by severity; filters, search and pagination', () => {
  const { team, api, web, ml } = world()
  const pr1 = makePullRequest(api, team.id, { number: 12, title: 'Add idempotency keys', authorLogin: 'alice' })
  const pr2 = makePullRequest(web, team.id, { number: 7, title: 'Dark mode', authorLogin: 'bob' })
  const pr3 = makePullRequest(ml, team.id, { number: 3, title: 'Split before dedupe', authorLogin: 'carol' })
  const r1 = makeReview(pr1, { createdAt: at(1), findingsCount: 3 })
  makeFinding(r1, { severity: 'high' })
  makeFinding(r1, { severity: 'high' })
  makeFinding(r1, { severity: 'low' })
  makeReview(pr2, { createdAt: at(2), status: 'failed', error: 'boom' })
  makeReview(pr3, { createdAt: at(3), status: 'skipped', skipReason: 'diff_too_large' })

  const all = listReviews(team.id, {})
  expect(all.total).toBe(3)
  expect(all.items.map((i) => i.pullRequest.number)).toEqual([3, 7, 12])
  expect(all.items[2]?.bySeverity).toEqual({ high: 2, low: 1 })
  expect(all.items[2]?.repo).toEqual({ fullName: 'acme/api', name: 'api', orgLogin: 'acme', isPrivate: false })

  expect(listReviews(team.id, { status: 'failed' }).items.map((i) => i.pullRequest.number)).toEqual([7])
  expect(listReviews(team.id, { findings: 'with' }).items.map((i) => i.pullRequest.number)).toEqual([12])
  expect(listReviews(team.id, { findings: 'without' }).total).toBe(2)
  expect(listReviews(team.id, { org: 'acme' }).total).toBe(2)
  expect(listReviews(team.id, { repo: 'labs/ml' }).items.map((i) => i.pullRequest.number)).toEqual([3])
  expect(listReviews(team.id, { q: 'idempotency' }).total).toBe(1)
  expect(listReviews(team.id, { q: '#7' }).items.map((i) => i.pullRequest.title)).toEqual(['Dark mode'])
  expect(listReviews(team.id, { q: 'carol' }).total).toBe(1)
  expect(listReviews(team.id, { q: 'acme/web' }).total).toBe(1)
  expect(listReviews(team.id, { q: '100%' }).total).toBe(0) // LIKE wildcards are escaped

  const p2 = listReviews(team.id, { pageSize: 2, page: 2 })
  expect(p2.items.map((i) => i.pullRequest.number)).toEqual([12])
  expect(p2.page).toBe(2)
  // a page past the end clamps to the last page
  expect(listReviews(team.id, { pageSize: 2, page: 9 }).page).toBe(2)
})

test("never lists another team's reviews, whatever the filters say", () => {
  const { team } = world()
  const other = makeTeam(makeUser())
  const theirRepo = makeRepo(makeOrg(other, { accountLogin: 'rival' }), { name: 'secret' })
  const theirReview = makeReview(makePullRequest(theirRepo, other.id, { title: 'Secret plans' }))
  expect(listReviews(team.id, {}).total).toBe(0)
  expect(listReviews(team.id, { repo: 'rival/secret' }).total).toBe(0)
  expect(listReviews(team.id, { q: 'Secret' }).total).toBe(0)
  expect(listReviews(team.id, { q: theirReview.id }).total).toBe(0)
  try {
    getReviewDetail(team.id, theirReview.id)
    throw new Error('expected NOT_FOUND')
  } catch (e) {
    expect(isAppError(e, 'NOT_FOUND')).toBe(true)
  }
})

test('detail: findings by severity, links out to GitHub, what this review resolved, and the PR timeline', () => {
  const { team, api } = world()
  const provider = makeProvider(team, { label: 'Anthropic' })
  const pr = makePullRequest(api, team.id, { number: 42, headSha: 'b'.repeat(40) })
  const first = makeReview(pr, { createdAt: at(1), headSha: 'a'.repeat(40), findingsCount: 2 })
  const fixedLater = makeFinding(first, { severity: 'low', title: 'Earlier', githubCommentId: 99 })
  const second = makeReview(pr, {
    createdAt: at(2),
    headSha: 'b'.repeat(40),
    baseSha: 'a'.repeat(40),
    mode: 'incremental',
    providerId: provider.id,
    providerKind: 'mock',
    model: 'm-1',
    githubReviewId: 555,
    findingsCount: 2,
  })
  makeFinding(second, { severity: 'low', path: 'z.ts', title: 'Low one' })
  makeFinding(second, { severity: 'critical', path: 'a.ts', line: 9, startLine: 5, title: 'Critical one' })
  // mark the earlier finding fixed by the second review
  getDb()
    .update(findings)
    .set({ status: 'resolved', resolution: 'fixed', resolvedInReviewId: second.id, resolvedAt: at(2) })
    .where(eq(findings.id, fixedLater.id))
    .run()

  const d = getReviewDetail(team.id, second.id)
  expect(d.providerLabel).toBe('Anthropic')
  expect(d.findings.map((f) => f.title)).toEqual(['Critical one', 'Low one'])
  expect(d.findings[0]?.fileUrl).toBe(`https://github.com/acme/api/blob/${'b'.repeat(40)}/a.ts#L5-L9`)
  expect(d.urls.pullRequest).toBe('https://github.com/acme/api/pull/42')
  expect(d.urls.compare).toBe(`https://github.com/acme/api/compare/${'a'.repeat(40)}...${'b'.repeat(40)}`)
  expect(d.urls.githubReview).toBe('https://github.com/acme/api/pull/42#pullrequestreview-555')
  expect(d.resolvedHere.map((f) => f.title)).toEqual(['Earlier'])
  expect(d.timeline.map((r) => r.id)).toEqual([second.id, first.id])
  expect(d.pullRequest.headMoved).toBe(false)

  const old = getReviewDetail(team.id, first.id)
  expect(old.pullRequest.headMoved).toBe(true)
  expect(old.findings[0]?.commentUrl).toBe('https://github.com/acme/api/pull/42#discussion_r99')
  expect(old.findings[0]?.status).toBe('resolved')
  expect(old.findings[0]?.resolvedInReviewId).toBe(second.id)
  expect(old.providerLabel).toBeNull()
})
