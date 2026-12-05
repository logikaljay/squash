import { and, inArray, isNotNull } from 'drizzle-orm'
import type { z } from 'zod'
import { AppError } from '@/lib/errors'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import { orgs, type Session, type User } from '../db/schema'
import {
  hasAccount,
  type InstallDeps,
  type LinkResult,
  linkInstallation as linkVisibleInstallation,
  loadInstallConfig,
  orgFields,
  visibleInstallations,
} from '../github/install'
import type { installationInput, teamInput } from './schemas'

// GitHub App installations nobody has linked yet (installs started on github.com, the `?claim=<id>`
// flow on /t/<slug>/orgs, onboarding's `?installation_id=`). Behind `fns/orgs.ts`
// (`listUnlinkedInstallations`, `linkInstallation`).
//
// A session without a usable GitHub token (dev login, expired or revoked refresh token) is an
// ordinary outcome here — `reauth` — not UNAUTHENTICATED: the client treats UNAUTHENTICATED as
// "your squash session ended" and signs the user out of the page, when all they need is to
// re-authorise with GitHub.

export interface UnlinkedInstallation {
  installationId: number
  accountLogin: string
  accountType: 'User' | 'Organization'
  avatarUrl: string | null
  repositorySelection: 'all' | 'selected'
  suspended: boolean
}

export type UnlinkedInstallations =
  | { status: 'ok'; installations: UnlinkedInstallation[] }
  /** The session has no usable GitHub token (e.g. it expired): sign in with GitHub again. */
  | { status: 'reauth' }
  /** GitHub didn't answer. */
  | { status: 'unavailable' }

/** Admin. Installations of the App the user can see on GitHub that no team has linked. Never throws for GitHub trouble. */
export async function listUnlinkedInstallations(
  user: User,
  session: Session,
  data: z.input<typeof teamInput>,
  deps: InstallDeps = {},
): Promise<UnlinkedInstallations> {
  requireTeamForUser(user, data.teamSlug, 'admin')
  const config = await loadInstallConfig(deps)
  const visible = await visibleInstallations(session, { ...deps, config })
  if (!visible.ok) return { status: visible.error === 'github_reauth_required' ? 'reauth' : 'unavailable' }
  const ids = visible.installations.map((i) => i.id)
  const linked = new Set(
    ids.length
      ? getDb()
          .select({ installationId: orgs.installationId })
          .from(orgs)
          .where(and(inArray(orgs.installationId, ids), isNotNull(orgs.teamId)))
          .all()
          .map((r) => r.installationId)
      : [],
  )
  const installations = visible.installations
    .filter(hasAccount)
    .filter((i) => !linked.has(i.id))
    // someone else's personal account (seen as a collaborator) can't be linked: see linkInstallation
    .filter((i) => i.account.type !== 'User' || i.account.id === user.githubId)
    .map((i): UnlinkedInstallation => {
      const f = orgFields(i)
      return {
        installationId: i.id,
        accountLogin: f.accountLogin,
        accountType: f.accountType,
        avatarUrl: f.avatarUrl,
        repositorySelection: f.repositorySelection,
        suspended: f.suspendedAt !== null,
      }
    })
  return { status: 'ok', installations }
}

export type LinkInstallationResult =
  | { ok: true; orgId: string; accountLogin: string; alreadyLinked: boolean }
  | { ok: false; error: 'reauth' }

function linkErrorToAppError(error: Exclude<(LinkResult & { ok: false })['error'], 'github_reauth_required'>) {
  switch (error) {
    case 'installation_not_visible':
      return new AppError('NOT_FOUND', 'That installation was not found on your GitHub account.')
    case 'installation_linked_elsewhere':
      return new AppError('CONFLICT', 'That GitHub account is already connected to another team.')
    default:
      return new AppError('INTERNAL', 'GitHub is not responding. Try again shortly.')
  }
}

/**
 * Admin. Link an installation the user can see on GitHub to the team. A missing/expired GitHub
 * sign-in comes back as `{ ok: false, error: 'reauth' }`; other failures throw (NOT_FOUND not
 * visible, CONFLICT linked to another team, INTERNAL GitHub unavailable).
 */
export async function linkInstallation(
  user: User,
  session: Session,
  data: z.input<typeof installationInput>,
  deps: InstallDeps = {},
): Promise<LinkInstallationResult> {
  const { team } = requireTeamForUser(user, data.teamSlug, 'admin')
  const result = await linkVisibleInstallation({ user, session, team, installationId: data.installationId }, deps)
  if (result.ok) {
    return {
      ok: true,
      orgId: result.org.id,
      accountLogin: result.org.accountLogin,
      alreadyLinked: result.alreadyLinked,
    }
  }
  if (result.error === 'github_reauth_required') return { ok: false, error: 'reauth' }
  throw linkErrorToAppError(result.error)
}
