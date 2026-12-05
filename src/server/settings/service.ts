import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import type { ProviderKind } from '@/lib/providers'
import type { Role } from '@/lib/roles'
import {
  type ModelChoice,
  type ReviewSettings,
  resolveLayers,
  SETTING_KEYS,
  type SettingKey,
  type SettingSource,
  type SettingsLayer,
  type SettingsScope,
} from '@/lib/settings'
import { requireTeamForUser, roleAtLeast } from '../auth/guards'
import { getDb } from '../db/client'
import { type Org, orgs, providers, type Repo, repos, type SettingsRow, settings, type Team } from '../db/schema'
import { largePrsOnRequest } from '../review/large'
import { rowToOverrides, type SettingsPatch, writeSettingsOverrides } from './resolve'

// Settings forms for team / org / repo (architecture §5, §10). Every function takes the signed-in
// user plus slugs/logins and resolves ids itself: members read, admins write, and an org or repo
// that is not connected to the guard's team is NOT_FOUND (never reveal another team's data).

type TeamUser = Parameters<typeof requireTeamForUser>[0]

/** Which settings page: team defaults, an org's overrides, or a repo's overrides. */
export interface SettingsTarget {
  teamSlug: string
  orgLogin?: string
  /** Requires `orgLogin`. */
  repoName?: string
}

export interface SettingValue<K extends SettingKey = SettingKey> {
  value: ReviewSettings[K]
  source: SettingSource
  /** Where the value is set: team name, org login or repo full name; null for the squash default. */
  sourceName: string | null
  /**
   * `model` only: the layer that wins set a model whose provider has since been removed. `value` is
   * then null (squash cannot review) and this is the model id that layer asked for.
   */
  orphanedModel: string | null
}

export interface SettingState<K extends SettingKey = SettingKey> extends SettingValue<K> {
  /** This scope sets the value itself (so it can be reset). */
  overridden: boolean
  /** What the value would be without this scope's override (what Reset gives). */
  inherited: SettingValue<K>
}

export type ScopeSettingsValues = { [K in SettingKey]: SettingState<K> }

export interface ProviderOption {
  id: string
  kind: ProviderKind
  label: string
  lastTestOk: boolean | null
}

export interface ScopeSettings {
  scope: SettingsScope
  /** Team name, org login or repo full name. */
  scopeName: string
  team: { slug: string; name: string }
  org: { login: string } | null
  repo: { name: string; fullName: string } | null
  canEdit: boolean
  settings: ScopeSettingsValues
  /** The team's providers, for the model picker and for labelling the current model. */
  providers: ProviderOption[]
  /** Instance-wide: large PRs wait for `@squash review` (SQUASH_REVIEW_LARGE_PRS, review/large.ts). */
  largePrsOnRequest: boolean
}

interface ResolvedTarget {
  team: Team
  role: Role
  scope: SettingsScope
  scopeId: string
  org: Org | null
  repo: Repo | null
}

/** The team's org with this login (case-insensitive), preferring a live one over a removed one. */
function findTeamOrg(teamId: string, login: string): Org {
  const org = getDb()
    .select()
    .from(orgs)
    .where(and(eq(orgs.teamId, teamId), sql`lower(${orgs.accountLogin}) = lower(${login})`))
    .orderBy(sql`${orgs.removedAt} is not null`, desc(orgs.createdAt))
    .get()
  if (!org) throw new AppError('NOT_FOUND', 'Organisation not found.')
  return org
}

function findOrgRepo(orgId: string, name: string): Repo {
  const repo = getDb()
    .select()
    .from(repos)
    .where(and(eq(repos.orgId, orgId), sql`lower(${repos.name}) = lower(${name})`))
    .orderBy(sql`${repos.removedAt} is not null`, desc(repos.createdAt))
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  return repo
}

function resolveTarget(user: TeamUser, target: SettingsTarget, minRole: Role): ResolvedTarget {
  if (target.repoName && !target.orgLogin) throw new AppError('BAD_REQUEST', 'A repository needs its organisation.')
  const { team, role } = requireTeamForUser(user, target.teamSlug, minRole)
  if (!target.orgLogin) return { team, role, scope: 'team', scopeId: team.id, org: null, repo: null }
  const org = findTeamOrg(team.id, target.orgLogin)
  if (!target.repoName) return { team, role, scope: 'org', scopeId: org.id, org, repo: null }
  const repo = findOrgRepo(org.id, target.repoName)
  return { team, role, scope: 'repo', scopeId: repo.id, org, repo }
}

function teamProviders(teamId: string): ProviderOption[] {
  return getDb()
    .select({ id: providers.id, kind: providers.kind, label: providers.label, lastTestOk: providers.lastTestOk })
    .from(providers)
    .where(eq(providers.teamId, teamId))
    .orderBy(asc(providers.createdAt), asc(providers.id))
    .all()
}

/** Build the per-key state for a scope from its chain of settings rows (team → org → repo). */
function buildState(t: ResolvedTarget, providerIds: Set<string>): ScopeSettingsValues {
  const chain: Array<{ scope: SettingsScope; id: string; name: string }> = [
    { scope: 'team', id: t.team.id, name: t.team.name },
  ]
  if (t.org) chain.push({ scope: 'org', id: t.org.id, name: t.org.accountLogin })
  if (t.repo) chain.push({ scope: 'repo', id: t.repo.id, name: t.repo.fullName })

  const rows = getDb()
    .select()
    .from(settings)
    .where(
      and(
        eq(settings.teamId, t.team.id),
        inArray(
          settings.scopeId,
          chain.map((c) => c.id),
        ),
      ),
    )
    .all()
  const rowFor = (c: (typeof chain)[number]): SettingsRow | undefined =>
    rows.find((r) => r.scope === c.scope && r.scopeId === c.id)

  const layers: SettingsLayer[] = chain.map((c) => ({
    source: c.scope,
    overrides: rowToOverrides(rowFor(c), providerIds),
  }))
  const nameOf = (source: SettingSource) =>
    source === 'default' ? null : (chain.find((c) => c.scope === source)?.name ?? null)
  const orphanOf = (source: SettingSource): string | null => {
    const c = chain.find((x) => x.scope === source)
    const row = c ? rowFor(c) : undefined
    return row?.providerId && row.model && !providerIds.has(row.providerId) ? row.model : null
  }

  const effective = resolveLayers(layers)
  const inherited = resolveLayers(layers.slice(0, -1))
  const out = {} as Record<SettingKey, SettingState>
  for (const key of SETTING_KEYS) {
    const view = (r: (typeof effective)[SettingKey]): SettingValue => {
      let value = r.value
      let orphanedModel: string | null = null
      if (key === 'model' && value && !(value as ModelChoice).providerId) {
        // rowToOverrides marks a deleted provider with an empty id: no model at this layer.
        value = null
        orphanedModel = orphanOf(r.source)
      }
      return { value, source: r.source, sourceName: nameOf(r.source), orphanedModel } as SettingValue
    }
    out[key] = {
      ...view(effective[key]),
      overridden: effective[key].source === t.scope,
      inherited: view(inherited[key]),
    }
  }
  return out as ScopeSettingsValues
}

function toScopeSettings(t: ResolvedTarget): ScopeSettings {
  const providerList = teamProviders(t.team.id)
  return {
    scope: t.scope,
    scopeName: t.repo?.fullName ?? t.org?.accountLogin ?? t.team.name,
    team: { slug: t.team.slug, name: t.team.name },
    org: t.org ? { login: t.org.accountLogin } : null,
    repo: t.repo ? { name: t.repo.name, fullName: t.repo.fullName } : null,
    canEdit: roleAtLeast(t.role, 'admin'),
    settings: buildState(t, new Set(providerList.map((p) => p.id))),
    providers: providerList,
    largePrsOnRequest: largePrsOnRequest(),
  }
}

/** The settings form for a scope: effective values, where they come from, and what Reset gives. Member. */
export function getScopeSettings(user: TeamUser, target: SettingsTarget): ScopeSettings {
  return toScopeSettings(resolveTarget(user, target, 'member'))
}

/**
 * Set (value) or reset (`null`) overrides at a scope. Keys left out are untouched. A model must
 * name a provider of this team. Admin. Returns the fresh form state.
 */
export function updateScopeSettings(user: TeamUser, target: SettingsTarget, patch: SettingsPatch): ScopeSettings {
  const t = resolveTarget(user, target, 'admin')
  const keys = Object.keys(patch).filter((k) => (SETTING_KEYS as readonly string[]).includes(k))
  if (keys.length === 0) throw new AppError('BAD_REQUEST', 'Nothing to change.')
  if (patch.model) {
    const owned = getDb()
      .select({ id: providers.id })
      .from(providers)
      .where(and(eq(providers.id, patch.model.providerId), eq(providers.teamId, t.team.id)))
      .get()
    if (!owned) throw new AppError('NOT_FOUND', 'Provider not found.')
    const model = patch.model.model.trim()
    if (!model) throw new AppError('BAD_REQUEST', 'model: Enter a model id.')
    patch = { ...patch, model: { providerId: patch.model.providerId, model } }
  }
  writeSettingsOverrides({ teamId: t.team.id, scope: t.scope, scopeId: t.scopeId, patch, updatedById: user.id })
  return toScopeSettings(t)
}

export interface ModelSetting {
  scope: SettingsScope
  /** Team name, org login or repo full name. */
  name: string
  /** For links to the org/repo settings page. */
  orgLogin: string | null
  repoName: string | null
  providerId: string
  model: string
  /** The provider was removed: this scope now has no model. */
  providerMissing: boolean
}

/** Every team/org/repo in the team that picks a model, for the Models page ("used by"). Member. */
export function listModelSettings(user: TeamUser, data: { teamSlug: string }): { settings: ModelSetting[] } {
  const { team } = requireTeamForUser(user, data.teamSlug, 'member')
  const db = getDb()
  const rows = db
    .select()
    .from(settings)
    .where(
      and(eq(settings.teamId, team.id), sql`${settings.providerId} is not null`, sql`${settings.model} is not null`),
    )
    .all()
  const valid = new Set(teamProviders(team.id).map((p) => p.id))
  const orgRows = db.select({ id: orgs.id, login: orgs.accountLogin }).from(orgs).where(eq(orgs.teamId, team.id)).all()
  const orgById = new Map(orgRows.map((o) => [o.id, o.login]))
  const repoRows = orgRows.length
    ? db
        .select({ id: repos.id, name: repos.name, fullName: repos.fullName, orgId: repos.orgId })
        .from(repos)
        .where(
          inArray(
            repos.orgId,
            orgRows.map((o) => o.id),
          ),
        )
        .all()
    : []
  const repoById = new Map(repoRows.map((r) => [r.id, r]))

  const out: ModelSetting[] = []
  for (const r of rows) {
    if (!r.providerId || !r.model) continue
    const base = { providerId: r.providerId, model: r.model, providerMissing: !valid.has(r.providerId) }
    if (r.scope === 'team' && r.scopeId === team.id) {
      out.push({ scope: 'team', name: team.name, orgLogin: null, repoName: null, ...base })
    } else if (r.scope === 'org' && orgById.has(r.scopeId)) {
      const login = orgById.get(r.scopeId) as string
      out.push({ scope: 'org', name: login, orgLogin: login, repoName: null, ...base })
    } else if (r.scope === 'repo' && repoById.has(r.scopeId)) {
      const repo = repoById.get(r.scopeId) as (typeof repoRows)[number]
      out.push({
        scope: 'repo',
        name: repo.fullName,
        orgLogin: orgById.get(repo.orgId) ?? null,
        repoName: repo.name,
        ...base,
      })
    }
  }
  const rank = { team: 0, org: 1, repo: 2 } as const
  out.sort((a, b) => rank[a.scope] - rank[b.scope] || a.name.localeCompare(b.name))
  return { settings: out }
}
