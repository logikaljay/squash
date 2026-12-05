import { randomBytes } from 'node:crypto'
import { and, count, desc, eq, gte } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { appUrls } from '@/lib/github-app'
import { defaultFetch, type FetchLike } from '../auth/web'
import { issueSetupToken } from '../boot'
import { getDb } from '../db/client'
import { type User, webhookDeliveries } from '../db/schema'
import { type Env, getEnv } from '../env'
import { type InstanceAdminSummary, listInstanceAdmins, requireInstanceAdminUser } from '../instance/admins'
import { writeInstanceValue } from '../instance/store'
import {
  type AppResponse,
  appJwt,
  appSettingsUrl,
  checkClientSecret,
  getJson,
  type HookConfigResponse,
  type HookDeliveryResponse,
  isHttpUrl,
  sameUrl,
  updateHookConfig,
} from './app-api'
import { resetGitHubClients } from './client'
import {
  deleteStoredGitHubAppConfig,
  type GitHubAppConfig,
  getGitHubAppConfig,
  getGitHubAppConfigSource,
  githubUrls,
  writeGitHubAppConfig,
} from './config'
import {
  type AppIdentity,
  getAppIdentity,
  getWebhookProxy,
  IDENTITY_KEY,
  type SwitchImpact,
  saveAppConnection,
  setWebhookProxy,
  switchImpact,
} from './connection'
import {
  type ExistingAppInput,
  type ExistingAppProblem,
  permissionProblems,
  setVerifiedAppWebhook,
  verifyExistingApp,
} from './existing-app'
import { isPubliclyReachable } from './manifest'
import { clearRotation, PREVIOUS_SECRET_GRACE_MS, ROTATION_KEY, readRotation, writeRotation } from './webhook-secret'

// Managing the GitHub connection after setup (architecture §6, /instance/github). Every function
// takes the signed-in user and checks they are an instance admin (instance/admins.ts) before
// anything else; server functions in fns/github-connection.ts are thin wrappers.
//
// GitHub is only ever called as the App (JWT), through app-api.ts. Secrets (client secret, private
// key, webhook secret) never appear in a result, an error or a log line; the one token a result does
// carry is the new one-time setup token handed to the admin who removed the connection.

export interface ManageDeps {
  fetch?: FetchLike
  env?: Env
}

/** GitHub calls made while someone waits on the page give up after this long. */
const GITHUB_TIMEOUT_MS = 10_000

function fetcher(deps: ManageDeps): FetchLike {
  const base = deps.fetch ?? defaultFetch()
  return (input, init) => base(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(GITHUB_TIMEOUT_MS) })
}

const ENV_MANAGED =
  'This App comes from the GITHUB_APP_* environment variables. Change them where squash runs and restart it.'

async function requireConfig(): Promise<{ config: GitHubAppConfig; source: 'env' | 'database' }> {
  const config = await getGitHubAppConfig()
  const source = await getGitHubAppConfigSource()
  if (!config || !source) {
    throw new AppError('CONFLICT', 'squash isn’t connected to a GitHub App. Set one up on the setup page.')
  }
  return { config, source }
}

function forwardCommand(proxy: string, target: string): string {
  return `npx smee-client -u ${proxy} -t ${target}`
}

// ── overview (no GitHub calls) ─────────────────────────────────────────────────────────────────

export type ConnectionOverview =
  | { configured: false }
  | {
      configured: true
      /** `env`: GITHUB_APP_* variables (credentials can't be changed here); `database`: set up in squash. */
      source: 'env' | 'database'
      app: { appId: number; slug: string; name: string; htmlUrl: string; installUrl: string }
      /** This server's public base URL (SQUASH_URL) and the addresses an App for it must use. */
      baseUrl: string
      webhookUrl: string
      callbackUrl: string
      setupUrl: string
      /** The remembered webhook proxy, if any, and where the App's webhook should point. */
      proxyUrl: string | null
      expectedWebhookUrl: string
      /** `npx smee-client …` for the remembered proxy. */
      forwardCommand: string | null
      publiclyReachable: boolean
      githubUrl: string
      /** Verified deliveries squash recorded (unsigned ones are refused before they are recorded). */
      received: { lastAt: Date | null; lastEvent: string | null; last24h: number; errors24h: number }
      /** What switching to a different App would disconnect. */
      impact: SwitchImpact
      /** A rotation squash couldn't confirm with GitHub is waiting (both secrets are accepted). */
      rotationPending: boolean
      admins: InstanceAdminSummary
    }

export async function getConnectionOverview(user: User, deps: ManageDeps = {}): Promise<ConnectionOverview> {
  requireInstanceAdminUser(user)
  const env = deps.env ?? getEnv()
  const config = await getGitHubAppConfig()
  const source = await getGitHubAppConfigSource()
  if (!config || !source) return { configured: false }
  const urls = appUrls(env.SQUASH_URL)
  const proxy = getWebhookProxy()
  const db = getDb()
  const last = db
    .select({ at: webhookDeliveries.receivedAt, event: webhookDeliveries.event, action: webhookDeliveries.action })
    .from(webhookDeliveries)
    .orderBy(desc(webhookDeliveries.receivedAt))
    .limit(1)
    .get()
  const since = new Date(Date.now() - 86_400_000)
  const day = db.select({ n: count() }).from(webhookDeliveries).where(gte(webhookDeliveries.receivedAt, since)).get()
  const errors = db
    .select({ n: count() })
    .from(webhookDeliveries)
    .where(and(gte(webhookDeliveries.receivedAt, since), eq(webhookDeliveries.status, 'error')))
    .get()
  return {
    configured: true,
    source,
    app: {
      appId: config.appId,
      slug: config.slug,
      name: config.name,
      htmlUrl: config.htmlUrl,
      installUrl: `${config.htmlUrl.replace(/\/+$/, '')}/installations/new`,
    },
    baseUrl: env.SQUASH_URL,
    webhookUrl: urls.webhook,
    callbackUrl: urls.callback,
    setupUrl: urls.setup,
    proxyUrl: proxy,
    expectedWebhookUrl: proxy ?? urls.webhook,
    forwardCommand: proxy ? forwardCommand(proxy, urls.webhook) : null,
    publiclyReachable: isPubliclyReachable(env.SQUASH_URL),
    githubUrl: githubUrls().web,
    received: {
      lastAt: last?.at ?? null,
      lastEvent: last ? (last.action ? `${last.event}.${last.action}` : last.event) : null,
      last24h: day?.n ?? 0,
      errors24h: errors?.n ?? 0,
    },
    impact: switchImpact(),
    rotationPending: Boolean(readRotation().pending),
    admins: listInstanceAdmins(env),
  }
}

// ── health check (live, against GitHub) ────────────────────────────────────────────────────────

export type CheckStatus = 'ok' | 'warning' | 'error' | 'unknown'
/** What fixes a failing check: a control on the page, or the App's settings on GitHub. */
export type CheckFix = 'webhook_address' | 'rotate_secret' | 'credentials' | 'app_settings'
export type CheckGroup = 'credentials' | 'permissions' | 'webhook' | 'deliveries'

export interface ConnectionCheck {
  id: string
  group: CheckGroup
  status: CheckStatus
  title: string
  /** What it means and what to do, in plain words. */
  detail: string | null
  fix: CheckFix | null
  /** A moment the check is about (shown relative to now). */
  at: Date | null
}

export interface DeliverySummary {
  id: number
  deliveredAt: string
  event: string
  statusCode: number
  /** GitHub's own wording, e.g. "OK" or "Invalid HTTP Response: 401". */
  status: string
  redelivery: boolean
  ok: boolean
}

export interface ConnectionHealth {
  checkedAt: Date
  /** The worst status of all checks. */
  status: CheckStatus
  /** From GitHub, when it accepted the credentials. */
  app: { name: string; slug: string; owner: string | null; ownerType: string | null; settingsUrl: string } | null
  /** The App's webhook as GitHub reports it (the secret only as present or not). */
  hook: { url: string | null; contentType: string | null; verifiesTls: boolean; hasSecret: boolean } | null
  checks: ConnectionCheck[]
  /** GitHub's recent deliveries of the App's webhook, newest first; null when they couldn't be read. */
  deliveries: DeliverySummary[] | null
}

const RANK: Record<CheckStatus, number> = { ok: 0, unknown: 1, warning: 2, error: 3 }

function worst(checks: ConnectionCheck[]): CheckStatus {
  return checks.reduce<CheckStatus>((w, c) => (RANK[c.status] > RANK[w] ? c.status : w), 'ok')
}

function check(
  id: string,
  group: CheckGroup,
  status: CheckStatus,
  title: string,
  detail: string | null = null,
  fix: CheckFix | null = null,
  at: Date | null = null,
): ConnectionCheck {
  return { id, group, status, title, detail, fix, at }
}

function deliverySucceeded(code: number): boolean {
  return code >= 200 && code < 400
}

/** Why GitHub's last delivery failed, from the status code our receiver (or whatever answered) gave. */
function diagnoseDelivery(d: DeliverySummary, expected: string, configured: boolean): ConnectionCheck {
  const at = new Date(d.deliveredAt)
  const title = 'GitHub’s last delivery failed'
  if (d.statusCode === 401) {
    return check(
      'github_deliveries',
      'deliveries',
      'error',
      title,
      `squash answered 401: the delivery wasn’t signed with the webhook secret squash has. Update the webhook address below: squash sets its own secret on GitHub along with the address.`,
      'webhook_address',
      at,
    )
  }
  if (d.statusCode === 503 && configured) {
    return check(
      'github_deliveries',
      'deliveries',
      'warning',
      title,
      'squash answered 503 because it had no GitHub App when the delivery arrived. It has one now; the next delivery should work. To replay that one, use Redeliver under “Advanced” in the App’s settings.',
      'app_settings',
      at,
    )
  }
  if (d.statusCode === 404 || d.statusCode === 405) {
    return check(
      'github_deliveries',
      'deliveries',
      'error',
      title,
      `Something answered ${d.statusCode}, so the webhook address doesn’t lead to squash’s receiver. Point it at ${expected} below.`,
      'webhook_address',
      at,
    )
  }
  if (d.statusCode === 0 || d.statusCode >= 500) {
    return check(
      'github_deliveries',
      'deliveries',
      'error',
      title,
      `GitHub couldn’t deliver to the webhook address (${d.status || `status ${d.statusCode}`}). Check that it reaches this server from the internet, or use a webhook proxy below.`,
      'webhook_address',
      at,
    )
  }
  return check(
    'github_deliveries',
    'deliveries',
    'error',
    title,
    `It was answered ${d.statusCode}${d.status ? ` (${d.status})` : ''}. See “Advanced” in the App’s settings for the full request and response.`,
    'app_settings',
    at,
  )
}

export async function checkConnection(user: User, deps: ManageDeps = {}): Promise<ConnectionHealth> {
  requireInstanceAdminUser(user)
  const env = deps.env ?? getEnv()
  const fetchFn = fetcher(deps)
  const { config, source } = await requireConfig()
  const api = githubUrls().api
  const ours = appUrls(env.SQUASH_URL).webhook
  const proxy = getWebhookProxy()
  const expected = proxy ?? ours
  const checkedAt = new Date()
  const credentialsFix: CheckFix = source === 'database' ? 'credentials' : 'app_settings'
  const unknownRest = (why: string): ConnectionCheck[] => [
    check('permissions', 'permissions', 'unknown', 'Permissions and events not checked', why),
    check('webhook_url', 'webhook', 'unknown', 'Webhook not checked', why),
  ]
  const done = (checks: ConnectionCheck[], rest: Partial<ConnectionHealth> = {}): ConnectionHealth => ({
    checkedAt,
    status: worst(checks),
    app: null,
    hook: null,
    deliveries: null,
    ...rest,
    checks,
  })

  // 1. The App ID + private key, by signing in as the App.
  let jwt: string
  try {
    jwt = await appJwt(config.appId, config.privateKey)
  } catch {
    return done([
      check(
        'credentials',
        'credentials',
        'error',
        'squash can’t sign in as the App',
        source === 'database'
          ? 'Its private key can’t be used. Generate a new private key in the App’s settings and update the credentials below.'
          : `Its private key can’t be used. Generate a new private key in the App’s settings. ${ENV_MANAGED}`,
        credentialsFix,
      ),
      ...unknownRest('squash couldn’t sign in as the App.'),
    ])
  }
  let app: { status: number; body: AppResponse | null; message: string }
  try {
    app = await getJson<AppResponse>(fetchFn, `${api}/app`, jwt)
  } catch {
    return done([
      check(
        'credentials',
        'credentials',
        'unknown',
        'GitHub didn’t answer',
        `squash couldn’t reach GitHub at ${api}. Check that this server can reach it (and GITHUB_URL, for GitHub Enterprise Server), then check again.`,
      ),
      ...unknownRest('GitHub didn’t answer.'),
    ])
  }
  if (app.status === 401 || app.status === 404 || (app.body && app.body.id !== config.appId)) {
    const clock = /\('?(exp|iat)'?\)|expiration time|issued at/i.test(app.message)
      ? ' GitHub also mentioned the time: check that this server’s clock is right.'
      : ''
    return done([
      check(
        'credentials',
        'credentials',
        'error',
        'GitHub rejects the App ID and private key',
        `The private key may have been deleted, or the App itself.${clock} ${
          source === 'database'
            ? 'Generate a new private key in the App’s settings and update the credentials below.'
            : `Generate a new private key in the App’s settings. ${ENV_MANAGED}`
        } Until then squash can’t post reviews or sync repositories.`,
        credentialsFix,
      ),
      ...unknownRest('GitHub didn’t accept the App’s credentials.'),
    ])
  }
  if (!app.body) {
    return done([
      check(
        'credentials',
        'credentials',
        'unknown',
        `GitHub answered ${app.status}`,
        'Try again in a minute; if it keeps happening, check GitHub’s status page.',
      ),
      ...unknownRest(`GitHub answered ${app.status}.`),
    ])
  }
  const body = app.body
  const settingsUrl = appSettingsUrl({ slug: body.slug ?? config.slug, owner: body.owner })
  const checks: ConnectionCheck[] = [
    check('credentials', 'credentials', 'ok', 'GitHub accepts the App ID and private key'),
  ]

  // 2. Everything else in parallel: sign-in credentials, the hook config, GitHub's deliveries.
  const [secret, hook, deliveries] = await Promise.all([
    body.client_id && body.client_id !== config.clientId
      ? Promise.resolve('mismatch' as const)
      : checkClientSecret(fetchFn, config.clientId, config.clientSecret),
    getJson<HookConfigResponse>(fetchFn, `${api}/app/hook/config`, jwt).catch(() => null),
    getJson<HookDeliveryResponse[]>(fetchFn, `${api}/app/hook/deliveries?per_page=20`, jwt).catch(() => null),
  ])

  if (secret === 'mismatch') {
    checks.push(
      check(
        'sign_in',
        'credentials',
        'error',
        'The client ID belongs to a different App',
        `Nobody can sign in until it matches. This App’s client ID is ${body.client_id}. ${
          source === 'database' ? 'Update the credentials below.' : ENV_MANAGED
        }`,
        credentialsFix,
      ),
    )
  } else if (secret === 'rejected') {
    checks.push(
      check(
        'sign_in',
        'credentials',
        'error',
        'GitHub rejects the client secret',
        `Nobody can sign in with GitHub until it is fixed (people already signed in stay signed in). Generate a new client secret in the App’s settings, then ${
          source === 'database'
            ? 'update the credentials below.'
            : `change GITHUB_APP_CLIENT_SECRET and restart squash.`
        }`,
        credentialsFix,
      ),
    )
  } else if (secret === 'unknown') {
    checks.push(
      check(
        'sign_in',
        'credentials',
        'unknown',
        'Sign-in credentials not checked',
        'GitHub didn’t say whether the client secret is right. If signing in fails, generate a new one in the App’s settings.',
      ),
    )
  } else {
    checks.push(check('sign_in', 'credentials', 'ok', 'GitHub accepts the client ID and secret for sign-in'))
  }

  const missing = permissionProblems(body)
  checks.push(
    missing.permissions
      ? check('permissions', 'permissions', 'warning', 'Permissions are missing', missing.permissions, 'app_settings')
      : check('permissions', 'permissions', 'ok', 'The App has every permission squash needs'),
    missing.events
      ? check('events', 'permissions', 'warning', 'Events are missing', missing.events, 'app_settings')
      : check('events', 'permissions', 'ok', 'The App is subscribed to every event squash uses'),
  )

  // 3. The webhook as GitHub has it.
  let hookSummary: ConnectionHealth['hook'] = null
  if (hook?.body) {
    const h = hook.body
    const url = h.url?.trim() || ''
    hookSummary = {
      url: url || null,
      contentType: h.content_type ?? null,
      verifiesTls: String(h.insecure_ssl ?? '0') !== '1',
      hasSecret: Boolean(h.secret),
    }
    if (!url) {
      checks.push(
        check(
          'webhook_url',
          'webhook',
          'error',
          'The App’s webhook has no address',
          `GitHub has nowhere to send pull request events, so nothing is reviewed. Point it at ${expected} below.`,
          'webhook_address',
        ),
      )
    } else if (!sameUrl(url, expected)) {
      checks.push(
        check(
          'webhook_url',
          'webhook',
          'error',
          'GitHub sends webhooks to the wrong address',
          `The App’s webhook points at ${url}, but squash expects ${expected}${
            proxy ? ' (your webhook proxy)' : ''
          }. Until that changes squash won’t see pull requests. Update the webhook address below.`,
          'webhook_address',
        ),
      )
    } else {
      checks.push(
        check(
          'webhook_url',
          'webhook',
          'ok',
          proxy ? 'The webhook points at your webhook proxy' : 'The webhook points at this server',
          proxy ? `GitHub delivers to ${proxy}, which should forward to ${ours}.` : null,
        ),
      )
    }
    if (!proxy && !isPubliclyReachable(env.SQUASH_URL)) {
      checks.push(
        check(
          'reachable',
          'webhook',
          'warning',
          'GitHub can’t reach this server',
          `${env.SQUASH_URL} is a local or private address, so deliveries to it fail. Set SQUASH_URL to a public address and restart squash, or use a webhook proxy below.`,
          'webhook_address',
        ),
      )
    }
    const problems: string[] = []
    if (!h.secret) problems.push('it has no secret, and squash refuses unsigned deliveries')
    if (h.content_type === 'form') problems.push('it sends form data, and squash reads JSON')
    if (!hookSummary.verifiesTls) problems.push('it doesn’t verify TLS certificates')
    checks.push(
      problems.length > 0
        ? check(
            'webhook_settings',
            'webhook',
            !h.secret || h.content_type === 'form' ? 'error' : 'warning',
            'The webhook’s settings need fixing',
            `${problems.join('; ').replace(/^./, (c) => c.toUpperCase())}. Updating the webhook address below also sets JSON, TLS verification and squash’s secret.`,
            'webhook_address',
          )
        : check('webhook_settings', 'webhook', 'ok', 'The webhook has a secret, sends JSON and verifies TLS'),
    )
  } else if (hook?.status === 404) {
    checks.push(
      check(
        'webhook_url',
        'webhook',
        'error',
        'The App’s webhook is turned off',
        `Under “Webhook” in the App’s settings, tick Active and save, then update the webhook address here.`,
        'app_settings',
      ),
    )
  } else {
    checks.push(
      check(
        'webhook_url',
        'webhook',
        'unknown',
        'Webhook not checked',
        'squash couldn’t read the App’s webhook settings from GitHub. Check again in a minute.',
      ),
    )
  }

  // 4. Deliveries: GitHub's side, then squash's.
  let recent: DeliverySummary[] | null = null
  if (deliveries?.body && Array.isArray(deliveries.body)) {
    recent = deliveries.body
      .filter((d) => typeof d.id === 'number' && typeof d.delivered_at === 'string')
      .map((d) => ({
        id: d.id as number,
        deliveredAt: d.delivered_at as string,
        event: d.action ? `${d.event ?? 'event'}.${d.action}` : (d.event ?? 'event'),
        statusCode: typeof d.status_code === 'number' ? d.status_code : 0,
        status: typeof d.status === 'string' ? d.status.slice(0, 200) : '',
        redelivery: Boolean(d.redelivery),
        ok: typeof d.status_code === 'number' && deliverySucceeded(d.status_code),
      }))
    const latest = recent[0]
    if (!latest) {
      checks.push(
        check(
          'github_deliveries',
          'deliveries',
          'unknown',
          'GitHub hasn’t sent any webhooks recently',
          'Deliveries appear here once something happens on a repository the App is installed on, such as a pull request being opened.',
        ),
      )
    } else if (latest.ok) {
      const failed = recent.filter((d) => !d.ok).length
      checks.push(
        check(
          'github_deliveries',
          'deliveries',
          'ok',
          'GitHub’s last delivery succeeded',
          failed > 0 ? `${failed} of the last ${recent.length} failed; the list below has them.` : null,
          null,
          new Date(latest.deliveredAt),
        ),
      )
    } else {
      checks.push(diagnoseDelivery(latest, expected, true))
    }
  } else {
    checks.push(
      check(
        'github_deliveries',
        'deliveries',
        'unknown',
        'GitHub’s recent deliveries not read',
        deliveries?.status === 404
          ? 'GitHub has no webhook deliveries for this App: its webhook is off.'
          : 'squash couldn’t read them from GitHub. They are also under “Advanced” in the App’s settings.',
      ),
    )
  }

  const last = getDb()
    .select({ at: webhookDeliveries.receivedAt })
    .from(webhookDeliveries)
    .orderBy(desc(webhookDeliveries.receivedAt))
    .limit(1)
    .get()
  const latestOk = recent?.find((d) => d.ok)
  if (proxy && latestOk && (!last || last.at.getTime() < Date.parse(latestOk.deliveredAt) - 60_000)) {
    checks.push(
      check(
        'received',
        'deliveries',
        'error',
        'Deliveries reach your proxy but not squash',
        `GitHub delivered to ${proxy}, but squash hasn’t received anything since. Is the forwarder running? Run ${forwardCommand(proxy, ours)} where it can reach this server.`,
        null,
        last?.at ?? null,
      ),
    )
  } else if (last) {
    checks.push(check('received', 'deliveries', 'ok', 'squash last received a webhook', null, null, last.at))
  } else {
    checks.push(
      check(
        'received',
        'deliveries',
        recent && recent.length > 0 ? 'warning' : 'unknown',
        'squash hasn’t received a webhook yet',
        recent && recent.length > 0
          ? 'GitHub has sent deliveries, but none has reached squash with a valid signature.'
          : 'Once a pull request is opened on a watched repository, it shows up here.',
      ),
    )
  }

  return done(checks, {
    app: {
      name: body.name || config.name,
      slug: body.slug || config.slug,
      owner: body.owner?.login ?? null,
      ownerType: body.owner?.type ?? null,
      settingsUrl,
    },
    hook: hookSummary,
    deliveries: recent,
  })
}

// ── the webhook address ────────────────────────────────────────────────────────────────────────

export interface SetWebhookArgs {
  /** `server`: this instance's /api/webhooks/github. `proxy`: `proxyUrl`, which forwards here. */
  target: 'server' | 'proxy'
  proxyUrl?: string
}

export type SetWebhookResult =
  | { ok: true; url: string; proxyUrl: string | null; forwardCommand: string | null }
  | { ok: false; message: string }

/**
 * Point the App's webhook at this server or at a proxy, on GitHub: URL, JSON, verified TLS and
 * squash's own webhook secret (so a secret mismatch is fixed too). Works for env-configured Apps as
 * well: it only changes GitHub's side, plus which proxy squash remembers.
 */
export async function setWebhookAddress(
  user: User,
  args: SetWebhookArgs,
  deps: ManageDeps = {},
): Promise<SetWebhookResult> {
  requireInstanceAdminUser(user)
  const env = deps.env ?? getEnv()
  const { config } = await requireConfig()
  const ours = appUrls(env.SQUASH_URL).webhook
  let proxy: string | null = null
  if (args.target === 'proxy') {
    const raw = args.proxyUrl?.trim() ?? ''
    if (!raw || !isHttpUrl(raw)) {
      throw new AppError('BAD_REQUEST', 'Use a full URL for the webhook proxy, like https://smee.io/abc123.')
    }
    proxy = sameUrl(raw, ours) ? null : raw
  }
  const url = proxy ?? ours
  let jwt: string
  try {
    jwt = await appJwt(config.appId, config.privateKey)
  } catch {
    return { ok: false, message: 'squash can’t sign in as the App with its private key, so the webhook is unchanged.' }
  }
  const status = await updateHookConfig(fetcher(deps), jwt, { url, secret: config.webhookSecret })
  if (status >= 200 && status < 300) {
    setWebhookProxy(proxy)
    // GitHub now signs with the App's own secret: a rotation left undecided is settled.
    const rotation = readRotation()
    if (rotation.pending) writeRotation({ previous: rotation.previous })
    console.log(`[squash] the GitHub App's webhook now points at ${url}${proxy ? ' (webhook proxy)' : ''}`)
    return { ok: true, url, proxyUrl: proxy, forwardCommand: proxy ? forwardCommand(proxy, ours) : null }
  }
  if (status === 401 || status === 404) {
    return {
      ok: false,
      message: `GitHub rejected the App’s credentials (answered ${status}), so the webhook is unchanged. Check the connection’s health below.`,
    }
  }
  return {
    ok: false,
    message:
      status === 0
        ? 'GitHub didn’t answer, so squash can’t tell whether the webhook changed. Check again in a moment.'
        : `GitHub answered ${status}, so the webhook is unchanged. Try again in a minute.`,
  }
}

// ── the webhook secret ─────────────────────────────────────────────────────────────────────────

export type RotateSecretResult =
  | { ok: true }
  | {
      ok: false
      /**
       * `unchanged`: GitHub refused; both still use the old secret.
       * `unknown`: GitHub didn't answer; squash accepts both secrets until the next rotation or webhook update.
       * `github_only`: GitHub has the new secret but squash couldn't save it; squash accepts both for now.
       */
      state: 'unchanged' | 'unknown' | 'github_only'
      message: string
    }

/**
 * A new random webhook secret on GitHub and in squash. Order (webhook-secret.ts): accept the new
 * secret alongside the old one, set it on GitHub, then save it and keep accepting the old one for a
 * few minutes. A failure at any step leaves squash accepting whatever GitHub signs with.
 */
export async function rotateWebhookSecret(user: User, deps: ManageDeps = {}): Promise<RotateSecretResult> {
  requireInstanceAdminUser(user)
  const { config, source } = await requireConfig()
  if (source === 'env') {
    throw new AppError(
      'CONFLICT',
      'The webhook secret comes from GITHUB_APP_WEBHOOK_SECRET. Set a new value there and as the App’s webhook secret on GitHub, then restart squash.',
    )
  }
  const next = randomBytes(32).toString('hex')
  const before = readRotation()
  writeRotation({ ...before, pending: next })

  let jwt: string
  try {
    jwt = await appJwt(config.appId, config.privateKey)
  } catch {
    writeRotation({ previous: before.previous })
    return {
      ok: false,
      state: 'unchanged',
      message:
        'squash can’t sign in as the App with its private key. Nothing changed: GitHub and squash still use the old secret.',
    }
  }
  const status = await updateHookConfig(fetcher(deps), jwt, { secret: next })
  if (status === 0) {
    console.warn('[squash] webhook secret rotation: GitHub didn’t answer; accepting the old and the new secret')
    return {
      ok: false,
      state: 'unknown',
      message:
        'GitHub didn’t answer, so squash can’t tell whether it took the new secret. Until you rotate again (or update the webhook address), squash accepts deliveries signed with either one.',
    }
  }
  if (status < 200 || status >= 300) {
    writeRotation({ previous: before.previous })
    return {
      ok: false,
      state: 'unchanged',
      message: `GitHub refused the new secret (answered ${status}). Nothing changed: GitHub and squash still use the old secret.`,
    }
  }
  try {
    getDb().transaction((tx) => {
      writeGitHubAppConfig({ ...config, webhookSecret: next }, tx)
      writeInstanceValue(
        ROTATION_KEY,
        { previous: { secret: config.webhookSecret, until: Date.now() + PREVIOUS_SECRET_GRACE_MS } },
        tx,
      )
    })
  } catch (error) {
    console.error('[squash] webhook secret rotation: GitHub has the new secret but saving it failed', error)
    return {
      ok: false,
      state: 'github_only',
      message:
        'GitHub signs webhooks with the new secret now, but squash couldn’t save it. squash accepts both secrets for now; rotate again to finish.',
    }
  }
  console.log('[squash] webhook secret rotated (the old one is accepted for a few more minutes)')
  return { ok: true }
}

// ── credentials ("reconnect") ──────────────────────────────────────────────────────────────────

export type ReconnectArgs = Omit<ExistingAppInput, 'webhookProxyUrl'> & {
  /** Required to connect a different App than the current one (see `confirm` in the result). */
  confirmSwitch?: boolean
}

export type ReconnectResult =
  | { ok: false; problems: ExistingAppProblem[] }
  | {
      ok: false
      problems: []
      /** A different App: nothing was saved. Show what breaks, then call again with confirmSwitch. */
      confirm: { from: AppIdentity; to: AppIdentity; impact: SwitchImpact }
    }
  | {
      ok: true
      switched: boolean
      app: { slug: string; name: string; settingsUrl: string }
      warnings: string[]
      webhook: { url: string; set: boolean }
      orgsRemoved: number
      sessionsCleared: number
    }

/**
 * Re-enter an App's credentials, with the same checks as first-run setup. The same App (a rotated
 * client secret or private key): the credentials are replaced. A different App: refused until the
 * admin confirms, then connection.ts applies the switch. Not for env-configured Apps.
 */
export async function reconnectApp(user: User, args: ReconnectArgs, deps: ManageDeps = {}): Promise<ReconnectResult> {
  requireInstanceAdminUser(user)
  const { source } = await requireConfig()
  if (source === 'env') throw new AppError('CONFLICT', ENV_MANAGED)
  const result = await verifyExistingApp(
    { ...args, webhookProxyUrl: getWebhookProxy() ?? undefined },
    { fetch: fetcher(deps), env: deps.env },
  )
  if (!result.ok) return result
  const current = getAppIdentity()
  const to: AppIdentity = { appId: result.config.appId, slug: result.config.slug, name: result.config.name }
  if (current && current.appId !== to.appId && !args.confirmSwitch) {
    return { ok: false, problems: [], confirm: { from: current, to, impact: switchImpact() } }
  }
  // Re-check: the variables may have appeared, or someone removed the connection, meanwhile.
  if ((await getGitHubAppConfigSource()) !== 'database') {
    throw new AppError('CONFLICT', 'The GitHub connection changed while GitHub was answering. Reload the page.')
  }
  const { warnings, set } = args.updateWebhook
    ? await setVerifiedAppWebhook(result, fetcher(deps))
    : { warnings: result.warnings, set: false }
  const adopted = await saveAppConnection(result.config)
  console.log(
    adopted.switched
      ? `[squash] GitHub connection switched to App "${to.slug}" (id ${to.appId}) by an instance admin.`
      : `[squash] credentials of GitHub App "${to.slug}" (id ${to.appId}) updated by an instance admin.`,
  )
  return {
    ok: true,
    switched: adopted.switched,
    app: { slug: to.slug, name: to.name, settingsUrl: result.settingsUrl },
    warnings,
    webhook: { url: result.webhook.expectedUrl, set },
    orgsRemoved: adopted.orgsRemoved,
    sessionsCleared: adopted.sessionsCleared,
  }
}

// ── removal ────────────────────────────────────────────────────────────────────────────────────

/**
 * Forget the App's credentials: the instance is back in first-run setup. Orgs, teams, settings and
 * history stay; connecting the same App again resumes, a different one is a switch (connection.ts).
 * Returns a fresh setup link for the admin who did it (also printed to the log, like at boot).
 */
export async function removeConnection(user: User, args: { confirm: string }): Promise<{ setupPath: string }> {
  requireInstanceAdminUser(user)
  const { config, source } = await requireConfig()
  if (source === 'env') throw new AppError('CONFLICT', ENV_MANAGED)
  if (args.confirm.trim() !== config.slug) {
    throw new AppError('BAD_REQUEST', `Type the App’s name, ${config.slug}, to confirm.`)
  }
  getDb().transaction((tx) => {
    // Remember which App the data belongs to, so the next setup knows whether it is a switch.
    writeInstanceValue(IDENTITY_KEY, { appId: config.appId, slug: config.slug, name: config.name }, tx)
    deleteStoredGitHubAppConfig(tx)
    clearRotation(tx)
  })
  resetGitHubClients()
  console.log(`[squash] GitHub connection to App "${config.slug}" (id ${config.appId}) removed by an instance admin.`)
  const token = issueSetupToken()
  return { setupPath: `/setup?token=${encodeURIComponent(token)}` }
}
