import { eq } from 'drizzle-orm'
import { decryptJson, encryptJson } from '../crypto'
import { getDb, type Tx } from '../db/client'
import { appConfig } from '../db/schema'

// Instance-level facts in the `app_config` key/value table (architecture §4). Every value is
// encrypted, secret or not, so the table has one rule. Keys in use:
//
//   github_app                      GitHub App credentials (github/config.ts)
//   github_app_identity             { appId, slug, name } of the App the data belongs to (github/connection.ts)
//   github_webhook_proxy            { url } the App's webhook is expected at instead of this server
//   github_webhook_secret_rotation  { pending?, previous? } while a webhook secret is being rotated
//   instance_admins                 { userIds } who may manage the GitHub connection (instance/admins.ts)

type Db = ReturnType<typeof getDb> | Tx

/** The decrypted value under `key`, or null when missing or unreadable (SQUASH_SECRET changed). */
export function readInstanceValue<T>(key: string, db: Db = getDb()): T | null {
  const row = db.select().from(appConfig).where(eq(appConfig.key, key)).get()
  if (!row) return null
  try {
    return decryptJson<T>(row.valueEnc)
  } catch {
    console.error(`[squash] instance setting "${key}" could not be decrypted (SQUASH_SECRET changed?)`)
    return null
  }
}

export function writeInstanceValue(key: string, value: unknown, db: Db = getDb()): void {
  const valueEnc = encryptJson(value)
  const updatedAt = new Date()
  db.insert(appConfig)
    .values({ key, valueEnc, updatedAt })
    .onConflictDoUpdate({ target: appConfig.key, set: { valueEnc, updatedAt } })
    .run()
}

export function deleteInstanceValue(key: string, db: Db = getDb()): void {
  db.delete(appConfig).where(eq(appConfig.key, key)).run()
}
