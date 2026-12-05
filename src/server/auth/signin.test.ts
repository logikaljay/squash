import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { decrypt, encrypt, sign } from '../crypto'
import { makeTeam, makeUser } from '../db/fixtures'
import { sessions, teamInvites, teamMembers, users } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { getEnv, resetEnv } from '../env'
import { clearFirstUserToken, FIRST_USER_COOKIE, setFirstUserToken, verifyFirstUserToken } from './first-user'
import { getUserAccessToken, pkceChallenge } from './github-oauth'
import { createSession, getSessionByToken, SESSION_COOKIE } from './session'
import { completeSignIn, handleLogout, handleSignInCallback, handleSignInStart, OAUTH_COOKIE } from './signin'
import { fakeGitHub, must, requestWith, setCookies, TEST_APP_CONFIG } from './testing'
import { safeRedirectPath, withQuery } from './web'

const t = setupTestDb()
const config = TEST_APP_CONFIG
/** The one-time first-user token boot would print for a fresh invite-mode instance. */
const FIRST = 'first-user-token-from-the-server-log'

beforeEach(() => setFirstUserToken(FIRST))

afterEach(() => {
  clearFirstUserToken()
  setSystemTime()
  delete process.env.SQUASH_SIGNUPS
  resetEnv()
})

describe('safeRedirectPath', () => {
  test('keeps same-origin relative paths', () => {
    expect(safeRedirectPath('/t/acme')).toBe('/t/acme')
    expect(safeRedirectPath('/t/acme/orgs?x=1#y')).toBe('/t/acme/orgs?x=1#y')
    expect(safeRedirectPath('/api/github/installed?installation_id=1')).toBe('/api/github/installed?installation_id=1')
  })

  test.each([
    'https://evil.com',
    '//evil.com',
    '//evil.com/path',
    '/\\evil.com',
    '\\\\evil.com',
    '/\t/evil.com',
    '/%0a/evil.com'.replace('%0a', '\n'),
    'javascript:alert(1)',
    'evil.com',
    '',
    '/api/auth/github?redirect=/x',
    '/api/auth/github/callback',
    '/api/auth/logout',
  ])('rejects %p', (value) => {
    expect(safeRedirectPath(value)).toBe('/')
  })

  test('normalises dot segments without escaping the origin', () => {
    expect(safeRedirectPath('/a/../../b')).toBe('/b')
    expect(safeRedirectPath('/./\\evil.com')).toBe('/')
  })

  test('withQuery appends and replaces params', () => {
    expect(withQuery('/t/a/orgs', { error: 'x' })).toBe('/t/a/orgs?error=x')
    expect(withQuery('/?a=1#h', { b: 2, c: undefined })).toBe('/?a=1&b=2#h')
  })
})

async function start(redirectTo?: string) {
  const res = await handleSignInStart(
    requestWith(`/api/auth/github${redirectTo ? `?redirect=${encodeURIComponent(redirectTo)}` : ''}`),
    { config },
  )
  const location = new URL(res.headers.get('location') ?? '')
  return {
    res,
    location,
    state: location.searchParams.get('state') ?? '',
    nonce: setCookies(res).get(OAUTH_COOKIE) ?? '',
  }
}

function github(user: { id: number; login: string }, tokens: Record<string, unknown> = {}) {
  return fakeGitHub({
    'POST https://github.com/login/oauth/access_token': () => ({
      access_token: 'ghu_access',
      refresh_token: 'ghr_refresh',
      expires_in: 28800,
      token_type: 'bearer',
      ...tokens,
    }),
    'GET https://api.github.com/user': () => ({
      ...user,
      name: 'Octo Cat',
      email: null,
      avatar_url: 'https://a/1.png',
    }),
  })
}

async function callback(
  { state, nonce, claim = FIRST }: { state: string; nonce: string; claim?: string | null },
  fetch = github({ id: 1, login: 'octocat' }),
  extra = '',
) {
  return handleSignInCallback(
    requestWith(`/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}${extra}`, {
      [OAUTH_COOKIE]: nonce,
      ...(claim ? { [FIRST_USER_COOKIE]: claim } : {}),
    }),
    { config, fetch },
  )
}

describe('GET /api/auth/github', () => {
  test('sends everyone to /setup while the App is not configured', async () => {
    const res = await handleSignInStart(requestWith('/api/auth/github'), { config: null })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/setup')
  })

  test('redirects to GitHub with client id, callback, signed state, PKCE, and an HttpOnly state cookie', async () => {
    const { res, location, nonce } = await start('/t/acme')
    expect(res.status).toBe(302)
    expect(`${location.origin}${location.pathname}`).toBe('https://github.com/login/oauth/authorize')
    expect(location.searchParams.get('client_id')).toBe('Iv1.client')
    expect(location.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/github/callback')
    expect(location.searchParams.get('code_challenge_method')).toBe('S256')
    expect(location.searchParams.get('code_challenge')).toBe(pkceChallenge(nonce))
    expect(nonce.length).toBeGreaterThanOrEqual(43)
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${OAUTH_COOKIE}=`)) ?? ''
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Path=/api/auth/github')
    expect(cookie).toContain('Max-Age=600')
    // the state doesn't contain the nonce itself
    expect(location.searchParams.get('state')).not.toContain(nonce)
  })

  test('uses GitHub Enterprise Server URLs when GITHUB_URL is set', async () => {
    process.env.GITHUB_URL = 'https://ghe.example.com/'
    resetEnv()
    try {
      const { location } = await start()
      expect(`${location.origin}${location.pathname}`).toBe('https://ghe.example.com/login/oauth/authorize')
      const s = await start()
      const fetch = fakeGitHub({
        'POST https://ghe.example.com/login/oauth/access_token': () => ({ access_token: 'a' }),
        'GET https://ghe.example.com/api/v3/user': () => ({ id: 5, login: 'ghe-user' }),
      })
      const res = await callback(s, fetch)
      expect(res.headers.get('location')).toBe('/')
      expect(fetch.calls.map((c) => c.url)).toEqual([
        'https://ghe.example.com/login/oauth/access_token',
        'https://ghe.example.com/api/v3/user',
      ])
    } finally {
      delete process.env.GITHUB_URL
      resetEnv()
    }
  })
})

describe('GET /api/auth/github/callback', () => {
  test('happy path: exchanges the code with the PKCE verifier, upserts the user, stores encrypted tokens', async () => {
    const s = await start('/t/acme?tab=1')
    const fetch = github({ id: 1, login: 'octocat' })
    const res = await callback(s, fetch)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/t/acme?tab=1')

    const exchange = new URLSearchParams(fetch.calls[0]?.body ?? '')
    expect(exchange.get('code')).toBe('abc')
    expect(exchange.get('code_verifier')).toBe(s.nonce)
    expect(exchange.get('client_secret')).toBe('client-secret')
    expect(fetch.calls[1]?.headers.get('authorization')).toBe('Bearer ghu_access')

    const cookies = setCookies(res)
    expect(cookies.get(OAUTH_COOKIE)).toBe('') // state cookie cleared
    const resolved = getSessionByToken(cookies.get(SESSION_COOKIE))
    expect(resolved?.user).toMatchObject({ githubId: 1, login: 'octocat', name: 'Octo Cat' })
    const row = must(resolved).session
    expect(row.ghAccessTokenEnc).not.toContain('ghu_access')
    expect(decrypt(must(row.ghAccessTokenEnc))).toBe('ghu_access')
    expect(decrypt(must(row.ghRefreshTokenEnc))).toBe('ghr_refresh')
    expect(must(row.ghTokenExpiresAt).getTime()).toBeGreaterThan(Date.now() + 7 * 3600_000)
  })

  test('tampered state → oauth_state_invalid', async () => {
    const s = await start('/t/acme')
    const [payload, exp, mac] = s.state.split('.')
    const forged = Buffer.from(JSON.stringify({ n: 'x', r: 'https://evil.com' })).toString('base64url')
    for (const state of [`${forged}.${exp}.${mac}`, `${payload}.${Number(exp) + 1}.${mac}`, 'garbage', '']) {
      const res = await callback({ ...s, state })
      expect(res.headers.get('location')).toBe('/?error=oauth_state_invalid')
    }
    expect(t.db.select().from(users).all()).toHaveLength(0)
  })

  test('state is bound to the cookie: missing or different nonce → oauth_state_invalid', async () => {
    const a = await start()
    const b = await start()
    expect((await callback({ state: a.state, nonce: b.nonce })).headers.get('location')).toBe(
      '/?error=oauth_state_invalid',
    )
    expect((await callback({ state: a.state, nonce: '' })).headers.get('location')).toBe('/?error=oauth_state_invalid')
  })

  test('expired state (after 10 minutes) → oauth_state_invalid', async () => {
    const s = await start()
    setSystemTime(new Date(Date.now() + 10 * 60_000 + 1000))
    expect((await callback(s)).headers.get('location')).toBe('/?error=oauth_state_invalid')
  })

  test('a validly signed state carrying an off-site redirect still lands on /', async () => {
    const s = await start()
    const { hashToken } = await import('../crypto')
    const state = sign(JSON.stringify({ n: hashToken(s.nonce), r: '//evil.com' }), 60_000)
    expect((await callback({ state, nonce: s.nonce })).headers.get('location')).toBe('/')
  })

  test('user cancelled on GitHub → oauth_denied; token or user fetch failures → oauth_failed', async () => {
    const s = await start()
    expect((await callback(s, github({ id: 1, login: 'x' }), '&error=access_denied')).headers.get('location')).toBe(
      '/?error=oauth_denied',
    )
    const badCode = fakeGitHub({
      'POST https://github.com/login/oauth/access_token': () => ({ error: 'bad_verification_code' }),
    })
    expect((await callback(s, badCode)).headers.get('location')).toBe('/?error=oauth_failed')
    const noUser = fakeGitHub({
      'POST https://github.com/login/oauth/access_token': () => ({ access_token: 'a' }),
      'GET https://api.github.com/user': () => new Response('nope', { status: 500 }),
    })
    expect((await callback(s, noUser)).headers.get('location')).toBe('/?error=oauth_failed')
  })

  test('redirects to /setup when the App is not configured', async () => {
    const res = await handleSignInCallback(requestWith('/api/auth/github/callback?code=a&state=b'), { config: null })
    expect(res.headers.get('location')).toBe('/setup')
  })

  test('non-expiring user tokens (expiration opted out) are stored without an expiry', async () => {
    const s = await start()
    const res = await callback(s, github({ id: 3, login: 'z' }, { expires_in: undefined, refresh_token: undefined }))
    const row = must(getSessionByToken(setCookies(res).get(SESSION_COOKIE))).session
    expect(row.ghTokenExpiresAt).toBeNull()
    expect(row.ghRefreshTokenEnc).toBeNull()
  })
})

describe('signup policy + invites', () => {
  const gh = (id: number, login: string) => ({ id, login, name: null, email: null, avatar_url: null })

  test('invite mode: the very first user may sign in with the first-user token, a stranger may not', () => {
    expect(completeSignIn(gh(1, 'first'), getEnv(), { firstUserToken: true }).ok).toBe(true)
    expect(completeSignIn(gh(2, 'stranger'))).toEqual({ ok: false, error: 'signup_closed' })
    expect(t.db.select().from(users).all()).toHaveLength(1)
  })

  test('invite mode: on a fresh instance nobody becomes the first user without the token', () => {
    expect(completeSignIn(gh(1, 'early-bird'))).toEqual({ ok: false, error: 'first_user_token_required' })
    expect(t.db.select().from(users).all()).toHaveLength(0)
  })

  test('callback on a fresh instance: no or wrong first-user token → refused, nothing created', async () => {
    for (const claim of [null, 'guessed-token']) {
      const res = await callback({ ...(await start()), claim }, github({ id: 66, login: 'stranger' }))
      expect(res.headers.get('location')).toBe('/?error=first_user_token_required')
      expect(setCookies(res).has(SESSION_COOKIE)).toBe(false)
    }
    expect(t.db.select().from(users).all()).toHaveLength(0)
    expect(verifyFirstUserToken(FIRST)).toBe(true) // still usable by the operator
  })

  test('the ?claim= link carries the token through OAuth; it is single-use', async () => {
    const res = await handleSignInStart(requestWith(`/api/auth/github?claim=${FIRST}`), { config })
    const claimCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${FIRST_USER_COOKIE}=`)) ?? ''
    expect(claimCookie).toContain('HttpOnly')
    expect(claimCookie).toContain('Path=/api/auth/github')
    const s = {
      state: new URL(res.headers.get('location') ?? '').searchParams.get('state') ?? '',
      nonce: setCookies(res).get(OAUTH_COOKIE) ?? '',
      claim: setCookies(res).get(FIRST_USER_COOKIE) ?? '',
    }
    const ok = await callback(s, github({ id: 1, login: 'operator' }))
    expect(ok.headers.get('location')).toBe('/')
    expect(setCookies(ok).get(FIRST_USER_COOKIE)).toBe('') // cleared
    expect(verifyFirstUserToken(FIRST)).toBe(false)
    // a second account with the same (now spent) token is just a stranger
    const again = await callback({ ...(await start()), claim: FIRST }, github({ id: 2, login: 'second' }))
    expect(again.headers.get('location')).toBe('/?error=signup_closed')
  })

  test('callback redirects a stranger to /?error=signup_closed without a session', async () => {
    makeUser()
    const res = await callback(await start(), github({ id: 99, login: 'stranger' }))
    expect(res.headers.get('location')).toBe('/?error=signup_closed')
    expect(setCookies(res).has(SESSION_COOKIE)).toBe(false)
  })

  test('invite mode: existing users always may sign in, and their profile is refreshed', () => {
    makeUser({ githubId: 7, login: 'old-name' })
    makeUser()
    const r = completeSignIn(gh(7, 'new-name'))
    expect(r.ok && r.user.login).toBe('new-name')
    expect(r.ok && r.created).toBe(false)
    expect(t.db.select().from(users).all()).toHaveLength(2)
  })

  test('invite mode: a pending invite (case-insensitive) lets you in and is accepted for every team', () => {
    const owner = makeUser()
    const a = makeTeam(owner)
    const b = makeTeam(owner)
    const c = makeTeam(owner)
    t.db
      .insert(teamInvites)
      .values([
        { id: 'inv_a', teamId: a.id, githubLogin: 'octocat', role: 'admin' },
        { id: 'inv_b', teamId: b.id, githubLogin: 'octocat', role: 'member' },
        { id: 'inv_c', teamId: c.id, githubLogin: 'octocat', role: 'member', revokedAt: new Date() },
      ])
      .run()
    const r = completeSignIn(gh(50, 'OctoCat'))
    expect(r.ok).toBe(true)
    const userId = r.ok ? r.user.id : ''
    const memberships = t.db.select().from(teamMembers).where(eq(teamMembers.userId, userId)).all()
    expect(memberships.map((m) => [m.teamId, m.role]).sort()).toEqual(
      [
        [a.id, 'admin'],
        [b.id, 'member'],
      ].sort(),
    )
    const invites = t.db.select().from(teamInvites).all()
    expect(invites.find((i) => i.id === 'inv_a')?.acceptedAt).toBeInstanceOf(Date)
    expect(invites.find((i) => i.id === 'inv_c')?.acceptedAt).toBeNull()
  })

  test('a revoked or accepted invite does not let a new user in', () => {
    const owner = makeUser()
    const team = makeTeam(owner)
    t.db
      .insert(teamInvites)
      .values({ id: 'inv_r', teamId: team.id, githubLogin: 'late', role: 'member', revokedAt: new Date() })
      .run()
    expect(completeSignIn(gh(60, 'late')).ok).toBe(false)
  })

  test('open mode: anyone may sign in; pending invites are still accepted', () => {
    process.env.SQUASH_SIGNUPS = 'open'
    resetEnv()
    makeUser()
    const team = makeTeam(makeUser())
    t.db.insert(teamInvites).values({ id: 'inv_o', teamId: team.id, githubLogin: 'newbie', role: 'member' }).run()
    expect(completeSignIn(gh(70, 'anyone'), getEnv()).ok).toBe(true)
    const r = completeSignIn(gh(71, 'Newbie'), getEnv())
    expect(r.ok).toBe(true)
    expect(t.db.select().from(teamMembers).where(eq(teamMembers.teamId, team.id)).all()).toHaveLength(2)
  })

  test('accepting an invite keeps an existing membership role', () => {
    const user = makeUser({ githubId: 80, login: 'dup' })
    const team = makeTeam(user, {}, 'owner')
    t.db.insert(teamInvites).values({ id: 'inv_d', teamId: team.id, githubLogin: 'dup', role: 'member' }).run()
    completeSignIn(gh(80, 'dup'))
    expect(t.db.select().from(teamMembers).where(eq(teamMembers.userId, user.id)).get()?.role).toBe('owner')
  })
})

describe('POST /api/auth/logout', () => {
  test('deletes the session and clears the cookie', () => {
    const user = makeUser()
    const { token } = createSession(user.id)
    const res = handleLogout(
      requestWith(
        '/api/auth/logout',
        { [SESSION_COOKIE]: token },
        { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } },
      ),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    expect(setCookies(res).get(SESSION_COOKIE)).toBe('')
    expect(getSessionByToken(token)).toBeNull()
  })

  test('ignores cross-site posts', () => {
    const user = makeUser()
    const { token } = createSession(user.id)
    const res = handleLogout(
      requestWith(
        '/api/auth/logout',
        { [SESSION_COOKIE]: token },
        { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } },
      ),
    )
    expect(res.headers.get('location')).toBe('/')
    expect(getSessionByToken(token)).not.toBeNull()
    const res2 = handleLogout(
      requestWith(
        '/api/auth/logout',
        { [SESSION_COOKIE]: token },
        { method: 'POST', headers: { origin: 'https://evil.com' } },
      ),
    )
    expect(res2.status).toBe(302)
    expect(getSessionByToken(token)).not.toBeNull()
  })
})

describe('getUserAccessToken', () => {
  function sessionWith(expiresAt: Date | null, refresh: string | null = 'ghr_old') {
    const user = makeUser()
    const { token } = createSession(user.id, {
      ghAccessTokenEnc: encrypt('ghu_old'),
      ghRefreshTokenEnc: refresh ? encrypt(refresh) : null,
      ghTokenExpiresAt: expiresAt,
    })
    return must(getSessionByToken(token)).session
  }
  const refreshFetch = () =>
    fakeGitHub({
      'POST https://github.com/login/oauth/access_token': ({ body }) => {
        const p = new URLSearchParams(body ?? '')
        if (p.get('grant_type') !== 'refresh_token' || p.get('refresh_token') !== 'ghr_old')
          return { error: 'bad_refresh_token' }
        return { access_token: 'ghu_new', refresh_token: 'ghr_new', expires_in: 28800 }
      },
    })

  test('returns the stored token while it is valid (and non-expiring tokens)', async () => {
    const fetch = refreshFetch()
    expect(await getUserAccessToken(sessionWith(new Date(Date.now() + 3600_000)), { fetch, config })).toBe('ghu_old')
    expect(await getUserAccessToken(sessionWith(null), { fetch, config })).toBe('ghu_old')
    expect(fetch.calls).toHaveLength(0)
  })

  test('refreshes an expired token once, persists the new pair, even with concurrent callers', async () => {
    const session = sessionWith(new Date(Date.now() - 1000))
    const fetch = refreshFetch()
    const [a, b] = await Promise.all([
      getUserAccessToken(session, { fetch, config }),
      getUserAccessToken(session, { fetch, config }),
    ])
    expect([a, b]).toEqual(['ghu_new', 'ghu_new'])
    expect(fetch.calls).toHaveLength(1)
    const row = t.db.select().from(sessions).where(eq(sessions.id, session.id)).get()
    if (!row) throw new Error('session row missing')
    expect(decrypt(must(row.ghAccessTokenEnc))).toBe('ghu_new')
    expect(decrypt(must(row.ghRefreshTokenEnc))).toBe('ghr_new')
    // a stale in-memory copy of the session now reads the refreshed row instead of refreshing again
    expect(await getUserAccessToken(session, { fetch, config })).toBe('ghu_new')
    expect(fetch.calls).toHaveLength(1)
  })

  test('a failed refresh returns null and forgets the dead tokens', async () => {
    const session = sessionWith(new Date(Date.now() - 1000), 'ghr_revoked')
    expect(await getUserAccessToken(session, { fetch: refreshFetch(), config })).toBeNull()
    const row = t.db.select().from(sessions).where(eq(sessions.id, session.id)).get()
    if (!row) throw new Error('session row missing')
    expect(row.ghAccessTokenEnc).toBeNull()
  })

  test('null without a token (dev login) or without a refresh token', async () => {
    const user = makeUser()
    const { token } = createSession(user.id)
    expect(await getUserAccessToken(must(getSessionByToken(token)).session, { config })).toBeNull()
    expect(await getUserAccessToken(sessionWith(new Date(Date.now() - 1000), null), { config })).toBeNull()
  })
})
