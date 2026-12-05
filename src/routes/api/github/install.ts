import { createFileRoute } from '@tanstack/react-router'
import { handleInstallStart } from '@/server/github/install'
import { apiHandler } from '@/server/http'

// GET /api/github/install?team=<slug> → 302 to the App's install page (team admins only).
export const Route = createFileRoute('/api/github/install')({
  server: {
    handlers: {
      GET: apiHandler(({ request }) => handleInstallStart(request)),
    },
  },
})
