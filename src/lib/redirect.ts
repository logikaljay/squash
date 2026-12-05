// Client-safe: the one validator for `redirect=` targets (server auth routes and the landing page).

const PROBE_ORIGIN = 'http://squash.invalid'

/**
 * Only same-origin, relative redirect targets: `/path?query#hash`. Anything else (absolute URLs,
 * protocol-relative `//host`, backslash tricks, control characters, `javascript:`…) → `fallback`.
 * Paths into the OAuth flow itself are refused too, so a redirect can't loop.
 */
export function safeRedirectPath(value: string | null | undefined, fallback = '/'): string {
  if (!value || value.length > 2048) return fallback
  if (!value.startsWith('/') || value.startsWith('//')) return fallback
  // Browsers treat `\` like `/` (`/\evil.com`), and strip tabs/newlines before parsing.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback
  let url: URL
  try {
    url = new URL(value, PROBE_ORIGIN)
  } catch {
    return fallback
  }
  if (url.origin !== PROBE_ORIGIN) return fallback
  const path = `${url.pathname}${url.search}${url.hash}`
  if (path.startsWith('//')) return fallback
  if (url.pathname === '/api/auth/github' || url.pathname.startsWith('/api/auth/github/')) return fallback
  if (url.pathname.startsWith('/api/auth/logout')) return fallback
  return path
}
