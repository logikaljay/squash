import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isAppError } from '@/lib/errors'
import { input } from '@/lib/validate'
import { addMember, makeOrg, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { findings, type NewRule, reviews, rules } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { createRuleInput, listRulesInput } from '../fns/rules'
import {
  acceptSuggestion,
  countPendingSuggestions,
  createRule,
  deleteRule,
  dismissSuggestion,
  getRule,
  listRules,
  rulesForRepo,
  setRuleEnabled,
  updateRule,
} from './service'

const t = setupTestDb()

function setup() {
  const owner = makeUser({ login: 'owner' })
  const team = makeTeam(owner)
  const admin = makeUser({ login: 'admin' })
  const member = makeUser({ login: 'member' })
  addMember(team, admin, 'admin')
  addMember(team, member, 'member')
  const org = makeOrg(team, { accountLogin: 'acme' })
  const repo = makeRepo(org, { name: 'api' })
  const outsider = makeUser({ login: 'outsider' })
  const otherTeam = makeTeam(outsider)
  const otherOrg = makeOrg(otherTeam, { accountLogin: 'evil' })
  const otherRepo = makeRepo(otherOrg, { name: 'x' })
  return { owner, team, admin, member, org, repo, outsider, otherTeam, otherOrg, otherRepo, slug: team.slug }
}

function code(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (e) {
    if (isAppError(e)) return e.code
    throw e
  }
}

function insertRule(values: Omit<NewRule, 'id' | 'name' | 'content'> & Partial<NewRule>): string {
  const id = values.id ?? newId('rule')
  t.db
    .insert(rules)
    .values({ id, name: `rule ${id}`, content: `content ${id}`, ...values })
    .run()
  return id
}

describe('authorization', () => {
  test('members read, admins write, non-members get NOT_FOUND', () => {
    const { admin, member, outsider, slug, repo } = setup()
    const r = createRule(admin, { teamSlug: slug, scope: 'team', name: 'R', content: 'C' })
    expect(listRules(member, { teamSlug: slug })).toHaveLength(1)
    expect(getRule(member, { teamSlug: slug, ruleId: r.id }).id).toBe(r.id)
    expect(countPendingSuggestions(member, { teamSlug: slug })).toEqual({ count: 0 })
    expect(rulesForRepo(member, { teamSlug: slug, repoId: repo.id }).rules).toHaveLength(1)

    const writes: Array<(u: typeof member) => unknown> = [
      (u) => createRule(u, { teamSlug: slug, scope: 'team', name: 'X', content: 'Y' }),
      (u) => updateRule(u, { teamSlug: slug, ruleId: r.id, name: 'Z' }),
      (u) => setRuleEnabled(u, { teamSlug: slug, ruleId: r.id, enabled: false }),
      (u) => acceptSuggestion(u, { teamSlug: slug, ruleId: r.id }),
      (u) => dismissSuggestion(u, { teamSlug: slug, ruleId: r.id }),
      (u) => deleteRule(u, { teamSlug: slug, ruleId: r.id }),
    ]
    for (const w of writes) expect(code(() => w(member))).toBe('FORBIDDEN')
    for (const w of writes) expect(code(() => w(outsider))).toBe('NOT_FOUND')
    expect(code(() => listRules(outsider, { teamSlug: slug }))).toBe('NOT_FOUND')
    expect(code(() => getRule(outsider, { teamSlug: slug, ruleId: r.id }))).toBe('NOT_FOUND')
    expect(code(() => countPendingSuggestions(outsider, { teamSlug: slug }))).toBe('NOT_FOUND')
    expect(t.db.select().from(rules).where(eq(rules.id, r.id)).get()?.name).toBe('R')
  })
})

describe('tenant isolation', () => {
  test("another team's rules are invisible and untouchable through our slug", () => {
    const { admin, slug, outsider, otherTeam } = setup()
    const theirs = createRule(outsider, { teamSlug: otherTeam.slug, scope: 'team', name: 'Theirs', content: 'x' })
    expect(listRules(admin, { teamSlug: slug })).toEqual([])
    expect(code(() => getRule(admin, { teamSlug: slug, ruleId: theirs.id }))).toBe('NOT_FOUND')
    expect(code(() => updateRule(admin, { teamSlug: slug, ruleId: theirs.id, name: 'pwned' }))).toBe('NOT_FOUND')
    expect(code(() => deleteRule(admin, { teamSlug: slug, ruleId: theirs.id }))).toBe('NOT_FOUND')
    expect(code(() => setRuleEnabled(admin, { teamSlug: slug, ruleId: theirs.id, enabled: false }))).toBe('NOT_FOUND')
    expect(t.db.select().from(rules).where(eq(rules.id, theirs.id)).get()?.name).toBe('Theirs')
  })

  test('scopeId must belong to the team (create, update, accept, repo page)', () => {
    const { admin, slug, otherTeam, otherOrg, otherRepo, org, repo, team } = setup()
    expect(
      code(() => createRule(admin, { teamSlug: slug, scope: 'org', scopeId: otherOrg.id, name: 'a', content: 'b' })),
    ).toBe('NOT_FOUND')
    expect(
      code(() => createRule(admin, { teamSlug: slug, scope: 'repo', scopeId: otherRepo.id, name: 'a', content: 'b' })),
    ).toBe('NOT_FOUND')
    expect(
      code(() => createRule(admin, { teamSlug: slug, scope: 'team', scopeId: otherTeam.id, name: 'a', content: 'b' })),
    ).toBe('NOT_FOUND')
    expect(code(() => createRule(admin, { teamSlug: slug, scope: 'repo', name: 'a', content: 'b' }))).toBe(
      'BAD_REQUEST',
    )
    const mine = createRule(admin, { teamSlug: slug, scope: 'org', scopeId: org.id, name: 'a', content: 'b' })
    expect(
      code(() => updateRule(admin, { teamSlug: slug, ruleId: mine.id, scope: 'repo', scopeId: otherRepo.id })),
    ).toBe('NOT_FOUND')
    const sug = insertRule({ teamId: team.id, scope: 'repo', scopeId: repo.id, status: 'suggested', source: 'learned' })
    expect(
      code(() =>
        acceptSuggestion(admin, { teamSlug: slug, ruleId: sug, edits: { scope: 'org', scopeId: otherOrg.id } }),
      ),
    ).toBe('NOT_FOUND')
    expect(code(() => rulesForRepo(admin, { teamSlug: slug, repoId: otherRepo.id }))).toBe('NOT_FOUND')
    // a removed repo is not a valid target either
    const gone = makeRepo(org, { removedAt: new Date() })
    expect(
      code(() => createRule(admin, { teamSlug: slug, scope: 'repo', scopeId: gone.id, name: 'a', content: 'b' })),
    ).toBe('NOT_FOUND')
  })
})

describe('CRUD + lifecycle', () => {
  test('create → view shape with scope label, ref and creator', () => {
    const { admin, slug, org, repo, team } = setup()
    const teamRule = createRule(admin, {
      teamSlug: slug,
      scope: 'team',
      scopeId: null,
      name: '  Use   UTC ',
      content: ' Always UTC. ',
    })
    expect(teamRule).toMatchObject({
      scope: 'team',
      scopeId: team.id,
      scopeLabel: 'Team',
      scopeRef: {},
      name: 'Use UTC',
      content: 'Always UTC.',
      pathGlobs: [],
      source: 'manual',
      status: 'active',
      evidence: null,
      createdBy: { login: 'admin', avatarUrl: null },
      stats: { findings: 0, open: 0, resolved: 0, dismissed: 0 },
    })
    expect(createRule(admin, { teamSlug: slug, scope: 'org', scopeId: org.id, name: 'o', content: 'c' })).toMatchObject(
      {
        scopeLabel: 'acme',
        scopeRef: { orgLogin: 'acme' },
      },
    )
    expect(
      createRule(admin, {
        teamSlug: slug,
        scope: 'repo',
        scopeId: repo.id,
        name: 'r',
        content: 'c',
        pathGlobs: ['./src/**', 'src/**'],
      }),
    ).toMatchObject({
      scopeLabel: repo.fullName,
      scopeRef: { orgLogin: 'acme', repoName: 'api' },
      pathGlobs: ['src/**'],
    })
  })

  test('glob and size validation', () => {
    const { admin, slug } = setup()
    const make = (extra: object) => () =>
      createRule(admin, { teamSlug: slug, scope: 'team', name: 'n', content: 'c', ...extra })
    expect(code(make({ pathGlobs: ['../x'] }))).toBe('BAD_REQUEST')
    expect(code(make({ pathGlobs: ['/abs'] }))).toBe('BAD_REQUEST')
    expect(code(make({ name: '   ' }))).toBe('BAD_REQUEST')
    expect(code(make({ name: 'n'.repeat(81) }))).toBe('BAD_REQUEST')
    expect(code(make({ content: 'c'.repeat(30_001) }))).toBe('BAD_REQUEST')
    // the zod layer rejects the same shapes with readable messages
    expect(() => input(createRuleInput)({ teamSlug: slug, scope: 'team', name: '', content: 'c' })).toThrow('name')
    expect(() => input(createRuleInput)({ teamSlug: slug, scope: 'nope' as 'team', name: 'n', content: 'c' })).toThrow()
    expect(input(listRulesInput)({ teamSlug: slug, status: 'suggested' })).toEqual({
      teamSlug: slug,
      status: 'suggested',
    })
  })

  test('update, enable/disable, delete', () => {
    const { admin, slug, repo } = setup()
    const r = createRule(admin, { teamSlug: slug, scope: 'team', name: 'n', content: 'c' })
    const u = updateRule(admin, {
      teamSlug: slug,
      ruleId: r.id,
      name: 'New',
      content: 'New content',
      pathGlobs: ['api/**'],
      scope: 'repo',
      scopeId: repo.id,
    })
    expect(u).toMatchObject({
      name: 'New',
      content: 'New content',
      pathGlobs: ['api/**'],
      scope: 'repo',
      scopeId: repo.id,
    })
    expect(updateRule(admin, { teamSlug: slug, ruleId: r.id, scope: 'team' })).toMatchObject({
      scope: 'team',
      scopeLabel: 'Team',
    })
    expect(setRuleEnabled(admin, { teamSlug: slug, ruleId: r.id, enabled: false }).status).toBe('disabled')
    expect(setRuleEnabled(admin, { teamSlug: slug, ruleId: r.id, enabled: true }).status).toBe('active')
    expect(deleteRule(admin, { teamSlug: slug, ruleId: r.id })).toEqual({ ok: true })
    expect(code(() => getRule(admin, { teamSlug: slug, ruleId: r.id }))).toBe('NOT_FOUND')
  })

  test('suggestions: accept (with edits), dismiss, pending count, state guards', () => {
    const { admin, slug, team, repo } = setup()
    const base = {
      teamId: team.id,
      scope: 'repo' as const,
      scopeId: repo.id,
      source: 'learned' as const,
      status: 'suggested' as const,
    }
    const a = insertRule({ ...base, evidence: { rationale: 'why' } })
    const b = insertRule(base)
    const c = insertRule(base)
    expect(countPendingSuggestions(admin, { teamSlug: slug })).toEqual({ count: 3 })

    expect(code(() => setRuleEnabled(admin, { teamSlug: slug, ruleId: a, enabled: true }))).toBe('CONFLICT')
    const accepted = acceptSuggestion(admin, {
      teamSlug: slug,
      ruleId: a,
      edits: { name: 'Edited', pathGlobs: ['billing/**'], scope: 'team' },
    })
    expect(accepted).toMatchObject({
      status: 'active',
      name: 'Edited',
      pathGlobs: ['billing/**'],
      scope: 'team',
      source: 'learned',
      evidence: { rationale: 'why' },
      createdBy: { login: 'admin' },
    })
    expect(code(() => acceptSuggestion(admin, { teamSlug: slug, ruleId: a }))).toBe('CONFLICT')
    expect(code(() => acceptSuggestion(admin, { teamSlug: slug, ruleId: b, edits: { pathGlobs: ['../x'] } }))).toBe(
      'BAD_REQUEST',
    )
    expect(t.db.select().from(rules).where(eq(rules.id, b)).get()?.status).toBe('suggested')

    expect(dismissSuggestion(admin, { teamSlug: slug, ruleId: b }).status).toBe('dismissed')
    expect(code(() => dismissSuggestion(admin, { teamSlug: slug, ruleId: a }))).toBe('CONFLICT')
    expect(countPendingSuggestions(admin, { teamSlug: slug })).toEqual({ count: 1 })
    // changing your mind: a dismissed suggestion can still be accepted
    expect(acceptSuggestion(admin, { teamSlug: slug, ruleId: b }).status).toBe('active')
    expect(getRule(admin, { teamSlug: slug, ruleId: c }).status).toBe('suggested')
  })
})

describe('list + stats + repo view', () => {
  test('filters, ordering and finding stats', () => {
    const { admin, member, slug, team, org, repo } = setup()
    const tr = insertRule({ teamId: team.id, scope: 'team', scopeId: team.id, name: 'B team' })
    const or = insertRule({ teamId: team.id, scope: 'org', scopeId: org.id, name: 'A org', source: 'remember' })
    const rr = insertRule({ teamId: team.id, scope: 'repo', scopeId: repo.id, name: 'C repo', status: 'disabled' })
    const sg = insertRule({
      teamId: team.id,
      scope: 'repo',
      scopeId: repo.id,
      name: 'D sug',
      status: 'suggested',
      source: 'learned',
    })
    const stale = insertRule({ teamId: team.id, scope: 'repo', scopeId: 'repo_deleted', name: 'E stale' })

    // findings attributed to `tr`: 1 open, 2 resolved, 3 dismissed
    const pr = makePullRequest(repo, team.id)
    const reviewId = newId('rev')
    t.db
      .insert(reviews)
      .values({ id: reviewId, teamId: team.id, repoId: repo.id, pullRequestId: pr.id, trigger: 'opened', headSha: 'a' })
      .run()
    const statuses = ['open', 'resolved', 'resolved', 'dismissed', 'dismissed', 'dismissed'] as const
    for (const status of statuses) {
      t.db
        .insert(findings)
        .values({
          id: newId('fnd'),
          teamId: team.id,
          repoId: repo.id,
          pullRequestId: pr.id,
          reviewId,
          fingerprint: newId('fnd'),
          path: 'a',
          line: 1,
          severity: 'low',
          category: 'x',
          title: 't',
          body: 'b',
          ruleId: tr,
          status,
        })
        .run()
    }

    const all = listRules(member, { teamSlug: slug })
    expect(all.map((r) => r.id)).toEqual([sg, tr, or, stale, rr])
    expect(all.find((r) => r.id === tr)?.stats).toEqual({ findings: 6, open: 1, resolved: 2, dismissed: 3 })
    expect(all.find((r) => r.id === stale)?.scopeLabel).toBe('(removed)')
    expect(listRules(member, { teamSlug: slug, scope: 'repo', scopeId: repo.id }).map((r) => r.id)).toEqual([sg, rr])
    expect(listRules(member, { teamSlug: slug, status: 'active', scope: 'org' }).map((r) => r.id)).toEqual([or])
    expect(listRules(member, { teamSlug: slug, source: 'learned' }).map((r) => r.id)).toEqual([sg])

    const view = rulesForRepo(admin, { teamSlug: slug, repoId: repo.id })
    expect(view.repo).toEqual({ id: repo.id, fullName: repo.fullName, orgId: org.id })
    expect(view.rules.map((r) => r.id)).toEqual([tr, or])
    expect(view.suggested.map((r) => r.id)).toEqual([sg])
    expect(view.ruleFiles).toEqual(['.squash/rules.md', '.cursor/BUGBOT.md'])
  })
})
