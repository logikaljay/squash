import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { PROVIDER_KINDS, type ProviderKind } from '@/lib/providers'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { providerActions } from '../providers/service'

// Inference providers (architecture §8, §10). Members read; admins change and test. The role
// policy lives in `providerActions` (server/providers/service.ts) so it is tested in one place.
// Nothing here ever returns credentials: providers come back with a masked `credentialHint`.

const teamSlug = z.string().trim().min(1).max(100)
const providerId = z.string().trim().min(1).max(100)
const kind = z.enum(PROVIDER_KINDS as unknown as [ProviderKind, ...ProviderKind[]])
const label = z.string().trim().min(1, 'Use at least 1 character.').max(60, 'Use at most 60 characters.')
const credentials = z.record(z.string(), z.unknown())
const baseUrl = z.string().trim().max(2048).nullish()
const model = z.string().trim().max(200).optional()

export const listProvidersInput = z.object({ teamSlug })
export const createProviderInput = z.object({ teamSlug, kind, label, credentials, baseUrl })
export const updateProviderInput = z.object({
  teamSlug,
  providerId,
  label: label.optional(),
  credentials: credentials.optional(),
  baseUrl,
})
export const providerRefInput = z.object({ teamSlug, providerId })
export const testProviderInput = z.object({ teamSlug, providerId, model })
export const testProviderCredentialsInput = z.object({ teamSlug, kind, credentials, baseUrl, model })

/** `{ providers: ProviderSummary[], availableKinds: ProviderKind[] }` — member. */
export const listProviders = createServerFn({ method: 'GET' })
  .validator(input(listProvidersInput))
  .handler(async ({ data }) => providerActions.list(requireUser(), data.teamSlug))

/** Create → ProviderSummary — admin. Validates credentials per kind and SSRF-checks baseUrl. */
export const createProvider = createServerFn({ method: 'POST' })
  .validator(input(createProviderInput))
  .handler(async ({ data }) => {
    const { teamSlug: slug, ...rest } = data
    return providerActions.create(requireUser(), slug, rest)
  })

/** Rename / replace credentials / change baseUrl (which then requires the key again) → ProviderSummary — admin. */
export const updateProvider = createServerFn({ method: 'POST' })
  .validator(input(updateProviderInput))
  .handler(async ({ data }) => {
    const { teamSlug: slug, ...rest } = data
    return providerActions.update(requireUser(), slug, rest)
  })

/** `{ references: ProviderReference[] }`: settings that point at the provider (delete confirmation) — member. */
export const getProviderReferences = createServerFn({ method: 'GET' })
  .validator(input(providerRefInput))
  .handler(async ({ data }) => providerActions.references(requireUser(), data.teamSlug, data.providerId))

/** `{ deleted: true, references }`: those settings now resolve to "no model" — admin. */
export const deleteProvider = createServerFn({ method: 'POST' })
  .validator(input(providerRefInput))
  .handler(async ({ data }) => providerActions.remove(requireUser(), data.teamSlug, data.providerId))

/** `{ ok, error, testedAt }` for a saved provider; recorded on the row — admin. */
export const testProvider = createServerFn({ method: 'POST' })
  .validator(input(testProviderInput))
  .handler(async ({ data }) => providerActions.test(requireUser(), data.teamSlug, data.providerId, data.model))

/** `{ ok, error, testedAt }` for credentials not saved yet ("Test connection") — admin. */
export const testProviderCredentials = createServerFn({ method: 'POST' })
  .validator(input(testProviderCredentialsInput))
  .handler(async ({ data }) => {
    const { teamSlug: slug, ...rest } = data
    return providerActions.testCredentials(requireUser(), slug, rest)
  })

/** `{ models: ModelInfo[], error: string | null }` — member. Live where possible; free text is always allowed. */
export const listProviderModels = createServerFn({ method: 'GET' })
  .validator(input(providerRefInput))
  .handler(async ({ data }) => providerActions.models(requireUser(), data.teamSlug, data.providerId))
