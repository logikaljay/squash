import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import {
  orgs,
  providers,
  pullRequests,
  repos,
  reviews,
  rules,
  settings,
  teamInvites,
  teamMembers,
  type User,
} from '../db/schema'

// What a team holds, counted. Two readers: the onboarding checklist (has the team connected an org,
// added a provider, picked a model?) and the delete-team dialog (say exactly what goes and what stays).

export interface TeamFootprint {
  members: number
  owners: number
  pendingInvites: number
  /** GitHub accounts linked to the team and still installed. Deleting the team detaches these. */
  orgs: { login: string; accountType: 'User' | 'Organization'; avatarUrl: string | null }[]
  watchedRepos: number
  providers: number
  /** A team-level default model is set (provider + model). */
  hasDefaultModel: boolean
  rules: number
  pullRequests: number
  reviews: number
  /** Org- and repo-level settings overrides. */
  overrides: number
}

/** Member+. Counts only; nothing sensitive. */
export function getTeamFootprint(actor: User, teamSlug: string): TeamFootprint {
  const { team } = requireTeamForUser(actor, teamSlug, 'member')
  const db = getDb()
  const count = (q: { get: () => { n: number } | undefined }) => q.get()?.n ?? 0
  const n = sql<number>`count(*)`

  const linked = db
    .select({ login: orgs.accountLogin, accountType: orgs.accountType, avatarUrl: orgs.avatarUrl })
    .from(orgs)
    .where(and(eq(orgs.teamId, team.id), isNull(orgs.removedAt)))
    .orderBy(asc(sql`lower(${orgs.accountLogin})`))
    .all()

  const teamSettings = db
    .select({ providerId: settings.providerId, model: settings.model })
    .from(settings)
    .where(and(eq(settings.scope, 'team'), eq(settings.scopeId, team.id)))
    .get()

  return {
    members: count(db.select({ n }).from(teamMembers).where(eq(teamMembers.teamId, team.id))),
    owners: count(
      db
        .select({ n })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.role, 'owner'))),
    ),
    pendingInvites: count(
      db
        .select({ n })
        .from(teamInvites)
        .where(and(eq(teamInvites.teamId, team.id), isNull(teamInvites.acceptedAt), isNull(teamInvites.revokedAt))),
    ),
    orgs: linked,
    watchedRepos: count(
      db
        .select({ n })
        .from(repos)
        .innerJoin(orgs, eq(orgs.id, repos.orgId))
        .where(and(eq(orgs.teamId, team.id), isNull(orgs.removedAt), eq(repos.watched, true), isNull(repos.removedAt))),
    ),
    providers: count(db.select({ n }).from(providers).where(eq(providers.teamId, team.id))),
    hasDefaultModel: Boolean(teamSettings?.providerId && teamSettings.model),
    rules: count(db.select({ n }).from(rules).where(eq(rules.teamId, team.id))),
    pullRequests: count(db.select({ n }).from(pullRequests).where(eq(pullRequests.teamId, team.id))),
    reviews: count(db.select({ n }).from(reviews).where(eq(reviews.teamId, team.id))),
    overrides: count(
      db
        .select({ n })
        .from(settings)
        .where(and(eq(settings.teamId, team.id), sql`${settings.scope} <> 'team'`)),
    ),
  }
}
