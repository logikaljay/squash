import { type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { one } from './sql'

// Org/repo filters shared by the analytics and review-list queries. Filters arrive as the readable
// values that live in the URL (`org=acme-inc`, `repo=acme-inc/api`) and are resolved against the
// team's own orgs, so a value from another team simply matches nothing of ours.

export interface ScopeFilter {
  /** GitHub account login. */
  org?: string | null
  /** `owner/name`. */
  repo?: string | null
}

export interface ResolvedScope {
  orgId: string | null
  repoId: string | null
  /** The filters that matched, echoed back for the UI (unknown values are dropped). */
  applied: { org: string | null; repo: string | null }
}

export interface FilterOptions {
  orgs: Array<{ login: string; avatarUrl: string | null; accountType: 'Organization' | 'User' }>
  repos: Array<{ fullName: string; orgLogin: string; name: string }>
}

/**
 * Resolve URL filters to ids within the team. A repo wins over an org; a repo outside the selected
 * org drops the org filter. Unknown values are ignored rather than 404ing a shared link.
 */
export function resolveScope(teamId: string, filter: ScopeFilter): ResolvedScope {
  if (filter.repo) {
    const row = one<{ repoId: string; orgId: string; login: string; fullName: string }>(sql`
      SELECT r.id AS repoId, o.id AS orgId, o.account_login AS login, r.full_name AS fullName
      FROM repos r JOIN orgs o ON o.id = r.org_id
      WHERE o.team_id = ${teamId} AND lower(r.full_name) = lower(${filter.repo})
      LIMIT 1`)
    if (row) return { orgId: row.orgId, repoId: row.repoId, applied: { org: row.login, repo: row.fullName } }
  }
  if (filter.org) {
    const row = one<{ orgId: string; login: string }>(sql`
      SELECT id AS orgId, account_login AS login FROM orgs
      WHERE team_id = ${teamId} AND lower(account_login) = lower(${filter.org})
      ORDER BY removed_at IS NOT NULL, created_at DESC LIMIT 1`)
    if (row) return { orgId: row.orgId, repoId: null, applied: { org: row.login, repo: null } }
  }
  return { orgId: null, repoId: null, applied: { org: null, repo: null } }
}

/** `AND <alias>.repo_id …` for a resolved scope (empty when unfiltered). */
export function scopeSql(alias: string, scope: ResolvedScope): SQL {
  const col = sql.raw(`${alias}.repo_id`)
  if (scope.repoId) return sql` AND ${col} = ${scope.repoId}`
  if (scope.orgId) return sql` AND ${col} IN (SELECT id FROM repos WHERE org_id = ${scope.orgId})`
  return sql``
}

/** Orgs of the team, and their repos that are watched or have ever been reviewed. */
export function filterOptions(teamId: string): FilterOptions {
  const db = getDb()
  const orgRows = db.all<{ login: string; avatarUrl: string | null; accountType: 'Organization' | 'User' }>(sql`
    SELECT account_login AS login, avatar_url AS avatarUrl, account_type AS accountType
    FROM orgs WHERE team_id = ${teamId} AND removed_at IS NULL
    ORDER BY lower(account_login)`)
  const repoRows = db.all<{ fullName: string; orgLogin: string; name: string }>(sql`
    SELECT r.full_name AS fullName, o.account_login AS orgLogin, r.name AS name
    FROM repos r JOIN orgs o ON o.id = r.org_id
    WHERE o.team_id = ${teamId}
      AND (r.watched = 1 OR EXISTS (SELECT 1 FROM reviews v WHERE v.repo_id = r.id AND v.team_id = ${teamId}))
    ORDER BY lower(o.account_login), lower(r.name)`)
  return { orgs: orgRows, repos: repoRows }
}
