import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { DEFAULT_SETTINGS } from '@/lib/settings'
import { makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { providers } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { flatten, getScopeOverrides, resolveSettings, resolveSettingsForScope, writeSettingsOverrides } from './resolve'

const t = setupTestDb()

function setup() {
  const user = makeUser()
  const team = makeTeam(user)
  const org = makeOrg(team)
  const repo = makeRepo(org)
  const other = makeRepo(org)
  return { user, team, org, repo, other }
}

describe('resolveSettings', () => {
  test('no rows → all defaults', async () => {
    const { repo } = setup()
    const r = await resolveSettings(repo.id)
    expect(flatten(r)).toEqual(DEFAULT_SETTINGS)
    for (const v of Object.values(r)) expect(v.source).toBe('default')
  })

  test('layers resolve per key: repo ?? org ?? team ?? default', async () => {
    const { team, org, repo, other } = setup()
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { triggerMode: 'once_per_pr', reviewDrafts: true, prSummary: false },
    })
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'org',
      scopeId: org.id,
      patch: { triggerMode: 'manual', riskScore: false },
    })
    writeSettingsOverrides({ teamId: team.id, scope: 'repo', scopeId: repo.id, patch: { prSummary: true } })

    const r = await resolveSettings(repo.id)
    expect(r.triggerMode).toEqual({ value: 'manual', source: 'org' })
    expect(r.reviewDrafts).toEqual({ value: true, source: 'team' })
    expect(r.prSummary).toEqual({ value: true, source: 'repo' })
    expect(r.riskScore).toEqual({ value: false, source: 'org' })
    expect(r.incremental).toEqual({ value: true, source: 'default' })

    // a sibling repo without its own row only sees team + org
    const s = await resolveSettings(other.id)
    expect(s.prSummary).toEqual({ value: false, source: 'team' })
  })

  test('false at a more specific layer overrides true above it', async () => {
    const { team, repo } = setup()
    writeSettingsOverrides({ teamId: team.id, scope: 'team', scopeId: team.id, patch: { learnRules: true } })
    writeSettingsOverrides({ teamId: team.id, scope: 'repo', scopeId: repo.id, patch: { learnRules: false } })
    expect((await resolveSettings(repo.id)).learnRules).toEqual({ value: false, source: 'repo' })
  })

  test('null clears back to inherit', async () => {
    const { team, org, repo } = setup()
    writeSettingsOverrides({ teamId: team.id, scope: 'org', scopeId: org.id, patch: { triggerMode: 'manual' } })
    writeSettingsOverrides({ teamId: team.id, scope: 'org', scopeId: org.id, patch: { triggerMode: null } })
    expect((await resolveSettings(repo.id)).triggerMode.source).toBe('default')
  })

  test('model: providerId + model is one key and resolves as a pair', async () => {
    const { team, org, repo } = setup()
    const p1 = makeProvider(team, { label: 'Team default' })
    const p2 = makeProvider(team, { label: 'Org override' })
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { model: { providerId: p1.id, model: 'm-team' } },
    })
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'org',
      scopeId: org.id,
      patch: { model: { providerId: p2.id, model: 'm-org' } },
    })
    expect((await resolveSettings(repo.id)).model).toEqual({
      value: { providerId: p2.id, model: 'm-org' },
      source: 'org',
    })
  })

  test('model: a half-set pair (providerId without model) is ignored = inherit', async () => {
    const { team, org, repo } = setup()
    const p1 = makeProvider(team)
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { model: { providerId: p1.id, model: 'm' } },
    })
    writeSettingsOverrides({ teamId: team.id, scope: 'org', scopeId: org.id, patch: { triggerMode: 'manual' } })
    t.sqlite.exec(`UPDATE settings SET provider_id = '${p1.id}', model = NULL WHERE scope = 'org'`)
    expect((await resolveSettings(repo.id)).model.source).toBe('team')
  })

  test('model: a deleted provider resolves to "no model" at that layer (no silent fallback)', async () => {
    const { team, org, repo } = setup()
    const teamProvider = makeProvider(team)
    const orgProvider = makeProvider(team)
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { model: { providerId: teamProvider.id, model: 'a' } },
    })
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'org',
      scopeId: org.id,
      patch: { model: { providerId: orgProvider.id, model: 'b' } },
    })
    t.db.delete(providers).where(eq(providers.id, orgProvider.id)).run()

    const r = await resolveSettings(repo.id)
    expect(r.model).toEqual({ value: null, source: 'org' })
    expect(getScopeOverrides('org', org.id).model).toBeUndefined()
  })

  test("model: another team's provider id is treated as missing", async () => {
    const { team, repo } = setup()
    const otherTeam = makeTeam(makeUser())
    const foreign = makeProvider(otherTeam)
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'repo',
      scopeId: repo.id,
      patch: { model: { providerId: foreign.id, model: 'x' } },
    })
    expect((await resolveSettings(repo.id)).model).toEqual({ value: null, source: 'repo' })
  })

  test('unknown repo / unclaimed org → NOT_FOUND', async () => {
    await expect(resolveSettings('repo_missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const orphan = makeRepo(makeOrg(null))
    await expect(resolveSettings(orphan.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('resolveSettingsForScope', () => {
  test('returns what each scope would inherit, ignoring its own row', async () => {
    const { team, org, repo } = setup()
    writeSettingsOverrides({ teamId: team.id, scope: 'team', scopeId: team.id, patch: { triggerMode: 'once_per_pr' } })
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'org',
      scopeId: org.id,
      patch: { triggerMode: 'manual', reviewDrafts: true },
    })
    writeSettingsOverrides({ teamId: team.id, scope: 'repo', scopeId: repo.id, patch: { triggerMode: 'every_push' } })

    const forTeam = await resolveSettingsForScope('team', team.id)
    expect(forTeam.triggerMode).toEqual({ value: 'every_push', source: 'default' })

    const forOrg = await resolveSettingsForScope('org', org.id)
    expect(forOrg.triggerMode).toEqual({ value: 'once_per_pr', source: 'team' })
    expect(forOrg.reviewDrafts.source).toBe('default')

    const forRepo = await resolveSettingsForScope('repo', repo.id)
    expect(forRepo.triggerMode).toEqual({ value: 'manual', source: 'org' })
    expect(forRepo.reviewDrafts).toEqual({ value: true, source: 'org' })
  })
})

describe('writeSettingsOverrides', () => {
  test('only touches keys present in the patch', () => {
    const { team } = setup()
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { triggerMode: 'manual', prSummary: false },
    })
    writeSettingsOverrides({ teamId: team.id, scope: 'team', scopeId: team.id, patch: { prSummary: true } })
    expect(getScopeOverrides('team', team.id)).toEqual({ triggerMode: 'manual', prSummary: true })
  })
})
