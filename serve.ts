/**
 * Production HTTP server (Bun). `bun run start` after `bun run build`.
 *
 * Serves the built client assets from dist/client and hands every other request to the
 * TanStack Start handler in dist/server/server.js. Importing that bundle evaluates src/server.ts,
 * which calls boot() (migrations, job recovery, worker) once at process start.
 * Adapted from TanStack's start-bun example.
 *
 * Env: PORT (default 3000), HOST (default 0.0.0.0). Everything else: see src/server/env.ts.
 */
import path from 'node:path'

const root = import.meta.dir
const CLIENT_DIR = path.join(root, 'dist/client')
const SERVER_ENTRY = path.join(root, 'dist/server/server.js')
const PORT = Number(process.env.PORT ?? 3000)
const HOST = process.env.HOST ?? '0.0.0.0'

process.env.NODE_ENV ??= 'production'

// The app's responses get their security headers (and CSP) in src/server/security-headers.ts;
// static files only need these.
const STATIC_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
}

type Handler = { fetch: (request: Request) => Response | Promise<Response> }

async function staticRoutes(dir: string): Promise<Record<string, (req: Request) => Response>> {
  const routes: Record<string, (req: Request) => Response> = {}
  const glob = new Bun.Glob('**/*')
  for await (const rel of glob.scan({ cwd: dir })) {
    const file = Bun.file(path.join(dir, rel))
    const route = `/${rel.split(path.sep).join('/')}`
    // Vite's hashed output under /assets is immutable; everything else (favicon, robots…) is not.
    const immutable = route.startsWith('/assets/')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const type = file.type || 'application/octet-stream'
    const gz = bytes.byteLength > 1024 && /^(text\/|application\/(javascript|json)|image\/svg)/.test(type)
    const gzipped = gz ? Bun.gzipSync(bytes) : null
    const etag = `W/"${Bun.hash(bytes).toString(16)}"`
    routes[route] = (req) => {
      const headers: Record<string, string> = {
        ...STATIC_SECURITY_HEADERS,
        'Content-Type': type,
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        ETag: etag,
      }
      if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      if (gzipped && req.headers.get('accept-encoding')?.includes('gzip')) {
        return new Response(gzipped, { headers: { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } })
      }
      return new Response(bytes, { headers })
    }
  }
  return routes
}

const handler = ((await import(SERVER_ENTRY)) as { default: Handler }).default
const assets = await staticRoutes(CLIENT_DIR)

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  // Nothing squash accepts is bigger than a GitHub webhook (25 MB); Bun's default is 128 MB.
  maxRequestBodySize: 26 * 1024 * 1024,
  routes: {
    ...assets,
    '/*': (req) => handler.fetch(req),
  },
  error(error) {
    console.error('[squash] unhandled server error:', error)
    return new Response('Internal Server Error', { status: 500 })
  },
})

console.log(`[squash] listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${server.port}`)

// boot() (inside the bundle) also listens for SIGTERM/SIGINT to drain the job worker and exit.
// Stop accepting new connections first.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void server.stop())
}
