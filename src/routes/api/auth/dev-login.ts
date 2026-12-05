import { createFileRoute } from '@tanstack/react-router'
import { handleDevLogin } from '@/server/auth/dev-login'

// GET /api/auth/dev-login?login=<github login>[&redirect=/path] — dev only, 404 otherwise.
export const Route = createFileRoute('/api/auth/dev-login')({
  server: {
    handlers: {
      GET: ({ request }) => handleDevLogin(request),
    },
  },
})
