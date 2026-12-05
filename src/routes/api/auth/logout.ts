import { createFileRoute } from '@tanstack/react-router'
import { handleLogout } from '@/server/auth/signin'
import { apiHandler } from '@/server/http'

// POST /api/auth/logout (plain HTML form post) → clears the session, 302 to /.
export const Route = createFileRoute('/api/auth/logout')({
  server: {
    handlers: {
      POST: apiHandler(({ request }) => handleLogout(request)),
    },
  },
})
