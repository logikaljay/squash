import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import type { RuleSource, RuleStatus, Scope } from '@/lib/enums'
import { AppError } from '@/lib/errors'
import { validateGlobs } from '@/lib/globs'
import { requireTeamForUser } from '../auth/guards'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { findings, orgs, type Rule, type RuleEvidence, repos, rules, settings, type User, users } from '../db/schema'
import { getScopeOverrides, resolveSettings } from '../settings/resolve'
import { RULE_FILE_NAMES } from './files'
import { MAX_RULE_CHARS } from './load'

// Rules API (architecture §9, §10) — the logic behind src/server/fns/rules.ts. Every function takes
// the signed-in user and a team slug and authorizes itself: members read, admins write. Every query
// is scoped by the guard's team id, and a rule's scopeId must belong to that team.

export const RULE_NAME_MAX = 80
export const RULE_CONTENT_MAX = MAX_RULE_CHARS

export interface RuleStats {
  /** Findings attributed to this rule (all reviews). */
  findings: number
  open: number
  resolved: number
  dismissed: number
}

export interface RuleView {
  id: string
  scope: Scope
  scopeId: string
  /** `Team`, the org login (`acme`), or the repo full name (`acme/api`). `(removed)` if the target is gone. */
  scopeLabel: string
  /** For links: `/t/$team/orgs/$orgLogin[/$repoName]`. */
  scopeRef: { orgLogin?: string; repoName?: string }
  name: string
  content: string
  pathGlobs: string[]
  source: RuleSource
  status: RuleStatus
  /** Learned / remember provenance. PR excerpts inside are untrusted text: render as plain text. */
  evidence: RuleEvidence | null
  createdBy: { login: string; avatarUrl: string | null } | null
  createdAt: Date
  updatedAt: Date
  stats: RuleStats
}

const STATUS_ORDER: Record<RuleStatus, number> = { suggested: 0, active: 1, disabled: 2, dismissed: 3 }
const SCOPE_ORDER: Record<Scope, number> = { team: 0, org: 1, repo: 2 }

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

function toViews(teamId: string, rows: Rule[]): RuleView[] {
  if (rows.length === 0) return []
  const db = getDb()
  const ids = rows.map((r) => r.id)
  const orgIds = [...new Set(rows.filter((r) => r.scope === 'org').map((r) => r.scopeId))]
  const repoIds = [...new Set(rows.filter((r) => r.scope === 'repo').map((r) => r.scopeId))]
  const userIds = [...new Set(rows.map((r) => r.createdById).filter((v): v is string => !!v))]

  const orgRows = orgIds.length
    ? db
        .select({ id: orgs.id, login: orgs.accountLogin })
        .from(orgs)
        .where(and(eq(orgs.teamId, teamId), inArray(orgs.id, orgIds)))
        .all()
    : []
  const repoRows = repoIds.length
    ? db
        .select({ id: repos.id, name: repos.name, fullName: repos.fullName, orgLogin: orgs.accountLogin })
        .from(repos)
        .innerJoin(orgs, eq(orgs.id, repos.orgId))
        .where(and(eq(orgs.teamId, teamId), inArray(repos.id, repoIds)))
        .all()
    : []
  const userRows = userIds.length
    ? db
        .select({ id: users.id, login: users.login, avatarUrl: users.avatarUrl })
        .from(users)
        .where(inArray(users.id, userIds))
        .all()
    : []
  const statRows = db
    .select({ ruleId: findings.ruleId, status: findings.status, n: sql<number>`count(*)` })
    .from(findings)
    .where(and(eq(findings.teamId, teamId), inArray(findings.ruleId, ids)))
    .groupBy(findings.ruleId, findings.status)
    .all()

  const orgById = new Map(orgRows.map((o) => [o.id, o]))
  const repoById = new Map(repoRows.map((r) => [r.id, r]))
  const userById = new Map(userRows.map((u) => [u.id, u]))
  const stats = new Map<string, RuleStats>()
  for (const s of statRows) {
    if (!s.ruleId) continue
    const st = stats.get(s.ruleId) ?? { findings: 0, open: 0, resolved: 0, dismissed: 0 }
    st.findings += s.n
    st[s.status] += s.n
    stats.set(s.ruleId, st)
  }

  return rows.map((r) => {
    let scopeLabel = 'Team'
    let scopeRef: RuleView['scopeRef'] = {}
    if (r.scope === 'org') {
      const o = orgById.get(r.scopeId)
      scopeLabel = o?.login ?? '(removed)'
      scopeRef = o ? { orgLogin: o.login } : {}
    } else if (r.scope === 'repo') {
      const rp = repoById.get(r.scopeId)
      scopeLabel = rp?.fullName ?? '(removed)'
      scopeRef = rp ? { orgLogin: rp.orgLogin, repoName: rp.name } : {}
    }
    const u = r.createdById ? userById.get(r.createdById) : undefined
    return {
      id: r.id,
      scope: r.scope,
      scopeId: r.scopeId,
      scopeLabel,
      scopeRef,
      name: r.name,
      content: r.content,
      pathGlobs: r.pathGlobs,
      source: r.source,
      status: r.status,
      evidence: r.evidence ?? null,
      createdBy: u ? { login: u.login, avatarUrl: u.avatarUrl } : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      stats: stats.get(r.id) ?? { findings: 0, open: 0, resolved: 0, dismissed: 0 },
    }
  })
}

function loadRule(teamId: string, ruleId: string): Rule {
  const row = getDb()
    .select()
    .from(rules)
    .where(and(eq(rules.id, ruleId), eq(rules.teamId, teamId)))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Rule not found.')
  return row
}

function view(teamId: string, ruleId: string): RuleView {
  return toViews(teamId, [loadRule(teamId, ruleId)])[0]
}

/** Check that the scope target belongs to the team and return the canonical scopeId. */
export function resolveScopeId(teamId: string, scope: Scope, scopeId: string | undefined | null): string {
  const db = getDb()
  if (scope === 'team') {
    if (scopeId && scopeId !== teamId) throw new AppError('NOT_FOUND', 'Scope not found.')
    return teamId
  }
  if (!scopeId) throw new AppError('BAD_REQUEST', `Pick the ${scope === 'org' ? 'organisation' : 'repository'}.`)
  if (scope === 'org') {
    const org = db
      .select({ id: orgs.id })
      .from(orgs)
      .where(and(eq(orgs.id, scopeId), eq(orgs.teamId, teamId), isNull(orgs.removedAt)))
      .get()
    if (!org) throw new AppError('NOT_FOUND', 'Organisation not found.')
    return org.id
  }
  const repo = db
    .select({ id: repos.id })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(eq(repos.id, scopeId), eq(orgs.teamId, teamId), isNull(repos.removedAt)))
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  return repo.id
}

function cleanName(name: string): string {
  const n = name.replace(/\s+/g, ' ').trim()
  if (!n) throw new AppError('BAD_REQUEST', 'name: Give the rule a name.')
  if (n.length > RULE_NAME_MAX) throw new AppError('BAD_REQUEST', `name: Use at most ${RULE_NAME_MAX} characters.`)
  return n
}

function cleanContent(content: string): string {
  const c = content.replace(/\r\n/g, '\n').trim()
  if (!c) throw new AppError('BAD_REQUEST', 'content: Write the rule.')
  if (c.length > RULE_CONTENT_MAX) {
    throw new AppError('BAD_REQUEST', `content: Use at most ${RULE_CONTENT_MAX.toLocaleString('en-US')} characters.`)
  }
  return c
}

function cleanGlobs(globs: readonly string[]): string[] {
  const v = validateGlobs(globs)
  if (!v.ok) throw new AppError('BAD_REQUEST', `pathGlobs: ${v.error}`)
  return v.globs
}

export interface RuleEdits {
  name?: string
  content?: string
  pathGlobs?: string[]
  scope?: Scope
  /** Required for org/repo scope; ignored (the team's id) for team scope. */
  scopeId?: string | null
}

function applyEdits(teamId: string, current: Rule, edits: RuleEdits): Partial<Rule> {
  const set: Partial<Rule> = {}
  if (edits.name !== undefined) set.name = cleanName(edits.name)
  if (edits.content !== undefined) set.content = cleanContent(edits.content)
  if (edits.pathGlobs !== undefined) set.pathGlobs = cleanGlobs(edits.pathGlobs)
  if (edits.scope !== undefined || edits.scopeId !== undefined) {
    const scope = edits.scope ?? current.scope
    set.scope = scope
    set.scopeId = resolveScopeId(teamId, scope, edits.scopeId ?? (scope === current.scope ? current.scopeId : null))
  }
  return set
}

// ── reads (member) ──────────────────────────────────────────────────────────────────────────────

export interface ListRulesFilter {
  teamSlug: string
  scope?: Scope
  /** With `scope`: only rules on that org/repo. */
  scopeId?: string
  status?: RuleStatus
  source?: RuleSource
}

/** Rules of a team, filtered. Sorted suggested → active → disabled → dismissed, then team → org → repo, then name. */
export function listRules(actor: User, filter: ListRulesFilter): RuleView[] {
  const { team } = requireTeamForUser(actor, filter.teamSlug, 'member')
  const where: SQL[] = [eq(rules.teamId, team.id)]
  if (filter.scope) where.push(eq(rules.scope, filter.scope))
  if (filter.scopeId) where.push(eq(rules.scopeId, filter.scopeId))
  if (filter.status) where.push(eq(rules.status, filter.status))
  if (filter.source) where.push(eq(rules.source, filter.source))
  const rows = getDb()
    .select()
    .from(rules)
    .where(and(...where))
    .orderBy(desc(rules.createdAt))
    .all()
  return toViews(team.id, rows).sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
      a.name.localeCompare(b.name),
  )
}

export function getRule(actor: User, args: { teamSlug: string; ruleId: string }): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  return view(team.id, args.ruleId)
}

/** Suggestions waiting for a human (nav badge). */
export function countPendingSuggestions(actor: User, args: { teamSlug: string }): { count: number } {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(rules)
    .where(and(eq(rules.teamId, team.id), eq(rules.status, 'suggested')))
    .get()
  return { count: row?.n ?? 0 }
}

export interface RepoRules {
  repo: { id: string; fullName: string; orgId: string }
  /** Active DB rules for the repo's scope chain, in the order a review applies them (team → org → repo). Each rule's `pathGlobs` decides whether it applies to a given PR. */
  rules: RuleView[]
  /** Suggestions targeting this repo, waiting for a human. */
  suggested: RuleView[]
  /** Rule files that are also read from the repo at review time (root and every ancestor directory of a changed file). */
  ruleFiles: readonly string[]
}

/** "Which rules would apply to this repo" for the repo page. */
export function rulesForRepo(actor: User, args: { teamSlug: string; repoId: string }): RepoRules {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  const db = getDb()
  const repo = db
    .select({ id: repos.id, fullName: repos.fullName, orgId: repos.orgId })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(eq(repos.id, args.repoId), eq(orgs.teamId, team.id)))
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  const chain = db
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.teamId, team.id),
        inArray(rules.status, ['active', 'suggested']),
        sql`((${rules.scope} = 'team' AND ${rules.scopeId} = ${team.id}) OR (${rules.scope} = 'org' AND ${rules.scopeId} = ${repo.orgId}) OR (${rules.scope} = 'repo' AND ${rules.scopeId} = ${repo.id}))`,
      ),
    )
    .orderBy(rules.createdAt, rules.id)
    .all()
  const views = toViews(team.id, chain)
  return {
    repo,
    rules: views.filter((r) => r.status === 'active').sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]),
    suggested: views.filter((r) => r.status === 'suggested'),
    ruleFiles: RULE_FILE_NAMES,
  }
}

// ── writes (admin) ──────────────────────────────────────────────────────────────────────────────

export function createRule(
  actor: User,
  args: {
    teamSlug: string
    scope: Scope
    scopeId?: string | null
    name: string
    content: string
    pathGlobs?: string[]
  },
): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const id = newId('rule')
  getDb()
    .insert(rules)
    .values({
      id,
      teamId: team.id,
      scope: args.scope,
      scopeId: resolveScopeId(team.id, args.scope, args.scopeId),
      name: cleanName(args.name),
      content: cleanContent(args.content),
      pathGlobs: cleanGlobs(args.pathGlobs ?? []),
      source: 'manual',
      status: 'active',
      createdById: actor.id,
    })
    .run()
  return view(team.id, id)
}

/** Edit name / content / globs / scope. Works for any status (a suggestion can be edited before accepting). */
export function updateRule(actor: User, args: { teamSlug: string; ruleId: string } & RuleEdits): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const current = loadRule(team.id, args.ruleId)
  const set = applyEdits(team.id, current, args)
  if (Object.keys(set).length) {
    getDb()
      .update(rules)
      .set({ ...set, updatedAt: new Date() })
      .where(and(eq(rules.id, current.id), eq(rules.teamId, team.id)))
      .run()
  }
  return view(team.id, current.id)
}

/** Enable (active) or disable an accepted rule. Suggestions use accept/dismiss instead. */
export function setRuleEnabled(actor: User, args: { teamSlug: string; ruleId: string; enabled: boolean }): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const current = loadRule(team.id, args.ruleId)
  if (current.status !== 'active' && current.status !== 'disabled') {
    throw new AppError('CONFLICT', 'This rule is a suggestion: accept or dismiss it instead.')
  }
  const status = args.enabled ? 'active' : 'disabled'
  if (current.status !== status) {
    getDb()
      .update(rules)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(rules.id, current.id), eq(rules.teamId, team.id)))
      .run()
  }
  return view(team.id, current.id)
}

export function deleteRule(actor: User, args: { teamSlug: string; ruleId: string }): { ok: true } {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const current = loadRule(team.id, args.ruleId)
  getDb()
    .delete(rules)
    .where(and(eq(rules.id, current.id), eq(rules.teamId, team.id)))
    .run()
  return { ok: true }
}

/**
 * Accept a suggestion (optionally editing it first) → `active`. A previously dismissed suggestion
 * can be accepted too (changing your mind). A learned rule has no creator; the accepting admin becomes it.
 */
export function acceptSuggestion(actor: User, args: { teamSlug: string; ruleId: string; edits?: RuleEdits }): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const current = loadRule(team.id, args.ruleId)
  if (current.status !== 'suggested' && current.status !== 'dismissed') {
    throw new AppError('CONFLICT', 'Only suggestions can be accepted.')
  }
  const set = applyEdits(team.id, current, args.edits ?? {})
  getDb()
    .update(rules)
    .set({ ...set, status: 'active', createdById: current.createdById ?? actor.id, updatedAt: new Date() })
    .where(and(eq(rules.id, current.id), eq(rules.teamId, team.id)))
    .run()
  return view(team.id, current.id)
}

/** Dismiss a suggestion. It stays (as `dismissed`) so learning never suggests it again. */
export function dismissSuggestion(actor: User, args: { teamSlug: string; ruleId: string }): RuleView {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'admin')
  const current = loadRule(team.id, args.ruleId)
  if (current.status !== 'suggested') throw new AppError('CONFLICT', 'Only suggestions can be dismissed.')
  getDb()
    .update(rules)
    .set({ status: 'dismissed', updatedAt: new Date() })
    .where(and(eq(rules.id, current.id), eq(rules.teamId, team.id)))
    .run()
  return view(team.id, current.id)
}

// ── UI helpers (rules pages) ────────────────────────────────────────────────────────────────────

export interface RepoRulesPage extends RepoRules {
  repo: RepoRules['repo'] & { name: string; orgLogin: string; defaultBranch: string; removed: boolean }
  /** The repo's effective "Learn rules" setting and where it comes from. */
  learning: { on: boolean; source: 'default' | 'team' | 'org' | 'repo'; hasModel: boolean }
}

/**
 * The repo rules tab, addressed the way the URL addresses it (`orgLogin` + `repoName`) so the page
 * does not depend on the repo layout's loader. NOT_FOUND unless the repo belongs to the team.
 */
export async function rulesForRepoByName(
  actor: User,
  args: { teamSlug: string; orgLogin: string; repoName: string },
): Promise<RepoRulesPage> {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  const repo = getDb()
    .select({
      id: repos.id,
      name: repos.name,
      orgLogin: orgs.accountLogin,
      defaultBranch: repos.defaultBranch,
      removedAt: repos.removedAt,
    })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(eq(orgs.teamId, team.id), eq(orgs.accountLogin, args.orgLogin), eq(repos.name, args.repoName)))
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  const base = rulesForRepo(actor, { teamSlug: args.teamSlug, repoId: repo.id })
  let learning: RepoRulesPage['learning'] = { on: false, source: 'default', hasModel: false }
  try {
    const resolved = await resolveSettings(repo.id)
    learning = {
      on: resolved.learnRules.value,
      source: resolved.learnRules.source,
      hasModel: resolved.model.value !== null,
    }
  } catch {
    // repo detached mid-request: show learning as off
  }
  return {
    ...base,
    repo: {
      ...base.repo,
      name: repo.name,
      orgLogin: repo.orgLogin,
      defaultBranch: repo.defaultBranch,
      removed: repo.removedAt !== null,
    },
    learning,
  }
}

export interface LearningStatus {
  /** The team-level "Learn rules" value (overrides or the squash default). */
  team: boolean
  /** A team-level model is configured (learning needs a model). */
  teamHasModel: boolean
  /** Organisations and repositories that override "Learn rules" to on. */
  enabledIn: Array<{ scope: 'org' | 'repo'; label: string }>
}

/** Whether learning is on, for the suggestions inbox and its empty state. */
export function learningStatus(actor: User, args: { teamSlug: string }): LearningStatus {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  const db = getDb()
  const teamOverrides = getScopeOverrides('team', team.id)
  const rows = db
    .select({ scope: settings.scope, scopeId: settings.scopeId })
    .from(settings)
    .where(and(eq(settings.teamId, team.id), eq(settings.learnRules, true)))
    .all()
    .filter((r) => r.scope !== 'team')
  const orgIds = rows.filter((r) => r.scope === 'org').map((r) => r.scopeId)
  const repoIds = rows.filter((r) => r.scope === 'repo').map((r) => r.scopeId)
  const orgLabels = orgIds.length
    ? db
        .select({ label: orgs.accountLogin })
        .from(orgs)
        .where(and(eq(orgs.teamId, team.id), inArray(orgs.id, orgIds), isNull(orgs.removedAt)))
        .all()
    : []
  const repoLabels = repoIds.length
    ? db
        .select({ label: repos.fullName })
        .from(repos)
        .innerJoin(orgs, eq(orgs.id, repos.orgId))
        .where(and(eq(orgs.teamId, team.id), inArray(repos.id, repoIds), isNull(repos.removedAt)))
        .all()
    : []
  return {
    team: teamOverrides.learnRules ?? false,
    teamHasModel: !!teamOverrides.model,
    enabledIn: [
      ...orgLabels
        .map((o) => ({ scope: 'org' as const, label: o.label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      ...repoLabels
        .map((r) => ({ scope: 'repo' as const, label: r.label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ],
  }
}

export interface RuleScopeOptions {
  team: { id: string; name: string }
  orgs: Array<{ id: string; login: string; avatarUrl: string | null; accountType: 'Organization' | 'User' }>
  repos: Array<{ id: string; name: string; fullName: string; orgLogin: string; private: boolean }>
  /** More repositories match than were returned: refine the search. */
  moreRepos: boolean
}

export const SCOPE_OPTION_REPO_LIMIT = 50

/** Targets a rule can be scoped to (the editor's "Applies to" picker). `q` filters repositories. */
export function ruleScopeOptions(actor: User, args: { teamSlug: string; q?: string }): RuleScopeOptions {
  const { team } = requireTeamForUser(actor, args.teamSlug, 'member')
  const db = getDb()
  const orgRows = db
    .select({ id: orgs.id, login: orgs.accountLogin, avatarUrl: orgs.avatarUrl, accountType: orgs.accountType })
    .from(orgs)
    .where(and(eq(orgs.teamId, team.id), isNull(orgs.removedAt)))
    .orderBy(asc(orgs.accountLogin))
    .all()
  const q = args.q?.trim().toLowerCase()
  const where: SQL[] = [eq(orgs.teamId, team.id), isNull(orgs.removedAt), isNull(repos.removedAt)]
  if (q) where.push(sql`lower(${repos.fullName}) like ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} escape '\\'`)
  const repoRows = db
    .select({
      id: repos.id,
      name: repos.name,
      fullName: repos.fullName,
      orgLogin: orgs.accountLogin,
      private: repos.private,
    })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(and(...where))
    .orderBy(desc(repos.watched), asc(repos.fullName))
    .limit(SCOPE_OPTION_REPO_LIMIT + 1)
    .all()
  return {
    team: { id: team.id, name: team.name },
    orgs: orgRows,
    repos: repoRows.slice(0, SCOPE_OPTION_REPO_LIMIT),
    moreRepos: repoRows.length > SCOPE_OPTION_REPO_LIMIT,
  }
}
