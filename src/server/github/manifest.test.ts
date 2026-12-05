import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { AppError } from '@/lib/errors'
import { clearFirstUserToken, FIRST_USER_COOKIE, setFirstUserToken, verifyFirstUserToken } from '../auth/first-user'
import { fakeGitHub, requestWith, setCookies } from '../auth/testing'
import { clearSetupToken, issueSetupToken, verifySetupToken } from '../boot'
import { makeUser } from '../db/fixtures'
import { setupTestDb } from '../db/testing'
import { getEnv, resetEnv } from '../env'
import { getGitHubAppConfig, saveGitHubAppConfig } from './config'
import { getWebhookProxy } from './connection'
import {
  APP_EVENTS,
  buildManifest,
  getSetupStatus,
  handleSetupCallback,
  isPubliclyReachable,
  SETUP_COOKIE,
  startSetup,
} from './manifest'

setupTestDb()

const quiet = () => {
  const log = console.log
  console.log = () => {}
  return () => {
    console.log = log
  }
}

function newToken() {
  const restore = quiet()
  try {
    return issueSetupToken()
  } finally {
    restore()
  }
}

afterEach(() => {
  clearSetupToken()
  clearFirstUserToken()
  setSystemTime()
  delete process.env.SQUASH_URL
  delete process.env.GITHUB_URL
  process.env.SQUASH_URL = 'http://localhost:3000'
  resetEnv()
})

const conversion = {
  id: 123,
  slug: 'squash-acme',
  name: 'squash acme',
  html_url: 'https://github.com/apps/squash-acme',
  client_id: 'Iv1.abc',
  client_secret: 'shh',
  webhook_secret: 'hook-secret',
  pem: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n',
  owner: { login: 'acme' },
}

function fakeConversion(code = 'the-code') {
  return fakeGitHub({ [`POST https://api.github.com/app-manifests/${code}/conversions`]: () => conversion })
}

async function begin(overrides: Partial<Parameters<typeof startSetup>[0]> = {}) {
  const token = newToken()
  const result = await startSetup({ token, appName: 'squash acme', isPublic: false, ...overrides })
  const state = new URL(result.action).searchParams.get('state') ?? ''
  return { token, result, state, cookie: result.cookie.value }
}

function callbackRequest(query: string, cookie?: string) {
  return requestWith(`/api/setup/callback${query}`, cookie ? { [SETUP_COOKIE]: cookie } : {})
}

describe('buildManifest', () => {
  test('points every URL at SQUASH_URL and asks for the §6 permissions and events', () => {
    const m = buildManifest({ appName: 'squash', isPublic: false })
    expect(m).toMatchObject({
      name: 'squash',
      url: 'http://localhost:3000',
      hook_attributes: { url: 'http://localhost:3000/api/webhooks/github', active: true },
      redirect_url: 'http://localhost:3000/api/setup/callback',
      callback_urls: ['http://localhost:3000/api/auth/github/callback'],
      setup_url: 'http://localhost:3000/api/github/installed',
      setup_on_update: true,
      request_oauth_on_install: false,
      public: false,
      default_permissions: {
        pull_requests: 'write',
        contents: 'read',
        checks: 'write',
        issues: 'write',
        metadata: 'read',
      },
    })
    expect(m.default_events).toEqual([...APP_EVENTS])
    // Every subscribed event has a handler (see github/webhook-events.ts); nothing is subscribed and ignored.
    expect(m.default_events).not.toContain('pull_request_review')
  })

  test('uses the webhook proxy URL when given', () => {
    const m = buildManifest({ appName: 'x', isPublic: true, webhookProxyUrl: 'https://smee.io/abc' })
    expect(m.hook_attributes.url).toBe('https://smee.io/abc')
    expect(m.public).toBe(true)
  })

  test('isPubliclyReachable', () => {
    for (const u of [
      'http://localhost:3000',
      'http://127.0.0.1',
      'http://10.0.0.5',
      'http://192.168.1.2',
      'http://172.20.0.1',
      'http://[::1]:3000',
      'http://squash.local',
      'http://squash',
      'http://app.localhost',
    ]) {
      expect(isPubliclyReachable(u)).toBe(false)
    }
    expect(isPubliclyReachable('https://squash.example.com')).toBe(true)
    expect(isPubliclyReachable('http://8.8.8.8')).toBe(true)
  })
})

describe('startSetup', () => {
  test('rejects a wrong or missing setup token', async () => {
    newToken()
    const err = await startSetup({ token: 'nope', appName: 'x', isPublic: false }).catch((e) => e)
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe('FORBIDDEN')
    clearSetupToken()
    await expect(startSetup({ token: 'nope', appName: 'x', isPublic: false })).rejects.toThrow()
  })

  test('refuses once configured', async () => {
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
    const err = await startSetup({ token, appName: 'x', isPublic: false }).catch((e) => e)
    expect((err as AppError).code).toBe('CONFLICT')
  })

  test('returns the personal or org manifest URL with a state, the manifest JSON and a cookie', async () => {
    const { result, state } = await begin()
    expect(result.action.startsWith('https://github.com/settings/apps/new?state=')).toBe(true)
    expect(state.length).toBeGreaterThan(20)
    expect(JSON.parse(result.manifest).name).toBe('squash acme')
    expect(result.cookie).toMatchObject({ name: SETUP_COOKIE, path: '/api/setup', maxAgeSec: 3600 })
    expect(result.cookie.value).not.toContain(result.manifest) // encrypted, opaque
    const org = await begin({ organization: 'acme-inc' })
    expect(org.result.action.startsWith('https://github.com/organizations/acme-inc/settings/apps/new?state=')).toBe(
      true,
    )
    await expect(begin({ organization: '../evil' })).rejects.toThrow('organization')
  })

  test('warns when GitHub cannot reach a localhost webhook URL, not when a proxy is used', async () => {
    expect((await begin()).result.warnings.join(' ')).toContain('cannot deliver webhooks')
    expect((await begin({ webhookProxyUrl: 'https://smee.io/x' })).result.warnings).toEqual([])
  })

  test('GitHub Enterprise Server: manifest goes to the GHES host', async () => {
    process.env.GITHUB_URL = 'https://ghe.example.com'
    resetEnv()
    const { result } = await begin({ organization: 'eng' })
    expect(result.action.startsWith('https://ghe.example.com/organizations/eng/settings/apps/new?state=')).toBe(true)
  })
})

describe('GET /api/setup/callback', () => {
  test('converts the code, saves the config, burns the setup token, redirects to /?setup=done', async () => {
    const { token, state, cookie } = await begin()
    const fetch = fakeConversion()
    const restore = quiet()
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), { fetch })
    restore()
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/?setup=done')
    expect(setCookies(res).get(SETUP_COOKIE)).toBe('')
    expect(fetch.calls[0]?.method).toBe('POST')
    const config = await getGitHubAppConfig()
    expect(config).toMatchObject({
      appId: 123,
      slug: 'squash-acme',
      htmlUrl: 'https://github.com/apps/squash-acme',
      clientId: 'Iv1.abc',
      clientSecret: 'shh',
      webhookSecret: 'hook-secret',
    })
    expect(verifySetupToken(token)).toBe(false)
    // once configured, a replay is refused
    const again = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), { fetch })
    expect(again.headers.get('location')).toBe('/setup?error=already_configured')
  })

  test('remembers the webhook proxy the manifest pointed the App at', async () => {
    const { state, cookie } = await begin({ webhookProxyUrl: 'https://smee.io/remember-me' })
    const restore = quiet()
    await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), { fetch: fakeConversion() })
    restore()
    expect(getWebhookProxy()).toBe('https://smee.io/remember-me')
  })

  test('fresh invite-mode instance: the browser that ran the wizard gets the first-user token', async () => {
    const { token, state, cookie } = await begin()
    setFirstUserToken(token) // what boot does when there are no users yet
    const restore = quiet()
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), {
      fetch: fakeConversion(),
    })
    restore()
    expect(res.headers.get('location')).toBe('/?setup=done')
    const claim = res.headers.getSetCookie().find((c) => c.startsWith(`${FIRST_USER_COOKIE}=`)) ?? ''
    expect(claim).toContain('HttpOnly')
    expect(claim).toContain('Path=/api/auth/github')
    expect(verifyFirstUserToken(setCookies(res).get(FIRST_USER_COOKIE))).toBe(true)
  })

  test('no first-user cookie once someone has signed in (or in open mode)', async () => {
    const { state, cookie } = await begin()
    const restore = quiet()
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), {
      fetch: fakeConversion(),
    })
    restore()
    expect(setCookies(res).has(FIRST_USER_COOKIE)).toBe(false)
  })

  test('state must be valid and match the cookie from this browser', async () => {
    const a = await begin()
    const b = await begin()
    const fetch = fakeConversion()
    const loc = async (q: string, c?: string) =>
      (await handleSetupCallback(callbackRequest(q, c), { fetch })).headers.get('location')
    expect(await loc(`?code=the-code&state=${a.state}`)).toBe('/setup?error=setup_state_invalid')
    expect(await loc(`?code=the-code&state=${a.state}`, b.cookie)).toBe('/setup?error=setup_state_invalid')
    expect(await loc(`?code=the-code&state=tampered.${a.state}`, a.cookie)).toBe('/setup?error=setup_state_invalid')
    expect(await loc('?code=the-code', a.cookie)).toBe('/setup?error=setup_state_invalid')
    expect(await loc(`?code=the-code&state=${a.state}`, 'v1.forged')).toBe('/setup?error=setup_state_invalid')
    expect(fetch.calls).toHaveLength(0)
    expect(await getGitHubAppConfig()).toBeNull()
  })

  test('expired state (> 1 hour) is refused', async () => {
    const { state, cookie } = await begin()
    setSystemTime(new Date(Date.now() + 3600_000 + 1000))
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), {
      fetch: fakeConversion(),
    })
    expect(res.headers.get('location')).toBe('/setup?error=setup_state_invalid')
  })

  test('a rotated setup token (server restarted) is refused', async () => {
    const { state, cookie } = await begin()
    newToken() // restart prints a new token
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), {
      fetch: fakeConversion(),
    })
    expect(res.headers.get('location')).toBe('/setup?error=setup_token_invalid')
  })

  test('missing code and conversion failures', async () => {
    const { state, cookie } = await begin()
    expect((await handleSetupCallback(callbackRequest(`?state=${state}`, cookie))).headers.get('location')).toBe(
      '/setup?error=missing_code',
    )
    const failing = fakeGitHub({
      'POST https://api.github.com/app-manifests/the-code/conversions': () => new Response('gone', { status: 404 }),
    })
    const err = console.error
    console.error = () => {}
    const res = await handleSetupCallback(callbackRequest(`?code=the-code&state=${state}`, cookie), { fetch: failing })
    console.error = err
    expect(res.headers.get('location')).toBe('/setup?error=conversion_failed')
    expect(await getGitHubAppConfig()).toBeNull()
  })
})

describe('getSetupStatus', () => {
  test('reports configuration, users and URLs without secrets', async () => {
    const before = await getSetupStatus(getEnv())
    expect(before).toMatchObject({
      configured: false,
      app: null,
      signups: 'invite',
      hasUsers: false,
      baseUrl: 'http://localhost:3000',
      webhookUrl: 'http://localhost:3000/api/webhooks/github',
      configSource: null,
      publiclyReachable: false,
      githubUrl: 'https://github.com',
    })
    makeUser()
    await saveGitHubAppConfig({
      appId: 1,
      slug: 's',
      name: 'S',
      htmlUrl: 'https://github.com/apps/s',
      clientId: 'c',
      clientSecret: 'secret-value',
      privateKey: 'k',
      webhookSecret: 'w',
    })
    const after = await getSetupStatus(getEnv())
    expect(after).toMatchObject({
      configured: true,
      app: { slug: 's', name: 'S', htmlUrl: 'https://github.com/apps/s' },
      hasUsers: true,
      configSource: 'database',
    })
    expect(JSON.stringify(after)).not.toContain('secret-value')
  })
})
