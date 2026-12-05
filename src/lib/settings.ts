// Client-safe review settings types + pure resolution logic (architecture §5).
// The server loads the layers from the DB (src/server/settings/resolve.ts); the UI can use the
// same functions to preview what a change would do.

export type TriggerMode = 'every_push' | 'once_per_pr' | 'manual'

export const TRIGGER_MODES: readonly TriggerMode[] = ['every_push', 'once_per_pr', 'manual']

export const TRIGGER_MODE_LABELS: Record<TriggerMode, { label: string; description: string }> = {
  every_push: {
    label: 'Every push',
    description: 'Review when a PR is opened, reopened, marked ready, and on every new push.',
  },
  once_per_pr: {
    label: 'Once per PR',
    description: 'Review the first qualifying event only. Comment `@squash review` to review again.',
  },
  manual: {
    label: 'Manual only',
    description: 'Never review automatically. Comment `@squash review` on a PR to request one.',
  },
}

export interface ModelChoice {
  providerId: string
  model: string
}

export interface ReviewSettings {
  triggerMode: TriggerMode // every push | once per PR | manual only (`@squash review`)
  reviewDrafts: boolean // automatically review draft PRs
  prSummary: boolean // post/refresh the PR summary
  riskScore: boolean // post the PR risk score
  incremental: boolean // review only changes since the previous squash review
  learnRules: boolean // suggest learned rules when PRs close
  model: ModelChoice | null
}

export const DEFAULT_SETTINGS: ReviewSettings = {
  triggerMode: 'every_push',
  reviewDrafts: false,
  prSummary: true,
  riskScore: true,
  incremental: true,
  learnRules: false,
  model: null,
}

export type SettingKey = keyof ReviewSettings

export const SETTING_KEYS: readonly SettingKey[] = [
  'triggerMode',
  'reviewDrafts',
  'prSummary',
  'riskScore',
  'incremental',
  'learnRules',
  'model',
]

export const SETTING_LABELS: Record<SettingKey, { label: string; description: string }> = {
  triggerMode: { label: 'Trigger', description: 'When squash reviews pull requests automatically.' },
  reviewDrafts: { label: 'Review draft PRs', description: 'Automatically review draft pull requests.' },
  prSummary: { label: 'PR summary', description: 'Post and keep a summary of the pull request up to date.' },
  riskScore: { label: 'Risk score', description: 'Post a 1–10 risk score with a short rationale.' },
  incremental: {
    label: 'Incremental reviews',
    description: 'Only review changes since the previous squash review of the PR.',
  },
  learnRules: {
    label: 'Suggest rules',
    description: 'Suggest new rules from feedback when pull requests close. Suggestions need approval.',
  },
  model: { label: 'Model', description: 'The inference provider and model used for reviews.' },
}

export type SettingSource = 'default' | 'team' | 'org' | 'repo'
export type SettingsScope = 'team' | 'org' | 'repo'

export type ResolvedSettings = {
  [K in keyof ReviewSettings]: { value: ReviewSettings[K]; source: SettingSource }
}

/**
 * One layer of overrides. A missing/`undefined` key means "inherit".
 * (`model: null` is not representable as an override: a layer either sets a model or inherits.)
 */
export type SettingsOverrides = { [K in keyof ReviewSettings]?: ReviewSettings[K] | undefined }

export interface SettingsLayer {
  source: Exclude<SettingSource, 'default'>
  overrides: SettingsOverrides
}

/**
 * Resolve per key: the last layer that sets a key wins, falling back to DEFAULT_SETTINGS.
 * Layers must be ordered from least to most specific: team, org, repo.
 */
export function resolveLayers(layers: SettingsLayer[]): ResolvedSettings {
  const out = {} as Record<SettingKey, { value: unknown; source: SettingSource }>
  for (const key of SETTING_KEYS) {
    out[key] = { value: DEFAULT_SETTINGS[key], source: 'default' }
    for (const layer of layers) {
      const v = layer.overrides[key]
      if (v !== undefined && v !== null) out[key] = { value: v, source: layer.source }
    }
  }
  return out as ResolvedSettings
}

export function flatten(resolved: ResolvedSettings): ReviewSettings {
  const out = {} as Record<SettingKey, unknown>
  for (const key of SETTING_KEYS) out[key] = resolved[key].value
  return out as ReviewSettings
}

export const SETTING_SOURCE_LABELS: Record<SettingSource, string> = {
  default: 'Default',
  team: 'Team',
  org: 'Organisation',
  repo: 'Repository',
}

/**
 * Where an inherited value is set, as a noun: "squash default", "team", or the org/repo's name
 * when known ("acme-labs"; falls back to "organisation" / "repository").
 */
export function settingSourceWhere(source: SettingSource, sourceName?: string | null): string {
  if (source === 'default') return 'squash default'
  if (source === 'team') return 'team'
  return sourceName || SETTING_SOURCE_LABELS[source].toLowerCase()
}

/**
 * Provenance of a value on a settings page for `scope`, when there is something to say: "squash
 * default", "Inherited from team", "Inherited from acme-labs". Null when the value is set at this
 * scope, and always at team scope (the top of the chain): that needs no label. A row that can be
 * reset shows Reset, which says it.
 */
export function settingSourceText(
  scope: SettingsScope,
  source: SettingSource,
  sourceName?: string | null,
): string | null {
  if (source === scope || scope === 'team') return null
  if (source === 'default') return 'squash default'
  return `Inherited from ${settingSourceWhere(source, sourceName)}`
}
