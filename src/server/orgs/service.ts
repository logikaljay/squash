import { and, asc, count, desc, eq, gt, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { ReviewStatus, ReviewTrigger } from '@/lib/enums'
import { AppError } from '@/lib/errors'
import type { ProviderKind } from '@/lib/providers'
import type { ResolvedSettings } from '@/lib/settings'
import { input as validate } from '@/lib/validate'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import { findings, type Org, orgs, providers, pullRequests, type Repo, repos, reviews, type User } from '../db/schema'
import { githubUrls } from '../github/config'
import { enqueueInstallationSync } from '../github/sync'
import { largePrsOnRequest } from '../review/large'
import { resolveSettings } from '../settings/resolve'
import {
  bulkSetWatchedInput as bulkSchema,
  type bulkSetWatchedInput,
  listReposInput,
  type orgInput,
  type repoInput,
  type setRepoWatchedInput,
  type teamInput,
} from './schemas'

export type { RepoFilter } from './schemas'

// Connected GitHub accounts ("orgs") and their repositories, for the UI (fns/orgs.ts).
// Every function authorizes first (member reads, admin writes) and scopes every query by the
// guard's team.id. An org belonging to another team is indistinguishable from a missing one.

// ── outputs ───────────────────────────────────────────────────────────────────────────────────

export type OrgStatus = 'active' | 'suspended' | 'removed'

export interface OrgSummary {
  id: string
  login: string
  accountType: 'Organization' | 'User'
  avatarUrl: string | null
  installationId: number
  repositorySelection: 'all' | 'selected'
  /** removed (App uninstalled) > suspended > active. */
  status: OrgStatus
  suspendedAt: Date | null
  removedAt: Date | null
  createdAt: Date
  /** Repos currently accessible to the installation (excludes removed ones). */
  repoCount: number
  watchedCount: number
  /** The account on GitHub. */
  githubUrl: string
  /** Where an owner of the account can configure (repo access) or uninstall the App on GitHub. */
  installationUrl: string
}

export interface RepoSummary {
  id: string
  githubId: number
  name: string
  fullName: string
  private: boolean
  archived: boolean
  defaultBranch: string
  watched: boolean
  /** Set when the repo is no longer accessible to the installation (kept for history). */
  removedAt: Date | null
  githubUrl: string
  lastReviewAt: Date | null
}

export interface RepoStats {
  reviewsTotal: number
  reviewsLast30d: number
  reviewsFailedLast30d: number
  pullRequestsReviewed: number
  findingsTotal: number
  findingsOpen: number
  findingsResolved: number
  inputTokensLast30d: number
  outputTokensLast30d: number
  lastReviewAt: Date | null
}

export interface RecentReview {
  id: string
  status: ReviewStatus
  trigger: ReviewTrigger
  createdAt: Date
  finishedAt: Date | null
  findingsCount: number
  riskScore: number | null
  pullRequest: { id: string; number: number; title: string; authorLogin: string }
}

export interface RepoDetail {
  org: OrgSummary
  repo: RepoSummary
  stats: RepoStats
  recentReviews: RecentReview[]
}

/** The settings in effect for a repo (each key with its source), plus who the model's provider is. */
export interface EffectiveRepoSettings {
  settings: ResolvedSettings
  /** The provider of `settings.model`, when one resolves. */
  provider: { id: string; label: string; kind: ProviderKind } | null
  /** Instance-wide: large PRs wait for `@squash review` (SQUASH_REVIEW_LARGE_PRS, review/large.ts). */
  largePrsOnRequest: boolean
}

export interface RepoPage {
  repos: RepoSummary[]
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null
  /** Matches for the current q + filter (all pages). */
  total: number
}

// ── helpers ───────────────────────────────────────────────────────────────────────────────────

function installationUrl(org: Pick<Org, 'accountLogin' | 'accountType' | 'installationId'>): string {
  const web = githubUrls().web
  return org.accountType === 'Organization'
    ? `${web}/organizations/${encodeURIComponent(org.accountLogin)}/settings/installations/${org.installationId}`
    : `${web}/settings/installations/${org.installationId}`
}

function statusOf(org: Pick<Org, 'removedAt' | 'suspendedAt'>): OrgStatus {
  if (org.removedAt) return 'removed'
  if (org.suspendedAt) return 'suspended'
  return 'active'
}

function toOrgSummary(org: Org, counts: { repoCount: number; watchedCount: number }): OrgSummary {
  return {
    id: org.id,
    login: org.accountLogin,
    accountType: org.accountType,
    avatarUrl: org.avatarUrl,
    installationId: org.installationId,
    repositorySelection: org.repositorySelection,
    status: statusOf(org),
    suspendedAt: org.suspendedAt,
    removedAt: org.removedAt,
    createdAt: org.createdAt,
    repoCount: counts.repoCount,
    watchedCount: counts.watchedCount,
    githubUrl: `${githubUrls().web}/${encodeURIComponent(org.accountLogin)}`,
    installationUrl: installationUrl(org),
  }
}

function toRepoSummary(repo: Repo, lastReviewAt: Date | null): RepoSummary {
  return {
    id: repo.id,
    githubId: repo.githubId,
    name: repo.name,
    fullName: repo.fullName,
    private: repo.private,
    archived: repo.archived,
    defaultBranch: repo.defaultBranch,
    watched: repo.watched,
    removedAt: repo.removedAt,
    githubUrl: `${githubUrls().web}/${repo.fullName}`,
    lastReviewAt,
  }
}

function repoCounts(orgIds: string[]): Map<string, { repoCount: number; watchedCount: number }> {
  const out = new Map<string, { repoCount: number; watchedCount: number }>()
  if (!orgIds.length) return out
  const rows = getDb()
    .select({
      orgId: repos.orgId,
      repoCount: count(),
      watchedCount: sql<number>`coalesce(sum(case when ${repos.watched} then 1 else 0 end), 0)`,
    })
    .from(repos)
    .where(and(inArray(repos.orgId, orgIds), isNull(repos.removedAt)))
    .groupBy(repos.orgId)
    .all()
  for (const r of rows) out.set(r.orgId, { repoCount: r.repoCount, watchedCount: Number(r.watchedCount) })
  return out
}

/** The team's org with this login (case-insensitive); prefers a live one over a removed one. */
function findTeamOrg(teamId: string, login: string): Org {
  const org = getDb()
    .select()
    .from(orgs)
    .where(and(eq(orgs.teamId, teamId), sql`lower(${orgs.accountLogin}) = lower(${login})`))
    .orderBy(sql`${orgs.removedAt} is not null`, desc(orgs.createdAt))
    .get()
  if (!org) throw new AppError('NOT_FOUND', 'Organisation not found.')
  return org
}

/** A repo of the given org by name (case-insensitive); prefers a live one over a removed one. */
function findOrgRepo(orgId: string, name: string): Repo {
  const repo = getDb()
    .select()
    .from(repos)
    .where(and(eq(repos.orgId, orgId), sql`lower(${repos.name}) = lower(${name})`))
    .orderBy(sql`${repos.removedAt} is not null`)
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  return repo
}

function summarize(org: Org): OrgSummary {
  return toOrgSummary(org, repoCounts([org.id]).get(org.id) ?? { repoCount: 0, watchedCount: 0 })
}

// Spelled out with table names: drizzle renders bare column names in single-table selects, which
// would bind to the subquery's own table.
const lastReviewAtSql = (teamId: string) =>
  sql<
    number | null
  >`(select max("reviews"."created_at") from "reviews" where "reviews"."repo_id" = "repos"."id" and "reviews"."team_id" = ${teamId})`

function encodeCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name.toLowerCase(), id])).toString('base64url')
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString())
    if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === 'string')) {
      return value as [string, string]
    }
  } catch {
    // fall through
  }
  throw new AppError('BAD_REQUEST', 'Invalid cursor.')
}

function likeEscape(q: string): string {
  return `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`
}

// ── reads (member) ────────────────────────────────────────────────────────────────────────────

/** Connected accounts of a team, live ones first, then by login. */
export function listOrgs(user: User, data: z.input<typeof teamInput>): OrgSummary[] {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  const rows = getDb()
    .select()
    .from(orgs)
    .where(eq(orgs.teamId, team.id))
    .orderBy(sql`${orgs.removedAt} is not null`, sql`lower(${orgs.accountLogin})`)
    .all()
  const counts = repoCounts(rows.map((o) => o.id))
  return rows.map((o) => toOrgSummary(o, counts.get(o.id) ?? { repoCount: 0, watchedCount: 0 }))
}

export function getOrg(user: User, data: z.input<typeof orgInput>): OrgSummary {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  return summarize(findTeamOrg(team.id, data.orgLogin))
}

/**
 * One page of an org's (non-removed) repos ordered by name, with optional name search and
 * watched filter. Keyset-paginated on (lower(name), id), so page N costs the same as page 1.
 */
export function listRepos(user: User, data: z.input<typeof listReposInput>): RepoPage {
  const input = validate(listReposInput)(data)
  const { team } = requireTeamForUser(user, input.teamSlug, 'member')
  const org = findTeamOrg(team.id, input.orgLogin)
  const lowerName = sql`lower(${repos.name})`

  const filters: SQL[] = [eq(repos.orgId, org.id), isNull(repos.removedAt)]
  if (input.q) filters.push(sql`${lowerName} like ${likeEscape(input.q)} escape '\\'`)
  if (input.filter === 'watched') filters.push(eq(repos.watched, true))
  if (input.filter === 'unwatched') filters.push(eq(repos.watched, false))

  const pageFilters = [...filters]
  if (input.cursor) {
    const [name, id] = decodeCursor(input.cursor)
    pageFilters.push(or(sql`${lowerName} > ${name}`, and(sql`${lowerName} = ${name}`, gt(repos.id, id))) as SQL)
  }

  const rows = getDb()
    .select({ repo: repos, lastReviewAt: lastReviewAtSql(team.id) })
    .from(repos)
    .where(and(...pageFilters))
    .orderBy(lowerName, asc(repos.id))
    .limit(input.limit + 1)
    .all()
  const total = getDb()
    .select({ n: count() })
    .from(repos)
    .where(and(...filters))
    .get()?.n

  const page = rows.slice(0, input.limit)
  const last = page.at(-1)
  return {
    repos: page.map((r) => toRepoSummary(r.repo, r.lastReviewAt == null ? null : new Date(r.lastReviewAt))),
    nextCursor: rows.length > input.limit && last ? encodeCursor(last.repo.name, last.repo.id) : null,
    total: total ?? 0,
  }
}

/** One repo by name (removed repos too, for history) with its review stats and recent reviews. */
export function getRepo(user: User, data: z.input<typeof repoInput>): RepoDetail {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  const org = findTeamOrg(team.id, data.orgLogin)
  const repo = findOrgRepo(org.id, data.repoName)

  const db = getDb()
  const since = new Date(Date.now() - 30 * 86_400_000)
  const scope = and(eq(reviews.repoId, repo.id), eq(reviews.teamId, team.id))
  const r = db
    .select({
      total: count(),
      last30: sql<number>`coalesce(sum(case when ${reviews.createdAt} >= ${since.getTime()} then 1 else 0 end), 0)`,
      failed30: sql<number>`coalesce(sum(case when ${reviews.createdAt} >= ${since.getTime()} and ${reviews.status} = 'failed' then 1 else 0 end), 0)`,
      prs: sql<number>`count(distinct case when ${reviews.status} = 'completed' then ${reviews.pullRequestId} end)`,
      inTok: sql<number>`coalesce(sum(case when ${reviews.createdAt} >= ${since.getTime()} then ${reviews.inputTokens} end), 0)`,
      outTok: sql<number>`coalesce(sum(case when ${reviews.createdAt} >= ${since.getTime()} then ${reviews.outputTokens} end), 0)`,
      last: sql<number | null>`max(${reviews.createdAt})`,
    })
    .from(reviews)
    .where(scope)
    .get()
  const f = db
    .select({
      total: count(),
      open: sql<number>`coalesce(sum(case when ${findings.status} = 'open' then 1 else 0 end), 0)`,
      resolved: sql<number>`coalesce(sum(case when ${findings.status} = 'resolved' then 1 else 0 end), 0)`,
    })
    .from(findings)
    .where(and(eq(findings.repoId, repo.id), eq(findings.teamId, team.id)))
    .get()

  const recent = db
    .select({ review: reviews, pr: pullRequests })
    .from(reviews)
    .innerJoin(pullRequests, eq(pullRequests.id, reviews.pullRequestId))
    .where(scope)
    .orderBy(desc(reviews.createdAt))
    .limit(10)
    .all()

  const lastReviewAt = r?.last == null ? null : new Date(r.last)
  return {
    org: summarize(org),
    repo: toRepoSummary(repo, lastReviewAt),
    stats: {
      reviewsTotal: r?.total ?? 0,
      reviewsLast30d: Number(r?.last30 ?? 0),
      reviewsFailedLast30d: Number(r?.failed30 ?? 0),
      pullRequestsReviewed: Number(r?.prs ?? 0),
      findingsTotal: f?.total ?? 0,
      findingsOpen: Number(f?.open ?? 0),
      findingsResolved: Number(f?.resolved ?? 0),
      inputTokensLast30d: Number(r?.inTok ?? 0),
      outputTokensLast30d: Number(r?.outTok ?? 0),
      lastReviewAt,
    },
    recentReviews: recent.map(({ review, pr }) => ({
      id: review.id,
      status: review.status,
      trigger: review.trigger,
      createdAt: review.createdAt,
      finishedAt: review.finishedAt,
      findingsCount: review.findingsCount,
      riskScore: review.riskScore,
      pullRequest: { id: pr.id, number: pr.number, title: pr.title, authorLogin: pr.authorLogin },
    })),
  }
}

/**
 * One repo by name without stats: the cheap lookup for layouts (removed repos too). Same
 * authorization and NOT_FOUND rules as getRepo.
 */
export function getRepoSummary(user: User, data: z.input<typeof repoInput>): RepoSummary {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  const repo = findOrgRepo(findTeamOrg(team.id, data.orgLogin).id, data.repoName)
  const last = getDb()
    .select({ at: sql<number | null>`max(${reviews.createdAt})` })
    .from(reviews)
    .where(and(eq(reviews.repoId, repo.id), eq(reviews.teamId, team.id)))
    .get()?.at
  return toRepoSummary(repo, last == null ? null : new Date(last))
}

/** The review settings in effect for a repo, with where each value comes from (member). */
export async function getEffectiveRepoSettings(
  user: User,
  data: z.input<typeof repoInput>,
): Promise<EffectiveRepoSettings> {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  const repo = findOrgRepo(findTeamOrg(team.id, data.orgLogin).id, data.repoName)
  const settings = await resolveSettings(repo.id)
  const model = settings.model.value
  const provider = model
    ? (getDb()
        .select({ id: providers.id, label: providers.label, kind: providers.kind })
        .from(providers)
        .where(and(eq(providers.id, model.providerId), eq(providers.teamId, team.id)))
        .get() ?? null)
    : null
  return { settings, provider, largePrsOnRequest: largePrsOnRequest() }
}

// ── writes (admin) ────────────────────────────────────────────────────────────────────────────

/** Watch/unwatch one repo. Watching needs the repo and its org to still be installed. */
export function setRepoWatched(
  user: User,
  data: z.input<typeof setRepoWatchedInput>,
): { id: string; watched: boolean } {
  const { team } = requireTeamForUser(user, data.teamSlug, 'admin')
  const row = getDb()
    .select({ repo: repos, org: orgs })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(eq(repos.id, data.repoId), eq(orgs.teamId, team.id)))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Repository not found.')
  if (data.watched && (row.repo.removedAt || row.org.removedAt)) {
    throw new AppError('CONFLICT', 'squash no longer has access to this repository.')
  }
  getDb().update(repos).set({ watched: data.watched }).where(eq(repos.id, row.repo.id)).run()
  return { id: row.repo.id, watched: data.watched }
}

/**
 * Watch/unwatch several repos of one org: the given `repoIds`, or every repo with `all: true`
 * ("watch all" skips archived repos), optionally narrowed by `q` (name contains, as in listRepos).
 * Ids from other orgs/teams are silently not matched.
 */
export function bulkSetRepoWatched(user: User, data: z.input<typeof bulkSetWatchedInput>): { updated: number } {
  const input = validate(bulkSchema)(data)
  const { team } = requireTeamForUser(user, input.teamSlug, 'admin')
  const org = findTeamOrg(team.id, input.orgLogin)
  if (input.watched && org.removedAt) {
    throw new AppError('CONFLICT', 'The squash GitHub App was uninstalled from this account.')
  }
  const filters: SQL[] = [eq(repos.orgId, org.id), eq(repos.watched, !input.watched)]
  if (input.watched) filters.push(isNull(repos.removedAt))
  if (input.all) {
    if (input.watched) filters.push(eq(repos.archived, false))
    if (input.q) filters.push(sql`lower(${repos.name}) like ${likeEscape(input.q)} escape '\\'`)
  } else {
    filters.push(inArray(repos.id, input.repoIds ?? []))
  }
  const updated = getDb()
    .update(repos)
    .set({ watched: input.watched })
    .where(and(...filters))
    .returning({ id: repos.id })
    .all().length
  return { updated }
}

/** Queue a full re-sync of the org's installation from GitHub. */
export async function resyncOrg(user: User, data: z.input<typeof orgInput>): Promise<{ queued: true }> {
  const { team } = requireTeamForUser(user, data.teamSlug, 'admin')
  const org = findTeamOrg(team.id, data.orgLogin)
  if (org.removedAt) throw new AppError('CONFLICT', 'The squash GitHub App was uninstalled from this account.')
  await enqueueInstallationSync(org.installationId)
  return { queued: true }
}

/**
 * Detach an org from the team and unwatch its repos. Does NOT uninstall the GitHub App (squash can't);
 * returns the GitHub page where an owner of the account can.
 */
export function disconnectOrg(user: User, data: z.input<typeof orgInput>): { uninstallUrl: string } {
  const { team } = requireTeamForUser(user, data.teamSlug, 'admin')
  const org = findTeamOrg(team.id, data.orgLogin)
  getDb().transaction((tx) => {
    tx.update(repos).set({ watched: false }).where(eq(repos.orgId, org.id)).run()
    tx.update(orgs)
      .set({ teamId: null })
      .where(and(eq(orgs.id, org.id), eq(orgs.teamId, team.id)))
      .run()
  })
  return { uninstallUrl: installationUrl(org) }
}
