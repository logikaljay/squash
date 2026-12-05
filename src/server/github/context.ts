import { and, eq, isNull, type SQL } from 'drizzle-orm'
import { getDb } from '../db/client'
import { type Org, orgs, type Repo, repos } from '../db/schema'

// CONTRACT (architecture §6) — owner: github.

/** Everything needed to call GitHub on behalf of a repo. */
export interface RepoContext {
  repo: Repo
  org: Org
  /** Null while the installation has not been claimed by a team. */
  teamId: string | null
  installationId: number
  owner: string
  name: string
}

/**
 * Null when the repo is unknown, removed from the installation, or its org was uninstalled.
 * A *suspended* installation still returns a context (`org.suspendedAt` is set): GitHub calls will
 * fail with InstallationSuspendedError until it is unsuspended.
 */
function load(where: SQL | undefined): RepoContext | null {
  const row = getDb()
    .select({ repo: repos, org: orgs })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(where, isNull(repos.removedAt), isNull(orgs.removedAt)))
    .get()
  if (!row) return null
  const slash = row.repo.fullName.indexOf('/')
  return {
    repo: row.repo,
    org: row.org,
    teamId: row.org.teamId,
    installationId: row.org.installationId,
    owner: slash > 0 ? row.repo.fullName.slice(0, slash) : row.org.accountLogin,
    name: row.repo.name,
  }
}

export function repoContext(repoId: string): RepoContext | null {
  return load(eq(repos.id, repoId))
}

export function repoContextByGithubId(githubRepoId: number): RepoContext | null {
  return load(eq(repos.githubId, githubRepoId))
}
