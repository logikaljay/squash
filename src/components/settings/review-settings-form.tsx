import { Link } from '@tanstack/react-router'
import { CircleSlashIcon, PlusIcon, TriangleAlertIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { InlineCode } from '@/components/inline-code'
import { Section } from '@/components/page'
import { SettingRow, SettingsList } from '@/components/setting-row'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { ViewOnlyNote } from '@/components/view-only'
import {
  type ModelChoice,
  type ReviewSettings,
  SETTING_LABELS,
  settingSourceWhere,
  TRIGGER_MODE_LABELS,
  TRIGGER_MODES,
  type TriggerMode,
} from '@/lib/settings'
import type { ProviderOption, ScopeSettings, SettingsTarget, SettingValue } from '@/server/settings/service'
import { ModelPicker } from './model-picker'
import { useSettingsSave } from './use-settings-save'

// One form for team defaults, org overrides and repo overrides (architecture §5). The server sends
// every key's effective value, where it comes from and what Reset would give; this renders it.

type BoolKey = 'reviewDrafts' | 'prSummary' | 'riskScore' | 'incremental' | 'learnRules'

/** What each value does, in a sentence or two. Backticks render as code. */
const TRIGGER_CONSEQUENCE: Record<TriggerMode, string> = {
  every_push:
    'squash reviews when a PR is opened, reopened or marked ready for review, and again after every push. On public repositories this only applies to PRs from owners, members and collaborators.',
  once_per_pr:
    'squash reviews each PR once, when it is opened or marked ready. Later pushes are not reviewed: comment `@squash review` on the PR to get another. On public repositories this only applies to PRs from owners, members and collaborators.',
  manual: 'squash never reviews on its own. Comment `@squash review` on a pull request to ask for a review.',
}

/**
 * Large PRs (reviewed in several parts) wait for an explicit request on this instance
 * (SQUASH_REVIEW_LARGE_PRS). Said wherever a mode reviews on its own.
 */
const LARGE_ON_REQUEST =
  'Large PRs, ones squash would review in several parts, are the exception: they are reviewed only when someone comments `@squash review`, so a work-in-progress branch is not reviewed in full on every push.'

function triggerConsequence(mode: TriggerMode, largeOnRequest: boolean): string {
  return mode !== 'manual' && largeOnRequest
    ? `${TRIGGER_CONSEQUENCE[mode]} ${LARGE_ON_REQUEST}`
    : TRIGGER_CONSEQUENCE[mode]
}

const BOOL_COPY: Record<BoolKey, { label: string; on: string; off: string }> = {
  reviewDrafts: {
    label: 'Review draft PRs',
    on: 'Draft pull requests are reviewed automatically, like any other.',
    off: 'squash waits until a draft is marked ready for review. `@squash review` still works on drafts.',
  },
  incremental: {
    label: 'Incremental reviews',
    on: 'After the first review, squash only reviews what was pushed since its last review. After a force-push or rebase it falls back to a full review.',
    off: 'Every review covers the whole pull request, even when squash has reviewed it before.',
  },
  prSummary: {
    label: 'PR summary',
    on: 'squash keeps a short summary of what the pull request changes in one comment on the PR, edited in place after each review.',
    off: 'No summary is posted. Findings are still posted as inline comments.',
  },
  riskScore: {
    label: 'Risk score',
    on: 'Each review posts a 1–10 risk score with a one-line reason, so reviewers know where to look hardest.',
    off: 'No risk score is posted.',
  },
  learnRules: {
    label: 'Suggest rules',
    on: 'When a PR closes, squash suggests rules from how its findings were handled. Suggestions wait on the Rules page until an admin accepts them.',
    off: 'squash doesn’t suggest rules. You can still write them yourself on the Rules page.',
  },
}

export function onOff(v: boolean): string {
  return v ? 'On' : 'Off'
}

export function modelText(value: ModelChoice | null, providers: ProviderOption[]): string {
  if (!value) return 'no model'
  const p = providers.find((x) => x.id === value.providerId)
  return p ? `${value.model} on ${p.label}` : value.model
}

function resetHint<T>(inherited: SettingValue, format: (v: T) => string): string {
  const where = settingSourceWhere(inherited.source, inherited.sourceName)
  return `${format(inherited.value as T)} (${where})`
}

export function ReviewSettingsForm({
  data,
  target,
  title,
  description,
}: {
  data: ScopeSettings
  target: SettingsTarget
  title: ReactNode
  description: ReactNode
}) {
  const s = useSettingsSave(target)
  const { scope, settings, canEdit } = data
  const disabled = !canEdit

  const triggerValue = (s.pendingValue('triggerMode') ?? settings.triggerMode.value) as TriggerMode
  const boolValue = (key: BoolKey) => {
    const p = s.pendingValue(key)
    return p === undefined || p === null ? settings[key].value : p
  }

  const boolRow = (key: BoolKey) => {
    const state = settings[key]
    const value = boolValue(key)
    const copy = BOOL_COPY[key]
    return (
      <SettingRow
        key={key}
        htmlFor={`setting-${key}`}
        label={copy.label}
        description={<InlineCode text={value ? copy.on : copy.off} />}
        scope={scope}
        source={state.source}
        sourceName={state.sourceName}
        resetTo={resetHint<boolean>(state.inherited, onOff)}
        onReset={() => s.save(key, null)}
        saving={s.isSaving(key)}
        saved={s.isSaved(key)}
        disabled={disabled}
        layout="inline"
      >
        <Switch
          id={`setting-${key}`}
          checked={value}
          onCheckedChange={(v) => s.save(key, v)}
          disabled={disabled}
          aria-describedby={undefined}
        />
      </SettingRow>
    )
  }

  return (
    // Org and repo settings sit in a wide layout (their tabs share it with tables); keep the form at
    // the same reading measure as the team's settings page.
    <Section title={title} description={description} className="max-w-176">
      {disabled ? <ViewOnlyNote>Only team admins can change these settings.</ViewOnlyNote> : null}

      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-2" id="model">
          <SettingsList>
            <ModelSettingRow data={data} save={s} />
          </SettingsList>
        </div>

        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium text-muted-foreground">When squash reviews</h3>
          <SettingsList>
            <SettingRow
              htmlFor="setting-triggerMode"
              label={SETTING_LABELS.triggerMode.label}
              description={<InlineCode text={triggerConsequence(triggerValue, data.largePrsOnRequest)} />}
              scope={scope}
              source={settings.triggerMode.source}
              sourceName={settings.triggerMode.sourceName}
              resetTo={resetHint<TriggerMode>(settings.triggerMode.inherited, (v) => TRIGGER_MODE_LABELS[v].label)}
              onReset={() => s.save('triggerMode', null)}
              saving={s.isSaving('triggerMode')}
              saved={s.isSaved('triggerMode')}
              disabled={disabled}
            >
              <Select
                value={triggerValue}
                onValueChange={(v) => s.save('triggerMode', v as TriggerMode)}
                disabled={disabled}
              >
                <SelectTrigger id="setting-triggerMode" className="w-full sm:w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectGroup>
                    {TRIGGER_MODES.map((m) => (
                      <SelectItem key={m} value={m}>
                        {TRIGGER_MODE_LABELS[m].label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </SettingRow>
            {boolRow('reviewDrafts')}
            {boolRow('incremental')}
          </SettingsList>
        </div>

        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium text-muted-foreground">What squash posts</h3>
          <SettingsList>
            {boolRow('prSummary')}
            {boolRow('riskScore')}
            {boolRow('learnRules')}
          </SettingsList>
        </div>
      </div>
    </Section>
  )
}

/** The `model` setting as a row: provider + model picker, inheritance, and the "can't review" warnings. */
export function ModelSettingRow({
  data,
  save,
  initialProviderId,
  autoOpen,
  label = SETTING_LABELS.model.label,
  onAddProvider,
}: {
  data: ScopeSettings
  save: ReturnType<typeof useSettingsSave>
  initialProviderId?: string | null
  autoOpen?: boolean
  label?: ReactNode
  /** On the Models page: open the add-provider dialog instead of linking to it. */
  onAddProvider?: () => void
}) {
  const { scope, settings, providers, canEdit, team } = data
  const state = settings.model
  const pending = save.pendingValue('model')
  const value: ModelChoice | null = pending === undefined ? state.value : pending
  const current = value ? providers.find((p) => p.id === value.providerId) : null

  const description =
    scope === 'team'
      ? 'Used for every review, unless an organisation or repository picks its own.'
      : scope === 'org'
        ? 'Used for reviews in this organisation, unless a repository picks its own.'
        : 'Used for reviews of this repository.'

  let footer: ReactNode = null
  if (state.orphanedModel) {
    footer = (
      <Alert variant="destructive">
        <CircleSlashIcon />
        <AlertTitle>squash can’t review here</AlertTitle>
        <AlertDescription>
          <p>
            {state.overridden
              ? 'This setting'
              : state.source === 'team'
                ? 'The team default'
                : `The setting on ${state.sourceName ?? 'the organisation'}`}{' '}
            picks <span className="font-mono">{state.orphanedModel}</span>, but its provider was removed, so reviews are
            skipped.{' '}
            {canEdit ? (
              state.overridden && state.inherited.value ? (
                <>
                  Choose another model, or reset to inherit{' '}
                  <span className="font-mono">{(state.inherited.value as ModelChoice).model}</span>.
                </>
              ) : (
                'Choose another model.'
              )
            ) : (
              'Ask a team admin to choose another model.'
            )}
          </p>
        </AlertDescription>
      </Alert>
    )
  } else if (!state.value && !(onAddProvider && providers.length === 0)) {
    // (On the Models page of a team with no providers yet, the empty Providers list below says
    // what to do; a red "can't review" on a brand-new team reads like something already broke.)
    footer = (
      <Alert variant="destructive">
        <TriangleAlertIcon />
        <AlertTitle>No model selected, so squash can’t review</AlertTitle>
        <AlertDescription>
          {scope === 'team'
            ? 'Pull requests are skipped in every repository that doesn’t choose its own model. '
            : 'Pull requests here are skipped until a model is chosen here or for the team. '}
          {canEdit
            ? providers.length
              ? 'Choose a provider and model above.'
              : 'Add a provider first.'
            : 'Ask a team admin to choose one.'}
        </AlertDescription>
      </Alert>
    )
  }

  return (
    <SettingRow
      htmlFor="setting-model"
      label={label}
      description={
        current?.lastTestOk === false ? (
          <>
            {description}{' '}
            <span className="text-foreground">
              {current.label}’s last connection test failed; check it on the Models page.
            </span>
          </>
        ) : (
          description
        )
      }
      scope={scope}
      source={state.source}
      sourceName={state.sourceName}
      resetTo={resetHint<ModelChoice | null>(state.inherited, (v) => modelText(v, providers))}
      // At team level "reset" would mean "no model": squash would stop reviewing. Not a one-click action.
      onReset={scope === 'team' ? undefined : () => save.save('model', null)}
      saving={save.isSaving('model')}
      saved={save.isSaved('model')}
      disabled={!canEdit}
      layout="stacked"
      footer={footer}
    >
      {providers.length === 0 && onAddProvider ? (
        <p className="w-full rounded-md border border-dashed px-3 py-3 text-muted-foreground">
          {canEdit
            ? 'Add a provider below, then pick the model squash should use here.'
            : 'This team has no model provider yet.'}
        </p>
      ) : providers.length === 0 ? (
        <div className="flex w-full flex-col items-start gap-3 rounded-md border border-dashed px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-muted-foreground">This team has no model provider yet.</p>
          <Button asChild size="sm" variant={canEdit ? 'default' : 'outline'}>
            <Link to="/t/$teamSlug/settings/models" params={{ teamSlug: team.slug }}>
              {canEdit ? <PlusIcon data-icon="inline-start" /> : null}
              {canEdit ? 'Add provider' : 'See models'}
            </Link>
          </Button>
        </div>
      ) : (
        <ModelPicker
          id="setting-model"
          teamSlug={team.slug}
          providers={providers}
          value={value}
          onChange={(choice) => save.save('model', choice)}
          disabled={!canEdit}
          initialProviderId={initialProviderId}
          autoOpen={autoOpen}
        />
      )}
    </SettingRow>
  )
}

export type { ReviewSettings }
