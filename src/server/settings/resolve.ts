import { and, eq, inArray, ne, or } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import {
  DEFAULT_SETTINGS,
  flatten,
  type ResolvedSettings,
  type ReviewSettings,
  resolveLayers,
  type SettingsLayer,
  type SettingsOverrides,
  type SettingsScope,
} from '@/lib/settings'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { orgs, providers, repos, type SettingsRow, settings } from '../db/schema'

// Layered settings (architecture §5): repo ?? org ?? team ?? DEFAULT_SETTINGS, per key.

export { DEFAULT_SETTINGS, flatten }

interface ScopeChain {
  teamId: string
  orgId: string | null
  repoId: string | null
}

/** Convert a settings row to overrides. `providerId` + `model` count only when BOTH are set. */
export function rowToOverrides(row: SettingsRow | undefined, validProviderIds: Set<string>): SettingsOverrides {
  if (!row) return {}
  const o: SettingsOverrides = {}
  if (row.triggerMode != null) o.triggerMode = row.triggerMode
  if (row.reviewDrafts != null) o.reviewDrafts = row.reviewDrafts
  if (row.prSummary != null) o.prSummary = row.prSummary
  if (row.riskScore != null) o.riskScore = row.riskScore
  if (row.incremental != null) o.incremental = row.incremental
  if (row.learnRules != null) o.learnRules = row.learnRules
  if (row.providerId != null && row.model != null) {
    // A provider that has since been deleted (or belongs to another team) resolves to "no model"
    // at this layer. We don't fall through to a parent's model: that could silently switch to a
    // different, billable model.
    o.model = validProviderIds.has(row.providerId) ? { providerId: row.providerId, model: row.model } : DELETED_PROVIDER
  }
  return o
}

/** Sentinel: "this layer set a model, but its provider is gone". Resolved to `null`. */
const DELETED_PROVIDER = Object.freeze({ providerId: '', model: '' })

function loadLayers(chain: ScopeChain, include: { org: boolean; repo: boolean }): SettingsLayer[] {
  const db = getDb()
  const scopeIds: Array<{ scope: SettingsScope; id: string }> = [{ scope: 'team', id: chain.teamId }]
  if (include.org && chain.orgId) scopeIds.push({ scope: 'org', id: chain.orgId })
  if (include.repo && chain.repoId) scopeIds.push({ scope: 'repo', id: chain.repoId })

  const rows = db
    .select()
    .from(settings)
    .where(
      and(
        eq(settings.teamId, chain.teamId),
        or(...scopeIds.map((s) => and(eq(settings.scope, s.scope), eq(settings.scopeId, s.id)))),
      ),
    )
    .all()

  const providerIds = [...new Set(rows.map((r) => r.providerId).filter((v): v is string => !!v))]
  const valid = new Set(
    providerIds.length
      ? db
          .select({ id: providers.id })
          .from(providers)
          .where(and(eq(providers.teamId, chain.teamId), inArray(providers.id, providerIds)))
          .all()
          .map((p) => p.id)
      : [],
  )

  return scopeIds.map((s) => ({
    source: s.scope,
    overrides: rowToOverrides(
      rows.find((r) => r.scope === s.scope && r.scopeId === s.id),
      valid,
    ),
  }))
}

function finalize(resolved: ResolvedSettings): ResolvedSettings {
  if (resolved.model.value === DELETED_PROVIDER) resolved.model = { ...resolved.model, value: null }
  return resolved
}

function chainForRepo(repoId: string): ScopeChain {
  const row = getDb()
    .select({ repoId: repos.id, orgId: orgs.id, teamId: orgs.teamId })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(eq(repos.id, repoId))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Repository not found.')
  if (!row.teamId) throw new AppError('NOT_FOUND', 'Repository is not connected to a team.')
  return { teamId: row.teamId, orgId: row.orgId, repoId: row.repoId }
}

function chainForOrg(orgId: string): ScopeChain {
  const row = getDb().select({ teamId: orgs.teamId }).from(orgs).where(eq(orgs.id, orgId)).get()
  if (!row) throw new AppError('NOT_FOUND', 'Organisation not found.')
  if (!row.teamId) throw new AppError('NOT_FOUND', 'Organisation is not connected to a team.')
  return { teamId: row.teamId, orgId, repoId: null }
}

/** Effective settings for a repo, with the source of each value. */
export async function resolveSettings(repoId: string): Promise<ResolvedSettings> {
  return finalize(resolveLayers(loadLayers(chainForRepo(repoId), { org: true, repo: true })))
}

/**
 * What `scope` would inherit from above it, ignoring its own overrides. The UI uses this to render
 * "Inherited from team" hints next to each control.
 *   team → defaults;  org → team ?? defaults;  repo → org ?? team ?? defaults
 */
export async function resolveSettingsForScope(scope: SettingsScope, scopeId: string): Promise<ResolvedSettings> {
  if (scope === 'team') return finalize(resolveLayers([]))
  if (scope === 'org') return finalize(resolveLayers(loadLayers(chainForOrg(scopeId), { org: false, repo: false })))
  return finalize(resolveLayers(loadLayers(chainForRepo(scopeId), { org: true, repo: false })))
}

/** Convenience: `flatten(await resolveSettings(repoId))`. */
export async function getRepoSettings(repoId: string): Promise<ReviewSettings> {
  return flatten(await resolveSettings(repoId))
}

/** The patch shape for writing overrides: `null` clears a key back to "inherit". */
export type SettingsPatch = { [K in keyof ReviewSettings]?: ReviewSettings[K] | null }

/**
 * Upsert overrides for a scope. Keys absent from `patch` are left as they are; `null` clears.
 * `model` writes/clears `providerId` and `model` together. Callers must authorize first and must
 * have checked that `patch.model.providerId` belongs to `teamId`.
 */
export function writeSettingsOverrides(args: {
  teamId: string
  scope: SettingsScope
  scopeId: string
  patch: SettingsPatch
  updatedById?: string | null
}): void {
  const { patch } = args
  const set: Partial<typeof settings.$inferInsert> = { updatedAt: new Date(), updatedById: args.updatedById ?? null }
  if ('triggerMode' in patch) set.triggerMode = patch.triggerMode ?? null
  if ('reviewDrafts' in patch) set.reviewDrafts = patch.reviewDrafts ?? null
  if ('prSummary' in patch) set.prSummary = patch.prSummary ?? null
  if ('riskScore' in patch) set.riskScore = patch.riskScore ?? null
  if ('incremental' in patch) set.incremental = patch.incremental ?? null
  if ('learnRules' in patch) set.learnRules = patch.learnRules ?? null
  if ('model' in patch) {
    set.providerId = patch.model?.providerId ?? null
    set.model = patch.model?.model ?? null
  }
  getDb().transaction((tx) => {
    // (scope, scopeId) is unique across teams. An org that was disconnected by one team and linked by
    // another (or a repo that moved with a reinstall) keeps the old team's row: drop it rather than
    // merging this team's patch into another tenant's row, where readers (filtered by teamId) would
    // never see it.
    tx.delete(settings)
      .where(and(eq(settings.scope, args.scope), eq(settings.scopeId, args.scopeId), ne(settings.teamId, args.teamId)))
      .run()
    tx.insert(settings)
      .values({ id: newId('set'), teamId: args.teamId, scope: args.scope, scopeId: args.scopeId, ...set })
      .onConflictDoUpdate({ target: [settings.scope, settings.scopeId], set })
      .run()
  })
}

/** The raw overrides stored for one scope (what the scope itself sets), for settings forms. */
export function getScopeOverrides(scope: SettingsScope, scopeId: string): SettingsOverrides {
  const db = getDb()
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.scope, scope), eq(settings.scopeId, scopeId)))
    .get()
  if (!row) return {}
  const valid = new Set(
    row.providerId
      ? db
          .select({ id: providers.id })
          .from(providers)
          .where(and(eq(providers.id, row.providerId), eq(providers.teamId, row.teamId)))
          .all()
          .map((p) => p.id)
      : [],
  )
  const o = rowToOverrides(row, valid)
  if (o.model === DELETED_PROVIDER) o.model = undefined
  return o
}
