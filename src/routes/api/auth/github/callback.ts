import { createFileRoute } from '@tanstack/react-router'
import { handleSignInCallback } from '@/server/auth/signin'
import { apiHandler } from '@/server/http'

// GET /api/auth/github/callback?code&state → session cookie, 302 to the redirect target (or /?error=…).
export const Route = createFileRoute('/api/auth/github/callback')({
  server: {
    handlers: {
      GET: apiHandler(({ request }) => handleSignInCallback(request)),
    },
  },
})
