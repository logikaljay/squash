import { count, countDistinct, isNotNull, isNull } from 'drizzle-orm'
import { appUrls } from '@/lib/github-app'
import { getDb, type Tx } from '../db/client'
import { orgs, sessions } from '../db/schema'
import { type Env, getEnv } from '../env'
import { deleteInstanceValue, readInstanceValue, writeInstanceValue } from '../instance/store'
import { resetGitHubClients } from './client'
import { type GitHubAppConfig, storedGitHubAppConfig, writeGitHubAppConfig } from './config'
import { enqueueInstallationSync, markInstallationRemoved } from './sync'
import { clearRotation } from './webhook-secret'

// The instance's connection to GitHub as data (architecture §6, "Managing the connection"): which
// App the orgs, installations and sign-in tokens belong to, and where the App's webhook should point.
//
// Every way of connecting an App (both first-run setup paths, "Update credentials" on
// /instance/github, and GITHUB_APP_* env vars at boot) goes through `adoptApp`, which compares the
// App with the one the data belongs to (`github_app_identity`). The same App changes nothing. A
// different App makes the old one's installations meaningless, so, following the conventions for
// installations that are gone (sync.ts):
//
//   - every connected org and its repos are marked removed (`removedAt`); teams, settings, rules,
//     watched flags and review history are kept. Each team reconnects by installing the new App,
//     which creates new org rows whose repos move over (sync.ts, "reinstall").
//   - the GitHub user tokens on sessions are dropped (they were issued to the old App): people stay
//     signed in to squash and are sent through GitHub again when squash next needs their token.
//   - a sync is queued for every org a team ever claimed, so switching back to an App whose
//     installations still exist revives them.

export const IDENTITY_KEY = 'github_app_identity'
export const PROXY_KEY = 'github_webhook_proxy'

export interface AppIdentity {
  appId: number
  slug: string
  name: string
}

/** The App the instance's orgs and tokens belong to: recorded, else the saved credentials' App. */
export function getAppIdentity(db: ReturnType<typeof getDb> | Tx = getDb()): AppIdentity | null {
  const recorded = readInstanceValue<AppIdentity>(IDENTITY_KEY, db)
  if (recorded && Number.isSafeInteger(recorded.appId)) return recorded
  const stored = storedGitHubAppConfig(db)
  return stored ? { appId: stored.appId, slug: stored.slug, name: stored.name } : null
}

/** The webhook proxy (e.g. a smee.io channel) the App's webhook should point at, if one was named. */
export function getWebhookProxy(): string | null {
  return readInstanceValue<{ url?: string }>(PROXY_KEY)?.url || null
}

export function setWebhookProxy(url: string | null, db: ReturnType<typeof getDb> | Tx = getDb()): void {
  if (url) writeInstanceValue(PROXY_KEY, { url }, db)
  else deleteInstanceValue(PROXY_KEY, db)
}

/** Where GitHub should deliver the App's webhooks: the remembered proxy, else this server. */
export function expectedWebhookUrl(env: Env = getEnv()): string {
  return getWebhookProxy() ?? appUrls(env.SQUASH_URL).webhook
}

export interface SwitchImpact {
  /** Connected organisations (not removed) that would lose their connection. */
  orgs: number
  /** Teams those organisations belong to. */
  teams: number
  /** Sessions holding a GitHub sign-in token from the current App. */
  sessions: number
}

export function switchImpact(db: ReturnType<typeof getDb> | Tx = getDb()): SwitchImpact {
  const o = db
    .select({ orgs: count(), teams: countDistinct(orgs.teamId) })
    .from(orgs)
    .where(isNull(orgs.removedAt))
    .get()
  const s = db.select({ n: count() }).from(sessions).where(isNotNull(sessions.ghAccessTokenEnc)).get()
  return { orgs: o?.orgs ?? 0, teams: o?.teams ?? 0, sessions: s?.n ?? 0 }
}

export interface AdoptResult {
  /** True when `config` is a different App from the one the data belonged to. */
  switched: boolean
  previous: AppIdentity | null
  /** Organisations marked removed, and sessions whose GitHub token was dropped (switch only). */
  orgsRemoved: number
  sessionsCleared: number
}

/**
 * Record `config`'s App as the one the data belongs to; for a different App, apply the switch
 * (above). Synchronous, for a transaction. Queue the revival syncs afterwards (`afterAdopt`).
 */
export function adoptApp(config: GitHubAppConfig, db: ReturnType<typeof getDb> | Tx = getDb()): AdoptResult {
  const previous = getAppIdentity(db)
  const identity: AppIdentity = { appId: config.appId, slug: config.slug, name: config.name }
  writeInstanceValue(IDENTITY_KEY, identity, db)
  if (!previous || previous.appId === config.appId) {
    return { switched: false, previous, orgsRemoved: 0, sessionsCleared: 0 }
  }
  const active = db.select({ installationId: orgs.installationId }).from(orgs).where(isNull(orgs.removedAt)).all()
  for (const org of active) markInstallationRemoved(org.installationId, db)
  const sessionsCleared = db
    .update(sessions)
    .set({ ghAccessTokenEnc: null, ghRefreshTokenEnc: null, ghTokenExpiresAt: null })
    .where(isNotNull(sessions.ghAccessTokenEnc))
    .returning({ id: sessions.id })
    .all().length
  return { switched: true, previous, orgsRemoved: active.length, sessionsCleared }
}

/** After a switch: ask the new App about every org a team claimed (revives ones it can still see). */
export async function afterAdopt(result: AdoptResult): Promise<void> {
  resetGitHubClients()
  if (!result.switched) return
  const claimed = getDb().select({ installationId: orgs.installationId }).from(orgs).where(isNotNull(orgs.teamId)).all()
  for (const org of claimed) await enqueueInstallationSync(org.installationId)
  console.log(
    `[squash] switched GitHub App from "${result.previous?.slug}" (id ${result.previous?.appId}): ` +
      `${result.orgsRemoved} organisation(s) marked removed until their teams install the new App, ` +
      `${result.sessionsCleared} GitHub sign-in token(s) dropped.`,
  )
}

/**
 * Save an App's credentials as the instance's GitHub connection (setup or "Update credentials").
 * `proxy`: the webhook proxy to remember (`null` forgets it, `undefined` leaves it). A new webhook
 * secret ends any rotation in progress.
 */
export async function saveAppConnection(
  config: GitHubAppConfig,
  opts: { proxy?: string | null } = {},
): Promise<AdoptResult> {
  const result = getDb().transaction((tx) => {
    writeGitHubAppConfig(config, tx)
    if (opts.proxy !== undefined) setWebhookProxy(opts.proxy, tx)
    clearRotation(tx)
    return adoptApp(config, tx)
  })
  await afterAdopt(result)
  return result
}

/** Boot with GITHUB_APP_* env vars: a different App there than last time is a switch too. */
export async function adoptEnvApp(config: GitHubAppConfig): Promise<void> {
  const previous = getAppIdentity()
  if (previous?.appId === config.appId && previous.slug === config.slug) return
  const result = getDb().transaction((tx) => adoptApp(config, tx))
  await afterAdopt(result)
}
