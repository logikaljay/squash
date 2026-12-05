import { sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { one } from './sql'

// "Is this team able to review anything yet?" — drives the Overview's first-run checklist and the
// team-wide "no model" notice. Read-only, a handful of indexed queries.

export interface TeamReadiness {
  steps: {
    /** At least one GitHub account connected (not removed). */
    orgConnected: boolean
    /** At least one watched, active repo. */
    repoWatched: boolean
    /** At least one model provider. */
    providerAdded: boolean
    /** A team default model with a live provider (or every watched repo has a model via overrides). */
    modelChosen: boolean
    /** squash has completed a review for this team. */
    reviewed: boolean
  }
  /** First connected org, to link "Watch a repository" straight to its repo list. */
  firstOrgLogin: string | null
  watchedRepos: number
  /** Watched repos whose effective model is "no model": these cannot be reviewed. */
  watchedWithoutModel: number
  /** Any review row at all (including skipped/failed). */
  anyReview: boolean
}

interface SettingsModelRow {
  scope: 'team' | 'org' | 'repo'
  scopeId: string
  providerId: string | null
  model: string | null
}

export function teamReadiness(teamId: string): TeamReadiness {
  const db = getDb()
  const orgRow = one<{ login: string | null; n: number }>(sql`
    SELECT (SELECT account_login FROM orgs WHERE team_id = ${teamId} AND removed_at IS NULL
            ORDER BY created_at LIMIT 1) AS login,
           (SELECT COUNT(*) FROM orgs WHERE team_id = ${teamId} AND removed_at IS NULL) AS n`)
  const watched = db.all<{ repoId: string; orgId: string }>(sql`
    SELECT r.id AS repoId, o.id AS orgId FROM repos r JOIN orgs o ON o.id = r.org_id
    WHERE o.team_id = ${teamId} AND o.removed_at IS NULL AND o.suspended_at IS NULL
      AND r.watched = 1 AND r.removed_at IS NULL AND r.archived = 0`)
  const providerIds = new Set(
    db.all<{ id: string }>(sql`SELECT id FROM providers WHERE team_id = ${teamId}`).map((p) => p.id),
  )
  const rows = db.all<SettingsModelRow>(sql`
    SELECT scope, scope_id AS scopeId, provider_id AS providerId, model FROM settings WHERE team_id = ${teamId}`)
  const reviewRow = one<{ anyReview: number; completed: number }>(sql`
    SELECT EXISTS (SELECT 1 FROM reviews WHERE team_id = ${teamId}) AS anyReview,
           EXISTS (SELECT 1 FROM reviews WHERE team_id = ${teamId} AND status = 'completed') AS completed`)

  // Same layering as settings/resolve.ts for the one key we need: the most specific layer that sets
  // BOTH providerId and model decides; a deleted provider there means "no model" (no fall-through).
  const layer = (scope: SettingsModelRow['scope'], id: string) =>
    rows.find((r) => r.scope === scope && r.scopeId === id && r.providerId != null && r.model != null)
  const hasModel = (repoId: string, orgId: string): boolean => {
    const decided = layer('repo', repoId) ?? layer('org', orgId) ?? layer('team', teamId)
    return !!decided?.providerId && providerIds.has(decided.providerId)
  }
  const teamDefault = layer('team', teamId)
  const teamHasModel = !!teamDefault?.providerId && providerIds.has(teamDefault.providerId)
  const withoutModel = watched.filter((r) => !hasModel(r.repoId, r.orgId)).length

  return {
    steps: {
      orgConnected: (orgRow?.n ?? 0) > 0,
      repoWatched: watched.length > 0,
      providerAdded: providerIds.size > 0,
      modelChosen: teamHasModel || (watched.length > 0 && withoutModel === 0),
      reviewed: !!reviewRow?.completed,
    },
    firstOrgLogin: orgRow?.login ?? null,
    watchedRepos: watched.length,
    watchedWithoutModel: withoutModel,
    anyReview: !!reviewRow?.anyReview,
  }
}
