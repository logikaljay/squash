import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createSession, getSessionByToken } from '../auth/session'
import { fakeGitHub, must, requestWith, sessionCookie, TEST_APP_CONFIG } from '../auth/testing'
import { encrypt, sign } from '../crypto'
import { addMember, makeOrg, makeTeam, makeUser } from '../db/fixtures'
import { jobs, orgs, type Team, type User } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { type GitHubInstallation, handleInstalled, handleInstallStart } from './install'

const t = setupTestDb()
const config = TEST_APP_CONFIG

afterEach(() => setSystemTime())

function signedIn(user: User, opts: { token?: string | null } = {}) {
  const { token } = createSession(user.id, {
    ghAccessTokenEnc: opts.token === null ? null : encrypt(opts.token ?? 'ghu_user'),
    ghRefreshTokenEnc: null,
    ghTokenExpiresAt: null,
  })
  return { cookie: sessionCookie(token), session: must(getSessionByToken(token)).session }
}

const inst = (id: number, login = `acct${id}`, extra: Partial<GitHubInstallation> = {}): GitHubInstallation => ({
  id,
  app_id: config.appId,
  account: { login, id: id * 10, type: 'Organization', avatar_url: `https://a/${id}` },
  repository_selection: 'all',
  suspended_at: null,
  ...extra,
})

/** GitHub as seen by the token `ghu_user`: it can see exactly `visible`. */
function github(visible: GitHubInstallation[], opts: { status?: number } = {}) {
  return fakeGitHub({
    'GET https://api.github.com/user/installations': ({ headers }) => {
      if (opts.status) return new Response('x', { status: opts.status })
      if (headers.get('authorization') !== 'Bearer ghu_user') return new Response('bad creds', { status: 401 })
      return { total_count: visible.length, installations: visible }
    },
  })
}

function setup(role: 'owner' | 'admin' | 'member' = 'owner') {
  const user = makeUser()
  const team = makeTeam(role === 'owner' ? user : makeUser(), { slug: 'acme' })
  if (role !== 'owner') addMember(team, user, role)
  return { user, team, ...signedIn(user) }
}

const syncJobs = () => t.db.select().from(jobs).where(eq(jobs.kind, 'installation.sync')).all()

async function installed(query: string, cookie: Record<string, string>, fetch = github([inst(5)])) {
  const res = await handleInstalled(requestWith(`/api/github/installed${query}`, cookie), { fetch, config })
  return res.headers.get('location')
}

function stateFor(team: Team, user: User, ttl = 3600_000) {
  return encodeURIComponent(sign(JSON.stringify({ t: team.id, u: user.id }), ttl))
}

describe('GET /api/github/install', () => {
  test('admins are sent to the App install page with a signed state', async () => {
    const { cookie } = setup('admin')
    const res = await handleInstallStart(requestWith('/api/github/install?team=acme', cookie), { config })
    const loc = new URL(must(res.headers.get('location')))
    expect(`${loc.origin}${loc.pathname}`).toBe('https://github.com/apps/squash-test/installations/new')
    expect(loc.searchParams.get('state')).toBeTruthy()
  })

  test('members are refused, outsiders see team_not_found, anonymous users sign in first', async () => {
    const { cookie } = setup('member')
    const res = await handleInstallStart(requestWith('/api/github/install?team=acme', cookie), { config })
    expect(res.headers.get('location')).toBe('/t/acme/orgs?error=forbidden')
    const outsider = signedIn(makeUser())
    const res2 = await handleInstallStart(requestWith('/api/github/install?team=acme', outsider.cookie), { config })
    expect(res2.headers.get('location')).toBe('/?error=team_not_found')
    const anon = await handleInstallStart(requestWith('/api/github/install?team=acme'), { config })
    expect(anon.headers.get('location')).toBe(
      `/api/auth/github?redirect=${encodeURIComponent('/api/github/install?team=acme')}`,
    )
  })

  test('unconfigured instance → /setup', async () => {
    const { cookie } = setup()
    const res = await handleInstallStart(requestWith('/api/github/install?team=acme', cookie), { config: null })
    expect(res.headers.get('location')).toBe('/setup')
  })
})

describe('GET /api/github/installed', () => {
  test('links a visible installation (no orgs row yet), enqueues a sync, redirects with connected=', async () => {
    const { user, team, cookie } = setup()
    const loc = await installed(`?installation_id=5&setup_action=install&state=${stateFor(team, user)}`, cookie)
    expect(loc).toBe('/t/acme/orgs?connected=acct5')
    const org = t.db.select().from(orgs).where(eq(orgs.installationId, 5)).get()
    expect(org).toMatchObject({ teamId: team.id, accountLogin: 'acct5', accountId: 50, accountType: 'Organization' })
    expect(syncJobs().map((j) => j.payload)).toEqual([{ installationId: 5 }])
  })

  test('claims an unowned orgs row the installation webhook already created', async () => {
    const { user, team, cookie } = setup()
    const existing = makeOrg(null, { installationId: 5, accountLogin: 'acct5' })
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?connected=acct5',
    )
    expect(t.db.select().from(orgs).all()).toHaveLength(1)
    expect(t.db.select().from(orgs).where(eq(orgs.id, existing.id)).get()?.teamId).toBe(team.id)
  })

  test('THE property: an installation the user cannot see on GitHub is never linked', async () => {
    const { user, team, cookie } = setup()
    makeOrg(null, { installationId: 777 }) // someone else's installation, known to squash
    const loc = await installed(`?installation_id=777&state=${stateFor(team, user)}`, cookie, github([inst(5)]))
    expect(loc).toBe('/t/acme/orgs?error=installation_not_visible')
    expect(t.db.select().from(orgs).where(eq(orgs.installationId, 777)).get()?.teamId).toBeNull()
    expect(syncJobs()).toHaveLength(0)
  })

  test("a personal account's installation can only be linked by that account (not its collaborators)", async () => {
    const { user, team, cookie } = setup()
    // GitHub lists a user's installation to anyone with access to one of its repos
    const personal = (accountId: number) =>
      inst(6, 'someone', { account: { login: 'someone', id: accountId, type: 'User', avatar_url: null } })
    const loc = await installed(`?installation_id=6&state=${stateFor(team, user)}`, cookie, github([personal(4242)]))
    expect(loc).toBe('/t/acme/orgs?error=installation_not_visible')
    expect(t.db.select().from(orgs).where(eq(orgs.installationId, 6)).get()).toBeUndefined()
    const own = await installed(
      `?installation_id=6&state=${stateFor(team, user)}`,
      cookie,
      github([personal(user.githubId)]),
    )
    expect(own).toBe('/t/acme/orgs?connected=someone')
  })

  test('installations of another App are ignored', async () => {
    const { user, team, cookie } = setup()
    const loc = await installed(
      `?installation_id=5&state=${stateFor(team, user)}`,
      cookie,
      github([inst(5, 'x', { app_id: 999 })]),
    )
    expect(loc).toBe('/t/acme/orgs?error=installation_not_visible')
  })

  test('an installation already linked to another team is refused', async () => {
    const { user, team, cookie } = setup()
    const other = makeTeam(makeUser())
    makeOrg(other, { installationId: 5 })
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?error=installation_linked_elsewhere',
    )
    expect(t.db.select().from(orgs).get()?.teamId).toBe(other.id)
  })

  test('re-linking to the same team is idempotent', async () => {
    const { user, team, cookie } = setup()
    makeOrg(team, { installationId: 5, accountLogin: 'acct5' })
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?connected=acct5',
    )
  })

  test('setup_action=request: nothing to link, tell the UI it awaits approval', async () => {
    const { user, team, cookie } = setup()
    expect(await installed(`?setup_action=request&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?pending=request',
    )
    expect(await installed('?setup_action=request', cookie)).toBe('/?pending=request')
  })

  test('state: tampered, expired, or minted for another user → install_state_invalid', async () => {
    const { user, team, cookie } = setup()
    const other = makeUser()
    expect(await installed(`?installation_id=5&state=x.${stateFor(team, user)}`, cookie)).toBe(
      '/?error=install_state_invalid',
    )
    expect(await installed(`?installation_id=5&state=${stateFor(team, other)}`, cookie)).toBe(
      '/?error=install_state_invalid',
    )
    const s = stateFor(team, user)
    setSystemTime(new Date(Date.now() + 3600_000 + 1000))
    expect(await installed(`?installation_id=5&state=${s}`, cookie)).toBe('/?error=install_state_invalid')
  })

  test('state for a team where the user is no longer admin → forbidden', async () => {
    const { user, team, cookie } = setup('member')
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?error=forbidden',
    )
  })

  test('anonymous: sign in, then come back to the same URL', async () => {
    const loc = await installed('?installation_id=5&setup_action=install', {})
    expect(loc).toBe(
      `/api/auth/github?redirect=${encodeURIComponent('/api/github/installed?installation_id=5&setup_action=install')}`,
    )
  })

  test('missing installation_id', async () => {
    const { user, team, cookie } = setup()
    expect(await installed(`?setup_action=install&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?error=missing_installation',
    )
  })

  test('no GitHub token on the session (dev login) → github_reauth_required; 401 from GitHub too', async () => {
    const user = makeUser()
    const team = makeTeam(user, { slug: 'acme' })
    const { cookie } = signedIn(user, { token: null })
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, cookie)).toBe(
      '/t/acme/orgs?error=github_reauth_required',
    )
    const revoked = signedIn(user, { token: 'ghu_revoked' })
    expect(await installed(`?installation_id=5&state=${stateFor(team, user)}`, revoked.cookie)).toBe(
      '/t/acme/orgs?error=github_reauth_required',
    )
    const warn = console.warn
    console.warn = () => {}
    const withToken = signedIn(user).cookie
    const down = await installed(
      `?installation_id=5&state=${stateFor(team, user)}`,
      withToken,
      github([], { status: 502 }),
    )
    console.warn = warn
    expect(down).toBe('/t/acme/orgs?error=github_unavailable')
  })

  describe('installs started on github.com (no state)', () => {
    test('exactly one admin team: verified and linked to it', async () => {
      const { team, cookie } = setup()
      expect(await installed('?installation_id=5&setup_action=install', cookie)).toBe('/t/acme/orgs?connected=acct5')
      expect(t.db.select().from(orgs).get()?.teamId).toBe(team.id)
    })

    test('still verified against the user token', async () => {
      const { cookie } = setup()
      expect(await installed('?installation_id=6&setup_action=install', cookie)).toBe(
        '/t/acme/orgs?error=installation_not_visible',
      )
    })

    test('no admin team → onboarding with the installation id', async () => {
      const { cookie } = setup('member')
      expect(await installed('?installation_id=5&setup_action=install', cookie)).toBe('/onboarding?installation_id=5')
      expect(t.db.select().from(orgs).all()).toHaveLength(0)
    })

    test('several admin teams → ask which one (claim=)', async () => {
      const { user, cookie } = setup()
      makeTeam(user, { slug: 'beta' })
      const loc = await installed('?installation_id=5&setup_action=install', cookie)
      expect(loc).toMatch(/^\/t\/(acme|beta)\/orgs\?claim=5$/)
      expect(t.db.select().from(orgs).all()).toHaveLength(0)
    })

    test('setup_action=update on an installation already linked to my team → back to it, re-sync', async () => {
      const { user, team, cookie } = setup()
      makeTeam(user, { slug: 'beta' })
      makeOrg(team, { installationId: 5, accountLogin: 'acct5' })
      expect(await installed('?installation_id=5&setup_action=update', cookie)).toBe('/t/acme/orgs?connected=acct5')
      expect(syncJobs()).toHaveLength(1)
    })
  })
})
