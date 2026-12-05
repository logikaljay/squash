import { createHash, createPrivateKey } from 'node:crypto'
import { createAppAuth } from '@octokit/auth-app'
import { Octokit, RequestError } from 'octokit'
import { type GitHubAppConfig, getGitHubAppConfig, githubUrls } from './config'

// Octokit clients for the GitHub App (architecture §6).
//
// - appOctokit()               JWT-authenticated as the App (`/app/*` endpoints only).
// - installationOctokit(id)    authenticated as an installation; the token comes from a process-wide
//                              cache, is refreshed shortly before expiry and is dropped + re-minted
//                              once when GitHub answers 401.
// - installationToken(id)      the raw cached token (git over HTTPS).
// - userOctokit(token)         authenticated as a user (OAuth access token).
//
// Every client honours githubUrls() (GitHub Enterprise Server) and retries on primary/secondary
// rate limits (bounded, see THROTTLE_*) and transient 5xx (octokit's retry plugin).

// ── errors ────────────────────────────────────────────────────────────────────────────────────

/** The GitHub App has not been set up yet (no env config and no /setup wizard result). */
export class GitHubAppNotConfiguredError extends Error {
  readonly code = 'GITHUB_APP_NOT_CONFIGURED'
  constructor() {
    super('The GitHub App is not configured yet. Finish /setup first.')
    this.name = 'GitHubAppNotConfiguredError'
  }
}

/** GitHub rejected the App's own credentials (wrong App id / private key, or the App was deleted). */
export class GitHubAppAuthError extends Error {
  readonly code = 'GITHUB_APP_AUTH_FAILED'
  constructor(message = 'GitHub rejected the App credentials (check the App id and private key).') {
    super(message)
    this.name = 'GitHubAppAuthError'
  }
}

/** The installation no longer exists (the App was uninstalled). */
export class InstallationGoneError extends Error {
  readonly code = 'GITHUB_INSTALLATION_GONE'
  constructor(readonly installationId: number) {
    super(`GitHub App installation ${installationId} no longer exists.`)
    this.name = 'InstallationGoneError'
  }
}

/** The installation is suspended; GitHub refuses to issue tokens until it is unsuspended. */
export class InstallationSuspendedError extends Error {
  readonly code = 'GITHUB_INSTALLATION_SUSPENDED'
  constructor(readonly installationId: number) {
    super(`GitHub App installation ${installationId} is suspended.`)
    this.name = 'InstallationSuspendedError'
  }
}

export { RequestError }

/** True for an octokit RequestError with one of the given HTTP statuses. */
export function isRequestError(error: unknown, ...statuses: number[]): error is RequestError {
  if (!(error instanceof RequestError) && !(error instanceof Error && 'status' in error)) return false
  const status = (error as { status: unknown }).status
  return typeof status === 'number' && (statuses.length === 0 || statuses.includes(status))
}

// ── state (globalThis: survives Vite HMR; one cache per process) ─────────────────────────────

/** Re-mint an installation token when it has less than this left (tokens live 1 h). */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
/** Rate-limit waits longer than this fail fast instead (jobs retry with their own backoff). */
const THROTTLE_MAX_WAIT_S = 60
const THROTTLE_MAX_RETRIES = 2

interface CachedToken {
  token: string
  expiresAt: number
}

interface TestOverrides {
  fetch?: typeof fetch
  /** Multiplier for retry/throttle waits (ms per "second"). Default 1000. */
  retryAfterBaseValue?: number
}

interface ClientState {
  tokens: Map<string, CachedToken>
  inflight: Map<string, Promise<CachedToken>>
  app: { key: string; octokit: Octokit } | null
  test: TestOverrides | null
}

const KEY = Symbol.for('squash.github.clients')
type ClientGlobal = { [KEY]?: ClientState }

function state(): ClientState {
  const g = globalThis as ClientGlobal
  if (!g[KEY]) g[KEY] = { tokens: new Map(), inflight: new Map(), app: null, test: null }
  return g[KEY]
}

/**
 * Tests only: route every client through a fake `fetch` (see `github/testing.ts`) and shrink retry
 * waits. Pass `null` to restore. Also clears the token and client caches.
 */
export function setGitHubTestOverrides(overrides: TestOverrides | null): void {
  resetGitHubClients()
  state().test = overrides
}

/** Forget cached tokens and clients (tests; or after the App credentials change). */
export function resetGitHubClients(): void {
  const s = state()
  s.tokens.clear()
  s.inflight.clear()
  s.app = null
}

// ── shared Octokit options ────────────────────────────────────────────────────────────────────

const log = {
  debug: () => {},
  info: () => {},
  warn: (message: string) => console.warn(`[squash] github: ${message}`),
  error: (message: string) => console.error(`[squash] github: ${message}`),
}

function shouldRetryAfterLimit(retryAfter: number, retryCount: number): boolean {
  return retryCount < THROTTLE_MAX_RETRIES && retryAfter <= THROTTLE_MAX_WAIT_S
}

function baseOptions() {
  const test = state().test
  const retryAfterBaseValue = test?.retryAfterBaseValue
  return {
    baseUrl: githubUrls().api,
    userAgent: 'squash',
    log,
    request: test?.fetch ? { fetch: test.fetch } : {},
    retry: retryAfterBaseValue === undefined ? {} : { retryAfterBaseValue },
    throttle: {
      ...(retryAfterBaseValue === undefined ? {} : { retryAfterBaseValue }),
      onRateLimit: (retryAfter: number, options: { method: string; url: string }, _o: unknown, retryCount = 0) => {
        log.warn(`rate limit exhausted for ${options.method} ${options.url} (reset in ${retryAfter}s)`)
        return shouldRetryAfterLimit(retryAfter, retryCount)
      },
      onSecondaryRateLimit: (
        retryAfter: number,
        options: { method: string; url: string },
        _o: unknown,
        retryCount = 0,
      ) => {
        log.warn(`secondary rate limit for ${options.method} ${options.url} (retry after ${retryAfter}s)`)
        return shouldRetryAfterLimit(retryAfter, retryCount)
      },
    },
  }
}

async function requireConfig(): Promise<GitHubAppConfig> {
  const config = await getGitHubAppConfig()
  if (!config) throw new GitHubAppNotConfiguredError()
  return config
}

/** GitHub hands out PKCS#1 keys; WebCrypto (used for the JWT) only takes PKCS#8. */
export function toPkcs8(privateKey: string): string {
  if (!privateKey.includes('BEGIN RSA PRIVATE KEY')) return privateKey
  return createPrivateKey(privateKey).export({ type: 'pkcs8', format: 'pem' }).toString()
}

/** Identifies the App + GitHub host, so changed credentials never reuse old tokens/clients. */
function configKey(config: GitHubAppConfig): string {
  const digest = createHash('sha256').update(config.privateKey).digest('hex').slice(0, 16)
  return `${githubUrls().api}|${config.appId}|${digest}`
}

// ── App (JWT) ─────────────────────────────────────────────────────────────────────────────────

/** Authenticated as the App (JWT). Only for `/app/*` endpoints. */
export async function appOctokit(): Promise<Octokit> {
  const config = await requireConfig()
  const key = configKey(config)
  const s = state()
  if (s.app?.key === key) return s.app.octokit
  let privateKey: string
  try {
    privateKey = toPkcs8(config.privateKey)
  } catch {
    throw new GitHubAppAuthError('The GitHub App private key could not be parsed.')
  }
  const octokit = new Octokit({
    ...baseOptions(),
    authStrategy: createAppAuth,
    auth: { appId: config.appId, privateKey },
  })
  s.app = { key, octokit }
  return octokit
}

// ── installations ─────────────────────────────────────────────────────────────────────────────

async function mintInstallationToken(installationId: number): Promise<CachedToken> {
  const app = await appOctokit()
  try {
    const { data } = await app.request('POST /app/installations/{installation_id}/access_tokens', {
      installation_id: installationId,
    })
    return { token: data.token, expiresAt: Date.parse(data.expires_at) }
  } catch (error) {
    if (isRequestError(error, 404)) throw new InstallationGoneError(installationId)
    if (isRequestError(error, 403) && /suspend/i.test(error.message)) {
      throw new InstallationSuspendedError(installationId)
    }
    if (isRequestError(error, 401)) throw new GitHubAppAuthError()
    throw error
  }
}

async function cachedToken(installationId: number): Promise<CachedToken> {
  const config = await requireConfig()
  const key = `${configKey(config)}|${installationId}`
  const s = state()
  const hit = s.tokens.get(key)
  if (hit && hit.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) return hit
  const pending = s.inflight.get(key)
  if (pending) return pending
  const promise = mintInstallationToken(installationId)
    .then((fresh) => {
      s.tokens.set(key, fresh)
      return fresh
    })
    .finally(() => {
      s.inflight.delete(key)
    })
  s.inflight.set(key, promise)
  return promise
}

/** Drop a cached installation token (e.g. after GitHub rejected it). Only drops `token` if given. */
export function invalidateInstallationToken(installationId: number, token?: string): void {
  const s = state()
  for (const [key, cached] of s.tokens) {
    if (key.endsWith(`|${installationId}`) && (!token || cached.token === token)) s.tokens.delete(key)
  }
}

/** Raw installation token, for git over HTTPS (`http.extraheader`). Cached until shortly before expiry. */
export async function installationToken(installationId: number): Promise<string> {
  return (await cachedToken(installationId)).token
}

/** Authenticated as an installation; tokens are cached until shortly before expiry. */
export async function installationOctokit(installationId: number): Promise<Octokit> {
  // Fail fast (typed error) when the App is not configured or the installation is gone/suspended.
  await cachedToken(installationId)
  const octokit = new Octokit(baseOptions())
  octokit.hook.wrap('request', async (request, options) => {
    const token = await installationToken(installationId)
    options.headers.authorization = `token ${token}`
    try {
      return await request(options)
    } catch (error) {
      if (!isRequestError(error, 401)) throw error
      // Revoked or expired early: drop it, mint a fresh one and try exactly once more.
      invalidateInstallationToken(installationId, token)
      options.headers.authorization = `token ${await installationToken(installationId)}`
      return request(options)
    }
  })
  return octokit
}

// ── users ─────────────────────────────────────────────────────────────────────────────────────

/** Authenticated as a user with their OAuth access token. */
export function userOctokit(accessToken: string): Octokit {
  return new Octokit({ ...baseOptions(), auth: accessToken })
}
