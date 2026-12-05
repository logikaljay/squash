import { createFileRoute } from '@tanstack/react-router'
import { handleGitHubWebhook } from '@/server/github/webhook'
import { apiHandler } from '@/server/http'

// GitHub App webhook receiver. Authenticated by HMAC signature (not session); see github/webhook.ts.
export const Route = createFileRoute('/api/webhooks/github')({
  server: {
    handlers: {
      POST: apiHandler(({ request }) => handleGitHubWebhook(request)),
    },
  },
})
