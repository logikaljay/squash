import { describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { makeOrg, makeRepo, makeTeam, makeUser } from './db/fixtures'
import { newId } from './db/ids'
import { orgs, rules, settings } from './db/schema'
import { setupTestDb } from './db/testing'
import { rememberRule } from './rules'
import { rulesForRepo } from './rules/service'
import { getScopeSettings, updateScopeSettings } from './settings/service'

// Security regressions found in the pre-release review. Each test failed before its fix.

const t = setupTestDb()

/**
 * Team A has org/repo-scoped rules and settings, then disconnects the GitHub account (orgs.teamId →
 * null; those rows are deliberately kept). Someone in team B who can see the installation links it:
 * the same org row (and repo ids) now belongs to team B.
 */
function relinked() {
  const a = makeUser({ login: 'alice' })
  const teamA = makeTeam(a)
  const b = makeUser({ login: 'bob' })
  const teamB = makeTeam(b)
  const org = makeOrg(teamA, { accountLogin: 'acme' })
  const repo = makeRepo(org, { name: 'api' })
  const rule = (scope: 'org' | 'repo', status: 'active' | 'suggested', content: string) =>
    t.db
      .insert(rules)
      .values({
        id: newId('rule'),
        teamId: teamA.id,
        scope,
        scopeId: scope === 'org' ? org.id : repo.id,
        name: content,
        content,
        status,
        source: status === 'suggested' ? 'learned' : 'manual',
      })
      .returning()
      .get()
  const orgRule = rule('org', 'active', 'TEAM A ORG SECRET')
  const repoSuggestion = rule('repo', 'suggested', 'Always check the billing webhook signature')
  updateScopeSettings(a, { teamSlug: teamA.slug, orgLogin: 'acme' }, { triggerMode: 'manual' })
  t.db.update(orgs).set({ teamId: teamB.id }).where(eq(orgs.id, org.id)).run()
  return { a, b, teamA, teamB, org, repo, orgRule, repoSuggestion }
}

describe('tenant isolation after an org moves to another team', () => {
  test("rulesForRepo never returns another team's org/repo rules", () => {
    const { b, teamB, repo } = relinked()
    const res = rulesForRepo(b, { teamSlug: teamB.slug, repoId: repo.id })
    expect(res.rules.map((r) => r.content)).toEqual([])
  })

  test("@squash remember cannot activate or return another team's rule", async () => {
    const { repo, repoSuggestion } = relinked()
    const out = await rememberRule({
      repoId: repo.id,
      text: repoSuggestion.content,
      authorLogin: 'mallory',
      sourceUrl: 'https://github.com/acme/api/pull/1#issuecomment-1',
    })
    expect(out.id).not.toBe(repoSuggestion.id)
    const old = t.db.select().from(rules).where(eq(rules.id, repoSuggestion.id)).get()
    expect(old?.status).toBe('suggested')
  })

  test("team B's settings override takes effect and does not write into team A's row", () => {
    const { b, teamA, teamB, org } = relinked()
    const res = updateScopeSettings(b, { teamSlug: teamB.slug, orgLogin: 'acme' }, { triggerMode: 'once_per_pr' })
    expect(res.settings.triggerMode.overridden).toBe(true)
    expect(res.settings.triggerMode.value).toBe('once_per_pr')
    expect(getScopeSettings(b, { teamSlug: teamB.slug, orgLogin: 'acme' }).settings.triggerMode.value).toBe(
      'once_per_pr',
    )
    const leftover = t.db
      .select()
      .from(settings)
      .where(and(eq(settings.teamId, teamA.id), eq(settings.scopeId, org.id)))
      .get()
    expect(leftover).toBeUndefined()
  })
})
