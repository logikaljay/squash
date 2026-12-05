import { CheckIcon, CornerDownRightIcon, RotateCcwIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { type SettingSource, type SettingsScope, settingSourceText } from '@/lib/settings'
import { cn } from '@/lib/utils'

// The settings layering UI (architecture §5), shared by team, org and repo settings pages.
//
//   <SettingsList>
//     <SettingRow
//       label="Review draft PRs" description={…} htmlFor="reviewDrafts" layout="inline"
//       scope="repo" source={s.reviewDrafts.source} sourceName={s.reviewDrafts.sourceName}
//       resetTo="Off (acme-labs)" onReset={() => save('reviewDrafts', null)}
//       saving={isSaving('reviewDrafts')} saved={isSaved('reviewDrafts')} disabled={!can('admin')}
//     >
//       <Switch id="reviewDrafts" checked={…} onCheckedChange={…} />
//     </SettingRow>
//   </SettingsList>

/**
 * Where a value comes from when that is not the scope being edited: "Inherited from acme-labs",
 * "squash default". Renders nothing for a value set at this scope, or on team settings.
 */
export function SourceTag({
  scope,
  source,
  sourceName,
  className,
}: {
  scope: SettingsScope
  source: SettingSource
  /** The org/repo (or team) that sets an inherited value (`resolved[key].sourceName`). */
  sourceName?: string | null
  className?: string
}) {
  const text = settingSourceText(scope, source, sourceName)
  if (text === null) return null
  // An org or repo name is an identifier: mono, like everywhere else.
  const named = (source === 'org' || source === 'repo') && sourceName
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground', className)}>
      <CornerDownRightIcon aria-hidden className="size-3 shrink-0" />
      {named ? (
        <span className="min-w-0 truncate">
          Inherited from <span className="font-mono">{sourceName}</span>
        </span>
      ) : (
        text
      )}
    </span>
  )
}

/**
 * How the control sits beside the text.
 * - `responsive` (default): beside it from `sm`, under it on phones (selects, inputs).
 * - `inline`: always beside it, top-aligned (switches and other small controls).
 * - `stacked`: always under it, full width (wide controls such as the model picker).
 */
export type SettingRowLayout = 'responsive' | 'inline' | 'stacked'

/** One setting: label + description, the control, provenance + Reset + "Saved" underneath. */
export function SettingRow({
  label,
  description,
  htmlFor,
  scope,
  source,
  sourceName,
  resetTo,
  onReset,
  saving = false,
  saved = false,
  disabled = false,
  layout = 'responsive',
  footer,
  children,
  className,
}: {
  label: ReactNode
  description?: ReactNode
  /** id of the control, so clicking the label focuses it. */
  htmlFor?: string
  /** The level this page edits. */
  scope: SettingsScope
  /** Where the current value comes from (`resolved[key].source`). */
  source: SettingSource
  /** Who sets an inherited value (`resolved[key].sourceName`): "Inherited from acme-labs". */
  sourceName?: string | null
  /** What Reset gives, e.g. "Every push (team)". Shown in the Reset tooltip. */
  resetTo?: ReactNode
  /** Clear this scope's override. Only offered when the value is set at this scope. */
  onReset?: () => void
  /** A save (or reset) of this setting is in flight: shows "Saving", disables Reset. */
  saving?: boolean
  /** Briefly true after a save: shows "Saved". */
  saved?: boolean
  /** The viewer cannot edit (e.g. a member); hides Reset. Disable the control yourself. */
  disabled?: boolean
  layout?: SettingRowLayout
  /** Full-width content under the row (warnings). */
  footer?: ReactNode
  children: ReactNode
  className?: string
}) {
  const overridden = source === scope
  const canReset = overridden && onReset && !disabled
  const hasSource = settingSourceText(scope, source, sourceName) !== null
  return (
    <div
      data-overridden={overridden || undefined}
      className={cn(
        'relative grid gap-x-6 gap-y-3 px-4 py-4',
        layout === 'responsive' && 'sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center',
        layout === 'inline' && 'grid-cols-[minmax(0,1fr)_auto] items-start sm:items-center',
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5">
          <label htmlFor={htmlFor} className="font-medium">
            {label}
          </label>
          <span aria-live="polite" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            {saving ? (
              <>
                <Spinner className="size-3" /> Saving
              </>
            ) : saved ? (
              <span className="inline-flex items-center gap-1 animate-in fade-in-0">
                <CheckIcon aria-hidden className="size-3 text-success" /> Saved
              </span>
            ) : null}
          </span>
        </div>
        {description ? <div className="text-pretty text-muted-foreground">{description}</div> : null}
        {hasSource || canReset ? (
          <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
            <SourceTag scope={scope} source={source} sourceName={sourceName} />
            {canReset ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    // Alone on its line when nothing is inherited: pull it back so its icon lines up with the text.
                    className="-my-1 text-muted-foreground first:-ml-2"
                    // Every row has a Reset; say which one to screen readers and voice control.
                    aria-label={typeof label === 'string' ? `Reset: ${label}` : undefined}
                    onClick={onReset}
                    disabled={saving}
                  >
                    <RotateCcwIcon data-icon="inline-start" />
                    Reset
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {scope === 'team' ? 'Back to the squash default' : 'Remove this override'}
                  {resetTo != null ? <> · {resetTo}</> : null}
                </TooltipContent>
              </Tooltip>
            ) : null}
          </div>
        ) : null}
      </div>
      <div
        className={cn(
          'flex min-w-0 items-center',
          layout === 'responsive' && 'sm:justify-end',
          layout === 'inline' && 'justify-end pt-0.5 sm:pt-0',
        )}
      >
        {children}
      </div>
      {footer ? <div className="col-span-full min-w-0">{footer}</div> : null}
    </div>
  )
}

/** Frame for a group of SettingRows. Put a Section around it for a title. */
export function SettingsList({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('divide-y overflow-hidden rounded-lg border bg-card', className)}>{children}</div>
}
