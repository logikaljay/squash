import { type SQL, sql } from 'drizzle-orm'
import {
  type FindingResolution,
  type FindingSide,
  type FindingStatus,
  type PrState,
  type ReviewMode,
  type ReviewStatus,
  type ReviewTrigger,
  SEVERITY_RANK,
  type Severity,
} from '@/lib/enums'
import { AppError } from '@/lib/errors'
import type { ProviderKind } from '@/lib/providers'
import { type FilterOptions, filterOptions, resolveScope, type ScopeFilter, scopeSql } from '../analytics/scope'
import { one } from '../analytics/sql'
import { getDb } from '../db/client'
import { githubUrls } from '../github/config'

// Read side of the review activity pages (fns/reviews.ts). Authorization happens in the fns layer
// (requireTeam → team.id); everything here is scoped by that team id.

export const REVIEW_PAGE_SIZE = 25

export interface ReviewListArgs extends ScopeFilter {
  q?: string | null
  status?: ReviewStatus | null
  /** `with`: at least one finding raised by the review; `without`: none. */
  findings?: 'with' | 'without' | null
  page?: number
  pageSize?: number
}

export interface ReviewListItem {
  id: string
  status: ReviewStatus
  skipReason: string | null
  trigger: ReviewTrigger
  requestedBy: string | null
  mode: ReviewMode | null
  model: string | null
  providerKind: ProviderKind | null
  riskScore: number | null
  findingsCount: number
  /** Findings raised by this review, by severity (only severities present). */
  bySeverity: Partial<Record<Severity, number>>
  durationMs: number | null
  createdAt: Date
  finishedAt: Date | null
  pullRequest: {
    id: string
    number: number
    title: string
    authorLogin: string
    authorAvatarUrl: string | null
    state: PrState
    draft: boolean
  }
  repo: { fullName: string; name: string; orgLogin: string; isPrivate: boolean }
}

export interface ReviewList {
  items: ReviewListItem[]
  total: number
  page: number
  pageSize: number
  filters: { org: string | null; repo: string | null }
  options: FilterOptions
}

interface ListRow {
  id: string
  status: ReviewStatus
  skipReason: string | null
  trigger: ReviewTrigger
  requestedBy: string | null
  mode: ReviewMode | null
  model: string | null
  providerKind: ProviderKind | null
  riskScore: number | null
  findingsCount: number
  durationMs: number | null
  createdAt: number
  finishedAt: number | null
  prId: string
  prNumber: number
  prTitle: string
  authorLogin: string
  authorAvatarUrl: string | null
  prState: PrState
  draft: number
  fullName: string
  repoName: string
  orgLogin: string
  isPrivate: number
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

function searchSql(q: string | null | undefined): SQL {
  const term = q?.trim()
  if (!term) return sql``
  const num = /^#?(\d{1,9})$/.exec(term)
  if (num) return sql` AND p.number = ${Number(num[1])}`
  const like = `%${likeEscape(term)}%`
  return sql` AND (p.title LIKE ${like} ESCAPE '\\' OR rp.full_name LIKE ${like} ESCAPE '\\'
    OR p.author_login LIKE ${like} ESCAPE '\\' OR r.id = ${term})`
}

export function listReviews(teamId: string, args: ReviewListArgs): ReviewList {
  const db = getDb()
  const pageSize = Math.min(100, Math.max(1, args.pageSize ?? REVIEW_PAGE_SIZE))
  const scope = resolveScope(teamId, args)
  const where = sql`r.team_id = ${teamId}${scopeSql('r', scope)}${
    args.status ? sql` AND r.status = ${args.status}` : sql``
  }${args.findings === 'with' ? sql` AND r.findings_count > 0` : args.findings === 'without' ? sql` AND r.findings_count = 0` : sql``}${searchSql(args.q)}`
  const from = sql`FROM reviews r
    JOIN pull_requests p ON p.id = r.pull_request_id
    JOIN repos rp ON rp.id = r.repo_id
    JOIN orgs o ON o.id = rp.org_id`

  const total = one<{ n: number }>(sql`SELECT COUNT(*) AS n ${from} WHERE ${where}`)?.n ?? 0
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(Math.max(1, args.page ?? 1), pages)

  const rows = db.all<ListRow>(sql`
    SELECT r.id, r.status, r.skip_reason AS skipReason, r.trigger, r.requested_by AS requestedBy, r.mode, r.model,
           r.provider_kind AS providerKind, r.risk_score AS riskScore, r.findings_count AS findingsCount,
           r.duration_ms AS durationMs, r.created_at AS createdAt, r.finished_at AS finishedAt,
           p.id AS prId, p.number AS prNumber, p.title AS prTitle, p.author_login AS authorLogin,
           p.author_avatar_url AS authorAvatarUrl, p.state AS prState, p.draft AS draft,
           rp.full_name AS fullName, rp.name AS repoName, o.account_login AS orgLogin, rp.private AS isPrivate
    ${from}
    WHERE ${where}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`)

  const severities = new Map<string, Partial<Record<Severity, number>>>()
  if (rows.length) {
    for (const f of db.all<{ reviewId: string; severity: Severity; c: number }>(sql`
      SELECT review_id AS reviewId, severity, COUNT(*) AS c FROM findings
      WHERE review_id IN (${sql.join(
        rows.map((r) => sql`${r.id}`),
        sql`, `,
      )})
      GROUP BY review_id, severity`)) {
      const m = severities.get(f.reviewId) ?? {}
      m[f.severity] = f.c
      severities.set(f.reviewId, m)
    }
  }

  return {
    items: rows.map((r) => ({
      id: r.id,
      status: r.status,
      skipReason: r.skipReason,
      trigger: r.trigger,
      requestedBy: r.requestedBy,
      mode: r.mode,
      model: r.model,
      providerKind: r.providerKind,
      riskScore: r.riskScore,
      findingsCount: r.findingsCount,
      bySeverity: severities.get(r.id) ?? {},
      durationMs: r.durationMs,
      createdAt: new Date(r.createdAt),
      finishedAt: r.finishedAt == null ? null : new Date(r.finishedAt),
      pullRequest: {
        id: r.prId,
        number: r.prNumber,
        title: r.prTitle,
        authorLogin: r.authorLogin,
        authorAvatarUrl: r.authorAvatarUrl,
        state: r.prState,
        draft: !!r.draft,
      },
      repo: { fullName: r.fullName, name: r.repoName, orgLogin: r.orgLogin, isPrivate: !!r.isPrivate },
    })),
    total,
    page,
    pageSize,
    filters: scope.applied,
    options: filterOptions(teamId),
  }
}

// ── detail ──────────────────────────────────────────────────────────────────────────────────────

export interface ReviewFinding {
  id: string
  severity: Severity
  category: string
  title: string
  body: string
  suggestion: string | null
  path: string
  startLine: number | null
  line: number
  side: FindingSide
  status: FindingStatus
  resolution: FindingResolution | null
  resolvedAt: Date | null
  /** Review that reported it fixed (resolution `fixed`), if any. */
  resolvedInReviewId: string | null
  reactionsUp: number
  reactionsDown: number
  /** Link to the inline comment on GitHub, when it was posted inline. */
  commentUrl: string | null
  /** Link to the file at the reviewed head. */
  fileUrl: string
  createdAt: Date
}

export interface ReviewDetail {
  id: string
  status: ReviewStatus
  skipReason: string | null
  error: string | null
  trigger: ReviewTrigger
  requestedBy: string | null
  mode: ReviewMode | null
  baseSha: string | null
  headSha: string
  providerKind: ProviderKind | null
  /** Current label of the provider, or null if it has since been deleted. */
  providerLabel: string | null
  model: string | null
  summary: string | null
  riskScore: number | null
  riskRationale: string | null
  findingsCount: number
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  durationMs: number | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  urls: {
    pullRequest: string
    headCommit: string
    /** Compare view of exactly what the review looked at (merge-base or last reviewed commit → head). */
    compare: string | null
    /** The review squash posted on GitHub (only when it had findings). */
    githubReview: string | null
  }
  pullRequest: {
    id: string
    number: number
    title: string
    authorLogin: string
    authorAvatarUrl: string | null
    state: PrState
    draft: boolean
    headRef: string
    baseRef: string
    headSha: string
    /** Head moved on since this review: a newer review may exist. */
    headMoved: boolean
  }
  repo: { id: string; fullName: string; name: string; orgLogin: string; isPrivate: boolean; watched: boolean }
  findings: ReviewFinding[]
  /** Findings from earlier reviews that this review reported as fixed. */
  resolvedHere: Array<{ id: string; title: string; severity: Severity; path: string; line: number; reviewId: string }>
  /** Every review of this PR, newest first (small: a PR has a handful). */
  timeline: Array<{
    id: string
    status: ReviewStatus
    trigger: ReviewTrigger
    findingsCount: number
    createdAt: Date
    headSha: string
  }>
}

export function getReviewDetail(teamId: string, reviewId: string): ReviewDetail {
  const db = getDb()
  const r = one<{
    id: string
    status: ReviewStatus
    skipReason: string | null
    error: string | null
    trigger: ReviewTrigger
    requestedBy: string | null
    mode: ReviewMode | null
    baseSha: string | null
    headSha: string
    providerKind: ProviderKind | null
    providerLabel: string | null
    model: string | null
    summary: string | null
    riskScore: number | null
    riskRationale: string | null
    findingsCount: number
    inputTokens: number | null
    outputTokens: number | null
    costUsd: number | null
    durationMs: number | null
    createdAt: number
    startedAt: number | null
    finishedAt: number | null
    githubReviewId: number | null
    prId: string
    prNumber: number
    prTitle: string
    authorLogin: string
    authorAvatarUrl: string | null
    prState: PrState
    draft: number
    headRef: string
    baseRef: string
    prHeadSha: string
    repoId: string
    fullName: string
    repoName: string
    isPrivate: number
    watched: number
    orgLogin: string
  }>(sql`
    SELECT r.id, r.status, r.skip_reason AS skipReason, r.error, r.trigger, r.requested_by AS requestedBy, r.mode,
           r.base_sha AS baseSha, r.head_sha AS headSha, r.provider_kind AS providerKind, pv.label AS providerLabel,
           r.model, r.summary, r.risk_score AS riskScore, r.risk_rationale AS riskRationale,
           r.findings_count AS findingsCount, r.input_tokens AS inputTokens, r.output_tokens AS outputTokens,
           r.cost_usd AS costUsd, r.duration_ms AS durationMs, r.created_at AS createdAt,
           r.started_at AS startedAt, r.finished_at AS finishedAt, r.github_review_id AS githubReviewId,
           p.id AS prId, p.number AS prNumber, p.title AS prTitle, p.author_login AS authorLogin,
           p.author_avatar_url AS authorAvatarUrl, p.state AS prState, p.draft AS draft,
           p.head_ref AS headRef, p.base_ref AS baseRef, p.head_sha AS prHeadSha,
           rp.id AS repoId, rp.full_name AS fullName, rp.name AS repoName, rp.private AS isPrivate,
           rp.watched AS watched, o.account_login AS orgLogin
    FROM reviews r
    JOIN pull_requests p ON p.id = r.pull_request_id
    JOIN repos rp ON rp.id = r.repo_id
    JOIN orgs o ON o.id = rp.org_id
    LEFT JOIN providers pv ON pv.id = r.provider_id AND pv.team_id = r.team_id
    WHERE r.id = ${reviewId} AND r.team_id = ${teamId}`)
  if (!r) throw new AppError('NOT_FOUND', 'Review not found.')

  const web = githubUrls().web
  const repoUrl = `${web}/${r.fullName}`
  const prUrl = `${repoUrl}/pull/${r.prNumber}`
  const date = (v: number | null) => (v == null ? null : new Date(v))

  const findingRows = db.all<{
    id: string
    severity: Severity
    category: string
    title: string
    body: string
    suggestion: string | null
    path: string
    startLine: number | null
    line: number
    side: FindingSide
    status: FindingStatus
    resolution: FindingResolution | null
    resolvedAt: number | null
    resolvedInReviewId: string | null
    reactionsUp: number
    reactionsDown: number
    githubCommentId: number | null
    createdAt: number
  }>(sql`
    SELECT id, severity, category, title, body, suggestion, path, start_line AS startLine, line, side, status,
           resolution, resolved_at AS resolvedAt, resolved_in_review_id AS resolvedInReviewId,
           reactions_up AS reactionsUp, reactions_down AS reactionsDown, github_comment_id AS githubCommentId,
           created_at AS createdAt
    FROM findings WHERE review_id = ${r.id} AND team_id = ${teamId}`)
  const findings: ReviewFinding[] = findingRows
    .map((f) => ({
      id: f.id,
      severity: f.severity,
      category: f.category,
      title: f.title,
      body: f.body,
      suggestion: f.suggestion,
      path: f.path,
      startLine: f.startLine,
      line: f.line,
      side: f.side,
      status: f.status,
      resolution: f.resolution,
      resolvedAt: date(f.resolvedAt),
      resolvedInReviewId: f.resolvedInReviewId,
      reactionsUp: f.reactionsUp,
      reactionsDown: f.reactionsDown,
      commentUrl: f.githubCommentId ? `${prUrl}#discussion_r${f.githubCommentId}` : null,
      fileUrl: `${repoUrl}/blob/${r.headSha}/${f.path.split('/').map(encodeURIComponent).join('/')}${
        f.side === 'RIGHT' ? `#L${f.startLine && f.startLine < f.line ? `${f.startLine}-L${f.line}` : f.line}` : ''
      }`,
      createdAt: new Date(f.createdAt),
    }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.path.localeCompare(b.path) || a.line - b.line,
    )

  const resolvedHere = db.all<{
    id: string
    title: string
    severity: Severity
    path: string
    line: number
    reviewId: string
  }>(sql`
    SELECT id, title, severity, path, line, review_id AS reviewId FROM findings
    WHERE resolved_in_review_id = ${r.id} AND team_id = ${teamId} AND review_id != ${r.id}
    ORDER BY created_at`)

  const timeline = db
    .all<{
      id: string
      status: ReviewStatus
      trigger: ReviewTrigger
      findingsCount: number
      createdAt: number
      headSha: string
    }>(sql`
      SELECT id, status, trigger, findings_count AS findingsCount, created_at AS createdAt, head_sha AS headSha
      FROM reviews WHERE pull_request_id = ${r.prId} AND team_id = ${teamId}
      ORDER BY created_at DESC, id DESC LIMIT 50`)
    .map((t) => ({ ...t, createdAt: new Date(t.createdAt) }))

  return {
    id: r.id,
    status: r.status,
    skipReason: r.skipReason,
    error: r.error,
    trigger: r.trigger,
    requestedBy: r.requestedBy,
    mode: r.mode,
    baseSha: r.baseSha,
    headSha: r.headSha,
    providerKind: r.providerKind,
    providerLabel: r.providerLabel,
    model: r.model,
    summary: r.summary,
    riskScore: r.riskScore,
    riskRationale: r.riskRationale,
    findingsCount: r.findingsCount,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    costUsd: r.costUsd,
    durationMs: r.durationMs,
    createdAt: new Date(r.createdAt),
    startedAt: date(r.startedAt),
    finishedAt: date(r.finishedAt),
    urls: {
      pullRequest: prUrl,
      headCommit: `${repoUrl}/commit/${r.headSha}`,
      compare: r.baseSha ? `${repoUrl}/compare/${r.baseSha}...${r.headSha}` : null,
      githubReview: r.githubReviewId ? `${prUrl}#pullrequestreview-${r.githubReviewId}` : null,
    },
    pullRequest: {
      id: r.prId,
      number: r.prNumber,
      title: r.prTitle,
      authorLogin: r.authorLogin,
      authorAvatarUrl: r.authorAvatarUrl,
      state: r.prState,
      draft: !!r.draft,
      headRef: r.headRef,
      baseRef: r.baseRef,
      headSha: r.prHeadSha,
      headMoved: r.prHeadSha !== r.headSha,
    },
    repo: {
      id: r.repoId,
      fullName: r.fullName,
      name: r.repoName,
      orgLogin: r.orgLogin,
      isPrivate: !!r.isPrivate,
      watched: !!r.watched,
    },
    findings,
    resolvedHere,
    timeline,
  }
}
