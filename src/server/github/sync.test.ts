import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { makeOrg, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { jobs, orgs, repos } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { runDueJobs } from '../jobs'
import { resetWorkerForTests } from '../jobs/worker'
import { repoContext, repoContextByGithubId } from './context'
import { registerGitHubJobs } from './jobs'
import { enqueueInstallationSync, syncInstallation } from './sync'
import { fakeErrorResponse, setupFakeGitHub } from './testing'

const t = setupTestDb()
const gh = setupFakeGitHub()

afterEach(() => resetWorkerForTests())

const orgRow = (installationId: number) => t.db.select().from(orgs).where(eq(orgs.installationId, installationId)).get()
const repoRows = (orgId: string) => t.db.select().from(repos).where(eq(repos.orgId, orgId)).all()
const repoByGithubId = (id: number) => t.db.select().from(repos).where(eq(repos.githubId, id)).get()

describe('syncInstallation', () => {
  test('creates the org and every repo, paging through the listing', async () => {
    const inst = gh.addInstallation({ login: 'acme', repos: 250, selection: 'selected' })
    await syncInstallation(inst.id)
    const org = orgRow(inst.id)
    expect(org).toMatchObject({
      accountLogin: 'acme',
      accountId: inst.account.id,
      accountType: 'Organization',
      repositorySelection: 'selected',
      teamId: null,
      removedAt: null,
      suspendedAt: null,
    })
    const rows = repoRows(org?.id ?? '')
    expect(rows).toHaveLength(250)
    expect(gh.count('GET', /^\/installation\/repositories$/)).toBe(3) // 100 + 100 + 50
    expect(rows.every((r) => r.watched === false && r.removedAt === null)).toBe(true)
  })

  test('is idempotent', async () => {
    const inst = gh.addInstallation({ repos: 5 })
    await syncInstallation(inst.id)
    const first = t.db.select().from(repos).all()
    await syncInstallation(inst.id)
    await syncInstallation(inst.id)
    expect(t.db.select().from(orgs).all()).toHaveLength(1)
    expect(t.db.select().from(repos).all()).toEqual(first)
  })

  test('concurrent syncs of one installation are serialized and converge', async () => {
    const inst = gh.addInstallation({ repos: 120 })
    await Promise.all([syncInstallation(inst.id), syncInstallation(inst.id), syncInstallation(inst.id)])
    expect(t.db.select().from(orgs).all()).toHaveLength(1)
    expect(t.db.select().from(repos).all()).toHaveLength(120)
  })

  test('preserves teamId and watched, updates fields, marks vanished repos removed', async () => {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation({ login: 'acme', repos: [{ name: 'api' }, { name: 'web' }, { name: 'old' }] })
    await syncInstallation(inst.id)
    const org = orgRow(inst.id)
    t.db.update(orgs).set({ teamId: team.id }).where(eq(orgs.installationId, inst.id)).run()
    const [api, web, old] = inst.repositories
    t.db.update(repos).set({ watched: true }).run()

    // GitHub side changes: rename, archive, default branch, removal, new repo, login change
    inst.account.login = 'acme-inc'
    if (api) Object.assign(api, { name: 'api2', full_name: 'acme-inc/api2', default_branch: 'trunk', private: true })
    if (web) web.archived = true
    inst.repositories = inst.repositories.filter((r) => r !== old)
    gh.addRepo(inst, { name: 'fresh' })

    await syncInstallation(inst.id)
    const after = orgRow(inst.id)
    expect(after?.teamId).toBe(team.id)
    expect(after?.accountLogin).toBe('acme-inc')
    expect(repoByGithubId(api?.id ?? 0)).toMatchObject({
      name: 'api2',
      fullName: 'acme-inc/api2',
      defaultBranch: 'trunk',
      private: true,
      watched: true,
    })
    expect(repoByGithubId(web?.id ?? 0)).toMatchObject({ archived: true, watched: true })
    expect(repoByGithubId(old?.id ?? 0)?.removedAt).toBeInstanceOf(Date)
    expect(repoByGithubId(old?.id ?? 0)?.watched).toBe(true) // kept for history
    expect(repoRows(org?.id ?? '').find((r) => r.name === 'fresh')?.watched).toBe(false)

    // a repo coming back is revived with its watched flag
    if (old) inst.repositories.push(old)
    await syncInstallation(inst.id)
    expect(repoByGithubId(old?.id ?? 0)).toMatchObject({ removedAt: null, watched: true })
  })

  test('installation gone (404) marks org and repos removed, keeps rows', async () => {
    const team = makeTeam(makeUser())
    const org = makeOrg(team, { installationId: 777 })
    makeRepo(org, { watched: true })
    await syncInstallation(777)
    expect(orgRow(777)?.removedAt).toBeInstanceOf(Date)
    expect(orgRow(777)?.teamId).toBe(team.id)
    expect(repoRows(org.id).every((r) => r.removedAt instanceof Date && r.watched)).toBe(true)
  })

  test('suspended installation: org updated, repos untouched, no token minted', async () => {
    const inst = gh.addInstallation({ repos: 2 })
    await syncInstallation(inst.id)
    inst.suspended_at = new Date().toISOString()
    inst.repositories = []
    await syncInstallation(inst.id)
    expect(orgRow(inst.id)?.suspendedAt).toBeInstanceOf(Date)
    expect(repoRows(orgRow(inst.id)?.id ?? '').every((r) => r.removedAt === null)).toBe(true)
    expect(gh.count('POST', /access_tokens$/)).toBe(1)
  })

  test('a failed listing changes no repos', async () => {
    const inst = gh.addInstallation({ repos: 150 })
    await syncInstallation(inst.id)
    gh.on((r) =>
      r.path === '/installation/repositories' && r.query.get('page') === '2' ? fakeErrorResponse(404, 'x') : undefined,
    )
    inst.repositories = inst.repositories.slice(0, 120)
    await expect(syncInstallation(inst.id)).rejects.toBeDefined()
    expect(
      t.db
        .select()
        .from(repos)
        .all()
        .filter((r) => r.removedAt),
    ).toHaveLength(0)
  })

  test('reinstall (new installation id): new detached org row, repos move over unwatched', async () => {
    const team = makeTeam(makeUser())
    const old = makeOrg(team, { installationId: 1, accountId: 9001, removedAt: new Date() })
    const repo = makeRepo(old, { watched: true, removedAt: new Date() })
    const inst = gh.addInstallation({
      accountId: 9001,
      login: old.accountLogin,
      repos: [{ id: repo.githubId, name: repo.name }],
    })
    await syncInstallation(inst.id)
    expect(t.db.select().from(orgs).where(eq(orgs.id, old.id)).get()).toMatchObject({
      teamId: team.id,
      installationId: 1,
    })
    const fresh = orgRow(inst.id)
    expect(fresh).toMatchObject({ teamId: null, removedAt: null })
    expect(fresh?.id).not.toBe(old.id)
    expect(repoByGithubId(repo.githubId)).toMatchObject({
      id: repo.id,
      orgId: fresh?.id,
      removedAt: null,
      watched: false,
    })
  })

  test('reinstall claimed by the same team before the sync keeps watched', async () => {
    const team = makeTeam(makeUser())
    const old = makeOrg(team, { installationId: 1, accountId: 9002, removedAt: new Date() })
    const repo = makeRepo(old, { watched: true, removedAt: new Date() })
    const inst = gh.addInstallation({ accountId: 9002, repos: [{ id: repo.githubId, name: repo.name }] })
    makeOrg(team, { installationId: inst.id, accountId: 9002 }) // install callback linked it first
    await syncInstallation(inst.id)
    expect(repoByGithubId(repo.githubId)).toMatchObject({ orgId: orgRow(inst.id)?.id, watched: true })
  })

  test('a repo moving to an org of another team is unwatched', async () => {
    const teamA = makeTeam(makeUser())
    const teamB = makeTeam(makeUser())
    const orgA = makeOrg(teamA)
    const repo = makeRepo(orgA, { watched: true })
    const inst = gh.addInstallation({ repos: [{ id: repo.githubId, name: repo.name }] })
    await syncInstallation(inst.id)
    t.db.update(orgs).set({ teamId: teamB.id }).where(eq(orgs.installationId, inst.id)).run()
    expect(repoByGithubId(repo.githubId)).toMatchObject({ orgId: orgRow(inst.id)?.id, watched: false })
  })
})

describe('installation.sync job', () => {
  test('the registered handler syncs; enqueue coalesces while queued', async () => {
    registerGitHubJobs()
    const inst = gh.addInstallation({ repos: 3 })
    await enqueueInstallationSync(inst.id)
    await enqueueInstallationSync(inst.id)
    expect(t.db.select().from(jobs).all()).toHaveLength(1)
    await Promise.all(runDueJobs())
    expect(t.db.select().from(jobs).get()?.status).toBe('done')
    expect(t.db.select().from(repos).all()).toHaveLength(3)
  })

  test('missing App config fails the job permanently', async () => {
    registerGitHubJobs()
    t.db.delete((await import('../db/schema')).appConfig).run()
    await enqueueInstallationSync(1)
    const original = console.error
    console.error = () => {}
    try {
      await Promise.all(runDueJobs())
    } finally {
      console.error = original
    }
    expect(t.db.select().from(jobs).get()?.status).toBe('failed')
  })
})

describe('repoContext', () => {
  test('resolves a repo and returns null once removed', () => {
    const team = makeTeam(makeUser())
    const org = makeOrg(team, { accountLogin: 'acme' })
    const repo = makeRepo(org, { name: 'api' })
    expect(repoContext(repo.id)).toMatchObject({
      teamId: team.id,
      installationId: org.installationId,
      owner: 'acme',
      name: 'api',
      repo: { id: repo.id },
      org: { id: org.id },
    })
    expect(repoContextByGithubId(repo.githubId)?.repo.id).toBe(repo.id)
    expect(repoContext('repo_missing')).toBeNull()

    t.db.update(repos).set({ removedAt: new Date() }).run()
    expect(repoContext(repo.id)).toBeNull()
    t.db.update(repos).set({ removedAt: null }).run()
    t.db.update(orgs).set({ removedAt: new Date() }).run()
    expect(repoContextByGithubId(repo.githubId)).toBeNull()
  })

  test('unclaimed org → teamId null; suspended still resolves', () => {
    const org = makeOrg(null, { suspendedAt: new Date() })
    const repo = makeRepo(org)
    expect(repoContext(repo.id)?.teamId).toBeNull()
  })
})
