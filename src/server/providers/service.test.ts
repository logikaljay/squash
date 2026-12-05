import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { AppError } from '@/lib/errors'
import { input } from '@/lib/validate'
import { decryptJson, encryptJson } from '../crypto'
import { addMember, makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { providers, settings } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import { createProviderInput, testProviderCredentialsInput } from '../fns/providers'
import { getEngine } from '../inference'
import { type FakeServer, fakeServer, openAiError } from '../inference/testing'
import { providerActions } from './service'

const t = setupTestDb()
const savedEnv = { ...process.env }
afterEach(() => {
  process.env = { ...savedEnv }
  resetEnv()
})

function world() {
  const owner = makeUser({ login: 'owner' })
  const admin = makeUser({ login: 'admin' })
  const member = makeUser({ login: 'member' })
  const stranger = makeUser({ login: 'stranger' })
  const team = makeTeam(owner, { name: 'Acme' })
  addMember(team, admin, 'admin')
  addMember(team, member, 'member')
  const other = makeTeam(stranger, { name: 'Other' })
  return { owner, admin, member, stranger, team, other }
}

async function rejects(p: Promise<unknown>, code: string) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AppError)
  expect((error as AppError).code).toBe(code as AppError['code'])
}

const anthropicKey = 'sk-ant-api03-SECRETSECRETSECRET4f2a'

describe('authorization', () => {
  test('admin creates; member reads; member cannot change; non-member gets NOT_FOUND', async () => {
    const w = world()
    const created = await providerActions.create(w.admin, w.team.slug, {
      kind: 'anthropic',
      label: 'Claude',
      credentials: { apiKey: anthropicKey },
    })
    expect(created).toMatchObject({
      kind: 'anthropic',
      label: 'Claude',
      credentialHint: 'sk-ant-…4f2a',
      createdBy: { login: 'admin' },
    })

    const listed = await providerActions.list(w.member, w.team.slug)
    expect(listed.providers).toHaveLength(1)
    expect(listed.availableKinds).toContain('mock')
    expect(JSON.stringify(listed)).not.toContain('SECRET')
    expect(JSON.stringify(listed)).not.toContain('credentialsEnc')

    await rejects(
      providerActions.create(w.member, w.team.slug, { kind: 'mock', label: 'x', credentials: {} }),
      'FORBIDDEN',
    )
    await rejects(providerActions.update(w.member, w.team.slug, { providerId: created.id, label: 'y' }), 'FORBIDDEN')
    await rejects(providerActions.remove(w.member, w.team.slug, created.id), 'FORBIDDEN')
    await rejects(providerActions.test(w.member, w.team.slug, created.id), 'FORBIDDEN')
    await rejects(
      providerActions.testCredentials(w.member, w.team.slug, { kind: 'mock', credentials: {} }),
      'FORBIDDEN',
    )
    await rejects(providerActions.list(w.stranger, w.team.slug), 'NOT_FOUND')
    await rejects(
      providerActions.create(w.stranger, w.team.slug, { kind: 'mock', label: 'x', credentials: {} }),
      'NOT_FOUND',
    )
  })

  test('tenant isolation: another team admin cannot see or touch the provider by id', async () => {
    const w = world()
    const mine = makeProvider(w.team, { kind: 'anthropic', credentialsEnc: encryptJson({ apiKey: anthropicKey }) })
    expect((await providerActions.list(w.stranger, w.other.slug)).providers).toHaveLength(0)
    await rejects(
      providerActions.update(w.stranger, w.other.slug, { providerId: mine.id, label: 'pwned' }),
      'NOT_FOUND',
    )
    await rejects(providerActions.remove(w.stranger, w.other.slug, mine.id), 'NOT_FOUND')
    await rejects(providerActions.test(w.stranger, w.other.slug, mine.id), 'NOT_FOUND')
    await rejects(providerActions.models(w.stranger, w.other.slug, mine.id), 'NOT_FOUND')
    await rejects(providerActions.references(w.stranger, w.other.slug, mine.id), 'NOT_FOUND')
    expect(t.db.select().from(providers).where(eq(providers.id, mine.id)).get()?.label).toBe('Mock')
  })
})

describe('create / update validation', () => {
  test('credentials are validated per kind and stored encrypted', async () => {
    const w = world()
    await rejects(
      providerActions.create(w.admin, w.team.slug, { kind: 'anthropic', label: 'x', credentials: {} }),
      'BAD_REQUEST',
    )
    await rejects(
      providerActions.create(w.admin, w.team.slug, { kind: 'codex', label: 'x', credentials: { authJson: 'nope' } }),
      'BAD_REQUEST',
    )
    await rejects(
      providerActions.create(w.admin, w.team.slug, {
        kind: 'anthropic',
        label: '   ',
        credentials: { apiKey: anthropicKey },
      }),
      'BAD_REQUEST',
    )
    const p = await providerActions.create(w.admin, w.team.slug, {
      kind: 'openai',
      label: 'OpenAI',
      credentials: { apiKey: 'sk-proj-abcdefghijklmnop', extra: 'dropped' },
      baseUrl: 'http://evil.example',
    })
    expect(p.baseUrl).toBeNull()
    const row = t.db.select().from(providers).where(eq(providers.id, p.id)).get()
    expect(row?.credentialsEnc).not.toContain('sk-proj')
    expect(decryptJson(row?.credentialsEnc as string)).toEqual({ apiKey: 'sk-proj-abcdefghijklmnop' })
  })

  test('openai_compatible base URL: required, metadata always blocked, private only with opt-in', async () => {
    const w = world()
    const create = (baseUrl?: string) =>
      providerActions.create(w.admin, w.team.slug, {
        kind: 'openai_compatible',
        label: 'Local',
        credentials: {},
        baseUrl,
      })
    await rejects(create(), 'BAD_REQUEST')
    await rejects(create('http://169.254.169.254/latest/meta-data'), 'BAD_REQUEST')
    await rejects(create('http://127.0.0.1:11434/v1'), 'BAD_REQUEST')
    await rejects(create('http://[::ffff:10.0.0.1]/v1'), 'BAD_REQUEST')
    await rejects(create('file:///etc/passwd'), 'BAD_REQUEST')
    process.env.SQUASH_ALLOW_PRIVATE_PROVIDER_URLS = '1'
    resetEnv()
    const ok = await create('http://127.0.0.1:11434/v1/')
    expect(ok.baseUrl).toBe('http://127.0.0.1:11434/v1')
    await rejects(create('http://169.254.169.254/'), 'BAD_REQUEST')
  })

  test('mock is refused outside dev/test', async () => {
    const w = world()
    process.env.NODE_ENV = 'development'
    resetEnv()
    await rejects(
      providerActions.create(w.admin, w.team.slug, { kind: 'mock', label: 'm', credentials: {} }),
      'BAD_REQUEST',
    )
    expect((await providerActions.list(w.admin, w.team.slug)).availableKinds).not.toContain('mock')
  })

  test('changing the base URL requires re-entering a stored key; test state resets on credential change', async () => {
    const w = world()
    process.env.SQUASH_ALLOW_PRIVATE_PROVIDER_URLS = '1'
    resetEnv()
    const p = await providerActions.create(w.admin, w.team.slug, {
      kind: 'openai_compatible',
      label: 'Gateway',
      credentials: { apiKey: 'sk-gateway-123456789' },
      baseUrl: 'http://10.0.0.5:4000/v1',
    })
    t.db.update(providers).set({ lastTestedAt: new Date(), lastTestOk: true }).where(eq(providers.id, p.id)).run()
    await rejects(
      providerActions.update(w.admin, w.team.slug, { providerId: p.id, baseUrl: 'http://10.0.0.6:4000/v1' }),
      'BAD_REQUEST',
    )
    const renamed = await providerActions.update(w.admin, w.team.slug, {
      providerId: p.id,
      label: 'Renamed',
      baseUrl: 'http://10.0.0.5:4000/v1',
    })
    expect(renamed.label).toBe('Renamed')
    expect(renamed.lastTestOk).toBe(true)
    const moved = await providerActions.update(w.admin, w.team.slug, {
      providerId: p.id,
      baseUrl: 'http://10.0.0.6:4000/v1',
      credentials: { apiKey: 'sk-gateway-987654321' },
    })
    expect(moved.baseUrl).toBe('http://10.0.0.6:4000/v1')
    expect(moved.credentialHint).toBe('sk-…4321')
    expect(moved.lastTestOk).toBeNull()
  })

  test('server-fn input schemas', () => {
    expect(() =>
      input(createProviderInput)({ teamSlug: 'a', kind: 'nope' as never, label: 'x', credentials: {} }),
    ).toThrow(AppError)
    expect(input(testProviderCredentialsInput)({ teamSlug: 'a', kind: 'mock', credentials: {} }).kind).toBe('mock')
  })
})

describe('delete', () => {
  test('returns the team/org/repo settings that still reference it, and leaves them in place', async () => {
    const w = world()
    const p = makeProvider(w.team)
    const org = makeOrg(w.team, { accountLogin: 'acme-inc' })
    const repo = makeRepo(org, { name: 'api' })
    const rows = [
      { scope: 'team' as const, scopeId: w.team.id },
      { scope: 'org' as const, scopeId: org.id },
      { scope: 'repo' as const, scopeId: repo.id },
    ]
    for (const r of rows) {
      t.db
        .insert(settings)
        .values({ id: newId('set'), teamId: w.team.id, ...r, providerId: p.id, model: 'mock-1' })
        .run()
    }
    expect((await providerActions.references(w.member, w.team.slug, p.id)).references).toHaveLength(3)
    const result = await providerActions.remove(w.admin, w.team.slug, p.id)
    expect(result.deleted).toBe(true)
    expect(result.references.map((r) => [r.scope, r.name])).toEqual([
      ['team', 'Acme'],
      ['org', 'acme-inc'],
      ['repo', 'acme-inc/api'],
    ])
    expect(t.db.select().from(providers).where(eq(providers.id, p.id)).get()).toBeUndefined()
    expect(t.db.select().from(settings).all()).toHaveLength(3)
  })
})

describe('test / models', () => {
  let server: FakeServer
  beforeAll(() => {
    server = fakeServer((req) =>
      req.path.endsWith('/models')
        ? Response.json({ object: 'list', data: [{ id: 'qwen3', object: 'model', created: 0, owned_by: 'me' }] })
        : openAiError(401, 'bad key'),
    )
  })
  afterAll(() => server.stop())

  test('saved mock provider: test records the result; models listed', async () => {
    const w = world()
    const p = makeProvider(w.team)
    const r = await providerActions.test(w.admin, w.team.slug, p.id)
    expect(r.ok).toBe(true)
    expect(t.db.select().from(providers).where(eq(providers.id, p.id)).get()?.lastTestOk).toBe(true)
    expect(await providerActions.models(w.member, w.team.slug, p.id)).toEqual({
      models: [{ id: 'mock-1', name: 'Mock 1', contextWindow: 200000 }],
      error: null,
    })
  })

  test('saved compatible provider against a fake server: models live, failing test recorded with a readable error', async () => {
    process.env.SQUASH_ALLOW_PRIVATE_PROVIDER_URLS = '1'
    resetEnv()
    const w = world()
    const p = await providerActions.create(w.admin, w.team.slug, {
      kind: 'openai_compatible',
      label: 'Local',
      credentials: {},
      baseUrl: `${server.url}/v1`,
    })
    expect((await providerActions.models(w.member, w.team.slug, p.id)).models.map((m) => m.id)).toEqual(['qwen3'])
    const r = await providerActions.test(w.admin, w.team.slug, p.id, 'missing-model')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('does not serve a model called "missing-model"')
    const row = t.db.select().from(providers).where(eq(providers.id, p.id)).get()
    expect(row?.lastTestOk).toBe(false)
    expect(row?.lastTestError).toContain('missing-model')
  })

  test('unsaved claude_code credentials with the CLI missing say so', async () => {
    process.env.SQUASH_CLAUDE_BIN = 'claude-not-installed-xyz'
    resetEnv()
    const w = world()
    const r = await providerActions.testCredentials(w.admin, w.team.slug, {
      kind: 'claude_code',
      credentials: { oauthToken: 'sk-ant-oat01-abcdefghij' },
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('not installed on the squash server')
  })

  test('getEngine: deleted provider and undecryptable credentials are not_configured', async () => {
    expect((await getEngine('prov_missing').catch((e) => e)).kind).toBe('not_configured')
    const w = world()
    const p = makeProvider(w.team, { credentialsEnc: 'v1.garbage' })
    expect((await getEngine(p.id).catch((e) => e)).message).toContain('SQUASH_SECRET')
  })
})

describe('codex credential write-back through the database', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'squash-codex-db-'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('a refreshed auth.json is re-encrypted onto the provider row, and the next run uses it', async () => {
    const v1 = JSON.stringify({ tokens: { access_token: 'a1', refresh_token: 'r1', account_id: 'acct-0001' } })
    const v2 = JSON.stringify({ tokens: { access_token: 'a2', refresh_token: 'r2', account_id: 'acct-0001' } })
    writeFileSync(path.join(dir, 'v2.json'), v2)
    const seen = path.join(dir, 'seen')
    const fake = path.join(dir, 'codex')
    writeFileSync(
      fake,
      [
        '#!/bin/sh',
        `cat "$CODEX_HOME/auth.json" >> "${seen}"; echo >> "${seen}"`,
        `cp "${path.join(dir, 'v2.json')}" "$CODEX_HOME/auth.json"`,
        'cat > /dev/null',
        `echo '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"{\\"ok\\":true}"}}'`,
        `echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":2,"reasoning_output_tokens":0}}'`,
      ].join('\n'),
    )
    chmodSync(fake, 0o755)
    process.env.SQUASH_CODEX_BIN = fake
    resetEnv()
    const w = world()
    const p = await providerActions.create(w.admin, w.team.slug, {
      kind: 'codex',
      label: 'ChatGPT',
      credentials: { authJson: v1 },
    })
    const engine = await getEngine(p.id)
    const result = await engine.run({
      model: 'gpt-5.5',
      system: 's',
      prompt: 'p',
      schema: z.object({ ok: z.boolean() }),
    })
    expect(result.output).toEqual({ ok: true })
    const row = t.db.select().from(providers).where(eq(providers.id, p.id)).get()
    expect(decryptJson<{ authJson: string }>(row?.credentialsEnc as string).authJson).toBe(v2)
    await engine.run({ model: 'gpt-5.5', system: 's', prompt: 'p', schema: z.object({ ok: z.boolean() }) })
    expect(readFileSync(seen, 'utf8').trim().split('\n')).toEqual([v1, v2])
  })
})
