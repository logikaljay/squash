// Same-origin checks for the server-function CSRF middleware (src/start.ts). Client-safe and pure.

/**
 * Whether an `Origin` (or Referer origin) belongs to this squash instance: the public `SQUASH_URL`,
 * or the origin the request itself was addressed to.
 *
 * Behind a TLS-terminating reverse proxy the server sees `http://<internal host>:3000/…` while the
 * browser sends `Origin: https://squash.example.com`, so comparing only with the request URL refuses
 * every legitimate call from browsers that don't send `Sec-Fetch-Site`. A cross-site page still can't
 * pass: its Origin is its own, and neither the request's host nor SQUASH_URL can be set by it.
 * `null` (opaque) origins are never allowed.
 */
export function isTrustedOrigin(value: string, requestUrl: string, publicUrl: string): boolean {
  if (!value || value === 'null') return false
  return value === originOf(publicUrl) || value === originOf(requestUrl)
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}
