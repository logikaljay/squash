import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { addMember, makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { repos, rules } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { writeSettingsOverrides } from '../settings/resolve'
import { learningStatus, ruleScopeOptions, rulesForRepoByName, SCOPE_OPTION_REPO_LIMIT } from './service'

// The helpers behind the rules pages: repo tab by name, learning status, scope picker options.

const t = setupTestDb()

function setup() {
  const owner = makeUser({ login: 'owner' })
  const team = makeTeam(owner)
  const member = makeUser({ login: 'member' })
  addMember(team, member, 'member')
  const org = makeOrg(team, { accountLogin: 'acme' })
  const repo = makeRepo(org, { name: 'api', watched: true })
  const outsider = makeUser({ login: 'outsider' })
  const otherTeam = makeTeam(outsider)
  const otherOrg = makeOrg(otherTeam, { accountLogin: 'evil' })
  const otherRepo = makeRepo(otherOrg, { name: 'x' })
  return { owner, team, member, org, repo, outsider, otherTeam, otherOrg, otherRepo, slug: team.slug }
}

async function code(fn: () => unknown): Promise<string | null> {
  try {
    await fn()
    return null
  } catch (e) {
    if (isAppError(e)) return e.code
    throw e
  }
}

function insertRule(teamId: string, scope: 'team' | 'org' | 'repo', scopeId: string, extra: object = {}): string {
  const id = newId('rule')
  t.db
    .insert(rules)
    .values({ id, teamId, scope, scopeId, name: `rule ${id}`, content: 'x', ...extra })
    .run()
  return id
}

describe('rulesForRepoByName', () => {
  test('resolves the repo from org login + name, with rules and learning state', async () => {
    const { member, team, org, repo, slug } = setup()
    const tr = insertRule(team.id, 'team', team.id)
    const or = insertRule(team.id, 'org', org.id)
    const rr = insertRule(team.id, 'repo', repo.id)
    const sg = insertRule(team.id, 'repo', repo.id, { status: 'suggested', source: 'learned' })
    insertRule(team.id, 'repo', repo.id, { status: 'disabled' })

    const page = await rulesForRepoByName(member, { teamSlug: slug, orgLogin: 'acme', repoName: 'api' })
    expect(page.repo).toMatchObject({ id: repo.id, name: 'api', orgLogin: 'acme', removed: false })
    expect(page.rules.map((r) => r.id)).toEqual([tr, or, rr])
    expect(page.suggested.map((r) => r.id)).toEqual([sg])
    expect(page.learning).toEqual({ on: false, source: 'default', hasModel: false })

    writeSettingsOverrides({ teamId: team.id, scope: 'org', scopeId: org.id, patch: { learnRules: true } })
    const again = await rulesForRepoByName(member, { teamSlug: slug, orgLogin: 'acme', repoName: 'api' })
    expect(again.learning).toMatchObject({ on: true, source: 'org' })
  })

  test("another team's repo, an unknown repo, or a non-member → NOT_FOUND", async () => {
    const { member, outsider, slug } = setup()
    expect(await code(() => rulesForRepoByName(member, { teamSlug: slug, orgLogin: 'evil', repoName: 'x' }))).toBe(
      'NOT_FOUND',
    )
    expect(await code(() => rulesForRepoByName(member, { teamSlug: slug, orgLogin: 'acme', repoName: 'nope' }))).toBe(
      'NOT_FOUND',
    )
    expect(await code(() => rulesForRepoByName(outsider, { teamSlug: slug, orgLogin: 'acme', repoName: 'api' }))).toBe(
      'NOT_FOUND',
    )
  })
})

describe('learningStatus', () => {
  test('off by default; reports the team value, model and org/repo overrides that turn it on', () => {
    const { member, owner, team, org, repo, otherTeam, otherOrg, slug } = setup()
    expect(learningStatus(member, { teamSlug: slug })).toEqual({ team: false, teamHasModel: false, enabledIn: [] })

    const provider = makeProvider(team)
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { learnRules: true, model: { providerId: provider.id, model: 'm' } },
    })
    writeSettingsOverrides({ teamId: team.id, scope: 'org', scopeId: org.id, patch: { learnRules: true } })
    writeSettingsOverrides({ teamId: team.id, scope: 'repo', scopeId: repo.id, patch: { learnRules: true } })
    // another team's override never leaks in
    writeSettingsOverrides({ teamId: otherTeam.id, scope: 'org', scopeId: otherOrg.id, patch: { learnRules: true } })

    expect(learningStatus(owner, { teamSlug: slug })).toEqual({
      team: true,
      teamHasModel: true,
      enabledIn: [
        { scope: 'org', label: 'acme' },
        { scope: 'repo', label: repo.fullName },
      ],
    })
  })

  test('non-members get NOT_FOUND', async () => {
    const { outsider, slug } = setup()
    expect(await code(() => learningStatus(outsider, { teamSlug: slug }))).toBe('NOT_FOUND')
  })
})

describe('ruleScopeOptions', () => {
  test("lists the team's orgs and repos, searchable, never another team's or removed ones", () => {
    const { member, team, org, repo, slug } = setup()
    const web = makeRepo(org, { name: 'web_app' })
    const gone = makeRepo(org, { name: 'gone' })
    t.db.update(repos).set({ removedAt: new Date() }).where(eq(repos.id, gone.id)).run()

    const all = ruleScopeOptions(member, { teamSlug: slug })
    expect(all.team).toEqual({ id: team.id, name: team.name })
    expect(all.orgs.map((o) => o.login)).toEqual(['acme'])
    expect(all.repos.map((r) => r.id)).toEqual([repo.id, web.id]) // watched first
    expect(all.moreRepos).toBe(false)

    expect(ruleScopeOptions(member, { teamSlug: slug, q: 'WEB' }).repos.map((r) => r.id)).toEqual([web.id])
    // LIKE wildcards are literal
    expect(ruleScopeOptions(member, { teamSlug: slug, q: '_' }).repos.map((r) => r.id)).toEqual([web.id])
    expect(ruleScopeOptions(member, { teamSlug: slug, q: '%' }).repos).toEqual([])
  })

  test('caps the repository list', () => {
    const { member, org, slug } = setup()
    for (let i = 0; i < SCOPE_OPTION_REPO_LIMIT + 5; i++) makeRepo(org, { name: `r${i}` })
    const page = ruleScopeOptions(member, { teamSlug: slug })
    expect(page.repos).toHaveLength(SCOPE_OPTION_REPO_LIMIT)
    expect(page.moreRepos).toBe(true)
  })
})
