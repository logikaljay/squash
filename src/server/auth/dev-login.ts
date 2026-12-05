import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { type User, users } from '../db/schema'
import { type Env, getEnv } from '../env'
import { createSession, sessionCookieHeader } from './session'
import { safeRedirectPath } from './web'

// Dev-only login bypass: GET /api/auth/dev-login?login=<github login>.
// Enabled only when SQUASH_DEV_AUTH=1 AND this is not production (NODE_ENV or a `vite build`
// bundle — see env.ts). Otherwise the route is a plain 404.

const LOGIN_RE = /^[a-z\d](?:[a-z\d-]{0,38})$/i

export function isDevAuthEnabled(env: Env = getEnv()): boolean {
  return env.devAuthEnabled === true && !env.isProduction && env.NODE_ENV !== 'production'
}

export interface DevAuthInfo {
  /** True only with SQUASH_DEV_AUTH=1 outside production; the dev-login route is a 404 otherwise. */
  enabled: boolean
  /** A few existing logins to offer as one-click sign-ins (oldest first). Empty when disabled. */
  logins: string[]
}

const DEV_LOGIN_SUGGESTIONS = 6

/**
 * What the landing page may show about the dev-login bypass. Discloses user logins, so it returns
 * nothing unless the bypass itself is enabled (never in production).
 */
export function devAuthInfo(env: Env = getEnv()): DevAuthInfo {
  if (!isDevAuthEnabled(env)) return { enabled: false, logins: [] }
  const rows = getDb()
    .select({ login: users.login })
    .from(users)
    // Insertion order breaks ties, so a seed's first user (the owner) is offered first.
    .orderBy(users.createdAt, sql`rowid`)
    .limit(DEV_LOGIN_SUGGESTIONS)
    .all()
  return { enabled: true, logins: rows.map((r) => r.login) }
}

/** Synthetic, negative GitHub id so dev users can never collide with real accounts. */
function devGithubId(login: string): number {
  const h = createHash('sha256').update(login.toLowerCase()).digest()
  return -((h.readUInt32BE(0) & 0x7fffffff) + 1)
}

export function findOrCreateDevUser(login: string): User {
  const db = getDb()
  const existing = db
    .select()
    .from(users)
    .where(eq(sql`lower(${users.login})`, login.toLowerCase()))
    .get()
  if (existing) {
    db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, existing.id)).run()
    return existing
  }
  return db
    .insert(users)
    .values({
      id: newId('usr'),
      githubId: devGithubId(login),
      login,
      name: login,
      avatarUrl: `https://github.com/${login}.png`,
    })
    .returning()
    .get()
}

/** The whole route handler, kept here so it is unit-testable without the router. */
export function handleDevLogin(request: Request, env: Env = getEnv()): Response {
  if (!isDevAuthEnabled(env)) return new Response('Not Found', { status: 404 })
  const url = new URL(request.url)
  const login = url.searchParams.get('login')?.trim() ?? ''
  if (!LOGIN_RE.test(login)) {
    return Response.json({ error: { code: 'BAD_REQUEST', message: 'Pass ?login=<github login>' } }, { status: 400 })
  }
  const user = findOrCreateDevUser(login)
  const { token, expiresAt } = createSession(user.id)
  const location = safeRedirectPath(url.searchParams.get('redirect'))
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Set-Cookie': sessionCookieHeader(token, expiresAt), 'Cache-Control': 'no-store' },
  })
}
