import { LightbulbIcon, TrashIcon, TriangleAlertIcon } from 'lucide-react'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { RelativeTime } from '@/components/relative-time'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ViewOnlyNote } from '@/components/view-only'
import { useAction } from '@/hooks/use-action'
import { errorMessage } from '@/lib/errors'
import { formatNumber } from '@/lib/format'
import { checkGlobs } from '@/lib/globs'
import { MAX_RULE_CHARS } from '@/lib/rule-limits'
import { cn } from '@/lib/utils'
import { acceptSuggestion, createRule, deleteRule, setRuleEnabled, updateRule } from '@/server/fns/rules'
import type { RuleView } from '@/server/rules/service'
import { GlobChips, isNoisy, RuleContent, RuleOrigin, RulePerformance, RuleScope } from './rule-bits'
import { ScopePicker, type ScopeValue, TEAM_SCOPE } from './scope-picker'

const NAME_MAX = 80
const CONTENT_MAX = MAX_RULE_CHARS

export const EXAMPLE_RULE = {
  name: 'Money is integer cents',
  content: `Amounts of money are integers in minor units (cents).

Flag arithmetic on prices, totals or balances that goes through floats:
\`parseFloat\`, \`toFixed\`, \`Number(price) * 1.2\` and the like.

Why: float rounding errors end up on invoices and are painful to reconcile.`,
}

export type RuleSheetState =
  | { mode: 'create'; scope?: ScopeValue; lockScope?: boolean }
  | { mode: 'edit'; rule: RuleView }
  | { mode: 'accept'; rule: RuleView }
  | { mode: 'view'; rule: RuleView }

function scopeOf(rule: RuleView): ScopeValue {
  return rule.scope === 'team' ? TEAM_SCOPE : { scope: rule.scope, scopeId: rule.scopeId, label: rule.scopeLabel }
}

/** Map "field: message" errors from the rules service onto a form field. */
function fieldError(message: string): { field: 'name' | 'content' | 'pathGlobs' | 'scope' | null; text: string } {
  const m = /^(name|content|pathGlobs): (.*)$/s.exec(message)
  if (m) return { field: m[1] as 'name' | 'content' | 'pathGlobs', text: m[2] ?? message }
  if (/organisation|organization|repository|scope/i.test(message)) return { field: 'scope', text: message }
  return { field: null, text: message }
}

/**
 * The rule sheet: write a new rule, edit one, review-and-accept a suggestion, or (for members)
 * read a rule. Pass `state = null` to close.
 */
export function RuleSheet({
  teamSlug,
  state,
  onClose,
}: {
  teamSlug: string
  state: RuleSheetState | null
  onClose: () => void
}) {
  // Keep the last state while the close animation runs.
  const [shown, setShown] = useState(state)
  useEffect(() => {
    if (state) setShown(state)
  }, [state])
  return (
    <Sheet open={state !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        {shown ? (
          shown.mode === 'view' ? (
            <RuleDetails teamSlug={teamSlug} rule={shown.rule} />
          ) : (
            <RuleForm
              key={shown.mode === 'create' ? `new-${shown.scope?.scopeId ?? 'team'}` : shown.rule.id}
              teamSlug={teamSlug}
              state={shown}
              onDone={onClose}
            />
          )
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function SheetBody({ children }: { children: ReactNode }) {
  return <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 sm:px-6">{children}</div>
}

function Header({ title, description }: { title: ReactNode; description?: ReactNode }) {
  return (
    <SheetHeader className="gap-1 px-4 pt-5 pb-4 pr-12 sm:px-6">
      <SheetTitle className="text-heading">{title}</SheetTitle>
      {description ? <SheetDescription className="text-pretty">{description}</SheetDescription> : null}
    </SheetHeader>
  )
}

function RuleForm({
  teamSlug,
  state,
  onDone,
}: {
  teamSlug: string
  state: Exclude<RuleSheetState, { mode: 'view' }>
  onDone: () => void
}) {
  const rule = state.mode === 'create' ? null : state.rule
  const ids = { name: useId(), content: useId(), scope: useId(), globs: useId(), on: useId() }
  const [name, setName] = useState(rule?.name ?? '')
  const [content, setContent] = useState(rule?.content ?? '')
  const [scope, setScope] = useState<ScopeValue>(
    rule ? scopeOf(rule) : state.mode === 'create' && state.scope ? state.scope : TEAM_SCOPE,
  )
  const [globText, setGlobText] = useState(rule?.pathGlobs.join('\n') ?? '')
  const [submitted, setSubmitted] = useState(false)
  const [showExample, setShowExample] = useState(false)
  const [serverError, setServerError] = useState<ReturnType<typeof fieldError> | null>(null)

  const globs = checkGlobs(globText)
  const nameError = !name.trim()
    ? 'Give the rule a name.'
    : name.trim().length > NAME_MAX
      ? `Use at most ${NAME_MAX} characters.`
      : null
  const contentError = !content.trim()
    ? 'Write the rule.'
    : content.trim().length > CONTENT_MAX
      ? `Use at most ${formatNumber(CONTENT_MAX)} characters.`
      : null
  const errors = {
    name: (submitted && nameError) || (serverError?.field === 'name' ? serverError.text : null),
    content: (submitted && contentError) || (serverError?.field === 'content' ? serverError.text : null),
    pathGlobs: globs.error ?? (serverError?.field === 'pathGlobs' ? serverError.text : null),
    scope: serverError?.field === 'scope' ? serverError.text : null,
  }

  const onError = (e: unknown) => setServerError(fieldError(errorMessage(e)))
  const create = useAction(createRule, { success: 'Rule created', onSuccess: onDone, onError })
  const update = useAction(updateRule, { success: 'Rule saved', onSuccess: onDone, onError })
  const accept = useAction(acceptSuggestion, { success: 'Suggestion accepted', onSuccess: onDone, onError })
  const pending = create.pending || update.pending || accept.pending

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSubmitted(true)
    setServerError(null)
    if (nameError || contentError || globs.error) return
    const fields = {
      name: name.trim(),
      content: content.trim(),
      pathGlobs: globs.globs,
      scope: scope.scope,
      scopeId: scope.scopeId,
    }
    if (state.mode === 'create') await create.run({ data: { teamSlug, ...fields } })
    else if (state.mode === 'edit') await update.run({ data: { teamSlug, ruleId: state.rule.id, ...fields } })
    else await accept.run({ data: { teamSlug, ruleId: state.rule.id, edits: fields } })
  }

  const title = state.mode === 'create' ? 'New rule' : state.mode === 'edit' ? 'Edit rule' : 'Edit and accept'
  const description =
    state.mode === 'accept'
      ? 'Adjust the suggestion before it starts guiding reviews. Nothing changes until you accept.'
      : 'Rules tell squash what matters in your code. They are added to every review they apply to.'
  const submitLabel = state.mode === 'create' ? 'Create rule' : state.mode === 'edit' ? 'Save rule' : 'Accept rule'
  const lockScope = state.mode === 'create' && state.lockScope

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col" noValidate>
      <Header title={title} description={description} />
      <SheetBody>
        <FieldGroup className="gap-6">
          {state.mode === 'edit' ? <EnabledRow teamSlug={teamSlug} rule={state.rule} id={ids.on} /> : null}
          {state.mode === 'accept' && state.rule.evidence?.warnings?.length ? (
            <Warnings warnings={state.rule.evidence.warnings} />
          ) : null}

          <Field data-invalid={!!errors.name || undefined}>
            <FieldLabel htmlFor={ids.name}>Name</FieldLabel>
            <Input
              id={ids.name}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="A short, specific title"
              maxLength={NAME_MAX + 20}
              aria-invalid={!!errors.name || undefined}
              autoComplete="off"
            />
            {errors.name ? <FieldError>{errors.name}</FieldError> : null}
          </Field>

          <Field data-invalid={!!errors.content || undefined}>
            <div className="flex items-end justify-between gap-3">
              <FieldLabel htmlFor={ids.content}>Rule</FieldLabel>
              <span
                className={cn(
                  'num font-mono text-xs text-muted-foreground',
                  content.length > CONTENT_MAX && 'text-destructive',
                )}
              >
                {content.length > 500 ? `${formatNumber(content.length)} / ${formatNumber(CONTENT_MAX)}` : 'Markdown'}
              </span>
            </div>
            <FieldDescription>
              Say what to flag, how to recognise it in a diff, and why it matters. One concern per rule: specific rules
              get fixed, vague ones get dismissed.{' '}
              <button
                type="button"
                className="font-medium text-foreground underline underline-offset-2"
                aria-expanded={showExample}
                onClick={() => setShowExample((v) => !v)}
              >
                {showExample ? 'Hide the example' : 'See an example'}
              </button>
            </FieldDescription>
            {showExample ? (
              <div className="flex flex-col gap-2 rounded-lg border border-dashed bg-muted/30 p-3">
                <p className="font-medium">{EXAMPLE_RULE.name}</p>
                <RuleContent content={EXAMPLE_RULE.content} className="text-muted-foreground" />
                {state.mode === 'create' && !content.trim() ? (
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        if (!name.trim()) setName(EXAMPLE_RULE.name)
                        setContent(EXAMPLE_RULE.content)
                        setShowExample(false)
                      }}
                    >
                      <LightbulbIcon data-icon="inline-start" />
                      Start from this example
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            <Textarea
              id={ids.content}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              aria-invalid={!!errors.content || undefined}
              spellCheck
              placeholder="Flag … because …"
              className="field-sizing-fixed min-h-64 resize-y font-mono text-[0.8125rem] leading-5 md:text-[0.8125rem]"
            />
            {errors.content ? <FieldError>{errors.content}</FieldError> : null}
          </Field>

          <Field data-invalid={!!errors.scope || undefined}>
            <FieldLabel htmlFor={ids.scope}>Applies to</FieldLabel>
            <ScopePicker
              id={ids.scope}
              teamSlug={teamSlug}
              value={scope}
              onChange={(v) => {
                setScope(v)
                if (serverError?.field === 'scope') setServerError(null)
              }}
              disabled={lockScope}
              invalid={!!errors.scope}
            />
            <FieldDescription>
              {scope.scope === 'team'
                ? 'Every repository the team reviews.'
                : scope.scope === 'org'
                  ? `Every repository in ${scope.label}.`
                  : `Only ${scope.label}.`}{' '}
              Team rules come first in a review, then organisation rules, then repository rules.
            </FieldDescription>
            {errors.scope ? <FieldError>{errors.scope}</FieldError> : null}
          </Field>

          <Field data-invalid={!!errors.pathGlobs || undefined}>
            <FieldLabel htmlFor={ids.globs}>
              Paths <span className="font-normal text-muted-foreground">(optional)</span>
            </FieldLabel>
            <FieldDescription>
              One glob per line. The rule applies when a pull request changes a matching file; leave empty for every
              change.
            </FieldDescription>
            <Textarea
              id={ids.globs}
              value={globText}
              onChange={(e) => setGlobText(e.target.value)}
              aria-invalid={!!errors.pathGlobs || undefined}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={'src/billing/**\n*.sql'}
              rows={3}
              className="min-h-20 font-mono text-[0.8125rem] leading-5 md:text-[0.8125rem]"
            />
            {globs.checks.length ? (
              <ul className="flex flex-col gap-1 text-xs">
                {globs.checks.map((c) => (
                  <li key={c.glob} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <code className="font-mono">{c.glob}</code>
                    {c.problem ? (
                      <span className="text-destructive">{c.problem}</span>
                    ) : (
                      <span className="text-muted-foreground">{c.hint}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            {errors.pathGlobs && !globs.checks.some((c) => c.problem) ? (
              <FieldError>{errors.pathGlobs}</FieldError>
            ) : null}
          </Field>

          {serverError && serverError.field === null ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertDescription>{serverError.text}</AlertDescription>
            </Alert>
          ) : null}

          {rule && state.mode === 'edit' ? <RuleFacts rule={rule} /> : null}
        </FieldGroup>
      </SheetBody>
      <SheetFooter className="flex-row flex-wrap items-center gap-2 border-t px-4 py-3 sm:px-6">
        {state.mode === 'edit' ? <DeleteRuleButton teamSlug={teamSlug} rule={state.rule} onDeleted={onDone} /> : null}
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? <Spinner data-icon="inline-start" /> : null}
            {submitLabel}
          </Button>
        </div>
      </SheetFooter>
    </form>
  )
}

function EnabledRow({ teamSlug, rule, id }: { teamSlug: string; rule: RuleView; id: string }) {
  const toggle = useAction(setRuleEnabled, {
    success: (r) => (r.status === 'active' ? `“${r.name}” turned on` : `“${r.name}” turned off`),
  })
  const [on, setOn] = useState(rule.status === 'active')
  return (
    <Field orientation="horizontal" className="rounded-lg border bg-muted/30 p-3">
      <FieldContent>
        <FieldLabel htmlFor={id}>
          <FieldTitle>{on ? 'On' : 'Off'}</FieldTitle>
        </FieldLabel>
        <FieldDescription>
          {on ? 'squash applies this rule in reviews.' : 'Kept, but squash ignores it in reviews.'}
        </FieldDescription>
      </FieldContent>
      <Switch
        id={id}
        checked={on}
        disabled={toggle.pending}
        onCheckedChange={async (v) => {
          setOn(v)
          const r = await toggle.run({ data: { teamSlug, ruleId: rule.id, enabled: v } })
          if (!r) setOn(!v)
        }}
      />
    </Field>
  )
}

export function DeleteRuleButton({
  teamSlug,
  rule,
  onDeleted,
  label = 'Delete',
}: {
  teamSlug: string
  rule: RuleView
  onDeleted?: () => void
  label?: string
}) {
  const remove = useAction(deleteRule, { success: 'Rule deleted', onSuccess: onDeleted })
  const forgetting = rule.status === 'dismissed'
  return (
    <ConfirmDialog
      trigger={
        <Button type="button" variant="ghost" className="text-destructive hover:text-destructive">
          <TrashIcon data-icon="inline-start" />
          {label}
        </Button>
      }
      title={`Delete “${rule.name}”?`}
      description={
        forgetting
          ? 'squash forgets that you dismissed it, so learning may suggest it again.'
          : rule.stats.findings > 0
            ? `It stops guiding reviews. The ${formatNumber(rule.stats.findings)} findings it produced stay, without the link to this rule. To pause it instead, turn it off.`
            : 'It stops guiding reviews. To pause it instead, turn it off.'
      }
      confirmLabel="Delete rule"
      onConfirm={async () => {
        const r = await remove.run({ data: { teamSlug, ruleId: rule.id } })
        if (!r) throw new Error('The rule was not deleted.')
      }}
    />
  )
}

export function Warnings({ warnings, className }: { warnings: string[]; className?: string }) {
  return (
    <Alert className={cn('border-warning/50', className)}>
      <TriangleAlertIcon className="text-warning" />
      <AlertTitle>Check before accepting</AlertTitle>
      <AlertDescription>
        {warnings.length === 1 ? (
          <p className="whitespace-pre-line">{warnings[0]}</p>
        ) : (
          <ul className="list-disc pl-4">
            {warnings.map((w) => (
              <li key={w} className="whitespace-pre-line">
                {w}
              </li>
            ))}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  )
}

/** Origin, dates and performance under a rule. */
function RuleFacts({ rule }: { rule: RuleView }) {
  return (
    <div className="flex flex-col gap-3 border-t pt-5">
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
        <dt className="text-muted-foreground">Origin</dt>
        <dd className="min-w-0">
          <RuleOrigin rule={rule} detailed />
        </dd>
        <dt className="text-muted-foreground">Added</dt>
        <dd>
          <RelativeTime date={rule.createdAt} />
          {rule.updatedAt.getTime() - rule.createdAt.getTime() > 60_000 ? (
            <span className="text-muted-foreground">
              {' '}
              · edited <RelativeTime date={rule.updatedAt} />
            </span>
          ) : null}
        </dd>
        <dt className="text-muted-foreground">Findings</dt>
        <dd>
          <RulePerformance stats={rule.stats} />
        </dd>
      </dl>
      {isNoisy(rule.stats) ? (
        <p className="text-pretty text-muted-foreground">
          Most findings from this rule were dismissed as wrong. Make it more specific, narrow it with paths, or turn it
          off.
        </p>
      ) : null}
    </div>
  )
}

/** Read-only view of a rule for members. */
function RuleDetails({ teamSlug, rule }: { teamSlug: string; rule: RuleView }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header
        title={rule.name}
        description={rule.status === 'disabled' ? 'Off: squash ignores this rule in reviews.' : undefined}
      />
      <SheetBody>
        <div className="flex flex-col gap-5">
          <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
            <dt className="text-muted-foreground">Applies to</dt>
            <dd className="flex min-w-0 flex-col gap-1.5">
              <RuleScope rule={rule} teamSlug={teamSlug} />
              <GlobChips globs={rule.pathGlobs} max={20} />
            </dd>
            <dt className="text-muted-foreground">Origin</dt>
            <dd className="min-w-0">
              <RuleOrigin rule={rule} detailed />
            </dd>
            <dt className="text-muted-foreground">Findings</dt>
            <dd>
              <RulePerformance stats={rule.stats} />
            </dd>
          </dl>
          <div className="rounded-lg border bg-muted/30 p-3">
            <RuleContent content={rule.content} />
          </div>
          <ViewOnlyNote>Only team admins can change rules.</ViewOnlyNote>
        </div>
      </SheetBody>
    </div>
  )
}
