import { getEnv } from '../env'
import { getSessionByToken, type ResolvedSession, SESSION_COOKIE, sessionCookieHeader } from './session'

// Small, dependency-free helpers for the auth/setup/install API routes. Those routes build their
// own `Response`s (redirects with several cookies), so they read cookies from the `Request` and
// write `Set-Cookie` headers themselves. That also makes them testable without a request context.

/** A GitHub-ish fetch: tests inject a fake. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export function defaultFetch(): FetchLike {
  return (input, init) => fetch(input, init)
}

/** Parse the `Cookie` header of a request. Later duplicates do not override earlier ones. */
export function readCookies(request: Request): Map<string, string> {
  const out = new Map<string, string>()
  const header = request.headers.get('cookie')
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || out.has(name)) continue
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try {
      out.set(name, decodeURIComponent(value))
    } catch {
      out.set(name, value)
    }
  }
  return out
}

export function readCookie(request: Request, name: string): string | undefined {
  return readCookies(request).get(name)
}

/** The signed-in session for a raw request (no TanStack request context needed). */
export function sessionFromRequest(request: Request): ResolvedSession | null {
  return getSessionByToken(readCookie(request, SESSION_COOKIE))
}

function isSecure(): boolean {
  return getEnv().SQUASH_URL.startsWith('https://')
}

/** `Set-Cookie` value for a short-lived, HttpOnly, SameSite=Lax helper cookie. */
export function shortCookieHeader(name: string, value: string, opts: { path: string; maxAgeSec: number }): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path}`,
    `Max-Age=${opts.maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(isSecure() ? ['Secure'] : []),
  ].join('; ')
}

export function clearCookieHeader(name: string, path: string): string {
  return `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`
}

/** A 302 that never gets cached, optionally setting cookies. */
export function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(null, { status: 302, headers })
}

/** Append `?key=value` (or `&key=value`) to a relative path. */
export function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const [beforeHash, hash] = splitOnce(path, '#')
  const [pathname, search] = splitOnce(beforeHash, '?')
  const sp = new URLSearchParams(search ?? '')
  for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, String(v))
  const qs = sp.toString()
  return `${pathname}${qs ? `?${qs}` : ''}${hash !== undefined ? `#${hash}` : ''}`
}

function splitOnce(s: string, sep: string): [string, string | undefined] {
  const i = s.indexOf(sep)
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)]
}

export { safeRedirectPath } from '@/lib/redirect'

/** The path + query of a request, for "sign in, then come back here". */
export function requestPath(request: Request): string {
  const url = new URL(request.url)
  return `${url.pathname}${url.search}`
}

/** Where to send someone who must sign in before continuing to `returnTo`. */
export function signInRedirect(returnTo: string): Response {
  return redirect(withQuery('/api/auth/github', { redirect: returnTo }))
}

/** Re-issue the session cookie alongside a redirect when the session slid forward. */
export function refreshedSessionCookies(request: Request, resolved: ResolvedSession | null): string[] {
  if (!resolved?.refreshed) return []
  const token = readCookie(request, SESSION_COOKIE)
  return token ? [sessionCookieHeader(token, resolved.session.expiresAt)] : []
}
