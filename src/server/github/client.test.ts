import { afterEach, describe, expect, test } from 'bun:test'
import { appConfig } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import {
  appOctokit,
  GitHubAppAuthError,
  GitHubAppNotConfiguredError,
  InstallationGoneError,
  InstallationSuspendedError,
  installationOctokit,
  installationToken,
  invalidateInstallationToken,
  TOKEN_REFRESH_MARGIN_MS,
  userOctokit,
} from './client'
import { saveGitHubAppConfig } from './config'
import { fakeErrorResponse, fakeJsonResponse, setupFakeGitHub } from './testing'

const t = setupTestDb()
const gh = setupFakeGitHub()

afterEach(() => {
  delete process.env.GITHUB_URL
  resetEnv()
})

const mints = () => gh.count('POST', /\/access_tokens$/)

describe('configuration', () => {
  test('typed error when the App is not configured', async () => {
    t.db.delete(appConfig).run()
    await expect(appOctokit()).rejects.toBeInstanceOf(GitHubAppNotConfiguredError)
    await expect(installationToken(1)).rejects.toBeInstanceOf(GitHubAppNotConfiguredError)
    await expect(installationOctokit(1)).rejects.toBeInstanceOf(GitHubAppNotConfiguredError)
  })

  test('unparseable private key → GitHubAppAuthError', async () => {
    await saveGitHubAppConfig({
      ...gh.config,
      privateKey: '-----BEGIN RSA PRIVATE KEY-----\nnope\n-----END RSA PRIVATE KEY-----',
    })
    await expect(appOctokit()).rejects.toBeInstanceOf(GitHubAppAuthError)
  })

  test('App JWT is signed with the (PKCS#1) private key and accepted by the fake', async () => {
    const inst = gh.addInstallation({ login: 'acme' })
    const app = await appOctokit()
    const { data } = await app.request('GET /app/installations/{installation_id}', { installation_id: inst.id })
    expect(data.id).toBe(inst.id)
    expect(gh.requests.at(-1)?.authorization).toMatch(/^bearer /i)
  })

  test('GitHub rejecting the App JWT → GitHubAppAuthError', async () => {
    const inst = gh.addInstallation()
    gh.on((r) => (r.path.endsWith('/access_tokens') ? fakeErrorResponse(401, 'Bad credentials') : undefined))
    await expect(installationToken(inst.id)).rejects.toBeInstanceOf(GitHubAppAuthError)
  })

  test('GitHub Enterprise Server: requests go to <GITHUB_URL>/api/v3', async () => {
    process.env.GITHUB_URL = 'https://ghe.example.com'
    resetEnv()
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    await octokit.request('GET /installation/repositories')
    expect(gh.requests.every((r) => r.host === 'ghe.example.com')).toBe(true)
    // user clients too
    await userOctokit('gho_abc').request('GET /user')
    expect(gh.requests.at(-1)?.host).toBe('ghe.example.com')
  })
})

describe('installation tokens', () => {
  // (No setSystemTime here: octokit's throttler schedules by wall clock and stalls after a time jump.)
  test('cached while comfortably valid', async () => {
    const inst = gh.addInstallation()
    gh.tokenTtlMs = TOKEN_REFRESH_MARGIN_MS + 60_000
    const a = await installationToken(inst.id)
    expect(await installationToken(inst.id)).toBe(a)
    expect(mints()).toBe(1)
  })

  test('re-minted once inside the refresh margin before expiry', async () => {
    const inst = gh.addInstallation()
    gh.tokenTtlMs = TOKEN_REFRESH_MARGIN_MS - 1000
    const a = await installationToken(inst.id)
    const b = await installationToken(inst.id)
    expect(b).not.toBe(a)
    expect(mints()).toBe(2)
  })

  test('concurrent callers share one mint', async () => {
    const inst = gh.addInstallation()
    const tokens = await Promise.all(Array.from({ length: 5 }, () => installationToken(inst.id)))
    expect(new Set(tokens).size).toBe(1)
    expect(mints()).toBe(1)
  })

  test('tokens are per installation', async () => {
    const a = gh.addInstallation()
    const b = gh.addInstallation()
    expect(await installationToken(a.id)).not.toBe(await installationToken(b.id))
  })

  test('invalidateInstallationToken forces a new mint', async () => {
    const inst = gh.addInstallation()
    const a = await installationToken(inst.id)
    invalidateInstallationToken(inst.id, 'some-other-token')
    expect(await installationToken(inst.id)).toBe(a)
    invalidateInstallationToken(inst.id)
    expect(await installationToken(inst.id)).not.toBe(a)
  })

  test('missing installation → InstallationGoneError', async () => {
    const error = await installationToken(999_999).catch((e) => e)
    expect(error).toBeInstanceOf(InstallationGoneError)
    expect(error.installationId).toBe(999_999)
  })

  test('suspended installation → InstallationSuspendedError', async () => {
    const inst = gh.addInstallation({ suspended: true })
    await expect(installationToken(inst.id)).rejects.toBeInstanceOf(InstallationSuspendedError)
    await expect(installationOctokit(inst.id)).rejects.toBeInstanceOf(InstallationSuspendedError)
  })

  test('cache is keyed by App credentials + GitHub host', async () => {
    const inst = gh.addInstallation()
    const a = await installationToken(inst.id)
    await saveGitHubAppConfig({ ...gh.config, name: 'renamed' }) // same App + key → still cached
    expect(await installationToken(inst.id)).toBe(a)
    expect(mints()).toBe(1)
    process.env.GITHUB_URL = 'https://ghe.example.com' // different host → never reuse
    resetEnv()
    expect(await installationToken(inst.id)).not.toBe(a)
    expect(mints()).toBe(2)
  })
})

describe('installationOctokit', () => {
  test('authenticates with the cached installation token', async () => {
    const inst = gh.addInstallation({ repos: 2 })
    const octokit = await installationOctokit(inst.id)
    const { data } = await octokit.request('GET /installation/repositories')
    expect(data.total_count).toBe(2)
    const token = await installationToken(inst.id)
    expect(gh.requests.at(-1)?.authorization).toBe(`token ${token}`)
  })

  test('a 401 drops the cached token, re-mints and retries once', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    const before = await installationToken(inst.id)
    gh.revokeTokens()
    const { data } = await octokit.request('GET /installation/repositories')
    expect(data.total_count).toBe(1)
    expect(mints()).toBe(2)
    expect(await installationToken(inst.id)).not.toBe(before)
  })

  test('a persistent 401 surfaces after one retry', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    gh.on((r) => (r.path === '/installation/repositories' ? fakeErrorResponse(401, 'Bad credentials') : undefined))
    await expect(octokit.request('GET /installation/repositories')).rejects.toMatchObject({ status: 401 })
    expect(gh.count('GET', /^\/installation\/repositories$/)).toBe(2)
  })

  test('retries after a secondary rate limit', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    let hits = 0
    gh.on((r) => {
      if (r.path !== '/installation/repositories') return undefined
      hits++
      if (hits === 1) {
        return fakeErrorResponse(403, 'You have exceeded a secondary rate limit', { 'retry-after': '1' })
      }
      return undefined
    })
    const { data } = await octokit.request('GET /installation/repositories')
    expect(data.total_count).toBe(1)
    expect(hits).toBe(2)
  })

  test('retries after the primary rate limit resets soon', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    let hits = 0
    gh.on((r) => {
      if (r.path !== '/installation/repositories') return undefined
      hits++
      if (hits === 1) {
        return fakeErrorResponse(403, 'API rate limit exceeded', {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 2),
        })
      }
      return undefined
    })
    await octokit.request('GET /installation/repositories')
    expect(hits).toBe(2)
  })

  test('gives up when the rate limit resets too far in the future', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    gh.on((r) =>
      r.path === '/installation/repositories'
        ? fakeErrorResponse(403, 'API rate limit exceeded', {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 3600),
          })
        : undefined,
    )
    await expect(octokit.request('GET /installation/repositories')).rejects.toMatchObject({ status: 403 })
    expect(gh.count('GET', /^\/installation\/repositories$/)).toBe(1)
  })

  test('retries transient 5xx', async () => {
    const inst = gh.addInstallation({ repos: 1 })
    const octokit = await installationOctokit(inst.id)
    let hits = 0
    gh.on((r) => {
      if (r.path !== '/installation/repositories') return undefined
      return ++hits === 1 ? fakeJsonResponse(502, { message: 'Bad gateway' }) : undefined
    })
    await octokit.request('GET /installation/repositories')
    expect(hits).toBe(2)
  })
})

describe('userOctokit', () => {
  test('authenticates with the user token', async () => {
    const { data } = await userOctokit('gho_user').request('GET /user')
    expect(data.login).toBe('fake-user')
    expect(gh.requests.at(-1)?.authorization).toBe('token gho_user')
  })
})
