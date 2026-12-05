import { AppError } from '@/lib/errors'
import { APP_EVENTS, APP_PERMISSIONS, appUrls } from '@/lib/github-app'
import {
  FIRST_USER_COOKIE,
  FIRST_USER_COOKIE_PATH,
  FIRST_USER_COOKIE_TTL_SEC,
  firstUserLink,
  verifyFirstUserToken,
} from '../auth/first-user'
import { hasAnyUser } from '../auth/signin'
import {
  clearCookieHeader,
  defaultFetch,
  type FetchLike,
  readCookie,
  redirect,
  shortCookieHeader,
  withQuery,
} from '../auth/web'
import { clearSetupToken, verifySetupToken } from '../boot'
import { decryptJson, encryptJson, randomToken, safeEqual, sign, verify } from '../crypto'
import { type Env, getEnv } from '../env'
import { type GitHubAppConfig, getGitHubAppConfig, getGitHubAppConfigSource, githubUrls } from './config'
import { saveAppConnection } from './connection'

// First-run wizard backend: the GitHub App *manifest flow* (architecture §6).
// https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
//
// 1. startSetup (server fn): verify the one-time setup token, build the manifest, mint a signed
//    `state` and set an HttpOnly cookie holding (setup token, nonce). The browser then POSTs a form
//    with `manifest=<json>` to `<GITHUB_URL>/settings/apps/new?state=…` (or the org variant).
// 2. GitHub creates the App and redirects to `redirect_url` = /api/setup/callback?code&state.
// 3. The callback checks state ↔ cookie nonce, re-verifies the setup token from the cookie (so a
//    server restart or a second tab can't replay it), converts the code with
//    POST /app-manifests/{code}/conversions (unauthenticated, within one hour) and saves the config.

export const SETUP_COOKIE = 'squash_setup'
const SETUP_COOKIE_PATH = '/api/setup'
const SETUP_TTL_MS = 60 * 60 * 1000 // GitHub's manifest codes live one hour too

export { APP_EVENTS, APP_PERMISSIONS }

export interface GitHubAppManifest {
  name: string
  url: string
  description: string
  hook_attributes: { url: string; active: boolean }
  redirect_url: string
  callback_urls: string[]
  setup_url: string
  setup_on_update: boolean
  public: boolean
  request_oauth_on_install: boolean
  default_permissions: Record<string, string>
  default_events: string[]
}

export function webhookUrl(env: Env = getEnv()): string {
  return appUrls(env.SQUASH_URL).webhook
}

/**
 * Whether GitHub could plausibly reach this base URL: false for localhost, loopback, private
 * (RFC 1918 / ULA / link-local) addresses, `.local`/`.internal` names and single-label hosts.
 */
export function isPubliclyReachable(baseUrl: string): boolean {
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  if (/\.(local|internal|lan|home|test|invalid)$/.test(host)) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number) as [number, number]
    if (a === 10 || a === 127 || a === 0) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false // CGNAT / tailscale
    return true
  }
  if (host.includes(':')) {
    // IPv6 literal
    return !(host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))
  }
  return host.includes('.')
}

export interface ManifestOptions {
  appName: string
  isPublic: boolean
  webhookProxyUrl?: string
}

export function buildManifest(opts: ManifestOptions, env: Env = getEnv()): GitHubAppManifest {
  const base = env.SQUASH_URL
  const urls = appUrls(base)
  return {
    name: opts.appName,
    url: urls.homepage,
    description: 'squash: self-hosted AI code review for pull requests, with your own inference.',
    // Always active: GitHub only generates a webhook secret for an active hook, and the events
    // below need one. On a localhost instance without a proxy deliveries simply fail until the
    // webhook URL is changed in the App settings (the wizard warns about this).
    hook_attributes: { url: opts.webhookProxyUrl ?? webhookUrl(env), active: true },
    redirect_url: `${base}/api/setup/callback`,
    callback_urls: [urls.callback],
    setup_url: urls.setup,
    // Send people back to squash after they change an installation (e.g. add repos) too.
    setup_on_update: true,
    public: opts.isPublic,
    // Must stay false: when true GitHub ignores setup_url.
    request_oauth_on_install: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [...APP_EVENTS],
  }
}

const ORG_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i

/** Where the browser must POST the manifest (github.com or GHES). */
export function manifestActionUrl(state: string, organization?: string): string {
  const web = githubUrls().web
  const path = organization
    ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new`
    : '/settings/apps/new'
  return `${web}${path}?state=${encodeURIComponent(state)}`
}

export interface SetupStatus {
  configured: boolean
  app: { slug: string; name: string; htmlUrl: string } | null
  signups: 'open' | 'invite'
  hasUsers: boolean
  baseUrl: string
  webhookUrl: string
  /** `env` when GITHUB_APP_* variables are set (the wizard can't change it), `database` after the wizard. */
  configSource: 'env' | 'database' | null
  /** False for localhost/private URLs: GitHub can't deliver webhooks there without a proxy. */
  publiclyReachable: boolean
  /** Web base URL of GitHub (github.com or a GHES host). */
  githubUrl: string
}

export async function getSetupStatus(env: Env = getEnv()): Promise<SetupStatus> {
  const config = await getGitHubAppConfig()
  return {
    configured: config !== null,
    app: config ? { slug: config.slug, name: config.name, htmlUrl: config.htmlUrl } : null,
    signups: env.SQUASH_SIGNUPS,
    hasUsers: hasAnyUser(),
    baseUrl: env.SQUASH_URL,
    webhookUrl: webhookUrl(env),
    configSource: await getGitHubAppConfigSource(),
    publiclyReachable: isPubliclyReachable(env.SQUASH_URL),
    githubUrl: githubUrls().web,
  }
}

export interface StartSetupArgs extends ManifestOptions {
  token: string
  organization?: string
}

export interface StartSetupResult {
  action: string
  manifest: string
  /** Human-readable caveats for the wizard to show (e.g. webhooks can't reach localhost). */
  warnings: string[]
  /** `Set-Cookie` value the caller must attach (server fn: via setCookie). */
  cookie: { name: string; value: string; path: string; maxAgeSec: number }
}

interface SetupCookie {
  token: string
  nonce: string
  /** The webhook proxy the manifest points the App at, remembered once the App exists. */
  proxy?: string
}

/** Throws FORBIDDEN for a bad token, CONFLICT when already configured. */
export async function startSetup(args: StartSetupArgs, env: Env = getEnv()): Promise<StartSetupResult> {
  if (!verifySetupToken(args.token)) {
    throw new AppError(
      'FORBIDDEN',
      'That setup link is invalid or has expired. Use the link printed in the server log.',
    )
  }
  if (await getGitHubAppConfig()) throw new AppError('CONFLICT', 'The GitHub App is already configured.')
  if (args.organization && !ORG_RE.test(args.organization)) {
    throw new AppError('BAD_REQUEST', 'organization: not a valid GitHub organisation name.')
  }
  if (args.webhookProxyUrl && !/^https?:\/\//i.test(args.webhookProxyUrl)) {
    throw new AppError('BAD_REQUEST', 'webhookProxyUrl: use an http(s) URL.')
  }
  const manifest = buildManifest(args, env)
  const nonce = randomToken(24)
  const state = sign(JSON.stringify({ n: nonce }), SETUP_TTL_MS)
  const warnings: string[] = []
  if (!args.webhookProxyUrl && !isPubliclyReachable(env.SQUASH_URL)) {
    warnings.push(
      `GitHub cannot deliver webhooks to ${env.SQUASH_URL}. Sign-in and installs will work, but reviews won't ` +
        'trigger until GitHub can reach /api/webhooks/github. Set SQUASH_URL to a public URL, or use a webhook proxy ' +
        '(e.g. a smee.io channel forwarding to /api/webhooks/github).',
    )
  }
  if (!env.SQUASH_URL.startsWith('https://') && isPubliclyReachable(env.SQUASH_URL)) {
    warnings.push('SQUASH_URL is plain http on a public host. Use https so session cookies are Secure.')
  }
  return {
    action: manifestActionUrl(state, args.organization),
    manifest: JSON.stringify(manifest),
    warnings,
    cookie: {
      name: SETUP_COOKIE,
      value: encryptJson({ token: args.token, nonce, proxy: args.webhookProxyUrl } satisfies SetupCookie),
      path: SETUP_COOKIE_PATH,
      maxAgeSec: SETUP_TTL_MS / 1000,
    },
  }
}

/** Redirect reasons (`/setup?error=<code>`). */
export type SetupCallbackError =
  | 'setup_state_invalid' // state tampered/expired, or the cookie from startSetup is missing (other browser/host)
  | 'setup_token_invalid' // the setup token was rotated (server restarted) or already used
  | 'already_configured'
  | 'missing_code'
  | 'conversion_failed' // GitHub refused the code (expired, used) or returned something unusable

interface ConversionResponse {
  id?: number
  slug?: string
  name?: string
  html_url?: string
  client_id?: string
  client_secret?: string
  webhook_secret?: string | null
  pem?: string
}

/** POST /app-manifests/{code}/conversions → our config shape. */
export async function convertManifestCode(code: string, fetchFn: FetchLike = defaultFetch()): Promise<GitHubAppConfig> {
  const res = await fetchFn(`${githubUrls().api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'squash' },
  })
  if (!res.ok) throw new Error(`manifest conversion returned ${res.status}`)
  const body = (await res.json()) as ConversionResponse
  if (
    !body.id ||
    !body.slug ||
    !body.client_id ||
    !body.client_secret ||
    !body.pem ||
    !body.webhook_secret ||
    !body.html_url
  ) {
    throw new Error('manifest conversion response is missing fields')
  }
  return {
    appId: body.id,
    slug: body.slug,
    name: body.name ?? body.slug,
    htmlUrl: body.html_url,
    clientId: body.client_id,
    clientSecret: body.client_secret,
    privateKey: body.pem,
    webhookSecret: body.webhook_secret,
  }
}

/** GET /api/setup/callback?code&state */
export async function handleSetupCallback(request: Request, deps: { fetch?: FetchLike } = {}): Promise<Response> {
  const clear = clearCookieHeader(SETUP_COOKIE, SETUP_COOKIE_PATH)
  const fail = (code: SetupCallbackError) => redirect(withQuery('/setup', { error: code }), [clear])
  const url = new URL(request.url)

  if (await getGitHubAppConfig()) return fail('already_configured')

  const state = url.searchParams.get('state')
  const raw = state ? verify(state) : null
  let nonce: string | undefined
  try {
    nonce = raw ? (JSON.parse(raw) as { n?: string }).n : undefined
  } catch {
    nonce = undefined
  }
  let cookie: SetupCookie | null = null
  const cookieValue = readCookie(request, SETUP_COOKIE)
  if (cookieValue) {
    try {
      cookie = decryptJson<SetupCookie>(cookieValue)
    } catch {
      cookie = null
    }
  }
  if (!nonce || !cookie || typeof cookie.nonce !== 'string' || !safeEqual(cookie.nonce, nonce)) {
    return fail('setup_state_invalid')
  }
  if (!verifySetupToken(cookie.token)) return fail('setup_token_invalid')

  const code = url.searchParams.get('code')
  if (!code) return fail('missing_code')

  let config: GitHubAppConfig
  try {
    config = await convertManifestCode(code, deps.fetch)
  } catch (error) {
    console.error('[squash] GitHub App manifest conversion failed:', error instanceof Error ? error.message : error)
    return fail('conversion_failed')
  }
  // Re-check: two tabs racing the same flow must not overwrite each other.
  if (await getGitHubAppConfig()) return fail('already_configured')
  await saveAppConnection(config, { proxy: typeof cookie.proxy === 'string' && cookie.proxy ? cookie.proxy : null })
  clearSetupToken()
  console.log(`[squash] GitHub App "${config.slug}" (id ${config.appId}) configured via the setup wizard.`)
  // The setup token doubles as the first-user token (invite mode, no users yet): hand it to this
  // browser so the person who ran the wizard, and nobody else, becomes the first user.
  const cookies = [clear]
  const claim = firstUserClaim(cookie.token)
  if (claim) cookies.push(shortCookieHeader(claim.name, claim.value, claim))
  return redirect('/?setup=done', cookies)
}

/**
 * Setup just succeeded with `token`. In invite mode with no users yet the setup token doubles as the
 * first-user token: returns the HttpOnly `squash_claim` cookie for the browser that did the setup
 * (and logs the link for signing in from another browser), else null. Shared by both setup paths.
 */
export function firstUserClaim(token: string): { name: string; value: string; path: string; maxAgeSec: number } | null {
  if (!verifyFirstUserToken(token)) return null
  console.log(`[squash] First sign-in (from another browser): ${firstUserLink(token)}`)
  return { name: FIRST_USER_COOKIE, value: token, path: FIRST_USER_COOKIE_PATH, maxAgeSec: FIRST_USER_COOKIE_TTL_SEC }
}
