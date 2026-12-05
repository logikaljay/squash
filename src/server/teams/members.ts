import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { AppError } from '@/lib/errors'
import { type Role, roleAtLeast } from '@/lib/roles'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { orgs, teamInvites, teamMembers, teams, type User, users } from '../db/schema'

// Team membership management (architecture §10).
//
//   member  view everything; leave the team
//   admin   + invite (as member or admin), revoke invites, remove *members*, rename the team
//   owner   + invite owners, change roles, remove admins/owners, delete the team
//
// Invariant: a team always has at least one owner. Every function takes the acting user and the
// team slug and authorizes itself, so server functions stay one-liners and tests cover the rules.

type Db = ReturnType<typeof getDb>
type Tx = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>

/** GitHub login rules: alnum or single hyphens, no leading/trailing hyphen, ≤ 39 chars. */
export const GITHUB_LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i

export function normalizeLogin(raw: string): string {
  const login = raw.trim().replace(/^@/, '')
  if (!GITHUB_LOGIN_RE.test(login)) throw new AppError('BAD_REQUEST', 'That is not a valid GitHub username.')
  return login.toLowerCase()
}

export interface MemberView {
  userId: string
  login: string
  name: string | null
  avatarUrl: string | null
  role: Role
  joinedAt: Date
  isYou: boolean
}

export interface InviteView {
  id: string
  githubLogin: string
  role: Role
  invitedBy: string | null
  createdAt: Date
}

export interface MembersPage {
  team: { slug: string; name: string }
  viewerRole: Role
  members: MemberView[]
  invites: InviteView[]
}

export function listMembers(actor: User, teamSlug: string): MembersPage {
  const { team, role } = requireTeamForUser(actor, teamSlug, 'member')
  const db = getDb()
  const members = db
    .select({
      userId: users.id,
      login: users.login,
      name: users.name,
      avatarUrl: users.avatarUrl,
      role: teamMembers.role,
      joinedAt: teamMembers.createdAt,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, team.id))
    .orderBy(asc(sql`lower(${users.login})`))
    .all()
    .map((m) => ({ ...m, isYou: m.userId === actor.id }))
  const inviter = alias(users, 'inviter')
  const invites = db
    .select({
      id: teamInvites.id,
      githubLogin: teamInvites.githubLogin,
      role: teamInvites.role,
      invitedBy: inviter.login,
      createdAt: teamInvites.createdAt,
    })
    .from(teamInvites)
    .leftJoin(inviter, eq(inviter.id, teamInvites.invitedById))
    .where(and(eq(teamInvites.teamId, team.id), isNull(teamInvites.acceptedAt), isNull(teamInvites.revokedAt)))
    .orderBy(asc(teamInvites.githubLogin))
    .all()
  return { team: { slug: team.slug, name: team.name }, viewerRole: role, members, invites }
}

export type InviteResult =
  | { status: 'added'; member: { userId: string; login: string; role: Role } }
  | { status: 'invited'; invite: { id: string; githubLogin: string; role: Role } }

/**
 * Invite a GitHub login. If that login already has a squash account they are added right away;
 * otherwise a pending invite is stored (re-inviting a revoked/accepted login revives the row) and
 * accepted when they first sign in.
 */
export function inviteMember(actor: User, args: { teamSlug: string; login: string; role: Role }): InviteResult {
  const { team, role: actorRole } = requireTeamForUser(actor, args.teamSlug, 'admin')
  if (args.role === 'owner' && actorRole !== 'owner') {
    throw new AppError('FORBIDDEN', 'Only owners can invite owners.')
  }
  const login = normalizeLogin(args.login)
  const db = getDb()
  return db.transaction((tx): InviteResult => {
    const existingUser = tx
      .select()
      .from(users)
      .where(eq(sql`lower(${users.login})`, login))
      .orderBy(sql`${users.lastLoginAt} desc`)
      .limit(1)
      .get()
    if (existingUser) {
      const membership = tx
        .select({ role: teamMembers.role })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, existingUser.id)))
        .get()
      if (membership) throw new AppError('CONFLICT', `${existingUser.login} is already a member of this team.`)
      tx.insert(teamMembers).values({ teamId: team.id, userId: existingUser.id, role: args.role }).run()
      // A pending invite for the same login is now satisfied.
      tx.update(teamInvites)
        .set({ acceptedAt: new Date() })
        .where(and(eq(teamInvites.teamId, team.id), eq(teamInvites.githubLogin, login), isNull(teamInvites.acceptedAt)))
        .run()
      return { status: 'added', member: { userId: existingUser.id, login: existingUser.login, role: args.role } }
    }
    const values = {
      role: args.role,
      invitedById: actor.id,
      createdAt: new Date(),
      acceptedAt: null,
      revokedAt: null,
    }
    const invite = tx
      .insert(teamInvites)
      .values({ id: newId('inv'), teamId: team.id, githubLogin: login, ...values })
      .onConflictDoUpdate({ target: [teamInvites.teamId, teamInvites.githubLogin], set: values })
      .returning({ id: teamInvites.id, githubLogin: teamInvites.githubLogin, role: teamInvites.role })
      .get()
    return { status: 'invited', invite }
  })
}

export function revokeInvite(actor: User, args: { teamSlug: string; inviteId: string }): void {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const revoked = getDb()
    .update(teamInvites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(teamInvites.id, args.inviteId),
        eq(teamInvites.teamId, team.id),
        isNull(teamInvites.acceptedAt),
        isNull(teamInvites.revokedAt),
      ),
    )
    .returning({ id: teamInvites.id })
    .all()
  if (revoked.length === 0) throw new AppError('NOT_FOUND', 'Invite not found.')
}

function membershipOf(tx: Tx, teamId: string, userId: string): Role | null {
  return (
    tx
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
      .get()?.role ?? null
  )
}

function ownerCount(tx: Tx, teamId: string): number {
  return (
    tx
      .select({ n: sql<number>`count(*)` })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, 'owner')))
      .get()?.n ?? 0
  )
}

const LAST_OWNER = 'A team needs at least one owner. Make someone else an owner first.'

/** Owners only. Demoting the last owner is refused. */
export function changeMemberRole(actor: User, args: { teamSlug: string; userId: string; role: Role }): void {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'owner')
  getDb().transaction((tx) => {
    const current = membershipOf(tx, team.id, args.userId)
    if (!current) throw new AppError('NOT_FOUND', 'Member not found.')
    if (current === args.role) return
    if (current === 'owner' && ownerCount(tx, team.id) <= 1) throw new AppError('CONFLICT', LAST_OWNER)
    tx.update(teamMembers)
      .set({ role: args.role })
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, args.userId)))
      .run()
  })
}

/** Admins may remove members; removing an admin or owner needs the owner role. Not for yourself. */
export function removeMember(actor: User, args: { teamSlug: string; userId: string }): void {
  const { team, role: actorRole } = requireTeamForUser(actor, args.teamSlug, 'admin')
  if (args.userId === actor.id) throw new AppError('BAD_REQUEST', 'Use “Leave team” to remove yourself.')
  getDb().transaction((tx) => {
    const target = membershipOf(tx, team.id, args.userId)
    if (!target) throw new AppError('NOT_FOUND', 'Member not found.')
    if (target !== 'member' && actorRole !== 'owner') {
      throw new AppError('FORBIDDEN', 'Only owners can remove admins and owners.')
    }
    if (target === 'owner' && ownerCount(tx, team.id) <= 1) throw new AppError('CONFLICT', LAST_OWNER)
    tx.delete(teamMembers)
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, args.userId)))
      .run()
  })
}

/** Any member may leave, except the last owner (who must hand over ownership or delete the team). */
export function leaveTeam(actor: User, args: { teamSlug: string }): void {
  const { team, role } = requireTeamForUser(actor, args.teamSlug, 'member')
  getDb().transaction((tx) => {
    if (role === 'owner' && ownerCount(tx, team.id) <= 1) {
      throw new AppError('CONFLICT', 'You are the only owner. Make someone else an owner, or delete the team.')
    }
    tx.delete(teamMembers)
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, actor.id)))
      .run()
  })
}

/** Admins. Only the display name changes; the slug (and so every URL) stays the same. */
export function renameTeam(actor: User, args: { teamSlug: string; name: string }): { slug: string; name: string } {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const name = args.name.trim()
  getDb().update(teams).set({ name }).where(eq(teams.id, team.id)).run()
  return { slug: team.slug, name }
}

/**
 * Owners only, and `confirmSlug` must repeat the slug. Everything the team owns cascades; its
 * GitHub orgs are detached (teamId → null) so another team can claim them later.
 */
export function deleteTeam(actor: User, args: { teamSlug: string; confirmSlug: string }): void {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'owner')
  if (args.confirmSlug !== team.slug) throw new AppError('BAD_REQUEST', 'Type the team slug to confirm.')
  getDb().transaction((tx) => {
    tx.update(orgs).set({ teamId: null }).where(eq(orgs.teamId, team.id)).run()
    tx.delete(teams).where(eq(teams.id, team.id)).run()
  })
}

/**
 * Sign-in hook: turn every pending invite for this login (case-insensitive) into a membership.
 * An existing membership keeps its role. Pass the sign-in transaction.
 */
export function acceptPendingInvites(user: Pick<User, 'id' | 'login'>, tx: Tx = getDb()): number {
  const pending = tx
    .select({ id: teamInvites.id, teamId: teamInvites.teamId, role: teamInvites.role })
    .from(teamInvites)
    .where(
      and(
        eq(teamInvites.githubLogin, user.login.toLowerCase()),
        isNull(teamInvites.acceptedAt),
        isNull(teamInvites.revokedAt),
      ),
    )
    .all()
  const now = new Date()
  for (const invite of pending) {
    tx.insert(teamMembers)
      .values({ teamId: invite.teamId, userId: user.id, role: invite.role })
      .onConflictDoNothing()
      .run()
    tx.update(teamInvites).set({ acceptedAt: now }).where(eq(teamInvites.id, invite.id)).run()
  }
  return pending.length
}

/** Roles an actor may hand out when inviting. */
export function invitableRoles(actorRole: Role): Role[] {
  return roleAtLeast(actorRole, 'owner') ? ['member', 'admin', 'owner'] : ['member', 'admin']
}
