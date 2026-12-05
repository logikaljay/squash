import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { decrypt, encrypt } from '../crypto'
import { getDb } from '../db/client'
import { type Session, sessions } from '../db/schema'
import { type GitHubAppConfig, getGitHubAppConfig, githubUrls } from '../github/config'
import { getCurrentSession } from './session'
import { defaultFetch, type FetchLike } from './web'

// GitHub user-to-server OAuth (architecture §6), via the GitHub App's OAuth client.
// Plain fetch (injectable) so tests never touch the network.

const API_VERSION = '2022-11-28'
/** Refresh a user token this long before GitHub says it expires. */
const EXPIRY_SKEW_MS = 60_000

export class GitHubHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'GitHubHttpError'
  }
}

export function githubApiHeaders(token?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': 'squash',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

/** PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function oauthCallbackUrl(baseUrl: string): string {
  return `${baseUrl}/api/auth/github/callback`
}

export function authorizeUrl(args: {
  config: Pick<GitHubAppConfig, 'clientId'>
  baseUrl: string
  state: string
  codeVerifier: string
}): string {
  const url = new URL(`${githubUrls().web}/login/oauth/authorize`)
  url.searchParams.set('client_id', args.config.clientId)
  url.searchParams.set('redirect_uri', oauthCallbackUrl(args.baseUrl))
  url.searchParams.set('state', args.state)
  url.searchParams.set('code_challenge', pkceChallenge(args.codeVerifier))
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

export interface UserTokens {
  accessToken: string
  refreshToken: string | null
  /** Null when the App has user-token expiration turned off. */
  expiresAt: Date | null
}

interface TokenResponse {
  access_token?: string
  expires_in?: number
  refresh_token?: string
  error?: string
  error_description?: string
}

async function tokenRequest(params: Record<string, string>, fetchFn: FetchLike): Promise<UserTokens> {
  const res = await fetchFn(`${githubUrls().web}/login/oauth/access_token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'squash',
    },
    body: new URLSearchParams(params).toString(),
  })
  if (!res.ok) throw new GitHubHttpError(res.status, `GitHub token endpoint returned ${res.status}`)
  const body = (await res.json()) as TokenResponse
  // GitHub reports OAuth errors with a 200 and an `error` field.
  if (body.error || !body.access_token) {
    throw new GitHubHttpError(400, `GitHub token endpoint: ${body.error ?? 'no access_token'}`)
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresAt: body.expires_in ? new Date(Date.now() + body.expires_in * 1000) : null,
  }
}

export function exchangeCode(
  args: { config: GitHubAppConfig; code: string; codeVerifier: string; baseUrl: string },
  fetchFn: FetchLike = defaultFetch(),
): Promise<UserTokens> {
  return tokenRequest(
    {
      client_id: args.config.clientId,
      client_secret: args.config.clientSecret,
      code: args.code,
      redirect_uri: oauthCallbackUrl(args.baseUrl),
      code_verifier: args.codeVerifier,
    },
    fetchFn,
  )
}

export function refreshUserToken(
  args: { config: GitHubAppConfig; refreshToken: string },
  fetchFn: FetchLike = defaultFetch(),
): Promise<UserTokens> {
  return tokenRequest(
    {
      client_id: args.config.clientId,
      client_secret: args.config.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: args.refreshToken,
    },
    fetchFn,
  )
}

/** GET an API path as the user. Throws `GitHubHttpError` on non-2xx. */
export async function githubUserGet<T>(token: string, path: string, fetchFn: FetchLike = defaultFetch()): Promise<T> {
  const res = await fetchFn(`${githubUrls().api}${path}`, { headers: githubApiHeaders(token) })
  if (!res.ok) throw new GitHubHttpError(res.status, `GitHub GET ${path.split('?')[0]} returned ${res.status}`)
  return (await res.json()) as T
}

export interface GitHubUser {
  id: number
  login: string
  name: string | null
  email: string | null
  avatar_url: string | null
}

export function fetchGitHubUser(token: string, fetchFn: FetchLike = defaultFetch()): Promise<GitHubUser> {
  return githubUserGet<GitHubUser>(token, '/user', fetchFn)
}

/** Encrypted session columns for a fresh set of user tokens. */
export function encryptedTokenColumns(
  tokens: UserTokens,
): Pick<Session, 'ghAccessTokenEnc' | 'ghRefreshTokenEnc' | 'ghTokenExpiresAt'> {
  return {
    ghAccessTokenEnc: encrypt(tokens.accessToken),
    ghRefreshTokenEnc: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
    ghTokenExpiresAt: tokens.expiresAt,
  }
}

type TokenSession = Pick<Session, 'id' | 'ghAccessTokenEnc' | 'ghRefreshTokenEnc' | 'ghTokenExpiresAt'>

export interface UserTokenDeps {
  fetch?: FetchLike
  /** Defaults to `getGitHubAppConfig()`. */
  config?: GitHubAppConfig | null
  now?: () => number
}

// Refresh tokens are single-use: concurrent requests for the same session share one refresh.
const REFRESH_KEY = Symbol.for('squash.auth.refreshing')
type RefreshGlobal = { [REFRESH_KEY]?: Map<string, Promise<string | null>> }
function inflight(): Map<string, Promise<string | null>> {
  const g = globalThis as RefreshGlobal
  g[REFRESH_KEY] ??= new Map()
  return g[REFRESH_KEY]
}

function tryDecrypt(value: string | null): string | null {
  if (!value) return null
  try {
    return decrypt(value)
  } catch {
    return null
  }
}

/**
 * A usable GitHub user access token for this session, refreshing (and persisting) it when it has
 * expired. Null when the session has no GitHub token (dev login), the refresh failed, or the App
 * is not configured: the caller should send the user through `/api/auth/github` again.
 */
export async function getUserAccessToken(session: TokenSession, deps: UserTokenDeps = {}): Promise<string | null> {
  const access = tryDecrypt(session.ghAccessTokenEnc)
  if (!access) return null
  const now = deps.now?.() ?? Date.now()
  if (!session.ghTokenExpiresAt || session.ghTokenExpiresAt.getTime() - EXPIRY_SKEW_MS > now) return access

  const pending = inflight().get(session.id)
  if (pending) return pending
  const p = (async () => {
    // Another request may have refreshed already: re-read the row.
    const row = getDb().select().from(sessions).where(eq(sessions.id, session.id)).get()
    if (!row) return null
    if (row.ghTokenExpiresAt && row.ghTokenExpiresAt.getTime() - EXPIRY_SKEW_MS > now) {
      return tryDecrypt(row.ghAccessTokenEnc)
    }
    const refreshToken = tryDecrypt(row.ghRefreshTokenEnc)
    const config = deps.config === undefined ? await getGitHubAppConfig() : deps.config
    if (!refreshToken || !config) return null
    try {
      const tokens = await refreshUserToken({ config, refreshToken }, deps.fetch)
      getDb().update(sessions).set(encryptedTokenColumns(tokens)).where(eq(sessions.id, session.id)).run()
      return tokens.accessToken
    } catch (error) {
      console.warn('[squash] GitHub user token refresh failed:', error instanceof Error ? error.message : error)
      // Forget the dead tokens so we don't hammer GitHub with a revoked refresh token.
      getDb()
        .update(sessions)
        .set({ ghAccessTokenEnc: null, ghRefreshTokenEnc: null, ghTokenExpiresAt: null })
        .where(eq(sessions.id, session.id))
        .run()
      return null
    }
  })().finally(() => inflight().delete(session.id))
  inflight().set(session.id, p)
  return p
}

/** `getUserAccessToken` for the current request's session (server functions / routes). */
export async function currentUserAccessToken(deps: UserTokenDeps = {}): Promise<string | null> {
  const current = getCurrentSession()
  return current ? getUserAccessToken(current.session, deps) : null
}
