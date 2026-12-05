import { type SQL, sql } from 'drizzle-orm'
import { SEVERITIES, type Severity } from '@/lib/enums'
import type { ProviderKind } from '@/lib/providers'
import { getDb } from '../db/client'
import { median, type RangeDays, type RangeWindows, rangeWindows, type Window } from './range'
import {
  type FilterOptions,
  filterOptions,
  type ResolvedScope,
  resolveScope,
  type ScopeFilter,
  scopeSql,
} from './scope'
import { one } from './sql'

// Team analytics (docs/architecture.md → "Analytics definitions"). Every query is scoped by the
// team id from the guard and by a time window, and is a plain aggregate over one index range:
//   reviews  → reviews_team_id_created_at_idx
//   findings → findings_team_id_created_at_idx (found) / findings_team_id_resolved_at_idx (resolved)
//   merged   → pull_requests_team_id_merged_at_idx → findings_pull_request_id_status_idx
// (analytics.test.ts → "query plans" checks that SQLite really picks them.)
// Medians are computed in JS from one integer column (SQLite has no median()).

export interface PeriodTotals {
  /** Distinct PRs with at least one completed review created in the window. */
  prsReviewed: number
  /** Reviews created in the window that ran: completed + failed. */
  reviewsRun: number
  /** Findings created in the window. */
  findingsFound: number
  /** Findings whose status is `resolved` and whose resolvedAt falls in the window. */
  findingsResolved: number
  /** Resolution rate cohort: findings on PRs merged in the window. */
  merged: { findings: number; resolved: number; dismissed: number; open: number; prs: number }
  /** resolved / findings on PRs merged in the window; null when there were none. */
  resolutionRate: number | null
  /** Median ms from a finding being raised to it being resolved, over findingsResolved. */
  medianTimeToResolveMs: number | null
}

export interface SeriesPoint {
  /** Bucket start, epoch ms. */
  start: number
  end: number
  completed: number
  failed: number
  /** Skipped + superseded. */
  skipped: number
  found: number
  resolved: number
}

export interface RepoActivity {
  fullName: string
  orgLogin: string
  name: string
  isPrivate: boolean
  prsReviewed: number
  reviewsRun: number
  findingsFound: number
  /** Merged-PR cohort for this repo (same definition as the team rate). */
  mergedFindings: number
  mergedResolved: number
  resolutionRate: number | null
}

export interface ModelUsage {
  providerKind: ProviderKind | null
  model: string | null
  reviews: number
  inputTokens: number
  outputTokens: number
  /** Sum over reviews whose provider reported a cost; null when none did. */
  costUsd: number | null
  /** How many of `reviews` carry a reported cost. */
  costReviews: number
}

export interface TeamAnalytics {
  range: { days: RangeDays; start: number; end: number; previousStart: number; bucketMs: number }
  filters: ResolvedScope['applied']
  options: FilterOptions
  current: PeriodTotals
  previous: PeriodTotals
  /** Findings created in the window, by severity and current status. */
  severity: Array<{ severity: Severity; open: number; resolved: number; dismissed: number; total: number }>
  /** Current status of findings created in the window. */
  status: { open: number; resolved: number; dismissed: number }
  /** Reviews created in the window by outcome. `pending` = queued or running. */
  outcomes: { completed: number; failed: number; skipped: number; superseded: number; pending: number }
  medianReviewDurationMs: number | null
  series: SeriesPoint[]
  /** Most active repos in the window (by reviews run), at most 6. */
  topRepos: RepoActivity[]
  /** Repos with any activity in the window (for "+N more"). */
  activeRepoCount: number
  usage: {
    inputTokens: number
    outputTokens: number
    costUsd: number | null
    costReviews: number
    tokenReviews: number
    byModel: ModelUsage[]
  }
}

const n = (v: unknown): number => (typeof v === 'number' ? v : v == null ? 0 : Number(v))

function inWindow(alias: string, column: string, w: Window): SQL {
  const col = sql.raw(`${alias}.${column}`)
  return sql`${col} >= ${w.start} AND ${col} < ${w.end}`
}

function periodTotals(teamId: string, scope: ResolvedScope, w: Window): PeriodTotals {
  const db = getDb()
  const reviewRow = one<{ prs: number; run: number }>(sql`
    SELECT COUNT(DISTINCT CASE WHEN r.status = 'completed' THEN r.pull_request_id END) AS prs,
           SUM(r.status IN ('completed', 'failed')) AS run
    FROM reviews r
    WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', w)}${scopeSql('r', scope)}`)

  const found = one<{ n: number }>(sql`
    SELECT COUNT(*) AS n FROM findings f
    WHERE f.team_id = ${teamId} AND ${inWindow('f', 'created_at', w)}${scopeSql('f', scope)}`)

  // A finding can't be resolved before it exists, so `created_at < end` bounds the index scan.
  const resolvedDurations = db
    .all<{ d: number }>(sql`
      SELECT f.resolved_at - f.created_at AS d FROM findings f
      WHERE f.team_id = ${teamId} AND f.created_at < ${w.end}
        AND f.status = 'resolved' AND ${inWindow('f', 'resolved_at', w)}${scopeSql('f', scope)}`)
    .map((r) => Math.max(0, n(r.d)))

  const merged = one<{ findings: number; resolved: number; dismissed: number; prs: number }>(sql`
    SELECT COUNT(f.id) AS findings,
           SUM(f.status = 'resolved') AS resolved,
           SUM(f.status = 'dismissed') AS dismissed,
           COUNT(DISTINCT p.id) AS prs
    FROM pull_requests p JOIN findings f ON f.pull_request_id = p.id AND f.team_id = p.team_id
    WHERE p.team_id = ${teamId} AND p.state = 'merged' AND ${inWindow('p', 'merged_at', w)}${scopeSql('p', scope)}`)

  const m = {
    findings: n(merged?.findings),
    resolved: n(merged?.resolved),
    dismissed: n(merged?.dismissed),
    open: 0,
    prs: n(merged?.prs),
  }
  m.open = m.findings - m.resolved - m.dismissed
  return {
    prsReviewed: n(reviewRow?.prs),
    reviewsRun: n(reviewRow?.run),
    findingsFound: n(found?.n),
    findingsResolved: resolvedDurations.length,
    merged: m,
    resolutionRate: m.findings ? m.resolved / m.findings : null,
    medianTimeToResolveMs: median(resolvedDurations),
  }
}

/** SQL expression for the bucket index of `<alias>.<column>` (mirrors range.bucketIndex). */
function bucketSql(alias: string, column: string, w: RangeWindows): SQL {
  const col = sql.raw(`${alias}.${column}`)
  // CAST: bound JS numbers may arrive as REAL, and we want floor division.
  return sql`${w.buckets.length - 1} - CAST((${w.current.end - 1} - ${col}) / ${w.bucketMs} AS INTEGER)`
}

function series(teamId: string, scope: ResolvedScope, w: RangeWindows): SeriesPoint[] {
  const db = getDb()
  const points: SeriesPoint[] = w.buckets.map((b) => ({
    start: b.start,
    end: b.end,
    completed: 0,
    failed: 0,
    skipped: 0,
    found: 0,
    resolved: 0,
  }))
  const at = (i: unknown) => points[n(i)]

  for (const row of db.all<{ b: number; completed: number; failed: number; skipped: number }>(sql`
    SELECT ${bucketSql('r', 'created_at', w)} AS b,
           SUM(r.status = 'completed') AS completed,
           SUM(r.status = 'failed') AS failed,
           SUM(r.status IN ('skipped', 'superseded')) AS skipped
    FROM reviews r
    WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', w.current)}${scopeSql('r', scope)}
    GROUP BY b`)) {
    const p = at(row.b)
    if (!p) continue
    p.completed = n(row.completed)
    p.failed = n(row.failed)
    p.skipped = n(row.skipped)
  }

  for (const row of db.all<{ b: number; c: number }>(sql`
    SELECT ${bucketSql('f', 'created_at', w)} AS b, COUNT(*) AS c FROM findings f
    WHERE f.team_id = ${teamId} AND ${inWindow('f', 'created_at', w.current)}${scopeSql('f', scope)}
    GROUP BY b`)) {
    const p = at(row.b)
    if (p) p.found = n(row.c)
  }

  for (const row of db.all<{ b: number; c: number }>(sql`
    SELECT ${bucketSql('f', 'resolved_at', w)} AS b, COUNT(*) AS c FROM findings f
    WHERE f.team_id = ${teamId} AND f.created_at < ${w.current.end}
      AND f.status = 'resolved' AND ${inWindow('f', 'resolved_at', w.current)}${scopeSql('f', scope)}
    GROUP BY b`)) {
    const p = at(row.b)
    if (p) p.resolved = n(row.c)
  }
  return points
}

function topRepos(teamId: string, scope: ResolvedScope, w: Window): { top: RepoActivity[]; active: number } {
  const db = getDb()
  const byRepo = new Map<string, { prs: number; run: number; found: number; mf: number; mr: number }>()
  const get = (id: string) => {
    let v = byRepo.get(id)
    if (!v) {
      v = { prs: 0, run: 0, found: 0, mf: 0, mr: 0 }
      byRepo.set(id, v)
    }
    return v
  }
  for (const r of db.all<{ id: string; prs: number; run: number }>(sql`
    SELECT r.repo_id AS id,
           COUNT(DISTINCT CASE WHEN r.status = 'completed' THEN r.pull_request_id END) AS prs,
           SUM(r.status IN ('completed', 'failed')) AS run
    FROM reviews r
    WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', w)}${scopeSql('r', scope)}
    GROUP BY r.repo_id`)) {
    const v = get(r.id)
    v.prs = n(r.prs)
    v.run = n(r.run)
  }
  for (const r of db.all<{ id: string; c: number }>(sql`
    SELECT f.repo_id AS id, COUNT(*) AS c FROM findings f
    WHERE f.team_id = ${teamId} AND ${inWindow('f', 'created_at', w)}${scopeSql('f', scope)}
    GROUP BY f.repo_id`))
    get(r.id).found = n(r.c)
  for (const r of db.all<{ id: string; c: number; resolved: number }>(sql`
    SELECT p.repo_id AS id, COUNT(f.id) AS c, SUM(f.status = 'resolved') AS resolved
    FROM pull_requests p JOIN findings f ON f.pull_request_id = p.id AND f.team_id = p.team_id
    WHERE p.team_id = ${teamId} AND p.state = 'merged' AND ${inWindow('p', 'merged_at', w)}${scopeSql('p', scope)}
    GROUP BY p.repo_id`)) {
    const v = get(r.id)
    v.mf = n(r.c)
    v.mr = n(r.resolved)
  }

  const active = [...byRepo.entries()].filter(([, v]) => v.run > 0 || v.found > 0 || v.mf > 0)
  active.sort(([, a], [, b]) => b.run - a.run || b.found - a.found || b.prs - a.prs)
  const top = active.slice(0, 6)
  if (top.length === 0) return { top: [], active: 0 }

  const ids = top.map(([id]) => id)
  const meta = new Map(
    db
      .all<{ id: string; fullName: string; name: string; orgLogin: string; isPrivate: number }>(sql`
        SELECT r.id AS id, r.full_name AS fullName, r.name AS name, o.account_login AS orgLogin, r.private AS isPrivate
        FROM repos r JOIN orgs o ON o.id = r.org_id
        WHERE r.id IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})`)
      .map((r) => [r.id, r]),
  )
  return {
    active: active.length,
    top: top.map(([id, v]) => {
      const m = meta.get(id)
      return {
        fullName: m?.fullName ?? id,
        orgLogin: m?.orgLogin ?? '',
        name: m?.name ?? id,
        isPrivate: !!m?.isPrivate,
        prsReviewed: v.prs,
        reviewsRun: v.run,
        findingsFound: v.found,
        mergedFindings: v.mf,
        mergedResolved: v.mr,
        resolutionRate: v.mf ? v.mr / v.mf : null,
      }
    }),
  }
}

export function teamAnalytics(
  teamId: string,
  args: ScopeFilter & { days: RangeDays },
  now: number = Date.now(),
): TeamAnalytics {
  const db = getDb()
  const w = rangeWindows(args.days, now)
  const scope = resolveScope(teamId, args)
  const cur = w.current

  const sevRows = db.all<{ severity: Severity; status: string; c: number }>(sql`
    SELECT f.severity AS severity, f.status AS status, COUNT(*) AS c FROM findings f
    WHERE f.team_id = ${teamId} AND ${inWindow('f', 'created_at', cur)}${scopeSql('f', scope)}
    GROUP BY f.severity, f.status`)
  const severity = SEVERITIES.map((s) => {
    const of = (status: string) => n(sevRows.find((r) => r.severity === s && r.status === status)?.c)
    const row = { severity: s, open: of('open'), resolved: of('resolved'), dismissed: of('dismissed'), total: 0 }
    row.total = row.open + row.resolved + row.dismissed
    return row
  })
  const status = {
    open: severity.reduce((a, r) => a + r.open, 0),
    resolved: severity.reduce((a, r) => a + r.resolved, 0),
    dismissed: severity.reduce((a, r) => a + r.dismissed, 0),
  }

  const o = one<{
    completed: number
    failed: number
    skipped: number
    superseded: number
    pending: number
    inTok: number
    outTok: number
    cost: number | null
    costReviews: number
    tokenReviews: number
  }>(sql`
    SELECT SUM(r.status = 'completed') AS completed,
           SUM(r.status = 'failed') AS failed,
           SUM(r.status = 'skipped') AS skipped,
           SUM(r.status = 'superseded') AS superseded,
           SUM(r.status IN ('queued', 'running')) AS pending,
           SUM(COALESCE(r.input_tokens, 0)) AS inTok,
           SUM(COALESCE(r.output_tokens, 0)) AS outTok,
           SUM(r.cost_usd) AS cost,
           SUM(r.cost_usd IS NOT NULL) AS costReviews,
           SUM(r.input_tokens IS NOT NULL OR r.output_tokens IS NOT NULL) AS tokenReviews
    FROM reviews r
    WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', cur)}${scopeSql('r', scope)}`)

  const durations = db
    .all<{ d: number }>(sql`
      SELECT r.duration_ms AS d FROM reviews r
      WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', cur)}${scopeSql('r', scope)}
        AND r.status = 'completed' AND r.duration_ms IS NOT NULL`)
    .map((r) => n(r.d))

  const byModel = db
    .all<{
      kind: ProviderKind | null
      model: string | null
      reviews: number
      inTok: number
      outTok: number
      cost: number | null
      costReviews: number
    }>(sql`
      SELECT r.provider_kind AS kind, r.model AS model, COUNT(*) AS reviews,
             SUM(COALESCE(r.input_tokens, 0)) AS inTok, SUM(COALESCE(r.output_tokens, 0)) AS outTok,
             SUM(r.cost_usd) AS cost, SUM(r.cost_usd IS NOT NULL) AS costReviews
      FROM reviews r
      WHERE r.team_id = ${teamId} AND ${inWindow('r', 'created_at', cur)}${scopeSql('r', scope)}
        AND (r.input_tokens IS NOT NULL OR r.output_tokens IS NOT NULL)
      GROUP BY r.provider_kind, r.model
      ORDER BY inTok + outTok DESC`)
    .map(
      (r): ModelUsage => ({
        providerKind: r.kind,
        model: r.model,
        reviews: n(r.reviews),
        inputTokens: n(r.inTok),
        outputTokens: n(r.outTok),
        costUsd: n(r.costReviews) ? n(r.cost) : null,
        costReviews: n(r.costReviews),
      }),
    )

  const repos = topRepos(teamId, scope, cur)
  return {
    range: { days: w.days, start: cur.start, end: cur.end, previousStart: w.previous.start, bucketMs: w.bucketMs },
    filters: scope.applied,
    options: filterOptions(teamId),
    current: periodTotals(teamId, scope, cur),
    previous: periodTotals(teamId, scope, w.previous),
    severity,
    status,
    outcomes: {
      completed: n(o?.completed),
      failed: n(o?.failed),
      skipped: n(o?.skipped),
      superseded: n(o?.superseded),
      pending: n(o?.pending),
    },
    medianReviewDurationMs: median(durations),
    series: series(teamId, scope, w),
    topRepos: repos.top,
    activeRepoCount: repos.active,
    usage: {
      inputTokens: n(o?.inTok),
      outputTokens: n(o?.outTok),
      costUsd: n(o?.costReviews) ? n(o?.cost) : null,
      costReviews: n(o?.costReviews),
      tokenReviews: n(o?.tokenReviews),
      byModel,
    },
  }
}
