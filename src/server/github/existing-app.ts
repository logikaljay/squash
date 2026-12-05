import { createPrivateKey } from 'node:crypto'
import { AppError } from '@/lib/errors'
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  type AppPermission,
  EVENT_LABELS,
  PERMISSION_LABELS,
  PERMISSION_LEVEL_LABELS,
  permissionSatisfies,
} from '@/lib/github-app'
import { defaultFetch, type FetchLike } from '../auth/web'
import { clearSetupToken, verifySetupToken } from '../boot'
import { type Env, getEnv } from '../env'
import {
  type AppResponse,
  appJwt,
  appSettingsUrl,
  checkClientSecret,
  getJson,
  type HookConfigResponse,
  isHttpUrl,
  sameUrl,
  updateHookConfig,
} from './app-api'
import { type GitHubAppConfig, getGitHubAppConfig, githubUrls, normalizePrivateKey } from './config'
import { saveAppConnection } from './connection'
import { firstUserClaim, isPubliclyReachable, webhookUrl } from './manifest'

// First-run setup, second path: "Use an existing GitHub App" (architecture §6).
//
// The operator pastes an App's credentials; squash checks them against GitHub before saving them
// exactly as the manifest wizard would (encrypted `app_config`). Same gate as the wizard: the one-time
// setup token, refused once configured (which includes GITHUB_APP_* env config), CSRF via the server
// function. GitHub endpoints used (REST API version 2022-11-28):
//
//   GET  <api>/app                          (App JWT) id, slug, name, html_url, client_id, permissions, events
//   GET  <api>/app/hook/config              (App JWT) url, content_type, insecure_ssl, secret (masked)
//   POST <web>/login/oauth/access_token     client_id + client_secret + a dummy code: GitHub answers
//                                           `incorrect_client_credentials` for a wrong pair
//   PATCH <api>/app/hook/config             (App JWT) only when the operator ticks "set the webhook for
//                                           me": url, content_type, insecure_ssl, secret
//
// The webhook is expected at this instance's /api/webhooks/github, or at the webhook proxy the
// operator names (a smee.io channel, for an instance GitHub cannot reach).
//
// Blocking problems (nothing is saved): unparseable key, App ID + key rejected, client ID of another
// App, client secret rejected, GitHub unreachable. Warnings (saved; fixable on GitHub later):
// permissions, events, webhook URL/secret/content type, a client secret GitHub would not test.
// Never verifiable here: the webhook secret's value (GitHub masks it), the callback and setup URLs
// (GET /app doesn't return them). Secrets never appear in a problem, warning, log line or URL.

export type ExistingAppField =
  | 'appId'
  | 'clientId'
  | 'clientSecret'
  | 'privateKey'
  | 'webhookSecret'
  | 'webhookProxyUrl'

export interface ExistingAppInput {
  appId: string
  clientId: string
  clientSecret: string
  privateKey: string
  webhookSecret: string
  /** Where the App's webhook should point instead of this instance: a proxy that forwards here. */
  webhookProxyUrl?: string
  /**
   * Let squash set the App's webhook on GitHub (URL, JSON, the secret entered here) instead of only
   * reporting a mismatch. Off by default: an App shared with another squash would stop sending it
   * events.
   */
  updateWebhook?: boolean
}

export interface ExistingAppProblem {
  /** Inputs to mark invalid; empty when it is about reaching GitHub. */
  fields: ExistingAppField[]
  message: string
}

export type VerifyExistingAppResult =
  | { ok: false; problems: ExistingAppProblem[] }
  | {
      ok: true
      config: GitHubAppConfig
      /** Everything to fix on GitHub, webhook warnings included. */
      warnings: string[]
      settingsUrl: string
      /** For `connectExistingApp`, which may set the webhook on GitHub. Never leaves the server. */
      webhook: {
        /** Where the App's webhook should point: the proxy if one was given, else this instance. */
        expectedUrl: string
        /** The subset of `warnings` that setting the webhook would resolve. */
        fixable: string[]
        /** Short-lived App JWT (about ten minutes) for that one update. */
        jwt: string
      }
    }

const where = {
  appId: 'the App ID at the top of the App’s settings page on GitHub',
  privateKey: 'a private key generated under “Private keys” on the same page',
}

/** PEM as pasted or read from the downloaded file: literal `\n`s expanded, surrounding blank lines trimmed. */
export function cleanPrivateKey(raw: string): string {
  return `${normalizePrivateKey(raw).replace(/\r\n?/g, '\n').trim()}\n`
}

/** Parse the key locally first: a pasted public key, a passphrase-protected key or a truncated paste. */
function checkPrivateKey(pem: string): ExistingAppProblem | null {
  const problem = (message: string): ExistingAppProblem => ({ fields: ['privateKey'], message })
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) {
    return problem(
      /PUBLIC KEY/.test(pem)
        ? 'That is a public key. Use the private key file (.pem) GitHub downloaded when you generated it.'
        : 'That isn’t a private key. Paste the whole .pem file GitHub downloaded, including the BEGIN and END lines, or choose the file.',
    )
  }
  if (/ENCRYPTED/.test(pem)) {
    return problem('That key is protected with a passphrase. Use the unencrypted .pem file GitHub downloaded.')
  }
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'rsa') {
      return problem('GitHub App keys are RSA keys. Use the .pem file GitHub downloaded for this App.')
    }
  } catch {
    return problem('That private key couldn’t be read. It may be cut short: paste the whole file, or choose it.')
  }
  return null
}

function list(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * What the App's permissions and events lack compared with what squash needs (`src/lib/github-app.ts`),
 * worded for the person who has to change them on GitHub. Null when nothing is missing.
 */
export function permissionProblems(app: Pick<AppResponse, 'permissions' | 'events'>): {
  permissions: string | null
  events: string | null
} {
  const missing: string[] = []
  for (const [key, needs] of Object.entries(APP_PERMISSIONS) as [AppPermission, 'read' | 'write'][]) {
    const has = app.permissions?.[key]
    if (permissionSatisfies(has, needs)) continue
    const hasLabel = has && has in PERMISSION_LEVEL_LABELS ? PERMISSION_LEVEL_LABELS[has as 'read'] : 'no access'
    missing.push(`${PERMISSION_LABELS[key]} (needs ${PERMISSION_LEVEL_LABELS[needs]}, has ${hasLabel})`)
  }
  const events = new Set(app.events ?? [])
  const missingEvents = APP_EVENTS.filter((e) => !events.has(e)).map((e) => `“${EVENT_LABELS[e]}”`)
  return {
    permissions:
      missing.length > 0
        ? `The App is missing permissions squash needs: ${list(missing)}. Change them under “Permissions & events” in the App’s settings; each installation then has to accept the new permissions.`
        : null,
    events:
      missingEvents.length > 0
        ? `The App isn’t subscribed to ${list(missingEvents)}, so squash won’t hear about ${
            missingEvents.length === 1 ? 'that' : 'those'
          }. Tick ${missingEvents.length === 1 ? 'it' : 'them'} under “Subscribe to events” in the App’s settings (some appear only once the matching permission is granted).`
        : null,
  }
}

function permissionWarnings(app: AppResponse): string[] {
  const { permissions, events } = permissionProblems(app)
  return [permissions, events].filter((w): w is string => w !== null)
}

/** Where the App's webhook should point: the operator's proxy if they named one, else this instance. */
function expectedWebhookUrl(env: Env, proxy: string | undefined): string {
  return proxy?.trim() || webhookUrl(env)
}

interface WebhookFindings {
  /** Wrong on GitHub in a way that setting the webhook (URL, JSON, secret) puts right. */
  fixable: string[]
  /** True whatever the App's settings say (GitHub cannot reach a local address). */
  other: string[]
}

function webhookFindings(hook: HookConfigResponse, env: Env, proxy: string | undefined): WebhookFindings {
  const ours = webhookUrl(env)
  const expected = expectedWebhookUrl(env, proxy)
  const usingProxy = expected !== ours
  const fixable: string[] = []
  const other: string[] = []
  const url = hook.url?.trim() ?? ''
  if (!url) {
    fixable.push(
      `The App has no webhook URL, so GitHub won’t send squash any pull request events. Under “Webhook” in the App’s settings, tick Active and set the URL to ${expected}.`,
    )
  } else if (!sameUrl(url, expected)) {
    fixable.push(
      usingProxy
        ? `The App sends its webhooks to ${url}, not to the proxy you entered (${expected}). Change the webhook URL in the App’s settings, or squash won’t see pull requests.`
        : `The App sends its webhooks to ${url}, not to ${ours}. If that is a webhook proxy that forwards here, enter it as the webhook proxy URL; otherwise change the webhook URL in the App’s settings, or squash won’t see pull requests.`,
    )
  }
  if (!usingProxy && !isPubliclyReachable(env.SQUASH_URL) && (!url || sameUrl(url, ours))) {
    other.push(
      `GitHub cannot deliver webhooks to ${env.SQUASH_URL}. Sign-in and installs will work, but reviews won’t trigger until GitHub can reach /api/webhooks/github. Set SQUASH_URL to a public URL, or point the App’s webhook at a proxy (e.g. a smee.io channel) that forwards here.`,
    )
  }
  if (!hook.secret) {
    fixable.push(
      'GitHub reports no webhook secret on this App. squash rejects unsigned deliveries, so set the App’s webhook secret to the one you entered here.',
    )
  }
  if (hook.content_type === 'form') {
    fixable.push('The App’s webhook sends form data. squash reads JSON: set the content type to application/json.')
  }
  if (String(hook.insecure_ssl ?? '0') === '1') {
    fixable.push('SSL verification is turned off for the App’s webhook. Turn it back on in the App’s settings.')
  }
  return { fixable, other }
}

/**
 * Check an existing App's credentials against GitHub. Reads only: callers decide whether to save
 * (and whether to set the App's webhook). Problems block; warnings don't.
 */
export async function verifyExistingApp(
  input: ExistingAppInput,
  deps: { fetch?: FetchLike; env?: Env } = {},
): Promise<VerifyExistingAppResult> {
  const fetchFn = deps.fetch ?? defaultFetch()
  const env = deps.env ?? getEnv()
  const api = githubUrls().api
  const appId = Number(input.appId.trim())
  const clientId = input.clientId.trim()
  const clientSecret = input.clientSecret.trim()
  const webhookSecret = input.webhookSecret.trim()
  const privateKey = cleanPrivateKey(input.privateKey)
  const proxy = input.webhookProxyUrl?.trim() || undefined

  const problems: ExistingAppProblem[] = []
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    problems.push({ fields: ['appId'], message: `The App ID is a number: ${where.appId}.` })
  }
  const keyProblem = checkPrivateKey(privateKey)
  if (keyProblem) problems.push(keyProblem)
  if (!clientId) problems.push({ fields: ['clientId'], message: 'Enter the App’s client ID.' })
  if (!clientSecret) problems.push({ fields: ['clientSecret'], message: 'Enter a client secret of the App.' })
  if (!webhookSecret) problems.push({ fields: ['webhookSecret'], message: 'Enter the App’s webhook secret.' })
  if (proxy && !isHttpUrl(proxy)) {
    problems.push({
      fields: ['webhookProxyUrl'],
      message: 'Use a full URL for the webhook proxy, like https://smee.io/abc123.',
    })
  }
  if (problems.length > 0) return { ok: false, problems }

  const unreachable = (status?: number): VerifyExistingAppProblemResult => ({
    ok: false,
    problems: [
      {
        fields: [],
        message:
          status === undefined
            ? `squash couldn’t reach GitHub at ${api}. Check that this server can reach it (and GITHUB_URL, for GitHub Enterprise Server), then try again.`
            : `GitHub answered ${status} when squash asked about the App. Try again in a minute; if it keeps happening, check GitHub’s status page.`,
      },
    ],
  })

  // 1. App ID + private key: sign a JWT and ask GitHub which App it belongs to.
  let jwt: string
  try {
    jwt = await appJwt(appId, privateKey)
  } catch {
    return {
      ok: false,
      problems: [{ fields: ['privateKey'], message: 'That private key couldn’t be used to sign in as the App.' }],
    }
  }
  let app: { status: number; body: AppResponse | null; message: string }
  try {
    app = await getJson<AppResponse>(fetchFn, `${api}/app`, jwt)
  } catch {
    return unreachable()
  }
  if (app.status === 401 || app.status === 404) {
    const clock = /\('?(exp|iat)'?\)|expiration time|issued at/i.test(app.message)
      ? ' GitHub also mentioned the time: check that this server’s clock is right, since GitHub refuses keys signed more than a minute off.'
      : ''
    return {
      ok: false,
      problems: [
        {
          fields: ['appId', 'privateKey'],
          message: `GitHub didn’t accept this App ID and private key together. Check ${where.appId}, and that the key is ${where.privateKey} (deleted keys stop working).${clock}`,
        },
      ],
    }
  }
  const body = app.body
  if (!body) return unreachable(app.status)
  if (body.id !== appId || !body.slug || !body.html_url) {
    return {
      ok: false,
      problems: [{ fields: [], message: 'GitHub’s answer about the App was incomplete. Try again in a minute.' }],
    }
  }

  // 2. Client ID: GitHub tells us the App's own; it isn't secret.
  if (body.client_id && body.client_id !== clientId) {
    return {
      ok: false,
      problems: [
        {
          fields: ['clientId'],
          message: `That client ID belongs to a different App. This App’s client ID is ${body.client_id}.`,
        },
      ],
    }
  }

  // 3. Client secret (best effort; see checkClientSecret) and the webhook settings, in parallel.
  const [secret, hook] = await Promise.all([
    checkClientSecret(fetchFn, clientId, clientSecret),
    getJson<HookConfigResponse>(fetchFn, `${api}/app/hook/config`, jwt).catch(() => null),
  ])
  if (secret === 'rejected') {
    return {
      ok: false,
      problems: [
        {
          fields: ['clientSecret'],
          message:
            'GitHub says this client secret isn’t one of the App’s. Generate a new one under “Client secrets” in the App’s settings (GitHub shows each secret only once) and paste it here.',
        },
      ],
    }
  }

  const expectedUrl = expectedWebhookUrl(env, proxy)
  const warnings: string[] = []
  const fixable: string[] = []
  warnings.push(...permissionWarnings(body))
  if (hook?.body) {
    const found = webhookFindings(hook.body, env, proxy)
    fixable.push(...found.fixable)
    warnings.push(...found.fixable, ...found.other)
  } else if (hook?.status === 404) {
    // No webhook at all cannot be fixed through the hook config: it has to be made active on GitHub.
    warnings.push(
      `GitHub says this App has no webhook, so squash won’t hear about pull requests. Under “Webhook” in the App’s settings, tick Active, set the URL to ${expectedUrl} and the secret to the one you entered here.`,
    )
  } else {
    const unread =
      'squash couldn’t read the App’s webhook settings from GitHub. Check them by hand against the list on this page.'
    fixable.push(unread)
    warnings.push(unread)
  }
  if (secret === 'unknown') {
    warnings.push(
      'squash couldn’t check the client secret with GitHub. If it’s wrong, signing in fails; generate a new one in the App’s settings if that happens.',
    )
  }

  return {
    ok: true,
    warnings,
    settingsUrl: appSettingsUrl(body),
    webhook: { expectedUrl, fixable, jwt },
    config: {
      appId,
      slug: body.slug,
      name: body.name || body.slug,
      htmlUrl: body.html_url,
      clientId,
      clientSecret,
      privateKey,
      webhookSecret,
    },
  }
}

type VerifyExistingAppProblemResult = Extract<VerifyExistingAppResult, { ok: false }>

/**
 * After a successful `verifyExistingApp`: point the App's webhook at the expected URL, as JSON, with
 * verified TLS, signed with the entered webhook secret. Drops the warnings that fixes; on failure adds
 * one saying what to set by hand. Saves nothing in squash.
 */
export async function setVerifiedAppWebhook(
  result: Extract<VerifyExistingAppResult, { ok: true }>,
  fetchFn: FetchLike,
): Promise<{ warnings: string[]; set: boolean }> {
  const status = await updateHookConfig(fetchFn, result.webhook.jwt, {
    url: result.webhook.expectedUrl,
    secret: result.config.webhookSecret,
  })
  if (status >= 200 && status < 300) {
    return { warnings: result.warnings.filter((w) => !result.webhook.fixable.includes(w)), set: true }
  }
  return {
    set: false,
    warnings: [
      ...result.warnings,
      `squash couldn’t set the App’s webhook on GitHub (${
        status === 0 ? 'GitHub didn’t answer' : `GitHub answered ${status}`
      }). Set it by hand under “Webhook” in the App’s settings: URL ${result.webhook.expectedUrl}, content type application/json, and the secret you entered here.`,
    ],
  }
}

export type ConnectExistingAppResult =
  | { ok: false; problems: ExistingAppProblem[] }
  | {
      ok: true
      app: { slug: string; name: string; htmlUrl: string; settingsUrl: string }
      warnings: string[]
      /** Where the App's webhook should point, and whether squash just set it there on GitHub. */
      webhook: { url: string; set: boolean }
      /** HttpOnly first-user cookie for this browser (invite mode, no users yet), set by the caller. */
      cookie: { name: string; value: string; path: string; maxAgeSec: number } | null
    }

/**
 * Configure the instance from an existing App. Throws FORBIDDEN for a bad setup token and CONFLICT
 * once configured (also when GITHUB_APP_* env vars configure it); returns blocking problems as data.
 */
export async function connectExistingApp(
  args: ExistingAppInput & { token: string },
  deps: { fetch?: FetchLike; env?: Env } = {},
): Promise<ConnectExistingAppResult> {
  if (!verifySetupToken(args.token)) {
    throw new AppError(
      'FORBIDDEN',
      'That setup link is invalid or has expired. Use the link printed in the server log.',
    )
  }
  if (await getGitHubAppConfig()) throw new AppError('CONFLICT', 'The GitHub App is already configured.')

  const result = await verifyExistingApp(args, deps)
  if (!result.ok) return result

  // Re-check: the wizard in another tab may have finished while GitHub was answering.
  if (await getGitHubAppConfig()) throw new AppError('CONFLICT', 'The GitHub App is already configured.')
  if (!verifySetupToken(args.token)) {
    throw new AppError(
      'FORBIDDEN',
      'That setup link is invalid or has expired. Use the link printed in the server log.',
    )
  }
  const { config } = result
  const { warnings, set: webhookSet } = args.updateWebhook
    ? await setVerifiedAppWebhook(result, deps.fetch ?? defaultFetch())
    : { warnings: result.warnings, set: false }
  await saveAppConnection(config, { proxy: args.webhookProxyUrl?.trim() || null })
  clearSetupToken()
  console.log(
    `[squash] GitHub App "${config.slug}" (id ${config.appId}) configured from its existing credentials` +
      (webhookSet ? `; its webhook now points at ${result.webhook.expectedUrl}` : '') +
      (warnings.length > 0 ? ` (${warnings.length} setting(s) to fix on GitHub).` : '.'),
  )
  return {
    ok: true,
    app: { slug: config.slug, name: config.name, htmlUrl: config.htmlUrl, settingsUrl: result.settingsUrl },
    warnings,
    webhook: { url: result.webhook.expectedUrl, set: webhookSet },
    cookie: firstUserClaim(args.token),
  }
}
