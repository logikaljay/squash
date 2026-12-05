import { createServerFn } from '@tanstack/react-start'
import { setCookie } from '@tanstack/react-start/server'
import { z } from 'zod'
import { input } from '@/lib/validate'
import { getEnv } from '../env'
import { connectExistingApp as connectExistingAppService, type ExistingAppProblem } from '../github/existing-app'
import {
  getSetupStatus as getSetupStatusService,
  type SetupStatus,
  startSetup as startSetupService,
} from '../github/manifest'

// First-run GitHub App wizard (architecture §6). Logic: src/server/github/manifest.ts.

export type { SetupStatus }

/** Public: the setup page and `/` need it before anyone can sign in. Contains no secrets. */
export const getSetupStatus = createServerFn({ method: 'GET' }).handler(
  async (): Promise<SetupStatus> => getSetupStatusService(),
)

export const startSetupInput = z.object({
  /** One-time setup token printed in the server log. */
  token: z.string().min(1).max(200),
  appName: z.string().trim().min(1).max(34),
  /** Create the App under this organisation instead of the signed-in GitHub user. */
  organization: z.string().trim().min(1).max(39).optional(),
  /** Public Apps can be installed on any account; private ones only on the owner's. */
  isPublic: z.boolean(),
  /** Optional webhook proxy (e.g. a smee.io channel) for instances GitHub cannot reach. */
  webhookProxyUrl: z.url().optional(),
})

export interface StartSetupResult {
  /** GitHub URL the browser must POST the manifest to. */
  action: string
  /** JSON manifest, to be sent as the `manifest` form field. */
  manifest: string
  /** Caveats to show before submitting (e.g. GitHub can't reach a localhost webhook URL). */
  warnings: string[]
}

/**
 * Authorized by the one-time setup token (FORBIDDEN if wrong), CONFLICT once configured.
 * Sets an HttpOnly cookie that /api/setup/callback checks, so submit the form from this browser.
 */
export const startSetup = createServerFn({ method: 'POST' })
  .validator(input(startSetupInput))
  .handler(async ({ data }): Promise<StartSetupResult> => {
    const result = await startSetupService(data)
    setCookie(result.cookie.name, result.cookie.value, {
      path: result.cookie.path,
      maxAge: result.cookie.maxAgeSec,
      httpOnly: true,
      sameSite: 'lax',
      secure: getEnv().SQUASH_URL.startsWith('https://'),
    })
    return { action: result.action, manifest: result.manifest, warnings: result.warnings }
  })

export const connectExistingAppInput = z.object({
  /** One-time setup token printed in the server log. */
  token: z.string().min(1).max(200),
  appId: z
    .string()
    .trim()
    .regex(/^\d{1,12}$/),
  clientId: z.string().trim().min(1).max(100),
  clientSecret: z.string().trim().min(1).max(200),
  /** PEM, pasted or read from the downloaded .pem file in the browser. */
  privateKey: z.string().trim().min(1).max(20_000),
  webhookSecret: z.string().trim().min(1).max(500),
  /** Optional webhook proxy (e.g. a smee.io channel) the App's webhook should point at instead. */
  webhookProxyUrl: z.url().max(500).optional(),
  /** Let squash set the App's webhook on GitHub (URL, JSON, this secret). Off unless asked. */
  updateWebhook: z.boolean().optional(),
})

export type { ExistingAppProblem }

export type ConnectExistingAppResult =
  | { ok: false; problems: ExistingAppProblem[] }
  | {
      ok: true
      app: { slug: string; name: string; htmlUrl: string; settingsUrl: string }
      warnings: string[]
      /** Where the App's webhook should point, and whether squash just set it there on GitHub. */
      webhook: { url: string; set: boolean }
    }

/**
 * "Use an existing GitHub App": checks the credentials against GitHub and, unless something blocks,
 * saves them like the wizard does. Same gate as `startSetup` (FORBIDDEN / CONFLICT). On success this
 * browser gets the first-user cookie, so continue to `/?setup=done` from here.
 */
export const connectExistingApp = createServerFn({ method: 'POST' })
  .validator(input(connectExistingAppInput))
  .handler(async ({ data }): Promise<ConnectExistingAppResult> => {
    const result = await connectExistingAppService(data)
    if (!result.ok) return result
    if (result.cookie) {
      setCookie(result.cookie.name, result.cookie.value, {
        path: result.cookie.path,
        maxAge: result.cookie.maxAgeSec,
        httpOnly: true,
        sameSite: 'lax',
        secure: getEnv().SQUASH_URL.startsWith('https://'),
      })
    }
    return { ok: true, app: result.app, warnings: result.warnings, webhook: result.webhook }
  })
