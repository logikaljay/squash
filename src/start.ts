import { createSerializationAdapter } from '@tanstack/react-router'
import { createCsrfMiddleware, createServerOnlyFn, createStart } from '@tanstack/react-start'
import type { CsrfMiddlewareOptions } from '@tanstack/start-client-core'
import { AppError, type AppErrorCode } from '@/lib/errors'
import { isTrustedOrigin } from '@/lib/same-origin'
import { getEnv } from '@/server/env'

// Global TanStack Start configuration (isomorphic: imported on server and client).

/** Keep `AppError.code` across the server-function boundary (the default only keeps `message`). */
const appErrorAdapter = createSerializationAdapter({
  key: 'squash-app-error',
  test: (value): value is AppError => value instanceof AppError,
  toSerializable: (error) => ({ code: error.code as string, message: error.message }),
  fromSerializable: (value: { code: string; message: string }) =>
    new AppError(value.code as AppErrorCode, value.message),
})

/** The public base URL (`SQUASH_URL`). Server only: the compiler strips this from the client bundle. */
const publicUrl = createServerOnlyFn(() => getEnv().SQUASH_URL)

/**
 * CSRF defence in depth for server functions: reject cross-site calls. (SameSite=Lax cookies
 * already stop cross-site POSTs carrying the session.) How TanStack's middleware decides:
 * `Sec-Fetch-Site` when the browser sends it (must be `same-origin`); otherwise `Origin`, otherwise
 * the `Referer`'s origin, checked against `origin` below; a request with none of the three is refused.
 * By default `Origin` is compared with the request URL, which behind a TLS proxy is the internal
 * `http://…:3000` address — so the public `SQUASH_URL` origin is accepted as well (see
 * `isTrustedOrigin`). Server routes under /api are not covered: webhooks are verified by HMAC and
 * auth routes by `state`.
 */
export const csrfOptions: CsrfMiddlewareOptions<unknown, unknown> = {
  filter: ({ request }) => new URL(request.url).pathname.startsWith('/_serverFn'),
  origin: (value, { request }) => isTrustedOrigin(value, request.url, publicUrl()),
}
const csrf = createCsrfMiddleware(csrfOptions)

export const startInstance = createStart(() => ({
  serializationAdapters: [appErrorAdapter],
  requestMiddleware: [csrf],
}))
