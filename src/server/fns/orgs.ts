import { createServerFn } from '@tanstack/react-start'
import { AppError } from '@/lib/errors'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { getCurrentSession } from '../auth/session'
import * as installs from '../orgs/installations'
import * as schemas from '../orgs/schemas'
import * as orgs from '../orgs/service'

// Connected GitHub accounts + repos. Logic and authorization live in server/orgs/service.ts
// (member reads, admin writes, everything scoped by the guard's team.id).

/** `{ teamSlug }` → `OrgSummary[]` */
export const listOrgs = createServerFn({ method: 'GET' })
  .validator(input(schemas.teamInput))
  .handler(async ({ data }) => orgs.listOrgs(requireUser(), data))

/** `{ teamSlug, orgLogin }` → `OrgSummary` (NOT_FOUND if not this team's) */
export const getOrg = createServerFn({ method: 'GET' })
  .validator(input(schemas.orgInput))
  .handler(async ({ data }) => orgs.getOrg(requireUser(), data))

/** `{ teamSlug, orgLogin, q?, filter?: 'all'|'watched'|'unwatched', cursor?, limit? (≤200, default 50) }` → `RepoPage` */
export const listRepos = createServerFn({ method: 'GET' })
  .validator(input(schemas.listReposInput))
  .handler(async ({ data }) => orgs.listRepos(requireUser(), data))

/** `{ teamSlug, orgLogin, repoName }` → `RepoDetail` */
export const getRepo = createServerFn({ method: 'GET' })
  .validator(input(schemas.repoInput))
  .handler(async ({ data }) => orgs.getRepo(requireUser(), data))

/** `{ teamSlug, orgLogin, repoName }` → `RepoSummary` without stats (cheap; for layouts) */
export const getRepoSummary = createServerFn({ method: 'GET' })
  .validator(input(schemas.repoInput))
  .handler(async ({ data }) => orgs.getRepoSummary(requireUser(), data))

/** `{ teamSlug, orgLogin, repoName }` → `EffectiveRepoSettings` (each setting with its source + the model's provider) */
export const getEffectiveRepoSettings = createServerFn({ method: 'GET' })
  .validator(input(schemas.repoInput))
  .handler(async ({ data }) => orgs.getEffectiveRepoSettings(requireUser(), data))

/** Admin. `{ teamSlug, repoId, watched }` → `{ id, watched }` */
export const setRepoWatched = createServerFn({ method: 'POST' })
  .validator(input(schemas.setRepoWatchedInput))
  .handler(async ({ data }) => orgs.setRepoWatched(requireUser(), data))

/** Admin. `{ teamSlug, orgLogin, watched, repoIds? | all: true (+ q?) }` → `{ updated }` */
export const bulkSetRepoWatched = createServerFn({ method: 'POST' })
  .validator(input(schemas.bulkSetWatchedInput))
  .handler(async ({ data }) => orgs.bulkSetRepoWatched(requireUser(), data))

/** Admin. `{ teamSlug, orgLogin }` → `{ queued: true }` */
export const resyncOrg = createServerFn({ method: 'POST' })
  .validator(input(schemas.orgInput))
  .handler(async ({ data }) => orgs.resyncOrg(requireUser(), data))

/** Admin. `{ teamSlug, orgLogin }` → `{ uninstallUrl }` (detaches + unwatches; the App stays installed) */
export const disconnectOrg = createServerFn({ method: 'POST' })
  .validator(input(schemas.orgInput))
  .handler(async ({ data }) => orgs.disconnectOrg(requireUser(), data))

function requireSession() {
  const current = getCurrentSession()
  if (!current) throw new AppError('UNAUTHENTICATED')
  return current
}

export type { LinkInstallationResult, UnlinkedInstallation, UnlinkedInstallations } from '../orgs/installations'

/**
 * Admin. `{ teamSlug }` → `UnlinkedInstallations`: App installations the user can see on GitHub that
 * no team has linked (installs started on github.com: `?claim=<id>`, onboarding). A missing/expired
 * GitHub token is `{ status: 'reauth' }` (re-authorise with GitHub), not UNAUTHENTICATED — that
 * means the squash session itself ended.
 */
export const listUnlinkedInstallations = createServerFn({ method: 'GET' })
  .validator(input(schemas.teamInput))
  .handler(async ({ data }) => {
    const { user, session } = requireSession()
    return installs.listUnlinkedInstallations(user, session, data)
  })

/**
 * Admin. `{ teamSlug, installationId }` → `LinkInstallationResult`: links an installation the user can
 * see on GitHub. `{ ok: false, error: 'reauth' }` when the GitHub token is missing/expired; throws
 * NOT_FOUND (not visible), CONFLICT (another team's), INTERNAL (GitHub down).
 */
export const linkInstallation = createServerFn({ method: 'POST' })
  .validator(input(schemas.installationInput))
  .handler(async ({ data }) => {
    const { user, session } = requireSession()
    return installs.linkInstallation(user, session, data)
  })
