import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPublicKey, generateKeyPairSync, verify as verifySignature } from 'node:crypto'
import { AppError } from '@/lib/errors'
import { APP_EVENTS, APP_PERMISSIONS } from '@/lib/github-app'
import { clearFirstUserToken, FIRST_USER_COOKIE, setFirstUserToken, verifyFirstUserToken } from '../auth/first-user'
import { type FakeCall, fakeGitHub } from '../auth/testing'
import { clearSetupToken, issueSetupToken, verifySetupToken } from '../boot'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import { getGitHubAppConfig, getGitHubAppConfigSource, saveGitHubAppConfig } from './config'
import { connectExistingApp, type ExistingAppInput, verifyExistingApp } from './existing-app'
import { convertManifestCode } from './manifest'

setupTestDb()

// One RSA key pair per file (2048-bit generation is slow): GitHub hands out PKCS#1 PEM.
const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const otherKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const SECRETS = {
  clientSecret: 'cs-0123456789abcdef-client-secret',
  webhookSecret: 'wh-0123456789abcdef-webhook-secret',
}
const KEY_BODY = keys.privateKey.split('\n')[1] ?? 'missing'

const BASE = 'https://squash.example.com'
const API = 'https://api.github.com'

function goodInput(overrides: Partial<ExistingAppInput> = {}): ExistingAppInput {
  return {
    appId: '4242',
    clientId: 'Iv23.existing',
    clientSecret: SECRETS.clientSecret,
    privateKey: keys.privateKey,
    webhookSecret: SECRETS.webhookSecret,
    ...overrides,
  }
}

const appBody = () => ({
  id: 4242,
  slug: 'squash-acme',
  name: 'squash acme',
  html_url: 'https://github.com/apps/squash-acme',
  client_id: 'Iv23.existing',
  owner: { login: 'acme' },
  permissions: { ...APP_PERMISSIONS },
  events: [...APP_EVENTS],
})

const hookBody = () => ({
  url: `${BASE}/api/webhooks/github`,
  content_type: 'json',
  insecure_ssl: '0',
  secret: '********',
})

/** Checks the App JWT like GitHub would: RS256, signed by the App's key, `iss` = App ID. */
function jwtOk(call: FakeCall, publicKey = keys.publicKey, appId = 4242): boolean {
  const token = call.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  const [h, p, s] = token.split('.')
  if (!h || !p || !s) return false
  const ok = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${h}.${p}`),
    createPublicKey(publicKey),
    Buffer.from(s, 'base64url'),
  )
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss?: unknown }
  return ok && String(claims.iss) === String(appId)
}

const unauthorized = () => Response.json({ message: 'A JSON web token could not be decoded' }, { status: 401 })

interface FakeOptions {
  app?: (call: FakeCall) => unknown
  hook?: (call: FakeCall) => unknown
  token?: (call: FakeCall) => unknown
  /** PATCH /app/hook/config. Default: accepts it like GitHub does (200 with the masked config). */
  patch?: (call: FakeCall) => unknown
  api?: string
  web?: string
}

function fakeApp(opts: FakeOptions = {}) {
  const api = opts.api ?? API
  const web = opts.web ?? 'https://github.com'
  return fakeGitHub({
    [`GET ${api}/app`]: (call) => (jwtOk(call) ? (opts.app ?? appBody)(call) : unauthorized()),
    [`GET ${api}/app/hook/config`]: (call) => (jwtOk(call) ? (opts.hook ?? hookBody)(call) : unauthorized()),
    [`PATCH ${api}/app/hook/config`]: (call) => (jwtOk(call) ? (opts.patch ?? hookBody)(call) : unauthorized()),
    [`POST ${web}/login/oauth/access_token`]:
      opts.token ??
      ((call: FakeCall) => {
        const form = new URLSearchParams(call.body ?? '')
        return form.get('client_id') === 'Iv23.existing' && form.get('client_secret') === SECRETS.clientSecret
          ? { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }
          : {
              error: 'incorrect_client_credentials',
              error_description: 'The client_id and/or client_secret passed are incorrect.',
            }
      }),
  })
}

// Everything logged during a test, to prove no secret ends up in a log line.
let logged: string[] = []
const originals = { log: console.log, warn: console.warn, error: console.error }

beforeEach(() => {
  process.env.SQUASH_URL = BASE
  resetEnv()
  logged = []
  for (const k of ['log', 'warn', 'error'] as const) {
    console[k] = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    }
  }
})

afterEach(() => {
  Object.assign(console, originals)
  clearSetupToken()
  clearFirstUserToken()
  delete process.env.GITHUB_URL
  for (const k of Object.keys(process.env)) if (k.startsWith('GITHUB_APP_')) delete process.env[k]
  process.env.SQUASH_URL = 'http://localhost:3000'
  resetEnv()
})

function expectNoSecrets(...things: unknown[]) {
  const text = JSON.stringify(things) + logged.join('\n')
  for (const secret of [SECRETS.clientSecret, SECRETS.webhookSecret, KEY_BODY]) {
    expect(text).not.toContain(secret)
  }
}

async function problemsFor(input: ExistingAppInput, fetch = fakeApp()) {
  const result = await verifyExistingApp(input, { fetch })
  if (result.ok) throw new Error('expected a blocking problem')
  expectNoSecrets(result)
  return result.problems
}

async function warningsFor(fetch: ReturnType<typeof fakeApp>, input = goodInput()) {
  const result = await verifyExistingApp(input, { fetch })
  if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result.problems)}`)
  expectNoSecrets(result.warnings)
  return result.warnings
}

describe('verifyExistingApp: success', () => {
  test('an organisation-owned App links to the organisation’s App settings', async () => {
    const fetch = fakeApp({ app: () => ({ ...appBody(), owner: { login: 'acme', type: 'Organization' } }) })
    const result = await verifyExistingApp(goodInput(), { fetch })
    expect(result.ok && result.settingsUrl).toBe('https://github.com/organizations/acme/settings/apps/squash-acme')
  })

  test('a correctly set up App verifies with no warnings; slug, name and URL come from GitHub', async () => {
    const fetch = fakeApp()
    const result = await verifyExistingApp(goodInput({ privateKey: `\n\n${keys.privateKey}\n\n` }), { fetch })
    expect(result).toEqual({
      ok: true,
      warnings: [],
      settingsUrl: 'https://github.com/settings/apps/squash-acme',
      webhook: { expectedUrl: `${BASE}/api/webhooks/github`, fixable: [], jwt: expect.any(String) },
      config: {
        appId: 4242,
        slug: 'squash-acme',
        name: 'squash acme',
        htmlUrl: 'https://github.com/apps/squash-acme',
        clientId: 'Iv23.existing',
        clientSecret: SECRETS.clientSecret,
        privateKey: keys.privateKey,
        webhookSecret: SECRETS.webhookSecret,
      },
    })
    expect(fetch.calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual([
      'GET https://api.github.com/app',
      'GET https://api.github.com/app/hook/config',
      'POST https://github.com/login/oauth/access_token',
    ])
    // Secrets only ever travel in the token request's body, never in a URL or header.
    for (const call of fetch.calls) {
      expect(call.url).not.toContain(SECRETS.clientSecret)
      expect(JSON.stringify([...call.headers])).not.toContain(SECRETS.clientSecret)
    }
  })

  test('keys pasted from env files with literal \\n and CRLF line endings are accepted', async () => {
    const escaped = keys.privateKey.trim().replace(/\n/g, '\\n')
    const ok = await verifyExistingApp(goodInput({ privateKey: escaped }), { fetch: fakeApp() })
    expect(ok.ok).toBe(true)
    const crlf = await verifyExistingApp(goodInput({ privateKey: keys.privateKey.replace(/\n/g, '\r\n') }), {
      fetch: fakeApp(),
    })
    expect(crlf.ok && crlf.config.privateKey).toBe(keys.privateKey)
  })

  test('GitHub Enterprise Server: API under /api/v3, token endpoint on the web host', async () => {
    process.env.GITHUB_URL = 'https://ghe.example.com'
    resetEnv()
    const fetch = fakeApp({ api: 'https://ghe.example.com/api/v3', web: 'https://ghe.example.com' })
    const result = await verifyExistingApp(goodInput(), { fetch })
    expect(result.ok).toBe(true)
    expect(fetch.calls.every((c) => c.url.startsWith('https://ghe.example.com/'))).toBe(true)
  })
})

describe('verifyExistingApp: blocking problems (nothing usable)', () => {
  test('empty and malformed fields are reported together, before any GitHub call', async () => {
    const fetch = fakeApp()
    const problems = await problemsFor(
      { appId: 'abc', clientId: ' ', clientSecret: '', privateKey: 'hello', webhookSecret: '' },
      fetch,
    )
    expect(problems.flatMap((p) => p.fields).sort()).toEqual([
      'appId',
      'clientId',
      'clientSecret',
      'privateKey',
      'webhookSecret',
    ])
    expect(fetch.calls).toHaveLength(0)
  })

  test('a public key, a passphrase-protected key and a truncated key are refused locally', async () => {
    const pub = await problemsFor(goodInput({ privateKey: keys.publicKey }))
    expect(pub[0]?.message).toContain('public key')
    const encrypted = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pw' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey
    expect((await problemsFor(goodInput({ privateKey: encrypted })))[0]?.message).toContain('passphrase')
    const lines = keys.privateKey.trim().split('\n')
    const truncated = [...lines.slice(0, 5), lines[lines.length - 1]].join('\n')
    const cut = await problemsFor(goodInput({ privateKey: truncated }))
    expect(cut[0]).toMatchObject({ fields: ['privateKey'] })
    expect(cut[0]?.message).toContain('cut short')
  })

  test('a key of another App (or a wrong App ID) is rejected by GitHub', async () => {
    const wrongKey = await problemsFor(goodInput({ privateKey: otherKeys.privateKey }))
    expect(wrongKey).toEqual([{ fields: ['appId', 'privateKey'], message: expect.stringContaining('didn’t accept') }])
    const wrongId = await problemsFor(goodInput({ appId: '4243' }))
    expect(wrongId[0]?.fields).toEqual(['appId', 'privateKey'])
  })

  test('a clock-related JWT rejection mentions the server clock', async () => {
    const fetch = fakeApp({
      app: () =>
        Response.json({ message: "'Expiration time' claim ('exp') is too far in the future" }, { status: 401 }),
    })
    const [problem] = await problemsFor(goodInput(), fetch)
    expect(problem?.message).toContain('clock')
  })

  test('a client ID of another App is refused and the right one is named', async () => {
    const [problem] = await problemsFor(goodInput({ clientId: 'Iv23.other' }))
    expect(problem).toEqual({ fields: ['clientId'], message: expect.stringContaining('Iv23.existing') })
  })

  test('a client secret GitHub rejects is refused', async () => {
    const [problem] = await problemsFor(goodInput({ clientSecret: 'cs-wrong-wrong-wrong' }))
    expect(problem?.fields).toEqual(['clientSecret'])
    expect(problem?.message).toContain('Client secrets')
  })

  test('GitHub unreachable or failing blocks, naming the API host', async () => {
    const down = Object.assign(
      async () => {
        throw new TypeError('fetch failed')
      },
      { calls: [] as FakeCall[] },
    )
    const [problem] = await problemsFor(goodInput(), down as unknown as ReturnType<typeof fakeApp>)
    expect(problem).toEqual({ fields: [], message: expect.stringContaining('https://api.github.com') })
    const failing = fakeApp({ app: () => new Response('oops', { status: 502 }) })
    expect((await problemsFor(goodInput(), failing))[0]?.message).toContain('502')
  })

  test('an incomplete answer from GitHub blocks', async () => {
    const fetch = fakeApp({ app: () => ({ ...appBody(), slug: undefined }) })
    expect((await problemsFor(goodInput(), fetch))[0]?.fields).toEqual([])
  })
})

describe('verifyExistingApp: warnings (saved, fix on GitHub)', () => {
  test('missing and too-low permissions are listed with what they need and have', async () => {
    const fetch = fakeApp({
      app: () => ({ ...appBody(), permissions: { ...APP_PERMISSIONS, checks: 'read', issues: undefined } }),
    })
    const [warning, ...rest] = await warningsFor(fetch)
    expect(rest).toEqual([])
    expect(warning).toContain('Checks (needs Read and write, has Read-only)')
    expect(warning).toContain('Issues (needs Read and write, has no access)')
    expect(warning).not.toContain('Pull requests')
  })

  test('admin and write satisfy read', async () => {
    const fetch = fakeApp({ app: () => ({ ...appBody(), permissions: { ...APP_PERMISSIONS, contents: 'write' } }) })
    expect(await warningsFor(fetch)).toEqual([])
  })

  test('missing events are listed by their GitHub labels', async () => {
    const fetch = fakeApp({ app: () => ({ ...appBody(), events: ['pull_request', 'repository', 'push'] }) })
    const [warning] = await warningsFor(fetch)
    expect(warning).toContain('“Issue comment”, “Pull request review comment” and “Pull request review thread”')
  })

  test('a webhook URL pointing elsewhere, no URL, no secret, form content and SSL off', async () => {
    const elsewhere = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), url: 'https://smee.io/abc' }) }))
    expect(elsewhere).toEqual([expect.stringContaining('https://smee.io/abc, not to https://squash.example.com')])
    const noUrl = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), url: '' }) }))
    expect(noUrl[0]).toContain('no webhook URL')
    const noSecret = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), secret: undefined }) }))
    expect(noSecret[0]).toContain('no webhook secret')
    const form = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), content_type: 'form' }) }))
    expect(form[0]).toContain('application/json')
    const insecure = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), insecure_ssl: '1' }) }))
    expect(insecure[0]).toContain('SSL verification')
  })

  test('trailing slashes and case in the webhook URL do not count as different', async () => {
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: `${BASE.toUpperCase()}/api/webhooks/github/` }) })
    expect(await warningsFor(fetch)).toEqual([])
  })

  test('no webhook at all, or webhook settings GitHub would not return', async () => {
    const none = await warningsFor(fakeApp({ hook: () => Response.json({ message: 'Not Found' }, { status: 404 }) }))
    expect(none[0]).toContain('has no webhook')
    const failing = await warningsFor(fakeApp({ hook: () => new Response('boom', { status: 500 }) }))
    expect(failing[0]).toContain('couldn’t read the App’s webhook settings')
  })

  test('a localhost instance gets the reachability warning', async () => {
    process.env.SQUASH_URL = 'http://localhost:3000'
    resetEnv()
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: 'http://localhost:3000/api/webhooks/github' }) })
    expect((await warningsFor(fetch))[0]).toContain('cannot deliver webhooks')
  })

  test('a client secret GitHub would not test is a warning, not a block', async () => {
    const odd = await warningsFor(fakeApp({ token: () => ({ error: 'unexpected' }) }))
    expect(odd).toEqual([expect.stringContaining('couldn’t check the client secret')])
    const down = await warningsFor(fakeApp({ token: () => new Response('nope', { status: 503 }) }))
    expect(down).toEqual([expect.stringContaining('couldn’t check the client secret')])
  })
})

describe('webhook proxy', () => {
  const PROXY = 'https://smee.io/abc123'

  test('an App whose webhook points at the proxy you named has nothing to fix', async () => {
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: PROXY }) })
    const result = await verifyExistingApp(goodInput({ webhookProxyUrl: ` ${PROXY} ` }), { fetch })
    expect(result.ok && result.warnings).toEqual([])
    expect(result.ok && result.webhook.expectedUrl).toBe(PROXY)
  })

  test('a proxy makes a local instance reachable: no "cannot deliver" warning', async () => {
    process.env.SQUASH_URL = 'http://localhost:3000'
    resetEnv()
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: PROXY }) })
    expect(await warningsFor(fetch, goodInput({ webhookProxyUrl: PROXY }))).toEqual([])
  })

  test('an App pointing somewhere other than the proxy is told which one you entered', async () => {
    const fetch = fakeApp() // the App still points at the instance itself
    const warnings = await warningsFor(fetch, goodInput({ webhookProxyUrl: PROXY }))
    expect(warnings).toEqual([expect.stringContaining(`not to the proxy you entered (${PROXY})`)])
    const empty = await warningsFor(
      fakeApp({ hook: () => ({ ...hookBody(), url: '' }) }),
      goodInput({ webhookProxyUrl: PROXY }),
    )
    expect(empty[0]).toContain(`set the URL to ${PROXY}`)
  })

  test('without a proxy, a webhook pointing elsewhere suggests entering it as the proxy', async () => {
    const warnings = await warningsFor(fakeApp({ hook: () => ({ ...hookBody(), url: PROXY }) }))
    expect(warnings[0]).toContain('enter it as the webhook proxy URL')
  })

  test('a proxy that is not an http(s) URL blocks before any GitHub call', async () => {
    for (const bad of ['smee.io/abc123', 'ftp://smee.io/abc123', 'javascript:alert(1)']) {
      const fetch = fakeApp()
      const problems = await problemsFor(goodInput({ webhookProxyUrl: bad }), fetch)
      expect(problems).toEqual([{ fields: ['webhookProxyUrl'], message: expect.stringContaining('full URL') }])
      expect(fetch.calls).toHaveLength(0)
    }
  })
})

describe('setting the App’s webhook on GitHub (opt-in)', () => {
  const PROXY = 'https://smee.io/abc123'
  const patches = (fetch: ReturnType<typeof fakeApp>) => fetch.calls.filter((c) => c.method === 'PATCH')

  test('never happens unless asked', async () => {
    const fetch = fakeApp()
    const result = await connectExistingApp(
      { token: issueSetupToken(), ...goodInput({ webhookProxyUrl: PROXY }) },
      { fetch },
    )
    expect(patches(fetch)).toHaveLength(0)
    expect(result.ok && result.webhook).toEqual({ url: PROXY, set: false })
    expect(result.ok && result.warnings).toHaveLength(1)
  })

  test('points the App at the proxy, as JSON, with the entered secret, and drops what that fixed', async () => {
    // Everything about the webhook is wrong, and a permission is missing too.
    const fetch = fakeApp({
      app: () => ({ ...appBody(), permissions: { ...APP_PERMISSIONS, checks: 'read' } }),
      hook: () => ({ url: 'https://old.example.com/hook', content_type: 'form', insecure_ssl: '1' }),
    })
    const result = await connectExistingApp(
      { token: issueSetupToken(), ...goodInput({ webhookProxyUrl: PROXY, updateWebhook: true }) },
      { fetch },
    )
    const [patch] = patches(fetch)
    expect(patches(fetch)).toHaveLength(1)
    expect(patch?.url).toBe(`${API}/app/hook/config`)
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      url: PROXY,
      content_type: 'json',
      insecure_ssl: '0',
      secret: SECRETS.webhookSecret,
    })
    // The secret travels in the body to GitHub only: never in a URL or a header.
    expect(patch?.url).not.toContain(SECRETS.webhookSecret)
    expect(JSON.stringify([...(patch?.headers ?? [])])).not.toContain(SECRETS.webhookSecret)

    expect(result.ok && result.webhook).toEqual({ url: PROXY, set: true })
    // Only what squash cannot change is left to fix.
    expect(result.ok && result.warnings).toEqual([expect.stringContaining('missing permissions')])
    expect(await getGitHubAppConfig()).toMatchObject({ webhookSecret: SECRETS.webhookSecret })
    expect(logged.join('\n')).toContain(`its webhook now points at ${PROXY}`)
    expectNoSecrets(result)
  })

  test('without a proxy it points the App at this instance, and still says a local one is unreachable', async () => {
    process.env.SQUASH_URL = 'http://localhost:3000'
    resetEnv()
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: '' }) })
    const result = await connectExistingApp(
      { token: issueSetupToken(), ...goodInput({ updateWebhook: true }) },
      { fetch },
    )
    expect(JSON.parse(patches(fetch)[0]?.body ?? '{}').url).toBe('http://localhost:3000/api/webhooks/github')
    expect(result.ok && result.webhook.set).toBe(true)
    expect(result.ok && result.warnings).toEqual([expect.stringContaining('cannot deliver webhooks')])
  })

  test('GitHub refusing the update is a warning with what to set by hand; the App is still connected', async () => {
    for (const patch of [
      () => Response.json({ message: 'Forbidden' }, { status: 403 }),
      () => {
        throw new Error('socket hang up')
      },
    ]) {
      clearSetupToken()
      const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: 'https://old.example.com/hook' }), patch })
      const result = await connectExistingApp(
        { token: issueSetupToken(), ...goodInput({ webhookProxyUrl: PROXY, updateWebhook: true }) },
        { fetch },
      )
      expect(result.ok && result.webhook).toEqual({ url: PROXY, set: false })
      const warnings = result.ok ? result.warnings : []
      expect(warnings).toHaveLength(2)
      expect(warnings[0]).toContain('not to the proxy you entered')
      expect(warnings[1]).toContain('couldn’t set the App’s webhook')
      expect(warnings[1]).toContain(PROXY)
      expect(await getGitHubAppConfig()).not.toBeNull()
      expectNoSecrets(result)
      // Reset for the next case: connecting again needs an unconfigured instance.
      const { getDb } = await import('../db/client')
      const { appConfig } = await import('../db/schema')
      getDb().delete(appConfig).run()
    }
  })

  test('a blocked connection changes nothing on GitHub', async () => {
    const fetch = fakeApp()
    const token = issueSetupToken()
    const result = await connectExistingApp(
      { token, ...goodInput({ clientSecret: 'wrong-secret', updateWebhook: true }) },
      { fetch },
    )
    expect(result.ok).toBe(false)
    expect(patches(fetch)).toHaveLength(0)
    expect(await getGitHubAppConfig()).toBeNull()
  })
})

describe('connectExistingApp: the setup gate', () => {
  function newToken() {
    return issueSetupToken()
  }

  test('saves the same config shape the wizard saves and burns the setup token', async () => {
    const token = newToken()
    const result = await connectExistingApp({ token, ...goodInput() }, { fetch: fakeApp() })
    expect(result).toEqual({
      ok: true,
      app: {
        slug: 'squash-acme',
        name: 'squash acme',
        htmlUrl: 'https://github.com/apps/squash-acme',
        settingsUrl: 'https://github.com/settings/apps/squash-acme',
      },
      warnings: [],
      webhook: { url: `${BASE}/api/webhooks/github`, set: false },
      cookie: null,
    })
    const saved = await getGitHubAppConfig()
    expect(saved).toMatchObject({ appId: 4242, slug: 'squash-acme', clientSecret: SECRETS.clientSecret })
    expect(await getGitHubAppConfigSource()).toBe('database')
    // Same keys as what the manifest conversion produces.
    const wizard = await convertManifestCode(
      'c',
      fakeGitHub({
        'POST https://api.github.com/app-manifests/c/conversions': () => ({
          id: 1,
          slug: 's',
          name: 'n',
          html_url: 'h',
          client_id: 'c',
          client_secret: 's',
          webhook_secret: 'w',
          pem: 'p',
        }),
      }),
    )
    expect(Object.keys(saved ?? {}).sort()).toEqual(Object.keys(wizard).sort())
    expect(verifySetupToken(token)).toBe(false)
    expect(logged.join('\n')).toContain('"squash-acme" (id 4242)')
    expectNoSecrets(result)
  })

  test('saves with warnings', async () => {
    const token = newToken()
    const fetch = fakeApp({ hook: () => ({ ...hookBody(), url: 'https://elsewhere.example.com/hook' }) })
    const result = await connectExistingApp({ token, ...goodInput() }, { fetch })
    expect(result.ok && result.warnings).toHaveLength(1)
    expect(await getGitHubAppConfig()).not.toBeNull()
  })

  test('blocking problems save nothing and keep the setup token usable', async () => {
    const token = newToken()
    const result = await connectExistingApp({ token, ...goodInput({ clientId: 'Iv23.other' }) }, { fetch: fakeApp() })
    expect(result.ok).toBe(false)
    expect(await getGitHubAppConfig()).toBeNull()
    expect(verifySetupToken(token)).toBe(true)
    expectNoSecrets(result)
  })

  test('a wrong or missing setup token is FORBIDDEN and nothing reaches GitHub', async () => {
    newToken()
    const fetch = fakeApp()
    const err = await connectExistingApp({ token: 'nope', ...goodInput() }, { fetch }).catch((e) => e)
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe('FORBIDDEN')
    clearSetupToken()
    const none = await connectExistingApp({ token: 'nope', ...goodInput() }, { fetch }).catch((e) => e)
    expect((none as AppError).code).toBe('FORBIDDEN')
    expect(fetch.calls).toHaveLength(0)
    expectNoSecrets(err, none)
  })

  test('refused once configured by the wizard (CONFLICT)', async () => {
    const token = newToken()
    await saveGitHubAppConfig({
      appId: 1,
      slug: 's',
      name: 's',
      htmlUrl: 'h',
      clientId: 'c',
      clientSecret: 'c',
      privateKey: 'k',
      webhookSecret: 'w',
    })
    const fetch = fakeApp()
    const err = await connectExistingApp({ token, ...goodInput() }, { fetch }).catch((e) => e)
    expect((err as AppError).code).toBe('CONFLICT')
    expect(fetch.calls).toHaveLength(0)
  })

  test('refused when the App comes from GITHUB_APP_* environment variables (CONFLICT)', async () => {
    const token = newToken()
    Object.assign(process.env, {
      GITHUB_APP_ID: '999',
      GITHUB_APP_SLUG: 'squash-env',
      GITHUB_APP_CLIENT_ID: 'Iv1.env',
      GITHUB_APP_CLIENT_SECRET: 'env-secret',
      GITHUB_APP_PRIVATE_KEY: 'k',
      GITHUB_APP_WEBHOOK_SECRET: 'w',
    })
    resetEnv()
    const err = await connectExistingApp({ token, ...goodInput() }, { fetch: fakeApp() }).catch((e) => e)
    expect((err as AppError).code).toBe('CONFLICT')
    expect(await getGitHubAppConfigSource()).toBe('env')
  })

  test('a setup finished elsewhere while GitHub was answering is not overwritten', async () => {
    const token = newToken()
    const slow = fakeApp({
      app: async () => {
        await saveGitHubAppConfig({
          appId: 7,
          slug: 'wizard-won',
          name: 'w',
          htmlUrl: 'h',
          clientId: 'c',
          clientSecret: 'c',
          privateKey: 'k',
          webhookSecret: 'w',
        })
        return appBody()
      },
    })
    const err = await connectExistingApp({ token, ...goodInput() }, { fetch: slow }).catch((e) => e)
    expect((err as AppError).code).toBe('CONFLICT')
    expect((await getGitHubAppConfig())?.slug).toBe('wizard-won')
  })

  test('fresh invite-mode instance: this browser gets the first-user cookie', async () => {
    const token = newToken()
    setFirstUserToken(token) // what boot does when there are no users yet
    const result = await connectExistingApp({ token, ...goodInput() }, { fetch: fakeApp() })
    if (!result.ok) throw new Error('expected success')
    expect(result.cookie).toEqual({ name: FIRST_USER_COOKIE, value: token, path: '/api/auth/github', maxAgeSec: 3600 })
    expect(verifyFirstUserToken(result.cookie?.value)).toBe(true)
  })

  test('no first-user cookie once someone has signed in (or in open mode)', async () => {
    const token = newToken()
    const result = await connectExistingApp({ token, ...goodInput() }, { fetch: fakeApp() })
    expect(result.ok && result.cookie).toBeNull()
  })
})
