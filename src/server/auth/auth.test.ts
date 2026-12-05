import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { hashToken } from '../crypto'
import { addMember, makeTeam, makeUser } from '../db/fixtures'
import { sessions, users } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { parseEnv, resetEnv } from '../env'
import { devAuthInfo, handleDevLogin, isDevAuthEnabled } from './dev-login'
import { requireTeamForUser, roleAtLeast } from './guards'
import {
  createSession,
  deleteExpiredSessions,
  destroySessionByToken,
  getSessionByToken,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionCookieHeader,
} from './session'

const t = setupTestDb()

describe('sessions', () => {
  test('stores only the sha256 of the token', () => {
    const user = makeUser()
    const { token, expiresAt } = createSession(user.id)
    const rows = t.db.select().from(sessions).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(hashToken(token))
    expect(rows[0]?.id).not.toContain(token)
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + SESSION_TTL_MS - 5000)
  })

  test('resolves a live token to its user; rejects unknown and expired', () => {
    const user = makeUser({ login: 'octocat' })
    const { token } = createSession(user.id)
    expect(getSessionByToken(token)?.user.login).toBe('octocat')
    expect(getSessionByToken('nope')).toBeNull()
    expect(getSessionByToken(undefined)).toBeNull()

    t.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .run()
    expect(getSessionByToken(token)).toBeNull()
    expect(deleteExpiredSessions()).toBe(1)
  })

  test('slides the expiry forward once half the lifetime is used', () => {
    const user = makeUser()
    const { token } = createSession(user.id)
    expect(getSessionByToken(token)?.refreshed).toBe(false)
    t.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() + 24 * 3600_000) })
      .run()
    const found = getSessionByToken(token)
    expect(found?.refreshed).toBe(true)
    expect(found?.session.expiresAt.getTime()).toBeGreaterThan(Date.now() + SESSION_TTL_MS - 5000)
  })

  test('destroy removes the row; deleting a user cascades', () => {
    const user = makeUser()
    const a = createSession(user.id)
    createSession(user.id)
    destroySessionByToken(a.token)
    expect(getSessionByToken(a.token)).toBeNull()
    t.db.delete(users).where(eq(users.id, user.id)).run()
    expect(t.db.select().from(sessions).all()).toHaveLength(0)
  })

  test('cookie header is HttpOnly + SameSite=Lax, Secure only for https SQUASH_URL', () => {
    const exp = new Date(Date.now() + 1000)
    const plain = sessionCookieHeader('tok', exp)
    expect(plain).toContain(`${SESSION_COOKIE}=tok`)
    expect(plain).toContain('HttpOnly')
    expect(plain).toContain('SameSite=Lax')
    expect(plain).not.toContain('Secure')

    process.env.SQUASH_URL = 'https://squash.example.com'
    resetEnv()
    try {
      expect(sessionCookieHeader('tok', exp)).toContain('Secure')
    } finally {
      process.env.SQUASH_URL = 'http://localhost:3000'
      resetEnv()
    }
  })
})

describe('guards', () => {
  test('roleAtLeast', () => {
    expect(roleAtLeast('owner', 'admin')).toBe(true)
    expect(roleAtLeast('admin', 'admin')).toBe(true)
    expect(roleAtLeast('member', 'admin')).toBe(false)
  })

  test('requireTeamForUser returns user, team and role', () => {
    const owner = makeUser()
    const team = makeTeam(owner, { slug: 'acme' })
    const ctx = requireTeamForUser(owner, 'acme', 'owner')
    expect(ctx.team.id).toBe(team.id)
    expect(ctx.role).toBe('owner')
  })

  test('non-members get NOT_FOUND (same as a missing team), never FORBIDDEN', () => {
    makeTeam(makeUser(), { slug: 'acme' })
    const outsider = makeUser()
    const err = (() => {
      try {
        requireTeamForUser(outsider, 'acme')
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe('NOT_FOUND')
    expect(() => requireTeamForUser(outsider, 'missing')).toThrow('Team not found.')
  })

  test('members below minRole get FORBIDDEN', () => {
    const team = makeTeam(makeUser(), { slug: 'acme' })
    const member = makeUser()
    addMember(team, member, 'member')
    expect(requireTeamForUser(member, 'acme').role).toBe('member')
    expect(() => requireTeamForUser(member, 'acme', 'admin')).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }) as unknown as Error,
    )
  })
})

describe('dev login', () => {
  const secret = 'x'.repeat(32)
  const devEnv = parseEnv({ NODE_ENV: 'development', SQUASH_SECRET: secret, SQUASH_DEV_AUTH: '1' })
  const req = (q: string) => new Request(`http://localhost:3000/api/auth/dev-login${q}`)

  afterEach(() => resetEnv())

  test('is impossible to enable in production', () => {
    const prod = parseEnv({ NODE_ENV: 'production', SQUASH_SECRET: secret, SQUASH_DEV_AUTH: '1' })
    expect(isDevAuthEnabled(prod)).toBe(false)
    // even if someone hand-crafts an env object claiming otherwise
    expect(isDevAuthEnabled({ ...prod, devAuthEnabled: true })).toBe(false)
    expect(handleDevLogin(req('?login=demo'), prod).status).toBe(404)
    expect(t.db.select().from(users).all()).toHaveLength(0)
  })

  test('is off unless SQUASH_DEV_AUTH=1', () => {
    const env = parseEnv({ NODE_ENV: 'development', SQUASH_SECRET: secret })
    expect(handleDevLogin(req('?login=demo'), env).status).toBe(404)
  })

  test('creates the user, starts a session and redirects', () => {
    const res = handleDevLogin(req('?login=demo'), devEnv)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const cookie = res.headers.get('set-cookie') ?? ''
    const token = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1]
    expect(getSessionByToken(token)?.user.login).toBe('demo')
    expect(t.db.select().from(users).get()?.githubId).toBeLessThan(0) // synthetic, never a real id
  })

  test('reuses an existing user case-insensitively and honours local redirects only', () => {
    makeUser({ login: 'Demo', githubId: 123 })
    const res = handleDevLogin(req('?login=demo&redirect=/t/acme'), devEnv)
    expect(res.headers.get('location')).toBe('/t/acme')
    expect(t.db.select().from(users).all()).toHaveLength(1)
    expect(handleDevLogin(req('?login=demo&redirect=//evil.com'), devEnv).headers.get('location')).toBe('/')
  })

  test('validates the login', () => {
    expect(handleDevLogin(req(''), devEnv).status).toBe(400)
    expect(handleDevLogin(req('?login=a%20b'), devEnv).status).toBe(400)
  })

  test('the landing page is offered existing logins only while the bypass is on', () => {
    makeUser({ login: 'demo' })
    makeUser({ login: 'alice-chen' })
    const on = devAuthInfo(devEnv)
    expect(on.enabled).toBe(true)
    expect([...on.logins].sort()).toEqual(['alice-chen', 'demo'])

    // Off, or production: never disclose who has an account.
    const off = parseEnv({ NODE_ENV: 'development', SQUASH_SECRET: secret })
    expect(devAuthInfo(off)).toEqual({ enabled: false, logins: [] })
    const prod = parseEnv({ NODE_ENV: 'production', SQUASH_SECRET: secret, SQUASH_DEV_AUTH: '1' })
    expect(devAuthInfo(prod)).toEqual({ enabled: false, logins: [] })
    expect(devAuthInfo({ ...prod, devAuthEnabled: true })).toEqual({ enabled: false, logins: [] })
  })

  test('suggests only a handful of logins', () => {
    for (let i = 0; i < 12; i++) makeUser({ login: `user-${i}` })
    expect(devAuthInfo(devEnv).logins).toHaveLength(6)
  })
})
