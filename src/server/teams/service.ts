import { asc, eq } from 'drizzle-orm'
import type { Role } from '@/lib/roles'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { settings, teamMembers, teams } from '../db/schema'

/** Path segments under /t/ that a team slug must not shadow. */
const RESERVED_SLUGS = new Set(['new', 'api', 'setup', 'onboarding', 'settings', 'admin', 'teams', 't'])

export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return base || 'team'
}

/** `slugify(name)`, suffixed with -2, -3… until unused and not reserved. */
export function uniqueTeamSlug(name: string): string {
  const base = slugify(name)
  const db = getDb()
  const taken = (slug: string) =>
    RESERVED_SLUGS.has(slug) || !!db.select({ id: teams.id }).from(teams).where(eq(teams.slug, slug)).get()
  if (!taken(base)) return base
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`
    if (!taken(candidate)) return candidate
  }
}

/** Create a team with `userId` as owner and a team-level settings row (all "inherit" = defaults). */
export function createTeamForUser(userId: string, name: string): { id: string; slug: string } {
  const db = getDb()
  return db.transaction((tx) => {
    const id = newId('team')
    const slug = uniqueTeamSlug(name)
    tx.insert(teams).values({ id, slug, name: name.trim(), createdById: userId }).run()
    tx.insert(teamMembers).values({ teamId: id, userId, role: 'owner' }).run()
    tx.insert(settings)
      .values({ id: newId('set'), teamId: id, scope: 'team', scopeId: id, updatedById: userId })
      .run()
    return { id, slug }
  })
}

export interface TeamSummary {
  id: string
  slug: string
  name: string
  role: Role
}

export function listTeamsForUser(userId: string): TeamSummary[] {
  return getDb()
    .select({ id: teams.id, slug: teams.slug, name: teams.name, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .orderBy(asc(teams.name))
    .all()
}
