import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { makeOrg, makeProvider, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { providers, settings } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { teamReadiness } from './readiness'
import { makeReview } from './testing'

const t = setupTestDb()

function setModel(teamId: string, scope: 'team' | 'org' | 'repo', scopeId: string, providerId: string | null) {
  t.db
    .insert(settings)
    .values({ id: newId('set'), teamId, scope, scopeId, providerId, model: providerId ? 'm-1' : null })
    .run()
}

test('a brand-new team has every step left to do', () => {
  const team = makeTeam(makeUser())
  expect(teamReadiness(team.id)).toEqual({
    steps: { orgConnected: false, repoWatched: false, providerAdded: false, modelChosen: false, reviewed: false },
    firstOrgLogin: null,
    watchedRepos: 0,
    watchedWithoutModel: 0,
    anyReview: false,
  })
})

test('steps tick off as the team sets up, and watched repos without a model are counted', () => {
  const team = makeTeam(makeUser())
  const org = makeOrg(team, { accountLogin: 'acme' })
  expect(teamReadiness(team.id).steps.orgConnected).toBe(true)
  expect(teamReadiness(team.id).firstOrgLogin).toBe('acme')

  const api = makeRepo(org, { watched: true })
  makeRepo(org, { watched: true, archived: true }) // archived: not reviewable, not counted
  makeRepo(org, { watched: false })
  let r = teamReadiness(team.id)
  expect(r.steps.repoWatched).toBe(true)
  expect(r.watchedRepos).toBe(1)
  expect(r.watchedWithoutModel).toBe(1)
  expect(r.steps.modelChosen).toBe(false)

  const provider = makeProvider(team)
  expect(teamReadiness(team.id).steps.providerAdded).toBe(true)

  setModel(team.id, 'team', team.id, provider.id)
  r = teamReadiness(team.id)
  expect(r.steps.modelChosen).toBe(true)
  expect(r.watchedWithoutModel).toBe(0)

  const pr = makePullRequest(api, team.id)
  makeReview(pr, { status: 'skipped', skipReason: 'no_model' })
  r = teamReadiness(team.id)
  expect(r.anyReview).toBe(true)
  expect(r.steps.reviewed).toBe(false)
  makeReview(pr)
  expect(teamReadiness(team.id).steps.reviewed).toBe(true)
})

test('a deleted provider means "no model" at the layer that chose it — no fall-through to the team', () => {
  const team = makeTeam(makeUser())
  const org = makeOrg(team)
  const a = makeRepo(org, { watched: true })
  makeRepo(org, { watched: true })
  const teamProvider = makeProvider(team)
  const repoProvider = makeProvider(team)
  setModel(team.id, 'team', team.id, teamProvider.id)
  setModel(team.id, 'repo', a.id, repoProvider.id)
  expect(teamReadiness(team.id).watchedWithoutModel).toBe(0)

  t.db.delete(providers).where(eq(providers.id, repoProvider.id)).run()
  const r = teamReadiness(team.id)
  expect(r.watchedWithoutModel).toBe(1)
  expect(r.steps.modelChosen).toBe(true) // the team default is still fine
})

test('org overrides can cover every watched repo without a team default', () => {
  const team = makeTeam(makeUser())
  const org = makeOrg(team)
  makeRepo(org, { watched: true })
  const p = makeProvider(team)
  setModel(team.id, 'org', org.id, p.id)
  const r = teamReadiness(team.id)
  expect(r.watchedWithoutModel).toBe(0)
  expect(r.steps.modelChosen).toBe(true)
})

test("another team's providers, orgs and reviews never count", () => {
  const team = makeTeam(makeUser())
  const other = makeTeam(makeUser())
  const theirOrg = makeOrg(other)
  const theirRepo = makeRepo(theirOrg, { watched: true })
  const theirProvider = makeProvider(other)
  setModel(other.id, 'team', other.id, theirProvider.id)
  makeReview(makePullRequest(theirRepo, other.id))
  // our team pointing at their provider must not count as a model either
  setModel(team.id, 'team', team.id, theirProvider.id)

  expect(teamReadiness(team.id)).toEqual({
    steps: { orgConnected: false, repoWatched: false, providerAdded: false, modelChosen: false, reviewed: false },
    firstOrgLogin: null,
    watchedRepos: 0,
    watchedWithoutModel: 0,
    anyReview: false,
  })
})
