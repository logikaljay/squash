import { and, asc, eq } from 'drizzle-orm'
import type { Scope } from '@/lib/enums'
import { AppError } from '@/lib/errors'
import { PROVIDERS, type ProviderKind } from '@/lib/providers'
import { requireTeamForUser } from '../auth/guards'
import { decryptJson, encryptJson } from '../crypto'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { orgs, type Provider, providers, repos, settings, teams, users } from '../db/schema'
import { getEnv } from '../env'
import { engineFromCredentials, getEngine, type ModelInfo, type TestResult } from '../inference'
import { credentialHint, parseCredentials } from '../inference/credentials'
import { humanMessage, InferenceError } from '../inference/errors'
import { mockAllowed } from '../inference/mock'
import { assertSafeProviderUrl, parseProviderUrl } from '../inference/url-guard'

// Team inference providers (architecture §8). Every function takes the `teamId` from the caller's
// guard and scopes by it; a provider of another team is NOT_FOUND. Credentials are encrypted with
// encryptJson and never leave this module except as a masked hint.

export interface ProviderSummary {
  id: string
  kind: ProviderKind
  label: string
  baseUrl: string | null
  /** e.g. `sk-ant-…4f2a`; never the secret. */
  credentialHint: string | null
  lastTestedAt: Date | null
  lastTestOk: boolean | null
  lastTestError: string | null
  createdAt: Date
  createdBy: { id: string; login: string } | null
}

export interface ProviderReference {
  scope: Scope
  scopeId: string
  /** Team name, org login or repo full name. */
  name: string
  model: string | null
}

/** Kinds this instance lets a team create (mock only in dev/test). */
export function availableProviderKinds(): ProviderKind[] {
  return (Object.keys(PROVIDERS) as ProviderKind[]).filter((k) => k !== 'mock' || mockAllowed())
}

function summarize(row: Provider, createdBy: { id: string; login: string } | null): ProviderSummary {
  let hint: string | null = null
  try {
    hint = credentialHint(row.kind, decryptJson(row.credentialsEnc))
  } catch {
    hint = null
  }
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    baseUrl: row.baseUrl,
    credentialHint: hint,
    lastTestedAt: row.lastTestedAt,
    lastTestOk: row.lastTestOk,
    lastTestError: row.lastTestError,
    createdAt: row.createdAt,
    createdBy,
  }
}

export function listProviders(teamId: string): ProviderSummary[] {
  const rows = getDb()
    .select({ provider: providers, creatorId: users.id, creatorLogin: users.login })
    .from(providers)
    .leftJoin(users, eq(users.id, providers.createdById))
    .where(eq(providers.teamId, teamId))
    .orderBy(asc(providers.createdAt), asc(providers.id))
    .all()
  return rows.map((r) =>
    summarize(r.provider, r.creatorId && r.creatorLogin ? { id: r.creatorId, login: r.creatorLogin } : null),
  )
}

export function getProviderSummary(teamId: string, providerId: string): ProviderSummary {
  const row = loadForTeam(teamId, providerId)
  const creator = row.createdById
    ? (getDb().select({ id: users.id, login: users.login }).from(users).where(eq(users.id, row.createdById)).get() ??
      null)
    : null
  return summarize(row, creator)
}

/** The provider row if it belongs to `teamId`, else NOT_FOUND (never reveal other teams' ids). */
function loadForTeam(teamId: string, providerId: string): Provider {
  const row = getDb()
    .select()
    .from(providers)
    .where(and(eq(providers.id, providerId), eq(providers.teamId, teamId)))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Provider not found.')
  return row
}

function validateLabel(label: string): string {
  const trimmed = label.trim()
  if (trimmed.length < 1 || trimmed.length > 60) throw new AppError('BAD_REQUEST', 'label: Use 1 to 60 characters.')
  return trimmed
}

function validateCredentials(kind: ProviderKind, raw: unknown): unknown {
  const parsed = parseCredentials(kind, raw)
  if (!parsed.ok) throw new AppError('BAD_REQUEST', parsed.error)
  return parsed.value
}

function assertKindAllowed(kind: ProviderKind): void {
  if (!(kind in PROVIDERS)) throw new AppError('BAD_REQUEST', `Unknown provider kind "${kind}".`)
  if (kind === 'mock' && !mockAllowed()) {
    throw new AppError('BAD_REQUEST', 'The mock provider is only available in development.')
  }
}

/**
 * Normalize + SSRF-check a base URL for kinds that take one. Other kinds always store null.
 * `resolve` is injectable for tests.
 */
export async function checkBaseUrl(
  kind: ProviderKind,
  raw: string | null | undefined,
  resolver?: (host: string) => Promise<string[]>,
): Promise<string | null> {
  if (PROVIDERS[kind].baseUrl === 'hidden') return null
  const value = raw?.trim()
  if (!value) {
    if (PROVIDERS[kind].baseUrl === 'required') throw new AppError('BAD_REQUEST', 'baseUrl: A base URL is required.')
    return null
  }
  try {
    const url = parseProviderUrl(value)
    await assertSafeProviderUrl(url, { allowPrivate: getEnv().SQUASH_ALLOW_PRIVATE_PROVIDER_URLS, resolver })
    return url.href.replace(/\/+$/, '')
  } catch (error) {
    if (error instanceof InferenceError) throw new AppError('BAD_REQUEST', `baseUrl: ${error.message}`)
    throw error
  }
}

export interface CreateProviderInput {
  teamId: string
  userId: string
  kind: ProviderKind
  label: string
  credentials: unknown
  baseUrl?: string | null
}

export async function createProvider(
  input: CreateProviderInput,
  options: { resolver?: (host: string) => Promise<string[]> } = {},
): Promise<ProviderSummary> {
  assertKindAllowed(input.kind)
  const label = validateLabel(input.label)
  const credentials = validateCredentials(input.kind, input.credentials)
  const baseUrl = await checkBaseUrl(input.kind, input.baseUrl, options.resolver)
  const row = getDb()
    .insert(providers)
    .values({
      id: newId('prov'),
      teamId: input.teamId,
      kind: input.kind,
      label,
      credentialsEnc: encryptJson(credentials),
      baseUrl,
      createdById: input.userId,
    })
    .returning()
    .get()
  return getProviderSummary(input.teamId, row.id)
}

export interface UpdateProviderInput {
  teamId: string
  providerId: string
  label?: string
  /** Replaces the stored credentials entirely when present. */
  credentials?: unknown
  /** `undefined` keeps the current URL. */
  baseUrl?: string | null
}

export async function updateProvider(
  input: UpdateProviderInput,
  options: { resolver?: (host: string) => Promise<string[]> } = {},
): Promise<ProviderSummary> {
  const row = loadForTeam(input.teamId, input.providerId)
  const patch: Partial<typeof providers.$inferInsert> = {}
  if (input.label !== undefined) patch.label = validateLabel(input.label)

  let baseUrlChanged = false
  if (input.baseUrl !== undefined) {
    const next = await checkBaseUrl(row.kind, input.baseUrl, options.resolver)
    baseUrlChanged = next !== row.baseUrl
    if (baseUrlChanged) patch.baseUrl = next
  }
  if (input.credentials !== undefined) {
    patch.credentialsEnc = encryptJson(validateCredentials(row.kind, input.credentials))
  } else if (baseUrlChanged) {
    // Pointing a stored key at a new host would let an admin send it anywhere: require re-entry.
    let stored: Record<string, unknown> = {}
    try {
      stored = decryptJson<Record<string, unknown>>(row.credentialsEnc)
    } catch {
      stored = {}
    }
    if (typeof stored.apiKey === 'string' && stored.apiKey) {
      throw new AppError('BAD_REQUEST', 'credentials: Enter the API key again when you change the base URL.')
    }
  }
  if (patch.credentialsEnc !== undefined || baseUrlChanged) {
    patch.lastTestedAt = null
    patch.lastTestOk = null
    patch.lastTestError = null
  }
  if (Object.keys(patch).length > 0) {
    getDb()
      .update(providers)
      .set(patch)
      .where(and(eq(providers.id, row.id), eq(providers.teamId, input.teamId)))
      .run()
  }
  return getProviderSummary(input.teamId, row.id)
}

/** Team / org / repo settings in this team that point at the provider (NOT_FOUND for other teams). */
export function providerReferences(teamId: string, providerId: string): ProviderReference[] {
  loadForTeam(teamId, providerId)
  const rows = getDb()
    .select({ scope: settings.scope, scopeId: settings.scopeId, model: settings.model })
    .from(settings)
    .where(and(eq(settings.teamId, teamId), eq(settings.providerId, providerId)))
    .all()
  const db = getDb()
  return rows.map((r) => {
    let name = r.scopeId
    if (r.scope === 'team')
      name = db.select({ n: teams.name }).from(teams).where(eq(teams.id, r.scopeId)).get()?.n ?? name
    if (r.scope === 'org')
      name = db.select({ n: orgs.accountLogin }).from(orgs).where(eq(orgs.id, r.scopeId)).get()?.n ?? name
    if (r.scope === 'repo')
      name = db.select({ n: repos.fullName }).from(repos).where(eq(repos.id, r.scopeId)).get()?.n ?? name
    return { scope: r.scope, scopeId: r.scopeId, name, model: r.model }
  })
}

/**
 * Delete a provider. Settings that still point at it are left alone on purpose: they resolve to
 * "no model" (architecture §5) so nobody is silently moved to another billable model. The caller
 * gets the list so the UI can tell the admin which scopes now need a model.
 */
export function deleteProvider(teamId: string, providerId: string): { deleted: true; references: ProviderReference[] } {
  const row = loadForTeam(teamId, providerId)
  const references = providerReferences(teamId, row.id)
  getDb()
    .delete(providers)
    .where(and(eq(providers.id, row.id), eq(providers.teamId, teamId)))
    .run()
  return { deleted: true, references }
}

export interface ProviderTestResult {
  ok: boolean
  error: string | null
  testedAt: Date
}

/** Test a saved provider and record the outcome on the row. */
export async function testSavedProvider(
  teamId: string,
  providerId: string,
  model?: string,
): Promise<ProviderTestResult> {
  const row = loadForTeam(teamId, providerId)
  let result: TestResult
  try {
    result = await (await getEngine(row.id)).test(model || undefined)
  } catch (error) {
    result = { ok: false, error: humanMessage(error) }
  }
  const testedAt = new Date()
  const error = result.ok ? null : result.error
  getDb()
    .update(providers)
    .set({ lastTestedAt: testedAt, lastTestOk: result.ok, lastTestError: error })
    .where(and(eq(providers.id, row.id), eq(providers.teamId, teamId)))
    .run()
  return { ok: result.ok, error, testedAt }
}

/** Test credentials before saving them. Same validation and URL guard as create. */
export async function testUnsavedProvider(
  input: { kind: ProviderKind; credentials: unknown; baseUrl?: string | null; model?: string },
  options: { resolver?: (host: string) => Promise<string[]> } = {},
): Promise<ProviderTestResult> {
  assertKindAllowed(input.kind)
  const credentials = validateCredentials(input.kind, input.credentials)
  const baseUrl = await checkBaseUrl(input.kind, input.baseUrl, options.resolver)
  let result: TestResult
  try {
    result = await engineFromCredentials(input.kind, credentials, baseUrl).test(input.model || undefined)
  } catch (error) {
    result = { ok: false, error: humanMessage(error) }
  }
  return { ok: result.ok, error: result.ok ? null : result.error, testedAt: new Date() }
}

/** Live model list (or the CLI's curated list). On failure the UI still allows free text. */
export async function listProviderModels(
  teamId: string,
  providerId: string,
): Promise<{ models: ModelInfo[]; error: string | null }> {
  const row = loadForTeam(teamId, providerId)
  try {
    return { models: await (await getEngine(row.id)).listModels(), error: null }
  } catch (error) {
    return { models: PROVIDERS[row.kind].suggestedModels.map((id) => ({ id, name: id })), error: humanMessage(error) }
  }
}

// ── Role policy: members read, admins change and test. The server functions call these with the
// signed-in user, so the policy is one testable place.

type TeamUser = Parameters<typeof requireTeamForUser>[0]

export const providerActions = {
  async list(user: TeamUser, teamSlug: string) {
    const { team } = requireTeamForUser(user, teamSlug, 'member')
    return { providers: listProviders(team.id), availableKinds: availableProviderKinds() }
  },
  async references(user: TeamUser, teamSlug: string, providerId: string) {
    const { team } = requireTeamForUser(user, teamSlug, 'member')
    return { references: providerReferences(team.id, providerId) }
  },
  async models(user: TeamUser, teamSlug: string, providerId: string) {
    const { team } = requireTeamForUser(user, teamSlug, 'member')
    return listProviderModels(team.id, providerId)
  },
  async create(user: TeamUser, teamSlug: string, input: Omit<CreateProviderInput, 'teamId' | 'userId'>) {
    const { team } = requireTeamForUser(user, teamSlug, 'admin')
    return createProvider({ ...input, teamId: team.id, userId: user.id })
  },
  async update(user: TeamUser, teamSlug: string, input: Omit<UpdateProviderInput, 'teamId'>) {
    const { team } = requireTeamForUser(user, teamSlug, 'admin')
    return updateProvider({ ...input, teamId: team.id })
  },
  async remove(user: TeamUser, teamSlug: string, providerId: string) {
    const { team } = requireTeamForUser(user, teamSlug, 'admin')
    return deleteProvider(team.id, providerId)
  },
  async test(user: TeamUser, teamSlug: string, providerId: string, model?: string) {
    const { team } = requireTeamForUser(user, teamSlug, 'admin')
    return testSavedProvider(team.id, providerId, model)
  },
  async testCredentials(
    user: TeamUser,
    teamSlug: string,
    input: { kind: ProviderKind; credentials: unknown; baseUrl?: string | null; model?: string },
  ) {
    requireTeamForUser(user, teamSlug, 'admin')
    return testUnsavedProvider(input)
  },
}
