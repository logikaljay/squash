import handler, { createServerEntry } from '@tanstack/react-start/server-entry'
import { boot } from './server/boot'
import { getEnv } from './server/env'
import { applySecurityHeaders, withCspNonce } from './server/security-headers'

// Custom server entry (architecture §3). Boots once per process, before serving any request.
// In production a boot failure (bad config, migration error) kills the process; in dev it is
// logged and retried on the next request.

const ready = boot().catch((error) => {
  console.error('[squash] boot failed:', error)
  if (import.meta.env.PROD) process.exit(1)
})

export default createServerEntry({
  async fetch(request, opts) {
    await ready
    await boot() // no-op once booted; retries a failed dev boot
    // Security headers + a per-request CSP nonce that the router stamps on its inline scripts.
    return withCspNonce(async (nonce) => applySecurityHeaders(await handler.fetch(request, opts), nonce, getEnv()))
  },
})
