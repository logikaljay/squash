import { and, eq, inArray, isNull } from 'drizzle-orm'
import { getDb, type Tx } from '../db/client'
import { newId } from '../db/ids'
import { type Org, orgs, repos } from '../db/schema'
import { enqueue } from '../jobs'
import {
  appOctokit,
  InstallationGoneError,
  InstallationSuspendedError,
  installationOctokit,
  isRequestError,
} from './client'

// Keeping `orgs` and `repos` true to GitHub (architecture §6). Two writers share the helpers below:
//
// - syncInstallation(): the authoritative full sync (installation + every repository, paged).
// - the webhook router (webhook-events.ts): small incremental changes from installation*/repository
//   events, each followed by a debounced syncInstallation job so the two always converge.
//
// Invariants:
// - `orgs.teamId` is never written here (linking is github/install.ts's job).
// - `repos.watched` is never set to true here. It is reset to false only when a repo moves to an org
//   claimed by a different team (or none): transfers and reinstalls must not spend another team's
//   inference, or keep reviewing before anyone claimed the new installation.
// - Nothing is deleted: uninstalls/removals set `removedAt`, so reviews and analytics keep their rows.
// - Syncs of the same installation are serialized in-process; every write is one sync transaction.

// ── payload shapes (structural: both REST responses and webhook payloads fit) ─────────────────

export interface AccountLike {
  id: number
  login?: string | null
  slug?: string | null
  name?: string | null
  type?: string | null
  avatar_url?: string | null
}

export interface InstallationLike {
  id: number
  account: AccountLike | null
  repository_selection?: 'all' | 'selected' | string
  suspended_at?: string | null
  target_id?: number
  target_type?: string
}

export interface RepoLike {
  id: number
  name: string
  full_name: string
  private: boolean
  default_branch?: string | null
  archived?: boolean | null
}

// ── orgs ──────────────────────────────────────────────────────────────────────────────────────

function accountFields(inst: InstallationLike) {
  const account = inst.account
  const login = account?.login ?? account?.slug ?? account?.name ?? `installation-${inst.id}`
  const type = account?.type ?? inst.target_type
  return {
    accountId: account?.id ?? inst.target_id ?? 0,
    accountLogin: login,
    accountType: type === 'User' ? ('User' as const) : ('Organization' as const),
    avatarUrl: account?.avatar_url ?? null,
    repositorySelection: inst.repository_selection === 'selected' ? ('selected' as const) : ('all' as const),
  }
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? new Date() : new Date(ms)
}

export function findOrgByInstallation(installationId: number, db: Pick<Tx, 'select'> = getDb()): Org | null {
  return db.select().from(orgs).where(eq(orgs.installationId, installationId)).get() ?? null
}

/**
 * Insert or update the org for an installation. `authoritative` callers (sync, installation.created)
 * may clear `removedAt`; others never resurrect a removed org (a late event must not undo an
 * uninstall) and get `null` back for it.
 */
export function upsertOrg(
  inst: InstallationLike,
  opts: { authoritative: boolean; suspended?: boolean } = { authoritative: false },
  db: Tx | ReturnType<typeof getDb> = getDb(),
): Org | null {
  const fields = accountFields(inst)
  const suspendedAt = opts.suspended === false ? null : parseDate(inst.suspended_at ?? null)
  const existing = findOrgByInstallation(inst.id, db)
  if (existing) {
    if (existing.removedAt && !opts.authoritative) return null
    const set = {
      ...fields,
      // keep the original suspension time if it is still suspended
      suspendedAt: suspendedAt && existing.suspendedAt ? existing.suspendedAt : suspendedAt,
      ...(opts.authoritative ? { removedAt: null } : {}),
    }
    return db.update(orgs).set(set).where(eq(orgs.id, existing.id)).returning().get() ?? null
  }

  // A reinstall gets a NEW installation id and a NEW org row (teamId null until the install flow
  // claims it). The old, removed row keeps its team, settings and history; its repos move over in
  // upsertRepo (unwatched unless the same team claims the new row first).
  return (
    db
      .insert(orgs)
      .values({ id: newId('org'), installationId: inst.id, teamId: null, ...fields, suspendedAt })
      // concurrent insert of the same installation (install callback vs webhook): just refresh fields
      .onConflictDoUpdate({ target: orgs.installationId, set: { ...fields } })
      .returning()
      .get() ?? null
  )
}

/** Uninstall: mark the org and all its repos removed. Keeps teamId and watched for history. */
export function markInstallationRemoved(installationId: number, db: Tx | ReturnType<typeof getDb> = getDb()): void {
  const org = findOrgByInstallation(installationId, db)
  if (!org) return
  const now = new Date()
  if (!org.removedAt) db.update(orgs).set({ removedAt: now }).where(eq(orgs.id, org.id)).run()
  db.update(repos)
    .set({ removedAt: now })
    .where(and(eq(repos.orgId, org.id), isNull(repos.removedAt)))
    .run()
}

export function setInstallationSuspended(installationId: number, suspended: boolean, at?: string | null): void {
  getDb()
    .update(orgs)
    .set({ suspendedAt: suspended ? (parseDate(at) ?? new Date()) : null })
    .where(eq(orgs.installationId, installationId))
    .run()
}

// ── repos ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Insert or update one repo under `org`. Fields missing from the payload (webhook repo stubs carry no
 * default branch / archived flag) are left alone. `watched` is preserved, except when the repo moves
 * to an org claimed by a different team.
 */
export function upsertRepo(org: Org, r: RepoLike, db: Tx | ReturnType<typeof getDb> = getDb()): void {
  const existing = db
    .select({ id: repos.id, orgId: repos.orgId, watched: repos.watched, teamId: orgs.teamId })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(eq(repos.githubId, r.id))
    .get()
  const fields = {
    orgId: org.id,
    name: r.name,
    fullName: r.full_name,
    private: Boolean(r.private),
    ...(r.default_branch ? { defaultBranch: r.default_branch } : {}),
    ...(typeof r.archived === 'boolean' ? { archived: r.archived } : {}),
    removedAt: null,
  }
  if (existing) {
    const movedTeams = existing.orgId !== org.id && (existing.teamId !== org.teamId || org.teamId === null)
    db.update(repos)
      .set({ ...fields, ...(movedTeams && existing.watched ? { watched: false } : {}) })
      .where(eq(repos.id, existing.id))
      .run()
    return
  }
  db.insert(repos)
    .values({ id: newId('repo'), githubId: r.id, watched: false, ...fields })
    .onConflictDoNothing({ target: repos.githubId })
    .run()
}

/** Mark repos removed from an installation. Only touches repos that still belong to `org`. */
export function markReposRemoved(org: Org, githubIds: number[], db: Tx | ReturnType<typeof getDb> = getDb()): void {
  if (!githubIds.length) return
  const now = new Date()
  for (let i = 0; i < githubIds.length; i += 500) {
    db.update(repos)
      .set({ removedAt: now })
      .where(
        and(eq(repos.orgId, org.id), inArray(repos.githubId, githubIds.slice(i, i + 500)), isNull(repos.removedAt)),
      )
      .run()
  }
}

/** Update one repo's columns by GitHub id (repository events). Returns false if unknown. */
export function patchRepo(
  githubId: number,
  patch: Partial<{ name: string; fullName: string; private: boolean; defaultBranch: string; archived: boolean }>,
): boolean {
  return (
    getDb().update(repos).set(patch).where(eq(repos.githubId, githubId)).returning({ id: repos.id }).all().length > 0
  )
}

// ── jobs ──────────────────────────────────────────────────────────────────────────────────────

/** Queue a sync. Repeated calls while one is still queued coalesce into one job. */
export async function enqueueInstallationSync(installationId: number, delayMs = 0): Promise<string> {
  return enqueue(
    'installation.sync',
    { installationId },
    { dedupeKey: `installation.sync:${installationId}`, runAt: new Date(Date.now() + delayMs) },
  )
}

// ── full sync ─────────────────────────────────────────────────────────────────────────────────

const SYNC_KEY = Symbol.for('squash.github.syncChain')
type SyncGlobal = { [SYNC_KEY]?: Map<number, Promise<void>> }

function chains(): Map<number, Promise<void>> {
  const g = globalThis as SyncGlobal
  if (!g[SYNC_KEY]) g[SYNC_KEY] = new Map()
  return g[SYNC_KEY]
}

/** Upsert the org + its repos from the installation. Idempotent; same-installation calls run one at a time. */
export function syncInstallation(installationId: number): Promise<void> {
  const map = chains()
  const previous = map.get(installationId) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => doSync(installationId))
  const tail = run.catch(() => {})
  map.set(installationId, tail)
  void tail.then(() => {
    if (map.get(installationId) === tail) map.delete(installationId)
  })
  return run
}

async function doSync(installationId: number): Promise<void> {
  const startedAt = new Date()
  const app = await appOctokit()
  let inst: InstallationLike
  try {
    const { data } = await app.request('GET /app/installations/{installation_id}', { installation_id: installationId })
    inst = data as unknown as InstallationLike
  } catch (error) {
    if (isRequestError(error, 404)) {
      markInstallationRemoved(installationId)
      return
    }
    throw error
  }

  const org = getDb().transaction((tx) => upsertOrg(inst, { authoritative: true }, tx))
  if (!org || inst.suspended_at) return // suspended: GitHub issues no tokens; repos stay as they were

  // Only repos we knew about before paging can be "missing" from the listing; ones a webhook adds
  // meanwhile are left alone (the follow-up sync that webhook queued settles anything else).
  const before = new Set(
    getDb()
      .select({ githubId: repos.githubId })
      .from(repos)
      .where(and(eq(repos.orgId, org.id), isNull(repos.removedAt)))
      .all()
      .map((r) => r.githubId),
  )

  let all: RepoLike[]
  try {
    const octokit = await installationOctokit(installationId)
    all = (await octokit.paginate('GET /installation/repositories', { per_page: 100 })) as unknown as RepoLike[]
  } catch (error) {
    if (error instanceof InstallationGoneError) return markInstallationRemoved(installationId)
    if (error instanceof InstallationSuspendedError) return setInstallationSuspended(installationId, true)
    throw error
  }

  getDb().transaction((tx) => {
    // An uninstall webhook that landed while we were paging wins.
    const current = tx.select().from(orgs).where(eq(orgs.id, org.id)).get()
    if (!current || current.installationId !== installationId) return
    if (current.removedAt && current.removedAt >= startedAt) return
    if (current.removedAt) tx.update(orgs).set({ removedAt: null }).where(eq(orgs.id, org.id)).run()

    const seen = new Set<number>()
    for (const r of all) {
      seen.add(r.id)
      upsertRepo(current, r, tx)
    }
    const stale = tx
      .select({ githubId: repos.githubId })
      .from(repos)
      .where(and(eq(repos.orgId, org.id), isNull(repos.removedAt)))
      .all()
      .map((r) => r.githubId)
      .filter((id) => !seen.has(id) && before.has(id))
    markReposRemoved(current, stale, tx)
  })
}
