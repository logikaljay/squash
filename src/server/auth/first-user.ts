import { hashToken, randomToken, safeEqual } from '../crypto'
import { getEnv } from '../env'

// Who may become the first user of a fresh `SQUASH_SIGNUPS=invite` instance (architecture §6, §12).
//
// The first sign-in creates the instance's first user, who then creates the first team and invites
// everyone else. On an internet-facing instance that must not be "whoever signs in first", so the
// first sign-in needs a one-time *first-user token* that only the operator has:
//
//   - App not configured yet: the setup token printed in the log is also the first-user token. The
//     wizard's callback hands it to the browser that finished setup (an HttpOnly cookie), so the
//     person who ran the wizard just clicks "Sign in with GitHub".
//   - App configured (GITHUB_APP_* env, or a restart after the wizard) and still no users: boot logs
//     a first sign-in link `<SQUASH_URL>/api/auth/github?claim=<token>`.
//
// Only the hash is kept, in memory; a restart prints a new token. Once the first user exists the
// token is cleared and the normal invite rules apply. `SQUASH_SIGNUPS=open` never needs it.

/** HttpOnly cookie carrying the first-user token through the OAuth round trip. */
export const FIRST_USER_COOKIE = 'squash_claim'
export const FIRST_USER_COOKIE_PATH = '/api/auth/github'
export const FIRST_USER_COOKIE_TTL_SEC = 60 * 60

const KEY = Symbol.for('squash.firstUserToken')
type G = { [KEY]?: string | null }

/** Accept `token` as the first-user token (keeps only its hash). */
export function setFirstUserToken(token: string): void {
  ;(globalThis as G)[KEY] = hashToken(token)
}

/** Generate a first-user token, log the sign-in link, and return the token. */
export function issueFirstUserToken(): string {
  const token = randomToken(24)
  setFirstUserToken(token)
  console.log(
    `\n[squash] No one has signed in yet. Sign in as this instance's first user with this link:\n\n` +
      `    ${firstUserLink(token)}\n\n` +
      '[squash] Without it, nobody can create the first account (a new link is printed at every start).\n',
  )
  return token
}

export function firstUserLink(token: string): string {
  return `${getEnv().SQUASH_URL}/api/auth/github?claim=${encodeURIComponent(token)}`
}

export function verifyFirstUserToken(token: string | null | undefined): boolean {
  const hash = (globalThis as G)[KEY]
  if (!token || !hash) return false
  return safeEqual(hashToken(token), hash)
}

/** The first user exists: the token can no longer be used. */
export function clearFirstUserToken(): void {
  ;(globalThis as G)[KEY] = null
}
