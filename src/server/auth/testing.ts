import type { GitHubAppConfig } from '../github/config'
import { SESSION_COOKIE } from './session'
import type { FetchLike } from './web'

// Test helpers for the auth/setup/install flows: a fake GitHub (routes by method + URL) and
// cookie plumbing. Not imported by production code.

export const TEST_APP_CONFIG: GitHubAppConfig = {
  appId: 42,
  slug: 'squash-test',
  name: 'squash test',
  htmlUrl: 'https://github.com/apps/squash-test',
  clientId: 'Iv1.client',
  clientSecret: 'client-secret',
  privateKey: '-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----',
  webhookSecret: 'whsec',
}

export interface FakeCall {
  method: string
  url: string
  headers: Headers
  body: string | null
}

type Handler = (call: FakeCall) => Response | Promise<Response> | unknown

/** `fakeGitHub({ 'POST https://github.com/login/oauth/access_token': () => ({ access_token: 'x' }) })` */
export function fakeGitHub(routes: Record<string, Handler>): FetchLike & { calls: FakeCall[] } {
  const calls: FakeCall[] = []
  const fn = async (input: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    const call: FakeCall = {
      method,
      url: input,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    }
    calls.push(call)
    const path = input.split('?')[0]
    const handler = routes[`${method} ${input}`] ?? routes[`${method} ${path}`]
    if (!handler) return new Response('not found', { status: 404 })
    const out = await handler(call)
    return out instanceof Response ? out : Response.json(out)
  }
  return Object.assign(fn, { calls })
}

/** All `Set-Cookie` values of a response as name → value ('' when cleared). */
export function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>()
  for (const c of res.headers.getSetCookie()) {
    const pair = c.split(';')[0] ?? ''
    const eq = pair.indexOf('=')
    out.set(pair.slice(0, eq), decodeURIComponent(pair.slice(eq + 1)))
  }
  return out
}

export function requestWith(url: string, cookies: Record<string, string> = {}, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ')
  if (cookie) headers.set('cookie', cookie)
  return new Request(new URL(url, 'http://localhost:3000'), { ...init, headers })
}

export function sessionCookie(token: string): Record<string, string> {
  return { [SESSION_COOKIE]: token }
}

/** Narrow away null/undefined in tests (instead of `!`). */
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`)
  return value
}
