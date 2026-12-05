import { describe, expect, test } from 'bun:test'
import { makeOrg, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { setupTestDb } from '../db/testing'
import { teamAnalytics } from './queries'
import { bucketIndex, DAY_MS, median, rangeWindows } from './range'
import { makeFinding, makeReview } from './testing'

const t = setupTestDb()

// 4 Dec 2026, 12:00 UTC. The 7-day window is [28 Nov 00:00, 5 Dec 00:00); previous [21 Nov, 28 Nov).
const NOW = Date.UTC(2026, 11, 4, 12)
const END = Date.UTC(2026, 11, 5)
const START = END - 7 * DAY_MS
const d = (daysBeforeEnd: number, hours = 0) => new Date(END - daysBeforeEnd * DAY_MS + hours * 3600_000)

describe('rangeWindows', () => {
  test('ends at the next UTC midnight, with a preceding comparison window', () => {
    const w = rangeWindows(7, NOW)
    expect(w.current).toEqual({ start: START, end: END })
    expect(w.previous).toEqual({ start: START - 7 * DAY_MS, end: START })
    expect(w.buckets).toHaveLength(7)
    expect(w.buckets[0]).toEqual({ start: START, end: START + DAY_MS })
    expect(w.buckets.at(-1)?.end).toBe(END)
  })

  test('90 days uses weekly buckets counted back from the end; only the first is clipped', () => {
    const w = rangeWindows(90, NOW)
    expect(w.bucketMs).toBe(7 * DAY_MS)
    expect(w.buckets).toHaveLength(13)
    expect(w.buckets[0]?.start).toBe(w.current.start)
    expect((w.buckets[0]?.end ?? 0) - (w.buckets[0]?.start ?? 0)).toBe(6 * DAY_MS)
    for (const b of w.buckets.slice(1)) expect(b.end - b.start).toBe(7 * DAY_MS)
  })

  test('bucketIndex puts every instant in the bucket that contains it', () => {
    for (const days of [7, 30, 90] as const) {
      const w = rangeWindows(days, NOW)
      for (const [i, b] of w.buckets.entries()) {
        expect(bucketIndex(w, b.start)).toBe(i)
        expect(bucketIndex(w, b.end - 1)).toBe(i)
      }
    }
  })

  test('median', () => {
    expect(median([])).toBeNull()
    expect(median([5])).toBe(5)
    expect(median([9, 1, 5])).toBe(5)
    expect(median([4, 1, 3, 2])).toBe(2.5)
  })
})

function world() {
  const owner = makeUser()
  const team = makeTeam(owner)
  const org = makeOrg(team, { accountLogin: 'acme' })
  const api = makeRepo(org, { name: 'api', watched: true })
  const web = makeRepo(org, { name: 'web', watched: true })
  const otherOrg = makeOrg(team, { accountLogin: 'labs' })
  const ml = makeRepo(otherOrg, { name: 'ml', watched: true })
  return { owner, team, org, api, web, otherOrg, ml }
}

describe('teamAnalytics', () => {
  test('counts PRs, reviews, findings and the merged-PR resolution rate by the documented definitions', () => {
    const { team, api, web } = world()

    // PR 1 (api), merged in the window. Two completed reviews and one failed.
    const pr1 = makePullRequest(api, team.id, { state: 'merged', createdAt: d(6), mergedAt: d(1), closedAt: d(1) })
    const r1 = makeReview(pr1, {
      createdAt: d(6),
      durationMs: 60_000,
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: 0.5,
    })
    const r2 = makeReview(pr1, {
      createdAt: d(5),
      trigger: 'push',
      durationMs: 120_000,
      inputTokens: 500,
      outputTokens: 50,
    })
    makeReview(pr1, { createdAt: d(4), status: 'failed', inputTokens: 10, outputTokens: 0 })
    // findings on PR 1: resolved (fixed by r2), dismissed, open, resolved (thread)
    makeFinding(r1, {
      severity: 'critical',
      createdAt: d(6),
      status: 'resolved',
      resolution: 'fixed',
      resolvedAt: d(5, 1),
      resolvedInReviewId: r2.id,
    })
    makeFinding(r1, {
      severity: 'high',
      createdAt: d(6),
      status: 'dismissed',
      resolution: 'reaction',
      resolvedAt: d(5),
    })
    makeFinding(r1, { severity: 'low', createdAt: d(6) })
    makeFinding(r2, {
      severity: 'medium',
      createdAt: d(5),
      status: 'resolved',
      resolution: 'thread_resolved',
      resolvedAt: d(2),
    })

    // PR 2 (web), still open: one resolved, one open finding. Not in the rate denominator.
    const pr2 = makePullRequest(web, team.id, { createdAt: d(3) })
    const r3 = makeReview(pr2, { createdAt: d(3), durationMs: 30_000 })
    makeFinding(r3, { severity: 'high', createdAt: d(3), status: 'resolved', resolution: 'fixed', resolvedAt: d(2) })
    makeFinding(r3, { severity: 'high', createdAt: d(3) })

    // PR 3 (web), closed without merging, with an open finding: excluded from the rate.
    const pr3 = makePullRequest(web, team.id, { state: 'closed', createdAt: d(3), closedAt: d(2) })
    const r4 = makeReview(pr3, { createdAt: d(3) })
    makeFinding(r4, { createdAt: d(3) })

    // A skipped and a queued review: neither "run" nor PRs reviewed.
    const pr4 = makePullRequest(api, team.id, { createdAt: d(1) })
    makeReview(pr4, { createdAt: d(1), status: 'skipped', skipReason: 'no_model' })
    makeReview(pr4, { createdAt: d(1, 20), status: 'queued' })

    const a = teamAnalytics(team.id, { days: 7 }, NOW)
    expect(a.current.prsReviewed).toBe(3) // pr1, pr2, pr3 (pr4 never completed)
    expect(a.current.reviewsRun).toBe(5) // r1, r2, failed, r3, r4
    expect(a.current.findingsFound).toBe(7)
    expect(a.current.findingsResolved).toBe(3) // resolvedAt in window AND status resolved
    expect(a.current.merged).toEqual({ findings: 4, resolved: 2, dismissed: 1, open: 1, prs: 1 })
    expect(a.current.resolutionRate).toBe(0.5)
    // times to resolve: 1 day 1 hour, 3 days, 1 day → median 1 day 1 hour
    expect(a.current.medianTimeToResolveMs).toBe(DAY_MS + 3600_000)

    expect(a.status).toEqual({ open: 3, resolved: 3, dismissed: 1 })
    expect(a.severity.map((s) => [s.severity, s.total])).toEqual([
      ['critical', 1],
      ['high', 3],
      ['medium', 2],
      ['low', 1],
    ])
    expect(a.outcomes).toEqual({ completed: 4, failed: 1, skipped: 1, superseded: 0, pending: 1 })
    expect(a.medianReviewDurationMs).toBe(60_000) // 30s, 60s, 120s
    expect(a.usage.inputTokens).toBe(1510)
    expect(a.usage.outputTokens).toBe(150)
    expect(a.usage.costUsd).toBe(0.5)
    expect(a.usage.costReviews).toBe(1)
    expect(a.usage.tokenReviews).toBe(3)

    // the series adds up to the totals, in the right buckets
    const sum = (k: 'completed' | 'failed' | 'found' | 'resolved' | 'skipped') => a.series.reduce((n, p) => n + p[k], 0)
    expect(sum('completed')).toBe(4)
    expect(sum('failed')).toBe(1)
    expect(sum('skipped')).toBe(1)
    expect(sum('found')).toBe(7)
    expect(sum('resolved')).toBe(3)
    expect(a.series[1]?.found).toBe(3) // d(6) is the start of the second day
    expect(a.series[0]?.found).toBe(0)
    expect(a.series[0]?.start).toBe(START)

    // top repos: api has 3 runs, web 2
    expect(a.topRepos.map((r) => [r.fullName, r.reviewsRun, r.findingsFound, r.resolutionRate])).toEqual([
      ['acme/api', 3, 4, 0.5],
      ['acme/web', 2, 3, null],
    ])
    expect(a.activeRepoCount).toBe(2)
  })

  test('the previous window is counted separately and nothing outside either window leaks in', () => {
    const { team, api } = world()
    const old = makePullRequest(api, team.id, { state: 'merged', createdAt: d(10), mergedAt: d(9) })
    const r = makeReview(old, { createdAt: d(10) })
    makeFinding(r, { createdAt: d(10), status: 'resolved', resolution: 'fixed', resolvedAt: d(9) })
    makeFinding(r, { createdAt: d(10) })
    // much older: in neither window
    const ancient = makePullRequest(api, team.id, { state: 'merged', createdAt: d(40), mergedAt: d(39) })
    makeFinding(makeReview(ancient, { createdAt: d(40) }), { createdAt: d(40) })

    const a = teamAnalytics(team.id, { days: 7 }, NOW)
    expect(a.current.prsReviewed).toBe(0)
    expect(a.current.findingsFound).toBe(0)
    expect(a.current.resolutionRate).toBeNull()
    expect(a.series.every((p) => p.found === 0 && p.completed === 0)).toBe(true)
    expect(a.topRepos).toEqual([])
    expect(a.previous.prsReviewed).toBe(1)
    expect(a.previous.findingsFound).toBe(2)
    expect(a.previous.findingsResolved).toBe(1)
    expect(a.previous.resolutionRate).toBe(0.5)
  })

  test('a finding resolved in the window counts as resolved even if it was raised before it', () => {
    const { team, api } = world()
    const pr = makePullRequest(api, team.id, { createdAt: d(12) })
    makeFinding(makeReview(pr, { createdAt: d(12) }), {
      createdAt: d(12),
      status: 'resolved',
      resolution: 'thread_resolved',
      resolvedAt: d(2),
    })
    const a = teamAnalytics(team.id, { days: 7 }, NOW)
    expect(a.current.findingsFound).toBe(0)
    expect(a.current.findingsResolved).toBe(1)
    expect(a.current.medianTimeToResolveMs).toBe(10 * DAY_MS)
  })

  test('org and repo filters narrow every number; unknown filters are dropped', () => {
    const { team, api, web, ml } = world()
    for (const repo of [api, web, ml]) {
      const pr = makePullRequest(repo, team.id, { createdAt: d(2) })
      makeFinding(makeReview(pr, { createdAt: d(2) }), { createdAt: d(2) })
    }
    expect(teamAnalytics(team.id, { days: 7 }, NOW).current.findingsFound).toBe(3)

    const byOrg = teamAnalytics(team.id, { days: 7, org: 'ACME' }, NOW)
    expect(byOrg.filters).toEqual({ org: 'acme', repo: null })
    expect(byOrg.current.findingsFound).toBe(2)
    expect(byOrg.current.prsReviewed).toBe(2)

    const byRepo = teamAnalytics(team.id, { days: 7, repo: 'labs/ml' }, NOW)
    expect(byRepo.filters).toEqual({ org: 'labs', repo: 'labs/ml' })
    expect(byRepo.current.findingsFound).toBe(1)
    expect(byRepo.topRepos.map((r) => r.fullName)).toEqual(['labs/ml'])

    const unknown = teamAnalytics(team.id, { days: 7, org: 'nope' }, NOW)
    expect(unknown.filters).toEqual({ org: null, repo: null })
    expect(unknown.current.findingsFound).toBe(3)

    expect(byOrg.options.orgs.map((o) => o.login)).toEqual(['acme', 'labs'])
    expect(byOrg.options.repos.map((r) => r.fullName)).toEqual(['acme/api', 'acme/web', 'labs/ml'])
  })

  test('tenant isolation: another team’s data never counts, even when its repo is named in a filter', () => {
    const { team, api } = world()
    const other = makeTeam(makeUser())
    const theirOrg = makeOrg(other, { accountLogin: 'rival' })
    const theirRepo = makeRepo(theirOrg, { name: 'secret', watched: true })
    const theirPr = makePullRequest(theirRepo, other.id, { state: 'merged', createdAt: d(2), mergedAt: d(1) })
    const theirReview = makeReview(theirPr, { createdAt: d(2), inputTokens: 999 })
    makeFinding(theirReview, { createdAt: d(2), status: 'resolved', resolution: 'fixed', resolvedAt: d(1) })

    const ours = makePullRequest(api, team.id, { createdAt: d(2) })
    makeReview(ours, { createdAt: d(2) })

    const a = teamAnalytics(team.id, { days: 7 }, NOW)
    expect(a.current.prsReviewed).toBe(1)
    expect(a.current.findingsFound).toBe(0)
    expect(a.current.findingsResolved).toBe(0)
    expect(a.current.merged.findings).toBe(0)
    expect(a.usage.inputTokens).toBe(0)
    expect(a.options.orgs.map((o) => o.login)).toEqual(['acme', 'labs'])

    const spoofed = teamAnalytics(team.id, { days: 7, repo: 'rival/secret' }, NOW)
    expect(spoofed.filters.repo).toBeNull()
    expect(spoofed.current.findingsFound).toBe(0)
    expect(spoofed.topRepos.map((r) => r.fullName)).toEqual(['acme/api'])

    const spoofedOrg = teamAnalytics(team.id, { days: 7, org: 'rival' }, NOW)
    expect(spoofedOrg.filters.org).toBeNull()
    expect(spoofedOrg.current.findingsResolved).toBe(0)
  })

  test('cost is null when no provider reported one (subscription CLIs)', () => {
    const { team, api } = world()
    const pr = makePullRequest(api, team.id, { createdAt: d(2) })
    makeReview(pr, { createdAt: d(2), providerKind: 'claude_code', model: 'sonnet', inputTokens: 10, outputTokens: 5 })
    const a = teamAnalytics(team.id, { days: 7 }, NOW)
    expect(a.usage.costUsd).toBeNull()
    expect(a.usage.byModel).toEqual([
      {
        providerKind: 'claude_code',
        model: 'sonnet',
        reviews: 1,
        inputTokens: 10,
        outputTokens: 5,
        costUsd: null,
        costReviews: 0,
      },
    ])
  })
})

describe('query plans', () => {
  test('the window queries use their team indexes (created_at, and the resolved_at / merged_at cohorts)', () => {
    const plan = (q: string) =>
      (t.sqlite.query(`EXPLAIN QUERY PLAN ${q}`).all() as Array<{ detail: string }>).map((r) => r.detail).join('\n')
    expect(
      plan("SELECT COUNT(*) FROM reviews r WHERE r.team_id = 'x' AND r.created_at >= 1 AND r.created_at < 2"),
    ).toContain('reviews_team_id_created_at_idx')
    expect(
      plan("SELECT COUNT(*) FROM findings f WHERE f.team_id = 'x' AND f.created_at >= 1 AND f.created_at < 2"),
    ).toContain('findings_team_id_created_at_idx')
    expect(
      plan(
        "SELECT COUNT(*) FROM findings f WHERE f.team_id = 'x' AND f.created_at < 2 AND f.status = 'resolved' AND f.resolved_at >= 1 AND f.resolved_at < 2",
      ),
    ).toContain('findings_team_id_resolved_at_idx (team_id=? AND resolved_at>? AND resolved_at<?)')
    const merged = plan(
      "SELECT COUNT(f.id) FROM pull_requests p JOIN findings f ON f.pull_request_id = p.id WHERE p.team_id = 'x' AND p.state = 'merged' AND p.merged_at >= 1 AND p.merged_at < 2",
    )
    expect(merged).toContain('pull_requests_team_id_merged_at_idx (team_id=? AND merged_at>? AND merged_at<?)')
    expect(merged).toContain('findings_pull_request_id_status_idx')
  })
})
