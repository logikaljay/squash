import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { makeOrg, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { appConfig, jobs, orgs, repos, webhookDeliveries } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { syncInstallation } from './sync'
import { type FakeInstallation, setupFakeGitHub, signWebhook } from './testing'
import { handleGitHubWebhook, MAX_WEBHOOK_BODY_BYTES, verifyWebhookSignature } from './webhook'
import { setReviewHandlersForTests } from './webhook-events'

const t = setupTestDb()
const gh = setupFakeGitHub()

afterEach(() => setReviewHandlersForTests(null))

let n = 0
function request(
  event: string,
  payload: unknown,
  opts: { id?: string; secret?: string; signature?: string | null; body?: string } = {},
): Request {
  const body = opts.body ?? JSON.stringify(payload)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': event,
    'x-github-delivery': opts.id ?? `delivery-${++n}`,
  }
  const signature = opts.signature === undefined ? signWebhook(body, opts.secret ?? gh.webhookSecret) : opts.signature
  if (signature !== null) headers['x-hub-signature-256'] = signature
  return new Request('http://localhost/api/webhooks/github', { method: 'POST', headers, body })
}

async function deliver(event: string, payload: unknown, opts: Parameters<typeof request>[2] = {}) {
  const res = await handleGitHubWebhook(request(event, payload, opts))
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const delivery = (id: string) => t.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).get()
const orgOf = (installationId: number) => t.db.select().from(orgs).where(eq(orgs.installationId, installationId)).get()
const repoOf = (githubId: number) => t.db.select().from(repos).where(eq(repos.githubId, githubId)).get()
const syncJobs = () => t.db.select().from(jobs).where(eq(jobs.kind, 'installation.sync')).all()

function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error
  console.error = () => {}
  return fn().finally(() => {
    console.error = original
  })
}

describe('signature verification', () => {
  test('verifyWebhookSignature accepts only the exact HMAC', () => {
    const body = new TextEncoder().encode('{"a":1}')
    const good = signWebhook('{"a":1}', 's3cret')
    expect(verifyWebhookSignature('s3cret', body, good)).toBe(true)
    expect(verifyWebhookSignature('s3cret', body, good.toUpperCase().replace('SHA256', 'sha256'))).toBe(true)
    expect(verifyWebhookSignature('other', body, good)).toBe(false)
    expect(verifyWebhookSignature('s3cret', new TextEncoder().encode('{"a":2}'), good)).toBe(false)
    expect(verifyWebhookSignature('s3cret', body, null)).toBe(false)
    expect(verifyWebhookSignature('s3cret', body, 'sha1=abc')).toBe(false)
    expect(verifyWebhookSignature('s3cret', body, `${good}00`)).toBe(false)
    expect(verifyWebhookSignature('s3cret', body, 'sha256=zz')).toBe(false)
    expect(verifyWebhookSignature('', body, signWebhook('{"a":1}', ''))).toBe(false)
  })

  test('missing signature → 401, nothing recorded', async () => {
    const res = await deliver('ping', { zen: 'hi' }, { id: 'nosig', signature: null })
    expect(res.status).toBe(401)
    expect(delivery('nosig')).toBeUndefined()
  })

  test('wrong secret → 401', async () => {
    const res = await deliver('ping', { zen: 'hi' }, { id: 'badsig', secret: 'nope' })
    expect(res.status).toBe(401)
    expect(delivery('badsig')).toBeUndefined()
  })

  test('tampered body → 401', async () => {
    const body = JSON.stringify({ action: 'deleted', installation: { id: 1 } })
    const signature = signWebhook(body, gh.webhookSecret)
    const req = request('installation', null, { body: body.replace('1', '2'), signature })
    expect((await handleGitHubWebhook(req)).status).toBe(401)
  })

  test('malformed signature header → 401', async () => {
    expect((await deliver('ping', {}, { signature: 'sha256=' })).status).toBe(401)
    expect((await deliver('ping', {}, { signature: 'garbage' })).status).toBe(401)
  })

  test('App not configured → 503', async () => {
    t.db.delete(appConfig).run()
    expect((await deliver('ping', {})).status).toBe(503)
  })

  test('oversized body → 413 (declared or streamed)', async () => {
    const req = new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=00', 'content-length': String(MAX_WEBHOOK_BODY_BYTES + 1) },
      body: 'x',
    })
    expect((await handleGitHubWebhook(req)).status).toBe(413)
    const big = new Uint8Array(MAX_WEBHOOK_BODY_BYTES + 10)
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(big)
        c.close()
      },
    })
    const streamed = new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=00' },
      body: stream,
    })
    expect((await handleGitHubWebhook(streamed)).status).toBe(413)
  })

  test('signed but malformed → 400', async () => {
    expect((await deliver('ping', null, { body: 'not json' })).status).toBe(400)
    expect((await deliver('ping', null, { body: '[1,2]' })).status).toBe(400)
    expect((await deliver('Bad Event!', {})).status).toBe(400)
    expect((await deliver('ping', {}, { id: 'has spaces/and slashes' })).status).toBe(400)
  })

  test('non-POST → 405', async () => {
    const res = await handleGitHubWebhook(new Request('http://localhost/api/webhooks/github'))
    expect(res.status).toBe(405)
  })
})

describe('delivery dedupe', () => {
  test('ping is acknowledged and recorded as ignored', async () => {
    const res = await deliver('ping', { zen: 'Keep it logically awesome.', hook_id: 1 }, { id: 'p1' })
    expect(res).toEqual({ status: 200, body: { ok: true, status: 'ignored' } })
    expect(delivery('p1')).toMatchObject({ event: 'ping', status: 'ignored', error: null })
  })

  test('a processed delivery is not re-run', async () => {
    let calls = 0
    setReviewHandlersForTests({
      pull_request: async () => {
        calls++
      },
    })
    const payload = { action: 'opened', installation: { id: 5 }, number: 1 }
    expect((await deliver('pull_request', payload, { id: 'pr-1' })).body).toEqual({ ok: true, status: 'processed' })
    expect(await deliver('pull_request', payload, { id: 'pr-1' })).toEqual({
      status: 200,
      body: { ok: true, duplicate: true },
    })
    expect(calls).toBe(1)
    expect(delivery('pr-1')).toMatchObject({
      event: 'pull_request',
      action: 'opened',
      installationId: 5,
      status: 'processed',
    })
  })

  test('an errored delivery runs again on redelivery, and the error is recorded without leaking', async () => {
    let calls = 0
    setReviewHandlersForTests({
      issue_comment: async () => {
        calls++
        if (calls === 1) throw new Error('db exploded: secret-detail')
      },
    })
    const first = await quiet(() => deliver('issue_comment', { action: 'created' }, { id: 'c-1' }))
    expect(first.status).toBe(500)
    expect(JSON.stringify(first.body)).not.toContain('secret-detail')
    expect(delivery('c-1')).toMatchObject({ status: 'error' })
    expect(delivery('c-1')?.error).toContain('db exploded')

    const second = await deliver('issue_comment', { action: 'created' }, { id: 'c-1' })
    expect(second.body).toEqual({ ok: true, status: 'processed' })
    expect(delivery('c-1')).toMatchObject({ status: 'processed', error: null })
    expect(calls).toBe(2)
  })

  test('a delivery still in flight is not run twice; a stale claim is', async () => {
    t.db.insert(webhookDeliveries).values({ id: 'busy', event: 'ping', status: 'processing' }).run()
    expect((await deliver('ping', {}, { id: 'busy' })).body).toEqual({ ok: true, duplicate: true })
    t.db
      .update(webhookDeliveries)
      .set({ receivedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(webhookDeliveries.id, 'busy'))
      .run()
    expect((await deliver('ping', {}, { id: 'busy' })).body).toEqual({ ok: true, status: 'ignored' })
  })

  test('slow handlers are answered 202 and recorded when they finish', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    setReviewHandlersForTests({ pull_request_review_thread: () => gate })
    const res = await handleGitHubWebhook(
      request('pull_request_review_thread', { action: 'resolved' }, { id: 'slow' }),
      {
        budgetMs: 20,
      },
    )
    expect(res.status).toBe(202)
    expect(delivery('slow')?.status).toBe('processing')
    release()
    await Bun.sleep(5)
    expect(delivery('slow')?.status).toBe('processed')
  })
})

describe('review events are handed to the review pipeline', () => {
  test('each PR event goes to its handler with the payload', async () => {
    const seen: string[] = []
    setReviewHandlersForTests({
      pull_request: async (p) => void seen.push(`pr:${p.action}`),
      issue_comment: async (p) => void seen.push(`ic:${p.action}`),
      pull_request_review_comment: async (p) => void seen.push(`rc:${p.action}`),
      pull_request_review_thread: async (p) => void seen.push(`rt:${p.action}`),
    })
    await deliver('pull_request', { action: 'synchronize' })
    await deliver('issue_comment', { action: 'created' })
    await deliver('pull_request_review_comment', { action: 'edited' })
    await deliver('pull_request_review_thread', { action: 'resolved' })
    await deliver('pull_request_review', { action: 'submitted' }) // not subscribed (older Apps may still send it)
    expect(seen).toEqual(['pr:synchronize', 'ic:created', 'rc:edited', 'rt:resolved'])
  })

  test('the real (possibly unimplemented) handler throwing is contained', async () => {
    // Whatever review/events.ts does today, the receiver answers and records — never crashes.
    const res = await quiet(() => deliver('pull_request_review_thread', { action: 'resolved' }, { id: 'real' }))
    expect([200, 500]).toContain(res.status)
    expect(['processed', 'error']).toContain(delivery('real')?.status ?? '')
  })
})

// ── installation / repository events ────────────────────────────────────────────────────────

function installationPayload(inst: FakeInstallation, extra: Record<string, unknown> = {}) {
  return { installation: gh.installationPayload(inst), sender: { login: 'octocat' }, ...extra }
}

describe('installation events', () => {
  test('created: org + repos inline, then a sync job fills in details', async () => {
    const inst = gh.addInstallation({
      login: 'acme',
      repos: [{ name: 'api', default_branch: 'trunk' }, { name: 'web' }],
    })
    const stubs = inst.repositories.map((r) => ({ id: r.id, name: r.name, full_name: r.full_name, private: r.private }))
    const res = await deliver('installation', installationPayload(inst, { action: 'created', repositories: stubs }))
    expect(res.body).toEqual({ ok: true, status: 'processed' })
    const org = orgOf(inst.id)
    expect(org).toMatchObject({ accountLogin: 'acme', teamId: null })
    expect(t.db.select().from(repos).all()).toHaveLength(2)
    expect(syncJobs()).toHaveLength(1)
    await syncInstallation(inst.id)
    expect(repoOf(inst.repositories[0]?.id ?? 0)?.defaultBranch).toBe('trunk')
  })

  test('created after the install callback already claimed it keeps teamId', async () => {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation()
    makeOrg(team, { installationId: inst.id, accountId: inst.account.id })
    await deliver('installation', installationPayload(inst, { action: 'created', repositories: [] }))
    expect(orgOf(inst.id)?.teamId).toBe(team.id)
  })

  test('deleted: org and repos marked removed, rows and teamId/watched kept', async () => {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation()
    const org = makeOrg(team, { installationId: inst.id, accountId: inst.account.id })
    const repo = makeRepo(org, { watched: true })
    await deliver('installation', installationPayload(inst, { action: 'deleted' }))
    expect(orgOf(inst.id)).toMatchObject({ teamId: team.id })
    expect(orgOf(inst.id)?.removedAt).toBeInstanceOf(Date)
    expect(repoOf(repo.githubId)).toMatchObject({ watched: true })
    expect(repoOf(repo.githubId)?.removedAt).toBeInstanceOf(Date)
  })

  test('suspend / unsuspend', async () => {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation()
    makeOrg(team, { installationId: inst.id, accountId: inst.account.id })
    inst.suspended_at = '2026-01-02T03:04:05Z'
    await deliver('installation', installationPayload(inst, { action: 'suspend' }))
    expect(orgOf(inst.id)?.suspendedAt?.toISOString()).toBe('2026-01-02T03:04:05.000Z')
    inst.suspended_at = null
    await deliver('installation', installationPayload(inst, { action: 'unsuspend' }))
    expect(orgOf(inst.id)).toMatchObject({ suspendedAt: null, teamId: team.id })
    expect(syncJobs()).toHaveLength(1)
  })

  test('new_permissions_accepted queues a sync', async () => {
    const inst = gh.addInstallation()
    makeOrg(null, { installationId: inst.id, accountId: inst.account.id })
    await deliver('installation', installationPayload(inst, { action: 'new_permissions_accepted' }))
    expect(syncJobs()).toHaveLength(1)
  })

  test('a late event does not resurrect an uninstalled org', async () => {
    const inst = gh.addInstallation()
    makeOrg(null, { installationId: inst.id, accountId: inst.account.id, removedAt: new Date() })
    const repo = gh.repoPayload(inst.account, { name: 'late' })
    const res = await deliver(
      'installation_repositories',
      installationPayload(inst, { action: 'added', repositories_added: [repo], repositories_removed: [] }),
    )
    expect(res.body).toEqual({ ok: true, status: 'ignored' })
    expect(orgOf(inst.id)?.removedAt).toBeInstanceOf(Date)
    expect(repoOf(repo.id)).toBeUndefined()
  })
})

describe('installation_repositories events', () => {
  test('added / removed keep watched and teamId; debounced sync queued once', async () => {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation({ selection: 'selected' })
    const org = makeOrg(team, { installationId: inst.id, accountId: inst.account.id })
    const kept = makeRepo(org, { watched: true })
    const gone = makeRepo(org, { watched: true })
    const added = gh.repoPayload(inst.account, { name: 'new-one', private: true })
    await deliver(
      'installation_repositories',
      installationPayload(inst, {
        action: 'added',
        repository_selection: 'selected',
        repositories_added: [{ id: added.id, name: added.name, full_name: added.full_name, private: true }],
        repositories_removed: [],
      }),
    )
    await deliver(
      'installation_repositories',
      installationPayload(inst, {
        action: 'removed',
        repositories_added: [],
        repositories_removed: [{ id: gone.githubId, name: gone.name, full_name: gone.fullName, private: false }],
      }),
    )
    expect(repoOf(added.id)).toMatchObject({ orgId: org.id, private: true, watched: false })
    expect(repoOf(kept.githubId)).toMatchObject({ watched: true, removedAt: null })
    expect(repoOf(gone.githubId)?.removedAt).toBeInstanceOf(Date)
    expect(repoOf(gone.githubId)?.watched).toBe(true)
    expect(orgOf(inst.id)?.teamId).toBe(team.id)
    const queued = syncJobs()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.runAt.getTime()).toBeGreaterThan(Date.now())
  })

  test('unknown installation: org is created from the payload', async () => {
    const inst = gh.addInstallation({ login: 'surprise' })
    const r = gh.repoPayload(inst.account, { name: 'x' })
    await deliver(
      'installation_repositories',
      installationPayload(inst, { action: 'added', repositories_added: [r], repositories_removed: [] }),
    )
    expect(orgOf(inst.id)?.accountLogin).toBe('surprise')
    expect(repoOf(r.id)).toBeDefined()
  })

  test('a repo added while a sync is paging is not marked removed by that sync', async () => {
    const inst = gh.addInstallation({ repos: 150 })
    await syncInstallation(inst.id)
    const late = gh.repoPayload(inst.account, { name: 'late' })
    let fired = false
    gh.on(async (r) => {
      if (r.path === '/installation/repositories' && r.query.get('page') === '2' && !fired) {
        fired = true
        await deliver(
          'installation_repositories',
          installationPayload(inst, { action: 'added', repositories_added: [late], repositories_removed: [] }),
        )
      }
      return undefined
    })
    await syncInstallation(inst.id) // listing does not contain `late` yet
    expect(fired).toBe(true)
    expect(repoOf(late.id)?.removedAt).toBeNull()
  })
})

describe('repository events', () => {
  async function setup(selection: 'all' | 'selected' = 'all') {
    const team = makeTeam(makeUser())
    const inst = gh.addInstallation({ login: 'acme', selection, repos: [{ name: 'api' }] })
    await syncInstallation(inst.id)
    t.db.update(orgs).set({ teamId: team.id }).run()
    t.db.update(repos).set({ watched: true }).run()
    const repo = inst.repositories[0] as NonNullable<(typeof inst.repositories)[0]>
    return { team, inst, repo }
  }
  const send = (inst: FakeInstallation, action: string, repository: unknown, extra: Record<string, unknown> = {}) =>
    deliver('repository', { action, repository, installation: { id: inst.id }, ...extra })

  test('renamed', async () => {
    const { inst, repo } = await setup()
    await send(
      inst,
      'renamed',
      { ...repo, name: 'api-v2', full_name: 'acme/api-v2' },
      { changes: { repository: { name: { from: 'api' } } } },
    )
    expect(repoOf(repo.id)).toMatchObject({ name: 'api-v2', fullName: 'acme/api-v2', watched: true })
  })

  test('archived / unarchived', async () => {
    const { inst, repo } = await setup()
    await send(inst, 'archived', { ...repo, archived: true })
    expect(repoOf(repo.id)).toMatchObject({ archived: true, watched: true })
    await send(inst, 'unarchived', { ...repo, archived: false })
    expect(repoOf(repo.id)?.archived).toBe(false)
  })

  test('privatized / publicized', async () => {
    const { inst, repo } = await setup()
    await send(inst, 'privatized', { ...repo, private: true })
    expect(repoOf(repo.id)?.private).toBe(true)
    await send(inst, 'publicized', { ...repo, private: false })
    expect(repoOf(repo.id)?.private).toBe(false)
  })

  test('default branch change (edited)', async () => {
    const { inst, repo } = await setup()
    await send(
      inst,
      'edited',
      { ...repo, default_branch: 'develop' },
      { changes: { default_branch: { from: 'main' } } },
    )
    expect(repoOf(repo.id)).toMatchObject({ defaultBranch: 'develop', watched: true })
  })

  test('deleted marks removed, keeps the row', async () => {
    const { inst, repo } = await setup()
    await send(inst, 'deleted', repo)
    expect(repoOf(repo.id)?.removedAt).toBeInstanceOf(Date)
    expect(repoOf(repo.id)?.watched).toBe(true)
  })

  test('transferred away: removed from this org; transferred in: added', async () => {
    const { inst, repo } = await setup()
    await send(inst, 'transferred', { ...repo, full_name: 'other/api', owner: { login: 'other', id: 1, type: 'User' } })
    expect(repoOf(repo.id)?.removedAt).toBeInstanceOf(Date)
    expect(syncJobs()).toHaveLength(1)

    const incoming = gh.repoPayload(inst.account, { name: 'incoming' })
    await send(inst, 'transferred', incoming)
    expect(repoOf(incoming.id)).toMatchObject({ orgId: orgOf(inst.id)?.id, removedAt: null })
  })

  test('created: tracked only for "all repositories" installations', async () => {
    const all = await setup('all')
    const created = gh.repoPayload(all.inst.account, { name: 'brand-new' })
    await send(all.inst, 'created', created)
    expect(repoOf(created.id)?.watched).toBe(false)

    const sel = gh.addInstallation({ selection: 'selected' })
    await syncInstallation(sel.id)
    const other = gh.repoPayload(sel.account, { name: 'not-selected' })
    expect((await send(sel, 'created', other)).body).toEqual({ ok: true, status: 'ignored' })
    expect(repoOf(other.id)).toBeUndefined()
  })

  test('events for unknown installations or without one are ignored', async () => {
    const res = await deliver('repository', { action: 'renamed', repository: { id: 1, name: 'x', full_name: 'a/x' } })
    expect(res.body).toEqual({ ok: true, status: 'ignored' })
    const res2 = await deliver('repository', {
      action: 'renamed',
      repository: { id: 1, name: 'x', full_name: 'a/x' },
      installation: { id: 123456 },
    })
    expect(res2.body).toEqual({ ok: true, status: 'ignored' })
  })
})
