import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { addMember, makeOrg, makeProvider, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { repos, reviews } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { writeSettingsOverrides } from '../settings/resolve'
import { bulkSetRepoWatched, getEffectiveRepoSettings, getRepoSummary } from './service'

// Reads and options added for the organisations/repository pages.

const t = setupTestDb()

function world() {
  const owner = makeUser()
  const member = makeUser()
  const outsider = makeUser()
  const team = makeTeam(owner)
  addMember(team, member, 'member')
  const other = makeTeam(outsider)
  const org = makeOrg(team, { accountLogin: 'Acme' })
  return { owner, member, outsider, team, other, org }
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn()
  } catch (e) {
    if (isAppError(e)) return e.code
    throw e
  }
  return undefined
}

describe('getRepoSummary', () => {
  test('case-insensitive lookup with this team’s last review; tenant isolation', async () => {
    const w = world()
    const repo = makeRepo(w.org, { name: 'Api', watched: true })
    const pr = makePullRequest(repo, w.team.id)
    const at = new Date('2026-01-02T03:04:05Z')
    t.db
      .insert(reviews)
      .values({
        id: newId('rev'),
        teamId: w.team.id,
        repoId: repo.id,
        pullRequestId: pr.id,
        trigger: 'opened',
        status: 'completed',
        headSha: 'a',
        createdAt: at,
      })
      .run()

    const s = getRepoSummary(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'API' })
    expect(s).toMatchObject({ id: repo.id, name: 'Api', watched: true, lastReviewAt: at })

    const none = makeRepo(w.org, { name: 'quiet' })
    expect(getRepoSummary(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'quiet' })).toMatchObject({
      id: none.id,
      lastReviewAt: null,
    })

    expect(
      await codeOf(() => getRepoSummary(w.member, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'nope' })),
    ).toBe('NOT_FOUND')
    expect(
      await codeOf(() => getRepoSummary(w.outsider, { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'api' })),
    ).toBe('NOT_FOUND')
    expect(
      await codeOf(() => getRepoSummary(w.outsider, { teamSlug: w.other.slug, orgLogin: 'acme', repoName: 'api' })),
    ).toBe('NOT_FOUND')
  })
})

describe('getEffectiveRepoSettings', () => {
  test('defaults, then layered values with their source and the model’s provider', async () => {
    const w = world()
    const repo = makeRepo(w.org, { name: 'api' })
    const input = { teamSlug: w.team.slug, orgLogin: 'acme', repoName: 'api' }

    const before = await getEffectiveRepoSettings(w.member, input)
    expect(before.settings.triggerMode).toEqual({ value: 'every_push', source: 'default' })
    expect(before.settings.model).toEqual({ value: null, source: 'default' })
    expect(before.provider).toBeNull()

    const provider = makeProvider(w.team, { label: 'Claude', kind: 'anthropic' })
    writeSettingsOverrides({
      teamId: w.team.id,
      scope: 'team',
      scopeId: w.team.id,
      patch: { model: { providerId: provider.id, model: 'claude-x' } },
    })
    writeSettingsOverrides({
      teamId: w.team.id,
      scope: 'org',
      scopeId: w.org.id,
      patch: { triggerMode: 'once_per_pr' },
    })
    writeSettingsOverrides({ teamId: w.team.id, scope: 'repo', scopeId: repo.id, patch: { reviewDrafts: true } })

    const after = await getEffectiveRepoSettings(w.member, input)
    expect(after.settings.triggerMode).toEqual({ value: 'once_per_pr', source: 'org' })
    expect(after.settings.reviewDrafts).toEqual({ value: true, source: 'repo' })
    expect(after.settings.model).toEqual({ value: { providerId: provider.id, model: 'claude-x' }, source: 'team' })
    expect(after.provider).toEqual({ id: provider.id, label: 'Claude', kind: 'anthropic' })
  })

  test('other teams’ repos are NOT_FOUND', async () => {
    const w = world()
    makeRepo(w.org, { name: 'api' })
    expect(
      await codeOf(() =>
        getEffectiveRepoSettings(w.outsider, { teamSlug: w.other.slug, orgLogin: 'acme', repoName: 'api' }),
      ),
    ).toBe('NOT_FOUND')
  })
})

describe('bulkSetRepoWatched with q', () => {
  test('all + q only touches matching names (LIKE-safe); q is ignored with repoIds', () => {
    const w = world()
    const a = makeRepo(w.org, { name: 'service-a' })
    const b = makeRepo(w.org, { name: 'Service-B' })
    const c = makeRepo(w.org, { name: 'web' })
    const pct = makeRepo(w.org, { name: 'odd%name' })
    const s = w.team.slug
    const watched = (id: string) => t.db.select().from(repos).where(eq(repos.id, id)).get()?.watched

    expect(
      bulkSetRepoWatched(w.owner, { teamSlug: s, orgLogin: 'acme', watched: true, all: true, q: 'SERVICE' }),
    ).toEqual({ updated: 2 })
    expect([watched(a.id), watched(b.id), watched(c.id), watched(pct.id)]).toEqual([true, true, false, false])

    expect(bulkSetRepoWatched(w.owner, { teamSlug: s, orgLogin: 'acme', watched: true, all: true, q: '%' })).toEqual({
      updated: 1,
    })
    expect(watched(pct.id)).toBe(true)

    expect(
      bulkSetRepoWatched(w.owner, { teamSlug: s, orgLogin: 'acme', watched: false, all: true, q: 'service-b' }),
    ).toEqual({ updated: 1 })
    expect(watched(b.id)).toBe(false)

    expect(
      bulkSetRepoWatched(w.owner, { teamSlug: s, orgLogin: 'acme', watched: true, repoIds: [c.id], q: 'zzz' }),
    ).toEqual({ updated: 1 })
  })
})
