import { randomBytes } from 'node:crypto'
import { createAppAuth } from '@octokit/auth-app'
import type { FetchLike } from '../auth/web'
import { toPkcs8 } from './client'
import { githubUrls } from './config'

// The handful of GitHub REST calls squash makes *as the App* while setting up or managing its
// connection (architecture §6). Plain fetch (injectable for tests) rather than octokit, so a
// candidate App's credentials can be checked before they are saved. REST API version 2022-11-28;
// shapes confirmed against docs.github.com/en/rest/apps/apps and /rest/apps/webhooks:
//
//   GET   <api>/app                       id, slug, name, html_url, client_id, owner, permissions, events
//   GET   <api>/app/hook/config           url, content_type, insecure_ssl, secret (masked "********")
//   PATCH <api>/app/hook/config           url, content_type, insecure_ssl, secret
//   GET   <api>/app/hook/deliveries       [{ id, guid, delivered_at, redelivery, duration, status,
//                                           status_code, event, action, installation_id, repository_id }]
//                                         newest first; per_page ≤ 100 (cursor pagination via Link)
//   POST  <web>/login/oauth/access_token  client_id + client_secret + a dummy code (see checkClientSecret)
//
// All /app endpoints need an App JWT (`appJwt`). Secrets travel only in request bodies.

export const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'squash',
}

export interface AppResponse {
  id?: number
  slug?: string
  name?: string
  html_url?: string
  client_id?: string
  owner?: { login?: string; type?: string; avatar_url?: string } | null
  permissions?: Record<string, string>
  events?: string[]
}

export interface HookConfigResponse {
  url?: string | null
  content_type?: string | null
  insecure_ssl?: string | number | null
  secret?: string | null
}

export interface HookDeliveryResponse {
  id?: number
  guid?: string
  delivered_at?: string
  redelivery?: boolean
  duration?: number
  status?: string
  status_code?: number
  event?: string
  action?: string | null
}

/** A short-lived (about ten minutes) JWT that authenticates as the App. */
export async function appJwt(appId: number, pem: string): Promise<string> {
  const auth = createAppAuth({ appId, privateKey: toPkcs8(pem) })
  return (await auth({ type: 'app' })).token
}

/** GET as the App. `body` is null unless 2xx; `message` is GitHub's error message, if any. Throws when unreachable. */
export async function getJson<T>(
  fetchFn: FetchLike,
  url: string,
  jwt: string,
): Promise<{ status: number; body: T | null; message: string }> {
  const res = await fetchFn(url, { headers: { ...API_HEADERS, Authorization: `Bearer ${jwt}` } })
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  const message =
    body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
      ? (body as { message: string }).message
      : ''
  return { status: res.status, body: res.ok ? (body as T) : null, message }
}

export type SecretCheck = 'rejected' | 'not_rejected' | 'unknown'

/**
 * Ask GitHub's token endpoint to exchange a random, invalid code. A wrong client ID/secret pair is
 * answered `incorrect_client_credentials`; a right one gets `bad_verification_code`. GitHub doesn't
 * document the order of those checks, so `not_rejected` is "not refused", not "proven correct".
 */
export async function checkClientSecret(
  fetchFn: FetchLike,
  clientId: string,
  clientSecret: string,
): Promise<SecretCheck> {
  try {
    const res = await fetchFn(`${githubUrls().web}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'squash',
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: `squash-setup-check-${randomBytes(8).toString('hex')}`,
      }).toString(),
    })
    if (!res.ok) return 'unknown'
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (body?.error === 'incorrect_client_credentials') return 'rejected'
    if (body?.error === 'bad_verification_code') return 'not_rejected'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/** The App's settings page on GitHub (personal or organisation owner). */
export function appSettingsUrl(app: { slug?: string; owner?: AppResponse['owner'] }): string {
  const web = githubUrls().web
  const slug = encodeURIComponent(app.slug ?? '')
  const login = app.owner?.login
  return app.owner?.type === 'Organization' && login
    ? `${web}/organizations/${encodeURIComponent(login)}/settings/apps/${slug}`
    : `${web}/settings/apps/${slug}`
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export function sameUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase()
}

/**
 * Change the App's webhook on GitHub. With `url`: deliver there, as JSON, with verified TLS. With
 * `secret`: sign deliveries with it. Returns the HTTP status (0 when GitHub could not be reached, so
 * nobody knows whether it applied). The secret goes only to GitHub.
 */
export async function updateHookConfig(
  fetchFn: FetchLike,
  jwt: string,
  hook: { url?: string; secret?: string },
): Promise<number> {
  const body: Record<string, string> =
    hook.url !== undefined ? { url: hook.url, content_type: 'json', insecure_ssl: '0' } : {}
  if (hook.secret !== undefined) body.secret = hook.secret
  try {
    const res = await fetchFn(`${githubUrls().api}/app/hook/config`, {
      method: 'PATCH',
      headers: { ...API_HEADERS, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    await res.text().catch(() => '')
    return res.status
  } catch {
    return 0
  }
}
