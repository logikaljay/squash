import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import { defineConfig, isRunnableDevEnvironment, type Plugin } from 'vite'

// Everything runs on the Bun runtime (`bun --bun vite …`) because the server uses `bun:sqlite`.
// `bun:*` modules are provided by the runtime: never bundle or pre-bundle them.

/**
 * Dev only: load the server entry as soon as the dev server listens, so boot() (migrations,
 * worker, setup token) runs at startup instead of on the first request.
 */
function bootOnDevStart(): Plugin {
  return {
    name: 'squash:boot',
    apply: 'serve',
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const ssr = server.environments.ssr
        if (!ssr || !isRunnableDevEnvironment(ssr)) return
        ssr.runner.import('/src/server.ts').catch((error: unknown) => {
          console.error('[squash] dev boot failed:', error)
        })
      })
    },
  }
}

/**
 * squash's data directory (default `./data`) sits inside the project, and Vite watches the whole
 * project. It must not watch that: the database changes constantly, and every pull request checked
 * out under `data/work` is a few thousand files of someone else's project. Vite reacts to some of
 * them (a `tsconfig.json` appearing anywhere makes it throw away every module and reload the
 * browser), in the middle of a review. Same default as `SQUASH_DATA_DIR` in src/server/env.ts.
 */
const dataDir = path.resolve(process.env.SQUASH_DATA_DIR || './data')
const globEscape = (dir: string) => dir.replace(/[$^*+?()[\]{}|!]/g, '\\$&')

export default defineConfig({
  server: {
    port: Number(process.env.PORT ?? 3000),
    strictPort: true,
    watch: { ignored: [`${globEscape(dataDir)}/**`] },
  },
  resolve: { tsconfigPaths: true },
  ssr: {
    external: ['bun:sqlite'],
  },
  optimizeDeps: {
    exclude: ['bun:sqlite'],
  },
  environments: {
    ssr: {
      build: {
        rolldownOptions: { external: [/^bun:/] },
      },
    },
  },
  plugins: [tailwindcss(), tanstackStart(), viteReact(), bootOnDevStart()],
})
