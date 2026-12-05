import { and, eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { type Role, roleAtLeast } from '@/lib/roles'
import { getDb } from '../db/client'
import { type Team, teamMembers, teams, type User } from '../db/schema'
import { getSessionUser } from './session'

// Authorization guards (architecture §3). Every server function and API route calls one of these
// before touching data, and scopes tenant queries by the `team.id` they return.
//
// Failure modes are `AppError`s (src/lib/errors.ts):
//   UNAUTHENTICATED — no/expired session
//   NOT_FOUND       — the team does not exist OR the user is not a member (never leak existence)
//   FORBIDDEN       — the user is a member but their role is too low

export { roleAtLeast }

export interface TeamContext {
  user: User
  team: Team
  role: Role
}

/** The signed-in user, or throws UNAUTHENTICATED. */
export function requireUser(): User {
  const user = getSessionUser()
  if (!user) throw new AppError('UNAUTHENTICATED')
  return user
}

/** The signed-in user's membership of `teamSlug`, enforcing `minRole` (default: member). */
export function requireTeam(teamSlug: string, minRole: Role = 'member'): TeamContext {
  return requireTeamForUser(requireUser(), teamSlug, minRole)
}

/** Same as `requireTeam` for an already-resolved user (testable without a request). */
export function requireTeamForUser(user: User, teamSlug: string, minRole: Role = 'member'): TeamContext {
  const row = getDb()
    .select({ team: teams, role: teamMembers.role })
    .from(teams)
    .innerJoin(teamMembers, and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, user.id)))
    .where(eq(teams.slug, teamSlug))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Team not found.')
  if (!roleAtLeast(row.role, minRole)) {
    throw new AppError('FORBIDDEN', `This needs the ${minRole} role or higher.`)
  }
  return { user, team: row.team, role: row.role }
}

/** Like requireTeam but by team id (e.g. after loading a row that carries `teamId`). */
export function requireTeamIdForUser(user: User, teamId: string, minRole: Role = 'member'): TeamContext {
  const team = getDb().select({ slug: teams.slug }).from(teams).where(eq(teams.id, teamId)).get()
  if (!team) throw new AppError('NOT_FOUND', 'Team not found.')
  return requireTeamForUser(user, team.slug, minRole)
}
