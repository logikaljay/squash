import { createFileRoute } from '@tanstack/react-router'
import { handleSignInStart } from '@/server/auth/signin'
import { apiHandler } from '@/server/http'

// GET /api/auth/github?redirect=<relative path> → 302 to GitHub's authorize page (or /setup).
export const Route = createFileRoute('/api/auth/github/')({
  server: {
    handlers: {
      GET: apiHandler(({ request }) => handleSignInStart(request)),
    },
  },
})
