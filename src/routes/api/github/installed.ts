import { createFileRoute } from '@tanstack/react-router'
import { handleInstalled } from '@/server/github/install'
import { apiHandler } from '@/server/http'

// GET /api/github/installed — the App's "Setup URL". Links the installation, 302 to /t/<slug>/orgs.
export const Route = createFileRoute('/api/github/installed')({
  server: {
    handlers: {
      GET: apiHandler(({ request }) => handleInstalled(request)),
    },
  },
})
