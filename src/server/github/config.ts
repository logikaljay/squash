import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { decryptJson, encryptJson } from '../crypto'
import { getDb, type Tx } from '../db/client'
import { appConfig } from '../db/schema'
import { getEnv } from '../env'

// GitHub App configuration (architecture §6): GITHUB_APP_* env vars first, otherwise the
// encrypted `app_config` row written by the /setup wizard. `null` = not configured.

export interface GitHubAppConfig {
  appId: number
  slug: string
  name: string
  htmlUrl: string
  clientId: string
  clientSecret: string
  privateKey: string
  webhookSecret: string
}

export const GITHUB_APP_CONFIG_KEY = 'github_app'

const configSchema = z.object({
  appId: z.number().int().positive(),
  slug: z.string().min(1),
  name: z.string().min(1),
  htmlUrl: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  privateKey: z.string().min(1),
  webhookSecret: z.string().min(1),
})

/** PEM keys from env/compose files often arrive with literal `\n`s. */
export function normalizePrivateKey(key: string): string {
  return key.includes('\\n') ? key.replace(/\\n/g, '\n') : key
}

export type GitHubConfigSource = 'env' | 'database' | null

function fromEnv(): GitHubAppConfig | null {
  const e = getEnv()
  if (
    !e.GITHUB_APP_ID ||
    !e.GITHUB_APP_SLUG ||
    !e.GITHUB_APP_CLIENT_ID ||
    !e.GITHUB_APP_CLIENT_SECRET ||
    !e.GITHUB_APP_PRIVATE_KEY ||
    !e.GITHUB_APP_WEBHOOK_SECRET
  ) {
    return null
  }
  return {
    appId: e.GITHUB_APP_ID,
    slug: e.GITHUB_APP_SLUG,
    name: e.GITHUB_APP_SLUG,
    htmlUrl: `${githubUrls().web}/apps/${e.GITHUB_APP_SLUG}`,
    clientId: e.GITHUB_APP_CLIENT_ID,
    clientSecret: e.GITHUB_APP_CLIENT_SECRET,
    privateKey: normalizePrivateKey(e.GITHUB_APP_PRIVATE_KEY),
    webhookSecret: e.GITHUB_APP_WEBHOOK_SECRET,
  }
}

function fromDatabase(): GitHubAppConfig | null {
  const row = getDb().select().from(appConfig).where(eq(appConfig.key, GITHUB_APP_CONFIG_KEY)).get()
  if (!row) return null
  try {
    return configSchema.parse(decryptJson(row.valueEnc))
  } catch (error) {
    console.error('[squash] stored GitHub App config could not be decrypted/parsed (SQUASH_SECRET changed?)', error)
    return null
  }
}

export async function getGitHubAppConfig(): Promise<GitHubAppConfig | null> {
  return fromEnv() ?? fromDatabase()
}

/** Where the active config comes from; the setup UI uses this to explain env-managed config. */
export async function getGitHubAppConfigSource(): Promise<GitHubConfigSource> {
  if (fromEnv()) return 'env'
  if (fromDatabase()) return 'database'
  return null
}

export async function saveGitHubAppConfig(config: GitHubAppConfig): Promise<void> {
  writeGitHubAppConfig(config)
}

/** Synchronous `saveGitHubAppConfig`, usable inside a transaction. */
export function writeGitHubAppConfig(config: GitHubAppConfig, db: ReturnType<typeof getDb> | Tx = getDb()): void {
  const value = configSchema.parse({ ...config, privateKey: normalizePrivateKey(config.privateKey) })
  const valueEnc = encryptJson(value)
  const updatedAt = new Date()
  db.insert(appConfig)
    .values({ key: GITHUB_APP_CONFIG_KEY, valueEnc, updatedAt })
    .onConflictDoUpdate({ target: appConfig.key, set: { valueEnc, updatedAt } })
    .run()
}

/** The credentials saved by setup (ignoring GITHUB_APP_* env vars), or null. */
export function storedGitHubAppConfig(db: ReturnType<typeof getDb> | Tx = getDb()): GitHubAppConfig | null {
  const row = db.select().from(appConfig).where(eq(appConfig.key, GITHUB_APP_CONFIG_KEY)).get()
  if (!row) return null
  try {
    return configSchema.parse(decryptJson(row.valueEnc))
  } catch {
    return null
  }
}

/** Forget the saved credentials (the instance is back in first-run setup unless env vars configure it). */
export function deleteStoredGitHubAppConfig(db: ReturnType<typeof getDb> | Tx = getDb()): void {
  db.delete(appConfig).where(eq(appConfig.key, GITHUB_APP_CONFIG_KEY)).run()
}

/** Web, REST API and GraphQL base URLs for github.com or GitHub Enterprise Server (GITHUB_URL). */
export function githubUrls(): { web: string; api: string; graphql: string } {
  const web = getEnv().GITHUB_URL
  const host = new URL(web).hostname
  if (host === 'github.com' || host === 'www.github.com') {
    return { web: 'https://github.com', api: 'https://api.github.com', graphql: 'https://api.github.com/graphql' }
  }
  return { web, api: `${web}/api/v3`, graphql: `${web}/api/graphql` }
}
