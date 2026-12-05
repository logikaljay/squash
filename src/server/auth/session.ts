import { deleteCookie, getCookie, setCookie } from '@tanstack/react-start/server'
import { and, eq, gt, lt } from 'drizzle-orm'
import { hashToken, randomToken } from '../crypto'
import { getDb } from '../db/client'
import { type Session, sessions, type User, users } from '../db/schema'
import { getEnv } from '../env'

// Opaque session tokens (architecture §6). The cookie holds a random token; the DB stores only
// its SHA-256 (`sessions.id`). Sessions last 30 days and slide forward when half used up.

export const SESSION_COOKIE = 'squash_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const REFRESH_WHEN_REMAINING_MS = SESSION_TTL_MS / 2

export interface SessionCookieOptions {
  httpOnly: true
  sameSite: 'lax'
  secure: boolean
  path: '/'
  expires: Date
}

export function sessionCookieOptions(expires: Date): SessionCookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: getEnv().SQUASH_URL.startsWith('https://'),
    path: '/',
    expires,
  }
}

/** A `Set-Cookie` header value, for API routes that build their own `Response`. */
export function sessionCookieHeader(token: string, expires: Date): string {
  const o = sessionCookieOptions(expires)
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    `Expires=${expires.toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(o.secure ? ['Secure'] : []),
  ].join('; ')
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`
}

export interface CreatedSession {
  token: string
  expiresAt: Date
}

/** Insert a session row. Pure DB: does not touch cookies (see `startSession`). */
export function createSession(
  userId: string,
  extra: Pick<Session, 'ghAccessTokenEnc' | 'ghRefreshTokenEnc' | 'ghTokenExpiresAt'> | object = {},
): CreatedSession {
  const token = randomToken(32)
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  getDb()
    .insert(sessions)
    .values({ id: hashToken(token), userId, expiresAt, ...extra })
    .run()
  return { token, expiresAt }
}

export interface ResolvedSession {
  session: Session
  user: User
  /** True when the expiry slid forward and the cookie should be re-issued. */
  refreshed: boolean
}

/** Resolve a raw cookie token to its live session + user, or null. Slides expiry when due. */
export function getSessionByToken(token: string | undefined | null): ResolvedSession | null {
  if (!token) return null
  const db = getDb()
  const now = new Date()
  const row = db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, hashToken(token)), gt(sessions.expiresAt, now)))
    .get()
  if (!row) return null
  if (row.session.expiresAt.getTime() - now.getTime() < REFRESH_WHEN_REMAINING_MS) {
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS)
    db.update(sessions).set({ expiresAt }).where(eq(sessions.id, row.session.id)).run()
    return { user: row.user, session: { ...row.session, expiresAt }, refreshed: true }
  }
  return { ...row, refreshed: false }
}

export function destroySessionByToken(token: string | undefined | null): void {
  if (!token) return
  getDb()
    .delete(sessions)
    .where(eq(sessions.id, hashToken(token)))
    .run()
}

export function deleteExpiredSessions(): number {
  return getDb().delete(sessions).where(lt(sessions.expiresAt, new Date())).returning({ id: sessions.id }).all().length
}

// ── request-context helpers (server functions + server routes only) ─────────────────────────────

/** Create a session for `userId` and set the cookie on the current response. */
export function startSession(userId: string, extra?: Parameters<typeof createSession>[1]): CreatedSession {
  const created = createSession(userId, extra)
  setCookie(SESSION_COOKIE, created.token, sessionCookieOptions(created.expiresAt))
  return created
}

/** The signed-in user for the current request, or null. */
export function getSessionUser(): User | null {
  return getCurrentSession()?.user ?? null
}

/** The current request's session (with encrypted GitHub tokens), or null. */
export function getCurrentSession(): ResolvedSession | null {
  const token = getCookie(SESSION_COOKIE)
  const found = getSessionByToken(token)
  // Re-issue the cookie when the expiry slid forward.
  if (found?.refreshed && token) setCookie(SESSION_COOKIE, token, sessionCookieOptions(found.session.expiresAt))
  return found
}

/** Sign out: delete the session row and clear the cookie. */
export function destroySession(): void {
  destroySessionByToken(getCookie(SESSION_COOKIE))
  deleteCookie(SESSION_COOKIE, { path: '/' })
}
