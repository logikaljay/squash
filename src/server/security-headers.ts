import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { themeScript } from '@/components/theme-provider'
import { randomToken } from './crypto'
import type { Env } from './env'

// Response security headers (architecture §12), applied to every response of the Start handler
// (src/server.ts) and, without the CSP, to static assets (serve.ts).
//
// Content-Security-Policy (production only; Vite's dev server needs inline scripts and websockets):
//   - script-src: 'self' (the hashed bundles) + a per-request nonce, which the router puts on every
//     inline script it renders (SSR data, hydration) via `ssr.nonce` (src/router.tsx), + the hash of
//     the static theme script in __root.tsx. No 'unsafe-inline', no 'unsafe-eval'.
//   - style-src 'unsafe-inline': React/Radix/Recharts set style attributes and shadcn charts inject a
//     <style> element. CSS injection is not a script-execution vector here.
//   - img-src https: avatars come from GitHub (or a GHES host).
//   - form-action: the setup wizard POSTs the App manifest to GitHub; everything else is same-origin.
//   - frame-ancestors 'none': no clickjacking of settings/approval buttons.

const NONCE_KEY = Symbol.for('squash.cspNonce')
type G = { [NONCE_KEY]?: AsyncLocalStorage<string> }

function store(): AsyncLocalStorage<string> {
  const g = globalThis as G
  g[NONCE_KEY] ??= new AsyncLocalStorage<string>()
  return g[NONCE_KEY]
}

/** Run `fn` with a fresh CSP nonce that `src/router.tsx` reads (via the same global symbol). */
export function withCspNonce<T>(fn: (nonce: string) => T): T {
  const nonce = randomToken(18)
  return store().run(nonce, () => fn(nonce))
}

const THEME_SCRIPT_HASH = `'sha256-${createHash('sha256').update(themeScript).digest('base64')}'`

export function contentSecurityPolicy(nonce: string, env: Pick<Env, 'GITHUB_URL'>): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' ${THEME_SCRIPT_HASH}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    `form-action 'self' ${new URL(env.GITHUB_URL).origin}`,
  ].join('; ')
}

/** Headers for every response (static assets included). */
export function baseSecurityHeaders(env: Pick<Env, 'SQUASH_URL'>): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    // Setup and first sign-in links carry one-time tokens in the query string: never leak them.
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  }
  if (env.SQUASH_URL.startsWith('https://')) headers['Strict-Transport-Security'] = 'max-age=31536000'
  return headers
}

/**
 * Add the security headers to a response from the app handler. HTML gets the CSP (production) and
 * `Cache-Control: no-store` unless the handler chose caching itself: pages are per-user.
 */
export function applySecurityHeaders(
  response: Response,
  nonce: string,
  env: Pick<Env, 'SQUASH_URL' | 'GITHUB_URL' | 'isProduction'>,
): Response {
  let headers: Headers
  try {
    for (const [k, v] of Object.entries(baseSecurityHeaders(env))) response.headers.set(k, v)
    headers = response.headers
  } catch {
    // immutable headers (e.g. a Response.redirect): copy
    const copy = new Response(response.body, response)
    for (const [k, v] of Object.entries(baseSecurityHeaders(env))) copy.headers.set(k, v)
    response = copy
    headers = copy.headers
  }
  const type = headers.get('content-type') ?? ''
  if (type.startsWith('text/html')) {
    if (env.isProduction) headers.set('Content-Security-Policy', contentSecurityPolicy(nonce, env))
    if (!headers.has('cache-control')) headers.set('Cache-Control', 'no-store')
  }
  return response
}
