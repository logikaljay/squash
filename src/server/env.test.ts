import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEV_SECRET_FILE, parseEnv } from './env'

const SECRET = 'x'.repeat(32)

describe('parseEnv', () => {
  test('applies defaults', () => {
    const env = parseEnv({ NODE_ENV: 'test', SQUASH_SECRET: SECRET })
    expect(env.PORT).toBe(3000)
    expect(env.SQUASH_URL).toBe('http://localhost:3000')
    expect(env.SQUASH_SIGNUPS).toBe('invite')
    expect(env.SQUASH_WORKER).toBe('on')
    expect(env.SQUASH_REVIEW_CONCURRENCY).toBe(2)
    expect(env.GITHUB_URL).toBe('https://github.com')
    expect(path.isAbsolute(env.SQUASH_DATA_DIR)).toBe(true)
    expect(env.devAuthEnabled).toBe(false)
  })

  test('SQUASH_URL defaults to the PORT so side-by-side instances work', () => {
    expect(parseEnv({ NODE_ENV: 'test', SQUASH_SECRET: SECRET, PORT: '3100' }).SQUASH_URL).toBe('http://localhost:3100')
  })

  test('strips trailing slashes and treats empty strings as unset', () => {
    const env = parseEnv({
      NODE_ENV: 'test',
      SQUASH_SECRET: SECRET,
      SQUASH_URL: 'https://squash.example.com/',
      PORT: '',
    })
    expect(env.SQUASH_URL).toBe('https://squash.example.com')
    expect(env.PORT).toBe(3000)
  })

  test('production requires a secret of at least 32 chars', () => {
    expect(() => parseEnv({ NODE_ENV: 'production' })).toThrow(/SQUASH_SECRET is required/)
    expect(() => parseEnv({ NODE_ENV: 'production', SQUASH_SECRET: 'short' })).toThrow(/at least 32/)
    expect(parseEnv({ NODE_ENV: 'production', SQUASH_SECRET: SECRET }).isProduction).toBe(true)
  })

  test('development generates and persists a secret under the data dir', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'squash-env-'))
    const a = parseEnv({ NODE_ENV: 'development', SQUASH_DATA_DIR: dir })
    const file = path.join(dir, DEV_SECRET_FILE)
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8').trim()).toBe(a.SQUASH_SECRET)
    const b = parseEnv({ NODE_ENV: 'development', SQUASH_DATA_DIR: dir })
    expect(b.SQUASH_SECRET).toBe(a.SQUASH_SECRET)
  })

  test('dev auth is impossible in production', () => {
    expect(parseEnv({ NODE_ENV: 'development', SQUASH_SECRET: SECRET, SQUASH_DEV_AUTH: '1' }).devAuthEnabled).toBe(true)
    expect(parseEnv({ NODE_ENV: 'production', SQUASH_SECRET: SECRET, SQUASH_DEV_AUTH: '1' }).devAuthEnabled).toBe(false)
  })

  test('rejects invalid values with a readable message', () => {
    expect(() => parseEnv({ NODE_ENV: 'test', SQUASH_SECRET: SECRET, SQUASH_WORKER: 'maybe' })).toThrow(/SQUASH_WORKER/)
    expect(() => parseEnv({ NODE_ENV: 'test', SQUASH_SECRET: SECRET, SQUASH_REVIEW_CONCURRENCY: '0' })).toThrow(
      /SQUASH_REVIEW_CONCURRENCY/,
    )
  })
})
