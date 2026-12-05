import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { InferenceError } from './errors'

// SSRF guard for user-supplied provider base URLs (architecture §8, §11).
//
// `openai_compatible` lets a team admin point this server at any URL, and squash then makes
// authenticated requests there. So:
//   - only http(s), no userinfo in the URL;
//   - link-local / cloud metadata / "this network" / multicast / reserved addresses are ALWAYS
//     refused (169.254.0.0/16 covers AWS/GCP/Azure metadata; fd00:ec2::254 AWS IPv6; 100.100.100.200
//     Alibaba);
//   - loopback, RFC 1918, CGNAT and IPv6 ULA are refused unless SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1
//     (self-hosters with a local Ollama/vLLM opt in);
//   - every resolved address of the host must pass, and the check runs again before every request
//     (guardedFetch), with redirects disabled so a public endpoint cannot bounce us to a private one.
// Residual risk: DNS rebinding between our lookup and fetch's own lookup (a TTL-0 record that flips
// in that window) is not closed; pinning the IP would break TLS/SNI for HTTPS endpoints.

const ALWAYS_BLOCKED = new BlockList()
ALWAYS_BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4')
ALWAYS_BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4')
ALWAYS_BLOCKED.addSubnet('192.0.0.0', 24, 'ipv4')
ALWAYS_BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4')
ALWAYS_BLOCKED.addSubnet('240.0.0.0', 4, 'ipv4')
ALWAYS_BLOCKED.addAddress('100.100.100.200', 'ipv4')
ALWAYS_BLOCKED.addAddress('::', 'ipv6')
ALWAYS_BLOCKED.addSubnet('fe80::', 10, 'ipv6')
ALWAYS_BLOCKED.addSubnet('ff00::', 8, 'ipv6')
ALWAYS_BLOCKED.addAddress('fd00:ec2::254', 'ipv6')

const PRIVATE = new BlockList()
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4')
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4')
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4')
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4')
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4')
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4')
PRIVATE.addAddress('::1', 'ipv6')
PRIVATE.addSubnet('fc00::', 7, 'ipv6')

export type AddressVerdict = 'ok' | 'private' | 'blocked'

/** Classify one IP literal. IPv4-mapped / NAT64-embedded IPv4 is checked as IPv4. Pure. */
export function classifyAddress(address: string): AddressVerdict {
  const family = isIP(address)
  if (family === 0) return 'blocked'
  if (family === 6) {
    const lower = address.toLowerCase()
    const mapped = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped?.[1]) return classifyAddress(mapped[1])
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
    if (hexMapped?.[1] && hexMapped[2]) {
      const hi = Number.parseInt(hexMapped[1], 16)
      const lo = Number.parseInt(hexMapped[2], 16)
      return classifyAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
  }
  const type = family === 4 ? 'ipv4' : 'ipv6'
  if (ALWAYS_BLOCKED.check(address, type)) return 'blocked'
  if (PRIVATE.check(address, type)) return 'private'
  return 'ok'
}

export type Resolver = (hostname: string) => Promise<string[]>

const defaultResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true })).map((r) => r.address)

/** Lexical checks only (scheme, userinfo, shape). Returns the normalized URL string. Pure. */
export function parseProviderUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new InferenceError('not_configured', 'Base URL is not a valid URL.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InferenceError('not_configured', 'Base URL must start with http:// or https://.')
  }
  if (url.username || url.password) {
    throw new InferenceError('not_configured', 'Put credentials in the API key field, not in the base URL.')
  }
  if (!url.hostname) throw new InferenceError('not_configured', 'Base URL has no host.')
  return url
}

/**
 * Throws InferenceError('not_configured') unless every address the URL's host resolves to is
 * allowed. `allowPrivate` admits loopback/private ranges, never link-local or metadata.
 */
export async function assertSafeProviderUrl(
  raw: string | URL,
  options: { allowPrivate: boolean; resolver?: Resolver },
): Promise<void> {
  const url = typeof raw === 'string' ? parseProviderUrl(raw) : raw
  const host = url.hostname.replace(/^\[|\]$/g, '')
  let addresses: string[]
  if (isIP(host)) {
    addresses = [host]
  } else {
    if (host.toLowerCase() === 'metadata.google.internal' || host.toLowerCase() === 'metadata') {
      throw new InferenceError('not_configured', 'That host is a cloud metadata service and is never allowed.')
    }
    try {
      addresses = await (options.resolver ?? defaultResolver)(host)
    } catch {
      throw new InferenceError('unavailable', `Could not resolve ${host}.`)
    }
    if (addresses.length === 0) throw new InferenceError('unavailable', `Could not resolve ${host}.`)
  }
  for (const address of addresses) {
    const verdict = classifyAddress(address)
    if (verdict === 'blocked') {
      throw new InferenceError(
        'not_configured',
        `${host} resolves to ${address}, a link-local, metadata or reserved address. squash never connects there.`,
      )
    }
    if (verdict === 'private' && !options.allowPrivate) {
      throw new InferenceError(
        'not_configured',
        `${host} resolves to the private/loopback address ${address}. ` +
          'Set SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1 on the squash server to allow endpoints on your own network.',
      )
    }
  }
}

/** A fetch that re-checks the destination before every request and refuses to follow redirects. */
export function guardedFetch(options: { allowPrivate: boolean; resolver?: Resolver; fetch?: typeof fetch }) {
  const inner = options.fetch ?? fetch
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    await assertSafeProviderUrl(target, options)
    const response = await inner(input, { ...init, redirect: 'manual' })
    if (response.status >= 300 && response.status < 400) {
      throw new InferenceError(
        'not_configured',
        `The endpoint answered with a redirect (${response.status}); use the final URL as the base URL.`,
      )
    }
    return response
  }
}
