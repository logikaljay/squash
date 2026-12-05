import { afterEach, describe, expect, test } from 'bun:test'
import { decrypt, decryptJson, encrypt, encryptJson, hashToken, randomToken, safeEqual, sign, verify } from './crypto'
import { resetEnv } from './env'

describe('encrypt/decrypt', () => {
  afterEach(() => {
    process.env.SQUASH_SECRET = 'test-secret-test-secret-test-secret-0123456789'
    resetEnv()
  })

  test('round-trips and uses a random IV', () => {
    const a = encrypt('hello')
    const b = encrypt('hello')
    expect(a).not.toBe(b)
    expect(a.startsWith('v1.')).toBe(true)
    expect(decrypt(a)).toBe('hello')
    expect(decrypt(b)).toBe('hello')
  })

  test('JSON helpers', () => {
    const value = { apiKey: 'sk-123', nested: { n: 1 } }
    expect(decryptJson<typeof value>(encryptJson(value))).toEqual(value)
  })

  test('detects tampering', () => {
    const ct = encrypt('secret')
    const raw = Buffer.from(ct.slice(3), 'base64url')
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 1
    expect(() => decrypt(`v1.${raw.toString('base64url')}`)).toThrow()
  })

  test('rejects unknown versions', () => {
    expect(() => decrypt('v9.abc')).toThrow(/version/)
    expect(() => decrypt('nodot')).toThrow(/version/)
  })

  test('fails with a different SQUASH_SECRET', () => {
    const ct = encrypt('secret')
    process.env.SQUASH_SECRET = 'another-secret-another-secret-another-secret'
    resetEnv()
    expect(() => decrypt(ct)).toThrow()
  })
})

describe('sign/verify', () => {
  test('round-trips a payload', () => {
    const token = sign('team=acme', 60_000)
    expect(verify(token)).toBe('team=acme')
  })

  test('rejects tampered payloads and signatures', () => {
    const token = sign('team=acme', 60_000)
    const [, exp, mac] = token.split('.')
    expect(verify(`${Buffer.from('team=evil').toString('base64url')}.${exp}.${mac}`)).toBeNull()
    expect(verify(`${token}x`)).toBeNull()
    expect(verify('garbage')).toBeNull()
  })

  test('rejects expired tokens', () => {
    expect(verify(sign('x', -1))).toBeNull()
  })
})

describe('tokens', () => {
  test('hashToken is a stable sha256 hex', () => {
    expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  test('randomToken is url-safe and unique', () => {
    const a = randomToken()
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(randomToken()).not.toBe(a)
    expect(randomToken(16)).toHaveLength(22)
  })

  test('safeEqual', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
  })
})
