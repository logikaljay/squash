import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { TRIGGER_MODES, type TriggerMode } from '@/lib/settings'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { getScopeSettings, listModelSettings, updateScopeSettings } from '../settings/service'

// Review settings per scope (architecture §5, §10). Members read, admins write; authorization and
// tenant checks live in server/settings/service.ts. The scope is named by slugs, not ids:
// `{ teamSlug }` (team defaults), `{ teamSlug, orgLogin }`, `{ teamSlug, orgLogin, repoName }`.

const teamSlug = z.string().trim().min(1).max(100)
const name = z.string().trim().min(1).max(100)

export const settingsTargetInput = z
  .object({ teamSlug, orgLogin: name.optional(), repoName: name.optional() })
  .refine((v) => !v.repoName || v.orgLogin, { message: 'A repository needs its organisation.', path: ['orgLogin'] })

const flag = z.boolean().nullable().optional()

/** A value sets the override at this scope; `null` resets it to inherited; a missing key is untouched. */
export const settingsPatchInput = z
  .object({
    triggerMode: z
      .enum(TRIGGER_MODES as unknown as [TriggerMode, ...TriggerMode[]])
      .nullable()
      .optional(),
    reviewDrafts: flag,
    prSummary: flag,
    riskScore: flag,
    incremental: flag,
    learnRules: flag,
    model: z
      .object({
        providerId: z.string().trim().min(1).max(100),
        model: z.string().trim().min(1, 'Enter a model id.').max(200, 'Use at most 200 characters.'),
      })
      .nullable()
      .optional(),
  })
  .strict()

export const updateSettingsInput = z
  .object({ teamSlug, orgLogin: name.optional(), repoName: name.optional(), patch: settingsPatchInput })
  .refine((v) => !v.repoName || v.orgLogin, { message: 'A repository needs its organisation.', path: ['orgLogin'] })

export const listModelSettingsInput = z.object({ teamSlug })

/** `ScopeSettings`: every key with value, source, sourceName, overridden and inherited — member. */
export const getSettings = createServerFn({ method: 'GET' })
  .validator(input(settingsTargetInput))
  .handler(async ({ data }) => getScopeSettings(requireUser(), data))

/** Set/reset overrides at the scope → fresh `ScopeSettings` — admin. */
export const updateSettings = createServerFn({ method: 'POST' })
  .validator(input(updateSettingsInput))
  .handler(async ({ data }) => {
    const { patch, ...target } = data
    return updateScopeSettings(requireUser(), target, patch)
  })

/** `{ settings: ModelSetting[] }`: every scope in the team that picks a model — member. */
export const getModelSettings = createServerFn({ method: 'GET' })
  .validator(input(listModelSettingsInput))
  .handler(async ({ data }) => listModelSettings(requireUser(), data))
