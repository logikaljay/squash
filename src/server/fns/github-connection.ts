import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { input } from '@/lib/validate'
import {
  type CheckFix,
  type CheckStatus,
  type ConnectionCheck,
  type ConnectionHealth,
  type ConnectionOverview,
  checkConnection as checkConnectionService,
  type DeliverySummary,
  getConnectionOverview as getConnectionOverviewService,
  type ReconnectResult,
  type RotateSecretResult,
  reconnectApp as reconnectAppService,
  removeConnection as removeConnectionService,
  rotateWebhookSecret as rotateWebhookSecretService,
  type SetWebhookResult,
  setWebhookAddress as setWebhookAddressService,
} from '../github/manage'
import { requireInstanceAdmin } from '../instance/admins'

// Managing the GitHub connection after setup (/instance/github, architecture §6). Instance admins
// only (instance/admins.ts): every function checks before doing anything. Logic: github/manage.ts.

export type {
  CheckFix,
  CheckStatus,
  ConnectionCheck,
  ConnectionHealth,
  ConnectionOverview,
  DeliverySummary,
  ReconnectResult,
  RotateSecretResult,
  SetWebhookResult,
}

/** The connection as squash knows it, without asking GitHub. */
export const getGitHubConnection = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ConnectionOverview> => getConnectionOverviewService(requireInstanceAdmin()),
)

/** Ask GitHub, as the App, how the connection is doing. Read-only. */
export const checkGitHubConnection = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ConnectionHealth> => checkConnectionService(requireInstanceAdmin()),
)

export const setWebhookAddressInput = z.discriminatedUnion('target', [
  z.object({ target: z.literal('server') }),
  z.object({ target: z.literal('proxy'), proxyUrl: z.url().max(500) }),
])

export const setWebhookAddress = createServerFn({ method: 'POST' })
  .validator(input(setWebhookAddressInput))
  .handler(
    async ({ data }): Promise<SetWebhookResult> =>
      setWebhookAddressService(requireInstanceAdmin(), {
        target: data.target,
        proxyUrl: data.target === 'proxy' ? data.proxyUrl : undefined,
      }),
  )

export const rotateWebhookSecret = createServerFn({ method: 'POST' }).handler(
  async (): Promise<RotateSecretResult> => rotateWebhookSecretService(requireInstanceAdmin()),
)

export const reconnectAppInput = z.object({
  appId: z
    .string()
    .trim()
    .regex(/^\d{1,12}$/),
  clientId: z.string().trim().min(1).max(100),
  clientSecret: z.string().trim().min(1).max(200),
  /** PEM, pasted or read from the downloaded .pem file in the browser. */
  privateKey: z.string().trim().min(1).max(20_000),
  webhookSecret: z.string().trim().min(1).max(500),
  /** Also point the App's webhook at the expected address and set this secret there. */
  updateWebhook: z.boolean().optional(),
  /** Required to connect a different App (the first call returns what that would break). */
  confirmSwitch: z.boolean().optional(),
})

export const reconnectApp = createServerFn({ method: 'POST' })
  .validator(input(reconnectAppInput))
  .handler(async ({ data }): Promise<ReconnectResult> => reconnectAppService(requireInstanceAdmin(), data))

export const removeConnectionInput = z.object({ confirm: z.string().trim().min(1).max(100) })

/** Back to first-run setup. Returns a fresh one-time setup link for this admin. */
export const removeGitHubConnection = createServerFn({ method: 'POST' })
  .validator(input(removeConnectionInput))
  .handler(async ({ data }): Promise<{ setupPath: string }> => removeConnectionService(requireInstanceAdmin(), data))
