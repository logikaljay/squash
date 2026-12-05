import { useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import {
  ArrowUpRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  type LucideIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CopyField } from '@/components/code'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTableFrame } from '@/components/data-table'
import { UserIdentity } from '@/components/identity'
import { Section } from '@/components/page'
import { RelativeTime } from '@/components/relative-time'
import { AppAddresses } from '@/components/setup/app-requirements'
import { CredentialFields, useCredentialForm } from '@/components/setup/existing-app-steps'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useAction } from '@/hooks/use-action'
import { errorMessage } from '@/lib/errors'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import {
  type CheckFix,
  type CheckStatus,
  type ConnectionCheck,
  type ConnectionHealth,
  type ConnectionOverview,
  checkGitHubConnection,
  type ReconnectResult,
  reconnectApp,
  reconnectAppInput,
  removeGitHubConnection,
  rotateWebhookSecret,
  setWebhookAddress,
  setWebhookAddressInput,
} from '@/server/fns/github-connection'

// The blocks of /instance/github (architecture §6, "Managing the connection"). The route composes
// them; each mutation re-runs the route loader (the overview) and the live health check.

export type Overview = Extract<ConnectionOverview, { configured: true }>

// ── health ────────────────────────────────────────────────────────────────────────────────────

/** The live check against GitHub: run on mount and after every change; never blocks the page. */
export function useConnectionHealth() {
  const check = useServerFn(checkGitHubConnection)
  const router = useRouter()
  const [health, setHealth] = useState<ConnectionHealth | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const refresh = useCallback(
    async (reload = true) => {
      setChecking(true)
      setError(null)
      try {
        // The overview (what squash received) is the route loader's: refresh it alongside.
        const [next] = await Promise.all([check(), reload ? router.invalidate() : null])
        setHealth(next)
      } catch (e) {
        setError(errorMessage(e))
      } finally {
        setChecking(false)
      }
    },
    [check, router],
  )
  useEffect(() => {
    // The loader just ran.
    void refresh(false)
  }, [refresh])
  return { health, error, checking, refresh }
}

export type HealthState = ReturnType<typeof useConnectionHealth>

const STATUS: Record<CheckStatus, { icon: LucideIcon; className: string; label: string }> = {
  ok: { icon: CircleCheckIcon, className: 'text-success', label: 'OK' },
  warning: { icon: TriangleAlertIcon, className: 'text-warning', label: 'Needs attention' },
  error: { icon: CircleXIcon, className: 'text-destructive', label: 'Problem' },
  unknown: { icon: CircleDashedIcon, className: 'text-muted-foreground', label: 'Not checked' },
}

function StatusIcon({ status, className }: { status: CheckStatus; className?: string }) {
  const s = STATUS[status]
  return (
    <>
      <s.icon aria-hidden className={cn('size-4 shrink-0', s.className, className)} />
      <span className="sr-only">{s.label}: </span>
    </>
  )
}

function sameUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase()
}

/** Move keyboard focus (and the view) to a control further down the page. */
export function focusControl(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.focus({ preventScroll: true })
}

/** One line for the top of the page: how the connection is doing overall. */
export function HealthSummary({ state }: { state: HealthState }) {
  const { health, error, checking } = state
  if (error) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <StatusIcon status="unknown" />
        Couldn’t check the connection: {error}
      </p>
    )
  }
  if (!health) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Spinner /> Checking with GitHub…
      </p>
    )
  }
  const problems = health.checks.filter((c) => c.status === 'error' || c.status === 'warning')
  return (
    <p className="flex items-center gap-2 text-sm" role="status" aria-busy={checking}>
      <StatusIcon status={health.status === 'unknown' && problems.length === 0 ? 'unknown' : health.status} />
      {problems.length === 0 ? (
        health.status === 'ok' ? (
          'Everything checks out.'
        ) : (
          'Nothing wrong found, but not everything could be checked.'
        )
      ) : (
        <a href="#health" className="underline underline-offset-4">
          {problems.length === 1 ? '1 thing needs attention' : `${problems.length} things need attention`}
        </a>
      )}
    </p>
  )
}

const FIX_LABEL: Record<Exclude<CheckFix, 'app_settings'>, { label: string; target: string }> = {
  webhook_address: { label: 'Update webhook address', target: 'webhook-update' },
  rotate_secret: { label: 'Rotate webhook secret', target: 'secret-rotate' },
  credentials: { label: 'Update credentials', target: 'credentials-open' },
}

function CheckRow({ check, settingsUrl }: { check: ConnectionCheck; settingsUrl: string }) {
  const fix = check.fix
  return (
    <li className="flex gap-3 px-3 py-3">
      <StatusIcon status={check.status} className="mt-0.5" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-sm font-medium text-pretty">
          {check.title}
          {check.at ? (
            <>
              {' '}
              <RelativeTime date={check.at} className="font-normal text-muted-foreground" />
            </>
          ) : null}
        </p>
        {check.detail ? (
          <p className="text-sm text-pretty text-muted-foreground [overflow-wrap:anywhere]">{check.detail}</p>
        ) : null}
        {fix && check.status !== 'ok' ? (
          <div className="pt-1">
            {fix === 'app_settings' ? (
              <Button asChild variant="outline" size="sm">
                <a href={settingsUrl} target="_blank" rel="noreferrer">
                  Open the App’s settings
                  <ArrowUpRightIcon data-icon="inline-end" />
                </a>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  // The credentials form opens behind a button: open it rather than just pointing at it.
                  if (fix === 'credentials') document.getElementById(FIX_LABEL[fix].target)?.click()
                  else focusControl(FIX_LABEL[fix].target)
                }}
              >
                {FIX_LABEL[fix].label}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </li>
  )
}

const GROUPS: { id: ConnectionCheck['group']; title: string }[] = [
  { id: 'webhook', title: 'Webhook' },
  { id: 'deliveries', title: 'Deliveries' },
  { id: 'credentials', title: 'Credentials' },
  { id: 'permissions', title: 'Permissions and events' },
]

export function HealthSection({ state, settingsUrl }: { state: HealthState; settingsUrl: string }) {
  const { health, error, checking, refresh } = state
  return (
    <Section
      id="health"
      title="Health"
      description={
        health ? (
          <>
            Checked with GitHub <RelativeTime date={health.checkedAt} />.
          </>
        ) : (
          'squash signs in as the App and asks GitHub how it is set up.'
        )
      }
      actions={
        <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={checking}>
          {checking ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
          {checking ? 'Checking…' : 'Check again'}
        </Button>
      }
    >
      {error ? (
        <Alert>
          <TriangleAlertIcon className="text-warning" />
          <AlertTitle>Couldn’t check the connection</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : !health ? (
        <div className="flex flex-col gap-2" aria-hidden>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      ) : (
        <div className={cn('flex flex-col gap-4', checking && 'opacity-60')} aria-busy={checking}>
          {GROUPS.map((group) => {
            const checks = health.checks.filter((c) => c.group === group.id)
            if (checks.length === 0) return null
            return (
              <section key={group.id} aria-label={group.title} className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">{group.title}</h3>
                <ul className="flex flex-col divide-y rounded-lg border">
                  {checks.map((c) => (
                    <CheckRow key={c.id} check={c} settingsUrl={health.app?.settingsUrl ?? settingsUrl} />
                  ))}
                </ul>
              </section>
            )
          })}
        </div>
      )}
    </Section>
  )
}

// ── webhook address ───────────────────────────────────────────────────────────────────────────

export function WebhookAddressSection({ overview, health }: { overview: Overview; health: HealthState }) {
  const [target, setTarget] = useState<'server' | 'proxy'>(overview.proxyUrl ? 'proxy' : 'server')
  const [proxy, setProxy] = useState(overview.proxyUrl ?? '')
  const [proxyError, setProxyError] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const update = useAction(setWebhookAddress, {
    onSuccess: async (result) => {
      if (result.ok) {
        toast.success('Webhook address updated')
        setFailure(null)
      } else setFailure(result.message)
      await health.refresh()
    },
  })

  const onGitHub = health.health?.hook?.url ?? null
  const hookKnown = health.health?.hook !== undefined && health.health?.hook !== null
  const wrong = hookKnown && (!onGitHub || !sameUrl(onGitHub, overview.expectedWebhookUrl))
  const chosen = target === 'proxy' ? proxy.trim() : overview.webhookUrl
  const forward = `npx smee-client -u ${proxy.trim() || '<proxy url>'} -t ${overview.webhookUrl}`

  async function submit(e: FormEvent) {
    e.preventDefault()
    setFailure(null)
    const input = target === 'proxy' ? { target, proxyUrl: proxy.trim() } : { target }
    const parsed = setWebhookAddressInput.safeParse(input)
    if (!parsed.success) {
      setProxyError('Use a full URL, like https://smee.io/abc123.')
      document.getElementById('webhook-proxy-url')?.focus()
      return
    }
    setProxyError(null)
    await update.run({ data: parsed.data })
  }

  return (
    <Section
      id="webhook"
      title="Webhook address"
      description="Where GitHub sends pull request events. squash only reviews what it hears about."
    >
      <div className="flex flex-col gap-1 rounded-lg border px-3 py-2.5">
        <span className="text-xs text-muted-foreground">On GitHub now</span>
        {health.health === null && !health.error ? (
          <Skeleton className="h-5 w-3/4" />
        ) : hookKnown ? (
          <span className="flex min-w-0 items-start gap-2">
            <StatusIcon status={wrong ? 'error' : 'ok'} className="mt-0.5" />
            <span className="min-w-0 font-mono text-sm [overflow-wrap:anywhere]">{onGitHub ?? 'No address'}</span>
          </span>
        ) : (
          <span className="text-sm text-muted-foreground">Unknown: GitHub didn’t say. See Health below.</span>
        )}
      </div>

      {wrong ? (
        <Alert variant="destructive">
          <CircleXIcon />
          <AlertTitle>GitHub sends webhooks to the wrong address</AlertTitle>
          <AlertDescription>
            <p className="[overflow-wrap:anywhere]">
              squash expects them at <span className="font-mono">{overview.expectedWebhookUrl}</span>, so pull requests
              aren’t being reviewed. Choose where they should go and update it below.
            </p>
          </AlertDescription>
        </Alert>
      ) : null}

      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <FieldSet>
          <FieldLegend variant="label" className="sr-only">
            Send webhooks to
          </FieldLegend>
          <RadioGroup value={target} onValueChange={(v) => setTarget(v as 'server' | 'proxy')}>
            <FieldLabel htmlFor="webhook-target-server" className="has-data-[state=checked]:border-foreground/40">
              <Field orientation="horizontal">
                <FieldContent className="min-w-0">
                  <FieldTitle>This server</FieldTitle>
                  <FieldDescription className="font-mono [overflow-wrap:anywhere]">
                    {overview.webhookUrl}
                  </FieldDescription>
                </FieldContent>
                <RadioGroupItem value="server" id="webhook-target-server" />
              </Field>
            </FieldLabel>
            <FieldLabel htmlFor="webhook-target-proxy" className="has-data-[state=checked]:border-foreground/40">
              <Field orientation="horizontal">
                <FieldContent className="min-w-0">
                  <FieldTitle>A webhook proxy</FieldTitle>
                  <FieldDescription>
                    For a squash GitHub can’t reach, such as one on your laptop. A smee.io channel receives the events
                    and a small forwarder passes them on to this server.
                  </FieldDescription>
                </FieldContent>
                <RadioGroupItem value="proxy" id="webhook-target-proxy" />
              </Field>
            </FieldLabel>
          </RadioGroup>
        </FieldSet>

        {target === 'server' && !overview.publiclyReachable ? (
          <p className="flex items-start gap-2 text-sm text-pretty text-muted-foreground">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>
              <span className="font-mono text-foreground">{overview.baseUrl}</span> is a local or private address, so
              GitHub can’t deliver to it. Use a webhook proxy, or set <code>SQUASH_URL</code> to a public address and
              restart squash.
            </span>
          </p>
        ) : null}

        {target === 'proxy' ? (
          <div className="flex flex-col gap-4">
            <Field data-invalid={proxyError ? true : undefined}>
              <FieldLabel htmlFor="webhook-proxy-url">Webhook proxy URL</FieldLabel>
              <Input
                id="webhook-proxy-url"
                type="url"
                inputMode="url"
                value={proxy}
                onChange={(e) => setProxy(e.target.value)}
                placeholder="https://smee.io/abc123"
                className="font-mono placeholder:font-sans"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={proxyError ? true : undefined}
              />
              {proxyError ? (
                <FieldError>{proxyError}</FieldError>
              ) : (
                <FieldDescription>
                  Create a channel at{' '}
                  <a href="https://smee.io" target="_blank" rel="noreferrer" className="underline underline-offset-4">
                    smee.io
                  </a>{' '}
                  and paste its URL.
                </FieldDescription>
              )}
            </Field>
            <Field>
              <FieldTitle>Then keep this running where it can reach squash</FieldTitle>
              <CopyField value={forward} className="w-full min-w-0" />
            </Field>
          </div>
        ) : null}

        {failure ? (
          <Alert variant="destructive">
            <CircleXIcon />
            <AlertTitle>Webhook address not updated</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-col items-start gap-2">
          <Button id="webhook-update" type="submit" disabled={update.pending}>
            {update.pending ? <Spinner data-icon="inline-start" /> : null}
            Update webhook address
          </Button>
          <p className="text-sm text-pretty text-muted-foreground">
            squash sets the App’s webhook on GitHub to{' '}
            <span className="font-mono text-foreground [overflow-wrap:anywhere]">{chosen || 'the proxy'}</span>, with
            JSON payloads, TLS verification and squash’s webhook secret.
          </p>
        </div>
      </form>
    </Section>
  )
}

// ── deliveries ────────────────────────────────────────────────────────────────────────────────

export function DeliveriesSection({ overview, health }: { overview: Overview; health: HealthState }) {
  const { received } = overview
  const deliveries = health.health?.deliveries
  return (
    <Section
      id="deliveries"
      title="Recent deliveries"
      description="What GitHub sent and what reached squash: the quickest way to see why nothing is being reviewed."
    >
      <dl className="grid gap-x-6 gap-y-3 rounded-lg border px-3 py-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Last received by squash</dt>
          <dd className="text-sm">
            {received.lastAt ? (
              <>
                <RelativeTime date={received.lastAt} />{' '}
                <span className="font-mono text-muted-foreground">{received.lastEvent}</span>
              </>
            ) : (
              'Nothing yet'
            )}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">In the last 24 hours</dt>
          <dd className="num text-sm">
            {formatNumber(received.last24h)} received
            {received.errors24h > 0 ? (
              <span className="text-muted-foreground">, {formatNumber(received.errors24h)} failed in squash</span>
            ) : null}
          </dd>
        </div>
      </dl>
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">GitHub’s recent deliveries</h3>
        {deliveries === undefined || (deliveries === null && health.checking) ? (
          <Skeleton className="h-24 w-full" />
        ) : deliveries === null ? (
          <p className="text-sm text-muted-foreground">
            GitHub didn’t list them. They are also under “Advanced” in the App’s settings.
          </p>
        ) : deliveries.length === 0 ? (
          <p className="text-sm text-muted-foreground">None recently. They appear once a pull request is opened.</p>
        ) : (
          <DataTableFrame>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Answer</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deliveries.slice(0, 10).map((d) => (
                  <TableRow key={d.id}>
                    <TableCell className="text-muted-foreground">
                      <RelativeTime date={d.deliveredAt} />
                    </TableCell>
                    <TableCell className="font-mono text-xs">{d.event}</TableCell>
                    <TableCell>
                      <span className="flex items-center gap-1.5">
                        <StatusIcon status={d.ok ? 'ok' : 'error'} />
                        <span className="num font-mono text-xs">{d.statusCode || '—'}</span>
                        {!d.ok && d.status ? (
                          <span className="max-w-56 truncate text-xs text-muted-foreground" title={d.status}>
                            {d.status}
                          </span>
                        ) : null}
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </DataTableFrame>
        )}
      </div>
    </Section>
  )
}

// ── webhook secret ────────────────────────────────────────────────────────────────────────────

export function WebhookSecretSection({ overview, health }: { overview: Overview; health: HealthState }) {
  const [failure, setFailure] = useState<string | null>(null)
  const rotate = useAction(rotateWebhookSecret, {
    onSuccess: async (result) => {
      if (result.ok) {
        toast.success('Webhook secret rotated')
        setFailure(null)
      } else setFailure(result.message)
      await health.refresh()
    },
  })
  const fromEnv = overview.source === 'env'
  return (
    <Section
      id="secret"
      title="Webhook secret"
      description="GitHub signs every delivery with it; squash refuses anything signed with another. Rotate it if it may have leaked."
    >
      {fromEnv ? (
        <p className="text-sm text-pretty text-muted-foreground">
          It comes from <code>GITHUB_APP_WEBHOOK_SECRET</code>. To change it, set a new value there and the same value
          as the App’s webhook secret on GitHub, then restart squash.
        </p>
      ) : (
        <>
          {overview.rotationPending ? (
            <Alert>
              <TriangleAlertIcon className="text-warning" />
              <AlertTitle>The last rotation didn’t finish</AlertTitle>
              <AlertDescription>
                GitHub didn’t confirm the new secret, so squash accepts deliveries signed with the old or the new one.
                Rotate again, or update the webhook address, to settle it.
              </AlertDescription>
            </Alert>
          ) : null}
          {failure ? (
            <Alert variant="destructive">
              <CircleXIcon />
              <AlertTitle>Webhook secret not rotated</AlertTitle>
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          ) : null}
          <div>
            <ConfirmDialog
              trigger={
                <Button id="secret-rotate" variant="outline" disabled={rotate.pending}>
                  {rotate.pending ? <Spinner data-icon="inline-start" /> : null}
                  Rotate webhook secret
                </Button>
              }
              destructive={false}
              title="Rotate the webhook secret?"
              description="squash makes a new random secret, sets it on GitHub, then saves it. Nobody needs to copy it anywhere."
              confirmLabel="Rotate webhook secret"
              onConfirm={() => rotate.run()}
            >
              The old secret keeps working for ten minutes, for deliveries already on their way. If GitHub can’t be
              reached halfway, squash says exactly where things stand.
            </ConfirmDialog>
          </div>
        </>
      )}
    </Section>
  )
}

// ── addresses only GitHub can change ──────────────────────────────────────────────────────────

export function GitHubOnlySection({ overview, settingsUrl }: { overview: Overview; settingsUrl: string }) {
  return (
    <Section
      id="addresses"
      title="Addresses to change on GitHub"
      description="GitHub doesn’t let squash read or change these. If squash moved to a new address, update them in the App’s settings."
    >
      <AppAddresses baseUrl={overview.baseUrl} title="Should be" />
      <div>
        <Button asChild variant="outline" size="sm">
          <a href={settingsUrl} target="_blank" rel="noreferrer">
            Open the App’s settings
            <ArrowUpRightIcon data-icon="inline-end" />
          </a>
        </Button>
      </div>
    </Section>
  )
}

// ── credentials ───────────────────────────────────────────────────────────────────────────────

type SwitchConfirm = Extract<ReconnectResult, { confirm: unknown }>['confirm']

function plural(n: number, one: string, many: string) {
  return `${formatNumber(n)} ${n === 1 ? one : many}`
}

export function CredentialsSection({ overview, health }: { overview: Overview; health: HealthState }) {
  const [open, setOpen] = useState(false)
  const form = useCredentialForm()
  const [confirm, setConfirm] = useState<SwitchConfirm | null>(null)
  const [warnings, setWarnings] = useState<{ slug: string; items: string[] } | null>(null)
  const action = useAction(reconnectApp, { onError: (e) => form.setFormError(errorMessage(e)) })

  async function send(confirmSwitch: boolean) {
    const parsed = reconnectAppInput.safeParse({
      ...form.credentials(),
      updateWebhook: form.values.updateWebhook,
      confirmSwitch,
    })
    if (!parsed.success) {
      form.fieldIssues(parsed.error.issues)
      return
    }
    form.reset()
    setWarnings(null)
    const result = await action.run({ data: parsed.data })
    if (!result) return
    if (!result.ok) {
      if ('confirm' in result) setConfirm(result.confirm)
      else form.showProblems(result.problems)
      return
    }
    setConfirm(null)
    form.clear()
    toast.success(result.switched ? `Switched to ${result.app.slug}` : 'Credentials updated')
    if (result.warnings.length > 0) setWarnings({ slug: result.app.slug, items: result.warnings })
    else setOpen(false)
    await health.refresh()
  }

  if (overview.source === 'env') {
    return (
      <Section id="credentials" title="Credentials">
        <p className="text-sm text-pretty text-muted-foreground">
          This App comes from the <code>GITHUB_APP_*</code> environment variables, so its credentials can’t be changed
          here. To use a new private key or client secret, or a different App, change the variables where squash runs
          and restart it.
        </p>
      </Section>
    )
  }

  return (
    <Section
      id="credentials"
      title="Credentials"
      description="Generated a new private key or client secret on GitHub, or moving to a different App? Enter the App’s credentials again; squash checks them with GitHub before saving."
    >
      {warnings ? (
        <Alert role="status">
          <CircleCheckIcon className="text-success" />
          <AlertTitle>
            Saved. Fix these on GitHub for <span className="font-mono">{warnings.slug}</span>
          </AlertTitle>
          <AlertDescription>
            <ul className="flex list-disc flex-col gap-1.5 pl-4">
              {warnings.items.map((w) => (
                <li key={w} className="text-pretty">
                  {w}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      {!open ? (
        <div>
          <Button
            id="credentials-open"
            variant="outline"
            onClick={() => {
              setOpen(true)
              setWarnings(null)
              setTimeout(() => focusControl('existing-app-id'), 0)
            }}
          >
            Update credentials
          </Button>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void send(false)
          }}
          noValidate
          className="flex flex-col gap-5 rounded-lg border p-4"
        >
          <CredentialFields form={form} disabled={action.pending} />
          <Field orientation="horizontal" className="items-start">
            <Checkbox
              id="reconnect-update-webhook"
              checked={form.values.updateWebhook}
              onCheckedChange={(checked) => form.set('updateWebhook', checked === true)}
              disabled={action.pending}
              className="mt-0.5"
            />
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="reconnect-update-webhook">Also set the App’s webhook on GitHub</FieldLabel>
              <FieldDescription>
                Points it at{' '}
                <span className="font-mono text-foreground [overflow-wrap:anywhere]">
                  {overview.expectedWebhookUrl}
                </span>{' '}
                and sets the webhook secret you entered. Leave it off if another squash still uses that App.
              </FieldDescription>
            </div>
          </Field>
          {form.blocked.length > 0 || form.formError ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>Credentials not saved</AlertTitle>
              <AlertDescription>
                <ul className="flex list-disc flex-col gap-1 pl-4">
                  {[...form.blocked, ...(form.formError ? [form.formError] : [])].map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : Object.keys(form.errors).length > 0 ? (
            <p className="text-sm text-destructive" role="alert">
              Fix the highlighted fields and try again. Nothing was saved.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={action.pending}>
              {action.pending ? <Spinner data-icon="inline-start" /> : null}
              {action.pending ? 'Checking with GitHub…' : 'Check and save credentials'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={action.pending}
              onClick={() => {
                setOpen(false)
                form.clear()
                form.reset()
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(v) => {
          if (!v) setConfirm(null)
        }}
        title={confirm ? `Switch to ${confirm.to.slug}?` : 'Switch App?'}
        description={
          confirm ? (
            <>
              These are the credentials of a different App. squash would stop using{' '}
              <span className="font-mono text-foreground">{confirm.from.slug}</span> and use{' '}
              <span className="font-mono text-foreground">{confirm.to.slug}</span> instead.
            </>
          ) : null
        }
        confirmText={confirm?.to.slug}
        confirmLabel="Switch App"
        onConfirm={() => send(true)}
      >
        {confirm ? <SwitchConsequences confirm={confirm} /> : null}
      </ConfirmDialog>
    </Section>
  )
}

function SwitchConsequences({ confirm }: { confirm: SwitchConfirm }) {
  const { impact, from, to } = confirm
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-4">
      <li>
        {impact.orgs > 0 ? (
          <>
            {plural(impact.orgs, 'organisation', 'organisations')} in {plural(impact.teams, 'team', 'teams')} lose their
            connection: installations of <span className="font-mono">{from.slug}</span> mean nothing to{' '}
            <span className="font-mono">{to.slug}</span>. Each team reconnects by installing it from its Organisations
            page; settings, rules and review history are kept.
          </>
        ) : (
          <>No organisation is connected yet, so nothing needs reconnecting.</>
        )}
      </li>
      <li>
        squash stops listening to <span className="font-mono">{from.slug}</span>, so nothing is reviewed until teams
        install <span className="font-mono">{to.slug}</span>.
      </li>
      <li>
        People stay signed in to squash, but GitHub asks them to sign in again the next time squash needs their account
        {impact.sessions > 0 ? ` (${plural(impact.sessions, 'session', 'sessions')})` : ''}.
      </li>
    </ul>
  )
}

// ── removal ───────────────────────────────────────────────────────────────────────────────────

export function RemoveSection({ overview }: { overview: Overview }) {
  const remove = useAction(removeGitHubConnection, {
    invalidate: false,
    onSuccess: (result) => {
      toast.success('Connection removed')
      window.location.assign(result.setupPath)
    },
  })
  if (overview.source === 'env') {
    return (
      <Section id="remove" title="Remove the connection">
        <p className="text-sm text-pretty text-muted-foreground">
          The App comes from environment variables. To disconnect squash from it, remove the <code>GITHUB_APP_*</code>{' '}
          variables and restart squash; it then starts in first-run setup.
        </p>
      </Section>
    )
  }
  return (
    <Section
      id="remove"
      title="Remove the connection"
      description="squash forgets the App’s credentials and goes back to first-run setup, where you connect an App again."
    >
      <div>
        <ConfirmDialog
          trigger={<Button variant="destructive">Remove connection</Button>}
          title="Remove the GitHub connection?"
          description={
            <>
              squash forgets the credentials of <span className="font-mono text-foreground">{overview.app.slug}</span>.
              The App itself stays on GitHub.
            </>
          }
          confirmText={overview.app.slug}
          confirmLabel="Remove connection"
          onConfirm={() => remove.run({ data: { confirm: overview.app.slug } })}
        >
          <div className="flex flex-col gap-2">
            <p className="font-medium text-foreground">What stops</p>
            <ul className="flex list-disc flex-col gap-1 pl-4">
              <li>Signing in, for anyone without a squash session.</li>
              <li>Webhooks: GitHub’s deliveries are refused, so pull requests aren’t reviewed.</li>
              <li>Reviews already queued, and syncing repositories.</li>
            </ul>
            <p className="font-medium text-foreground">What’s kept</p>
            <ul className="flex list-disc flex-col gap-1 pl-4">
              <li>Teams, members, models, settings, rules and review history.</li>
              <li>Connected organisations: connect the same App again and they carry on.</li>
            </ul>
            <p>You go straight to setup with a fresh setup link, so you don’t need the server log.</p>
          </div>
        </ConfirmDialog>
      </div>
    </Section>
  )
}

// ── who manages it ────────────────────────────────────────────────────────────────────────────

export function AdminsSection({ overview }: { overview: Overview }) {
  const { users, envLogins } = overview.admins
  return (
    <Section
      id="admins"
      title="Instance admins"
      count={users.length + envLogins.filter((l) => !users.some((u) => u.login.toLowerCase() === l)).length}
      description="Who can open this page. Team owners can’t, unless they are instance admins too."
    >
      <ul className="flex flex-col divide-y rounded-lg border">
        {users.map((u) => (
          <li key={u.login} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <UserIdentity login={u.login} avatarUrl={u.avatarUrl} />
            <Badge variant="outline" className="font-normal">
              First account
            </Badge>
          </li>
        ))}
        {envLogins.map((login) => (
          <li key={`env-${login}`} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <span className="min-w-0 truncate font-mono text-sm">{login}</span>
            <Badge variant="outline" className="font-normal">
              SQUASH_ADMINS
            </Badge>
          </li>
        ))}
      </ul>
      <p className="text-sm text-pretty text-muted-foreground">
        Add more by listing their GitHub logins in <code>SQUASH_ADMINS</code> and restarting squash. That also works
        when nobody here can sign in any more.
      </p>
    </Section>
  )
}

export function AppSummary({
  overview,
  health,
  settingsUrl,
}: {
  overview: Overview
  health: HealthState
  settingsUrl: string
}) {
  const owner = health.health?.app?.owner
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="min-w-0 font-mono text-lg font-medium [overflow-wrap:anywhere]">{overview.app.slug}</p>
          <p className="text-sm text-muted-foreground">
            {overview.app.name !== overview.app.slug ? <>{overview.app.name} · </> : null}
            App ID <span className="num font-mono text-foreground">{overview.app.appId}</span>
            {owner ? (
              <>
                {' '}
                · owned by <span className="font-mono text-foreground">{owner}</span>
              </>
            ) : null}
          </p>
        </div>
        <Badge variant="outline" className="font-normal">
          {overview.source === 'env' ? 'From environment variables' : 'Set up in squash'}
        </Badge>
      </div>
      <HealthSummary state={health} />
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" size="sm">
          <a href={settingsUrl} target="_blank" rel="noreferrer">
            App settings
            <ArrowUpRightIcon data-icon="inline-end" />
          </a>
        </Button>
        <Button asChild variant="outline" size="sm">
          <a href={overview.app.installUrl} target="_blank" rel="noreferrer">
            Install page
            <ArrowUpRightIcon data-icon="inline-end" />
          </a>
        </Button>
      </div>
    </div>
  )
}

/** Before GitHub has answered, the settings link is guessed from the App's public page. */
export function fallbackSettingsUrl(overview: Overview): string {
  return `${overview.githubUrl}/settings/apps/${encodeURIComponent(overview.app.slug)}`
}
