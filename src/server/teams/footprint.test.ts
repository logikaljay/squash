import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { addMember, makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { rules, settings, teamInvites } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { getTeamFootprint } from './footprint'

const t = setupTestDb()

function codeOf(fn: () => unknown): string {
  try {
    fn()
    return 'none'
  } catch (e) {
    return (e as { code?: string }).code ?? 'none'
  }
}

test('an empty team counts nothing but its owner', () => {
  const owner = makeUser()
  const team = makeTeam(owner, { slug: 'solo' })
  expect(getTeamFootprint(owner, 'solo')).toEqual({
    members: 1,
    owners: 1,
    pendingInvites: 0,
    orgs: [],
    watchedRepos: 0,
    providers: 0,
    hasDefaultModel: false,
    rules: 0,
    pullRequests: 0,
    reviews: 0,
    overrides: 0,
  })
  expect(team.slug).toBe('solo')
})

test('counts what the team holds and ignores other teams and removed things', () => {
  const owner = makeUser()
  const member = makeUser()
  const team = makeTeam(owner, { slug: 'acme' })
  addMember(team, member, 'member')
  const other = makeTeam(makeUser(), { slug: 'other' })

  const live = makeOrg(team, { accountLogin: 'Zeta' })
  makeOrg(team, { accountLogin: 'alpha', accountType: 'User' })
  const gone = makeOrg(team, { accountLogin: 'gone', removedAt: new Date() })
  makeOrg(other, { accountLogin: 'theirs' })
  makeRepo(live, { watched: true })
  makeRepo(live, { watched: false })
  makeRepo(live, { watched: true, removedAt: new Date() })
  makeRepo(gone, { watched: true })

  const provider = makeProvider(team)
  makeProvider(other)
  t.db
    .insert(settings)
    .values([
      { id: newId('set'), teamId: team.id, scope: 'team', scopeId: team.id, providerId: provider.id, model: 'm' },
      { id: newId('set'), teamId: team.id, scope: 'org', scopeId: live.id },
    ])
    .run()
  t.db
    .insert(rules)
    .values({ id: newId('rule'), teamId: team.id, scope: 'team', scopeId: team.id, name: 'r', content: 'c' })
    .run()
  t.db
    .insert(teamInvites)
    .values([
      { id: newId('inv'), teamId: team.id, githubLogin: 'pending', role: 'member' },
      { id: newId('inv'), teamId: team.id, githubLogin: 'revoked', role: 'member', revokedAt: new Date() },
      { id: newId('inv'), teamId: team.id, githubLogin: 'accepted', role: 'member', acceptedAt: new Date() },
    ])
    .run()

  const f = getTeamFootprint(member, 'acme')
  expect(f.members).toBe(2)
  expect(f.owners).toBe(1)
  expect(f.pendingInvites).toBe(1)
  expect(f.orgs.map((o) => o.login)).toEqual(['alpha', 'Zeta'])
  expect(f.orgs[0]?.accountType).toBe('User')
  expect(f.watchedRepos).toBe(1)
  expect(f.providers).toBe(1)
  expect(f.hasDefaultModel).toBe(true)
  expect(f.rules).toBe(1)
  expect(f.overrides).toBe(1)
})

test('a default model needs both provider and model', () => {
  const owner = makeUser()
  const team = makeTeam(owner, { slug: 'acme' })
  const provider = makeProvider(team)
  t.db
    .insert(settings)
    .values({ id: newId('set'), teamId: team.id, scope: 'team', scopeId: team.id })
    .run()
  expect(getTeamFootprint(owner, 'acme').hasDefaultModel).toBe(false)
  t.db.update(settings).set({ providerId: provider.id }).where(eq(settings.teamId, team.id)).run()
  expect(getTeamFootprint(owner, 'acme').hasDefaultModel).toBe(false)
})

test('non-members get NOT_FOUND', () => {
  makeTeam(makeUser(), { slug: 'acme' })
  expect(codeOf(() => getTeamFootprint(makeUser(), 'acme'))).toBe('NOT_FOUND')
})
