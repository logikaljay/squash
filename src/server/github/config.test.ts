import { afterEach, describe, expect, test } from 'bun:test'
import { appConfig } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import {
  type GitHubAppConfig,
  getGitHubAppConfig,
  getGitHubAppConfigSource,
  githubUrls,
  saveGitHubAppConfig,
} from './config'

const t = setupTestDb()

const sample: GitHubAppConfig = {
  appId: 123,
  slug: 'squash-acme',
  name: 'squash (acme)',
  htmlUrl: 'https://github.com/apps/squash-acme',
  clientId: 'Iv1.abc',
  clientSecret: 'shh',
  privateKey: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n',
  webhookSecret: 'whsec',
}

const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_URL',
]

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k]
  resetEnv()
})

function setEnvConfig() {
  process.env.GITHUB_APP_ID = '999'
  process.env.GITHUB_APP_SLUG = 'squash-env'
  process.env.GITHUB_APP_CLIENT_ID = 'Iv1.env'
  process.env.GITHUB_APP_CLIENT_SECRET = 'env-secret'
  process.env.GITHUB_APP_PRIVATE_KEY = '-----BEGIN KEY-----\\nline\\n-----END KEY-----'
  process.env.GITHUB_APP_WEBHOOK_SECRET = 'env-wh'
  resetEnv()
}

describe('getGitHubAppConfig', () => {
  test('null when nothing is configured', async () => {
    expect(await getGitHubAppConfig()).toBeNull()
    expect(await getGitHubAppConfigSource()).toBeNull()
  })

  test('saved config round-trips and is encrypted at rest', async () => {
    await saveGitHubAppConfig(sample)
    expect(await getGitHubAppConfig()).toEqual(sample)
    expect(await getGitHubAppConfigSource()).toBe('database')
    const raw = t.db.select().from(appConfig).get()
    expect(raw?.valueEnc.startsWith('v1.')).toBe(true)
    expect(raw?.valueEnc).not.toContain('shh')
    // saving again updates in place
    await saveGitHubAppConfig({ ...sample, name: 'renamed' })
    expect((await getGitHubAppConfig())?.name).toBe('renamed')
    expect(t.db.select().from(appConfig).all()).toHaveLength(1)
  })

  test('env vars take precedence and normalise \\n in the private key', async () => {
    await saveGitHubAppConfig(sample)
    setEnvConfig()
    const cfg = await getGitHubAppConfig()
    expect(cfg).toMatchObject({ appId: 999, slug: 'squash-env', htmlUrl: 'https://github.com/apps/squash-env' })
    expect(cfg?.privateKey).toBe('-----BEGIN KEY-----\nline\n-----END KEY-----')
    expect(await getGitHubAppConfigSource()).toBe('env')
  })

  test('partial env config is ignored', async () => {
    process.env.GITHUB_APP_ID = '999'
    resetEnv()
    expect(await getGitHubAppConfig()).toBeNull()
  })

  test('undecryptable stored config reads as not configured', async () => {
    t.db.insert(appConfig).values({ key: 'github_app', valueEnc: 'v1.garbage' }).run()
    const original = console.error
    console.error = () => {}
    try {
      expect(await getGitHubAppConfig()).toBeNull()
    } finally {
      console.error = original
    }
  })
})

describe('githubUrls', () => {
  test('github.com', () => {
    expect(githubUrls()).toEqual({
      web: 'https://github.com',
      api: 'https://api.github.com',
      graphql: 'https://api.github.com/graphql',
    })
  })

  test('GitHub Enterprise Server', () => {
    process.env.GITHUB_URL = 'https://ghe.example.com/'
    resetEnv()
    expect(githubUrls()).toEqual({
      web: 'https://ghe.example.com',
      api: 'https://ghe.example.com/api/v3',
      graphql: 'https://ghe.example.com/api/graphql',
    })
  })
})
