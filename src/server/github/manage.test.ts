import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac, createPublicKey, generateKeyPairSync, verify as verifySignature } from 'node:crypto'
import { eq, isNotNull } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { APP_EVENTS, APP_PERMISSIONS } from '@/lib/github-app'
import { type FakeCall, fakeGitHub } from '../auth/testing'
import { clearSetupToken, issueSetupToken, verifySetupToken } from '../boot'
import { makeOrg, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { jobs, orgs, repos, sessions, type User, webhookDeliveries } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import { readInstanceValue } from '../instance/store'
import { type GitHubAppConfig, getGitHubAppConfig, getGitHubAppConfigSource, saveGitHubAppConfig } from './config'
import { adoptEnvApp, getWebhookProxy, IDENTITY_KEY, saveAppConnection } from './connection'
import { connectExistingApp } from './existing-app'
import {
  checkConnection,
  getConnectionOverview,
  type ManageDeps,
  reconnectApp,
  removeConnection,
  rotateWebhookSecret,
  setWebhookAddress,
} from './manage'
import { handleGitHubWebhook } from './webhook'
import { acceptedWebhookSecrets, PREVIOUS_SECRET_GRACE_MS, readRotation } from './webhook-secret'

const t = setupTestDb()

// ── keys and Apps (2048-bit generation is slow: once per file) ─────────────────────────────────

function rsa() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
}
const keyA = rsa()
const keyB = rsa()

const BASE = 'https://squash.example.com'
const API = 'https://api.github.com'
const OURS = `${BASE}/api/webhooks/github`

const SECRETS = {
  clientSecretA: 'cs-A-0123456789abcdef-client-secret',
  webhookSecretA: 'wh-A-0123456789abcdef-webhook-secret',
  clientSecretB: 'cs-B-0123456789abcdef-client-secret',
  webhookSecretB: 'wh-B-0123456789abcdef-webhook-secret',
  newClientSecretA: 'cs-A2-0123456789abcdef-rotated',
}
const KEY_BODIES = [keyA.privateKey.split('\n')[1] ?? 'x', keyB.privateKey.split('\n')[1] ?? 'y']

const configA: GitHubAppConfig = {
  appId: 4242,
  slug: 'squash-acme',
  name: 'squash acme',
  htmlUrl: 'https://github.com/apps/squash-acme',
  clientId: 'Iv23.appA',
  clientSecret: SECRETS.clientSecretA,
  privateKey: keyA.privateKey,
  webhookSecret: SECRETS.webhookSecretA,
}

interface FakeApp {
  id: number
  slug: string
  name: string
  clientId: string
  clientSecrets: string[]
  publicKey: string
  permissions: Record<string, string>
  events: string[]
}

const APPS: Record<number, FakeApp> = {
  4242: {
    id: 4242,
    slug: 'squash-acme',
    name: 'squash acme',
    clientId: 'Iv23.appA',
    clientSecrets: [SECRETS.clientSecretA, SECRETS.newClientSecretA],
    publicKey: keyA.publicKey,
    permissions: { ...APP_PERMISSIONS },
    events: [...APP_EVENTS],
  },
  7777: {
    id: 7777,
    slug: 'squash-other',
    name: 'squash other',
    clientId: 'Iv23.appB',
    clientSecrets: [SECRETS.clientSecretB],
    publicKey: keyB.publicKey,
    permissions: { ...APP_PERMISSIONS },
    events: [...APP_EVENTS],
  },
}

/** The App a request's JWT proves, like GitHub checks it (RS256 with the App's key, `iss` = App ID). */
function jwtApp(call: FakeCall): FakeApp | null {
  const token = call.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  const [h, p, s] = token.split('.')
  if (!h || !p || !s) return null
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss?: unknown }
  const app = APPS[Number(claims.iss)]
  if (!app) return null
  const ok = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${h}.${p}`),
    createPublicKey(app.publicKey),
    Buffer.from(s, 'base64url'),
  )
  return ok ? app : null
}

interface Delivery {
  id: number
  guid: string
  delivered_at: string
  redelivery: boolean
  duration: number
  status: string
  status_code: number
  event: string
  action: string | null
  installation_id: number | null
  repository_id: number | null
}

function delivery(
  statusCode: number,
  minutesAgo: number,
  status = statusCode === 200 ? 'OK' : `Invalid HTTP Response: ${statusCode}`,
): Delivery {
  return {
    id: 1000 + minutesAgo,
    guid: `guid-${minutesAgo}`,
    delivered_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    redelivery: false,
    duration: 0.3,
    status,
    status_code: statusCode,
    event: 'pull_request',
    action: 'opened',
    installation_id: 1,
    repository_id: 2,
  }
}

/** A stateful GitHub: the App's webhook config, its deliveries, and knobs to make calls fail. */
function fakeGitHubApps() {
  const state = {
    hook: { url: OURS, content_type: 'json', insecure_ssl: '0', secret: '********' } as Record<string, unknown> | null,
    /** The last secret squash set on the hook (GitHub never shows it back). */
    hookSecret: SECRETS.webhookSecretA as string | null,
    deliveries: [delivery(200, 5)] as Delivery[],
    app: 'ok' as 'ok' | 'down' | 500,
    patch: 'ok' as 'ok' | 'down' | number,
    patches: [] as Record<string, unknown>[],
    /** Called inside PATCH, before it applies (to observe squash's state at that moment). */
    onPatch: null as ((body: Record<string, unknown>) => void) | null,
    permissions: null as Record<string, string> | null,
  }
  const unauthorized = () => Response.json({ message: 'A JSON web token could not be decoded' }, { status: 401 })
  const fetch = fakeGitHub({
    [`GET ${API}/app`]: (call) => {
      if (state.app === 'down') throw new TypeError('fetch failed')
      if (state.app === 500) return Response.json({ message: 'boom' }, { status: 500 })
      const app = jwtApp(call)
      if (!app) return unauthorized()
      return {
        id: app.id,
        slug: app.slug,
        name: app.name,
        html_url: `https://github.com/apps/${app.slug}`,
        client_id: app.clientId,
        owner: { login: 'acme', type: 'Organization' },
        permissions: state.permissions ?? app.permissions,
        events: app.events,
      }
    },
    [`GET ${API}/app/hook/config`]: (call) => {
      if (!jwtApp(call)) return unauthorized()
      if (!state.hook) return Response.json({ message: 'Not Found' }, { status: 404 })
      return state.hook
    },
    [`PATCH ${API}/app/hook/config`]: (call) => {
      if (!jwtApp(call)) return unauthorized()
      const body = JSON.parse(call.body ?? '{}') as Record<string, unknown>
      state.onPatch?.(body)
      if (state.patch === 'down') throw new TypeError('fetch failed')
      if (state.patch !== 'ok') return Response.json({ message: 'nope' }, { status: state.patch })
      state.patches.push(body)
      if (typeof body.secret === 'string') state.hookSecret = body.secret
      state.hook = { ...(state.hook ?? {}), ...body, secret: state.hookSecret ? '********' : null }
      return state.hook
    },
    [`GET ${API}/app/hook/deliveries`]: (call) => {
      if (!jwtApp(call)) return unauthorized()
      return state.deliveries
    },
    'POST https://github.com/login/oauth/access_token': (call) => {
      const form = new URLSearchParams(call.body ?? '')
      const app = Object.values(APPS).find((a) => a.clientId === form.get('client_id'))
      return app?.clientSecrets.includes(form.get('client_secret') ?? '')
        ? { error: 'bad_verification_code' }
        : { error: 'incorrect_client_credentials' }
    },
  })
  return { state, fetch }
}

// ── harness ───────────────────────────────────────────────────────────────────────────────────

let gh: ReturnType<typeof fakeGitHubApps>
let deps: ManageDeps
let admin: User
let teamOwner: User
let logged: string[] = []
const originals = { log: console.log, warn: console.warn, error: console.error }

beforeEach(async () => {
  process.env.SQUASH_URL = BASE
  resetEnv()
  logged = []
  for (const k of ['log', 'warn', 'error'] as const) {
    console[k] = (...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '))
    }
  }
  gh = fakeGitHubApps()
  deps = { fetch: gh.fetch }
  admin = makeUser({ login: 'jay', createdAt: new Date(Date.UTC(2026, 0, 1)) })
  teamOwner = makeUser({ login: 'owner', createdAt: new Date(Date.UTC(2026, 0, 2)) })
  makeTeam(teamOwner)
  await saveAppConnection(configA)
})

afterEach(() => {
  Object.assign(console, originals)
  clearSetupToken()
  for (const k of Object.keys(process.env)) if (k.startsWith('GITHUB_APP_')) delete process.env[k]
  delete process.env.SQUASH_ADMINS
  process.env.SQUASH_URL = 'http://localhost:3000'
  resetEnv()
})

/** Nothing secret in what was returned, thrown or logged. */
function expectNoSecrets(...things: unknown[]) {
  const text =
    JSON.stringify(things, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v)) +
    logged.join('\n')
  const rotated = gh.state.hookSecret && gh.state.hookSecret !== SECRETS.webhookSecretA ? [gh.state.hookSecret] : []
  for (const secret of [...Object.values(SECRETS), ...KEY_BODIES, ...rotated]) {
    expect(text).not.toContain(secret)
  }
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise
  } catch (e) {
    if (e instanceof AppError) return e
    throw e
  }
  throw new Error('expected an AppError')
}

function connectedOrg() {
  const team = makeTeam(teamOwner)
  const org = makeOrg(team, { installationId: 9001 })
  const repo = makeRepo(org, { watched: true })
  return { team, org, repo }
}

function sessionWithToken(user: User) {
  t.db
    .insert(sessions)
    .values({
      id: `sess-${user.id}`,
      userId: user.id,
      expiresAt: new Date(Date.now() + 86_400_000),
      ghAccessTokenEnc: 'enc-access',
      ghRefreshTokenEnc: 'enc-refresh',
      ghTokenExpiresAt: new Date(Date.now() + 3_600_000),
    })
    .run()
}

const credsB = {
  appId: '7777',
  clientId: 'Iv23.appB',
  clientSecret: SECRETS.clientSecretB,
  privateKey: keyB.privateKey,
  webhookSecret: SECRETS.webhookSecretB,
}

// ── who may ───────────────────────────────────────────────────────────────────────────────────

describe('authorization', () => {
  test('a team owner who is not an instance admin is refused by every function, before GitHub is called', async () => {
    const calls: Array<[string, Promise<unknown>]> = [
      ['overview', getConnectionOverview(teamOwner, deps)],
      ['check', checkConnection(teamOwner, deps)],
      ['webhook', setWebhookAddress(teamOwner, { target: 'server' }, deps)],
      ['rotate', rotateWebhookSecret(teamOwner, deps)],
      ['reconnect', reconnectApp(teamOwner, { ...credsB, confirmSwitch: true }, deps)],
      ['remove', removeConnection(teamOwner, { confirm: 'squash-acme' })],
    ]
    for (const [name, call] of calls) {
      const error = await rejection(call)
      expect([name, error.code]).toEqual([name, 'FORBIDDEN'])
    }
    expect(gh.fetch.calls).toHaveLength(0)
    expect((await getGitHubAppConfig())?.appId).toBe(4242)
    expect(verifySetupToken('anything')).toBe(false)
  })

  test('SQUASH_ADMINS lets an operator in even when the recorded admin is gone', async () => {
    process.env.SQUASH_ADMINS = 'owner'
    resetEnv()
    const overview = await getConnectionOverview(teamOwner, deps)
    expect(overview.configured).toBe(true)
  })
})

// ── overview ──────────────────────────────────────────────────────────────────────────────────

describe('getConnectionOverview', () => {
  test('describes the App, the addresses, what squash received and who manages it, without calling GitHub', async () => {
    t.db
      .insert(webhookDeliveries)
      .values([
        {
          id: 'd1',
          event: 'pull_request',
          action: 'opened',
          status: 'processed',
          receivedAt: new Date(Date.now() - 60_000),
        },
        { id: 'd2', event: 'ping', status: 'error', receivedAt: new Date(Date.now() - 120_000) },
      ])
      .run()
    const o = await getConnectionOverview(admin, deps)
    if (!o.configured) throw new Error('expected configured')
    expect(o).toMatchObject({
      source: 'database',
      app: {
        appId: 4242,
        slug: 'squash-acme',
        installUrl: 'https://github.com/apps/squash-acme/installations/new',
      },
      webhookUrl: OURS,
      callbackUrl: `${BASE}/api/auth/github/callback`,
      setupUrl: `${BASE}/api/github/installed`,
      proxyUrl: null,
      expectedWebhookUrl: OURS,
      forwardCommand: null,
      received: { lastEvent: 'pull_request.opened', last24h: 2, errors24h: 1 },
      rotationPending: false,
      admins: { users: [{ login: 'jay' }], envLogins: [] },
    })
    expect(gh.fetch.calls).toHaveLength(0)
    expectNoSecrets(o)
  })

  test('not configured: says so (the page sends the admin to setup)', async () => {
    await removeConnection(admin, { confirm: 'squash-acme' })
    expect(await getConnectionOverview(admin, deps)).toEqual({ configured: false })
  })
})

// ── health ────────────────────────────────────────────────────────────────────────────────────

const statusOf = (h: { checks: { id: string; status: string }[] }) =>
  Object.fromEntries(h.checks.map((c) => [c.id, c.status]))

describe('checkConnection', () => {
  test('a healthy App: every check passes', async () => {
    t.db.insert(webhookDeliveries).values({ id: 'd1', event: 'pull_request', status: 'processed' }).run()
    const h = await checkConnection(admin, deps)
    expect(h.status).toBe('ok')
    expect(statusOf(h)).toEqual({
      credentials: 'ok',
      sign_in: 'ok',
      permissions: 'ok',
      events: 'ok',
      webhook_url: 'ok',
      webhook_settings: 'ok',
      github_deliveries: 'ok',
      received: 'ok',
    })
    expect(h.app).toMatchObject({
      slug: 'squash-acme',
      owner: 'acme',
      settingsUrl: 'https://github.com/organizations/acme/settings/apps/squash-acme',
    })
    expect(h.hook).toEqual({ url: OURS, contentType: 'json', verifiesTls: true, hasSecret: true })
    expect(h.deliveries?.[0]).toMatchObject({ statusCode: 200, event: 'pull_request.opened', ok: true })
    expectNoSecrets(h)
  })

  test('the owner’s case: a wrong webhook address is reported, fixed from the page, and then checks out', async () => {
    gh.state.hook = {
      url: 'https://wrong.example.com/hooks',
      content_type: 'json',
      insecure_ssl: '0',
      secret: '********',
    }
    gh.state.hookSecret = 'something-else'
    gh.state.deliveries = [delivery(404, 1)]
    const before = await checkConnection(admin, deps)
    const url = before.checks.find((c) => c.id === 'webhook_url')
    expect(url).toMatchObject({ status: 'error', fix: 'webhook_address' })
    expect(url?.detail).toContain('https://wrong.example.com/hooks')
    expect(url?.detail).toContain(OURS)
    expect(before.checks.find((c) => c.id === 'github_deliveries')).toMatchObject({
      status: 'error',
      fix: 'webhook_address',
    })

    const set = await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(set).toEqual({ ok: true, url: OURS, proxyUrl: null, forwardCommand: null })
    // URL, JSON, verified TLS and squash's own secret, in one PATCH.
    expect(gh.state.patches).toEqual([
      { url: OURS, content_type: 'json', insecure_ssl: '0', secret: SECRETS.webhookSecretA },
    ])
    expect(gh.state.hookSecret).toBe(SECRETS.webhookSecretA)

    gh.state.deliveries = [delivery(200, 0), delivery(404, 1)]
    t.db.insert(webhookDeliveries).values({ id: 'd-new', event: 'pull_request', status: 'processed' }).run()
    const after = await checkConnection(admin, deps)
    expect(after.status).toBe('ok')
    expectNoSecrets(before, set, after)
  })

  test('rejected credentials (a deleted key): one clear error, everything else unknown', async () => {
    await saveGitHubAppConfig({ ...configA, privateKey: keyB.privateKey })
    const h = await checkConnection(admin, deps)
    expect(h.status).toBe('error')
    expect(h.checks[0]).toMatchObject({
      id: 'credentials',
      status: 'error',
      title: 'GitHub rejects the App ID and private key',
      fix: 'credentials',
    })
    expect(h.checks.slice(1).every((c) => c.status === 'unknown')).toBe(true)
    expectNoSecrets(h)
  })

  test('GitHub unreachable or failing: unknown, with what to check', async () => {
    gh.state.app = 'down'
    const down = await checkConnection(admin, deps)
    expect(down.checks[0]).toMatchObject({ status: 'unknown', title: 'GitHub didn’t answer' })
    gh.state.app = 500
    const failing = await checkConnection(admin, deps)
    expect(failing.checks[0]).toMatchObject({ status: 'unknown', title: 'GitHub answered 500' })
  })

  test('a rejected client secret and missing permissions are named with what to do', async () => {
    await saveGitHubAppConfig({ ...configA, clientSecret: 'cs-wrong-0123456789' })
    gh.state.permissions = { ...APP_PERMISSIONS, checks: 'read' }
    const h = await checkConnection(admin, deps)
    expect(h.checks.find((c) => c.id === 'sign_in')).toMatchObject({ status: 'error', fix: 'credentials' })
    const perms = h.checks.find((c) => c.id === 'permissions')
    expect(perms).toMatchObject({ status: 'warning', fix: 'app_settings' })
    expect(perms?.detail).toContain('Checks (needs Read and write, has Read-only)')
    expect(JSON.stringify(h)).not.toContain('cs-wrong-0123456789')
  })

  test('webhook settings: no secret, form data and TLS off; the webhook turned off', async () => {
    gh.state.hook = { url: OURS, content_type: 'form', insecure_ssl: '1', secret: null }
    const bad = await checkConnection(admin, deps)
    const settings = bad.checks.find((c) => c.id === 'webhook_settings')
    expect(settings).toMatchObject({ status: 'error', fix: 'webhook_address' })
    expect(settings?.detail).toContain('no secret')
    expect(settings?.detail).toContain('form data')
    expect(settings?.detail).toContain('TLS')
    gh.state.hook = null
    const off = await checkConnection(admin, deps)
    expect(off.checks.find((c) => c.id === 'webhook_url')).toMatchObject({
      status: 'error',
      title: 'The App’s webhook is turned off',
    })
  })

  test('GitHub’s deliveries diagnose the rest: 401 is a secret mismatch, 503 a missing App, none yet is unknown', async () => {
    gh.state.deliveries = [delivery(401, 1)]
    const mismatch = (await checkConnection(admin, deps)).checks.find((c) => c.id === 'github_deliveries')
    expect(mismatch).toMatchObject({ status: 'error', fix: 'webhook_address' })
    expect(mismatch?.detail).toContain('secret')
    gh.state.deliveries = [delivery(503, 1)]
    const missing = (await checkConnection(admin, deps)).checks.find((c) => c.id === 'github_deliveries')
    expect(missing).toMatchObject({ status: 'warning' })
    gh.state.deliveries = [delivery(502, 1, 'failed to connect to host')]
    const unreachable = (await checkConnection(admin, deps)).checks.find((c) => c.id === 'github_deliveries')
    expect(unreachable?.detail).toContain('failed to connect to host')
    gh.state.deliveries = []
    const none = await checkConnection(admin, deps)
    expect(statusOf(none)).toMatchObject({ github_deliveries: 'unknown', received: 'unknown' })
  })

  test('a local SQUASH_URL without a proxy is flagged; with a proxy whose forwarder is down, that is', async () => {
    process.env.SQUASH_URL = 'http://localhost:3105'
    resetEnv()
    gh.state.hook = {
      url: 'http://localhost:3105/api/webhooks/github',
      content_type: 'json',
      insecure_ssl: '0',
      secret: '********',
    }
    const local = await checkConnection(admin, deps)
    expect(local.checks.find((c) => c.id === 'reachable')).toMatchObject({ status: 'warning', fix: 'webhook_address' })

    await setWebhookAddress(admin, { target: 'proxy', proxyUrl: 'https://smee.io/abc123' }, deps)
    gh.state.deliveries = [delivery(200, 3)]
    const forwarderDown = await checkConnection(admin, deps)
    expect(forwarderDown.checks.find((c) => c.id === 'reachable')).toBeUndefined()
    const received = forwarderDown.checks.find((c) => c.id === 'received')
    expect(received).toMatchObject({ status: 'error' })
    expect(received?.detail).toContain(
      'npx smee-client -u https://smee.io/abc123 -t http://localhost:3105/api/webhooks/github',
    )
  })
})

// ── webhook address ───────────────────────────────────────────────────────────────────────────

describe('setWebhookAddress', () => {
  test('a proxy is set on GitHub and remembered; pointing back at this server forgets it', async () => {
    const proxied = await setWebhookAddress(admin, { target: 'proxy', proxyUrl: 'https://smee.io/abc123' }, deps)
    expect(proxied).toEqual({
      ok: true,
      url: 'https://smee.io/abc123',
      proxyUrl: 'https://smee.io/abc123',
      forwardCommand: `npx smee-client -u https://smee.io/abc123 -t ${OURS}`,
    })
    expect(gh.state.hook?.url).toBe('https://smee.io/abc123')
    expect(getWebhookProxy()).toBe('https://smee.io/abc123')
    const o = await getConnectionOverview(admin, deps)
    expect(o.configured && o.expectedWebhookUrl).toBe('https://smee.io/abc123')
    expect((await checkConnection(admin, deps)).checks.find((c) => c.id === 'webhook_url')?.status).toBe('ok')

    await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(getWebhookProxy()).toBeNull()
    expect(gh.state.hook?.url).toBe(OURS)
  })

  test('a failure on GitHub changes nothing in squash and says what happened', async () => {
    gh.state.patch = 500
    const failed = await setWebhookAddress(admin, { target: 'proxy', proxyUrl: 'https://smee.io/x' }, deps)
    expect(failed).toEqual({ ok: false, message: expect.stringContaining('GitHub answered 500') })
    expect(getWebhookProxy()).toBeNull()
    gh.state.patch = 'down'
    const silent = await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(silent).toEqual({ ok: false, message: expect.stringContaining('didn’t answer') })
    await saveGitHubAppConfig({ ...configA, privateKey: keyB.privateKey })
    gh.state.patch = 'ok'
    const rejected = await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(rejected).toEqual({ ok: false, message: expect.stringContaining('rejected the App’s credentials') })
    expectNoSecrets(failed, silent, rejected)
  })

  test('a proxy that isn’t an http(s) URL is refused before GitHub is called', async () => {
    const error = await rejection(setWebhookAddress(admin, { target: 'proxy', proxyUrl: 'ftp://x' }, deps))
    expect(error.code).toBe('BAD_REQUEST')
    expect(gh.fetch.calls).toHaveLength(0)
  })
})

// ── webhook secret ────────────────────────────────────────────────────────────────────────────

function signed(secret: string, body: string) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

async function deliver(secret: string, id: string) {
  const body = JSON.stringify({ zen: 'ok' })
  return handleGitHubWebhook(
    new Request(`${BASE}/api/webhooks/github`, {
      method: 'POST',
      body,
      headers: { 'x-hub-signature-256': signed(secret, body), 'x-github-delivery': id, 'x-github-event': 'ping' },
    }),
  )
}

describe('rotateWebhookSecret', () => {
  test('GitHub first, then squash; the new secret is accepted before GitHub uses it, the old one for a while after', async () => {
    const acceptedDuringPatch: boolean[] = []
    gh.state.onPatch = (body) => {
      acceptedDuringPatch.push(acceptedWebhookSecrets(SECRETS.webhookSecretA).includes(String(body.secret)))
    }
    const result = await rotateWebhookSecret(admin, deps)
    expect(result).toEqual({ ok: true })
    expect(acceptedDuringPatch).toEqual([true])
    // Only the secret changes on GitHub.
    expect(Object.keys(gh.state.patches[0] ?? {})).toEqual(['secret'])
    const next = String(gh.state.patches[0]?.secret)
    expect(next).toMatch(/^[0-9a-f]{64}$/)
    expect((await getGitHubAppConfig())?.webhookSecret).toBe(next)
    // Both work now (deliveries GitHub signed just before the switch), only the new one later.
    expect((await deliver(next, 'rot-1')).status).toBe(200)
    expect((await deliver(SECRETS.webhookSecretA, 'rot-2')).status).toBe(200)
    expect(acceptedWebhookSecrets(next, Date.now() + PREVIOUS_SECRET_GRACE_MS + 1)).toEqual([next])
    expect(readRotation().pending).toBeUndefined()
    expectNoSecrets(result)
  })

  test('GitHub refuses: nothing changes anywhere', async () => {
    gh.state.patch = 422
    const result = await rotateWebhookSecret(admin, deps)
    expect(result).toEqual({ ok: false, state: 'unchanged', message: expect.stringContaining('Nothing changed') })
    expect((await getGitHubAppConfig())?.webhookSecret).toBe(SECRETS.webhookSecretA)
    expect(acceptedWebhookSecrets(SECRETS.webhookSecretA)).toEqual([SECRETS.webhookSecretA])
    expect(gh.state.hookSecret).toBe(SECRETS.webhookSecretA)
  })

  test('GitHub doesn’t answer: squash accepts both until the next rotation or webhook update', async () => {
    let sent = ''
    gh.state.onPatch = (body) => {
      sent = String(body.secret)
    }
    gh.state.patch = 'down'
    const result = await rotateWebhookSecret(admin, deps)
    expect(result).toMatchObject({ ok: false, state: 'unknown' })
    expect(acceptedWebhookSecrets(SECRETS.webhookSecretA)).toEqual([SECRETS.webhookSecretA, sent])
    expect((await deliver(sent, 'maybe-1')).status).toBe(200)
    const o = await getConnectionOverview(admin, deps)
    expect(o.configured && o.rotationPending).toBe(true)
    // Updating the webhook sets squash's own secret on GitHub, which settles it.
    gh.state.patch = 'ok'
    gh.state.onPatch = null
    await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(acceptedWebhookSecrets(SECRETS.webhookSecretA)).toEqual([SECRETS.webhookSecretA])
    expectNoSecrets(result, o)
  })

  test('refused for an App from environment variables', async () => {
    useEnvApp()
    const error = await rejection(rotateWebhookSecret(admin, deps))
    expect(error.code).toBe('CONFLICT')
    expect(error.message).toContain('GITHUB_APP_WEBHOOK_SECRET')
    expect(gh.fetch.calls).toHaveLength(0)
  })
})

// ── credentials and switching Apps ────────────────────────────────────────────────────────────

describe('reconnectApp', () => {
  test('the same App with a new client secret: credentials replaced, nothing else touched', async () => {
    const { org } = connectedOrg()
    sessionWithToken(admin)
    const result = await reconnectApp(
      admin,
      {
        appId: '4242',
        clientId: 'Iv23.appA',
        clientSecret: SECRETS.newClientSecretA,
        privateKey: keyA.privateKey,
        webhookSecret: SECRETS.webhookSecretA,
      },
      deps,
    )
    expect(result).toMatchObject({ ok: true, switched: false, orgsRemoved: 0, sessionsCleared: 0 })
    expect((await getGitHubAppConfig())?.clientSecret).toBe(SECRETS.newClientSecretA)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeNull()
    expect(t.db.select().from(sessions).where(isNotNull(sessions.ghAccessTokenEnc)).all()).toHaveLength(1)
    expectNoSecrets(result)
  })

  test('a different App needs confirmation; nothing is saved until then', async () => {
    const { org } = connectedOrg()
    sessionWithToken(admin)
    const first = await reconnectApp(admin, credsB, deps)
    expect(first).toEqual({
      ok: false,
      problems: [],
      confirm: {
        from: { appId: 4242, slug: 'squash-acme', name: 'squash acme' },
        to: { appId: 7777, slug: 'squash-other', name: 'squash other' },
        impact: { orgs: 1, teams: 1, sessions: 1 },
      },
    })
    expect((await getGitHubAppConfig())?.appId).toBe(4242)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeNull()
    expectNoSecrets(first)
  })

  test('a confirmed switch: orgs marked removed (history kept), GitHub tokens dropped, syncs queued', async () => {
    const { team, org, repo } = connectedOrg()
    const unclaimed = makeOrg(null, { installationId: 9002 })
    sessionWithToken(admin)
    sessionWithToken(teamOwner)
    const result = await reconnectApp(admin, { ...credsB, confirmSwitch: true }, deps)
    expect(result).toMatchObject({ ok: true, switched: true, orgsRemoved: 2, sessionsCleared: 2 })
    const config = await getGitHubAppConfig()
    expect(config?.appId).toBe(7777)
    expect(readInstanceValue(IDENTITY_KEY)).toEqual({ appId: 7777, slug: 'squash-other', name: 'squash other' })
    const row = t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()
    expect(row?.removedAt).toBeInstanceOf(Date)
    expect(row?.teamId).toBe(team.id) // still the team's, for history and a later return
    expect(t.db.select().from(orgs).where(eq(orgs.id, unclaimed.id)).get()?.removedAt).toBeInstanceOf(Date)
    const r = t.db.select().from(repos).where(eq(repos.id, repo.id)).get()
    expect(r?.removedAt).toBeInstanceOf(Date)
    expect(r?.watched).toBe(true)
    // Signed-in people stay signed in, without the old App's GitHub token.
    const rows = t.db.select().from(sessions).all()
    expect(rows).toHaveLength(2)
    expect(rows.every((s) => s.ghAccessTokenEnc === null && s.ghRefreshTokenEnc === null)).toBe(true)
    // Only orgs a team claimed are asked about (switching back revives them).
    expect(t.db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.kind, 'installation.sync')).all()).toEqual([
      { payload: { installationId: 9001 } },
    ])
    expectNoSecrets(result)
  })

  test('problems block like first-run setup and save nothing', async () => {
    const result = await reconnectApp(admin, { ...credsB, privateKey: keyA.privateKey, confirmSwitch: true }, deps)
    expect(result).toMatchObject({ ok: false, problems: [{ fields: ['appId', 'privateKey'] }] })
    expect((await getGitHubAppConfig())?.appId).toBe(4242)
    expectNoSecrets(result)
  })

  test('can also set the App’s webhook, at the remembered proxy', async () => {
    await setWebhookAddress(admin, { target: 'proxy', proxyUrl: 'https://smee.io/keep' }, deps)
    gh.state.patches = []
    const result = await reconnectApp(admin, { ...credsB, confirmSwitch: true, updateWebhook: true }, deps)
    expect(result).toMatchObject({ ok: true, webhook: { url: 'https://smee.io/keep', set: true } })
    expect(gh.state.patches).toEqual([
      { url: 'https://smee.io/keep', content_type: 'json', insecure_ssl: '0', secret: SECRETS.webhookSecretB },
    ])
    expect(getWebhookProxy()).toBe('https://smee.io/keep')
  })

  test('refused for an App from environment variables', async () => {
    useEnvApp()
    const error = await rejection(reconnectApp(admin, { ...credsB, confirmSwitch: true }, deps))
    expect(error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('GITHUB_APP_') })
    expect(gh.fetch.calls).toHaveLength(0)
  })
})

// ── removal ───────────────────────────────────────────────────────────────────────────────────

describe('removeConnection', () => {
  test('needs the App’s slug typed back', async () => {
    const error = await rejection(removeConnection(admin, { confirm: 'squash' }))
    expect(error.code).toBe('BAD_REQUEST')
    expect(await getGitHubAppConfigSource()).toBe('database')
  })

  test('back to first-run setup with a working setup link for the admin; data kept; the same App resumes', async () => {
    const { org } = connectedOrg()
    sessionWithToken(admin)
    const { setupPath } = await removeConnection(admin, { confirm: 'squash-acme' })
    expect(await getGitHubAppConfig()).toBeNull()
    const token = decodeURIComponent(setupPath.replace('/setup?token=', ''))
    expect(setupPath.startsWith('/setup?token=')).toBe(true)
    expect(verifySetupToken(token)).toBe(true)
    // Nothing else changed.
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeNull()
    expect(t.db.select().from(sessions).where(isNotNull(sessions.ghAccessTokenEnc)).all()).toHaveLength(1)
    // Webhooks stop (503) until an App is set up again.
    expect((await deliver(SECRETS.webhookSecretA, 'after-remove')).status).toBe(503)

    const again = await connectExistingApp(
      {
        token,
        appId: '4242',
        clientId: 'Iv23.appA',
        clientSecret: SECRETS.clientSecretA,
        privateKey: keyA.privateKey,
        webhookSecret: SECRETS.webhookSecretA,
      },
      deps,
    )
    expect(again.ok).toBe(true)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeNull()
    expect(t.db.select().from(sessions).where(isNotNull(sessions.ghAccessTokenEnc)).all()).toHaveLength(1)
    expectNoSecrets(
      again,
      logged.filter((l) => !l.includes('/setup?token=')),
    )
  })

  test('setting up a different App after removal is a switch', async () => {
    const { org } = connectedOrg()
    const { setupPath } = await removeConnection(admin, { confirm: 'squash-acme' })
    const token = decodeURIComponent(setupPath.replace('/setup?token=', ''))
    const result = await connectExistingApp({ token, ...credsB }, deps)
    expect(result.ok).toBe(true)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeInstanceOf(Date)
  })

  test('refused for an App from environment variables', async () => {
    useEnvApp()
    const error = await rejection(removeConnection(admin, { confirm: 'squash-env' }))
    expect(error.code).toBe('CONFLICT')
    expect(await getGitHubAppConfigSource()).toBe('env')
  })
})

// ── environment-configured instances ──────────────────────────────────────────────────────────

function useEnvApp(appId = 4242) {
  process.env.GITHUB_APP_ID = String(appId)
  process.env.GITHUB_APP_SLUG = 'squash-env'
  process.env.GITHUB_APP_CLIENT_ID = 'Iv23.appA'
  process.env.GITHUB_APP_CLIENT_SECRET = SECRETS.clientSecretA
  process.env.GITHUB_APP_PRIVATE_KEY = appId === 4242 ? keyA.privateKey : keyB.privateKey
  process.env.GITHUB_APP_WEBHOOK_SECRET = SECRETS.webhookSecretA
  resetEnv()
}

describe('an App from environment variables', () => {
  test('the overview says so; the webhook address can still be changed on GitHub', async () => {
    useEnvApp()
    const o = await getConnectionOverview(admin, deps)
    expect(o.configured && o.source).toBe('env')
    gh.state.hook = { url: 'https://old.example.com/x', content_type: 'json', insecure_ssl: '0', secret: '********' }
    const set = await setWebhookAddress(admin, { target: 'server' }, deps)
    expect(set.ok).toBe(true)
    expect(gh.state.patches[0]).toMatchObject({ url: OURS, secret: SECRETS.webhookSecretA })
    expect(statusOf(await checkConnection(admin, deps)).webhook_url).toBe('ok')
    expectNoSecrets(o, set)
  })

  test('boot with variables naming a different App applies the switch', async () => {
    const { org } = connectedOrg()
    sessionWithToken(admin)
    useEnvApp(4242)
    const same = await getGitHubAppConfig()
    if (!same) throw new Error('expected config')
    await adoptEnvApp(same)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeNull()

    process.env.GITHUB_APP_ID = '7777'
    resetEnv()
    const other = await getGitHubAppConfig()
    if (!other) throw new Error('expected config')
    await adoptEnvApp(other)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.removedAt).toBeInstanceOf(Date)
    expect(t.db.select().from(sessions).where(isNotNull(sessions.ghAccessTokenEnc)).all()).toHaveLength(0)
  })
})

test('issueSetupToken is not reachable by a non-admin through removal', async () => {
  issueSetupToken()
  await rejection(removeConnection(teamOwner, { confirm: 'squash-acme' }))
  expect(await getGitHubAppConfigSource()).toBe('database')
})
