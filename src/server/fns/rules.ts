import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { RULE_SOURCES, RULE_STATUSES, SCOPES } from '@/lib/enums'
import { MAX_GLOB_LENGTH, MAX_GLOBS_PER_RULE } from '@/lib/globs'
import { MAX_RULE_CHARS } from '@/lib/rule-limits'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import {
  acceptSuggestion as acceptSuggestionService,
  countPendingSuggestions as countPendingSuggestionsService,
  createRule as createRuleService,
  deleteRule as deleteRuleService,
  dismissSuggestion as dismissSuggestionService,
  getRule as getRuleService,
  learningStatus as learningStatusService,
  listRules as listRulesService,
  ruleScopeOptions as ruleScopeOptionsService,
  rulesForRepoByName as rulesForRepoByNameService,
  rulesForRepo as rulesForRepoService,
  setRuleEnabled as setRuleEnabledService,
  updateRule as updateRuleService,
} from '../rules/service'

// Rules API (architecture §9). Members read, admins write; authorization happens in rules/service.ts
// (every function there takes the user + team slug and calls requireTeamForUser). Glob syntax and
// scope ownership are validated in the service; these schemas bound shapes and sizes.

const teamSlug = z.string().trim().min(1).max(100)
const id = z.string().trim().min(1).max(100)
const name = z.string().trim().min(1, 'Give the rule a name.').max(80, 'Use at most 80 characters.')
const content = z
  .string()
  .trim()
  .min(1, 'Write the rule.')
  .max(MAX_RULE_CHARS, `Use at most ${MAX_RULE_CHARS.toLocaleString('en-US')} characters.`)
const pathGlobs = z
  .array(z.string().max(MAX_GLOB_LENGTH, `Keep globs under ${MAX_GLOB_LENGTH} characters.`))
  .max(MAX_GLOBS_PER_RULE, `Use at most ${MAX_GLOBS_PER_RULE} globs.`)
const scope = z.enum(SCOPES)

export const listRulesInput = z.object({
  teamSlug,
  scope: scope.optional(),
  scopeId: id.optional(),
  status: z.enum(RULE_STATUSES).optional(),
  source: z.enum(RULE_SOURCES).optional(),
})
export const ruleRefInput = z.object({ teamSlug, ruleId: id })
export const teamRefInput = z.object({ teamSlug })
export const repoRulesInput = z.object({ teamSlug, repoId: id })
export const repoRulesByNameInput = z.object({
  teamSlug,
  orgLogin: z.string().trim().min(1).max(100),
  repoName: z.string().trim().min(1).max(200),
})
export const ruleScopeOptionsInput = z.object({ teamSlug, q: z.string().trim().max(100).optional() })
export const createRuleInput = z.object({
  teamSlug,
  scope,
  scopeId: id.nullish(),
  name,
  content,
  pathGlobs: pathGlobs.optional(),
})
const edits = z.object({
  name: name.optional(),
  content: content.optional(),
  pathGlobs: pathGlobs.optional(),
  scope: scope.optional(),
  scopeId: id.nullish(),
})
export const updateRuleInput = edits.extend({ teamSlug, ruleId: id })
export const setRuleEnabledInput = z.object({ teamSlug, ruleId: id, enabled: z.boolean() })
export const acceptSuggestionInput = z.object({ teamSlug, ruleId: id, edits: edits.optional() })

/** Rules of a team with scope label, creator and finding stats. */
export const listRules = createServerFn({ method: 'GET' })
  .validator(input(listRulesInput))
  .handler(async ({ data }) => listRulesService(requireUser(), data))

export const getRule = createServerFn({ method: 'GET' })
  .validator(input(ruleRefInput))
  .handler(async ({ data }) => getRuleService(requireUser(), data))

/** `{ count }` of suggestions waiting for review (nav badge). */
export const pendingSuggestionCount = createServerFn({ method: 'GET' })
  .validator(input(teamRefInput))
  .handler(async ({ data }) => countPendingSuggestionsService(requireUser(), data))

/** Active rules that apply to a repo (+ its pending suggestions and the rule-file conventions). */
export const repoRules = createServerFn({ method: 'GET' })
  .validator(input(repoRulesInput))
  .handler(async ({ data }) => rulesForRepoService(requireUser(), data))

/** The repo rules tab by `{ orgLogin, repoName }`: `repoRules` plus repo names and the repo's learning setting. */
export const repoRulesByName = createServerFn({ method: 'GET' })
  .validator(input(repoRulesByNameInput))
  .handler(async ({ data }) => rulesForRepoByNameService(requireUser(), data))

/** Whether "Learn rules" is on for the team (and which orgs/repos turn it on). */
export const learningStatus = createServerFn({ method: 'GET' })
  .validator(input(teamRefInput))
  .handler(async ({ data }) => learningStatusService(requireUser(), data))

/** Team, organisations and (searchable) repositories a rule can be scoped to. */
export const ruleScopeOptions = createServerFn({ method: 'GET' })
  .validator(input(ruleScopeOptionsInput))
  .handler(async ({ data }) => ruleScopeOptionsService(requireUser(), data))

export const createRule = createServerFn({ method: 'POST' })
  .validator(input(createRuleInput))
  .handler(async ({ data }) => createRuleService(requireUser(), data))

export const updateRule = createServerFn({ method: 'POST' })
  .validator(input(updateRuleInput))
  .handler(async ({ data }) => updateRuleService(requireUser(), data))

export const setRuleEnabled = createServerFn({ method: 'POST' })
  .validator(input(setRuleEnabledInput))
  .handler(async ({ data }) => setRuleEnabledService(requireUser(), data))

export const deleteRule = createServerFn({ method: 'POST' })
  .validator(input(ruleRefInput))
  .handler(async ({ data }) => deleteRuleService(requireUser(), data))

export const acceptSuggestion = createServerFn({ method: 'POST' })
  .validator(input(acceptSuggestionInput))
  .handler(async ({ data }) => acceptSuggestionService(requireUser(), data))

export const dismissSuggestion = createServerFn({ method: 'POST' })
  .validator(input(ruleRefInput))
  .handler(async ({ data }) => dismissSuggestionService(requireUser(), data))
