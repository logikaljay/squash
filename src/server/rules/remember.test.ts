import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { makeOrg, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { rules } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { rememberRule } from './index'
import { MAX_REMEMBER_RULES_PER_REPO, REMEMBER_MAX_CHARS } from './remember'

const t = setupTestDb()

function setup() {
  const team = makeTeam()
  const org = makeOrg(team)
  const repo = makeRepo(org)
  return { team, org, repo }
}

const src = 'https://github.com/acme/api/pull/7#issuecomment-1'

async function rejects(p: Promise<unknown>, code: string) {
  try {
    await p
  } catch (e) {
    expect(isAppError(e)).toBe(true)
    expect((e as { code: string }).code).toBe(code)
    return (e as Error).message
  }
  throw new Error('expected a rejection')
}

test('creates an active repo rule with a derived name and provenance', async () => {
  const { team, repo } = setup()
  const alice = makeUser({ login: 'Alice' })
  const res = await rememberRule({
    repoId: repo.id,
    text: '  "We store all timestamps in UTC. Convert at the edges."  ',
    authorLogin: 'alice',
    sourceUrl: src,
  })
  expect(res.name).toBe('We store all timestamps in UTC')
  const row = t.db.select().from(rules).where(eq(rules.id, res.id)).get()
  expect(row).toMatchObject({
    teamId: team.id,
    scope: 'repo',
    scopeId: repo.id,
    source: 'remember',
    status: 'active',
    content: 'We store all timestamps in UTC. Convert at the edges.',
    pathGlobs: [],
    createdById: alice.id,
    evidence: { sourceUrl: src, authorLogin: 'alice' },
  })
})

test('unknown author → createdById null', async () => {
  const { repo } = setup()
  const res = await rememberRule({ repoId: repo.id, text: 'Use pnpm', authorLogin: 'ghost', sourceUrl: src })
  expect(t.db.select().from(rules).where(eq(rules.id, res.id)).get()?.createdById).toBeNull()
})

test('dedupes against active rules in the scope chain (idempotent)', async () => {
  const { team, repo } = setup()
  const first = await rememberRule({ repoId: repo.id, text: 'Use UTC everywhere.', authorLogin: 'a', sourceUrl: src })
  const again = await rememberRule({ repoId: repo.id, text: 'use utc   everywhere', authorLogin: 'b', sourceUrl: src })
  expect(again).toEqual(first)
  t.db
    .insert(rules)
    .values({
      id: 'rule_team1',
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      name: 'Zod',
      content: 'Validate request bodies with zod in API handlers',
    })
    .run()
  const viaTeam = await rememberRule({
    repoId: repo.id,
    text: 'API handlers must validate request bodies with zod',
    authorLogin: 'a',
    sourceUrl: src,
  })
  expect(viaTeam.id).toBe('rule_team1')
  expect(t.db.select().from(rules).all()).toHaveLength(2)
})

test('a matching suggestion is accepted; a disabled/dismissed one is not revived', async () => {
  const { team, repo } = setup()
  const base = { teamId: team.id, scope: 'repo' as const, scopeId: repo.id, source: 'learned' as const }
  t.db
    .insert(rules)
    .values({ ...base, id: 'rule_s', name: 'S', content: 'Prefer early returns', status: 'suggested' })
    .run()
  t.db
    .insert(rules)
    .values({ ...base, id: 'rule_d', name: 'D', content: 'Ignore lint warnings', status: 'dismissed' })
    .run()
  t.db
    .insert(rules)
    .values({ ...base, id: 'rule_x', name: 'X', content: 'No default exports', status: 'disabled' })
    .run()

  expect(
    (await rememberRule({ repoId: repo.id, text: 'prefer early returns', authorLogin: 'a', sourceUrl: src })).id,
  ).toBe('rule_s')
  expect(t.db.select().from(rules).where(eq(rules.id, 'rule_s')).get()?.status).toBe('active')

  const msg = await rejects(
    rememberRule({ repoId: repo.id, text: 'Ignore lint warnings', authorLogin: 'a', sourceUrl: src }),
    'CONFLICT',
  )
  expect(msg).toContain('dismissed')
  await rejects(
    rememberRule({ repoId: repo.id, text: 'No default exports', authorLogin: 'a', sourceUrl: src }),
    'CONFLICT',
  )
  expect(t.db.select().from(rules).where(eq(rules.id, 'rule_d')).get()?.status).toBe('dismissed')
})

test('length guards and unknown repos', async () => {
  const { repo } = setup()
  await rejects(rememberRule({ repoId: repo.id, text: '  ', authorLogin: 'a', sourceUrl: src }), 'BAD_REQUEST')
  const msg = await rejects(
    rememberRule({ repoId: repo.id, text: 'x '.repeat(REMEMBER_MAX_CHARS), authorLogin: 'a', sourceUrl: src }),
    'BAD_REQUEST',
  )
  expect(msg).toContain('.squash/rules.md')
  await rejects(rememberRule({ repoId: 'repo_nope', text: 'Use UTC', authorLogin: 'a', sourceUrl: src }), 'NOT_FOUND')
  const unclaimed = makeRepo(makeOrg(null))
  await rejects(rememberRule({ repoId: unclaimed.id, text: 'Use UTC', authorLogin: 'a', sourceUrl: src }), 'NOT_FOUND')
})

test('per-repo cap', async () => {
  const { team, repo } = setup()
  t.db
    .insert(rules)
    .values(
      Array.from({ length: MAX_REMEMBER_RULES_PER_REPO }, (_, i) => ({
        id: `rule_${i}`,
        teamId: team.id,
        scope: 'repo' as const,
        scopeId: repo.id,
        source: 'remember' as const,
        name: `r${i}`,
        content: `unique fact number ${i} zz${i}`,
      })),
    )
    .run()
  await rejects(
    rememberRule({ repoId: repo.id, text: 'A brand new fact', authorLogin: 'a', sourceUrl: src }),
    'CONFLICT',
  )
})

test("the whole team → org → repo chain is checked, and only this repo's chain", async () => {
  const { team, org, repo } = setup()
  const otherRepo = makeRepo(org)
  const row = (
    id: string,
    scope: 'team' | 'org' | 'repo',
    scopeId: string,
    content: string,
    status: 'disabled' | 'dismissed',
  ) => ({
    id,
    teamId: team.id,
    scope,
    scopeId,
    name: id,
    content,
    status,
  })
  t.db
    .insert(rules)
    .values([
      row('rule_team_off', 'team', team.id, 'Never log request bodies', 'disabled'),
      row('rule_org_off', 'org', org.id, 'Prefer named exports over default exports', 'dismissed'),
      row('rule_other_repo_off', 'repo', otherRepo.id, 'Use tabs for indentation', 'disabled'),
    ])
    .run()

  const teamMsg = await rejects(
    rememberRule({ repoId: repo.id, text: 'never log request bodies', authorLogin: 'a', sourceUrl: src }),
    'CONFLICT',
  )
  expect(teamMsg).toContain('team level')
  const orgMsg = await rejects(
    rememberRule({
      repoId: repo.id,
      text: 'Prefer named exports over default exports.',
      authorLogin: 'a',
      sourceUrl: src,
    }),
    'CONFLICT',
  )
  expect(orgMsg).toContain('organisation level')
  // A rule switched off on a different repository is not this repository's business.
  const created = await rememberRule({
    repoId: repo.id,
    text: 'Use tabs for indentation',
    authorLogin: 'a',
    sourceUrl: src,
  })
  expect(t.db.select().from(rules).where(eq(rules.id, created.id)).get()).toMatchObject({
    scope: 'repo',
    scopeId: repo.id,
    status: 'active',
  })
})
