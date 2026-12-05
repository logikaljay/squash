import { ArrowUpRightIcon, CircleCheckIcon, FileKeyIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import { type ChangeEvent, type ReactNode, useCallback, useRef, useState } from 'react'
import { GitHubIcon } from '@/components/brand'
import { Step } from '@/components/focus-layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useAction } from '@/hooks/use-action'
import { errorMessage, isAppError } from '@/lib/errors'
import { type ConnectExistingAppResult, connectExistingApp, connectExistingAppInput } from '@/server/fns/setup'
import { AppRequirements } from './app-requirements'

// "Use an existing GitHub App" (architecture §6): the operator enters the App's credentials, squash
// checks them against GitHub and saves them. State lives in `useExistingApp` (called by the setup
// page) so switching between the two setup paths loses nothing typed.

type Key = 'webhookProxyUrl' | 'appId' | 'clientId' | 'clientSecret' | 'privateKey' | 'webhookSecret'

export interface ExistingAppValues {
  appId: string
  clientId: string
  clientSecret: string
  privateKey: string
  /** Where the key came from: it is kept off the screen once complete. */
  keySource: { kind: 'file' | 'pasted'; name: string } | null
  webhookSecret: string
  /** Optional webhook proxy (a smee.io channel) the App's webhook should point at. */
  proxy: string
  /** Let squash set the App's webhook on GitHub. Off unless ticked. */
  updateWebhook: boolean
}

const EMPTY: ExistingAppValues = {
  appId: '',
  clientId: '',
  clientSecret: '',
  privateKey: '',
  keySource: null,
  webhookSecret: '',
  proxy: '',
  updateWebhook: false,
}

const FIELD_MESSAGES: Record<Key, string> = {
  webhookProxyUrl: 'Use a full URL, like https://smee.io/abc123.',
  appId: 'Enter the App ID, a number from the top of the App’s settings page.',
  clientId: 'Enter the App’s client ID.',
  clientSecret: 'Enter a client secret of the App.',
  privateKey: 'Paste the App’s private key, or choose the .pem file.',
  webhookSecret: 'Enter the App’s webhook secret.',
}

const FIELD_IDS: Record<Key, string> = {
  webhookProxyUrl: 'existing-proxy-url',
  appId: 'existing-app-id',
  clientId: 'existing-client-id',
  clientSecret: 'existing-client-secret',
  privateKey: 'existing-private-key',
  webhookSecret: 'existing-webhook-secret',
}

const ORDER: Key[] = ['webhookProxyUrl', 'appId', 'clientId', 'clientSecret', 'privateKey', 'webhookSecret']

const COMPLETE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/

/**
 * State shared by every form that takes an App's credentials (first-run setup, and "Update
 * credentials" on /instance/github): values, per-field errors, and blocking problems from the server.
 */
export function useCredentialForm() {
  const [values, setValues] = useState<ExistingAppValues>(EMPTY)
  const [errors, setErrors] = useState<Partial<Record<Key, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [blocked, setBlocked] = useState<string[]>([])

  const set = useCallback(<K extends keyof ExistingAppValues>(key: K, value: ExistingAppValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }))
  }, [])

  const focusFirst = useCallback((keys: Key[]) => {
    const first = ORDER.find((k) => keys.includes(k))
    // After the re-render that re-enables the inputs (they are disabled while checking).
    if (first) setTimeout(() => document.getElementById(FIELD_IDS[first])?.focus(), 0)
  }, [])

  /** Zod issues → field errors (focusing the first); returns the keys outside the credential fields. */
  function fieldIssues(issues: { path: PropertyKey[] }[]): string[] {
    const next: Partial<Record<Key, string>> = {}
    const other: string[] = []
    for (const issue of issues) {
      const key = String(issue.path[0] ?? '')
      if (key in FIELD_MESSAGES) next[key as Key] ??= FIELD_MESSAGES[key as Key]
      else other.push(key)
    }
    setErrors(next)
    focusFirst(Object.keys(next) as Key[])
    return other
  }

  /** The server's blocking problems → field errors, and general ones for the alert. */
  function showProblems(problems: { fields: Key[]; message: string }[]) {
    const next: Partial<Record<Key, string>> = {}
    const general: string[] = []
    for (const problem of problems) {
      if (problem.fields.length === 0) general.push(problem.message)
      // A problem about two fields (App ID + key) is shown once, under the last of them.
      const last = ORDER.filter((k) => problem.fields.includes(k)).at(-1)
      for (const key of problem.fields) next[key] ??= key === last ? problem.message : ' '
    }
    setErrors(next)
    setBlocked(general)
    focusFirst(Object.keys(next) as Key[])
  }

  function reset() {
    setErrors({})
    setFormError(null)
    setBlocked([])
  }

  /** The five credential values, trimmed, as the server functions take them. */
  const credentials = () => ({
    appId: values.appId.trim(),
    clientId: values.clientId.trim(),
    clientSecret: values.clientSecret.trim(),
    privateKey: values.privateKey.trim(),
    webhookSecret: values.webhookSecret.trim(),
  })

  return {
    values,
    set,
    errors,
    formError,
    setFormError,
    blocked,
    fieldIssues,
    showProblems,
    reset,
    credentials,
    clear: () => setValues(EMPTY),
  }
}

export type CredentialForm = ReturnType<typeof useCredentialForm>

export function useExistingApp({
  token,
  onTokenError,
  onConflict,
}: {
  token: string
  onTokenError: (message: string) => void
  onConflict: () => void
}) {
  const form = useCredentialForm()
  const { values, setFormError } = form
  const [connected, setConnected] = useState<Extract<ConnectExistingAppResult, { ok: true }> | null>(null)

  const action = useAction(connectExistingApp, {
    invalidate: false,
    onError: (err) => {
      if (isAppError(err, 'FORBIDDEN')) {
        onTokenError(
          'That token doesn’t match. Each start of the server prints a new one; copy the latest /setup?token= link from the log.',
        )
        document.getElementById('setup-token')?.focus()
      } else if (isAppError(err, 'CONFLICT')) {
        onConflict()
      } else {
        setFormError(errorMessage(err))
      }
    },
  })

  async function submit() {
    const input = {
      token: token.trim(),
      ...form.credentials(),
      webhookProxyUrl: values.proxy.trim() || undefined,
      updateWebhook: values.updateWebhook,
    }
    const parsed = connectExistingAppInput.safeParse(input)
    if (!parsed.success) {
      const other = form.fieldIssues(parsed.error.issues)
      if (other.includes('token')) {
        onTokenError('Paste the setup token from the server log, or open the /setup?token= link printed there.')
        document.getElementById('setup-token')?.focus()
      }
      return
    }
    form.reset()
    const result = await action.run({ data: parsed.data })
    if (!result) return
    if (!result.ok) {
      form.showProblems(result.problems)
      return
    }
    setConnected(result)
    if (result.warnings.length === 0) window.location.assign('/?setup=done')
  }

  return { ...form, connected, pending: action.pending, submit }
}

export type ExistingAppController = ReturnType<typeof useExistingApp>

export function ExistingAppSteps({
  controller,
  baseUrl,
  webhookUrl,
  githubUrl,
  firstStep,
  localNotice,
  conflictNotice,
}: {
  controller: ExistingAppController
  baseUrl: string
  webhookUrl: string
  githubUrl: string
  firstStep: number
  /** The "GitHub can't reach this address" alert, when it applies. */
  localNotice?: ReactNode
  conflictNotice?: ReactNode
}) {
  const { values, set, errors, formError, blocked, connected, pending } = controller
  const invalid = (k: Key) => (errors[k] ? true : undefined)
  const locked = pending || connected !== null
  const fieldError = (k: Key) => (errors[k]?.trim() ? <FieldError>{errors[k]}</FieldError> : null)

  return (
    <>
      <Step
        n={firstStep}
        title="Check the App’s settings on GitHub"
        description={
          <>
            An App squash didn’t create needs these settings. Open it from{' '}
            <a href={`${githubUrl}/settings/apps`} target="_blank" rel="noreferrer" className="text-foreground">
              your GitHub Apps
              <ArrowUpRightIcon aria-hidden className="ml-0.5 inline size-3.5 align-[-0.125em]" />
            </a>{' '}
            (an organisation’s are under its settings), click Edit and compare. Creating one by hand? Use the same list.
          </>
        }
      >
        <AppRequirements baseUrl={baseUrl} webhookUrl={webhookUrl} proxyUrl={values.proxy.trim()} />
        {localNotice}
        <Field data-invalid={invalid('webhookProxyUrl')}>
          <FieldLabel htmlFor={FIELD_IDS.webhookProxyUrl}>
            Webhook proxy URL <span className="font-normal text-muted-foreground">(optional)</span>
          </FieldLabel>
          <Input
            id={FIELD_IDS.webhookProxyUrl}
            type="url"
            inputMode="url"
            value={values.proxy}
            onChange={(e) => set('proxy', e.target.value)}
            placeholder="https://smee.io/abc123"
            className="font-mono placeholder:font-sans"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={locked}
            aria-invalid={invalid('webhookProxyUrl')}
          />
          {fieldError('webhookProxyUrl') ?? (
            <FieldDescription>
              For a squash GitHub can’t reach. The App’s webhook should then point at the proxy, not at this server: the
              list above updates as you type, and squash checks the App against it.
            </FieldDescription>
          )}
        </Field>
      </Step>

      <Step
        n={firstStep + 1}
        title="Enter the App’s credentials"
        description="All on the App’s settings page. squash stores them encrypted and never shows them again."
      >
        <CredentialFields form={controller} disabled={locked} />
      </Step>

      <Step
        n={firstStep + 2}
        title="Check it with GitHub and connect"
        description="squash signs in as the App, compares it with the list above and saves it. Settings you can fix on GitHub later don’t stop it."
      >
        <div className="flex flex-col items-start gap-3">
          <Field orientation="horizontal" className="items-start">
            <Checkbox
              id="existing-update-webhook"
              checked={values.updateWebhook}
              onCheckedChange={(checked) => set('updateWebhook', checked === true)}
              disabled={locked}
              className="mt-0.5"
            />
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="existing-update-webhook">Set the App’s webhook on GitHub for me</FieldLabel>
              <FieldDescription>
                squash points the App’s webhook at{' '}
                <span className="font-mono text-foreground [overflow-wrap:anywhere]">
                  {values.proxy.trim() || webhookUrl}
                </span>{' '}
                and sets its secret to the one you entered, instead of only telling you when they differ. Leave this off
                if another squash still uses this App: its pull request events would stop arriving there.
              </FieldDescription>
            </div>
          </Field>
          <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 p-3.5 text-sm text-pretty text-muted-foreground">
            <p className="font-medium text-foreground">What GitHub can’t confirm</p>
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {values.updateWebhook ? null : (
                <li>
                  The webhook secret: GitHub never reveals it. If it’s wrong, deliveries fail with 401 under “Advanced”
                  in the App’s settings.
                </li>
              )}
              <li>
                The client secret, fully: GitHub says when one is wrong, but only the first sign-in proves it right.
              </li>
              <li>The callback and setup URLs: GitHub doesn’t share them, so compare them by hand.</li>
            </ul>
          </div>
          {conflictNotice}
          {blocked.length > 0 || Object.keys(errors).length > 0 ? (
            <Alert variant="destructive" role="alert">
              <TriangleAlertIcon />
              <AlertTitle>GitHub App not connected</AlertTitle>
              <AlertDescription>
                {blocked.length > 0 ? (
                  <ul className="flex list-disc flex-col gap-1 pl-4">
                    {blocked.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                ) : (
                  'Fix the highlighted fields and try again. Nothing was saved.'
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          {formError ? (
            <Alert variant="destructive" role="alert">
              <TriangleAlertIcon />
              <AlertTitle>GitHub App not connected</AlertTitle>
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}
          {connected && connected.warnings.length > 0 ? (
            <Alert role="status">
              <CircleCheckIcon className="text-success" />
              <AlertTitle>
                Connected to <span className="font-mono">{connected.app.slug}</span>. Fix these on GitHub
              </AlertTitle>
              <AlertDescription className="flex flex-col *:mb-0! items-start gap-3">
                <ul className="flex list-disc flex-col gap-1.5 pl-4">
                  {connected.warnings.map((w) => (
                    <li key={w} className="text-pretty">
                      {w}
                    </li>
                  ))}
                </ul>
                <p>
                  The credentials are saved.{' '}
                  {connected.webhook.set ? (
                    <>
                      The App’s webhook now points at{' '}
                      <span className="font-mono text-foreground [overflow-wrap:anywhere]">
                        {connected.webhook.url}
                      </span>
                      .{' '}
                    </>
                  ) : null}
                  Change the App’s settings on GitHub whenever you like; squash picks them up.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button asChild className="no-underline!">
                    <a href="/?setup=done">Continue to sign in</a>
                  </Button>
                  <Button asChild variant="outline" className="no-underline!">
                    <a href={connected.app.settingsUrl} target="_blank" rel="noreferrer">
                      Open the App’s settings
                      <ArrowUpRightIcon data-icon="inline-end" />
                    </a>
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : connected ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Connected. Taking you to sign in…
            </p>
          ) : (
            <Button type="submit" size="lg" className="h-10 px-4" disabled={pending}>
              {pending ? <Spinner data-icon="inline-start" /> : <GitHubIcon data-icon="inline-start" />}
              {pending ? 'Checking with GitHub…' : 'Check and connect App'}
            </Button>
          )}
        </div>
      </Step>
    </>
  )
}

/** App ID, client ID, client secret, private key and webhook secret, as on the App's settings page. */
export function CredentialFields({ form, disabled }: { form: CredentialForm; disabled: boolean }) {
  const { values, set, errors } = form
  const invalid = (k: Key) => (errors[k] ? true : undefined)
  const fieldError = (k: Key) => (errors[k]?.trim() ? <FieldError>{errors[k]}</FieldError> : null)
  return (
    <FieldGroup className="gap-5">
      <div className="grid gap-5 sm:grid-cols-2">
        <Field data-invalid={invalid('appId')}>
          <FieldLabel htmlFor={FIELD_IDS.appId}>App ID</FieldLabel>
          <Input
            id={FIELD_IDS.appId}
            value={values.appId}
            onChange={(e) => set('appId', e.target.value)}
            inputMode="numeric"
            placeholder="123456"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={invalid('appId')}
          />
          {fieldError('appId') ?? <FieldDescription>At the top, under “About”.</FieldDescription>}
        </Field>
        <Field data-invalid={invalid('clientId')}>
          <FieldLabel htmlFor={FIELD_IDS.clientId}>Client ID</FieldLabel>
          <Input
            id={FIELD_IDS.clientId}
            value={values.clientId}
            onChange={(e) => set('clientId', e.target.value)}
            placeholder="Iv23li…"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={invalid('clientId')}
          />
          {fieldError('clientId') ?? <FieldDescription>Just below the App ID.</FieldDescription>}
        </Field>
      </div>

      <Field data-invalid={invalid('clientSecret')}>
        <FieldLabel htmlFor={FIELD_IDS.clientSecret}>Client secret</FieldLabel>
        <Input
          id={FIELD_IDS.clientSecret}
          type="password"
          value={values.clientSecret}
          onChange={(e) => set('clientSecret', e.target.value)}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={invalid('clientSecret')}
        />
        {fieldError('clientSecret') ?? (
          <FieldDescription>
            Under “Client secrets”. GitHub shows each secret only once: if nobody has it, generate a new one.
          </FieldDescription>
        )}
      </Field>

      <PrivateKeyField form={form} disabled={disabled} />

      <Field data-invalid={invalid('webhookSecret')}>
        <FieldLabel htmlFor={FIELD_IDS.webhookSecret}>Webhook secret</FieldLabel>
        <Input
          id={FIELD_IDS.webhookSecret}
          type="password"
          value={values.webhookSecret}
          onChange={(e) => set('webhookSecret', e.target.value)}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={invalid('webhookSecret')}
        />
        {fieldError('webhookSecret') ?? (
          <FieldDescription>
            The secret under “Webhook”. GitHub never shows it again: if nobody has it, set a new one there and enter the
            same one here.
          </FieldDescription>
        )}
      </Field>
    </FieldGroup>
  )
}

function PrivateKeyField({ form, disabled }: { form: CredentialForm; disabled: boolean }) {
  const { values, set, errors } = form
  const fileInput = useRef<HTMLInputElement>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const error = readError ?? (errors.privateKey?.trim() ? errors.privateKey : null)
  const invalid = error || errors.privateKey ? true : undefined

  function applyKey(text: string, source: ExistingAppValues['keySource']) {
    set('privateKey', text)
    set('keySource', source)
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setReadError(null)
    if (file.size > 20_000) {
      setReadError('That file is too big for a private key. Choose the .pem file GitHub downloaded.')
      return
    }
    // Read in the browser; the key only leaves it inside the form submission.
    const text = await file.text()
    if (!COMPLETE_KEY.test(text)) {
      setReadError('That file isn’t a private key. Choose the .pem file GitHub downloaded.')
      return
    }
    applyKey(text, { kind: 'file', name: file.name })
    document.getElementById('existing-private-key-remove')?.focus()
  }

  function onPaste(text: string) {
    setReadError(null)
    // A complete key is taken off the screen straight away.
    if (COMPLETE_KEY.test(text)) {
      applyKey(text, { kind: 'pasted', name: 'Pasted private key' })
      requestAnimationFrame(() => document.getElementById('existing-private-key-remove')?.focus())
    } else applyKey(text, null)
  }

  const lines = values.privateKey.trim().split('\n').length

  return (
    <Field data-invalid={invalid}>
      {values.keySource ? (
        <FieldTitle id="existing-private-key-label">Private key</FieldTitle>
      ) : (
        <FieldLabel htmlFor={FIELD_IDS.privateKey}>Private key</FieldLabel>
      )}
      {values.keySource ? (
        <div
          id={FIELD_IDS.privateKey}
          tabIndex={-1}
          className="flex min-w-0 items-center gap-2.5 rounded-lg border bg-muted/50 py-1.5 pr-1.5 pl-3 outline-none"
        >
          <FileKeyIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-mono text-sm">{values.keySource.name}</span>
            <span className="text-xs text-muted-foreground">
              Ready to send, {lines} lines. Not shown, so it stays off your screen.
            </span>
          </div>
          <Button
            id="existing-private-key-remove"
            aria-label="Remove private key"
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => {
              applyKey('', null)
              requestAnimationFrame(() => document.getElementById(FIELD_IDS.privateKey)?.focus())
            }}
          >
            <XIcon data-icon="inline-start" />
            Remove
          </Button>
        </div>
      ) : (
        <>
          <Textarea
            id={FIELD_IDS.privateKey}
            value={values.privateKey}
            onChange={(e) => onPaste(e.target.value)}
            placeholder={'-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----'}
            rows={3}
            className="field-sizing-fixed resize-none font-mono text-xs md:text-xs"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={invalid}
            aria-describedby="existing-private-key-help"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => fileInput.current?.click()}
            >
              <FileKeyIcon data-icon="inline-start" />
              Choose .pem file
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".pem,application/x-pem-file,application/x-x509-ca-cert,text/plain"
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              onChange={onFile}
            />
          </div>
        </>
      )}
      {error ? (
        <FieldError>{error}</FieldError>
      ) : (
        <FieldDescription id="existing-private-key-help">
          Under “Private keys”: “Generate a private key” downloads a .pem file. Paste it whole or choose the file; it’s
          read in this browser.
        </FieldDescription>
      )}
    </Field>
  )
}
