import { and, desc, eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { roleAtLeast } from '@/lib/roles'
import { GitHubHttpError, getUserAccessToken, githubUserGet } from '../auth/github-oauth'
import { requireTeamForUser, requireTeamIdForUser } from '../auth/guards'
import {
  defaultFetch,
  type FetchLike,
  redirect,
  refreshedSessionCookies,
  requestPath,
  sessionFromRequest,
  signInRedirect,
  withQuery,
} from '../auth/web'
import { sign, verify } from '../crypto'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { type Org, orgs, type Session, type Team, teamMembers, teams, type User } from '../db/schema'
import { enqueue } from '../jobs'
import { type GitHubAppConfig, getGitHubAppConfig } from './config'

// Connecting a GitHub account to a team (architecture §6).
//
//   GET /api/github/install?team=<slug>   admin → 302 <app>/installations/new?state=<signed {team,user}>
//   GET /api/github/installed             GitHub "Setup URL": ?installation_id&setup_action[&state]
//
// The security property: an installation is only linked when the *user's own* GitHub token can
// see it (GET /user/installations — scoped to this App). Guessing an installation_id gets you
// nothing. The `orgs` row may already exist (the `installation` webhook won the race) or not yet;
// either way we upsert it, refuse if another team holds it, and enqueue `installation.sync`.

const INSTALL_STATE_TTL_MS = 60 * 60 * 1000

/** Redirect reasons (`?error=<code>` on `/t/<slug>/orgs`, or on `/` when there is no team). */
export type InstallError =
  | 'forbidden' // not an admin of the team
  | 'team_not_found' // team gone, or not a member (never reveals existence)
  | 'install_state_invalid' // tampered/expired state, or minted for another user
  | 'missing_installation' // no installation_id in the callback
  | 'installation_not_visible' // the user's token can't see this installation
  | 'installation_linked_elsewhere' // another team already connected it
  | 'github_reauth_required' // no usable GitHub user token on this session (dev login, revoked) — sign in again
  | 'github_unavailable' // GitHub API failed

export interface InstallDeps {
  fetch?: FetchLike
  config?: GitHubAppConfig | null
}

export async function loadInstallConfig(deps: InstallDeps) {
  return deps.config === undefined ? getGitHubAppConfig() : deps.config
}

const orgsPath = (slug: string) => `/t/${encodeURIComponent(slug)}/orgs`

/** GET /api/github/install?team=<slug> */
export async function handleInstallStart(request: Request, deps: InstallDeps = {}): Promise<Response> {
  const resolved = sessionFromRequest(request)
  if (!resolved) return signInRedirect(requestPath(request))
  const config = await loadInstallConfig(deps)
  if (!config) return redirect('/setup')
  const slug = new URL(request.url).searchParams.get('team') ?? ''
  const cookies = refreshedSessionCookies(request, resolved)
  let team: Team
  try {
    team = requireTeamForUser(resolved.user, slug, 'admin').team
  } catch (error) {
    if (isAppError(error, 'FORBIDDEN')) return redirect(withQuery(orgsPath(slug), { error: 'forbidden' }), cookies)
    return redirect(withQuery('/', { error: 'team_not_found' }), cookies)
  }
  const state = sign(JSON.stringify({ t: team.id, u: resolved.user.id }), INSTALL_STATE_TTL_MS)
  return redirect(`${config.htmlUrl}/installations/new?state=${encodeURIComponent(state)}`, cookies)
}

/** Verify an install `state`; returns the team id, or null when invalid / for another user. */
export function verifyInstallState(state: string, userId: string): string | null {
  const raw = verify(state)
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as { t?: unknown; u?: unknown }
    return typeof p.t === 'string' && p.u === userId ? p.t : null
  } catch {
    return null
  }
}

/** GET /api/github/installed?installation_id&setup_action[&state] */
export async function handleInstalled(request: Request, deps: InstallDeps = {}): Promise<Response> {
  const resolved = sessionFromRequest(request)
  // Not signed in (e.g. installed straight from github.com): sign in, then come back here.
  if (!resolved) return signInRedirect(requestPath(request))
  const config = await loadInstallConfig(deps)
  if (!config) return redirect('/setup')
  const { user, session } = resolved
  const cookies = refreshedSessionCookies(request, resolved)
  const go = (path: string, params: Record<string, string | number | undefined> = {}) =>
    redirect(withQuery(path, params), cookies)

  const url = new URL(request.url)
  const state = url.searchParams.get('state')
  const setupAction = url.searchParams.get('setup_action')
  const installationId = Number(url.searchParams.get('installation_id'))
  const hasInstallation = Number.isSafeInteger(installationId) && installationId > 0

  let team: Team | null = null
  if (state) {
    const teamId = verifyInstallState(state, user.id)
    if (!teamId) return go('/', { error: 'install_state_invalid' })
    try {
      team = requireTeamIdForUser(user, teamId, 'admin').team
    } catch (error) {
      if (isAppError(error, 'FORBIDDEN')) {
        const slug = getDb().select({ slug: teams.slug }).from(teams).where(eq(teams.id, teamId)).get()?.slug
        return slug ? go(orgsPath(slug), { error: 'forbidden' }) : go('/', { error: 'team_not_found' })
      }
      return go('/', { error: 'team_not_found' })
    }
  }

  // The user asked an org owner to approve the install; there is nothing to link yet.
  if (setupAction === 'request') return go(team ? orgsPath(team.slug) : '/', { pending: 'request' })
  if (!hasInstallation) return go(team ? orgsPath(team.slug) : '/', { error: 'missing_installation' })

  if (!team) {
    // Started on github.com (no state). Already linked to one of my teams → just go there.
    const mine = linkedTeamForUser(user.id, installationId)
    if (mine) {
      await enqueueSync(installationId)
      return go(orgsPath(mine.slug), { connected: mine.accountLogin })
    }
    const [first, ...rest] = adminTeamsOf(user.id)
    if (!first) return go('/onboarding', { installation_id: installationId })
    if (rest.length > 0) return go(orgsPath(first.slug), { claim: installationId })
    team = first
  }

  const result = await linkInstallation({ user, session, team, installationId }, { ...deps, config })
  if (!result.ok) return go(orgsPath(team.slug), { error: result.error })
  return go(orgsPath(team.slug), { connected: result.org.accountLogin })
}

function linkedTeamForUser(userId: string, installationId: number): { slug: string; accountLogin: string } | null {
  return (
    getDb()
      .select({ slug: teams.slug, accountLogin: orgs.accountLogin })
      .from(orgs)
      .innerJoin(teams, eq(teams.id, orgs.teamId))
      .innerJoin(teamMembers, and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, userId)))
      .where(eq(orgs.installationId, installationId))
      .get() ?? null
  )
}

/** Teams where the user is admin or owner, most recently joined first. */
function adminTeamsOf(userId: string): Team[] {
  return getDb()
    .select({ team: teams, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .orderBy(desc(teamMembers.createdAt))
    .all()
    .filter((r) => roleAtLeast(r.role, 'admin'))
    .map((r) => r.team)
}

// ── GitHub: installations visible to the user ──────────────────────────────────────────────────

export interface GitHubInstallation {
  id: number
  app_id?: number
  account: { login: string; id: number; type: string; avatar_url?: string | null } | null
  repository_selection: 'all' | 'selected'
  suspended_at?: string | null
}

/** GET /user/installations (all pages, capped). Only installations of *this* App are listed. */
export async function listUserInstallations(
  token: string,
  fetchFn: FetchLike = defaultFetch(),
): Promise<GitHubInstallation[]> {
  const out: GitHubInstallation[] = []
  for (let page = 1; page <= 10; page++) {
    const body = await githubUserGet<{ total_count: number; installations: GitHubInstallation[] }>(
      token,
      `/user/installations?per_page=100&page=${page}`,
      fetchFn,
    )
    out.push(...(body.installations ?? []))
    if ((body.installations?.length ?? 0) < 100 || out.length >= body.total_count) break
  }
  return out
}

export type VisibleResult =
  | { ok: true; installations: GitHubInstallation[] }
  | { ok: false; error: 'github_reauth_required' | 'github_unavailable' }

export async function visibleInstallations(
  session: Session,
  deps: InstallDeps & { config: GitHubAppConfig | null },
): Promise<VisibleResult> {
  const token = await getUserAccessToken(session, { fetch: deps.fetch, config: deps.config })
  if (!token) return { ok: false, error: 'github_reauth_required' }
  try {
    const all = await listUserInstallations(token, deps.fetch)
    const appId = deps.config?.appId
    return { ok: true, installations: all.filter((i) => i.app_id === undefined || !appId || i.app_id === appId) }
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status === 401) return { ok: false, error: 'github_reauth_required' }
    console.warn('[squash] listing user installations failed:', error instanceof Error ? error.message : error)
    return { ok: false, error: 'github_unavailable' }
  }
}

export type LinkResult =
  | { ok: true; org: Pick<Org, 'id' | 'accountLogin' | 'installationId'>; alreadyLinked: boolean }
  | {
      ok: false
      error: Exclude<InstallError, 'forbidden' | 'team_not_found' | 'install_state_invalid' | 'missing_installation'>
    }

/**
 * Link `installationId` to `team` after proving with the user's token that they can see it.
 * The caller has already checked the user is an admin of `team`.
 */
export async function linkInstallation(
  args: { user: User; session: Session; team: Team; installationId: number },
  deps: InstallDeps = {},
): Promise<LinkResult> {
  const config = await loadInstallConfig(deps)
  const visible = await visibleInstallations(args.session, { ...deps, config })
  if (!visible.ok) return visible
  const inst = visible.installations.find((i) => i.id === args.installationId)
  if (!inst || !hasAccount(inst)) return { ok: false, error: 'installation_not_visible' }
  // GitHub lists a personal account's installation to everyone with explicit access to one of its
  // repos (collaborators). Linking hands the team every repo of the installation, so only the
  // account itself may link it.
  if (inst.account.type === 'User' && inst.account.id !== args.user.githubId) {
    return { ok: false, error: 'installation_not_visible' }
  }
  const result = upsertLinkedOrg(args.team.id, inst)
  if (result.ok) await enqueueSync(args.installationId)
  return result
}

export type AccountInstallation = GitHubInstallation & { account: NonNullable<GitHubInstallation['account']> }

export function hasAccount(inst: GitHubInstallation): inst is AccountInstallation {
  return inst.account !== null && typeof inst.account === 'object'
}

export function orgFields(inst: AccountInstallation) {
  const account = inst.account
  return {
    accountId: account.id,
    accountLogin: account.login,
    accountType: (account.type === 'User' ? 'User' : 'Organization') as 'User' | 'Organization',
    avatarUrl: account.avatar_url ?? null,
    repositorySelection: inst.repository_selection === 'selected' ? ('selected' as const) : ('all' as const),
    suspendedAt: inst.suspended_at ? new Date(inst.suspended_at) : null,
    removedAt: null,
  }
}

/** Atomic: claim an unowned row, insert a new one, or refuse if another team has it. */
export function upsertLinkedOrg(teamId: string, inst: AccountInstallation): LinkResult {
  const fields = orgFields(inst)
  return getDb().transaction((tx): LinkResult => {
    const existing = tx.select().from(orgs).where(eq(orgs.installationId, inst.id)).get()
    if (existing?.teamId && existing.teamId !== teamId) return { ok: false, error: 'installation_linked_elsewhere' }
    if (existing) {
      tx.update(orgs)
        .set({ ...fields, teamId })
        .where(eq(orgs.id, existing.id))
        .run()
      return {
        ok: true,
        org: { id: existing.id, accountLogin: fields.accountLogin, installationId: inst.id },
        alreadyLinked: existing.teamId === teamId,
      }
    }
    const id = newId('org')
    tx.insert(orgs)
      .values({ id, teamId, installationId: inst.id, ...fields })
      .run()
    return { ok: true, org: { id, accountLogin: fields.accountLogin, installationId: inst.id }, alreadyLinked: false }
  })
}

async function enqueueSync(installationId: number): Promise<void> {
  await enqueue('installation.sync', { installationId }, { dedupeKey: `installation.sync:${installationId}` })
}
