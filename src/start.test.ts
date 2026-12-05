import { afterEach, describe, expect, test } from 'bun:test'
import { isCsrfRequestAllowed } from '@tanstack/start-client-core'
import { isTrustedOrigin } from '@/lib/same-origin'
import { resetEnv } from '@/server/env'
import { csrfOptions } from './start'

// The server-function CSRF decision, through TanStack's own validator with squash's options.

const INTERNAL = 'http://10.0.0.5:3000/_serverFn/abc'

async function allowed(headers: Record<string, string>, url = INTERNAL): Promise<boolean> {
  const request = new Request(url, { method: 'POST', headers })
  // biome-ignore lint/suspicious/noExplicitAny: the validator only reads `request`
  return isCsrfRequestAllowed(csrfOptions, { request } as any)
}

afterEach(() => {
  delete process.env.SQUASH_URL
  resetEnv()
})

describe('server-function CSRF behind a TLS proxy (SQUASH_URL = https://squash.example.com)', () => {
  const behindProxy = () => {
    process.env.SQUASH_URL = 'https://squash.example.com'
    resetEnv()
  }

  test('Sec-Fetch-Site decides when present', async () => {
    behindProxy()
    expect(await allowed({ 'Sec-Fetch-Site': 'same-origin', Origin: 'https://evil.example' })).toBe(true)
    expect(await allowed({ 'Sec-Fetch-Site': 'cross-site', Origin: 'https://squash.example.com' })).toBe(false)
    expect(await allowed({ 'Sec-Fetch-Site': 'same-site' })).toBe(false)
  })

  test('without Sec-Fetch-Site, the public origin is accepted although the server sees an internal URL', async () => {
    behindProxy()
    expect(await allowed({ Origin: 'https://squash.example.com' })).toBe(true)
    expect(await allowed({ Referer: 'https://squash.example.com/t/acme/settings' })).toBe(true)
  })

  test('cross-site and opaque origins are still refused; no headers at all is refused', async () => {
    behindProxy()
    expect(await allowed({ Origin: 'https://evil.example' })).toBe(false)
    expect(await allowed({ Origin: 'http://squash.example.com' })).toBe(false) // scheme matters
    expect(await allowed({ Origin: 'null' })).toBe(false)
    expect(await allowed({ Referer: 'https://squash.example.com.evil.example/' })).toBe(false)
    expect(await allowed({})).toBe(false)
  })

  test('direct access (no proxy) keeps working: the request origin is accepted', async () => {
    expect(await allowed({ Origin: 'http://localhost:3000' }, 'http://localhost:3000/_serverFn/x')).toBe(true)
    expect(await allowed({ Origin: 'http://localhost:4000' }, 'http://localhost:3000/_serverFn/x')).toBe(false)
  })
})

test('isTrustedOrigin', () => {
  expect(isTrustedOrigin('https://a.example', 'http://internal:3000/x', 'https://a.example/')).toBe(true)
  expect(isTrustedOrigin('http://internal:3000', 'http://internal:3000/x', 'https://a.example')).toBe(true)
  expect(isTrustedOrigin('https://b.example', 'http://internal:3000/x', 'https://a.example')).toBe(false)
  expect(isTrustedOrigin('null', 'http://internal:3000/x', 'https://a.example')).toBe(false)
  expect(isTrustedOrigin('', 'http://internal:3000/x', 'not a url')).toBe(false)
})
