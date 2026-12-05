import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { addMember, makeOrg, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { findings, jobs, type Org, orgs, repos, reviews, type Team, type User } from '../db/schema'
import { setupTestDb } from '../db/testing'
import {
  bulkSetRepoWatched,
  disconnectOrg,
  getOrg,
  getRepo,
  listOrgs,
  listRepos,
  resyncOrg,
  setRepoWatched,
} from './service'

const t = setupTestDb()

interface World {
  owner: User
  admin: User
  member: User
  outsider: User
  team: Team
  other: Team
  org: Org
}

function world(): World {
  const owner = makeUser()
  const admin = makeUser()
  const member = makeUser()
  const outsider = makeUser()
  const team = makeTeam(owner)
  addMember(team, admin, 'admin')
  addMember(team, member, 'member')
  const other = makeTeam(outsider)
  const org = makeOrg(team, { accountLogin: 'Acme', accountType: 'Organization' })
  return { owner, admin, member, outsider, team, other, org }
}

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    if (isAppError(e)) return e.code
    throw e
  }
  return undefined
}

async function codeAsync(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn()
  } catch (e) {
    if (isAppError(e)) return e.code
    throw e
  }
  return undefined
}

describe('listOrgs / getOrg', () => {
  test('counts, status and links; only the team’s orgs', () => {
    const w = world()
    makeRepo(w.org, { watched: true })
    makeRepo(w.org)
    makeRepo(w.org, { removedAt: new Date(), watched: true }) // not counted
    makeOrg(w.team, { accountLogin: 'suspended-co', suspendedAt: new Date() })
    makeOrg(w.team, { accountLogin: 'gone-co', removedAt: new Date() })
    makeOrg(w.other, { accountLogin: 'not-ours' })
    makeOrg(null, { accountLogin: 'unclaimed' })

    const list = listOrgs(w.member, { teamSlug: w.team.slug })
    expect(list.map((o) => [o.login, o.status])).toEqual([
      ['Acme', 'active'],
      ['suspended-co', 'suspended'],
      ['gone-co', 'removed'],
    ])
    expect(list[0]).toMatchObject({
      repoCount: 2,
      watchedCount: 1,
      githubUrl: 'https://github.com/Acme',
      installationUrl: `https://github.com/organizations/Acme/settings/installations/${w.org.installationId}`,
    })

    expect(getOrg(w.member, { teamSlug: w.team.slug, orgLogin: 'acme' }).id).toBe(w.org.id) // case-insensitive
  })

  test('personal accounts link to the user installation settings', () => {
    const w = world()
    const personal = makeOrg(w.team, { accountLogin: 'jdoe', accountType: 'User' })
    expect(getOrg(w.member, { teamSlug: w.team.slug, orgLogin: 'jdoe' }).installationUrl).toBe(
      `https://github.com/settings/installations/${personal.installationId}`,
    )
  })

  test('tenant isolation: other teams’ orgs and non-members are NOT_FOUND', () => {
    const w = world()
    const foreign = makeOrg(w.other, { accountLogin: 'foreign' })
    makeRepo(foreign, { name: 'secret' })
    expect(code(() => listOrgs(w.outsider, { teamSlug: w.team.slug }))).toBe('NOT_FOUND')
    expect(code(() => getOrg(w.member, { teamSlug: w.team.slug, orgLogin: 'foreign' }))).toBe('NOT_FOUND')
    expect(code(() => listRepos(w.member, { teamSlug: w.team.slug, orgLogin: 'foreign' }))).toBe('NOT_FOUND')
    expect(code(() => getRepo(w.member, { teamSlug: w.team.slug, orgLogin: 'foreign', repoName: 'secret' }))).toBe(
      'NOT_FOUND',
    )
    // the outsider sees their own team's org, never ours
    expect(listOrgs(w.outsider, { teamSlug: w.other.slug }).map((o) => o.login)).toEqual(['foreign'])
  })
})

describe('listRepos', () => {
  test('keyset pagination covers every repo exactly once, in name order', () => {
    const w = world()
    const names = Array.from({ length: 257 }, (_, i) => `r-${String(i).padStart(3, '0')}`)
    for (const name of [...names].reverse()) makeRepo(w.org, { name })
    makeRepo(w.org, { name: 'zz-removed', removedAt: new Date() })
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = listRepos(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', cursor, limit: 100 })
      expect(page.total).toBe(257)
      seen.push(...page.repos.map((r) => r.name))
      cursor = page.nextCursor
      pages++
    } while (cursor)
    expect(pages).toBe(3)
    expect(seen).toEqual(names)
  })

  test('search (case-insensitive, LIKE-safe) and watched filter', () => {
    const w = world()
    makeRepo(w.org, { name: 'Billing-API', watched: true })
    makeRepo(w.org, { name: 'billing_web' })
    makeRepo(w.org, { name: 'docs' })
    const q = (extra: object) =>
      listRepos(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', ...extra }).repos.map((r) => r.name)
    expect(q({ q: 'BILL' })).toEqual(['Billing-API', 'billing_web'])
    expect(q({ q: '_' })).toEqual(['billing_web']) // `_` is literal, not a wildcard
    expect(q({ q: '%' })).toEqual([])
    expect(q({ filter: 'watched' })).toEqual(['Billing-API'])
    expect(q({ filter: 'unwatched' })).toEqual(['billing_web', 'docs'])
    expect(q({ q: 'bill', filter: 'unwatched' })).toEqual(['billing_web'])
  })

  test('lastReviewAt only counts this team’s reviews', () => {
    const w = world()
    const repo = makeRepo(w.org, { name: 'api' })
    const pr = makePullRequest(repo, w.team.id)
    const at = new Date('2026-11-01T00:00:00Z')
    t.db
      .insert(reviews)
      .values({
        id: newId('rev'),
        teamId: w.team.id,
        repoId: repo.id,
        pullRequestId: pr.id,
        trigger: 'opened',
        headSha: 'a',
        createdAt: at,
      })
      .run()
    // a later review recorded under another team (e.g. before a transfer) is not ours
    const otherPr = makePullRequest(repo, w.other.id, { number: 99_999 })
    t.db
      .insert(reviews)
      .values({
        id: newId('rev'),
        teamId: w.other.id,
        repoId: repo.id,
        pullRequestId: otherPr.id,
        trigger: 'opened',
        headSha: 'a',
        createdAt: new Date(),
      })
      .run()
    const [first] = listRepos(w.member, { teamSlug: w.team.slug, orgLogin: 'acme' }).repos
    expect(first?.lastReviewAt?.getTime()).toBe(at.getTime())
    expect(getRepo(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'api' }).stats.reviewsTotal).toBe(1)
  })

  test('bad cursor → BAD_REQUEST', () => {
    const w = world()
    expect(code(() => listRepos(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', cursor: 'nope' }))).toBe(
      'BAD_REQUEST',
    )
  })
})

describe('getRepo', () => {
  test('stats and recent reviews, scoped to the team', () => {
    const w = world()
    const repo = makeRepo(w.org, { name: 'api', watched: true })
    const pr = makePullRequest(repo, w.team.id, { title: 'Add thing' })
    const old = new Date(Date.now() - 60 * 86_400_000)
    const mk = (status: 'completed' | 'failed', createdAt: Date, tokens = 100) => {
      const id = newId('rev')
      t.db
        .insert(reviews)
        .values({
          id,
          teamId: w.team.id,
          repoId: repo.id,
          pullRequestId: pr.id,
          trigger: 'push',
          headSha: 'a',
          status,
          createdAt,
          inputTokens: tokens,
          outputTokens: tokens / 10,
          findingsCount: 1,
        })
        .run()
      return id
    }
    const r1 = mk('completed', old)
    mk('completed', new Date())
    mk('failed', new Date())
    for (const status of ['open', 'open', 'resolved'] as const) {
      t.db
        .insert(findings)
        .values({
          id: newId('fnd'),
          teamId: w.team.id,
          repoId: repo.id,
          pullRequestId: pr.id,
          reviewId: r1,
          fingerprint: 'f',
          path: 'a.ts',
          line: 1,
          severity: 'high',
          category: 'bug',
          title: 't',
          body: 'b',
          status,
        })
        .run()
    }

    const detail = getRepo(w.member, { teamSlug: w.team.slug, orgLogin: 'ACME', repoName: 'API' })
    expect(detail.repo).toMatchObject({ id: repo.id, watched: true, githubUrl: `https://github.com/${repo.fullName}` })
    expect(detail.org.id).toBe(w.org.id)
    expect(detail.stats).toMatchObject({
      reviewsTotal: 3,
      reviewsLast30d: 2,
      reviewsFailedLast30d: 1,
      pullRequestsReviewed: 1,
      findingsTotal: 3,
      findingsOpen: 2,
      findingsResolved: 1,
      inputTokensLast30d: 200,
      outputTokensLast30d: 20,
    })
    expect(detail.recentReviews).toHaveLength(3)
    expect(detail.recentReviews[2]).toMatchObject({ id: r1, pullRequest: { title: 'Add thing', number: pr.number } })
  })

  test('removed repos are still viewable; unknown → NOT_FOUND', () => {
    const w = world()
    makeRepo(w.org, { name: 'old', removedAt: new Date() })
    expect(
      getRepo(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'old' }).repo.removedAt,
    ).toBeInstanceOf(Date)
    expect(code(() => getRepo(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'nope' }))).toBe(
      'NOT_FOUND',
    )
  })
})

describe('writes', () => {
  test('member cannot change anything (FORBIDDEN); outsiders get NOT_FOUND', async () => {
    const w = world()
    const repo = makeRepo(w.org)
    const s = w.team.slug
    for (const u of [w.member, w.outsider]) {
      const expected = u === w.member ? 'FORBIDDEN' : 'NOT_FOUND'
      expect(code(() => setRepoWatched(u, { teamSlug: s, repoId: repo.id, watched: true }))).toBe(expected)
      expect(code(() => bulkSetRepoWatched(u, { teamSlug: s, orgLogin: 'acme', watched: true, all: true }))).toBe(
        expected,
      )
      expect(await codeAsync(() => resyncOrg(u, { teamSlug: s, orgLogin: 'acme' }))).toBe(expected)
      expect(code(() => disconnectOrg(u, { teamSlug: s, orgLogin: 'acme' }))).toBe(expected)
    }
    expect(t.db.select().from(repos).get()?.watched).toBe(false)
    expect(t.db.select().from(orgs).where(eq(orgs.id, w.org.id)).get()?.teamId).toBe(w.team.id)
  })

  test('setRepoWatched: admin toggles; other team’s repo is NOT_FOUND; removed repo cannot be watched', () => {
    const w = world()
    const repo = makeRepo(w.org)
    expect(setRepoWatched(w.admin, { teamSlug: w.team.slug, repoId: repo.id, watched: true })).toEqual({
      id: repo.id,
      watched: true,
    })
    expect(t.db.select().from(repos).where(eq(repos.id, repo.id)).get()?.watched).toBe(true)

    const foreign = makeRepo(makeOrg(w.other))
    expect(code(() => setRepoWatched(w.admin, { teamSlug: w.team.slug, repoId: foreign.id, watched: true }))).toBe(
      'NOT_FOUND',
    )
    // owner of the other team can't reach ours through their own team either
    expect(code(() => setRepoWatched(w.outsider, { teamSlug: w.other.slug, repoId: repo.id, watched: false }))).toBe(
      'NOT_FOUND',
    )

    const removed = makeRepo(w.org, { removedAt: new Date() })
    expect(code(() => setRepoWatched(w.admin, { teamSlug: w.team.slug, repoId: removed.id, watched: true }))).toBe(
      'CONFLICT',
    )
    expect(setRepoWatched(w.admin, { teamSlug: w.team.slug, repoId: removed.id, watched: false }).watched).toBe(false)
  })

  test('bulk: selected ids (foreign ids ignored) and all (skips archived/removed when watching)', () => {
    const w = world()
    const a = makeRepo(w.org)
    const b = makeRepo(w.org)
    const archived = makeRepo(w.org, { archived: true })
    const removed = makeRepo(w.org, { removedAt: new Date() })
    const foreign = makeRepo(makeOrg(w.other))
    const s = w.team.slug
    expect(
      bulkSetRepoWatched(w.admin, { teamSlug: s, orgLogin: 'acme', watched: true, repoIds: [a.id, foreign.id] }),
    ).toEqual({
      updated: 1,
    })
    expect(t.db.select().from(repos).where(eq(repos.id, foreign.id)).get()?.watched).toBe(false)

    expect(bulkSetRepoWatched(w.owner, { teamSlug: s, orgLogin: 'acme', watched: true, all: true })).toEqual({
      updated: 1,
    })
    const watched = (id: string) => t.db.select().from(repos).where(eq(repos.id, id)).get()?.watched
    expect([watched(a.id), watched(b.id), watched(archived.id), watched(removed.id)]).toEqual([
      true,
      true,
      false,
      false,
    ])

    expect(bulkSetRepoWatched(w.admin, { teamSlug: s, orgLogin: 'acme', watched: false, all: true })).toEqual({
      updated: 2,
    })
    expect(code(() => bulkSetRepoWatched(w.admin, { teamSlug: s, orgLogin: 'acme', watched: true }))).toBe(
      'BAD_REQUEST',
    )
  })

  test('resyncOrg queues one coalesced sync job; removed org → CONFLICT', async () => {
    const w = world()
    await resyncOrg(w.admin, { teamSlug: w.team.slug, orgLogin: 'acme' })
    await resyncOrg(w.admin, { teamSlug: w.team.slug, orgLogin: 'acme' })
    const queued = t.db.select().from(jobs).all()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ kind: 'installation.sync', payload: { installationId: w.org.installationId } })

    makeOrg(w.team, { accountLogin: 'gone', removedAt: new Date() })
    expect(await codeAsync(() => resyncOrg(w.admin, { teamSlug: w.team.slug, orgLogin: 'gone' }))).toBe('CONFLICT')
  })

  test('disconnectOrg detaches, unwatches, returns the uninstall URL, keeps rows', () => {
    const w = world()
    const repo = makeRepo(w.org, { watched: true })
    const res = disconnectOrg(w.admin, { teamSlug: w.team.slug, orgLogin: 'acme' })
    expect(res.uninstallUrl).toBe(
      `https://github.com/organizations/Acme/settings/installations/${w.org.installationId}`,
    )
    const org = t.db.select().from(orgs).where(eq(orgs.id, w.org.id)).get()
    expect(org).toMatchObject({ teamId: null, removedAt: null })
    expect(t.db.select().from(repos).where(eq(repos.id, repo.id)).get()?.watched).toBe(false)
    expect(listOrgs(w.admin, { teamSlug: w.team.slug })).toEqual([])
    expect(code(() => getOrg(w.admin, { teamSlug: w.team.slug, orgLogin: 'acme' }))).toBe('NOT_FOUND')
  })
})
