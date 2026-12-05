import { createFileRoute } from '@tanstack/react-router'
import { handleSetupCallback } from '@/server/github/manifest'
import { apiHandler } from '@/server/http'

// GET /api/setup/callback?code&state — GitHub returns here after creating the App from the manifest.
export const Route = createFileRoute('/api/setup/callback')({
  server: {
    handlers: {
      GET: apiHandler(({ request }) => handleSetupCallback(request)),
    },
  },
})
