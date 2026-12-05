import { and, eq, isNull } from 'drizzle-orm'
import { hashToken, randomToken, safeEqual, sign, verify } from '../crypto'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { teamInvites, type User, users } from '../db/schema'
import { type Env, getEnv } from '../env'
import { type GitHubAppConfig, getGitHubAppConfig } from '../github/config'
import { acceptPendingInvites } from '../teams/members'
import {
  clearFirstUserToken,
  FIRST_USER_COOKIE,
  FIRST_USER_COOKIE_PATH,
  FIRST_USER_COOKIE_TTL_SEC,
  verifyFirstUserToken,
} from './first-user'
import {
  authorizeUrl,
  encryptedTokenColumns,
  exchangeCode,
  fetchGitHubUser,
  type GitHubUser,
  type UserTokens,
} from './github-oauth'
import {
  clearSessionCookieHeader,
  createSession,
  destroySessionByToken,
  SESSION_COOKIE,
  sessionCookieHeader,
} from './session'
import {
  clearCookieHeader,
  defaultFetch,
  type FetchLike,
  readCookie,
  redirect,
  safeRedirectPath,
  shortCookieHeader,
  withQuery,
} from './web'

// GitHub sign-in (architecture §6):
//   GET  /api/auth/github?redirect=/path   → GitHub authorize (signed, expiring, cookie-bound state + PKCE)
//   GET  /api/auth/github/callback         → exchange code, fetch user, signup policy, session, invites
//   POST /api/auth/logout                  → clear session
//
// The `state` carries the redirect target and the SHA-256 of a random nonce; the nonce itself
// lives only in an HttpOnly cookie scoped to /api/auth/github (and doubles as the PKCE verifier).
// So a state minted for one browser is useless in another, and it expires after 10 minutes.

export const OAUTH_COOKIE = 'squash_oauth'
const OAUTH_COOKIE_PATH = '/api/auth/github'
const STATE_TTL_MS = 10 * 60 * 1000

/** Redirect reasons (`/?error=<code>`); the UI words them. */
export type SignInError =
  | 'oauth_denied' // the user cancelled on GitHub
  | 'oauth_state_invalid' // tampered/expired state, or the state cookie is missing (other browser, >10 min)
  | 'oauth_failed' // code exchange or GET /user failed
  | 'signup_closed' // SQUASH_SIGNUPS=invite and this login has no account and no pending invite
  | 'first_user_token_required' // invite mode, no users yet, and no valid first-user token (auth/first-user.ts)

export interface AuthDeps {
  fetch?: FetchLike
  /** Defaults to `getGitHubAppConfig()`. */
  config?: GitHubAppConfig | null
  env?: Env
}

interface StatePayload {
  /** sha256 of the cookie nonce */
  n: string
  /** where to go afterwards (already validated) */
  r: string
}

async function loadConfig(deps: AuthDeps): Promise<GitHubAppConfig | null> {
  return deps.config === undefined ? getGitHubAppConfig() : deps.config
}

/** GET /api/auth/github */
export async function handleSignInStart(request: Request, deps: AuthDeps = {}): Promise<Response> {
  const config = await loadConfig(deps)
  if (!config) return redirect('/setup')
  const env = deps.env ?? getEnv()
  const target = safeRedirectPath(new URL(request.url).searchParams.get('redirect'))
  const nonce = randomToken(32) // 43 chars: also a valid PKCE code_verifier
  const state = sign(JSON.stringify({ n: hashToken(nonce), r: target } satisfies StatePayload), STATE_TTL_MS)
  const location = authorizeUrl({ config, baseUrl: env.SQUASH_URL, state, codeVerifier: nonce })
  const cookies = [shortCookieHeader(OAUTH_COOKIE, nonce, { path: OAUTH_COOKIE_PATH, maxAgeSec: STATE_TTL_MS / 1000 })]
  // The first sign-in link from the server log (`?claim=<first-user token>`): carry the token through
  // the OAuth round trip. It is checked in the callback, and only matters while there are no users.
  const claim = new URL(request.url).searchParams.get('claim')
  if (claim && claim.length <= 200) {
    cookies.push(
      shortCookieHeader(FIRST_USER_COOKIE, claim, {
        path: FIRST_USER_COOKIE_PATH,
        maxAgeSec: FIRST_USER_COOKIE_TTL_SEC,
      }),
    )
  }
  return redirect(location, cookies)
}

/** Verify `state` against the cookie nonce. Returns the redirect target, or null. */
export function verifySignInState(state: string | null, nonce: string | undefined): string | null {
  if (!state || !nonce) return null
  const raw = verify(state)
  if (!raw) return null
  let payload: StatePayload
  try {
    payload = JSON.parse(raw) as StatePayload
  } catch {
    return null
  }
  if (typeof payload?.n !== 'string' || typeof payload.r !== 'string') return null
  if (!safeEqual(payload.n, hashToken(nonce))) return null
  return safeRedirectPath(payload.r)
}

/** GET /api/auth/github/callback */
export async function handleSignInCallback(request: Request, deps: AuthDeps = {}): Promise<Response> {
  const config = await loadConfig(deps)
  if (!config) return redirect('/setup')
  const env = deps.env ?? getEnv()
  const url = new URL(request.url)
  const clear = clearCookieHeader(OAUTH_COOKIE, OAUTH_COOKIE_PATH)
  const fail = (code: SignInError) => redirect(withQuery('/', { error: code }), [clear])

  if (url.searchParams.get('error')) return fail('oauth_denied')
  const nonce = readCookie(request, OAUTH_COOKIE)
  const target = verifySignInState(url.searchParams.get('state'), nonce)
  if (!target || !nonce) return fail('oauth_state_invalid')
  const code = url.searchParams.get('code')
  if (!code) return fail('oauth_failed')

  const fetchFn = deps.fetch ?? defaultFetch()
  let tokens: UserTokens
  let ghUser: GitHubUser
  try {
    tokens = await exchangeCode({ config, code, codeVerifier: nonce, baseUrl: env.SQUASH_URL }, fetchFn)
    ghUser = await fetchGitHubUser(tokens.accessToken, fetchFn)
  } catch (error) {
    console.warn('[squash] GitHub sign-in failed:', error instanceof Error ? error.message : error)
    return fail('oauth_failed')
  }
  if (!Number.isSafeInteger(ghUser?.id) || typeof ghUser.login !== 'string') return fail('oauth_failed')

  const firstUserToken = verifyFirstUserToken(readCookie(request, FIRST_USER_COOKIE))
  const result = completeSignIn(ghUser, env, { firstUserToken })
  if (!result.ok) return fail(result.error)
  if (result.created && firstUserToken) clearFirstUserToken()

  const session = createSession(result.user.id, encryptedTokenColumns(tokens))
  return redirect(target, [
    sessionCookieHeader(session.token, session.expiresAt),
    clear,
    clearCookieHeader(FIRST_USER_COOKIE, FIRST_USER_COOKIE_PATH),
  ])
}

export type SignInResult =
  | { ok: true; user: User; created: boolean }
  | { ok: false; error: 'signup_closed' | 'first_user_token_required' }

/**
 * Apply the signup policy, upsert the `users` row and accept every pending invite for the login.
 * One synchronous transaction, so "the very first user" can't be claimed twice.
 *
 * In `invite` mode the very first user needs `firstUserToken` (the caller verified the one-time
 * token from the server log, see auth/first-user.ts): otherwise whoever reaches a fresh,
 * internet-facing instance first would own it.
 */
export function completeSignIn(
  gh: GitHubUser,
  env: Env = getEnv(),
  opts: { firstUserToken?: boolean } = {},
): SignInResult {
  const db = getDb()
  return db.transaction((tx): SignInResult => {
    const existing = tx.select().from(users).where(eq(users.githubId, gh.id)).get()
    if (!existing && env.SQUASH_SIGNUPS === 'invite') {
      const anyUser = tx.select({ id: users.id }).from(users).limit(1).get()
      if (!anyUser && !opts.firstUserToken) return { ok: false, error: 'first_user_token_required' }
      const invite = tx
        .select({ id: teamInvites.id })
        .from(teamInvites)
        .where(
          and(
            eq(teamInvites.githubLogin, gh.login.toLowerCase()),
            isNull(teamInvites.acceptedAt),
            isNull(teamInvites.revokedAt),
          ),
        )
        .limit(1)
        .get()
      if (anyUser && !invite) return { ok: false, error: 'signup_closed' }
    }
    const profile = {
      login: gh.login,
      name: gh.name ?? null,
      email: gh.email ?? null,
      avatarUrl: gh.avatar_url ?? null,
      lastLoginAt: new Date(),
    }
    let user: User
    if (existing) {
      user = tx.update(users).set(profile).where(eq(users.id, existing.id)).returning().get()
    } else {
      user = tx
        .insert(users)
        .values({ id: newId('usr'), githubId: gh.id, ...profile })
        .returning()
        .get()
    }
    acceptPendingInvites(user, tx)
    return { ok: true, user, created: !existing }
  })
}

/** True when at least one user exists (the first sign-in is always allowed). */
export function hasAnyUser(): boolean {
  return !!getDb().select({ id: users.id }).from(users).limit(1).get()
}

/** POST /api/auth/logout — plain HTML form post. */
export function handleLogout(request: Request): Response {
  // Ignore cross-site posts (logout CSRF is mostly a nuisance, but there is no reason to allow it).
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  const crossSite =
    (site !== null && site !== 'same-origin' && site !== 'none') ||
    (origin !== null &&
      origin !== 'null' &&
      origin !== new URL(getEnv().SQUASH_URL).origin &&
      origin !== new URL(request.url).origin)
  if (crossSite) return redirect('/')
  destroySessionByToken(readCookie(request, SESSION_COOKIE))
  return redirect('/', [clearSessionCookieHeader()])
}
