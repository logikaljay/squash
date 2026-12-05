import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleXIcon,
  InfoIcon,
  KeyRoundIcon,
  PlugIcon,
  UserIcon,
} from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react'
import { InlineCode } from '@/components/inline-code'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useAction } from '@/hooks/use-action'
import { errorMessage } from '@/lib/errors'
import { type CredentialField, PROVIDERS, type ProviderKind, type ProviderKindInfo } from '@/lib/providers'
import { cn } from '@/lib/utils'
import { createProvider, testProvider, testProviderCredentials, updateProvider } from '@/server/fns/providers'
import type { ProviderSummary } from '@/server/providers/service'

// Add or edit an inference provider. Credentials are write-only: editing shows empty fields and
// only replaces what the admin types. "Test connection" checks the values in the form before
// anything is saved.

const GROUPS: Array<{ auth: ProviderKindInfo['auth']; title: string; icon: typeof KeyRoundIcon }> = [
  { auth: 'api_key', title: 'API key, billed per token', icon: KeyRoundIcon },
  { auth: 'subscription', title: 'Your own subscription', icon: UserIcon },
  { auth: 'none', title: 'Development', icon: PlugIcon },
]

/** Where a subscription token comes from, step by step, and the honest caveat. */
const SUBSCRIPTION_GUIDE: Partial<Record<ProviderKind, { steps: string[]; vendor: string }>> = {
  claude_code: {
    vendor: 'Anthropic',
    steps: [
      'On a computer with Claude Code, run `claude setup-token` in a terminal.',
      'Approve in the browser. It prints a token starting with `sk-ant-oat01-` that lasts a year.',
      'Paste the token below. The squash server needs the `claude` CLI installed to use it.',
    ],
  },
  codex: {
    vendor: 'OpenAI',
    steps: [
      'Install the Codex CLI, run `codex login` and choose “Sign in with ChatGPT”.',
      'Open `~/.codex/auth.json` and copy everything in it.',
      'Paste it below. squash refreshes this login from now on, so sign in again on your computer instead of reusing that file. The squash server needs the `codex` CLI installed.',
    ],
  },
}

type TestState = { ok: boolean; error: string | null } | null

function splitFieldError(message: string): { field: string | null; text: string } {
  const m = /^(label|baseUrl|credentials|apiKey|oauthToken|authJson)(?:\.\w+)?: (.*)$/s.exec(message)
  if (!m) return { field: null, text: message }
  return { field: m[1] === 'credentials' ? 'credentials' : (m[1] as string), text: m[2] as string }
}

export function ProviderDialog({
  teamSlug,
  open,
  onOpenChange,
  availableKinds,
  provider,
  onCreated,
}: {
  teamSlug: string
  open: boolean
  onOpenChange: (open: boolean) => void
  availableKinds: ProviderKind[]
  /** Edit this provider; omit to add one. */
  provider?: ProviderSummary | null
  onCreated?: (provider: ProviderSummary) => void
}) {
  const editing = !!provider
  const [kind, setKind] = useState<ProviderKind | null>(provider?.kind ?? null)
  const [label, setLabel] = useState(provider?.label ?? '')
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? '')
  const [creds, setCreds] = useState<Record<string, string>>({})
  const [test, setTest] = useState<TestState>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | null>(null)

  // Fresh form every time it opens.
  useEffect(() => {
    if (!open) return
    setKind(provider?.kind ?? null)
    setLabel(provider?.label ?? '')
    setBaseUrl(provider?.baseUrl ?? '')
    setCreds({})
    setTest(null)
    setErrors({})
    setFormError(null)
  }, [open, provider])

  const info = kind ? PROVIDERS[kind] : null
  const credsEntered = Object.values(creds).some((v) => v.trim())
  const baseUrlChanged = editing && (baseUrl.trim() || null) !== (provider?.baseUrl ?? null)

  const showServerError = (e: unknown) => {
    const { field, text } = splitFieldError(errorMessage(e))
    if (field === 'credentials' && info?.credentialFields[0]) setErrors({ [info.credentialFields[0].key]: text })
    else if (field) setErrors({ [field]: text })
    else setFormError(text)
  }

  const recordTest = useAction(testProvider, { invalidate: true, onError: () => {} })
  const create = useAction(createProvider, { success: 'Provider added', onError: showServerError })
  const update = useAction(updateProvider, { success: 'Provider saved', onError: showServerError })
  const testUnsaved = useAction(testProviderCredentials, { invalidate: false, onError: showServerError })
  const testSaved = useAction(testProvider, { onError: showServerError })
  const testing = testUnsaved.pending || testSaved.pending
  const saving = create.pending || update.pending

  function chooseKind(k: ProviderKind) {
    setKind(k)
    if (!label.trim() || Object.values(PROVIDERS).some((p) => p.label === label)) setLabel(PROVIDERS[k].label)
    setTest(null)
    setErrors({})
    setFormError(null)
  }

  function credentialPayload(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const f of info?.credentialFields ?? []) {
      const v = creds[f.key]?.trim()
      if (v) out[f.key] = v
    }
    return out
  }

  /** Client-side checks with the same rules the server applies. */
  function validate(forSave: boolean): boolean {
    if (!info) return false
    const next: Record<string, string> = {}
    if (forSave && !label.trim()) next.label = 'Give the provider a name.'
    if (info.baseUrl === 'required' && !baseUrl.trim()) next.baseUrl = 'Enter the base URL.'
    const needCreds = !editing || credsEntered
    if (needCreds) {
      for (const f of info.credentialFields) {
        if (f.required && !creds[f.key]?.trim()) next[f.key] = `Enter the ${f.label.toLowerCase()}.`
      }
    }
    setErrors(next)
    setFormError(null)
    return Object.keys(next).length === 0
  }

  async function runTest() {
    if (!info || !kind || !validate(false)) return
    setTest(null)
    if (editing && provider && !credsEntered && !baseUrlChanged) {
      const r = await testSaved.run({ data: { teamSlug, providerId: provider.id } })
      if (r) setTest({ ok: r.ok, error: r.error })
      return
    }
    const r = await testUnsaved.run({
      data: { teamSlug, kind, credentials: credentialPayload(), baseUrl: baseUrl.trim() || null },
    })
    if (r) setTest({ ok: r.ok, error: r.error })
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!info || !kind || !validate(true)) return
    if (editing && provider) {
      const r = await update.run({
        data: {
          teamSlug,
          providerId: provider.id,
          label: label.trim(),
          ...(credsEntered ? { credentials: credentialPayload() } : {}),
          ...(info.baseUrl !== 'hidden' ? { baseUrl: baseUrl.trim() || null } : {}),
        },
      })
      if (!r) return
      onOpenChange(false)
      if ((credsEntered || baseUrlChanged) && info.auth !== 'subscription') {
        void recordTest.run({ data: { teamSlug, providerId: r.id } })
      }
      return
    }
    const r = await create.run({
      data: { teamSlug, kind, label: label.trim(), credentials: credentialPayload(), baseUrl: baseUrl.trim() || null },
    })
    if (!r) return
    onOpenChange(false)
    onCreated?.(r)
    // API checks are free, so record a first test for the list. Subscription tests spend quota:
    // those wait for the admin to press Test.
    if (info.auth !== 'subscription') void recordTest.run({ data: { teamSlug, providerId: r.id } })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !saving && onOpenChange(v)}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        {!info ? (
          <>
            <DialogHeader>
              <DialogTitle>Add provider</DialogTitle>
              <DialogDescription>Where squash should send reviews. You can add more than one.</DialogDescription>
            </DialogHeader>
            <KindChooser kinds={availableKinds} onChoose={chooseKind} />
          </>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
            <DialogHeader>
              {!editing ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="-ml-2 w-fit text-muted-foreground"
                  onClick={() => setKind(null)}
                >
                  <ArrowLeftIcon data-icon="inline-start" />
                  All providers
                </Button>
              ) : null}
              <DialogTitle>{editing ? `Edit ${provider?.label}` : `Add ${info.label}`}</DialogTitle>
              <DialogDescription>
                <InlineCode text={info.description} />
              </DialogDescription>
            </DialogHeader>

            {SUBSCRIPTION_GUIDE[info.kind] ? <SubscriptionGuide kind={info.kind} /> : null}

            <FieldGroup className="gap-4">
              <TextField
                label="Name"
                value={label}
                onChange={setLabel}
                error={errors.label}
                description="How this provider appears in model pickers."
                maxLength={60}
              />
              {info.baseUrl !== 'hidden' ? (
                <TextField
                  label="Base URL"
                  value={baseUrl}
                  onChange={(v) => {
                    setBaseUrl(v)
                    setTest(null)
                  }}
                  error={errors.baseUrl}
                  placeholder={info.baseUrlPlaceholder ?? info.defaultBaseUrl}
                  description={info.baseUrlHelp}
                  mono
                  type="url"
                />
              ) : null}
              {info.credentialFields.map((f) => (
                <CredentialInput
                  key={f.key}
                  field={f}
                  value={creds[f.key] ?? ''}
                  onChange={(v) => {
                    setCreds((c) => ({ ...c, [f.key]: v }))
                    setTest(null)
                  }}
                  error={errors[f.key]}
                  keepHint={editing ? (provider?.credentialHint ?? 'it as it is') : null}
                  showHelp={!SUBSCRIPTION_GUIDE[info.kind]}
                />
              ))}
            </FieldGroup>

            {info.note && !SUBSCRIPTION_GUIDE[info.kind] ? (
              <p className="flex items-start gap-2 text-muted-foreground">
                <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span className="text-pretty">
                  <InlineCode text={info.note} />
                </span>
              </p>
            ) : null}

            {test ? <TestResult test={test} /> : null}
            {formError ? (
              <Alert variant="destructive">
                <CircleXIcon />
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            ) : null}

            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={runTest} disabled={testing || saving}>
                {testing ? <Spinner data-icon="inline-start" /> : null}
                {testing ? 'Testing…' : 'Test connection'}
              </Button>
              <Button type="submit" disabled={saving || testing}>
                {saving ? <Spinner data-icon="inline-start" /> : null}
                {editing ? 'Save provider' : 'Add provider'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

function KindChooser({ kinds, onChoose }: { kinds: ProviderKind[]; onChoose: (k: ProviderKind) => void }) {
  return (
    <div className="flex flex-col gap-4">
      {GROUPS.map((g) => {
        const items = kinds.filter((k) => PROVIDERS[k].auth === g.auth)
        if (items.length === 0) return null
        return (
          <div key={g.auth} className="flex flex-col gap-1.5">
            <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <g.icon aria-hidden className="size-3.5" />
              {g.title}
            </h3>
            <div className="flex flex-col divide-y overflow-hidden rounded-lg border">
              {items.map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => onChoose(k)}
                  className="group flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium">{PROVIDERS[k].label}</span>
                    <span className="text-pretty text-muted-foreground">
                      <InlineCode text={PROVIDERS[k].description} />
                    </span>
                  </span>
                  <ChevronRightIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                  />
                </button>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function SubscriptionGuide({ kind }: { kind: ProviderKind }) {
  const guide = SUBSCRIPTION_GUIDE[kind]
  if (!guide) return null
  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/40 p-3">
      <ol className="flex flex-col gap-2">
        {guide.steps.map((step, i) => (
          <li key={step} className="flex gap-2.5">
            <span className="num flex size-5 shrink-0 items-center justify-center rounded-full border bg-background font-mono text-xs">
              {i + 1}
            </span>
            <span className="text-pretty">
              <InlineCode text={step} />
            </span>
          </li>
        ))}
      </ol>
      <p className="flex items-start gap-2 border-t pt-3 text-muted-foreground">
        <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="text-pretty">
          Subscriptions are meant for running squash for yourself. If squash reviews pull requests for other people, use
          an API key instead, and check {guide.vendor}’s terms.
        </span>
      </p>
    </div>
  )
}

function TestResult({ test }: { test: NonNullable<TestState> }) {
  if (test.ok) {
    return (
      <p role="status" className="flex items-center gap-2">
        <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success" />
        Connection works.
      </p>
    )
  }
  return (
    <Alert variant="destructive" role="status">
      <CircleXIcon />
      <AlertTitle>Connection failed</AlertTitle>
      <AlertDescription className="break-words">
        <InlineCode text={test.error ?? 'The provider did not answer.'} />
      </AlertDescription>
    </Alert>
  )
}

function TextField({
  label,
  value,
  onChange,
  error,
  description,
  placeholder,
  mono = false,
  type = 'text',
  maxLength,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  error?: string
  description?: ReactNode
  placeholder?: string
  mono?: boolean
  type?: string
  maxLength?: number
}) {
  const id = useId()
  return (
    <Field data-invalid={!!error || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!!error || undefined}
        placeholder={placeholder}
        className={cn(mono && 'font-mono')}
        type={type}
        maxLength={maxLength}
        autoComplete="off"
        spellCheck={false}
      />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  )
}

function CredentialInput({
  field,
  value,
  onChange,
  error,
  keepHint,
  showHelp = true,
}: {
  field: CredentialField
  value: string
  onChange: (v: string) => void
  error?: string
  /** Editing: what is stored now, so the admin knows leaving it empty keeps it. */
  keepHint: string | null
  /** Off when a step-by-step guide above already says where the value comes from. */
  showHelp?: boolean
}) {
  const id = useId()
  const placeholder = keepHint ? `Leave empty to keep ${keepHint}` : field.placeholder
  return (
    <Field data-invalid={!!error || undefined}>
      <FieldLabel htmlFor={id}>
        {field.label}
        {!field.required ? <span className="font-normal text-muted-foreground">(optional)</span> : null}
      </FieldLabel>
      {field.type === 'textarea' ? (
        <Textarea
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={!!error || undefined}
          placeholder={placeholder}
          rows={5}
          className="font-mono text-xs"
          autoComplete="off"
          spellCheck={false}
        />
      ) : (
        <Input
          id={id}
          type={field.type === 'secret' ? 'password' : 'text'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={!!error || undefined}
          placeholder={placeholder}
          className="font-mono"
          autoComplete="new-password"
          spellCheck={false}
        />
      )}
      {field.help && showHelp ? (
        <FieldDescription>
          <InlineCode text={field.help} />
        </FieldDescription>
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  )
}
