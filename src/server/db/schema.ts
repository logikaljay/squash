import { relations, sql } from 'drizzle-orm'
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import {
  ACCOUNT_TYPES,
  FINDING_RESOLUTIONS,
  FINDING_SIDES,
  FINDING_STATUSES,
  JOB_STATUSES,
  PR_STATES,
  REPOSITORY_SELECTIONS,
  REVIEW_MODES,
  REVIEW_STATUSES,
  REVIEW_TRIGGERS,
  RULE_SOURCES,
  RULE_STATUSES,
  SCOPES,
  SEVERITIES,
  WEBHOOK_DELIVERY_STATUSES,
} from '@/lib/enums'
import type { ProviderKind } from '@/lib/providers'
import { ROLES } from '@/lib/roles'
import type { TriggerMode } from '@/lib/settings'

// Data model — architecture §4. Text ids (`newId('prefix')`), timestamps as integer ms
// (`Date` in TypeScript), booleans as integers, JSON as text.
//
// Parallel work: small ADDITIVE edits here are fine without regenerating migrations — tests build
// their DB from these objects (db/testing.ts). Run `bun run db:generate` once the change settles.

const id = () => text('id').primaryKey()
const ts = (name: string) => integer(name, { mode: 'timestamp_ms' })
const createdAt = () =>
  ts('created_at')
    .notNull()
    .$defaultFn(() => new Date())
const bool = (name: string) => integer(name, { mode: 'boolean' })

// ── users & sessions ────────────────────────────────────────────────────────────────────────────

export const users = sqliteTable(
  'users',
  {
    id: id(),
    githubId: integer('github_id').notNull().unique(),
    login: text('login').notNull(),
    name: text('name'),
    email: text('email'),
    avatarUrl: text('avatar_url'),
    createdAt: createdAt(),
    lastLoginAt: ts('last_login_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('users_login_idx').on(sql`lower(${t.login})`)],
)

export const sessions = sqliteTable(
  'sessions',
  {
    /** sha256 hex of the cookie token. The token itself is never stored. */
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
    ghAccessTokenEnc: text('gh_access_token_enc'),
    ghRefreshTokenEnc: text('gh_refresh_token_enc'),
    ghTokenExpiresAt: ts('gh_token_expires_at'),
  },
  (t) => [index('sessions_user_id_idx').on(t.userId), index('sessions_expires_at_idx').on(t.expiresAt)],
)

// ── teams ───────────────────────────────────────────────────────────────────────────────────────

export const teams = sqliteTable(
  'teams',
  {
    id: id(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('teams_created_by_id_idx').on(t.createdById)],
)

export const teamMembers = sqliteTable(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('team_members_user_id_idx').on(t.userId)],
)

export const teamInvites = sqliteTable(
  'team_invites',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** Always stored lowercase. */
    githubLogin: text('github_login').notNull(),
    role: text('role', { enum: ROLES }).notNull(),
    invitedById: text('invited_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    acceptedAt: ts('accepted_at'),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    uniqueIndex('team_invites_team_login_uq').on(t.teamId, t.githubLogin),
    index('team_invites_github_login_idx').on(t.githubLogin),
    index('team_invites_invited_by_id_idx').on(t.invitedById),
  ],
)

// ── GitHub accounts & repos ─────────────────────────────────────────────────────────────────────

export const orgs = sqliteTable(
  'orgs',
  {
    id: id(),
    /** Null until claimed by a team. Deleting a team detaches (sets null), never deletes. */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    installationId: integer('installation_id').notNull().unique(),
    accountId: integer('account_id').notNull(),
    accountLogin: text('account_login').notNull(),
    accountType: text('account_type', { enum: ACCOUNT_TYPES }).notNull(),
    avatarUrl: text('avatar_url'),
    repositorySelection: text('repository_selection', { enum: REPOSITORY_SELECTIONS }).notNull().default('all'),
    suspendedAt: ts('suspended_at'),
    removedAt: ts('removed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('orgs_team_id_idx').on(t.teamId),
    index('orgs_account_login_idx').on(sql`lower(${t.accountLogin})`),
    index('orgs_account_id_idx').on(t.accountId),
  ],
)

export const repos = sqliteTable(
  'repos',
  {
    id: id(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    githubId: integer('github_id').notNull().unique(),
    name: text('name').notNull(),
    fullName: text('full_name').notNull(),
    private: bool('private').notNull().default(false),
    defaultBranch: text('default_branch').notNull().default('main'),
    archived: bool('archived').notNull().default(false),
    watched: bool('watched').notNull().default(false),
    removedAt: ts('removed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('repos_org_id_idx').on(t.orgId),
    index('repos_full_name_idx').on(sql`lower(${t.fullName})`),
    // keyset pagination of an org's repo list (orgs/service.ts)
    index('repos_org_id_name_idx').on(t.orgId, sql`lower(${t.name})`, t.id),
  ],
)

// ── inference providers & settings ──────────────────────────────────────────────────────────────

export const providers = sqliteTable(
  'providers',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().$type<ProviderKind>(),
    label: text('label').notNull(),
    /** encryptJson(credentials). Never returned to the client. */
    credentialsEnc: text('credentials_enc').notNull(),
    baseUrl: text('base_url'),
    lastTestedAt: ts('last_tested_at'),
    lastTestOk: bool('last_test_ok'),
    lastTestError: text('last_test_error'),
    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('providers_team_id_idx').on(t.teamId), index('providers_created_by_id_idx').on(t.createdById)],
)

/**
 * One row per scope that has overrides. A null column means "inherit".
 * `providerId` + `model` form a single setting and are always written together.
 * `providerId` deliberately has no FK: a deleted provider must stay visible to the resolver so it
 * resolves to "no model" instead of silently falling back to another (billable) model.
 */
export const settings = sqliteTable(
  'settings',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: SCOPES }).notNull(),
    /** teamId, orgId or repoId depending on scope. */
    scopeId: text('scope_id').notNull(),
    triggerMode: text('trigger_mode').$type<TriggerMode>(),
    reviewDrafts: bool('review_drafts'),
    prSummary: bool('pr_summary'),
    riskScore: bool('risk_score'),
    incremental: bool('incremental'),
    learnRules: bool('learn_rules'),
    providerId: text('provider_id'),
    model: text('model'),
    updatedById: text('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: ts('updated_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex('settings_scope_uq').on(t.scope, t.scopeId),
    index('settings_team_id_idx').on(t.teamId),
    index('settings_provider_id_idx').on(t.providerId),
    index('settings_updated_by_id_idx').on(t.updatedById),
  ],
)

// ── rules ───────────────────────────────────────────────────────────────────────────────────────

export interface RuleEvidence {
  /** Why the model suggested this rule. */
  rationale?: string
  pullRequests?: Array<{ id?: string; number: number; repoFullName: string; url: string; title?: string }>
  findings?: Array<{
    id: string
    title: string
    status: string
    /** Learned rules: why this finding is evidence (`dismissed`, `fixed`, …). */
    signal?: string
    path?: string
    url?: string
  }>
  /** Excerpts (≤ 280 chars) of PR comments. Untrusted text: render as plain text, never as HTML. */
  comments?: Array<{
    author: string
    body: string
    url?: string /** `reply_to_squash` | `human_review` */
    kind?: string
  }>
  /** Learned rules: things a human should look at before accepting (e.g. the rule seems to weaken reviews). */
  warnings?: string[]
  /** For `remember` rules: the PR comment that created it. */
  sourceUrl?: string
  authorLogin?: string
}

export const rules = sqliteTable(
  'rules',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    scope: text('scope', { enum: SCOPES }).notNull(),
    scopeId: text('scope_id').notNull(),
    name: text('name').notNull(),
    content: text('content').notNull(),
    pathGlobs: text('path_globs', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    source: text('source', { enum: RULE_SOURCES }).notNull().default('manual'),
    status: text('status', { enum: RULE_STATUSES }).notNull().default('active'),
    evidence: text('evidence', { mode: 'json' }).$type<RuleEvidence>(),
    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    index('rules_team_id_status_idx').on(t.teamId, t.status),
    index('rules_scope_idx').on(t.scope, t.scopeId),
    index('rules_created_by_id_idx').on(t.createdById),
  ],
)

// ── pull requests, reviews, findings ────────────────────────────────────────────────────────────

export const pullRequests = sqliteTable(
  'pull_requests',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    githubId: integer('github_id').notNull(),
    title: text('title').notNull(),
    /** PR description (markdown, author-controlled). Kept for the review prompt. */
    body: text('body'),
    authorLogin: text('author_login').notNull(),
    authorAvatarUrl: text('author_avatar_url'),
    state: text('state', { enum: PR_STATES }).notNull().default('open'),
    draft: bool('draft').notNull().default(false),
    baseRef: text('base_ref').notNull(),
    headRef: text('head_ref').notNull(),
    headSha: text('head_sha').notNull(),
    isFork: bool('is_fork').notNull().default(false),
    lastReviewedSha: text('last_reviewed_sha'),
    summaryCommentId: integer('summary_comment_id'),
    riskScore: integer('risk_score'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at')
      .notNull()
      .$defaultFn(() => new Date()),
    closedAt: ts('closed_at'),
    mergedAt: ts('merged_at'),
  },
  (t) => [
    uniqueIndex('pull_requests_repo_number_uq').on(t.repoId, t.number),
    index('pull_requests_team_id_created_at_idx').on(t.teamId, t.createdAt),
    // Analytics: the merged-PR resolution-rate cohort (architecture §9, "Analytics definitions").
    index('pull_requests_team_id_merged_at_idx').on(t.teamId, t.mergedAt),
  ],
)

export const reviews = sqliteTable(
  'reviews',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    trigger: text('trigger', { enum: REVIEW_TRIGGERS }).notNull(),
    /** GitHub login that asked for a manual review. */
    requestedBy: text('requested_by'),
    status: text('status', { enum: REVIEW_STATUSES }).notNull().default('queued'),
    skipReason: text('skip_reason'),
    mode: text('mode', { enum: REVIEW_MODES }),
    baseSha: text('base_sha'),
    headSha: text('head_sha').notNull(),
    /** No FK: keep history when a provider is deleted. */
    providerId: text('provider_id'),
    providerKind: text('provider_kind').$type<ProviderKind>(),
    model: text('model'),
    summary: text('summary'),
    riskScore: integer('risk_score'),
    riskRationale: text('risk_rationale'),
    findingsCount: integer('findings_count').notNull().default(0),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    costUsd: real('cost_usd'),
    durationMs: integer('duration_ms'),
    error: text('error'),
    checkRunId: integer('check_run_id'),
    githubReviewId: integer('github_review_id'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('reviews_team_id_created_at_idx').on(t.teamId, t.createdAt),
    index('reviews_repo_id_idx').on(t.repoId),
    index('reviews_pull_request_id_idx').on(t.pullRequestId),
    index('reviews_provider_id_idx').on(t.providerId),
  ],
)

export const findings = sqliteTable(
  'findings',
  {
    id: id(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references(() => pullRequests.id, { onDelete: 'cascade' }),
    reviewId: text('review_id')
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    /** Stable hash of (path, category, normalised title/anchor) used to avoid re-reporting. */
    fingerprint: text('fingerprint').notNull(),
    path: text('path').notNull(),
    startLine: integer('start_line'),
    line: integer('line').notNull(),
    side: text('side', { enum: FINDING_SIDES }).notNull().default('RIGHT'),
    severity: text('severity', { enum: SEVERITIES }).notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    suggestion: text('suggestion'),
    ruleId: text('rule_id').references(() => rules.id, { onDelete: 'set null' }),
    status: text('status', { enum: FINDING_STATUSES }).notNull().default('open'),
    resolution: text('resolution', { enum: FINDING_RESOLUTIONS }),
    resolvedAt: ts('resolved_at'),
    resolvedInReviewId: text('resolved_in_review_id').references(() => reviews.id, { onDelete: 'set null' }),
    githubCommentId: integer('github_comment_id'),
    githubThreadId: text('github_thread_id'),
    reactionsUp: integer('reactions_up').notNull().default(0),
    reactionsDown: integer('reactions_down').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index('findings_team_id_created_at_idx').on(t.teamId, t.createdAt),
    // Analytics: "findings resolved" in a window (by resolvedAt, whenever they were raised).
    index('findings_team_id_resolved_at_idx').on(t.teamId, t.resolvedAt),
    index('findings_pull_request_id_status_idx').on(t.pullRequestId, t.status),
    index('findings_repo_id_idx').on(t.repoId),
    index('findings_review_id_idx').on(t.reviewId),
    index('findings_rule_id_idx').on(t.ruleId),
    index('findings_resolved_in_review_id_idx').on(t.resolvedInReviewId),
    index('findings_github_comment_id_idx').on(t.githubCommentId),
    index('findings_github_thread_id_idx').on(t.githubThreadId),
  ],
)

// ── infrastructure ──────────────────────────────────────────────────────────────────────────────

export const jobs = sqliteTable(
  'jobs',
  {
    id: id(),
    kind: text('kind').notNull(),
    payload: text('payload', { mode: 'json' }).$type<unknown>().notNull(),
    status: text('status', { enum: JOB_STATUSES }).notNull().default('queued'),
    /** At most one *queued* job per key (partial unique index); enqueue coalesces onto it. */
    dedupeKey: text('dedupe_key'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    runAt: ts('run_at')
      .notNull()
      .$defaultFn(() => new Date()),
    lockedAt: ts('locked_at'),
    lockedBy: text('locked_by'),
    lastError: text('last_error'),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('jobs_status_run_at_idx').on(t.status, t.runAt),
    uniqueIndex('jobs_queued_dedupe_key_uq')
      .on(t.dedupeKey)
      .where(sql`${t.status} = 'queued' AND ${t.dedupeKey} IS NOT NULL`),
  ],
)

export const webhookDeliveries = sqliteTable(
  'webhook_deliveries',
  {
    /** GitHub delivery GUID (X-GitHub-Delivery). */
    id: text('id').primaryKey(),
    event: text('event').notNull(),
    action: text('action'),
    installationId: integer('installation_id'),
    status: text('status', { enum: WEBHOOK_DELIVERY_STATUSES }).notNull(),
    error: text('error'),
    receivedAt: ts('received_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('webhook_deliveries_received_at_idx').on(t.receivedAt)],
)

/** Instance-level secrets (e.g. GitHub App credentials), always encrypted. */
export const appConfig = sqliteTable('app_config', {
  key: text('key').primaryKey(),
  valueEnc: text('value_enc').notNull(),
  updatedAt: ts('updated_at')
    .notNull()
    .$defaultFn(() => new Date()),
})

// ── relations (for db.query.*) ──────────────────────────────────────────────────────────────────

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  memberships: many(teamMembers),
}))

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}))

export const teamsRelations = relations(teams, ({ one, many }) => ({
  createdBy: one(users, { fields: [teams.createdById], references: [users.id] }),
  members: many(teamMembers),
  invites: many(teamInvites),
  orgs: many(orgs),
  providers: many(providers),
  rules: many(rules),
  pullRequests: many(pullRequests),
  reviews: many(reviews),
  findings: many(findings),
}))

export const teamMembersRelations = relations(teamMembers, ({ one }) => ({
  team: one(teams, { fields: [teamMembers.teamId], references: [teams.id] }),
  user: one(users, { fields: [teamMembers.userId], references: [users.id] }),
}))

export const teamInvitesRelations = relations(teamInvites, ({ one }) => ({
  team: one(teams, { fields: [teamInvites.teamId], references: [teams.id] }),
  invitedBy: one(users, { fields: [teamInvites.invitedById], references: [users.id] }),
}))

export const orgsRelations = relations(orgs, ({ one, many }) => ({
  team: one(teams, { fields: [orgs.teamId], references: [teams.id] }),
  repos: many(repos),
}))

export const reposRelations = relations(repos, ({ one, many }) => ({
  org: one(orgs, { fields: [repos.orgId], references: [orgs.id] }),
  pullRequests: many(pullRequests),
  reviews: many(reviews),
  findings: many(findings),
}))

export const providersRelations = relations(providers, ({ one }) => ({
  team: one(teams, { fields: [providers.teamId], references: [teams.id] }),
  createdBy: one(users, { fields: [providers.createdById], references: [users.id] }),
}))

export const settingsRelations = relations(settings, ({ one }) => ({
  team: one(teams, { fields: [settings.teamId], references: [teams.id] }),
  updatedBy: one(users, { fields: [settings.updatedById], references: [users.id] }),
}))

export const rulesRelations = relations(rules, ({ one, many }) => ({
  team: one(teams, { fields: [rules.teamId], references: [teams.id] }),
  createdBy: one(users, { fields: [rules.createdById], references: [users.id] }),
  findings: many(findings),
}))

export const pullRequestsRelations = relations(pullRequests, ({ one, many }) => ({
  team: one(teams, { fields: [pullRequests.teamId], references: [teams.id] }),
  repo: one(repos, { fields: [pullRequests.repoId], references: [repos.id] }),
  reviews: many(reviews),
  findings: many(findings),
}))

export const reviewsRelations = relations(reviews, ({ one, many }) => ({
  team: one(teams, { fields: [reviews.teamId], references: [teams.id] }),
  repo: one(repos, { fields: [reviews.repoId], references: [repos.id] }),
  pullRequest: one(pullRequests, { fields: [reviews.pullRequestId], references: [pullRequests.id] }),
  findings: many(findings, { relationName: 'reviewFindings' }),
  resolvedFindings: many(findings, { relationName: 'resolvedInReview' }),
}))

export const findingsRelations = relations(findings, ({ one }) => ({
  team: one(teams, { fields: [findings.teamId], references: [teams.id] }),
  repo: one(repos, { fields: [findings.repoId], references: [repos.id] }),
  pullRequest: one(pullRequests, { fields: [findings.pullRequestId], references: [pullRequests.id] }),
  review: one(reviews, { fields: [findings.reviewId], references: [reviews.id], relationName: 'reviewFindings' }),
  resolvedInReview: one(reviews, {
    fields: [findings.resolvedInReviewId],
    references: [reviews.id],
    relationName: 'resolvedInReview',
  }),
  rule: one(rules, { fields: [findings.ruleId], references: [rules.id] }),
}))

// ── inferred types ──────────────────────────────────────────────────────────────────────────────

export type User = typeof users.$inferSelect
export type NewUser = typeof users.$inferInsert
export type Session = typeof sessions.$inferSelect
export type NewSession = typeof sessions.$inferInsert
export type Team = typeof teams.$inferSelect
export type NewTeam = typeof teams.$inferInsert
export type TeamMember = typeof teamMembers.$inferSelect
export type NewTeamMember = typeof teamMembers.$inferInsert
export type TeamInvite = typeof teamInvites.$inferSelect
export type NewTeamInvite = typeof teamInvites.$inferInsert
export type Org = typeof orgs.$inferSelect
export type NewOrg = typeof orgs.$inferInsert
export type Repo = typeof repos.$inferSelect
export type NewRepo = typeof repos.$inferInsert
export type Provider = typeof providers.$inferSelect
export type NewProvider = typeof providers.$inferInsert
export type SettingsRow = typeof settings.$inferSelect
export type NewSettingsRow = typeof settings.$inferInsert
export type Rule = typeof rules.$inferSelect
export type NewRule = typeof rules.$inferInsert
export type PullRequest = typeof pullRequests.$inferSelect
export type NewPullRequest = typeof pullRequests.$inferInsert
export type Review = typeof reviews.$inferSelect
export type NewReview = typeof reviews.$inferInsert
export type Finding = typeof findings.$inferSelect
export type NewFinding = typeof findings.$inferInsert
export type Job = typeof jobs.$inferSelect
export type NewJob = typeof jobs.$inferInsert
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect
export type NewWebhookDelivery = typeof webhookDeliveries.$inferInsert
export type AppConfigRow = typeof appConfig.$inferSelect
