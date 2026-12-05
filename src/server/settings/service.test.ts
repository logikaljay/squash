import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { input } from '@/lib/validate'
import { addMember, makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { providers, settings } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { settingsTargetInput, updateSettingsInput } from '../fns/settings'
import { resolveSettings } from './resolve'
import { getScopeSettings, listModelSettings, updateScopeSettings } from './service'

const t = setupTestDb()

function world() {
  const owner = makeUser({ login: 'owner' })
  const admin = makeUser({ login: 'admin' })
  const member = makeUser({ login: 'member' })
  const stranger = makeUser({ login: 'stranger' })
  const team = makeTeam(owner, { name: 'Acme', slug: 'acme' })
  addMember(team, admin, 'admin')
  addMember(team, member, 'member')
  const org = makeOrg(team, { accountLogin: 'acme-corp' })
  const repo = makeRepo(org, { name: 'api' })
  const provider = makeProvider(team, { label: 'Claude' })

  const other = makeTeam(stranger, { name: 'Other', slug: 'other' })
  const otherOrg = makeOrg(other, { accountLogin: 'other-corp' })
  const otherRepo = makeRepo(otherOrg, { name: 'secret' })
  const otherProvider = makeProvider(other)
  return { owner, admin, member, stranger, team, org, repo, provider, other, otherOrg, otherRepo, otherProvider }
}

function code(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(AppError)
    return (e as AppError).code
  }
}

const teamT = { teamSlug: 'acme' }
const orgT = { teamSlug: 'acme', orgLogin: 'acme-corp' }
const repoT = { teamSlug: 'acme', orgLogin: 'acme-corp', repoName: 'api' }

describe('authorization and tenant isolation', () => {
  test('members read; only admins write', () => {
    const w = world()
    expect(getScopeSettings(w.member, repoT).canEdit).toBe(false)
    expect(getScopeSettings(w.admin, repoT).canEdit).toBe(true)
    for (const target of [teamT, orgT, repoT]) {
      expect(code(() => updateScopeSettings(w.member, target, { prSummary: false }))).toBe('FORBIDDEN')
    }
    expect(t.db.select().from(settings).all()).toHaveLength(0)
    expect(code(() => updateScopeSettings(w.admin, repoT, { prSummary: false }))).toBeNull()
    expect(code(() => updateScopeSettings(w.owner, orgT, { prSummary: false }))).toBeNull()
  })

  test("another team's members, orgs, repos and providers are NOT_FOUND", () => {
    const w = world()
    // a stranger cannot see acme at all
    expect(code(() => getScopeSettings(w.stranger, repoT))).toBe('NOT_FOUND')
    expect(code(() => updateScopeSettings(w.stranger, teamT, { prSummary: false }))).toBe('NOT_FOUND')
    // acme's admin cannot reach the other team's org/repo through acme's slug
    expect(code(() => getScopeSettings(w.admin, { teamSlug: 'acme', orgLogin: 'other-corp' }))).toBe('NOT_FOUND')
    expect(
      code(() =>
        updateScopeSettings(
          w.admin,
          { teamSlug: 'acme', orgLogin: 'acme-corp', repoName: 'secret' },
          { riskScore: false },
        ),
      ),
    ).toBe('NOT_FOUND')
    expect(code(() => getScopeSettings(w.admin, { teamSlug: 'other' }))).toBe('NOT_FOUND')
    // a model must use a provider of this team
    expect(
      code(() => updateScopeSettings(w.admin, repoT, { model: { providerId: w.otherProvider.id, model: 'x' } })),
    ).toBe('NOT_FOUND')
    expect(code(() => updateScopeSettings(w.admin, repoT, { model: { providerId: 'prov_nope', model: 'x' } }))).toBe(
      'NOT_FOUND',
    )
    expect(t.db.select().from(settings).all()).toHaveLength(0)
  })

  test('an org detached from the team is NOT_FOUND', () => {
    const w = world()
    makeOrg(null, { accountLogin: 'loose' })
    expect(code(() => getScopeSettings(w.admin, { teamSlug: 'acme', orgLogin: 'loose' }))).toBe('NOT_FOUND')
  })

  test('validators', () => {
    expect(code(() => input(settingsTargetInput)({ teamSlug: 'acme', repoName: 'api' }))).toBe('BAD_REQUEST')
    expect(
      code(() => input(updateSettingsInput)({ teamSlug: 'acme', patch: { triggerMode: 'sometimes' } as never })),
    ).toBe('BAD_REQUEST')
    expect(code(() => input(updateSettingsInput)({ teamSlug: 'acme', patch: { nope: true } as never }))).toBe(
      'BAD_REQUEST',
    )
    expect(
      code(() => input(updateSettingsInput)({ teamSlug: 'acme', patch: { model: { providerId: 'p', model: ' ' } } })),
    ).toBe('BAD_REQUEST')
    const w = world()
    expect(code(() => updateScopeSettings(w.admin, teamT, {}))).toBe('BAD_REQUEST')
  })
})

describe('layering through the form', () => {
  test('team → inherited at org and repo; override at repo; reset', async () => {
    const w = world()
    const model = { providerId: w.provider.id, model: 'mock-1' }

    const team = updateScopeSettings(w.admin, teamT, { triggerMode: 'once_per_pr', model })
    expect(team.settings.triggerMode).toMatchObject({ value: 'once_per_pr', source: 'team', overridden: true })
    expect(team.settings.triggerMode.inherited).toMatchObject({ value: 'every_push', source: 'default' })

    const org = getScopeSettings(w.member, orgT)
    expect(org.scopeName).toBe('acme-corp')
    expect(org.settings.triggerMode).toMatchObject({
      value: 'once_per_pr',
      source: 'team',
      sourceName: 'Acme',
      overridden: false,
    })
    expect(org.settings.model.value).toEqual(model)

    updateScopeSettings(w.admin, orgT, { reviewDrafts: true })
    const repo = updateScopeSettings(w.admin, repoT, { triggerMode: 'manual', reviewDrafts: false })
    expect(repo.settings.triggerMode).toMatchObject({ value: 'manual', source: 'repo', overridden: true })
    expect(repo.settings.triggerMode.inherited).toMatchObject({ value: 'once_per_pr', source: 'team' })
    expect(repo.settings.reviewDrafts.inherited).toMatchObject({ value: true, source: 'org', sourceName: 'acme-corp' })
    expect((await resolveSettings(w.repo.id)).triggerMode.value).toBe('manual')

    const reset = updateScopeSettings(w.admin, repoT, { triggerMode: null, reviewDrafts: null })
    expect(reset.settings.triggerMode).toMatchObject({ value: 'once_per_pr', source: 'team', overridden: false })
    expect(reset.settings.reviewDrafts).toMatchObject({ value: true, source: 'org', overridden: false })
    expect((await resolveSettings(w.repo.id)).triggerMode).toEqual({ value: 'once_per_pr', source: 'team' })

    // repo names and org logins are matched case-insensitively
    expect(getScopeSettings(w.member, { teamSlug: 'acme', orgLogin: 'ACME-corp', repoName: 'API' }).scope).toBe('repo')
  })

  test('a model whose provider was deleted shows as orphaned, not inherited', () => {
    const w = world()
    const gone = makeProvider(w.team, { label: 'Old' })
    updateScopeSettings(w.admin, teamT, { model: { providerId: w.provider.id, model: 'mock-1' } })
    updateScopeSettings(w.admin, repoT, { model: { providerId: gone.id, model: 'old-model' } })
    t.db.delete(providers).where(eq(providers.id, gone.id)).run()

    const repo = getScopeSettings(w.admin, repoT)
    expect(repo.settings.model).toMatchObject({
      value: null,
      source: 'repo',
      overridden: true,
      orphanedModel: 'old-model',
    })
    expect(repo.settings.model.inherited).toMatchObject({
      value: { model: 'mock-1' },
      source: 'team',
      orphanedModel: null,
    })
    expect(repo.providers.map((p) => p.id)).toEqual([w.provider.id])

    const usage = listModelSettings(w.member, teamT).settings
    expect(usage).toEqual([
      expect.objectContaining({ scope: 'team', name: 'Acme', providerMissing: false }),
      expect.objectContaining({
        scope: 'repo',
        name: 'acme-corp/api',
        orgLogin: 'acme-corp',
        repoName: 'api',
        model: 'old-model',
        providerMissing: true,
      }),
    ])
    expect(code(() => listModelSettings(w.stranger, teamT))).toBe('NOT_FOUND')
  })

  test('no model anywhere resolves to null from the default', () => {
    const w = world()
    const s = getScopeSettings(w.member, repoT)
    expect(s.settings.model).toMatchObject({ value: null, source: 'default', sourceName: null, orphanedModel: null })
  })
})
