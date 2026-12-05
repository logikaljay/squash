import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { AppError } from '@/lib/errors'
import { createSession, getSessionByToken } from '../auth/session'
import { fakeGitHub, must, TEST_APP_CONFIG } from '../auth/testing'
import { encrypt } from '../crypto'
import { addMember, makeOrg, makeTeam, makeUser } from '../db/fixtures'
import { orgs, type User } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { linkInstallation, listUnlinkedInstallations } from './installations'

const t = setupTestDb()
const config = TEST_APP_CONFIG

function sessionFor(user: User, token: string | null = 'ghu_user') {
  const { token: cookie } = createSession(user.id, {
    ghAccessTokenEnc: token === null ? null : encrypt(token),
    ghRefreshTokenEnc: null,
    ghTokenExpiresAt: null,
  })
  return must(getSessionByToken(cookie)).session
}

const inst = (id: number, login = `acct${id}`, type = 'Organization') => ({
  id,
  app_id: config.appId,
  account: { login, id: id * 10, type, avatar_url: null },
  repository_selection: 'all',
  suspended_at: null,
})

function github(opts: { status?: number; visible?: ReturnType<typeof inst>[] } = {}) {
  const visible = opts.visible ?? [inst(1), inst(2)]
  return fakeGitHub({
    'GET https://api.github.com/user/installations': ({ headers }) => {
      if (opts.status) return new Response('x', { status: opts.status })
      if (headers.get('authorization') !== 'Bearer ghu_user') return new Response('bad creds', { status: 401 })
      return { total_count: visible.length, installations: visible }
    },
  })
}

function admin() {
  const user = makeUser()
  const team = makeTeam(user, { slug: 'acme' })
  return { user, team }
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: AppError) => e.code,
  )

describe('listUnlinkedInstallations', () => {
  test('ok: visible installations no team has linked (known-but-unlinked rows count as unlinked)', async () => {
    const { user } = admin()
    makeOrg(makeTeam(makeUser()), { installationId: 2 })
    makeOrg(null, { installationId: 3 })
    const mine = {
      ...inst(3, 'me', 'User'),
      account: { login: 'me', id: user.githubId, type: 'User', avatar_url: null },
    }
    // inst(4): another person's personal account, visible only because the user collaborates on it
    const fetch = github({ visible: [inst(1), inst(2), mine, inst(4, 'someone', 'User')] })
    const res = await listUnlinkedInstallations(user, sessionFor(user), { teamSlug: 'acme' }, { fetch, config })
    expect(res.status).toBe('ok')
    if (res.status !== 'ok') return
    expect(res.installations.map((i) => i.installationId)).toEqual([1, 3])
    expect(res.installations[1]).toMatchObject({
      accountLogin: 'me',
      accountType: 'User',
      avatarUrl: null,
      suspended: false,
    })
  })

  test('no GitHub token (dev login) or a rejected one → reauth; GitHub down → unavailable (no throw)', async () => {
    const { user } = admin()
    const opts = { fetch: github(), config }
    expect(await listUnlinkedInstallations(user, sessionFor(user, null), { teamSlug: 'acme' }, opts)).toEqual({
      status: 'reauth',
    })
    expect(await listUnlinkedInstallations(user, sessionFor(user, 'ghu_bad'), { teamSlug: 'acme' }, opts)).toEqual({
      status: 'reauth',
    })
    expect(
      await listUnlinkedInstallations(
        user,
        sessionFor(user),
        { teamSlug: 'acme' },
        { fetch: github({ status: 502 }), config },
      ),
    ).toEqual({ status: 'unavailable' })
  })

  test('members are refused (FORBIDDEN) and outsiders see NOT_FOUND, before GitHub is called', async () => {
    const member = makeUser()
    addMember(makeTeam(makeUser(), { slug: 'm' }), member, 'member')
    const fetch = github()
    expect(
      await code(listUnlinkedInstallations(member, sessionFor(member), { teamSlug: 'm' }, { fetch, config })),
    ).toBe('FORBIDDEN')
    const outsider = makeUser()
    expect(
      await code(listUnlinkedInstallations(outsider, sessionFor(outsider), { teamSlug: 'm' }, { fetch, config })),
    ).toBe('NOT_FOUND')
    expect(fetch.calls).toHaveLength(0)
  })
})

describe('linkInstallation', () => {
  test('links a visible installation to the team', async () => {
    const { user, team } = admin()
    const opts = { fetch: github(), config }
    expect(await linkInstallation(user, sessionFor(user), { teamSlug: 'acme', installationId: 1 }, opts)).toMatchObject(
      { ok: true, accountLogin: 'acct1', alreadyLinked: false },
    )
    expect(t.db.select().from(orgs).where(eq(orgs.installationId, 1)).get()?.teamId).toBe(team.id)
  })

  test('a missing or rejected GitHub token is a reauth result, never UNAUTHENTICATED', async () => {
    const { user } = admin()
    const opts = { fetch: github(), config }
    for (const token of [null, 'ghu_bad']) {
      expect(
        await linkInstallation(user, sessionFor(user, token), { teamSlug: 'acme', installationId: 1 }, opts),
      ).toEqual({ ok: false, error: 'reauth' })
    }
    expect(t.db.select().from(orgs).all()).toHaveLength(0)
  })

  test('other failures throw AppErrors: not visible, linked elsewhere, GitHub down', async () => {
    const { user } = admin()
    makeOrg(makeTeam(makeUser()), { installationId: 2 })
    const opts = { fetch: github(), config }
    const link = (installationId: number, o = opts) =>
      code(linkInstallation(user, sessionFor(user), { teamSlug: 'acme', installationId }, o))
    expect(await link(99)).toBe('NOT_FOUND')
    expect(await link(2)).toBe('CONFLICT')
    expect(await link(1, { fetch: github({ status: 502 }), config })).toBe('INTERNAL')
  })

  test('members and outsiders are refused before GitHub is called', async () => {
    const owner = makeUser()
    const member = makeUser()
    addMember(makeTeam(owner, { slug: 'acme' }), member, 'member')
    const fetch = github()
    const args = { teamSlug: 'acme', installationId: 1 }
    expect(await code(linkInstallation(member, sessionFor(member), args, { fetch, config }))).toBe('FORBIDDEN')
    const outsider = makeUser()
    expect(await code(linkInstallation(outsider, sessionFor(outsider), args, { fetch, config }))).toBe('NOT_FOUND')
    expect(fetch.calls).toHaveLength(0)
  })
})
