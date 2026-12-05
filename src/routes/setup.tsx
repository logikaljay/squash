import { createFileRoute, Link } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { ArrowUpRightIcon, CircleCheckIcon, TriangleAlertIcon } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { GitHubIcon } from '@/components/brand'
import { CopyField } from '@/components/code'
import { FocusLayout, Step } from '@/components/focus-layout'
import { ExistingAppSteps, useExistingApp } from '@/components/setup/existing-app-steps'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { errorMessage, isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { getMe } from '@/server/fns/session'
import {
  getSetupStatus,
  type SetupStatus,
  type StartSetupResult,
  startSetup,
  startSetupInput,
} from '@/server/fns/setup'

export const Route = createFileRoute('/setup')({
  // The server log prints `/setup?token=…`; opening that link pre-fills step 1.
  validateSearch: z.object({
    token: z.string().optional(),
    /** Why /api/setup/callback sent the user back (codes from src/server/github/manifest.ts). */
    error: z.string().optional(),
    /** Preselect a path: `existing` opens "Use an existing GitHub App" (docs link here). */
    app: z.enum(['new', 'existing']).optional(),
  }),
  head: () => ({ meta: [{ title: pageTitle('Set up') }] }),
  loader: async (): Promise<{
    status: SetupStatus | null
    error: string | null
    devAuth: boolean
    instanceAdmin: boolean
  }> => {
    // Dev only: with the sign-in bypass on, the wizard is optional and the page says so.
    const me = await getMe().catch(() => null)
    const devAuth = me?.devAuth.enabled ?? false
    // Instance admins manage a configured connection on /instance/github; this page links there.
    const instanceAdmin = me?.instanceAdmin ?? false
    try {
      return { status: await getSetupStatus(), error: null, devAuth, instanceAdmin }
    } catch (e) {
      // Degrade to the bare wizard (with values guessed in the browser) rather than a dead end.
      return { status: null, error: errorMessage(e), devAuth, instanceAdmin }
    }
  },
  component: SetupPage,
})

const FIELD_MESSAGES: Record<string, string> = {
  token: 'Paste the setup token from the server log, or open the /setup?token= link printed there.',
  appName: 'Give the App a name, up to 34 characters.',
  organization: 'Enter the organisation’s GitHub login.',
  webhookProxyUrl: 'Use a full URL, like https://smee.io/abc123.',
}

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    )
  } catch {
    return false
  }
}

/** Wording for `/setup?error=<code>`. */
const SETUP_ERRORS: Record<string, { title: string; body: string }> = {
  setup_state_invalid: {
    title: 'Setup didn’t finish in this browser',
    body: 'Creating the App has to start and finish in the same browser, within an hour. Start again below. If GitHub already created an App, delete it in your GitHub developer settings or pick another name.',
  },
  setup_token_invalid: {
    title: 'The server restarted during setup',
    body: 'squash prints a fresh setup link to its log every time it starts, and the old token stopped working. Open the new link from the log and start again. If GitHub already created an App, delete it in your GitHub developer settings or pick another name.',
  },
  missing_code: {
    title: 'GitHub came back without the App',
    body: 'Nothing was saved. Start again below.',
  },
  conversion_failed: {
    title: 'GitHub didn’t hand over the App’s credentials',
    body: 'The code GitHub returned had expired or was already used, so squash couldn’t save the App. It may exist on GitHub now: delete it in your GitHub developer settings or pick another name, then start again.',
  },
}

function SetupPage() {
  const { status, error, devAuth, instanceAdmin } = Route.useLoaderData()
  const search = Route.useSearch()
  const callbackError = search.error ? SETUP_ERRORS[search.error] : undefined

  if (status?.configured) {
    return (
      <Configured status={status} justFinished={search.error === 'already_configured'} instanceAdmin={instanceAdmin} />
    )
  }

  return (
    <FocusLayout width="lg">
      <div className="flex flex-col gap-3">
        <p className="font-mono text-eyebrow text-muted-foreground">first-run setup</p>
        <h1 className="text-title">Connect squash to GitHub</h1>
        <p className="text-pretty text-muted-foreground">
          squash works through a GitHub App: it signs people in, receives pull request events and posts reviews. Create
          one for this server, or connect one you already have. You only do this once.
        </p>
      </div>
      {devAuth ? (
        <div className="flex flex-col gap-1.5 rounded-lg border border-dashed p-3.5">
          <p className="font-mono text-eyebrow text-muted-foreground">dev only</p>
          <p className="text-sm text-pretty text-muted-foreground">
            Just looking around? Development sign-in is on, so you don’t need a GitHub App yet.{' '}
            <Link to="/" className="text-foreground underline underline-offset-4">
              Sign in as a demo user
            </Link>{' '}
            instead. Create the App when you want squash to review real pull requests.
          </p>
        </div>
      ) : null}
      {search.error && search.error !== 'already_configured' ? (
        <Alert>
          <TriangleAlertIcon className="text-warning" />
          <AlertTitle>{callbackError?.title ?? 'Setup didn’t finish'}</AlertTitle>
          <AlertDescription>
            {callbackError?.body ?? (
              <>
                GitHub sent you back with <code>{search.error}</code>. Start again below; the server log has details.
              </>
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert>
          <TriangleAlertIcon className="text-warning" />
          <AlertTitle>Couldn’t read the setup status</AlertTitle>
          <AlertDescription>
            <p>
              The server said: <code>{error}</code>. You can still fill this in; addresses below are guessed from your
              browser.
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      <SetupForm status={status} />
    </FocusLayout>
  )
}

type SetupPath = 'new' | 'existing'

function SetupForm({ status }: { status: SetupStatus | null }) {
  const [origin, setOrigin] = useState<string | null>(status?.baseUrl ?? null)
  useEffect(() => {
    if (!status) setOrigin(window.location.origin)
  }, [status])
  const baseUrl = status?.baseUrl ?? origin ?? ''
  const webhookUrl = status?.webhookUrl ?? (baseUrl ? `${baseUrl}/api/webhooks/github` : '')
  const githubUrl = status?.githubUrl ?? 'https://github.com'
  // The server knows best (it also catches private network ranges); guess in the browser only without it.
  const local = status ? !status.publiclyReachable : baseUrl ? isLocalUrl(baseUrl) : false

  const search = Route.useSearch()
  const [token, setToken] = useState(search.token ?? '')
  const [tokenError, setTokenError] = useState<string | null>(null)
  const [path, setPath] = useState<SetupPath>(search.app ?? 'new')
  const [conflict, setConflict] = useState(false)
  const hooks = { token, onTokenError: setTokenError, onConflict: () => setConflict(true) }
  // Both paths keep their state here, so switching between them loses nothing typed.
  const create = useCreateApp(hooks)
  const existing = useExistingApp(hooks)

  function submit(e: FormEvent) {
    e.preventDefault()
    setTokenError(null)
    if (path === 'new') void create.submit()
    else void existing.submit()
  }

  const conflictNotice = conflict ? (
    <Alert>
      <CircleCheckIcon className="text-success" />
      <AlertTitle>squash is already connected to GitHub</AlertTitle>
      <AlertDescription className="flex flex-col *:mb-0! items-start gap-3">
        <p>Someone finished setup in the meantime, so there is nothing left to do here.</p>
        <Button asChild size="sm" className="no-underline!">
          <Link to="/">Continue to sign in</Link>
        </Button>
      </AlertDescription>
    </Alert>
  ) : null

  return (
    <>
      <form onSubmit={submit} noValidate>
        <ol className="flex flex-col">
          <Step
            n={1}
            title="Prove you run this server"
            description="When squash starts without a GitHub App it prints a one-time setup link to its log. Open that link, or paste the token from it here."
          >
            <Field data-invalid={tokenError ? true : undefined}>
              <FieldLabel htmlFor="setup-token">Setup token</FieldLabel>
              <Input
                id="setup-token"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={tokenError ? true : undefined}
              />
              {tokenError ? (
                <FieldError>{tokenError}</FieldError>
              ) : (
                <FieldDescription>
                  Look for <code>/setup?token=</code> in <code>docker logs</code> or your terminal. Each restart prints
                  a new one.
                </FieldDescription>
              )}
            </Field>
          </Step>

          <Step
            n={2}
            title="Choose how to connect"
            description="squash needs one GitHub App. Let squash create it, or bring one you already have."
          >
            <FieldSet>
              <FieldLegend variant="label" className="sr-only">
                GitHub App
              </FieldLegend>
              <RadioGroup value={path} onValueChange={(v) => setPath(v as SetupPath)} className="sm:grid-cols-2">
                <ChoiceCard
                  value="new"
                  title="Create a new GitHub App"
                  badge={<Badge variant="outline">Recommended</Badge>}
                  description="squash sets it up on GitHub with the right permissions, addresses and secrets. Takes a minute."
                />
                <ChoiceCard
                  value="existing"
                  title="Use an existing GitHub App"
                  description="You made one earlier, your organisation’s admins registered one, or you’d rather create it by hand. Enter its credentials."
                />
              </RadioGroup>
            </FieldSet>
          </Step>

          {path === 'new' ? (
            <CreateAppSteps
              controller={create}
              baseUrl={baseUrl}
              webhookUrl={webhookUrl}
              local={local}
              conflict={conflict}
              conflictNotice={conflictNotice}
            />
          ) : (
            <ExistingAppSteps
              controller={existing}
              firstStep={3}
              baseUrl={baseUrl}
              webhookUrl={webhookUrl}
              githubUrl={githubUrl}
              conflictNotice={conflictNotice}
              localNotice={
                local ? (
                  <LocalWebhookNotice baseUrl={baseUrl} webhookUrl={webhookUrl} proxy={existing.values.proxy} />
                ) : null
              }
            />
          )}
        </ol>
      </form>
      {/* GitHub's manifest flow wants a real form POST with a `manifest` field. */}
      {create.manifest ? (
        <form ref={create.githubForm} method="post" action={create.manifest.action} className="hidden">
          <input type="hidden" name="manifest" value={create.manifest.manifest} />
        </form>
      ) : null}
    </>
  )
}

/** Steps 3–7 of "Create a new GitHub App": the manifest wizard. State lives in `useCreateApp`. */
function useCreateApp({
  token,
  onTokenError,
  onConflict,
}: {
  token: string
  onTokenError: (message: string) => void
  onConflict: () => void
}) {
  const start = useServerFn(startSetup)
  const [appName, setAppName] = useState('squash')
  const [owner, setOwner] = useState<'user' | 'org'>('user')
  const [organization, setOrganization] = useState('')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [proxy, setProxy] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [manifest, setManifest] = useState<StartSetupResult | null>(null)
  const githubForm = useRef<HTMLFormElement>(null)

  // Once the server returns the manifest, hand the browser over to GitHub — straight away unless
  // there are warnings to read first.
  useEffect(() => {
    if (manifest && manifest.warnings.length === 0) githubForm.current?.submit()
  }, [manifest])

  async function submit() {
    const input = {
      token: token.trim(),
      appName: appName.trim(),
      organization: owner === 'org' ? organization.trim() : undefined,
      isPublic: visibility === 'public',
      webhookProxyUrl: proxy.trim() || undefined,
    }
    const parsed = startSetupInput.safeParse(input)
    if (!parsed.success) {
      const next: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form')
        next[key] ??= FIELD_MESSAGES[key] ?? issue.message
      }
      if (owner === 'org' && !input.organization) next.organization = 'Enter the organisation’s GitHub login.'
      if (next.token) onTokenError(next.token)
      delete next.token
      setErrors(next)
      return
    }
    if (owner === 'org' && !input.organization) {
      setErrors({ organization: 'Enter the organisation’s GitHub login.' })
      return
    }
    setErrors({})
    setFormError(null)
    setManifest(null)
    setPending(true)
    try {
      const result = await start({ data: parsed.data })
      setManifest(result)
      if (result.warnings.length > 0) setPending(false)
    } catch (err) {
      setPending(false)
      if (isAppError(err, 'FORBIDDEN')) {
        onTokenError(
          'That token doesn’t match. Each start of the server prints a new one; copy the latest /setup?token= link from the log.',
        )
        document.getElementById('setup-token')?.focus()
      } else if (isAppError(err, 'CONFLICT')) {
        onConflict()
      } else if (isAppError(err, 'BAD_REQUEST') && errorMessage(err).startsWith('organization:')) {
        setErrors({ organization: 'That isn’t a valid GitHub organisation login.' })
      } else if (isAppError(err, 'BAD_REQUEST') && errorMessage(err).startsWith('webhookProxyUrl:')) {
        setErrors({ webhookProxyUrl: 'Use an http(s) URL, like https://smee.io/abc123.' })
      } else {
        setFormError(errorMessage(err))
      }
    }
  }

  return {
    appName,
    setAppName,
    owner,
    setOwner,
    organization,
    setOrganization,
    visibility,
    setVisibility,
    proxy,
    setProxy,
    errors,
    formError,
    pending,
    manifest,
    setManifest,
    githubForm,
    submit,
  }
}

function CreateAppSteps({
  controller: c,
  baseUrl,
  webhookUrl,
  local,
  conflict,
  conflictNotice,
}: {
  controller: ReturnType<typeof useCreateApp>
  baseUrl: string
  webhookUrl: string
  local: boolean
  conflict: boolean
  conflictNotice: ReactNode
}) {
  const invalid = (k: string) => (c.errors[k] ? true : undefined)
  return (
    <>
      <Step
        n={3}
        title="Name the App"
        description="People see this name on pull requests, next to every comment squash leaves."
      >
        <Field data-invalid={invalid('appName')}>
          <FieldLabel htmlFor="app-name">App name</FieldLabel>
          <Input
            id="app-name"
            value={c.appName}
            onChange={(e) => c.setAppName(e.target.value)}
            maxLength={34}
            autoComplete="off"
            aria-invalid={invalid('appName')}
          />
          <FieldDescription>
            GitHub App names are unique across all of GitHub, so plain “squash” is probably taken. Try{' '}
            <code>squash-yourcompany</code>.
          </FieldDescription>
          {c.errors.appName ? <FieldError>{c.errors.appName}</FieldError> : null}
        </Field>
      </Step>

      <Step
        n={4}
        title="Choose who owns it"
        description="The App belongs to an account; its admins can change or delete it later."
      >
        <FieldGroup className="gap-4">
          <FieldSet>
            <FieldLegend variant="label" className="sr-only">
              Owner
            </FieldLegend>
            <RadioGroup
              value={c.owner}
              onValueChange={(v) => c.setOwner(v as 'user' | 'org')}
              className="sm:grid-cols-2"
            >
              <ChoiceCard
                value="user"
                title="My GitHub account"
                description="Simplest. Fine for personal use and trying it out."
              />
              <ChoiceCard
                value="org"
                title="An organisation"
                description="Recommended for teams. You must be an owner of the organisation."
              />
            </RadioGroup>
          </FieldSet>
          {c.owner === 'org' ? (
            <Field data-invalid={invalid('organization')}>
              <FieldLabel htmlFor="org-login">Organisation login</FieldLabel>
              <Input
                id="org-login"
                value={c.organization}
                onChange={(e) => c.setOrganization(e.target.value)}
                placeholder="acme"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={invalid('organization')}
              />
              {c.errors.organization ? <FieldError>{c.errors.organization}</FieldError> : null}
            </Field>
          ) : null}
        </FieldGroup>
      </Step>

      <Step
        n={5}
        title="Decide who can install it"
        description="Installing the App is how an organisation connects its repositories to squash."
      >
        <FieldSet>
          <FieldLegend variant="label" className="sr-only">
            Visibility
          </FieldLegend>
          <RadioGroup
            value={c.visibility}
            onValueChange={(v) => c.setVisibility(v as 'private' | 'public')}
            className="sm:grid-cols-2"
          >
            <ChoiceCard
              value="private"
              title="Only the owner"
              description="Private App. Only the account that owns it can install it."
            />
            <ChoiceCard
              value="public"
              title="Any account"
              description="Public App. Needed if squash should review more than one organisation."
            />
          </RadioGroup>
        </FieldSet>
      </Step>

      <Step
        n={6}
        title="Check where GitHub will send events"
        description="GitHub delivers pull request events to this address, so it has to reach this server from the internet."
      >
        <div className="flex flex-col gap-4">
          <Field>
            <FieldTitle>Webhook URL</FieldTitle>
            {webhookUrl ? <CopyField value={webhookUrl} /> : <div className="h-8 rounded-md border bg-muted/50" />}
            <FieldDescription>
              Wrong address? Set <code>SQUASH_URL</code> to the public URL and restart squash.
            </FieldDescription>
          </Field>
          {local ? <LocalWebhookNotice baseUrl={baseUrl} webhookUrl={webhookUrl} proxy={c.proxy} /> : null}
          <Field data-invalid={invalid('webhookProxyUrl')}>
            <FieldLabel htmlFor="proxy-url">
              Webhook proxy URL <span className="font-normal text-muted-foreground">(optional)</span>
            </FieldLabel>
            <Input
              id="proxy-url"
              type="url"
              value={c.proxy}
              onChange={(e) => c.setProxy(e.target.value)}
              placeholder="https://smee.io/abc123"
              className="font-mono"
              autoComplete="off"
              aria-invalid={invalid('webhookProxyUrl')}
            />
            <FieldDescription>GitHub sends events here instead. Leave empty when squash is public.</FieldDescription>
            {c.errors.webhookProxyUrl ? <FieldError>{c.errors.webhookProxyUrl}</FieldError> : null}
          </Field>
        </div>
      </Step>

      <Step
        n={7}
        title="Create it on GitHub"
        description="GitHub shows you the App before creating it. Confirm there and you’ll come straight back here, ready to sign in."
      >
        <div className="flex flex-col items-start gap-3">
          {conflictNotice}
          {c.formError ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>GitHub App not created</AlertTitle>
              <AlertDescription>{c.formError}</AlertDescription>
            </Alert>
          ) : null}
          {c.manifest && c.manifest.warnings.length > 0 ? (
            <Alert>
              <TriangleAlertIcon className="text-warning" />
              <AlertTitle>Read this before you go to GitHub</AlertTitle>
              <AlertDescription className="flex flex-col *:mb-0! items-start gap-3">
                <ul className="flex list-disc flex-col gap-1.5 pl-4">
                  {c.manifest.warnings.map((w) => (
                    <li key={w} className="text-pretty">
                      {w}
                    </li>
                  ))}
                </ul>
                <p>You can carry on and fix this later in the App’s settings on GitHub.</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" onClick={() => c.githubForm.current?.submit()}>
                    <GitHubIcon data-icon="inline-start" />
                    Continue to GitHub
                  </Button>
                  <Button type="button" variant="ghost" onClick={() => c.setManifest(null)}>
                    Change something
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : (
            <Button type="submit" size="lg" className="h-10 px-4" disabled={c.pending || conflict}>
              {c.pending ? <Spinner data-icon="inline-start" /> : <GitHubIcon data-icon="inline-start" />}
              {c.pending ? 'Opening GitHub…' : 'Create GitHub App'}
            </Button>
          )}
        </div>
      </Step>
    </>
  )
}

/** GitHub can't deliver webhooks to a local/private SQUASH_URL: how to get them here anyway. */
function LocalWebhookNotice({ baseUrl, webhookUrl, proxy }: { baseUrl: string; webhookUrl: string; proxy: string }) {
  return (
    <Alert>
      <TriangleAlertIcon className="text-warning" />
      <AlertTitle>GitHub can’t reach this address</AlertTitle>
      <AlertDescription className="flex min-w-0 flex-col *:mb-0! gap-2">
        <p>
          <code>{baseUrl}</code> is local or private. Sign-in and installs will work, but pull request events won’t
          arrive, so nothing gets reviewed. Either set <code>SQUASH_URL</code> to a public address and restart, or
          create a channel at{' '}
          <a href="https://smee.io" target="_blank" rel="noreferrer">
            smee.io
          </a>
          , paste its URL below, and forward it here:
        </p>
        <CopyField
          className="w-full min-w-0"
          value={`npx smee-client -u ${proxy.trim() || '<smee url>'} -t ${webhookUrl}`}
        />
      </AlertDescription>
    </Alert>
  )
}

function ChoiceCard({
  value,
  title,
  description,
  badge,
}: {
  value: string
  title: string
  description: string
  badge?: ReactNode
}) {
  return (
    <FieldLabel htmlFor={`choice-${value}`} className="has-data-[state=checked]:border-foreground/40">
      <Field orientation="horizontal">
        <FieldContent>
          <FieldTitle className="flex-wrap">
            {title}
            {badge}
          </FieldTitle>
          <FieldDescription>{description}</FieldDescription>
        </FieldContent>
        <RadioGroupItem value={value} id={`choice-${value}`} />
      </Field>
    </FieldLabel>
  )
}

function Configured({
  status,
  justFinished,
  instanceAdmin,
}: {
  status: SetupStatus
  justFinished: boolean
  instanceAdmin: boolean
}) {
  const fromEnv = status.configSource === 'env'
  return (
    <FocusLayout>
      <div className="flex flex-col gap-4">
        <p className="font-mono text-eyebrow text-muted-foreground">setup</p>
        <h1 className="text-title">squash is already connected to GitHub</h1>
        {fromEnv ? (
          <p className="text-pretty text-muted-foreground">
            The GitHub App {status.app ? <span className="font-mono text-foreground">{status.app.name}</span> : null}{' '}
            comes from the <code>GITHUB_APP_*</code> environment variables, so there is nothing to set up here. To use a
            different App, change those variables and restart squash.
          </p>
        ) : (
          <p className="text-pretty text-muted-foreground">
            {justFinished ? 'Someone finished setup while you were on GitHub. ' : null}
            It uses the GitHub App{' '}
            {status.app ? <span className="font-mono text-foreground">{status.app.name}</span> : null}. Setup only runs
            once.
          </p>
        )}
        <p className="text-pretty text-muted-foreground">
          {instanceAdmin
            ? 'Webhooks not arriving, or the App’s credentials changed? Check and fix the connection on its own page.'
            : status.hasUsers
              ? 'Webhooks not arriving, or GitHub sign-in broken? An instance admin can check and fix the connection under GitHub connection in their account menu.'
              : 'Nobody has signed in yet. The first person to sign in becomes this instance’s first user.'}
        </p>
        <div className="flex flex-wrap gap-2 pt-2">
          {instanceAdmin ? (
            <Button asChild>
              <Link to="/instance/github">Manage the GitHub connection</Link>
            </Button>
          ) : (
            <Button asChild>
              <Link to="/">Continue to sign in</Link>
            </Button>
          )}
          {status.app ? (
            <Button variant="outline" asChild>
              <a href={status.app.htmlUrl} target="_blank" rel="noreferrer">
                View the App on GitHub
                <ArrowUpRightIcon data-icon="inline-end" />
              </a>
            </Button>
          ) : null}
        </div>
      </div>
    </FocusLayout>
  )
}
