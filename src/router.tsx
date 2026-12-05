import { createRouter } from '@tanstack/react-router'
import { NotFound, RouteError, RoutePending } from './components/boundaries'
import { routeTree } from './routeTree.gen'

/**
 * The CSP nonce for this request (src/server/security-headers.ts): on the server from the request's
 * async context, in the browser from the `csp-nonce` meta tag the router renders.
 */
function cspNonce(): string | undefined {
  if (typeof document !== 'undefined') {
    return document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.content || undefined
  }
  const store = (globalThis as { [k: symbol]: { getStore(): string | undefined } | undefined })[
    Symbol.for('squash.cspNonce')
  ]
  return store?.getStore()
}

export function getRouter() {
  const nonce = cspNonce()
  return createRouter({
    routeTree,
    ssr: nonce ? { nonce } : undefined,
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // Global boundaries (src/components/boundaries.tsx). Every route gets its own, so a failing
    // page renders inside the app shell instead of replacing it.
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
    defaultPendingComponent: RoutePending,
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
